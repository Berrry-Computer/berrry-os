// app.agentlink@full -- where taps from outside the app land: the Home Screen
// widgets, Spotlight results and the "Ask Berrry" shortcut (iOS). Never shown:
// init acts, pops this screen and opens the target.
//
//   berrry://app.agentlink@full?provider=claude&id=<session>   resume it
//   berrry://app.agentlink@full?search=1                        session search
//   berrry://app.agentlink@full?ask=1                           new session with
//       the prompt the shortcut saved in data/widgets/ask.json (under 2 min old)
//
// A link can never carry a prompt (any web page can fire one): `ask` only
// picks up what the user typed into the shortcut. Nothing is written to
// env.state, so these one-off instances leave no state files.
var AGENTS = require('_agents');

var PROVIDERS = { claude: 1, codex: 1, fx: 1 };
var ASK_MAX_AGE_MS = 2 * 60 * 1000;

function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
    var r = Math.random() * 16 | 0;
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

function takeAsk(env) {
  var raw = env.fs.read('widgets/ask.json');
  if (raw == null) return null;
  env.fs.unlink('widgets/ask.json');
  try {
    var ask = JSON.parse(raw);
    if (!ask || typeof ask.prompt !== 'string' || !ask.prompt.trim()) return null;
    if (!(Date.now() - (ask.at || 0) < ASK_MAX_AGE_MS)) return null;
    return ask;
  } catch (_) { return null; }
}

function start(env, provider, sessionId, prompt) {
  provider = PROVIDERS[provider] ? provider : AGENTS.defaultProvider(env);
  var id = sessionId || (provider === 'claude' ? uuid() : '');
  AGENTS.handoff(env, {
    provider: provider,
    action: sessionId ? 'resume' : 'new',
    sessionId: id,
    prompt: prompt || '',
    cwd: AGENTS.agentCwd(env, provider)
  });
  return 'app.terminal@full()';
}

module.exports = {
  init: function(env) {
    var p = env.params || {};
    var target = 'app.claude@full()';
    if (p.id && /^[A-Za-z0-9_.:-]{1,80}$/.test(p.id)) {
      target = start(env, p.provider, p.id, '');
    } else if (p.ask === '1') {
      var ask = takeAsk(env);
      if (ask) target = start(env, ask.provider, '', ask.prompt);
    } else if (p.search === '1') {
      env.cacheShared('_agentSearchFocus', Date.now());
    }
    env.back();
    env.navigate(target);
  },
  render: function(ctx, env) { ctx.clear(THEME.bg); }
};
