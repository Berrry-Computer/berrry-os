// _notif.js -- other apps' notifications, for Berrry's own shade.
// Layer-4 platform lib (docs/architecture.md). Android backs it with
// com.vibe.os.VibeNotificationListenerService (bound once the user enables
// Berrry under Settings > Notification access); other hosts, and an APK older
// than that service, report unavailable. Docs: docs/notification-access.md.
//
// service.notif owns the Java listener and keeps the snapshot below current;
// everyone else reads it (no JNI per frame):
//
//   cacheShared('notif') = {rev, available, granted, connected, items:[notif]}
//   cacheShared('notif_rev') bumps on every change
//
//   status(env)           -> that object (never null)
//   available(env)        -> bool   this build has the service
//   granted(env)          -> bool   the user enabled it
//   connected(env)        -> bool   the system bound it (list is live)
//   list(env)             -> [notif]  newest first, group summaries folded
//   count(env)            -> int    what the badge shows (clearable, not ongoing)
//   rev(env)              -> int
//   refresh(env, force)   -> bool   re-read from Java when rev moved (sync)
//   requestEnable(env)             open Notification-access settings
//   rebind(env)                    ask the system to bind us again
//   attach(env, onChange) / detach(env)   service.notif only
//
//   open(env, key) cancel(env, key) cancelAll(env) action(env, key, idx)
//   reply(env, key, idx, text)   -> bool, then the snapshot refreshes
//
// notif: {key, pkg, app, when, title, text, sub, big, lines, messages:[{t,
// who, text}], ongoing, clearable, group, summary, canOpen, actions:[{idx,
// label, remoteInput}]}

var SVC = 'com/vibe/os/VibeNotificationListenerService';
var KEY = 'notif';
var _avail = null;     // null = not probed yet
var _proxy = 0;

function jni(env) {
  return typeof hasJni === 'function' ? hasJni(env) : !!(env && env.jni);
}

function probe(env) {
  if (_avail !== null) return _avail;
  if (!jni(env)) return (_avail = false);
  try {
    env.jni.callStaticSync(SVC, 'rev', '()I', []);
    _avail = true;
  } catch (e) {
    _avail = false;     // an APK without the service: stop asking
  }
  return _avail;
}

function empty() {
  return { rev: -1, available: false, granted: false, connected: false, items: [] };
}

function status(env) {
  var s = env && env.cacheShared ? env.cacheShared(KEY) : null;
  return s && typeof s === 'object' ? s : empty();
}

function available(env) { return !!status(env).available || probe(env); }
function granted(env) { return !!status(env).granted; }
function connected(env) { return !!status(env).connected; }
function rev(env) { return status(env).rev; }

// Re-read from Java when something moved; returns whether it did. Cheap when
// nothing changed (two small calls). force also re-checks the grant, which
// can change behind our back in Settings.
function refresh(env, force) {
  if (!probe(env)) {
    if (env.cacheShared && !env.cacheShared(KEY)) env.cacheShared(KEY, empty());
    return false;
  }
  var old = status(env);
  var r, conn, gr = old.granted;
  try {
    r = env.jni.callStaticSync(SVC, 'rev', '()I', []);
    conn = env.jni.callStaticSync(SVC, 'connected', '()Z', []) === true;
    if (force || !conn || old.rev < 0) {
      gr = env.jni.callStaticSync(SVC, 'granted', '(Landroid/content/Context;)Z',
                                  [env.jni.getActivity()]) === true;
    }
  } catch (e) {
    env.log('notif: refresh failed ' + e);
    return false;
  }
  // Nothing new: no write, no repaint (force only re-checks the grant).
  if (old.rev >= 0 && r === old.rev && conn === old.connected && gr === old.granted) return false;
  var items = [];
  if (conn) {
    try {
      var raw = env.jni.callStaticSync(SVC, 'activeJson', '()Ljava/lang/String;', []);
      items = JSON.parse(typeof raw === 'string' ? raw : '[]');
    } catch (e) {
      env.log('notif: bad snapshot ' + e);
      items = old.items || [];
    }
  }
  env.cacheShared(KEY, { rev: r, available: true, granted: gr || conn, connected: conn,
                         items: items, at: Date.now() });
  env.cacheShared(KEY + '_rev', (env.cacheShared(KEY + '_rev') || 0) + 1);
  if (typeof __bus !== 'undefined' && __bus && __bus.emit) {
    try { __bus.emit('notif_changed', null); } catch (e) {}
  }
  return true;
}

