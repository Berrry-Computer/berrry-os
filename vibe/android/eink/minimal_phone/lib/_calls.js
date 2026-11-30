// _calls.js -- the live phone call, while Berrry is the default phone app.
// Layer-4 platform lib (docs/architecture.md). Android backs it with
// com.vibe.os.VibeInCallService (Telecom binds it for every call once Berrry
// holds ROLE_DIALER); other hosts, and an APK older than that service, report
// unavailable. Docs: docs/phone-default-dialer.md.
//
//   available(env)        -> bool   this build can be the phone app
//   isDefault(env)        -> bool   it is the phone app now
//   requestDefault(env)            the system "default phone app" prompt
//   state(env)            -> {bound, rev, muted, speaker, calls:[{i, number,
//                            name, state, connectMs}]} | null
//                            state: dialing connecting ringing active holding
//                            disconnecting ended
//   answer(env, i) hangup(env, i) mute(env, on) speaker(env, on) dtmf(env, i, d)
//   takePendingDial(env)  -> number from a tel: link that opened app.phone

var SVC = 'com/vibe/os/VibeInCallService';
var ACT = 'com/vibe/os/VibeNativeActivity';
var _avail = null;

function jni(env) {
  return typeof hasJni === 'function' ? hasJni(env, 'telephony') : !!(env && env.jni);
}

function state(env) {
  if (!jni(env) || _avail === false) return null;
  try {
    var s = env.jni.callStaticSync(SVC, 'stateJson', '()Ljava/lang/String;', []);
    _avail = typeof s === 'string';
    return _avail ? JSON.parse(s) : null;
  } catch (e) {
    _avail = false;   // an APK without the service: stop asking
    return null;
  }
}

function available(env) {
  if (_avail === null) state(env);
  return !!_avail;
}

function isDefault(env) {
  if (!available(env)) return false;
  try { return env.jni.callSync(env.jni.getActivity(), 'isDefaultDialer', '()Z', []) === true; }
  catch (e) { return false; }
}

function requestDefault(env) {
  if (!available(env)) return false;
  env.jni.call(env.jni.getActivity(), 'requestDefaultDialer', '()V', [], function() {});
  return true;
}

function fire(env, name, sig, args) {
  if (!available(env)) return false;
  env.jni.callStatic(SVC, name, sig, args, function(err) {
    if (err) env.log('calls: ' + name + ' failed ' + err);
  });
  return true;
}

function answer(env, i) { return fire(env, 'answer', '(I)V', [i | 0]); }
function hangup(env, i) { return fire(env, 'hangup', '(I)V', [i | 0]); }
function mute(env, on) { return fire(env, 'mute', '(Z)V', [!!on]); }
function speaker(env, on) { return fire(env, 'speaker', '(Z)V', [!!on]); }
function dtmf(env, i, d) { return fire(env, 'dtmf', '(ILjava/lang/String;)V', [i | 0, String(d)]); }

function takePendingDial(env) {
  if (!available(env)) return null;
  try {
    var n = env.jni.callStaticSync(ACT, 'takePendingDial', '()Ljava/lang/String;', []);
    return typeof n === 'string' ? n : null;
  } catch (e) { return null; }
}

module.exports = {
  available: available,
  isDefault: isDefault,
  requestDefault: requestDefault,
  state: state,
  answer: answer,
  hangup: hangup,
  mute: mute,
  speaker: speaker,
  dtmf: dtmf,
  takePendingDial: takePendingDial
};
