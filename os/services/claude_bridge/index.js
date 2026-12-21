// claude_bridge — the dispatcher behind the control protocol and `vibe-data`.
//
// Two ways in, one set of providers (providers/<name>/index.js):
//
//  1. BCP, the Berrry Control Protocol (engine/bcp.c, docs/control-protocol.md):
//     __bus 'bcp_request' {conn, id, method, params, peer}. method is
//     "<provider>.<method>" (location.get, contacts.list, ...) or a built-in
//     below; the answer goes back on the same connection through
//     __bcpSend(conn, json, done) as {id, result} or {id, error:{code, message}}.
//     subscribe forwards __bus events to the connection as {event, data}.
//
//  2. The old query envelope { reqId, provider, method, args? } ->
//     { reqId, ok, data, error, ts }, __bus 'claude_query', from
//       - claude-query.json on /sdcard (host_android.c; kept for one release
//         behind berrry_legacy_triggers()), answered in claude-reply.json;
//       - Documents/data/claude-query.json on iOS (Runtime.m sets q._reply);
//       - HTTP POST /query (engine/bridge_net.c, q._net), answered on its
//         connection.
//
// Add a new provider by dropping it under providers/<name>/index.js
// and adding a line below. Providers are require()'d lazily.

var AGENTS = require('_agents');

var REPLY_PATH = VIBE_ROOT + '/claude-reply.json';

// Provider modules are registered by the C widget scanner under their
// bare directory name (providers/<name>/index.js -> spec "<name>").
// require() doesn't resolve "../" paths, so use the bare spec.
var providers = {
  location: 'location',
  contacts: 'contacts',
  calendar: 'calendar',
  sms:      'sms',
  calllog:  'calllog',
  fs:       'fs',
  system:   'system',
  updater:  'updater',
  vibrate:  'vibrate',
  audio:    'audio',
  venues:   'venues',
  clipboard: 'clipboard',
  food:     'food',
  jobs:     'jobs',
  wine:     'wine',
  office:   'office',
  calls:    'calls',
  forth:    'forth'
};

// Methods the bridge answers itself (a host may answer more before it gets
// here: Android's testbed.render, engine/bcp.c's auth).
var BUILTINS = ['hello', 'subscribe', 'unsubscribe', 'bridge.info', 'terminal.dump',
                'terminal.handoff', 'terminal.open', 'terminal.list', 'terminal.bind', 'terminal.close'];

// No local cache — require() at the bridge level already memoizes, and
// when a provider file hot-reloads its module cache entry is dropped so
// the next require() picks up the new exports. A local cache here would
// shadow that and hand back stale exports until this service itself
// reloaded.
function load(name, env) {
  var path = Object.prototype.hasOwnProperty.call(providers, name) ? providers[name] : null;
  if (!path) return null;
  try {
    return require(path);
  } catch (e) {
    env.log('claude_bridge: require ' + name + ' failed: ' + e);
    return null;
  }
}

// Bytes in a reply (a provider returning a Uint8Array, e.g. wine shot
// --inline) travel as {$bytes: <base64>, length}; vibe-data --pull writes them
// to disk. __bridgeBase64 is the engine's (engine/bridge_net.c); the loop is
// the fallback for a context that has not seen a network query yet.
var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function base64(u8) {
  if (typeof __bridgeBase64 === 'function') return __bridgeBase64(u8);
  var out = [], i = 0, n = u8.length;
  for (; i + 2 < n; i += 3) {
    var v = (u8[i] << 16) | (u8[i + 1] << 8) | u8[i + 2];
    out.push(B64[v >> 18] + B64[(v >> 12) & 63] + B64[(v >> 6) & 63] + B64[v & 63]);
  }
  if (i < n) {
    var w = (u8[i] << 16) | (i + 1 < n ? u8[i + 1] << 8 : 0);
    out.push(B64[w >> 18] + B64[(w >> 12) & 63] + (i + 1 < n ? B64[(w >> 6) & 63] : '=') + '=');
  }
  return out.join('');
}
function bytesOut(k, v) {
  return v instanceof Uint8Array ? { $bytes: base64(v), length: v.length } : v;
}

