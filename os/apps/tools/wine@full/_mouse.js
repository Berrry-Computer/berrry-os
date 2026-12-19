// _mouse.js -- the guest's mouse on a touch screen for app.wine: the web
// shell's touch rules (wine-assembly lib/browser-input.js) and its drawn
// cursor (lib/touch-cursor.js).
//
// Two modes, picked per touch as the web does (pick()):
//
//   trackpad  the finger is a laptop trackpad. A drag moves the cursor by
//             the finger's travel, from where the cursor is (one picture
//             pixel per screen pixel of travel: the delta crosses the view
//             scale, no acceleration, fractions carried over). A tap clicks
//             where the cursor is; a tap then a drag within DRAG_TAP_MS is a
//             drag with the left button held (tap-and-drag); a still finger
//             for LONG_PRESS_MS right-clicks at the cursor.
//   direct    the finger is the cursor: a tap clicks under it, a drag holds
//             the button from where it started, a long press right-clicks
//             under it.
//
// Which one: the catalog's `mouse.mode` (the web's mobileTouch), else the
// web's 'auto': trackpad only while a fullscreen (DirectDraw exclusive) game
// wants relative motion -- `mouse.relative` true, or the guest's own
// capture hint (a SetCursorPos/DirectInput mouse) when the catalog says
// nothing. A native modal dialog always takes direct taps. `mouse.aimOnly`
// (Quake): always trackpad, motion times `mouse.aim`, and taps never click.
// ?mouse=trackpad|direct overrides the catalog (tests, a user's link).
//
// Two fingers on the game (observe(), from env.touches(): Android, iOS; a
// host without it never sees a second finger) are one gesture until the
// last lifts, as the web's page gesture (browser-input.js beginPinch): it
// takes the first finger's press with it (a held button is let go, its long
// press and tap never fire). Then:
//   two-finger tap   both down and up within TWO_TAP_MS, neither moved past
//                    the tap slop: one right click at the first finger
//                    (direct) or at the cursor (trackpad). Ours; the web's
//                    right click is the long press only, which stays.
//   parallel drag    the web's wheel: the pair's centre travels 10 px before
//                    the span changes 8 px (and the span change is under
//                    3/4 of the travel); one notch per 24 px of vertical
//                    travel.
//   spread / pinch   the web toggles Fit/Fill; we have no such view toggle,
//                    so it does nothing (and is not a tap).
//
// Edges (`mouse.edgeInset`: games that scroll while the cursor is on the last
// pixel of a side, which a fingertip does not hit), direct mode, full screen:
//   black bars       a finger that lands beside the picture only hovers the
//                    cursor on the nearest side (a corner is two sides) until
//                    it lifts: never a click, a drag or a right click.
//   side of picture  a finger held still within EDGE_ZONE of a side becomes
//                    the same hover after EDGE_HOLD_MS, in place of the right
//                    click; a shorter touch clicks, a moving one drags.
// Lifting, or a second finger, leaves the cursor edgeInset inside: it stops.
//
// The cursor is drawn (draw()) at the guest's cursor position, as big as one
// guest pixel is on screen, and stays where the finger left it: the guest's
// own cursor picture (_cursors.js: the one it built or loaded from its exe,
// else the art for the IDC_* it selected, as the web's touch-cursor.js
// paints canvas.style.cursor). Hidden when
// the program hides its pointer (ShowCursor count < 0, SetCursor(NULL)) or
// paints its own (`mouse.hideCursor`); with the game pad up it shows only
// while a finger is on the game, like the web.
'use strict';

var TAP_SLOP = 10, DRAG_TAP_MS = 400, LONG_PRESS_MS = 550, LONG_PRESS_SLOP = 10;
// A tap on a DirectDraw game, as a mouse does it: the pointer arrives, the
// game sees it there (AIM), then the button goes down and stays down (HOLD).
// Caesar III's menu ignores a press on a button it had not seen hovered.
var AIM_MS = 40, HOLD_MS = 80, SLICES = 2;
var TWO_TAP_MS = 350, WHEEL_STEP = 24;
var EDGE_ZONE = 24, EDGE_HOLD_MS = 300, EDGE_MIN_MS = 100;   // zone in CSS px

var Cursors = require('./_cursors.js');

