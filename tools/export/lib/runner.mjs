// Driving the Mac host runner (hosts/kindle/artifacts/berrry-js-runner-host,
// engine/*.c + hosts/kindle/kindle.c on QuickJS) for the dynamic closure
// pass, the copy-and-render check and icon renders.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT } from './engine-resolve.mjs';

export const FAKE_TIME = '1764417600000'; // 2025-11-29 12:00 UTC: renders must not depend on the clock

export function findRunner({ build = true } = {}) {
  const p = process.env.BERRRY_RUNNER || path.join(REPO_ROOT, 'hosts/kindle/artifacts/berrry-js-runner-host');
  if (fs.existsSync(p)) return p;
  if (!build) return null;
  const r = spawnSync('sh', [path.join(REPO_ROOT, 'hosts/kindle/build-berrry-js-runner.sh'), 'host'], { stdio: ['ignore', 'ignore', 'inherit'] });
  if (r.status !== 0 || !fs.existsSync(p)) throw new Error('could not build the host runner');
  return p;
}

export function tmpDir(prefix) {
  const base = process.env.BERRRY_EXPORT_TMP || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, prefix));
}

// One render. Each run gets its own cwd/state/data dir so nothing leaks
// between runs, and the cwd keeps the runner's relative font defaults
// (testbed/fonts/...) from resolving, so both sides of a comparison use only
// the fonts we hand them.
export function runWidget({ runner, moduleRoot, widget, fontsDir, monoFont, w = 600, h = 800, outPng,
  params, settleMs, extra = [], dataRoot, env = {}, color = true }) {
  const work = tmpDir('run-');
  const state = path.join(work, 'state', 'w.json');
  fs.mkdirSync(path.dirname(state), { recursive: true });
  const data = dataRoot || path.join(work, 'data');
  fs.mkdirSync(data, { recursive: true });
  const args = [
    '--stdlib', path.join(moduleRoot, 'lib/_stdlib.js'),
    '--module-root', moduleRoot,
    '--font', path.join(fontsDir, 'Inter-Regular.ttf'),
    '--w', String(w), '--h', String(h),
    '--state', state, '--no-restore', '--no-hot-reload',
    '--data-root', data,
  ];
  if (color) args.push('--color');
  if (outPng) args.push('--out-png', outPng);
  if (params) args.push('--params', typeof params === 'string' ? params : JSON.stringify(params));
  if (settleMs) args.push('--settle-ms', String(settleMs));
  args.push(...extra, widget);
  const e = {
    ...process.env,
    BERRRY_KINDLE_FONTS_DIR: fontsDir,
    BERRRY_KINDLE_FAKE_TIME: FAKE_TIME,
    BERRRY_TRACE_FILES: '1',
    BERRRY_NAV_SLIDE: '0',
    ...env,
  };
  if (monoFont) e.BERRRY_KINDLE_MONO_FONT = monoFont; else delete e.BERRRY_KINDLE_MONO_FONT;
  delete e.BERRRY_KINDLE_FONT;
  const r = spawnSync(runner, args, { cwd: work, env: e, encoding: 'utf8', timeout: 60000, maxBuffer: 64 << 20 });
  const log = (r.stdout || '') + (r.stderr || '');
  return { code: r.status, signal: r.signal, log, work, dataRoot: data };
}

const HEADER_KEYS = /^(widget|stdlib|module_root|font|mono_font|bold_font|state|kernel)=/;

// required X -> path, require missing: X from dir, JS exceptions, and (when
// the engine has BERRRY_TRACE_FILES) any absolute path a log line names.
export function parseLog(log, { moduleRoot, dataRoot }) {
  const out = { required: [], missing: [], exceptions: [], traced: [], tracedData: [], renderOk: false };
  const mr = fs.realpathSync(moduleRoot);
  const dr = dataRoot ? fs.realpathSync(dataRoot) : null;
  const lines = log.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    let m;
    if ((m = /^required (\S+) -> (.+)$/.exec(l))) { out.required.push({ id: m[1], path: m[2] }); continue; }
    if ((m = /^require missing: (\S+) from (.+)$/.exec(l))) { out.missing.push({ id: m[1], from: m[2] }); continue; }
    if (/^render ok/.test(l)) out.renderOk = true;
    if (/JS exception/.test(l)) { out.exceptions.push(lines.slice(i, i + 4).join('\n')); continue; }
    if (HEADER_KEYS.test(l)) continue;
    // BERRRY_TRACE_FILES=1 (engine/trace.c): {"f":N,"op":"read","arg":"x","path":"/abs"|null}
    if (l.startsWith('{') && l.includes('"op"')) {
      let j = null;
      try { j = JSON.parse(l); } catch {}
      if (j && j.op) {
        const p = j.path ? (() => { try { return fs.realpathSync(j.path); } catch { return j.path; } })() : null;
        if (p && p.startsWith(mr + '/')) out.traced.push({ path: path.relative(mr, p), op: j.op, arg: j.arg });
        else if (p && dr && p.startsWith(dr + '/')) out.tracedData.push({ path: path.relative(dr, p), op: j.op, arg: j.arg });
        else out.tracedData.push({ path: p || j.arg, op: j.op, arg: j.arg, unresolved: !p });
        continue;
      }
    }
    for (const pm of l.matchAll(/(\/[^\s'",;:()]+)/g)) {
      const p = pm[1];
      if (p.startsWith(mr + '/')) out.traced.push({ path: path.relative(mr, p), line: l });
      else if (dr && p.startsWith(dr + '/')) out.tracedData.push({ path: path.relative(dr, p), line: l });
    }
  }
  return out;
}

export function relUnder(root, p) {
  const r = path.relative(fs.realpathSync(root), p);
  return r.startsWith('..') ? null : r.split(path.sep).join('/');
}
