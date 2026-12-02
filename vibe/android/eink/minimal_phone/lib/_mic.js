// _mic.js -- the microphone provider (architecture layer 4).
//
// Widgets never touch env.jni or env.microphone; they take a session:
//
//   var Mic = require('_mic');
//   Mic.available(env)      some audio-capture backend exists
//   Mic.native(env)         that backend is the host's own (iOS)
//
//   var rec = Mic.recorder();   record to a file + list + play back (app.recorder)
//   var lis = Mic.listener(o);  live PCM samples for analysis (app.tuner)
//
// A widget keeps its session in a module var, so a widget reload starts a
// fresh one, exactly as when this code lived in the widget.
//
// Backends:
//   Android  RECORD_AUDIO grant + MediaRecorder (3GP/AMR-NB) / AudioRecord
//            (PCM 16-bit mono) / MediaPlayer, all through env.jni. The code is
//            what app.recorder and app.tuner used to carry, moved unchanged.
//   iOS      env.microphone.{start,stop,status,samples,files} and env.audio for
//            clip playback (hosts/ios/AudioCapture.m, AudioPlayer.m).
//   Kindle   none: available() is false; widgets draw drawUnavailable().

function nativeMic(env) { return !!(env && env.microphone && env.microphone.start); }
function available(env) { return nativeMic(env) || hasJni(env, 'audioCapture'); }

var RECORDINGS_DIR = VIBE_DATA + '/recordings';

