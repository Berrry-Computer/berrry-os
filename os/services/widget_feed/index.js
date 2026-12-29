// widget_feed -- snapshots for what shows Berrry outside the app (iOS):
// the Home Screen widgets (widgets/home/sessions@large) and Spotlight
// (hosts/ios/SpotlightSessions.m) read data/widgets/sessions.json; the
// recent-apps widget reads data/widgets/recent.json, which the launcher
// writes when its recents change.
//
// sessions.json: {at, sessions: [{provider, id, title, mtime, live}]}, newest
// first, at most 24. Rewritten only when something in it changed.
var CLAUDE = require('apps/system/claude@full/index.js');

var EVERY_MS = 30000;
var MAX = 24;
var _last = null;

function liveKeys(env) {
  var map = env.cacheShared('sessionTabs'), live = {};
  if (!map || typeof map !== 'object') return live;
  for (var key in map) if (typeof map[key] === 'number' && env.termAlive && env.termAlive(map[key])) live[key] = true;
  return live;
}

function publish(env) {
  var list;
  try { list = CLAUDE._sessions.call(CLAUDE, env); } catch (e) { env.log('widget_feed: ' + e); return; }
  var live = liveKeys(env), out = [];
  for (var i = 0; i < list.length && out.length < MAX; i++) {
    var it = list[i];
    if (!it || !it.id || it.provider === 'antigravity') continue;
    out.push({ provider: it.provider, id: String(it.id), title: String(it.title || '').slice(0, 120),
               mtime: it.mtime || 0, live: !!live[it.provider + ':' + it.id] });
  }
  var body = JSON.stringify(out);
  if (body === _last) return;
  _last = body;
  env.fs.write('widgets/sessions.json', JSON.stringify({ at: Date.now(), sessions: out }));
}

module.exports = {
  init: function(env) {
    // iOS only for now: the widgets and Spotlight are iOS.
    if (!(env.capabilities && env.capabilities.ios)) return;
    publish(env);
    env.timer(EVERY_MS);
  },
  tick: function(env) {
    if (env.capabilities && env.capabilities.ios) publish(env);
    return false;
  }
};
