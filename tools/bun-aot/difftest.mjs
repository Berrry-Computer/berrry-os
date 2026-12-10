// Differential test oracle: run one AOT function in the JS arm64 interpreter
// (arm64-interp.mjs) with a fake runtime, and write the same scenario for the
// lifted JS (replayed by rt_fake.js).
//
//   node difftest.mjs BIN FUNC_OFF OUTDIR [--seeds N]
//
// Scenario per seed (deterministic, splitmix64): JSValue-shaped random inputs
// in x0..x10, pinned registers x26 (statics), x27 (number tag), x28 (not-cell
// mask), a heap of fake cells whose shape word never matches (so inline
// caches always miss), a statics area of JSValue-shaped words, and the
// image's PT_LOAD segments for constant data. Every branch that leaves the
// function is a call into the fake runtime: it is logged with x0..x10, then x0
// and NZCV are set from a fixed script and control returns to x30. Logged:
// calls, non-stack stores, the end (ret x0 x1 / fault / trap / timeout /
// noreturn / error). The scenario holds the inputs, the pages the oracle
// touched (contents at first touch, so the JS side sees the same bytes) and
// the expected events. Nothing here is specific to one program.
//
// Conventions: a store that faults is not logged (only the fault); an inner
// entry (entry != function start) gets MAGIC as the saved return address in
// its frame record. execute(..., {unicorn: true}) instead reproduces the old
// Unicorn oracle (difftest.py) bit for bit: faulting stores logged, inner
// entries with a zero saved lr, and no 'noreturn' end (its x30 check read V1).
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Cpu, Memory, Fault, Unsupported, M64 } from './arm64-interp.mjs';

export const PAGE = 0x1000n;
export const CELLS = 0x100000000n, NCELLS = 512n;
export const BUTTERFLY = 0x180000000n;
export const STATICS = 0x200000000n;
export const STAT_LO = STATICS - 0x800000n, STAT_HI = STATICS + 0x100000n;
export const STACK_TOP = 0x300000000n, STACK_LO = STACK_TOP - 0x100000n;
export const MAGIC = 0x400000000n;
export const NUMTAG = 0xfffe000000000000n, NOTCELL = 0xfffe000000000002n;
const hex = (v) => BigInt(v).toString(16);

