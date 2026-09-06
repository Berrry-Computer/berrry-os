// _jobs.js -- registry of background work (playback, downloads, agents,
// timers). One process-wide table in cacheShared('jobs'); widgets publish,
// service.jobs polls and drives keepalive, the launcher and app.jobs display.
// Contract: docs/background-jobs.md.

var KEY = 'jobs';
var KIND_ORDER = { media: 0, download: 1, agent: 2, timer: 3 };
var ICONS = { media: '>', download: 'v', agent: '*', timer: '(o)' };

function table(env) {
  if (!env || !env.cacheShared) return {};
  return env.cacheShared(KEY) || {};
}

function save(env, t) {
  if (!env || !env.cacheShared) return;
  env.cacheShared(KEY, t);
  env.cacheShared(KEY + '_rev', (env.cacheShared(KEY + '_rev') || 0) + 1);
  if (typeof __bus !== 'undefined' && __bus && __bus.emit) {
    try { __bus.emit('jobs_changed', null); } catch (e) {}
  }
}

// Bumped on every write; cheap "did anything change?" for pollers.
function rev(env) {
  if (!env || !env.cacheShared) return 0;
  return env.cacheShared(KEY + '_rev') || 0;
}

function get(env, id) {
  return table(env)[id] || null;
}

// Upsert: merges fields into the existing job (meta is replaced, not merged).
function set(env, id, fields) {
  if (!env || !env.cacheShared || !id) return null;
  var t = table(env);
  var prev = t[id] || { id: id, kind: 'media', label: '', detail: '', progress: null,
                        state: 'running', wake: false, owner: null, meta: {} };
  var job = {};
  for (var k in prev) job[k] = prev[k];
  for (var f in (fields || {})) job[f] = fields[f];
  job.id = id;
  job.updatedAt = Date.now();
  t[id] = job;
  save(env, t);
  return job;
}

function remove(env, id) {
  if (!env || !env.cacheShared) return;
  var t = table(env);
  if (!t[id]) return;
  delete t[id];
  save(env, t);
}

function list(env) {
  var t = table(env), out = [];
  for (var id in t) if (t[id]) out.push(t[id]);
  out.sort(function(a, b) {
    var ka = KIND_ORDER[a.kind] == null ? 9 : KIND_ORDER[a.kind];
    var kb = KIND_ORDER[b.kind] == null ? 9 : KIND_ORDER[b.kind];
    if (ka !== kb) return ka - kb;
    return String(a.label || '').localeCompare(String(b.label || ''));
  });
  return out;
}

function byKind(env, kind) {
  return list(env).filter(function(j) { return j.kind === kind; });
}

function isActive(j) {
  return j && j.state !== 'done' && j.state !== 'failed';
}

function active(env) {
  return list(env).filter(isActive);
}

function icon(kind) {
  return ICONS[kind] || '-';
}

// One short line for the keepalive notification: "Aria 01:34 | Goldberg 58%".
function statusLine(env) {
  var parts = [];
  var jobs = active(env);
  for (var i = 0; i < jobs.length && parts.length < 3; i++) {
    var j = jobs[i];
    var txt = String(j.label || j.kind);
    if (j.kind === 'download' && j.progress != null) txt += ' ' + Math.round(j.progress * 100) + '%';
    else if (j.detail) txt += ' ' + j.detail;
    parts.push(txt);
  }
  if (jobs.length > 3) parts.push('+' + (jobs.length - 3));
  return parts.join(' | ');
}

module.exports = {
  KEY: KEY,
  rev: rev,
  get: get,
  set: set,
  remove: remove,
  list: list,
  byKind: byKind,
  active: active,
  isActive: isActive,
  icon: icon,
  statusLine: statusLine
};
