// dev.winetest@full -- scripted event test for app.wine@full (berrry.wine).
//
// Drives the real app module (apps/tools/wine@full) with synthetic onInput
// events in SCREEN coordinates, so every check goes through the same path a
// finger does: hit zones, the app's touch -> mouse mapping, the desktop zoom
// and window offsets, lib/_wine.js routing, the guest. Asserts on guest state
// (windows, menus, exit) and on guest pixels (a region's hash changed / came
// back), never on timing.
//
//   tools/wine/test-events.sh [WxH]          host runner, prints PASS/FAIL
//   berrry://app.winetest@full?run=all       on a device (results on screen)
//
// Params: run = comma list of scenarios (default all): notepad, winmine, sol,
// ski, window, close, sweep, games, pad, command, mouse, touch2, cursor, icons, desktop, calc, catalog. sync=1 runs everything inside the first render
// (the host runner renders once); otherwise one app frame per render, so a
// device stays responsive. Logs "[winetest] PASS|FAIL <name> <detail>" and a
// final "[winetest] done pass=N fail=M".
var app = require('../../apps/tools/wine@full/index.js');

var T = null;   // the running test: { gen, until, results, zones, env, done }

function log(env, m) { env.log('[winetest] ' + m); }

// ---- the app's env: the real one, with our input, zones and no timers ------
function appEnv(env, params) {
  var a = {};
  for (var k in env) a[k] = env[k];
  a.params = params || {};
  a.state = T.state;
  a.input = { touch: {}, swipe: {}, drag: {} };
  a.timer = function () {}; a.timeout = function () {};
  a.back = function () { T.backs++; };
  a.hitZone = function (x, y, w, h, id) { T.zones.push({ x: x, y: y, w: w, h: h, id: id }); };
  a.showKeyboard = function () {}; a.hideKeyboard = function () {};
  return a;
}
function zoneAt(x, y) {
  for (var i = T.zones.length - 1; i >= 0; i--) {
    var z = T.zones[i];
    if (x >= z.x && y >= z.y && x < z.x + z.w && y < z.y + z.h) return z.id;
  }
  return undefined;
}
function zoneById(id) {
  for (var i = T.zones.length - 1; i >= 0; i--) if (T.zones[i].id === id) return T.zones[i];
  return null;
}
function frame(ctx) {
  T.zones = [];
  T.ctx = ctx;
  app.render(ctx, T.aenv);
}
function send(ev) {
  T.aenv.input = { touch: {}, swipe: {}, drag: {} };
  app.onInput([ev], T.aenv);
}

// ---- gestures (screen coordinates) ------------------------------------------
var gid = 1000;
function touchOf(x, y, sx, sy) { return { x: x, y: y, downX: sx, downY: sy, gestureId: gid, active: false, down: false }; }
function tap(x, y, kind) {
  gid++;
  send({ kind: kind || 'tap', hit: zoneAt(x, y), touch: touchOf(x, y, x, y) });
}
function tapId(id, kind) {
  var z = zoneById(id);
  if (!z) return false;
  tap(z.x + z.w / 2, z.y + z.h / 2, kind);
  return true;
}
// One drag sample per call; the caller yields between them so the guest sees
// a real move stream.
function dragStart(x, y) { gid++; T.drag = { sx: x, sy: y, pressed: zoneAt(x, y) }; }
function dragTo(x, y, end) {
  var d = T.drag;
  send({ kind: end ? 'dragend' : 'drag', pressed: d.pressed, touch: touchOf(x, y, d.sx, d.sy),
    drag: { startX: d.sx, startY: d.sy, x: x, y: y, active: !end, ended: !!end } });
}
function key(name, text, alt) { send({ kind: 'key', key: name, text: text || '', alt: !!alt }); }

// ---- guest geometry -----------------------------------------------------------
function guest() { return app._test.guest(); }
function mainWin() { var g = guest(); return g && g.mainWindow(); }
// guest point -> screen point (centre of the guest pixel)
function scr(gx, gy) {
  var v = guest().view;
  return { x: Math.floor(v.x + (gx - v.src.x) * v.s + v.s / 2), y: Math.floor(v.y + (gy - v.src.y) * v.s + v.s / 2) };
}
// point relative to the main window's top-left, on screen
function at(rx, ry) { var w = mainWin(); return scr(w.x + rx, w.y + ry); }
function tapAt(rx, ry, kind) { var p = at(rx, ry); tap(p.x, p.y, kind); }
// hash of a guest-screen rect relative to the main window
function hash(rx, ry, w, h) {
  var g = guest(), m = mainWin(); if (!g || !m) return 0;
  var f = g.compose(), d = f.data, W = f.width, x0 = m.x + rx, y0 = m.y + ry, hsh = 2166136261;
  for (var y = y0; y < y0 + h; y++) for (var x = x0; x < x0 + w; x++) {
    var i = (y * W + x) * 4;
    hsh = Math.imul(hsh ^ (d[i] | d[i + 1] << 8 | d[i + 2] << 16), 16777619);
  }
  return hsh >>> 0;
}

// WM_GETTEXTLENGTH of the main window's first child (Notepad's edit control)
function textLen() {
  var g = guest(), m = mainWin(); if (!g || !m) return -1;
  for (var k in g.windows) {
    var w = g.windows[k];
    if (w.child && g.exports.wnd_get_parent && (g.exports.wnd_get_parent(w.hwnd) >>> 0) === (m.hwnd >>> 0))
      return g.exports.send_message(w.hwnd, 0x000E, 0, 0) | 0;
  }
  return -1;
}

function check(name, ok, detail) {
  T.results.push({ name: name, ok: !!ok, detail: detail || '' });
  log(T.env, (ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' ' + detail : ''));
}

// Launch through the app (params.exe), wait for its main window.
// waitMs: how long to wait for the main window (default 4 s). A big catalog
// program takes longer on a slow phone (RCT's 5 MB exe: 14 s on the A142).
function* launch(exe, extra, waitMs) {
  // a catalog id (no extension) opens through openApp, like an icon tap
  var params = /\./.test(exe) ? { exe: exe, bootMs: '1200' } : { app: exe, bootMs: '1200' };
  for (var k in extra || {}) params[k] = extra[k];
  // The mixer under test (audiomix=js: lib/_wine_audio.js; default native).
  ['audiomix', 'audiolead', 'jsstall', 'dsahead', 'dsab'].forEach(function (k) {
    if (T.env.params && T.env.params[k] != null && params[k] == null) params[k] = T.env.params[k];
  });
  app.init(T.aenvFor(params));
  for (var i = 0; i < (waitMs || 4000) / 100 && !mainWin(); i++) yield 100;
  yield 300;
  return !!mainWin();
}
// Wait until the program is gone (the app stops it), up to ms.
function* gone(ms) {
  for (var t = 0; t < ms && guest(); t += 100) yield 100;
  return !guest();
}
// Close the running program as a user would: the taskbar's Close (SC_CLOSE,
// ended after the 5 s grace) on the desktop; on a phone, Alt+F4 (the same
// SC_CLOSE) and then Back, which ends it. -> detail string, or null if it
// is still running.
function* closePolitely() {
  var t0 = Date.now(), closed;
  app._test.ui.note = '';
  if (zoneById('wine_task')) {
    tapId('wine_task', 'hold'); yield 100; tapId('wine_tm_close');
    closed = yield* gone(6500);
    if (closed) return app._test.ui.note ? 'ended after grace' : 'closed in ' + (Date.now() - t0) + 'ms';
    return null;
  }
  key('F4', '', true);
  if (yield* gone(2500)) return 'closed in ' + (Date.now() - t0) + 'ms';
  send({ kind: 'key', key: 'Escape' });
  return (yield* gone(1000)) ? 'ended by Back' : null;
}
function* closeAny() {
  if (!guest()) return;
  key('F4', '', true);
  if (yield* gone(2500)) return;
  send({ kind: 'key', key: 'Escape' });
  yield 100;
}

// ---- scenarios -------------------------------------------------------------
var SCENARIOS = {
  notepad: function* () {
    if (!(yield* launch('NOTEPAD.EXE'))) return check('notepad.launch', false, 'no window');
    var m = mainWin(), ew = m.w - 30, eh = 60;   // edit area, below the menu bar
    tapAt(100, 100); yield 200;
    var blank = hash(6, 46, ew, eh);
    'hello'.split('').forEach(function (c) { key(c, c); });
    yield 400;
    check('notepad.type', textLen() === 5 && hash(6, 46, ew, eh) !== blank, 'len=' + textLen() + ', drawn');
    key('a', 'a'); yield 300;
    key('Backspace'); yield 400;
    check('notepad.backspace', textLen() === 5, 'len=' + textLen());
    key('Enter'); key('x', 'x'); yield 400;
    check('notepad.enter', textLen() === 7, 'len=' + textLen() + ' (the WAT edit keeps a line break as one char)');
    // keys that coalesced into one event (fast injection, an IME word) type them all
    key('k', 'ok'); yield 400;
    check('notepad.coalesced', textLen() === 9, 'len=' + textLen() + ' after one event with text "ok"');
    // double-click selects a word: the highlight changes the pixels
    var before = hash(6, 46, ew, eh);
    tapAt(20, 50); yield 60; tapAt(20, 50); yield 400;
    check('notepad.dblclick', hash(6, 46, ew, eh) !== before, 'double-click selects');
    key('ArrowRight'); yield 200;
    // menu: open, dismiss with a tap outside, open again and pick Exit
    tapAt(20, 31); yield 400;
    check('notepad.menu.open', guest().menuOpen(), 'File opens');
    tapAt(m.w - 60, m.h - 60); yield 400;
    check('notepad.menu.dismiss', !guest().menuOpen(), 'tap outside closes it');
    tapAt(20, 31); yield 400;
    tapAt(36, 212); yield 1000;
    // The text typed above is unsaved: Notepad asks first (Yes / No / Cancel).
    var ask = guest() && guest().visibleRects().filter(function (r) { return r.dialog; }).pop();
    check('notepad.menu.ask', !!ask, 'File > Exit asks to save');
    if (ask) { var front = mainWin(); tapAt(ask.x + (ask.w >> 1) - front.x, ask.y + ask.h - 24 - front.y); yield 300; }
    check('notepad.menu.exit', yield* gone(3000), 'No closes Notepad');
    yield* closeAny();
  },

  winmine: function* () {
    if (!(yield* launch('WINMINE.EXE'))) return check('winmine.launch', false, 'no window');
    // cells: 16 px from (15, 95) relative to the window
    var cx = function (i) { return 15 + 8 + 16 * i; }, cy = function (j) { return 95 + 8 + 16 * j; };
    var flagCell = hash(cx(7) - 8, cy(7) - 8, 16, 16), counter = hash(18, 55, 40, 25);
    tapAt(cx(7), cy(7), 'hold'); yield 400;   // hold = right button
    check('winmine.rightclick.flag', hash(cx(7) - 8, cy(7) - 8, 16, 16) !== flagCell &&
      hash(18, 55, 40, 25) !== counter, 'hold flags a cell and the mine counter drops');
    var board = hash(15, 95, 128, 128);
    tapAt(cx(2), cy(2)); yield 500;
    check('winmine.click.cell', hash(15, 95, 128, 128) !== board, 'tap opens a cell');
    yield* closeAny();
    check('winmine.close.altf4', !guest(), 'Alt+F4');
  },

  sol: function* () {
    if (!(yield* launch('SOL.EXE'))) return check('sol.launch', false, 'no window');
    var waste = hash(120, 45, 80, 100);
    tapAt(55, 85);   // the deck
    var turned = yield* waitFor(function () { return hash(120, 45, 80, 100) !== waste; }, 3000);
    check('sol.click.deck', turned, 'tap on the deck turns a card');
    // drag the first tableau card's top 300 px right, look mid-drag
    var src = at(50, 160), dst = at(330, 290);
    var target = hash(300, 260, 80, 80);
    dragStart(src.x, src.y);
    for (var i = 1; i <= 6; i++) {
      dragTo(Math.round(src.x + (dst.x - src.x) * i / 6), Math.round(src.y + (dst.y - src.y) * i / 6));
      yield 60;
    }
    var follows = yield* waitFor(function () { return hash(300, 260, 80, 80) !== target; }, 3000);
    check('sol.drag.card', follows, 'the card follows the finger');
    dragTo(dst.x, dst.y, true);
    var back = yield* waitFor(function () { return hash(300, 260, 80, 80) === target; }, 3000);
    check('sol.drag.release', back, 'released on no pile: it goes back');
    yield* closeAny();
  },

  ski: function* () {
    if (!(yield* launch('SKI32.EXE'))) return check('ski.launch', false, 'no window');
    var m = mainWin();
    yield 600;
    var still = hash(0, 60, m.w, m.h - 60);
    yield 400;
    var idle = hash(0, 60, m.w, m.h - 60);
    for (var i = 0; i < 6; i++) { key('ArrowDown'); yield 150; }
    var moved = hash(0, 60, m.w, m.h - 60);
    check('ski.keys', still === idle && moved !== idle, 'arrow keys start the skier (idle frame static before)');
    key('F2'); yield 400;   // F2 = new game
    check('ski.fkey', !!guest() && !guest().fatal, 'F2 handled');
    yield* closeAny();
  },

  window: function* () {
    if (!(yield* launch('NOTEPAD.EXE'))) return check('window.launch', false, 'no window');
    var m = mainWin(), x0 = m.x, y0 = m.y;
    var a = at(m.w / 2, 10), b = { x: a.x + 120, y: a.y + 160 };
    dragStart(a.x, a.y);
    for (var i = 1; i <= 5; i++) { dragTo(a.x + 24 * i, a.y + 32 * i); yield 50; }
    dragTo(b.x, b.y, true); yield 400;
    var s = guest().view.s;
    check('window.titledrag', Math.abs(m.x - x0 - 120 / s) <= 2 && Math.abs(m.y - y0 - 160 / s) <= 2,
      'moved ' + (m.x - x0) + ',' + (m.y - y0));
    tapAt(m.w - 46, 11); yield 500;   // minimise
    check('window.minimize', mainWin() && mainWin().minimized && !!guest(), 'min button hides it, program stays');
    tapId('wine_task'); yield 500;
    check('window.restore', mainWin() && !mainWin().minimized && mainWin().visible, 'taskbar (phone: Restore) button restores');
    tapAt(m.w - 30, 11); yield 500;   // maximise
    check('window.maximize', mainWin().w === guest().screenW, 'max button fills the desktop');
    // scroll bar: type lines until it scrolls, then the up arrow moves back
    tapAt(100, 100); yield 100;
    for (var l = 0; l < 70; l++) key('Enter');
    key('z', 'z'); yield* settle();
    var mw = mainWin(), body = hash(4, 46, mw.w - 30, mw.h - 70);
    tapAt(mw.w - 12, 50); yield 100; tapAt(mw.w - 12, 50);
    var scrolled = yield* waitFor(function () { return hash(4, 46, mw.w - 30, mw.h - 70) !== body; }, 3000);
    check('window.scrollbar', scrolled, 'scroll-bar arrow scrolls');
    yield* closeAny();
  },

  close: function* () {
    // the title-bar X, with a finger that wobbles (a drag, not a tap)
    if (!(yield* launch('NOTEPAD.EXE'))) return check('close.launch', false, 'no window');
    var x = at(mainWin().w - 14, 11);
    dragStart(x.x, x.y); dragTo(x.x + 6, x.y + 5); yield 60; dragTo(x.x + 6, x.y + 5, true);
    check('close.x.wobble', yield* gone(3000), 'X closes on a wobbly tap');
    if (!(yield* launch('NOTEPAD.EXE'))) return;
    tapAt(mainWin().w - 14, 11);
    check('close.x.tap', yield* gone(3000), 'X closes on a tap');
    if (!(yield* launch('NOTEPAD.EXE'))) return;
    key('F4', '', true);
    check('close.altf4', yield* gone(3000), 'Alt+F4');
    if (!(yield* launch('NOTEPAD.EXE'))) return;
    if (!zoneById('wine_task')) { send({ kind: 'key', key: 'Escape' }); yield 200; }   // phone: no taskbar
    else {
    tapId('wine_task', 'hold'); yield 200;
    check('close.taskmenu', app._test.ui.taskMenu, 'hold on the task button opens its menu');
    tapId('wine_tm_close');
    check('close.taskbar', yield* gone(3000), 'taskbar Close');
    }
    if (!(yield* launch('NOTEPAD.EXE'))) return;
    send({ kind: 'key', key: 'Escape' }); yield 200;
    check('close.back', !guest(), 'Back ends the program');
  },

  // Every staged program: launch, then close the polite way (taskbar Close:
  // SC_CLOSE, ended after the grace period). Reports how it went.
  sweep: function* () {
    var names = (T.env.fs.readDir('wine') || []).filter(function (n) { return /\.exe$/i.test(n); }).sort();
    for (var i = 0; i < names.length; i++) {
      var ok = yield* launch(names[i]);
      var g = guest();
      if (!ok) { check('sweep.' + names[i], false, g && g.fatal ? 'fault: ' + g.fatal : 'no window'); yield* closeAny(); continue; }
      var how = yield* closePolitely();
      check('sweep.' + names[i], !!how, how || 'still running');
      if (!how) yield* closeAny();
    }
  },
};
// Catalog games that broke on the iPad, each through the path that broke it
// (skipped, as PASS-with-reason, when tools/wine/fetch-apps.js has not
// fetched them into the data root).
function installedApp(id) {
  var WineApps = require('_wine_apps'), a = WineApps.app(id);
  return a && WineApps.installed(T.env, a) ? a : null;
}
// share of the main window's pixels that are not black
function litShare(m) {
  var g = guest(), f = g.compose(), d = f.data, W = f.width, lit = 0, n = 0;
  for (var y = m.y; y < m.y + m.h; y += 2) for (var x = m.x; x < m.x + m.w; x += 2) {
    var i = (y * W + x) * 4; n++;
    if (d[i] | d[i + 1] | d[i + 2]) lit++;
  }
  return n ? lit / n : 0;
}
function* waitFor(f, ms) { for (var t = 0; t < ms && !f(); t += 200) yield 200; return !!f(); }
// Until the guest has taken every queued input event (keys typed in a burst
// take seconds on a slow phone), then one more beat for it to repaint.
function* settle(ms) {
  yield* waitFor(function () { var g = guest(); return !g || !g.inputQ || !g.inputQ.length; }, ms || 10000);
  yield 300;
}
SCENARIOS.games = function* () {
  // Blobby Volley paints from a worker thread through TThread.Synchronize
  // (a cross-thread SendMessage to the main thread).
  if (!installedApp('blobby_volley')) check('games.blobby', true, 'skipped: not fetched');
  else if (!(yield* launch('blobby_volley'))) check('games.blobby', false, 'no window');
  else {
    yield 3000;
    var share = litShare(mainWin());
    check('games.blobby', share > 0.2, 'window painted (' + Math.round(share * 100) + '% lit)');
    yield* closeAny();
  }
  // Moorhuhn: winsock link at boot, the uop tier for its asset decode, then
  // DirectDraw exclusive at 640x480 wherever the window sits.
  if (!installedApp('moorhuhn')) check('games.moorhuhn', true, 'skipped: not fetched');
  else if (!(yield* launch('moorhuhn'))) check('games.moorhuhn', false, 'no window');
  else {
    var ex = function () {
      var r = guest() ? guest().visibleRects() : [];
      for (var i = 0; i < r.length; i++) if (r[i].exclusive) return r[i];
      return null;
    };
    var ok = yield* waitFor(ex, 30000);
    check('games.moorhuhn', ok && guest().view && !guest().view.desktop,
      ok ? 'title screen fills the view (' + ex().w + 'x' + ex().h + ')' : 'never took the display');
    yield* closeAny();
  }
  // Rodent's Revenge: a Win16 (NE) Visual Basic 1 program; FIELD100 and
  // WEPUTIL arrive through LoadLibrary.
  if (!installedApp('wep16_rodent')) check('games.rodent', true, 'skipped: not fetched');
  else if (!(yield* launch('wep16_rodent'))) check('games.rodent', false, 'no window');
  else {
    var m = mainWin();
    yield* waitFor(function () { m = mainWin() || m; return m.h >= 340 && litShare(m) > 0.9; }, 15000);
    check('games.rodent.board', m.h >= 340 && litShare(m) > 0.9, 'board laid out (' + m.w + 'x' + m.h + ')');
    // F2 deals a new game: the mouse appears in the centre cell of the
    // 23x23 board (12 px cells; the board child sits at 3,77 in the window).
    // The cats roam the open ring, so watch only the centre row right of the
    // mouse: still while idle, changed once Right pushes its blocks (the
    // web's A/B test, test/test-win16-vb-gameplay.js, checks the same push).
    key('F2'); yield 1500;
    var strip = function () { return hash(3 + 132, 77 + 132, 120, 12); };
    // the deal is done once the strip holds still (a slow phone takes longer)
    var last = strip();
    yield* waitFor(function () { var h = strip(), same = h === last; last = h; return same; }, 8000);
    var idle0 = strip(); yield 600;
    var idle1 = strip();
    key('ArrowRight'); yield 400; key('ArrowRight');
    var pushed = yield* waitFor(function () { return strip() !== idle1; }, 3000);
    check('games.rodent.keys', idle0 === idle1 && pushed, 'Right pushes the row of blocks');
    yield* closeAny();
  }
  // Diablo: spawn.mpq (50 MB) streams through ranged env.fs.readBytes.
  if (!installedApp('diablo_shareware')) check('games.diablo', true, 'skipped: not fetched');
  else {
    app.init(T.aenvFor({ app: 'diablo_shareware', bootMs: '1200' }));
    // Storm paints the menu items itself and clears their captions, so look
    // for the five 510x42 item buttons and the 390x154 fire logo: the sizes
    // of the web's 640x480 dialog. They come from the dialog font's base
    // units (Times New Roman, TIMESBD.TTF); without the TrueType faces the
    // dialog measured another font, came out 576x507, and the logo, blitted
    // at the art's own pitch into a 351x162 window, was horizontal streaks.
    var items = function () {
      var g = guest(), n = 0, logo = false; if (!g) return false;
      for (var k in g.windows) {
        var w = g.windows[k];
        if (w.child && w.w === 510 && w.h === 42) n++;
        if (w.child && w.w === 390 && w.h === 154) logo = true;
      }
      return n >= 5 && logo;
    };
    var menu = yield* waitFor(items, 120000);
    check('games.diablo', menu, menu ? 'main menu at the web\'s geometry' : 'no 640x480 main menu in 120 s');
    yield* closeAny();
  }
};

