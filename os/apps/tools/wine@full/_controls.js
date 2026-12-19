// _controls.js -- on-screen game controls for app.wine (a port of the web
// shell's lib/touch-controls.js, drawn by the widget instead of a DOM
// overlay).
//
// The web's look and placement: translucent keys floating over the game in
// the screen corners, in the game's empty margins where they fit (see
// layoutPad). What a program gets comes from the catalog (`controls`, made
// by tools/wine/gen-catalog.js from the web's per-app touchControls):
//
//   dpad     {ways: 4|8, repeat?, joystick?, pos?, row?, up/down/left/right?: [vk...]}
//            repeat: each arrow is a keystroke that auto-repeats while held
//            (the web's "cross": tile games step once per key). Otherwise the
//            keys stay down while the finger does; joystick: the web's round
//            pad, the direction follows the finger, a diagonal holds two.
//            edge: a pad of four arrows that sends no keys but holds the
//            guest's cursor on that side of the picture, for a game whose map
//            scrolls only that way (Caesar III; the web's style 'edge').
//   buttons  [{label, vk: [vk...], char?, tap?, mouse?, pos?, row?, w?, h?}]
//            held while the finger is down; tap: a one-shot keystroke; char
//            also sends that WM_CHAR with the key down; mouse: 1/2 holds
//            that mouse button at the guest's cursor instead; command: posts
//            WM_COMMAND (that id) once per press, a menu item as a button
//            (the web's `command:`, guest.command). pos: bl/br/tl/tr
//            corner; row: 0 at the corner, stacking inward; w/h: CSS px.
//   stick    {pos?, maxSpeed, exp}: the web's mouse joystick, a disc whose
//            tilt is a cursor speed (paddle games: DX-Ball, Jardinains).
//
// Keys go through guest.key(), the path the hardware keyboard uses, so
// WM_KEYDOWN/UP and GetAsyncKeyState both see them. As on the web, every key
// stays down at least MIN_HOLD_MS: a quick tap would otherwise be down and up
// between two polls of a game that reads the key state.
//
// Touch: a finger that has not moved yet is reported to no onInput, so what
// the controls hold is read every render from the live fingers: every one
// from env.touches() (steer and fire at once, as on the web), or on a host
// without it the input kernel's one finger, fingerDown(). Each finger
// belongs to the control it landed on. onInput only settles what no render
// saw -- a tap shorter than a frame is still one keystroke -- and keeps the
// gesture away from the guest's mouse.
'use strict';

var REPEAT_DELAY_MS = 300, REPEAT_MS = 150, MIN_HOLD_MS = 100;
var VK_LEFT = 0x25, VK_UP = 0x26, VK_RIGHT = 0x27, VK_DOWN = 0x28;

// Ours until the pinned site data says the same (site after v779): Caesar III
// has no scroll keys, so the joystick's arrows did nothing.
var LOCAL = { caesar3_demo: { dpad: { ways: 8, edge: true, pos: 'bl' } },
  blobby_volley: { dpad: { ways: 4, joystick: true, sideways: true, pos: 'bl', up: [38], down: [40], left: [65], right: [68] } } };
function specOf(app) {
  var c = app && app.controls || null, loc = c && LOCAL[app.id];
  if (!loc) return c;
  var out = {}, k;
  for (k in c) out[k] = c[k];
  for (k in loc) out[k] = loc[k];
  return out;
}

// Programs without catalog controls get this when the user turns the pad on.
var DEFAULT = { dpad: { ways: 4, repeat: true },
  buttons: [{ label: 'Enter', vk: [13], char: 13, tap: true }, { label: 'Esc', vk: [27], tap: true },
    { label: 'Space', vk: [32], char: 32, tap: true }] };

// Live state, one per process like the guest. Every finger on the pad has
// its own entry in P.f (keyed by finger id): the control it landed on, what
// it means now and what it holds. Keys and mouse buttons are counted, as on
// the web: two fingers can hold one key (a dpad diagonal and a spare arrow)
// and the guest hears it come up only when the last one lets go.
var P = { f: {}, held: {}, mouse: {}, down: {}, upAt: {}, endAt: {}, kgid: -2, doneGid: -1, stickAt: 0, rem: [0, 0], edge: null };

function now() { return Date.now(); }

function dirVks(spec, dir) {
  var d = spec.dpad || {};
  if (d[dir] && d[dir].length) return d[dir];
  return [{ up: VK_UP, down: VK_DOWN, left: VK_LEFT, right: VK_RIGHT }[dir]];
}

// The keys a point on the pad means: none in the middle, one arrow (4-way),
// or up to two (8-way diagonals). Same sectors as the web's dpadKeys().
function padKeys(spec, band, x, y) {
  var d = band.dpad, dx = x - d.cx, dy = y - d.cy;
  if (dx * dx + dy * dy < d.dead * d.dead) return [];
  var dirs = [];
  if ((spec.dpad.ways || 4) === 4) {
    if (Math.abs(dx) >= Math.abs(dy)) dirs.push(dx < 0 ? 'left' : 'right');
    else dirs.push(dy < 0 ? 'up' : 'down');
  } else {
    var a = Math.atan2(dy, dx) * 180 / Math.PI;      // 0 = right, 90 = down
    var sec = ((Math.round(a / 45) % 8) + 8) % 8;
    var map = [['right'], ['right', 'down'], ['down'], ['down', 'left'], ['left'], ['left', 'up'], ['up'], ['up', 'right']];
    dirs = map[sec];
  }
  var out = [];
  dirs.forEach(function (dir) { dirVks(spec, dir).forEach(function (vk) { out.push(vk); }); });
  return out;
}

