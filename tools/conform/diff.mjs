#!/usr/bin/env node
// tools/conform/diff.mjs -- compare two conformance out dirs tier by tier
// (docs/web-conformance.md; formats in hosts/web/conform/README.md).
//
//   node tools/conform/diff.mjs <A> <B> [--html report.html] [--known file]
//        [--not-on-web file] [--case glob] [--gate-pixels] [--quiet]
//        [--cases dir]
//
//   A, B   out dirs holding <case>/ subdirs (out/c, out/web, a previous run)
//   tiers  T0 api  T1 calls  T2 zones  T3 scene  T4 state  T5 errors gate;
//          T6 pixels reports (gates only with --gate-pixels)
//   known  hosts/web/conform/known-diffs.json: [{case, tier, why, until}]; a
//          matching failure is "known", an entry past `until` fails the run
//   expect a timeline's "expect": {"state": {...}} (cases dir, default
//          hosts/web/conform/cases): each side's state.json must contain it
//          (a subset match); a miss fails T4 state even when A == B
//
// Normalization happens here and nowhere else: floats to 1e-3, -0 to 0,
// hex colors to lowercase #rrggbb (#rgb expanded, an opaque ff alpha
// dropped), typed arrays and functions already encoded by trace_format.js.
// Exit 0 when every gating tier passes (or is known), else 1.
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, mkdirSync } from 'node:fs';
import { join, resolve, dirname, basename, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TIERS = ['api', 'calls', 'zones', 'scene', 'state', 'errors', 'pixels'];
const FILES = { api: 'api.json', calls: 'calls.jsonl', zones: 'zones.json', scene: 'scene.json',
                state: 'state.json', errors: 'errors.json', pixels: 'frame.png' };
const CONTEXT = 5;

// ---- args ----------------------------------------------------------------
const argv = process.argv.slice(2);
const opt = { html: null, known: join(ROOT, 'hosts/web/conform/known-diffs.json'),
              notOnWeb: join(ROOT, 'hosts/web/conform/not-on-web.json'), caseGlob: null,
              gatePixels: false, quiet: false, today: new Date().toISOString().slice(0, 10),
              cases: join(ROOT, 'hosts/web/conform/cases') };
const dirs = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--html') opt.html = argv[++i];
  else if (a === '--known') opt.known = argv[++i];
  else if (a === '--not-on-web') opt.notOnWeb = argv[++i];
  else if (a === '--case') opt.caseGlob = argv[++i];
  else if (a === '--cases') opt.cases = argv[++i];
  else if (a === '--gate-pixels') opt.gatePixels = true;
  else if (a === '--quiet') opt.quiet = true;
  else if (a === '--today') opt.today = argv[++i];
  else if (a === '-h' || a === '--help') { console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 18).join('\n')); process.exit(0); }
  else dirs.push(a);
}
if (dirs.length !== 2) { console.error('usage: diff.mjs <A> <B> [--html f] [--known f] [--case glob]'); process.exit(2); }
const [A, B] = dirs.map((d) => resolve(d));

function globRe(g) {
  return new RegExp('^' + g.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
}

// ---- normalization -------------------------------------------------------
const HEX = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
function normColor(s) {
  const m = HEX.exec(s);
  if (!m) return s;
  let h = m[1].toLowerCase();
  if (h.length <= 4) h = h.split('').map((c) => c + c).join('');
  if (h.length === 8 && h.endsWith('ff')) h = h.slice(0, 6);
  return '#' + h;
}
export function norm(v) {
  if (typeof v === 'number') {
    if (Object.is(v, -0)) return 0;
    return Number.isInteger(v) ? v : Math.round(v * 1000) / 1000;
  }
  if (typeof v === 'string') return normColor(v);
  if (Array.isArray(v)) return v.map(norm);
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v)) o[k] = norm(v[k]);
    return o;
  }
  return v;
}
// Canonical text of a value: keys sorted, so key order never matters.
function canon(v) {
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  return JSON.stringify(v);
}

