#!/usr/bin/env node
// Weather's My Location on Android: the permission dialog, its answer and the
// fallback, with and without a location saved by an earlier launch.
'use strict';
const assert = require('assert'), fs = require('fs'), path = require('path'), vm = require('vm');
const file = path.join(__dirname, '../os/apps/internet/weather@full/index.js');

function launch({ saved, grantAt }) {
  let now = 1000;
  const calls = { ask: 0, get: 0, ip: 0 }, timers = [];
  const prov = {
    available: () => true,
    permission: () => Promise.resolve(now >= grantAt),
    askPermission: () => { calls.ask++; return Promise.resolve(true); },
    get: () => { calls.get++; return Promise.resolve({ lat: 37.8, lng: -122.2 }); },
  };
  const scope = { module: { exports: {} }, console, Promise, WeakMap, JSON, Math,
    Date: class extends Date { static now() { return now; } },
    require: name => name === 'location' ? prov : {},
    netUnavailable: () => false, isNetError: () => false };
  scope.exports = scope.module.exports;
  vm.runInNewContext(fs.readFileSync(file, 'utf8') +
    '\nfetchForCity = function () {}; module.exports.__detect = detectLocation;', scope, { filename: file });
  const city = { name: 'My Location', isLocal: true, error: null,
    lat: saved ? 40.7 : null, lon: saved ? -74 : null };
  const env = { state: { cities: [city] }, timeout: ms => timers.push(now + ms),
    http: (url, o, cb) => { if (/ip-api/.test(url)) { calls.ip++; cb({ json: { lat: 1, lon: 2, city: 'ISP' } }); } else cb({}); } };
  // Frames come only from the timers the app itself asked for.
  async function run(until) {
    scope.module.exports.__detect(env);
    for (let i = 0; i < 200; i++) {
      for (let k = 0; k < 8; k++) await Promise.resolve();
      timers.sort((a, b) => a - b);
      if (!timers.length || timers[0] > until) break;
      now = Math.max(now, timers.shift());
      scope.module.exports.__detect(env);
    }
  }
  return { run, calls, city };
}

(async () => {
  for (const saved of [false, true]) {
    const name = saved ? 'saved location' : 'first launch';
    const yes = launch({ saved, grantAt: 4000 });
    await yes.run(30000);
    assert.deepStrictEqual([yes.calls.ask, yes.calls.get, yes.calls.ip], [1, 1, 0], name + ': grant starts the real fix');
    assert.strictEqual(yes.city.lat, 37.8, name + ': live fix shown');
    const no = launch({ saved, grantAt: Infinity });
    await no.run(60000);
    assert.deepStrictEqual([no.calls.ask, no.calls.get, no.calls.ip], [1, 0, 1], name + ': no answer falls back once');
    const held = launch({ saved, grantAt: 0 });
    await held.run(30000);
    assert.deepStrictEqual([held.calls.ask, held.calls.get, held.calls.ip], [0, 1, 0], name + ': already granted, no dialog');
  }
  console.log('PASS weather location permission: grant, no answer, already granted; first launch and saved location');
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
