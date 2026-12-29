// Gallery photo viewer: one photo full screen, the roll one page per photo.
// The gallery pushes it as its own parameterized instance
// (app.gallery@full() with {index}); index.js routes that instance here.
//
//   swipe        prev / next photo. On a VSYNC host the photo follows the
//                finger: each photo is an env.layer page ('gp:<i>') and both
//                neighbors are drawn ahead, so the slide is two cached bitmaps
//                and the only render lands after the settle. On INK nothing
//                moves while the finger is down and the photo changes in the
//                one frame after release.
//   pinch        zoom (1x = the cover fit, up to MAX_ZOOM), about the fingers.
//   drag         pans a zoomed photo.
//   double tap   toggles zoom (2.5x about the tap / back to 1x).
//   + / - keys   zoom, arrows pan while zoomed, Back/Escape unzooms first.
//
// Two tiers, side by side, never sharing a key:
//
//   DECLARATIVE  layout() returns the chrome as env.ui nodes (_chrome.js):
//                the navbar with the "3 / 12  2.5x" counter, Delete, and the
//                delete-confirm strip. The reconciler owns those keys
//                ('root/v/...'); each texture repaints only when its deps
//                (the counter text, a press) change.
//   IMPERATIVE   render() paints the photo band (env.layer pages 'gp:<i>'),
//                and onInput drives the live zoom: the photo (with a margin
//                around the view) is painted once into a texture and the
//                card 'gz:photo' follows the fingers via env.layers.to(), no
//                JS render per frame, over a white 'gz:bg'. Release commits
//                the zoom and one sharp render replaces the cards (render
//                liveness frees cards a render does not declare). C owns the
//                motion between committed targets, which is what the retained
//                tree cannot express from layout() (it runs on change, not
//                per finger sample).
//
// The header cards sit at z 10+, above the zoom cards, so a zooming photo
// slides under a live header -- no header snapshot card needed. INK hosts and
// hosts without env.layers never make a zoom card: the gesture is one render
// at its end, and without env.layers the chrome tree is painted by render().

var chrome = require('./_chrome.js');
var dither = require('_photo_dither');
var gallerySettings = require('_gallery_settings');

var MAX_ZOOM = 4, DTAP_ZOOM = 2.5, DTAP_MS = 400;

var _z = null;     // zoom of the open photo: {path, k, ox, oy} (ox/oy: image center offset from band center)
var _g = null;     // live gesture: {pan, gid, dx, dy} | {pinch, f0x, f0y, s, fx, fy}
var _tap = null;   // last single tap on the photo {t, x, y} (double-tap detection)
var _geo = null;   // geometry of the last render {W, top, h, path, iw, ih}
var _tex = 0, _texKey = '';   // painted photo texture and the view it shows
var _holdUntil = 0;           // VSYNC: a settle animation owns the cards until then
var _openZoom = 0;            // params.zoom: open the first photo at this zoom
var _frame = null;            // this frame's model, built by layout() for render()

function layered(env) {
  var L = env.layers;
  return !!(L && typeof L.paint === 'function' && typeof L.card === 'function' &&
            typeof L.useTexture === 'function' && typeof L.to === 'function' &&
            !isEmbedded(env) && layersAnimate(env));
}

function zoomFor(path) {
  if (!_z || _z.path !== path) _z = { path: path, k: 1, ox: 0, oy: 0 };
  return _z;
}

// Displayed photo rect for zoom z in a band (W x h at top).
function photoRect(g, z) {
  var cover = Math.max(g.W / g.iw, g.h / g.ih) * z.k;
  var dw = Math.round(g.iw * cover), dh = Math.round(g.ih * cover);
  var cx = g.W / 2 + z.ox, cy = g.top + g.h / 2 + z.oy;
  return { x: Math.round(cx - dw / 2), y: Math.round(cy - dh / 2), w: dw, h: dh };
}

