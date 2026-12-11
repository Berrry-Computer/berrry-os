// Name the Bun JS builtin functions (Array.prototype.filter, ...) compiled into an AOT image that has no
// function records (format v5 images ship no map), by matching their code against the same builtins in
// images we compiled ourselves with the public canary, whose map files name every function.
//
//   node fnmatch.mjs refs OUT.json REF1 [REF2 ...]   builtin function signatures of mapped images (REF + REF.map)
//   node fnmatch.mjs match BIN REFS.json OUT.json [--min 0.9] [--fns F1,F2,...]
//                                                    name the functions of BIN (or only F1..) that match a ref;
//                                                    raise.mjs reads OUT.json with --fnames
//   node fnmatch.mjs check REF REFS.json             precision on a mapped image: REF's own records are the truth
//
// The builtins come from the same Bun sources (src/js/**), and in 2.1.339 they compile to the same code as in
// the canary: Array.prototype.filter's Body is the same 314 instructions in both. A signature is the
// instruction shape sequence (mnemonic + operand kinds; registers, immediates and addresses masked), as one
// hash and as a 3-gram set. Matching: exact hash, else Jaccard >= --min with a 0.1 margin over the next
// different name, among refs whose length is within 10%; a name more than one function takes is dropped. Generic: nothing from any particular program is stored.
import fs from 'fs';
import crypto from 'crypto';
import { Image } from './aotimage.mjs';
import { decode } from './arm64-decode.mjs';

const tok = (i) => i.mnemonic + ':' + i.ops.map((o) => (o.t === 'reg' ? (o.r || 'r')[0] : o.t[0])).join('');

export function signature(img, a, e) {
  const t = [];
  for (; a < e; a += 4) { try { t.push(tok(decode(img.word(a), a))); } catch { t.push('?'); } }
  const g = new Set();
  for (let k = 0; k + 2 < t.length; k++) g.add(t[k] + '|' + t[k + 1] + '|' + t[k + 2]);
  return { n: t.length, hash: crypto.createHash('sha1').update(t.join(' ')).digest('hex').slice(0, 16), grams: g };
}

const jaccard = (A, B) => { let c = 0; for (const x of A) if (B.has(x)) c++; return c / (A.size + B.size - c || 1); };

function builtinRecords(img) {
  const jb = img.desc.jsBuiltins, pre = jb ? jb.sourcePrefix : '/$bun/js/';
  return img.map ? img.map.functions.filter((r) => r && r.source && r.source.startsWith(pre) && r.size > 0) : [];
}

export function buildRefs(paths) {
  const out = new Map();
  for (const p of paths) {
    const img = Image.open(p);
    for (const r of builtinRecords(img)) {
      const key = `${r.source}:${r.name}:${r.kind}`;
      if (out.has(key)) continue;
      const s = signature(img, r.off, r.off + r.size);
      out.set(key, { source: r.source, name: r.name, kind: r.kind, n: s.n, hash: s.hash, grams: [...s.grams] });
    }
  }
  return [...out.values()];
}

export function matchImage(img, refs, { min = 0.9, fns = null } = {}) {
  const R = refs.map((r) => ({ ...r, g: new Set(r.grams) }));
  const byHash = new Map();
  for (const r of R) { const l = byHash.get(r.hash) || []; l.push(r); byHash.set(r.hash, l); }
  const lens = R.map((r) => r.n).sort((a, b) => a - b);
  const near = (n) => { let lo = 0, hi = lens.length; while (lo < hi) { const m = (lo + hi) >> 1; if (lens[m] < n * 0.9) lo = m + 1; else hi = m; } return lo < lens.length && lens[lo] <= n * 1.1; };
  const st = img.starts(), out = {};
  const name = (r) => `${r.source}:${r.name}`;
  const list = fns || Array.from(st.keys());
  for (const f of list) {
    const n = (img.functionEnd(f) - st[f]) / 4;
    if (n < 8 || !near(n)) continue;
    const s = signature(img, st[f], img.functionEnd(f));
    const ex = byHash.get(s.hash);
    if (ex && new Set(ex.map(name)).size === 1) { out[f] = { source: ex[0].source, name: ex[0].name, kind: ex[0].kind, how: 'exact', score: 1 }; continue; }
    let best = null, bs = 0, second = 0;
    for (const r of R) {
      if (r.n < n * 0.9 || r.n > n * 1.1) continue;
      const j = jaccard(s.grams, r.g);
      if (j > bs) { if (best && name(best) !== name(r)) second = bs; best = r; bs = j; }
      else if (best && name(best) !== name(r) && j > second) second = j;
    }
    if (best && bs >= min && bs - second >= 0.1) out[f] = { source: best.source, name: best.name, kind: best.kind, how: 'fuzzy', score: +bs.toFixed(3) };
  }
  // a builtin is compiled once per image: a name several functions take is a common shape (a small generic
  // entry, a coroutine resume) that user code shares, not that builtin (2.1.339: 358 "appendIterable"s)
  const cnt = new Map();
  for (const m of Object.values(out)) { const k = `${m.source}:${m.name}:${m.kind}`; cnt.set(k, (cnt.get(k) || 0) + 1); }
  for (const [f, m] of Object.entries(out)) if (cnt.get(`${m.source}:${m.name}:${m.kind}`) > 1 && !fns) delete out[f];
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, ...a] = process.argv.slice(2);
  const opt = (k, d) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : d; };
  if (cmd === 'refs') {
    const refs = buildRefs(a.slice(1));
    fs.writeFileSync(a[0], JSON.stringify(refs));
    console.log(`${refs.length} builtin functions from ${a.length - 1} images`);
  } else if (cmd === 'match') {
    const img = Image.open(a[0], '/nonexistent.map');
    const refs = JSON.parse(fs.readFileSync(a[1], 'utf8'));
    const fns = opt('--fns', null);
    const t0 = Date.now();
    const out = matchImage(img, refs, { min: +opt('--min', 0.9), fns: fns ? fns.split(',').map(Number) : null });
    fs.writeFileSync(a[2], JSON.stringify({ functions: out }));
    const v = Object.values(out);
    console.log(`${v.length} functions named (${v.filter((x) => x.how === 'exact').length} exact) in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  } else if (cmd === 'check') {
    const img = Image.open(a[0]);
    const refs = JSON.parse(fs.readFileSync(a[1], 'utf8'));
    const truth = new Map(builtinRecords(img).map((r) => [r.index, `${r.source}:${r.name}`]));
    const out = matchImage(img, refs, { min: +opt('--min', 0.9), fns: [...truth.keys()] });
    let ok = 0, bad = 0;
    for (const [f, m] of Object.entries(out)) { if (truth.get(+f) === `${m.source}:${m.name}`) ok++; else { bad++; console.log('wrong', f, truth.get(+f), '->', m.name); } }
    console.log(`named ${ok + bad} of ${truth.size} builtin functions: ${ok} right, ${bad} wrong`);
  } else {
    console.error('usage: fnmatch.mjs refs OUT.json REF... | match BIN REFS.json OUT.json [--min J] [--fns ..] | check REF REFS.json');
    process.exit(2);
  }
}