// Diablo: a new Warrior from an empty save directory into Tristram, then a
// relaunch lists him (Storm writes the save as the MPQ C:\SPAWN_0.SV, kept in
// wine/apps/diablo_shareware/ as the web's persistFiles keeps it). The menu
// points are the web's recipe (docs/re-notes/diablo-shareware.md): Single
// Player 320,213, Warrior 420,298, OK 348,446. The town shot goes to
// wine/review-diablo-town.ppm under the data root.
function diabloMenu() {
  var g = guest(), n = 0, logo = false; if (!g) return false;
  for (var k in g.windows) {
    var w = g.windows[k];
    if (w.child && w.w === 510 && w.h === 42) n++;
    if (w.child && w.w === 390 && w.h === 154) logo = true;
  }
  return n >= 5 && logo;
}
// A top-level dialog of Storm's is up (any child window at all): the menus
// are SDlgDialog popups; in the town the game draws on the bare primary.
function diabloDialogs() {
  var g = guest(), n = 0; if (!g) return -1;
  for (var k in g.windows) if (g.windows[k].child && g.windows[k].visible !== false) n++;
  return n;
}
function* guestClick(x, y) {
  var g = guest();
  g.pointerMove(x, y); yield 150;
  g.pointerDown(x, y, 1); yield 250;
  g.pointerUp(x, y, 1); yield 150;
}
function savePpm(path) {
  var f = guest().compose(), d = f.data, W = f.width, H = f.height;
  var head = 'P6\n' + W + ' ' + H + '\n255\n', out = new Uint8Array(head.length + W * H * 3);
  for (var i = 0; i < head.length; i++) out[i] = head.charCodeAt(i);
  for (var p = 0, o = head.length; p < W * H; p++) { out[o++] = d[p * 4]; out[o++] = d[p * 4 + 1]; out[o++] = d[p * 4 + 2]; }
  T.env.fs.writeBytes(path, out);
}
// Storm's dialogs by their controls' geometry (the titles are drawn, the
// window text is not kept): Select Hero has 320x26 hero rows from y 256,
// Choose Class three 320x33 class buttons at y 282/315/349, Enter Name one
// 320x33 edit at y 315.
function diabloAt(w, h, y) {
  var g = guest(); if (!g) return false;
  for (var k in g.windows) {
    var c = g.windows[k];
    if (c.child && c.visible !== false && c.x === 265 && c.y === y && c.w === w && c.h === h) return true;
  }
  return false;
}
function diabloTitled(t) {
  if (t === 'Select Hero') return diabloAt(320, 26, 256);
  if (t === 'Choose Class') return diabloAt(320, 33, 282) && diabloAt(320, 33, 349);
  if (t === 'Enter Name') return diabloAt(320, 33, 315) && !diabloAt(320, 33, 282);
  return false;
}
function* diabloSinglePlayer() {
  if (!(yield* waitFor(diabloMenu, 120000))) return false;
  yield 1500;
  yield* guestClick(320, 213);                          // Single Player
  return yield* waitFor(function () { return diabloTitled('Choose Class') || diabloTitled('Select Hero'); }, 20000);
}
SCENARIOS.diablosave = function* () {
  var a = installedApp('diablo_shareware');
  if (!a) { check('diablosave', true, 'skipped: not fetched'); return; }
  var dir = 'wine/apps/diablo_shareware/saved/c';
  (T.env.fs.readDir(dir) || []).forEach(function (n) { if (/^spawn_\d+\.sv$/i.test(n)) T.env.fs.unlink(dir + '/' + n); });
  app.init(T.aenvFor({ app: 'diablo_shareware', bootMs: '1200' }));
  if (!(yield* diabloSinglePlayer())) {
    var g0 = guest(), ts = [];
    for (var w0 in (g0 && g0.windows) || {}) ts.push(g0.windows[w0].title + (g0.windows[w0].child ? '/c' : ''));
    check('diablosave.menu', false, 'no main menu / hero dialog in 140 s: ' + (g0 ? ts.join(',') : 'no guest') + ' menu=' + diabloMenu());
    return;
  }
  if (!(yield* waitFor(function () { return diabloTitled('Choose Class'); }, 10000))) { check('diablosave.class', false, 'no Choose Class with an empty save dir'); return; }
  yield 1000;
  yield* guestClick(420, 298); yield 1000;              // Warrior
  yield* guestClick(348, 446);                          // OK -> Enter Name
  if (!(yield* waitFor(function () { return diabloTitled('Enter Name'); }, 10000))) { check('diablosave.name', false, 'no Enter Name'); return; }
  yield 1500;
  var g = guest(), keys = [[0x47, 103], [0x41, 97], [0x4c, 108]];
  for (var i = 0; i < keys.length; i++) { g.key(keys[i][0], true, keys[i][1]); yield 100; g.key(keys[i][0], false); yield 200; }
  yield 1000;
  yield* guestClick(348, 446);                          // OK -> new game
  // In Tristram: no Storm dialog child left, and no guest MessageBox (the
  // "Unable to write to save file archive" error also leaves no menu).
  var town = yield* waitFor(function () { return guest() && diabloDialogs() === 0 && !diabloTitled('Enter Name'); }, 90000);
  if (town) yield 8000;
  var saved = T.env.fs.stat(dir + '/spawn_0.sv');
  check('diablosave.town', town && guest() && diabloDialogs() === 0 && saved,
    town ? 'menus gone, in game (' + (guest() ? 'running' : 'exited') + ')' : 'still in the menus after 90 s');
  if (guest()) savePpm('wine/review-diablo-town.ppm');
  check('diablosave.file', saved && saved.size > 0, saved ? dir + '/spawn_0.sv ' + saved.size + ' bytes' : 'no spawn_0.sv in ' + dir);
  yield* closeAny();
  // A fresh boot reads the saved archive back: Single Player opens on Select
  // Hero (a hero is listed) instead of going straight to Choose Class.
  app.init(T.aenvFor({ app: 'diablo_shareware', bootMs: '1200' }));
  var hero = (yield* diabloSinglePlayer()) && (yield 3000, true) && diabloTitled('Select Hero') && !diabloTitled('Choose Class');
  check('diablosave.relaunch', hero, hero ? 'Select Hero lists the saved hero' : 'no hero after the relaunch');
  yield* closeAny();
};

// On-screen controls (apps/tools/wine@full/_controls.js). A finger held on a
// pad zone is what fingerDown() reports in a real run; here `_fakeFinger`
// stands in for it, and lift() ends the gesture as the host does (a tap).
function press(id, dx, dy) {
  var z = zoneById(id);
  if (!z) return false;
  gid++;
  T.aenv._fakeFinger = { hit: id, x: Math.floor(z.x + z.w / 2) + (dx || 0), y: Math.floor(z.y + z.h / 2) + (dy || 0), id: gid };
  return true;
}
function lift() {
  var f = T.aenv._fakeFinger;
  T.aenv._fakeFinger = null;
  if (f) send({ kind: 'tap', hit: f.hit, touch: touchOf(f.x, f.y, f.x, f.y) });
}
// Count key downs per vk as they reach the guest (the hardware keys' path).
function countKeys() {
  var g = guest(), orig = g.key, n = {};
  g.key = function (vk, down) { if (down) n[vk] = (n[vk] || 0) + 1; return orig.apply(g, arguments); };
  return n;
}
// Where the controls land on a phone and on a tablet, from the layout alone.
SCENARIOS.padplace = function* () {
  var C = require('../../apps/tools/wine@full/_controls.js'), apps = require('../../lib/_wine_catalog.js').apps;
  var ctx = { setFont: function () {}, measureText: function (t) { return { width: 8 * t.length }; } };
  // w x h in CSS px, a 4:3 picture as big as fits above the controls.
  function place(id, w, h) {
    var app = apps.filter(function (a) { return a.id === id; })[0], ph = Math.min(h, w * 3 / 4), pw = ph * 4 / 3;
    var pic = { x: (w - pw) / 2, y: 0, w: pw, h: ph };
    var b = C.layout(ctx, { scale: 1, w: w, h: h }, C.specOf(app), { x: 0, y: 0, w: w, h: h }, pic);
    b.pic = pic;
    return b;
  }
  function inside(b, w, h) {
    return b.items.concat(b.dpad || []).every(function (z) { return z.x >= 0 && z.y >= 0 && z.x + z.w <= w && z.y + z.h <= h; });
  }
  var p = place('blobby_volley', 390, 844), ph = place('blobby_volley', 844, 390);
  check('padplace.phone', p.dpad.w === 156 && p.dpad.y + p.dpad.h === 844 - 18 && ph.dpad.y + ph.dpad.h === 390 - 18,
    'the arrows stay in the bottom corner, 156 px: ' + p.dpad.y + ', ' + ph.dpad.y);
  [[1180, 820], [1024, 768], [820, 1180], [768, 1024]].forEach(function (d) {
    var w = d[0], h = d[1], b = place('blobby_volley', w, h), j = b.items[0], cy = (b.dpad.y + b.dpad.h / 2) / h, jy = (j.y + j.h / 2) / h;
    check('padplace.tablet.' + w + 'x' + h, b.dpad.w > 156 && cy > 0.5 && cy < 0.8 && Math.abs(cy - jy) < 0.08 && b.dpad.x < 40 && w - j.x - j.w < 40 &&
      (w > h || b.dpad.y >= b.pic.h) && inside(b, w, h), 'arrows ' + b.dpad.w + ' px at ' + cy.toFixed(2) + ' of the height, Jump at ' + jy.toFixed(2));
    ['elasto_mania_sw', 'quake3_demo', 'nfs3_glide_demo', 'caesar3_demo', 'wep16_rodent', 'dxball', 'hexen2_demo'].forEach(function (id) {
      var q = place(id, w, h), all = q.items.filter(function (z) { return z.y > 80; });
      check('padplace.fits.' + id + '.' + w, inside(q, w, h) && all.every(function (a, i) {
        return all.every(function (z, k) { return i === k || a.x + a.w <= z.x || z.x + z.w <= a.x || a.y + a.h <= z.y || z.y + z.h <= a.y; });
      }), 'on the screen, no two buttons overlap');
    });
    // Esc is a 40 px chip at the top left in every game; what is left of a
    // mouse game's keys stays in the bottom corner.
    var dia = place('diablo_shareware', w, h).items, map = dia.filter(function (z) { return z.label === 'Map'; })[0];
    check('padplace.spare.' + w + 'x' + h, map.y + map.h === h - 18, "Diablo's Map stays in the corner");
    ['diablo_shareware', 'blobby_volley', 'quake3_demo', 'nfs3_glide_demo', 'starcraft_shareware'].forEach(function (id) {
      var e = place(id, w, h).items.filter(function (z) { return z.label === 'Esc'; })[0];
      check('padplace.esc.' + id + '.' + w, !!e && e.x <= 18 && e.y <= 18 && e.h === 40, e ? 'Esc at ' + e.x + ',' + e.y + ' ' + e.w + 'x' + e.h : 'no Esc');
    });
  });
};
// What a finger on the arrows holds, from _controls.js alone (scale 1).
SCENARIOS.arrows = function* () {
  var C = require('../../apps/tools/wine@full/_controls.js'), id = 900, g = { key: function () {} };
  var ctx = { setFont: function () {}, measureText: function (t) { return { width: 8 * t.length }; } }, spec, band;
  function use(s) { spec = s; band = C.layout(ctx, { scale: 1, w: 390, h: 844 }, s, { x: 0, y: 0, w: 390, h: 844 }, null); }
  // What the fingers hold; the guest's own key-up waits out a short press.
  function holding() { var h = C._state.held; return Object.keys(h).filter(function (vk) { return h[vk] > 0; }).join('+'); }
  var x0, y0;
  function at(dx, dy, land) {
    var x = band.dpad.cx + dx, y = band.dpad.cy + dy;
    if (land) { id++; x0 = x; y0 = y; }
    C.tick(g, spec, band, [{ id: id, multi: true, hit: C.zoneAt(band, x0, y0), x: x, y: y, x0: x0, y0: y0 }]);
    return holding();
  }
  function up() { C.tick(g, spec, band, []); return holding(); }
  C.reset(); use({ dpad: { ways: 8 } });
  check('arrows.right', at(60, 25, true) === '39', 'low on the right arrow: Right alone');
  check('arrows.corner', at(50, 45) === '39+40', 'between two arrows: both');
  check('arrows.slide', at(0, 60) === '40' && at(-60, 0) === '37' && at(3, 3) === '', 'slides from arrow to arrow, the middle holds nothing');
  check('arrows.lift', at(0, -60) === '38' && up() === '', 'lifting lets go');
  use({ dpad: { ways: 4 } });
  check('arrows.four', at(50, 45, true) === '39' && up() === '', 'four ways never hold two');
  use(C.specOf({ id: 'blobby_volley', controls: { buttons: [] } }));
  check('arrows.two', Object.keys(band.dpad.cells).join() === 'left,right' && at(-50, 0, true) === '65' && at(50, 30) === '68' && up() === '',
    'Blobby: A on the left arrow, D after sliding to the right one, no up or down');
  C.reset();
};
SCENARIOS.pad = function* () {
  // Rodent's Revenge: a tile game, so the arrows are keystrokes that repeat
  // while held (catalog controls {dpad: {ways: 4, repeat: true}, New game}).
  if (!installedApp('wep16_rodent')) check('pad.rodent', true, 'skipped: not fetched');
  else if (!(yield* launch('wep16_rodent'))) check('pad.rodent', false, 'no window');
  else {
    yield 1500;
    var pad = zoneById('wine_pad_dpad'), ng = zoneById('wine_pad_b0'), m = mainWin();
    check('pad.rodent.shown', pad && zoneById('wine_pad_right') && ng,
      pad ? 'pad at ' + pad.x + ',' + pad.y + ', New game at ' + ng.x + ',' + ng.y : 'no controls on a touch host without keys');
    // Floating over the empty margin beside the window (below it in
    // portrait, wherever the desktop leaves room in landscape), the pad
    // bottom-left and New game bottom-right, as on the web: neither covers it.
    var tl = scr(m.x, m.y), br = scr(m.x + m.w - 1, m.y + m.h - 1);
    var clear = function (z) { return z.x >= br.x || z.x + z.w <= tl.x || z.y >= br.y || z.y + z.h <= tl.y; };
    check('pad.rodent.clear', pad && clear(pad) && clear(ng) && pad.x < ng.x,
      'window ' + tl.x + ',' + tl.y + '-' + br.x + ',' + br.y + ' clear of the pad ' +
      (pad ? pad.x + ',' + pad.y + ' ' + pad.w + 'x' + pad.h : '-') + ' and New game ' + (ng ? ng.x + ',' + ng.y : '-'));
    var n = countKeys(), g = guest();
    press('wine_pad_b0'); yield 200; lift(); yield 1500;
    check('pad.rodent.newgame', n[0x71] === 1 && !g.keys[0x71], 'New game = one F2 (' + (n[0x71] | 0) + ')');
    var strip = function () { return hash(3 + 132, 77 + 132, 120, 12); };
    var idle0 = strip(); yield 600;
    var idle1 = strip();
    press('wine_pad_right'); yield 200;
    var lit = n[0x27] === 1;
    yield 800; lift(); yield 600;
    var moved = strip();
    check('pad.rodent.right', idle0 === idle1 && moved !== idle1, 'holding the right arrow pushes the row of blocks');
    check('pad.rodent.repeat', lit && n[0x27] >= 4 && n[0x27] <= 8 && !g.keys[0x27],
      'one keystroke at once, then repeats while held: ' + n[0x27] + ' in 1 s, up after');
    // A tap shorter than a frame is never seen held: still one keystroke.
    tapId('wine_pad_left'); yield 300;
    check('pad.rodent.tap', n[0x25] === 1 && !g.keys[0x25], 'quick tap = one Left (' + (n[0x25] | 0) + ')');
    // Sliding off an arrow follows the finger (from Up to Left = Left).
    var up = zoneById('wine_pad_up'), k = up.w;
    press('wine_pad_up'); yield 100;
    T.aenv._fakeFinger.x -= k; T.aenv._fakeFinger.y += k; yield 100;
    lift(); yield 300;
    check('pad.rodent.slide', n[0x26] === 1 && n[0x25] === 2, 'Up, then Left after the slide (up=' + (n[0x26] | 0) + ' left=' + (n[0x25] | 0) + ')');
    // The Pad toggle hides it (remembered for the program) and brings it back.
    tapId('wine_pad'); yield 100;
    var hidden = !zoneById('wine_pad_dpad');
    tapId('wine_pad'); yield 100;
    check('pad.toggle', hidden && !!zoneById('wine_pad_dpad'), 'Pad hides and shows the controls');
    yield* closeAny();
  }
  // Blobby Volley: an action game, so the pad holds its keys (A/D, not the
  // arrows) for as long as the finger stays; GetAsyncKeyState sees them.
  if (!installedApp('blobby_volley')) check('pad.blobby', true, 'skipped: not fetched');
  else if (!(yield* launch('blobby_volley'))) check('pad.blobby', false, 'no window');
  else {
    yield 3000;
    // "Spiel starten" on the 640x480 title menu: a click, then a rally.
    tapAt(405, 225); yield 3000;
    var n2 = countKeys(), g2 = guest(), mw = mainWin();
    var whole = function () { return hash(0, 0, mw.w, mw.h); };
    var b0 = whole();
    // Left, then a slide to Right.
    press('wine_pad_left'); yield 200;
    check('pad.blobby.left', !!g2.keys[65] && !zoneById('wine_pad_up') && !zoneById('wine_pad_down'), 'Left holds A, and there is no up or down');
    var rz2 = zoneById('wine_pad_right');
    T.aenv._fakeFinger.x = rz2.x + rz2.w / 2; yield 300;
    var held = !!g2.keys[68] && n2[68] === 1;
    yield 700;
    var held2 = !!g2.keys[68] && n2[68] === 1;
    lift(); yield 300;
    check('pad.blobby.hold', held && held2 && !g2.keys[68] && !n2[0x27],
      'Right holds D (one key down, down for 1 s, up after; no arrow keys)');
    check('pad.blobby.moves', whole() !== b0, 'the window changed while D was held');
    press('wine_pad_b0'); yield 150;
    var jump = !!g2.keys[87] && !!g2.keys[13];
    lift(); yield 300;
    check('pad.blobby.jump', jump && !g2.keys[87] && !g2.keys[13], 'Jump holds W and Enter together');
    // Two fingers (env.touches): run right and jump at once, as on the web;
    // lifting one leaves the other's keys down.
    var jz = zoneById('wine_pad_dpad'), bz = zoneById('wine_pad_b0');
    var run = { id: 101, x: jz.x + jz.w - 5, y: jz.y + jz.h / 2, x0: jz.x + jz.w - 5, y0: jz.y + jz.h / 2 };
    var hop = { id: 102, x: bz.x + bz.w / 2, y: bz.y + bz.h / 2, x0: bz.x + bz.w / 2, y0: bz.y + bz.h / 2 };
    T.aenv._fakeFingers = [run]; yield 150;
    T.aenv._fakeFingers = [run, hop]; yield 200;
    var both = !!g2.keys[68] && !!g2.keys[87] && !!g2.keys[13];
    T.aenv._fakeFingers = [run]; yield 200;
    var still = !!g2.keys[68] && !g2.keys[87];
    T.aenv._fakeFingers = []; yield 200;
    check('pad.blobby.two', both && still && !g2.keys[68], 'D and Jump held together, D stays when Jump lifts, all up after');
    delete T.aenv._fakeFingers;
    yield* closeAny();
  }
  // DX-Ball: the web's mouse stick moves the paddle (the cursor) at a speed
  // set by the tilt, and Launch holds the left button.
  if (!installedApp('dxball')) check('pad.dxball', true, 'skipped: not fetched');
  else if (!(yield* launch('dxball'))) check('pad.dxball', false, 'no window');
  else {
    yield 3000;
    var g3 = guest(), sz = zoneById('wine_pad_stick'), lz = zoneById('wine_pad_b0');
    check('pad.dxball.shown', !!sz && !!lz, sz ? 'stick at ' + sz.x + ',' + sz.y : 'no mouse stick');
    if (sz && lz) {
      var cx = sz.x + sz.w / 2, cy = sz.y + sz.h / 2;
      var x0 = g3.mouseX | 0;
      T.aenv._fakeFingers = [{ id: 201, x: cx + sz.w / 2, y: cy, x0: cx, y0: cy }]; yield 500;
      var x1 = g3.mouseX | 0;
      T.aenv._fakeFingers = [{ id: 201, x: cx - sz.w / 2, y: cy, x0: cx, y0: cy }]; yield 500;
      var x2 = g3.mouseX | 0;
      T.aenv._fakeFingers = []; yield 100;
      check('pad.dxball.stick', x1 > x0 + 20 && x2 < x1 - 20, 'cursor x ' + x0 + ' -> ' + x1 + ' (right) -> ' + x2 + ' (left)');
      T.aenv._fakeFingers = [{ id: 202, x: lz.x + 5, y: lz.y + 5, x0: lz.x + 5, y0: lz.y + 5 }]; yield 150;
      var btn = !!(g3.mouseButtons & 1);
      T.aenv._fakeFingers = []; yield 150;
      check('pad.dxball.launch', btn && !(g3.mouseButtons & 1), 'Launch holds the left button, up after');
    }
    delete T.aenv._fakeFingers;
    yield* closeAny();
  }
  // Pinball: the web's in-place zones on the table (the left half is the left
  // flipper, the right half the right one, the plunger on top of it in the
  // corner), both flippers held at once, and the nudges on the table's
  // corners.
  if (!installedApp('pinball')) check('pad.pinball', true, 'skipped: not fetched');
  else if (!(yield* launch('pinball'))) check('pad.pinball', false, 'no window');
  else {
    yield 2000;
    var g4 = guest(), lf = zoneById('wine_pad_z0'), rf = zoneById('wine_pad_z1'), pl = zoneById('wine_pad_z2');
    var nl = zoneById('wine_pad_b0'), nr = zoneById('wine_pad_b1');
    check('pad.pinball.zones', !!(lf && rf && pl && nl && nr) && lf.x < rf.x && pl.x > rf.x && nl.y < lf.y + lf.h,
      lf ? 'flippers ' + lf.x + '/' + rf.x + ', plunger ' + pl.x + ',' + pl.y + ', nudges ' + nl.x + '/' + nr.x : 'no zones');
    if (lf && rf && pl) {
      var at = function (z, id) { var x = z.x + 4, y = z.y + z.h - 4; return { id: id, x: x, y: y, x0: x, y0: y }; };
      var lft = at(lf, 301), rgt = { id: 302, x: rf.x + 10, y: rf.y + rf.h / 2, x0: rf.x + 10, y0: rf.y + rf.h / 2 };
      T.aenv._fakeFingers = [lft, rgt]; yield 200;
      var both2 = !!g4.keys[90] && !!g4.keys[191];
      T.aenv._fakeFingers = [at(pl, 303)]; yield 200;
      var plunge = !!g4.keys[32] && !g4.keys[90] && !g4.keys[191];
      T.aenv._fakeFingers = []; yield 200;
      check('pad.pinball.flippers', both2 && plunge && !g4.keys[32],
        'Z and / held together, the corner is the plunger (Space), all up after');
      // The game hears it: New game, then pull and let go of the plunger;
      // the panel's "Awaiting Deployment" gives way.
      var pw = mainWin(), panel = function () { return hash(Math.round(pw.w * 0.64), Math.round(pw.h * 0.62), Math.round(pw.w * 0.33), Math.round(pw.h * 0.3)); };
      tapId('wine_pad_b2'); yield 2500;
      var p0 = panel();
      T.aenv._fakeFingers = [at(pl, 304)]; yield 1200;
      T.aenv._fakeFingers = []; yield 3000;
      check('pad.pinball.launch', panel() !== p0, 'the ball left the plunger (the panel changed)');
    }
    delete T.aenv._fakeFingers;
    yield* closeAny();
  }
  // Moorhuhn: Reload is a zone over the shells that holds the right button.
  if (!installedApp('moorhuhn')) check('pad.moorhuhn', true, 'skipped: not fetched');
  else if (!(yield* launch('moorhuhn'))) check('pad.moorhuhn', false, 'no window');
  else {
    yield 3000;
    var g5 = guest(), rz = zoneById('wine_pad_z0');
    if (!rz) check('pad.moorhuhn.reload', false, 'no Reload zone');
    else {
      T.aenv._fakeFingers = [{ id: 401, x: rz.x + rz.w / 2, y: rz.y + rz.h / 2, x0: rz.x + rz.w / 2, y0: rz.y + rz.h / 2 }];
      yield 150;
      var rb = !!(g5.mouseButtons & 2);
      T.aenv._fakeFingers = []; yield 150;
      check('pad.moorhuhn.reload', rb && !(g5.mouseButtons & 2), 'Reload holds the right button, up after');
    }
    delete T.aenv._fakeFingers;
    yield* closeAny();
  }
  // A swipe game (Rodent's Revenge, Rattler Race, Snake): swiping the
  // picture steers (one arrow per swipe); a tap on it is still a click.
  var swipeApp = ['wep16_rodent', 'wep16_rattler', 'snake', 'wep16_chips'].filter(installedApp)[0];
  if (!swipeApp) check('pad.swipe', true, 'skipped: not fetched');
  else if (!(yield* launch(swipeApp))) check('pad.swipe', false, 'no window');
  else {
    yield 1500;
    var sf = zoneById('wine_pad_swipe'), n6 = countKeys(), g6 = guest();
    if (!sf) check('pad.swipe', false, 'no swipe field');
    else {
      var cx6 = sf.x + sf.w / 2, cy6 = sf.y + sf.h / 2, u6 = T.aenv.scale || 1;
      T.aenv._fakeFingers = [{ id: 501, x: cx6, y: cy6, x0: cx6, y0: cy6 }]; yield 100;
      T.aenv._fakeFingers = [{ id: 501, x: cx6, y: cy6 - 60 * u6, x0: cx6, y0: cy6 }]; yield 100;
      T.aenv._fakeFingers = [{ id: 501, x: cx6, y: cy6 - 200 * u6, x0: cx6, y0: cy6 }]; yield 100;
      T.aenv._fakeFingers = []; yield 200;
      var clicks = 0, down = g6.pointerDown;
      g6.pointerDown = function () { clicks++; return down.apply(g6, arguments); };
      T.aenv._fakeFingers = [{ id: 502, x: cx6, y: cy6, x0: cx6, y0: cy6 }]; yield 100;
      T.aenv._fakeFingers = []; yield 200;
      g6.pointerDown = down;
      check('pad.swipe', n6[0x26] === 1 && !n6[0x28] && clicks === 1,
        'a swipe up = one Up (' + (n6[0x26] | 0) + '), a tap = one click (' + clicks + ')');
    }
    delete T.aenv._fakeFingers;
    yield* closeAny();
  }
};

