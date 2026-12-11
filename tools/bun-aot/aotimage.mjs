// Reader for a Bun AOT image (`BUNAOT01`) inside a compiled executable.
//
// Generic: everything is read from the binary given; no data from any
// particular program is stored here. Version-specific layout facts live in a
// descriptor (bun-<version>-v<format>.json next to this file); an image that no
// descriptor matches is refused.
//
//   node aotimage.mjs BIN header              header + section table
//   node aotimage.mjs BIN starts OUT.u32      function start offsets (code-relative)
//   node aotimage.mjs BIN stubs               keyed stubs: offset, family, form
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { BunMap } from './bunmap.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export function loadDescriptors(dir = HERE) {
  return fs.readdirSync(dir).filter(f => /^bun-.*\.json$/.test(f))
    .map(f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
}

function indexOf(data, s, from = 0) {
  const b = Buffer.from(s, 'latin1');
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).indexOf(b, from);
}

export class Image {
  constructor(data, descriptors = loadDescriptors()) {
    this.data = data;
    this.dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const off = indexOf(data, 'BUNAOT01');
    if (off < 0) throw new Error('no BUNAOT01 image');
    this.off = off;
    const fv = this.dv.getUint32(off + 72, true);
    const text = Buffer.from(data.buffer, data.byteOffset, Math.min(data.byteLength, off)).toString('latin1');
    const cands = descriptors.filter(d => d.match.formatVersion === fv);
    let desc = null, build = null;
    for (const d of cands) {
      const m = new RegExp(d.match.buildIdPattern).exec(text);
      if (m) { desc = d; build = m[1]; break; }
    }
    if (!desc) {
      throw new Error(`unknown Bun AOT image: format v${fv}; no descriptor matches (have: ${descriptors.map(d => d.descriptor).join(', ') || 'none'}). Write bun-<version>-v${fv}.json first.`);
    }
    this.desc = desc;
    this.buildId = build;
    this.formatVersion = fv;
    const h = desc.header;
    const q = o => Number(this.dv.getBigUint64(off + o, true));
    this.size = q(h.size); this.codeOffset = q(h.codeOffset); this.codeSize = q(h.codeSize); this.address = q(h.address);
    this.sections = {};
    desc.sections.forEach((n, i) => {
      this.sections[n] = [this.dv.getUint32(off + h.sections + 8 * i, true), this.dv.getUint32(off + h.sections + 8 * i + 4, true)];
    });
    this.nfunctions = this.u32(off + this.sections.Functions[0] + 8);
    this.code = this.address + this.codeOffset;   // link address of code byte 0
    this.codeFile = off + this.codeOffset;          // file offset of code byte 0
    this._starts = null;
  }

  /** FILE.map (written by BUN_JSC_aotMapFilePath at build time), when present, names functions and stubs */
  static open(file, mapFile = file + '.map') {
    const img = new Image(fs.readFileSync(file));
    img.map = BunMap.open(mapFile);
    return img;
  }

  u32(o) { return this.dv.getUint32(o, true); }
  u16(o) { return this.dv.getUint16(o, true); }

  section(name) {
    const [o, n] = this.sections[name];
    return { at: this.off + o, size: n };
  }

  sectionBytes(name) {
    const s = this.section(name);
    return this.data.subarray(s.at, s.at + s.size);
  }

  /** code-relative start offset of every function (monotonic), Uint32Array */
  starts() {
    if (this._starts) return this._starts;
    const n = this.nfunctions, s = this.section('FunctionStarts'), G = this.desc.functionStarts.group;
    const nstepWords = (n + 2) >> 1;
    const stepAt = s.at, groupAt = s.at + nstepWords * 4;
    const out = new Uint32Array(n);
    for (let f = 0; f < n; f++) {
      const g = this.u32(groupAt + 4 * Math.floor(f / G));
      out[f] = g & 0x80000000 ? this.u32(groupAt + 4 * ((g & 0x7fffffff) + f % G)) : g + this.u16(stepAt + 2 * f);
    }
    return (this._starts = out);
  }