// Keep the band covered: the photo edge never comes inside the view.
function clampZoom(g, z) {
  z.k = Math.max(1, Math.min(MAX_ZOOM, z.k));
  if (z.k <= 1.001) { z.k = 1; z.ox = 0; z.oy = 0; }
  var cover = Math.max(g.W / g.iw, g.h / g.ih) * z.k;
  var mx = Math.max(0, (g.iw * cover - g.W) / 2), my = Math.max(0, (g.ih * cover - g.h) / 2);
  z.ox = Math.max(-mx, Math.min(mx, z.ox));
  z.oy = Math.max(-my, Math.min(my, z.oy));
  return z;
}

// Zoom by factor r about the screen point (fx, fy) that started at (f0x, f0y).
function zoomAbout(g, z, r, f0x, f0y, fx, fy) {
  var c0x = g.W / 2 + z.ox, c0y = g.top + g.h / 2 + z.oy;
  var k = Math.max(1, Math.min(MAX_ZOOM, z.k * r));
  r = k / z.k;
  var cx = fx + (c0x - f0x) * r, cy = fy + (c0y - f0y) * r;
  return clampZoom(g, { path: z.path, k: k, ox: cx - g.W / 2, oy: cy - g.top - g.h / 2 });
}

function drawPhoto(ctx, env, path, g, z, dx, dy, mode, levels) {
  ctx.setColor(THEME.bg);
  ctx.fillRect(dx, dy, g.W, g.h);
  var bounds = { x: dx, y: dy, w: g.W, h: g.h };
  if (g.iw > 0 && g.ih > 0) {
    var R = photoRect(g, z);
    dither.draw(ctx, env, path, R.x + dx, R.y - g.top + dy, R.w, R.h, mode, bounds, levels);
  } else {
    dither.draw(ctx, env, path, dx, dy, g.W, g.h, mode, bounds, levels);
  }
}

// ---- VSYNC gesture cards ---------------------------------------------------

function texMargin(g) { return Math.round(Math.min(g.W, g.h) / 3); }

// Backdrop and photo texture cards, at rest (the view as rendered). The
// header above them is the tree's ('hdr:*', z 10+), not a card of ours.
function ensureCards(env) {
  var g = _geo, z = _z;
  if (!g || !z || !g.iw) return false;
  var L = env.layers, m = texMargin(g), tw = g.W + 2 * m, th = g.h + 2 * m;
  var prefs = gallerySettings.read(env);
  var mode = prefs.mode.id;
  var key = [z.path, z.k, z.ox, z.oy, g.W, g.h, mode, prefs.levels].join('|');
  if (!_tex || key !== _texKey) {
    // The band's own photo rect, shifted into the texture by the margin (a
    // wider band would change the cover fit). env.image targets the texture.
    var paintIt = function(c) {
      c.setColor(THEME.bg);
      c.fillRect(0, 0, tw, th);
      var R = photoRect(g, z);
      dither.draw(c, env, z.path, R.x + m, R.y - g.top + m, R.w, R.h, mode,
                  { x: 0, y: 0, w: tw, h: th }, prefs.levels);
    };
    var id = L.paint(tw, th, paintIt, _tex || 0);
    if (!id && _tex) id = L.paint(tw, th, paintIt, 0);   // a new engine forgot the old id
    _tex = id; _texKey = id ? key : '';
  }
  if (!_tex) return false;
  var bcx = g.W / 2, bcy = g.top + g.h / 2;
  L.card('gz:bg', { w: g.W, h: g.h, cx: bcx, cy: bcy, radius: 0, z: 0,
                    fill: '#ffffff', border: '#ffffff' });
  L.card('gz:photo', { w: tw, h: th, cx: bcx, cy: bcy, radius: 0, z: 1,
                       fill: '#ffffff', border: '#ffffff' });
  L.useTexture('gz:photo', _tex);
  L.to('gz:photo', { cx: bcx, cy: bcy, scale: 1, duration: 0 });
  return true;
}

