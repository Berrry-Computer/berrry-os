// env.fs over an in-memory overlay on top of the served module root.
// Path rules are engine/fs.c resolve_env_fs_path / resolve_env_fs_write_path
// with the module root standing in for the runner's --module-root. Writes,
// unlinks and seeded files live in memory only (a page reload forgets them).

import { fetchTextSync, fetchBytesSync, normPath } from './modules.js';

const VIBE = '/sdcard/berry-os/vibe';
const enc = new TextEncoder();
const dec = new TextDecoder();

function hasParentRef(p) { return p.split('/').some(s => s === '..'); }

export class VFS {
  constructor(modules) {
    this.modules = modules;
    this.files = new Map();   // rel -> {bytes: Uint8Array, mtime}
    this.gone = new Set();    // rel paths unlinked over a served file
    this.statCache = new Map();
  }

  // Seed: {rel: string|Uint8Array}
  seed(map) {
    for (const k of Object.keys(map || {})) {
      const v = map[k];
      this.put(normPath(k), typeof v === 'string' ? enc.encode(v) : new Uint8Array(v));
    }
  }
  // mtime in whole seconds, as the engine reports st_mtime * 1000.
  put(rel, bytes) { this.files.set(rel, { bytes, mtime: Math.floor(Date.now() / 1000) * 1000 }); this.gone.delete(rel); }

  // resolve_env_fs_path: a module-root-relative path, or null for a path
  // outside the tree (the web host has no other filesystem).
  resolve(arg, preferExisting) {
    if (!arg) return null;
    arg = String(arg);
    if (arg === VIBE + '/data') return 'data';
    if (arg.startsWith(VIBE + '/data/')) return normPath('data/' + arg.slice(VIBE.length + 6));
    if (arg === VIBE) return '';
    if (arg.startsWith(VIBE + '/')) return normPath(arg.slice(VIBE.length + 1));
    if (arg[0] === '/') return null;
    const c = normPath('data/' + arg);
    if (!preferExisting || this.exists(c)) return c;
    const c2 = normPath(arg);
    if (this.exists(c2)) return c2;
    return c;
  }
  resolveWrite(arg) {
    if (!arg) return null;
    arg = String(arg);
    if (hasParentRef(arg)) return null;
    if (arg === VIBE + '/data') return 'data';
    if (arg.startsWith(VIBE + '/data/')) return normPath('data/' + arg.slice(VIBE.length + 6));
    if (arg.startsWith('/mnt/us/extensions/berrry-os/data/')) return normPath('data/' + arg.slice(34));
    if (arg[0] !== '/') return normPath('data/' + arg);
    return null;
  }

  serverStat(rel) {
    if (this.statCache.has(rel)) return this.statCache.get(rel);
    let st = null;
    if (this.modules.files.has(rel)) st = { size: -1, mtime: 0, isDir: false };
    else {
      const t = fetchTextSync('/__stat?p=' + encodeURIComponent(rel));
      try { st = t ? JSON.parse(t) : null; } catch { st = null; }
    }
    this.statCache.set(rel, st);
    return st;
  }

  stat(rel) {
    if (rel == null) return null;
    const f = this.files.get(rel);
    if (f) return { size: f.bytes.length, mtime: f.mtime, isDir: false };
    // A directory made only of overlay files.
    const pre = rel ? rel + '/' : '';
    for (const k of this.files.keys()) if (k.startsWith(pre)) return { size: 0, mtime: 0, isDir: true };
    if (this.gone.has(rel)) return null;
    const st = this.serverStat(rel);
    // VIBE_DATA exists on every host, served tree or not.
    if (!st && rel === 'data') return { size: 0, mtime: 0, isDir: true };
    if (st && st.size === -1) {
      const full = JSON.parse(fetchTextSync('/__stat?p=' + encodeURIComponent(rel)) || 'null');
      this.statCache.set(rel, full);
      return full;
    }
    return st;
  }
  exists(rel) { return this.stat(rel) != null; }
  isFile(rel) { const s = this.stat(rel); return !!s && !s.isDir; }

  bytes(rel) {
    if (rel == null) return null;
    const f = this.files.get(rel);
    if (f) return f.bytes;
    if (this.gone.has(rel) || !this.isFile(rel)) return null;
    const b = fetchBytesSync('/m/' + rel.split('/').map(encodeURIComponent).join('/'));
    if (b) this.files.set(rel, { bytes: b, mtime: (this.stat(rel) || {}).mtime || 0, served: true });
    return b;
  }
  text(rel) { const b = this.bytes(rel); return b ? dec.decode(b) : null; }

