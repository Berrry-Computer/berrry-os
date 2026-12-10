// _player.js -- the single MediaPlayer of Berrry OS, shared by Music and
// Radio. State lives in cacheShared('player') (JSON; the JNI handle is stored
// as its slot number), so it survives hot reload and outlives the widget that
// started it: leaving the app no longer stops playback. service.jobs calls
// poll() every second in the background; the visible widget may call it too.
// Contract: docs/background-jobs.md ("media").
//
// env.jni hands out handles as GC-tracked wrapper objects: when JS drops the
// wrapper the slot is reclaimed (jni_bridge_qjs.c handle_js_finalize) and the
// MediaPlayer with it. The live player is therefore pinned right after
// newObject with env.jni.pin(mp) -> int (native >= APK 1221); that number is
// what cacheShared holds, what every later call uses, and what release()
// gets in the end. On an older native without pin, the wrapper itself is
// kept in _live below, keyed by slot number, for as long as this module
// lives: a full JS context reload (editing _stdlib.js, a native reload) empties
// _live, the stored number then names a slot this context never saw, and it
// is treated as a dead player and never called (the slot may already belong
// to something else); the orphaned MediaPlayer stops once Java GC finalizes
// it.
//
// Every JNI chain carries a generation token (seq). A play/stop that lands
// while a prepare() is still in flight bumps it, and the stale chain releases
// its own player instead of starting a duplicate. The global ref of a live
// player is dropped only inside the release() callback: release() is
// asynchronous JNI, and dropping the ref first orphaned players that nothing
// could pause any more.

var jobs = require('./_jobs.js');

var KEY = 'player';
var JOB_ID = 'media';
var POLL_STALE_MS = 3000;   // an unanswered poll is retried after this long
// Some raw AAC (ADTS) streams never finish preparing on Android 14 (seen on
// the A142 with Deutschlandfunk AAC; healthy radio streams take 4-7s). Past
// this long the chain is declared failed and its player released.
var PREPARE_TIMEOUT_MS = 15000;
// A live stream that drops mid-play (the server closes the socket, MediaPlayer
// tries a Range re-open, the Icecast server refuses it, onError fires with
// nobody listening) is re-tuned from poll(), which the jobs service runs in
// the background: up to STREAM_RETRIES tries, STREAM_RETRY_MS apart.
var STREAM_RETRIES = 6;
var STREAM_RETRY_MS = 3000;

var _live = {};   // slot number -> JNI wrapper of the live player (no-pin fallback)

// The player still preparing, if any: {seq, mp, proxies}. It is released the
// moment a newer play()/stop()/timeout supersedes it, which also cancels the
// prepareAsync. Module state, so a JS context reload forgets it (the player is then
// left to Java GC, as with _live).
var _pending = null;

// Stream pre-resolution (radio). A host with env.audio.prewarm resolves the
// streams natively (iOS: header-only requests); the env.jni path below is the
// Android fallback. Nothing is buffered ahead: the connect is covered by
// tuning static instead (see below). A station URL often answers with a redirect
// (Deutschlandfunk: 302 to a CDN host with a session token), and MediaPlayer
// pays DNS + TLS + that extra hop on every tune. prewarm() walks the
// redirects of the stations about to be tapped, one probe at a time so it
// never holds more than one JNI worker, and remembers the final URL for
// RESOLVE_TTL_MS (the tokens expire; an expired one costs one failed try).
// Even a station that does not redirect gains: its host is in the resolver
// cache when MediaPlayer asks. play() tunes the resolved URL and, if that
// fails, retries once with the original.
var RESOLVE_TTL_MS = 180000;
var RESOLVE_TIMEOUT_MS = 4000;
var RESOLVE_MAX_HOPS = 4;
var _resolved = {};       // original url -> {url, ts}
var _resolveQueue = [];
var _resolving = null;    // url being probed

function canPin(env) {
  return !!(env && env.jni && typeof env.jni.pin === 'function');
}

// The thing to pass to env.jni.call for the live player: the pinned slot
// number, or the wrapper this context created. null = no usable player.
function liveHandle(st) {
  if (!st || !(st.handle > 0)) return null;
  if (st.pinned) return st.handle;
  return _live[st.handle] || null;
}

function defaults() {
  return {
    handle: 0,
    playing: false,
    buffering: false,
    queue: [],
    index: 0,
    position: 0,
    duration: 0,
    source: null,      // 'music' | 'radio'
    label: '',
    error: null,
    volume: 1,
    seq: 0,
    pinned: false,     // handle is an env.jni.pin() number (survives a JS context reload)
    queueKey: null,    // what the owner considers the queue identity
    owner: null,
    startedAt: 0,      // when the current play() began preparing
    retries: 0,        // stream re-tunes since it last played (poll())
    retryAt: 0         // earliest time for the next one
  };
}

function usable(env) {
  return !!(env && env.cacheShared) && (!!env.audio || hasJni(env, 'audio'));
}

