// _light.js -- the torch and screen-brightness provider (architecture layer 4).
//
// One API for every host; widgets never touch env.jni or env.light:
//
//   var Light = require('_light');
//   Light.available(env)        a torch backend exists on this host
//   var t = Light.torch();      one session per widget (module var), so a
//                               widget reload starts a fresh one, as before
//   t.init(env)                 start the backend (permission, camera id)
//   t.status(env)               {ready, on, error, pending, text} -- `on` and
//                               `error` are null where the backend does not
//                               report them (Android: the caller tracks them)
//   t.peek(env)                 {ready, text, native} as last seen, no host poll
//   t.set(env, on, cb)          cb(err|null)
//   Light.brightness(env, lvl)  0..1 = own the screen brightness, -1 = give
//                               it back to the system
//
// Backends:
//   Android  CameraManager.setTorchMode on the first camera id, after a CAMERA
//            grant; Activity.setScreenBrightnessLevel(F). All through env.jni.
//   iOS      the JS port over env.objc (lib/objc/light.js) in the DIY build,
//            else env.light.{status,torch,brightness} (hosts/ios/LightController.m).
//            Same API; Objc.portsOn (lib/_objc.js) has the kill switch.
//   Kindle   none: available() is false and every call is a no-op.

var Android = require('_android');
var Objc = require('_objc');
var LightPort = require('objc/light');

// The iOS light API: the objc port when it is on and builds, else env.light.
var _portFailed = false;
function nativeApi(env) {
  if (!_portFailed && Objc.portsOn(env)) {
    try {
      var port = LightPort.get(env);
      if (port) return port;
    } catch (e) {
      _portFailed = true;
      env.log('light: objc port failed, using env.light: ' + (e && e.message || e));
    }
  }
  return (env && env.light) || null;
}
function nativeLight(env) { return !!nativeApi(env); }
function jniTorch(env) { return hasJni(env, 'flashlight'); }

function available(env) { return nativeLight(env) || jniTorch(env); }

function torch() {
  var initStarted = false;
  var ready = false;
  var text = 'Starting';
  var cameraManager = 0;
  var cameraId = null;

  function selectFlashCamera(env) {
    env.jni.call(cameraManager, 'getCameraIdList', '()[Ljava/lang/String;', [], function(err, arrHandle) {
      if (err || !arrHandle) {
        text = 'No camera list';
        env.log('flashlight: getCameraIdList error ' + err);
        env.timer(10);
        return;
      }
      var n = env.jni.getArrayLength(arrHandle) || 0;
      if (!n) {
        env.jni.release(arrHandle);
        text = 'No cameras found';
        env.timer(10);
        return;
      }

      env.jni.getArrayElement(arrHandle, 0, function(e2, id) {
        env.jni.release(arrHandle);
        if (e2 || !id) {
          text = 'No camera id';
          env.log('flashlight: getArrayElement error ' + e2);
          env.timer(10);
          return;
        }
        cameraId = id;
        ready = true;
        text = 'Ready';
        env.log('flashlight: selected camera ' + id);
        env.timer(10);
      });
    });
  }

  function init(env) {
    if (nativeLight(env)) {
      var st = nativeApi(env).status() || {};
      ready = !!st.available;
      text = ready ? 'Ready' : 'No torch on this device';
      return;
    }
    if (!jniTorch(env)) { ready = false; text = 'No torch on this device'; return; }
    if (initStarted) return;
    initStarted = true;
    text = 'Starting';

    var activity = env.jni.getActivity();
    Android.hasCameraPermission(env, activity, function(ok) {
      if (!ok) {
        text = 'Needs camera permission';
        Android.requestCameraPermission(env, activity, false, function() {
          initStarted = false;
          env.timer(500);
        });
        return;
      }

      env.jni.getService('camera', function(err, handle) {
        if (err || !handle) {
          text = 'Camera unavailable';
          env.log('flashlight: CameraManager error ' + err);
          return;
        }
        cameraManager = handle;
        selectFlashCamera(env);
      });
    });
  }

  // The native backend reports its live state every frame; Android keeps only
  // what this session learned from its own calls.
  function status(env) {
    if (nativeLight(env)) {
      var st = nativeApi(env).status() || {};
      ready = !!st.available;
      text = st.pending ? 'Waiting for permission' : (ready ? 'Ready' : 'No torch on this device');
      return { ready: ready, on: !!st.on, error: st.error || '', pending: !!st.pending,
               text: text, native: true };
    }
    return { ready: ready, on: null, error: null, pending: false, text: text, native: false };
  }

  function set(env, on, cb) {
    cb = cb || function() {};
    if (nativeLight(env)) {
      var st = nativeApi(env).torch(on);
      cb(st.error || null);
      env.timer(500);
      return;
    }
    if (!jniTorch(env)) { cb('no torch'); return; }
    if (!cameraManager || !cameraId) {
      text = initStarted ? 'Starting' : 'Not ready';
      init(env);
      cb('not ready');
      return;
    }
    env.jni.call(cameraManager, 'setTorchMode', '(Ljava/lang/String;Z)V', [cameraId, on], function(err) {
      if (err) {
        text = 'Torch failed';
        env.log('flashlight: setTorchMode(' + cameraId + ', ' + on + ') error ' + err);
        cb(err);
        env.timer(10);
        return;
      }
      text = on ? 'On' : 'Ready';
      cb(null);
      env.timer(10);
    });
  }

  // What the last status()/init() learned, without asking the host again.
  function peek(env) { return { ready: ready, text: text, native: nativeLight(env) }; }

  return { init: init, status: status, peek: peek, set: set };
}

// Screen brightness. Android de-dupes repeated levels (render calls it every
// frame while the screen light is up); iOS forwards every call, as before.
var _appliedBrightness = null;
function brightness(env, level) {
  var api = nativeApi(env);
  if (api) { api.brightness(level); return; }
  if (!env || !env.jni || _appliedBrightness === level) return;
  _appliedBrightness = level;
  var activity = env.jni.getActivity();
  env.jni.call(activity, 'setScreenBrightnessLevel', '(F)V', [level], function(err) {
    if (err) env.log('flashlight: brightness error ' + err);
  });
}

module.exports = { available: available, torch: torch, brightness: brightness };
