#!/usr/bin/env node
// Build a self-contained HTML catalog from one or two app sweeps.
//
//     node scripts/app-catalog.mjs out.html "Minimal Phone@210=DIR" "Pacman@420=DIR" [notes.json]
//
// Each DIR is an scripts/app-sweep.sh output directory (index.tsv + PNGs). The
// `@<dpi>` suffix on a pane label is optional; with it, screenshots are scaled by
// their PHYSICAL size, so a 600x800 e-ink panel and a 1084x2412 phone appear at
// the sizes they actually are in the hand -- which is the whole point of the
// comparison. Images are downscaled (macOS `sips`) and inlined as JPEG data URIs
// so the page works as a standalone file or a published artifact (no external hosts).
//
// notes.json is optional: {"<app name>": {"verdict": "ok|warn|bad", "note": "..."}}
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const USAGE = `Build a self-contained HTML catalog from one or two app sweeps.

    node scripts/app-catalog.mjs out.html "Minimal Phone@210=DIR" "Pacman@420=DIR" [notes.json]

Each DIR is an scripts/app-sweep.sh output directory (index.tsv + PNGs). The
\`@<dpi>\` suffix on a pane label is optional; with it, screenshots are scaled by
their PHYSICAL size. notes.json is optional:
{"<app name>": {"verdict": "ok|warn|bad", "note": "..."}}`;

const THUMB_W = 340;    // decode width of the inlined JPEG
const PX_PER_INCH = 74; // on-page scale for the physical-size comparison

// Python's round() and '%.Nf': round half to even on exact ties.
function pyRound(x) {
  const f = Math.floor(x);
  if (x - f === 0.5) return f % 2 === 0 ? f : f + 1;
  return Math.round(x);
}
function pyFixed(x, digits) {
  const m = new RegExp(`^(\\d+)\\.(\\d{${digits}})50*$`).exec(Math.abs(x).toFixed(40));
  if (!m) return x.toFixed(digits);
  let n = BigInt(m[1] + m[2]);
  if (n % 2n) n += 1n;
  const s = n.toString().padStart(digits + 1, '0');
  return (x < 0 ? '-' : '') + s.slice(0, s.length - digits) + '.' + s.slice(s.length - digits);
}

// Text mode read like Python's open(): universal newlines, bad bytes replaced.
const readText = (p) => fs.readFileSync(p).toString('utf8').replace(/\r\n?/g, '\n');
const pyStrip = (s) => s.replace(/^[\s\x1c-\x1f\x85]+|[\s\x1c-\x1f\x85]+$/g, '');

function load(dirpath) {
  const rows = new Map(), order = [];
  const idx = path.join(dirpath, 'index.tsv');
  if (!fs.existsSync(idx)) return { rows, order };
  for (const line of readText(idx).split('\n')) {
    const parts = line.split('\t');
    if (parts.length < 4) continue;
    const [name, spec, label, errs] = parts;
    const log = path.join(dirpath, name + '.log');
    const errtext = fs.existsSync(log) ? pyStrip(readText(log)) : '';
    rows.set(name, {
      spec, label, errs: parseInt(errs || '0', 10),
      png: path.join(dirpath, name + '.png'), errtext,
    });
    order.push(name);
  }
  return { rows, order };
}

