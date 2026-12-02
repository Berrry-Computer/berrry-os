// term_bell -- tell the user an agent in a terminal tab is waiting (issue #3).
//
// Spec: service.term_bell (headless). Two sources ring a tab
// (lib/_termbell.js keeps the marks, the tone and the vibrate):
//
//   1. the terminal bell: BEL, or an OSC 9 / OSC 777 desktop notification
//      whose text env.termConsumeNotify(tab) hands over. Android's host emits
//      __bus 'terminal_bell' {tab}; other hosts are polled here through
//      env.termConsumeBell(tab).
//   2. the idle-prompt fallback: an agent tab (cacheShared sessionTabs, or a
//      screen that looks like one: _agents.screenProvider) that printed
//      output and then sat still for _agents.IDLE_PROMPT_MS with an approval
//      line on its bottom rows (_agents.promptLine) rings once per prompt.
//
// tick() also confirms marks that went unviewed (tone) and drops marks whose
// PTY is gone, and returns true when the marks changed so the screen showing
// them repaints.

var AGENTS = require('_agents');
var bell = require('./_termbell.js');

var MAX_TABS = 16;
var BUSY_MS = 1000;   // some PTY alive
var IDLE_MS = 5000;   // none

// Per tab: {sig, changedAt, seenChange, rungFor, provider}. Module state: a
// hot reload re-inits it, which at worst delays one fallback ring.
var _watch = {};
var _lastRing = {};   // tab -> ms of the last ring from any source

function setBeat(env, ms) {
  if (env.cache('_beat') !== ms) {
    env.cache('_beat', ms);
    env.timer(ms);
  }
}

function ringBell(env, tab) {
  var msg = env.termConsumeNotify ? env.termConsumeNotify(tab) : undefined;
  _lastRing[tab] = Date.now();
  bell.ring(env, tab, { msg: msg || '', source: msg ? 'osc' : 'bell', vibrate: true });
  env.log('term_bell: tab ' + tab + (msg ? ' "' + msg + '"' : ' BEL'));
}

function agentTabs(env) {
  var map = env.cacheShared ? env.cacheShared('sessionTabs') : null, out = {};
  if (map && typeof map === 'object') {
    for (var key in map) {
      if (typeof map[key] === 'number') out[map[key]] = String(key).split(':')[0];
    }
  }
  return out;
}

function idlePrompt(env, tab, provider, now) {
  var screen = env.termGetLines ? env.termGetLines(tab) : null;
  if (!screen || !screen.lines) return;
  var text = screen.lines.join('\n');
  var w = _watch[tab];
  if (!w) { _watch[tab] = { sig: text, changedAt: now, seenChange: false, rungFor: 0 }; return; }
  if (w.sig !== text) {
    w.sig = text;
    w.changedAt = now;
    w.seenChange = true;
    return;
  }
  if (!w.seenChange || w.rungFor === w.changedAt || now - w.changedAt < AGENTS.IDLE_PROMPT_MS) return;
  provider = provider || AGENTS.screenProvider(text);
  if (!provider) return;
  var line = AGENTS.promptLine(provider, screen.lines);
  if (!line) return;
  w.rungFor = w.changedAt;
  // The CLI rang itself for this prompt: no second ring.
  if ((_lastRing[tab] || 0) >= w.changedAt - 500) return;
  _lastRing[tab] = now;
  bell.ring(env, tab, { msg: line.length > 80 ? line.substring(0, 77) + '...' : line, source: 'prompt' });
  env.log('term_bell: tab ' + tab + ' idle on prompt (' + provider + ')');
}

module.exports = {
  init: function(env) {
    if (typeof __bus !== 'undefined') {
      __bus.off('terminal_bell');
      __bus.on('terminal_bell', function(ev) {
        var tab = ev && typeof ev.tab === 'number' ? ev.tab : 0;
        try { ringBell(env, tab); } catch (e) { env.log('term_bell: ' + e); }
      });
    }
    env.cache('_beat', null);
    setBeat(env, IDLE_MS);
  },

  tick: function(env) {
    if (!env.termAlive) return false;
    var now = Date.now();
    var before = JSON.stringify(bell.marks(env));
    var agents = agentTabs(env), alive = 0;
    for (var tab = 0; tab < MAX_TABS; tab++) {
      if (!env.termAlive(tab)) {
        delete _watch[tab];
        if (bell.mark(env, tab)) bell.clear(env, tab);
        continue;
      }
      alive++;
      // Hosts without the bus event: the bell flag is still pending here.
      if (env.termConsumeBell && env.termConsumeBell(tab)) ringBell(env, tab);
      try { idlePrompt(env, tab, agents[tab], now); }
      catch (e) { env.log('term_bell idle: ' + e); }
    }
    bell.confirm(env, now);
    setBeat(env, alive ? BUSY_MS : IDLE_MS);
    return JSON.stringify(bell.marks(env)) !== before;
  }
};
