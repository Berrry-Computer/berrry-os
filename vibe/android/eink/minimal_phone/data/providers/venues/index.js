// venues provider — stale-while-revalidate READ surface over the venue-schedule
// pipeline (scripts/{detect-backend,venue-fetch,build-schedule-day}.mjs).
//
// READ returns the cached summary immediately (may be empty/partial) plus freshness
// meta; a widget/CLI never blocks on the network. REFRESH enqueues a background
// sweep — widget JS can't spawn processes, so it drops a request marker that an external
// `venue-fetch --fill --rebuild` runner services, writing progress the read reports.
// Everything read here is produced by the standalone scripts; this is just the
// unified read/refresh/stale surface (see docs/source-registry/README.md).
//
// Methods:
//   day(date, combo)   → { data:<schedule|null>, meta:{fetched,stale,refreshing,progress} }
//   list(date)         → [combo, …] available summaries for a date
//   status(month|date) → the refresh progress marker, or null
//   refresh(date,combo)→ enqueue a background sweep → { queued, request }

function readJson(env, rel) {
  var s = env.fs && env.fs.read && env.fs.read(rel);
  if (!s) return null;
  try { return JSON.parse(s); } catch (e) { return null; }
}
function marker(env, month) { return readJson(env, 'sources/_refresh/' + month + '.json'); }

// The SWR envelope: freshness derived from the summary's mtime + any live sweep.
function swrMeta(fetchedIso, ttlMs, mk) {
  var age = fetchedIso ? (Date.now() - Date.parse(fetchedIso)) : Infinity;
  var refreshing = !!(mk && mk.running);
  return {
    fetched: fetchedIso || null,
    stale: age > (ttlMs || 0),
    refreshing: refreshing,
    progress: refreshing ? { done: mk.done || 0, total: mk.total || 0 } : null
  };
}
function need(args, k) {
  if (!args || args[k] === undefined || args[k] === null || args[k] === '') throw new Error('missing required arg: ' + k);
  return args[k];
}

module.exports = {
  day: function (env, args) {
    var date = need(args, 'date'), combo = need(args, 'combo');
    var rel = 'summary/' + date + '/' + combo + '/schedule.json';
    var data = readJson(env, rel);
    var st = env.fs && env.fs.stat && env.fs.stat(rel);
    var fetched = (st && st.mtime) ? new Date(st.mtime).toISOString() : null;
    return { data: data, meta: swrMeta(fetched, 31 * 86400000, marker(env, date.slice(0, 7))) };
  },

  list: function (env, args) {
    var date = need(args, 'date');
    return (env.fs && env.fs.readDir && env.fs.readDir('summary/' + date)) || [];
  },

  status: function (env, args) {
    var month = (args && args.month) || (args && args.date && String(args.date).slice(0, 7));
    if (!month) throw new Error('need month or date');
    return marker(env, month);
  },

  refresh: function (env, args) {
    var date = need(args, 'date'), combo = need(args, 'combo');
    var req = { date: date, combo: combo, month: String(date).slice(0, 7), ts: Date.now() };
    env.fs.write('sources/_refresh/_request.json', JSON.stringify(req));
    return { queued: true, request: req };
  }
};