// The joystick's keys (the web's stickKeys(), lib/touch-controls.js). Its
// middle is where the thumb landed (F.ox, F.oy), not the middle of the disc,
// so resting a thumb on it never moves anything. A direction starts
// JOY_START px away and lets go at JOY_STOP, and turns only a little past the
// line between two directions: a thumb on an edge cannot flicker a key. Past
// JOY_REACH the middle follows the thumb, so turning back is always as near.
// `sideways` (Blobby): left and right win unless the thumb is nearly upright.
var JOY_START = 23, JOY_STOP = 15, JOY_REACH = 43;
var JOY_DIRS = [['right'], ['right', 'down'], ['down'], ['down', 'left'], ['left'], ['left', 'up'], ['up'], ['up', 'right']];
function joyKeys(spec, band, F) {
  var c = band.c, dx = F.x - F.ox, dy = F.y - F.oy, m = Math.sqrt(dx * dx + dy * dy), reach = JOY_REACH * c;
  if (m > reach) {
    dx *= reach / m; dy *= reach / m;
    F.ox = F.x - dx; F.oy = F.y - dy; m = reach;
  }
  var was = F.dir == null ? -1 : F.dir;
  if (m < (was < 0 ? JOY_START : JOY_STOP) * c) { F.dir = -1; return []; }
  if ((spec.dpad.ways || 4) === 4) {
    var lean = (spec.dpad.sideways ? 2 : 1) * (was < 0 ? 1 : was % 4 ? 0.8 : 1.25);
    F.dir = Math.abs(dy) > lean * Math.abs(dx) ? (dy > 0 ? 2 : 6) : (dx > 0 ? 0 : 4);
  } else {
    var a = Math.atan2(dy, dx) * 4 / Math.PI;        // eighths of a turn, 2 = down
    var off = was < 0 ? 9 : Math.abs(((a - was) % 8 + 12) % 8 - 4);
    if (off > 0.7) F.dir = (Math.round(a) + 8) % 8;
  }
  var out = [];
  JOY_DIRS[F.dir].forEach(function (dir) { dirVks(spec, dir).forEach(function (vk) { out.push(vk); }); });
  return out;
}

// ---- keys -------------------------------------------------------------------
function flushUp(guest, vk) {
  if (P.upAt[vk] == null) return;
  delete P.upAt[vk];
  if (guest) guest.key(vk, false, 0, false);
}
function keyDown(guest, vk, ch) {
  flushUp(guest, vk);
  P.down[vk] = now();
  guest.key(vk, true, ch || 0, false);
}
function keyUp(guest, vk) {
  var t = P.down[vk];
  if (t == null) return;
  delete P.down[vk];
  var left = MIN_HOLD_MS - (now() - t);
  if (left > 0) { P.upAt[vk] = now() + left; return; }
  guest.key(vk, false, 0, false);
}
function hold(guest, vk, ch) {
  P.held[vk] = (P.held[vk] || 0) + 1;
  if (P.held[vk] === 1) keyDown(guest, vk, ch);
}
function unhold(guest, vk) {
  var n = P.held[vk] || 0;
  if (n <= 1) { delete P.held[vk]; if (n === 1) keyUp(guest, vk); }
  else P.held[vk] = n - 1;
}
// One keystroke; a key another finger holds is already down.
function pulse(guest, vks, ch) {
  vks.forEach(function (vk, i) {
    if (P.held[vk]) return;
    keyDown(guest, vk, i === 0 ? ch : 0); keyUp(guest, vk);
  });
}

// The edge pad: while arrows are held (`keys`), the guest's cursor sits on
// those sides of the picture (the middle of the other axis); letting go puts
// it back where it was, inside the sides, unless a finger or a mouse has
// moved it since. A tap lasts MIN_HOLD_MS, like a key.
var EDGE_BACK = 8;
function holdEdge(guest, keys) {
  var E = P.edge, b = guest.view && guest.view.src, x = guest.mouseX | 0, y = guest.mouseY | 0;
  function on(vk) { return keys.indexOf(vk) >= 0 ? 1 : 0; }
  var dx = on(VK_RIGHT) - on(VK_LEFT), dy = on(VK_DOWN) - on(VK_UP);
  if (!dx && !dy) {
    if (!E || now() - E.at < MIN_HOLD_MS) return;
    P.edge = null;
    if (x === E.x && y === E.y) guest.pointerMove(E.backX, E.backY, null, true);
    return;
  }
  if (!b) return;
  function inside(v, start, size) { return Math.min(Math.max(v, start + EDGE_BACK), start + size - 1 - EDGE_BACK); }
  function side(d, start, size) { return d < 0 ? start : d > 0 ? start + size - 1 : start + (size >> 1); }
  if (!E) E = P.edge = { at: now(), backX: inside(x, b.x, b.w), backY: inside(y, b.y, b.h) };
  E.x = side(dx, b.x, b.w); E.y = side(dy, b.y, b.h);
  // An appearance, not travel: DirectInput must not see the jump.
  if (x !== E.x || y !== E.y) guest.pointerMove(E.x, E.y, null, true);
}

// Mouse buttons press at the guest's cursor, wherever the finger is: the
// web's _mouseButton (Blobby jumps, DX-Ball launches).
function mouseDown(guest, b) {
  P.mouse[b] = (P.mouse[b] || 0) + 1;
  if (P.mouse[b] === 1) guest.pointerDown(guest.mouseX | 0, guest.mouseY | 0, b);
}
function mouseUp(guest, b) {
  var n = P.mouse[b] || 0;
  if (n <= 1) { delete P.mouse[b]; if (n === 1) guest.pointerUp(guest.mouseX | 0, guest.mouseY | 0, b); }
  else P.mouse[b] = n - 1;
}