// Every catalog program (tools/wine/fetch-apps.js caches them into the data
// root): one with a known blocker must explain itself; a fetched one must
// open a window and close again; one not fetched must offer to download.
SCENARIOS.catalog = function* () {
  var WineApps = require('_wine_apps'), ui = app._test.ui;
  for (var i = 0; i < WineApps.apps.length; i++) {
    var a = WineApps.apps[i], name = 'catalog.' + a.id;
    if (a.why) {
      app.init(T.aenvFor({ app: a.id })); yield 50;
      check(name, ui.dialog && ui.dialog.kind === 'why', 'says why: ' + a.why);
      tapId('wine_dlg_cancel'); yield 50;
      continue;
    }
    if (!WineApps.installed(T.env, a)) {
      app.init(T.aenvFor({ app: a.id })); yield 50;
      var k = ui.dialog && ui.dialog.kind;
      check(name, k === 'confirm' || k === 'download', 'not fetched: offers the download (' + k + ')');
      tapId('wine_dlg_cancel'); yield 50;
      continue;
    }
    var ok = yield* launch(a.id, null, 20000), g = guest();
    if (!ok) { check(name, false, g && g.fatal ? 'fault: ' + g.fatal : 'no window'); yield* closeAny(); continue; }
    var title = mainWin().title;
    var how = yield* closePolitely();
    check(name, !!how, '"' + title + '" ' + (how || 'still running'));
    if (!how) yield* closeAny();
  }
};
SCENARIOS.gametap = function* () {
  // A tap on a DirectDraw game: the pointer arrives, the game runs, then the
  // press and, later, the release (Caesar III's menu needs all three apart).
  var Mouse = require('../../apps/tools/wine@full/_mouse.js'), M = Mouse._state, clock = M.clock, t = 1000, seen = [];
  function fake(dd) {
    return { mouseX: 0, mouseY: 0, exports: {}, windows: {},
      visibleRects: function () { return [{ x: 0, y: 0, w: 800, h: 600, dd: dd }]; },
      pointerMove: function (x, y) { this.mouseX = x; this.mouseY = y; seen.push('move'); },
      pointerDown: function (x, y) { this.mouseX = x; this.mouseY = y; seen.push('down'); },
      pointerUp: function () { seen.push('up'); } };
  }
  var v = { x: 0, y: 0, w: 800, h: 600, s: 1, src: { x: 0, y: 0, w: 800, h: 600 } }, cfg = { mode: 'direct' };
  function tapOn(g, id) { Mouse.input(g, cfg, v, { kind: 'tap', hit: 'wine_win', touch: { x: 400, y: 175, gestureId: id } }, {}, {}, null); }
  function frames(g, n) { for (var i = 0; i < n; i++) { t += 16; Mouse.tick(g, cfg, v, null, 1); seen.push('.'); } }
  M.clock = function () { return t; };
  try {
    var g = fake(true);
    Mouse.reset(); tapOn(g, 1); frames(g, 14);
    check('gametap.order', /^move\.{2,}down\.{4,}up\.*$/.test(seen.join('')), seen.join(''));
    seen = []; tapOn(g, 2); tapOn(g, 3); frames(g, 14);
    check('gametap.twice', seen.join('').replace(/\./g, '') === 'downupdownup', seen.join(''));
    seen = []; Mouse.reset(); tapOn(fake(false), 4);
    check('gametap.window', seen.join('') === 'downup', 'an ordinary window gets it at once: ' + seen.join(''));
  } finally { M.clock = clock; Mouse.reset(); }
};
// Games that scroll while the cursor is on a side (mouse.edgeInset): fingers
// in the black bars, a still finger at a side, and Caesar III's edge pad, on a
// fake 800x600 guest shown at 2x with 100 px bars left and right.
SCENARIOS.edge = function* () {
  var Mouse = require('../../apps/tools/wine@full/_mouse.js'), M = Mouse._state, clock = M.clock, t = 1000, seen = [];
  var v = { x: 100, y: 0, w: 1600, h: 1200, s: 2, exclusive: true, src: { x: 0, y: 0, w: 800, h: 600 } };
  var cfg = { edgeInset: 8 }, ids = 5000;
  var g = { mouseX: 300, mouseY: 300, exports: {}, windows: {}, view: v,
    visibleRects: function () { return [{ x: 0, y: 0, w: 800, h: 600, dd: true, exclusive: true }]; },
    pointerMove: function (x, y) { this.mouseX = x; this.mouseY = y; },
    pointerDown: function (x, y, b) { this.mouseX = x; this.mouseY = y; seen.push('down' + b); },
    pointerUp: function (x, y, b) { seen.push('up' + b); } };
  function at() { return g.mouseX + ',' + g.mouseY; }
  function finger(x, y, hit) { return { id: ++ids, x: x, y: y, x0: x, y0: y, hit: hit }; }
  function frames(f, ms, c) { for (var e = t + ms; t < e;) { t += 16; Mouse.tick(g, c || cfg, v, f, 1); } }
  function ev(kind, f) {
    var e = { kind: kind, touch: { x: f.x, y: f.y, gestureId: f.id } };
    if (kind === 'tap') e.hit = f.hit;
    else { e.pressed = f.hit; e.hit = 'wine_edge'; e.drag = { startX: f.x0, startY: f.y0, x: f.x, y: f.y, ended: kind === 'dragend' }; }
    return Mouse.input(g, cfg, v, e, {}, {}, null);
  }
  function lift(f) { ev('tap', f); frames(null, 200); }
  M.clock = function () { return t; };
  try {
    Mouse.reset();
    var f = finger(40, 600, 'wine_edge'); frames(f, 16);
    check('edge.bar', at() === '0,300', 'left bar: cursor at ' + at() + ' at once');
    f.x = 1780; f.y = 4; frames(f, 900);
    check('edge.bar.slide', at() === '799,0', 'slid to the far corner: ' + at());
    ev('drag', f); lift(f);
    check('edge.bar.lift', at() === '791,8' && !seen.length, 'lifted: ' + at() + ', buttons [' + seen + ']');
    f = finger(40, 600, 'wine_edge'); ev('tap', f);
    var quick = at(); frames(null, 64); var kept = at(); frames(null, 200);
    check('edge.bar.tap', quick === '0,300' && kept === quick && at() === '8,300' && !seen.length, quick + ' then ' + at());

    f = finger(1695, 600, 'wine_win'); frames(f, 200);
    var early = at(); frames(f, 800);
    check('edge.hold', early === '797,300' && at() === '799,300' && !seen.length, early + ' then ' + at() + ', no right click [' + seen + ']');
    f.y = 700; ev('drag', f); frames(f, 32);
    check('edge.hold.slide', at() === '799,350' && !seen.length, at()); ev('dragend', f); frames(null, 200);
    check('edge.hold.lift', at() === '791,350' && !seen.length, at());

    f = finger(1695, 600, 'wine_win'); frames(f, 80); lift(f);
    check('edge.tap', seen.join() === 'down1,up1', 'a short tap at the side still clicks: ' + seen); seen = [];
    f = finger(1600, 600, 'wine_win'); frames(f, 32); f.x = 1790; frames(f, 16); ev('drag', f); ev('dragend', f); frames(null, 200);
    check('edge.drag', seen.join() === 'down1,up1', 'a drag that ends over a bar is a drag: ' + seen); seen = [];
    f = finger(900, 600, 'wine_win'); frames(f, 700); lift(f);
    check('edge.middle', seen.join() === 'down2,up2', 'a long press in the middle right-clicks: ' + seen); seen = [];

    // A second finger ends the hover, and the pair does nothing else.
    f = finger(40, 600, 'wine_edge'); f.bar = true; frames(f, 48);
    var f2 = { id: 9001, x: 60, y: 900, x0: 60, y0: 900, bar: true };
    Mouse.observe(g, cfg, v, [f, f2], f, 1);
    var two = at(); frames(f, 400); Mouse.observe(g, cfg, v, [], null, 1); frames(null, 100);
    check('edge.two', two === '8,300' && at() === two && !seen.length, two + ' [' + seen + ']');
    // Not on the desktop, nor for games without edgeInset or on a trackpad.
    check('edge.off', Mouse.edgeOn(g, cfg, v) && !Mouse.edgeOn(g, {}, v) && !Mouse.edgeOn(g, { edgeInset: 8, mode: 'trackpad' }, v) &&
      !Mouse.edgeOn(g, cfg, { desktop: true, src: v.src }), 'only full-screen edge-scrolling games');
  } finally { M.clock = clock; Mouse.reset(); }

  // The pad (its clock is the real one).
  var Pad = require('../../apps/tools/wine@full/_controls.js'), spec = { dpad: { ways: 8, edge: true, pos: 'bl' } };
  var band = { u: 1, k: 50, items: [], dpad: { x: 0, y: 0, w: 150, h: 150, cx: 75, cy: 75, dead: 14, cells: {
    up: { x: 50, y: 0, w: 50, h: 50 }, left: { x: 0, y: 50, w: 50, h: 50 }, right: { x: 100, y: 50, w: 50, h: 50 }, down: { x: 50, y: 100, w: 50, h: 50 } } } }, keys = 0;
  g.key = function () { keys++; };
  function pf(x, y) { return { id: 1, x: x, y: y, x0: 125, y0: 75, hit: 'wine_pad_right', multi: true }; }
  Pad.reset(); g.mouseX = 300; g.mouseY = 2;
  Pad.tick(g, spec, band, [pf(125, 75)]);
  check('edge.pad', at() === '799,300', 'Right: ' + at());
  Pad.tick(g, spec, band, [pf(140, 140)]); check('edge.pad.diagonal', at() === '799,599', 'slid to the corner: ' + at());
  Pad.tick(g, spec, band, [pf(75, 140)]); check('edge.pad.slide', at() === '400,599', 'slid to Down: ' + at());
  yield 150; Pad.tick(g, spec, band, []);
  check('edge.pad.lift', at() === '300,8' && !keys, 'back inside: ' + at() + ', ' + keys + ' keys sent');
  Pad.tick(g, spec, band, [pf(125, 75)]); Pad.tick(g, spec, band, []);
  var tapped = at(); yield 150; Pad.tick(g, spec, band, []);
  check('edge.pad.tap', tapped === '799,300' && at() === '300,8', 'a tap is held a moment: ' + tapped + ' then ' + at());
  Pad.tick(g, spec, band, [pf(125, 75)]); g.mouseX = 500; g.mouseY = 100;
  yield 150; Pad.tick(g, spec, band, []);
  check('edge.pad.theirs', at() === '500,100', 'a cursor moved meanwhile stays: ' + at());
  Pad.reset();
};
// Caesar III itself: into the first city by taps, then every arrow of the
// pad, every side of the picture and every black bar must scroll the map, and
// nothing may move once the finger is up. The camera tile is the pair its
// scroll routine (0x4ad8a1) writes. shotDir=<dir> keeps screens.
SCENARIOS.caesar = function* () {
  if (!installedApp('caesar3_demo')) { check('caesar', true, 'skipped: not fetched'); return; }
  if (!(yield* launch('caesar3_demo', { controls: '1' }, 30000))) return check('caesar', false, 'no window');
  var g = guest(), sd = T.env.params && T.env.params.shotDir, i;
  function rd(ga) { return new DataView(g.buffer).getInt32(g.exports.guest_to_wasm(ga) >>> 0, true); }
  function cam() { return [rd(0x7516a4), rd(0x7516a8)]; }
  function inCity() { return (rd(0x580b7c) & 255) === 1; }
  function shot(n) { if (sd) screenPpm(sd + '/caesar-' + n + '.ppm'); }
  // Nothing, Start new game, Continue, To the city: harmless elsewhere.
  var route = [[400, 500], [400, 172], [548, 320], [613, 502]];
  for (i = 0; i < 60 && guest() && !inCity(); i++) {
    var r = scr(route[i % 4][0], route[i % 4][1]); tap(r.x, r.y); yield 1500;
  }
  check('caesar.city', guest() && inCity(), 'after ' + i + ' taps');
  if (!guest() || !inCity()) { shot('fail'); return; }
  yield 1500;
  var v = g.view, W = T.env.w, H = T.env.h, u = T.env.scale || 1, n = 0;
  var pz = zoneById('wine_pad_dpad'), up = zoneById('wine_pad_up');
  check('caesar.zones', zoneById('wine_edge') && up && pz && Math.abs(pz.w - 3 * up.w) <= 3,
    'picture ' + [v.x, v.y, v.w, v.h] + ' of ' + W + 'x' + H + ', scale ' + u + ', pad ' + (pz && pz.w) + ', arrow ' + (up && up.w));
  shot('city');
  function* hold(name, x, y, sx, sy) {
    gid++; x = Math.round(x); y = Math.round(y);
    var hit = zoneAt(x, y), a = cam();
    T.aenv._fakeFinger = { hit: hit, x: x, y: y, x0: x, y0: y, id: gid };
    yield 1500;
    var b = cam(); if (name === 'pad.right') shot('pad'); lift(); yield 400;
    var c = cam(); yield 700;
    var d = cam(), dx = b[0] - a[0], dy = b[1] - a[1];
    function way(got, want) { return want ? got * want > 0 : got === 0; }
    check('caesar.' + name, way(dx, sx) && way(dy, sy) && c[0] === d[0] && c[1] === d[1] && inCity(),
      hit + ' moved ' + dx + ',' + dy + ', after the lift ' + (d[0] - c[0]) + ',' + (d[1] - c[1]) + ', cursor ' + g.mouseX + ',' + g.mouseY);
  }
  // Back and forth, so the map's own limit never hides a direction.
  var p = zoneById('wine_pad_dpad'), cx = p.x + p.w / 2, cy = p.y + p.h / 2, k = p.w / 3, q = k * 0.8;
  yield* hold('pad.left', cx - k, cy, -1, 0);
  yield* hold('pad.right', cx + k, cy, 1, 0);
  yield* hold('pad.up', cx, cy - k, 0, -1);
  yield* hold('pad.down', cx, cy + k, 0, 1);
  yield* hold('pad.upleft', cx - q, cy - q, -1, -1);
  yield* hold('pad.downright', cx + q, cy + q, 1, 1);
  var I = 10 * u, mx = v.x + v.w * 0.6, my = v.y + v.h * 0.3;
  yield* hold('side.left', v.x + I, my, -1, 0);
  yield* hold('side.right', v.x + v.w - I, my, 1, 0);
  yield* hold('side.top', mx, v.y + I, 0, -1);
  yield* hold('side.bottom', mx, v.y + v.h - I, 0, 1);
  if (v.x > 2 * I) {
    yield* hold('bar.left', v.x / 2, my, -1, 0);
    yield* hold('bar.right', (W + v.x + v.w) / 2, my, 1, 0); n += 2;
  }
  if (v.y > 2 * I) {
    yield* hold('bar.top', mx, v.y / 2, 0, -1); n++;
  }
  if (H - v.y - v.h > 2 * I) { yield* hold('bar.bottom', mx, v.y + v.h + I, 0, 1); n++; }
  check('caesar.bars', n >= 2, n + ' black bars tried');
  yield* closeAny();
};
SCENARIOS.keytap = function* () {
  // A typed key stays down long enough for a game that polls the key state.
  if (!(yield* launch('NOTEPAD.EXE'))) return;
  yield 400;
  var t0 = Date.now(), down = 0, up = 0;
  key('h', 'h');
  while (Date.now() - t0 < 1500 && !up) {
    yield 10;
    var on = !!guest().keys[0x48];
    if (on) down = Date.now() - t0; else if (down) up = Date.now() - t0;
  }
  check('keytap.held', down >= 80, 'down until ' + down + ' ms');
  check('keytap.released', up > 0 && up < 1000, 'up by ' + up + ' ms');
  key('l', 'lle'); yield 400;
  check('keytap.repeat', textLen() === 4, 'h + lle typed: ' + textLen() + ' characters');
  yield* closeAny();
};
SCENARIOS.dialogx = function* () {
  // Calculator's main window is a dialog: its title buttons must work too.
  if (!(yield* launch('calc', null, 15000))) return check('dialogx', false, 'calc: no window (tools/wine/fetch-apps.js calc)');
  yield 600; tapAt(mainWin().w - 48, 13); yield 800;
  check('dialogx.min', guest() && mainWin() && mainWin().minimized, 'minimize');
  yield* closeAny();
  if (!(yield* launch('calc', null, 15000))) return check('dialogx', false, 'no second window');
  yield 600; tapAt(mainWin().w - 14, 13);
  check('dialogx.close', yield* gone(3000), 'the X closes Calculator');
};
// A command button (the web's touch-controls `command:`): a press posts one
// WM_COMMAND with that id to the program's window. No v701 app has one
// (Funtris' New game became F2; Funtris itself still stops at its startup
// box here), so Minesweeper's pad gets one for the run: Game > New (510).
// The press must queue exactly one WM_COMMAND 510, lParam 0, to the main
// window, the guest must take it, and the flagged board must come back new.
SCENARIOS.command = function* () {
  var Pad = require('../../apps/tools/wine@full/_controls.js'), saved = Pad.DEFAULT.buttons;
  Pad.DEFAULT.buttons = [{ label: 'New game', command: 510, pos: 'br' }];
  try {
    if (!(yield* launch('WINMINE.EXE', { controls: '1' }))) return check('command', false, 'no window');
    var g = guest(), m = mainWin(), btn = zoneById('wine_pad_b0');
    check('command.shown', !!btn, btn ? 'New game at ' + btn.x + ',' + btn.y : 'no button');
    if (!btn) return;
    var cx = 15 + 8 + 16 * 7, cy = 95 + 8 + 16 * 7, board = function () { return hash(15, 95, 128, 128); };
    var fresh = board();
    tapAt(cx, cy, 'hold'); yield 500;   // hold = right button: a flag
    var flagged = board();
    var posts = [], push = g.inputQ.push;
    g.inputQ.push = function (ev) { if (ev && ev.msg === 0x111) posts.push(ev); return push.apply(this, arguments); };
    press('wine_pad_b0'); yield 300; lift(); yield 500;
    delete g.inputQ.push;
    var taken = !g.inputQ.some(function (ev) { return ev.msg === 0x111; });
    check('command.post', posts.length === 1 && posts[0].wParam === 510 && posts[0].lParam === 0 &&
      posts[0].hwnd === m.hwnd && taken,
      posts.length + ' WM_COMMAND ' + posts.map(function (p) { return p.wParam + ' -> 0x' + (p.hwnd >>> 0).toString(16); }).join(',') +
      ' (main 0x' + (m.hwnd >>> 0).toString(16) + '), ' + (taken ? 'taken by the guest' : 'still queued'));
    check('command.newgame', flagged !== fresh && board() === fresh, 'the flagged board comes back new');
    yield* closeAny();
  } finally { Pad.DEFAULT.buttons = saved; }
};
// The mouse on a touch screen (apps/tools/wine@full/_mouse.js, the web's
// rules). Minesweeper forced into trackpad mode (?mouse=trackpad): a drag
// moves the cursor by the finger's travel from where it is, wherever the
// finger starts; a tap or a long press clicks where the cursor is, not where
// the finger is; a tap then a drag holds the button. Moorhuhn: the catalog's
// trackpad, and the fullscreen picture fills the screen's width.
function cursorAt() { var g = guest(); return { x: g.mouseX | 0, y: g.mouseY | 0 }; }
// Move the guest cursor to guest point (gx, gy) with one trackpad drag that
// starts at screen point (sx, sy). The travel rounds away from zero: the
// trackpad truncates screen px / view scale, so a rounded-down drag at a
// fractional scale (3.07 on a 600x800 phone) stops one guest pixel short.
function* padMove(gx, gy, sx, sy) {
  var c = cursorAt(), s = guest().view.s;
  var away = function (d) { return d < 0 ? -Math.ceil(-d * s) : Math.ceil(d * s); };
  var dx = away(gx - c.x), dy = away(gy - c.y);
  dragStart(sx, sy); yield 16;
  dragTo(sx + Math.round(dx / 2), sy + Math.round(dy / 2)); yield 16;
  dragTo(sx + dx, sy + dy, true); yield 50;
}
SCENARIOS.mouse = function* () {
  if (!(yield* launch('WINMINE.EXE', { mouse: 'trackpad' }))) check('mouse.winmine', false, 'no window');
  else {
    var m = mainWin(), Mouse = require('../../apps/tools/wine@full/_mouse.js');
    var cx = function (i) { return m.x + 15 + 8 + 16 * i; }, cy = function (j) { return m.y + 95 + 8 + 16 * j; };
    var cell = function (i, j) { return hash(15 + 16 * i, 95 + 16 * j, 16, 16); };
    var far = scr(cx(0), cy(0)), far2 = scr(cx(0), cy(1));   // where the finger goes: never the target
    // Relative: the cursor moves by the drag's travel / the view scale,
    // and stays on the picture: a phone's view shows only the window
    // (view.src), so a cursor still at the desktop's 0,0 lands on its edge.
    var c0 = cursorAt(), s = guest().view.s, st = scr(cx(1), cy(6)), src = guest().view.src;
    var clampX = function (x) { return Math.max(src.x, Math.min(src.x + src.w - 1, x)); };
    var clampY = function (y) { return Math.max(src.y, Math.min(src.y + src.h - 1, y)); };
    dragStart(st.x, st.y); yield 16;
    dragTo(st.x + Math.ceil(5 * s), st.y - Math.ceil(3 * s), true); yield 50;
    var c1 = cursorAt();
    check('mouse.trackpad.relative', Mouse.pick(guest(), { mode: 'trackpad' }, guest().view) === 'trackpad' &&
      c1.x === clampX(c0.x + 5) && c1.y === clampY(c0.y - 3),
      'drag of (5,-3) guest px from ' + st.x + ',' + st.y + ': cursor ' + c0.x + ',' + c0.y + ' -> ' + c1.x + ',' + c1.y);
    yield 500;
    yield* padMove(cx(7), cy(7), far.x, far.y);
    var c2 = cursorAt();
    check('mouse.trackpad.move', c2.x === cx(7) && c2.y === cy(7), 'cursor on cell 7,7 (' + c2.x + ',' + c2.y + ')');
    // Right click at the cursor: a hold elsewhere flags cell 7,7, not cell 0,0.
    yield 500;
    var f77 = cell(7, 7), f00 = cell(0, 0);
    tap(far.x, far.y, 'hold'); yield 300;
    check('mouse.trackpad.rightclick', cell(7, 7) !== f77 && cell(0, 0) === f00, 'a hold on cell 0,0 flags cell 7,7 (the cursor)');
    // The long press, timed by the app off the live finger (550 ms), and
    // its release adds nothing.
    var f77b = cell(7, 7);
    gid++;
    T.aenv._fakeFinger = { hit: 'wine_win', x: far2.x, y: far2.y, x0: far2.x, y0: far2.y, id: gid };
    yield 300;
    var early = cell(7, 7) === f77b;
    yield 500;
    var f77c = cell(7, 7);
    T.aenv._fakeFinger = null;
    send({ kind: 'hold', hit: 'wine_win', touch: touchOf(far2.x, far2.y, far2.x, far2.y) }); yield 300;
    check('mouse.trackpad.longpress', early && f77c !== f77b && cell(7, 7) === f77c && cell(0, 1) === hash(15, 95 + 16, 16, 16),
      'still finger: nothing at 300 ms, a right click at the cursor by 800 ms, none on release');
    // Tap = left click at the cursor.
    yield 500;
    yield* padMove(cx(2), cy(2), far.x, far.y);
    yield 500;
    var b22 = cell(2, 2);
    tap(far.x, far.y); yield 400;
    check('mouse.trackpad.tap', cell(2, 2) !== b22 && cell(0, 0) === f00,
      'a tap on cell 0,0 opens cell 2,2 (the cursor)');
    // Tap, then a drag within 400 ms: the left button is held for the drag.
    yield 500;
    var g = guest();
    // (no frame between the tap and the drag: a host frame here runs a guest
    // slice, which can outlast the 400 ms window on the Mac runner)
    tap(far.x, far.y);
    dragStart(far.x, far.y);
    dragTo(far.x + 4 * s, far.y); yield 16;
    var held = !!(g.mouseButtons & 1);
    dragTo(far.x + 8 * s, far.y, true); yield 50;
    check('mouse.trackpad.tapdrag', held && !(g.mouseButtons & 1), 'tap-and-drag holds the button, the lift lets go');
    // The drawn cursor: the arrow's black tip at the cursor's screen point.
    yield* closeAny();
  }
  // Without the override Minesweeper is direct (the web's 'auto' outside a
  // fullscreen game): a tap clicks under the finger.
  if (yield* launch('WINMINE.EXE')) {
    var m2 = mainWin(), Mouse2 = require('../../apps/tools/wine@full/_mouse.js');
    check('mouse.direct.default', Mouse2.pick(guest(), Mouse2.cfgOf(null, {}), guest().view) === 'direct', 'desktop program: direct');
    var p = scr(m2.x + 23 + 16 * 4, m2.y + 103 + 16 * 4);
    tap(p.x, p.y); yield 300;
    var c = cursorAt();
    check('mouse.direct.tap', c.x === m2.x + 23 + 64 && c.y === m2.y + 103 + 64, 'cursor under the finger');
    var ex = guest().exports;
    check('mouse.cursor.shown', !Mouse2.guestHidden(guest()), 'Minesweeper shows its pointer (ShowCursor count ' +
      (ex.get_cursor_display_count ? ex.get_cursor_display_count() | 0 : '?') + ', cursor ' + (ex.get_cursor ? ex.get_cursor() >>> 0 : '?') + ')');
    yield* closeAny();
  }
  if (!installedApp('moorhuhn')) check('mouse.moorhuhn', true, 'skipped: not fetched');
  else if (!(yield* launch('moorhuhn'))) check('mouse.moorhuhn', false, 'no window');
  else {
    var v;
    for (var i = 0; i < 100; i++) { v = guest().view; if (v && v.exclusive) break; yield 100; }
    var env = T.aenv;
    check('fit.moorhuhn', v && v.exclusive && (env.w < env.h ? v.w === env.w : v.h >= env.h - 200) &&
      Math.abs(v.w / v.h - v.src.w / v.src.h) < 0.01 && Math.abs(v.x + v.w / 2 - env.w / 2) <= 1,
      v ? 'exclusive ' + v.src.w + 'x' + v.src.h + ' shown ' + v.w + 'x' + v.h + ' at ' + v.x + ',' + v.y + ' (x' + v.s.toFixed(3) + ')' : 'no view');
    var M2 = require('../../apps/tools/wine@full/_mouse.js');
    check('mouse.moorhuhn.trackpad', M2.pick(guest(), M2.cfgOf(require('_wine_apps').app('moorhuhn'), {}), v) === 'trackpad',
      'catalog mode trackpad (the web\'s mobileTouch)');
    // The cursor stays on the picture: a first drag brings it in from 0,0.
    var st2 = { x: v.x + 50, y: v.y + 50 };
    dragStart(st2.x, st2.y); yield 16;
    dragTo(st2.x + Math.round(100 * v.s), st2.y + Math.round(100 * v.s), true); yield 300;
    var a = cursorAt();
    dragStart(st2.x, st2.y); yield 16;
    dragTo(st2.x + Math.round(40 * v.s), st2.y + Math.round(20 * v.s), true); yield 50;
    var b = cursorAt();
    check('mouse.moorhuhn.relative', Math.abs(b.x - a.x - 40) <= 1 && Math.abs(b.y - a.y - 20) <= 1,
      'drag of (40,20) guest px from the same spot: ' + a.x + ',' + a.y + ' -> ' + b.x + ',' + b.y);
    // The soft keyboard: off when a program starts, the taskbar toggle turns
    // it on and off, and it goes with the program.
    var U = app._test.ui;
    var kbd0 = U.kbd;
    tapId('wine_kbd'); var kOn = U.kbd; yield 16;
    tapId('wine_kbd'); var kOff = !U.kbd; yield 16;
    check('kbd.toggle', !kbd0 && kOn && kOff, 'off at launch, the toggle turns it on and off');
    tapId('wine_kbd'); yield 16;
    // The close chip (the web's #page-fullscreen-exit): top right, a target
    // of at least 44 pt, and a tap closes the program. A phone-sized screen
    // (layout().phone: 600x800, the A142) has no chip by design: the web's
    // single-app rule, the program under a Back header (docs/berrry-wine.md),
    // so there the header's Back is the way out and must do the same job.
    var phone = app._test.layout(env).phone;
    var chip = zoneById('wine_close'), u = env.scale || 1, back = zoneById('back_btn');
    if (phone) check('close.chip.zone', !chip && !!back && back.y < 100 * u,
      chip ? 'chip on a phone at ' + chip.x + ',' + chip.y : back ? 'phone: no chip, Back ' + back.w + 'x' + back.h + ' at ' + back.x + ',' + back.y : 'phone: no Back');
    else check('close.chip.zone', !!chip && chip.w >= 44 * u && chip.x + chip.w > env.w - 40 * u && chip.y < 100 * u,
      chip ? 'chip ' + chip.w + 'x' + chip.h + ' at ' + chip.x + ',' + chip.y : 'no chip');
    var t0 = Date.now();
    tapId(phone ? 'back_btn' : 'wine_close');
    for (var k = 0; k < 120 && guest(); k++) yield 100;
    check('close.chip', !guest() && !U.kbd, guest() ? 'still running' : 'closed in ' + (Date.now() - t0) + 'ms, keyboard off');
    if (yield* launch('moorhuhn')) {
      // The chip comes back with the full-screen picture (never on a phone).
      var ex2 = !!(guest().view && guest().view.exclusive) && !phone;
      check('kbd.relaunch', !U.kbd && !!zoneById('wine_close') === ex2,
        (U.kbd ? 'keyboard on' : 'keyboard off') + ' on relaunch, chip ' + (zoneById('wine_close') ? 'shown' : 'none'));
    }
    yield* closeAny();
  }
};
// The drawn cursor is the guest's (lib/_wine.js cursorImage, _cursors.js):
// Notepad's edit control selects the system I-beam, Heroes II its own
// cursor (the web's touch-cursor.js draws the same).
function curDesc(c) {
  return !c ? 'none' : c.image ? 'image ' + c.image.width + 'x' + c.image.height + ' hot ' + c.image.hotX + ',' + c.image.hotY : 'shape ' + c.shape;
}
SCENARIOS.cursor = function* () {
  if (yield* launch('NOTEPAD.EXE')) {
    tapAt(100, 100); yield 300;
    var c = guest().cursorImage();
    check('cursor.notepad.ibeam', c && c.shape === 'text', curDesc(c) + ' (handle 0x' + (guest().cursorHandle >>> 0).toString(16) + ')');
    yield* closeAny();
  }
  if (!installedApp('heroes2_demo')) { check('cursor.heroes', true, 'skipped: not fetched'); return; }
  if (!(yield* launch('heroes2_demo'))) return check('cursor.heroes', false, 'no window');
  var g = guest(), ok = false, h;
  for (var i = 0; i < 300 && !ok; i++) {
    yield 100;
    h = g.cursorImage();
    ok = !!(h && h.image);
  }
  var e = g.exports;
  var img = h && h.image, lit = 0;
  for (var k = 3; img && k < img.data.length; k += 4) if (img.data[k]) lit++;
  check('cursor.heroes', ok && lit > 20 && !require('../../apps/tools/wine@full/_mouse.js').guestHidden(g),
    curDesc(h) + ', ' + lit + ' opaque px, handle 0x' + (g.cursorHandle >>> 0).toString(16) + ', ShowCursor ' +
    (e.get_cursor_display_count ? e.get_cursor_display_count() | 0 : '?'));
  yield* closeAny();
};
// Two fingers (_mouse.js observe, from env.touches(); here `_fakeFingers`
// with `_fakeFinger` as the kernel's first finger). Minesweeper is direct:
// a two-finger tap right-clicks (flags) under the first finger and nothing
// else reaches the guest; the long press still right-clicks; a slow pair
// does nothing; a parallel drag is the wheel.
SCENARIOS.touch2 = function* () {
  if (!(yield* launch('WINMINE.EXE'))) return check('touch2.launch', false, 'no window');
  var m = mainWin(), g = guest(), Mouse = require('../../apps/tools/wine@full/_mouse.js');
  var gx = function (i) { return m.x + 23 + 16 * i; }, gy = function (j) { return m.y + 103 + 16 * j; };
  var cell = function (i, j) { return hash(15 + 16 * i, 95 + 16 * j, 16, 16); };
  var log2 = [], od = g.pointerDown, ou = g.pointerUp, ow = g.wheel, wheels = [];
  g.pointerDown = function (x, y, b) { log2.push('d' + b + '@' + x + ',' + y); return od.apply(g, arguments); };
  g.pointerUp = function (x, y, b) { log2.push('u' + b + '@' + x + ',' + y); return ou.apply(g, arguments); };
  g.wheel = function (x, y, d) { wheels.push(d); return ow.apply(g, arguments); };
  var u = T.aenv.scale || 1;
  function fingerAt(id, p, q) { return { id: id, x: q ? q.x : p.x, y: q ? q.y : p.y, x0: p.x, y0: p.y }; }
  // The pair's timing on a virtual clock: a frame here runs a guest slice
  // that can outlast a whole tap.
  var vt = 0, step = function (ms) { vt += ms; return ms; };
  Mouse._state.clock = function () { return vt; };
  function* twoFingers(p, holdMs, dy) {
    gid++;
    // The second finger lands to the left: on the 600x800 window a
    // finger 90 pt right of cell 7 is off the picture and does not count.
    var a = fingerAt(1, p), b0 = { x: p.x - 90 * u, y: p.y };
    T.aenv._fakeFinger = { hit: 'wine_win', x: p.x, y: p.y, x0: p.x, y0: p.y, id: gid };
    T.aenv._fakeFingers = [a]; yield step(30);
    T.aenv._fakeFingers = [a, fingerAt(2, b0)]; yield step(holdMs / 2);
    if (dy) for (var k = 1; k <= 5; k++) {
      var q1 = { x: p.x, y: p.y + dy * k / 5 }, q2 = { x: b0.x, y: b0.y + dy * k / 5 };
      T.aenv._fakeFinger.x = q1.x; T.aenv._fakeFinger.y = q1.y;
      T.aenv._fakeFingers = [fingerAt(1, p, q1), fingerAt(2, b0, q2)]; yield step(30);
      send({ kind: 'drag', pressed: 'wine_win', touch: touchOf(q1.x, q1.y, p.x, p.y),
        drag: { startX: p.x, startY: p.y, x: q1.x, y: q1.y, active: true } });
    }
    yield step(holdMs / 2);
    // The first finger lifts (the kernel's tap / dragend), then the second.
    var f = T.aenv._fakeFinger;
    T.aenv._fakeFingers = [T.aenv._fakeFingers[1]]; T.aenv._fakeFinger = null;
    if (dy) send({ kind: 'dragend', pressed: 'wine_win', touch: touchOf(f.x, f.y, p.x, p.y),
      drag: { startX: p.x, startY: p.y, x: f.x, y: f.y, ended: true } });
    else send({ kind: 'tap', hit: 'wine_win', touch: touchOf(p.x, p.y, p.x, p.y) });
    yield step(30);
    T.aenv._fakeFingers = []; yield 400;
  }
  // 1. a quick two-finger tap on cell 7,7
  var p77 = scr(gx(7), gy(7)), c77 = cell(7, 7), board = hash(15, 95, 128, 128);
  yield* twoFingers(p77, 120, 0);
  var want = ['d2@' + gx(7) + ',' + gy(7), 'u2@' + gx(7) + ',' + gy(7)];
  check('touch2.rightclick', log2.join(' ') === want.join(' ') && cell(7, 7) !== c77 && !Mouse._state.two,
    'guest saw [' + log2.join(' ') + '] (want ' + want.join(' ') + '), cell 7,7 flagged: ' + (cell(7, 7) !== c77));
  // 2. the long press still right-clicks (one finger, held still 800 ms)
  log2.length = 0;
  var p55 = scr(gx(5), gy(5)), c55 = cell(5, 5);
  gid++;
  T.aenv._fakeFinger = { hit: 'wine_win', x: p55.x, y: p55.y, x0: p55.x, y0: p55.y, id: gid };
  T.aenv._fakeFingers = [fingerAt(3, p55)]; yield 800;
  T.aenv._fakeFingers = []; T.aenv._fakeFinger = null;
  send({ kind: 'hold', hit: 'wine_win', touch: touchOf(p55.x, p55.y, p55.x, p55.y) }); yield 300;
  check('touch2.longpress', log2.join(' ') === 'd2@' + gx(5) + ',' + gy(5) + ' u2@' + gx(5) + ',' + gy(5) && cell(5, 5) !== c55,
    'one still finger: [' + log2.join(' ') + ']');
  // 3. a slow pair (held 700 ms) is no click and no long press
  log2.length = 0;
  var p33 = scr(gx(3), gy(3)), c33 = cell(3, 3);
  yield* twoFingers(p33, 700, 0);
  check('touch2.slow', !log2.length && cell(3, 3) === c33, 'held pair: [' + log2.join(' ') + ']');
  // 4. a parallel drag is the wheel (one notch per 24 px), no click
  log2.length = 0; wheels.length = 0;
  yield* twoFingers(scr(gx(2), gy(2)), 100, 100 * u);
  check('touch2.wheel', wheels.length === 4 && wheels.every(function (d) { return d > 0; }) && !log2.length,
    wheels.length + ' notches ' + JSON.stringify(wheels) + ', clicks [' + log2.join(' ') + ']');
  check('touch2.board', hash(15, 95, 128, 128) !== board, 'nothing opened but the flags');
  delete T.aenv._fakeFingers; T.aenv._fakeFinger = null;
  g.pointerDown = od; g.pointerUp = ou; g.wheel = ow;
  yield* closeAny();
  // The wheel reaches the guest: Notepad scrolled to its end scrolls back
  // up for a two-finger drag upward (EM_GETFIRSTVISIBLELINE).
  if (yield* launch('NOTEPAD.EXE')) {
    tapAt(100, 100); yield 200;
    for (var n = 0; n < 60; n++) key('Enter');
    yield* settle();
    var edit = null, gg = guest(), mm = mainWin();
    for (var kw in gg.windows) {
      var w = gg.windows[kw];
      if (w.child && gg.exports.wnd_get_parent && (gg.exports.wnd_get_parent(w.hwnd) >>> 0) === (mm.hwnd >>> 0)) edit = w.hwnd;
    }
    var first = function () { return edit ? gg.exports.send_message(edit, 0x00CE, 0, 0) | 0 : -1; };
    var f0 = first(), nw = 0, ow2 = gg.wheel;
    gg.wheel = function () { var r = ow2.apply(gg, arguments); if (r) nw++; return r; };
    yield* twoFingers(at(150, 200), 100, -100 * u);
    yield* waitFor(function () { return first() < f0; }, 3000);
    var f1 = first();
    check('touch2.wheel.notepad', f0 > 0 && f1 < f0, nw + ' notches, first visible line ' + f0 + ' -> ' + f1 + ' (edit 0x' + (edit >>> 0).toString(16) + ', focus 0x' + ((gg.exports.get_focus_hwnd() >>> 0).toString(16)) + ')');
    yield* closeAny();
  }
  Mouse._state.clock = null;
};
// Sound (lib/_wine_audio.js). Winamp plays C:\DEMO.MP3 through
// out_wave.dll's waveOut (the web's test-winamp-audio.js): buffers are
// written, WOM_DONE comes back, the position moves, and the mix is not
// silence (with params.pcm=1 also written to data/wine-audio-*.pcm, 44.1 kHz
// mono s16le). Moorhuhn
// plays DirectSound buffers from its menu.
function pcmCheck(name, file) {
  var A = guest().audio, pcm = A.capture(), nz = 0, sum = 0;
  for (var i = 0; i < pcm.length; i++) { var x = pcm[i]; if (x) nz++; sum += x * x; }
  var rms = pcm.length ? Math.sqrt(sum / pcm.length) : 0;
  var keep = T.env.params && T.env.params.pcm;
  if (keep && pcm.length) T.env.fs.writeBytes(file, new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.length * 2));
  check(name, nz > 4410 && rms > 30, (pcm.length / 44100).toFixed(1) + ' s mixed, ' + nz + ' non-zero samples, rms ' +
    Math.round(rms) + (keep ? ' -> data/' + file : ''));
}
SCENARIOS.midi = function* () { yield* midiChecks(); };
SCENARIOS.audio = function* () {
  if (!installedApp('winamp')) check('audio.winamp', true, 'skipped: not fetched');
  else if (!(yield* launch('winamp', { audioCapture: '30' }))) check('audio.winamp', false, 'no window');
  else {
    var A = guest().audio, c = A.counts;
    yield 1500;
    // The first-run "Winamp Setup" dialog: IDCANCEL, as the web's test
    // posts it (WM_COMMAND 2).
    var dlg = mainWin();
    if (dlg && /Setup/.test(dlg.title || '')) {
      guest().exports.post_message_q(dlg.hwnd >>> 0, 0x111, 2, 0);
      yield* waitFor(function () { var m = mainWin(); return m && !/Setup/.test(m.title || ''); }, 4000);
    }
    var mw = mainWin();
    log(T.env, 'winamp main ' + (mw && JSON.stringify({ t: mw.title, x: mw.x, y: mw.y, w: mw.w, h: mw.h })));
    // Play: the button on the classic skin, else the X hotkey.
    for (var i = 0; i < 3 && !c.waveWrites; i++) {
      tapAt(50, 97); yield 1500;
      if (!c.waveWrites) { key('x', 'x'); yield 1500; }
    }
    yield* waitFor(function () { return c.womDone > 4; }, 8000);
    check('audio.waveout.write', c.waveOpens > 0 && c.waveWrites > 2,
      c.waveOpens + ' open, ' + c.waveWrites + ' buffers, ' + c.waveBytes + ' bytes');
    var h = c.lastWaveOut, p0 = A.getPos(h), d0 = c.womDone;
    yield 1000;
    var p1 = A.getPos(h), d1 = c.womDone;
    check('audio.waveout.done', d1 > d0 && d0 > 0, 'WOM_DONE ' + d0 + ' -> ' + d1 + ' in 1 s');
    // 22050 Hz stereo 16-bit is 88200 bytes a second of real time.
    check('audio.waveout.pos', p1 > p0, 'position ' + p0 + ' -> ' + p1 + ' (' + (p1 - p0) + ' bytes in 1 s)');
    pcmCheck('audio.winamp.pcm', 'wine-audio-winamp.pcm');
    var s = A.stats();
    log(T.env, 'audio stats ' + JSON.stringify(s));
    yield* closeAny();
  }
  if (!installedApp('moorhuhn')) check('audio.moorhuhn', true, 'skipped: not fetched');
  else if (!(yield* launch('moorhuhn', { audioCapture: '20' }))) check('audio.moorhuhn', false, 'no window');
  else {
    yield 8000;
    // a slow phone reaches the first sound effect later: listen on (the
    // capture holds 20 s) until a non-zero sample, a second at a time
    for (var t = 0, seen = 0; t < 12; t++) {
      var pcm = guest().audio.capture(), loud = false;
      for (var j = seen; pcm && j < pcm.length && !loud; j++) loud = pcm[j] !== 0;
      if (loud) break;
      seen = pcm ? pcm.length : 0;
      yield 1000;
    }
    var c2 = guest().audio.counts;
    check('audio.dsound.play', c2.plays > 0, c2.plays + ' DirectSound plays');
    pcmCheck('audio.moorhuhn.pcm', 'wine-audio-moorhuhn.pcm');
    log(T.env, 'audio stats ' + JSON.stringify(guest().audio.stats()));
    yield* closeAny();
  }
  yield* midiChecks();
};
// MIDI (lib/_wine_midi.js): with env.midi each program's music must reach
// the mix -- counts.audible / energy are what the synth alone added, so a
// program's wave sounds do not pass for music.
function midiParams(sec) {
  var p = { audioCapture: String(sec) };
  if (T.env.params && T.env.params.soundfont) p.soundfont = T.env.params.soundfont;
  return p;
}
function midiCounts() { var A = guest() && guest().audio; return A && A.midi ? A.midi.counts : null; }
function midiCheck(name, c, minSec) {
  var rms = c.audible ? Math.sqrt(c.energy / c.audible) * 32768 : 0;
  check(name, c.audible > 44100 * minSec && rms > 30, (c.audible / 44100).toFixed(1) + ' s of music, rms ' + Math.round(rms) +
    ' (' + c.opens + ' midiOut/stream, ' + c.seqPlays + ' MCI plays, ' + c.shortMsgs + ' short, ' + c.streamEvents + ' stream events, ' +
    c.momDone + ' MOM_DONE, synth ' + (c.loaded ? 'loaded' : 'silent') + ')');
}
// The MIDI rules against a fake guest (memory, a window that records
// posts) and a clock the test moves: MOM_OPEN, MOM_POSITIONCB when a flagged
// event is heard, MOM_DONE when the buffer's last event is heard (not when
// it is mixed), MM_MCINOTIFY SUCCESSFUL / SUPERSEDED / ABORTED. Run with the
// real synth and with one whose SoundFont is missing (same timing, silent).
function midiUnit(synth) {
  var WineMidi = require('_wine_midi'), u8 = new Uint8Array(1 << 16), posts = [], P = 0, W = 0, LEAD = 2646;
  var M = WineMidi.create({ synth: synth, soundfont: function () { return T.env.params.soundfont || '/missing.sf2'; },
    mem: function () { return u8; }, exports: function () { return { post_message_q: function (h, m, w, l) { posts.push({ t: P, h: h, m: m, w: w >>> 0, l: l >>> 0 }); return 1; } }; },
    clock: { now: function () { return Math.max(W, P + LEAD); }, played: function () { return P; }, start: function () {} },
    log: function () {} });
  var acc = new Float32Array(882), I = M.imports, heard = 0;
  function w32(at, v) { u8[at] = v & 255; u8[at + 1] = v >>> 8 & 255; u8[at + 2] = v >>> 16 & 255; u8[at + 3] = v >>> 24 & 255; }
  function r32(at) { return (u8[at] | u8[at + 1] << 8 | u8[at + 2] << 16 | u8[at + 3] << 24) >>> 0; }
  function ms(t) {   // advance the heard clock to t ms, mixing ahead as the mixer does
    var to = t * 44.1;
    while (P < to) {
      while (W < P + LEAD + 882) { acc.fill(0); M.mix(acc, W, 882); for (var i = 0; i < 882; i++) if (acc[i]) heard++; W += 882; }
      P = Math.min(to, P + 441); M.pump();
    }
  }
  function first(m) { for (var i = 0; i < posts.length; i++) if (posts[i].m === m) return posts[i]; return null; }
  var r = {};
  // midiStream: division 96, default tempo (1 tick = 5.2 ms); note on, then
  // after 96 ticks note off with MEVT_F_CALLBACK, then 96 ticks of MEVT_NOP.
  var h = I.midi_stream_open(0, 0x1234, 0, 0x10000);
  M.pump();
  r.open = h > 0 && !!first(0x3C7);
  w32(0x100, 8); w32(0x104, 96); I.midi_stream_property(h, 0x100, 0x80000001);
  var ev = [[0, 0x00403C90], [96, 0x40000000 | 0x3C80], [96, 0x02000000]];
  ev.forEach(function (e, i) { w32(0x300 + i * 12, e[0]); w32(0x304 + i * 12, 0); w32(0x308 + i * 12, e[1]); });
  w32(0x200, 0x300); w32(0x204, 36); w32(0x208, 36); w32(0x210, 0);
  r.prep = I.midi_header(h, 0x200, 0x200, 0x300, 64, 0) === 0 && I.midi_header(h, 0x200, 0x200, 0x300, 64, 2) === 0;
  I.midi_stream_control(h, 2);
  ms(400);
  r.early = !first(0x3CA) && !first(0x3C9);
  ms(1300);
  var pc = first(0x3CA), done = first(0x3C9);
  r.posCb = pc && pc.t / 44.1;
  r.done = done && done.t / 44.1;
  r.doneFlag = (r32(0x210) & 5) === 1;
  r.offset = r32(0x21C);
  I.midi_stream_control(h, 0);
  M.pump();
  r.close = !!first(0x3C8);
  r.streamHeard = heard;
  // MCI sequencer: a 500 ms song (one note at 96 ppq, 120 bpm).
  var smf = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0, 0x60, 0x4d, 0x54, 0x72, 0x6b, 0, 0, 0, 12,
    0, 0x90, 0x3c, 0x64, 0x60, 0x80, 0x3c, 0, 0, 0xff, 0x2f, 0];
  var seq = M.seqOpen(new Uint8Array(smf), 'unit.mid'), pw = 0x400;
  w32(pw, 0x777);
  var t0 = P / 44.1;
  posts = []; heard = 0;
  M.seqCommand(seq, 0x0806, 1, pw, 3);   // play notify
  ms(t0 + 300);
  M.seqCommand(seq, 0x0806, 1 | 4, pw, 3);   // play from 0 notify: supersedes the first
  ms(t0 + 1200);
  r.mci = posts.filter(function (p) { return p.m === 0x3B9; }).map(function (p) { return p.w + '@' + Math.round(p.t / 44.1 - t0) + (p.l === 3 && p.h === 0x777 ? '' : '!'); }).join(' ');
  M.seqCommand(seq, 0x0806, 1 | 4, pw, 3);
  ms(t0 + 1400);
  M.seqCommand(seq, 0x0808, 0, pw, 3);   // stop: aborts the pending notify
  ms(t0 + 1500);
  r.mciAbort = posts.filter(function (p) { return p.m === 0x3B9 && p.w === 4; }).length === 1;
  r.seqHeard = heard;
  M.seqClose(seq);
  M.close();
  return r;
}
function midiUnitCheck(name, r, sound) {
  // A message sent now is heard after the mixer's lead (60 ms here): MOM_POSITIONCB
  // at the note off (500 ms after), MOM_DONE at the end (1000 ms), each
  // within one 10 ms clock step.
  var near = function (v, t) { return v != null && v >= t + 60 && v < t + 60 + 20; };
  check(name + '.stream', r.open && r.prep && r.early && near(r.posCb, 500) && r.offset === 12 && near(r.done, 1000) && r.doneFlag && r.close,
    'MOM_POSITIONCB at ' + (r.posCb && r.posCb.toFixed(0)) + ' ms (offset ' + r.offset + '), MOM_DONE at ' + (r.done && r.done.toFixed(0)) +
    ' ms, MHDR_DONE ' + r.doneFlag + ', open/close ' + r.open + '/' + r.close);
  // SUPERSEDED (2) at the second play (the next pump), SUCCESSFUL (1) when
  // its song ends 500 ms later (+ the lead, + what was already mixed).
  check(name + '.mci', /^2@3[01]\d 1@8[6-9]\d$/.test(r.mci) && r.mciAbort, 'MM_MCINOTIFY ' + r.mci + ', stop -> ABORTED ' + r.mciAbort);
  check(name + '.sound', sound ? r.streamHeard > 4410 && r.seqHeard > 4410 : r.streamHeard === 0 && r.seqHeard === 0,
    (sound ? 'synth: ' : 'no SoundFont: ') + r.streamHeard + ' + ' + r.seqHeard + ' non-zero samples');
}
function* midiApp(id, name, sec, act, ok) {
  if (!installedApp(id)) return check(name, true, 'skipped: not fetched');
  if (!(yield* launch(id, midiParams(sec)))) return check(name, false, 'no window');
  yield* act();
  ok(midiCounts());
  yield* closeAny();
}
function vk(k) {
  var m = mainWin();
  if (!m) return;
  guest().exports.post_message_q(m.hwnd >>> 0, 0x100, k, 0);
  guest().exports.post_message_q(m.hwnd >>> 0, 0x101, k, 0);
}
function* midiChecks() {
  if (!T.env.midi) return check('audio.midi', true, 'skipped: no env.midi on this host');
  var S = T.env.midi;
  midiUnitCheck('audio.midi.unit', midiUnit(S), !!T.env.params.soundfont);
  midiUnitCheck('audio.midi.unit.silent', midiUnit({ load: function () { return 0; }, error: function () { return 'no file'; }, parseFile: S.parseFile }), false);
  // Pinball: Options > Music (WM_COMMAND 202, off by default) plays
  // PINBALL.MID through the MCI sequencer with MCI_NOTIFY; F2 (new game)
  // stops it, which aborts the notify (MM_MCINOTIFY to its window).
  var pin = null;
  yield* midiApp('pinball', 'audio.midi.pinball', 20, function* () {
    yield 5000;
    guest().exports.post_message_q(mainWin().hwnd >>> 0, 0x111, 202, 0);
    // 8 s from when the song starts (a slow phone takes a while to get there)
    yield* waitFor(function () { var c = midiCounts(); return c && c.seqPlays > 0; }, 10000);
    yield 8000;
    var c = midiCounts();
    pin = { audible: c.audible, energy: c.energy };
    vk(0x71); yield 2000;
  }, function (c) {
    var c0 = {}; for (var k in c) c0[k] = c[k];
    if (pin) { c0.audible = pin.audible; c0.energy = pin.energy; }
    // The song's first note is 4 beats in; 2-6 s of 8 are heard.
    midiCheck('audio.midi.pinball.pcm', c0, 2);
    check('audio.midi.pinball.notify', c.seqPlays > 0 && c.mciNotify > 0, c.mciNotify + ' MM_MCINOTIFY after F2');
  });
  // SimCity 2000 demo: mciSendCommand play notify of SOUNDS\10001.MID at start.
  yield* midiApp('simcity2000_demo', 'audio.midi.simcity', 20, function* () { yield 10000; },
    function (c) { midiCheck('audio.midi.simcity.pcm', c, 4); });
  // DX-Ball: midiStream with CALLBACK_FUNCTION; Escape and a click reach the
  // title, which queues 25 buffers and restarts the stream.
  yield* midiApp('dxball', 'audio.midi.dxball', 20, function* () {
    yield 5000; vk(27); yield 1500; tapAt(320, 240); yield 6000;
  }, function (c) {
    midiCheck('audio.midi.dxball.pcm', c, 0.3);
    check('audio.midi.dxball.stream', c.streamOuts > 0 && c.streamEvents > 0 && c.momDone === c.streamOuts,
      c.streamOuts + ' buffers, ' + c.streamEvents + ' events, ' + c.momDone + ' MOM_DONE, callbacks ' + c.cbFired + ' run / ' + c.cbDropped + ' dropped');
  });
  // Heroes II demo: Miles (MSS32) opens midiOut, sends its channel setup and
  // plays the menu's XMI song from its timeSetEvent service. The registry
  // starts as a host without a MIDI device left it (Music Volume 0, no
  // @host mark), which the app must drop or Heroes stays silent.
  if (installedApp('heroes2_demo')) T.env.fs.write('wine/apps/heroes2_demo/registry.json', JSON.stringify({
    'HKLM\\SOFTWARE\\New World Computing\\Heroes of Might and Magic 2 Demo\\1.0': { values: { 'Music Volume': { type: 4, data: 0 } } } }));
  yield* midiApp('heroes2_demo', 'audio.midi.heroes', 20, function* () { yield 10000; }, function (c) {
    check('audio.midi.heroes.open', c.opens > 0 && c.shortMsgs > 240, c.opens + ' midiOut, ' + c.shortMsgs + ' short messages');
    midiCheck('audio.midi.heroes.pcm', c, 2);
  });
};
// A program that saves its window rect on exit must save the normal one,
// not the minimised caption: WordPad stores GetWindowPlacement's
// rcNormalPosition as Options\\FrameRect and reopened as a 112x27 title bar
// after it was closed while minimised.
SCENARIOS.placement = function* () {
  var rp = 'wine/apps/wordpad/registry.json';
  T.env.fs.unlink(rp);
  if (!(yield* launch('wordpad'))) return check('placement.launch', false, 'no window');
  var m = mainWin(), r0 = [m.x, m.y, m.x + m.w, m.y + m.h];
  guest().sysCommand(m.hwnd, 0xF020); yield 500;
  check('placement.min', mainWin() && mainWin().minimized, 'minimised');
  var how = yield* closePolitely();
  var fr = null;
  try {
    var reg = JSON.parse(T.env.fs.read(rp) || '{}');
    for (var k in reg) if (/wordpad\\options$/i.test(k) && reg[k].values.FrameRect) fr = reg[k].values.FrameRect.data;
  } catch (e) { fr = null; }
  var got = fr ? [0, 4, 8, 12].map(function (o) { return fr[o] | fr[o + 1] << 8 | fr[o + 2] << 16 | fr[o + 3] << 24; }) : null;
  check('placement.framerect', got && got.join() === r0.join(),
    'closed: ' + how + ', saved ' + (got ? got.join(',') : 'none') + ' want ' + r0.join(','));
  T.env.fs.unlink(rp);
};