// Run provider.method(env, args); done(errorCode, message, data).
function callProvider(env, provider, method, args, done) {
  var p = load(provider, env);
  if (!p) return done('unknown_method', 'unknown provider: ' + provider);
  if (typeof p[method] !== 'function' || !Object.prototype.hasOwnProperty.call(p, method))
    return done('unknown_method', 'unknown method: ' + provider + '.' + method);
  env.log('claude_bridge: ' + provider + '.' + method);
  try {
    Promise.resolve(p[method](env, args || {}))
      .then(function(data) { done(null, null, data); },
            function(err)  { done('failed', String(err && err.message || err)); });
  } catch (e) {
    done('failed', 'throw: ' + e);
  }
}

// ---- the old envelope (claude-query.json, iOS file, HTTP POST /query) ------

// to: a q._reply path (iOS file transport), or {net: id} for a query that
// came over HTTP (q._net, engine/bridge_net.c): the reply goes back on that
// connection instead of into a file.
function reply(env, reqId, data, error, to) {
  var payload = {
    reqId: reqId || null,
    ok: !error,
    data: data === undefined ? null : data,
    error: error || null,
    ts: Date.now()
  };
  var json = JSON.stringify(payload, bytesOut);
  if (to && typeof to === 'object') {
    if (typeof __bridgeReply === 'function') __bridgeReply(to.net, json);
    return;
  }
  env.fs.write(to || REPLY_PATH, json);
}

function handle(env, q) {
  if (!q || typeof q !== 'object' || Array.isArray(q)) {
    reply(env, null, null, 'bad query: not an object');
    return;
  }
  var reqId = q.reqId || ('r' + Date.now());
  var to = q._net != null ? { net: q._net } :
    typeof q._reply === 'string' ? q._reply : null;

  if (!q.provider || !q.method) {
    reply(env, reqId, null, 'missing provider or method', to);
    return;
  }
  // The network token, for the iOS Documents query only: a paired Mac is the
  // only other writer there. Never for /sdcard (any app can write it).
  if (q.provider === 'bridge' && q.method === 'info') {
    if (typeof q._reply !== 'string') return reply(env, reqId, null, 'bridge.info needs the control socket', to);
    return reply(env, reqId, typeof __bridgeInfo === 'function' ? __bridgeInfo() : null, null, to);
  }
  callProvider(env, String(q.provider), String(q.method), q.args, function(code, msg, data) {
    reply(env, reqId, code ? null : data, code ? msg : null, to);
  });
}

// ---- BCP --------------------------------------------------------------------

// subs[event][conn] = true; one forwarding handler per event name.
var subs = {};
var forwarding = {};

function bcpSend(conn, obj, done) {
  if (typeof __bcpSend !== 'function') return false;
  var json;
  try { json = JSON.stringify(obj, bytesOut); }
  catch (e) { json = JSON.stringify({ id: obj.id === undefined ? null : obj.id,
                                       error: { code: 'internal', message: 'result is not JSON: ' + e } }); }
  return __bcpSend(conn, json, !!done);
}

function forward(evt) {
  if (forwarding[evt]) return;
  forwarding[evt] = true;
  __bus.on(evt, function(data) {
    var conns = subs[evt];
    if (!conns) return;
    for (var c in conns) {
      if (!bcpSend(Number(c), { event: evt, data: data === undefined ? null : data }, false)) delete conns[c];
    }
  });
}

var EVENT_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;
var HANDOFF_PROVIDERS = { claude: 1, codex: 1, antigravity: 1, grok: 1, fx: 1, shell: 1 };
var SESSION_ID = /^[A-Za-z0-9._:-]{0,128}$/;

function terminalDump(env, params) {
  if (typeof env.termGetLines !== 'function') throw new Error('no terminal on this host');
  var want = [];
  if (params.tab != null) want.push(Number(params.tab));
  else for (var w = 0; w < TERM_TABS; w++) want.push(w);
  var tabs = [];
  for (var i = 0; i < want.length; i++) {
    var t = want[i];
    var alive = typeof env.termAlive === 'function' ? !!env.termAlive(t) : true;
    if (!alive && params.tab == null) continue;
    var screen = null;
    try { screen = env.termGetLines(t); } catch (e) { screen = null; }
    var lines = screen && screen.lines ? screen.lines.map(function(l) { return String(l).replace(/\s+$/, ''); }) : [];
    tabs.push({ tab: t, alive: alive, lines: lines });
  }
  return { tabs: tabs };
}