// ---- readers -------------------------------------------------------------
function readJson(p) { return JSON.parse(readFileSync(p, 'utf8')); }
function readLines(p) {
  return readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => {
    try { return canon(norm(JSON.parse(l))); } catch (e) { return 'UNPARSABLE ' + l; }
  });
}
function readRecords(p) { return readJson(p).map((r) => canon(norm(r))); }

// First divergence of two line lists, with context from both sides.
function firstDivergence(a, b, label) {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) {
      const from = Math.max(0, i - CONTEXT);
      const ctxA = a.slice(from, i + CONTEXT + 1).map((l, k) => (from + k === i ? '> ' : '  ') + (from + k + 1) + ' ' + l);
      const ctxB = b.slice(from, i + CONTEXT + 1).map((l, k) => (from + k === i ? '> ' : '  ') + (from + k + 1) + ' ' + l);
      return { at: i + 1, summary: `${label} line ${i + 1}: ` + (a[i] === undefined ? 'A ended' : b[i] === undefined ? 'B ended' : 'differs') +
               ` (A ${a.length} lines, B ${b.length})`, a: ctxA, b: ctxB };
    }
  }
  return null;
}

// Deep compare for state / api values: the first differing path.
function firstPathDiff(a, b, path) {
  if (canon(a) === canon(b)) return null;
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    for (const k of keys) {
      const d = firstPathDiff(a[k], b[k], path + (Array.isArray(a) ? `[${k}]` : '.' + k));
      if (d) return d;
    }
  }
  return { path, a: canon(a), b: canon(b) };
}

// The timeline's own expectations ("expect", hosts/web/conform/README.md).
function expectFor(name) {
  const p = join(opt.cases, name + '.timeline.json');
  if (!name || !existsSync(p)) return null;
  try { return readJson(p).expect || null; } catch (e) { return null; }
}
// First place `want` is not contained in `got`: objects match key by key
// (extra keys in got are fine), anything else must be equal.
function subsetMiss(want, got, path) {
  if (want && typeof want === 'object' && !Array.isArray(want)) {
    if (!got || typeof got !== 'object' || Array.isArray(got)) return { path, want: String(canon(want)), got: String(canon(got)) };
    for (const k of Object.keys(want).sort()) {
      const m = subsetMiss(want[k], got[k], path + '.' + k);
      if (m) return m;
    }
    return null;
  }
  return canon(want) === canon(got) ? null : { path, want: String(canon(want)), got: String(canon(got)) };
}

// ---- tiers ---------------------------------------------------------------
let notOnWeb = {};
try { notOnWeb = existsSync(opt.notOnWeb) ? readJson(opt.notOnWeb) : {}; } catch (e) { notOnWeb = {}; }
function exempt(path) {
  for (const k of Object.keys(notOnWeb)) {
    if (k.startsWith('$')) continue;
    if (path === k || path.startsWith(k + '.')) return true;
  }
  return false;
}

