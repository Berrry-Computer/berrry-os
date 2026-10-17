const assert = require('node:assert/strict');
const player = require('../../../vibe/android/eink/minimal_phone/lib/_player.js');
const cache = {};
let native = {handle:0}, generation = 0, pauses = 0;
const env = {
  cacheShared(key, value) {
    if (arguments.length === 2) cache[key] = JSON.parse(JSON.stringify(value));
    return cache[key] == null ? cache[key] : JSON.parse(JSON.stringify(cache[key]));
  },
  audio: {
    status: () => ({...native}),
    play(path) { native = {handle:++generation, playing:true, buffering:true, ended:false, error:null, position:0, duration:1000, path}; return generation; },
    stop() { native = {handle:0}; },
    pause() { pauses++; native.playing = false; },
    resume() { native.playing = true; },
    seek(ms) { native.position = ms; },
    volume(v) { native.volume = v; }
  }
};
player.play(env, {queue:[{name:'one',path:'/one.wav'},{name:'two',path:'/two.wav'}]});
assert.equal(native.path, '/one.wav');
native.buffering = false;
player.poll(env);
player.pause(env);
assert.equal(native.playing, false);
const beforePause = pauses;
player.pause(env);
assert.equal(pauses, beforePause + 1, 'Explicit pause reaches an already paused native transport');
player.seek(env, 400);
assert.equal(native.position, 400);
player.setVolume(env, 0.25);
assert.equal(native.volume, 0.25);
player.resume(env);
assert.equal(native.playing, true);
native.ended = true; native.playing = false;
player.poll(env);
assert.equal(native.path, '/two.wav');
assert.equal(player.status(env).index, 1);
native.buffering = false;
player.poll(env);
player.pause(env);
player.prev(env);
assert.equal(native.handle, 0);
player.resume(env);
assert.equal(native.path, '/one.wav');
native.error = 'decoder failure'; native.playing = false; native.buffering = false;
player.poll(env);
assert.equal(player.status(env).error, 'decoder failure');
assert.equal(cache.jobs.media.state, 'failed');
native = {handle:0};
player.adopt(env);
assert.equal(player.status(env).handle, 0);
player.play(env, {queue:[{path:'/radio',stream:true}]});
native.buffering = false; native.ended = true; native.playing = false;
const before = generation;
player.poll(env);
assert.equal(generation, before);
player.stop(env);
assert.equal(native.handle, 0);
assert.equal(player.status(env).queue.length, 0);
assert.equal(cache.jobs.media, undefined);
env.audio.queue = function(queue, index) {
  this.play(queue[index].path);
  native.queueOwned = true; native.index = index;
  return native.handle;
};
player.play(env, {queue:[{name:'first',path:'/first.wav'},{name:'second',path:'/second.wav'}]});
const queueGeneration = generation;
native.index = 1; native.path = '/second.wav'; native.buffering = false;
player.poll(env);
assert.equal(player.status(env).index, 1);
assert.equal(player.status(env).label, 'second');
assert.equal(generation, queueGeneration, 'Polling must not start another native player');
native.ended = true; native.playing = false;
player.poll(env);
assert.equal(generation, queueGeneration, 'Native queue completion must not also advance in JS');
player.stop(env);
console.log('Native player queue, transport, failure, adoption and stop contract passed');
