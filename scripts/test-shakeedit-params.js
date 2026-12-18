const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const scope = { module: { exports: {} }, require: () => ({}), THEME: { bg: '#fff' } };
vm.runInNewContext(fs.readFileSync('os/apps/system/shakeedit@full/index.js', 'utf8'), scope);
let rendered;
const env = { w: 2, h: 1, log() {}, render(spec, opts) { rendered = { spec, opts }; } };
const ctx = { clear() {}, getImageData: () => ({}) };

// Shake must preserve the selected route's params through to its snapshot.
let shakeCallback, destination;
const selected = { name: 'Test Contact', phone: '+15550100', email: '', rawId: 7 };
const shakeScope = {
  module: { exports: {} }, VIBE_ROOT: '/repo/vibe',
  require: () => ({ available: () => true,
    start(env, callback) { shakeCallback = callback; },
    sourceDir: () => '/repo/os/widgets/view/contact@full' })
};
vm.runInNewContext(fs.readFileSync('os/services/shake/index.js', 'utf8'), shakeScope);
shakeScope.module.exports.init({
  fs: {
    readDirStat: () => [{ name: 'home.routes.json', mtime: 1 }],
    readAbs: () => JSON.stringify({ active: { spec: 'view.contact@full()', params: selected } })
  },
  log() {}, navigate(spec, params) { destination = { spec, params }; }
});
shakeCallback();
assert.equal(destination.spec, 'app.shakeedit@full()');
assert.equal(JSON.stringify(destination.params.sourceParams), JSON.stringify(selected));
env.params = destination.params;
scope.snapshot(ctx, env, env.params);
assert.equal(rendered.spec, 'view.contact@full()');
assert.equal(JSON.stringify(rendered.opts.params), JSON.stringify(selected));
// Another person at the same size must invalidate the cached screenshot.
env.params.sourceParams = { name: 'Another Contact' };
scope.snapshot(ctx, env, env.params);
assert.equal(rendered.opts.params.name, 'Another Contact');

// When env.captureScreen() is available, service.shake captures the live
// framebuffer into cacheShared and shakeedit uses it without calling env.render().
const shared = {};
const liveImg = { width: 2, height: 1, format: 'rgba', data: new Uint8Array([1, 2, 3, 255, 4, 5, 6, 255]) };
let liveDest;
const liveShakeScope = {
  module: { exports: {} }, VIBE_ROOT: '/repo/vibe',
  require: () => ({ available: () => true,
    start(env, callback) { shakeCallback = callback; },
    sourceDir: () => '/repo/os/apps/games/adventure/paperheroes@full' })
};
vm.runInNewContext(fs.readFileSync('os/services/shake/index.js', 'utf8'), liveShakeScope);
liveShakeScope.module.exports.init({
  fs: {
    readDirStat: () => [{ name: 'home.routes.json', mtime: 1 }],
    readAbs: () => JSON.stringify({ active: { spec: 'app.paperheroes@full()', params: {} } })
  },
  cacheShared(k, v) { if (arguments.length > 1) shared[k] = v; return shared[k]; },
  captureScreen: () => liveImg,
  log() {}, navigate(spec, params) { liveDest = { spec, params }; }
});
shakeCallback();
let renderCalls = 0;
const liveEnv = {
  w: 2, h: 1, params: liveDest.params, log() {},
  cacheShared(k, v) { if (arguments.length > 1) shared[k] = v; return shared[k]; },
  render() { renderCalls++; }
};
let drawnImg;
const liveCtx = {
  clear() {},
  putImageData(img) { drawnImg = img; },
  getImageData() { throw new Error('should not re-read ctx'); }
};
scope.snapshot(liveCtx, liveEnv, liveEnv.params);
assert.equal(renderCalls, 0);
scope.drawScreen(liveCtx, liveEnv, { marks: [] }, -1);
assert.equal(drawnImg, liveImg);
assert.equal(shared._shakeSnapshot, null);
console.log('shakeedit selected contact snapshot: PASS');
