// _photos.js -- the device photo library (architecture layer 4).
//
//   var Photos = require('_photos');
//   Photos.available(env)          a photo library backend exists here
//   Photos.status(env)             'authorized' | 'limited' | 'notDetermined'
//                                  | 'denied' | 'restricted' | null
//   Photos.canRead(env)            authorized or limited
//   Photos.request(env, cb)        ask (the system prompt); cb(status)
//   Photos.albums(env)             [{id, title, count, kind}] or null while
//                                  loading ('recents' is always first)
//   Photos.page(env, album, off, n) {total, items:[{id, ts, w, h}]} or null
//   Photos.thumb(env, id, px)      path of a JPEG at most px square, or null
//                                  while it is made (batched per frame)
//   Photos.full(env, id)           path of a screen-size JPEG, or null
//   Photos.exportTo(env, id, dir, cb)  the original file into dir; cb(err, path)
//   Photos.save(env, path, cb)     add an image file to the library; cb(err)
//   Photos.refresh()               forget cached albums/pages (a rescan)
//
// Every getter returns what it has and starts the fetch; the reply repaints
// (a native request resolving sets pending_render), so a widget just calls
// them again from its next frame.
//
// Backends:
//   iOS      env.photos (hosts/ios/PhotosProvider.m, PhotoKit). Thumbnails
//            and views are baseline JPEGs in Library/Caches/berrry-photos,
//            drawn with env.image like any file.
//   Android  none yet: MediaStore.Images through env.jni (a query on
//            EXTERNAL_CONTENT_URI for albums = BUCKET_DISPLAY_NAME, thumbs via
//            ContentResolver.loadThumbnail) would back the same calls; the
//            gallery's DCIM scan covers the camera roll meanwhile.
//   Kindle   none: available() is false.

function available(env) {
  return !!(env && env.photos && env.photos.status) && hostSupports(env, 'photoLibrary');
}

function status(env) {
  if (!available(env)) return null;
  try { return env.photos.status() || null; } catch (_) { return null; }
}

function canRead(env) {
  var s = status(env);
  return s === 'authorized' || s === 'limited';
}

var _requesting = false;
function request(env, cb) {
  if (!available(env) || _requesting) return;
  _requesting = true;
  env.photos.request().then(function(s) {
    _requesting = false;
    refresh();
    if (cb) cb(s);
  }, function() { _requesting = false; if (cb) cb(null); });
}

var _albums = null, _albumsLoading = false, _error = null;
var _pages = {};          // album|offset|n -> page
var _pagesLoading = {};
var _thumbs = {};         // px|id -> path ('' = failed)
var _want = {};           // px -> {id: true} not yet requested
var _flushQueued = false;
var _full = {}, _fullLoading = {};

function refresh() {
  _albums = null; _pages = {}; _pagesLoading = {}; _error = null;
}

function lastError() { return _error; }

function albums(env) {
  if (_albums || _albumsLoading || !canRead(env)) return _albums;
  _albumsLoading = true;
  env.photos.albums().then(function(list) {
    _albumsLoading = false;
    _albums = Array.isArray(list) ? list : [];
  }, function(e) { _albumsLoading = false; _albums = []; _error = String(e); });
  return null;
}

function page(env, album, offset, n) {
  var key = album + '|' + offset + '|' + n;
  if (_pages[key] || _pagesLoading[key] || !canRead(env)) return _pages[key] || null;
  _pagesLoading[key] = true;
  env.photos.assets(album, offset, n).then(function(p) {
    delete _pagesLoading[key];
    _pages[key] = p && Array.isArray(p.items) ? p : { total: 0, items: [] };
  }, function(e) { delete _pagesLoading[key]; _pages[key] = { total: 0, items: [] }; _error = String(e); });
  return null;
}

function flush(env) {
  _flushQueued = false;
  Object.keys(_want).forEach(function(px) {
    var ids = Object.keys(_want[px]);
    delete _want[px];
    for (var i = 0; i < ids.length; i += 60) {
      (function(batch) {
        env.photos.thumbs(batch, Number(px)).then(function(paths) {
          for (var j = 0; j < batch.length; j++)
            _thumbs[px + '|' + batch[j]] = (paths && paths[batch[j]]) || '';
        }, function() {
          for (var j = 0; j < batch.length; j++) _thumbs[px + '|' + batch[j]] = '';
        });
      })(ids.slice(i, i + 60));
    }
  });
}

function thumb(env, id, px) {
  px = Math.max(64, Math.min(1024, Math.round(px || 256)));
  var key = px + '|' + id;
  if (key in _thumbs) return _thumbs[key] || null;
  if (!canRead(env)) return null;
  _thumbs[key] = undefined;     // in flight (the `in` test above)
  (_want[px] = _want[px] || {})[id] = true;
  if (!_flushQueued) { _flushQueued = true; Promise.resolve().then(function() { flush(env); }); }
  return null;
}

// One view-size image per asset: the longer screen side, at most 2048.
function full(env, id) {
  if (_full[id] !== undefined) return _full[id] || null;
  if (_fullLoading[id] || !canRead(env)) return null;
  _fullLoading[id] = true;
  var px = Math.min(2048, Math.max(env.w || 800, env.h || 800));
  env.photos.image(id, px).then(function(p) { delete _fullLoading[id]; _full[id] = p || ''; },
                                function() { delete _fullLoading[id]; _full[id] = ''; });
  return null;
}

function exportTo(env, id, dir, cb) {
  if (!available(env)) { if (cb) cb('Photos not available'); return; }
  env.photos.export(id, dir).then(function(p) { if (cb) cb(null, p); },
                                  function(e) { if (cb) cb(String(e)); });
}

function save(env, path, cb) {
  if (!available(env)) { if (cb) cb('Photos not available'); return; }
  env.photos.save(path).then(function() { refresh(); if (cb) cb(null); },
                             function(e) { if (cb) cb(String(e)); });
}

module.exports = {
  available: available, status: status, canRead: canRead, request: request,
  albums: albums, page: page, thumb: thumb, full: full, exportTo: exportTo,
  save: save, refresh: refresh, lastError: lastError
};
