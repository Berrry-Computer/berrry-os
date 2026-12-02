// vibrate provider — physical haptic via Android Vibrator service.
//
// Routed through env.jni so the binder call originates in com.vibe.os,
// which holds the VIBRATE permission. (Direct `cmd vibrator_manager` from
// the shell uid is silently dropped — wrong calling package.)
//
// Methods:
//   pulse(env, {ms=150}) → null

var vibratorH = null;

function getVibrator(env) {
  return new Promise(function(resolve, reject) {
    if (vibratorH != null) return resolve(vibratorH);
    env.jni.getService('vibrator', function(err, h) {
      if (err) return reject(err);
      vibratorH = h;
      resolve(h);
    });
  });
}

function oneShot(env, ms) {
  return getVibrator(env).then(function(vh) {
    return new Promise(function(resolve, reject) {
      env.jni.callStatic('android/os/VibrationEffect', 'createOneShot',
        '(JI)Landroid/os/VibrationEffect;', [ms, -1],
        function(err, effectH) {
          if (err) return reject(err);
          env.jni.call(vh, 'vibrate', '(Landroid/os/VibrationEffect;)V',
            [effectH], function(callErr) {
              env.jni.release(effectH);
              if (callErr) reject(callErr); else resolve(null);
            });
        });
    });
  });
}

module.exports = {
  pulse: function(env, args) {
    var ms = (args && Number(args.ms)) || 150;
    return oneShot(env, ms);
  }
};
