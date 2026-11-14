// berrry.wine: a Windows 98 desktop that runs real .exe files (wine-assembly,
// compiled into the host as env.wine). docs/berrry-wine.md.
//
// The desktop shows the web desktop's programs (lib/_wine_catalog.js, from
// the pinned berrry.app site version). A program's files are fetched from
// that site version the first time it is opened and cached under
// vibe/data/wine/apps/<id>/ (lib/_wine_apps.js); after that it runs offline.
// A program this host cannot run still has its icon and says why.
// Staged programs (*.exe in vibe/data/wine/, desktop icons as raw 32x32
// RGBA in wine/icons/<EXE>.rgba -- tools/wine/stage-data.py) are in the
// Start menu. Fonts: the Win98 .FON files in wine/fonts/.
// Params (also from a berrry://app.wine@full?app=sol link, see link-params):
//   app     catalog program to open (its id: sol, notepad, ski32, ...)
//   exe     staged program to start, a file name under vibe/data/wine/
//   bootMs  guest time the first frame may use (host renders: show the
//           program up, not its first instruction)
//   stats   show fps / frame ms in the tray and log them every 2 s
//
// The shell is drawn here, not by the guest: teal desktop, icons, a taskbar
// (Start, Start menu, the running program, keyboard and right-click toggles,
// clock). One program runs at a time (env.wine is one guest per process);
// starting another closes the first. The guest's screen is sized to ours:
//   desktop  (a tablet: at least 640x520 points) -- the guest desktop fills
//            the screen above the taskbar at a whole zoom (2x on an iPad) and
//            every window is drawn where the guest put it. A full-screen
//            DirectDraw program is fitted to the screen instead.
//   phone    (narrower) -- the web host's single-app rule: while a program
//            runs there is no taskbar, its windows are fitted to the screen
//            under a Back header.
// Touch is the mouse (down / drag / up, a second tap is a double-click, the
// right-click toggle makes the next tap a right click); keys go to the guest.
// Back closes the running program first, then leaves.
var Wine = require('_wine');
var WineApps = require('_wine_apps');

var DATA_DIR = 'wine';
var TEAL = '#008080', FACE = '#C0C0C0', SHADOW = '#808080', HILITE = '#FFFFFF', NAVY = '#000080';
var LABELS = {
  SOL: 'Solitaire', WINMINE: 'Minesweeper', NOTEPAD: 'Notepad', SKI32: 'SkiFree',
  TUNNEL: 'Tunnel', CALC: 'Calculator', FREECELL: 'FreeCell', MSPAINT: 'Paint',
  DONUT: 'Donut', DONUTS: 'Donuts', FLIP2D: 'Flip 2D', FLIP3DTL: 'Flip 3D',
  GLOBE: 'Globe', TWIST: 'Twist', WORMHOLE: 'Wormhole', STRETCH: 'Stretch',
  PALETTE: 'Palette', BOIDS: 'Boids', BELLHOP: 'Bellhop', VIEWER: 'Viewer',
};
// Desktop icons, in order; everything else is in the Start menu only.
var FEATURED = ['SOL', 'WINMINE', 'NOTEPAD', 'SKI32', 'FREECELL', 'CALC', 'MSPAINT', 'TUNNEL', 'DONUT', 'DDEX1'];
var EXE_RE = /^[A-Za-z0-9_.-]+\.exe$/i;

var guest = null;          // one guest per JS context (env.wine is one-per-process)
var guestExe = null;
var guestErr = null;
var icons = {};            // EXE or catalog id -> image or false
var iconFetch = { busy: false, failed: {} };
var exeCache = null;
// Shell UI state (Start menu, toggles); per process like the guest itself.
var ui = { startOpen: false, kbd: false, rclick: false, showFps: false,
  taskMenu: false, taskRect: null, closing: 0, note: '',
  dialog: null, job: null };
// A program asked to close (taskbar Close) gets this long to do it before
// it is ended, as Win98's "not responding" End Task would.
var CLOSE_GRACE_MS = 5000;

function isInk(env) {
  return !!(env.screen && env.screen.eink) ||
    (env.layers && env.layers.cadence && env.layers.cadence() === 'ink');
}

function listExes(env) {
  if (exeCache) return exeCache;
  var names = env.fs.readDir(DATA_DIR) || [];
  exeCache = names.filter(function (n) { return EXE_RE.test(n); }).sort();
  return exeCache;
}
function baseName(exe) { return exe.replace(/\.exe$/i, '').toUpperCase(); }
function label(exe) {
  var a = WineApps.app(exe);
  if (a) return a.label;
  var b = baseName(exe);
  return LABELS[b] || (/^DDEX\d$/.test(b) ? 'DDEX ' + b.slice(4) : b.charAt(0) + b.slice(1).toLowerCase());
}
function findExe(env, name) {
  if (!name || !EXE_RE.test(name)) return null;
  var up = name.toUpperCase(), all = listExes(env);
  for (var i = 0; i < all.length; i++) if (all[i].toUpperCase() === up) return all[i];
  return null;
}
function icon(env, exe) {
  var a = WineApps.app(exe);
  if (a) return appIcon(env, a);
  var b = baseName(exe);
  if (icons[b] === undefined) {
    var bytes = env.fs.readBytes(DATA_DIR + '/icons/' + b + '.rgba');
    icons[b] = bytes && bytes.length === 32 * 32 * 4 ? { width: 32, height: 32, data: bytes, format: 'rgba' } : false;
  }
  return icons[b];
}

// A catalog icon: the cached PNG, else fetched (one at a time, in the
// background; a failure is not retried this session). Until then the emoji.
function appIcon(env, a) {
  if (icons[a.id] !== undefined) return icons[a.id];
  var path = WineApps.iconPath(a);
  var img = env.imagePixels ? env.imagePixels(path, { format: 'rgba' }) : null;
  if (img && img.width) { icons[a.id] = img; return img; }
  var u = WineApps.iconUrl(a);
  if (u && !iconFetch.busy && !iconFetch.failed[a.id] && env.http && !netUnavailable(env)) {
    iconFetch.busy = true;
    env.http(u, { binary: true }, function (res) {
      iconFetch.busy = false;
      if (res && res.status === 200 && res.bytes && res.bytes.length) {
        env.fs.writeBytes(path, res.bytes);
        delete icons[a.id];
      } else iconFetch.failed[a.id] = true;
    });
  }
  return false;
}