const tier = {
  api(a, b) {
    const A1 = readJson(a), B1 = readJson(b);
    const pa = A1.paths || {}, pb = B1.paths || {};
    const out = [];
    for (const p of Object.keys(pa).sort()) {
      if (!(p in pb)) { if (!exempt(p)) out.push(`missing in B: ${p} (${pa[p]})`); }
      else if (pa[p] !== pb[p]) out.push(`kind: ${p} A ${pa[p]} B ${pb[p]}`);
    }
    for (const p of Object.keys(pb).sort()) if (!(p in pa)) out.push(`extra in B: ${p} (${pb[p]})`);
    const caps = firstPathDiff(norm(A1.caps), norm(B1.caps), 'caps');
    if (caps) out.push(`caps: ${caps.path} A ${caps.a} B ${caps.b}`);
    const vals = firstPathDiff(norm(A1.values), norm(B1.values), 'values');
    if (vals) out.push(`values: ${vals.path} A ${vals.a} B ${vals.b}`);
    if (!out.length) return null;
    return { summary: out[0] + (out.length > 1 ? ` (+${out.length - 1} more)` : ''), a: out.slice(0, 20), b: [] };
  },
  calls(a, b) { return firstDivergence(readLines(a), readLines(b), 'calls.jsonl'); },
  zones(a, b) { return firstDivergence(readRecords(a), readRecords(b), 'zones.json record'); },
  scene(a, b) { return firstDivergence(readRecords(a), readRecords(b), 'scene.json record'); },
  state(a, b, c) {
    const sa = norm(readJson(a)), sb = norm(readJson(b));
    const d = firstPathDiff(sa, sb, 'state.json');
    if (d) return { summary: `${d.path}: A ${d.a.slice(0, 200)} B ${d.b.slice(0, 200)}`, a: [d.a], b: [d.b] };
    const exp = expectFor(c.name);
    if (!exp || exp.state === undefined) return null;
    for (const [side, got] of [['A', sa], ['B', sb]]) {
      const m = subsetMiss(norm(exp.state), got, 'state.json');
      if (m) return { summary: `expect: ${side} ${m.path}: want ${m.want.slice(0, 200)} got ${m.got.slice(0, 200)}`,
                      a: [`want ${m.want}`], b: [`got  ${m.got}`] };
    }
    return null;
  },
  errors(a, b) {
    const ea = readJson(a), eb = readJson(b);
    if (!ea.length && !eb.length) return null;
    return { summary: `JS errors: A ${ea.length}, B ${eb.length}: ` + (ea[0] || eb[0]), a: ea, b: eb };
  },
  pixels(a, b, c) { return pixels(a, b, c); },
};

function magick(args, input) {
  return spawnSync('magick', args, { input, maxBuffer: 1 << 28 });
}
function grayRaw(p) {
  const id = magick(['identify', '-format', '%w %h', p]);
  if (id.status !== 0) return null;
  const [w, h] = String(id.stdout).trim().split(/\s+/).map(Number);
  const r = magick([p, '-colorspace', 'Gray', '-depth', '8', 'gray:-']);
  return r.status === 0 ? { w, h, px: r.stdout } : null;
}
// T6: share of pixels off by more than 25%, and 8x8 blocks where one side
// has ink and the other plain paper (an element missing, not antialiasing).
function pixels(a, b, c) {
  const ga = grayRaw(a), gb = grayRaw(b);
  if (!ga || !gb) return { summary: 'pixels: cannot read PNG (magick missing?)', a: [], b: [], hard: true };
  if (ga.w !== gb.w || ga.h !== gb.h) return { summary: `pixels: size A ${ga.w}x${ga.h} B ${gb.w}x${gb.h}`, a: [], b: [], hard: true };
  const { w, h } = ga;
  let off = 0;
  for (let i = 0; i < w * h; i++) if (Math.abs(ga.px[i] - gb.px[i]) > 64) off++;
  const flips = [];
  for (let by = 0; by + 8 <= h; by += 8) {
    for (let bx = 0; bx + 8 <= w; bx += 8) {
      let inkA = 0, inkB = 0, darkA = 0, darkB = 0;
      for (let y = by; y < by + 8; y++) {
        for (let x = bx; x < bx + 8; x++) {
          const va = ga.px[y * w + x], vb = gb.px[y * w + x];
          if (va < 96) inkA++;
          if (vb < 96) inkB++;
          if (va < 160) darkA++;
          if (vb < 160) darkB++;
        }
      }
      if ((inkA >= 8 && darkB === 0) || (inkB >= 8 && darkA === 0)) flips.push(`${bx},${by}`);
    }
  }
  const frac = off / (w * h);
  if (c.diffPng) magick(['compare', '-metric', 'AE', '-fuzz', '25%', a, b, c.diffPng]);
  c.pixelStats = { off, frac, flips: flips.length };
  if (frac <= 0.05 && !flips.length) return null;
  return { summary: `pixels: ${(frac * 100).toFixed(2)}% off (> 5% fails), ${flips.length} ink/paper block flips` +
                    (flips.length ? ` first at ${flips[0]}` : ''), a: flips.slice(0, 10), b: [] };
}