// Desktop icons from the executables (lib/_wine_icons.js, the web's
// resources-icon.js extractIconRgba). Unit: the staged NOTEPAD/SOL/SKI32
// icons (wine/icons/<EXE>.rgba) are the web's own extraction of those exes,
// so ours must give the same bytes; a 16-bit NE exe (JezzBall) decodes too.
// App: the catalog's iconFrom 'exe' programs (DX-Ball, Blobby Volley) get a
// real, non-uniform icon, 32 px or (Blobby) 64 px, and the cache file
// round-trips.
function iconStats(img) {
  if (!img || !img.data) return null;
  var seen = {}, colours = 0, opaque = 0;   // colours of the visible pixels
  for (var i = 0; i < img.data.length; i += 4) {
    if (!img.data[i + 3]) continue;
    opaque++;
    var k = img.data[i] << 16 | img.data[i + 1] << 8 | img.data[i + 2];
    if (!seen[k]) { seen[k] = 1; colours++; }
  }
  return { w: img.width, h: img.height, colours: colours, opaque: opaque,
    ok: img.data.length === img.width * img.height * 4 && colours >= 2 && opaque > 0 };
}
SCENARIOS.icons = function* () {
  var WineIcons = require('_wine_icons'), WineApps = require('_wine_apps'), fs = T.env.fs;
  ['NOTEPAD', 'SOL', 'SKI32'].forEach(function (n) {
    var exe = fs.readBytes('wine/' + n + '.EXE'), want = fs.readBytes('wine/icons/' + n + '.rgba');
    if (!exe || !want) return check('icons.unit.' + n, false, 'not staged (tools/wine/stage-data.py)');
    var img = WineIcons.extract(exe), same = !!img && img.data.length === want.length;
    for (var i = 0; same && i < want.length; i++) if (img.data[i] !== want[i]) same = false;
    var st = iconStats(img);
    check('icons.unit.' + n, same && st && st.ok, img ? img.width + 'x' + img.height + ' ' + st.colours + ' colours, ' +
      (same ? 'same bytes as the web extraction' : 'DIFFERS from wine/icons/' + n + '.rgba') : 'no icon');
  });
  var jz = WineApps.app('wep16_jezzball'), jb = jz && WineApps.installed(T.env, jz) && fs.readBytes(WineApps.exeFile(jz).path);
  if (jb) {
    var st = iconStats(WineIcons.extract(jb));
    check('icons.unit.ne', st && st.ok, 'JezzBall (NE) ' + (st ? st.w + 'x' + st.h + ' ' + st.colours + ' colours' : 'no icon'));
  }
  var any = false;
  WineApps.apps.forEach(function (a) {
    if (a.iconFrom !== 'exe') return;
    if (!WineApps.installed(T.env, a)) { log(T.env, 'skip icons.' + a.id + ' (not installed)'); return; }
    any = true;
    fs.unlink(WineApps.iconCache(a));
    app._test.forgetIcon(a.id);
    var img = app._test.icon(T.aenv, a.id), st = iconStats(img);
    var square = st && st.w === st.h && (st.w === 32 || st.w === 64);
    check('icons.' + a.id, st && st.ok && square, st ? st.w + 'x' + st.h + ' ' + st.colours + ' colours, ' + st.opaque + ' opaque' : 'no icon (emoji fallback)');
    var back = WineIcons.unpack(fs.readBytes(WineApps.iconCache(a)), WineApps.catalog.version);
    // the host runner writes under the module root, not --data-root
    if (back !== null) check('icons.' + a.id + '.cache', back && back.width === st.w && back.data.length === img.data.length, 'cache file round-trips');
    var sh = WineIcons.shadowed(img);
    check('icons.' + a.id + '.shadow', sh.width === 36 * sh.k && sh.width === sh.height, 'shadowed ' + sh.width + 'x' + sh.height);
  });
  if (!any) check('icons.runtime', false, 'no iconFrom exe program installed (tools/wine/fetch-apps.js dxball blobby_volley)');
  yield 0;
};

