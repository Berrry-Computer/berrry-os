#!/usr/bin/env node
// verify-closure.mjs <spec...> [--out DIR] [--all-widgets] [--w N --h N]
//
// The copy-and-render check: build the closure (static + dynamic), stage it
// into DIR/<name>/ exactly as an exporter would (widgets/ + fonts/), render
// the app from the repo and from the copy with the same runner, clock and
// fonts, and require identical pixels. Also fails on a JS exception, an
// unexpected `require missing`, or a module loaded from outside the copy.
// Prints one table row per spec; exit 1 if any spec fails.

import fs from 'node:fs';
import path from 'node:path';
import { closureWithDynamic } from './lib/dynamic.mjs';
import { stageClosure } from './lib/stage.mjs';
import { runWidget, parseLog, relUnder, findRunner, tmpDir } from './lib/runner.mjs';
import { diffPng } from './lib/png.mjs';

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const specs = args.filter((a, i) => !a.startsWith('--') && !['--out', '--w', '--h'].includes(args[i - 1]));
if (!specs.length) { console.error('usage: verify-closure.mjs <spec...> [--out DIR] [--all-widgets] [--w 600 --h 800] [--json]'); process.exit(2); }
const outBase = path.resolve(opt('--out', tmpDir('verify-')));
const W = Number(opt('--w', 600)), H = Number(opt('--h', 800));
const allWidgets = args.includes('--all-widgets');
const runner = findRunner();
const kb = (n) => (n >= 1 << 20 ? (n / (1 << 20)).toFixed(2) + ' MB' : (n / 1024).toFixed(1) + ' KB');

const results = [];
for (const spec of specs) {
  const res = { spec, ok: true, problems: [] };
  results.push(res);
  let c;
  try { c = closureWithDynamic(spec); } catch (e) { res.ok = false; res.problems.push(e.message); continue; }
  const name = c.spec.replace(/[^A-Za-z0-9._@+-]/g, '_');
  const dir = path.join(outBase, name);
  fs.rmSync(dir, { recursive: true, force: true });
  const st = stageClosure(c, path.join(dir, 'stage'));
  res.closure = { files: c.totals.files, bytes: c.totals.bytes, fonts: c.totals.fonts, fontBytes: c.totals.fontBytes, optionalFontBytes: c.totals.optionalFontBytes };
  res.dir = dir;
  for (const m of c.dynamic?.missing || []) if (!m.expected) res.problems.push(`require missing ${m.id} from ${m.from}`);
  const repoMono = c.uses.mono ? path.join(c.fontsDir, 'Hack-Regular.ttf') : null;
  const targets = c.widgets.filter((w) => !w.iconOnly && (allWidgets || w.why === 'root'));
  res.renders = [];
  for (const w of targets) {
    const tag = w.spec.replace(/[^A-Za-z0-9._@+-]/g, '_');
    const repoPng = path.join(dir, `${tag}.repo.png`), copyPng = path.join(dir, `${tag}.copy.png`);
    const a = runWidget({ runner, moduleRoot: c.moduleRoot, widget: path.join(c.moduleRoot, w.dir, 'index.js'), fontsDir: c.fontsDir, monoFont: repoMono, w: W, h: H, outPng: repoPng });
    const b = runWidget({ runner, moduleRoot: st.moduleRoot, widget: path.join(st.moduleRoot, w.dir, 'index.js'), fontsDir: st.fontsDir, monoFont: st.monoFont, w: W, h: H, outPng: copyPng });
    fs.writeFileSync(path.join(dir, `${tag}.repo.log`), a.log);
    fs.writeFileSync(path.join(dir, `${tag}.copy.log`), b.log);
    const pa = parseLog(a.log, { moduleRoot: c.moduleRoot });
    const pb = parseLog(b.log, { moduleRoot: st.moduleRoot });
    const row = { spec: w.spec, repo: pa.renderOk, copy: pb.renderOk };
    if (!pb.renderOk || !fs.existsSync(copyPng)) res.problems.push(`${w.spec}: copy did not render`);
    if (pb.exceptions.length) res.problems.push(`${w.spec}: JS exception in the copy: ${pb.exceptions[0].split('\n')[0]}`);
    if (pa.exceptions.length) row.repoException = pa.exceptions[0].split('\n')[0];
    for (const q of pb.required) if (!relUnder(st.moduleRoot, q.path)) res.problems.push(`${w.spec}: copy loaded ${q.path} from outside the stage`);
    if (fs.existsSync(repoPng) && fs.existsSync(copyPng)) {
      const same = fs.readFileSync(repoPng).equals(fs.readFileSync(copyPng));
      row.identical = same;
      if (!same) {
        const d = diffPng(repoPng, copyPng);
        row.diffPixels = d.pixels; row.bbox = d.bbox;
        if (d.pixels !== 0) res.problems.push(`${w.spec}: ${d.pixels} pixels differ, bbox ${JSON.stringify(d.bbox)}`);
        else row.identical = true; // same pixels, different encoding
      }
    }
    for (const x of [a, b]) fs.rmSync(x.work, { recursive: true, force: true });
    res.renders.push(row);
  }
  res.ok = res.problems.length === 0;
}

if (args.includes('--json')) console.log(JSON.stringify(results, null, 2));
else {
  console.log(`${'spec'.padEnd(26)} ${'files'.padStart(5)} ${'JS+assets'.padStart(10)} ${'fonts'.padStart(9)} ${'+optional'.padStart(9)}  renders  result`);
  for (const r of results) {
    const cl = r.closure;
    const rend = (r.renders || []).map((x) => (x.identical ? '=' : 'X')).join('');
    console.log(`${r.spec.padEnd(26)} ${String(cl?.files ?? '-').padStart(5)} ${(cl ? kb(cl.bytes) : '-').padStart(10)} ${(cl ? kb(cl.fontBytes) : '-').padStart(9)} ${(cl ? kb(cl.optionalFontBytes) : '-').padStart(9)}  ${rend.padEnd(7)}  ${r.ok ? 'PASS' : 'FAIL'}`);
    for (const p of r.problems) console.log('    ' + p);
    for (const x of r.renders || []) if (x.repoException) console.log(`    note: ${x.spec} throws in the repo render too: ${x.repoException}`);
  }
  console.log(`renders + logs + staged copies: ${outBase}`);
}
process.exit(results.every((r) => r.ok) ? 0 : 1);
