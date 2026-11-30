// Dynamic pass: stage the static closure into a scratch dir and render every
// widget of it with the host runner from there (docs/mac-berrry-os.md §3,
// "render the staged copy, not the repo"). A `require missing:` that is not
// an export.json exclusion is a file the static scan missed: it is resolved
// against the repo with the engine's rules, added, and the pass repeats until
// nothing new turns up. A load outside the staged tree is reported.

import fs from 'node:fs';
import path from 'node:path';
import { runWidget, parseLog, relUnder, findRunner, tmpDir } from './runner.mjs';
import { buildClosure } from './closure.mjs';
import { resolveModulePath } from './engine-resolve.mjs';

// Whether this runner build understands BERRRY_TRACE_FILES (being added to
// engine/fs.c); without it only require() loads are visible.
export function runnerHasTrace(runner) {
  try { return fs.readFileSync(runner).includes('BERRRY_TRACE_FILES'); } catch { return false; }
}

function stageFilesOnly(closure, dir) {
  for (const f of closure.files) {
    const dst = path.join(dir, f.path);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(closure.moduleRoot, f.path), dst);
  }
}

export function dynamicRun(closure, opts = {}) {
  const runner = opts.runner || findRunner();
  const stage = tmpDir('closure-');
  stageFilesOnly(closure, stage);
  const stageReal = fs.realpathSync(stage);
  const runs = [];
  const loaded = new Map();
  const outside = [];
  const missing = [];
  const found = [];          // repo files the static scan missed
  const tracedData = new Set();
  const excludedIds = new Set(closure.excluded.map((e) => (/^require\('(.+)'\)$/.exec(e.why) || [])[1]).filter(Boolean));
  const targets = closure.widgets.filter((w) => !w.iconOnly && (opts.allWidgets !== false || w.why === 'root'));
  for (const w of targets) {
    const widget = path.join(stage, w.dir, 'index.js');
    const r = runWidget({ runner, moduleRoot: stage, widget, fontsDir: closure.fontsDir, settleMs: opts.settleMs });
    const p = parseLog(r.log, { moduleRoot: stage, dataRoot: r.dataRoot });
    runs.push({ spec: w.spec, code: r.code, renderOk: p.renderOk, required: p.required.length, missing: p.missing.length, exceptions: p.exceptions });
    if (!loaded.has(w.dir + '/index.js')) loaded.set(w.dir + '/index.js', w.spec);
    for (const q of p.required) {
      const rr = relUnder(stageReal, q.path);
      if (!rr) { outside.push({ ...q, spec: w.spec }); continue; }
      if (!loaded.has(rr)) loaded.set(rr, `${w.spec} require('${q.id}')`);
    }
    for (const t of p.traced) if (!loaded.has(t.path)) loaded.set(t.path, `${w.spec} trace`);
    for (const t of p.tracedData) tracedData.add(t.op ? `${t.op} ${t.path}` : t.path);
    for (const m of p.missing) {
      const fromRel = relUnder(stageReal, m.from);
      const expected = excludedIds.has(m.id);
      const entry = { id: m.id, from: fromRel ?? m.from, spec: w.spec, expected };
      if (!expected && fromRel !== null) {
        const res = resolveModulePath(closure.moduleRoot, path.join(closure.moduleRoot, fromRel), m.id);
        const rr = res ? relUnder(closure.moduleRoot, res) : null;
        if (rr) { entry.resolvesTo = rr; found.push({ path: rr, by: `${w.spec}: require('${m.id}') from ${fromRel}` }); }
      }
      missing.push(entry);
    }
    if (!opts.keep) fs.rmSync(r.work, { recursive: true, force: true });
  }
  if (!opts.keep) fs.rmSync(stage, { recursive: true, force: true });
  const staticOnlyJs = closure.files.filter((f) => f.path.endsWith('.js') && !loaded.has(f.path) && f.why !== 'kernel').map((f) => ({ path: f.path, why: f.why }));
  return {
    traceFiles: runnerHasTrace(runner),
    runs, missing, outside, found, staticOnlyJs,
    dataTraced: [...tracedData],
  };
}

// Static closure + dynamic pass to a fixpoint; files only the engine found
// are part of the app and are merged in (with their own static closure).
export function closureWithDynamic(spec, o = {}) {
  if (o.noDynamic) return buildClosure(spec, o);
  const extra = [];
  let c, d;
  for (let iter = 0; iter < 6; iter++) {
    c = buildClosure(spec, { ...o, extraFiles: extra });
    d = dynamicRun(c, { allWidgets: !o.rootOnly, settleMs: o.settleMs });
    const have = new Set(c.files.map((f) => f.path));
    const fresh = d.found.filter((f) => !have.has(f.path) && !extra.some((e) => e.path === f.path));
    if (!fresh.length) break;
    extra.push(...fresh);
  }
  d.dynamicOnly = extra;
  c.dynamic = d;
  return c;
}