// The desktop (the web's #desktop-icons): icons in the catalog's order row
// by row, a tap selects (the label on navy), on the desktop layout a second
// tap opens and on a phone the first one does; more icons than fit page
// with a vertical swipe.
SCENARIOS.desktop = function* () {
  var WineApps = require('_wine_apps'), ui = app._test.ui;
  yield* closeAny();
  app.init(T.aenvFor({}));
  ui.deskPage = 0; ui.sel = null;
  yield 50;
  var ids = WineApps.apps.map(function (a) { return a.id; });
  var z0 = zoneById('wine_app_' + ids[0]), z1 = zoneById('wine_app_' + ids[1]);
  check('desktop.order', z0 && z1 && z1.y === z0.y && z1.x > z0.x, 'row by row: ' + ids[0] + ' then ' + ids[1] + ' to its right');
  check('desktop.target', z0 && z0.w >= 44 * (T.env.scale || 1) && z0.h >= 44 * (T.env.scale || 1), 'cell ' + (z0 ? z0.w + 'x' + z0.h : '?'));
  var phone = app._test.layout(T.aenv).phone, target = 'notepad';
  if (!zoneById('wine_app_' + target)) return check('desktop.tap', false, 'no notepad icon on page 1');
  tapId('wine_app_' + target);
  if (!phone) {
    check('desktop.select', ui.sel === target && !guest(), 'one tap selects, does not open');
    yield 50;
    tapId('wine_app_' + target);
  }
  for (var i = 0; i < 40 && !mainWin(); i++) yield 100;
  check('desktop.open', !!mainWin(), (phone ? 'one tap' : 'a second tap within 500 ms') + ' opens Notepad');
  yield* closeAny();
  yield* gone(2000);
  yield 50;
  if ((ui.deskPages || 1) > 1) {
    var last = ids[ids.length - 1];
    check('desktop.pages', !zoneById('wine_app_' + last), ui.deskPages + ' pages, ' + last + ' not on page 1');
    send({ kind: 'swipe', swipe: { dir: 'up' } });
    yield 50;
    check('desktop.swipe', ui.deskPage === 1 && !!zoneById('wine_app_' + last), 'swipe up: page ' + (ui.deskPage + 1));
    send({ kind: 'swipe', swipe: { dir: 'down' } });
    yield 50;
    check('desktop.swipe.back', ui.deskPage === 0 && !!zoneById('wine_app_' + ids[0]), 'swipe down: page 1');
  }
};