// Terminal tabs are PTY slots 0..MAX_TERMINALS-1 (engine/engine.h); app.terminal
// shows the live ones, so a tab whose PTY is gone is no longer listed there.
var TERM_TABS = 16;

function failWith(code, msg) {
  var e = new Error(msg);
  e.code = code;
  return e;
}

function tabParam(params) {
  var t = params.tab;
  if (typeof t !== 'number' || t !== Math.floor(t) || t < 0 || t >= TERM_TABS)
    throw failWith('invalid_params', 'tab: an integer 0..' + (TERM_TABS - 1));
  return t;
}

// terminal.list -> [{tab, alive, provider?, sessionId?}], the live tabs; an
// agent tab carries the session app.terminal bound it to (sessionTabs).
function terminalList(env) {
  if (typeof env.termAlive !== 'function') throw failWith('unavailable', 'no terminal on this host');
  var out = [];
  for (var t = 0; t < TERM_TABS; t++) {
    if (!env.termAlive(t)) continue;
    var row = { tab: t, alive: true };
    var ss = AGENTS.tabSessions(env, t);
    if (ss.length) { row.provider = ss[0].provider; row.sessionId = ss[0].sessionId; }
    out.push(row);
  }
  return out;
}

// terminal.close {tab}: what the terminal's Close tab does (kill the PTY,
// forget its agent session); app.terminal drops the dead tab from its list.
// With no live tab left, the terminal starts a fresh shell when it next shows.
function terminalClose(env, params) {
  if (typeof env.termKill !== 'function') throw failWith('unavailable', 'no terminal on this host');
  var tab = tabParam(params);
  if (!env.termAlive(tab)) throw failWith('not_found', 'no live terminal tab ' + tab);
  env.termKill(tab);
  AGENTS.forgetTab(env, tab);
  return { closed: true, tab: tab };
}

function terminalHandoff(env, params) {
  var provider = params.provider || 'claude';
  if (!HANDOFF_PROVIDERS[provider]) throw new Error('provider must be claude, codex, antigravity, grok, fx or shell');
  var action = params.action || 'resume';
  if (action !== 'resume' && action !== 'new') throw new Error('action must be resume or new');
  var sessionId = params.sessionId == null ? '' : String(params.sessionId);
  if (!SESSION_ID.test(sessionId)) throw new Error('bad sessionId');
  if (provider === 'shell' && typeof params.command !== 'string') throw new Error('shell needs command');
  // Only an agent this host can start (iOS has no agy, bare metal only Claude).
  if (provider !== 'shell' && AGENTS.launchable(env).indexOf(provider) < 0)
    throw failWith('unavailable', provider + ' is not available on this host');
  var h = AGENTS.handoff(env, {
    provider: provider, action: action, sessionId: sessionId,
    prompt: params.prompt == null ? '' : String(params.prompt),
    cwd: params.cwd == null ? (AGENTS.agentCwd(env, provider) || '') : String(params.cwd),
    command: typeof params.command === 'string' ? params.command : ''
  });
  if (params.open !== false) env.navigate('app.terminal@full()');
  return { queued: true, provider: h.provider, action: h.action, sessionId: h.sessionId, ts: h.ts };
}

