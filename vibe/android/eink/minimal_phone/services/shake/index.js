// shake -- shake the phone to edit the app on screen.
//
// Spec: service.shake (headless). Holds an accelerometer listener
// (lib/_shake.js); on a shake it reads the nav top from the engine's route
// session, maps it to its source directory and hands off to an agent in the
// terminal, the same way app.claude starts a session. docs/shake-to-edit.md.

var Shake = require('./_shake.js');
var AGENTS = require('./_agents.js');

var AGENT_HANDOFF = '.agent-handoff.json';
var SKIP = /^app\.(terminal|claude|agent|modal_host)@/;

function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
    var r = Math.random() * 16 | 0;
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

// Newest *.routes.json under state/ is the live stack (the root spec comes
// from vibe/boot, so don't hardcode the launcher).
function navTop(env) {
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
    return r && r.active && r.active.spec || null;
  } catch (e) { return null; }
}

function onShake(env) {
  var spec = navTop(env);
  if (!spec) { env.log('shake: no nav top'); return; }
  if (SKIP.test(spec)) { env.log('shake: ignored on ' + spec); return; }
  var dir = Shake.sourceDir(env, spec);
  if (!dir) { env.log('shake: no source dir for ' + spec); return; }

  var provider = AGENTS.defaultProvider(env);
  var rel = dir.replace(VIBE_ROOT + '/', 'vibe/');
  env.fs.write(AGENT_HANDOFF, JSON.stringify({
    provider: provider,
    action: 'new',
    sessionId: provider === 'claude' ? uuid() : '',
    prompt: 'Edit the Berrry app ' + spec + ' (source: ' + rel + '/). ' +
            'Read it, then ask me what to change.',
    cwd: AGENTS.agentCwd(env, provider),
    ts: Date.now()
  }));
  env.log('shake: edit ' + spec + ' -> ' + rel);
  env.navigate('app.terminal@full()');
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