// Card center so the photo center lands at zoom z1, from a texture showing z0.
function cardFor(g, z0, z1) {
  var r = z1.k / z0.k;
  var bcx = g.W / 2, bcy = g.top + g.h / 2;
  return { cx: bcx + z1.ox - z0.ox * r, cy: bcy + z1.oy - z0.oy * r, scale: r };
}

// Animate the texture to zoom z1 and commit it; the sharp render lands after.
function settleTo(env, z1, ms) {
  var g = _geo, z0 = _z;
  var c = cardFor(g, z0, z1);
  env.layers.to('gz:photo', { cx: c.cx, cy: c.cy, scale: c.scale, duration: ms });
  _z = z1;
  _holdUntil = Date.now() + ms + 10;
  env.timeout(ms + 30);
}

// ---- roll ----------------------------------------------------------------

// The roll published by the gallery; on a cold open (route restore, a test)
// the gallery's own scan, or a one-photo roll from legacy {path,name} params.
// A Photos-library roll ({asset, path:''}) gets its view image from
// lib/_photos.js: the screen-size JPEG, the grid thumbnail meanwhile. Only
// the open photo and its neighbours are asked for.
var Photos = require('_photos');
var _saved = null;   // {path, text}: a "To Photos" result, shown as the title
function resolveAssets(env, roll, index) {
  for (var i = Math.max(0, index - 1); i <= Math.min(roll.length - 1, index + 1); i++) {
    var r = roll[i];
    if (!r || !r.asset) continue;
    var full = Photos.full(env, r.asset);
    r.path = full || Photos.thumb(env, r.asset, r.thumbPx || 256) || '';
  }
}

function viewerRoll(env, scan) {
  var roll = env.cacheShared('galleryRoll') || [];
  var p = env.params || {};
  if (roll.length === 0 && p.path) return [{ path: p.path, name: p.name || '' }];
  if (roll.length === 0 && scan) {
    roll = scan(env).map(function(im) { return { path: im.path, name: im.name, asset: im.asset }; });
    if (roll.length) env.cacheShared('galleryRoll', roll);
  }
  if (roll.length && roll[0].asset) resolveAssets(env, roll, env.state.index || 0);
  return roll;
}

function clampIndex(s, roll) {
  if (!(s.index >= 0)) s.index = 0;
  if (s.index >= roll.length) s.index = roll.length - 1;
}

// ---- input ---------------------------------------------------------------

function commitZoom(env, z1, animMs) {
  if (layered(env) && animMs && _geo && _geo.iw && ensureCards(env)) {
    settleTo(env, z1, animMs);
    return false;   // the timeout renders the sharp frame
  }
  _z = z1;
  return true;
}

function handlePinch(env, p) {
  var g = _geo;
  if (!g || !g.iw) return false;
  var z = zoomFor(g.path);
  var lay = layered(env);
  if (p.began || !_g || !_g.pinch) {
    _g = { pinch: true, f0x: p.x, f0y: p.y, s: 1, fx: p.x, fy: p.y };
    if (lay && !ensureCards(env)) lay = false;
  }
  _g.s = p.scale || 1; _g.fx = p.x; _g.fy = p.y;
  if (!p.ended && !p.cancelled) {
    if (lay) {
      var bcx = g.W / 2, bcy = g.top + g.h / 2;
      env.layers.to('gz:photo', { cx: _g.fx + (bcx - _g.f0x) * _g.s,
                                  cy: _g.fy + (bcy - _g.f0y) * _g.s,
                                  scale: _g.s, duration: 0 });
    }
    return claimed(false);
  }
  var gg = _g;
  _g = null;
  if (p.cancelled) { if (lay) settleTo(env, z, 120); return claimed(false); }
  var z1 = zoomAbout(g, z, gg.s, gg.f0x, gg.f0y, gg.fx, gg.fy);
  if (lay) {
    // The texture shows z at scale 1: land it where z1 sits, then render.
    settleTo(env, z1, 150);
    return claimed(false);
  }
  _z = z1;
  return claimed(true);
}