// ------------------------------------------------------------------ PRNG
export class Rng {
  constructor(seed) { this.s = BigInt.asUintN(64, BigInt(seed) * 0x9e3779b97f4a7c15n + 0x632be59bd9b4e019n); }
  next() {
    this.s = BigInt.asUintN(64, this.s + 0x9e3779b97f4a7c15n);
    let z = this.s;
    z = BigInt.asUintN(64, (z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n);
    z = BigInt.asUintN(64, (z ^ (z >> 27n)) * 0x94d049bb133111ebn);
    return z ^ (z >> 31n);
  }
  random() { return Number(this.next() >> 11n) / 2 ** 53; }
  range(n) { return this.next() % BigInt(n); }           // [0, n) as BigInt
  between(a, b) { return BigInt(a) + this.range(BigInt(b) - BigInt(a)); }
  uniform(a, b) { return a + (b - a) * this.random(); }
}

const dv8 = new DataView(new ArrayBuffer(8));
export function jsvalue(rng) {
  const k = rng.random();
  if (k < 0.5) return CELLS + rng.range(NCELLS) * 0x40n;
  if (k < 0.55) return NUMTAG | rng.range(1n << 32n);
  if (k < 0.7) {
    dv8.setFloat64(0, rng.uniform(-1e6, 1e6), true);
    return BigInt.asUintN(64, dv8.getBigUint64(0, true) + (1n << 49n));
  }
  return [0x2n, 0x6n, 0x7n, 0xan, 0x0n][Number(rng.range(5))];
}

const putQ = (b, o, v) => new DataView(b.buffer, b.byteOffset).setBigUint64(o, BigInt.asUintN(64, v), true);

// per-page generators: content is a function of (seed, page) only, so pages can be made lazily
function cellPage(seed) {
  return (pa, b) => {
    for (let o = 0n; o < PAGE; o += 0x40n) {
      const c = (pa + o - CELLS) / 0x40n;
      if (c >= NCELLS) break;
      const r = new Rng(BigInt(seed) * 1000003n + c + 1n);
      const at = Number(o), dv = new DataView(b.buffer, b.byteOffset);
      dv.setUint32(at, Number(r.range(1n << 32n)), true);
      b[at + 4] = Number(r.range(256)); b[at + 5] = Number(r.between(1, 64)); b[at + 6] = Number(r.range(256)); b[at + 7] = Number(r.range(256));
      dv.setBigUint64(at + 8, BUTTERFLY + c * 0x100n, true);
      dv.setUint32(at + 16, 0xffffffff, true);
      for (let q = 0x10; q < 0x40; q += 8) putQ(b, at + q, jsvalue(r));
    }
  };
}
function valuePage(seed, salt) {
  return (pa, b) => {
    const r = new Rng(BigInt(seed) * 7919n + BigInt(salt) * 0x1000000n + (pa >> 12n));
    for (let o = 0; o < 4096; o += 8) putQ(b, o, jsvalue(r));
  };
}
function segPage(img, seg) {
  return (pa, b) => {
    const p = Number(pa), lo = seg.vaddr, end = lo + seg.filesz;
    const s = Math.max(p, lo), e = Math.min(p + 4096, end);
    if (e > s) b.set(img.data.subarray(seg.off + (s - lo), seg.off + (e - lo)), s - p);
  };
}

function mapSegments(img, mem) {
  for (const s of img.segments()) mem.region(BigInt(s.vaddr), BigInt(s.vaddr) + BigInt(s.memsz), segPage(img, s));
}

// the shared core: run from entryAddr with regs/sp/script on mem; returns {events, insns, snap}
function core(img, mem, regs, sp, script, fstart, fend, entryAddr, maxInsns, unicorn = false) {
  const code = BigInt(img.code), lo = code + BigInt(fstart), hi = code + BigInt(fend);
  const events = [];
  let end = null, n = 0, k = 0;
  const snap = new Map();
  const touch = (addr, size) => {
    for (const p of new Set([addr & ~(PAGE - 1n), (addr + BigInt(size) - 1n) & ~(PAGE - 1n)])) {
      if (!snap.has(p) && mem.mapped(p)) snap.set(p, Uint8Array.from(mem.page(p)));
    }
  };
  const onStack = (a) => a >= STACK_LO && a < STACK_TOP + 0x1000n;
  let cpu;
  const hooks = {
    code(pc) {
      const a = BigInt(pc);
      // an unmapped target faults on fetch before any code hook (as in Unicorn)
      if (!mem.mapped(a)) throw new Fault(a, 'fetch');
      n++;
      if (n > maxInsns) { end = ['timeout']; return 'stop'; }
      if (a === MAGIC) { end = ['ret', hex(cpu.X[0]), hex(cpu.X[1])]; return 'stop'; }
      if (a >= lo && a < hi) {
        const w = Number(mem.ld(a, 4));
        if ((w & 0xffff0000) === 0 || (w >>> 21) === 0x6a1) { end = ['trap', Number(a - code)]; return 'stop'; }
        return undefined;
      }
      events.push(['call', a >= code ? Number(a - code) : Number(a)].concat(cpu.X.slice(0, 11).map(hex)));
      k++;
      if (!unicorn && cpu.X[30] - code === BigInt(fend)) { end = ["noreturn"]; return "stop"; }
      const [v, nz] = script[(k - 1) % script.length];
      cpu.X[0] = v;
      cpu.nzcv = nz;
      cpu.pc = Number(cpu.X[30]);
      return 'redirect';
    },
    read(addr, size) { if (!onStack(addr)) touch(addr, size); },
    write(addr, size, v) {
      if (!onStack(addr) && (unicorn || (mem.mapped(addr) && mem.mapped(addr + BigInt(size) - 1n)))) { touch(addr, size); events.push(['st', hex(addr), size, hex(v)]); }
    },
  };
  cpu = new Cpu(mem, hooks);
  for (let r = 0; r < 31; r++) cpu.X[r] = regs[r];
  cpu.SP = sp;
  cpu.pc = Number(entryAddr);
  // an inner entry (resume point / handler) runs in a frame the prologue never
  // built: give its frame record a return address, so the epilogue's ret lands on MAGIC
  if (!unicorn && entryAddr !== lo && regs[29] >= STACK_LO && regs[29] + 16n <= STACK_TOP) mem.st(regs[29] + 8n, 8, MAGIC);
  try {
    cpu.run();
  } catch (e) {
    if (e instanceof Fault) { if (!end) end = ['fault', hex(e.addr)]; }
    else if (e instanceof Unsupported) { if (!end) end = ['error', e.message]; }
    else throw e;
  }
  events.push(end || ['none']);
  return { events, insns: n, snap, cpu };
}

export class Oracle {
  constructor(img) { this.img = img; }