// What a finger lets go of: its held keys, its mouse button. A finger on
// the swipe field that never travelled far enough was a tap: the guest gets
// the click the picture would have (the web's swipe field does the same).
function release(guest, F) {
  if (!F) return;
  if (guest && F.zone === 'wine_pad_swipe' && !F.fired && F.x != null) clickAt(guest, F.x, F.y);
  if (guest) {
    (F.keys || []).forEach(function (vk) { unhold(guest, vk); });
    if (F.mouse) mouseUp(guest, F.mouse);
  }
  F.keys = []; F.mouse = 0; F.cur = null; F.repeatAt = 0;
  P.endAt[F.zone] = now();
}

// What a finger on `zone` (at x, y) should hold, and whether it repeats.
// An arrow zone means its own arrow while the finger is on it (or when an
// injected tap has no position); a finger that slid off, or one on the pad's
// corners, means the direction it points from the middle.
var ARROWS = { wine_pad_up: [1, 0, 'up'], wine_pad_left: [0, 1, 'left'], wine_pad_right: [2, 1, 'right'], wine_pad_down: [1, 2, 'down'] };
function isDpad(zone) { return zone === 'wine_pad_dpad' || !!ARROWS[zone]; }
function want(spec, band, zone, x, y) {
  if (isDpad(zone)) {
    if (!spec.dpad || !band.dpad) return null;
    var a = ARROWS[zone], d = band.dpad, k = band.k, keys;
    if (d.joystick) keys = [];   // a push, which tick() follows; a tap is none
    else if (a && (!(x || y) || (x >= d.x + a[0] * k && x < d.x + (a[0] + 1) * k &&
                            y >= d.y + a[1] * k && y < d.y + (a[1] + 1) * k))) keys = dirVks(spec, a[2]);
    else keys = padKeys(spec, band, x, y);
    return { keys: keys, repeat: !!spec.dpad.repeat, tap: false, ch: 0, mouse: 0, edge: !!spec.dpad.edge };
  }
  if (zone === 'wine_pad_stick') return spec.stick && band.stick ? { keys: [], stick: true, mouse: 0 } : null;
  if (zone === 'wine_pad_swipe') return spec.swipes && band.swipe ? { keys: [], swipe: true, mouse: 0 } : null;
  if (zone.indexOf('wine_pad_z') === 0) {
    var z = spec.zones && spec.zones[+zone.slice('wine_pad_z'.length)];
    if (!z) return null;
    return { keys: z.mouse ? [] : z.vk.slice(), repeat: false, tap: false, ch: 0, mouse: z.mouse || 0 };
  }
  var b = spec.buttons && spec.buttons[+zone.slice('wine_pad_b'.length)];
  if (!b) return null;
  if (b.mouse) return { keys: [], repeat: false, tap: false, ch: 0, mouse: b.mouse };
  // A command button is a one-shot, as on the web: there is no held WM_COMMAND.
  if (b.command != null) return { keys: [], repeat: false, tap: true, ch: 0, mouse: 0, command: b.command };
  return { keys: b.vk.slice(), repeat: false, tap: !!b.tap, ch: b.char || 0, mouse: 0 };
}