// The stored object, defaults filled in. Never null. Note cacheShared hands
// back a copy: mutate, then save().
function status(env) {
  var d = defaults();
  var st = (env && env.cacheShared) ? env.cacheShared(KEY) : null;
  if (st && typeof st === 'object') {
    for (var k in st) d[k] = st[k];
  }
  if (!d.queue || !d.queue.length) d.queue = [];
  if (d.buffering && !(d.handle > 0) && !(d.startedAt > 0)) {
    d.startedAt = Date.now();   // a chain from before startedAt existed
    save(env, d);
  } else if (d.buffering && !(d.handle > 0) &&
      Date.now() - d.startedAt > PREPARE_TIMEOUT_MS) {
    d.seq = (d.seq || 0) + 1;   // the hung chain is stale from now on
    d.buffering = false;
    d.playing = false;
    d.error = 'Stream did not start';
    save(env, d);
    dropPending(env);
    stopStatic(env);
    syncJob(env, d, 'failed');
    if (env.log) env.log('player: prepare timed out after ' + PREPARE_TIMEOUT_MS + 'ms');
  }
  return d;
}

function save(env, st) {
  if (env && env.cacheShared) env.cacheShared(KEY, st);
}

function current(env) {
  var st = status(env);
  if (!st.queue.length) return null;
  var i = st.index;
  if (i < 0 || i >= st.queue.length) i = 0;
  return st.queue[i] || null;
}

function fmt(ms) {
  if (typeof formatMs === 'function') return formatMs(ms);
  var s = Math.floor(ms / 1000);
  var m = Math.floor(s / 60);
  s = s % 60;
  return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
}

function isStream(st) {
  var it = st.queue[st.index];
  // Music's remote album files are finite tracks: preserve their position
  // and advance at the end. Only live streams need reconnect-on-drop.
  return !!(it && it.stream && st.source !== 'music');
}

// ---- media job ------------------------------------------------------------

function jobFields(st, state) {
  var it = st.queue[st.index] || {};
  var fields = {
    kind: 'media',
    label: st.label || it.name || '',
    state: state,
    wake: false,
    owner: st.owner || (st.source === 'radio' ? 'input.radio@full()' : 'app.music@full()'),
    meta: { source: st.source, queueKey: st.queueKey }
  };
  if (st.buffering) {
    fields.detail = 'buffering';
    fields.progress = null;
  } else if (isStream(st) && !(st.duration > 0)) {
    fields.detail = 'live';
    fields.progress = null;
  } else if (st.duration > 0) {
    fields.detail = fmt(st.position) + ' / ' + fmt(st.duration);
    fields.progress = Math.max(0, Math.min(1, st.position / st.duration));
  } else {
    fields.detail = fmt(st.position);
    fields.progress = null;
  }
  return fields;
}

function syncJob(env, st, state) {
  if (!st.queue.length) { jobs.remove(env, JOB_ID); return; }
  jobs.set(env, JOB_ID, jobFields(st, state));
}

// ---- JNI helpers ----------------------------------------------------------

// Release a player (wrapper object or pinned number). The ref is dropped in
// the callback, never before.
function discard(env, mp) {
  if (!mp || !(Number(mp) > 0)) return;
  if (env.audio) {
    if (env.audio.status().handle === Number(mp)) env.audio.stop();
    return;
  }
  var id = Number(mp);
  if (_live[id] === mp) delete _live[id];
  env.jni.call(mp, 'release', '()V', [], function() { env.jni.release(mp); });
}

function releaseProxies(env, pend) {
  for (var i = 0; i < pend.proxies.length; i++) {
    if (pend.proxies[i] > 0) env.jni.release(pend.proxies[i]);
  }
  pend.proxies = [];
}

// Release the preparing player and its listeners.
function dropPending(env) {
  var pend = _pending;
  if (!pend) return;
  _pending = null;
  pend.dropped = true;
  if (env && env.jni) {
    releaseProxies(env, pend);
    if (pend.mp) discard(env, pend.mp);
  }
}

// Forget a handle that turned out to be dead (process restart or JS context
// teardown: the number in cacheShared outlived the wrapper it named).
function reset(env, st) {
  if (st.handle > 0) delete _live[st.handle];
  st.handle = 0;
  st.playing = false;
  st.buffering = false;
  st.seq = (st.seq || 0) + 1;
  save(env, st);
  jobs.remove(env, JOB_ID);
}

function callOnHandle(env, method, sig, args, cb) {
  var st = status(env);
  if (env.audio) {
    var native = env.audio.status();
    if (!st.handle || native.handle !== st.handle) { reset(env, st); if (cb) cb('no player'); return; }
    var result;
    if (method === 'isPlaying') result = native.playing && !native.buffering;
    else if (method === 'pause') result = env.audio.pause();
    else if (method === 'start') result = env.audio.resume();
    else if (method === 'seekTo') result = env.audio.seek(args[0]);
    else if (method === 'setVolume') result = env.audio.volume(args[0]);
    if (cb) cb(null, result);
    return;
  }
  var mp = liveHandle(st);
  if (!mp) {
    if (st.handle > 0) {
      if (env.log) env.log('player: handle ' + st.handle + ' is not from this context; dropping it');
      reset(env, st);
    }
    if (cb) cb('no player');
    return;
  }
  env.jni.call(mp, method, sig, args, function(err, v) {
    if (err) {
      var cur = status(env);
      if (cur.handle === st.handle) {
        if (env.log) env.log('player: ' + method + ' failed on handle ' + st.handle + ': ' + String(err).slice(0, 120));
        reset(env, cur);
      }
    }
    if (cb) cb(err, v);
  });
}