function readData(env, name) {
  var b = env.fs.readBytes(DATA_DIR + '/' + name);
  return b && b.length ? b : null;
}

// ---- layout ---------------------------------------------------------------
// z: whole guest-pixel zoom. Desktop: the largest that still leaves a 640x480
// guest desktop. Phone: the UI scale rounded, so Win98 text stays readable.
function layout(env) {
  var scale = env.scale || 1;
  var phone = env.w / scale < 640 || env.h / scale < 520;
  var z = phone ? Math.max(1, Math.round(scale))
    : Math.max(1, Math.min(Math.floor(env.w / 640), Math.floor(env.h / 520)));
  var tbH = Math.max(28 * z, phone ? 44 : 0);
  var gw = Math.max(phone ? 400 : 640, Math.floor(env.w / z));
  var gh = Math.max(phone ? 300 : 480, Math.floor((env.h - tbH) / z));
  return { phone: phone, z: z, tbH: tbH, gw: gw, gh: gh, tbY: env.h - tbH };
}

function boot(env, exe, L) {
  stop(env);
  guestErr = null;
  guestExe = exe;
  var fonts = env.fs.readDir(DATA_DIR + '/fonts') || [];
  var dir = env.fs.readDir(DATA_DIR) || [];
  var app = WineApps.app(exe);
  try {
    guest = Wine.create({
      loadable: app ? WineApps.catalog.loadable : null,
      dlls: app ? WineApps.dlls(app) : null,
      importNames: env.wine.importNames(),
      importStats: !!(env.params && env.params.importStats),
      uop: !(app && app.uop === false),
      win16Modules: app && app.win16Modules || null,
      native: env.wine,
      instantiate: function (imports) { return env.wine.instantiate(imports); },
      destroy: function () { env.wine.destroy(); },
      blit: env.wine.blit, fill: env.wine.fill,
      screenW: L.gw, screenH: L.gh,
      log: function (m) { env.log(m); },
      // The program starts in its own directory, as the web's launcher does.
      cwd: app ? (app.cwd || app.exe.replace(/\\[^\\]*$/, '')) : null,
      listFiles: app ? function () { return app.files || []; } : null,
      readFile: app ? WineApps.fileReader(env, app) : function (base) {
        var up = base.toUpperCase(), i;
        for (i = 0; i < dir.length; i++) if (dir[i].toUpperCase() === up) return readData(env, dir[i]);
        for (i = 0; i < fonts.length; i++) if (fonts[i].toUpperCase() === up) return readData(env, 'fonts/' + fonts[i]);
        return null;
      },
    });
    var exeName = app ? app.exe.split('\\').pop().toUpperCase() : exe.toUpperCase();
    var bytes = app ? env.fs.readBytes(WineApps.localOf(app, app.exe)) : readData(env, exe);
    if (!bytes) throw new Error('cannot read ' + (app ? app.exe : DATA_DIR + '/' + exe));
    guest.loadExe(bytes, exeName);
    guest.booted = false;
    guest.seenWindow = 0;
    guest.perf = { t0: Date.now(), frames: 0, versions: 0, lastVersion: -1, runMs: 0, drawMs: 0, maxMs: 0 };
  } catch (e) {
    guestErr = String(e && e.message || e);
    env.log('[wine] boot failed: ' + guestErr);
    guest = null;
    guestExe = null;
  }
}

function stop(env) {
  if (guest) { try { guest.destroy(); } catch (e) { /* already gone */ } }
  guest = null;
  guestExe = null;
}

function launch(env, exe) {
  var s = ui;
  s.startOpen = false; s.taskMenu = false; s.note = ''; s.closing = 0; s.dialog = null;
  env.state.exe = exe;
  boot(env, exe, layout(env));
}