function same(a, b) {
  if (a.length !== b.length) return false;
  for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function isPad(id) { return typeof id === 'string' && id.indexOf('wine_pad_') === 0; }

// The control under a point, by the band as last drawn: what a finger from
// env.touches() landed on (the engine's hit zones only name the first
// finger's).
function zoneAt(band, x, y) {
  if (!band) return '';
  var i, it;
  for (i = 0; i < band.items.length; i++) {
    it = band.items[i];
    if (x >= it.x && x < it.x + it.w && y >= it.y && y < it.y + it.h) return 'wine_pad_b' + it.i;
  }
  var st = band.stick;
  if (st && x >= st.x && x < st.x + st.s && y >= st.y && y < st.y + st.s) return 'wine_pad_stick';
  var d = band.dpad;
  if (d && x >= d.x && x < d.x + d.s && y >= d.y && y < d.y + d.s) {
    if (!d.joystick) {
      var cx = Math.floor((x - d.x) / band.k), cy = Math.floor((y - d.y) / band.k);
      for (var z in ARROWS) if (ARROWS[z][0] === cx && ARROWS[z][1] === cy) return z;
    }
    return 'wine_pad_dpad';
  }
  // Under the corner controls: the zones (a later one on top, as in the
  // web's DOM), then the swipe field.
  for (i = (band.zones || []).length - 1; i >= 0; i--) {
    it = band.zones[i];
    if (x >= it.x && x < it.x + it.w && y >= it.y && y < it.y + it.h) return 'wine_pad_z' + it.i;
  }
  var sw = band.swipe;
  if (sw && x >= sw.x && x < sw.x + sw.w && y >= sw.y && y < sw.y + sw.h) return 'wine_pad_swipe';
  return '';
}

// Every finger on the pad, by finger id. `touches` is env.touches() (all of
// them, a finger's control is the one under where it went down) or null on a
// host that reports one finger: then `finger` is fingerDown(env), named by the
// engine's hit zone.
function fingers(band, touches, finger) {
  if (touches) return touches.map(function (t) {
    return { id: t.id, x: t.x, y: t.y, x0: t.x0, y0: t.y0, hit: zoneAt(band, t.x0, t.y0), multi: true };
  });
  return finger ? [finger] : [];
}

// The mouse stick: the finger's tilt from the middle is a cursor speed, the
// web's curve (a dead middle, then ((tilt - dead) / (1 - dead)) ^ exp of
// maxSpeed guest px/s), so a paddle can creep or cross the field.
function stickMove(guest, spec, band, f, t) {
  // Frames here can be 50 ms apart (the A142 at 20 fps): the web caps a step
  // at 32 ms for its 60 Hz frames, this at 100.
  var st = band.stick, dt = P.stickAt ? Math.min(100, Math.max(0, t - P.stickAt)) / 1000 : 0;
  P.stickAt = t;
  var dx = f.x - st.cx, dy = f.y - st.cy, dist = Math.sqrt(dx * dx + dy * dy);
  var radius = Math.max(1, st.s / 2 - 20 * band.c), tilt = Math.min(1, dist / radius), dead = 0.15;
  var speed = tilt <= dead ? 0 : Math.pow((tilt - dead) / (1 - dead), spec.stick.exp || 3);
  if (!speed || !dist) { P.rem = [0, 0]; return; }
  var v = guest.view, b = v && v.src, max = spec.stick.maxSpeed || 900;
  var ex = dx / dist * speed * max * dt + P.rem[0], ey = dy / dist * speed * max * dt + P.rem[1];
  var ix = Math.trunc(ex), iy = Math.trunc(ey);
  P.rem = [ex - ix, ey - iy];
  if (!ix && !iy) return;
  var nx = (guest.mouseX | 0) + ix, ny = (guest.mouseY | 0) + iy;
  if (b) { nx = Math.max(b.x, Math.min(b.x + b.w - 1, nx)); ny = Math.max(b.y, Math.min(b.y + b.h - 1, ny)); }
  // DirectInput gets the step the cursor made (the web's directDx).
  var ox = guest.mouseX | 0, oy = guest.mouseY | 0;
  guest.pointerMove(nx, ny, { dx: nx - ox, dy: ny - oy });
}

// The swipe field: one arrow keystroke per swipe, once the finger has
// travelled SWIPE_PX (CSS px) from where it landed, the long axis deciding.
var SWIPE_PX = 30;
function swipeMove(guest, band, F, f) {
  if (F.fired) return;
  if (F.x0 == null) { F.x0 = f.x0 != null ? f.x0 : f.x; F.y0 = f.y0 != null ? f.y0 : f.y; }
  var dx = f.x - F.x0, dy = f.y - F.y0;
  if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE_PX * band.u) return;
  F.fired = true;
  var vk = Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? VK_RIGHT : VK_LEFT) : (dy > 0 ? VK_DOWN : VK_UP);
  pulse(guest, [vk], 0);
}
// A left click at screen point (x, y) on the guest's picture.
function clickAt(guest, x, y) {
  var v = guest.view;
  if (!v || !v.src || !(v.s > 0)) return;
  var gx = Math.floor(v.src.x + (x - v.x) / v.s), gy = Math.floor(v.src.y + (y - v.y) / v.s);
  guest.pointerDown(gx, gy, 1);
  guest.pointerUp(gx, gy, 1);
}

// Once per render: follow every finger, run the repeat clocks, deliver
// deferred releases. `list` is fingers() (or a test's stand-ins). F.cur is
// what the finger means (the arrows under it), F.keys what it physically
// holds: a repeating arrow or a one-shot holds nothing between keystrokes.
function tick(guest, spec, band, list) {
  if (!guest) { reset(); return; }
  var t = now(), seen = {}, stick = false, edge = [];
  (list || []).forEach(function (f) {
    if (!band || !f || (!f.multi && f.id === P.doneGid)) return;
    var F = P.f[f.id];
    // A finger belongs to the control it landed on, as on the web.
    if (!F) {
      if (!isPad(f.hit)) return;
      F = P.f[f.id] = { zone: f.hit, cur: null, keys: [], mouse: 0, repeatAt: 0,
        ox: f.x0 != null ? f.x0 : f.x, oy: f.y0 != null ? f.y0 : f.y };
      if (!f.multi) P.kgid = f.id;
    }
    seen[f.id] = true;
    F.x = f.x; F.y = f.y;
    var w = want(spec, band, F.zone, f.x, f.y);
    if (!w) { release(guest, F); return; }
    if (isDpad(F.zone) && band.dpad.joystick) w.keys = joyKeys(spec, band, F);
    if (w.stick) { stick = true; stickMove(guest, spec, band, f, t); F.cur = []; return; }
    if (w.swipe) { swipeMove(guest, band, F, f); return; }
    if (w.mouse) { if (!F.mouse) { F.mouse = w.mouse; mouseDown(guest, w.mouse); } F.cur = []; return; }
    if (w.command != null) { if (F.cur === null) guest.command(w.command); F.cur = []; return; }
    if (w.edge) { F.cur = w.keys; edge = edge.concat(w.keys); return; }
    if (!F.cur || !same(F.cur, w.keys)) {
      (F.keys || []).forEach(function (vk) { unhold(guest, vk); });
      F.keys = []; F.repeatAt = 0;
      var first = F.cur === null;
      F.cur = w.keys;
      if (w.tap) {
        if (first) pulse(guest, w.keys, w.ch);
      } else if (w.repeat) {
        pulse(guest, w.keys, w.ch);
        F.repeatAt = w.keys.length ? t + REPEAT_DELAY_MS : 0;
      } else {
        F.keys = w.keys.slice();
        w.keys.forEach(function (vk, i) { hold(guest, vk, i === 0 ? w.ch : 0); });
      }
    } else if (F.repeatAt && t >= F.repeatAt) {
      pulse(guest, F.cur, 0);
      F.repeatAt = t + REPEAT_MS;
    }
  });
  for (var id in P.f) if (!seen[id]) { release(guest, P.f[id]); delete P.f[id]; }
  holdEdge(guest, edge);
  if (!stick) { P.stickAt = 0; P.rem = [0, 0]; }
  for (var k in P.upAt) if (t >= P.upAt[k]) flushUp(guest, +k);
}

