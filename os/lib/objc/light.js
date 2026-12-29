// objc/light.js -- env.light over env.objc: a JS port of
// hosts/ios/LightController.m (+ its NativeServices.m glue), same API and
// results, so lib/_light.js could use it in place of env.light.
//
//   var L = require('objc/light').get(env)   null without env.objc
//   L.status()          {available, on, pending, error}
//   L.torch(on)         turn the torch on/off -> status(); first use asks
//                       for the camera (AVCaptureDevice requestAccess, vB)
//   L.brightness(lvl)   0..1 = own the screen brightness, -1 = give it back
//                       -> bool; a non-number -> undefined (native: nil)
//   L.reset()           torch off, brightness back (also on backgrounding)
//
// Torch and AVCaptureDevice calls run on the JS thread; UIScreen and
// UIApplication go through main(). Ownership (did we turn the torch on, the
// brightness to restore) lives in env.cacheShared, so it survives a hot
// reload like the native object does. Like the native service, the light
// resets at the end of a frame in which nobody called status/torch/
// brightness after a frame that did (the kernel's frameService, lib/
// _runtime.js), so leaving the screen turns it off. README.md lists what is
// not covered.

var Objc = require('_objc');
var C = require('./_common.js');

var TORCH_OFF = 0;                      // AVCaptureTorchModeOff
var AUTH_NOT_DETERMINED = 0, AUTH_AUTHORIZED = 3;
var APP_ACTIVE = 0;                     // UIApplicationStateActive
var FLT_MAX = 3.4028234663852886e38;    // AVCaptureMaxAvailableTorchLevel in the headers
var OWN = '_objcLightOwn';

function create(env) {
  if (!Objc.available(env)) return null;
  var O = env.objc;
  var AV_MEDIA_VIDEO = Objc.constant(env, 'AVMediaTypeVideo', 'vide');
  var MAX_LEVEL = Objc.constantNumber(env, 'AVCaptureMaxAvailableTorchLevel', 'f', FLT_MAX);
  var Device = O.cls('AVCaptureDevice');
  var device = Device ? Device.call('defaultDeviceWithMediaType:', AV_MEDIA_VIDEO) : null;
  var screen = O.cls('UIScreen').main('mainScreen');
  var app = O.cls('UIApplication').main('sharedApplication');
  var pending = false, generation = 0, error = '';

  function own(patch) {
    var o = env.cacheShared(OWN) || { torch: false, brightness: false, previous: 0 };
    if (patch) { for (var k in patch) o[k] = patch[k]; env.cacheShared(OWN, o); }
    return o;
  }
  function active() { return app.main('applicationState') === APP_ACTIVE; }

  function status() {
    return { available: !!(device && device.call('hasTorch')), on: !!(device && device.call('isTorchActive')),
             pending: pending, error: error };
  }

  function applyTorch(on) {
    var err = [];
    if (!device.call('lockForConfiguration:', err)) { error = Objc.errorText(err[0]) || 'Torch unavailable'; return; }
    if (on) {
      err = [];
      var ok;
      // AVCaptureMaxAvailableTorchLevel (FLT_MAX); 1.0 if this device refuses it.
      try { ok = device.call('setTorchModeOnWithLevel:error:', MAX_LEVEL, err); }
      catch (e) { err = []; ok = device.call('setTorchModeOnWithLevel:error:', 1.0, err); }
      if (!ok) error = Objc.errorText(err[0]) || 'Torch unavailable';
      else own({ torch: true });
    } else {
      device.call('setTorchMode:', TORCH_OFF);
      own({ torch: false });
    }
    device.call('unlockForConfiguration');
  }

  function torch(on) {
    error = '';
    if (!on) {
      generation++; pending = false;
      if (own().torch && device) applyTorch(false);
      return status();
    }
    if (!device || !device.call('hasTorch')) { error = 'No torch on this device'; return status(); }
    if (!active()) { error = 'Open the app to use the torch'; return status(); }
    var auth = Device.call('authorizationStatusForMediaType:', AV_MEDIA_VIDEO);
    if (auth === AUTH_NOT_DETERMINED) {
      if (!pending) {
        pending = true;
        var gen = ++generation;
        Device.call('requestAccessForMediaType:completionHandler:', AV_MEDIA_VIDEO, O.block('vB', function (granted) {
          if (gen !== generation) return;
          pending = false;
          if (granted) torch(true);
          else error = 'Camera permission denied';
        }));
      }
    } else if (auth === AUTH_AUTHORIZED) {
      if (device.call('isTorchAvailable')) applyTorch(true);
      else error = 'Torch temporarily unavailable';
    } else error = 'Camera permission denied';
    return status();
  }

  function brightness(level) {
    if (typeof level !== 'number') return undefined;
    if (level === -1) {
      var o = own();
      if (o.brightness) screen.main('setBrightness:', o.previous);
      own({ brightness: false });
      return true;
    }
    if (!isFinite(level) || level < 0 || level > 1 || !active()) return false;
    if (!own().brightness) own({ brightness: true, previous: screen.main('brightness') });
    screen.main('setBrightness:', level);
    return true;
  }

  function reset() { torch(false); brightness(-1); }

  C.observe(env, '_objcLightObs', Objc.constant(env, 'UIApplicationDidEnterBackgroundNotification',
                                                'UIApplicationDidEnterBackgroundNotification'), null, reset);
  var touch = C.frameService('objc.light', reset);
  return {
    status: function () { touch(); return status(); },
    torch: function (on) { touch(); return torch(!!on); },
    brightness: function (level) { touch(); return brightness(level); },
    reset: reset
  };
}

var inst = null;
function get(env) { return inst || (inst = create(env)); }

module.exports = { available: Objc.available, create: create, get: get };