// ---- known diffs ---------------------------------------------------------
let known = [];
const knownErrors = [];
if (existsSync(opt.known)) {
  const text = readFileSync(opt.known, 'utf8').trim();
  known = text ? JSON.parse(text) : [];
  for (const k of known) {
    if (!k.case || !k.tier || !k.why || !k.until) knownErrors.push(`known-diffs entry needs case, tier, why, until: ${JSON.stringify(k)}`);
    else if (k.until < opt.today) knownErrors.push(`known-diffs entry expired ${k.until}: ${k.case} ${k.tier} (${k.why})`);
  }
}
function knownFor(name, t) {
  return known.find((k) => k.tier === t && k.until >= opt.today && globRe(k.case).test(name));
}

// ---- run -----------------------------------------------------------------
function cases(d) {
  return existsSync(d) ? readdirSync(d).filter((n) => statSync(join(d, n)).isDirectory()).sort() : [];
}
const names = [...new Set([...cases(A), ...cases(B)])].filter((n) => !opt.caseGlob || globRe(opt.caseGlob).test(n));
const htmlDir = opt.html ? dirname(resolve(opt.html)) : null;
if (htmlDir) mkdirSync(htmlDir, { recursive: true });

const results = [];
let failed = knownErrors.length > 0;
for (const name of names) {
  const res = { name, tiers: {}, firsts: [] };
  const ca = join(A, name), cb = join(B, name);
  const c = { name, diffPng: htmlDir ? join(htmlDir, name.replace(/[^\w.@+-]/g, '_') + '.diff.png') : null };
  for (const t of TIERS) {
    const fa = join(ca, FILES[t]), fb = join(cb, FILES[t]);
    const ha = existsSync(fa), hb = existsSync(fb);
    let status = 'pass', d = null;
    if (!ha && !hb) status = 'n/a';
    else if (!ha || !hb) { d = { summary: `${FILES[t]} missing in ${ha ? 'B' : 'A'}`, a: [], b: [] }; status = 'fail'; }
    else {
      try { d = tier[t](fa, fb, c); } catch (e) { d = { summary: `${t}: ${e.message}`, a: [], b: [] }; }
      if (d) status = 'fail';
    }
    if (status === 'fail') {
      const k = knownFor(name, t);
      if (k) status = 'known';
      else if (t === 'pixels' && !opt.gatePixels) status = 'report';
      else failed = true;
      res.firsts.push({ tier: t, status, known: k && k.why, ...d });
    }
    res.tiers[t] = status;
  }
  res.pixelStats = c.pixelStats;
  res.diffPng = c.diffPng && existsSync(c.diffPng) ? c.diffPng : null;
  results.push(res);
}

// ---- console -------------------------------------------------------------
const pad = (s, n) => (s + ' '.repeat(n)).slice(0, n);
if (!opt.quiet) {
  console.log(pad('case', 28) + TIERS.map((t, i) => pad(`T${i} ${t}`, 11)).join(''));
  for (const r of results) console.log(pad(r.name, 28) + TIERS.map((t) => pad(r.tiers[t], 11)).join(''));
}
for (const r of results) {
  for (const f of r.firsts) {
    if (opt.quiet && f.status !== 'fail') continue;
    console.log(`\n${f.status.toUpperCase()} ${r.name} T${TIERS.indexOf(f.tier)} ${f.tier}: ${f.summary}` + (f.known ? `  [known: ${f.known}]` : ''));
    if (f.a && f.a.length) console.log('  A:\n' + f.a.map((l) => '    ' + String(l).slice(0, 220)).join('\n'));
    if (f.b && f.b.length) console.log('  B:\n' + f.b.map((l) => '    ' + String(l).slice(0, 220)).join('\n'));
  }
}
for (const e of knownErrors) console.log('FAIL ' + e);
const nfail = results.filter((r) => Object.values(r.tiers).includes('fail')).length;
console.log(`\n${results.length} cases, ${nfail} failing` + (knownErrors.length ? `, ${knownErrors.length} known-diffs errors` : '') +
            ` -- ${failed ? 'FAIL' : 'PASS'}`);