// Whether some finger holds `zone` now.
function held(zone) {
  for (var id in P.f) if (P.f[id].zone === zone) return P.f[id];
  return null;
}

// A gesture event for a pad zone (or one that started on it). Returns true
// when it was ours: the guest's mouse must not see it. With env.touches() the
// fingers alone say what is held; the events only add a tap shorter than a
// frame, which no render saw.
function input(guest, spec, band, ev, input, finger, multi) {
  var id = input.hit || input.held || ev.pressed || input.pressed || '';
  var kind = ev.kind || input.kind;
  var touch = (ev.touch && ev.touch.gestureId != null ? ev.touch : input.touch) || {};
  var gid = touch.gestureId != null ? touch.gestureId : -2;
  if (isPad(id)) P.kgid = gid;
  else if (gid !== P.kgid || gid === -2) return false;
  // Some hosts report a hold while the finger is still down: that is not
  // the end of the press.
  if (kind === 'hold' && finger && finger.id === gid) return true;
  if (kind === 'tap' || kind === 'hold' || kind === 'dragend' || kind === 'swipe' || kind === 'cancel') {
    // A tap that came and went between two frames was never seen held:
    // it is still one keystroke (or click).
    if ((kind === 'tap' || kind === 'hold') && isPad(id) && guest && band && !held(id) &&
        now() - (P.endAt[id] || 0) > 250) {
      var w = want(spec, band, id, touch.x | 0, touch.y | 0);
      if (w && w.swipe) clickAt(guest, touch.x | 0, touch.y | 0);
      else if (w && w.mouse) { mouseDown(guest, w.mouse); mouseUp(guest, w.mouse); }
      else if (w && w.command != null) guest.command(w.command);
      else if (w && w.edge) holdEdge(guest, w.keys);   // the next ticks let go
      else if (w && w.keys.length) pulse(guest, w.keys, w.ch);
    }
    if (!multi) {
      for (var f in P.f) { release(guest, P.f[f]); delete P.f[f]; }
      P.doneGid = gid;
    }
  }
  return true;
}

function reset() {
  P.f = {}; P.held = {}; P.mouse = {}; P.down = {}; P.upAt = {}; P.endAt = {}; P.stickAt = 0; P.rem = [0, 0];
  P.edge = null;
}

// ---- layout + drawing -------------------------------------------------------
// The web's look (lib/touch-controls.js CSS), in CSS px times env.scale:
// translucent dark keys that float over the game and read over a bright
// board and a black playfield alike. Arrows 56 px in a 168 px cross, radius
// 14 (the edge pad's 50 in 150); the joystick a 140 px disc with a 54 px nub; buttons 58 px pills with
// 18 px side padding and 15 px semibold text; 12 px between controls; the
// corners inset 18 px (16 px at the top). Held: a white wash and a 92-94 %
// scale.
var CSS = {
  key: [18, 20, 26, 0.30], keyEdge: [220, 220, 215, 0.16],
  down: [255, 255, 255, 0.30], downEdge: [255, 255, 255, 0.55],
  text: [220, 220, 215, 0.72], textShadow: [0, 0, 0, 0.4],
  disc: [18, 20, 26, 0.26], discEdge: [220, 220, 215, 0.14],
  // The edge pad's keys, over a backing plate: it always lies on the map.
  padKey: [220, 220, 215, 0.14], padKeyEdge: [220, 220, 215, 0.28], padText: [230, 230, 225, 0.85],
  nub: [220, 220, 215, 0.28], nubDown: [255, 255, 255, 0.52],
  zoneEdge: [255, 255, 255, 0.10], zoneDown: [255, 255, 255, 0.12],
  caption: [255, 255, 255, 0.62], textOnLight: [18, 20, 26, 0.85], downOnLight: [18, 20, 26, 0.62],
};
function hex2(n) { n = Math.max(0, Math.min(255, n | 0)); return (n < 16 ? '0' : '') + n.toString(16); }
function paint(ctx, c) { ctx.setColor('#' + hex2(c[0]) + hex2(c[1]) + hex2(c[2])); ctx.setAlpha(c[3]); }

// A tablet (short side TABLET_MIN CSS px or more) is held by the middle of
// its sides, so the bottom corners are out of the thumbs' reach. There the
// bottom clusters of a game played on the pad are TABLET_SIZE times bigger,
// TABLET_INSET from the edge and centred at thumb height, a share of the
// screen: TABLET_LAND / TABLET_PORT. Played on the pad: a direction
// control, or buttons under both thumbs (Elasto Mania). A mouse game's spare
// keys (Diablo's Esc / Map / Items) stay in their corner.
var TABLET_MIN = 600, TABLET_SIZE = 1.2, TABLET_INSET = 28, TABLET_LAND = 0.6, TABLET_PORT = 0.72;
function thumbPlay(spec) {
  function at(pos) { return (spec.buttons || []).some(function (b) { return (b.pos || 'br') === pos && !b.board && !b.chip; }); }
  return !!(spec.dpad || spec.stick || (at('bl') && at('br')));
}