// ---- recorder: record to a file, list recordings, play one back --------------
//
//   rec.start(env, onError, onFile)
//                               onError(msg) reports progress/failure text
//                               (permission prompts included); Android calls
//                               onFile(path, name) as the file is chosen
//   rec.stop(env)               stop recording, rescan the list
//   rec.scan(env)               (re)list RECORDINGS_DIR
//   rec.play(env, path, idx) / rec.stopPlayback(env)
//   rec.sync(env)               native: pull host status once a frame; returns
//                               {error, busy} (busy = keep a 200ms timer), or
//                               null on Android (state is event-driven there)
//   rec.close(env)              widget destroy
//   getters: recording() startTime() files() scanning() playing()
//            playingIdx() currentFile() currentName()
function recorder() {
  var _recorder = 0;
  var _recording = false;
  var _startTime = 0;
  var _files = null;
  var _scanning = false;
  var _player = 0;
  var _playing = false;
  var _playingIdx = -1;
  var _permRequested = false;
  var _currentFile = null, _currentName = null;

  // Inline RECORD_AUDIO grant (request code 3).
  function checkAudioPermission(env, cb) {
    var activity = env.jni.getActivity();
    env.jni.call(activity, 'checkSelfPermission',
      '(Ljava/lang/String;)I', ['android.permission.RECORD_AUDIO'],
      function(err, result) { cb(!err && result === 0); });
  }

  function requestAudioPermission(env, cb) {
    var activity = env.jni.getActivity();
    env.jni.newArray('java/lang/String', 1, function(err, perms) {
      if (err) { cb && cb('array creation failed'); return; }
      env.jni.setElement(perms, 0, 'android.permission.RECORD_AUDIO', function() {
        env.jni.call(activity, 'requestPermissions', '([Ljava/lang/String;I)V',
          [perms, 3], function(err) {
            env.jni.release(perms);
            cb && cb(err);
          });
      });
    });
  }

  function playRecordingInner(env, p, path) {
    _player = p;
    env.jni.call(p, 'setDataSource', '(Ljava/lang/String;)V', [path], function(e1) {
      if (e1) { stopPlayback(env); return; }
      env.jni.call(p, 'prepare', '()V', [], function(e2) {
        if (e2) { stopPlayback(env); return; }
        env.jni.call(p, 'start', '()V', [], function(e3) {
          if (e3) { stopPlayback(env); return; }
          _playing = true;
        });
      });
    });
  }

  function start(env, onError, onFile) {
    onError = onError || function() {};
    if (nativeMic(env)) { stopPlayback(env); env.microphone.start("record"); return; }
    checkAudioPermission(env, function(ok) {
      if (!ok) {
        onError(_permRequested
          ? 'Microphone permission denied — enable RECORD_AUDIO in Settings'
          : 'Requesting microphone permission…');
        if (!_permRequested) {
          _permRequested = true;
          requestAudioPermission(env, function() {});
        }
        return;
      }
      _permRequested = false;
      beginRecording(env, onError, onFile);
    });
  }

  function beginRecording(env, onError, onFile) {
    var filename = 'rec_' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.3gp';
    var path = RECORDINGS_DIR + '/' + filename;
    _currentFile = path;
    _currentName = filename;
    if (onFile) onFile(path, filename);

    // mkdir -p
    env.jni.findClass('java/io/File', function(fe, fileCls) {
      if (fe || fileCls < 0) return;
      env.jni.newObject(fileCls, '(Ljava/lang/String;)V', [RECORDINGS_DIR], function(err, dir) {
        env.jni.release(fileCls);
        if (!err && dir) {
          env.jni.call(dir, 'mkdirs', '()Z', [], function() { env.jni.release(dir); });
        }
      });
    });

    // newObject takes a class HANDLE, not a string — must findClass first.
    env.jni.findClass('android/media/MediaRecorder', function(ce, mrCls) {
      if (ce || mrCls < 0) { onError('MediaRecorder class not found'); return; }
      env.jni.newObject(mrCls, '()V', [], function(err, rec) {
        env.jni.release(mrCls);
        if (err || !rec) { onError('Microphone unavailable: ' + (err || 'null handle')); return; }
        _recorder = rec;
        env.jni.call(rec, 'setAudioSource', '(I)V', [1], function(eSrc) {
          if (eSrc) { onError('setAudioSource: ' + eSrc); return; }
          env.jni.call(rec, 'setOutputFormat', '(I)V', [1], function(eFmt) {
            if (eFmt) { onError('setOutputFormat: ' + eFmt); return; }
            env.jni.call(rec, 'setAudioEncoder', '(I)V', [3], function(eEnc) {
              if (eEnc) { onError('setAudioEncoder: ' + eEnc); return; }
              env.jni.call(rec, 'setOutputFile', '(Ljava/lang/String;)V', [path], function(eFile) {
                if (eFile) { onError('setOutputFile: ' + eFile); return; }
                env.jni.call(rec, 'prepare', '()V', [], function(err2) {
                  if (err2) { onError('prepare: ' + err2); return; }
                  env.jni.call(rec, 'start', '()V', [], function(err3) {
                    if (err3) { onError('start: ' + err3); return; }
                    _recording = true;
                    _startTime = Date.now();
                  });
                });
              });
            });
          });
        });
      });
    });
  }

  function stop(env) {
    if (nativeMic(env)) { env.microphone.stop(); _recording = false; scan(env); return; }
    if (!_recorder || !_recording) return;
    _recording = false;
    env.jni.call(_recorder, 'stop', '()V', [], function() {
      env.jni.call(_recorder, 'release', '()V', [], function() {
        env.jni.release(_recorder);
        _recorder = 0;
        scan(env);
      });
    });
  }

  function scan(env) {
    if (nativeMic(env)) { _files = env.microphone.files(); _scanning = false; return; }
    _scanning = true;
    _files = [];
    env.jni.findClass('java/io/File', function(ce, fileCls) {
      if (ce || fileCls < 0) { _scanning = false; return; }
      env.jni.newObject(fileCls, '(Ljava/lang/String;)V', [RECORDINGS_DIR], function(err, dir) {
        env.jni.release(fileCls);
        if (err || !dir) { _scanning = false; return; }
        env.jni.call(dir, 'listFiles', '()[Ljava/io/File;', [], function(err2, arr) {
          env.jni.release(dir);
          if (err2 || !arr) { _scanning = false; return; }
          var len = env.jni.getArrayLength(arr);
          if (!len || len <= 0) { _scanning = false; env.jni.release(arr); return; }
          var pending = len;
          for (var i = 0; i < len; i++) {
            (function(idx) {
              env.jni.getArrayElement(arr, idx, function(err4, fh) {
                if (fh) {
                  env.jni.call(fh, 'getName', '()Ljava/lang/String;', [], function(e1, name) {
                    env.jni.call(fh, 'getAbsolutePath', '()Ljava/lang/String;', [], function(e2, path) {
                      env.jni.call(fh, 'length', '()J', [], function(e3, size) {
                        if (name) _files.push({ name: name, path: path, size: size || 0 });
                        env.jni.release(fh);
                        if (--pending === 0) { env.jni.release(arr); _scanning = false; _files.sort(function(a, b) { return b.name < a.name ? -1 : 1; }); }
                      });
                    });
                  });
                } else {
                  if (--pending === 0) { env.jni.release(arr); _scanning = false; }
                }
              });
            })(i);
          }
        });
      });
    });
  }

  function play(env, path, idx) {
    if (nativeMic(env)) { env.audio.play(path); _playingIdx = idx; _playing = true; return; }
    stopPlayback(env);
    _playingIdx = idx;
    env.jni.findClass('android/media/MediaPlayer', function(ce, mpCls) {
      if (ce || mpCls < 0) return;
      env.jni.newObject(mpCls, '()V', [], function(err, p) {
        env.jni.release(mpCls);
        if (err || !p) return;
        playRecordingInner(env, p, path);
      });
    });
  }

  function stopPlayback(env) {
    if (nativeMic(env)) { if (_playing) env.audio.stop(); _playing = false; _playingIdx = -1; return; }
    if (_player) {
      env.jni.call(_player, 'release', '()V', [], function() {});
      env.jni.release(_player);
      _player = 0;
    }
    _playing = false;
    _playingIdx = -1;
  }

  // The host reports its own recorder state; mirror it once a frame.
  function sync(env) {
    if (!nativeMic(env)) return null;
    var status = env.microphone.status() || {};
    var wasRecording = _recording;
    _recording = status.state === 'recording';
    _startTime = Date.now() - (status.elapsed || 0);
    var error = status.error || (status.state === 'requesting' ? 'Waiting for microphone permission...' : null);
    if (wasRecording && !_recording) scan(env);
    if (_playing) { var playback = env.audio.status() || {}; _playing = !!playback.playing; }
    return { error: error, busy: !!(_recording || _playing || status.state === 'requesting') };
  }

  // Widget start: forget any session flags (the handles are kept, as before).
  function reset() { _recording = false; _playing = false; _playingIdx = -1; }

  function close(env) {
    if (nativeMic(env)) env.microphone.stop();
    else if (_recording) stop(env);
    stopPlayback(env);
  }

  return {
    start: start, stop: stop, scan: scan, play: play, stopPlayback: stopPlayback,
    sync: sync, reset: reset, close: close,
    recording: function() { return _recording; },
    startTime: function() { return _startTime; },
    files: function() { return _files; },
    scanning: function() { return _scanning; },
    playing: function() { return _playing; },
    playingIdx: function() { return _playingIdx; },
    currentFile: function() { return _currentFile; },
    currentName: function() { return _currentName; }
  };
}

