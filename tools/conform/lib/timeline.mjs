// tools/conform/lib/timeline.mjs -- read a conformance timeline and say how
// the C host runner runs it. Used by run-c.sh; the web runner reads the same
// file with its own code, so this holds no behaviour, only the mapping.
//
//   node timeline.mjs args <case.timeline.json> <workdir>
//     prints NUL-separated: ENV k=v ... then ARG a ... (shell reads it)
//   node timeline.mjs name <case.timeline.json>
//   node timeline.mjs resolve <spec>          widget index.js path
import { readFileSync, existsSync, readdirSync, statSync, writeFileSync, copyFileSync, mkdirSync, rmSync, cpSync } from 'node:fs';
import { dirname, join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const JS_ROOT = join(ROOT, 'os');

export const DEFAULTS = {
  geometry: { w: 600, h: 800, dpi: 160 },
  cadence: 'ink',
  caps: 'web',
  seed: 1,
  clock: { start: 1780000000000, dt: 16 },
  frames: 'last',
};

export function caseName(file) {
  return basename(file).replace(/\.timeline\.json$/, '').replace(/\.json$/, '');
}

export function loadTimeline(file) {
  const t = JSON.parse(readFileSync(file, 'utf8'));
  if (t.v !== 1) throw new Error(`${file}: "v" must be 1`);
  if (!t.spec && !t.widget) throw new Error(`${file}: needs "spec"`);
  return t;
}

function findDir(base, name, depth) {
  if (depth < 0 || !existsSync(base)) return null;
  const entries = readdirSync(base).sort();
  for (const e of entries) {
    const p = join(base, e);
    if (e.startsWith(name) && existsSync(join(p, 'index.js'))) return p;
  }
  for (const e of entries) {
    const p = join(base, e);
    if (statSync(p).isDirectory() && !e.includes('@')) {
      const hit = findDir(p, name, depth - 1);
      if (hit) return hit;
    }
  }
  return null;
}

// Same rules as hosts/kindle/render-app-host.sh: app.* under apps/ (then
// dev/), other entities by their name under widgets/ controls/ dev/.
export function resolveSpec(spec) {
  const bare = spec.replace(/\(.*$/, '');
  let dir = null;
  if (bare.startsWith('app.')) {
    const name = bare.slice(4).replace(/\./g, '_');
    dir = findDir(join(JS_ROOT, 'apps'), name, 2) || findDir(join(JS_ROOT, 'dev'), name, 1);
  } else if (bare.includes('.')) {
    const name = bare.slice(bare.indexOf('.') + 1).replace(/\./g, '_');
    for (const top of ['widgets', 'controls', 'dev']) {
      dir = findDir(join(JS_ROOT, top), name, 2);
      if (dir) break;
    }
  }
  if (!dir) throw new Error(`cannot resolve spec: ${spec}`);
  return join(dir, 'index.js');
}

export function capsFile(t, caseDir, work) {
  const caps = t.caps === undefined ? DEFAULTS.caps : t.caps;
  if (caps === 'host' || caps === null) return null;
  if (typeof caps === 'string') {
    const p = join(ROOT, 'hosts/web/conform/caps', caps + '.json');
    if (!existsSync(p)) throw new Error(`no caps profile ${p}`);
    return p;
  }
  const p = join(work, 'caps.json');
  writeFileSync(p, JSON.stringify(caps));
  return p;
}

export function runnerArgs(file, work) {
  const t = loadTimeline(file);
  const caseDir = dirname(resolve(file));
  const g = Object.assign({}, DEFAULTS.geometry, t.geometry || {});
  const clock = Object.assign({}, DEFAULTS.clock, t.clock || {});
  mkdirSync(work, { recursive: true });
  const env = {
    TZ: 'UTC',
    BERRRY_CONFORM: '1',
    BERRRY_CONFORM_SEED: String(t.seed === undefined ? DEFAULTS.seed : t.seed),
    BERRRY_CONFORM_START: String(clock.start),
    BERRRY_LAYER_CADENCE: t.cadence || DEFAULTS.cadence,
    BERRRY_KINDLE_FONTS_DIR: join(ROOT, 'testbed/fonts'),
  };
  // "panel": "eink" (the Kindle host's own, default) | "lcd". The layer
  // cadence above does not change the panel.
  // env.system.platform: "web" under the web profile (apps that ask
  // isKindle(env) take the web's branch on both sides), else the host's own.
  const platform = t.platform || ((t.caps === undefined ? DEFAULTS.caps : t.caps) === 'web' ? 'web' : null);
  if (platform) env.BERRRY_CONFORM_PLATFORM = platform;
  if (t.panel) env.BERRRY_PANEL_EINK = t.panel === 'lcd' ? '0' : '1';
  const args = [];
  const widget = t.widget ? join(JS_ROOT, t.widget, 'index.js') : resolveSpec(t.spec);
  args.push('--w', String(g.w), '--h', String(g.h), '--dpi', String(g.dpi));
  if (g.scale) args.push('--scale', String(g.scale));
  const caps = capsFile(t, caseDir, work);
  if (caps) args.push('--caps', caps);
  if (t.params && Object.keys(t.params).length) args.push('--params', JSON.stringify(t.params));
  if (t.cacheShared && Object.keys(t.cacheShared).length) args.push('--cache-shared', JSON.stringify(t.cacheShared));
  const statePath = join(work, 'route-state.json');
  if (t.state) {
    const src = typeof t.state === 'string' ? resolve(caseDir, t.state) : null;
    if (src) copyFileSync(src, statePath);
    else writeFileSync(statePath, JSON.stringify(t.state));
  }
  args.push('--state', statePath);
  // VIBE_DATA is always a fresh copy under work/ (the fixture's data/, or
  // empty): writes never reach the repo, and no run sees another's files.
  const data = join(work, 'data');
  rmSync(data, { recursive: true, force: true });
  mkdirSync(data, { recursive: true });
  if (t.fixture) {
    const fx = resolve(caseDir, 'fixtures', t.fixture);
    const src = existsSync(join(fx, 'data')) ? join(fx, 'data') : fx;
    cpSync(src, data, { recursive: true });
    if (existsSync(join(fx, 'fakes.json'))) args.push('--fakes', join(fx, 'fakes.json'));
  }
  args.push('--data-root', data);
  if (t.fakes) args.push('--fakes', resolve(caseDir, t.fakes));
  args.push('--timeline', resolve(file));
  return { env, args, widget, frames: t.frames || DEFAULTS.frames };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, a, b] = process.argv.slice(2);
  try {
    if (cmd === 'name') {
      process.stdout.write(caseName(a) + '\n');
    } else if (cmd === 'resolve') {
      process.stdout.write(resolveSpec(a) + '\n');
    } else if (cmd === 'args') {
      const r = runnerArgs(a, b);
      const parts = [];
      for (const [k, v] of Object.entries(r.env)) parts.push('ENV', `${k}=${v}`);
      if (r.frames === 'each') parts.push('ENV', `BERRRY_TIMELINE_FRAMES=${join(b, '..', 'frames')}`);
      for (const x of r.args) parts.push('ARG', x);
      parts.push('ARG', r.widget);
      process.stdout.write(parts.join('\0') + '\0');
    } else {
      console.error('usage: timeline.mjs args|name|resolve ...');
      process.exit(2);
    }
  } catch (e) {
    console.error('timeline: ' + e.message);
    process.exit(1);
  }
}