// lib/_wine_fs.js against a running guest (Notepad), each import called the
// way the WAT calls it: strings in guest memory, the web's return values.
SCENARIOS.fsimports = function* () {
  if (!(yield* launch('NOTEPAD.EXE'))) return check('fsimports.launch', false, 'no window');
  var g = guest(), I = g.imports, E = g.exports;
  function buf(n) { return E.guest_alloc(n) >>> 0; }
  function wa(ga) { return E.guest_to_wasm(ga) >>> 0; }
  function put(sList) {                    // ANSI string(s), double NUL after a list
    var b = [].concat(sList), out = [];
    b.forEach(function (x) { for (var i = 0; i < x.length; i++) out.push(x.charCodeAt(i)); out.push(0); });
    if (Array.isArray(sList)) out.push(0);
    var ga = buf(out.length + 8);
    for (var i = 0; i < out.length; i++) g.u8[wa(ga + i)] = out[i];
    return wa(ga);
  }
  function get(ga) { var s = ''; for (var i = 0; i < 260; i++) { var c = g.u8[wa(ga + i)]; if (!c) break; s += String.fromCharCode(c); } return s; }
  function u32(ga) { var v = 0; for (var i = 3; i >= 0; i--) v = v * 256 + g.u8[wa(ga + i)]; return v; }
  var D = put('C:\\FSTEST'), A = put('C:\\FSTEST\\A.TXT'), B = put('C:\\FSTEST\\B.TXT'), C = put('C:\\FSTEST\\C.TXT');
  var out = buf(600), r = [], calls = 0;
  function eq(name, got, want) { calls++; if (got !== want) r.push(name + '=' + got + ' (want ' + want + ')'); }
  eq('mkdir', I.fs_create_directory(D, 0), 1);
  eq('mkdir again', I.fs_create_directory(D, 0), 0);
  var h = I.fs_create_file(A, 0xC0000000 | 0, 1, 0x80, 0);
  eq('create', h > 0, true);
  eq('setattr', I.fs_set_file_attributes(A, 2, 0), 1);
  eq('getattr', I.fs_get_file_attributes(A, 0), 2);
  eq('setattr miss', I.fs_set_file_attributes(B, 0, 0), 0);
  eq('lock', I.fs_lock_file(h, 0, 0, 10, 0, 0), 0);
  eq('lock overlap', I.fs_lock_file(h, 5, 0, 10, 0, 0), 33);
  eq('unlock other', I.fs_lock_file(h, 0, 0, 5, 0, 1), 158);
  eq('unlock', I.fs_lock_file(h, 0, 0, 10, 0, 1), 0);
  var nh = I.fs_duplicate_handle(h, 0, 0, 2, 1);
  eq('dup', nh > 0 && nh !== h, true);
  eq('dup bad options', I.fs_duplicate_handle(h, 0, 0, 4, 1), -87);
  eq('dup not a file', I.fs_duplicate_handle(0x7777, 0, 0, 2, 1), 0);
  I.fs_close_handle(nh);
  eq('flush', I.fs_flush_file_buffers(h), 0);
  eq('flush bad', I.fs_flush_file_buffers(0x7777), 6);
  eq('info', I.fs_file_information(h, out), 0);
  eq('info attrs', u32(out), 2);
  eq('info serial', u32(out + 28), 0x12345678);
  eq('info links', u32(out + 40), 1);
  I.fs_close_handle(h);
  eq('copy', I.fs_copy_file(A, B, 1, 0), 1);
  eq('copy exists', I.fs_copy_file(A, B, 1, 0), 0);
  eq('move', I.fs_move_file(B, C, 0), 1);
  eq('moved away', I.fs_get_file_attributes(B, 0), -1);
  eq('rmdir full', I.fs_remove_directory(D, 0), 0);
  eq('temp path', I.fs_get_temp_path(260, out, 0), 16);
  eq('temp path text', get(out), 'C:\\WINDOWS\\TEMP\\');
  eq('temp path short', I.fs_get_temp_path(4, out, 0), 17);
  var n = I.fs_get_temp_file_name(put('C:\\WINDOWS\\TEMP'), put('abc'), 0, out, 0);
  eq('temp name', n > 0 && /^C:\\WINDOWS\\TEMP\\abc[0-9a-f]+\.tmp$/.test(get(out)), true);
  eq('temp file made', I.fs_get_file_attributes(put(get(out)), 0), 0x80);
  eq('search', I.fs_search_path(D, put('C'), put('.TXT'), 260, out, 0, 0), 15);
  eq('search text', get(out).toUpperCase(), 'C:\\FSTEST\\C.TXT');
  eq('short name', I.fs_get_short_path_name(C, out, 260, 0), 15);
  var ft = buf(8);                          // 2000-01-01 00:00 UTC = 0x01BF53EB256D4000
  [0x00, 0x40, 0x6D, 0x25, 0xEB, 0x53, 0xBF, 0x01].forEach(function (b, i) { g.u8[wa(ft + i)] = b; });
  eq('ft->st', I.fs_filetime_to_systemtime(ft, out), 1);
  eq('st year', u32(out) & 0xFFFF, 2000);
  eq('shell delete', I.fs_shell_file_operation(put(['C:\\FSTEST\\*.TXT']), 0, 3, 0), 0);
  eq('deleted', I.fs_get_file_attributes(C, 0), -1);
  eq('shell bad', I.fs_shell_file_operation(put(['C:\\NOPE\\X.TXT']), 0, 3, 0), 0x7C);
  eq('rmdir', I.fs_remove_directory(D, 0), 1);
  check('fsimports', !r.length, r.length ? r.join('; ') : calls + ' checks answer as the web does');
};

// The app's last frame (the screen, not the guest) as a PPM under the data
// root, for a person to look at.
function screenPpm(path) {
  var img = T.ctx && T.ctx.getImageData ? T.ctx.getImageData(0, 0, T.env.w, T.env.h) : null;
  if (!img) return;
  var d = img.data, W = img.width, H = img.height, head = 'P6\n' + W + ' ' + H + '\n255\n';
  var out = new Uint8Array(head.length + W * H * 3);
  for (var i = 0; i < head.length; i++) out[i] = head.charCodeAt(i);
  for (var p = 0, o = head.length; p < W * H; p++) { out[o++] = d[p * 4]; out[o++] = d[p * 4 + 1]; out[o++] = d[p * 4 + 2]; }
  T.env.fs.writeBytes(path, out);
}
// Pinball's own Options > Full Screen (F4): ChangeDisplaySettings(640x480)
// and a captionless, menuless window over the mode. It is shown the way the
// web shows it (renderer.js _isExclusiveFullscreenWindow): fitted to the
// screen, no taskbar, the pad's flipper zones on the table; at boot (the
// option is saved) the window is the mode's size, not the desktop's
// (it was 821x1153 with the table small in its middle, the desktop and
// taskbar still around it). shotDir=<dir> (relative to the data root)
// writes the screen and guest frames as PPMs for a person to look at.
SCENARIOS.pinballfs = function* () {
  if (!installedApp('pinball')) return check('pinballfs', true, 'skipped: not fetched');
  if (!(yield* launch('pinball'))) return check('pinballfs', false, 'no window');
  yield 3000;
  var g = guest(), e = g.exports, sd = T.env.params && T.env.params.shotDir, L0 = app._test.layout(T.aenv);
  function fs() { return !!e.get_display_fullscreen(); }
  // F4 until the mode flips (the first key after a cold start can land
  // while Pinball is still loading).
  function* toggle(on) { for (var i = 0; i < 6 && fs() !== on; i++) { key('F4'); yield 1500; } yield 500; }
  function shot(n) { if (sd) { screenPpm(sd + '/pinball-' + n + '.ppm'); savePpm(sd + '/pinball-' + n + '-guest.ppm'); } }
  function geom() { var m = mainWin(), v = g.view; return m ? m.x + ',' + m.y + ' ' + m.w + 'x' + m.h + ' shown ' + v.x + ',' + v.y + ' ' + v.w + 'x' + v.h : 'no window'; }
  // fitted: the window is the mode at the origin, the picture spans the
  // screen's short axis, no taskbar
  function fitted() {
    var m = mainWin(), v = g.view, W = T.env.w, H = T.env.h;
    return !!m && m.x === 0 && m.y === 0 && m.w <= 641 && m.h <= 481 && !v.desktop &&
      (v.w === W || v.h === H) && v.x >= 0 && v.y >= 0 && v.x + v.w <= W && v.y + v.h <= H && !zoneById('wine_task');
  }
  function* flippers(tag) {
    var lf = zoneById('wine_pad_z0'), rf = zoneById('wine_pad_z1'), v = g.view;
    if (!lf || !rf) return check('pinballfs.' + tag + '.zones', false, 'no flipper zones');
    check('pinballfs.' + tag + '.zones', lf.x >= v.x && rf.x + rf.w <= v.x + v.w && lf.y >= v.y && lf.y + lf.h <= v.y + v.h + 1,
      'flippers ' + lf.x + '..' + (rf.x + rf.w) + ' on the picture ' + v.x + '..' + (v.x + v.w));
    var f = function (z, id) { var x = z.x + 10, y = z.y + z.h - 10; return { id: id, x: x, y: y, x0: x, y0: y }; };
    T.aenv._fakeFingers = [f(lf, 501), f(rf, 502)]; yield 200;
    var both = !!g.keys[90] && !!g.keys[191];
    T.aenv._fakeFingers = []; yield 200;
    delete T.aenv._fakeFingers;
    check('pinballfs.' + tag + '.flip', both && !g.keys[90] && !g.keys[191], 'Z and / held from the zones, up after');
  }
  // the game runs: New game, pull and let go of the plunger, the panel's
  // "Awaiting Deployment" gives way (pad.pinball's check)
  function* plays(tag) {
    var pl = zoneById('wine_pad_z2'), m = mainWin();
    if (!pl || !m) return check('pinballfs.' + tag + '.runs', false, 'no plunger zone');
    // (a phone's guest screen is narrower than the mode: keep inside it)
    var px = Math.round(m.w * 0.64), pw = Math.min(Math.round(m.w * 0.33), g.screenW - px);
    var panel = function () { return hash(px, Math.round(m.h * 0.62), pw, Math.round(m.h * 0.3)); };
    key('F2'); yield 2500;
    var p0 = panel(), x = pl.x + 4, y = pl.y + pl.h - 4;
    T.aenv._fakeFingers = [{ id: 503, x: x, y: y, x0: x, y0: y }]; yield 1200;
    T.aenv._fakeFingers = []; yield 3000;
    delete T.aenv._fakeFingers;
    check('pinballfs.' + tag + '.runs', panel() !== p0, 'the ball left the plunger (the panel changed)');
  }
  yield* toggle(true);
  shot('enter');
  check('pinballfs.enter', fs() && fitted(), geom());
  yield* flippers('enter');
  yield* plays('enter');
  // Saved full screen: the next start is full screen from the first frame.
  yield* closeAny(); yield* gone(3000);
  if (!(yield* launch('pinball'))) return check('pinballfs.boot', false, 'no window');
  yield 3000;
  g = guest(); e = g.exports;
  shot('boot');
  check('pinballfs.boot', fs() && fitted(), geom());
  yield* flippers('boot');
  yield* toggle(false);
  shot('leave');
  var m = mainWin();
  var cap = !!m && ((e.wnd_get_style_export(m.hwnd) >>> 0) & 0x00C00000) === 0x00C00000;
  check('pinballfs.leave', !fs() && cap && (g.view.desktop || L0.phone) && (!!zoneById('wine_task') || L0.phone),
    'windowed again, taskbar back: ' + geom());
  yield* toggle(true);
  shot('again');
  check('pinballfs.again', fs() && fitted(), geom());
  // Leave it windowed: the option is saved and pad.pinball starts windowed.
  yield* toggle(false);
  yield* closeAny();
};

