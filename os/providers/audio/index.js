// audio provider — AudioManager routing peeks via env.jni.
//
// Methods:
//   route(env) → {a2dpOn, scoOn, speakerphoneOn, musicActive, mode, volume}

function call(env, obj, name, sig, args) {
  return new Promise(function(resolve, reject) {
    env.jni.call(obj, name, sig, args || [], function(err, val) {
      if (err) reject(err); else resolve(val);
    });
  });
}

function getAudioManager(env) {
  var activity = env.jni.getActivity();
  return call(env, activity, 'getSystemService',
    '(Ljava/lang/String;)Ljava/lang/Object;', ['audio']);
}

function route(env) {
  return getAudioManager(env).then(function(am) {
    var out = {};
    return call(env, am, 'isBluetoothA2dpOn', '()Z')
      .then(function(v) { out.a2dpOn = v; return call(env, am, 'isBluetoothScoOn', '()Z'); })
      .then(function(v) { out.scoOn = v; return call(env, am, 'isSpeakerphoneOn', '()Z'); })
      .then(function(v) { out.speakerphoneOn = v; return call(env, am, 'isMusicActive', '()Z'); })
      .then(function(v) { out.musicActive = v; return call(env, am, 'getMode', '()I'); })
      .then(function(v) { out.mode = v; return call(env, am, 'getStreamVolume', '(I)I', [3]); })
      .then(function(v) {
        out.musicVolume = v;
        env.jni.release(am);
        return out;
      });
  });
}

module.exports = {
  route: route
};