function pngSize(p) {
  try {
    const fd = fs.openSync(p, 'r');
    const head = Buffer.alloc(24);
    const n = fs.readSync(fd, head, 0, 24, 0);
    fs.closeSync(fd);
    if (n < 24 || !head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return null;
    return [head.readUInt32BE(16), head.readUInt32BE(20)];
  } catch {
    return null;
  }
}

function thumb(p, tmp) {
  if (!p || !fs.existsSync(p)) return null;
  const out = path.join(tmp, path.basename(p) + '.jpg');
  spawnSync('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '72',
    '--resampleWidth', String(THUMB_W), p, '--out', out], { stdio: 'ignore' });
  if (!fs.existsSync(out)) return null;
  return 'data:image/jpeg;base64,' + fs.readFileSync(out).toString('base64');
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const cut = (s, n) => Array.from(s).slice(0, n).join('');

const VERDICT_WORD = { ok: 'clean', warn: 'rough edge', bad: 'broken', none: 'unrated' };

function main(argv) {
  if (argv.length < 2) {
    console.log(USAGE);
    return 1;
  }
  const outPath = argv[0];
  const panes = [];
  let notes = {};
  for (const arg of argv.slice(1)) {
    if (arg.endsWith('.json')) {
      notes = JSON.parse(fs.readFileSync(arg, 'utf8'));
      continue;
    }
    const eq = arg.indexOf('=');
    let label = eq >= 0 ? arg.slice(0, eq) : arg;
    const d = eq >= 0 ? arg.slice(eq + 1) : '';
    let dpi = null;
    const m = /@(\d+)$/.exec(label);
    if (m) {
      dpi = parseInt(m[1], 10);
      label = label.slice(0, m.index);
    }
    const { rows, order } = load(d);
    panes.push({ title: label, dpi, rows, order });
  }

  const names = [], seen = new Set();
  for (const p of panes) {
    for (const n of p.order) {
      if (!seen.has(n)) { seen.add(n); names.push(n); }
    }
  }
  const firstMeta = (n) => panes.find((p) => p.rows.has(n)).rows.get(n);
  const sortKey = new Map(names.map((n) => [n, firstMeta(n).label.toLowerCase()]));
  names.sort((a, b) => {
    const x = sortKey.get(a), y = sortKey.get(b);
    return x < y ? -1 : x > y ? 1 : 0;
  });

  // Panel geometry, read off the captures themselves.
  for (const p of panes) {
    const first = p.order.find((n) => fs.existsSync(p.rows.get(n).png));
    const dims = first !== undefined ? pngSize(p.rows.get(first).png) : null;
    [p.w, p.h] = dims || [600, 800];
    if (p.dpi) {
      p.css_w = pyRound(p.w / p.dpi * PX_PER_INCH);
      p.css_h = pyRound(p.h / p.dpi * PX_PER_INCH);
      p.inches = pyFixed(Math.sqrt(p.w ** 2 + p.h ** 2) / p.dpi, 1) + '″ diagonal';
    } else {
      p.css_w = Math.floor(THUMB_W / 2);
      p.css_h = pyRound(p.css_w * p.h / p.w);
      p.inches = '';
    }
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'app-catalog-'));
  const cards = [];
  const counts = { ok: 0, warn: 0, bad: 0, none: 0 };
  let fixed = 0;
  for (const n of names) {
    const meta = firstMeta(n);
    const note = Object.hasOwn(notes, n) ? notes[n] : {};
    const verdict = note.verdict || 'none';
    counts[Object.hasOwn(counts, verdict) ? verdict : 'none'] += 1;
    let text = note.note ?? '';
    const isFixed = text.includes('FIXED this pass');
    if (isFixed) {
      fixed += 1;
      text = pyStrip(text.replaceAll('FIXED this pass.', ''));
    }

    const shots = [];
    for (const p of panes) {
      const r = p.rows.get(n);
      const uri = r ? thumb(r.png, tmp) : null;
      const body = uri
        ? `<img loading="lazy" src="${uri}" alt="${esc(meta.label)} on ${esc(p.title)}" style="width:${p.css_w}px;height:${p.css_h}px">`
        : `<div class="missing" style="width:${p.css_w}px;height:${p.css_h}px">no capture</div>`;
      shots.push(`<figure>${body}<figcaption>${esc(p.title)}</figcaption></figure>`);
    }

    const logs = panes.filter((p) => p.rows.get(n)?.errtext).map((p) => {
      const r = p.rows.get(n);
      return `<details><summary>${esc(p.title)} &mdash; ${r.errs} log line${r.errs === 1 ? '' : 's'}</summary>` +
        `<pre>${esc(cut(r.errtext, 4000))}</pre></details>`;
    }).join('');

    if (!Object.hasOwn(VERDICT_WORD, verdict)) throw new Error(`unknown verdict for ${n}: ${verdict}`);
    cards.push(
      `<article class="app v-${verdict}" data-v="${verdict}" id="${esc(n)}">` +
      '<div class="app-text">' +
      `<h2>${esc(meta.label)}</h2>` +
      `<p class="spec">${esc(meta.spec)}</p>` +
      `<p class="tags"><span class="pill p-${verdict}">${VERDICT_WORD[verdict]}</span>` +
      `${isFixed ? '<span class="pill p-fixed">fixed this pass</span>' : ''}</p>` +
      `${text ? `<p class="note">${esc(text)}</p>` : ''}${logs}` +
      '</div>' +
      `<div class="shots">${shots.join('')}</div>` +
      '</article>');
  }

  const panels = panes.map((p) =>
    `<div class="panel"><span class="panel-name">${esc(p.title)}</span>` +
    `<span class="panel-spec">${p.w}&times;${p.h}${p.dpi ? ` &middot; ${p.dpi}dpi` : ''}` +
    `${p.inches ? ` &middot; ${p.inches}` : ''}</span></div>`).join('');

  const html = TEMPLATE({
    total: names.length,
    ok: counts.ok, warn: counts.warn, bad: counts.bad,
    fixed,
    panels,
    cards: cards.join('\n'),
  });
  fs.writeFileSync(outPath, html);
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`wrote ${outPath} (${names.length} apps, ${pyFixed(fs.statSync(outPath).size / 1e6, 1)} MB)`);
  return 0;
}

