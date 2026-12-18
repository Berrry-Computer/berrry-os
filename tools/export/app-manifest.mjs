#!/usr/bin/env node
// app-manifest.mjs -- release/apps/<id>.json, read with its defaults filled in.
// docs/standalone-apps.md is the format; scripts/build-app.sh and the release
// scripts are the callers.
//
//   app-manifest.mjs list                         ids, one per line
//   app-manifest.mjs show <id>                    the normalized manifest (JSON)
//   app-manifest.mjs get <id> <key[.key]>         one field ('' when unset; arrays/objects as JSON)
//   app-manifest.mjs entry <id>                   the root's index.js under os/ (engine/modules.c rules)
//   app-manifest.mjs app-json <id> <out>          berrry-app.json extras (hosts/ios/Runtime.m)
//   app-manifest.mjs ios-params <id> <dir> <out>  params for tools/ios/standalone-project.rb

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSpecIndex, lookupSpec } from './lib/engine-resolve.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DIR = path.join(ROOT, 'release/apps');

const KEYS = ['id', 'name', 'productName', 'bundleId', 'root', 'icon', 'version', 'include', 'standalone',
  'features', 'capabilities', 'mac', 'ios', 'description'];
// terminal: the PTY/terminal, ios_system and the command frameworks
// (BERRRY_TERMINAL); default on for the OS, off for a standalone app.
// wineCatalog: "full" (every berrry.wine program) or "store" (only the ones
// os/lib/_wine_licenses.js marks free to redistribute; docs/berrry-wine.md,
// "Store catalog"). BERRRY_WINE_CATALOG=full|store overrides the manifest at
// build time (a DIY full build of a store manifest).
const FEATURES = { wine: false, angle: false, claudeHost: false, curlNative: false, linuxkit: false, bridge: false, terminal: false,
  wineCatalog: 'full' };
// What a standalone app cannot do (no terminal, no URL scheme, no share
// sheet target, no Files picker): off unless its manifest turns one back on.
const STANDALONE_CAPS = { pty: false, terminal: false, localCommands: false, bgAgent: false, deepLink: false,
  openIn: false, folderAccess: false, linuxGuest: false, appList: false };
// iOS: the runtime links Contacts, EventKit, Photos, AVFoundation and
// CoreLocation whatever the app, and App Store Connect refuses a binary that
// references one of them without its purpose string (ITMS-90683).
const USAGE = {
  NSLocationWhenInUseUsageDescription: '%s uses your location only when one of its screens asks for it.',
  NSMicrophoneUsageDescription: '%s uses the microphone only when you start a recording.',
  NSCameraUsageDescription: '%s uses the camera only when you choose to take a photo.',
  NSContactsUsageDescription: '%s reads your contacts only when you open a screen that shows them.',
  NSCalendarsUsageDescription: '%s reads your calendars only when you open a screen that shows them.',
  NSCalendarsFullAccessUsageDescription: '%s reads your calendars only when you open a screen that shows them.',
  NSPhotoLibraryUsageDescription: '%s opens your photo library only when you choose a photo.',
  NSPhotoLibraryAddUsageDescription: '%s saves a photo to your library only when you ask it to.',
};

function fail(msg) { console.error('app-manifest: ' + msg); process.exit(2); }

export function listIds() {
  return fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort();
}