// One gesture at a time (the engine tracks one finger).
var M = {
  gid: -1, mode: '', down: false, button: 1, lastX: 0, lastY: 0, remX: 0, remY: 0,
  lastTapAt: 0, longGid: -1, seenGid: -1, seenAt: 0, pendingUp: 0, last: null,
  hint: false, hintAt: 0,
  two: null,        // the two-finger gesture (observe())
  tap: null,        // a game tap under way (gameTap())
  aimGid: -1,       // the finger whose landing already moved the pointer
  spentGid: -1,     // the kernel gesture a second finger took over
  edge: null,       // the finger holding the cursor on a side (edgeStep())
};

// M.clock: a test's virtual clock (a runner frame can outlast a tap).
function now() { return M.clock ? M.clock() : Date.now(); }

function reset() {
  M.gid = -1; M.mode = ''; M.down = false; M.lastTapAt = 0; M.longGid = -1;
  M.seenGid = -1; M.pendingUp = 0; M.last = null; M.remX = M.remY = 0; M.two = null;
  M.tap = null; M.aimGid = -1; M.edge = null;
}

// Ours, for programs the web gives no touch rule (merged under the
// catalog's): Heroes II scrolls its adventure map while the cursor sits on
// the screen's edge, so a tap there scrolled until the next touch; the
// cursor is left 16 px in (its frame), as StarCraft's 8.
var LOCAL = { heroes2_demo: { edgeInset: 16 } };

function cfgOf(app, params) {
  var c = {}, src = app && app.mouse || {}, loc = app && LOCAL[app.id] || {};
  for (var k in loc) c[k] = loc[k];
  for (k in src) c[k] = src[k];
  var p = params && params.mouse;
  if (p === 'trackpad' || p === 'direct') c.mode = p;
  return c;
}

function modalOpen(guest) {
  var e = guest.exports;
  return !!(e && e.modal_dialog_hwnd && (e.modal_dialog_hwnd() | 0));
}

// The guest asks for relative motion (renderer-input.js _autoRelativeMouse),
// polled at most every 250 ms like the web.
function captureHint(guest) {
  var t = now();
  if (t - M.hintAt < 250) return M.hint;
  var e = guest.exports;
  M.hint = !!(e && e.get_mouse_capture_hint && (e.get_mouse_capture_hint() | 0));
  M.hintAt = t;
  return M.hint;
}

function pick(guest, cfg, v) {
  if (modalOpen(guest)) return 'direct';
  if (cfg.aimOnly) return 'trackpad';
  if (cfg.mode === 'trackpad' || cfg.mode === 'direct') return cfg.mode;
  if (!v || !v.exclusive || cfg.relative === false) return 'direct';
  return cfg.relative === true || captureHint(guest) ? 'trackpad' : 'direct';
}

function toGuest(v, x, y) {
  return { x: Math.floor(v.src.x + (x - v.x) / v.s), y: Math.floor(v.src.y + (y - v.y) / v.s) };
}
function cursor(guest) { return { x: guest.mouseX | 0, y: guest.mouseY | 0 }; }

// Trackpad travel: screen pixels -> guest pixels through the view scale,
// the remainder carried to the next sample; the cursor stays on the picture.
function moveBy(guest, cfg, v, dx, dy) {
  var sens = cfg.aimOnly && cfg.aim > 0 ? cfg.aim : 1;
  var ex = dx / v.s * sens + M.remX, ey = dy / v.s * sens + M.remY;
  var ix = Math.trunc(ex), iy = Math.trunc(ey);
  M.remX = ex - ix; M.remY = ey - iy;
  if (!ix && !iy) return;
  var b = v.src;
  var nx = Math.max(b.x, Math.min(b.x + b.w - 1, (guest.mouseX | 0) + ix));
  var ny = Math.max(b.y, Math.min(b.y + b.h - 1, (guest.mouseY | 0) + iy));
  // The whole travel is DirectInput motion, also past a pinned cursor
  // (Quake 3's menu cursor and aim read only that).
  guest.pointerMove(nx, ny, { dx: ix, dy: iy });
}

