// objc/haptics.js -- env.haptics over env.objc: a JS port of
// hosts/ios/HapticController.m (+ its NativeServices.m glue), same API and
// results, so lib/_android.js vibrate/vibratePattern could use it in place
// of env.haptics.
//
//   var H = require('objc/haptics').get(env)   null without env.objc
//   H.supported()        the hardware plays Core Haptics patterns
//   H.play(timings)      [wait, vibrate, wait, vibrate, ...] ms, up to 64
//                        entries and 10 s -> bool (started)
//   H.stop()             stop now (also on backgrounding)
//
// The engine runs on the JS thread (Core Haptics is not UIKit); only the
// app-state check goes to main. stoppedHandler (vq) and resetHandler (v) are
// bridge blocks, so an engine the system stops ends this session the same way.

var Objc = require('_objc');
var C = require('./_common.js');

var APP_ACTIVE = 0;                     // UIApplicationStateActive

function create(env) {
  if (!Objc.available(env)) return null;
  var O = env.objc;
  // Exported constants; the values in the SDK headers if a symbol is missing.
  var INTENSITY = Objc.constant(env, 'CHHapticEventParameterIDHapticIntensity', 'HapticIntensity');
  var CONTINUOUS = Objc.constant(env, 'CHHapticEventTypeHapticContinuous', 'HapticContinuous');
  var IMMEDIATE = Objc.constantNumber(env, 'CHHapticTimeImmediate', 'd', 0);
  var Engine = O.cls('CHHapticEngine');
  var app = O.cls('UIApplication').main('sharedApplication');
  var engine = null, player = null, generation = 0;

  function supported() {
    return !!(Engine && Engine.call('capabilitiesForHardware').call('supportsHaptics'));
  }

  // patternForTimings: the same validation, then one continuous event per
  // non-zero odd entry. null when invalid.
  function pattern(timings) {
    if (!Array.isArray(timings) || !timings.length || timings.length > 64) return null;
    var events = [], elapsed = 0;
    for (var i = 0; i < timings.length; i++) {
      if (typeof timings[i] !== 'number') return null;
      var duration = timings[i] / 1000;
      if (!isFinite(duration) || duration < 0 || elapsed + duration > 10) return null;
      if ((i % 2) && duration > 0) {
        var p = O.cls('CHHapticEventParameter').call('alloc').call('initWithParameterID:value:', INTENSITY, 1);
        events.push(O.cls('CHHapticEvent').call('alloc')
          .call('initWithEventType:parameters:relativeTime:duration:', CONTINUOUS, [p], elapsed, duration));
      }
      elapsed += duration;
    }
    if (!events.length) return null;
    return O.cls('CHHapticPattern').call('alloc').call('initWithEvents:parameters:error:', events, [], []);
  }

  function stop() {
    generation++;
    var e = engine, p = player;
    engine = null; player = null;
    if (e) { e.call('setStoppedHandler:', null); e.call('setResetHandler:', null); }
    if (p) p.call('stopAtTime:error:', IMMEDIATE, null);
    if (e) e.call('stopWithCompletionHandler:', null);
  }

  function play(timings) {
    var pat = pattern(timings);
    if (!pat || !supported() || app.main('applicationState') !== APP_ACTIVE) return false;
    stop();
    // A private session leaves the music/recorder session category alone.
    engine = Engine.call('alloc').call('initWithAudioSession:error:', null, []);
    if (!engine) return false;
    engine.call('setPlaysHapticsOnly:', true);
    engine.call('setAutoShutdownEnabled:', true);
    var gen = generation;
    function invalidated() { if (gen === generation) stop(); }
    engine.call('setStoppedHandler:', O.block('vq', invalidated));
    engine.call('setResetHandler:', O.block('v', invalidated));
    if (!engine.call('startAndReturnError:', [])) { stop(); return false; }
    player = engine.call('createPlayerWithPattern:error:', pat, []);
    if (!player || !player.call('startAtTime:error:', IMMEDIATE, [])) { stop(); return false; }
    return true;
  }

  C.observe(env, '_objcHapticsObs', Objc.constant(env, 'UIApplicationDidEnterBackgroundNotification',
                                                  'UIApplicationDidEnterBackgroundNotification'), null, stop);
  return { supported: supported, play: play, stop: function () { stop(); } };
}

var inst = null;
function get(env) { return inst || (inst = create(env)); }

module.exports = { available: Objc.available, create: create, get: get };