// Tuning static (radio). A queue item with `tuning` sounds like a dial between
// stations until its first audio instead of 1-3s of dead air. A host with
// env.audio plays it natively (iOS: AudioPlayer.m); the Android fallback is
// a looping MODE_STATIC AudioTrack, built once, played from the tap until
// MediaPlayer starts. Same synthesis as the iOS one: band-limited hiss with
// a slow wobble, crackle and a faint wandering whistle.
var STATIC_RATE = 22050;
var STATIC_SECS = 2;
var STATIC_LEVEL = 0.3;
var _static = null;          // {track, ready, building}
var _staticOn = false;

function staticPcm() {
  var n = STATIC_RATE * STATIC_SECS, out = new Uint8Array(n * 2);
  var aA = 1 - Math.exp(-2 * Math.PI * 3000 / STATIC_RATE);
  var aB = 1 - Math.exp(-2 * Math.PI * 180 / STATIC_RATE);
  var lpA = 0, lpB = 0, crackle = 0, phase = 0, rng = 0x9e3779b9;
  for (var i = 0; i < n; i++) {
    var t = i / STATIC_RATE;
    rng = (Math.imul(rng, 1664525) + 1013904223) | 0;
    var w = rng / 2147483648;
    lpA += aA * (w - lpA);
    lpB += aB * (w - lpB);
    // Whole cycles over the loop, so the seam does not click.
    var wobble = 0.65 + 0.35 * Math.sin(2 * Math.PI * 0.5 * t) * Math.sin(2 * Math.PI * 1.5 * t);
    if (((rng >>> 8) % 10000) === 0) crackle = 0.8;
    crackle *= 0.986;
    phase += 2 * Math.PI * (1000 + 450 * Math.sin(2 * Math.PI * 0.5 * t)) / STATIC_RATE;
    var v = ((lpA - lpB) * 2.2 * wobble + crackle * w + 0.05 * Math.sin(phase)) * STATIC_LEVEL;
    v = Math.max(-1, Math.min(1, v));
    var x = Math.round(v * 32767) & 0xffff;
    out[i * 2] = x & 0xff;
    out[i * 2 + 1] = x >> 8;
  }
  return out;
}

function staticVolume(env, vol) {
  if (_static && _static.ready) env.jni.call(_static.track, 'setVolume', '(F)I', [vol], function() {});
}

function startStatic(env, vol) {
  _staticOn = true;
  if (!hasJni(env, 'audio')) return;
  if (_static && _static.ready) {
    staticVolume(env, vol);
    env.jni.call(_static.track, 'play', '()V', [], function() {
      if (!_staticOn) stopStatic(env);   // first audio beat the play call
    });
    return;
  }
  if (_static) return;   // still building; plays on ready if still wanted
  _static = { track: null, ready: false };
  var pcm = staticPcm();
  var built = _static;
  function failBuild(err) {
    if (env.log) env.log('player: static unavailable: ' + err);
    if (_static === built) _static = null;
  }
  env.jni.findClass('android/media/AudioTrack', function(e0, cls) {
    if (e0 || !cls) { failBuild(e0); return; }
    // STREAM_MUSIC, mono, PCM16, MODE_STATIC
    env.jni.newObject(cls, '(IIIIII)V', [3, STATIC_RATE, 4, 2, pcm.length, 0], function(e1, tr) {
      env.jni.release(cls);
      if (e1 || !tr) { failBuild(e1); return; }
      built.track = tr;
      env.jni.newArray('byte', pcm.length, function(e2, ba) {
        if (e2 || !ba) { failBuild(e2); return; }
        env.jni.writeBuffer(ba, pcm);
        env.jni.call(tr, 'write', '([BII)I', [ba, 0, pcm.length], function(e3) {
          env.jni.release(ba);
          if (e3) { failBuild(e3); return; }
          env.jni.call(tr, 'setLoopPoints', '(III)I', [0, pcm.length / 2, -1], function(e4) {
            if (e4) { failBuild(e4); return; }
            built.ready = true;
            if (_staticOn) startStatic(env, status(env).volume);
          });
        });
      });
    });
  });
}

// The radio dial's "between stations" hiss, for the seconds before there is
// a queue to tune (a station looking up tonight's show). play() takes over
// from here: a `tuning` item keeps it until audio, anything else stops it.
function tuningStatic(env, on) {
  if (!usable(env) || env.audio) return;
  if (on) startStatic(env, typeof status(env).volume === 'number' ? status(env).volume : 1);
  else stopStatic(env);
}

function stopStatic(env) {
  _staticOn = false;
  if (_static && _static.ready && env && env.jni) env.jni.call(_static.track, 'pause', '()V', [], function() {});
}

// ---- transport ------------------------------------------------------------

