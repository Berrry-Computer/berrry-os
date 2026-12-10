// Deliberately delay JNI replies across user transport commands.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const playerCode = fs.readFileSync('os/lib/_player.js', 'utf8');
function setup({ source = 'radio', stream = true, duration = 0 } = {}) {
  const cache = { player: {
    handle: 7, pinned: true, seq: 1, source, playing: true,
    queue: [{ name: 'First', path: 'https://example.test/1.mp3', stream },
            { name: 'Second', path: 'https://example.test/2.mp3', stream }],
    index: 0, position: 1000, duration
  } };
  const calls = [], jobs = {};
  const env = {
    cacheShared(key, value) {
      if (arguments.length > 1) cache[key] = value == null ? null : JSON.parse(JSON.stringify(value));
      return cache[key] == null ? null : JSON.parse(JSON.stringify(cache[key]));
    },
    jni: {
      call(mp, method, sig, args, cb) { calls.push({ method, cb }); },
      findClass(name, cb) { calls.push({ method: 'findClass', cb }); },
      release() {}
    }
  };
  const scope = {
    module: { exports: {} }, hasJni: () => true,
    require: () => ({ set: (env, id, fields) => { jobs[id] = fields; },
                     remove: (env, id) => { delete jobs[id]; } })
  };
  vm.runInNewContext(playerCode, scope);
  const player = scope.module.exports;
  function reply(method, value) {
    const i = calls.findIndex(c => c.method === method);
    assert.ok(i >= 0, 'Expected JNI call: ' + method);
    calls.splice(i, 1)[0].cb(null, value);
  }
  return { player, env, calls, jobs, reply };
}

// A paused stream is not a broken connection: a late isPlaying(false)
// must never re-tune it, even if Pause/Resume happened before the reply.
for (const command of ['pause', 'stop', 'pause-resume']) {
  const t = setup();
  t.player.poll(t.env);
  t.reply('getCurrentPosition', 2000);
  if (command === 'stop') t.player.stop(t.env);
  else t.player.pause(t.env);
  if (command === 'pause-resume') t.player.resume(t.env);
  t.reply('isPlaying', false);
  assert.equal(t.calls.some(c => c.method === 'findClass'), false, command + ' must cancel old polls');
  assert.equal(t.player.status(t.env).playing, command === 'pause-resume');
  assert.equal(t.player.status(t.env).buffering, false);
}

// A duration reply captured before Pause must not restore playing=true or
// auto-advance; a position reply landing after Stop must not revive a queue.
for (const command of ['pause', 'stop']) {
  const t = setup({ source: 'music', stream: false });
  t.player.poll(t.env);
  t.reply('getCurrentPosition', 10000);
  t.player[command](t.env);
  t.reply('getDuration', 10000);
  assert.equal(t.player.status(t.env).playing, false);
  assert.equal(t.player.status(t.env).buffering, false);
  assert.equal(t.calls.some(c => c.method === 'findClass'), false);
  const late = setup();
  late.player.poll(late.env);
  late.player[command](late.env);
  late.reply('getCurrentPosition', 2000);
  assert.equal(late.calls.some(c => c.method === 'isPlaying'), false);
}

// Remote album files have an end, just like local files. Advance to the
// next track; live radio still reconnects when its connection drops.
const music = setup({ source: 'music', duration: 10000 });
music.player.poll(music.env);
music.reply('getCurrentPosition', 10000);
assert.equal(music.player.status(music.env).index, 1);
assert.equal(music.player.status(music.env).buffering, true);
const radio = setup();
radio.player.poll(radio.env);
radio.reply('getCurrentPosition', 2000);
radio.reply('isPlaying', false);
assert.equal(radio.player.status(radio.env).index, 0);
assert.equal(radio.player.status(radio.env).buffering, true);
console.log('player pause/stop races and track completion: PASS');
