// A stand-in player for app.music rendered with params {fixture: "demo"}:
// the same calls index.js makes on lib/_player.js, over an in-memory status
// and no audio. It exists so the parts that need no audio -- the album
// carousel, the scrub bar and its knob layer -- can be reviewed on a host
// without a player (the Kindle runner, the Mac host runner):
//
//   hosts/kindle/render-app-host.sh app.music@full --params '{"fixture":"demo"}'
//
// Seeded with track 3 of the first catalogue album, paused at 1:00. With
// {fixture: "radio"} the Dial is on the air instead: The Vault, mid-show.
var CATALOG = require('./catalog.js');

var KEY = '_musicFixture';

function seedRadio() {
  var names = [['Bertha', 451], ["Playin' in the Band", 1229], ['Casey Jones', 442], ['Dark Star', 1505],
               ['Sugar Magnolia', 422], ['Stella Blue', 470], ['Morning Dew', 690]];
  var q = names.map(function(n) {
    return { name: n[0], path: 'https://archive.org/download/gd72-12-10/' + n[0] + '.mp3', secs: n[1], stream: true, tuning: true };
  });
  return { source: 'music', queue: q, index: 1, queueKey: 'radio:vault', playing: true, buffering: false,
           position: 754000, duration: 1229000, error: null };
}

function seed(env) {
  if (env.params && env.params.fixture === 'radio') return seedRadio();
  var a = CATALOG[0], q = [];
  for (var i = 0; i < a.tracks.length; i++)
    q.push({ name: a.tracks[i].name, path: a.tracks[i].url, secs: a.tracks[i].secs, stream: true });
  return { source: 'music', queue: q, index: 2, queueKey: 'pd:' + a.id,
           playing: false, buffering: false, position: 60000,
           duration: (q[2].secs || 120) * 1000, error: null };
}

function status(env) {
  var st = env.cache(KEY);
  if (!st || typeof st !== 'object') { st = seed(env); env.cache(KEY, st); }
  return st;
}
function save(env, st) { env.cache(KEY, st); }

function current(env) {
  var st = status(env);
  return st.queue[st.index] || null;
}

function play(env, opts) {
  var q = opts.queue || [], i = opts.index || 0;
  save(env, { source: opts.source || 'music', queue: q, index: i, queueKey: opts.queueKey,
              playing: true, buffering: false, position: 0,
              duration: q[i] && q[i].secs ? q[i].secs * 1000 : 0, error: null });
  if (opts.cb) opts.cb(null);
}

function step(env, d) {
  var st = status(env);
  var i = st.index + d;
  if (i < 0 || i >= st.queue.length) return false;
  st.index = i; st.position = 0;
  st.duration = st.queue[i].secs ? st.queue[i].secs * 1000 : 0;
  save(env, st);
  return true;
}

module.exports = {
  available: function() { return true; },
  nativeTransport: function() { return false; },
  poll: function() {},
  status: status,
  current: current,
  play: play,
  stop: function(env) { save(env, { source: 'music', queue: [], index: 0, playing: false, buffering: false, position: 0, duration: 0 }); },
  toggle: function(env) { var st = status(env); st.playing = !st.playing; save(env, st); },
  next: function(env) { return step(env, 1); },
  prev: function(env) { return step(env, -1); },
  seek: function(env, ms) {
    var st = status(env);
    st.position = Math.max(0, Math.min(st.duration || 0, Math.floor(ms || 0)));
    save(env, st);
  },
  scanLibrary: function(env, cb) {
    cb([{ name: 'Field recording.mp3', path: '/sdcard/Music/Field recording.mp3' },
        { name: 'Voice memo.m4a', path: '/sdcard/Music/Voice memo.m4a' }]);
  }
};
