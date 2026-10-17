const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
let liveRequests = 0, resolveFix, rejectFix;
const provider = {
  get: async () => { throw 'no cached fix'; },
  getFresh: () => { liveRequests++; return new Promise((resolve, reject) => { resolveFix = resolve; rejectFix = reject; }); }
};
const context = vm.createContext({module:{exports:{}}, require:() => provider});
vm.runInContext(fs.readFileSync('vibe/android/eink/minimal_phone/apps/internet/map@full/index.js', 'utf8'), context);
const settle = () => new Promise(resolve => setImmediate(resolve));
(async () => {
  context.requestLocation({}); await settle();
  context.requestLocation({}); await settle();
  assert.equal(liveRequests, 1, 'One outstanding live request');
  rejectFix('permission denied'); await settle();
  context.requestLocation({}); await settle();
  assert.equal(liveRequests, 2, 'Locate retries after denied/unavailable fix');
  resolveFix({lat:0, lng:0}); await settle();
  assert.equal(context._gps.valid, true);
  assert.equal(context._gps.lat, 0); assert.equal(context._gps.lon, 0);
  context.requestLocation({}); await settle();
  assert.equal(liveRequests, 3, 'Locate refreshes after a successful earlier fix');
  resolveFix({lat:40, lng:-73}); await settle();
  assert.equal(context._gps.lat, 40); assert.equal(context._gps.lon, -73);

  // Exercise the actual Locate input and the deferred render update. A cached
  // fix can paint immediately, but must not consume the pending live fix.
  context.needsRefetch = () => false;
  const state = {zoom:16, _locateRequested:false};
  const env = {state, input:{hit:'locate_btn'}};
  context.handleMapInput(env); await settle();
  assert.equal(state.lat, 40);
  assert.equal(state._locateRequested, true);
  assert.equal(context.finishLocate(state), false, 'Still awaiting live fix');
  resolveFix({lat:41, lng:-72}); await settle();
  assert.equal(context.finishLocate(state), true);
  assert.equal(state.lat, 41); assert.equal(state.lon, -72);
  assert.equal(state._locateRequested, false);

  // A delayed cache response must not replace the newer live response.
  let resolveCache;
  provider.get = () => new Promise(resolve => { resolveCache = resolve; });
  context.handleMapInput(env); await settle();
  resolveFix({lat:42, lng:-71}); await settle();
  resolveCache({lat:39, lng:-74}); await settle();
  context.finishLocate(state);
  assert.equal(state.lat, 42); assert.equal(state.lon, -71);

  // Providers may throw synchronously; both request flags must still recover.
  provider.get = () => { throw Error('cache unavailable'); };
  provider.getFresh = () => { throw Error('permission denied'); };
  context._gps.valid = false;
  context.handleMapInput(env); await settle();
  assert.equal(context.finishLocate(state), false);
  assert.equal(state._locateRequested, false);
  assert.equal(context._gpsFetching, false);
  assert.equal(context._gpsFreshAsked, false);
  console.log('PASS: map retry, deduplication, zero coordinates, cached-to-live recenter, response ordering, provider failure recovery');
})().catch(error => { console.error(error); process.exitCode = 1; });