// Is a DirectDraw game's window what shows at guest point p?
function onGame(guest, p) {
  var rs = guest.visibleRects ? guest.visibleRects() : [];
  for (var i = rs.length - 1; i >= 0; i--) {
    var r = rs[i];
    if (p.x >= r.x && p.y >= r.y && p.x < r.x + r.w && p.y < r.y + r.h) return !!(r.dd || r.exclusive);
  }
  return false;
}
function gameTap(guest, p, button, holdMs, after) {
  var c = cursor(guest), aim = c.x !== p.x || c.y !== p.y;
  M.tap = { p: p, button: button, hold: Math.max(HOLD_MS, holdMs), after: after, down: !aim, at: now(), n: 0 };
  if (aim) guest.pointerMove(p.x, p.y, null, true);   // an appearance, not travel
  else guest.pointerDown(p.x, p.y, button);
}
// Once per render, before the guest's slice; `all` finishes it at once (the
// next gesture has begun).
function tapStep(guest, all) {
  var t = M.tap;
  if (!t) return;
  t.n++;
  if (!t.down && (all || t.n > SLICES && now() - t.at >= AIM_MS)) {
    t.down = true; t.at = now(); t.n = 0;
    guest.pointerDown(t.p.x, t.p.y, t.button);
    if (!all) return;
  }
  if (!t.down || !all && (t.n < SLICES || now() - t.at < t.hold)) return;
  M.tap = null;
  guest.pointerUp(t.p.x, t.p.y, t.button);
  if (t.after) t.after();
}

function click(guest, p, button, holdMs, after) {
  tapStep(guest, true);
  if (onGame(guest, p)) { gameTap(guest, p, button, Math.min(holdMs, 500), after); return; }
  guest.pointerDown(p.x, p.y, button);
  if (holdMs > 0) M.pendingUp = now() + Math.min(holdMs, 500);
  else guest.pointerUp(p.x, p.y, button);
  if (after) after();
}
function flushUp(guest) {
  if (!M.pendingUp) return;
  M.pendingUp = 0;
  var p = cursor(guest);
  guest.pointerUp(p.x, p.y, 1);
}

// A direct touch that ends near the game screen's edge leaves the cursor
// `edgeInset` inside it, so an edge-scrolling game (StarCraft) stops.
function edgeRelease(guest, cfg, v) {
  var n = cfg.edgeInset | 0, b = v && v.src;
  if (!n || !b || b.w <= 2 * n || b.h <= 2 * n) return;
  var mx = guest.mouseX | 0, my = guest.mouseY | 0;
  var nx = Math.min(Math.max(mx, b.x + n), b.x + b.w - 1 - n);
  var ny = Math.min(Math.max(my, b.y + n), b.y + b.h - 1 - n);
  // An appearance, not travel: DirectInput must not see the jump.
  if (nx !== mx || ny !== my) guest.pointerMove(nx, ny, null, true);
}

// Whether fingers at the sides and in the black bars scroll this game.
function edgeOn(guest, cfg, v) {
  return !!((cfg.edgeInset | 0) > 0 && v && v.exclusive && !modalOpen(guest) && pick(guest, cfg, v) === 'direct');
}
// Where a finger at screen point (x, y) holds the cursor, in guest pixels;
// `edge`: on a side of the picture.
function edgePoint(v, x, y, scale) {
  function axis(p, start, size, g, g0, gn) {
    var zone = Math.min(EDGE_ZONE * (scale || 1), size / 6);
    if (p < start + zone) return { v: g0, on: true };
    if (p >= start + size - zone) return { v: g0 + gn - 1, on: true };
    return { v: Math.min(Math.max(g, g0), g0 + gn - 1), on: false };
  }
  var g = toGuest(v, x, y);
  var ax = axis(x, v.x, v.w, g.x, v.src.x, v.src.w), ay = axis(y, v.y, v.h, g.y, v.src.y, v.src.h);
  return { x: ax.v, y: ay.v, edge: ax.on || ay.on };
}
function edgeHover(guest, v, x, y, scale) {
  var p = edgePoint(v, x, y, scale);
  if (p.x !== (guest.mouseX | 0) || p.y !== (guest.mouseY | 0)) guest.pointerMove(p.x, p.y, null, true);
}
// Follow the finger that holds the cursor on a side; -> true while it does.
// A short touch still hovers EDGE_MIN_MS, so the game sees it.
function edgeStep(guest, cfg, v, finger, scale) {
  var E = M.edge;
  if (!E) return false;
  if (edgeOn(guest, cfg, v)) {
    if (finger && finger.id === E.id && !E.done) { edgeHover(guest, v, finger.x, finger.y, scale); return true; }
    E.done = true;
    if (now() - E.at < EDGE_MIN_MS) return true;
  }
  edgeStop(guest, cfg, v);
  return false;
}
function edgeStop(guest, cfg, v) {
  if (!M.edge) return;
  M.edge = null;
  edgeRelease(guest, cfg, v);
}
function edgeStart(guest, v, id, x, y, scale) {
  M.edge = { id: id, at: now(), done: false };
  M.longGid = id; M.lastTapAt = 0;
  edgeHover(guest, v, x, y, scale);
}