export function loadManifest(id) {
  const file = path.join(DIR, id + '.json');
  if (!fs.existsSync(file)) fail(`no ${path.relative(ROOT, file)} (have: ${listIds().join(', ')})`);
  let m;
  try { m = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { fail(`${file}: ${e.message}`); }
  for (const k of Object.keys(m)) if (!KEYS.includes(k) && !k.startsWith('_')) fail(`${id}.json: unknown key ${k}`);
  if (m.id && m.id !== id) fail(`${id}.json: id is "${m.id}", the file name says "${id}"`);
  for (const k of ['name', 'bundleId', 'root']) if (!m[k]) fail(`${id}.json: ${k} is required`);
  if (!/^[A-Za-z0-9.-]+$/.test(m.bundleId)) fail(`${id}.json: bad bundleId ${m.bundleId}`);
  if (!/\(.*\)$/.test(m.root)) fail(`${id}.json: root needs its "()": ${m.root}`);
  const include = m.include === undefined ? [] : m.include;
  if (include !== 'all' && !Array.isArray(include)) fail(`${id}.json: include is a list of os/ paths or "all"`);
  for (const f of Object.keys(m.features || {})) if (!(f in FEATURES)) fail(`${id}.json: unknown feature ${f}`);
  const standalone = m.standalone !== undefined ? !!m.standalone : include !== 'all';
  const terminal = m.features && m.features.terminal !== undefined ? !!m.features.terminal : !standalone;
  const wineCatalog = process.env.BERRRY_WINE_CATALOG || (m.features && m.features.wineCatalog) || FEATURES.wineCatalog;
  if (wineCatalog !== 'full' && wineCatalog !== 'store') fail(`${id}: wineCatalog is "full" or "store", not "${wineCatalog}"`);
  // A standalone app that keeps the terminal (features.terminal) keeps its caps.
  const offCaps = { ...STANDALONE_CAPS };
  if (terminal) { delete offCaps.pty; delete offCaps.terminal; delete offCaps.localCommands; }
  return {
    id,
    name: m.name,
    productName: m.productName || m.name.replace(/[^A-Za-z0-9]/g, '') || 'App',
    bundleId: m.bundleId,
    root: m.root,
    icon: m.icon || m.root,
    version: String(m.version || '0.1.0'),
    include,
    standalone,
    features: { ...FEATURES, ...(m.features || {}), terminal, wineCatalog },
    capabilities: { ...(standalone ? offCaps : {}), ...(m.capabilities || {}) },
    mac: m.mac || {},
    ios: m.ios || {},
    description: m.description || '',
    file: path.relative(ROOT, file),
  };
}

// What hosts/ios/Runtime.m (load_bundled_app) and hosts/mac/MacMain.m read,
// beyond the entry the exporter writes.
export function appJson(m) {
  const out = { standalone: m.standalone, name: m.name, appId: m.id, capabilities: m.capabilities };
  if (m.features.bridge) out.bridge = true;
  if (m.features.wine) out.wineCatalog = m.features.wineCatalog;
  if (m.mac.window) out.window = m.mac.window;
  if (m.ios.ipadToBottom) out.ipadToBottom = true;
  return out;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, id, a, b] = process.argv.slice(2);
  if (cmd === 'list') { console.log(listIds().join('\n')); process.exit(0); }
  if (!cmd || !id) fail('usage: app-manifest.mjs list | show <id> | get <id> <key> | app-json <id> <out> | ios-params <id> <dir> <out>');
  const m = loadManifest(id);
  if (cmd === 'show') console.log(JSON.stringify(m, null, 2));
  else if (cmd === 'get') {
    const v = (a || '').split('.').reduce((o, k) => (o == null ? o : o[k]), m);
    process.stdout.write(v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
  } else if (cmd === 'entry') {
    const h = lookupSpec(buildSpecIndex(path.join(ROOT, 'os')), m.root);
    if (!h || !h.entry.files['index.js']) fail(`${id}.json: root ${m.root} does not resolve under os/`);
    process.stdout.write(h.entry.files['index.js']);
  } else if (cmd === 'app-json') {
    fs.writeFileSync(a, JSON.stringify(appJson(m), null, 2) + '\n');
  } else if (cmd === 'ios-params') {
    const dir = path.resolve(a);
    const usage = {};
    for (const [k, v] of Object.entries(USAGE)) usage[k] = v.replace('%s', m.name);
    const p = {
      productName: m.productName, displayName: m.ios.displayName || m.name, bundleId: m.bundleId, version: m.version,
      widgets: path.join(dir, 'stage/widgets'), fonts: path.join(dir, 'stage/fonts'), legal: path.join(dir, 'stage/legal'),
      assets: path.join(dir, 'Assets.xcassets'), appJson: path.join(dir, 'berrry-app.json'),
      infoPlist: path.join(dir, 'Info.plist'),
      claudeHost: m.features.claudeHost && m.features.terminal, curlNative: m.features.curlNative && m.features.terminal,
      terminal: m.features.terminal,
      usage, orientations: m.ios.orientations || null,
    };
    fs.writeFileSync(b, JSON.stringify(p, null, 2) + '\n');
  } else fail('unknown command ' + cmd);
}
