const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
let scan, completeLaunch, scanCount = 0, settings;
const sandbox = { module: { exports: {} }, hasJni: env => !!env.jni, Uint8Array,
  require: () => ({
    listApps: (env, cb) => { scan = cb; scanCount++; },
    launchApp: (env, pkg, cb) => { assert.equal(pkg, 'example.app'); completeLaunch = cb; },
    openSettings: (env, action) => { settings = action; },
    appIconLuma: (env, pkg, size, cb) => cb(null, new Uint8Array(size * size))
  }) };
vm.runInNewContext(fs.readFileSync('os/lib/_launcher_android.js', 'utf8'), sandbox);
const h = sandbox.module.exports, env = { jni: {} };
assert.equal(h.sync({}).length, 0);
assert.equal(scanCount, 0);
assert.equal(h.sync(env), null);
assert.equal(h.pending(), true);
h.sync(env); assert.equal(scanCount, 1);
scan(null, [{ pkg: 'example.app', label: 'Example' }, { pkg: 'example.app', label: 'Duplicate' },
  { pkg: 'com.vibe.os', label: 'Self' }, { pkg: '', label: 'Invalid' }]);
assert.equal(h.sync(env).length, 1);
assert.equal(h.sync(env)[0].spec, 'android:example.app');
assert.equal(h.launch(env, 'app.notes@full()'), false);
assert.equal(h.launch(env, 'android:example.app'), true);
assert.equal(h.drain().length, 0);
completeLaunch('Not installed'); assert.equal(h.drain().length, 0); assert.ok(h.error());
h.launch(env, 'android:example.app'); completeLaunch(null);
assert.equal(h.drain()[0], 'android:example.app'); assert.equal(h.drain().length, 0);
assert.equal(h.error(), '');
h.launch(env, 'android-home-settings'); assert.equal(settings, 'android.settings.HOME_SETTINGS');
assert.equal(h.icon(env, 'android:example.app').length, 96 * 96);
assert.equal(h.pending(), false);
console.log('Android Home: scan, deduplication, launch success/failure, recents queue, settings, icons PASS');

// Search must use the same successful-launch queue as the drawer/Home.
const searchContext = { module: { exports: {} }, require: name => {
  if (name === '_launcher_android') return h;
  return {};
} };
vm.runInNewContext(fs.readFileSync('os/apps/system/claude@full/_search.js', 'utf8'), searchContext);
const search = searchContext.module.exports;
assert.equal(search.open(env, 'sr:droid:example.app'), true);
assert.equal(h.drain().length, 0);
completeLaunch(null);
assert.equal(h.drain()[0], 'android:example.app');
search.open(env, 'sr:droid:example.app'); completeLaunch('Launch failed');
assert.equal(h.drain().length, 0);
console.log('Search launches feed Home recents only on success PASS');