// Calculator (catalog id calc): a dialog as its main window, owner-drawn
// buttons whose labels come from LoadString. On the A142 the display and
// the C / MC / / / 6 / 3 labels read "He" / "H": the app composited (WAT's
// menu_paint_bar, DrawText into the same text scratch) while guest thread 0
// was parked inside its own DrawText, waiting on an import. Each launch
// here composes (menu bar included) after every 1 ms serve while
// Calculator paints; every launch must then show the same pixels (without
// threads.settle 1-3 of 4 differ). Also: the phone header title (the
// dialog's caption) and the display's text. calcRuns=N launches (4).
// shotDir=<dir> writes calc-<n>.ppm (guest) and calc-screen.ppm.

// id -> WM_GETTEXT of each child control of the main window
function calcTexts() {
  var g = guest(), e = g.exports, m = mainWin(), out = {};
  if (!m || !e.wnd_next_child_slot || !e.guest_alloc) return out;
  var buf = e.guest_alloc(64), u8 = new Uint8Array(g.buffer);
  for (var slot = 0; (slot = e.wnd_next_child_slot(m.hwnd, slot) | 0) !== -1; slot++) {
    var h = e.wnd_slot_hwnd(slot) >>> 0, n = e.send_message(h, 0x000D, 64, buf) | 0, wa = e.guest_to_wasm(buf) >>> 0, t = '';
    for (var i = 0; i < n && i < 63; i++) t += String.fromCharCode(u8[wa + i]);
    out[e.ctrl_get_id(h) | 0] = t;
  }
  return out;
}
SCENARIOS.calc = function* () {
  if (!installedApp('calc')) return check('calc', true, 'skipped: not fetched');
  var sd = T.env.params && T.env.params.shotDir, runs = +(T.env.params && T.env.params.calcRuns) || 4;
  var hashes = [], title = '', display = '';
  for (var n = 0; n < runs; n++) {
    app.init(T.aenvFor({ app: 'calc', bootMs: '1200' }));
    // Short serves, each followed by a compose with the menu bar: the
    // composes land while Calculator is still painting.
    for (var t0 = Date.now(); Date.now() - t0 < 4000 && (!mainWin() || Date.now() - t0 < 2500);) {
      var g = guest(); if (!g) break;
      g.run(1); g.dirty = true; g.compose(); g.release();
    }
    if (!mainWin()) return check('calc.launch', false, 'no window');
    yield 500;
    var m = mainWin();
    hashes.push(hash(0, 60, m.w, m.h - 60));
    if (sd) savePpm(sd + '/calc-' + n + '.ppm');
    if (!n) {
      if (sd) screenPpm(sd + '/calc-screen.ppm');
      title = app._test.windowTitle ? app._test.windowTitle() : m.title;
      display = calcTexts()[403];
    }
    yield* closeAny();
  }
  check('calc.title', title === 'Calculator', 'header title "' + title + '"');
  check('calc.display', display === '0.', 'display text "' + display + '"');
  var same = hashes.filter(function (h) { return h === hashes[0]; }).length;
  check('calc.labels', same === hashes.length, same + '/' + hashes.length + ' launches drew the same window (' +
    hashes.map(function (h) { return h.toString(16); }).join(' ') + ')');
};

// GPU stream v2 (engine/wine/gps/, docs/berrry-wine.md "GL / D3D path"):
// a Glide / OpenGL program draws through the host's GL thread. Each must
// reach PRESENT with no executor error, put a lit picture over its window,
// and keep presenting; the rate is logged (presents/s, draws/present) for the
// docs' table. shotDir=<dir> keeps each final frame as <dir>/gpu-<id>.ppm.
// Skipped where the host has no executor (gpsStats().backend 'none').
// Glide demos from the catalog; the DirectX 5 SDK's D3DIM samples where they
// are staged in the data root (wine/TUNNEL.EXE, wine/FLIP3DTL.EXE): those
// come back through Lock, not PRESENT, so they count draws instead.
var GPU_APPS = ['nfs2se_glide_demo', 'nfs3_glide_demo', 'quake3_demo', 'hexen2_demo', 'TUNNEL.EXE', 'FLIP3DTL.EXE'];
function gpsStats() { var W = T.env.wine; return W && W.gpsStats ? W.gpsStats() : null; }
function gpuLit() {
  var g = guest(), W = T.env.wine; if (!g || !W || !W.gpsFrames) return 0;
  var fr = W.gpsFrames(); if (!fr.length) return 0;
  var f = g.compose(), d = f.data, FW = f.width, FH = f.height, best = 0;
  for (var k = 0; k < fr.length; k++) {
    var w = g.windows[fr[k].surface | 0], ox = (w ? w.x + (w.client ? w.client.x : 0) : 0) + fr[k].x;
    var oy = (w ? w.y + (w.client ? w.client.y : 0) : 0) + fr[k].y, lit = 0, n = 0;
    for (var y = Math.max(0, oy); y < Math.min(FH, oy + fr[k].h); y += 3)
      for (var x = Math.max(0, ox); x < Math.min(FW, ox + fr[k].w); x += 3) {
        var i = (y * FW + x) * 4; n++;
        if (d[i] + d[i + 1] + d[i + 2] > 24) lit++;
      }
    if (n) best = Math.max(best, lit / n);
  }
  return best;
}
SCENARIOS.gpu = function* () {
  var st0 = gpsStats(), sd = T.env.params && T.env.params.shotDir;
  if (!st0 || st0.backend === 'none') { check('gpu', true, 'skipped: no GPU executor on this host (' + (st0 ? st0.backend : 'no env.wine.gpsStats') + ')'); return; }
  // gpuApps=a,b narrows the list (a Mac A/B of one program).
  var apps = T.env.params && T.env.params.gpuApps ? String(T.env.params.gpuApps).split(',') : GPU_APPS;
  for (var i = 0; i < apps.length; i++) {
    var id = apps[i], name = 'gpu.' + id;
    var exe = /\./.test(id);
    if (exe ? !T.env.fs.stat('wine/' + id) : !installedApp(id)) { check(name, true, 'skipped: not ' + (exe ? 'staged' : 'fetched')); continue; }
    var a = gpsStats();
    if (!(yield* launch(id))) { check(name, false, 'no window'); yield* closeAny(); continue; }
    // First frame: Glide/GL setup, the intro. Enter skips movies and splash.
    var t0 = Date.now(), first = false;
    for (var t = 0; t < 90000 && guest(); t += 500) {
      var s = gpsStats();
      if (s.presents > a.presents || (exe && s.draws > a.draws)) { first = true; break; }
      if (s.errors > a.errors) break;
      // Not Quake 3: it boots to its menu without a key, and an Enter that
      // lands while it is still loading (a slow, loaded host: 20-30 s to the
      // first PRESENT) makes the guest trap ("Unreachable") or exit.
      if (!/quake3/.test(id) && t && t % 5000 === 0) key('Enter', '\r');
      yield 500;
    }
    var s1 = gpsStats();
    if (!first) {
      check(name, false, (guest() ? 'no PRESENT in ' + Math.round((Date.now() - t0) / 1000) + ' s' : 'program ended' + (guest() === null ? '' : '')) +
        ' (' + s1.backend + ', kicks ' + (s1.kicks - a.kicks) + ', draws ' + (s1.draws - a.draws) +
        (s1.error ? ', error: ' + s1.error : '') + ')');
      yield* closeAny(); continue;
    }
    var tFirst = Date.now() - t0;
    yield 3000;
    var m0 = gpsStats(), w0 = Date.now();
    yield 8000;
    var m1 = gpsStats(), sec = (Date.now() - w0) / 1000, pres = m1.presents - m0.presents;
    var ge = guest() && guest().exports;
    if (ge && ge.gl_gps_stat) {
      var gs = [];
      for (var si = 0; si < 80; si++) { var sv = ge.gl_gps_stat(si) >>> 0; if (sv) gs.push(si + '=' + sv); }
      T.env.log('[winetest] gl_gps_stat ' + id + ': ' + gs.join(' ') + ' ops ' + JSON.stringify(m1.ops));
    }
    var fps = pres / sec, dpp = pres ? (m1.draws - m0.draws) / pres : 0;
    // A D3DIM frame is in the program's DirectDraw surface: the window.
    var lit = exe ? litShare(mainWin()) : gpuLit(), dps = (m1.draws - m0.draws) / sec;
    if (sd) savePpm(sd + '/gpu-' + id.toLowerCase() + '.ppm');
    // The executor's own picture too (compose() is the GDI side only).
    var gfr = sd && T.env.wine.gpsFrames ? T.env.wine.gpsFrames() : [];
    for (var fi = 0; fi < gfr.length; fi++) {
      var fw = gfr[fi].w, fh = gfr[fi].h, px = new Uint8Array(fw * fh * 4);
      if (!T.env.wine.gpsBlit(px, fw, fh, gfr[fi].surface, 0, 0)) continue;
      var hd = 'P6\n' + fw + ' ' + fh + '\n255\n', po = new Uint8Array(hd.length + fw * fh * 3);
      for (var hi = 0; hi < hd.length; hi++) po[hi] = hd.charCodeAt(hi);
      for (var q = 0, o = hd.length; q < fw * fh; q++) { po[o++] = px[q * 4]; po[o++] = px[q * 4 + 1]; po[o++] = px[q * 4 + 2]; }
      T.env.fs.writeBytes(sd + '/gpuframe-' + id.toLowerCase() + '-' + fi + '.ppm', po);
    }
    var errs = m1.errors - a.errors;
    check(name, errs === 0 && (exe ? dps > 0 : pres > 0) && lit > 0.05,
      'first ' + (exe ? 'draw' : 'PRESENT') + ' after ' + (tFirst / 1000).toFixed(1) + ' s, ' +
      (exe ? dps.toFixed(0) + ' draws/s' : fps.toFixed(1) + ' presents/s, ' + dpp.toFixed(0) + ' draws/present') +
      ', ' + Math.round(lit * 100) + '% lit, errors ' + errs + (m1.error ? ' (' + m1.error + ')' : '') +
      ', timeouts ' + (m1.timeouts - a.timeouts) + ', sync kicks ' + (m1.syncKicks - a.syncKicks) + ' [' + m1.backend + ']');
    // At its main menu by now (11 s after the first PRESENT, past the id intro).
    if (id === 'quake3_demo' && guest()) { yield 1000; yield* q3Mouse(sd); }
    yield* closeAny();
  }
};

// gpsbench: the executor benchmark (docs/berrry-wine.md "Glide on bare
// metal"). Per program: launch, Enter every 5 s until the first PRESENT
// (firstSec, default 300: an emulated PC is slow), then `reps` windows of
// benchSec (default 15) seconds, each logged as one line
//   [gpsbench] {"id":..,"rep":..,"pps":..,"guestMs":..,"drawMs":..,"dpp":..,"errors":..,"skipped":..}
// guestMs = (wall - executor time) / present, drawMs = executor time /
// present (inline executors run on the guest's thread, so they add up).
// shotDir=<dir>: the executor's frame after each window as
// <dir>/bench-<id>-<rep>.ppm. Input after the first PRESENT: Enter every
// `enterSec` (default 0 = never) to get past menus into a race. warmSec=N:
// up to N more seconds (Enter every 5 s) after the first PRESENT before the
// windows, for an emulated PC still loading the race; it ends early once a
// 10 s stretch has 2+ PRESENTs of 50+ draws each (500+ for NFS II SE,
// whose menus and loading screens draw 60-300: in the race).
SCENARIOS.gpsbench = function* () {
  var P = T.env.params || {}, sd = P.shotDir;
  var st0 = gpsStats();
  if (!st0 || st0.backend === 'none') { check('gpsbench', true, 'skipped: no GPU executor (' + (st0 ? st0.backend : 'none') + ')'); return; }
  var apps = P.gpuApps ? String(P.gpuApps).split(',') : ['nfs2se_glide_demo', 'nfs3_glide_demo'];
  var firstMs = (+P.firstSec || 300) * 1000, winMs = (+P.benchSec || 15) * 1000, reps = +P.reps || 3, enterMs = (+P.enterSec || 0) * 1000;
  for (var i = 0; i < apps.length; i++) {
    var id = apps[i], name = 'gpsbench.' + id, exe = /\./.test(id);
    if (exe ? !T.env.fs.stat('wine/' + id) : !installedApp(id)) { check(name, true, 'skipped: not ' + (exe ? 'staged' : 'fetched')); continue; }
    var a = gpsStats();
    if (!(yield* launch(id, null, 60000))) { check(name, false, 'no window'); yield* closeAny(); continue; }
    var t0 = Date.now(), first = false;
    for (var t = 0; t < firstMs && guest(); t += 500) {
      var s = gpsStats();
      if (s.presents > a.presents || (exe && s.draws > a.draws)) { first = true; break; }
      if (s.errors > a.errors) break;
      if (!/quake3/.test(id) && t && t % 5000 === 0) key('Enter', '\r');
      yield 500;
    }
    var s1 = gpsStats();
    if (!first) {
      check(name, false, (guest() ? 'no PRESENT in ' + Math.round((Date.now() - t0) / 1000) + ' s' : 'program ended') +
        ' (' + s1.backend + ', draws ' + (s1.draws - a.draws) + (s1.error ? ', error: ' + s1.error : '') + ')');
      yield* closeAny(); continue;
    }
    T.env.log('[gpsbench] ' + id + ' first PRESENT after ' + ((Date.now() - t0) / 1000).toFixed(1) + ' s [' + s1.backend + ']');
    // Enter held for 1.5 s: a key's down and up land in one frame, and a
    // guest that polls the keyboard state once per 3 s frame (NFS 3's menus
    // under QEMU TCG) never saw it down.
    var warmMs = (+P.warmSec || 0) * 1000, wm = gpsStats(), held = 0, wt0 = Date.now();
    for (var w = 0; Date.now() - wt0 < warmMs && guest(); w += 500) {
      if (held && Date.now() - held >= 1500) { guest().key(0x0D, false, 0, false); held = 0; }
      if (!/quake3/.test(id) && w && w % 5000 === 0 && !held) { guest().key(0x0D, true, 0x0D, false); held = Date.now(); }
      if (w && w % 10000 === 0) {
        var wn = gpsStats(), wp = wn.presents - wm.presents;
        if (wp >= 2 && (wn.draws - wm.draws) / wp >= (/nfs2/.test(id) ? 500 : 50)) break;
        wm = wn;
      }
      yield 500;
    }
    if (held && guest()) guest().key(0x0D, false, 0, false);
    T.env.log('[gpsbench] ' + id + ' warm ' + Math.round((Date.now() - wt0) / 1000) + ' s');
    var lastEnter = Date.now(), rows = [];
    for (var r = 0; r < reps && guest(); r++) {
      var m0 = gpsStats(), w0 = Date.now();
      while (Date.now() - w0 < winMs && guest()) {
        if (enterMs && Date.now() - lastEnter >= enterMs) { key('Enter', '\r'); lastEnter = Date.now(); }
        yield 250;
      }
      var m1 = gpsStats(), sec = (Date.now() - w0) / 1000, pres = m1.presents - m0.presents;
      var busy = (m1.busyMs || 0) - (m0.busyMs || 0);
      var row = {
        id: id, rep: r, sec: +sec.toFixed(1), presents: pres, pps: +(pres / sec).toFixed(2),
        guestMs: pres ? +((sec * 1000 - busy) / pres).toFixed(1) : null,
        drawMs: pres ? +(busy / pres).toFixed(1) : null,
        dpp: pres ? +((m1.draws - m0.draws) / pres).toFixed(1) : 0,
        dps: +((m1.draws - m0.draws) / sec).toFixed(1),
        errors: m1.errors - a.errors, skipped: (m1.skipped || 0) - (a.skipped || 0),
        backend: m1.backend, info: m1.info || '', error: m1.error || ''
      };
      rows.push(row);
      T.env.log('[gpsbench] ' + JSON.stringify(row));
      if (sd) { var f = gpuFrame(); if (f) gpuFramePpm(f, sd + '/bench-' + id.toLowerCase() + '-' + r + '.ppm'); }
    }
    var ok = rows.length && rows.every(function (x) { return x.errors === 0; }) && rows.some(function (x) { return x.presents > 0 || x.dps > 0; });
    check(name, ok, rows.map(function (x) { return x.pps + '/s ' + x.dpp + 'd'; }).join(', ') + ' [' + (rows[0] ? rows[0].backend : '?') + ']');
    yield* closeAny();
  }
};

// The executor's picture of the biggest GPU stream frame: {w, h, px} rgba.
function gpuFrame() {
  var W = T.env.wine, fr = W && W.gpsFrames ? W.gpsFrames() : [], best = null;
  for (var i = 0; i < fr.length; i++) if (!best || fr[i].w * fr[i].h > best.w * best.h) best = fr[i];
  if (!best) return null;
  var px = new Uint8Array(best.w * best.h * 4);
  return W.gpsBlit(px, best.w, best.h, best.surface, 0, 0) ? { w: best.w, h: best.h, px: px } : null;
}
function gpuFramePpm(f, path) {
  var hd = 'P6\n' + f.w + ' ' + f.h + '\n255\n', po = new Uint8Array(hd.length + f.w * f.h * 3);
  for (var hi = 0; hi < hd.length; hi++) po[hi] = hd.charCodeAt(hi);
  for (var q = 0, o = hd.length; q < f.w * f.h; q++) { po[o++] = f.px[q * 4]; po[o++] = f.px[q * 4 + 1]; po[o++] = f.px[q * 4 + 2]; }
  T.env.fs.writeBytes(path, po);
}
// Pixels that differ between two frames (by more than a little) from row
// fromY down, and their box.
function frameDiff(a, b, fromY) {
  if (!a || !b || a.w !== b.w || a.h !== b.h) return { n: -1 };
  var n = 0, x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
  for (var y = fromY | 0; y < a.h; y++) for (var x = 0; x < a.w; x++) {
    var i = (y * a.w + x) * 4;
    if (Math.abs(a.px[i] - b.px[i]) + Math.abs(a.px[i + 1] - b.px[i + 1]) + Math.abs(a.px[i + 2] - b.px[i + 2]) > 60) {
      n++; if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y;
    }
  }
  return { n: n, box: n ? [x0, y0, x1, y1] : null };
}
// Mouse counts as a trackpad drag sends them (_mouse.js moveBy: relative,
// the guest cursor clamped), in `steps` samples.
function* diDrag(dx, dy, steps) {
  for (var i = 0; i < steps; i++) {
    var g = guest(); if (!g) return;
    g.pointerMove(g.mouseX | 0, g.mouseY | 0, { dx: Math.round(dx / steps), dy: Math.round(dy / steps) });
    yield 40;
  }
}
function* diClick() {
  var g = guest(); if (!g) return;
  g.pointerDown(g.mouseX | 0, g.mouseY | 0, 1); yield 120;
  if (guest()) guest().pointerUp(g.mouseX | 0, g.mouseY | 0, 1);
}
// Quake 3 reads its mouse through DirectInput only (lib/_wine.js diMove):
// trackpad motion must move its menu cursor (in its 640x480 virtual
// screen, one count per unit), and DirectInput clicks must work the menus:
// SINGLE PLAYER on the main menu opens the level screen, FIGHT there starts
// the level. Run inside gpu (quake3_demo at its menu) or alone (q3mouse).
function* q3Mouse(sd) {
  var g = guest();
  if (!g || !g.diMouse) { check('gpu.q3mouse', false, 'no guest / no diMouse'); return; }
  function shot(n) { var f = gpuFrame(); if (sd && f) gpuFramePpm(f, sd + '/q3mouse-' + n + '.ppm'); return f; }
  // Pin the cursor in the top-left corner (Q3 clamps it), then down onto
  // SINGLE PLAYER (centred, y ~150).
  yield* diDrag(-800, -600, 8);
  yield 600;
  var d0 = g.diMouse(), f0 = shot(0);
  yield* diDrag(320, 152, 8);
  yield 800;
  var d1 = g.diMouse(), f1 = shot(1), mv = frameDiff(f0, f1, 130);
  var hit = mv.box && mv.box[0] <= 330 && mv.box[2] >= 310 && mv.box[1] <= 160 && mv.box[3] >= 140;
  check('gpu.q3mouse.move', d1.tail - d0.tail >= 16 && d1.head === d1.tail && hit,
    'queued ' + (d1.tail - d0.tail) + ', drained ' + (d1.head - d0.head) + ', below the logo ' + mv.n + ' px changed in ' + JSON.stringify(mv.box));
  // A click, then up to `ms` for the screen to change (Q3 loads the next
  // menu's art first: seconds on a loaded host). The press and release must
  // reach the DirectInput FIFO and be drained.
  function* clickChanges(name, what, ms, n) {
    var before = gpuFrame(), q0 = g.diMouse();
    yield* diClick();
    var share = 0, t = 0, f = null;
    while (t < ms && guest()) {
      yield 500; t += 500;
      f = gpuFrame();
      var ck = frameDiff(before, f, 0);
      share = f ? ck.n / (f.w * f.h) : 0;
      if (share > 0.1) break;
    }
    var q1 = guest() ? g.diMouse() : q0;
    if (sd && f) gpuFramePpm(f, sd + '/q3mouse-' + n + '.ppm');
    check(name, share > 0.1 && q1.tail - q0.tail === 2 && q1.head === q1.tail,
      what + ': ' + Math.round(share * 100) + '% of the screen changed after ' + (t / 1000).toFixed(1) +
      ' s; DirectInput records ' + (q1.tail - q0.tail) + ' queued, ' + (q1.head - q0.head) + ' drained');
  }
  yield* clickChanges('gpu.q3mouse.click', 'SINGLE PLAYER', 15000, 2);
  // FIGHT: the level screen's bottom-right button. It opens the difficulty
  // screen the first time, else (g_spSkill saved in q3config.cfg) the level.
  yield* diDrag(800, 600, 8);
  yield* diDrag(-60, -30, 4);
  yield 800;
  yield* clickChanges('gpu.q3mouse.fight', 'FIGHT', 15000, 3);
}
SCENARIOS.q3mouse = function* () {
  var st0 = gpsStats(), sd = T.env.params && T.env.params.shotDir;
  if (!st0 || st0.backend === 'none') { check('q3mouse', true, 'skipped: no GPU executor'); return; }
  if (!installedApp('quake3_demo')) { check('q3mouse', true, 'skipped: not fetched'); return; }
  var a = gpsStats();
  if (!(yield* launch('quake3_demo'))) { check('q3mouse', false, 'no window'); return; }
  for (var t = 0; t < 90000 && guest() && !(gpsStats().presents > a.presents); t += 500) yield 500;
  yield 12000;   // the id intro, then the main menu
  yield* q3Mouse(sd);
};

