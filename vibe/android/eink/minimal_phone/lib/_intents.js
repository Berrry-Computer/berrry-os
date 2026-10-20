// _intents.js -- hand a URL, a phone number or a message to the host OS.
// Layer-4 platform lib (docs/architecture.md): one API for widgets, three
// backings. Widgets never touch env.jni / env.openUrl for this themselves.
//
//   Android  ACTION_VIEW / ACTION_CALL intents over env.jni
//   iOS      env.openUrl (UIApplication openURL), the system decides the app
//   Kindle   nothing to hand off to: every call returns false
//
//   canOpenUrl(env)            -> bool  a browser / handler exists
//   openUrl(env, url)          -> bool  handed off (false: nowhere to send it)
//   autoOpenUrl(env, url)      -> bool  open a URL the user did NOT tap (an
//                                       OAuth link spotted in terminal output).
//                                       Android only: on iOS a handoff leaves
//                                       the app, which must stay a user choice.
//   canDial(env)               -> bool
//   dial(env, number)          -> bool  place a call (Android ACTION_CALL,
//                                       iOS tel: URL)
//   composeSms(env, number)    -> bool  open the SYSTEM message composer.
//                                       False on Android, which has its own
//                                       app.sms; the caller navigates there.

var android = require('./_android.js');

function jni(env) {
  return typeof hasJni === 'function' ? hasJni(env) : !!(env && env.jni);
}

function nativeUrl(env) {
  return !!(env && typeof env.openUrl === 'function');
}

function canOpenUrl(env) {
  return nativeUrl(env) || jni(env);
}

function openUrl(env, url) {
  if (!url) return false;
  if (nativeUrl(env)) { env.openUrl(url); return true; }
  if (!jni(env)) return false;
  android.openUrl(env, url);
  return true;
}

function autoOpenUrl(env, url) {
  if (!url || nativeUrl(env) || !jni(env)) return false;
  android.openUrl(env, url);
  return true;
}

function telDigits(number) {
  return String(number || '').replace(/[^0-9+]/g, '');
}

function canDial(env) {
  return nativeUrl(env) || jni(env);
}

function dial(env, number) {
  if (!number) return false;
  var uri = 'tel:' + telDigits(number);
  if (nativeUrl(env)) { env.openUrl(uri); return true; }
  if (!jni(env)) return false;
  env.jni.callStatic('android/net/Uri', 'parse', '(Ljava/lang/String;)Landroid/net/Uri;', [uri], function(err, uriHandle) {
    if (err || !uriHandle) return;
    env.jni.newObject('android/content/Intent', '(Ljava/lang/String;Landroid/net/Uri;)V', ['android.intent.action.CALL', uriHandle], function(err2, intent) {
      if (err2 || !intent) return;
      var activity = env.jni.getActivity();
      env.jni.call(activity, 'startActivity', '(Landroid/content/Intent;)V', [intent], function() {});
    });
  });
  return true;
}

function composeSms(env, number) {
  if (!number || !nativeUrl(env)) return false;
  env.openUrl('sms:' + telDigits(number));
  return true;
}

module.exports = {
  canOpenUrl: canOpenUrl,
  openUrl: openUrl,
  autoOpenUrl: autoOpenUrl,
  canDial: canDial,
  dial: dial,
  composeSms: composeSms
};
