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
// The cursor is drawn (draw()) at the guest's cursor position, as big as one
// guest pixel is on screen, and stays where the finger left it. Hidden when
// the program hides its pointer (ShowCursor count < 0, SetCursor(NULL)) or
// paints its own (`mouse.hideCursor`); with the game pad up it shows only
// while a finger is on the game, like the web.
'use strict';

var TAP_SLOP = 10, DRAG_TAP_MS = 400, LONG_PRESS_MS = 550, LONG_PRESS_SLOP = 10;

// The web's arrow (touch-cursor.js SHAPES.default): K outline, W fill.
var ARROW = [
  'K...........', 'KK..........', 'KWK.........', 'KWWK........', 'KWWWK.......',
  'KWWWWK......', 'KWWWWWK.....', 'KWWWWWWK....', 'KWWWWWWWK...', 'KWWWWWWWWK..',
  'KWWWWWKKKKK.', 'KWWKWWK.....', 'KWK.KWWK....', 'KK..KWWK....', 'K....KWWK...',
  '.....KWWK...', '......KWK...', '......KKK...'];

// One gesture at a time (the engine tracks one finger).
var M = {
  gid: -1, mode: '', down: false, button: 1, lastX: 0, lastY: 0, remX: 0, remY: 0,
  lastTapAt: 0, longGid: -1, seenGid: -1, seenAt: 0, pendingUp: 0, last: null,
  hint: false, hintAt: 0,
};

function now() { return Date.now(); }

function reset() {
  M.gid = -1; M.mode = ''; M.down = false; M.lastTapAt = 0; M.longGid = -1;
  M.seenGid = -1; M.pendingUp = 0; M.last = null; M.remX = M.remY = 0;
}

function cfgOf(app, params) {
  var c = {}, src = app && app.mouse || {};
  for (var k in src) c[k] = src[k];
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
  guest.pointerMove(nx, ny);
}

function click(guest, p, button, holdMs) {
  guest.pointerDown(p.x, p.y, button);
  if (holdMs > 0) M.pendingUp = now() + Math.min(holdMs, 500);
  else guest.pointerUp(p.x, p.y, button);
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
  if (nx !== mx || ny !== my) guest.pointerMove(nx, ny);
}

// Once per render: a pending tap release, and the long press (the kernel
// reports a still finger to no onInput on every host, so it is timed here
// off the live finger).
function tick(guest, cfg, v, finger, scale) {
  if (M.pendingUp && now() >= M.pendingUp) flushUp(guest);
  if (!finger || !v || finger.hit !== 'wine_win') return;
  if (M.seenGid !== finger.id) { M.seenGid = finger.id; M.seenAt = now(); }
  if (M.longGid === finger.id || (M.gid === finger.id && M.down)) return;
  var slop = LONG_PRESS_SLOP * (scale || 1);   // the web's CSS pixels
  if (Math.abs(finger.x - finger.x0) > slop || Math.abs(finger.y - finger.y0) > slop) {
    M.longGid = finger.id;   // moved: never a long press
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
  if (M.pendingUp) flushUp(guest);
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
    click(guest, p, right ? 2 : 1, 0);
    edgeRelease(guest, cfg, v);
    return true;
  }
  return false;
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
  if (!v || cfg.hideCursor || guestHidden(guest)) return;
  if (padUp && !onGame) return;
  var mx = guest.mouseX | 0, my = guest.mouseY | 0, b = v.src;
  if (mx < b.x || my < b.y || mx >= b.x + b.w || my >= b.y + b.h) return;
  var u = Math.max(1, v.s), x0 = v.x + (mx - b.x) * v.s, y0 = v.y + (my - b.y) * v.s;
  ctx.save();
  ctx.setAlpha(1);
  for (var r = 0; r < ARROW.length; r++) {
    var row = ARROW[r];
    for (var c = 0; c < row.length; c++) {
      var ch = row.charAt(c);
      if (ch === '.') continue;
      ctx.setColor(ch === 'K' ? '#000000' : '#FFFFFF');
      var x = Math.floor(x0 + c * u), y = Math.floor(y0 + r * u);
      ctx.fillRect(x, y, Math.floor(x0 + (c + 1) * u) - x, Math.floor(y0 + (r + 1) * u) - y);
    }
  }
  ctx.restore();
}

module.exports = {
  cfgOf: cfgOf, pick: pick, tick: tick, input: input, draw: draw, reset: reset,
  holding: holding, guestHidden: guestHidden, _state: M,
  TAP_SLOP: TAP_SLOP, DRAG_TAP_MS: DRAG_TAP_MS, LONG_PRESS_MS: LONG_PRESS_MS,
};
