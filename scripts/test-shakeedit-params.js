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
console.log('shakeedit selected contact snapshot: PASS');
