// Home search sources beyond agent sessions: Berrry apps (the launcher's
// visible tiles), installed Android apps, contacts and notes.
//
// Async results (LauncherApps, the contacts provider) land in jni callbacks
// and promises where env.state/env.cache no-op, so everything lives in module
// vars; pending() tells the panel to keep a short timer until they land.
// Nothing here asks for a permission: contacts show only once granted.

var android = require('./_android.js');
var contacts = require('contacts');

var STRIP_MAX = 5;      // icon strip: Berrry apps first, then Android apps
var ROWS_MAX = 3;       // rows per group (contacts, notes)
var NOTES_TTL_MS = 5000;

var _droid = null, _droidLoading = false;     // [{label, pkg}]
var _icons = {}, ICON_S = 96;                 // pkg -> Uint8Array | 'pending' | 'fail'
var _people = null, _peopleLoading = false;   // [{name, phone, rawId}]
var _notes = null, _notesAt = 0;              // [{id, title}]

function loadDroid(env) {
  if (_droid || _droidLoading || !android || !hasJni(env)) return;
  _droidLoading = true;
  android.listApps(env, function(err, apps) {
    _droidLoading = false;
    _droid = err ? [] : (apps || []);
  });
}

function loadPeople(env) {
  // An exported app (Berrry Agent) leaves the contacts provider out: undefined.
  if (_people || _peopleLoading || !contacts || !contacts.available(env)) return;
  _peopleLoading = true;
  contacts.checkAccess(env, function(granted) {
    if (!granted) { _peopleLoading = false; _people = []; return; }
    Promise.resolve(contacts.list(env, { limit: 2000 })).then(function(list) {
      _people = list || [];
      _peopleLoading = false;
    }, function() { _people = []; _peopleLoading = false; });
  });
}

// Notes keep their list in the notes app's own state file (titles only; the
// bodies are notes/<id>.txt). Same read the reader app does for its books.
function loadNotes(env) {
  var now = Date.now();
  if (_notes && now - _notesAt < NOTES_TTL_MS) return;
  _notesAt = now;
  _notes = [];
  try {
    var st = JSON.parse(env.fs.readAbs(VIBE_ROOT + '/state/app.notes@full().json') || 'null');
    if (st && Array.isArray(st.notes)) _notes = st.notes;
  } catch (e) {}
}

function droidIcon(env, pkg) {
  var ic = _icons[pkg];
  if (ic instanceof Uint8Array) return ic;
  if (ic === undefined) {
    _icons[pkg] = 'pending';
    android.appIconLuma(env, pkg, ICON_S, function(err, luma) {
      _icons[pkg] = (err || !luma) ? 'fail' : luma;
    });
  }
  return null;
}

// Label match: prefix hits first, then substring; returns the items, capped.
function rank(items, q, labelOf, max) {
  var pre = [], sub = [];
  for (var i = 0; i < items.length; i++) {
    var at = String(labelOf(items[i]) || '').toLowerCase().indexOf(q);
    if (at === 0) pre.push(items[i]); else if (at > 0) sub.push(items[i]);
    if (pre.length >= max) break;
  }
  return pre.concat(sub).slice(0, max);
}

// q: lowercased query. -> {strip: [{title, hit, spec|pkg}], iconSize,
// groups: [{label, rows: [{title, meta, hit}]}]}
function results(env, q) {
  var out = { strip: [], iconSize: 72, groups: [] };
  if (!q) return out;
  loadDroid(env); loadPeople(env); loadNotes(env);

  var pub = env.cacheShared && env.cacheShared('homeSearchApps');
  if (pub && Array.isArray(pub.apps)) {
    out.iconSize = pub.iconSize || 72;
    rank(pub.apps, q, function(a) { return a.label; }, STRIP_MAX).forEach(function(a) {
      out.strip.push({ title: a.label, spec: a.spec, hit: 'app:' + a.i });
    });
  }
  if (_droid && out.strip.length < STRIP_MAX) {
    rank(_droid, q, function(a) { return a.label; }, STRIP_MAX - out.strip.length).forEach(function(a) {
      out.strip.push({ title: a.label, pkg: a.pkg, hit: 'sr:droid:' + a.pkg });
    });
  }

  var seen = {}, people = [];
  if (_people) {
    rank(_people, q, function(c) { return c.name; }, ROWS_MAX * 3).forEach(function(c) {
      if (people.length >= ROWS_MAX || seen[c.name]) return;
      seen[c.name] = true;
      people.push({ title: c.name, meta: c.phone || '', hit: 'sr:contact:' + _people.indexOf(c) });
    });
  }
  if (people.length) out.groups.push({ label: 'Contacts', rows: people });

  var notes = rank(_notes || [], q, function(n) { return n.title; }, ROWS_MAX).map(function(n) {
    return { title: n.title, meta: 'Note', hit: 'sr:note:' + n.id };
  });
  if (notes.length) out.groups.push({ label: 'Notes', rows: notes });
  return out;
}

function pending() {
  if (_droidLoading || _peopleLoading) return true;
  for (var k in _icons) if (_icons[k] === 'pending') return true;
  return false;
}

// A tapped 'sr:*' result. -> true when it navigated/launched.
function open(env, hit) {
  if (hit.indexOf('sr:droid:') === 0) {
    return require('_launcher_android').launch(env, 'android:' + hit.slice(9));
  }
  if (hit.indexOf('sr:contact:') === 0) {
    var c = _people && _people[parseInt(hit.slice(11), 10)];
    if (!c) return false;
    env.navigate('view.contact@full()', { name: c.name, phone: c.phone, email: c.email || '', rawId: c.rawId });
    return true;
  }
  if (hit.indexOf('sr:note:') === 0) {
    // The notes app is a singleton nav top: hand it the note to open.
    env.cacheShared('notesOpen', parseInt(hit.slice(8), 10));
    env.navigate('app.notes@full()');
    return true;
  }
  return false;
}

module.exports = { results: results, pending: pending, open: open, droidIcon: droidIcon,
                   ICON_S: ICON_S, STRIP_MAX: STRIP_MAX };
