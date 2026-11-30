#!/usr/bin/env node
// caps-scan.mjs <spec> [--json] -- which env.capabilities an app needs or
// probes, from the launcher's `requires` entry, the app's export.json and a
// static scan of its closure; plus what that means for each exporter.
//
//   requires   hard: the launcher tile / export.json says the app needs it
//   uses       the app's own files call the API (env.http, env.layers.gl, ...)
//              or require a layer-4 lib / provider (_mic, location, ...)
//   checks     the app's own files feature-detect it (hostSupports, hasJni,
//              env.capabilities.x): it degrades without it
//   libUses / libChecks   the same, seen only inside shared lib/ or
//              data/providers modules: hints, the app may not reach them
//
// Exit 4 with --flavor <name> when a `requires` key is not available there.

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildClosure } from './lib/closure.mjs';

// What a capability means per exporter. mac: Info.plist usage strings and
// sandbox entitlements (App Store flavor) / bundled pieces; web: Permissions
// Policy features or browser APIs. `flavors` lists where it can work at all.
export const CAP_MAP = {
  network:          { mac: { entitlements: ['com.apple.security.network.client'] }, web: { note: 'fetch; CORS applies' }, flavors: ['diy', 'store', 'web'] },
  appGl:            { mac: { bundle: ['ANGLE (libEGL, libGLESv2)'] }, web: { api: 'WebGL2' }, flavors: ['diy', 'store', 'web'] },
  audio:            { mac: {}, web: { note: 'AudioContext; starts on a user gesture' }, flavors: ['diy', 'store', 'web'] },
  midiSynth:        { mac: {}, web: { note: 'engine synth needs wasm or a JS port' }, flavors: ['diy', 'store'] },
  audioCapture:     { mac: { plist: ['NSMicrophoneUsageDescription'], entitlements: ['com.apple.security.device.audio-input'] }, web: { permission: 'microphone' }, flavors: ['diy', 'store', 'web'] },
  camera:           { mac: { plist: ['NSCameraUsageDescription'], entitlements: ['com.apple.security.device.camera'] }, web: { permission: 'camera' }, flavors: ['diy', 'store', 'web'] },
  gps:              { mac: { plist: ['NSLocationUsageDescription', 'NSLocationWhenInUseUsageDescription'], entitlements: ['com.apple.security.personal-information.location'] }, web: { permission: 'geolocation' }, flavors: ['diy', 'store', 'web'] },
  contactsProvider: { mac: { plist: ['NSContactsUsageDescription'], entitlements: ['com.apple.security.personal-information.addressbook'] }, web: { note: 'unavailable' }, flavors: ['diy', 'store'] },
  calendarProvider: { mac: { plist: ['NSCalendarsFullAccessUsageDescription', 'NSCalendarsUsageDescription'], entitlements: ['com.apple.security.personal-information.calendars'] }, web: { note: 'unavailable' }, flavors: ['diy', 'store'] },
  pty:              { mac: { note: 'DIY runtime only (children inherit the sandbox)' }, web: { note: 'unavailable' }, flavors: ['diy'] },
  terminal:         { mac: { note: 'DIY runtime only' }, web: { note: 'unavailable' }, flavors: ['diy'] },
  clipboard:        { mac: {}, web: { permission: 'clipboard-read, clipboard-write' }, flavors: ['diy', 'store', 'web'] },
  openUrl:          { mac: {}, web: { api: 'window.open' }, flavors: ['diy', 'store', 'web'] },
  share:            { mac: {}, web: { api: 'navigator.share' }, flavors: ['diy', 'store', 'web'] },
  haptics:          { mac: {}, web: { api: 'navigator.vibrate' }, flavors: ['diy', 'store', 'web'] },
  alarms:           { mac: { note: 'needs services/ (jobs) in the export' }, web: { note: 'only while the tab is open' }, flavors: ['diy', 'store'] },
  bg:               { mac: { note: 'NSProcessInfo activity (env.keepalive)' }, web: {}, flavors: ['diy', 'store'] },
  webview:          { mac: { note: 'WKWebView (not in the player yet)' }, web: { api: 'iframe' }, flavors: [] },
  androidJni:       { mac: { note: 'absent; app must degrade' }, web: { note: 'absent' }, flavors: [] },
  telephony:        { mac: {}, web: {}, flavors: [] },
  sms:              { mac: {}, web: {}, flavors: [] },
  messageHandoff:   { mac: {}, web: {}, flavors: [] },
};

