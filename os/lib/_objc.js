// _objc.js -- thin helpers over env.objc, the iOS JS-to-Objective-C bridge
// (hosts/ios/ObjcBridge.m, docs/ios-berrry-os.md "env.objc").
//
// env.objc exists only in the DIY iOS build (capability `objc`); a store
// build, a standalone app and every other host have none, so each helper
// here answers null/false there and the caller keeps its other backend.
// Widgets do not call env.objc directly: add a function here (or in the lib
// that owns the feature) and call that.
//
//   var Objc = require('_objc');
//   Objc.available(env)            env.objc is there
//   Objc.cls(env, 'UIDevice')      class handle or null
//   Objc.shared(env, 'UIApplication', 'sharedApplication')   singleton or null
//   Objc.errorText(err)            NSError handle -> its localizedDescription
//   Objc.keepScreenOn(env, on)     UIApplication.idleTimerDisabled (main)
//   Objc.battery(env)              {level 0..100 or -1, state, charging}
//   Objc.thermalState(env)         'nominal'|'fair'|'serious'|'critical'|null
//   Objc.constant(env, name, fallback)        an exported NSString/object
//                                  constant (dlsym), else fallback
//   Objc.constantNumber(env, name, type, fallback)   a scalar one ('d', 'f'...)
//   Objc.portsOn(env)              the libs should use the lib/objc ports
//                                  (lib/objc/README.md, "Which libs use them")
//
// Kill switch for the ports: env.cacheShared('objcPorts', false) (until the
// app restarts) or "objcPorts": false in data/settings.json (kept; re-read
// once a second). Either sends _light.js and _android.js vibrate back to the
// native env.light / env.haptics.

function available(env) {
  return !!(env && env.objc && hostSupports(env, 'objc'));
}

function cls(env, name) {
  if (!available(env)) return null;
  try { return env.objc.cls(name); } catch (e) { return null; }
}

function shared(env, className, getter) {
  var c = cls(env, className);
  if (!c) return null;
  try { return c.main(getter); } catch (e) { env.log('objc: ' + className + ' ' + e); return null; }
}

function errorText(err) {
  if (!err) return null;
  try { return err.call('localizedDescription'); } catch (e) { return String(err); }
}

// The screen stays on while `on` (navigation, a timer on screen). UIKit
// state: set on main. Returns false where there is no bridge.
function keepScreenOn(env, on) {
  var app = shared(env, 'UIApplication', 'sharedApplication');
  if (!app) return false;
  try { app.main('setIdleTimerDisabled:', !!on); return true; }
  catch (e) { env.log('objc: keepScreenOn ' + e); return false; }
}

var BATTERY_STATES = ['unknown', 'unplugged', 'charging', 'full'];
function battery(env) {
  var dev = shared(env, 'UIDevice', 'currentDevice');
  if (!dev) return null;
  try {
    dev.main('setBatteryMonitoringEnabled:', true);
    var level = dev.main('batteryLevel');
    var state = BATTERY_STATES[dev.main('batteryState')] || 'unknown';
    return { level: level < 0 ? -1 : Math.round(level * 100), state: state,
             charging: state === 'charging' || state === 'full' };
  } catch (e) { env.log('objc: battery ' + e); return null; }
}

var THERMAL = ['nominal', 'fair', 'serious', 'critical'];
function thermalState(env) {
  var info = cls(env, 'NSProcessInfo');
  if (!info) return null;
  try { return THERMAL[info.call('processInfo').call('thermalState')] || null; }
  catch (e) { return null; }
}

// Older bridges have no constant(): the caller's fallback (the value the
// SDK headers give) keeps them working.
function constant(env, name, fallback) {
  var v = null;
  if (available(env) && typeof env.objc.constant === 'function') {
    try { v = env.objc.constant(name); } catch (e) { v = null; }
  }
  return v == null ? fallback : v;
}

function constantNumber(env, name, type, fallback) {
  var v = null;
  if (available(env) && typeof env.objc.constantNumber === 'function') {
    try { v = env.objc.constantNumber(name, type || 'd'); } catch (e) { v = null; }
  }
  return typeof v === 'number' ? v : fallback;
}

var _ports = { at: -1e9, on: true };
function portsOn(env) {
  if (!available(env) || !env.capabilities || !env.capabilities.objc) return false;
  if (env.cacheShared && env.cacheShared('objcPorts') === false) return false;
  var now = Date.now();
  if (now - _ports.at > 1000) {
    var set = typeof readSharedSettings === 'function' ? readSharedSettings(env) : {};
    _ports.on = !(set && set.objcPorts === false);
    _ports.at = now;
  }
  return _ports.on;
}

module.exports = {
  available: available, cls: cls, shared: shared, errorText: errorText,
  keepScreenOn: keepScreenOn, battery: battery, thermalState: thermalState,
  constant: constant, constantNumber: constantNumber, portsOn: portsOn
};
