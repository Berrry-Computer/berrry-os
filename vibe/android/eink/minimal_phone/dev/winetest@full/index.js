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
// ski, window, close, sweep, games, catalog. sync=1 runs everything inside the first render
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
function* launch(exe) {
  // a catalog id (no extension) opens through openApp, like an icon tap
  app.init(T.aenvFor(/\./.test(exe) ? { exe: exe, bootMs: '1200' } : { app: exe, bootMs: '1200' }));
  for (var i = 0; i < 40 && !mainWin(); i++) yield 100;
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
    tapAt(36, 212); yield 300;
    check('notepad.menu.exit', yield* gone(3000), 'File > Exit closes Notepad');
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
    tapAt(55, 85); yield 500;   // the deck
    check('sol.click.deck', hash(120, 45, 80, 100) !== waste, 'tap on the deck turns a card');
    // drag the first tableau card's top 300 px right, look mid-drag
    var src = at(50, 160), dst = at(330, 290);
    var target = hash(300, 260, 80, 80);
    dragStart(src.x, src.y);
    for (var i = 1; i <= 6; i++) {
      dragTo(Math.round(src.x + (dst.x - src.x) * i / 6), Math.round(src.y + (dst.y - src.y) * i / 6));
      yield 60;
    }
    yield 200;
    check('sol.drag.card', hash(300, 260, 80, 80) !== target, 'the card follows the finger');
    dragTo(dst.x, dst.y, true); yield 500;
    check('sol.drag.release', hash(300, 260, 80, 80) === target, 'released on no pile: it goes back');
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
    key('z', 'z'); yield 600;
    var mw = mainWin(), body = hash(4, 46, mw.w - 30, mw.h - 70);
    tapAt(mw.w - 12, 50); yield 100; tapAt(mw.w - 12, 50); yield 400;
    check('window.scrollbar', hash(4, 46, mw.w - 30, mw.h - 70) !== body, 'scroll-bar arrow scrolls');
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
    yield 1500;
    check('games.rodent.board', m.h >= 340 && litShare(m) > 0.9, 'board laid out (' + m.w + 'x' + m.h + ')');
    // F2 deals a new game: the mouse appears in the centre cell of the
    // 23x23 board (12 px cells; the board child sits at 3,77 in the window).
    // The cats roam the open ring, so watch only the centre row right of the
    // mouse: still while idle, changed once Right pushes its blocks (the
    // web's A/B test, test/test-win16-vb-gameplay.js, checks the same push).
    key('F2'); yield 1500;
    var strip = function () { return hash(3 + 132, 77 + 132, 120, 12); };
    var idle0 = strip(); yield 600;
    var idle1 = strip();
    key('ArrowRight'); yield 400; key('ArrowRight'); yield 600;
    check('games.rodent.keys', idle0 === idle1 && strip() !== idle1, 'Right pushes the row of blocks');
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
    var ok = yield* launch(a.id), g = guest();
    if (!ok) { check(name, false, g && g.fatal ? 'fault: ' + g.fatal : 'no window'); yield* closeAny(); continue; }
    var title = mainWin().title;
    var how = yield* closePolitely();
    check(name, !!how, '"' + title + '" ' + (how || 'still running'));
    if (!how) yield* closeAny();
  }
};
var ORDER = ['notepad', 'winmine', 'sol', 'ski', 'window', 'close', 'sweep', 'games', 'catalog'];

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
