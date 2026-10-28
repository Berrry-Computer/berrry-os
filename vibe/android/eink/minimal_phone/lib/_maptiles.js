// Vector map tiles: source, disk cache, decoded-tile cache.
//
//   var tiles = require('./_maptiles.js');
//   var t = tiles.get(env, z, x, y, budget, near);   // decoded tile (lib/_mvt.js shape) or null
//   tiles.status(env)                  // { loading, error, attribution, maxzoom }
//   tiles.reserve(n)                   // keep at least n decoded (tiles in the view)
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

// Layers the renderer draws; the rest (housenumber, boundary, ...) are
// skipped by the decoder, which is the expensive part on device. Buildings
// and POIs (most of a downtown tile's decode time) only for close zooms.
var LAYERS = { water: 1, waterway: 1, park: 1, landcover: 1, transportation: 1,
               transportation_name: 1, place: 1, water_name: 1 };
var LAYERS_NEAR = { water: 1, waterway: 1, park: 1, landcover: 1, transportation: 1,
                    transportation_name: 1, place: 1, water_name: 1, building: 1, poi: 1 };

var _src = null;            // { template, minzoom, maxzoom, attribution }
var _srcLoading = false;
var _srcError = null;
var _srcFailedAt = 0;
var _decoded = {};          // key -> tile
var _order = [];            // LRU keys, oldest first
var _inflight = {};         // key -> true
var _inflightN = 0;
var _failed = {};           // key -> time of last failure
var _lastError = null;
var _writes = 0;
var _capacity = MAX_DECODED;

function now() { return Date.now(); }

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
      delete _decoded[key];   // a refetch replaces a stale decode
      delete _decoded[key + '+'];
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
// budget = { decodes: n } caps how many tiles one frame decodes from disk;
// get() returns null past it and the caller repaints for the rest.
// near: also decode buildings and POIs.
function get(env, z, x, y, budget, near) {
  var n = 1 << z;
  if (y < 0 || y >= n) return null;
  x = ((x % n) + n) % n;
  var key = tileKey(z, x, y);
  var dkey = near ? key + '+' : key;
  if (_decoded[dkey]) { remember(dkey, _decoded[dkey]); return _decoded[dkey]; }
  var src = source(env);
  var st = env.fs.stat(tilePath(key));
  if (st && !st.isDir && st.size > 0) {
    if (src && now() - st.mtime > TTL_MS) fetchTile(env, src, z, x, y, key);
    if (budget && budget.decodes <= 0) { budget.deferred = true; return null; }
    var bytes = env.fs.readBytes(tilePath(key));
    if (bytes) {
      if (budget) budget.decodes--;
      var tile;
      try { tile = mvt.decode(bytes, near ? LAYERS_NEAR : LAYERS); } catch (e) {
        env.log('maptiles: decode ' + key + ' failed: ' + e);
        // Out of memory is ours, not the file's: drop decoded tiles instead.
        if (String(e).indexOf('memory') >= 0) release();
        else env.fs.unlink(tilePath(key));
        return null;
      }
      remember(dkey, tile);
      return tile;
    }
  }
  if (src) fetchTile(env, src, z, x, y, key);
  return null;
}

// The view needs n tiles at once. Below that the LRU evicts tiles still on
// screen and every frame decodes again: a 2x iPad canvas needs ~24.
function reserve(n) {
  _capacity = Math.max(MAX_DECODED, n + 4);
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
}

module.exports = { get: get, status: status, source: source, release: release, reserve: reserve };
