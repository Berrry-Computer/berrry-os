// Exercise Music's real input handler with a recording player.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const catalog = require('../os/apps/media/music@full/catalog.js');
let status, started, toggles;
const player = {
  available: () => true,
  status: () => status,
  play: (env, opts) => { started = opts; },
  toggle: () => { toggles++; }
};
const scope = {
  module: { exports: {} },
  require: name => ({
    './_player.js': player, './fixture.js': {}, './catalog.js': catalog,
    './download.js': { resolvePath: (env, album, i) =>
      env.offline ? '/music/' + album.id + '/' + i + '.mp3' : album.tracks[i].url }
  })[name],
  eachInputEvent: (env, events, fn) => fn(env),
  handleBack: () => false
};
vm.runInNewContext(fs.readFileSync('os/apps/media/music@full/index.js', 'utf8'), scope);
function press(state, input = { hit: 'playpause' }, offline = false) {
  started = null; toggles = 0;
  const env = { state, input, offline, cache: () => null, timer() {} };
  scope.module.exports.onInput([input], env);
  return env;
}
status = { source: null, queue: [] };
for (const page of [0, 1, 3]) {
  const env = press({ tab: 'pd', album: null, albPage: page });
  assert.ok(started, 'Play must start the visible carousel album');
  assert.equal(started.queueKey, 'pd:' + catalog[page].id);
  assert.equal(started.queue[0].path, catalog[page].tracks[0].url);
  assert.equal(started.index, 0);
  assert.equal(env.state.album, catalog[page].id);
}
press({ tab: 'pd', album: null }, { key: ' ' }, true);
assert.equal(started.queue[0].path, '/music/goldberg/0.mp3');
assert.equal(started.queue[0].stream, false);
press({ tab: 'pd', album: 'chopin', albPage: 0 });
assert.equal(started.queueKey, 'pd:chopin');
press({ tab: 'local', files: [{ name: 'Local', path: '/music/local.mp3' }] });
assert.equal(started.queueKey, 'local');
assert.equal(started.queue[0].path, '/music/local.mp3');
press({ tab: 'local', files: [] });
assert.equal(started, null);
status = { source: 'radio', queue: [{}] };
press({ tab: 'pd', albPage: 1 });
assert.equal(started.queueKey, 'pd:artoffugue');
status = { source: 'music', queue: [{}], playing: false };
const env = press({ tab: 'pd', album: null, albPage: 2 });
assert.equal(started, null);
assert.equal(toggles, 1, 'Existing music must still pause/resume');
assert.equal(env.state.album, null);
console.log('music playback input: PASS');