// Drag on a zoomed photo pans it. Returns null when the event is not a pan.
function handlePan(env, ev, input) {
  var g = _geo, z = _z;
  if (!g || !z || z.k <= 1) return null;
  var drag = input.drag || {}, touch = input.touch || {};
  var gid = touch.gestureId || 0;
  if (ev.kind === 'drag' && drag.active && !drag.ended) {
    if (drag.startY != null && drag.startY < g.top) return null;   // the header's
    var dx = (drag.x || 0) - (drag.startX || 0), dy = (drag.y || 0) - (drag.startY || 0);
    if (!_g || !_g.pan || _g.gid !== gid) {
      _g = { pan: true, gid: gid, dx: 0, dy: 0, cards: layered(env) && ensureCards(env) };
    }
    _g.dx = dx; _g.dy = dy;
    if (_g.cards) {
      var m = texMargin(g);
      var to = clampZoom(g, { path: z.path, k: z.k, ox: z.ox + dx, oy: z.oy + dy });
      var cdx = Math.max(-m, Math.min(m, to.ox - z.ox)), cdy = Math.max(-m, Math.min(m, to.oy - z.oy));
      env.layers.to('gz:photo', { cx: g.W / 2 + cdx, cy: g.top + g.h / 2 + cdy, duration: 0 });
    }
    return claimed(false);
  }
  // The end of the pan: the drag's end (a 'dragend', or a 'drag' with
  // ended set), or the fling the kernel reports for the same finger.
  var ending = ev.kind === 'dragend' || ev.kind === 'swipe' || (ev.kind === 'drag' && drag.ended);
  if (ending && _g && _g.pan) {
    var pg = _g;
    _g = null;
    if (ev.kind !== 'swipe' && drag.startX != null) {
      pg.dx = (drag.x || 0) - drag.startX; pg.dy = (drag.y || 0) - (drag.startY || 0);
    }
    spendGesture(env);
    _z = clampZoom(g, { path: z.path, k: z.k, ox: z.ox + pg.dx, oy: z.oy + pg.dy });
    return claimed(true);
  }
  // A dragend/fling for a pan already committed: nothing more to do.
  if (ending && gestureSpent(env)) return claimed(false);
  // A second finger cancels the pan and starts a pinch, which puts the card
  // back itself; a render here would drop the cards the pinch is about to use.
  if (ev.kind === 'cancel' && _g && _g.pan) {
    var wasCards = _g.cards;
    _g = null;
    if (wasCards) env.layers.to('gz:photo', { cx: g.W / 2, cy: g.top + g.h / 2, duration: 0 });
    return claimed(false);
  }
  return null;
}

function handleDoubleTap(env, input) {
  var g = _geo, t = input.touch || {};
  if (!g || !g.iw) return false;
  var x = t.x != null ? t.x : t.downX, y = t.y != null ? t.y : t.downY;
  var now = Date.now();
  var near = Math.max(48, Math.round(g.W * 0.12));
  if (_tap && now - _tap.t <= DTAP_MS && Math.abs(x - _tap.x) <= near && Math.abs(y - _tap.y) <= near) {
    _tap = null;
    var z = zoomFor(g.path);
    var z1 = z.k > 1 ? { path: z.path, k: 1, ox: 0, oy: 0 }
                     : zoomAbout(g, z, DTAP_ZOOM, x, y, g.W / 2, g.top + g.h / 2);
    return commitZoom(env, z1, 200);
  }
  _tap = { t: now, x: x, y: y };
  return false;
}