// play(env, {queue, index, source, label, owner, queueKey, position, cb})
// Stops whatever plays, then builds a fresh MediaPlayer for queue[index].
function play(env, opts) {
  opts = opts || {};
  if (!usable(env)) { if (opts.cb) opts.cb('no audio on this host'); return; }
  var st = status(env);
  var queue = opts.queue || st.queue;
  if (!queue || !queue.length) { if (opts.cb) opts.cb('empty queue'); return; }
  var index = typeof opts.index === 'number' ? opts.index : st.index;
  index = ((index % queue.length) + queue.length) % queue.length;
  var item = queue[index];
  var src = opts.noResolve ? item.path : resolvedUrl(item.path);

  // Retire the previous player (or a prepare still in flight).
  discard(env, liveHandle(st));
  dropPending(env);
  if (st.handle > 0) delete _live[st.handle];
  var seq = (st.seq || 0) + 1;
  var startAt = opts.position > 0 ? Math.floor(opts.position) : 0;

  st.handle = 0;
  st.seq = seq;
  st.queue = queue;
  st.index = index;
  st.position = startAt;
  st.duration = item.secs ? item.secs * 1000 : 0;
  st.source = opts.source || st.source || 'music';
  st.label = opts.label || item.name || '';
  st.owner = opts.owner || (st.source === 'radio' ? 'input.radio@full()' : 'app.music@full()');
  if (opts.queueKey !== undefined) st.queueKey = opts.queueKey;
  st.error = null;
  st.playing = false;
  st.buffering = true;
  st.startedAt = Date.now();
  if (!opts.retry) st.retries = 0;   // a user tune gets a fresh budget
  save(env, st);
  syncJob(env, st, 'running');
  if (env.log) env.log('player: play seq=' + seq + ' ' + st.source + ' ' + String(src || '').slice(0, 96) + (src !== item.path ? ' (resolved)' : ''));

  function stale() { return status(env).seq !== seq; }

  function fail(err, mp) {
    if (mp) discard(env, mp);
    if (stale()) return;
    if (src !== item.path) {
      // The resolved URL went stale (expired token, moved CDN): forget it
      // and tune the original once.
      delete _resolved[item.path];
      if (env.log) env.log('player: resolved url failed seq=' + seq + ', retrying original');
      var again = {};
      for (var k in opts) again[k] = opts[k];
      again.noResolve = true;
      again.queue = queue;
      again.index = index;
      play(env, again);
      return;
    }
    stopStatic(env);
    var cur = status(env);
    cur.handle = 0;
    cur.playing = false;
    cur.buffering = false;
    cur.error = String(err || 'playback failed');
    save(env, cur);
    syncJob(env, cur, 'failed');
    if (env.log) env.log('player: play failed seq=' + seq + ' ' + cur.error.slice(0, 120));
    if (opts.cb) opts.cb(cur.error);
  }

  if (!env.audio) {
    if (item.tuning) startStatic(env, typeof st.volume === 'number' ? st.volume : 1);
    else stopStatic(env);
  }

  if (env.audio) {
    var nativeHandle = env.audio.queue ? env.audio.queue(queue, index) : env.audio.play(item.path);
    if (!nativeHandle) { fail(env.audio.status().error || 'Audio output unavailable'); return; }
    st.handle = nativeHandle;
    st.pinned = true;
    st.playing = true;
    env.audio.volume(st.volume);
    if (startAt > 0) env.audio.seek(startAt);
    save(env, st);
    if (opts.cb) opts.cb(null);
    return;
  }

  env.jni.findClass('android/media/MediaPlayer', function(err, cls) {
    if (err || !cls) { fail(err || 'MediaPlayer unavailable'); return; }
    if (stale()) { env.jni.release(cls); return; }
    env.jni.newObject(cls, '()V', [], function(err1, obj) {
      env.jni.release(cls);
      if (err1 || !obj) { fail(err1 || 'Failed to create player'); return; }
      // Pin before anything else so the slot can never be GC-reclaimed
      // behind our back; from here on `mp` is the number (or, without pin,
      // the wrapper we keep alive in _live).
      var mp = obj, isPinned = false;
      if (canPin(env)) {
        var pinnedId = env.jni.pin(obj);
        if (pinnedId > 0) { mp = pinnedId; isPinned = true; }
      }
      if (stale()) { discard(env, mp); return; }
      env.jni.call(mp, 'setDataSource', '(Ljava/lang/String;)V', [src], function(err2) {
        if (err2) { fail(err2, mp); return; }
        if (stale()) { discard(env, mp); return; }
        env.jni.call(mp, 'setAudioStreamType', '(I)V', [3], function() {
          if (stale()) { discard(env, mp); return; }
          // prepareAsync, never prepare(): a blocking prepare() holds one of
          // the four JNI workers until the stream has buffered (4-7s on a
          // radio stream) or forever (a raw AAC stream whose sniff never
          // ends), and once all four are held every JNI call in the app
          // queues behind them -- the next station took 20s+ to even start.
          var pend = { seq: seq, mp: mp, proxies: [] };
          _pending = pend;
          // One of onPrepared / onError / the prepareAsync error settles the
          // chain; the listeners are freed then (a late invocation of a freed
          // proxy is dropped by the bridge).
          var settle = function() {
            if (pend.dropped || pend.settled) return false;
            pend.settled = true;
            releaseProxies(env, pend);
            if (_pending === pend) _pending = null;
            return true;
          };
          // A native bridge without per-generation proxy ids hands a freed
          // proxy's late callback (an old player's onPrepared) to whoever got
          // its slot next: start() then hit this player mid-prepare (-38) and
          // poll() re-tuned in a loop. Act only when the callback's player
          // is ours.
          var ours = function(args, then) {
            var who = args && args[0];
            if (!(who > 0)) { then(); return; }
            env.jni.call(mp, 'equals', '(Ljava/lang/Object;)Z', [who], function(e, same) {
              env.jni.release(who);
              if (e || same) then();
              else if (env.log) env.log('player: dropped a stale listener callback seq=' + seq);
            });
          };
          var onPrepared = env.jni.createProxy('android/media/MediaPlayer$OnPreparedListener',
            function(method, args) { ours(args, function() { if (settle()) prepared(); }); });
          var onError = env.jni.createProxy('android/media/MediaPlayer$OnErrorListener',
            function(method, args) {
              ours(args, function() {
                if (settle()) fail('stream error ' + args[1] + '/' + args[2], mp);
              });
            });
          pend.proxies = [onPrepared, onError];
          if (!(onPrepared > 0) || !(onError > 0)) {
            settle(null);
            fail('no listener slots', mp);
            return;
          }
          env.jni.call(mp, 'setOnPreparedListener', '(Landroid/media/MediaPlayer$OnPreparedListener;)V', [onPrepared], function() {
            env.jni.call(mp, 'setOnErrorListener', '(Landroid/media/MediaPlayer$OnErrorListener;)V', [onError], function() {
              if (pend.dropped) return;
              env.jni.call(mp, 'prepareAsync', '()V', [], function(err3) {
                if (err3 && settle(null)) fail(err3, mp);
              });
            });
          });

          function prepared() {
            if (stale()) { discard(env, mp); return; }
            var vol = status(env).volume;
            if (typeof vol !== 'number') vol = 1;
            env.jni.call(mp, 'setVolume', '(FF)V', [vol, vol], function() {});
            var go = function() {
              env.jni.call(mp, 'start', '()V', [], function(err4) {
                if (err4) { fail(err4, mp); return; }
                if (stale()) { discard(env, mp); return; }
                stopStatic(env);
                var cur = status(env);
                var id = Number(mp);
                if (!isPinned) _live[id] = mp;
                cur.handle = id;
                cur.pinned = isPinned;
                cur.playing = true;
                cur.buffering = false;
                cur.error = null;
                save(env, cur);
                syncJob(env, cur, 'running');
                if (env.log) env.log('player: start ok seq=' + seq + ' handle=' + id + (isPinned ? ' pinned' : ' wrapped'));
                env.jni.call(mp, 'getDuration', '()I', [], function(err5, dur) {
                  if (err5 || stale()) return;
                  var c2 = status(env);
                  if (c2.handle !== id) return;
                  c2.duration = dur > 0 ? dur : c2.duration;
                  save(env, c2);
                  syncJob(env, c2, 'running');
                });
                if (opts.cb) opts.cb(null);
              });
            };
            if (startAt > 0) env.jni.call(mp, 'seekTo', '(I)V', [startAt], function() { go(); });
            else go();
          }
        });
      });
    });
  });
}

