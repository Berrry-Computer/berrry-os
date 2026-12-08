// _tone.js -- the PCM output provider (architecture layer 4).
//
// Widgets synthesize 16-bit mono PCM in JS and hand the bytes here; they never
// touch env.jni or env.pcm:
//
//   var Tone = require('_tone');
//   var out = Tone.stream({ sampleRate: 44100, minBufferBytes: 8192, tag: 'grill' });
//   out.kind(env)       'pcm' (host stream, iOS) | 'track' (AudioTrack) | null
//   out.available(env)  kind(env) != null
//   out.playOnce(env, u8, done, fail)   drop what is playing, play this buffer
//   out.stop(env)       silence, keep the stream for reuse
//   out.release(env)    widget destroy
//
// Streaming (app.chords' synth loop) also uses:
//   out.start(env)      -> {playing, error}; 'pcm' opens the host stream
//   out.status(env)     host stream status ('pcm' only, else null)
//   out.open(env, cb)   'track': create/reuse the AudioTrack, then cb()
//   out.reset(env, cb, t)   'track': pause + flush; t.pause/t.flush(ms) timing
//   out.play(env, cb)   'track': AudioTrack.play
//   out.write(env, u8, cb, hooks)   queue a chunk; 'track' waits for the whole
//                       chunk (short writes are looped). hooks (all optional):
//                       add(key, ms) for newArray/copy/write timing, short(n)
//                       per short write, done() once the chunk is finished,
//                       fail(err) when the 'pcm' stream rejects it
//   out.head(env, cb)   cb(err, frame): frames played so far
//
// Options: sampleRate, minBufferBytes (floor for the AudioTrack buffer), pool
// (reused Java byte[] count for write()), tag (log prefix), timing (log a
// one-shot timing line), mix (true = the sound must mix over other apps'
// audio, e.g. ticks over the radio: host streams that pause other audio are
// skipped, so 'track', or a host env.pcm that sets `mixes` (bare metal)).
// preferTrack uses Android AudioTrack when JNI is available, retaining PCM
// on hosts without JNI. Useful for device-specific AAudio output problems.
//
// Backends:
//   iOS      env.pcm.{start,write,status,stop} (hosts/ios/PCMPlayer.m)
//   Android  the same env.pcm (hosts/android/jni/pcm_android.c, AAudio); with `mix`, or
//            a host without it, one reused MODE_STREAM AudioTrack on
//            STREAM_MUSIC through env.jni (Creating a fresh AudioTrack per
//            sound leaks them: AudioFlinger caps live tracks (~32), then
//            every new track is born silent.)
//   bare x86 env.pcm on the kernel mixer (hosts/baremetal/src/pcm_js.zig);
//            `mixes` is true there, so `mix` streams use it too
//   Kindle   none: kind() is null.

var STREAM_MUSIC = 3, CH_MONO = 4, PCM16 = 2, MODE_STREAM = 1;

function audioOff(env) { return !!(env.capabilities && env.capabilities.audio === false); }

function kindOf(env, opts) {
  if (!env || audioOff(env)) return null;
  if (opts && opts.preferTrack && env.jni) return 'track';
  if (env.pcm && (!(opts && opts.mix) || env.pcm.mixes)) return 'pcm';
  if (env.jni) return 'track';
  return null;
}

function available(env, opts) { return !!kindOf(env, opts); }

function clockMs(env) {
  if (typeof Date !== 'undefined' && Date.now) return Date.now();
  return Number(env.system.time);
}