// Where the controls go: the web's four corner clusters over the usable
// screen `area`. Each corner stacks rows (row 0 at the corner, then inward,
// 12 px apart); a row lays its controls side by side, from the screen edge.
// With a picture rect `pic` and a landscape screen, a bottom cluster moves
// into the empty gutter beside the picture, centred when it fits and
// against the bezel when it does not (the web's _centerCornersInGutters);
// on a portrait screen the bottom corners are already the margin below the
// picture. -> {u, c, k, dpad?, items: [{x, y, w, h, label, i}], top}; c is
// u, or on a tablet the bigger px of the bottom clusters' controls.
function layoutPad(ctx, env, spec, area, pic) {
  var u = env.scale || 1, tablet = Math.min(env.w, env.h) >= TABLET_MIN * u && thumbPlay(spec);
  var c = tablet ? u * TABLET_SIZE : u, gap = 12 * u;
  var corners = { bl: [], br: [], tl: [], tr: [] };
  function put(pos, row, w) {
    var rows = corners[pos] || corners.bl;
    row = row | 0;
    while (rows.length <= row) rows.push([]);
    rows[row].push(w);
  }
  var band = { u: u, c: c, k: (spec.dpad && spec.dpad.edge ? 50 : 56) * c, items: [], dpad: null, stick: null, zones: [], swipe: null, captions: [],
    top: area.y + area.h };
  var landscape = area.w > area.h;
  // What zones and board buttons hang off: the picture, or with zonesOnCrop
  // the table inside it (the web's mobileCrop, fractions of the picture).
  var app = pic && spec.crop ? { x: pic.x + spec.crop.x * pic.w, y: pic.y + spec.crop.y * pic.h,
    w: spec.crop.w * pic.w, h: spec.crop.h * pic.h } : pic;
  if (app) {
    (spec.zones || []).forEach(function (z, i) {
      var r = z.rect;
      band.zones.push({ x: Math.round(app.x + r.x * app.w), y: Math.round(app.y + r.y * app.h),
        w: Math.round(r.w * app.w), h: Math.round(r.h * app.h), i: i, label: z.label || '' });
      // A caption names an invisible zone from the letterbox right under
      // the picture, never on it, and not at all in landscape or without
      // room (the web's _layoutCaptions).
      // Under the picture, which on a panned view can reach past the table;
      // not on the desktop, where icon labels lie under the window.
      if (z.caption && !landscape && !pic.desktop && area.y + area.h - (pic.y + pic.h) >= (8 + 16) * u)
        band.captions.push({ text: z.caption, x: app.x + (z.captionX != null ? z.captionX : r.x + r.w / 2) * app.w,
          y: pic.y + pic.h + 8 * u });
    });
    if (spec.swipes) band.swipe = { x: Math.round(pic.x), y: Math.round(pic.y), w: Math.round(pic.w), h: Math.round(pic.h) };
  }
  if (spec.dpad) {
    var ds = spec.dpad.joystick ? 140 * c : 3 * band.k;
    put(spec.dpad.pos || 'bl', spec.dpad.row, { w: ds, h: ds, dpad: true });
  }
  if (spec.stick) put(spec.stick.pos || 'bl', 0, { w: 112 * c, h: 112 * c, stick: true });
  ctx.setFont(Math.round(15 * u));
  (spec.buttons || []).forEach(function (b, i) {
    var pos = (landscape && b.lpos) || b.pos || 'br', s = b.board || pos[0] === 't' ? u : c;
    var tw = b.icon ? 0 : ctx.measureText(b.label).width * s / u;
    // The web's min-width / height (Crimsonland's 96 px Fire); a `size`
    // button is round, a chip a 40 px utility pill.
    var bw = Math.max(58 * s, tw + 36 * s, (b.w || 0) * s), bh = b.h ? Math.max(44, b.h) * s : 58 * s;
    if (b.size) bw = bh = b.size * s;
    else if (b.chip) { bh = 40 * s; bw = b.icon ? 40 * s : Math.max(40 * s, tw + 20 * s); }
    if (b.board) {
      if (!app) return;
      // On the picture's corner, at the web's measured circle (fit).
      var corner = b.pos || 'tl', left = corner[1] === 'l', top = corner[0] === 't', sz = bw, bx, by;
      if (b.fit && b.fit.r > 0) {
        sz = Math.max(40 * u, Math.min(2 * b.fit.r * app.w, bw));
        bx = app.x + (left ? b.fit.cx : 1 - b.fit.cx) * app.w - sz / 2;
        by = app.y + (top ? b.fit.cy : 1 - b.fit.cy) * app.h - sz / 2;
        bx = left ? Math.max(app.x, bx) : Math.min(app.x + app.w - sz, bx);
        by = top ? Math.max(app.y, by) : Math.min(app.y + app.h - sz, by);
      } else {
        bx = left ? app.x + 6 * u : app.x + app.w - 6 * u - sz;
        by = top ? app.y + 6 * u : app.y + app.h - 6 * u - sz;
      }
      band.items.push({ x: Math.round(bx), y: Math.round(by), w: Math.round(sz), h: Math.round(sz), label: b.label,
        icon: b.icon, i: i, round: true });
      return;
    }
    put(pos, b.row, { w: bw, h: bh, label: b.label, icon: b.icon, i: i, round: !!b.size, s: s });
  });
  Object.keys(corners).forEach(function (pos) {
    var rows = corners[pos].filter(function (r) { return r.length; });
    if (!rows.length) return;
    var right = pos[1] === 'r', bottom = pos[0] === 'b';
    var rw = rows.map(function (r) { return r.reduce(function (s, w) { return s + w.w; }, 0) + gap * (r.length - 1); });
    var rh = rows.map(function (r) { return Math.max.apply(null, r.map(function (w) { return w.h; })); });
    var contentW = Math.max.apply(null, rw);
    var inset = (tablet && bottom ? TABLET_INSET : 18) * u;
    var x0 = right ? area.x + area.w - inset - contentW : area.x + inset;
    if (bottom && landscape && pic) {
      var gutter = right ? area.x + area.w - (pic.x + pic.w) : pic.x - area.x;
      if (gutter > 0) {
        if (contentW <= gutter) x0 = right ? pic.x + pic.w + (gutter - contentW) / 2 : area.x + (gutter - contentW) / 2;
        else if (!tablet) x0 = right ? area.x + area.w - contentW : area.x;
      }
    }
    var y = bottom ? area.y + area.h - 18 * u : area.y + 16 * u;
    if (tablet && bottom) {
      // Clear of the top row (a corner cluster, the close button's chips).
      var stackH = rh.reduce(function (s, h) { return s + h; }, 0) + gap * (rows.length - 1);
      var want = area.y + area.h * (landscape ? TABLET_LAND : TABLET_PORT) + stackH / 2;
      // In portrait the picture is fitted above the controls: leave it the
      // height it needs at the full width (by its shape, not its size now,
      // which follows the controls).
      if (!landscape && pic && !pic.desktop) want = Math.max(want, area.y + area.w * pic.h / pic.w + gap + stackH);
      y = Math.min(y, Math.max(want, area.y + (16 + 58) * u + gap + stackH));
    }
    rows.forEach(function (r, ri) {
      var rowY = bottom ? y - rh[ri] : y;
      var x = right ? x0 + contentW : x0;
      r.forEach(function (w) {
        var wx = right ? x - w.w : x;
        var wy = rowY + (rh[ri] - w.h);           // align-items: flex-end
        if (w.stick) {
          band.stick = { x: Math.round(wx), y: Math.round(wy), s: w.w, cx: wx + w.w / 2, cy: wy + w.w / 2 };
        } else if (w.dpad) {
          band.dpad = { x: Math.round(wx), y: Math.round(wy), s: w.w, cx: wx + w.w / 2, cy: wy + w.w / 2,
            dead: 20 * c, joystick: !!spec.dpad.joystick, edge: !!spec.dpad.edge };
        } else {
          band.items.push({ x: Math.round(wx), y: Math.round(wy), w: Math.round(w.w), h: Math.round(w.h), label: w.label,
            icon: w.icon, i: w.i, round: w.round, s: w.s });
        }
        band.top = Math.min(band.top, wy);
        x = right ? x - w.w - gap : x + w.w + gap;
      });
      y = bottom ? y - rh[ri] - gap : y + rh[ri] + gap;
    });
  });
  band.top = Math.floor(band.top);
  return band;
}

