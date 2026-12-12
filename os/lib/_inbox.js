// _inbox.js -- things other apps handed to Berrry ("Open in Berrry", the
// share sheet), read by app.openin@full. Host-agnostic: plain env.fs over
//
//   VIBE_DATA/inbox/<id>/manifest.json   {v:1, id, ts, source, status, items}
//   VIBE_DATA/inbox/<id>/<files...>
//
// items: {kind:'file', name, file|path[, inPlace]} (file = relative to the
//        entry, path = absolute, an original opened in place)
//      | {kind:'url', url, title} | {kind:'text', text, file}
// status: 'new' until the chooser acts: 'agent' | 'saved' | 'dismissed'.
//
// Producers: iOS hosts/ios/OpenIn.m (Open in, and the share extension's
// entries it moves in: env.inbox.collect()). Android
// hosts/android/java/com/vibe/os/InboxIntake.java, from ACTION_SEND /
// ACTION_SEND_MULTIPLE / ACTION_VIEW: it navigates to app.openin@full at
// once, copies each content:// stream into inbox/.tmp-<id>/, writes
// manifest.json last and renames the directory to inbox/<id> (receiving()
// is true meanwhile). EXTRA_TEXT that is one url becomes a url item, other
// text a text item with its .txt.

var ROOT = 'inbox';

function dirOf(id) { return VIBE_DATA + '/' + ROOT + '/' + id; }

// Pull in what the host is still holding (iOS: the share extension's app
// group / pasteboard). Cheap: a directory listing.
function collect(env) {
  if (env.inbox && env.inbox.collect) { try { return env.inbox.collect() || 0; } catch (_) {} }
  return 0;
}

function readManifest(env, id) {
  try {
    var m = JSON.parse(env.fs.read(ROOT + '/' + id + '/manifest.json') || 'null');
    return m && Array.isArray(m.items) ? m : null;
  } catch (_) { return null; }
}

// Every entry, newest first: [{id, ts, source, status, items}] with each
// item's absolute `abs` path (files and text) filled in.
function entries(env) {
  var list = env.fs.readDirStat ? env.fs.readDirStat(VIBE_DATA + '/' + ROOT) : null;
  var out = [];
  (list || []).forEach(function(e) {
    if (!e.isDir || e.name.charAt(0) === '.') return;
    var m = readManifest(env, e.name);
    if (!m) return;
    m.id = e.name;
    m.items.forEach(function(it) {
      if (it.path) it.abs = it.path;
      else if (it.file) it.abs = dirOf(e.name) + '/' + it.file;
    });
    out.push(m);
  });
  out.sort(function(a, b) { return (b.ts || 0) - (a.ts || 0); });
  return out;
}

// A producer still copying (Android: inbox/.tmp-<id>/, written then
// renamed). One left by a killed process stops counting after 10 minutes.
function receiving(env) {
  var list = env.fs.readDirStat ? env.fs.readDirStat(VIBE_DATA + '/' + ROOT) : null;
  var now = Date.now();
  return (list || []).some(function(e) {
    return e.isDir && e.name.indexOf('.tmp-') === 0 && now - (e.mtime || 0) < 10 * 60 * 1000;
  });
}

function pending(env) {
  return entries(env).filter(function(m) { return m.status === 'new'; });
}

function setStatus(env, ids, status) {
  ids.forEach(function(id) {
    var m = readManifest(env, id);
    if (!m) return;
    m.status = status;
    m.done = Date.now();
    env.fs.write(ROOT + '/' + id + '/manifest.json', JSON.stringify(m, null, 2));
  });
}

// The path an agent should be given. iOS commands see a fixed namespace
// (docs/ios-berrry-os.md, "Virtual paths"): <container>/Documents/... is
// /Documents/..., <container>/Library/Application Support/home/... is
// /home/berrry/...; elsewhere a path is what it is.
function agentPath(env, abs) {
  // iOS: VIBE_DATA is the Android-shaped name the engine maps to
  // Documents/data; a command needs the real one.
  if (env && env.documents && abs.indexOf(VIBE_DATA + '/') === 0 && VIBE_DATA.indexOf('/sdcard/') === 0) {
    abs = env.documents.directory() + '/data' + abs.slice(VIBE_DATA.length);
  }
  var home = env && env.system && env.system.homeDirectory;
  var SUFFIX = '/Library/Application Support/home';
  if (typeof home === 'string' && home.slice(-SUFFIX.length) === SUFFIX) {
    var box = home.slice(0, -SUFFIX.length);
    if (abs.indexOf(home + '/') === 0) return '/home/berrry' + abs.slice(home.length);
    if (abs.indexOf(box + '/Documents/') === 0) return abs.slice(box.length);
  }
  return abs;
}

// One line for an agent: what arrived and where it is.
function prompt(env, items, extra) {
  var parts = [];
  items.forEach(function(it) {
    if (it.kind === 'url') parts.push(it.url + (it.title ? ' (' + it.title + ')' : ''));
    else if (it.abs) parts.push(agentPath(env, it.abs));
  });
  var text = 'I shared ' + (items.length === 1 ? 'this' : 'these') + ' with you: ' + parts.join(', ') + '.';
  return text + ' ' + (extra || 'Take a look and tell me what it is.');
}

module.exports = {
  ROOT: ROOT, dirOf: dirOf, collect: collect, entries: entries, pending: pending, receiving: receiving,
  setStatus: setStatus, agentPath: agentPath, prompt: prompt
};
