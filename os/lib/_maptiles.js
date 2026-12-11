// Vector map tiles: source, disk cache, decoded-tile cache.
//
//   var tiles = require('./_maptiles.js');
//   var t = tiles.get(env, z, x, y, budget, detail); // decoded tile (lib/_mvt.js packed layers) or null
//   budget = { until: Date.now() + ms }               // how long this frame may decode
//   tiles.status(env)                  // { loading, error, attribution, maxzoom }
//   tiles.reserve(n)                   // keep at least n decoded (tiles in the view)
//   tiles.peek(z, x, y, detail)        // decoded tile at any detail, or null: no fetch, no decode
//                                      // (tiles.peek.detail: the detail it had)
//
// get() never blocks on the network: a miss starts a binary env.http fetch and
// returns null; the reply lands on disk and the repaint that follows decodes
// it. Tiles use the OpenMapTiles schema (water, transportation, place, ...).
//
// Source: data/map/tiles.json when present, else OpenFreeMap. Either
//   { "tilejson": "https://tiles.openfreemap.org/planet" }    (resolved once)
// or a fixed template
//   { "tiles": "https://host/{z}/{x}/{y}.pbf", "maxzoom": 14, "attribution": "..." }
// so a self-hosted or paid OpenMapTiles host is a config change, not code.

var mvt = require('./_mvt.js');

var DEFAULT_SOURCE = { tilejson: 'https://tiles.openfreemap.org/planet' };
var DEFAULT_ATTRIBUTION = '© OpenStreetMap · OpenMapTiles';
var DIR = 'cache/maptiles';
var SOURCE_FILE = DIR + '/source.json';     // last resolved TileJSON, for offline opens
var TTL_MS = 30 * 24 * 3600 * 1000;         // refetch older tiles (stale ones still draw)
var SOURCE_TTL_MS = 24 * 3600 * 1000;       // re-resolve TileJSON daily (weekly builds)
var RETRY_MS = 15000;
var MAX_INFLIGHT = 4;                       // Kindle runner allows 8 requests in all
var MAX_DECODED = 8;                        // a 600x800 view needs 1-6 tiles; reserve() raises it
var MAX_DISK_BYTES = 64 * 1024 * 1024;
var UA = 'Berrry-Map/1.0 (+https://github.com/Berrry-Computer/berrry-os)';

// Layers lib/_maprender.js draws, each with only the properties it reads;
// `need` drops a feature (before its geometry is read) when that key is
// missing. Everything else (housenumber, boundary, waterway, the ~80 name:xx
// translations on a POI) is skipped by the decoder: a downtown z14 tile
// decoded whole took ~12MB of JS heap, ~6MB of it POIs. By detail level:
// 0 below z16, 1 adds buildings (z16), 2 adds POIs (z17+, where they draw);
// 0 and 1 carry landmark POIs only.
var LAYERS = { water: 1, park: { props: ['class', 'name'] }, landcover: { props: ['class'] },
               transportation: { props: ['class', 'subclass', 'brunnel'] },
               transportation_name: { props: ['class', 'name'], need: 'name' },
               place: { props: ['class', 'name'], need: 'name' },
               water_name: { props: ['name'], need: 'name' } };
// Below POI zoom only landmarks are kept (lib/_maprender.js LANDMARK): the
// few stations, campuses, hospitals and stadiums a mid-zoom map names (big
// parks are named from the park layer).
// Pocket parks and clinics share a class with the big ones: subclass picks.
var LANDMARK_SUB = { railway: { station: 1, halt: 1 }, college: { university: 1, college: 1 },
                     hospital: { hospital: 1 }, stadium: { stadium: 1 }, zoo: { zoo: 1 } };
var LANDMARK_POI = { props: ['class', 'subclass', 'name', 'rank'], need: 'name', keep: function (p) {
  var sub = LANDMARK_SUB[p['class']];
  return !!(sub && sub[p.subclass]);
} };
var LAYERS_BY_DETAIL = [withLayers({ poi: LANDMARK_POI }), withLayers({ building: { props: [] }, poi: LANDMARK_POI }),
                        withLayers({ building: { props: [] }, poi: { props: ['class', 'subclass', 'name', 'rank'], need: 'name' } })];

