// claude_bridge — file-trigger dispatcher for the `vibe-data` CLI.
//
// Subscribes to the global 'claude_query' event (emitted by check_claude_query
// in app/jni/host_android.c when
// /sdcard/berry-os/vibe/claude-query.json appears). Routes the request to
// a provider under data/providers/ and writes the result to claude-reply.json.
//
// Query JSON (caller writes):
//   { reqId, provider, method, args? }
// Reply JSON (we write to /sdcard/berry-os/vibe/claude-reply.json):
//   { reqId, ok, data, error, ts }
// A host that cannot write there names its own reply path in q._reply
// (iOS: Runtime.m bridge_poll reads Documents/data/claude-query.json and
// sets _reply to 'claude-reply.json', i.e. Documents/data/claude-reply.json).
// A query that came over the network (engine/bridge_net.c, vibe-data --host)
// carries q._net instead and is answered on its connection.
//
// Add a new provider by dropping it under data/providers/<name>/index.js
// and adding a line below. Providers are require()'d lazily.

var REPLY_PATH = VIBE_ROOT + '/claude-reply.json';

// Provider modules are registered by the C widget scanner under their
// bare directory name (data/providers/<name>/index.js -> spec "<name>").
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
  calls:    'calls'
};

// No local cache — require() at the bridge level already memoizes, and
// when a provider file hot-reloads its module cache entry is dropped so
// the next require() picks up the new exports. A local cache here would
// shadow that and hand back stale exports until this service itself
// reloaded.
function load(name, env) {
  var path = providers[name];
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

// to: a q._reply path (file transport), or {net: id} for a query that came
// over the network (q._net, engine/bridge_net.c): the reply goes back on
// that connection instead of into a file.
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

  var p = load(q.provider, env);
  if (!p) {
    reply(env, reqId, null, 'unknown provider: ' + q.provider, to);
    return;
  }
  if (typeof p[q.method] !== 'function') {
    reply(env, reqId, null,
      'unknown method: ' + q.provider + '.' + q.method, to);
    return;
  }

  env.log('claude_bridge: ' + q.provider + '.' + q.method + ' reqId=' + reqId);
  try {
    Promise.resolve(p[q.method](env, q.args || {}))
      .then(function(data) { reply(env, reqId, data, null, to); },
            function(err)  { reply(env, reqId, null, String(err), to); });
  } catch (e) {
    reply(env, reqId, null, 'throw: ' + e, to);
  }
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
    __bus.off('terminal_bell');
    __bus.on('claude_query', function(q) { handle(env, q); });
    __bus.on('terminal_bell', function() {
      var v = load('vibrate', env);
      if (v && typeof v.pulse === 'function') {
        try { v.pulse(env, { ms: 200 }); }
        catch (e) { env.log('terminal_bell vibrate failed: ' + e); }
      }
    });
    env.log('claude_bridge: subscribed to claude_query, terminal_bell');
  },

  // No render in headless mode — but if someone navigates here, show status.
  render: function(ctx, env) {
    ctx.clear('#ffffff');
    ctx.setColor('#000000');
    ctx.setFont(20);
    ctx.fillText('claude_bridge', 20, 40);
    ctx.setFont(16);
    ctx.fillText('listens: ' + VIBE_ROOT + '/claude-query.json', 20, 80);
    ctx.fillText('writes:  ' + REPLY_PATH, 20, 104);
    ctx.fillText('providers: ' + Object.keys(providers).join(', '), 20, 140);
  }
};