function pause(env) {
  if (!usable(env)) return;
  var st = status(env);
  if (env.audio) {
    // Even an already interrupted/paused transport must receive explicit pause:
    // it cancels permission to resume when the system interruption ends.
    env.audio.pause();
    st.playing = false; st.buffering = false;
    save(env, st); syncJob(env, st, 'paused');
    return;
  }
  if (st.buffering) { stop(env); return; }
  if (!st.playing) { if (st.retries) { st.retries = 0; save(env, st); } return; }
  // Invalidate pending position/duration/isPlaying replies. Otherwise a
  // late poll can undo Pause or treat it as a dropped stream and restart.
  st.seq = (st.seq || 0) + 1;
  st.playing = false;
  st.retries = 0;
  save(env, st);
  syncJob(env, st, 'paused');
  if (st.handle > 0) callOnHandle(env, 'pause', '()V', []);
}

function resume(env) {
  if (!usable(env)) return;
  var st = status(env);
  if (st.playing || st.buffering) return;
  if (!st.queue.length) return;
  if (!liveHandle(st)) {
    // No live player (process restart, JS context reload, failed stream, or a
    // track skipped while paused): rebuild one at the remembered position.
    play(env, { position: isStream(st) ? 0 : st.position });
    return;
  }
  st.playing = true;
  st.error = null;
  save(env, st);
  syncJob(env, st, 'running');
  callOnHandle(env, 'start', '()V', []);
}

function toggle(env) {
  var st = status(env);
  if (st.buffering) stop(env);
  else if (st.playing) pause(env);
  else resume(env);
}

function step(env, delta) {
  if (!usable(env)) return false;
  var st = status(env);
  var n = st.queue.length;
  if (!n) return false;
  var index = ((st.index + delta) % n + n) % n;
  if (st.playing || st.buffering) {
    play(env, { index: index });
    return true;
  }
  // Paused: move the cursor without starting; the old player is for the
  // old track, so let it go.
  discard(env, liveHandle(st));
  if (st.handle > 0) delete _live[st.handle];
  st.handle = 0;
  st.seq = (st.seq || 0) + 1;
  st.index = index;
  st.position = 0;
  st.duration = st.queue[index].secs ? st.queue[index].secs * 1000 : 0;
  st.label = st.queue[index].name || '';
  st.error = null;
  save(env, st);
  syncJob(env, st, 'paused');
  return true;
}

function next(env) { return step(env, 1); }
function prev(env) { return step(env, -1); }

function stop(env) {
  if (!env || !env.cacheShared) return;
  var st = status(env);
  if (env.audio) env.audio.stop();
  else stopStatic(env);
  st.seq = (st.seq || 0) + 1;   // cancels an in-flight prepare
  dropPending(env);
  var mp = liveHandle(st);
  if (mp && !env.audio && hasJni(env, 'audio')) {
    delete _live[st.handle];
    env.jni.call(mp, 'stop', '()V', [], function() { discard(env, mp); });
  }
  if (st.handle > 0) delete _live[st.handle];
  // Stop ends the session (pause is the one that keeps the place): forget the
  // queue so Music and Radio show "Nothing playing" instead of a stale track.
  var fresh = defaults();
  fresh.seq = st.seq;
  fresh.volume = st.volume;
  save(env, fresh);
  jobs.remove(env, JOB_ID);
  if (env.log) env.log('player: stop seq=' + st.seq);
}

