// _volume.js -- system volume and ringer (app.sound). Layer-4 platform lib.
//
//   Android  android.media.AudioManager over env.jni: read and set every
//            stream volume and the ringer mode
//   iOS      env.sound.status(): media volume + output route, read-only (the
//            ringer is the hardware switch; apps cannot set volumes)
//   Kindle   neither
//
//   control(env)                 -> bool   volumes and ringer can be SET
//   statusOnly(env)              -> bool   no control, but a read-only status
//   status(env)                  -> {volume 0..1, route} (statusOnly hosts)
//   load(env, streams, cb)       read every stream in `streams` (Android
//                                stream ids) and the ringer mode; cb({volumes,
//                                max, ringer}) once all of them answered
//   setVolume(env, stream, vol)  needs a finished load()
//   setRingerMode(env, mode)     0 silent, 1 vibrate, 2 normal

var _audioManager = 0;

function control(env) {
  return hasJni(env, 'audio');
}

function statusOnly(env) {
  return !control(env) && !!env.sound && !!(env.capabilities || {}).volumeStatus;
}

function status(env) {
  return (statusOnly(env) && env.sound.status()) || {};
}

function load(env, streams, cb) {
  if (!control(env)) return;
  var activity = env.jni.getActivity();
  env.jni.call(activity, 'getSystemService', '(Ljava/lang/String;)Ljava/lang/Object;', ['audio'], function(err, mgr) {
    if (err || !mgr) return;
    _audioManager = mgr;
    var out = { volumes: {}, max: {}, ringer: -1 };

    var pending = streams.length + 1;

    for (var i = 0; i < streams.length; i++) {
      (function(stream) {
        env.jni.call(mgr, 'getStreamVolume', '(I)I', [stream], function(err2, vol) {
          out.volumes[stream] = vol || 0;
          env.jni.call(mgr, 'getStreamMaxVolume', '(I)I', [stream], function(err3, max) {
            out.max[stream] = max || 15;
            if (--pending === 0) cb(out);
          });
        });
      })(streams[i]);
    }

    env.jni.call(mgr, 'getRingerMode', '()I', [], function(err2, mode) {
      out.ringer = mode || 0;
      if (--pending === 0) cb(out);
    });
  });
}

function setVolume(env, stream, vol) {
  if (!control(env) || !_audioManager) return false;
  env.jni.call(_audioManager, 'setStreamVolume', '(III)V', [stream, vol, 0], function() {});
  return true;
}

function setRingerMode(env, mode) {
  if (!control(env) || !_audioManager) return false;
  env.jni.call(_audioManager, 'setRingerMode', '(I)V', [mode], function() {});
  return true;
}

module.exports = {
  control: control,
  statusOnly: statusOnly,
  status: status,
  load: load,
  setVolume: setVolume,
  setRingerMode: setRingerMode
};