  run(fstart, fend, seed, { maxInsns = 200000, entry = null, spd = 0, fpd = null } = {}) {
    const img = this.img, rng = new Rng(seed);
    const mem = new Memory();
    mapSegments(img, mem);
    mem.region(CELLS, CELLS + NCELLS * 0x40n, cellPage(seed));
    mem.region(BUTTERFLY, BUTTERFLY + NCELLS * 0x100n, valuePage(seed, 1));
    mem.region(STAT_LO, STAT_HI, valuePage(seed, 2));
    mem.region(STACK_LO, STACK_TOP + 0x1000n, null);
    mem.region(MAGIC, MAGIC + PAGE, null);
    const regs = new Array(31).fill(0n);
    for (let r = 0; r < 11; r++) regs[r] = jsvalue(rng);
    for (let r = 11; r < 26; r++) regs[r] = r >= 19 ? jsvalue(rng) : rng.range(1n << 64n);
    const sp0 = STACK_TOP - 0x200n;
    regs[26] = STATICS; regs[27] = NUMTAG; regs[28] = NOTCELL;
    regs[29] = fpd === null ? STACK_TOP - 0x100n : sp0 + BigInt(fpd);
    regs[30] = MAGIC;
    const script = [];
    for (let i = 0; i < 256; i++) script.push([jsvalue(rng), Number(rng.range(16))]);
    const ent = BigInt(img.code) + BigInt(entry === null ? fstart : entry);
    const r = core(img, mem, regs, sp0 + BigInt(spd), script, fstart, fend, ent, maxInsns);
    const pages = {};
    for (const [p, b] of [...r.snap.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) pages[hex(p)] = Buffer.from(b).toString('hex');
    const sc = {
      seed, code: img.code, sp0: '0x' + hex(sp0), regs: Object.fromEntries(regs.map((v, i) => [String(i), hex(v)])),
      sp: hex(STACK_TOP - 0x200n), script: script.map(([v, nz]) => [hex(v), nz]), pages, events: r.events, insns: r.insns,
    };
    if (entry !== null) Object.assign(sc, { entry, spd, fpd });
    return sc;
  }
}

/** re-run a scenario (same JSON shape Oracle.run writes); returns {events, insns} */
export function execute(img, sc, fstart, fend, { maxInsns = 200000, entry = sc.entry ?? null, spd = sc.spd ?? 0, unicorn = false } = {}) {
  const mem = new Memory();
  for (const [p, h] of Object.entries(sc.pages || {})) {
    const k = Memory.key(BigInt('0x' + p));
    mem.pages.set(k, Uint8Array.from(Buffer.from(h, 'hex')));
  }
  mapSegments(img, mem);
  for (const [a, b] of [[CELLS, CELLS + NCELLS * 0x40n], [BUTTERFLY, BUTTERFLY + NCELLS * 0x100n], [STAT_LO, STAT_HI],
    [STACK_LO, STACK_TOP + 0x1000n], [MAGIC, MAGIC + PAGE]]) mem.region(a, b, null);
  const regs = new Array(31).fill(0n);
  for (const [r, v] of Object.entries(sc.regs)) regs[+r] = BigInt('0x' + v);
  const script = sc.script.map(([v, nz]) => [BigInt('0x' + v), nz]);
  const ent = BigInt(img.code) + BigInt(entry === null ? fstart : entry);
  const r = core(img, mem, regs, BigInt(sc.sp0) + BigInt(spd), script, fstart, fend, ent, maxInsns, unicorn);
  return { events: r.events, insns: r.insns };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { Image } = await import('./aotimage.mjs');
  const [bin, foff, outdir] = process.argv.slice(2);
  const si = process.argv.indexOf('--seeds');
  const seeds = si > 0 ? +process.argv[si + 1] : 8;
  const img = Image.open(bin);
  const f = img.functionAt(Number(foff));
  const a = img.starts()[f], b = img.functionEnd(f);
  const o = new Oracle(img);
  fs.mkdirSync(outdir, { recursive: true });
  for (let s = 0; s < seeds; s++) {
    const r = o.run(a, b, s);
    fs.writeFileSync(path.join(outdir, `${s}.json`), JSON.stringify(r));
    console.log(s, JSON.stringify(r.events[r.events.length - 1].slice(0, 2)), 'calls', r.events.filter((e) => e[0] === 'call').length, 'insns', r.insns);
  }
}
void M64;
