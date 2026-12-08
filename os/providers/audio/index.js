// audio provider — AudioManager routing peeks via env.jni.
//
// Methods:
//   route(env) → output routing flags, mode, media volume and maximum
//   status(env) → PCM stream status and a silent native-mixer probe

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
      .then(function(v) { out.musicVolume = v; return call(env, am, 'getStreamMaxVolume', '(I)I', [3]); })
      .then(function(v) { out.musicMaxVolume = v; return call(env, am, 'isWiredHeadsetOn', '()Z'); })
      .then(function(v) {
        out.wiredHeadsetOn = v;
        env.jni.release(am);
        return out;
      });
  });
}

module.exports = {
  route: route,
  // Read-only diagnostics: exercise the mixer without opening audio output.
  status: function(env) {
    var out = { pcm: env.pcm ? env.pcm.status() : null,
      nativeMixer: !!(env.midi && env.midi.voices) };
    if (out.nativeMixer) {
      var samples = new Int16Array(16);
      out.mixResult = env.midi.voices(samples, [{ start: 0, end: 16, phase: 0,
        step: 1, env: 1, envMul: 1, attack: 0, amp: 0.25,
        table: new Int16Array([0, 32767, 0, -32767, 0]) }], 0, 1);
      out.mixPeak = 0;
      for (var i = 0; i < samples.length; i++) out.mixPeak = Math.max(out.mixPeak, Math.abs(samples[i]));
    }
    return out;
  }
};