function stream(opts) {
  opts = opts || {};
  var SR = opts.sampleRate || 44100;
  var MIN_BUF = opts.minBufferBytes || 8192;
  var POOL = opts.pool || 6;
  var TAG = opts.tag || 'audio';

  // Live JNI handles. Module-level (per session), not env.cache: the active
  // widget is null inside async JNI callbacks, so a cache write there no-ops.
  var _atClass = null, _track = null;
  var _buffers = [], _bufNext = 0, _bufSize = 0;

  function kind(env) { return kindOf(env, opts); }

  // Resolve (and cache) the AudioTrack class handle, then call cb(classHandle).
  function withAudioTrackClass(env, cb) {
    if (_atClass != null) { cb(_atClass); return; }
    if (!env.jni) return;
    env.jni.findClass('android/media/AudioTrack', function(e, clsH) {
      if (e || clsH == null) { env.log(TAG + ' findClass: ' + e); return; }
      _atClass = clsH;
      cb(clsH);
    });
  }

  function open(env, cb) {
    if (kind(env) !== 'track') return;
    if (_track != null) { cb(_track); return; }
    withAudioTrackClass(env, function(clsH) {
      env.jni.callStatic('android/media/AudioTrack', 'getMinBufferSize', '(III)I',
        [SR, CH_MONO, PCM16], function(eM, minBuf) {
          var buf = Math.max((minBuf | 0) || 8192, MIN_BUF);
          env.jni.newObject(clsH, '(IIIIII)V',
            [STREAM_MUSIC, SR, CH_MONO, PCM16, buf, MODE_STREAM], function(e, tr) {
              if (e || tr == null) { env.log(TAG + ' stream track: ' + e); return; }
              _track = tr;
              cb(tr);
            });
        });
    });
  }

  function start(env) {
    if (kind(env) === 'pcm') return env.pcm.start() || {};
    return { playing: !!kind(env) };
  }

  function status(env) { return kind(env) === 'pcm' ? (env.pcm.status() || {}) : null; }

  function reset(env, cb, t) {
    var tr = _track;
    if (tr == null) return;
    var pauseStart = clockMs(env);
    env.jni.call(tr, 'pause', '()V', [], function() {
      if (t && t.pause) t.pause(clockMs(env) - pauseStart);
      var flushStart = clockMs(env);
      env.jni.call(tr, 'flush', '()V', [], function() {
        if (t && t.flush) t.flush(clockMs(env) - flushStart);
        cb();
      });
    });
  }

  function play(env, cb) {
    if (_track == null) return;
    env.jni.call(_track, 'play', '()V', [], function() { cb(); });
  }

  function releaseBuffers(env) {
    if (!env || !env.jni) {
      _buffers = [];
      _bufNext = 0;
      _bufSize = 0;
      return;
    }
    for (var i = 0; i < _buffers.length; i++) env.jni.release(_buffers[i]);
    _buffers = [];
    _bufNext = 0;
    _bufSize = 0;
  }

  function withBuffer(env, n, hooks, cb) {
    if (_bufSize !== n) {
      releaseBuffers(env);
      _bufSize = n;
    }
    if (_buffers.length > 0) {
      var h = _buffers[_bufNext % _buffers.length];
      _bufNext = (_bufNext + 1) % _buffers.length;
      cb(h);
      return;
    }
    var newStart = clockMs(env);
    function makeOne() {
      env.jni.newArray('byte', n, function(e, ba) {
        if (e || ba == null) { env.log(TAG + ' pool newArray: ' + e); cb(null); return; }
        _buffers.push(ba);
        if (_buffers.length < POOL) makeOne();
        else {
          if (hooks && hooks.add) hooks.add('newArray', clockMs(env) - newStart);
          withBuffer(env, n, hooks, cb);
        }
      });
    }
    makeOne();
  }

  function write(env, u8, cb, hooks) {
    hooks = hooks || {};
    if (kind(env) === 'pcm') {
      env.pcm.write(u8).then(function() { if (cb) cb(); }, function(error) {
        if (hooks.fail) hooks.fail(error);
      });
      return;
    }
    var tr = _track;
    if (tr == null) { if (cb) cb(); return; }
    var n = u8.length;
    function finish() {
      if (hooks.done) hooks.done();
      if (cb) cb();
    }
    withBuffer(env, n, hooks, function(ba) {
      if (ba == null) { if (cb) cb(); return; }
      var copyStart = clockMs(env);
      env.jni.writeBuffer(ba, u8);
      if (hooks.add) hooks.add('copy', clockMs(env) - copyStart);
      function writeTail(off, guard) {
        if (off >= n) { finish(); return; }
        if (guard > 64) {
          env.log(TAG + ' seg write short-loop off=' + off + ' n=' + n);
          finish();
          return;
        }
        var writeStart = clockMs(env);
        env.jni.call(tr, 'write', '([BII)I', [ba, off, n - off], function(e2, w2) {
          if (hooks.add) hooks.add('write', clockMs(env) - writeStart);
          if (e2) {
            env.log(TAG + ' seg write: ' + e2);
            finish();
            return;
          }
          if (w2 == null) w2 = 0;
          if (w2 < 0) {
            env.log(TAG + ' seg write rc ' + w2);
            finish();
            return;
          }
          if (w2 < n - off && hooks.short) hooks.short(n - off - w2);
          if (w2 <= 0) {
            env.log(TAG + ' seg write zero off=' + off + ' n=' + n);
            writeTail(off, guard + 1);
            return;
          }
          writeTail(off + w2, guard + 1);
        });
      }
      writeTail(0, 0);
    });
  }

  // Play a one-shot PCM buffer through the shared streaming track:
  // pause -> flush (drop the old sound) -> play -> write.
  function playOnce(env, u8, done, fail) {
    var k = kind(env);
    if (k === 'pcm') {
      var st = env.pcm.start() || {};
      if (!st.playing) { if (fail) fail(st.error); return; }
      env.pcm.write(u8).then(function() { if (done) done(); }, function(error) {
        if (fail) fail(error);
      });
      return;
    }
    if (k !== 'track') { if (done) done(); return; }
    var n = u8.length;
    var start = clockMs(env), trackMs = 0, pauseMs = 0, flushMs = 0, playMs = 0, newArrayMs = 0, copyMs = 0, writeMs = 0;
    var trackStart = clockMs(env);
    open(env, function(tr) {
      trackMs = clockMs(env) - trackStart;
      var pauseStart = clockMs(env);
      env.jni.call(tr, 'pause', '()V', [], function() {
        pauseMs = clockMs(env) - pauseStart;
        var flushStart = clockMs(env);
        env.jni.call(tr, 'flush', '()V', [], function() {
          flushMs = clockMs(env) - flushStart;
          var playStart = clockMs(env);
          env.jni.call(tr, 'play', '()V', [], function() {
            playMs = clockMs(env) - playStart;
            var newArrayStart = clockMs(env);
            env.jni.newArray('byte', n, function(e, ba) {
              if (e || ba == null) { env.log(TAG + ' newArray: ' + e); return; }
              newArrayMs = clockMs(env) - newArrayStart;
              var copyStart = clockMs(env);
              env.jni.writeBuffer(ba, u8);
              copyMs = clockMs(env) - copyStart;
              // Blocking stream write feeds the track; returns as audio drains.
              var writeStart = clockMs(env);
              env.jni.call(tr, 'write', '([BII)I', [ba, 0, n], function(e3, w2) {
                writeMs = clockMs(env) - writeStart;
                if (e3) env.log(TAG + ' write: ' + e3);
                else if (opts.timing && w2 != null && w2 < 0) env.log(TAG + ' write rc ' + w2);
                if (opts.timing) {
                  env.log(TAG + ' one-shot bytes=' + n +
                    ' track/pause/flush/play/new/copy/write/total=' +
                    trackMs.toFixed(1) + '/' + pauseMs.toFixed(1) + '/' +
                    flushMs.toFixed(1) + '/' + playMs.toFixed(1) + '/' +
                    newArrayMs.toFixed(1) + '/' + copyMs.toFixed(1) + '/' +
                    writeMs.toFixed(1) + '/' + (clockMs(env) - start).toFixed(1) + 'ms');
                }
                env.jni.release(ba);
                if (done) done();
              });
            });
          });
        });
      });
    });
  }

  function head(env, cb) {
    if (kind(env) === 'pcm') { cb(null, (env.pcm.status() || {}).frames || 0); return; }
    if (_track == null || !env.jni) return;
    env.jni.call(_track, 'getPlaybackHeadPosition', '()I', [], function(e, h) { cb(e, h); });
  }

  // Silence the stream but keep it for reuse (pause + flush).
  function stop(env) {
    if (kind(env) === 'pcm') { env.pcm.stop(); return; }
    if (_track == null) return;
    if (!env || !env.jni) {
      _track = null;
      return;
    }
    env.jni.call(_track, 'pause', '()V', [], function() {});
    env.jni.call(_track, 'flush', '()V', [], function() {});
  }

  // Tear everything down. pause() + release() are INDEPENDENT tasks (not
  // nested) so neither can block the other; release() guarantees silence.
  function release(env) {
    if (kind(env) === 'pcm') env.pcm.stop();
    releaseBuffers(env);
    if (_track == null) return;
    var h = _track;
    _track = null;
    if (!env || !env.jni) return;
    env.jni.call(h, 'pause', '()V', [], function() {});
    env.jni.call(h, 'release', '()V', [], function() { env.jni.release(h); });
  }

  return {
    kind: kind, available: function(env) { return !!kind(env); },
    start: start, status: status, open: open, reset: reset, play: play,
    write: write, playOnce: playOnce, head: head, stop: stop, release: release
  };
}

module.exports = { available: available, stream: stream };