function viewerInput(env, ev, scan) {
  var s = env.state;
  var input = env.input || {};
  var hit = input.hit;
  var roll = viewerRoll(env, scan);
  // render() pops an empty roll; claim Back so the runtime does not pop too.
  if (roll.length === 0) return backPressed(env) ? claimed() : false;
  clampIndex(s, roll);

  if (env.scratch('confirm')) {
    if (backPressed(env) || hit === 'cancel') { env.scratch('confirm', false); return claimed(); }
    if (hit === 'confirmdel') {
      var victim = roll[s.index];
      if (victim) env.fs.unlink(victim.path);
      roll.splice(s.index, 1);
      env.cacheShared('galleryRoll', roll);   // republish trimmed roll
      env.scratch('confirm', false);
      if (roll.length === 0) { env.back(); return true; }
      clampIndex(s, roll);
      return true;
    }
    return false;
  }

  var z = _geo ? zoomFor(_geo.path) : null;
  var zoomed = !!(z && z.k > 1);

  if (ev.kind === 'pinch' && input.pinch) return handlePinch(env, input.pinch);

  // Back unzooms before it leaves.
  if (backPressed(env)) {
    if (zoomed) { _z = { path: z.path, k: 1, ox: 0, oy: 0 }; return claimed(); }
    return true;   // unclaimed: the runtime pops the viewer
  }
  if (hit === 'del') { env.scratch('confirm', true); return true; }
  if (hit === 'tophotos') {
    var mine = roll[s.index];
    if (mine && mine.path && !mine.asset) {
      _saved = { path: mine.path, text: 'Saving...' };
      Photos.save(env, mine.path, function(err) { if (_saved) _saved.text = err ? 'Not saved' : 'Saved to Photos'; });
    }
    return true;
  }

  var k = input.key;
  if (z && (k === '+' || k === '=' || k === '-')) {
    var g = _geo, r = k === '-' ? 1 / 1.5 : 1.5;
    var cx = g.W / 2, cy = g.top + g.h / 2;
    return commitZoom(env, zoomAbout(g, z, r, cx, cy, cx, cy), 150);
  }
  if (zoomed) {
    var step = Math.round(_geo.W / 4), pdx = 0, pdy = 0;
    if (k === 'ArrowLeft') pdx = step;
    if (k === 'ArrowRight') pdx = -step;
    if (k === 'ArrowUp') pdy = step;
    if (k === 'ArrowDown') pdy = -step;
    if (pdx || pdy) {
      _z = clampZoom(_geo, { path: z.path, k: z.k, ox: z.ox + pdx, oy: z.oy + pdy });
      return true;
    }
    var pan = handlePan(env, ev, input);
    if (pan) return pan;
  }

  if (hit === 'photo' && ev.kind === 'tap') return handleDoubleTap(env, input);
  if (zoomed) return false;   // no paging while zoomed: drags pan instead

  var before = s.index;
  if (hit === 'nav_prev' && ev.kind === 'tap') s.index--;
  if (hit === 'nav_next' && ev.kind === 'tap') s.index++;
  clampIndex(s, roll);
  if (s.index !== before) return true;

  // A page that follows the finger (VSYNC, prefetched neighbor), else the
  // one-refresh swipe / release paging and arrow keys (pageListInput).
  var band = env.cache('_pageList:index');
  if (band && band.y != null) {
    var live = pageSwipeInput(env, { stateKey: 'index', total: roll.length, y: band.y, h: band.h,
                                     layerKey: function(p) { return 'gp:' + p; } });
    if (live) return { handled: live.handled, repaint: live.repaint };
  }
  var nav = pageListInput(env, { stateKey: 'index', totalPages: roll.length });
  return { handled: nav.handled, repaint: nav.changed };
}

// ---- frame model ----------------------------------------------------------