function withLayers(extra) {
  var o = {}, k;
  for (k in LAYERS) o[k] = LAYERS[k];
  for (k in extra) o[k] = extra[k];
  return o;
}

var _src = null;            // { template, minzoom, maxzoom, attribution }
var _srcLoading = false;
var _srcError = null;
var _srcFailedAt = 0;
var _decoded = {};          // key -> tile
var _order = [];            // LRU keys, oldest first
var _inflight = {};         // key -> true
var _inflightN = 0;
var _failed = {};           // key -> time of last failure
var _jobs = {};             // dkey -> { dec, frame }: decodes still in progress
var _frame = 0;
var _lastError = null;
var _writes = 0;
var _capacity = MAX_DECODED;

function now() { return Date.now(); }
// Decode time and tiles finished, since load (the map's PROFILE switch).
var _stats = { decodeMs: 0, decoded: 0, readMs: 0, maxOver: 0 };

// What is on disk, by tile key: {size, mtime}, or {miss: true, at} for a
// tile not there (asked again after DISK_MISS_MS: another process may have
// written it). Our own writes and deletes update it.
var _disk = {};
var DISK_MISS_MS = 5000;
function diskKnown(key) {
  var d = _disk[key];
  return !!d && (!d.miss || now() - d.at < DISK_MISS_MS);
}
function diskStat(env, key) {
  var d = _disk[key];
  if (d && (!d.miss || now() - d.at < DISK_MISS_MS)) return d.miss ? null : d;
  var st = env.fs.stat(tilePath(key));
  d = _disk[key] = st && !st.isDir && st.size > 0 ? { size: st.size, mtime: st.mtime } : { miss: true, at: now() };
  return d.miss ? null : d;
}