function seek(env, ms) {
  if (!usable(env)) return;
  var st = status(env);
  ms = Math.max(0, Math.floor(ms || 0));
  if (st.duration > 0) ms = Math.min(ms, st.duration);
  st.position = ms;
  save(env, st);
  if (liveHandle(st)) callOnHandle(env, 'seekTo', '(I)V', [ms]);
}

function setVolume(env, vol) {
  if (!env || !env.cacheShared) return;
  vol = Math.max(0, Math.min(1, Number(vol) || 0));
  var st = status(env);
  st.volume = vol;
  save(env, st);
  if (liveHandle(st) && (env.audio || hasJni(env, 'audio'))) callOnHandle(env, 'setVolume', '(FF)V', [vol, vol]);
  if (_staticOn && !env.audio) staticVolume(env, vol);
}

// isPlaying(env, cb) -> cb(true|false). MediaPlayer never reports a stream
// that died silently (WiFi<->cellular hand-off); the radio widget polls this
// and re-tunes. false when there is no live player.
function isPlaying(env, cb) {
  var st = status(env);
  if (!usable(env) || !liveHandle(st)) { cb(false); return; }
  callOnHandle(env, 'isPlaying', '()Z', [], function(err, v) { cb(!err && !!v); });
}

// ---- background beat ------------------------------------------------------

// Refresh position/duration from the player, advance the queue at the end of
// a track, and keep the media job's detail/progress current. cb(status).
function poll(env, cb) {
  var st = status(env);
  if (env.audio) {
    var native = env.audio.status();
    if (st.handle && native.handle !== st.handle) { reset(env, st); st = status(env); }
    else if (st.handle) {
      if (native.queueOwned && native.index >= 0 && native.index < st.queue.length && native.index !== st.index) {
        st.index = native.index;
        st.label = st.queue[st.index].name || '';
      }
      st.position = native.position;
      st.duration = native.duration;
      st.playing = native.playing;
      st.buffering = native.buffering;
      st.error = native.error;
      save(env, st);
      if (!native.queueOwned && native.ended && !isStream(st) && st.queue.length) {
        play(env, { index: (st.index + 1) % st.queue.length });
        st = status(env);
      } else syncJob(env, st, st.error ? 'failed' : st.playing ? 'running' : 'paused');
    }
    if (cb) cb(st);
    return;
  }
  if (usable(env) && !st.playing && !st.buffering && st.retries > 0 && isStream(st)) {
    // A re-tune failed (the network may still be switching): try again.
    if (Date.now() >= st.retryAt) retryStream(env, st, st.error || 'retune failed');
    if (cb) cb(status(env));
    return;
  }
  if (!usable(env) || !(st.handle > 0) || !st.playing || st.buffering) {
    if (cb) cb(st);
    return;
  }
  var mp = liveHandle(st);
  if (!mp) {
    if (env.log) env.log('player: handle ' + st.handle + ' is not from this context; dropping it');
    reset(env, st);
    if (cb) cb(status(env));
    return;
  }
  var now = Date.now();
  var inflight = env.cacheShared('player_poll') || 0;
  if (inflight && now - inflight < POLL_STALE_MS) { if (cb) cb(st); return; }
  env.cacheShared('player_poll', now);
  var handle = st.handle;
  var seq = st.seq;

  function finish(cur) {
    env.cacheShared('player_poll', null);
    if (cb) cb(cur);
  }

  env.jni.call(mp, 'getCurrentPosition', '()I', [], function(err, pos) {
    var cur = status(env);
    if (cur.seq !== seq || cur.handle !== handle) { finish(cur); return; }
    if (err) {
      if (env.log) env.log('player: poll failed on handle ' + handle + ': ' + String(err).slice(0, 120));
      reset(env, cur);
      finish(status(env));
      return;
    }
    cur.position = pos > 0 ? pos : 0;
    var stream = isStream(cur);
    if (stream) {
      // getCurrentPosition answers even in the Error state, so ask directly.
      env.jni.call(mp, 'isPlaying', '()Z', [], function(errP, alive) {
        var c3 = status(env);
        if (c3.seq !== seq || c3.handle !== handle) { finish(c3); return; }
        if (!errP && alive) {
          if (c3.retries) { c3.retries = 0; save(env, c3); }
          finish(c3);
          return;
        }
        retryStream(env, c3, 'stream dropped');
        finish(status(env));
      });
      return;
    }
    var done = function() {
      if (!stream && cur.duration > 0 && cur.position >= cur.duration - 500 && cur.queue.length > 0) {
        save(env, cur);
        play(env, { index: (cur.index + 1) % cur.queue.length });
        finish(status(env));
        return;
      }
      save(env, cur);
      syncJob(env, cur, cur.playing ? 'running' : 'paused');
      finish(cur);
    };
    if (!(cur.duration > 0) && !stream) {
      env.jni.call(mp, 'getDuration', '()I', [], function(err2, dur) {
        var c2 = status(env);
        if (c2.seq !== seq) { finish(c2); return; }
        if (!err2 && dur > 0) cur.duration = dur;
        done();
      });
    } else {
      done();
    }
  });
}

