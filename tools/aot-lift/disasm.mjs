// Bun-aware disassembler CLI: one AOT function as an annotated listing, JSON,
// or a side-by-side lift preview (pseudo-op -> JS the rule emits).
//
//   node disasm.mjs BIN FUNC [--json] [--preview] [--mode pair|big] [--opt]
//                   [--trace PREFIX] [--raw]
//
// FUNC: a code offset (0x...) inside the function, or #N (function index).
// --trace overlays aotcalltrace.c counts (per instruction, per block, call
// sites, mid-function entries = resume points / handlers). --raw drops the
// pseudo-op grouping. Undecoded words are listed as `.unknown` and counted.
// Output describes the program given; keep it out of version control when
// that program is not yours.
import { Image } from './aotimage.mjs';
import { format } from './arm64-decode.mjs';
import { Fn, classify, cfgExtras, pseudoOps, stubKind, branchTarget } from './bunops.mjs';
import { liftFunction } from './aotlift.mjs';
import { loadTrace, Overlay } from './trace.mjs';

const hex = (v) => '0x' + v.toString(16);

function main() {
  const args = process.argv.slice(2);
  const flag = (k) => args.includes(k);
  const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
  if (args.length < 2) { console.error('usage: disasm.mjs BIN FUNC [--json] [--preview] [--mode pair|big] [--opt] [--trace PREFIX] [--raw]'); process.exit(2); }
  const img = Image.open(args[0]);
  const starts = img.starts();
  const f = args[1].startsWith('#') ? +args[1].slice(1) : img.functionAt(parseInt(args[1], 16));
  const start = starts[f], end = img.functionEnd(f);
  const ov = opt('--trace', null) ? new Overlay(loadTrace(opt('--trace'))) : null;
  const ss = new Set(starts), isStub = (t) => img.isStub(t);
  const fn = new Fn(img, start, end);
  const { cls, meta } = classify(fn, ss, isStub);
  const cfg = fn.cfg, ex = cfgExtras(cfg);
  const resume = new Set(ov ? ov.entriesInside(start, end).map((e) => e[0]) : []);
  const pops = pseudoOps(fn, cls, img, { resume });
  let L = null;
  if (flag('--preview') || flag('--json')) [, L] = liftFunction(img, start, end, ss, isStub, opt('--mode', 'pair'), { opt: flag('--opt') });
  const flags = img.flagNames(img.functionFlags()[f]);
  const loopHeads = new Set(ex.loops.map((l) => l.head));
  const blockExec = (b) => (ov ? ov.count(fn.ins[cfg.lead[b]].addr) : null);
  const insNote = (i) => {
    const notes = [];
    const t = i.sem.br && i.sem.br.target !== undefined ? i.sem.br.target : null;
    if (t !== null && !fn.idx.has(t)) {
      if (img.isStub(t)) { const sk = stubKind(img, t); notes.push(sk.kind === 'keyed' ? `stub ${sk.family}` : sk.kind === 'slot' ? `runtime slot #${sk.slot}` : `blob+${hex(t - img.stubBlob().lo)}`); }
      else if (ss.has(t)) notes.push(`fn #${img.functionAt(t)}`);
      else if (img.functionAt(t) >= 0) notes.push(`inside fn #${img.functionAt(t)}+${hex(t - starts[img.functionAt(t)])}`);
    }
    if (ov) {
      const c = ov.count(i.addr);
      notes.push(c ? `x${c}` : 'never');
      const s = ov.sites.get(i.addr);
      if (s) for (const e of s.slice(0, 3)) notes.push(`-> ${hex(e.target)} x${e.count}`);
    }
    for (const o of i.ops) if (o.t === 'imm' && o.v >= 0xfffe000000000000n) notes.push('NumberTag');
    return notes.join('; ');
  };

  if (flag('--json')) {
    const out = {
      function: f, start, end, flags, meta, undecoded: fn.unknown, buildId: img.buildId, descriptor: img.desc.descriptor,
      blocks: cfg.lead.map((k0, b) => ({ id: b, k0, k1: cfg.bend[b], succ: cfg.succ[b], preds: ex.preds[b], idom: ex.idom[b], loopHead: loopHeads.has(b), dead: cfg.dead.has(b), exec: blockExec(b) })),
      loops: ex.loops,
      pseudoOps: pops.map((p) => ({ op: p.op, k0: p.k0, k1: p.k1, text: p.text, args: p.args, js: L ? L.perIns.slice(p.k0, p.k1 + 1).filter((x) => x !== null).join('') : undefined })),
      ins: fn.ins.map((i, k) => ({ addr: i.addr, word: i.word, text: format(i), mnemonic: i.mnemonic, cls: cls[k], sem: i.sem, count: ov ? ov.count(i.addr) : undefined })),
      lift: L ? { stats: L.stats, unimpl: L.unimpl } : undefined,
    };
    console.log(JSON.stringify(out, (k, v) => (typeof v === 'bigint' ? '0x' + v.toString(16) : v instanceof Set ? [...v] : v)));
    return;
  }
  const w = (s, n) => (s.length >= n ? s + ' ' : s + ' '.repeat(n - s.length));
  console.log(`; function #${f} [${hex(start)}, ${hex(end)}) ${end - start} bytes, ${fn.ins.length} insns; image ${img.desc.descriptor} build ${img.buildId}`);
  console.log(`; side-table flags: ${flags.join(', ') || 'none'}; blocks ${cfg.lead.length}, loops ${ex.loops.length}, shape guards ${meta.guards}, dead fast-path blocks ${meta.dead_blocks}, undecoded ${fn.unknown}`);
  if (resume.size) console.log(`; entered mid-function (trace): ${[...resume].map(hex).join(' ')}`);
  if (L) console.log(`; lift (${opt('--mode', 'pair')}${flag('--opt') ? ', opt' : ''}): ${L.stats.stack_mode} frame, ${L.unimpl.length} unimplemented`);
  const blockStart = new Map(cfg.lead.map((k, b) => [k, b]));
  const printIns = (k) => {
    const i = fn.ins[k];
    const note = insNote(i);
    console.log(`    ${w(hex(i.addr), 10)}${w(i.word.toString(16).padStart(8, '0'), 9)}${w(format(i), 36)}${note ? '; ' + note : ''}`);
  };
  const printBlock = (k) => {
    if (!blockStart.has(k)) return;
    const b = blockStart.get(k), e = blockExec(b);
    const tags = [`succ ${cfg.succ[b].join(',') || '-'}`, `idom ${ex.idom[b]}`];
    if (loopHeads.has(b)) tags.push('loop head');
    if (cfg.dead.has(b)) tags.push('dead under always-slow');
    if (e !== null) tags.push(e ? (e >= 1000 ? `hot x${e}` : `x${e}`) : 'never executed');
    console.log(`B${b}:  ; ${tags.join('; ')}`);
  };
  if (flag('--raw')) { fn.ins.forEach((_, k) => { printBlock(k); printIns(k); }); return; }
  for (const p of pops) {
    for (let k = p.k0; k <= p.k1; k++) if (blockStart.has(k) && k === p.k0) printBlock(k);
    if (p.text) {
      const js = L ? L.perIns.slice(p.k0, p.k1 + 1).filter((x) => x !== null).join('') : '';
      console.log(`  ${p.text}${js && flag('--preview') ? '\n      => ' + js : ''}`);
    }
    for (let k = p.k0; k <= p.k1; k++) {
      if (k !== p.k0) printBlock(k);
      printIns(k);
      if (!p.text && L && flag('--preview') && L.perIns[k]) console.log(`      => ${L.perIns[k]}`);
    }
  }
}

main();