  /** function index containing code offset o (or -1) */
  functionAt(o) {
    const st = this.starts();
    let lo = 0, hi = st.length - 1;
    if (o < st[0]) return -1;
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1;
      if (st[m] <= o) lo = m; else hi = m - 1;
    }
    return lo;
  }

  functionEnd(f) {
    const st = this.starts();
    if (f + 1 < st.length) return st[f + 1];
    const fe = this.desc.header.functionsEnd ? this.u32(this.off + this.desc.header.functionsEnd) : 0;
    return fe > st[f] && fe <= this.codeSize ? fe : this.codeSize;
  }

  /** ImageFunctions encoding: side table offset per function */
  sideTableOffsets() {
    const s = this.section('Functions'), n = this.nfunctions;
    const w = i => this.u32(s.at + 4 * i);
    const whole = w(0) === 0xffffffff, head = 3;
    const firstGroup = head + (whole ? n : (n + 1) >> 1);
    const firstList = firstGroup + Math.floor((n + 31) / 32) * 3;
    const out = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      if (whole) { out[i] = w(head + i); continue; }
      const step = this.u16(s.at + head * 4 + 2 * i);
      out[i] = step & 0x8000 ? w(firstList + (step & 0x7fff)) : w(firstGroup + Math.floor(i / 32) * 3 + 2) + step;
    }
    return out;
  }

  /** first side-table byte = ImageFunctionFlag bits, as names */
  functionFlags() {
    const st = this.section('SideTables');
    return Array.from(this.sideTableOffsets(), o => (o < st.size ? this.data[st.at + o] : 0));
  }

  flagNames(bits) {
    return Object.entries(this.desc.functionFlags).filter(([b]) => bits & +b).map(([, n]) => n);
  }

  /** keyed stubs: [{off, family (name), familyIndex, form, key}] sorted by offset */
  stubs() {
    if (this._stubs) return this._stubs;
    const s = this.section('StubAddresses'), K = this.desc.stubKey, fams = this.desc.stubFamilies;
    // keyed offsets are relative to the shared code copy (SharedCodeCopies word 0: 0 in small images,
    // far into the code in big v5 images, which place the copy where every function can reach it)
    const sc = this.sections.SharedCodeCopies, base = sc && sc[1] >= 4 ? this.u32(this.off + sc[0]) : 0;
    this.sharedBase = base;
    const field = (key, [sh, w]) => Number((key >> BigInt(sh)) & ((1n << BigInt(w)) - 1n));
    const out = [];
    for (let i = 0; i < s.size / K.entryBytes; i++) {
      const at = s.at + K.entryBytes * i;
      const key = this.dv.getBigUint64(at, true), off = this.u32(at + 8);
      if (off === 0xffffffff) continue;
      const fi = field(key, K.family) - K.familyBias;
      out.push({ off: off + base, familyIndex: fi, family: fams[fi] || `family${fi}`, form: field(key, K.form),
        imm: field(key, K.hasImmediate) ? field(key, K.immediate) : null, count: field(key, K.count) });
    }
    out.sort((a, b) => a.off - b.off);
    return (this._stubs = out);
  }

  /**
   * the stub blob: a "function" item far larger than any compiled function
   * (>= 1 MiB; v5 images put the shared stubs there), else index -1. The
   * shared code before function 0 (keyed stubs, and all stubs in small v6
   * images) is stub code too: see isStub.
   */
  stubBlob() {
    if (this._blob) return this._blob;
    const st = this.starts();
    let best = 0, bs = 0;
    for (let f = 0; f + 1 < st.length; f++) if (st[f + 1] - st[f] > bs) { bs = st[f + 1] - st[f]; best = f; }
    if (bs < (1 << 20)) return (this._blob = { index: -1, lo: 0, hi: st[0] });
    return (this._blob = { index: best, lo: st[best], hi: st[best + 1] });
  }

  /** is code offset t a stub entry (shared code before function 0, the blob, or keyed) */
  isStub(t) {
    if (t == null) return false;
    if (!this._keyed) this._keyed = new Map(this.stubs().map(s => [s.off, s]));
    const b = this.stubBlob();
    return t < this.starts()[0] || (t >= b.lo && t < b.hi) || this._keyed.has(t) || !!(this.map && this.map.target(t));
  }

  stubAt(t) {
    this.isStub(0);
    return this._keyed.get(t) || null;
  }

  /** NamesOfSites: identifier number of the property a site cache names. u16 per site number; a name
   *  past 0xFFFE is escaped (AOTImageBuilder encodeNamesOfSites): u16[i] = 0xFFFF, then the 32-bit name
   *  as u16[i+1] (low) and u16[i+2] (high); such a site takes three site numbers */
  siteIdentifier(site) {
    const s = this.section('NamesOfSites');
    if (2 * site + 2 > s.size) return null;
    const v = this.u16(s.at + 2 * site);
    if (v !== 0xffff) return v;
    if (2 * site + 6 > s.size) return null;
    return (this.u16(s.at + 2 * site + 2) | (this.u16(s.at + 2 * site + 4) << 16)) >>> 0;
  }

  codeBytes(off, n) {
    return this.data.subarray(this.codeFile + off, this.codeFile + off + n);
  }

  word(off) { return this.u32(this.codeFile + off); }

  /** PT_LOAD segments of the ELF holding the image: [{vaddr, off, filesz, memsz}] */
  segments() {
    const d = this.dv;
    const phoff = Number(d.getBigUint64(0x20, true)), phentsize = d.getUint16(0x36, true), phnum = d.getUint16(0x38, true);
    const out = [];
    for (let k = 0; k < phnum; k++) {
      const p = phoff + k * phentsize;
      if (d.getUint32(p, true) !== 1) continue;
      out.push({ off: Number(d.getBigUint64(p + 8, true)), vaddr: Number(d.getBigUint64(p + 16, true)),
        filesz: Number(d.getBigUint64(p + 32, true)), memsz: Number(d.getBigUint64(p + 40, true)) });
    }
    return out;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [bin, cmd, arg] = process.argv.slice(2);
  const img = Image.open(bin);
  if (cmd === 'header') {
    console.log(`image @file 0x${img.off.toString(16)} v${img.formatVersion} descriptor ${img.desc.descriptor} build ${img.buildId} size ${(img.size / 2 ** 20).toFixed(1)} MiB code 0x${img.code.toString(16)}+0x${img.codeSize.toString(16)} functions ${img.nfunctions}`);
    for (const [n, [o, s]] of Object.entries(img.sections)) console.log(`  ${n.padEnd(22)} 0x${o.toString(16).padStart(8, '0')} ${String(s).padStart(10)}`);
  } else if (cmd === 'starts') {
    const st = img.starts();
    fs.writeFileSync(arg, Buffer.from(st.buffer, st.byteOffset, st.byteLength));
    console.log('wrote', img.nfunctions, 'starts; code size 0x' + img.codeSize.toString(16));
  } else if (cmd === 'stubs') {
    for (const s of img.stubs()) console.log(`0x${s.off.toString(16)} ${s.family} ${s.form}`);
  } else {
    console.error('usage: aotimage.mjs BIN header|starts OUT|stubs');
    process.exit(2);
  }
}