// Re-tune the current stream, or give up once STREAM_RETRIES in a row failed.
function retryStream(env, st, why) {
  var n = (st.retries || 0) + 1;
  if (n > STREAM_RETRIES) {
    if (env.log) env.log('player: ' + why + '; gave up after ' + STREAM_RETRIES + ' re-tunes');
    stop(env);
    var cur = status(env);
    cur.error = 'stream dropped';
    cur.retries = 0;
    save(env, cur);
    return;
  }
  if (env.log) env.log('player: ' + why + ', re-tune ' + n + '/' + STREAM_RETRIES + ' ' + (st.label || ''));
  st.retries = n;
  st.retryAt = Date.now() + STREAM_RETRY_MS;
  save(env, st);
  play(env, { retry: true });
}

// State lives in cacheShared, so there is nothing to re-attach after a widget
// hot reload. After a process restart or JS context reload the stored handle names
// a slot this context never saw: clear it now rather than on the first call.
function adopt(env) {
  var st = status(env);
  if (st.handle > 0 && (!liveHandle(st) || (env.audio && env.audio.status().handle !== st.handle))) {
    if (env.log) env.log('player: adopt: handle ' + st.handle + ' is not from this context; dropping it');
    reset(env, st);
    return status(env);
  }
  return st;
}

// ---- host facts + local library (step 3: env.jni out of widgets) ----------
// available(env)        a player exists: iOS env.audio (AVPlayer), bare x86
//                       env.audio (player_js.c: WAV + MP3) or Android
//                       MediaPlayer over env.jni; Kindle no
// nativeTransport(env)  the host player runs on its own (iOS): its position is
//                       reconciled every render; the JNI player is polled
//                       only while playing
// scanLibrary(env, cb)  cb([{name, path}]) of audio files on this device: the
//                       iOS Documents tree (not the OS folders), data/music on a host player
//                       without one (bare x86: .mp3/.wav), or the Android
//                       music folders (/sdcard/Music, /sdcard/Download,
//                       data/music) listed through java.io.File; [] else

function available(env) {
  return !!env.audio || hasJni(env, 'audio');
}

function nativeTransport(env) {
  return !!env.audio;
}

function scanLibrary(env, callback) {
  if (nativeTransport(env)) {
    var docs = !!env.documents;
    var types = docs ? /\.(mp3|m4a|aac|wav|aiff|aif|caf|flac)$/i : /\.(mp3|wav)$/i;
    // Documents also holds the OS itself (code tree, app data, state, test
    // sandboxes): a game's sound effects are not music. Walk the user's own
    // folders plus data/music, where Public domain downloads land.
    var root = docs ? env.documents.directory() : '';
    var found = [], pending = [{path:VIBE_DATA + '/music', depth:0}];
    if (docs) pending.push({path:root, depth:0});
    var osDirs = {'berry-os':1, data:1, state:1, TestRuns:1};
    while (pending.length) {
      var folder = pending.pop();
      var entries = env.fs.readDirStat(folder.path) || [];
      for (var e = 0; e < entries.length; e++) {
        var entry = entries[e], path = folder.path + '/' + entry.name;
        if (entry.name[0] === '.') continue;
        if (folder.path === root && entry.isDir && osDirs[entry.name]) continue;
        if (entry.isDir && folder.depth < 8) pending.push({path:path, depth:folder.depth + 1});
        else if (!entry.isDir && types.test(entry.name))
          found.push({name:entry.name, path:path});
      }
    }
    callback(found);
    return;
  }
  if (!hasJni(env)) { callback([]); return; }
  var dirs = ['/sdcard/Music', '/sdcard/Download', VIBE_DATA + '/music'];
  var files = [];
  var pending = dirs.length;

  for (var i = 0; i < dirs.length; i++) {
    (function(dir) {
      env.jni.newObject('java/io/File', '(Ljava/lang/String;)V', [dir], function(err, dirHandle) {
        if (err || !dirHandle) { if (--pending === 0) callback(files); return; }
        env.jni.call(dirHandle, 'listFiles', '()[Ljava/io/File;', [], function(err2, arr) {
          if (!err2 && arr) {
            env.jni.getArrayLength(arr, function(err3, len) {
              if (err3 || !len) { env.jni.release(arr); env.jni.release(dirHandle); if (--pending === 0) callback(files); return; }
              var filePending = len;
              for (var j = 0; j < len; j++) {
                (function(idx) {
                  env.jni.getArrayElement(arr, idx, function(err4, fileHandle) {
                    if (!err4 && fileHandle) {
                      env.jni.call(fileHandle, 'getName', '()Ljava/lang/String;', [], function(err5, name) {
                        if (!err5 && name && isAudioFile(name)) {
                          env.jni.call(fileHandle, 'getAbsolutePath', '()Ljava/lang/String;', [], function(err6, path) {
                            if (!err6 && path) files.push({ name: name, path: path });
                            env.jni.release(fileHandle);
                            if (--filePending === 0) { env.jni.release(arr); env.jni.release(dirHandle); if (--pending === 0) callback(files); }
                          });
                          return;
                        }
                        if (fileHandle) env.jni.release(fileHandle);
                        if (--filePending === 0) { env.jni.release(arr); env.jni.release(dirHandle); if (--pending === 0) callback(files); }
                      });
                    } else {
                      if (--filePending === 0) { env.jni.release(arr); env.jni.release(dirHandle); if (--pending === 0) callback(files); }
                    }
                  });
                })(j);
              }
              // len === 0 already handled above
            });
          } else {
            env.jni.release(dirHandle);
            if (--pending === 0) callback(files);
          }
        });
      });
    })(dirs[i]);
  }
}