function readJson(env, path) {
  var raw = env.fs.read(path);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

function adoptTileJson(tj) {
  if (!tj || !tj.tiles || !tj.tiles.length) return null;
  return {
    template: tj.tiles[0],
    minzoom: tj.minzoom || 0,
    maxzoom: tj.maxzoom || 14,
    attribution: DEFAULT_ATTRIBUTION,
  };
}

// The source, or null while its TileJSON is still resolving.
function source(env) {
  if (_src) return _src;
  var cfg = readJson(env, 'map/tiles.json') || DEFAULT_SOURCE;
  if (cfg.tiles) {
    _src = { template: cfg.tiles, minzoom: cfg.minzoom || 0, maxzoom: cfg.maxzoom || 14,
             attribution: cfg.attribution || DEFAULT_ATTRIBUTION, fixed: true };
    return _src;
  }
  var cached = readJson(env, SOURCE_FILE);
  if (cached && cached.url === cfg.tilejson && cached.src) {
    _src = cached.src;
    if (now() - (cached.ts || 0) > SOURCE_TTL_MS) resolveTileJson(env, cfg.tilejson);
    return _src;
  }
  resolveTileJson(env, cfg.tilejson);
  return null;
}

function resolveTileJson(env, url) {
  if (_srcLoading || now() - _srcFailedAt < RETRY_MS) return;
  if (netUnavailable(env)) { _srcError = NET_OFFLINE_MSG; return; }
  _srcLoading = true;
  env.http(url, { headers: { 'User-Agent': UA } }, function (res) {
    _srcLoading = false;
    var src = res && res.status === 200 ? adoptTileJson(res.json) : null;
    if (!src) {
      _srcFailedAt = now();
      _srcError = isNetError(res) ? netErrorText(res, env) : 'Map service unavailable';
      var raw = netErrorDetail(res);
      if (raw) env.log('maptiles: tilejson failed: ' + raw);
      return;
    }
    _srcError = null;
    _src = src;
    env.fs.write(SOURCE_FILE, JSON.stringify({ url: url, ts: now(), src: src }));
  });
}

function tileKey(z, x, y) { return z + '_' + x + '_' + y; }
function tilePath(key) { return DIR + '/' + key + '.pbf'; }

function remember(key, tile) {
  _decoded[key] = tile;
  var i = _order.indexOf(key);
  if (i >= 0) _order.splice(i, 1);
  _order.push(key);
  while (_order.length > _capacity) delete _decoded[_order.shift()];
}

function evictDisk(env) {
  var list = env.fs.readDirStat(DIR);
  if (!list) return;
  var files = list.filter(function (e) { return !e.isDir && /\.pbf$/.test(e.name); })
                  .sort(function (a, b) { return b.mtime - a.mtime; });
  var total = 0;
  for (var i = 0; i < files.length; i++) {
    total += files[i].size;
    if (total > MAX_DISK_BYTES) env.fs.unlink(DIR + '/' + files[i].name);
  }
  _disk = {};
}

function fetchTile(env, src, z, x, y, key) {
  if (_inflight[key] || _inflightN >= MAX_INFLIGHT) return;
  if (_failed[key] && now() - _failed[key] < RETRY_MS) return;
  if (netUnavailable(env)) { _lastError = NET_OFFLINE_MSG; return; }
  var url = src.template.replace('{z}', z).replace('{x}', x).replace('{y}', y);
  _inflight[key] = true;
  _inflightN++;
  env.http(url, { binary: true, headers: { 'User-Agent': UA } }, function (res) {
    delete _inflight[key];
    _inflightN--;
    if (res && res.status === 200 && res.bytes) {
      delete _failed[key];
      _lastError = null;
      env.fs.writeBytes(tilePath(key), res.bytes);
      _disk[key] = { size: res.bytes.length, mtime: now() };
      // A refetch replaces a stale decode, at every detail level.
      for (var d = 0; d < LAYERS_BY_DETAIL.length; d++) {
        var dk = d ? key + '+' + d : key;
        delete _decoded[dk]; delete _jobs[dk];
      }
      if (++_writes % 20 === 0) evictDisk(env);
      return;
    }
    // A 404 from a weekly build that was retired: re-resolve the TileJSON.
    if (res && res.status === 404 && _src && !_src.fixed) { _src = null; env.fs.unlink(SOURCE_FILE); }
    _failed[key] = now();
    _lastError = isNetError(res) ? netErrorText(res, env) : 'Map server busy - retrying';
    var raw = netErrorDetail(res) || (res && res.status);
    if (raw) env.log('maptiles: ' + key + ' failed: ' + raw);
  });
}

// Decoded tile z/x/y (z already clamped to the source's zooms), or null.
// budget = { until: epoch ms } is when this frame stops decoding: a tile
// decodes in slices (lib/_mvt.js decoder) across frames, so the JS thread is
// back for input within a few ms; get() then sets budget.deferred and the
// caller repaints later for the rest. No budget decodes in one go.
// detail: 0 base layers, 1 + buildings (z16), 2 + POIs (z17+). A tile is
// cached per detail level.
function get(env, z, x, y, budget, detail) {
  detail = detail > 2 ? 2 : detail > 0 ? detail | 0 : 0;
  var n = 1 << z;
  if (y < 0 || y >= n) return null;
  x = ((x % n) + n) % n;
  var key = tileKey(z, x, y);
  var dkey = detail ? key + '+' + detail : key;
  if (_decoded[dkey]) { remember(dkey, _decoded[dkey]); return _decoded[dkey]; }
  var src = source(env);
  var job = _jobs[dkey];
  if (!job) {
    // Past the frame's budget no disk call either: a stat on Android's
    // /sdcard (FUSE) is ~1-3 ms, and a pinch prefetching the next zoom asks
    // for 20-30 tiles a frame. A known tile (diskStat's memo) costs nothing.
    var known = diskKnown(key);
    if (!known && budget && now() >= budget.until) { budget.deferred = true; return null; }
    var st = diskStat(env, key);
    if (!st) {
      if (src) fetchTile(env, src, z, x, y, key);
      return null;
    }
    if (src && now() - st.mtime > TTL_MS) fetchTile(env, src, z, x, y, key);
    if (budget && now() >= budget.until) { budget.deferred = true; return null; }
    var r0 = now(), bytes = env.fs.readBytes(tilePath(key));
    _stats.readMs += now() - r0;
    if (!bytes) { delete _disk[key]; if (src) fetchTile(env, src, z, x, y, key); return null; }
    job = _jobs[dkey] = { dec: mvt.decoder(bytes, LAYERS_BY_DETAIL[detail]), key: key };
  }
  job.frame = _frame;
  if (budget && now() >= budget.until) { budget.deferred = true; return null; }
  var tile;
  var t0 = now();
  try {
    tile = job.dec.step(budget ? budget.until : Infinity);
    var t1 = now();
    _stats.decodeMs += t1 - t0;
    if (budget && t1 - budget.until > _stats.maxOver) _stats.maxOver = t1 - budget.until;
  } catch (e) {
    // Let go of the half-decoded tile before allocating anything else.
    job = null;
    delete _jobs[dkey];
    // Out of memory is ours, not the file's (QuickJS may throw a bare null
    // when it cannot even build the error): drop decoded tiles instead.
    var oom = !(e instanceof Error) || String(e).indexOf('memory') >= 0;
    if (oom) release();
    env.log('maptiles: decode ' + key + ' failed: ' + e);
    if (!oom) { env.fs.unlink(tilePath(key)); delete _disk[key]; }
    return null;
  }
  if (!tile) { budget.deferred = true; return null; }
  delete _jobs[dkey];
  _stats.decoded++;
  remember(dkey, tile);
  return tile;
}

// A tile already decoded, for drawing a stand-in (an ancestor or children of
// a tile still loading): no fetch, no disk read, no decode. Prefers `detail`,
// then more, then less. It is touched in the LRU like a drawn tile, and the
// capacity grows by one for the rest of this frame so keeping it never evicts
// a tile the view reserved.
var _peeked = {};
function peek(z, x, y, detail) {
  var n = 1 << z;
  if (z < 0 || y < 0 || y >= n) return null;
  x = ((x % n) + n) % n;
  var key = tileKey(z, x, y), d = detail > 2 ? 2 : detail > 0 ? detail | 0 : 0;
  var order = d === 2 ? [2, 1, 0] : d === 1 ? [1, 2, 0] : [0, 1, 2];
  for (var i = 0; i < 3; i++) {
    var dk = order[i] ? key + '+' + order[i] : key, t = _decoded[dk];
    if (!t) continue;
    if (_peeked[dk] !== _frame) { _peeked[dk] = _frame; _capacity++; }
    remember(dk, t);
    peek.detail = order[i];
    return t;
  }
  return null;
}

// The view needs n tiles at once. Below that the LRU evicts tiles still on
// screen and every frame decodes again: a 2x iPad canvas needs ~24.
// Called once per frame: also drops half-done decodes of tiles the last frame
// no longer asked for (the view moved on).
function reserve(n) {
  _capacity = Math.max(MAX_DECODED, n + 4);
  for (var k in _jobs) if (_jobs[k].frame < _frame) delete _jobs[k];
  _peeked = {};
  _frame++;
}

function status(env) {
  var src = _src;
  return {
    loading: _inflightN > 0 || _srcLoading,
    error: _lastError || (!src ? _srcError : null),
    attribution: src ? src.attribution : DEFAULT_ATTRIBUTION,
    minzoom: src ? src.minzoom : 0,
    maxzoom: src ? src.maxzoom : 14,
  };
}

// Drop decoded tiles (memory); disk cache stays.
function release() {
  _decoded = {};
  _order = [];
  _jobs = {};
}

// Map closed: drop half-done decodes and shrink back to the base LRU, but keep
// the most recent decoded tiles so reopening the same area draws at once
// instead of re-decoding megabytes of downtown vector data from disk.
function trim() {
  _jobs = {};
  _capacity = MAX_DECODED;
  while (_order.length > _capacity) delete _decoded[_order.shift()];
}

module.exports = { get: get, peek: peek, status: status, source: source, release: release, trim: trim, reserve: reserve,
                   stats: function () { return _stats; } };