// One key: a rounded translucent plate, sunk to `shrink` of its size while
// held. Returns the rect it drew (for the label).
// Whether the backdrop under a control is light (the phone's white margin
// below the picture): there the web's white wash does not show, so a held
// key darkens instead. One pixel, read before the control is drawn.
function lightAt(ctx, x, y) {
  if (!ctx.getImageData) return false;
  var d = ctx.getImageData(Math.max(0, Math.round(x)), Math.max(0, Math.round(y)), 1, 1);
  var p = d && d.data;
  return !!p && p.length >= 3 && (p[0] * 0.3 + p[1] * 0.59 + p[2] * 0.11) > 160;
}

function plate(ctx, x, y, w, h, r, on, shrink, u, light, pad) {
  if (on && light) {
    var dw0 = w * (1 - shrink) / 2, dh0 = h * (1 - shrink) / 2;
    x += dw0; y += dh0; w -= 2 * dw0; h -= 2 * dh0; r *= shrink;
    r = Math.min(r, h / 2, w / 2);
    paint(ctx, CSS.downOnLight);
    ctx.fillRoundRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h), Math.round(r));
    return { x: x, y: y, w: w, h: h };
  }
  if (on) {
    var dw = w * (1 - shrink) / 2, dh = h * (1 - shrink) / 2;
    x += dw; y += dh; w -= 2 * dw; h -= 2 * dh; r *= shrink;
  }
  r = Math.min(r, h / 2, w / 2);
  paint(ctx, on ? CSS.down : pad ? CSS.padKey : CSS.key);
  ctx.fillRoundRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h), Math.round(r));
  paint(ctx, on ? CSS.downEdge : pad ? CSS.padKeyEdge : CSS.keyEdge);
  ctx.setLineWidth(Math.max(1, Math.round(u)));
  ctx.beginPath(); ctx.roundRect(Math.round(x) + 0.5, Math.round(y) + 0.5, Math.round(w) - 1, Math.round(h) - 1, Math.round(r)); ctx.stroke();
  return { x: x, y: y, w: w, h: h };
}
// `dark`: the key rests on a light backdrop, where the web's pale text
// would vanish; it is drawn dark and without the shadow.
function label(ctx, text, r, px, u, maxW, dark, pad) {
  ctx.setFont(px); ctx.setTextAlign('center'); ctx.setTextBaseline('middle');
  var cx = r.x + r.w / 2, cy = r.y + r.h / 2;
  if (!dark) { paint(ctx, CSS.textShadow); ctx.fillText(text, cx, cy + u, maxW); }
  paint(ctx, dark ? CSS.textOnLight : pad ? CSS.padText : CSS.text);
  ctx.fillText(text, cx, cy, maxW);
  ctx.fillText(text, cx + Math.max(1, u / 2), cy, maxW);  // 600 weight
  ctx.setTextAlign('left'); ctx.setTextBaseline('top');
}

// Which arrows are lit right now (the fingers' meaning, held or repeating).
function litDirs(spec) {
  var on = {}, cur = [];
  for (var id in P.f) if (isDpad(P.f[id].zone)) cur = cur.concat(P.f[id].cur || []);
  ['up', 'down', 'left', 'right'].forEach(function (dir) {
    dirVks(spec, dir).forEach(function (vk) { if (cur.indexOf(vk) >= 0) on[dir] = true; });
  });
  return on;
}
// The finger on a round control (dpad joystick or mouse stick), if any.
function onDisc(test) {
  for (var id in P.f) if (test(P.f[id].zone)) return P.f[id];
  return null;
}