// Once per render: a pending tap release, and the long press (the kernel
// reports a still finger to no onInput on every host, so it is timed here
// off the live finger).
function tick(guest, cfg, v, finger, scale) {
  if (M.pendingUp && now() >= M.pendingUp) flushUp(guest);
  tapStep(guest, false);
  if (edgeStep(guest, cfg, v, finger, scale)) return;
  if (!finger || !v || M.two || M.spentGid === finger.id) return;
  if (finger.hit === 'wine_edge') {
    if (M.longGid !== finger.id && edgeOn(guest, cfg, v)) edgeStart(guest, v, finger.id, finger.x, finger.y, scale);
    return;
  }
  if (finger.hit !== 'wine_win') return;
  if (M.seenGid !== finger.id) { M.seenGid = finger.id; M.seenAt = now(); }
  // A finger landing on a game moves the pointer there first, so a press
  // that turns into a drag has been seen hovering too.
  if (M.aimGid !== finger.id && !M.tap && !M.down) {
    M.aimGid = finger.id;
    var at = toGuest(v, finger.x0, finger.y0);
    if (pick(guest, cfg, v) === 'direct' && onGame(guest, at)) guest.pointerMove(at.x, at.y, null, true);
  }
  if (M.longGid === finger.id || (M.gid === finger.id && M.down)) return;
  var slop = LONG_PRESS_SLOP * (scale || 1);   // the web's CSS pixels
  if (Math.abs(finger.x - finger.x0) > slop || Math.abs(finger.y - finger.y0) > slop) {
    M.longGid = finger.id;   // moved: never a long press
    return;
  }
  if (now() - M.seenAt >= EDGE_HOLD_MS && edgeOn(guest, cfg, v) && edgePoint(v, finger.x0, finger.y0, scale).edge) {
    M.longFired = finger.id;   // its lift and later moves are not a tap or a drag
    edgeStart(guest, v, finger.id, finger.x, finger.y, scale);
    return;
  }
  if (now() - M.seenAt < LONG_PRESS_MS) return;
  M.longGid = finger.id;
  M.longFired = finger.id;
  var mode = pick(guest, cfg, v);
  if (cfg.aimOnly && mode === 'trackpad') return;
  var p = mode === 'trackpad' ? cursor(guest) : toGuest(v, finger.x0, finger.y0);
  M.lastTapAt = 0;
  click(guest, p, 2, 0);
}