export function capsReport(c, flavor) {
  const keys = new Set([...c.caps.requires, ...Object.keys(c.caps.uses), ...Object.keys(c.caps.checks)]);
  const mac = { plist: new Set(), entitlements: new Set(), bundle: new Set(), notes: [] };
  const web = { permissions: new Set(), apis: new Set(), notes: [] };
  for (const k of keys) {
    const m = CAP_MAP[k];
    if (!m) continue;
    const hard = c.caps.requires.includes(k) || !!c.caps.uses[k];
    if (!hard) continue; // feature-detected only: no permission asked up front
    (m.mac.plist || []).forEach((x) => mac.plist.add(x));
    (m.mac.entitlements || []).forEach((x) => mac.entitlements.add(x));
    (m.mac.bundle || []).forEach((x) => mac.bundle.add(x));
    if (m.mac.note) mac.notes.push(`${k}: ${m.mac.note}`);
    if (m.web.permission) web.permissions.add(m.web.permission);
    if (m.web.api) web.apis.add(m.web.api);
    if (m.web.note) web.notes.push(`${k}: ${m.web.note}`);
  }
  const unavailable = flavor ? c.caps.requires.filter((k) => CAP_MAP[k] && !CAP_MAP[k].flavors.includes(flavor)) : [];
  return {
    spec: c.spec,
    requires: c.caps.requires,
    uses: c.caps.uses, checks: c.caps.checks, libUses: c.caps.libUses, libChecks: c.caps.libChecks,
    flags: c.uses,
    mac: { plist: [...mac.plist], entitlements: [...mac.entitlements], bundle: [...mac.bundle], notes: mac.notes },
    web: { permissions: [...web.permissions], apis: [...web.apis], notes: web.notes },
    flavor: flavor || null, unavailable,
  };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const fi = args.indexOf('--flavor');
  const flavor = fi >= 0 ? args[fi + 1] : null;
  const spec = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--flavor');
  if (!spec) { console.error('usage: caps-scan.mjs <spec> [--json] [--flavor diy|store|web]'); process.exit(2); }
  let c;
  try { c = buildClosure(spec); } catch (e) { console.error('caps-scan: ' + e.message); process.exit(1); }
  const r = capsReport(c, flavor);
  if (json) console.log(JSON.stringify(r, null, 2));
  else {
    const ev = (o) => Object.entries(o).map(([k, v]) => `    ${k.padEnd(18)} ${v.slice(0, 3).join('; ')}${v.length > 3 ? ` (+${v.length - 3})` : ''}`).join('\n') || '    -';
    console.log(`${r.spec}\n  requires: ${r.requires.join(', ') || '-'}`);
    console.log(`  uses:\n${ev(r.uses)}\n  checks (degrades without):\n${ev(r.checks)}`);
    console.log(`  via libs (hints): uses ${Object.keys(r.libUses).join(', ') || '-'}; checks ${Object.keys(r.libChecks).join(', ') || '-'}`);
    console.log(`  flags: ${Object.entries(r.flags).filter(([, v]) => v).map(([k]) => k).join(', ') || '-'}`);
    console.log(`  mac: plist ${r.mac.plist.join(', ') || '-'}; entitlements ${r.mac.entitlements.join(', ') || '-'}; bundle ${r.mac.bundle.join(', ') || '-'}`);
    for (const n of r.mac.notes) console.log('       ' + n);
    console.log(`  web: permissions ${r.web.permissions.join(', ') || '-'}; apis ${r.web.apis.join(', ') || '-'}`);
    for (const n of r.web.notes) console.log('       ' + n);
    if (flavor) console.log(`  flavor ${flavor}: ${r.unavailable.length ? 'UNAVAILABLE ' + r.unavailable.join(', ') : 'ok'}`);
  }
  if (r.unavailable.length) process.exit(4);
}