  list(rel) {
    if (rel == null) return null;
    const out = new Map();
    const st = this.stat(rel);
    if (!st || !st.isDir) return null;
    if (!this.gone.has(rel)) {
      const t = fetchTextSync('/__ls?p=' + encodeURIComponent(rel));
      let arr = null;
      try { arr = t ? JSON.parse(t) : null; } catch { arr = null; }
      for (const e of arr || []) {
        const child = rel ? rel + '/' + e.name : e.name;
        if (!this.gone.has(child)) out.set(e.name, e);
      }
    }
    const pre = rel ? rel + '/' : '';
    for (const [k, f] of this.files) {
      if (!k.startsWith(pre)) continue;
      const rest = k.slice(pre.length);
      const slash = rest.indexOf('/');
      const name = slash < 0 ? rest : rest.slice(0, slash);
      if (slash < 0) out.set(name, { name, size: f.bytes.length, mtime: f.mtime, isDir: false });
      else if (!out.has(name)) out.set(name, { name, size: 0, mtime: 0, isDir: true });
    }
    // Name order: the engine's under BERRRY_CONFORM (readdir order is the
    // filesystem's own on a device, so any fixed order is a valid one).
    return [...out.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  write(rel, bytes) { if (rel == null) return false; this.put(rel, bytes); return true; }
  unlink(rel) {
    if (rel == null) return false;
    const had = this.files.delete(rel);
    if (!had && !this.isFile(rel)) return false;
    this.gone.add(rel);
    this.statCache.delete(rel);
    return true;
  }

  // Every overlay write (what a run changed), for the conformance dump.
  written() {
    const out = {};
    for (const [k, f] of this.files) if (!f.served) out[k] = dec.decode(f.bytes);
    return out;
  }

  // env.fs
  makeEnvFs() {
    const self = this;
    const utf8Head = (b, n) => {
      let end = Math.min(n, b.length);
      if (end < b.length) while (end > 0 && (b[end] & 0xc0) === 0x80) end--;
      return dec.decode(b.subarray(0, end));
    };
    return {
      read(p) { return self.text(self.resolve(p, 1)); },
      readAbs(p) { return self.text(self.resolve(p, 1)); },
      readHead(p, n) {
        n = n | 0; if (n <= 0) return null;
        const b = self.bytes(self.resolve(p, 1)); return b ? utf8Head(b, n) : null;
      },
      readTail(p, n) {
        n = n | 0; if (n <= 0) return null;
        const b = self.bytes(self.resolve(p, 1)); if (!b) return null;
        let start = Math.max(0, b.length - n);
        while (start < b.length && (b[start] & 0xc0) === 0x80) start++;
        return dec.decode(b.subarray(start));
      },
      stat(p) {
        const s = self.stat(self.resolve(p, 1));
        if (!s) return null;
        return s.isDir ? { size: 0, mtime: 0, isDir: true, isFile: false }
          : { size: s.size, mtime: s.mtime, isDir: false, isFile: true };
      },
      readDir(p) { const l = self.list(self.resolve(p, 1)); return l ? l.map(e => e.name) : null; },
      readDirStat(p) {
        const l = self.list(self.resolve(p, 1));
        return l ? l.map(e => ({ name: e.name, size: e.isDir ? 0 : e.size, mtime: e.isDir ? 0 : e.mtime, isDir: !!e.isDir, isFile: !e.isDir })) : null;
      },
      write(p, data) { return self.write(self.resolveWrite(p), enc.encode(String(data))); },
      // -> bytes written, or -1 (fs.c js_env_fs_write_bytes).
      writeBytes(p, bytes) {
        if (!bytes || !ArrayBuffer.isView(bytes) && !(bytes instanceof ArrayBuffer)) return -1;
        const b = bytes instanceof ArrayBuffer ? new Uint8Array(bytes)
          : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        return self.write(self.resolveWrite(p), new Uint8Array(b)) ? b.length : -1;
      },
      readBytes(p) {
        const b = self.bytes(self.resolve(p, 1));
        return b && b.length <= 16 * 1024 * 1024 ? new Uint8Array(b) : null;
      },
      unlink(p) { return self.unlink(self.resolveWrite(p)); },
    };
  }
}