// Which programs read a DirectInput mouse (named only; diApps=a,b, default
// the GPU stream games): launch, wait for the menu, send trackpad motion
// and report whether the guest drained the FIFO (logged, not judged: a game
// on the Win32 mouse never drains it).
SCENARIOS.diprobe = function* () {
  var apps = T.env.params && T.env.params.diApps ? String(T.env.params.diApps).split(',') : ['quake3_demo', 'hexen2_demo', 'quake2_demo'];
  for (var i = 0; i < apps.length; i++) {
    var id = apps[i];
    if (!installedApp(id)) { log(T.env, 'diprobe ' + id + ': not fetched'); continue; }
    if (!(yield* launch(id))) { log(T.env, 'diprobe ' + id + ': no window'); yield* closeAny(); continue; }
    yield 15000;
    var g = guest(); if (!g) { log(T.env, 'diprobe ' + id + ': ended'); continue; }
    var d0 = g.diMouse();
    yield* diDrag(60, 30, 6);
    yield* diClick();
    yield 1500;
    var d1 = guest() ? g.diMouse() : d0;
    log(T.env, 'diprobe ' + id + ': queued ' + (d1.tail - d0.tail) + ', drained ' + (d1.head - d0.head) +
      ', state dx/dy left ' + d1.dx + '/' + d1.dy + ' (from ' + d0.dx + '/' + d0.dy + ')');
    yield* closeAny();
  }
};

// Long sound runs (lib/_wine_audio.js) in the Need for Speed Glide demos:
// each streams its whole mix through one looping DirectSound ring. After
// the first PRESENT, Enter skips the intro and menus for `nfsmenu`, then
// Up (the gas) is held for `nfssec` seconds (default 30; run with
// nfssec=300 for the long measurement). Every 10 s a line logs the deltas:
// underruns and the ms they skipped, voices run dry, `late` rewrites (guest
// bytes written into ring bytes already mixed: heard as the old lap), write
// errors, the longest gap between pumps, presents/s, GL busy % and SYNC
// wait %. The check: late rewrites under 4 KB a minute (a race between
// GetCurrentPosition and a pump can leave a few bytes; the old heard-clock
// cursor rewrote megabytes), stale ring blocks under 1%, no refused write,
// and underruns under a limit per minute (nfsmaxur, default 6). Pump gaps
// are logged, not judged: what they cost shows up as underruns. The mix is
// analysed for silent gaps inside sound and clicks (both logged; engine
// sound has clicks of its own); pcm=1 keeps it as data/wine-audio-<id>.pcm.
// audiolegacy=1 (or dscursor=heard) runs the old rules for A/B.
var NFS_APPS = ['nfs2se_glide_demo', 'nfs3_glide_demo'];
function pcmGaps(pcm, from) {
  // Runs of >= 2 ms of exact zeros with sound (rms > 200) in the 20 ms on
  // both sides: an underrun or a dropped block, as heard. Clicks: a step
  // between two samples over 12x the mean step of the 10 ms around it.
  var gaps = 0, gapMs = 0, clicks = 0, n = pcm.length, i = from | 0;
  function rms(a, b) { a = Math.max(0, a); b = Math.min(n, b); var s = 0; for (var k = a; k < b; k++) s += pcm[k] * pcm[k]; return b > a ? Math.sqrt(s / (b - a)) : 0; }
  while (i < n) {
    if (pcm[i] !== 0) { i++; continue; }
    var j = i; while (j < n && pcm[j] === 0) j++;
    if (j - i >= 88 && j < n && rms(i - 882, i) > 200 && rms(j, j + 882) > 200) { gaps++; gapMs += (j - i) / 44.1; }
    i = j;
  }
  var W = 441, sum = 0, d = new Float32Array(n);
  for (i = 1; i < n; i++) d[i] = Math.abs(pcm[i] - pcm[i - 1]);
  for (i = 1; i < Math.min(n, 2 * W); i++) sum += d[i];
  // (one click per 10 ms; the window slides one sample at a time, so the
  // running sum stays exact)
  var lastClick = -W;
  for (i = W; i + W < n; i++) {
    var mean = sum / (2 * W);
    if (d[i] > 2000 && d[i] > 12 * mean && i - lastClick >= W) { clicks++; lastClick = i; }
    sum += d[i + W] - d[i - W];
  }
  return { gaps: gaps, gapMs: Math.round(gapMs), clicks: clicks, sec: n / 44100 };
}
SCENARIOS.nfsaudio = function* () {
  var P = T.env.params || {}, sec = +P.nfssec || 30, menu = +P.nfsmenu || 25, maxUr = P.nfsmaxur != null ? +P.nfsmaxur : 6;
  var list = P.nfsapps ? String(P.nfsapps).split(',') : NFS_APPS, sd = P.shotDir;
  for (var a = 0; a < list.length; a++) {
    var id = list[a], name = 'nfsaudio.' + id;
    if (!installedApp(id)) { check(name, true, 'skipped: not fetched'); continue; }
    var g0 = gpsStats();
    var lp = { audioCapture: String(sec + menu + 120), stats: '1' };
    if (P.dscursor) lp.dscursor = P.dscursor;
    if (P.audiolegacy) lp.audiolegacy = P.audiolegacy;
    // jsprof=1 logs what the JS thread did in each pump gap over 70 ms;
    // jsstall=MS/EVERY_S spins it; audiomix=js|native, audiolead=MS.
    ['jsprof', 'jsstall', 'audiomix', 'audiolead', 'dsahead', 'dsab'].forEach(function (k) { if (P[k]) lp[k] = P[k]; });
    if (!(yield* launch(id, lp))) { check(name, false, 'no window'); yield* closeAny(); continue; }
    var t0 = Date.now(), first = false;
    for (var t = 0; t < 90000 && guest(); t += 500) {
      var s0 = gpsStats();
      if (!g0 || (s0 && s0.presents > g0.presents)) { first = true; break; }
      if (t && t % 5000 === 0) key('Enter', '\r');
      yield 500;
    }
    if (!first) { check(name, false, 'no PRESENT in 90 s'); yield* closeAny(); continue; }
    for (t = 0; t < menu * 1000 && guest(); t += 2500) { key('Enter', '\r'); yield 2500; }
    var g = guest(); if (!g) { check(name, false, 'program ended in the menus'); continue; }
    var A = g.audio, tot = A.totals, cap0 = A.capture() ? A.capture().length : 0;
    log(T.env, name + ' voices ' + JSON.stringify(A.voiceInfo()));
    if (sd) savePpm(sd + '/nfsaudio-' + id + '-start.ppm');
    // Gas: the pad's first button (catalog controls: Gas = VK_UP), held
    // by a finger as on a phone; the bare key where there is no pad.
    var padGas = press('wine_pad_b0');
    if (!padGas) g.key(0x26, true);
    yield 500;
    log(T.env, name + ' gas ' + (padGas ? 'pad' : 'key') + ', VK_UP ' + (g.keys[0x26] ? 'down' : 'up'));
    var base = JSON.parse(JSON.stringify(tot)), prev = JSON.parse(JSON.stringify(tot)), gp = gpsStats(), tp = Date.now(), tStart = tp;
    var prof = T.env.params.nfsprof && T.env.wine && T.env.wine.threads && T.env.wine.threads.profile;
    if (prof) T.env.wine.threads.profile(true);
    var c0 = A.counts.plays, worstGap = 0, gp0 = A.counts.getPos || 0, ul0 = A.counts.unlocks || 0;
    while (guest() && Date.now() - tStart < sec * 1000) {
      yield 1000;
      if (!guest()) break;
      if (Date.now() - tp < 10000) continue;
      var gs = gpsStats(), span = Date.now() - tp, pf = guest().perf || {};
      var l = name + ' t=' + Math.round((Date.now() - tStart) / 1000) + 's ur=+' + (tot.underruns - prev.underruns) +
        ' skipped=+' + Math.round((tot.skipped - prev.skipped) / 44.1) + 'ms starved=+' + (tot.starved - prev.starved) +
        ' late=+' + (tot.late - prev.late) + '/' + (tot.lateBytes - prev.lateBytes) + 'B stale=+' + (tot.stale - prev.stale) + '/' + (tot.ringBlocks - prev.ringBlocks) +
        ' werr=+' + (tot.writeErr - prev.writeErr) + ' gaps>40/70/150=+' + (tot.gaps40 - prev.gaps40) + '/' + (tot.gaps70 - prev.gaps70) + '/' + (tot.gaps150 - prev.gaps150) +
        ' gapMax=' + tot.gapMax + 'ms' +
        (tot.phSleep != null ? ' ph=' + tot.phSleep + '/' + tot.phLock + '/' + tot.phStatus + '/' + tot.phWork + '/' + tot.phFire + ' lateLag/age=' + tot.lateLagMs + '/' + tot.lateAgeMs + ' ahead=' + tot.aheadMs + ' getpos/unlock=+' + (A.counts.getPos - gp0) + '/+' + (A.counts.unlocks - ul0) : '') + ' up=' + (guest().keys[0x26] ? 1 : 0) + ' fps=' + (pf.fps | 0) + ' frame-ms=' + (pf.avgMs | 0);
      gp0 = A.counts.getPos || 0; ul0 = A.counts.unlocks || 0;
      if (gs && gp) l += ' pres/s=' + ((gs.presents - gp.presents) * 1000 / span).toFixed(1) +
        ' gl-busy=' + Math.round(((gs.busyMs || 0) - (gp.busyMs || 0)) * 100 / span) + '% sync-wait=' +
        Math.round(((gs.syncWaitMs || 0) - (gp.syncWaitMs || 0)) * 100 / span) + '%';
      // Imports guest threads waited on the JS thread for (this window).
      var thr = T.env.wine && T.env.wine.threads && T.env.wine.threads.status(true);
      if (thr && thr.rpcTop) l += ' rpc: ' + thr.rpcTop;
      if (thr && thr.prof) l += ' prof: ' + thr.prof;
      // Guest work counters for this window: blocks of every guest thread
      // per present, and thread 0's tier/cache counters (its own instance).
      if (prof) {
        var ex = guest().exports, gc = {
          blocks: thr ? thr.blocks : 0, runMs: thr ? thr.runMs : 0,
          uin: ex.uop_stats ? ex.uop_stats(2) >>> 0 : 0, ukill: ex.uop_stats ? ex.uop_stats(3) >>> 0 : 0,
          uent: ex.uop_stats ? ex.uop_stats(4) >>> 0 : 0, ublk: ex.uop_stats ? ex.uop_stats(5) >>> 0 : 0,
          ugen: ex.uop_stats ? ex.uop_stats(8) >>> 0 : 0, ugf: ex.uop_stats ? ex.uop_stats(0) >>> 0 : 0,
          cev: ex.get_cache_evicts ? ex.get_cache_evicts() >>> 0 : 0, pev: ex.get_page_index_evicts ? ex.get_page_index_evicts() >>> 0 : 0,
          cws: ex.uop_stats ? ex.uop_stats(12) >>> 0 : 0, cwr: ex.uop_stats ? ex.uop_stats(13) >>> 0 : 0
        }, gq = T._nfsGc || gc, npres = gs && gp ? Math.max(1, gs.presents - gp.presents) : 1;
        T._nfsGc = gc;
        l += ' gc: kblk/pres=' + Math.round((gc.blocks - gq.blocks) / npres / 1000) + ' runMs=+' + Math.round(gc.runMs - gq.runMs) +
          ' t0 uop installs=+' + (gc.uin - gq.uin) + ' kills=+' + (gc.ukill - gq.ukill) + ' enters=+' + (gc.uent - gq.uent) +
          ' ublocks=+' + (gc.ublk - gq.ublk) + ' gen=' + gc.ugen + ' gfail=+' + (gc.ugf - gq.ugf) + ' cw-scans=+' + (gc.cws - gq.cws) +
          ' cw-rebuilds=+' + (gc.cwr - gq.cwr) + ' cache-evicts=+' + (gc.cev - gq.cev) + ' page-evicts=+' + (gc.pev - gq.pev);
      }
      if (T.env.wine.audio && T.env.wine.audio.calls) l += ' nat: ' + T.env.wine.audio.calls();
      if (T.env.wine.fs && T.env.wine.fs.stats) { var fq = T.env.wine.fs.stats(); l += ' fs: r' + fq.reads + ' eof' + fq.eof + ' seek' + fq.seeks + ' size' + fq.sizes + ' open' + fq.open; }
      if (T.env.params.nfstrace && (T.env.params.nfstrace === '2' || tot.late > prev.late) && T.env.wine.audio.trace) {
        T.env.wine.audio.trace().split('\n').forEach(function (x) { if (x) log(T.env, 'trace ' + x); });
      }
      log(T.env, l);
      worstGap = Math.max(worstGap, tot.gapMax);
      prev = JSON.parse(JSON.stringify(tot)); gp = gs; tp = Date.now(); tot.gapMax = 0;
    }
    if (prof) T.env.wine.threads.profile(false);
    var mins = (Date.now() - tStart) / 60000;
    if (padGas) lift(); else if (guest()) guest().key(0x26, false);
    if (sd && guest()) savePpm(sd + '/nfsaudio-' + id + '-end.ppm');
    var pcm = A.capture(), an = pcm ? pcmGaps(pcm.subarray(cap0)) : { gaps: 0, gapMs: 0, clicks: 0, sec: 0 };
    if (P.pcm && pcm) T.env.fs.writeBytes('wine-audio-' + id + '.pcm', new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.length * 2));
    var ur = tot.underruns - base.underruns, late = tot.late - base.late, stale = tot.stale - base.stale, rb = tot.ringBlocks - base.ringBlocks;
    var st = A.stats();
    var lateB = tot.lateBytes - base.lateBytes, m = Math.max(mins, 0.01);
    check(name, guest() && lateB / m <= 4096 && stale * 100 <= rb && ur / m <= maxUr && tot.writeErr === base.writeErr,
      mins.toFixed(1) + ' min held gas: ' + ur + ' underruns (' + (ur / mins).toFixed(1) + '/min, ' + Math.round((tot.skipped - base.skipped) / 44.1) +
      ' ms skipped), late rewrites ' + late + ' (' + (tot.lateBytes - base.lateBytes) + ' B), stale ring blocks ' + stale + '/' + rb +
      ', pump gaps >70 ms ' + (tot.gaps70 - base.gaps70) + ', starved ' + (tot.starved - base.starved) +
      ', write errors ' + (tot.writeErr - base.writeErr) + ', worst pump gap ' + Math.max(worstGap, tot.gapMax) + ' ms; mix ' + an.sec.toFixed(0) + ' s: ' +
      an.gaps + ' silent gaps (' + an.gapMs + ' ms), ' + an.clicks + ' clicks; lead ' + st.leadMs + ' ms' + (tot.aheadMs != null ? ', cursor ahead ' + tot.aheadMs + ' ms' : '') + ', out ' + st.out + ', plays ' + (A.counts.plays - c0));
    yield* closeAny();
  }
};

var ORDER = ['notepad', 'winmine', 'sol', 'ski', 'window', 'close', 'sweep', 'games', 'padplace', 'arrows', 'pad', 'command', 'mouse', 'touch2', 'cursor', 'audio', 'icons', 'desktop', 'calc', 'dialogx', 'keytap', 'gametap', 'edge', 'gpu', 'catalog'];

function* all(list) {
  for (var i = 0; i < list.length; i++) {
    var f = SCENARIOS[list[i]];
    if (!f) { check(list[i], false, 'unknown scenario'); continue; }
    try { yield* f(); } catch (e) { check(list[i], false, 'threw ' + (e && e.stack || e)); }
    yield* closeAny();
  }
}

function step(ctx) {
  if (Date.now() < T.until) { frame(ctx); return; }
  var r = T.gen.next();
  if (r.done) {
    T.done = true;
    var pass = T.results.filter(function (x) { return x.ok; }).length;
    log(T.env, 'done pass=' + pass + ' fail=' + (T.results.length - pass));
    return;
  }
  T.until = Date.now() + (r.value || 0);
  frame(ctx);
}

function drawResults(ctx, env) {
  ctx.setColor('#FFFFFF'); ctx.fillRect(0, 0, env.w, env.h);
  ctx.setColor('#000000'); ctx.setFont(FONT.body);
  var pass = T.results.filter(function (x) { return x.ok; }).length;
  ctx.fillText('wine events: ' + pass + '/' + T.results.length + ' pass' + (T.done ? '' : ' (running)'), PAD, PAD);
  ctx.setFont(FONT.small);
  var y = PAD + FONT.body + GAP;
  for (var i = 0; i < T.results.length && y < env.h - FONT.small; i++, y += FONT.small + 4) {
    var r = T.results[i];
    ctx.fillText((r.ok ? 'ok   ' : 'FAIL ') + r.name + '  ' + r.detail, PAD, y, env.w - PAD * 2);
  }
}

module.exports = {
  name: 'app.winetest',
  init(env) {
    if (!env.wine) return;
    var p = env.params || {};
    var list = p.run && p.run !== 'all' ? String(p.run).split(',') : ORDER;
    T = { results: [], zones: [], until: 0, done: false, env: env, state: {}, backs: 0,
      sync: p.sync === '1' || p.sync === 1 };
    T.aenvFor = function (params) { T.aenv = appEnv(env, params); return T.aenv; };
    T.aenvFor({});
    T.gen = all(list);
  },
  render(ctx, env) {
    if (!env.wine) { drawUnavailable(ctx, env, 'Wine test', 'Needs a host built with the wine guest (BERRRY_WINE=1).'); return; }
    if (!T.done) {
      var t0 = Date.now();
      do step(ctx); while (!T.done && (T.sync || Date.now() - t0 < 30));
    }
    if (T.done || T.sync) drawResults(ctx, env);
    else env.timer(16);
  },
};