// Open a catalog program: say why it cannot run, or fetch what it is missing
// (asking first when it is big), or start it.
var ASK_BYTES = 4 << 20;
function openApp(env, id) {
  var a = WineApps.app(id), s = ui;
  s.startOpen = false; s.taskMenu = false; s.note = '';
  if (!a) return;
  if (a.why) { s.dialog = { kind: 'why', app: a }; return; }
  if (WineApps.installed(env, a)) { launch(env, a.id); return; }
  var p = WineApps.plan(env, a);
  if (!p.queue.length) { launch(env, a.id); return; }
  if (netUnavailable(env)) { s.dialog = { kind: 'error', app: a, text: NET_OFFLINE_MSG }; return; }
  if (p.total > ASK_BYTES) { s.dialog = { kind: 'confirm', app: a, bytes: p.total }; return; }
  fetchApp(env, a);
}
function fetchApp(env, a) {
  var s = ui;
  if (s.job) s.job.cancelled = true;
  s.dialog = { kind: 'download', app: a };
  s.job = WineApps.download(env, a, function (job) {
    if (job !== s.job || job.cancelled) return;
    if (job.err) { s.job = null; s.dialog = { kind: 'error', app: a, text: job.err }; env.log('[wine] download ' + a.id + ': ' + job.err); return; }
    if (job.done) { s.job = null; s.dialog = null; launch(env, a.id); }
  });
}
function cancelFetch() {
  if (ui.job) ui.job.cancelled = true;
  ui.job = null;
  ui.dialog = null;
}
function mb(n) { return n >= 1 << 20 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB'; }

// The guest-to-screen mapping for this frame. Desktop: the whole guest
// desktop at zoom z. A full-screen DirectDraw window, or any program on a
// phone, is fitted (whole multiples from 2x up, so pixels stay square).
function viewRect(env, L, top) {
  if (!guest) return null;
  var rects = guest.visibleRects(), fit = null;
  for (var i = 0; i < rects.length; i++) {
    var r = rects[i];
    if (r.dd && !r.caption && r.x <= 0 && r.y <= 0 && r.w >= 320) fit = r;
  }
  // DirectDraw exclusive wins over the geometry guess, wherever the window sits.
  for (i = 0; i < rects.length; i++) if (rects[i].exclusive && rects[i].w >= 160) fit = rects[i];
  if (!fit && L.phone) fit = guest.focusRect();
  if (!fit) return { x: 0, y: 0, w: L.gw * L.z, h: L.gh * L.z, s: L.z, src: { x: 0, y: 0, w: L.gw, h: L.gh }, desktop: true };
  var areaH = (L.phone ? env.h : L.tbY) - top;
  var inset = env.system && env.system.keyboardInset ? Math.min(areaH / 2, env.system.keyboardInset) : 0;
  areaH -= inset;
  var s = Math.min(env.w / fit.w, areaH / fit.h);
  if (s >= 2) s = Math.floor(s);
  var w = Math.floor(fit.w * s), h = Math.floor(fit.h * s);
  return { x: Math.floor((env.w - w) / 2), y: top + Math.floor((areaH - h) / 2), w: w, h: h, s: s,
    src: { x: fit.x, y: fit.y, w: fit.w, h: fit.h } };
}

function toGuest(v, x, y) {
  return { x: Math.floor(v.src.x + (x - v.x) / v.s), y: Math.floor(v.src.y + (y - v.y) / v.s) };
}

var VK = {
  Enter: 0x0D, Return: 0x0D, Backspace: 0x08, Tab: 0x09, ' ': 0x20, Space: 0x20,
  ArrowLeft: 0x25, ArrowUp: 0x26, ArrowRight: 0x27, ArrowDown: 0x28,
  Left: 0x25, Up: 0x26, Right: 0x27, Down: 0x28, Delete: 0x2E, Insert: 0x2D,
  Home: 0x24, End: 0x23, PageUp: 0x21, PageDown: 0x22,
  F1: 0x70, F2: 0x71, F3: 0x72, F4: 0x73, F5: 0x74, F6: 0x75, F7: 0x76, F8: 0x77,
  F9: 0x78, F10: 0x79, F11: 0x7A, F12: 0x7B,
};
// "kbd:a" style keys from the on-screen keyboards carry the name in the hit.
function keyOf(input) {
  var key = input.key, text = input.text;
  if (!key && input.hit && input.hit.indexOf('kbd:') === 0) {
    key = input.hit.slice(4);
    if (key === 'enter') key = 'Enter';
    else if (key === 'backspace') key = 'Backspace';
    else if (key === 'space') key = ' ';
    else if (key === 'tab') key = 'Tab';
    else if (key.length !== 1) return null;
    if (!text && key.length === 1) text = key;
  }
  if (!key) return null;
  return { key: key, text: text, alt: !!input.alt };
}

function sendKey(k) {
  var vk = VK[k.key];
  var ch = k.text && k.text.length === 1 ? k.text.charCodeAt(0) : 0;
  // Enter, Tab and Space also type a character; Backspace does not: the WAT
  // edit control deletes on WM_KEYDOWN VK_BACK, and a WM_CHAR 8 after it
  // deleted a second character (browsers never send one, so the web host
  // does not either).
  if (!ch && (vk === 0x0D || vk === 0x09 || vk === 0x20)) ch = vk;
  if (vk === 0x08) ch = 0;
  if (!vk && ch) {
    var c = String.fromCharCode(ch).toUpperCase();
    if (/[A-Z0-9]/.test(c)) vk = c.charCodeAt(0);
  }
  // Alt only as a system-key modifier (Alt+F4): a key that resolved to a
  // character already went through the Alt layer (the Minimal Phone types
  // digits as Alt+letter), so it stays a plain WM_CHAR.
  var alt = !!k.alt && !ch;
  if (vk) { guest.key(vk, true, ch, alt); guest.key(vk, false, 0, alt); return true; }
  if (ch) { guest.typeChar(ch); return true; }
  return false;
}

// ---- pointer --------------------------------------------------------------
// One finger is the mouse: the first drag sample is the button going down,
// drag samples move it, a dragend / swipe / cancel lets go; a tap or hold is a
// click where the finger was. Hosts never hand onInput a 'press' (it is
// render-time feedback only), and a drag carries the zone it started on in
// `pressed`, not `hit` -- a finger that wobbled past the drag slop on the
// close box used to be dropped whole, which is why Notepad would not close
// on the iPad.
var ptr = { gid: -1, down: false, button: 1, last: null };

function guestPoint(env, x, y) {
  var v = guest && guest.view;
  if (!v) return null;
  return toGuest(v, x, y);
}

function pointerEvent(env, ev, s) {
  var input = env.input || {};
  var kind = ev.kind || input.kind;
  var touch = (ev.touch && ev.touch.gestureId != null ? ev.touch : input.touch) || {};
  var gid = touch.gestureId != null ? touch.gestureId : -2;
  var drag = ev.drag || input.drag || {};
  var mine = ptr.down && ptr.gid === gid;
  var p;
  if (kind === 'drag' || kind === 'dragend') {
    if (!mine) {
      if ((ev.pressed || input.pressed || input.hit) !== 'wine_win') return false;
      p = guestPoint(env, drag.startX, drag.startY);
      if (!p) return false;
      ptr.gid = gid; ptr.down = true; ptr.button = s.rclick ? 2 : 1; s.rclick = false;
      guest.pointerDown(p.x, p.y, ptr.button);
    }
    p = guestPoint(env, drag.x, drag.y);
    guest.pointerMove(p.x, p.y);
    ptr.last = p;
    if (kind === 'dragend' || drag.ended) { guest.pointerUp(p.x, p.y, ptr.button); ptr.down = false; }
    return true;
  }
  if (kind === 'swipe' || kind === 'cancel') {
    // A fast flick ends as a swipe instead of a dragend; a cancel (second
    // finger, route change) revokes the press. Either way, let go.
    if (!mine) return false;
    p = guestPoint(env, touch.x, touch.y) || ptr.last;
    guest.pointerUp(p.x, p.y, ptr.button);
    ptr.down = false;
    return true;
  }
  if (kind === 'tap' || kind === 'hold') {
    if (input.hit !== 'wine_win' && !mine) return false;
    p = guestPoint(env, touch.x, touch.y) || ptr.last;
    if (!p) return false;
    if (!mine) {
      // A hold is the right button (the touch way to a context menu), so is
      // any tap after the R toggle.
      ptr.button = s.rclick || kind === 'hold' ? 2 : 1; s.rclick = false;
      guest.pointerDown(p.x, p.y, ptr.button);
    }
    guest.pointerUp(p.x, p.y, ptr.button);
    ptr.down = false; ptr.gid = gid;
    return true;
  }
  return false;
}

// ---- drawing --------------------------------------------------------------
function bevel(ctx, x, y, w, h, z, pressed) {
  ctx.setColor(FACE); ctx.fillRect(x, y, w, h);
  ctx.setColor(pressed ? '#000000' : HILITE);
  ctx.fillRect(x, y, w, z); ctx.fillRect(x, y, z, h);
  ctx.setColor(pressed ? HILITE : '#000000');
  ctx.fillRect(x, y + h - z, w, z); ctx.fillRect(x + w - z, y, z, h);
  ctx.setColor(pressed ? SHADOW : SHADOW);
  if (pressed) { ctx.fillRect(x + z, y + z, w - 2 * z, z); ctx.fillRect(x + z, y + z, z, h - 2 * z); }
  else { ctx.fillRect(x + z, y + h - 2 * z, w - 2 * z, z); ctx.fillRect(x + w - 2 * z, y + z, z, h - 2 * z); }
}

function drawIconAt(ctx, env, exe, x, y, size) {
  var img = icon(env, exe);
  if (img) {
    ctx.setImageSmoothing(false);
    ctx.drawImage(img, x, y, size, size);
    return;
  }
  var a = WineApps.app(exe);
  if (a && a.emoji) {
    // Catalog icon not fetched (yet, or offline): the web desktop's emoji.
    // Its font and align must not leak into the caller's labels.
    ctx.save();
    ctx.setFont(Math.round(size * 0.75)); ctx.setColor('#000000');
    ctx.setTextAlign('center');
    ctx.fillText(a.emoji, x + size / 2, y + size * 0.1);
    ctx.restore();
    return;
  }
  // No staged icon: a generic program window.
  var u = size / 32;
  ctx.setColor('#000000'); ctx.fillRect(x + 2 * u, y + 5 * u, 28 * u, 22 * u);
  ctx.setColor(HILITE); ctx.fillRect(x + 3 * u, y + 6 * u, 26 * u, 20 * u);
  ctx.setColor(NAVY); ctx.fillRect(x + 3 * u, y + 6 * u, 26 * u, 5 * u);
  ctx.setColor(FACE); ctx.fillRect(x + 24 * u, y + 7 * u, 4 * u, 3 * u);
}

function drawKeyboardGlyph(ctx, x, y, w, h, z) {
  ctx.setColor('#000000'); ctx.fillRect(x, y, w, h);
  ctx.setColor(HILITE); ctx.fillRect(x + z, y + z, w - 2 * z, h - 2 * z);
  ctx.setColor('#000000');
  for (var r = 0; r < 2; r++) for (var c = 0; c < 4; c++)
    ctx.fillRect(x + 2 * z + c * Math.floor((w - 3 * z) / 4), y + 2 * z + r * 3 * z, 2 * z, 2 * z);
  ctx.fillRect(x + 4 * z, y + h - 3 * z, w - 8 * z, z);
}

function drawWinLogo(ctx, x, y, u) {
  var c = ['#FF0000', '#00A000', '#0000FF', '#FFD000'];
  for (var i = 0; i < 4; i++) {
    ctx.setColor(c[i]);
    ctx.fillRect(x + (i & 1) * 7 * u, y + (i >> 1) * 6 * u, 6 * u, 5 * u);
  }
}

function fontPx(env, z, base) { return Math.max(FONT.small, Math.round(base * z)); }

// The web desktop's programs, in its order. One that cannot run here keeps
// its icon and says why when opened.
function desktopIcons(env) {
  return WineApps.apps.map(function (a) { return a.id; });
}
// Start menu: catalog programs already fetched, then the staged ones.
function startItems(env) {
  var out = [];
  WineApps.apps.forEach(function (a) { if (WineApps.installed(env, a)) out.push({ key: a.id, id: 'wine_app_' + a.id }); });
  var all = listExes(env);
  FEATURED.forEach(function (b) {
    for (var i = 0; i < all.length; i++) if (baseName(all[i]) === b) out.push({ key: all[i], id: 'wine_open_' + all[i] });
  });
  all.forEach(function (e) { if (FEATURED.indexOf(baseName(e)) < 0) out.push({ key: e, id: 'wine_open_' + e }); });
  return out;
}

// An icon's name on at most two lines, broken between words only (the second
// line, or a single word too long for one, is cut with an ellipsis).
function iconLabel(ctx, text, maxW) {
  var words = String(text).split(' '), first = words[0], i = 1;
  while (i < words.length && ctx.measureText(first + ' ' + words[i]).width <= maxW) first += ' ' + words[i++];
  return [first, words.slice(i).join(' ')];
}

function drawDesktop(ctx, env, L) {
  ctx.setColor(TEAL);
  ctx.fillRect(0, 0, env.w, L.tbY);
  // u: the icons' own zoom. On a big screen at the guest's zoom they are a
  // stamp-sized grid; give them half as much again (3x on an iPad), whole
  // steps only so the 32x32 art stays crisp.
  var z = L.z, u = L.phone ? z : Math.max(z, Math.round((env.scale || 1) * 1.5));
  var fpx = fontPx(env, u, 11), lh = Math.round(fpx * 1.15);
  var size = 32 * u, cellW = 76 * u, cellH = Math.max(80 * u, size + 12 * u + 2 * lh);
  var list = desktopIcons(env);
  // Columns still fill top to bottom as in Explorer, but only as deep as the
  // icons need once every column the width holds is used: a tall screen
  // otherwise packs them all into a narrow strip on the left.
  var cols = Math.max(1, Math.floor((env.w - 8 * u) / cellW));
  var rows = Math.max(1, Math.min(Math.floor((L.tbY - 8 * u) / cellH), Math.ceil(list.length / cols)));
  cellW = Math.min(110 * u, Math.floor((env.w - 8 * u) / Math.max(1, Math.min(cols, Math.ceil(list.length / rows)))));
  ctx.setFont(fpx);
  ctx.setTextAlign('center');
  for (var i = 0; i < list.length; i++) {
    var col = Math.floor(i / rows), row = i % rows;
    var x = 4 * u + col * cellW, y = 8 * u + row * cellH;
    if (x + cellW > env.w) break;
    drawIconAt(ctx, env, list[i], x + (cellW - size) / 2, y, size);
    ctx.setColor(HILITE);
    // two lines, as Explorer wraps an icon's name
    var lines = iconLabel(ctx, label(list[i]), cellW - 4 * u);
    ctx.fillText(lines[0], x + cellW / 2, y + size + 4 * u, cellW - 4 * u);
    if (lines[1]) ctx.fillText(lines[1], x + cellW / 2, y + size + 4 * u + lh, cellW - 4 * u);
    env.hitZone(x, y, cellW, cellH - 4 * u, 'wine_app_' + list[i]);
  }
  ctx.setTextAlign('left');
}

function drawTaskbar(ctx, env, L, s) {
  var z = L.z, y = L.tbY, h = L.tbH, pad = 2 * z;
  ctx.setColor(FACE); ctx.fillRect(0, y, env.w, h);
  ctx.setColor(HILITE); ctx.fillRect(0, y + z, env.w, z);
  var bh = h - 2 * pad - z, by = y + pad + z;
  var fpx = fontPx(env, z, 11);
  ctx.setFont(fpx);
  // Start
  ctx.measureText('Start');
  var sw = Math.round(54 * z * Math.max(1, fpx / (11 * z)));
  bevel(ctx, pad, by, sw, bh, z, !!s.startOpen);
  drawWinLogo(ctx, pad + 4 * z, by + (bh - 11 * z) / 2, z);
  ctx.setColor('#000000');
  ctx.fillText('Start', pad + 19 * z, by + (bh - fpx) / 2);
  ctx.fillText('Start', pad + 19 * z + 1, by + (bh - fpx) / 2);  // bold
  env.hitZone(pad, by, sw, bh, 'wine_start');
  // Tray: clock, right-click, keyboard, fps
  var now = new Date();
  var clock = pad2(now.getHours()) + ':' + pad2(now.getMinutes());
  var cw = ctx.measureText(clock).width + 16 * z;
  var trayW = cw + 2 * bh + (s.showFps && guest ? 116 * z : 0);
  var tx = env.w - pad - trayW;
  ctx.setColor(SHADOW); ctx.fillRect(tx, by, trayW, z); ctx.fillRect(tx, by, z, bh);
  ctx.setColor(HILITE); ctx.fillRect(tx, by + bh - z, trayW, z); ctx.fillRect(tx + trayW - z, by, z, bh);
  ctx.setColor('#000000');
  ctx.fillText(clock, env.w - pad - cw + 8 * z, by + (bh - fpx) / 2);
  env.hitZone(env.w - pad - cw, by, cw, bh, 'wine_clock');
  var kx = tx + 2 * z;
  bevel(ctx, kx, by + z, bh - 2 * z, bh - 2 * z, z, !!s.kbd);
  drawKeyboardGlyph(ctx, kx + 4 * z, by + z + (bh - 2 * z - 10 * z) / 2, bh - 10 * z, 10 * z, z);
  ctx.setColor('#000000'); ctx.setTextAlign('center');
  env.hitZone(kx, by, bh, bh, 'wine_kbd');
  var rx = kx + bh;
  bevel(ctx, rx, by + z, bh - 2 * z, bh - 2 * z, z, !!s.rclick);
  ctx.setColor('#000000');
  ctx.fillText('R', rx + (bh - 2 * z) / 2, by + (bh - fpx) / 2);
  env.hitZone(rx, by, bh, bh, 'wine_rclick');
  ctx.setTextAlign('left');
  if (s.showFps && guest && guest.perf.fps != null) {
    ctx.fillText(guest.perf.fps + ' fps ' + guest.perf.avgMs + 'ms', rx + bh + 4 * z, by + (bh - fpx) / 2);
  }
  // The running program
  if (guest && guestExe) {
    var bx = pad + sw + 4 * z, bw = Math.min(160 * z, tx - bx - 4 * z);
    if (bw > 40 * z) {
      var main = guest.mainWindow();
      bevel(ctx, bx, by, bw, bh, z, !(main && main.minimized));
      drawIconAt(ctx, env, guestExe, bx + 4 * z, by + (bh - 16 * z) / 2, 16 * z);
      ctx.setColor('#000000');
      ctx.fillText(windowTitle() || label(guestExe), bx + 24 * z, by + (bh - fpx) / 2, bw - 28 * z);
      env.hitZone(bx, by, bw, bh, 'wine_task');
      s.taskRect = { x: bx, y: by, w: bw, h: bh };
    }
  }
}

// The task button's menu (hold the button, or tap it in right-click mode):
// what the Win98 taskbar's context menu offers for one window.
var TASK_MENU = [['wine_tm_restore', 'Restore'], ['wine_tm_min', 'Minimize'], ['wine_tm_close', 'Close']];
function drawTaskMenu(ctx, env, L, s) {
  var r = s.taskRect; if (!r || !guest) return;
  var z = L.z, rowH = Math.max(22 * z, L.phone ? 40 : 0), fpx = fontPx(env, z, 11);
  var w = Math.max(r.w, 120 * z), h = TASK_MENU.length * rowH + 6 * z;
  var x = Math.min(r.x, env.w - w), y = L.tbY - h;
  bevel(ctx, x, y, w, h, z, false);
  ctx.setFont(fpx);
  var main = guest.mainWindow();
  for (var i = 0; i < TASK_MENU.length; i++) {
    var iy = y + 3 * z + i * rowH, id = TASK_MENU[i][0];
    var off = !main || (id === 'wine_tm_restore' && !main.minimized) || (id === 'wine_tm_min' && main.minimized);
    if (i === TASK_MENU.length - 1) { ctx.setColor(SHADOW); ctx.fillRect(x + 4 * z, iy, w - 8 * z, z); }
    ctx.setColor(off ? SHADOW : '#000000');
    ctx.fillText(TASK_MENU[i][1], x + 20 * z, iy + (rowH - fpx) / 2, w - 24 * z);
    if (!off || id === 'wine_tm_close') env.hitZone(x + 3 * z, iy, w - 6 * z, rowH, id);
  }
}

// Ask the program to close the way Win98 does (WM_SYSCOMMAND SC_CLOSE on its
// own pump, so it can still ask to save); end it if it has not after
// CLOSE_GRACE_MS. No program window at all: just end it.
function closeProgram(env) {
  var main = guest && guest.mainWindow();
  if (!main || !guest.sysCommand(main.hwnd, 0xF060)) { endProgram(env); return; }
  if (!ui.closing) ui.closing = Date.now();
}
function endProgram(env, note) {
  if (note) { ui.note = note; env.log('[wine] ' + note); }
  stop(env);
  env.state.exe = null;
  ui.closing = 0; ui.taskMenu = false;
}

function windowTitle() {
  if (!guest) return '';
  var r = guest.visibleRects();
  for (var i = r.length - 1; i >= 0; i--) if (r[i].title && !r[i].menu) return r[i].title;
  return '';
}

function drawStartMenu(ctx, env, L) {
  var z = L.z, all = startItems(env);
  var rowH = Math.max(24 * z, L.phone ? 40 : 0), band = 21 * z;
  var fpx = fontPx(env, z, 11);
  ctx.setFont(fpx);
  var tw = 0;
  for (var i = 0; i < all.length; i++) tw = Math.max(tw, ctx.measureText(label(all[i].key)).width);
  var w = Math.min(env.w - 4 * z, band + 40 * z + tw + 16 * z);
  var items = all.length + 1;
  var maxRows = Math.max(1, Math.floor((L.tbY - 8 * z) / rowH) - 1);
  var cols = Math.ceil(items / maxRows), perCol = Math.ceil(items / cols);
  var colW = w - band - 6 * z;
  w = band + 6 * z + colW * cols;
  if (w > env.w) { colW = Math.floor((env.w - band - 6 * z) / cols); w = env.w; }
  var h = perCol * rowH + 6 * z + (cols > 1 ? 0 : 0);
  var x = Math.min(2 * z, env.w - w), y = L.tbY - h;
  bevel(ctx, x, y, w, h, z, false);
  ctx.setColor(SHADOW); ctx.fillRect(x + 3 * z, y + 3 * z, band, h - 6 * z);
  ctx.setColor(HILITE); ctx.setFont(fontPx(env, z, 14));
  ctx.fillTextRotated('Berrry98', x + 3 * z + band / 2 - fontPx(env, z, 14) / 2, y + h - 10 * z, -Math.PI / 2);
  ctx.setFont(fpx);
  for (var j = 0; j < items; j++) {
    var c = Math.floor(j / perCol), r = j % perCol;
    var ix = x + 3 * z + band + c * colW, iy = y + 3 * z + r * rowH;
    var isShut = j === all.length;
    var id = isShut ? 'wine_shutdown' : all[j].id;
    if (pressing(env, ix, iy, colW, rowH)) { ctx.setColor(NAVY); ctx.fillRect(ix, iy, colW, rowH); }
    var hl = pressing(env, ix, iy, colW, rowH);
    if (isShut) {
      ctx.setColor(SHADOW); ctx.fillRect(ix + 2 * z, iy, colW - 4 * z, z);
      ctx.setColor(HILITE); ctx.fillRect(ix + 2 * z, iy + z, colW - 4 * z, z);
      ctx.setColor('#000000'); ctx.fillRect(ix + 8 * z, iy + (rowH - 14 * z) / 2, 16 * z, 14 * z);
      ctx.setColor('#00A000'); ctx.fillRect(ix + 10 * z, iy + (rowH - 10 * z) / 2, 12 * z, 10 * z);
    } else {
      drawIconAt(ctx, env, all[j].key, ix + 6 * z, iy + (rowH - 22 * z) / 2, 22 * z);
    }
    ctx.setColor(hl ? HILITE : '#000000');
    ctx.fillText(isShut ? 'Shut Down...' : label(all[j].key), ix + 34 * z, iy + (rowH - fpx) / 2, colW - 36 * z);
    env.hitZone(ix, iy, colW, rowH, id);
  }
  return { x: x, y: y, w: w, h: h };
}

// A Win98 message box over the desktop: why a program cannot run, asking
// before a big download, the download's progress, or why it failed.
function dialogContent(d) {
  var a = d.app, j = ui.job;
  if (d.kind === 'why') return { title: a.label, text: a.label + ' cannot run here: ' + a.why + '.', buttons: [['wine_dlg_cancel', 'OK']] };
  if (d.kind === 'confirm') return { title: 'Download ' + a.label,
    text: a.label + ' needs ' + mb(d.bytes) + ' from berrry.app (site v' + WineApps.catalog.version + '). It is kept on this device and runs offline afterwards.' +
      (a.partly ? ' Note: it ' + a.partly + '.' : ''),
    buttons: [['wine_dlg_go', 'Download'], ['wine_dlg_cancel', 'Cancel']] };
  if (d.kind === 'download') return { title: 'Downloading ' + a.label,
    text: j ? (j.file || '...') + '\n' + mb(j.got) + ' of ' + mb(j.total) + '  (' + Math.min(j.i + 1, j.queue.length) + '/' + j.queue.length + ' files)' : '',
    bar: j && j.total ? j.got / j.total : 0, buttons: [['wine_dlg_cancel', 'Cancel']] };
  return { title: a.label, text: 'Could not download ' + a.label + ': ' + d.text,
    buttons: [['wine_dlg_go', 'Retry'], ['wine_dlg_cancel', 'Cancel']] };
}
function drawDialog(ctx, env, L) {
  var c = dialogContent(ui.dialog), z = L.z, fpx = fontPx(env, z, 11);
  var w = Math.min(env.w - 2 * GAP, Math.max(320 * z, Math.round(env.w * 0.5)));
  var titleH = Math.max(18 * z, fpx + 8), btnH = Math.max(23 * z, L.phone ? 56 : 0), pad = Math.max(10 * z, GAP);
  ctx.setFont(fpx);
  var lines = wrapText(ctx, c.text, w - 2 * pad), lh = Math.round(fpx * 1.35);
  var h = titleH + pad + lines.length * lh + (c.bar != null ? lh + pad : 0) + pad + btnH + pad + 2 * z;
  var x = Math.round((env.w - w) / 2), y = Math.max(0, Math.round((L.tbY - h) / 2));
  env.hitZone(0, 0, env.w, env.h, 'wine_dlg_bg');   // modal: swallows taps behind it
  bevel(ctx, x, y, w, h, z, false);
  ctx.setColor(NAVY); ctx.fillRect(x + 3 * z, y + 3 * z, w - 6 * z, titleH);
  ctx.setColor(HILITE);
  ctx.fillText(c.title, x + 8 * z, y + 3 * z + (titleH - fpx) / 2, w - 16 * z);
  ctx.fillText(c.title, x + 8 * z + 1, y + 3 * z + (titleH - fpx) / 2, w - 16 * z);
  var ty = y + 3 * z + titleH + pad;
  ctx.setColor('#000000');
  for (var i = 0; i < lines.length; i++) ctx.fillText(lines[i], x + pad, ty + i * lh);
  ty += lines.length * lh;
  if (c.bar != null) {
    ty += pad / 2;
    var bw = w - 2 * pad;
    bevel(ctx, x + pad, ty, bw, lh, z, true);
    ctx.setColor(NAVY); ctx.fillRect(x + pad + 2 * z, ty + 2 * z, Math.round((bw - 4 * z) * Math.max(0, Math.min(1, c.bar))), lh - 4 * z);
    ty += lh + pad / 2;
  }
  var bwid = Math.max(75 * z, L.phone ? 120 : 0), gap = 6 * z;
  var bx = x + w - pad - c.buttons.length * bwid - (c.buttons.length - 1) * gap, by = y + h - pad - btnH;
  for (var b = 0; b < c.buttons.length; b++) {
    var r = { x: bx + b * (bwid + gap), y: by };
    bevel(ctx, r.x, r.y, bwid, btnH, z, pressing(env, r.x, r.y, bwid, btnH));
    ctx.setColor('#000000'); ctx.setTextAlign('center');
    ctx.fillText(c.buttons[b][1], r.x + bwid / 2, r.y + (btnH - fpx) / 2);
    ctx.setTextAlign('left');
    env.hitZone(r.x, r.y, bwid, btnH, c.buttons[b][0]);
  }
}

function drawGuest(ctx, env, L, v) {
  var frame = guest.compose();
  ctx.setImageSmoothing(v.s < 2 && v.s !== Math.floor(v.s));
  if (v.desktop) {
    // Copy just the windows over our own desktop, bottom to top.
    var rects = guest.visibleRects();
    for (var i = 0; i < rects.length; i++) {
      var r = rects[i];
      ctx.drawImage(frame, r.x, r.y, r.w, r.h, v.x + r.x * v.s, v.y + r.y * v.s, r.w * v.s, r.h * v.s);
      env.hitZone(v.x + r.x * v.s, v.y + r.y * v.s, r.w * v.s, r.h * v.s, 'wine_win');
    }
  } else {
    ctx.drawImage(frame, v.src.x, v.src.y, v.src.w, v.src.h, v.x, v.y, v.w, v.h);
    env.hitZone(v.x, v.y, v.w, v.h, 'wine_win');
  }
}

function runGuest(env) {
  var ink = isInk(env);
  // VSYNC: leave room for compose + present inside a 30 Hz tick (iOS display
  // link); a 20 ms slice made the iPad skip every other tick (15 fps).
  var budget = ink ? 250 : 12;
  if (!guest.booted) {
    budget = (env.params && +env.params.bootMs) || 300;
    guest.booted = true;
  }
  var t0 = Date.now();
  try {
    // On the first frame keep going through idle parks (timers, Sleep)
    // until the budget is used; afterwards a park ends the slice.
    do { guest.run(Math.max(1, budget - (Date.now() - t0))); }
    while (budget > 100 && Date.now() - t0 < budget && !guest.exited && !guest.fatal);
  } catch (e) {
    guestErr = String(e && e.message || e);
    env.log('[wine] guest fault: ' + guestErr);
    guest.fatal = guestErr;
  }
  guest.perf.runMs += Date.now() - t0;
}

// Frame accounting: fps is guest frames that changed per second (what the
// program actually drew), ms is our whole render (guest slice + present).
function account(env, t0) {
  var p = guest.perf, now = Date.now(), ms = now - t0;
  p.frames++; p.drawMs += ms; p.maxMs = Math.max(p.maxMs, ms);
  var ver = guest.frame ? guest.frame.version : 0;
  if (ver !== p.lastVersion) { p.versions++; p.lastVersion = ver; }
  var span = now - p.t0;
  if (span >= 2000) {
    p.fps = Math.round(p.versions * 1000 / span);
    p.avgMs = Math.round(p.drawMs / p.frames);
    var line = '[wine] perf ' + guestExe + ' fps=' + p.fps + ' renders=' + p.frames +
      ' frame-ms avg=' + (p.drawMs / p.frames).toFixed(1) + ' max=' + p.maxMs +
      ' guest-ms avg=' + (p.runMs / p.frames).toFixed(1);
    var gs = guest && guest.stats;
    if (gs && gs.ms) line += ' kblocks/s=' + Math.round(gs.blocks / gs.ms);
    if (guest && guest.importCounts) {
      var ic = guest.importCounts, top = Object.keys(ic).sort(function (x, y) { return ic[y] - ic[x]; }).slice(0, 12);
      line += ' imports/s:' + top.map(function (k) { return ' ' + k + '=' + Math.round(ic[k] * 1000 / span); }).join('');
      guest.importCounts = {};
    }
    if (env.params && env.params.stats) env.log(line);
    p.last = line;
    p.t0 = now; p.frames = 0; p.versions = 0; p.drawMs = 0; p.runMs = 0; p.maxMs = 0;
  }
}

module.exports = {
  name: 'app.wine',

  init(env) {
    initState(env, { exe: null });
    if (!env.wine) return;
    if (env.params && env.params.stats) ui.showFps = true;
    exeCache = null;
    var id = env.params && env.params.app;
    if (id && WineApps.app(id) && (!guest || guestExe !== id)) { openApp(env, id); return; }
    var exe = findExe(env, env.params && env.params.exe);
    if (exe && (!guest || guestExe !== exe)) launch(env, exe);
  },

  destroy(env) { stop(env); },

  // For dev/winetest@full, which drives this module with synthetic events.
  _test: { guest: function () { return guest; }, ui: ui, layout: layout },

  onInput(events, env) {
    if (!env.wine) return false;
    var s = ui;
    return eachInputEvent(env, events, function (env, ev) {
      var input = env.input || {};
      var hit = input.hit || '';
      var kind = ev.kind || input.kind;
      var isBackEv = input.key === 'Escape' || input.key === 'Back' || hit === 'back_btn' ||
        hit === '_nav_back' || hit === 'kbd:escape' || hit === 'kbd:back';
      if (isBackEv && kind !== 'cancel' && kind !== 'press') {
        if (s.dialog) { cancelFetch(); return claimed(); }
        if (s.startOpen || s.taskMenu) { s.startOpen = false; s.taskMenu = false; return claimed(); }
        if (guest) { endProgram(env); return claimed(); }
        return false;   // the runtime pops the screen
      }
      if (s.dialog) {
        if (kind !== 'tap') return kind === 'key' ? claimed() : false;
        if (hit === 'wine_dlg_cancel') { cancelFetch(); return claimed(); }
        if (hit === 'wine_dlg_go') { fetchApp(env, s.dialog.app); return claimed(); }
        return claimed();   // modal
      }
      if (kind === 'tap') {
        if (hit.indexOf('wine_app_') === 0) { openApp(env, hit.slice('wine_app_'.length)); return claimed(); }
        if (hit.indexOf('wine_open_') === 0) { launch(env, hit.slice('wine_open_'.length)); return claimed(); }
        if (hit === 'wine_start') { s.startOpen = !s.startOpen; return claimed(); }
        if (hit === 'wine_shutdown') { s.startOpen = false; stop(env); env.state.exe = null; env.back(); return claimed(); }
        if (hit === 'wine_kbd') { s.kbd = !s.kbd; if (!s.kbd && env.hideKeyboard) env.hideKeyboard(); return claimed(); }
        if (hit === 'wine_rclick') { s.rclick = !s.rclick; return claimed(); }
        if (hit === 'wine_clock') { s.showFps = !s.showFps; return claimed(); }
        if (hit === 'wine_task') {
          s.startOpen = false;
          if (s.rclick) { s.rclick = false; s.taskMenu = !s.taskMenu; return claimed(); }
          s.taskMenu = false;
          // Win98: the button restores a minimised window, minimises the
          // active one, and brings any other to the front.
          var m = guest && guest.mainWindow();
          if (m) guest.sysCommand(m.hwnd, m.minimized ? 0xF120 : 0xF020);
          return claimed();
        }
        if (hit === 'wine_tm_close') { s.taskMenu = false; closeProgram(env); return claimed(); }
        if (hit === 'wine_tm_min' || hit === 'wine_tm_restore') {
          s.taskMenu = false;
          var mw = guest && guest.mainWindow();
          if (mw) guest.sysCommand(mw.hwnd, hit === 'wine_tm_min' ? 0xF020 : 0xF120);
          return claimed();
        }
        if ((s.startOpen || s.taskMenu) && hit !== 'wine_win') { s.startOpen = false; s.taskMenu = false; return claimed(); }
      }
      if (kind === 'hold' && hit === 'wine_task') { s.startOpen = false; s.taskMenu = true; return claimed(); }
      if (!guest) return false;
      if ((s.startOpen || s.taskMenu) && kind === 'tap') { s.startOpen = false; s.taskMenu = false; return claimed(); }
      if (pointerEvent(env, ev, s)) return claimed();
      var k = kind === 'key' || input.key || (hit.indexOf('kbd:') === 0) ? keyOf(input) : null;
      if (k && sendKey(k)) return claimed();
      return false;
    });
  },

  render(ctx, env) {
    if (!env.wine) {
      drawUnavailable(ctx, env, 'Wine', 'Windows programs need a host built with the wine guest (BERRRY_WINE=1).');
      return;
    }
    var t0 = Date.now();
    var s = ui;
    var L = layout(env);
    if (guest) {
      runGuest(env);
      guest.placeWindows(L.phone ? 0 : 80);
      // Closing the program (ExitProcess), or its last window going away
      // (destroyed, not minimised), brings the desktop back.
      if (guest.mainWindow()) guest.seenWindow = Date.now();
      var gone = guest.exited || (guest.seenWindow && Date.now() - guest.seenWindow > 1500);
      if (gone && !guest.fatal) endProgram(env);
      else if (s.closing && Date.now() - s.closing > CLOSE_GRACE_MS) {
        endProgram(env, label(guestExe) + ' did not close; ended it');
      }
    }
    if (s.kbd && env.showKeyboard) env.showKeyboard('text');

    var single = L.phone && guest;
    var top = 0;
    if (single) {
      ctx.clear('#FFFFFF');
      ctx.setColor('#000000');
      top = drawHeader(ctx, env, windowTitle() || label(guestExe), {
        actions: [{ label: s.kbd ? 'Kbd ✓' : 'Kbd', id: 'wine_kbd' },
          { label: s.rclick ? 'Right ✓' : 'Right', id: 'wine_rclick' }],
      });
    } else {
      drawDesktop(ctx, env, L);
    }
    if (guest) {
      // While a finger holds the mouse the mapping stays put: a fitted view
      // (phone) refits around a window as it moves, so the window ran away
      // from a title-bar drag.
      var v = ptr.down && guest.view ? guest.view : viewRect(env, L, top);
      guest.view = v;
      if (!v.desktop && !single) { ctx.setColor('#000000'); ctx.fillRect(0, 0, env.w, L.tbY); }
      drawGuest(ctx, env, L, v);
      var mw = guest.mainWindow();
      if (single && mw && mw.minimized) {
        // No taskbar on a phone: the minimised program waits behind a button.
        ctx.setFont(FONT.body); ctx.setColor('#000000');
        drawButton(ctx, env, 'Restore ' + (mw.title || label(guestExe)), PAD, top + PAD, env.w - PAD * 2, 72, 'wine_task');
      }
      if (guest.fatal) {
        ctx.setFont(FONT.small); ctx.setColor('#FFFFFF');
        ctx.fillText('Stopped: ' + guest.fatal, PAD, (single ? env.h : L.tbY) - FONT.small - GAP, env.w - PAD * 2);
      }
    }
    if (!single) {
      if ((guestErr || s.note) && !guest) {
        ctx.setFont(FONT.small); ctx.setColor('#FFFFFF');
        ctx.fillText(guestErr ? 'Could not start: ' + guestErr : s.note, PAD, L.tbY - FONT.small - GAP, env.w - PAD * 2);
      }
      if (s.startOpen) drawStartMenu(ctx, env, L);
      if (s.taskMenu) drawTaskMenu(ctx, env, L, s);
      drawTaskbar(ctx, env, L, s);
    }
    if (s.dialog) drawDialog(ctx, env, L);
    if (guest) {
      account(env, t0);
      if (!guest.fatal) env.timer(isInk(env) ? 1000 : 16);
    } else if (s.job) {
      env.timer(isInk(env) ? 1000 : 250);      // download progress
    } else {
      env.timer(isInk(env) ? 60000 : 15000);   // the clock
    }
  },
};

// Guest thread 0 may run on its own pthread (env.wine.threads): JS holds its
// instance lock from the first export call of a render or input batch, so
// hand it back when we are done rather than at the next guest slice.
['onInput', 'render'].forEach(function (k) {
  var f = module.exports[k];
  module.exports[k] = function (a, b) {
    try { return f.call(this, a, b); } finally { if (guest && guest.release) guest.release(); }
  };
});
