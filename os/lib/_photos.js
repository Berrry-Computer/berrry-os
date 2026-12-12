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
// Backends (bk(env) picks one; every call below goes through it):
//   iOS      env.photos (hosts/ios/PhotosProvider.m, PhotoKit). Thumbnails
//            and views are baseline JPEGs in Library/Caches/berrry-photos,
//            drawn with env.image like any file.
//   Android  MediaStore.Images through env.jni: the static methods of
//            com.vibe.os.PhotosBridge (hosts/android/java), each on a JNI
//            worker thread, wrapped below into the same Promise surface as
//            env.photos. Albums = BUCKET_DISPLAY_NAME, thumbnails via
//            ContentResolver.loadThumbnail (a sampled decode on API 27-28),
//            JPEGs in the app cache dir. The permission is READ_MEDIA_IMAGES
//            (33+, apps targeting 33+) or READ_EXTERNAL_STORAGE; all-files
//            access counts as granted.
//   Kindle   none: available() is false.

var PB = 'com/vibe/os/PhotosBridge';
var _droid = null;          // the Android adapter, false = probed and absent
var _droidStatus = null, _droidStatusAt = 0;

function droidCall(env, name, sig, args, raw) {
  return new Promise(function(resolve, reject) {
    env.jni.callStatic(PB, name, sig, args, function(err, r) {
      if (err) { reject(err); return; }
      if (typeof r === 'string' && r.charAt(0) === '!') { reject(r.slice(1) || name + ' failed'); return; }
      if (raw) { resolve(r); return; }
      try { resolve(JSON.parse(r)); } catch (e) { reject(String(e)); }
    });
  });
}

var CTX = 'Landroid/content/Context;';
function androidBackend(env) {
  if (_droid !== null) return _droid || null;
  if (!env || !env.jni || !env.jni.callStatic || !env.jni.callStaticSync || !hasJni(env)) return null;
  function act() { return env.jni.getActivity(); }
  function status() {
    var now = Date.now();
    if (_droidStatus && now - _droidStatusAt < 1500) return _droidStatus;
    _droidStatus = env.jni.callStaticSync(PB, 'status', '(' + CTX + ')Ljava/lang/String;', [act()]) || null;
    _droidStatusAt = now;
    return _droidStatus;
  }
  // An APK from before PhotosBridge has no such class: no library then.
  try { if (typeof status() !== 'string') { _droid = false; return null; } }
  catch (_) { _droid = false; return null; }
  _droid = {
    status: status,
    request: function() {
      return droidCall(env, 'request', '(Landroid/app/Activity;)Ljava/lang/String;', [act()], true)
        .then(function(s) { _droidStatus = s; _droidStatusAt = Date.now(); return s; });
    },
    albums: function() { return droidCall(env, 'albums', '(' + CTX + ')Ljava/lang/String;', [act()]); },
    assets: function(album, offset, n) {
      return droidCall(env, 'assets', '(' + CTX + 'Ljava/lang/String;II)Ljava/lang/String;',
                       [act(), String(album), offset | 0, n | 0]);
    },
    thumbs: function(ids, px) {
      return droidCall(env, 'thumbs', '(' + CTX + 'Ljava/lang/String;I)Ljava/lang/String;',
                       [act(), ids.join(','), px | 0]);
    },
    image: function(id, px) {
      return droidCall(env, 'image', '(' + CTX + 'Ljava/lang/String;I)Ljava/lang/String;', [act(), String(id), px | 0], true);
    },
    'export': function(id, dir) {
      return droidCall(env, 'export', '(' + CTX + 'Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;',
                       [act(), String(id), String(dir)], true);
    },
    save: function(path) {
      return droidCall(env, 'save', '(' + CTX + 'Ljava/lang/String;)Ljava/lang/String;', [act(), String(path)], true);
    }
  };
  return _droid;
}

function bk(env) {
  if (env && env.photos && env.photos.status) return hostSupports(env, 'photoLibrary') ? env.photos : null;
  return androidBackend(env);
}

function available(env) {
  return !!bk(env);
}

function status(env) {
  if (!available(env)) return null;
  try { return bk(env).status() || null; } catch (_) { return null; }
}

function canRead(env) {
  var s = status(env);
  return s === 'authorized' || s === 'limited';
}

var _requesting = false;
function request(env, cb) {
  if (!available(env) || _requesting) return;
  _requesting = true;
  bk(env).request().then(function(s) {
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
  bk(env).albums().then(function(list) {
    _albumsLoading = false;
    _albums = Array.isArray(list) ? list : [];
  }, function(e) { _albumsLoading = false; _albums = []; _error = String(e); });
  return null;
}

function page(env, album, offset, n) {
  var key = album + '|' + offset + '|' + n;
  if (_pages[key] || _pagesLoading[key] || !canRead(env)) return _pages[key] || null;
  _pagesLoading[key] = true;
  bk(env).assets(album, offset, n).then(function(p) {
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
        bk(env).thumbs(batch, Number(px)).then(function(paths) {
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
  bk(env).image(id, px).then(function(p) { delete _fullLoading[id]; _full[id] = p || ''; },
                                function() { delete _fullLoading[id]; _full[id] = ''; });
  return null;
}

function exportTo(env, id, dir, cb) {
  if (!available(env)) { if (cb) cb('Photos not available'); return; }
  bk(env)['export'](id, dir).then(function(p) { if (cb) cb(null, p); },
                                  function(e) { if (cb) cb(String(e)); });
}

function save(env, path, cb) {
  if (!available(env)) { if (cb) cb('Photos not available'); return; }
  bk(env).save(path).then(function() { refresh(); if (cb) cb(null); },
                             function(e) { if (cb) cb(String(e)); });
}

module.exports = {
  available: available, status: status, canRead: canRead, request: request,
  albums: albums, page: page, thumb: thumb, full: full, exportTo: exportTo,
  save: save, refresh: refresh, lastError: lastError
};