// ---- html ----------------------------------------------------------------
if (opt.html) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  const img = (p) => (p && existsSync(p) ? `<img src="${esc(relative(htmlDir, p))}">` : '<div class="none">none</div>');
  const rows = results.map((r) => {
    const cells = TIERS.map((t) => `<td class="${r.tiers[t].replace('/', '')}">${r.tiers[t]}</td>`).join('');
    const firsts = r.firsts.map((f) => `<div class="first"><b>T${TIERS.indexOf(f.tier)} ${f.tier} ${f.status}</b> ${esc(f.summary)}` +
      (f.known ? ` <i>known: ${esc(f.known)}</i>` : '') +
      `<div class="ctx"><pre>${esc((f.a || []).join('\n'))}</pre><pre>${esc((f.b || []).join('\n'))}</pre></div></div>`).join('');
    const px = r.pixelStats ? ` ${(r.pixelStats.frac * 100).toFixed(2)}% off, ${r.pixelStats.flips} flips` : '';
    return `<section><h2>${esc(r.name)}<small>${px}</small></h2><table><tr>${TIERS.map((t, i) => `<th>T${i} ${t}</th>`).join('')}</tr><tr>${cells}</tr></table>` +
      `${firsts}<div class="sheet"><figure>${img(join(A, r.name, 'frame.png'))}<figcaption>A</figcaption></figure>` +
      `<figure>${img(join(B, r.name, 'frame.png'))}<figcaption>B</figcaption></figure>` +
      `<figure>${img(r.diffPng)}<figcaption>diff</figcaption></figure></div></section>`;
  }).join('\n');
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Conformance diff</title><style>
:root{--bg:#fff;--fg:#111;--mute:#666;--line:#ddd;--pass:#e7f5e7;--fail:#fbe3e3;--known:#fff4d6;--report:#eef1ff}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#141414;--fg:#eee;--mute:#999;--line:#333;--pass:#183a1d;--fail:#4a1c1c;--known:#3f3410;--report:#1f2547}}
:root[data-theme="dark"]{--bg:#141414;--fg:#eee;--mute:#999;--line:#333;--pass:#183a1d;--fail:#4a1c1c;--known:#3f3410;--report:#1f2547}
body{background:var(--bg);color:var(--fg);font:14px/1.4 system-ui,sans-serif;margin:0 16px 40px}
h1{font-size:20px}h2{font-size:16px;margin:28px 0 6px}h2 small{color:var(--mute);font-weight:normal;margin-left:8px}
table{border-collapse:collapse}td,th{border:1px solid var(--line);padding:3px 8px;font-size:12px}
.pass{background:var(--pass)}.fail{background:var(--fail)}.known{background:var(--known)}.report{background:var(--report)}
.first{margin:6px 0}.ctx{display:flex;gap:8px;overflow-x:auto}pre{flex:1;min-width:0;font-size:11px;background:var(--line);padding:6px;overflow-x:auto}
.sheet{display:flex;gap:8px;flex-wrap:wrap}figure{margin:0}img{max-width:min(300px,90vw);border:1px solid var(--line)}figcaption{color:var(--mute);font-size:12px}
.none{width:120px;height:60px;border:1px dashed var(--line);color:var(--mute);display:grid;place-items:center}
</style></head><body><h1>Conformance diff</h1><p>A ${esc(A)}<br>B ${esc(B)}<br>${results.length} cases, ${nfail} failing -- ${failed ? 'FAIL' : 'PASS'}</p>
${knownErrors.map((e) => `<p class="fail">${esc(e)}</p>`).join('')}
${rows}</body></html>\n`;
  writeFileSync(opt.html, html);
  if (!opt.quiet) console.log('report: ' + resolve(opt.html));
}
process.exit(failed ? 1 : 0);