// Gesture events on the guest's surface. -> true when it was ours.
function input(guest, cfg, v, ev, inp, s, finger) {
  var kind = ev.kind || inp.kind;
  var touch = (ev.touch && ev.touch.gestureId != null ? ev.touch : inp.touch) || {};
  var gid = touch.gestureId != null ? touch.gestureId : -2;
  var drag = ev.drag || inp.drag || {};
  var hit = ev.hit || inp.hit, pressed = ev.pressed || inp.pressed || hit;
  var mine = M.gid === gid && M.mode;
  var fired = M.longFired === gid;
  if (!v) return false;
  // The first finger of a two-finger gesture: observe() owns it.
  if (gid === M.spentGid && gid !== -2) return true;
  // A finger in the black bars: tick() follows it. One that came and went
  // between two renders still nudges the map once.
  if (pressed === 'wine_edge' && !mine) {
    if (kind === 'tap' && M.longGid !== gid && touch.x != null && edgeOn(guest, cfg, v)) {
      edgeStart(guest, v, gid, touch.x, touch.y, s.scale);
      M.edge.done = true;
    }
    return true;
  }
  // The next touch begins: the last one's hover is over.
  if (M.edge && M.edge.done) edgeStop(guest, cfg, v);
  if (M.pendingUp) flushUp(guest);
  tapStep(guest, true);
  var p;

  if (kind === 'drag' || kind === 'dragend') {
    if (!mine) {
      if (pressed !== 'wine_win' || fired) return pressed === 'wine_win';
      M.gid = gid; M.mode = pick(guest, cfg, v);
      if (M.mode === 'trackpad') {
        M.lastX = drag.startX; M.lastY = drag.startY; M.remX = M.remY = 0;
        var t0 = finger && finger.id === gid && M.seenGid === gid ? M.seenAt : now();
        M.down = !cfg.aimOnly && M.lastTapAt > 0 && t0 - M.lastTapAt <= DRAG_TAP_MS;
        M.lastTapAt = 0;
        if (M.down) { p = cursor(guest); M.button = 1; guest.pointerDown(p.x, p.y, 1); }
      } else {
        p = toGuest(v, drag.startX, drag.startY);
        M.button = s.rclick ? 2 : 1; s.rclick = false;
        M.down = true;
        guest.pointerDown(p.x, p.y, M.button);
      }
    }
    if (M.mode === 'trackpad') {
      moveBy(guest, cfg, v, drag.x - M.lastX, drag.y - M.lastY);
      M.lastX = drag.x; M.lastY = drag.y;
      if (kind === 'dragend' || drag.ended) end(guest, cfg, v);
      return true;
    }
    p = toGuest(v, drag.x, drag.y);
    guest.pointerMove(p.x, p.y);
    M.last = p;
    if (kind === 'dragend' || drag.ended) end(guest, cfg, v);
    return true;
  }
  if (kind === 'swipe' || kind === 'cancel') {
    // A fast flick ends as a swipe instead of a dragend; a cancel (second
    // finger, route change) revokes the press. Either way, let go.
    if (!mine) return false;
    if (M.mode === 'trackpad' && kind === 'swipe' && touch.x != null) {
      moveBy(guest, cfg, v, touch.x - M.lastX, touch.y - M.lastY);
    } else if (M.mode === 'direct' && touch.x != null) {
      M.last = toGuest(v, touch.x, touch.y);
    }
    end(guest, cfg, v);
    return true;
  }
  if (kind === 'tap' || kind === 'hold') {
    if (hit !== 'wine_win' && !mine) return false;
    M.gid = gid; M.longGid = gid;
    if (fired) { M.mode = ''; return true; }   // the long press already clicked
    var mode = pick(guest, cfg, v);
    var right = s.rclick || kind === 'hold';
    s.rclick = false;
    M.mode = '';
    if (mode === 'trackpad') {
      if (cfg.aimOnly) return true;
      p = cursor(guest);
      if (right) { M.lastTapAt = 0; click(guest, p, 2, 0); return true; }
      click(guest, p, 1, cfg.tapHoldMs | 0);
      M.lastTapAt = now();
      return true;
    }
    p = toGuest(v, touch.x, touch.y);
    click(guest, p, right ? 2 : 1, 0, function () { edgeRelease(guest, cfg, v); });
    return true;
  }
  return false;
}

// Two fingers. `list` is every finger down now that is on the game (not on
// a pad control), env.touches() shaped [{id, x, y, x0, y0}], or null on a
// host that reports one finger; `finger` the kernel's (fingerDown()).
// Called each frame and before each input event. `scale`: screen px per
// CSS px (the web's thresholds are CSS px).
function observe(guest, cfg, v, list, finger, scale) {
  var T = M.two, k = scale || 1, i;
  if (!list || !v) { M.two = null; return; }
  if (!T) {
    if (list.length < 2) return;
    // The first finger: the kernel's own (nearest its landing point).
    var first = list[0], best = 1e9;
    for (i = 0; finger && i < list.length; i++) {
      var d = Math.abs(list[i].x0 - finger.x0) + Math.abs(list[i].y0 - finger.y0);
      if (d < best) { best = d; first = list[i]; }
    }
    var second = list[0] === first ? list[1] : list[0];
    // Retire the first finger's press (browser-input.js beginPinch).
    if (M.down && M.mode) end(guest, cfg, v);
    M.mode = '';
    var edged = !!M.edge || list.some(function (f) { return f.bar; });
    edgeStop(guest, cfg, v);
    if (finger) { M.spentGid = finger.id; M.longGid = finger.id; }
    M.two = T = { a: first.id, b: second.id, ax: first.x0, ay: first.y0, t0: now(), n: list.length,
      moved: false, d0: 0, c0: null, cl: null, kind: edged ? 'edge' : '', rem: 0 };
  }
  T.n = Math.max(T.n, list.length);
  var A = null, B = null;
  for (i = 0; i < list.length; i++) {
    var f = list[i];
    if (Math.abs(f.x - f.x0) > TAP_SLOP * k || Math.abs(f.y - f.y0) > TAP_SLOP * k) T.moved = true;
    if (f.id === T.a) A = f; else if (f.id === T.b) B = f;
  }
  if (A && B) {
    var dist = Math.sqrt((A.x - B.x) * (A.x - B.x) + (A.y - B.y) * (A.y - B.y));
    var c = { x: (A.x + B.x) / 2, y: (A.y + B.y) / 2 };
    if (!T.c0) { T.c0 = c; T.cl = c; T.d0 = dist; }
    if (!T.kind) {
      var travel = Math.sqrt((c.x - T.c0.x) * (c.x - T.c0.x) + (c.y - T.c0.y) * (c.y - T.c0.y));
      var span = Math.abs(dist - T.d0);
      if (span >= 8 * k && span >= travel * 0.75) T.kind = 'zoom';
      else if (travel >= 10 * k) T.kind = 'wheel';
    }
    if (T.kind === 'wheel') {
      T.rem += c.y - T.cl.y;
      var p = pick(guest, cfg, v) === 'trackpad' ? cursor(guest) : toGuest(v, c.x, c.y);
      while (Math.abs(T.rem) >= WHEEL_STEP * k) {
        guest.wheel(p.x, p.y, T.rem > 0 ? 1 : -1);
        T.rem += T.rem > 0 ? -WHEEL_STEP * k : WHEEL_STEP * k;
      }
    }
    T.cl = c;
  }
  if (list.length) return;
  // Every finger is up: a quick, still pair is a right click.
  M.two = null;
  if (T.kind || T.moved || T.n !== 2 || now() - T.t0 > TWO_TAP_MS) return;
  var mode = pick(guest, cfg, v);
  if (mode === 'trackpad' && cfg.aimOnly) return;
  M.lastTapAt = 0;
  click(guest, mode === 'trackpad' ? cursor(guest) : toGuest(v, T.ax, T.ay), 2, 0,
    mode === 'direct' ? function () { edgeRelease(guest, cfg, v); } : null);
}