// ---- stream pre-resolution -------------------------------------------------

function resolvedUrl(url) {
  var r = _resolved[url];
  if (r && Date.now() - r.ts < RESOLVE_TTL_MS) return r.url;
  return url;
}

// Queue http(s) URLs for pre-resolution; the most recent call wins (the
// queue is the page the user is looking at now). Fresh entries are skipped.
function prewarm(env, urls) {
  if (env && env.audio) {
    // The host preloads the streams itself (iOS: paused AVPlayers).
    if (typeof env.audio.prewarm === 'function') env.audio.prewarm(urls || []);
    return;
  }
  if (!env || !env.jni || !hasJni(env, 'network')) return;
  var now = Date.now();
  _resolveQueue = [];
  for (var i = 0; i < (urls || []).length; i++) {
    var u = urls[i];
    if (!u || !/^https?:/.test(u) || u === _resolving) continue;
    var r = _resolved[u];
    if (r && now - r.ts < RESOLVE_TTL_MS * 0.75) continue;
    if (_resolveQueue.indexOf(u) < 0) _resolveQueue.push(u);
  }
  resolveNext(env);
}

function resolveNext(env) {
  if (_resolving || !_resolveQueue.length) return;
  var orig = _resolveQueue.shift();
  _resolving = orig;
  var t0 = Date.now();
  resolveHop(env, orig, 0, function(finalUrl) {
    _resolving = null;
    // A failed probe still caches the original: retrying it on every page
    // turn would only burn a worker on a host that is not answering.
    _resolved[orig] = { url: finalUrl || orig, ts: Date.now() };
    if (env.log && finalUrl && finalUrl !== orig) {
      env.log('player: resolved ' + orig.slice(0, 60) + ' -> ' + finalUrl.slice(0, 60) + ' in ' + (Date.now() - t0) + 'ms');
    }
    resolveNext(env);
  });
}

// One request with redirects off: a 3xx hands back Location for the next
// hop, anything else ends the walk at this URL. Only the status line and
// headers are read; disconnect() drops the stream body.
function resolveHop(env, url, hops, done) {
  env.jni.findClass('java/net/URL', function(err0, cls) {
    if (err0 || !cls) { done(null); return; }
    env.jni.newObject(cls, '(Ljava/lang/String;)V', [url], function(err, u) {
      env.jni.release(cls);
      if (err || !u) { done(null); return; }
      env.jni.call(u, 'openConnection', '()Ljava/net/URLConnection;', [], function(err1, c) {
        env.jni.release(u);
        if (err1 || !c) { done(null); return; }
        function finish(next) {
          env.jni.call(c, 'disconnect', '()V', [], function() { env.jni.release(c); });
          if (next && hops + 1 < RESOLVE_MAX_HOPS) resolveHop(env, next, hops + 1, done);
          else done(next || url);
        }
        env.jni.call(c, 'setInstanceFollowRedirects', '(Z)V', [false], function() {
          env.jni.call(c, 'setConnectTimeout', '(I)V', [RESOLVE_TIMEOUT_MS], function() {
            env.jni.call(c, 'setReadTimeout', '(I)V', [RESOLVE_TIMEOUT_MS], function() {
              env.jni.call(c, 'getResponseCode', '()I', [], function(err2, code) {
                // Shoutcast's "ICY 200 OK" is not HTTP: the probe throws, but
                // DNS and the connection were still warmed. Keep the URL.
                if (err2 || !(code >= 300 && code < 400)) { finish(null); return; }
                env.jni.call(c, 'getHeaderField', '(Ljava/lang/String;)Ljava/lang/String;', ['Location'], function(err3, loc) {
                  finish(err3 || !loc ? null : absoluteUrl(url, String(loc)));
                });
              });
            });
          });
        });
      });
  });
  });
}

function absoluteUrl(base, loc) {
  if (/^https?:\/\//i.test(loc)) return loc;
  var m = /^(https?:)(\/\/[^\/]*)/i.exec(base);
  if (!m) return null;
  if (loc.indexOf('//') === 0) return m[1] + loc;
  if (loc.charAt(0) === '/') return m[1] + m[2] + loc;
  return base.replace(/[^\/]*$/, '') + loc;
}

function isAudioFile(name) {
  var n = name.toLowerCase();
  return n.indexOf('.mp3') >= 0 || n.indexOf('.ogg') >= 0 || n.indexOf('.wav') >= 0 ||
         n.indexOf('.m4a') >= 0 || n.indexOf('.flac') >= 0 || n.indexOf('.aac') >= 0;
}


module.exports = {
  available: available,
  nativeTransport: nativeTransport,
  scanLibrary: scanLibrary,
  KEY: KEY,
  JOB_ID: JOB_ID,
  status: status,
  current: current,
  play: play,
  prewarm: prewarm,
  pause: pause,
  resume: resume,
  toggle: toggle,
  next: next,
  prev: prev,
  stop: stop,
  seek: seek,
  setVolume: setVolume,
  tuningStatic: tuningStatic,
  isPlaying: isPlaying,
  poll: poll,
  adopt: adopt
};
