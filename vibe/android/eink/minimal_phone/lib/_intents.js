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
//   canOpenLink(env)           -> bool  openLink has somewhere to go
//   openLink(env, url)         -> bool  a link the user tapped: Berrry's own
//                                       Browser, or the OS handler when
//                                       Settings > Open links = Android (or
//                                       there is no Berrry browser here)
//   openPlace(env, query, pin) -> bool  same, for an address: Berrry's Map
//                                       (search pre-filled) or a maps URL.
//                                       pin {name, label, open:{spec, key,
//                                       payload}} labels the dropped pin; a
//                                       tap on it puts payload in
//                                       cacheShared(key) and navigates to spec
//   openDirections(env, place) -> bool  route overview to {lat, lon} or an
//                                       address {query}
//   canDial(env)               -> bool
//   dial(env, number)          -> bool  place a call (Android ACTION_CALL,
//                                       or the prefilled dialer until
//                                       CALL_PHONE is granted; iOS tel: URL)
//   openPhone(env, number, name) -> bool Berrry's Phone app on a call
//                                       screen for that number (the user
//                                       presses Call; Keypad edits it)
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

// Settings > "Open links": 'berrry' (default) or 'android'.
function linkHandler(env) {
  var v = typeof readSharedSettings === 'function' ? readSharedSettings(env).openLinks : null;
  return v === 'android' ? 'android' : 'berrry';
}

function berrryBrowser(env) {
  return !!(env && env.web && typeof env.web.load === 'function') &&
         (typeof hostSupports !== 'function' || hostSupports(env, 'browser'));
}

function canOpenLink(env) {
  return berrryBrowser(env) || canOpenUrl(env);
}

function openLink(env, url) {
  if (!url) return false;
  if (linkHandler(env) === 'berrry' && berrryBrowser(env)) {
    // app.browser takes the url on its next frame (singleton, may be covered).
    env.cacheShared('_browserOpenUrl', url);
    env.navigate('app.browser@full()');
    return true;
  }
  return openUrl(env, url);
}

function openPlace(env, query, pin) {
  var at = pin && typeof pin.lat === 'number' && typeof pin.lon === 'number';
  if (!query && !at) return false;
  // The map needs network for tiles + Nominatim; that is the Berrry path.
  if (linkHandler(env) === 'berrry' && (typeof hostSupports !== 'function' || hostSupports(env, 'network'))) {
    env.cacheShared('_mapPlacePin', pin || { name: query });
    if (at) {
      // Known point (a schedule venue): hand the map its 'mapGoto' result up
      // front, so it opens centred on the starred pin with no search step.
      env.cacheShared('_result:mapGoto', { v: { lat: pin.lat, lon: pin.lon, label: pin.name || query } });
      env.navigate('app.map@full()');
      return true;
    }
    // Push the map, then its search screen with the query pre-run; a picked
    // result comes back to the map through the 'mapGoto' result token.
    env.cacheShared('_mapsearchQuery', query);
    env.navigate('app.map@full()');
    navigateForResult(env, 'app.mapsearch@full', null, 'mapGoto');
    return true;
  }
  if (at) return openUrl(env, 'https://www.google.com/maps/dir/?api=1&destination=' + pin.lat + ',' + pin.lon);
  return openUrl(env, 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(query));
}

// Directions: app.map opens its Overview on the route (or Google Maps
// directions when links go to Android). place: {lat, lon, name, label, open}
// for a known point (open is what tapping the destination pin brings back),
// or {query, name} for an address the map geocodes (a place found in text,
// lib/_placetext.js).
function openDirections(env, place) {
  var at = place && typeof place.lat === 'number' && typeof place.lon === 'number';
  if (!at && !(place && place.query)) return false;
  if (linkHandler(env) === 'berrry' && (typeof hostSupports !== 'function' || hostSupports(env, 'network'))) {
    env.cacheShared('_mapDirections', place);
    env.navigate('app.map@full()');
    return true;
  }
  return openUrl(env, 'https://www.google.com/maps/dir/?api=1&destination=' +
                 (at ? place.lat + ',' + place.lon : encodeURIComponent(place.query)));
}

// Keeps * and # for service codes (*#06#); # must be escaped in a tel: URI.
function telDigits(number) {
  return String(number || '').replace(/[^0-9+*#]/g, '').replace(/#/g, '%23');
}

function canDial(env) {
  return nativeUrl(env) || jni(env);
}

// ACTION_CALL needs the CALL_PHONE runtime grant; without it startActivity
// throws and nothing happens. So: granted -> call; not yet -> open the dialer
// with the number in it (ACTION_DIAL needs no permission) and ask for the
// grant, so the next tap calls straight away.
var CALL_PERM = 'android.permission.CALL_PHONE';

// Same shape as _android.js openUrl: newObject takes a findClass handle, not
// a class name.
function startIntent(env, action, uri) {
  env.jni.callStatic('android/net/Uri', 'parse', '(Ljava/lang/String;)Landroid/net/Uri;', [uri], function(err, uriHandle) {
    if (err || !uriHandle) { env.log('dial: Uri.parse failed ' + err); return; }
    env.jni.findClass('android/content/Intent', function(errC, intentCls) {
      if (errC) { env.jni.release(uriHandle); env.log('dial: findClass failed ' + errC); return; }
      env.jni.newObject(intentCls, '(Ljava/lang/String;Landroid/net/Uri;)V', [action, uriHandle], function(err2, intent) {
        env.jni.release(intentCls);
        env.jni.release(uriHandle);
        if (err2 || !intent) { env.log('dial: Intent failed ' + err2); return; }
        var activity = env.jni.getActivity();
        env.jni.call(activity, 'startActivity', '(Landroid/content/Intent;)V', [intent], function(err3) {
          env.jni.release(intent);
          if (err3) env.log('dial: startActivity ' + action + ' failed ' + err3);
        });
      });
    });
  });
}

function requestCallPermission(env, activity) {
  env.jni.newArray('java/lang/String', 1, function(err, perms) {
    if (err || !perms) return;
    env.jni.setElement(perms, 0, CALL_PERM, function() {
      env.jni.call(activity, 'requestPermissions', '([Ljava/lang/String;I)V', [perms, 7], function() {
        env.jni.release(perms);
      });
    });
  });
}

function dial(env, number) {
  if (!number) return false;
  var uri = 'tel:' + telDigits(number);
  if (nativeUrl(env)) { env.openUrl(uri); return true; }
  if (!jni(env)) return false;
  var activity = env.jni.getActivity();
  env.jni.call(activity, 'checkSelfPermission', '(Ljava/lang/String;)I', [CALL_PERM], function(err, res) {
    if (!err && res === 0) { startIntent(env, 'android.intent.action.CALL', uri); return; }
    startIntent(env, 'android.intent.action.DIAL', uri);
    requestCallPermission(env, activity);
  });
  return true;
}

// Berrry's own Phone app with the number typed into its dialer; the user
// presses Call there. app.phone takes '_phoneNumber' on its next frame.
function openPhone(env, number, name) {
  if (!number || !canDial(env)) return false;
  env.cacheShared('_phoneNumber', { number: String(number), name: name ? String(name) : '' });
  env.navigate('app.phone@full()');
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
  canOpenLink: canOpenLink,
  openLink: openLink,
  openPlace: openPlace,
  openDirections: openDirections,
  canDial: canDial,
  dial: dial,
  openPhone: openPhone,
  composeSms: composeSms
};