// Everything a frame needs, computed once by layout() and read by render().
// Null when there is nothing to show (the viewer pops itself).
function prepare(env, scan) {
  var W = env.w, H = env.h;
  var s = env.state;
  var roll = viewerRoll(env, scan);
  if (roll.length === 0) { env.back(); return null; }
  clampIndex(s, roll);
  var cur = roll[s.index];
  if (!cur || (!cur.path && !cur.asset)) { env.back(); return null; }

  var confirm = !!env.scratch('confirm');
  var z = zoomFor(cur.path);
  if (_openZoom) { z.k = _openZoom; _openZoom = 0; }

  var top = chrome.headerTop(env);
  var btnH = uiTouchSize(env, 50, { min: 48, max: 76 });
  var prefs = gallerySettings.read(env);
  var botH = confirm ? uiTouchSize(env, 140, { min: 132, max: 210 }) : 0;
  var bandH = H - top - botH;
  var info = dither.info(env, cur.path);
  var geo = { W: W, top: top, h: bandH, path: cur.path,
              iw: info && info.width > 0 ? info.width : 0,
              ih: info && info.height > 0 ? info.height : 0 };
  if (!geo.iw || !geo.ih) { geo.iw = geo.ih = 0; z.k = 1; z.ox = z.oy = 0; }
  _geo = geo;
  clampZoom(geo.iw ? geo : { W: W, h: bandH, iw: W, ih: bandH }, z);
  // pageListInput / pageSwipeInput read the band and page count from here.
  env.cache('_pageList:index', { totalPages: roll.length, y: top, h: bandH, wrap: false });

  // The save result stands in for the counter while that photo is open.
  if (_saved && _saved.path !== cur.path) _saved = null;
  var title = (_saved && _saved.text) || ((s.index + 1) + ' / ' + roll.length + (z.k > 1 ? '  ' + (Math.round(z.k * 10) / 10) + '×' : ''));
  return { W: W, H: H, roll: roll, index: s.index, cur: cur, confirm: confirm, z: z,
           top: top, btnH: btnH, botH: botH, bandH: bandH, info: info, geo: geo, title: title,
           mode: prefs.mode.id, levels: prefs.levels };
}

// ---- chrome tree (declarative tier) -----------------------------------------

function viewerTree(env, F) {
  var U = env.ui || ui;
  // A library photo is PhotoKit's to delete; a local one can be added to it.
  var acts = [];
  if (!F.confirm && !F.cur.asset) {
    if (Photos.available(env) && Photos.canRead(env)) acts.push({ label: 'To Photos', id: 'tophotos' });
    acts.push({ label: 'Delete', id: 'del' });
  }
  var kids = chrome.header(env, F.title, acts);
  if (F.confirm) {
    // The confirm strip slides up from the bottom edge (one frame on INK).
    var W = F.W, H = F.H, stripY = H - F.botH, name = F.cur.name || '';
    var slide = { y: F.botH, opacity: 1, scale: 1 };
    kids.push(U.canvas({
      key: 'cf:bg', x: 0, y: stripY, w: W, h: F.botH, z: 10,
      deps: [name, W, F.botH],
      draw: function(c) {
        c.clear(THEME.bg);
        c.setColor(THEME.ink);
        c.fillRect(0, 0, W, uiControlStroke(env));
        c.setFont(FONT.body, 'bold');
        var qm = centerText(c, 'Delete this photo?', GAP, W);
        c.setFont(FONT.small);
        centerText(c, truncateText(c, name, W - PAD * 2), GAP + qm.height + GAP, W);
      }
    }).enter(slide).exit(slide));
    var bby = H - F.btnH - GAP, bbw = Math.floor((W - PAD * 3) / 2);
    kids.push(chrome.button(env, 'cf:cancel', 'Cancel', { x: PAD, y: bby, w: bbw, h: F.btnH },
                            'cancel', { font: FONT.small }).enter(slide).exit(slide));
    kids.push(chrome.button(env, 'cf:del', 'Delete', { x: W - PAD - bbw, y: bby, w: bbw, h: F.btnH },
                            'confirmdel', { font: FONT.small, filled: true }).enter(slide).exit(slide));
  }
  return U.zstack({ key: 'v', x: 0, y: 0, w: F.W, h: F.H }, kids);
}

function viewerLayout(env, scan) {
  _frame = prepare(env, scan);
  if (!_frame || !chrome.useTree(env)) return null;
  return viewerTree(env, _frame);
}

// ---- photo band (imperative tier) ---------------------------------------------

