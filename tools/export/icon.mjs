#!/usr/bin/env node
// icon.mjs -- an app's icon.js rendered through the real engine (host
// runner), then packed for each exporter. render-icon.sh is the CLI.
//
//   icon.mjs png  <spec> <size...> [--out DIR] [--inset F]  square PNGs, white ground
//   icon.mjs icns <spec> <out.icns> [--iconset DIR] macOS grid + iconutil
//   icon.mjs web  <spec> <outdir> [--name N]        favicons, PWA icons, manifest
//
// The icon is rendered at each target size (not scaled from one master), so
// small sizes get the stroke widths icon.js picks for them.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_MODULE_ROOT, DEFAULT_FONTS_DIR, buildSpecIndex, lookupSpec } from './lib/engine-resolve.mjs';
import { findRunner, runWidget, parseLog, tmpDir } from './lib/runner.mjs';
import { readPng, writePng, roundRectCoverage } from './lib/png.mjs';
import { launcherEntries } from './lib/closure.mjs';

// The spec must be the exact index key: "app.orrery@full()", not
// "app.orrery@full" (that falls back to the lettered tile).
export function iconSpec(spec, moduleRoot = DEFAULT_MODULE_ROOT) {
  const h = lookupSpec(buildSpecIndex(fs.realpathSync(moduleRoot)), spec);
  if (!h) throw new Error(`cannot resolve spec: ${spec}`);
  if (!h.entry.files['icon.js']) console.error(`warning: ${h.entry.spec} has no icon.js; rendering the lettered tile`);
  return h.entry.spec;
}

// One square render of icon.js at `size` px into `out`. `inset` (0..0.5)
// leaves that fraction of the size as white margin on each side.
export function renderIcon(spec, size, out, { moduleRoot = DEFAULT_MODULE_ROOT, fontsDir = DEFAULT_FONTS_DIR, inset = 0, runner } = {}) {
  runner = runner || findRunner();
  const dir = tmpDir('icon-');
  const widget = path.join(dir, 'icon-host.js');
  fs.writeFileSync(widget,
    `// scratch widget: draws one app icon full-bleed (tools/export/icon.mjs)\n` +
    `module.exports = { render: function (ctx, env) {\n` +
    `  ctx.clear('#ffffff');\n` +
    `  var m = Math.round(Math.min(env.w, env.h) * ${Number(inset)});\n` +
    `  env.renderIcon(${JSON.stringify(spec)}, { x: m, y: m, w: env.w - 2 * m, h: env.h - 2 * m });\n` +
    `} };\n`);
  const r = runWidget({ runner, moduleRoot: fs.realpathSync(moduleRoot), widget, fontsDir, w: size, h: size, outPng: out, env: { BERRRY_PAPER: '0' } });
  const p = parseLog(r.log, { moduleRoot });
  fs.rmSync(r.work, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
  if (!fs.existsSync(out) || !p.renderOk) throw new Error(`icon render failed for ${spec} @${size}:\n${r.log.slice(-800)}`);
  if (p.exceptions.length) throw new Error(`icon.js threw for ${spec}: ${p.exceptions[0]}`);
  return out;
}

// macOS icon grid: on a 1024 canvas the body is an 824 px rounded rect
// (radius ~185) centred with a transparent margin; black line art on white.
// The art is drawn inside the body with a further 10% margin.
function macGridIcon(spec, size, out, opts) {
  const body = Math.round(size * 824 / 1024);
  const off = Math.round((size - body) / 2);
  const radius = body * 185.4 / 824;
  const tmp = out + '.body.png';
  renderIcon(spec, body, tmp, { ...opts, inset: 0.1 });
  const art = readPng(tmp);
  fs.rmSync(tmp, { force: true });
  const data = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const cov = roundRectCoverage(x + 0.5, y + 0.5, off, off, body, body, radius);
      if (cov <= 0) continue;
      const d = (y * size + x) * 4;
      const ax = x - off, ay = y - off;
      const s = (Math.min(body - 1, Math.max(0, ay)) * body + Math.min(body - 1, Math.max(0, ax))) * 4;
      data[d] = art.data[s]; data[d + 1] = art.data[s + 1]; data[d + 2] = art.data[s + 2];
      data[d + 3] = Math.round(255 * cov);
    }
  }
  writePng(out, { width: size, height: size, data });
  return out;
}

