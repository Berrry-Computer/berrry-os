// _askagent.js -- hand what the person is looking at to an agent
// (docs/office.md, "Ask"). ask(env, ref) puts `ref` -- e.g.
// '"vibe/data/office/Q4 plan.md" lines 3-5' -- in front of an agent:
//
//   a live agent tab (claude/codex, from terminal's sessionTabs): the
//     reference is typed into its prompt WITHOUT Enter, and the terminal is
//     brought to that tab; the person finishes the question themselves
//   none: a new session starts with the reference and "wait for my
//     question", in the repo root (the provider's cwd)
//
// Returns 'typed' or 'started'.

var AGENTS = require('_agents');
var HANDOFF = '.agent-handoff.json';

function uuid() {
  var h = '0123456789abcdef', s = '';
  // RFC 4122 v4: version nibble 4, variant 8-b.
  for (var i = 0; i < 36; i++) s += i === 8 || i === 13 || i === 18 || i === 23 ? '-' : i === 14 ? '4' : i === 19 ? '89ab'[Math.floor(Math.random() * 4)] : h[Math.floor(Math.random() * 16)];
  return s;
}

function liveTab(env) {
  var tabs = (env.cacheShared && env.cacheShared('sessionTabs')) || {};
  var keys = Object.keys(tabs).filter(function (k) { return /^(claude|codex):/.test(k) && k.indexOf(':new:') < 0; });
  for (var i = keys.length - 1; i >= 0; i--) {
    var t = tabs[keys[i]];
    if (t != null && env.termAlive && env.termAlive(t)) {
      var c = keys[i].indexOf(':');
      return { provider: keys[i].slice(0, c), sessionId: keys[i].slice(c + 1), tab: t };
    }
  }
  return null;
}

function ask(env, ref) {
  var live = liveTab(env);
  if (live && env.termWrite) {
    env.termWrite(ref + ' ', live.tab);
    // A resume handoff for a live tab only brings that tab to the front.
    env.fs.write(HANDOFF, JSON.stringify({ provider: live.provider, action: 'resume', sessionId: live.sessionId, ts: Date.now() }));
    env.navigate('app.terminal@full()');
    return 'typed';
  }
  var provider = AGENTS.defaultProvider(env);
  env.fs.write(HANDOFF, JSON.stringify({
    provider: provider, action: 'new', sessionId: provider === 'claude' ? uuid() : '',
    prompt: 'I am looking at ' + ref + '. Read it, then wait for my question.',
    cwd: AGENTS.agentCwd(env, provider), ts: Date.now()
  }));
  env.navigate('app.terminal@full()');
  return 'started';
}

module.exports = { ask: ask, liveTab: liveTab };