function end(guest, cfg, v) {
  var p = M.mode === 'trackpad' ? cursor(guest) : (M.last || cursor(guest));
  if (M.down) guest.pointerUp(p.x, p.y, M.button);
  if (M.mode === 'direct') edgeRelease(guest, cfg, v);
  M.down = false; M.mode = ''; M.lastTapAt = 0;
}

// A finger is holding the guest's mouse button (the view must not refit).
function holding() { return M.down && !!M.mode; }

function guestHidden(guest) {
  var e = guest.exports;
  if (!e) return false;
  if (e.get_cursor_display_count && (e.get_cursor_display_count() | 0) < 0) return true;
  return !!(e.get_cursor && (e.get_cursor() >>> 0) === 0);
}

// The cursor sprite at the guest's cursor. `onGame`: a finger is on the
// game surface now (the sprite is shown only then while the pad is up).
function draw(ctx, env, guest, cfg, v, padUp, onGame) {
  var sp = spot(guest, cfg, v, padUp, onGame);
  if (sp) Cursors.draw(ctx, sp.cur, sp.x, sp.y, sp.u);
}
// Where draw() puts the sprite: {cur, x, y (hotspot on screen), u} or null
// (a retained host gives the cursor its own layer and draws it with drawAt).
function spot(guest, cfg, v, padUp, onGame) {
  if (!v || cfg.hideCursor || guestHidden(guest)) return null;
  if (padUp && !onGame) return null;
  var mx = guest.mouseX | 0, my = guest.mouseY | 0, b = v.src;
  if (mx < b.x || my < b.y || mx >= b.x + b.w || my >= b.y + b.h) return null;
  var cur = guest.cursorImage ? guest.cursorImage() : { shape: 'default' };
  if (!cur) return null;
  return { cur: cur, x: v.x + (mx - b.x) * v.s, y: v.y + (my - b.y) * v.s, u: Math.max(1, v.s) };
}

module.exports = {
  cfgOf: cfgOf, pick: pick, tick: tick, observe: observe, input: input, draw: draw, reset: reset,
  spot: spot, drawAt: function (ctx, cur, x, y, u) { Cursors.draw(ctx, cur, x, y, u); },
  edgeOn: edgeOn, edgePoint: edgePoint,
  holding: holding, guestHidden: guestHidden, _state: M, toGuest: toGuest, moveBy: moveBy,
  TAP_SLOP: TAP_SLOP, DRAG_TAP_MS: DRAG_TAP_MS, LONG_PRESS_MS: LONG_PRESS_MS, TWO_TAP_MS: TWO_TAP_MS,
};
