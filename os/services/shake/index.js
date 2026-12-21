// shake -- shake the phone to edit the app on screen.
//
// Spec: service.shake (headless). Holds an accelerometer listener
// (lib/_shake.js); on a shake it reads the nav top from the engine's route
// session, maps it to its source directory and opens app.shakeedit, which
// asks before handing off to an agent in the terminal. docs/shake-to-edit.md.

var Shake = require('./_shake.js');
var SKIP = /^app\.(claude|agent|modal_host|shakeedit)@/;

// Newest *.routes.json under state/ is the live stack (the root spec comes
// from vibe/boot, so don't hardcode the launcher).
function navSession(env) {
  var dir = VIBE_ROOT + '/state';
  var ents = env.fs.readDirStat(dir) || [];
  var best = null;
  for (var i = 0; i < ents.length; i++) {
    var e = ents[i];
    if (!e.isDir && /\.routes\.json$/.test(e.name) && (!best || e.mtime > best.mtime)) best = e;
  }
  if (!best) return null;
  try {
    var r = JSON.parse(env.fs.readAbs(dir + '/' + best.name));
    return r && r.active && r.active.spec ? { active: r.active, stack: r.stack || [] } : null;
  } catch (e) { return null; }
}

function onShake(env) {
  var navigation = navSession(env);
  if (!navigation) { env.log('shake: no nav top'); return; }
  var route = navigation.active;
  var spec = route.spec;
  if (SKIP.test(spec)) { env.log('shake: ignored on ' + spec); return; }
  var dir = Shake.sourceDir(env, spec);
  if (!dir) { env.log('shake: no source dir for ' + spec); return; }

  var rel = dir.replace(VIBE_ROOT + '/', 'vibe/');
  env.log('shake: confirm ' + spec + ' -> ' + rel);
  // Capture the live framebuffer before navigating so app.shakeedit gets the
  // actual screen state instead of re-running init() via embedded render.
  if (env.cacheShared) {
    var snap = env.captureScreen ? env.captureScreen() : null;
    env.cacheShared('_shakeSnapshot', snap ? { spec: spec, img: snap } : null);
  }
  // Ask first: a stray shake must not start a session (app.shakeedit).
  env.navigate('app.shakeedit@full()', {
    spec: spec, dir: rel, sourceParams: route.params || {},
    sourceNavigation: navigation
  });
}

var _s = null;

module.exports = {
  name: 'service.shake',

  init(env) {
    if (!Shake.available(env)) return;
    _s = Shake.start(env, function() { onShake(env); });
  },

  destroy(env) {
    Shake.stop(env, _s);
    _s = null;
  }
};
