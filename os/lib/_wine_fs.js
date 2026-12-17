// berrry.wine: the guest's file-system imports beyond open/read/write/find
// (lib/_wine.js keeps those and the VFS model: self.files, self.dirs,
// self.deleted, persistence). Each one follows wine-assembly lib/filesystem.js
// (the host bridge) and its VirtualFS methods: the same return conventions
// (BOOL, Win32 error code, or "+handle / -error / 0 = not ours"), the same
// error codes, the WAT sets GetLastError from them.
//
//   require('_wine_fs').install(self, imports, k)   k: helpers from _wine.js
//
// Paths named *WA are wasm addresses (the WAT translated them), *GA guest
// addresses (written a page at a time through k.writeGuest).

function install(self, imports, k) {
  var e = function () { return self.exports; };
  function str(wa, wide) { return wa ? k.guestPath(wa, wide & 1) : ''; }
  function abs(p) { return k.fullPath(p).toUpperCase().replace(/\\+$/, ''); }
  function writeStr(ga, s, wide) { k.writeGuest(ga >>> 0, k.encodeStr(s, wide & 1)); return s.length; }
  function rd32(ga) { k.mem(); return self.dv.getUint32(e().guest_to_wasm(ga >>> 0) >>> 0, true); }
  function nameOf(p) { return p.replace(/\\+$/, '').split('\\').pop(); }

  // ---- the file list ------------------------------------------------------
  // Every file the guest can see, as upper-case full paths: this session's,
  // the saved ones, the app's (opts.listFiles), less the deleted.
  function allFiles() {
    var out = {}, i, l;
    for (var p in self.files) if (/^[A-Z]:\\/.test(p) && !self.deleted[p]) out[p] = 1;
    l = (k.persist && k.persist.list ? k.persist.list() : []).concat(k.opts.listFiles ? k.opts.listFiles() : []);
    for (i = 0; i < l.length; i++) { var u = l[i].p.toUpperCase(); if (!self.deleted[u]) out[u] = 1; }
    return Object.keys(out);
  }
  function allDirs() {
    var out = {}, f = allFiles(), d;
    for (d in self.dirs) out[d] = 1;
    for (var i = 0; i < f.length; i++) for (d = k.parentOf(f[i]); d.indexOf('\\') > 0; d = k.parentOf(d)) out[d] = 1;
    return Object.keys(out);
  }
  function fileAt(p) { var f = k.lookupFile(p); return f && !self.deleted[abs(p)] ? f : null; }
  function kind(p) { return fileAt(p) ? 'file' : k.isDir(abs(p)) ? 'dir' : ''; }
  // Drop every alias of an entry (lookupFile caches under the path asked for).
  function unlink(f, at) {
    for (var key in self.files) if (self.files[key] === f) delete self.files[key];
    self.deleted[at] = 1;
    k.persistMark({ path: at }, true);
  }
  function place(f, at, path) {
    self.files[at] = f; f.path = at;
    f.name = nameOf(k.fullPath(path));
    delete self.deleted[at];
    k.ensureDirs(k.parentOf(at));
    k.persistMark(f);
  }

  // ---- change notifications (FindFirstChangeNotification) -----------------
  // The WAT makes the event; the VFS keeps the watch and signals it on a
  // matching change, FindNext rearms it (the web's VirtualFS). The event is
  // only signalled where the host can also reset it (threads.setEvent and
  // resetEvent); elsewhere a watched directory never reports a change.
  self.watches = {};
  var N = k.opts.native && k.opts.native.threads || null;
  function notify(p, filter) {
    var at = abs(p);
    for (var h in self.watches) {
      var w = self.watches[h], pre = w.dir + '\\';
      if (!(w.filter & filter) || at === w.dir || at.lastIndexOf(pre, 0) !== 0) continue;
      if (!w.subtree && k.parentOf(at) !== w.dir) continue;
      if (!w.armed) { w.pending = true; continue; }
      w.armed = false;
      if (N && N.setEvent && N.resetEvent) N.setEvent(+h);
    }
  }
  self.fsNotify = notify;
  imports.fs_register_change_notification = function (handle, pathWA, subtree, filter, wide) {
    var d = abs(str(pathWA, wide));
    handle >>>= 0;
    if (!handle || self.watches[handle] || !k.isDir(d)) return 0;
    self.watches[handle] = { dir: d, subtree: !!subtree, filter: filter >>> 0, armed: true, pending: false };
    return 1;
  };
  imports.fs_next_change_notification = function (handle) {
    var w = self.watches[handle >>> 0];
    if (!w) return 0;
    if (N && N.resetEvent) N.resetEvent(handle >>> 0);
    if (w.pending) { w.pending = false; w.armed = false; if (N && N.setEvent && N.resetEvent) N.setEvent(handle >>> 0); }
    else w.armed = true;
    return 1;
  };
  imports.fs_close_change_notification = function (handle) {
    if (!self.watches[handle >>> 0]) return 0;
    delete self.watches[handle >>> 0];
    return 1;
  };

  // ---- paths ---------------------------------------------------------------
  // SetFileAttributes: any value, kept on the entry (not persisted, as the
  // web's); a directory accepts it and keeps 0x10.
  imports.fs_set_file_attributes = function (pathWA, attrs, wide) {
    var p = str(pathWA, wide), f = p && fileAt(p);
    if (f) { if (f.attrs !== attrs) { f.attrs = attrs >>> 0; notify(p, 4); } return 1; }
    if (p && k.isDir(abs(p))) { notify(p, 4); return 1; }
    return 0;
  };
  imports.fs_delete_file = function (pathWA, wide) {
    var p = str(pathWA, wide), f = p && fileAt(p);
    if (!f) return 0;
    unlink(f, abs(p));
    k.persistFlush();
    notify(p, 1);
    return 1;
  };
  // CreateDirectory: fails on a directory (or file) already there; makes
  // the parents (the web's dirs.add of the parent).
  imports.fs_create_directory = function (pathWA, wide) {
    var p = str(pathWA, wide), d = abs(p);
    if (!p || k.isDir(d) || fileAt(p)) return 0;
    k.ensureDirs(d);
    notify(p, 2);
    return 1;
  };
  // RemoveDirectory: an empty directory only (a drive root never).
  imports.fs_remove_directory = function (pathWA, wide) {
    var p = str(pathWA, wide), d = abs(p);
    if (!p || /^[A-Z]:$/.test(d) || !k.isDir(d) || k.listDir(d).length) return 0;
    delete self.dirs[d];
    notify(p, 2);
    return 1;
  };
  // MoveFile: a file, onto any name (an existing target is replaced, as the
  // web's VirtualFS.moveFile does).
  imports.fs_move_file = function (srcWA, dstWA, wide) {
    var s = str(srcWA, wide), d = str(dstWA, wide), f = s && fileAt(s);
    if (!f || !d) return 0;
    var from = abs(s), to = abs(d);
    if (from !== to) {
      var old = self.files[to];
      if (old && old !== f) unlink(old, to);
      unlink(f, from);
      place(f, to, d);
    } else f.name = nameOf(k.fullPath(d));
    k.persistFlush();
    notify(s, 1); notify(d, 1);
    return 1;
  };
  function copyEntry(f, path) {
    var to = abs(path);
    var c = { bytes: f.bytes.lazy ? f.bytes : f.bytes.slice(), attrs: f.attrs };
    var t = k.times(f);
    c.ct = t[0]; c.at = t[1]; c.wt = t[2];
    var old = self.files[to];
    if (old) unlink(old, to);
    place(c, to, path);
    return c;
  }
  imports.fs_copy_file = function (srcWA, dstWA, failIfExists, wide) {
    var s = str(srcWA, wide), d = str(dstWA, wide), f = s && fileAt(s);
    if (!f || !d) return 0;
    if (failIfExists && fileAt(d)) return 0;
    copyEntry(f, d);
    k.persistFlush();
    notify(d, 1 | 0x10);
    return 1;
  };
  imports.fs_get_temp_path = function (bufSize, bufGA, wide) {
    var t = 'C:\\WINDOWS\\TEMP\\';
    if ((bufSize >>> 0) <= t.length) return t.length + 1;
    return writeStr(bufGA, t, wide);
  };
  // GetTempFileName: <dir>\<prefix><hex>.tmp; uUnique 0 picks the next free
  // number and creates the file (the web's getTempFileName).
  var tempCounter = 1;
  imports.fs_get_temp_file_name = function (pathWA, prefixWA, unique, bufGA, wide) {
    var dir = str(pathWA, wide).replace(/\\+$/, ''), prefix = prefixWA ? str(prefixWA, wide) : 'tmp';
    var name, n = unique >>> 0;
    if (n) name = dir + '\\' + (prefix || 'tmp') + n.toString(16) + '.tmp';
    else {
      do { n = tempCounter++; name = dir + '\\' + (prefix || 'tmp') + n.toString(16) + '.tmp'; } while (fileAt(name));
      place(k.newEntry(k.fullPath(name)), abs(name), name);
      notify(name, 1 | 0x10);
    }
    writeStr(bufGA, name, wide);
    return n;
  };
  imports.fs_get_short_path_name = function (longWA, shortGA, bufSize, wide) {
    var l = str(longWA, wide);
    if (!shortGA || (bufSize >>> 0) <= l.length) return l.length + 1;
    return writeStr(shortGA, l, wide);
  };
  // SearchPath: lpPath's ';' list, then the current, system and Windows
  // directories; then the web's 8.3 fallback (a long stem cut down to 3).
  function attrsOf(p) {
    var f = fileAt(p);
    return f ? (f.attrs || 0x80) : k.isDir(abs(p)) ? 0x10 : -1;
  }
  imports.fs_search_path = function (pathWA, fileNameWA, extWA, bufLen, bufGA, filePartGA, wide) {
    var orig = fileNameWA ? str(fileNameWA, wide) : '';
    if (!orig) return 0;
    var names = [orig];
    if (extWA && orig.indexOf('.') < 0) { var ext = str(extWA, wide); if (ext) names.push(orig + (ext.charAt(0) === '.' ? ext : '.' + ext)); }
    var m = /^(.+?)(\.[^.\\\/]+)\2$/.exec(orig);
    if (m) names.push(m[1] + m[2]);
    var cwd = k.getCwd(), pathDirs = (pathWA ? str(pathWA, wide) : '').split(';')
      .map(function (d) { return d.trim().replace(/\\+$/, ''); }).filter(Boolean);
    var cands = [], i, j;
    names.forEach(function (nm) { pathDirs.forEach(function (d) { cands.push(d + '\\' + nm); }); });
    names.forEach(function (nm) {
      cands.push(nm, cwd.replace(/\\$/, '') + '\\' + nm, 'C:\\WINDOWS\\SYSTEM\\' + nm, 'C:\\WINDOWS\\' + nm);
    });
    function hit(full) {
      if (bufGA && full.length + 1 > (bufLen >>> 0)) return full.length + 1;
      if (bufGA) writeStr(bufGA, full, wide);
      if (filePartGA) e().guest_write32(filePartGA >>> 0, (bufGA >>> 0) + (full.lastIndexOf('\\') + 1) * (wide & 1 ? 2 : 1));
      return full.length;
    }
    function tryCand(c) { var a = attrsOf(c); return a !== -1 && !(a & 0x10) ? k.fullPath(c) : null; }
    for (i = 0; i < cands.length; i++) { var full = tryCand(cands[i]); if (full) return hit(full); }
    for (i = 0; i < names.length; i++) {
      var nm = names[i], dot = nm.lastIndexOf('.');
      if (dot <= 0) continue;
      var stem = nm.slice(0, dot), ex = nm.slice(dot);
      var dirs = ['', 'C:\\WINDOWS\\SYSTEM\\', 'C:\\WINDOWS\\', cwd.replace(/\\$/, '') + '\\'].concat(pathDirs.map(function (d) { return d + '\\'; }));
      for (var n = stem.length - 1; n >= 3; n--) {
        var cut = stem.slice(0, n).replace(/[-._ ]+$/, '');
        if (cut.length < 3) break;
        for (j = 0; j < dirs.length; j++) { var f2 = tryCand(dirs[j] + cut + ex); if (f2) return hit(f2); }
      }
    }
    return 0;
  };
  // FileTimeToSystemTime (UTC), the web's: false for a time Date cannot hold.
  imports.fs_filetime_to_systemtime = function (ftGA, stGA) {
    var lo = rd32(ftGA), hi = rd32((ftGA >>> 0) + 4);
    var d = new Date(Math.floor((hi * 4294967296 + lo) / 10000) - 11644473600000);
    if (isNaN(d.getTime())) return 0;
    var b = new Uint8Array(16), dv = new DataView(b.buffer);
    [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDay(), d.getUTCDate(), d.getUTCHours(),
      d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()].forEach(function (v, i) { dv.setUint16(i * 2, v, true); });
    k.writeGuest(stGA >>> 0, b);
    return 1;
  };

  // ---- handles -------------------------------------------------------------
  function rec(h) { return self.handles[h]; }
  imports.fs_flush_file_buffers = function (h) {
    var o = rec(h);
    if (!o) return 6;                                    // ERROR_INVALID_HANDLE
    if (!(k.fileAccessMask(o.access) & 2)) return 5;     // ERROR_ACCESS_DENIED
    if (o.file.persistDirty) k.persistFlush();
    return 0;
  };
  // DuplicateHandle of a file: a second handle on the same record (shared
  // seek position, never more access than the source). -> the handle, a
  // negative Win32 error, or 0 when the handle is not a file (the WAT then
  // duplicates it as itself). options: 1 CLOSE_SOURCE, 2 SAME_ACCESS.
  imports.fs_duplicate_handle = function (h, access, inherit, options, sameProcess) {
    var o = rec(h), nh;
    if (!o && self.mappings[h]) {
      if (options & ~3) return -87;
      nh = self.nextHandle++; self.mappings[nh] = self.mappings[h];
      if (options & 1) imports.fs_close_handle(h);
      return nh;
    }
    if (!o) return 0;
    var finish = function (v) { if (options & 1) imports.fs_close_handle(h); return v; };
    if (sameProcess === 0) return finish(-6);
    if (options & ~3) return finish(-87);
    var want = options & 2 ? o.access : access >>> 0;
    if (k.fileAccessMask(want) & ~k.fileAccessMask(o.access)) return finish(-5);
    nh = self.nextHandle++;
    self.handles[nh] = o; o.refs++;
    return finish(nh);
  };
  imports.fs_duplicate_mapping_result = function (h, access, inherit, options, resultWA) {
    var sec = self.mappings[h], nh = 0, err = 0;
    if (!sec) err = 6;
    else if (options & ~3) err = 87;
    else { nh = self.nextHandle++; self.mappings[nh] = sec; }
    if (sec && (options & 1)) imports.fs_close_handle(h);
    k.mem(); self.dv.setUint32(resultWA >>> 0, nh >>> 0, true);
    return err;
  };
  // LockFile / UnlockFile: exclusive byte ranges per open file; an unlock
  // must name the exact range its owner (the handle's record) locked.
  imports.fs_lock_file = function (h, offLo, offHi, lenLo, lenHi, unlock) {
    var o = rec(h), f = o && o.file;
    if (!f) return 6;
    if (!(k.fileAccessMask(o.access) & 3)) return 5;
    var start = (offHi >>> 0) * 4294967296 + (offLo >>> 0), end = start + (lenHi >>> 0) * 4294967296 + (lenLo >>> 0);
    var ls = f.locks || (f.locks = []), i;
    if (unlock) {
      for (i = 0; i < ls.length; i++) if (ls[i].owner === o && ls[i].start === start && ls[i].end === end) {
        var l = ls.splice(i, 1)[0], oi = o.locks.indexOf(l);
        if (oi >= 0) o.locks.splice(oi, 1);
        return 0;
      }
      return 158;                                        // ERROR_NOT_LOCKED
    }
    for (i = 0; i < ls.length; i++) if (ls[i].start < end && start < ls[i].end) return 33;   // ERROR_LOCK_VIOLATION
    var lock = { start: start, end: end, owner: o, file: f };
    ls.push(lock); (o.locks || (o.locks = [])).push(lock);
    return 0;
  };
  // GetFileInformationByHandle: BY_HANDLE_FILE_INFORMATION (52 bytes).
  var nextId = 1;
  imports.fs_file_information = function (h, infoGA) {
    var o = rec(h), f = o && o.file;
    if (!f) return 6;
    var t = k.times(f), n = f.bytes.length;
    if (!f.id) f.id = nextId++;
    var w = [f.attrs || 0x80, t[0].lo, t[0].hi, t[1].lo, t[1].hi, t[2].lo, t[2].hi,
      0x12345678, Math.floor(n / 4294967296), n >>> 0, 1, 0, f.id];
    var b = new Uint8Array(52), dv = new DataView(b.buffer);
    w.forEach(function (v, i) { dv.setUint32(i * 4, v >>> 0, true); });
    k.writeGuest(infoGA >>> 0, b);
    return 0;
  };
  // GetFileTime / SetFileTime: the entry's own times; setting needs
  // FILE_WRITE_ATTRIBUTES, and 0xFFFFFFFF:0xFFFFFFFF leaves a time as it is.
  imports.fs_file_time = function (h, set, cGA, aGA, wGA) {
    var o = rec(h), f = o && o.file;
    if (!f) return 6;
    var t = k.times(f), gas = [cGA, aGA, wGA], keys = ['ct', 'at', 'wt'], i;
    if (set) {
      if (!(k.fileAccessMask(o.access) & 0x100)) return 5;
      for (i = 0; i < 3; i++) {
        if (!gas[i]) continue;
        var v = { lo: rd32(gas[i]), hi: rd32((gas[i] >>> 0) + 4) };
        if (v.lo === 0xFFFFFFFF && v.hi === 0xFFFFFFFF) continue;
        f[keys[i]] = v;
      }
      k.persistMark(f);
      return 0;
    }
    for (i = 0; i < 3; i++) if (gas[i]) {
      var b = new Uint8Array(8), dv = new DataView(b.buffer);
      dv.setUint32(0, t[i].lo >>> 0, true); dv.setUint32(4, t[i].hi >>> 0, true);
      k.writeGuest(gas[i] >>> 0, b);
    }
    return 0;
  };
  // CRT descriptors opened by fs_crt_open: query bits known 1, read 2,
  // write 4, _O_BINARY 8, _O_TEXT 16, default translation 32, append 64.
  function canData(o, write) { return (o.access & (write ? 0x50000006 : 0x90000001)) !== 0; }
  imports.fs_crt_descriptor_query = function (h) {
    var o = rec(h);
    if (!o || o.crtOpenFlags === undefined) return 0;
    var fl = o.crtOpenFlags;
    return 1 | (canData(o, false) ? 2 : 0) | (canData(o, true) ? 4 : 0) |
      (fl & 0x8000 ? 8 : fl & 0x4000 ? 16 : 32) | (fl & 8 ? 64 : 0);
  };
  // _fdopen's adoption: errno (9 EBADF, 22 EINVAL, 13 EACCES), or -1 for a
  // translation / append mode the CRT does not support.
  imports.fs_crt_descriptor_adopt = function (h, rights, append, owner) {
    var st = imports.fs_crt_descriptor_query(h);
    if (!st) return 9;
    if (!owner || [2, 4, 6].indexOf(rights) < 0 || (append !== 0 && append !== 1)) return 22;
    if (!(st & 8) || (append && !(st & 64))) return -1;
    if ((st & rights) !== rights) return 13;
    var o = rec(h);
    if (o.crtStreamOwner !== undefined) return 22;
    o.crtStreamOwner = owner >>> 0;
    return 0;
  };

  // ---- SHFileOperation -------------------------------------------------------
  // FO_MOVE 1, FO_COPY 2, FO_DELETE 3, FO_RENAME 4 over the VFS (the web's
  // VirtualFS.shellFileOperation; the shell's dialogs are not shown). From/to
  // are ANSI double-NUL lists. -> 0 or the DE_* code.
  function multiStr(wa) {
    if (!wa) return [];
    var u8 = k.mem(), out = [], p = wa >>> 0, total = 0;
    while (total < 32768 && out.length < 1024) {
      if (!self.u8[p]) return out;
      var s = '';
      for (var i = 0; i < 260 && self.u8[p]; i++, total++) s += String.fromCharCode(self.u8[p++]);
      if (self.u8[p]) return null;
      p++; total++;
      out.push(s);
    }
    return null;
  }
  function children(d) {
    var pre = d + '\\';
    return {
      files: allFiles().filter(function (f) { return f.lastIndexOf(pre, 0) === 0; }),
      dirs: allDirs().filter(function (x) { return x.lastIndexOf(pre, 0) === 0; }),
    };
  }
  function unique(p) {
    if (!kind(p)) return p;
    var par = k.parentOf(p), nm = nameOf(p), dot = nm.lastIndexOf('.');
    var stem = dot > 0 ? nm.slice(0, dot) : nm, ext = dot > 0 ? nm.slice(dot) : '';
    for (var n = 2; n < 10000; n++) { var c = par + '\\' + stem + ' (' + n + ')' + ext; if (!kind(c)) return c.toUpperCase(); }
    return '';
  }
  function expand(raw, filesOnly) {
    var slash = Math.max(raw.lastIndexOf('\\'), raw.lastIndexOf('/'));
    var wild = [raw.indexOf('*'), raw.indexOf('?')].filter(function (i) { return i >= 0; });
    var w = wild.length ? Math.min.apply(null, wild) : -1;
    if (w >= 0 && w <= slash) return null;
    if (w < 0) return kind(raw) ? [abs(raw)] : [];
    var at = abs(raw), dir = k.parentOf(at), pat = nameOf(at) === '*.*' ? '*' : nameOf(at);
    var re = new RegExp('^' + pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
    var found = allFiles().filter(function (f) { return k.parentOf(f) === dir && re.test(nameOf(f)); });
    if (!filesOnly) found = found.concat(allDirs().filter(function (d) { return d !== dir && k.parentOf(d) === dir && re.test(nameOf(d)); }));
    return found.sort();
  }
  function copyPath(src, dst, recursive) {
    var sk = kind(src), dk = kind(dst);
    if (sk === 'file') {
      if (dk === 'dir') return 0x80;                     // DE_FILEDESTISFLD
      copyEntry(fileAt(src), dst); return 0;
    }
    if (sk !== 'dir') return 0x7C;                       // DE_INVALIDFILES
    if (dk === 'file') return 0x7E;                      // DE_FLDDESTISFILE
    var s = abs(src), d = abs(dst);
    if (d.lastIndexOf(s + '\\', 0) === 0) return 0x76;   // DE_DESTSUBTREE
    var ch = children(s), dirs = recursive ? ch.dirs : [], i;
    var files = ch.files.filter(function (f) { return recursive || k.parentOf(f) === s; });
    for (i = 0; i < dirs.length; i++) if (kind(d + dirs[i].slice(s.length)) === 'file') return 0x7E;
    for (i = 0; i < files.length; i++) if (kind(d + files[i].slice(s.length)) === 'dir') return 0x80;
    k.ensureDirs(d);
    dirs.forEach(function (x) { k.ensureDirs(d + x.slice(s.length)); });
    files.forEach(function (f) { copyEntry(fileAt(f), d + f.slice(s.length)); });
    return 0;
  }
  function deletePath(p, recursive) {
    var kd = kind(p);
    if (kd === 'file') { unlink(fileAt(p), abs(p)); return 0; }
    if (kd !== 'dir') return 0x7C;
    var d = abs(p);
    if (/^[A-Z]:$/.test(d)) return 0x74;                // DE_ROOTDIR
    var ch = children(d);
    ch.files.filter(function (f) { return recursive || k.parentOf(f) === d; })
      .forEach(function (f) { unlink(fileAt(f), f); });
    if (!recursive && ch.dirs.length) return 0x402;
    ch.dirs.forEach(function (x) { delete self.dirs[x]; self.deleted[x] = 1; });
    delete self.dirs[d]; self.deleted[d] = 1;
    return 0;
  }
  function movePath(src, dst, recursive) {
    var sk = kind(src), dk = kind(dst);
    if (sk === 'file') {
      if (dk === 'dir') return 0x80;
      var f = fileAt(src), old = self.files[abs(dst)];
      if (old && old !== f) unlink(old, abs(dst));
      unlink(f, abs(src)); place(f, abs(dst), dst);
      return 0;
    }
    if (sk !== 'dir') return 0x7C;
    if (dk === 'file') return 0x7E;
    var s = abs(src), d = abs(dst);
    if (d.lastIndexOf(s + '\\', 0) === 0) return 0x76;
    var ch = children(s);
    if (!recursive && (ch.files.length || ch.dirs.length)) return 0x402;
    return copyPath(s, d, recursive) || deletePath(s, recursive);
  }
  function shellOp(func, from, to, flags) {
    var bad = function (l) { return l.some(function (p) { return !p || p.length >= 260; }); };
    if ([1, 2, 3, 4].indexOf(func) < 0 || !from.length || bad(from) || bad(to)) return 0x7C;
    var sources = [], i;
    for (i = 0; i < from.length; i++) {
      var x = expand(from[i], !!(flags & 0x80));
      if (!x || !x.length) return 0x7C;
      x.forEach(function (s) { if (sources.indexOf(s) < 0) sources.push(s); });
    }
    var recursive = !(flags & 0x1000), r;
    if (func === 3) {
      if (to.length) return 0x7C;
      for (i = 0; i < sources.length; i++) if ((r = deletePath(sources[i], recursive))) return r;
      return 0;
    }
    if (func === 4) {
      if (sources.length !== 1 || to.length !== 1) return 0x72;
      var t = abs(to[0]);
      if (k.parentOf(sources[0]) !== k.parentOf(t)) return 0x73;
      if (sources[0] === t) return 0x71;
      if (kind(t) && (flags & 8)) t = unique(t);
      if (!t) return 0x402;
      return movePath(sources[0], t, recursive);
    }
    if (!to.length) return 0x7C;
    var pairs = [];
    if (flags & 1) {                                     // FOF_MULTIDESTFILES
      if (to.length !== sources.length) return 0x7A;
      for (i = 0; i < sources.length; i++) pairs.push([sources[i], abs(to[i])]);
    } else {
      if (to.length !== 1) return 0x7A;
      var dest = abs(to[0]), dk = kind(dest);
      var isD = dk === 'dir' || /[\\\/]$/.test(to[0]) || sources.length > 1;
      if (sources.length > 1 && dk === 'file') return 0x72;
      if (isD && !dk) k.ensureDirs(dest);
      sources.forEach(function (s) { pairs.push([s, isD ? dest + '\\' + nameOf(s) : dest]); });
    }
    for (i = 0; i < pairs.length; i++) {
      var s0 = pairs[i][0], t0 = pairs[i][1];
      if (s0 === t0) return 0x71;
      if (kind(t0) && (flags & 8)) t0 = unique(t0);
      if (!t0) return 0x402;
      if ((r = func === 1 ? movePath(s0, t0, recursive) : copyPath(s0, t0, recursive))) return r;
    }
    return 0;
  }
  imports.fs_shell_file_operation = function (fromWA, toWA, func, flags) {
    var from = multiStr(fromWA), to = multiStr(toWA);
    if (!from || !to) return 0x7C;
    var r = shellOp(func >>> 0, from, to, flags >>> 0);
    k.persistFlush();
    return r;
  };
}

module.exports = { install: install };
