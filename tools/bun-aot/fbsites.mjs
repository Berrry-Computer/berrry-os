// fbsites.mjs: which of a raise's fallbacks a run of the real binary executes.
//
//   node fbsites.mjs BIN SITES TRACE_PREFIX [--out TABLE.tsv] [--all] [--ran PROFILE]
//
// SITES: `raise.mjs ... --sites FILE` ("f reason pc" per fallback, "f -" for a raised function with none).
// TRACE_PREFIX: aotcalltrace.c output of the real binary on the same arguments (PREFIX.tbs: executed blocks,
// PREFIX.entries: functions entered, PREFIX.seq: entry order). A fallback site whose instruction lies in an
// executed block WILL be reached by a raised run that follows the real control flow (the raised run can take
// other paths where the raiser's facts differ, so this is a lower bound of what a strict run meets).
//
// Prints, per fallback reason: executed sites, executed functions it blocks (functions entered by the real run
// that hold at least one executed site of that reason), and all sites in entered functions; then the entered
// functions with no raised body. Functions the raised program runs as host code (SITES.host) are left out,
// unless --all. --out writes the per-site table (f, reason, pc, first-entry rank), ranked by
// the order the real run first entered the function. The output names the binary's functions: keep it private.
import fs from 'fs';
import { Image } from './aotimage.mjs';

const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const [bin, sitesFile, prefix] = args;
if (!prefix) { console.error('usage: node fbsites.mjs BIN SITES TRACE_PREFIX [--out TABLE.tsv]'); process.exit(2); }

const img = Image.open(bin, '/dev/null'), starts = img.starts();
// executed instructions (image offsets)
const exec = new Set();
for (const l of fs.readFileSync(prefix + '.tbs', 'utf8').split('\n')) {
  const [o, n] = l.split(/\s+/); if (!n) continue;
  const a = parseInt(o, 16); for (let i = 0; i < +n; i++) exec.add(a + 4 * i);
}
const entered = new Map();
for (const l of fs.readFileSync(prefix + '.entries', 'utf8').split('\n')) { const [f, n] = l.split(/\s+/); if (n) entered.set(+f, +n); }
// first-entry rank from the event sequence (u32 LE: fid = entry, 0x80000000|fid = return)
// SITES.host (raise.mjs writes it with --sites): the functions the raised program leaves to the host runtime
// (Bun's builtins and Node-compat modules, which the real binary runs as its own compiled JS): not counted
let host = null; try { host = new Set(fs.readFileSync(sitesFile + '.host', 'utf8').split('\n').filter(Boolean).map(Number)); } catch {}
if (host && !args.includes('--all')) { const n = entered.size; for (const f of [...entered.keys()]) if (host.has(f)) entered.delete(f); console.log(`entered by the real run ${n}, of them run as host code ${n - entered.size}`); }
const rank = new Map();
try { const b = fs.readFileSync(prefix + '.seq'); for (let i = 0; i + 4 <= b.length; i += 4) { const w = b.readUInt32LE(i); if (!(w & 0x80000000) && !rank.has(w)) rank.set(w, rank.size); } } catch {}

// sanity: the start of every entered function is an executed instruction (same offset space)
let startOk = 0; for (const f of entered.keys()) if (exec.has(starts[f])) startOk++;

const raised = new Set(), rows = [];
for (const l of fs.readFileSync(sitesFile, 'utf8').split('\n')) {
  const [f, r, pc] = l.split(' '); if (!r) continue;
  raised.add(+f); if (r === '-') continue;
  rows.push({ f: +f, reason: r.replace(/@.*$/, ''), full: r, pc: parseInt(pc, 16) });
}
const by = new Map(), get = (k) => by.get(k) || (by.set(k, { sites: 0, exec: 0, fns: new Set(), allFns: new Set() }), by.get(k));
const blocked = new Set(), hit = [];
for (const s of rows) {
  if (!entered.has(s.f)) continue;
  const e = get(s.reason); e.sites++; e.allFns.add(s.f);
  if (exec.has(s.pc)) { e.exec++; e.fns.add(s.f); blocked.add(s.f); hit.push(s); }
}
const notRaised = [...entered.keys()].filter((f) => !raised.has(f));
console.log(`entered ${entered.size} (start executed: ${startOk}), raised ${[...entered.keys()].filter((f) => raised.has(f)).length}, not raised ${notRaised.length}`);
console.log(`executed fallback sites ${hit.length} in ${blocked.size} functions; clean entered functions ${[...entered.keys()].filter((f) => raised.has(f) && !blocked.has(f)).length}`);
console.log('reason\texec-sites\texec-fns\tsites-in-entered\tfns-in-entered\tfirst-rank');
for (const [k, e] of [...by].sort((a, b) => b[1].fns.size - a[1].fns.size || b[1].sites - a[1].sites)) {
  const first = Math.min(...[...e.fns].map((f) => rank.get(f) ?? 1e9));
  console.log(`${k}\t${e.exec}\t${e.fns.size}\t${e.sites}\t${e.allFns.size}\t${first === Infinity ? '-' : first}`);
}
// --ran PROFILE: a raised run's BUNAOT_PROFILE (e.g. the keep-going run): the same count over the functions
// both the real run and that raised run entered
if (opt('--ran', null)) {
  const ran = new Set(fs.readFileSync(opt('--ran'), 'utf8').split('\n').filter((l) => /^\d+$/.test(l)).map(Number));
  const both = [...entered.keys()].filter((f) => ran.has(f)), hb = hit.filter((s) => ran.has(s.f));
  const c = {}; for (const s of hb) (c[s.reason] = c[s.reason] || new Set()).add(s.f);
  console.log(`entered by both runs ${both.length}: executed fallback sites ${hb.length} in ${new Set(hb.map((s) => s.f)).size} functions; ` + Object.entries(c).sort((a, b) => b[1].size - a[1].size).slice(0, 8).map(([k, v]) => `${k} ${v.size}`).join(', '));
}
if (opt('--out', null)) {
  hit.sort((a, b) => (rank.get(a.f) ?? 1e9) - (rank.get(b.f) ?? 1e9) || a.pc - b.pc);
  fs.writeFileSync(opt('--out'), 'rank\tf\treason\tpc\n' + hit.map((s) => `${rank.get(s.f) ?? '-'}\t${s.f}\t${s.full}\t${s.pc.toString(16)}`).join('\n') + '\n'
    + notRaised.map((f) => `${rank.get(f) ?? '-'}\t${f}\tnot-raised\t${starts[f].toString(16)}`).join('\n') + '\n');
}