// A round control: the disc, and a nub that follows finger F inside it.
function disc(ctx, cx, cy, R, F, nubR, u) {
  paint(ctx, CSS.disc); ctx.fillCircle(cx, cy, R);
  paint(ctx, CSS.discEdge); ctx.setLineWidth(Math.max(1, Math.round(u))); ctx.drawCircle(cx, cy, R);
  var nx = cx, ny = cy;
  if (F && F.x != null) {
    var dx = F.x - cx, dy = F.y - cy, m = Math.sqrt(dx * dx + dy * dy), lim = R - nubR;
    if (m > lim) { dx *= lim / m; dy *= lim / m; }
    nx += dx; ny += dy;
  }
  paint(ctx, F ? CSS.nubDown : CSS.nub); ctx.fillCircle(nx, ny, nubR);
  paint(ctx, CSS.nub); ctx.drawCircle(nx, ny, nubR);
}

// The web's icon names, as glyphs from the font chain.
var ICONS = { 'arrow-left': '←', 'arrow-right': '→', 'arrow-up': '↑', 'arrow-down': '↓', restart: '↻' };

function draw(ctx, env, spec, band) {
  var u = band.u, c = band.c, k = band.k;
  ctx.setAntialias(true);
  // The swipe field and the zones lie under everything else (their hit
  // zones first: a later one wins). Zones are invisible at rest apart from
  // a hairline, washed while held so they can be learned; a mouse zone
  // carries a faint word (Moorhuhn's Reload over the shells).
  if (band.swipe) env.hitZone(band.swipe.x, band.swipe.y, band.swipe.w, band.swipe.h, 'wine_pad_swipe');
  (band.zones || []).forEach(function (z) {
    var id = 'wine_pad_z' + z.i;
    if (held(id)) { paint(ctx, CSS.zoneDown); ctx.fillRect(z.x, z.y, z.w, z.h); }
    paint(ctx, CSS.zoneEdge); ctx.setLineWidth(Math.max(1, Math.round(u)));
    ctx.strokeRect(z.x, z.y, z.w, z.h);
    if (z.label) label(ctx, z.label, z, Math.round(13 * u), u, z.w - 8 * u);
    env.hitZone(z.x, z.y, z.w, z.h, id);
  });
  (band.captions || []).forEach(function (c) {
    ctx.setFont(Math.round(11 * u)); ctx.setTextAlign('center');
    paint(ctx, lightAt(ctx, c.x, c.y) ? CSS.textOnLight : CSS.caption); ctx.fillText(c.text, Math.round(c.x), Math.round(c.y));
    ctx.setTextAlign('left');
  });
  if (band.dpad) {
    var d = band.dpad;
    if (d.joystick) {
      // The nub shows the push: the thumb from where it landed.
      var jf = onDisc(isDpad);
      disc(ctx, d.cx, d.cy, d.s / 2, jf && { x: d.cx + jf.x - jf.ox, y: d.cy + jf.y - jf.oy }, 27 * c, u);
      env.hitZone(d.x, d.y, d.s, d.s, 'wine_pad_dpad');
    } else {
      var lit = litDirs(spec), cells = { up: [1, 0, '▲'], left: [0, 1, '◀'], right: [2, 1, '▶'], down: [1, 2, '▼'] };
      // The whole square (corners = diagonals), then one zone per arrow on
      // top: they are what a test (or VoiceOver) can name.
      env.hitZone(d.x, d.y, d.s, d.s, 'wine_pad_dpad');
      if (d.edge) { paint(ctx, CSS.disc); ctx.fillRoundRect(d.x, d.y, Math.round(d.s), Math.round(d.s), Math.round(34 * c)); }
      Object.keys(cells).forEach(function (dir) {
        var x = d.x + cells[dir][0] * k, y = d.y + cells[dir][1] * k;
        var lt = lightAt(ctx, x + 2, y + 2);
        var r = plate(ctx, x, y, k, k, 14 * c, !!lit[dir], 0.92, u, lt, d.edge);
        label(ctx, cells[dir][2], r, Math.round(20 * c), u, 0, lt && !lit[dir], d.edge);
        env.hitZone(x, y, k, k, 'wine_pad_' + dir);
      });
    }
  }
  if (band.stick) {
    var st = band.stick;
    disc(ctx, st.cx, st.cy, st.s / 2, onDisc(function (z) { return z === 'wine_pad_stick'; }), 22 * c, u);
    env.hitZone(st.x, st.y, st.s, st.s, 'wine_pad_stick');
  }
  band.items.forEach(function (b) {
    var s = b.s || u, id = 'wine_pad_b' + b.i, on = !!held(id), lt = lightAt(ctx, b.x + b.w / 2, b.y + 1);
    var r = plate(ctx, b.x, b.y, b.w, b.h, b.h / 2, on, 0.94, u, lt);
    if (b.icon && ICONS[b.icon]) label(ctx, ICONS[b.icon], r, Math.round(Math.min(22 * s, b.h * 0.5)), u, 0, lt && !on);
    else label(ctx, b.label, r, Math.round(15 * s), u, b.w - 8 * s, lt && !on);
    env.hitZone(b.x, b.y, b.w, b.h, id);
  });
  ctx.setAlpha(1);
  ctx.setAntialias(false);
}

// A small cross for the taskbar toggle.
function glyph(ctx, x, y, s) {
  var t = Math.max(2, Math.round(s / 3));
  ctx.setColor('#000000');
  ctx.fillRect(x + t, y, t, s); ctx.fillRect(x, y + t, s, t);
}

module.exports = {
  DEFAULT: DEFAULT,
  specOf: specOf,
  layout: layoutPad,
  draw: draw,
  tick: tick,
  input: input,
  reset: reset,
  glyph: glyph,
  isPad: isPad,
  fingers: fingers,
  zoneAt: zoneAt,
  _state: P,
};