const TEMPLATE = (v) => `<title>Two Panels, 53 Apps</title>
<style>
  :root {
    --ground: #f7f7f5;
    --surface: #ffffff;
    --ink: #15181c;
    --muted: #5f6874;
    --rule: #e0e3e7;
    --rule-strong: #c7ccd3;
    --accent: #1f5fa8;
    --ok: #1c7a4d;
    --warn: #8a6100;
    --bad: #a52a2a;
    --shot-bg: #ffffff;
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      --ground: #0e1113;
      --surface: #161a1e;
      --ink: #e8ebef;
      --muted: #99a2ad;
      --rule: #242a30;
      --rule-strong: #39414a;
      --accent: #85b4ff;
      --ok: #52c088;
      --warn: #d8a63f;
      --bad: #f0796f;
      --shot-bg: #dcdcd8;
    }
  }
  :root[data-theme="dark"] {
    --ground: #0e1113; --surface: #161a1e; --ink: #e8ebef; --muted: #99a2ad;
    --rule: #242a30; --rule-strong: #39414a; --accent: #85b4ff;
    --ok: #52c088; --warn: #d8a63f; --bad: #f0796f; --shot-bg: #dcdcd8;
  }

  body {
    background: var(--ground);
    color: var(--ink);
    margin: 0;
    padding: 0 20px 96px;
    font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .wrap { max-width: 1000px; margin: 0 auto; }

  header.masthead { padding: 56px 0 28px; border-bottom: 2px solid var(--ink); }
  h1 { font-size: clamp(28px, 5vw, 42px); line-height: 1.05; margin: 0 0 10px;
       letter-spacing: -0.02em; text-wrap: balance; }
  .standfirst { margin: 0; max-width: 62ch; color: var(--muted); font-size: 17px; }

  .panels { display: flex; flex-wrap: wrap; gap: 28px; margin-top: 26px; }
  .panel { display: flex; flex-direction: column; gap: 2px; }
  .panel-name { font-weight: 600; }
  .panel-spec, .spec, .tally b, .pill, figcaption {
    font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace;
  }
  .panel-spec { font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }

  .tally { display: flex; gap: 22px; flex-wrap: wrap; margin: 22px 0 0;
           padding: 0; list-style: none; }
  .tally li { display: flex; flex-direction: column; }
  .tally b { font-size: 26px; font-weight: 600; font-variant-numeric: tabular-nums;
             line-height: 1.1; }
  .tally span { font-size: 12px; color: var(--muted); text-transform: uppercase;
                letter-spacing: 0.08em; }
  .tally .t-ok b { color: var(--ok); }
  .tally .t-warn b { color: var(--warn); }
  .tally .t-fixed b { color: var(--accent); }

  .filters { position: sticky; top: 0; z-index: 5; display: flex; gap: 8px;
             flex-wrap: wrap; padding: 12px 0; margin-top: 18px;
             background: var(--ground); border-bottom: 1px solid var(--rule); }
  .filters button {
    font: inherit; font-size: 13px; color: var(--ink); background: transparent;
    border: 1px solid var(--rule-strong); border-radius: 999px; padding: 4px 13px;
    cursor: pointer;
  }
  .filters button[aria-pressed="true"] { background: var(--ink); color: var(--ground);
    border-color: var(--ink); }
  .filters button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

  .app {
    display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 32px;
    align-items: start; padding: 30px 0; border-bottom: 1px solid var(--rule);
  }
  .app.hidden { display: none; }
  .app h2 { font-size: 20px; margin: 0; letter-spacing: -0.01em; }
  .spec { margin: 4px 0 0; font-size: 12px; color: var(--muted); word-break: break-all; }
  .tags { display: flex; gap: 6px; flex-wrap: wrap; margin: 12px 0 0; }
  .pill { font-size: 11px; letter-spacing: 0.04em; border: 1px solid currentColor;
          border-radius: 999px; padding: 2px 9px; }
  .p-ok { color: var(--ok); }
  .p-warn { color: var(--warn); }
  .p-bad { color: var(--bad); }
  .p-none { color: var(--muted); }
  .p-fixed { color: var(--accent); }
  .note { margin: 12px 0 0; max-width: 58ch; color: var(--ink); }

  .shots { display: flex; gap: 18px; align-items: flex-end; }
  figure { margin: 0; display: flex; flex-direction: column; gap: 6px; }
  img { display: block; background: var(--shot-bg); border: 1px solid var(--rule-strong);
        max-width: 100%; object-fit: contain; }
  .missing { display: grid; place-items: center; color: var(--muted);
             border: 1px dashed var(--rule-strong); font-size: 12px; }
  figcaption { font-size: 11px; color: var(--muted); }

  details { margin-top: 12px; }
  summary { cursor: pointer; font-size: 13px; color: var(--muted); }
  pre { overflow-x: auto; font-size: 11.5px; color: var(--muted); margin: 8px 0 0;
        padding-left: 10px; border-left: 2px solid var(--rule-strong); }

  @media (max-width: 720px) {
    .app { grid-template-columns: 1fr; gap: 18px; }
    .shots { flex-wrap: wrap; }
  }
</style>
<div class="wrap">
  <header class="masthead">
    <h1>Two panels, ${v.total} apps</h1>
    <p class="standfirst">Every app on the Berrry OS home screen, opened on both connected
      devices and screenshotted in the same pass. Screens below are drawn at their real
      physical size relative to each other &mdash; the e-ink panel really is that much
      smaller and squarer, which is where most of the layout bugs came from.</p>
    <div class="panels">${v.panels}</div>
    <ul class="tally">
      <li class="t-ok"><b>${v.ok}</b><span>clean</span></li>
      <li class="t-warn"><b>${v.warn}</b><span>rough edges</span></li>
      <li class="t-bad"><b>${v.bad}</b><span>broken</span></li>
      <li class="t-fixed"><b>${v.fixed}</b><span>fixed this pass</span></li>
    </ul>
  </header>

  <nav class="filters" aria-label="Filter apps">
    <button aria-pressed="true" data-f="all">All</button>
    <button aria-pressed="false" data-f="fixed">Fixed this pass</button>
    <button aria-pressed="false" data-f="warn">Rough edges</button>
    <button aria-pressed="false" data-f="ok">Clean</button>
  </nav>

  <main>
${v.cards}
  </main>
</div>
<script>
  var buttons = document.querySelectorAll('.filters button');
  var apps = document.querySelectorAll('.app');
  buttons.forEach(function (b) {
    b.addEventListener('click', function () {
      buttons.forEach(function (o) { o.setAttribute('aria-pressed', String(o === b)); });
      var f = b.dataset.f;
      apps.forEach(function (a) {
        var show = f === 'all'
          || (f === 'fixed' && a.querySelector('.p-fixed'))
          || a.dataset.v === f;
        a.classList.toggle('hidden', !show);
      });
    });
  });
</script>
`;

process.exitCode = main(process.argv.slice(2));
