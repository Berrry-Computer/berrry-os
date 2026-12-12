#!/usr/bin/env node
// tools/conform/gl-scene.mjs -- W5 "scene-equal" for app GL (docs/web-berrry-os.md).
// The C runner has no GL, so a shader app on it takes its software path; the
// web host with --query gl=1 takes the WebGL2 path. Pixels cannot match and
// the GL path swaps one layer (the GL surface's card) for the software one.
// Scene-equal means: frame by frame the layers the two paths share have
// the same structure, on the settled last frame they are identical (key,
// hit, z, rect, anchor, opacity, parent, clip, matrix, label), and the GL
// card stands where its software counterpart stands (rect, z, parent). Texture fields are left out (a GL surface is its
// own texture at the app's resolution). Extra web frames are allowed: a
// repeating GL batch composites frames the software path has no reason to.
//
//   node tools/conform/gl-scene.mjs C_DIR WEB_GL_DIR [case...]   (default: gl-* in C_DIR)
//   exit 0 when every case is scene-equal
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

// case -> {gl: GL-path key, sw: its software-path counterpart (null: none)}
const SWAP = {
  'gl-orrery': { gl: 'root/orr/sun', sw: 'root/orr/sun' },
  'gl-lavalamp': { gl: 'root/ll/lamp', sw: 'root/ll/lamp' },
  'gl-tidepool': { gl: 'root/tp/water', sw: 'root/tp/waterCpu' },
  'gl-synthwave': { gl: 'root/sw/sky', sw: 'root/sw/backdrop' },
  'gl-lantern': { gl: 'root/lantern/lamp', sw: null },   // the GL lamp light rides over the CPU page
};
const KEEP = ['key', 'owner', 'hit', 'z', 'x', 'y', 'w', 'h', 'ax', 'ay', 'o', 'parent', 'clip', 'm', 'label'];
// Mid-transition frames: a repeating GL batch adds composite frames, so an
// animated card (synthwave traffic) is sampled at other clock values. Every
// frame must agree on structure; positions must agree on the last frame of
// each case, after everything settled.
const STRUCT = ['key', 'owner', 'hit', 'z', 'w', 'h', 'ax', 'ay', 'parent', 'clip', 'label'];
const PLACE = ['z', 'x', 'y', 'w', 'h', 'ax', 'ay', 'parent', 'clip', 'm'];
// Real-time cases never settle (synthwave's traffic keeps gliding, the near
// cards ~17 px a frame), so their last frame is a clock sample too: only
// structure is compared there, never position.
const REALTIME = new Set(['gl-synthwave']);
const r3 = (v) => (typeof v === 'number' ? Math.round(v * 1000) / 1000 : v);
const pick = (l, keys) => JSON.stringify(Object.fromEntries(keys.filter((k) => k in l).map((k) => [k, Array.isArray(l[k]) ? l[k].map(r3) : r3(l[k])])));

const [A, B, ...only] = process.argv.slice(2);
if (!A || !B) { console.error('usage: gl-scene.mjs C_DIR WEB_GL_DIR [case...]'); process.exit(2); }
const cases = only.length ? only : readdirSync(A).filter((c) => c.startsWith('gl-')).sort();

function load(dir, c) {
  const p = join(dir, c, 'scene.json');
  if (!existsSync(p)) return null;
  const m = new Map();
  for (const r of JSON.parse(readFileSync(p, 'utf8'))) if (r.layers) m.set(r.f, r.layers);
  return m;
}

let bad = 0;
for (const c of cases) {
  const a = load(A, c), b = load(B, c), sw = SWAP[c] || { gl: null, sw: null };
  if (!a || !b) { console.log(`FAIL ${c}: scene.json missing in ${!a ? A : B}`); bad++; continue; }
  let why = '', shared = 0, glSeen = 0;
  const lastA = Math.max(...a.keys());
  for (const [f, la] of a) {
    const settled = f === lastA && !REALTIME.has(c), lb = b.get(f), keep = settled ? KEEP : STRUCT;
    if (!lb) { why = `frame ${f}: no web record`; break; }
    const ka = la.filter((l) => l.key !== sw.sw), kb = lb.filter((l) => l.key !== sw.gl);
    const sa = ka.map((l) => pick(l, keep)), sb = kb.map((l) => pick(l, keep));
    if (sa.length !== sb.length) { why = `frame ${f}: ${sa.length} vs ${sb.length} shared layers`; break; }
    const i = sa.findIndex((s, j) => s !== sb[j]);
    if (i >= 0) { why = `frame ${f} layer ${i}:\n     ${sa[i]}\n     ${sb[i]}`; break; }
    shared += sa.length;
    const g = lb.find((l) => l.key === sw.gl), s = sw.sw && la.find((l) => l.key === sw.sw);
    if (sw.gl && !g) { why = `frame ${f}: no GL card ${sw.gl}`; break; }
    if (g) glSeen++;
    if (g && s && settled && pick(g, PLACE) !== pick(s, PLACE)) { why = `frame ${f}: GL card ${sw.gl} not where ${sw.sw} is:\n     ${pick(s, PLACE)}\n     ${pick(g, PLACE)}`; break; }
  }
  if (why) { console.log(`FAIL ${c}: ${why}`); bad++; }
  else console.log(`ok   ${c}  ${a.size} frames${REALTIME.has(c) ? ' (real-time: structure only)' : ''}, ${shared} shared layer states equal, GL card in ${glSeen} (web frames: ${b.size})`);
}
process.exit(bad ? 1 : 0);