function bcp(env, r) {
  var conn = r.conn, id = r.id === undefined ? null : r.id;
  var p = r.params && typeof r.params === 'object' ? r.params : {};
  function ok(v) { bcpSend(conn, { id: id, result: v === undefined ? null : v }, true); }
  function fail(code, msg) { bcpSend(conn, { id: id, error: { code: code, message: String(msg) } }, true); }
  var m = String(r.method || '');
  try {
    switch (m) {
      case 'hello':
        // hostMethods: what engine/bcp.c answers in C for this peer
        // (terminal.run, when Dev mode and the transport allow it).
        // build: {native, js, mode, platform} from engine/boot.c.
        return ok({ protocol: 1, server: 'berrry', build: r.build || null,
                    methods: BUILTINS.concat(['auth'], Array.isArray(r.hostMethods) ? r.hostMethods : []),
                    providers: Object.keys(providers), peer: r.peer || null,
                    legacyFiles: typeof __bcpLegacyFiles === 'function' ? __bcpLegacyFiles() : null });
      case 'subscribe':
      case 'unsubscribe': {
        var evs = Array.isArray(p.events) ? p.events : (typeof p.event === 'string' ? [p.event] : null);
        if (!evs || !evs.length) return fail('invalid_params', 'events: [names]');
        for (var i = 0; i < evs.length; i++) {
          var e = String(evs[i]);
          if (!EVENT_NAME.test(e) || e === 'bcp_request' || e === 'claude_query')
            return fail('invalid_params', 'bad event name: ' + e);
        }
        for (var j = 0; j < evs.length; j++) {
          var name = String(evs[j]);
          if (m === 'subscribe') {
            (subs[name] = subs[name] || {})[conn] = true;
            forward(name);
          } else if (subs[name]) {
            delete subs[name][conn];
          }
        }
        var mine = Object.keys(subs).filter(function(k) { return subs[k][conn]; });
        return ok({ events: mine });
      }
      case 'bridge.info':
        // Every BCP peer here is vouched for (kernel uid or the token).
        return ok(typeof __bridgeInfo === 'function' ? __bridgeInfo() : null);
      case 'terminal.dump':
        return ok(terminalDump(env, p));
      case 'terminal.handoff':
        return ok(terminalHandoff(env, p));
      case 'terminal.open':
        env.navigate('app.terminal@full()');
        return ok({ opened: true });
      case 'terminal.list':
        return ok(terminalList(env));
      case 'terminal.bind': {
        var tab = tabParam(p);
        if (!env.termAlive(tab)) throw failWith('not_found', 'no live terminal tab ' + tab);
        if (!HANDOFF_PROVIDERS[p.provider] || p.provider === 'shell' ||
            typeof p.sessionId !== 'string' || !p.sessionId || !SESSION_ID.test(p.sessionId))
          throw failWith('invalid_params', 'provider and nonempty sessionId required');
        AGENTS.bindTab(env, tab, p.provider, p.sessionId);
        return ok({ tab: tab, provider: p.provider, sessionId: p.sessionId });
      }
      case 'terminal.close':
        return ok(terminalClose(env, p));
    }
  } catch (e) {
    return fail(e && e.code || 'failed', e && e.message || e);
  }
  var dot = m.indexOf('.');
  if (dot <= 0 || dot === m.length - 1) return fail('unknown_method', 'unknown method: ' + m);
  callProvider(env, m.slice(0, dot), m.slice(dot + 1), p, function(code, msg, data) {
    if (code) fail(code, msg); else ok(data);
  });
}

module.exports = {
  init: function(env) {
    if (typeof __bus === 'undefined') {
      env.log('claude_bridge: __bus missing — stdlib not loaded?');
      return;
    }
    // Drop any stale subscription from a previous load so hot-reload
    // doesn't accumulate dead closures that re-run old code.
    __bus.off('claude_query');
    __bus.off('bcp_request');
    __bus.on('claude_query', function(q) { handle(env, q); });
    __bus.on('bcp_request', function(r) { bcp(env, r); });
    // terminal_bell (vibrate, tone, tab marks) is service.term_bell's.
    // A reload starts with no BCP subscriptions; forwarders re-register on
    // the next subscribe.
    subs = {};
    forwarding = {};
    env.log('claude_bridge: subscribed to bcp_request, claude_query');
  },

  // No render in headless mode — but if someone navigates here, show status.
  render: function(ctx, env) {
    ctx.clear('#ffffff');
    ctx.setColor('#000000');
    ctx.setFont(20);
    ctx.fillText('claude_bridge', 20, 40);
    ctx.setFont(16);
    ctx.fillText('control protocol: docs/control-protocol.md', 20, 80);
    ctx.fillText('providers: ' + Object.keys(providers).join(', '), 20, 116);
  }
};