// laid: layout() ran this frame and its tree went to the reconciler. When it
// did not (no env.layers, embedded, an engine without layout()), the same
// chrome nodes are painted here, over the photo.
function viewerRender(ctx, env, scan, laid) {
  var F = laid ? _frame : prepare(env, scan);
  if (!F) return;
  var W = F.W, top = F.top, bandH = F.bandH, roll = F.roll, z = F.z, geo = F.geo;
  var index = F.index, confirm = F.confirm;

  ctx.clear(THEME.bg);
  ctx.setColor(THEME.ink);

  var band = { x: 0, y: top, w: W, h: bandH };
  var pageVersion = function(i) {
    var r = roll[i];
    return r ? [r.path, W, bandH, F.mode, F.levels] : null;
  };
  var drawPage = function(i) {
    return function() {
      var r = roll[i];
      if (!r) return;
      var inf = i === index ? F.info : dither.info(env, r.path);
      var g = { W: W, top: top, h: bandH, iw: inf && inf.width > 0 ? inf.width : 0,
                ih: inf && inf.height > 0 ? inf.height : 0 };
      drawPhoto(ctx, env, r.path, g, { k: 1, ox: 0, oy: 0 }, 0, top, F.mode, F.levels);
    };
  };

  if (z.k > 1) {
    // Zoomed: drawn every time (a page layer holds the 1x photo for swipes).
    ctx.clip(0, top, W, bandH);
    drawPhoto(ctx, env, F.cur.path, geo, z, 0, top, F.mode, F.levels);
    ctx.unclip();
  } else if (env.layer) {
    env.layer('gp:' + index, band, pageVersion(index), drawPage(index));
    if (!confirm && layersAnimate(env)) {
      for (var nb = index - 1; nb <= index + 1; nb += 2) {
        if (nb >= 0 && nb < roll.length)
          env.layer('gp:' + nb, band, pageVersion(nb), drawPage(nb), { prefetch: true });
      }
    }
  } else {
    ctx.clip(0, top, W, bandH);
    drawPage(index)();
    ctx.unclip();
  }

  // A settle animation still owns the screen: keep its cards over this frame.
  // (The header cards need no such care: the tree declares them every frame,
  // and because every frame has them, the software compositor always has a
  // card-bearing base to move the zoom cards over.)
  if (_holdUntil && Date.now() < _holdUntil && env.layers && env.layers.keep) env.layers.keep('gz:');
  else _holdUntil = 0;

  if (!laid || !chrome.useTree(env)) chrome.paintTree(ctx, env, viewerTree(env, F));
  if (confirm) return;

  // Side bands turn the page at 1x; the middle (or the whole photo, zoomed)
  // takes the double tap. They start below the header so Back stays Back.
  var bandW = Math.floor(W * 0.30);
  if (z.k > 1) {
    env.hitZone(0, top, W, bandH, 'photo');
  } else {
    var lx = index > 0 ? bandW : 0;
    var rx = index < roll.length - 1 ? W - bandW : W;
    if (lx) env.hitZone(0, top, bandW, bandH, 'nav_prev');
    if (rx < W) env.hitZone(rx, top, W - rx, bandH, 'nav_next');
    env.hitZone(lx, top, rx - lx, bandH, 'photo');
  }
}

// params {index[, zoom]}: zoom opens the photo zoomed about its center (used
// by the host review to drive a pan).
function viewerInit(env) {
  var p = env.params || {};
  _z = null;
  _openZoom = typeof p.zoom === 'number' && p.zoom > 1 ? Math.min(MAX_ZOOM, p.zoom) : 0;
}

function viewerDestroy(env) {
  if (env.layers && env.layers.discard) env.layers.discard('gz:');
  _z = null; _g = null; _tap = null; _geo = null; _holdUntil = 0;
  _tex = 0; _texKey = ''; _frame = null;
}

module.exports = { init: viewerInit, onInput: viewerInput, layout: viewerLayout,
                   render: viewerRender, destroy: viewerDestroy };
