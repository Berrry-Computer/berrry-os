// food provider — stale-while-revalidate READ surface over scripts/food-nearby.mjs.
//
// Methods:
//   list(date)          -> [slug, ...] summaries that contain food.json
//   day(date, slug)     -> { data:<food|null>, meta:{fetched,stale,refreshing,progress:null} }
//   map(date, slug)     -> { data:<map|null>,  meta:{fetched,stale,refreshing,progress:null} }
//   refresh(args)       -> enqueue a background food-nearby run marker

function readJson(env, rel) {
  var s = env.fs && env.fs.read && env.fs.read(rel);
  if (!s) return null;
  try { return JSON.parse(s); } catch (e) { return null; }
}
function need(args, k) {
  if (!args || args[k] === undefined || args[k] === null || args[k] === '') throw new Error('missing required arg: ' + k);
  return args[k];
}
function marker(env) { return readJson(env, 'sources/_refresh/_food-running.json'); }
function swrMeta(env, rel, ttlMs) {
  var st = env.fs && env.fs.stat && env.fs.stat(rel);
  var fetched = (st && st.mtime) ? new Date(st.mtime).toISOString() : null;
  var age = fetched ? (Date.now() - Date.parse(fetched)) : Infinity;
  var mk = marker(env);
  var refreshing = !!(mk && mk.running);
  return {
    fetched: fetched,
    stale: age > (ttlMs || 0),
    refreshing: refreshing,
    progress: refreshing ? { done: mk.done || 0, total: mk.total || 0 } : null
  };
}
function listFoodDirs(env, date) {
  var dirs = (env.fs && env.fs.readDir && env.fs.readDir('summary/' + date)) || [];
  var out = [];
  for (var i = 0; i < dirs.length; i++) {
    var rel = 'summary/' + date + '/' + dirs[i] + '/food.json';
    if (env.fs && env.fs.stat && env.fs.stat(rel)) out.push(dirs[i]);
  }
  return out;
}

module.exports = {
  list: function(env, args) {
    return listFoodDirs(env, need(args, 'date'));
  },

  day: function(env, args) {
    var date = need(args, 'date'), slug = need(args, 'slug');
    var rel = 'summary/' + date + '/' + slug + '/food.json';
    return { data: readJson(env, rel), meta: swrMeta(env, rel, 6 * 3600000) };
  },

  map: function(env, args) {
    var date = need(args, 'date'), slug = need(args, 'slug');
    var rel = 'summary/' + date + '/' + slug + '/map.json';
    return { data: readJson(env, rel), meta: swrMeta(env, rel, 6 * 3600000) };
  },

  refresh: function(env, args) {
    args = args || {};
    var date = need(args, 'date');
    var req = {
      date: date,
      slug: args.slug || null,
      city: args.city || null,
      hood: args.hood || null,
      lat: args.lat || null,
      lon: args.lon || args.lng || null,
      radius: args.radius || null,
      ts: Date.now()
    };
    env.fs.write('sources/_refresh/_food-request.json', JSON.stringify(req));
    return { queued: true, request: req };
  }
};
