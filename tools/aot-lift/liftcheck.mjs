// Lift a list of functions, differential-test them, measure size and speed.
//
//   node liftcheck.mjs BIN OUTDIR OFF[@ENTRY...][,OFF...] [--seeds N] [--bench N]
//                      [--engines node,qjs] [--opt]
//
// For each function: lift in pair and BigInt mode into OUTDIR/<off>/, run the
// arm64 oracle (difftest.mjs) for N seeds (plus N per extra @ENTRY: resume
// points / handlers entered mid-function), replay each scenario through
// rt_fake.js on every engine and compare the event lists; --bench times both
// modes. Prints one aggregate line per function (no code, no names).
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { Image } from './aotimage.mjs';
import { liftFunction } from './aotlift.mjs';
import { Oracle } from './difftest.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function runJs(engine, lifted, fname, scen, bench = 0) {
  const cmd = engine === 'node' ? ['node', [path.join(HERE, 'rt_fake.js')]] : ['qjs', ['--std', path.join(HERE, 'rt_fake.js')]];
  const args = [...cmd[1], lifted, fname, scen, ...(bench ? ['--bench', String(bench)] : [])];
  let outp;
  try { outp = execFileSync(cmd[0], args, { encoding: 'utf8', timeout: bench ? 120000 : 20000, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28 }); }
  catch (e) { if (e.code === 'ETIMEDOUT' || e.signal === 'SIGTERM') return [['timeout']]; outp = (e.stdout || '') + ''; if (!outp.trim()) return { error: String(e.stderr || e.message).slice(-400) }; }
  try { const ls = outp.trim().split('\n'); return JSON.parse(ls[ls.length - 1]); } catch { return { error: outp.slice(-400) }; }
}

const J = (x) => JSON.stringify(x);
/** exact match; a run the oracle cut off (instruction cap) matches a JS run that also loops if the shared prefix agrees */
function same(want, got) {
  if (J(want) === J(got)) return true;
  const end = (l) => l.length && l[l.length - 1][0];
  if (end(want) === 'timeout' && ['timeout', 'noreturn'].includes(end(got))) {
    const n = Math.min(want.length, got.length) - 1;
    return J(want.slice(0, n)) === J(got.slice(0, n));
  }
  return false;
}
const norm = (evs) => evs.map((e) => (e[0] === 'st' ? [e[0], e[1].replace(/^0+(?=.)/, ''), ...e.slice(2)] : e));

function main() {
  const argv = process.argv.slice(2);
  const opt = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d);
  const [bin, outdir, list] = argv;
  const seeds = +opt('--seeds', 6), bench = +opt('--bench', 0), engines = opt('--engines', 'node,qjs').split(',');
  const img = Image.open(bin), starts = img.starts(), ss = new Set(starts), isStub = (t) => img.isStub(t);
  const oracle = new Oracle(img);
  const rows = [];
  for (const item of list.split(',')) {
    const [off, ...extra] = item.split('@').map((x) => parseInt(x, 16));
    const f = img.functionAt(off), a = starts[f], b = img.functionEnd(f);
    const d = path.join(outdir, a.toString(16));
    fs.mkdirSync(d, { recursive: true });
    const row = { off: a, bytes: b - a };
    let LP;
    for (const mode of ['pair', 'big']) {
      const [src, L] = liftFunction(img, a, b, ss, isStub, mode, { opt: argv.includes('--opt') });
      fs.writeFileSync(path.join(d, mode + '.js'), src);
      row['js_' + mode] = src.length;
      if (mode === 'pair') { LP = L; row.stats = L.stats; row.unimpl_kinds = [...new Set(L.unimpl.map((u) => u[0] + ':' + u[1]))].sort(); }
    }
    const ok = {}; for (const e of engines) for (const m of ['pair', 'big']) ok[e + '_' + m] = 0;
    const fails = [], insns = [], ends = new Set();
    const runs = [];
    for (let s = 0; s < seeds; s++) runs.push([null, s]);
    for (const e of extra) for (let s = 0; s < seeds; s++) runs.push([e, s]);
    row.entries_tested = extra.length;
    let n = 0;
    for (const [entry, s] of runs) {
      let sc;
      if (entry === null) sc = oracle.run(a, b, s);
      else {
        const k = LP.fn.idx.get(entry);
        if (k === undefined) { fails.push({ entry, error: 'not an instruction' }); continue; }
        const blk = LP.blockOf[k];
        if (LP.fn.cfg.lead[blk] !== k) { fails.push({ entry, error: 'not a block leader' }); continue; }
        const [spd, fpd] = LP.state.get(blk);
        sc = oracle.run(a, b, s, { entry, spd, fpd });
        sc.pc0 = blk;
      }
      const sp = path.join(d, `seed${n++}.json`);
      fs.writeFileSync(sp, J(sc));
      insns.push(sc.insns);
      const want = norm(sc.events);
      ends.add(want[want.length - 1][0]);
      for (const e of engines) for (const m of ['pair', 'big']) {
        const got = runJs(e, path.join(d, m + '.js'), 'f_' + a.toString(16), sp);
        if (Array.isArray(got) && same(want, norm(got))) ok[e + '_' + m]++;
        else if (fails.length < 3) {
          const g = Array.isArray(got) ? norm(got) : null;
          fails.push({ seed: s, entry, engine: e, mode: m, want_end: want[want.length - 1], got: g ? g[g.length - 1] : got,
            first_diff: g ? want.findIndex((x, i) => J(x) !== J(g[i])) : null });
        }
      }
    }
    Object.assign(row, { match: ok, seeds: n, oracle_insns: insns, oracle_ends: [...ends].sort(), fails });
    const longest = insns.indexOf(Math.max(...insns));   // bench the longest oracle run
    if (bench) for (const e of engines) for (const m of ['pair', 'big']) {
      const r = runJs(e, path.join(d, m + '.js'), 'f_' + a.toString(16), path.join(d, `seed${longest}.json`), bench);
      row[`us_${e}_${m}`] = r && !Array.isArray(r) ? r.us_per_call ?? null : null;
      row[`usnet_${e}_${m}`] = r && !Array.isArray(r) ? r.us_net ?? null : null;
    }
    row.insns_bench = insns[longest];
    rows.push(row);
    console.log(J(row));
  }
  fs.writeFileSync(path.join(outdir, 'rows.json'), J(rows));
}

main();