// ---- listener: a live window of PCM samples ----------------------------------
//
//   var lis = Mic.listener({ sampleRate, window, bufferBytes, tag });
//   lis.open(env)     widget init: reset, start the native capture
//   lis.tick(env)     once a frame: Android starts AudioRecord when it can
//                     (permission, ctor, byte[]); idempotent
//   lis.read(env)     latest window -> { samples, length, sampleRate } or null.
//                     Android: a blocking AudioRecord.read of `window` samples
//                     (null when short); iOS: the host's last packet
//                     (null below 2048 samples)
//   lis.retry(env)    native only: restart after an error (canRetry())
//   lis.close(env)    widget destroy
//   getters: error() permState() running()
//            permState: unknown | checking | granted | denied | requesting
function listener(opts) {
  opts = opts || {};
  var SR = opts.sampleRate || 22050;
  var WIN = opts.window || 2048;
  var BYTES = WIN * 2;              // PCM_16BIT -> 2 bytes/sample
  var BUFSZ = opts.bufferBytes || BYTES * 4;
  var TAG = opts.tag || 'mic';

  // android.media constants
  var AS_MIC        = 1;   // MediaRecorder.AudioSource.MIC
  var CH_IN_MONO    = 16;  // AudioFormat.CHANNEL_IN_MONO
  var ENC_PCM_16BIT = 2;   // AudioFormat.ENCODING_PCM_16BIT
  var ST_INIT       = 1;   // AudioRecord.STATE_INITIALIZED

  var _rec     = 0;        // AudioRecord global handle (native: 1 = listening)
  var _arr     = 0;        // Java byte[] global handle
  var _bytes   = null;     // JS Uint8Array(BYTES)
  var _samples = null;     // JS Float32Array(WIN)
  var _err     = null;     // init error string
  var _initing = false;    // async init in flight
  var _permState = 'unknown';
  var _activity = 0;       // cached activity handle
  var _pumpCalls = 0;

  function ensurePermission(env, after) {
    if (_permState === 'granted') { after(); return; }
    if (_permState === 'checking' || _permState === 'requesting') return;
    if (!_activity) _activity = env.jni.getActivity();
    _permState = 'checking';
    env.jni.call(_activity, 'checkSelfPermission', '(Ljava/lang/String;)I',
      ['android.permission.RECORD_AUDIO'],
      function(err, r) {
        env.log(TAG + ': checkSelfPermission RECORD_AUDIO err=' + err + ' r=' + r);
        if (!err && r === 0) {
          _permState = 'granted';
          after();
          return;
        }
        // Not granted — request via system dialog
        _permState = 'requesting';
        env.jni.newArray('java/lang/String', 1, function(e2, perms) {
          if (e2 || !perms) {
            _err = 'perm array failed';
            _permState = 'denied';
            return;
          }
          env.jni.setElement(perms, 0, 'android.permission.RECORD_AUDIO', function() {
            env.jni.call(_activity, 'requestPermissions', '([Ljava/lang/String;I)V',
              [perms, 7], function(e3) {
                env.jni.release(perms);
                env.log(TAG + ': requestPermissions returned err=' + e3);
                // Result delivered via onRequestPermissionsResult (no JS hook);
                // re-check on next render tick.
                _permState = 'unknown';
              });
          });
        });
      });
  }

  function startRecorder(env) {
    if (nativeMic(env)) return;
    if (_rec || _initing || _err) return;
    if (_permState !== 'granted') { ensurePermission(env, function(){ startRecorder(env); }); return; }
    _initing = true;
    env.log(TAG + ': findClass AudioRecord');
    env.jni.findClass('android/media/AudioRecord', function(eC, cls) {
      if (eC || !cls) {
        _err = 'findClass AudioRecord failed: ' + (eC && eC.message ? eC.message : eC);
        env.log(TAG + ': ' + _err);
        _initing = false;
        return;
      }
      env.log(TAG + ': ctor AudioRecord sr=' + SR + ' buf=' + BUFSZ);
      env.jni.newObject(cls, '(IIIII)V',
        [AS_MIC, SR, CH_IN_MONO, ENC_PCM_16BIT, BUFSZ],
        function(err, h) {
          env.jni.release(cls);
          if (err || !h) {
            _err = 'AudioRecord ctor failed: ' + (err && err.message ? err.message : err);
            env.log(TAG + ': ' + _err);
            _initing = false;
            return;
          }
          _rec = h;
          var state = 0;
          try { state = env.jni.callSync(_rec, 'getState', '()I', []); }
          catch (e) { env.log(TAG + ': getState threw: ' + e.message); }
          env.log(TAG + ': getState=' + state);
          if (state !== ST_INIT) {
            _err = 'mic uninit (state=' + state + ') — grant RECORD_AUDIO';
            _initing = false;
            return;
          }
          env.jni.newArray('byte', BYTES, function(err2, ah) {
            if (err2 || !ah) {
              _err = 'byte[] alloc failed';
              env.log(TAG + ': ' + _err);
              _initing = false;
              return;
            }
            _arr = ah;
            env.log(TAG + ': byte[] alloc h=' + ah);
            env.jni.call(_rec, 'startRecording', '()V', [], function(err3) {
              _initing = false;
              if (err3) {
                _err = 'startRecording failed: ' + (err3 && err3.message ? err3.message : err3);
                env.log(TAG + ': ' + _err);
                return;
              }
              env.log(TAG + ': recording started');
            });
          });
        });
    });
  }

  function stopRecorder(env) {
    if (_rec) {
      env.jni.call(_rec, 'stop', '()V', [], function() {
        env.jni.call(_rec, 'release', '()V', [], function() {
          env.jni.release(_rec);
          _rec = 0;
        });
      });
    }
    if (_arr) { env.jni.release(_arr); _arr = 0; }
  }

  function read(env) {
    if (nativeMic(env)) {
      var packet = env.microphone.samples() || {};
      _err = packet.error || null;
      _permState = packet.state === 'requesting' ? 'requesting' : 'granted';
      _rec = packet.state === 'listening' ? 1 : 0;
      var samples = packet.samples || [];
      if (samples.length < 2048 || !(packet.sampleRate > 0)) return null;
      return { samples: samples, length: samples.length, sampleRate: packet.sampleRate };
    }
    if (!_rec || !_arr || _err) return null;
    var n;
    try {
      n = env.jni.callSync(_rec, 'read', '([BII)I', [_arr, 0, BYTES]);
    } catch (e) {
      env.log(TAG + ': read threw: ' + e.message);
      _err = 'read threw: ' + e.message;
      return null;
    }
    _pumpCalls++;
    if (_pumpCalls < 5 || (_pumpCalls % 20) === 0) {
      env.log(TAG + ': read#' + _pumpCalls + ' returned ' + n + ' (need ' + BYTES + ')');
    }
    if (typeof n !== 'number' || n < BYTES) return null;
    env.jni.readBuffer(_arr, _bytes);
    // PCM_16BIT little-endian → Float32 in -1..1
    var b = _bytes, s = _samples;
    for (var i = 0; i < WIN; i++) {
      var v = (b[i*2+1] << 8) | b[i*2];
      if (v >= 0x8000) v -= 0x10000;
      s[i] = v / 32768.0;
    }
    return { samples: s, length: WIN, sampleRate: SR };
  }

  function open(env) {
    _err = null; _rec = 0;
    if (nativeMic(env)) env.microphone.start('listen');
    _bytes = new Uint8Array(BYTES);
    _samples = new Float32Array(WIN);
  }

  function retry(env) {
    if (!nativeMic(env)) return false;
    _err = null;
    env.microphone.start('listen');
    return true;
  }

  function close(env) {
    if (nativeMic(env)) { env.microphone.stop(); _rec = 0; }
    else if (hasJni(env)) stopRecorder(env);
    _bytes = null;
    _samples = null;
    _err = null;
    _initing = false;
  }

  return {
    open: open, tick: startRecorder, read: read, retry: retry, close: close,
    canRetry: function(env) { return nativeMic(env); },
    error: function() { return _err; },
    permState: function() { return _permState; },
    running: function() { return !!_rec; }
  };
}

module.exports = {
  available: available,
  native: nativeMic,
  recorder: recorder,
  listener: listener,
  RECORDINGS_DIR: RECORDINGS_DIR
};