// Newest first; a group summary is dropped when a child of its group is
// listed (the children carry the content), kept when it stands alone.
function list(env) {
  var items = status(env).items || [];
  var groups = {};
  for (var i = 0; i < items.length; i++) {
    if (!items[i].summary && items[i].group) groups[items[i].group] = true;
  }
  return items.filter(function (n) {
    if (n.summary && n.group && groups[n.group]) return false;
    return !!(n.title || n.text || n.big || (n.lines && n.lines.length) ||
              (n.messages && n.messages.length));
  }).sort(function (a, b) { return (b.when || 0) - (a.when || 0); });
}

function count(env) {
  return list(env).filter(function (n) { return n.clearable && !n.ongoing; }).length;
}

// What a row shows: the sender/subject and one body line.
function headline(n) { return n.title || n.app || ''; }
function bodyText(n) {
  if (n.messages && n.messages.length) return n.messages[n.messages.length - 1].text || '';
  if (n.big) return n.big;
  if (n.text) return n.text;
  if (n.lines && n.lines.length) return n.lines.join('  ·  ');
  return n.sub || '';
}

function requestEnable(env) {
  if (!probe(env)) return false;
  env.jni.callStatic(SVC, 'openSettings', '(Landroid/content/Context;)V',
                     [env.jni.getActivity()], function () {});
  return true;
}

function rebind(env) {
  if (!probe(env)) return false;
  env.jni.callStatic(SVC, 'rebind', '(Landroid/content/Context;)V',
                     [env.jni.getActivity()], function () {});
  return true;
}

// service.notif: one Runnable proxy the Java side runs on every change. The
// callback runs with no widget active, so it only refreshes the shared
// snapshot (cacheShared + __bus); the pump that delivered it repaints.
function attach(env, onChange) {
  if (!probe(env) || _proxy > 0) return _proxy > 0;
  _proxy = env.jni.createProxy('java/lang/Runnable', function (method) {
    if (method !== 'run') return;
    if (refresh(env) && onChange) onChange();
  });
  if (!(_proxy > 0)) { env.log('notif: createProxy failed'); _proxy = 0; return false; }
  try {
    env.jni.callStaticSync(SVC, 'setListener', '(Ljava/lang/Runnable;)V', [_proxy]);
  } catch (e) {
    env.log('notif: setListener failed ' + e);
    env.jni.release(_proxy);
    _proxy = 0;
    return false;
  }
  return true;
}

function detach(env) {
  if (!_proxy) return;
  try { env.jni.callStaticSync(SVC, 'clearListener', '()V', []); } catch (e) {}
  env.jni.release(_proxy);
  _proxy = 0;
}

function act(env, name, sig, args) {
  if (!probe(env)) return false;
  var ok = false;
  try { ok = env.jni.callStaticSync(SVC, name, sig, args) === true; }
  catch (e) { env.log('notif: ' + name + ' failed ' + e); }
  refresh(env);
  return ok;
}

function open(env, key) { return act(env, 'open', '(Ljava/lang/String;)Z', [key]); }
function cancel(env, key) { return act(env, 'cancel', '(Ljava/lang/String;)Z', [key]); }
function cancelAll(env) { return act(env, 'cancelAll', '()Z', []); }
function action(env, key, idx) { return act(env, 'action', '(Ljava/lang/String;I)Z', [key, idx]); }
function reply(env, key, idx, text) {
  if (!probe(env)) return false;
  return act(env, 'reply', '(Landroid/content/Context;Ljava/lang/String;ILjava/lang/String;)Z',
             [env.jni.getActivity(), key, idx, String(text)]);
}

module.exports = {
  status: status, available: available, granted: granted, connected: connected,
  rev: rev, refresh: refresh, list: list, count: count,
  headline: headline, bodyText: bodyText,
  requestEnable: requestEnable, rebind: rebind, attach: attach, detach: detach,
  open: open, cancel: cancel, cancelAll: cancelAll, action: action, reply: reply
};