export function buildIcns(spec, outIcns, { iconset, ...opts } = {}) {
  const set = iconset || path.join(tmpDir('iconset-'), 'AppIcon.iconset');
  fs.mkdirSync(set, { recursive: true });
  const runner = findRunner();
  const cache = new Map();
  for (const base of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const px = base * scale;
      const name = `icon_${base}x${base}${scale === 2 ? '@2x' : ''}.png`;
      if (!cache.has(px)) cache.set(px, macGridIcon(spec, px, path.join(set, name), { ...opts, runner }));
      else fs.copyFileSync(cache.get(px), path.join(set, name));
    }
  }
  const r = spawnSync('iconutil', ['-c', 'icns', set, '-o', outIcns], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`iconutil failed: ${r.stderr || r.error}`);
  return { icns: outIcns, iconset: set };
}

export function buildWebIcons(spec, outDir, { name, ...opts } = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const runner = findRunner();
  const o = { ...opts, runner };
  const files = {
    'favicon-16.png': renderIcon(spec, 16, path.join(outDir, 'favicon-16.png'), o),
    'favicon-32.png': renderIcon(spec, 32, path.join(outDir, 'favicon-32.png'), o),
    'apple-touch-icon.png': renderIcon(spec, 180, path.join(outDir, 'apple-touch-icon.png'), { ...o, inset: 0.08 }),
    'icon-192.png': renderIcon(spec, 192, path.join(outDir, 'icon-192.png'), { ...o, inset: 0.06 }),
    'icon-512.png': renderIcon(spec, 512, path.join(outDir, 'icon-512.png'), { ...o, inset: 0.06 }),
    // maskable: the art inside the 80% safe circle
    'icon-maskable-512.png': renderIcon(spec, 512, path.join(outDir, 'icon-maskable-512.png'), { ...o, inset: 0.14 }),
  };
  const manifest = {
    name: name || spec,
    short_name: name || spec,
    start_url: '.',
    display: 'standalone',
    background_color: '#ffffff',
    theme_color: '#ffffff',
    icons: [
      { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: 'icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
  fs.writeFileSync(path.join(outDir, 'manifest.webmanifest'), JSON.stringify(manifest, null, 2) + '\n');
  const head = [
    '<link rel="icon" type="image/png" sizes="32x32" href="favicon-32.png">',
    '<link rel="icon" type="image/png" sizes="16x16" href="favicon-16.png">',
    '<link rel="apple-touch-icon" href="apple-touch-icon.png">',
    '<link rel="manifest" href="manifest.webmanifest">',
  ].join('\n');
  fs.writeFileSync(path.join(outDir, 'icons-head.html'), head + '\n');
  return { files: Object.keys(files), manifest: 'manifest.webmanifest', head: 'icons-head.html' };
}

function appName(spec) {
  const l = launcherEntries(fs.realpathSync(DEFAULT_MODULE_ROOT)).get(spec);
  return l ? l.label : spec.replace(/^app\./, '').split('@')[0];
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, rawSpec, ...rest] = process.argv.slice(2);
  const flag = (k) => { const i = rest.indexOf(k); if (i < 0) return null; const v = rest[i + 1]; rest.splice(i, 2); return v; };
  const usage = 'usage: icon.mjs png <spec> <size...> [--out DIR] | icns <spec> <out.icns> [--iconset DIR] | web <spec> <outdir> [--name N]';
  if (!cmd || !rawSpec) { console.error(usage); process.exit(2); }
  try {
    const spec = iconSpec(rawSpec);
    const tag = spec.replace(/\(\)$/, '').replace(/[^A-Za-z0-9._@+-]/g, '_');
    if (cmd === 'png') {
      const out = flag('--out') || '.';
      const inset = Number(flag('--inset') || 0);   // white margin per side, a fraction of the size
      fs.mkdirSync(out, { recursive: true });
      const sizes = rest.map(Number).filter((n) => n > 0);
      if (!sizes.length) throw new Error('give at least one size');
      const runner = findRunner();
      for (const s of sizes) console.log(renderIcon(spec, s, path.resolve(out, `${tag}-${s}.png`), { runner, inset }));
    } else if (cmd === 'icns') {
      const iconset = flag('--iconset');
      const out = rest[0];
      if (!out) throw new Error('give the .icns output path');
      const r = buildIcns(spec, path.resolve(out), { iconset: iconset && path.resolve(iconset) });
      console.log(r.icns); console.log(r.iconset);
    } else if (cmd === 'web') {
      const name = flag('--name') || appName(spec);
      const out = rest[0];
      if (!out) throw new Error('give the output dir');
      const r = buildWebIcons(spec, path.resolve(out), { name });
      for (const f of [...r.files, r.manifest, r.head]) console.log(path.join(path.resolve(out), f));
    } else { console.error(usage); process.exit(2); }
  } catch (e) { console.error('icon: ' + e.message); process.exit(1); }
}
