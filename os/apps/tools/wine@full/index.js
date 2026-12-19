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
//   benchBlocks  the first frame runs until the guest has executed this many
//           blocks instead of for bootMs (fixed work for the wasm2c / V8
//           benchmark, docs/berrry-wine.md), then logs '[wine] bench ...'
//
// The shell is drawn here, not by the guest: teal desktop, icons, a taskbar
// (Start, Start menu, the running program, keyboard and right-click toggles,
// clock). One program runs at a time (env.wine is one guest per process);
// starting another closes the first. The guest's screen is sized to ours:
//   desktop  (a tablet: at least 640x520 points) -- the guest desktop fills
//            the screen above the taskbar at a whole zoom (2x on an iPad) and
//            every window is drawn where the guest put it. A full-screen
//            DirectDraw program is fitted to the screen instead, as the web
//            does: as big as fits (any scale, not a whole zoom; the width
//            in portrait, the height in landscape), centred, nearest pixel.
//   phone    (narrower) -- the web host's single-app rule: while a program
//            runs there is no taskbar, its windows are fitted to the screen
//            under a Back header.
// Touch is the mouse, by the web's rules (./_mouse.js): a trackpad for the
// games that want one (a drag moves the drawn cursor, a tap clicks where it
// is), the finger itself for the rest (down / drag / up, a second tap is a
// double-click); a long press right-clicks, and so does the next tap after the
// right-click toggle. Keys go to the guest.
// Back closes the running program first, then leaves.
var Wine = require('_wine');
var WineApps = require('_wine_apps');
var WineIcons = require('_wine_icons');
var Tone = require('_tone');

// The guest's sound output (lib/_wine_audio.js mixes every waveOut and
// DirectSound voice into one 44.1 kHz mono PCM16 stream): env.pcm through
// _tone.js (iOS PCMPlayer.m, Android pcm_android.c on AAudio). Without it
// (the Kindle, the host runner) the mixer runs silent on the wall clock.
var audioStream = Tone.stream({ sampleRate: 44100, tag: 'wine' });
function audioOut(env) {
  if (env.params && env.params.audio === '0') return null;
  if (audioStream.kind(env) !== 'pcm') return null;
  return {
    start: function () { return audioStream.start(env); },
    write: function (u8) { return env.pcm.write(u8); },
    status: function () { return audioStream.status(env); },
    stop: function () { audioStream.stop(env); },
  };
}
var Pad = require('./_controls.js');
var Mouse = require('./_mouse.js');
var JsProf = require('./_jsprof.js');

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

// A catalog icon, by the web's buckets (resources-icon.js loadAppIcon): the
// pre-extracted PNG, cached, else fetched (one at a time, in the background;
// a failure is not retried this session); or, for an app the catalog marks
// iconFrom 'exe', the executable's own icon (exeIcon). Until then, or for
// an app with neither, false: the emoji in its grey box (drawIconAt).
function appIcon(env, a) {
  if (icons[a.id] !== undefined) return icons[a.id];
  if (a.iconFrom === 'exe') return exeIcon(env, a);
  var path = WineApps.iconPath(a);
  var img = env.imagePixels ? env.imagePixels(path, { format: 'rgba' }) : null;
  if (img && img.width) { icons[a.id] = img; return img; }
  var u = WineApps.iconUrl(a);
  if (!u) return (icons[a.id] = false);
  if (!iconFetch.busy && !iconFetch.failed[a.id] && env.http && !netUnavailable(env)) {
    iconFetch.busy = true;
    env.http(u, { binary: true }, function (res) {
      iconFetch.busy = false;
      // Kept only when it is the catalog's icon (sha256 from the site).
      if (res && res.status === 200 && res.bytes && res.bytes.length && (!a.ih || WineApps.sha256(res.bytes) === a.ih)) {
        env.fs.writeBytes(path, res.bytes);
        delete icons[a.id];
      } else iconFetch.failed[a.id] = true;
      iconGen++;
    });
  }
  return false;
}
// The web's "runtime" icons: RT_GROUP_ICON/RT_ICON from the exe
// (lib/_wine_icons.js, its extractIconRgba), kept decoded in
// wine/icons/<id>.icon. Installed, the exe is read from disk; not yet, the
// exe alone is fetched for it as the web does (when it is one file and not
// big). The result, icon or none, is cached per catalog version.
function exeIcon(env, a) {
  var path = WineApps.iconCache(a), ver = WineApps.catalog.version;
  var img = WineIcons.unpack(env.fs.readBytes(path), ver);
  if (img !== null) return (icons[a.id] = img);
  var f = WineApps.exeFile(a);
  if (!f) return (icons[a.id] = false);
  function keep(bytes) {
    var got = null;
    try { got = WineIcons.extract(bytes); } catch (e) { env.log('[wine] icon ' + a.id + ': ' + e); }
    env.fs.writeBytes(path, WineIcons.pack(got, ver));
    icons[a.id] = got || false;
    iconGen++;
  }
  if (WineApps.installed(env, a)) {
    var bytes = env.fs.readBytes(f.path);
    if (bytes) { keep(bytes); return icons[a.id]; }
  }
  // Not retried until something changes (an install, the fetch landing);
  // another icon's fetch in flight: next frame.
  if (!f.url || f.n > ASK_BYTES || iconFetch.failed[a.id] || !env.http || netUnavailable(env)) return (icons[a.id] = false);
  if (iconFetch.busy) return false;
  icons[a.id] = false;
  iconFetch.busy = true;
  env.http(f.url, { binary: true }, function (res) {
    iconFetch.busy = false;
    if (res && res.status === 200 && res.bytes && res.bytes.length === f.n && (!f.h || WineApps.sha256(res.bytes) === f.h)) keep(res.bytes);
    else iconFetch.failed[a.id] = true;
    iconGen++;
  });
  return false;
}
// The desktop's copy of an icon: the web's drop-shadow filter baked in.
var shadowedIcons = {};
function deskIcon(env, key) {
  var img = icon(env, key);
  if (!img) return null;
  var c = shadowedIcons[key];
  if (!c || c.src !== img) shadowedIcons[key] = c = { src: img, img: WineIcons.shadowed(img) };
  return c.img;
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
  // A canvas that runs to a tablet's real bottom edge (safeInsetBottom): the
  // taskbar stands on it, its buttons kept off the screen's rounded corners.
  var edge = !phone && env.screen && env.screen.safeInsetBottom || 0;
  var tbSide = Math.max(2 * z, Math.round(edge * 0.4)), tbFoot = Math.round(edge * 0.1);
  tbH += tbFoot;
  // At least 640x480 on a phone too: programs assume it (Solitaire, a
  // 640x480 DirectDraw game), and the guest screen cannot grow later. A phone
  // fits the program's window to its width, so a wider desktop costs nothing.
  var gw = Math.max(640, Math.floor(env.w / z));
  var gh = Math.max(480, Math.floor((env.h - tbH) / z));
  // A docked soft keyboard covers the bottom of the canvas (env.h does not
  // change): the taskbar sits on top of it, so its keyboard toggle stays in
  // reach to put the keyboard away. The guest desktop keeps its size.
  var kb = !phone && env.system && env.system.keyboardInset > 0 ? Math.min(env.system.keyboardInset, Math.round(env.h / 2)) : 0;
  return { phone: phone, z: z, tbH: tbH, tbSide: tbSide, tbFoot: tbFoot, gw: gw, gh: gh, tbY: env.h - kb - tbH };
}

// ---- on-screen controls ------------------------------------------------------
// The game pad (./_controls.js) for the running program: its catalog
// controls, or a plain arrow pad when the user turns it on for a program that
// has none. Shown by default on a touch screen with no hardware keyboard
// (the iPad, a touch-only phone) for programs that list controls; the Pad
// toggle hides or shows it (remembered per program), ?controls=1/0 forces it.
function padSpec() {
  var a = guestExe && WineApps.app(guestExe);
  return Pad.specOf(a);
}
function padAuto(env) {
  return hostSupports(env, 'touch') && !(env.system && env.system.hardwareKeyboard);
}
function padShown(env) {
  if (!guest || !guestExe) return false;
  var p = env.params && env.params.controls;
  if (p === '0' || p === 0) return false;
  var pref = env.state.pad && env.state.pad[guestExe];
  if (pref != null) return !!pref;
  if (p === '1' || p === 1) return true;
  return !!padSpec() && padAuto(env);
}
function padToggle(env) {
  var on = !padShown(env);
  var m = {}, old = env.state.pad || {};
  for (var k in old) m[k] = old[k];
  m[guestExe] = on;
  env.state.pad = m;
  if (!on) Pad.tick(guest, padSpec() || Pad.DEFAULT, null, null);
}
// The finger on the screen (a test drives its own).
function padFinger(env) {
  return env._fakeFinger !== undefined ? env._fakeFinger : fingerDown(env);
}
// Whether the pad reads every finger (env.touches), not the kernel's one.
function padMulti(env) {
  return env._fakeFingers !== undefined || (env._fakeFinger === undefined && typeof env.touches === 'function');
}
// The fingers on the pad `band` (as last drawn): a test's `_fakeFingers`
// (env.touches() shaped) or `_fakeFinger`, else the host's.
function padFingers(env, band) {
  if (env._fakeFingers !== undefined) return Pad.fingers(band, env._fakeFingers || [], null);
  if (!padMulti(env)) return Pad.fingers(band, null, padFinger(env));
  return Pad.fingers(band, env.touches(), null);
}
// The controls for this frame over the usable `area`, placed around the
// picture `pic` (screen rects), or null when they are hidden.
function padBand(ctx, env, area, pic) {
  if (!padShown(env)) return null;
  return Pad.layout(ctx, env, padSpec() || Pad.DEFAULT, area, pic);
}
// What the controls should keep clear of: the fitted picture, or on the
// desktop the program's main window.
function padPicture(v) {
  if (!v.desktop) return { x: v.x, y: v.y, w: v.w, h: v.h };
  var m = guest.mainWindow();
  return m ? { x: v.x + m.x * v.s, y: v.y + m.y * v.s, w: m.w * v.s, h: m.h * v.s, desktop: true } : null;
}

function benchSpec(env) {
  var p = env.params && env.params.bench;
  if (!p) return null;
  var v = String(p).split(':'), inputs = {};
  String(env.params.benchInput || '').split(',').filter(Boolean).forEach(function (t) {
    var q = t.split(':').map(Number);
    (inputs[q[0]] = inputs[q[0]] || []).push([q[1], q[2]]);
  });
  return { batch: +v[0], tickMs: +v[1], from: +v[2], to: +v[3], branchClock: v[4] === 'bc', inputs: inputs };
}

function boot(env, exe, L) {
  stop(env);
  guestErr = null;
  guestExe = exe;
  var fonts = env.fs.readDir(DATA_DIR + '/fonts') || [];
  var dir = env.fs.readDir(DATA_DIR) || [];
  var app = WineApps.app(exe);
  // bench=BATCH:TICKMS:FROM:TO[:bc] (lib/_wine.js benchRun): a fixed-work
  // run at boot, the JS mixer silent on the guest clock, nothing drawn;
  // benchInput=AT:VK:DOWN,... keys at given batches; args= launch arguments.
  var bench = benchSpec(env);
  try {
    guest = Wine.create({
      benchClock: !!bench,
      loadable: app ? WineApps.catalog.loadable.concat(app.loadable || []) : null,
      dlls: app ? WineApps.dlls(app) : null,
      importNames: env.wine.importNames(),
      importStats: !!(env.params && env.params.importStats),
      // glStrict=1: a GL draw leaving the GPU mid-frame stops the program
      // (lib/_wine.js glFallbacks) instead of finishing in software.
      glStrict: !!(env.params && env.params.glStrict === '1'),
      uop: !(app && app.uop === false),
      win16Modules: app && app.win16Modules || null,
      registry: app ? loadRegistry(env, app) : null,
      colorDepth: app && app.colorDepth,
      environment: app && app.environment || null,
      onRegistry: function () { regDirty = regDirty || Date.now(); },
      native: env.wine,
      audioOut: bench ? null : audioOut(env),
      audioOff: !!(env.params && env.params.audio === '0'),
      audioCapture: env.params && +env.params.audioCapture || 0,
      // dscursor=heard: DirectSound ring cursors on the heard clock (the old
      // rule, for A/B); default: the mixer's read position.
      audioCursor: env.params && (env.params.dscursor || (env.params.audiolegacy === '1' ? 'heard' : null)) || null,
      // audiolegacy=1: the heard cursor and the old lead (a block past the
      // output's), the rules before the NFS sound fix, for A/B.
      audioLegacyLead: !!(env.params && env.params.audiolegacy === '1'),
      // audiomix=js: the JS mixer (lib/_wine_audio.js) instead of the native
      // one (engine/wine/wine_audio.c); audiolead=MS: the native mixer's
      // margin past the output's own lead (default: adaptive, >= 40 ms).
      audioMix: bench ? 'js' : env.params && env.params.audiomix || null,
      audioLead: env.params && +env.params.audiolead || 0,
      // dsahead=0: no adaptive cursor-ahead on a looping ring after a late
      // rewrite (engine/wine/wine_audio.c ring_cursor), for A/B.
      // dsab=gplerp:0: native mixer A/B knobs, passed to wine_audio.c start()
      // (gplerp:0 = the cursor stepping by mixed blocks, not interpolated).
      audioAB: env.params && env.params.dsab ? String(env.params.dsab).split(',').reduce(function (o, kv) {
        var p = kv.split(':'); if (p[0]) o[p[0]] = +p[1] || 0; return o; }, {}) : null,
      audioAhead: !(env.params && env.params.dsahead === '0'),
      // MIDI plays through env.midi with the SoundFont from wine/midi/
      // (params.soundfont: another .sf2, by absolute path, for tests).
      midi: env.midi || null,
      soundfont: function () {
        if (env.params && env.params.soundfont) return env.params.soundfont;
        return WineApps.soundfontReady(env) ? WineApps.soundfontPath() : null;
      },
      onMidiWant: function () { fetchSoundfont(env); },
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
    guest.loadExe(bytes, exeName, env.params && env.params.args != null ? env.params.args : app && app.args);
    if (bench) {
      bench.cpu = env.wine.threads.cpu;
      env.log('[wine] bench start ' + exeName + ' screen=' + L.gw + 'x' + L.gh);
      env.log('[wine] bench result ' + JSON.stringify(guest.benchRun(bench)));
      guest.exited = true;
    }
    // jsprof=1: what the JS thread did in each long gap between audio pumps
    // (./_jsprof.js); the stat zone gets a second, wine_jsprof:... zone.
    guest.prof = env.params && env.params.jsprof === '1' ? JsProf.create(function (m) { env.log(m); }) : null;
    if (guest.prof && guest.audio) guest.audio.onGap = guest.prof.gap;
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

// A catalog program's registry: the installer's keys from the catalog
// (gen-catalog.js copies the web manifest's `registry` block), then what the
// program wrote on earlier runs (wine/apps/<id>/registry.json). Saved when
// the program stops and at most every 5 s while it writes. The file's
// REG_HOST member is not a key: it says the host that saved it had a MIDI
// device, so a "no device, music off" value (WineApps.midiOff) saved before
// is dropped once there is one.
var regDirty = 0, regApp = null, REG_HOST = '@host';
function regPath(app) { return DATA_DIR + '/apps/' + app.id + '/registry.json'; }
function lowerKey(o, name) {
  for (var k in o) if (k.toLowerCase() === name.toLowerCase()) return k;
  return null;
}
function loadRegistry(env, app) {
  var data = JSON.parse(JSON.stringify(app.registry || {})), saved = null;
  try { saved = JSON.parse(env.fs.read(regPath(app)) || 'null'); } catch (e) { saved = null; }
  var host = saved && saved[REG_HOST] || {};
  if (saved) for (var k in saved) if (k !== REG_HOST) data[k] = saved[k];
  if (env.midi && !host.midi) WineApps.midiOff(app).forEach(function (kv) {
    var key = lowerKey(data, kv[0]), vals = key && data[key].values, name = vals && lowerKey(vals, kv[1]);
    if (name) { delete vals[name]; env.log('[wine] registry: ' + kv[1] + ' was saved without a MIDI device, dropped'); }
  });
  // WordPad saved the 112x27 stub it used to open as (the smallest frame a
  // window can have) and came back that size each time: forget it.
  var wk = lowerKey(data, 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Applets\\Wordpad\\Options');
  var wv = wk && data[wk].values, wn = wv && lowerKey(wv, 'FrameRect'), b = wn && wv[wn].data;
  if (b && b.length === 16) {
    var i32 = function (o) { return b[o] | b[o + 1] << 8 | b[o + 2] << 16 | b[o + 3] << 24; };
    if (i32(8) - i32(0) <= 112 && i32(12) - i32(4) <= 27) { delete wv[wn]; env.log('[wine] registry: WordPad stub FrameRect dropped'); }
  }
  WineApps.windowMin(app).forEach(function (kv) {
    var key = lowerKey(data, kv[0]);
    if (!key) data[key = kv[0]] = { values: {} };
    var vals = data[key].values, name = lowerKey(vals, kv[1]) || kv[1];
    if (!vals[name] || vals[name].data < kv[2]) vals[name] = { type: 4, data: kv[2] };
  });
  (app.startupRegistry || []).forEach(function (r) {
    var key = lowerKey(data, r.keyPath);
    if (!key) data[key = r.keyPath] = { values: {} };
    data[key].values[r.valueName] = { type: r.type, data: r.data };
  });
  regApp = app; regDirty = 0;
  return data;
}
function saveRegistry(env) {
  if (!regDirty || !regApp || !guest || !guest.registry) return;
  var own = guest.registry.own();
  if (env.midi) own[REG_HOST] = { midi: 1 };
  env.fs.write(regPath(regApp), JSON.stringify(own));
  regDirty = 0;
}

function stop(env) {
  saveRegistry(env);
  regApp = null;
  // The soft keyboard belongs to one program session: the taskbar toggle
  // turns it on, and it goes away with the program (it used to outlive it,
  // so a stray tap on the toggle put the keyboard over every later game).
  ui.kbd = false;
  if (guest) Pad.tick(guest, Pad.DEFAULT, null, null);
  Pad.reset();
  Mouse.reset();
  later = [];
  if (guest) { try { guest.destroy(); } catch (e) { /* already gone */ } }
  guest = null;
  guestExe = null;
}

function launch(env, exe) {
  var s = ui;
  s.startOpen = false; s.taskMenu = false; s.note = ''; s.closing = 0; s.dialog = null;
  s.kbd = false;
  env.state.exe = exe;
  boot(env, exe, layout(env));
}

// A tap on a desktop icon, by the web's rule (index.html initDesktop): it
// selects the icon (its name on navy); on the desktop layout a second tap on
// it within 500 ms opens it, as a double-click; on a phone (the web's
// single-app mode) the first tap opens it.
var DOUBLE_TAP_MS = 500;
function iconTap(env, id) {
  var now = Date.now(), again = ui.sel === id && now - (ui.selAt || 0) < DOUBLE_TAP_MS;
  ui.sel = id; ui.selAt = now;
  if (layout(env).phone || again) { ui.selAt = 0; openApp(env, id); }
}

// Open a catalog program: say why it cannot run, or fetch what it is missing
// (asking first when it is big), or start it.
var ASK_BYTES = 4 << 20;
// Berrry OS ships no Windows program: they come from the berrry.wine site,
// each checked against the catalog's sha256. Where each one comes from:
var SOURCES_NOTE = 'Not part of Berrry OS. Sources: github.com/vgrichina/berrry-wine/blob/main/sources.md';
function openApp(env, id) {
  var a = WineApps.app(id), s = ui;
  s.startOpen = false; s.taskMenu = false; s.note = '';
  if (!a) return;
  if (a.why) { s.dialog = { kind: 'why', app: a }; return; }
  var installed = WineApps.installed(env, a);
  // A program that plays MIDI also fetches the SoundFont (once, for all of
  // them); offline it starts anyway and plays without music.
  if (installed && (!WineApps.wantsSoundfont(env, a) || netUnavailable(env) || sfJob)) { launch(env, a.id); return; }
  var p = WineApps.plan(env, a);
  if (!p.queue.length) { launch(env, a.id); return; }
  if (netUnavailable(env)) { s.dialog = { kind: 'error', app: a, text: NET_OFFLINE_MSG }; return; }
  // A program with terms to show (the store games) always asks first.
  if (p.total > ASK_BYTES || WineApps.license(id).credit) { s.dialog = { kind: 'confirm', app: a, bytes: p.total }; return; }
  fetchApp(env, a);
}
function fetchApp(env, a) {
  var s = ui;
  if (s.job) s.job.cancelled = true;
  s.dialog = { kind: 'download', app: a };
  s.job = WineApps.download(env, a, function (job) {
    if (job !== s.job || job.cancelled) return;
    if (job.err) { s.job = null; s.dialog = { kind: 'error', app: a, text: job.err }; env.log('[wine] download ' + a.id + ': ' + job.err); return; }
    if (job.done) { s.job = null; s.dialog = null; delete icons[a.id]; launch(env, a.id); }
  });
  // Refused before it started (store mode: not offered here).
  if (s.job && s.job.err && !s.job.i) { s.dialog = { kind: 'error', app: a, text: s.job.err }; s.job = null; }
}
// A program opened MIDI without the SoundFont (one not known to play MIDI):
// fetch it in the background; the synth picks it up when it lands.
var sfJob = null;
function fetchSoundfont(env) {
  if (sfJob || ui.job || !env.midi || WineApps.soundfontReady(env) || netUnavailable(env)) return;
  env.log('[wine] fetching the MIDI SoundFont');
  sfJob = WineApps.fetchSoundfont(env, function (job) {
    if (job !== sfJob) return;
    if (job.err) env.log('[wine] SoundFont: ' + job.err);
    else if (job.done) env.log('[wine] SoundFont ready');
    if (job.err || job.done) sfJob = null;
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
// The web's fit (renderer.js _computeExclusivePresentationViewport, its
// default 'nearest' mode): the picture as big as fits at any scale -- the
// screen's width in portrait, its height in landscape -- and centred. In
// portrait a pad that has a direction control (`band`, the controls as last
// drawn) gets the band under the picture, at most 35% of the height
// (_exclusiveTouchInset), and the picture centres in what is left.
var MAX_INSET_SHARE = 0.35;
function viewRect(env, L, top, band) {
  if (!guest) return null;
  var rects = guest.visibleRects(), fit = null, exclusive = false;
  for (var i = 0; i < rects.length; i++) {
    var r = rects[i];
    if (r.dd && !r.caption && r.x <= 0 && r.y <= 0 && r.w >= 320) fit = r;
  }
  // DirectDraw exclusive wins over the geometry guess, wherever the window sits.
  for (i = 0; i < rects.length; i++) if (rects[i].exclusive && rects[i].w >= 160) { fit = rects[i]; exclusive = true; }
  if (!fit && L.phone) fit = guest.focusRect();
  if (!fit) return { x: 0, y: 0, w: L.gw * L.z, h: L.gh * L.z, s: L.z, src: { x: 0, y: 0, w: L.gw, h: L.gh }, desktop: true };
  // Fitted, there is no taskbar on either layout (the web hides it while a
  // program is full screen): the picture gets the whole screen.
  var bottom = env.h, areaH = bottom - top;
  var inset = env.system && env.system.keyboardInset ? Math.min(areaH / 2, env.system.keyboardInset) : 0;
  if (!inset && band && (band.dpad || band.stick) && env.w < env.h) inset = Math.min(Math.round(areaH * MAX_INSET_SHARE), Math.max(0, bottom - band.top));
  areaH -= inset;
  var s = Math.min(env.w / fit.w, areaH / fit.h), w, h;
  if (env.w * fit.h <= areaH * fit.w) { w = env.w; h = Math.max(1, Math.round(w * fit.h / fit.w)); }
  else { h = areaH; w = Math.max(1, Math.round(h * fit.w / fit.h)); }
  return { x: Math.floor((env.w - w) / 2), y: top + Math.floor((areaH - h) / 2), w: w, h: h, s: s,
    src: { x: fit.x, y: fit.y, w: fit.w, h: fit.h }, exclusive: exclusive };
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

// A soft keyboard reports a typed key, not a press and a release. The key
// stays down for a finger's length, and for two guest slices: a game that
// polls the key state (Elasto Mania, DirectInput) never saw a key that went
// down and up at once. The held keys live on the guest, so they end with it.
var KEY_TAP_MS = 100, KEY_TAP_STEPS = 2;
function tapKey(vk, ch, alt) {
  releaseTaps(vk);   // the same key again: its first press ends here
  guest.key(vk, true, ch, alt);
  (guest.tapKeys = guest.tapKeys || []).push({ vk: vk, alt: alt, at: Date.now(), steps: 0 });
}
// Let go of the typed keys whose time is up; with a vk, of that key now.
function releaseTaps(vk) {
  if (!guest || !guest.tapKeys || !guest.tapKeys.length) return;
  var now = Date.now();
  guest.tapKeys = guest.tapKeys.filter(function (k) {
    if (vk ? k.vk !== vk : k.steps++ < KEY_TAP_STEPS || now - k.at < KEY_TAP_MS) return true;
    guest.key(k.vk, false, 0, k.alt);
    return false;
  });
}

function sendKey(k) {
  // One event can carry several characters: keys injected faster than a
  // frame coalesce, and an IME commits a whole word at once. Type each one
  // (k.key names only the last, so the rest used to be dropped).
  if (k.text && k.text.length > 1) {
    var any = false;
    for (var i = 0; i < k.text.length; i++) {
      var c1 = k.text.charAt(i);
      if (sendKey({ key: c1 === '\n' ? 'Enter' : c1, text: c1 === '\n' ? '' : c1, alt: k.alt })) any = true;
    }
    return any;
  }
  var vk = VK[k.key];
  var ch = k.text && k.text.length === 1 ? k.text.charCodeAt(0) : 0;
  // Enter, Tab and Space also type a character; Backspace does not: the WAT
  // edit control deletes on WM_KEYDOWN VK_BACK, and a WM_CHAR 8 after it
  // deleted a second character (browsers never send one, so the web host
  // does not either).
  if (!ch && (vk === 0x0D || vk === 0x09 || vk === 0x20)) ch = vk;
  // Enter types CR whatever text the host gave it: the bare-metal kernel
  // (kbd.zig, like a terminal) sends "\n", and a WM_CHAR 10 is Ctrl+Enter
  // to an edit control, which Notepad ignores.
  if (vk === 0x0D) ch = 0x0D;
  if (vk === 0x08) ch = 0;
  if (!vk && ch) {
    var c = String.fromCharCode(ch).toUpperCase();
    if (/[A-Z0-9]/.test(c)) vk = c.charCodeAt(0);
  }
  // Alt only as a system-key modifier (Alt+F4): a key that resolved to a
  // character already went through the Alt layer (the Minimal Phone types
  // digits as Alt+letter), so it stays a plain WM_CHAR.
  var alt = !!k.alt && !ch;
  if (vk) { tapKey(vk, ch, alt); return true; }
  if (ch) { guest.typeChar(ch); return true; }
  return false;
}

// ---- desktop input (env.desktopInput: the Mac's keyboard and mouse) ---------
// A host with a real keyboard and mouse (capability desktopInput) reports
// what taps cannot: a key's release (a game holds an arrow), the modifier
// keys, auto-repeat, the pointer moving with no button down, the right
// button. While a program runs, its keys come only from here (onInput
// swallows the tap copies, so Escape reaches the program instead of
// closing it: the Back button closes it). Codes are DOM KeyboardEvent.code.
var CODE_VK = {
  Enter: 0x0D, NumpadEnter: 0x0D, Tab: 0x09, Space: 0x20, Backspace: 0x08, Escape: 0x1B, Delete: 0x2E, Insert: 0x2D,
  ArrowLeft: 0x25, ArrowUp: 0x26, ArrowRight: 0x27, ArrowDown: 0x28, Home: 0x24, End: 0x23, PageUp: 0x21, PageDown: 0x22,
  ShiftLeft: 0x10, ShiftRight: 0x10, ControlLeft: 0x11, ControlRight: 0x11, AltLeft: 0x12, AltRight: 0x12, CapsLock: 0x14,
  Minus: 0xBD, Equal: 0xBB, BracketLeft: 0xDB, BracketRight: 0xDD, Backslash: 0xDC, Semicolon: 0xBA, Quote: 0xDE,
  Backquote: 0xC0, Comma: 0xBC, Period: 0xBE, Slash: 0xBF,
  NumpadMultiply: 0x6A, NumpadAdd: 0x6B, NumpadSubtract: 0x6D, NumpadDecimal: 0x6E, NumpadDivide: 0x6F,
};
function codeVk(code) {
  if (CODE_VK[code]) return CODE_VK[code];
  var m = /^Key([A-Z])$/.exec(code) || /^Digit([0-9])$/.exec(code);
  if (m) return m[1].charCodeAt(0);
  if ((m = /^Numpad([0-9])$/.exec(code))) return 0x60 + +m[1];
  if ((m = /^F([0-9]+)$/.exec(code)) && +m[1] >= 1 && +m[1] <= 12) return 0x6F + +m[1];
  return 0;
}
function deskOn(env) { return !!(env.desktopInput && hostSupports(env, 'desktopInput')); }
// A program that hides the Windows pointer paints its own (Heroes III) or
// wants none: the Mac's goes too, over the picture. Our buttons, menus and
// dialogs keep it.
function deskCursor(env) {
  if (!env.hideCursorIn) return;
  var v = guest && guest.view, s = ui;
  if (v && (v.desktop || !overChips(env, s.deskLast)) && !guest.fatal && !s.dialog && !s.startOpen && !s.taskMenu && (mouseCfg(env).hideCursor || Mouse.guestHidden(guest))) {
    env.hideCursorIn(Math.round(v.x), Math.round(v.y), Math.round(v.w), Math.round(v.h));
  } else env.hideCursorIn();
}
function deskPump(env) {
  if (!deskOn(env)) return;
  deskCursor(env);
  var evs = env.desktopInput();   // drained every frame: the host queues only while polled
  if (!guest || ui.dialog || !evs.length) return;
  var v = guest.view, cfg = mouseCfg(env);
  for (var i = 0; i < evs.length; i++) {
    var e = evs[i];
    if (e.type === 'key') {
      if (e.meta) continue;   // Command shortcuts are the Mac's (menu bar)
      var vk = codeVk(e.code) || VK[e.key] || 0;
      var ch = e.down && e.text && e.text.length === 1 ? e.text.charCodeAt(0) : 0;
      // As sendKey: Enter types CR, Backspace no WM_CHAR; Tab, Space and
      // Escape type their own code, Ctrl+letter its control character (the
      // host drops control characters from text).
      if (e.down && (vk === 0x0D || vk === 0x09 || vk === 0x20 || vk === 0x1B)) ch = vk;
      if (e.down && e.ctrl && vk >= 0x41 && vk <= 0x5A) ch = vk - 0x40;
      if (vk === 0x08) ch = 0;
      if (vk) guest.key(vk, e.down, ch, !!e.alt && !ch);
      else if (ch) guest.typeChar(ch);
      continue;
    }
    if (!v || Mouse.holding()) continue;   // a left-button drag is the touch path's
    var inView = e.x >= v.x && e.y >= v.y && e.x < v.x + v.w && e.y < v.y + v.h;
    if (e.type === 'move') {
      var last = ui.deskLast;
      ui.deskLast = { x: e.x, y: e.y };
      if (Mouse.pick(guest, cfg, v) === 'trackpad') {
        if (last) Mouse.moveBy(guest, cfg, v, e.x - last.x, e.y - last.y);
      } else if (inView) {
        var p = Mouse.toGuest(v, e.x, e.y);
        guest.pointerMove(p.x, p.y);
      }
    } else if (e.type === 'button' && (e.button === 2 || !e.down)) {
      if (e.down && !inView) continue;
      var q = Mouse.pick(guest, cfg, v) === 'trackpad' ? { x: guest.mouseX | 0, y: guest.mouseY | 0 } : Mouse.toGuest(v, e.x, e.y);
      if (e.down) guest.pointerDown(q.x, q.y, 2); else guest.pointerUp(q.x, q.y, 2);
    }
  }
}

// ---- pointer --------------------------------------------------------------
// ./_mouse.js: the web's touch rules (trackpad or direct, per program and
// per touch) and its drawn cursor. Hosts never hand onInput a 'press' (it is
// render-time feedback only), and a drag carries the zone it started on in
// `pressed`, not `hit` -- a finger that wobbled past the drag slop on the
// close box used to be dropped whole, which is why Notepad would not close
// on the iPad.
function mouseCfg(env) {
  return Mouse.cfgOf(guestExe && WineApps.app(guestExe), env.params);
}
function pointerEvent(env, ev, s) {
  s.scale = env.scale || 1;
  return Mouse.input(guest, mouseCfg(env), guest.view, ev, env.input || {}, s, padFinger(env));
}
// The fingers on the game for Mouse.observe (two-finger tap / wheel): every
// finger from env.touches() (or a test's `_fakeFingers`) that landed on the
// picture (anywhere off the controls when the whole screen is a trackpad),
// not on a pad control; where the black bars scroll (Mouse.edgeOn), those in
// them too, marked `bar`. null on a host with one finger. Reading env.touches
// every frame also keeps a second finger a finger, not a pinch.
function mouseFingers(env) {
  var v = guest && guest.view;
  if (!v || !padMulti(env)) return null;
  var all = env._fakeFingers !== undefined ? env._fakeFingers || [] : env.touches() || [];
  var band = padShown(env) ? ui.padBand : null, pad = !v.desktop && Mouse.pick(guest, mouseCfg(env), v) === 'trackpad';
  var edge = !pad && Mouse.edgeOn(guest, mouseCfg(env), v);
  return Pad.fingers(band, all, null).filter(function (f) {
    var on = f.x0 >= v.x && f.y0 >= v.y && f.x0 < v.x + v.w && f.y0 < v.y + v.h;
    f.bar = edge && !on;
    return !f.hit && (pad || edge || on);
  });
}
function observeMouse(env) {
  if (!guest || !guest.view) return;
  // One finger (no env.touches): nothing to watch, and no catalog lookup per frame.
  var list = mouseFingers(env);
  if (!list && !Mouse._state.two) return;
  Mouse.observe(guest, mouseCfg(env), guest.view, list, padFinger(env), env.scale || 1);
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
  if (a && a.emoji) { drawEmojiBox(ctx, a.emoji, x, y, size); return; }
  // No staged icon: a generic program window.
  var u = size / 32;
  ctx.setColor('#000000'); ctx.fillRect(x + 2 * u, y + 5 * u, 28 * u, 22 * u);
  ctx.setColor(HILITE); ctx.fillRect(x + 3 * u, y + 6 * u, 26 * u, 20 * u);
  ctx.setColor(NAVY); ctx.fillRect(x + 3 * u, y + 6 * u, 26 * u, 5 * u);
  ctx.setColor(FACE); ctx.fillRect(x + 24 * u, y + 7 * u, 4 * u, 3 * u);
}
// A program with no icon (yet, or ever): the web's fallback, its emoji in
// the .icon-img box -- #c0c0c0, a 2 px outset #dfdfdf border around the
// 32x32 content (so 36 across), the glyph at 22 px. (x, y, size) is where a
// real icon would go; the box grows 2/32 of it on every side, as the web's.
// Font and align must not leak into the caller's labels.
function drawEmojiBox(ctx, emoji, x, y, size) {
  var u = size / 32, b = Math.max(1, Math.round(2 * u));
  var bx = Math.round(x - 2 * u), by = Math.round(y - 2 * u), bs = Math.round(size + 4 * u);
  ctx.setColor(FACE); ctx.fillRect(bx, by, bs, bs);
  ctx.setColor('#DFDFDF'); ctx.fillRect(bx, by, bs, b); ctx.fillRect(bx, by, b, bs);
  ctx.setColor('#959595'); ctx.fillRect(bx, by + bs - b, bs, b); ctx.fillRect(bx + bs - b, by, b, bs);
  ctx.save();
  ctx.setFont(Math.max(8, Math.round(22 * u))); ctx.setColor('#000000');
  ctx.setTextAlign('center'); ctx.setTextBaseline('middle');
  ctx.fillText(emoji, x + size / 2, y + size / 2);
  ctx.restore();
}

function drawKeyboardGlyph(ctx, x, y, w, h, z) {
  ctx.setColor('#000000'); ctx.fillRect(x, y, w, h);
  ctx.setColor(HILITE); ctx.fillRect(x + z, y + z, w - 2 * z, h - 2 * z);
  ctx.setColor('#000000');
  for (var r = 0; r < 2; r++) for (var c = 0; c < 4; c++)
    ctx.fillRect(x + 2 * z + c * Math.floor((w - 3 * z) / 4), y + 2 * z + r * 3 * z, 2 * z, 2 * z);
  ctx.fillRect(x + 4 * z, y + h - 3 * z, w - 8 * z, z);
}

// The Start button's flag: the web's .win-flag, four 5 px squares 1 px
// apart in red, green, blue and yellow.
function drawWinLogo(ctx, x, y, u) {
  var c = ['#FF0000', '#00FF00', '#0000FF', '#FFFF00'];
  for (var i = 0; i < 4; i++) {
    ctx.setColor(c[i]);
    ctx.fillRect(x + (i & 1) * 6 * u, y + (i >> 1) * 6 * u, 5 * u, 5 * u);
  }
}

function fontPx(env, z, base) { return Math.max(FONT.small, Math.round(base * z)); }

// The web desktop's programs, in its order (a store build: only the ones it
// may offer, lib/_wine_licenses.js). One that cannot run here keeps its icon
// and says why when opened.
function desktopIcons(env) {
  return WineApps.list().map(function (a) { return a.id; });
}
// Start menu: catalog programs already fetched, then the staged ones.
var START_MIN = 8;
function startItems(env) {
  var out = [];
  WineApps.list().forEach(function (a) { if (WineApps.installed(env, a)) out.push({ key: a.id, id: 'wine_sm_' + a.id }); });
  var all = listExes(env);
  FEATURED.forEach(function (b) {
    for (var i = 0; i < all.length; i++) if (baseName(all[i]) === b) out.push({ key: all[i], id: 'wine_open_' + all[i] });
  });
  all.forEach(function (e) { if (FEATURED.indexOf(baseName(e)) < 0) out.push({ key: e, id: 'wine_open_' + e }); });
  // Little or nothing downloaded yet: the desktop's first programs fill the
  // menu up; a tap offers the download, as on their icons.
  WineApps.list().forEach(function (a) {
    if (out.length < START_MIN && !a.why && !WineApps.installed(env, a)) out.push({ key: a.id, id: 'wine_sm_' + a.id });
  });
  return out;
}

// The web desktop's icon grid (index.html #desktop-icons, .desktop-icon),
// in CSS px times u: 12 px padding, 80 px columns 8 apart (auto-fill), 84 px
// rows 4 apart, filled row by row in the catalog's order. A cell is the
// 32 px icon 2 px from its top (the fallback's grey box is 36), then 4 px,
// then its name. u is what a CSS px is on that screen: the guest zoom on the
// desktop layout (the web scales the grid with the guest screen: 2x on an
// iPad), the UI scale on a phone (the web's single-app desktop is CSS px at
// 1:1). Cells are 80 pt and up, so every icon is a big enough target.
// The phone web desktop scrolls when the icons do not fit; here the rows
// that fit are a page and a vertical swipe turns it (e-ink: page, don't
// scroll), with the web's scrollbar replaced by page dots.
function deskGrid(env, L, n) {
  var u = L.phone ? (env.scale || 1) : L.z, scr = env.screen || {};
  var pad = 12 * u, cw = 80 * u, ch = 84 * u, gx = 8 * u, gy = 4 * u;
  var left = pad + (scr.safeInsetLeft || 0), top = pad + (scr.safeInsetTop || 0);
  var cols = Math.max(1, Math.floor((env.w - left - pad - (scr.safeInsetRight || 0) + gx) / (cw + gx)));
  var rows = Math.max(1, Math.floor((L.tbY - top - pad + gy) / (ch + gy)));
  var dots = 0;
  if (cols * rows < n) { dots = 12 * u; rows = Math.max(1, Math.floor((L.tbY - top - pad - dots + gy) / (ch + gy))); }
  var pages = Math.max(1, Math.ceil(n / (cols * rows)));
  return { u: u, cw: cw, ch: ch, gx: gx, gy: gy, left: left, top: top, cols: cols, rows: rows, pages: pages, dots: dots };
}

// An icon's name: .icon-label is 11 px, line-height 1.1, at most 76 px wide
// with 3 px padding, word-wrap: break-word (a word too long for the line
// breaks between letters). Our UI font is wider than MS Sans Serif, which
// broke names the web keeps whole (Minesweeper, RollerCoaster): a word alone
// on its line may use the column's whole pitch (wideW) before it breaks.
// Overflow is visible on the web; here the third line is the last (two would
// cut real names, four would run into the next row) and ends with an
// ellipsis if there is more. Memoised per font size.
var labelMemo = {};
function iconLabel(ctx, text, maxW, wideW, fpx) {
  var key = fpx + '|' + maxW + '|' + wideW + '|' + text;
  if (labelMemo[key]) return labelMemo[key];
  var words = String(text).split(' '), lines = [], cur = '', MAXL = 3;
  function fits(t) { return ctx.measureText(t).width <= maxW; }
  for (var i = 0; i < words.length; i++) {
    var w = words[i], t = cur ? cur + ' ' + w : w;
    if (fits(t)) { cur = t; continue; }
    if (cur) lines.push(cur);
    while (ctx.measureText(w).width > wideW && w.length > 1) {
      var k = w.length - 1;
      while (k > 1 && ctx.measureText(w.slice(0, k)).width > wideW) k--;
      lines.push(w.slice(0, k)); w = w.slice(k);
    }
    cur = w;
  }
  if (cur) lines.push(cur);
  if (lines.length > MAXL) {
    var last = lines[MAXL - 1];
    while (last && ctx.measureText(last + '…').width > wideW) last = last.slice(0, -1);
    lines = lines.slice(0, MAXL - 1).concat([last + '…']);
  }
  var wmax = 0;
  for (i = 0; i < lines.length; i++) wmax = Math.max(wmax, ctx.measureText(lines[i]).width);
  return (labelMemo[key] = { lines: lines, w: wmax });
}

function drawDesktop(ctx, env, L) {
  ctx.setColor(TEAL);
  ctx.fillRect(0, 0, env.w, L.tbY);
  var list = desktopIcons(env), G = deskGrid(env, L, list.length), u = G.u;
  var per = G.cols * G.rows, page = Math.max(0, Math.min(G.pages - 1, ui.deskPage || 0));
  ui.deskPage = page; ui.deskPages = G.pages;
  // The web's 11 px, but never under FONT.small (e-ink legibility); a bigger
  // font gets a proportionally wider line, up to the column pitch.
  var fpx = fontPx(env, u, 11), lh = Math.round(fpx * 1.1);
  var wideW = Math.round(G.cw + G.gx - 2 * u), textW = Math.min(wideW, Math.round(70 * u * fpx / (11 * u)));
  var sh = Math.max(1, Math.round(u)), ip = Math.round(u), ip3 = Math.round(3 * u);
  ctx.setFont(fpx);
  ctx.setTextAlign('center');
  ctx.setImageSmoothing(false);
  for (var j = 0; j < per && page * per + j < list.length; j++) {
    var id = list[page * per + j];
    var x = Math.round(G.left + (j % G.cols) * (G.cw + G.gx)), y = Math.round(G.top + Math.floor(j / G.cols) * (G.ch + G.gy));
    var ix = Math.round(x + (G.cw - 32 * u) / 2), iy = Math.round(y + 2 * u), is = Math.round(32 * u);
    var img = deskIcon(env, id), boxed = !img;
    if (img) {
      var k = img.k, d = Math.round(img.width * u / k);
      ctx.drawImage(img, ix - Math.round(2 * u), iy - Math.round(2 * u), d, d);
    } else {
      // the grey box is 36 high: the name starts 4 px lower
      drawIconAt(ctx, env, id, ix, iy + Math.round(2 * u), is);
    }
    var L2 = iconLabel(ctx, label(id), textW, wideW, fpx);
    var ly = Math.round(iy + (boxed ? 36 : 32) * u + 4 * u), cx = x + G.cw / 2;
    var bw = Math.round(L2.w) + 2 * ip3, bh = L2.lines.length * lh + 2 * ip;
    if (ui.sel === id) {
      // .desktop-icon.selected .icon-label: navy, 1 px dotted white outline
      var bx = Math.round(cx - bw / 2);
      ctx.setColor(NAVY); ctx.fillRect(bx, ly, bw, bh);
      ctx.setColor(HILITE); ctx.setLineWidth(sh); ctx.setLineDash([sh, sh]);
      ctx.beginPath(); ctx.rect(bx - sh / 2, ly - sh / 2, bw + sh, bh + sh); ctx.stroke();
      ctx.setLineDash([]); ctx.setLineWidth(1);
    }
    for (var l = 0; l < L2.lines.length; l++) {
      var ty = ly + ip + l * lh + Math.round((lh - fpx) / 2);
      ctx.setColor('#000000'); ctx.fillText(L2.lines[l], cx + sh, ty + sh);   // text-shadow: 1px 1px 0 #000
      ctx.setColor(HILITE); ctx.fillText(L2.lines[l], cx, ty);
    }
    env.hitZone(x, y, Math.round(G.cw), Math.round(G.ch), 'wine_app_' + id);
  }
  ctx.setTextAlign('left');
  if (G.pages > 1) {
    var r = Math.max(2, Math.round(3 * u)), step = 4 * r, dy = Math.round(L.tbY - 6 * u - G.dots / 2);
    var dx = Math.round(env.w / 2 - (G.pages - 1) * step / 2);
    ctx.setAntialias(true);
    for (var p = 0; p < G.pages; p++) {
      ctx.setColor(HILITE); ctx.setAlpha(p === page ? 1 : 0.45);
      ctx.fillCircle(dx + p * step, dy, r);
    }
    ctx.setAlpha(1); ctx.setAntialias(false);
  }
}

function drawTaskbar(ctx, env, L, s) {
  var z = L.z, y = L.tbY, h = L.tbH, pad = 2 * z, side = L.tbSide;
  ctx.setColor(FACE); ctx.fillRect(0, y, env.w, h);
  ctx.setColor(HILITE); ctx.fillRect(0, y + z, env.w, z);
  var bh = h - L.tbFoot - 2 * pad - z, by = y + pad + z;
  var fpx = fontPx(env, z, 11);
  ctx.setFont(fpx);
  // Start
  ctx.measureText('Start');
  var sw = Math.round(54 * z * Math.max(1, fpx / (11 * z)));
  bevel(ctx, side, by, sw, bh, z, !!s.startOpen);
  drawWinLogo(ctx, side + 4 * z, by + (bh - 11 * z) / 2, z);
  ctx.setColor('#000000');
  ctx.fillText('Start', side + 19 * z, by + (bh - fpx) / 2);
  ctx.fillText('Start', side + 19 * z + 1, by + (bh - fpx) / 2);  // bold
  env.hitZone(0, by, side + sw, bh + L.tbFoot, 'wine_start');
  // Tray: clock, right-click, keyboard, fps
  var now = new Date();
  var clock = pad2(now.getHours()) + ':' + pad2(now.getMinutes());
  var cw = ctx.measureText(clock).width + 16 * z;
  var padBtn = !!guest;
  var trayW = cw + (padBtn ? 3 : 2) * bh + (s.showFps && guest ? 116 * z : 0);
  var tx = env.w - side - trayW;
  ctx.setColor(SHADOW); ctx.fillRect(tx, by, trayW, z); ctx.fillRect(tx, by, z, bh);
  ctx.setColor(HILITE); ctx.fillRect(tx, by + bh - z, trayW, z); ctx.fillRect(tx + trayW - z, by, z, bh);
  ctx.setColor('#000000');
  ctx.fillText(clock, env.w - side - cw + 8 * z, by + (bh - fpx) / 2);
  env.hitZone(env.w - side - cw, by, cw, bh, 'wine_clock');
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
  var fx = rx + bh;
  if (padBtn) {
    var shown = padShown(env);
    bevel(ctx, fx, by + z, bh - 2 * z, bh - 2 * z, z, shown);
    var gs = Math.round(bh * 0.45);
    Pad.glyph(ctx, fx + (bh - 2 * z - gs) / 2 + (shown ? z : 0), by + z + (bh - 2 * z - gs) / 2 + (shown ? z : 0), gs);
    env.hitZone(fx, by, bh, bh, 'wine_pad');
    fx += bh;
  }
  if (s.showFps && guest && guest.perf.fps != null) {
    ctx.setColor('#000000');
    ctx.fillText(guest.perf.fps + ' fps ' + guest.perf.avgMs + 'ms', fx + 4 * z, by + (bh - fpx) / 2);
  }
  // The running program
  if (guest && guestExe) {
    var bx = side + sw + 4 * z, bw = Math.min(160 * z, tx - bx - 4 * z);
    if (bw > 40 * z) {
      var main = guest.mainWindow();
      bevel(ctx, bx, by, bw, bh, z, !(main && main.minimized));
      drawIconAt(ctx, env, guestExe, bx + 4 * z, by + (bh - 16 * z) / 2, 16 * z);
      // the web's .task-btn.active: pressed in, its title bold
      ctx.setColor('#000000');
      var tt = windowTitle() || label(guestExe), on = !(main && main.minimized);
      ctx.fillText(tt, bx + 24 * z, by + (bh - fpx) / 2, bw - 28 * z);
      if (on) ctx.fillText(tt, bx + 24 * z + 1, by + (bh - fpx) / 2, bw - 28 * z);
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

// The way out of a full-screen game, which covers the taskbar's corner of
// the user's attention and has no title bar: the web's #page-fullscreen-exit
// chip (index.html), a 40 px translucent circle with a ✕ at the top right,
// 16 px below the safe area and 18 px in (8 px each in landscape), in the
// controls' colours, its touch target grown to 56 px (8 px around) because
// it is the only way out on a touch screen. The web ends the app on the
// spot; here the program is asked first (closeProgram), as from the
// taskbar, and ended if it has not gone in CLOSE_GRACE_MS.
// With the taskbar gone the keyboard and pad toggles ride along beside it,
// as the web's chip row does.
var CHIP_STEP = 48;
function chipBox(env, dx) {
  var u = env.scale || 1, scr = env.screen || {}, land = env.w > env.h, d = Math.round(40 * u);
  return { d: d, x: env.w - (scr.safeInsetRight || 0) - Math.round((land ? 8 : 18) * u) - d - dx,
    y: (scr.safeInsetTop || 0) + Math.round((land ? 8 : 16) * u) };
}
function overChips(env, p) {
  var b = chipBox(env, 2 * Math.round(CHIP_STEP * (env.scale || 1)));   // the leftmost
  return !!p && p.x >= b.x && p.y >= b.y && p.y < b.y + b.d;
}
function drawFullChips(ctx, env, finger, s) {
  var u = env.scale || 1, step = Math.round(CHIP_STEP * u);
  drawChip(ctx, env, finger, 0, 'wine_close', false);
  drawChip(ctx, env, finger, step, 'wine_kbd', !!s.kbd);
  drawChip(ctx, env, finger, 2 * step, 'wine_pad', padShown(env));
}
function drawChip(ctx, env, finger, dx, id, lit) {
  var u = env.scale || 1, slop = Math.round(4 * u);
  var box = chipBox(env, dx), d = box.d, x = box.x, y = box.y;
  var on = lit || !!(finger && finger.hit === id);
  ctx.setAntialias(true);
  ctx.setColor(on ? '#ffffff' : '#12141a'); ctx.setAlpha(0.28);
  ctx.fillCircle(x + d / 2, y + d / 2, d / 2);
  ctx.setColor('#dcdcd7'); ctx.setAlpha(0.16); ctx.setLineWidth(Math.max(1, Math.round(u)));
  ctx.drawCircle(x + d / 2, y + d / 2, d / 2 - 0.5);
  var a = Math.round(5 * u), cx = x + d / 2, cy = y + d / 2;
  if (id !== 'wine_close') {
    // Light glyphs in the ✕'s colour: a keyboard, or the pad's plus.
    ctx.setAntialias(false); ctx.setColor('#dcdcd7'); ctx.setAlpha(0.72);
    var gs = Math.round(18 * u), t = Math.max(2, Math.round(2 * u));
    if (id === 'wine_kbd') {
      var gh = Math.round(gs * 0.62), gx = Math.round(cx - gs / 2), gy = Math.round(cy - gh / 2);
      ctx.setLineWidth(t); ctx.strokeRect(gx, gy, gs, gh); ctx.setLineWidth(1);
      for (var r = 0; r < 2; r++) for (var c = 0; c < 4; c++)
        ctx.fillRect(gx + t + 1 + c * Math.floor((gs - 2 * t) / 4), gy + t + 1 + r * t * 1.5, t, t);
      ctx.fillRect(gx + gs / 4, gy + gh - 2 * t, gs / 2, t);
    } else {
      var k = Math.round(gs / 3), px = Math.round(cx - gs / 2), py = Math.round(cy - gs / 2);
      ctx.fillRect(px + k, py, k, gs); ctx.fillRect(px, py + k, gs, k);
    }
    ctx.setAlpha(1);
    env.hitZone(x - slop, y - slop, d + 2 * slop, d + 2 * slop, id);
    return;
  }
  ctx.setLineWidth(Math.max(2, Math.round(2 * u))); ctx.setLineCap('round');
  ctx.setColor('#000000'); ctx.setAlpha(0.4);
  ctx.drawLine(cx - a, cy - a + u, cx + a, cy + a + u); ctx.drawLine(cx + a, cy - a + u, cx - a, cy + a + u);
  ctx.setColor('#dcdcd7'); ctx.setAlpha(0.72);
  ctx.drawLine(cx - a, cy - a, cx + a, cy + a); ctx.drawLine(cx + a, cy - a, cx - a, cy + a);
  ctx.setLineCap('butt'); ctx.setLineWidth(1); ctx.setAlpha(1); ctx.setAntialias(false);
  env.hitZone(x - slop, y - slop, d + 2 * slop, d + 2 * slop, id);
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

// The web's #start-menu (index.html): 4 px in from the left, on the
// taskbar; 2 px outset border and 2 px padding; the banner 26 px wide, a
// #1084d0 -> #000080 gradient (solid navy on e-ink), its name in bold 18 px
// reading upwards from 10 px off the bottom; rows of 16 px icon (in an
// 18 px column) 8 px in and the name 10 px after it, 5 px above and below
// (26 px rows; 40 px and up on a phone, a finger's), a separator (1 px
// #808080 over 1 px white, 3 px margins) before Shut Down; a soft 2 px
// shadow. Ours lists the programs (the web's lists site links: Add a Game,
// Read Me, ...). Hover's navy row is the press highlight here.
function drawStartMenu(ctx, env, L) {
  var z = L.z, all = startItems(env);
  var rowH = Math.max(26 * z, L.phone ? 40 : 0), band = 26 * z, sepH = 8 * z, inner = 4 * z;
  var fpx = fontPx(env, z, 11), ico = 16 * z;
  ctx.setFont(fpx);
  var tw = ctx.measureText('Shut Down...').width;
  for (var i = 0; i < all.length; i++) tw = Math.max(tw, ctx.measureText(label(all[i].key)).width);
  var colW = Math.max(200 * z - band - 2 * inner, 36 * z + tw + 16 * z);
  var items = all.length + 1;
  var maxRows = Math.max(1, Math.floor((L.tbY - 8 * z - sepH - 2 * inner) / rowH));
  var cols = Math.ceil(items / maxRows), perCol = Math.ceil(items / cols);
  var w = 2 * inner + band + colW * cols;
  if (w > env.w - 4 * z) { colW = Math.floor((env.w - 4 * z - 2 * inner - band) / cols); w = 2 * inner + band + colW * cols; }
  var h = 2 * inner + 4 * z + perCol * rowH + (cols === 1 ? sepH : 0);
  // Never shorter than the banner's name; the slack goes above Shut Down.
  var bf = fontPx(env, z, 18);
  ctx.setFont(bf, 'bold');
  var slack = Math.max(0, Math.ceil(ctx.measureText('Berrry98').width) + 20 * z + 2 * inner - h);
  ctx.setFont(fpx);
  h += slack;
  var x = Math.max(0, Math.min(4 * z, env.w - w)), y = L.tbY - h;
  // box-shadow: 2px 2px 4px rgba(0,0,0,.3), as two soft bands
  ctx.setColor('#000000');
  ctx.setAlpha(0.15); ctx.fillRect(x + 2 * z, y + 2 * z, w + z, h + z);
  ctx.setAlpha(0.15); ctx.fillRect(x + 2 * z, y + 2 * z, w, h);
  ctx.setAlpha(1);
  bevel(ctx, x, y, w, h, z, false);
  var bx = x + inner, by = y + inner, bh = h - 2 * inner;
  if (isInk(env)) { ctx.setColor(NAVY); ctx.fillRect(bx, by, band, bh); }
  else {
    for (var g = 0; g < bh; g += z) {
      var t = g / Math.max(1, bh - 1);
      ctx.setColor('#' + [0x10 + (0 - 0x10) * t, 0x84 + (0 - 0x84) * t, 0xD0 + (0x80 - 0xD0) * t]
        .map(function (c) { return ('0' + Math.round(c).toString(16)).slice(-2); }).join(''));
      ctx.fillRect(bx, by + g, band, Math.min(z, bh - g));
    }
  }
  ctx.setColor(HILITE); ctx.setFont(bf, 'bold');
  ctx.fillTextRotated('Berrry98', bx + band / 2 - bf / 2, by + bh - 10 * z, -Math.PI / 2);
  ctx.setFont(fpx);
  for (var j = 0; j < items; j++) {
    var c = Math.floor(j / perCol), r = j % perCol;
    var isShut = j === all.length;
    var ix = bx + band + c * colW, iy = by + 2 * z + r * rowH + (isShut && cols === 1 ? sepH + slack : 0);
    var id = isShut ? 'wine_shutdown' : all[j].id;
    if (isShut && cols === 1) {
      ctx.setColor(SHADOW); ctx.fillRect(ix + 4 * z, iy - sepH + 3 * z, colW - 8 * z, z);
      ctx.setColor(HILITE); ctx.fillRect(ix + 4 * z, iy - sepH + 4 * z, colW - 8 * z, z);
    }
    var hl = pressing(env, ix, iy, colW, rowH);
    if (hl) { ctx.setColor(NAVY); ctx.fillRect(ix, iy, colW, rowH); }
    var gx = ix + 8 * z + z, gy = iy + (rowH - ico) / 2;
    if (isShut) {
      // the web's Shut Down glyph: a grey monitor with a blue screen
      ctx.setColor('#000000'); ctx.fillRect(gx, gy + z, 14 * z, 10 * z);
      ctx.setColor(FACE); ctx.fillRect(gx + z, gy + 2 * z, 12 * z, 8 * z);
      ctx.setColor('#1084D0'); ctx.fillRect(gx + 2 * z, gy + 3 * z, 10 * z, 6 * z);
      ctx.setColor(SHADOW); ctx.fillRect(gx + 5 * z, gy + 11 * z, 4 * z, 2 * z);
      ctx.setColor('#000000'); ctx.fillRect(gx + 3 * z, gy + 13 * z, 8 * z, 2 * z);
    } else {
      drawIconAt(ctx, env, all[j].key, gx, gy, ico);
    }
    ctx.setColor(hl ? HILITE : '#000000');
    ctx.fillText(isShut ? 'Shut Down...' : label(all[j].key), ix + 36 * z, iy + (rowH - fpx) / 2, colW - 40 * z);
    env.hitZone(ix, iy, colW, rowH, id);
  }
  return { x: x, y: y, w: w, h: h };
}

// A Win98 message box over the desktop: why a program cannot run, asking
// before a big download, the download's progress, or why it failed.
function creditText(a, lic) {
  return (a.partly ? 'Note: it ' + a.partly + '.\n' : '') + lic.credit + '\nLicences and source code: ' + WineApps.sourceUrl(a).replace(/^https?:\/\//, '');
}
function dialogContent(env, d) {
  var a = d.app, j = ui.job;
  if (d.kind === 'why') return { title: a.label, text: a.label + ' cannot run here: ' + a.why + '.', buttons: [['wine_dlg_cancel', 'OK']] };
  var lic = WineApps.license(a.id), src = env.openUrl ? [['wine_dlg_src', 'Source']] : [];
  if (d.kind === 'about') return { title: 'About ' + a.label, text: creditText(a, lic), buttons: src.concat([['wine_dlg_cancel', 'OK']]) };
  if (d.kind === 'confirm' && lic.credit) return { title: 'Download ' + a.label,
    text: a.label + ' needs ' + mb(d.bytes) + '. It is kept on this device and runs offline afterwards.\n' + creditText(a, lic),
    buttons: [['wine_dlg_go', 'Download']].concat(src, [['wine_dlg_cancel', 'Cancel']]) };
  if (d.kind === 'confirm') return { title: 'Download ' + a.label,
    text: a.label + ' needs ' + mb(d.bytes) + ' from berrry.app (site v' + WineApps.catalog.version + '). It is kept on this device and runs offline afterwards.' +
      (a.partly ? ' Note: it ' + a.partly + '.' : '') + '\n' + SOURCES_NOTE,
    buttons: [['wine_dlg_go', 'Download'], ['wine_dlg_cancel', 'Cancel']] };
  if (d.kind === 'download') return { title: 'Downloading ' + a.label,
    text: j ? (j.file || '...') + '\n' + mb(j.got) + ' of ' + mb(j.total) + '  (' + Math.min(j.i + 1, j.queue.length) + '/' + j.queue.length + ' files)' : '',
    bar: j && j.total ? j.got / j.total : 0, buttons: [['wine_dlg_cancel', 'Cancel']] };
  return { title: a.label, text: 'Could not download ' + a.label + ': ' + d.text,
    buttons: [['wine_dlg_go', 'Retry'], ['wine_dlg_cancel', 'Cancel']] };
}
function drawDialog(ctx, env, L) {
  var c = dialogContent(env, ui.dialog), z = L.z, fpx = fontPx(env, z, 11);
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

function drawGuest(ctx, env, L, v, surface) {
  var prof = guest.prof;
  if (prof) prof.mark(JsProf.PH.COMPOSE, 0);
  var frame = guest.compose();
  if (prof) { prof.mark(JsProf.PH.COMPOSE, 1); prof.mark(JsProf.PH.DRAW, 0); }
  drawFrame(ctx, env, v, surface, frame);
  if (prof) prof.mark(JsProf.PH.DRAW, 1);
}
function drawFrame(ctx, env, v, surface, frame) {
  // Nearest pixel, the web's default; a picture shrunk below 1:1 (a phone)
  // is filtered so text stays legible.
  ctx.setImageSmoothing(v.s < 1);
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
    // As a trackpad the whole screen around the picture is the pad (the
    // web's canvas covers it).
    if (surface) env.hitZone(surface.x, surface.y, surface.w, surface.h, 'wine_win');
    else env.hitZone(v.x, v.y, v.w, v.h, 'wine_win');
  }
}

// Remote actions due now (_test.later): run before the slice, so a release
// lands at least one slice after its press. Dropped with the program.
var later = [];
function runLater(env) {
  if (!later.length) return;
  var now = Date.now(), due = later.filter(function (l) { return l.at <= now; });
  later = later.filter(function (l) { return l.at > now; });
  for (var i = 0; i < due.length; i++) {
    try { due[i].fn(guest); } catch (e) { env.log('[wine] remote: ' + e); }
  }
}

function runGuest(env) {
  var ink = isInk(env);
  // VSYNC: leave room for compose + present inside a 30 Hz tick (iOS display
  // link); a 20 ms slice made the iPad skip every other tick (15 fps).
  // A sound that runs dry gets the guest 24 ms (param `slice` forces it) for
  // the next 5 s: Winamp decoding MP3 on the A142 left gaps in ~40% of 20 ms
  // blocks at 12 and 16 ms (it did not queue its next waveOut buffer in time)
  // and none from 20 ms up. Only then: 24 ms on every sound made every frame
  // 32 ms, and Moorhuhn's crosshair trailed the finger at 30 fps on an iPad
  // that keeps its sound fed at 12.
  var budget = 12, a = guest.audio;
  // Where drawing the frame is slow (the A142 scales SkiFree to 1084 px in
  // ~14-19 ms when warm) the slice gives way: SkiFree went from 26 to 35 fps
  // at 6 ms (30 at 10), its own pace unchanged. Fast hosts keep 12. Only
  // while frames change and nothing sounds: Pinball loading its table (no
  // frame yet, sound on) at 6-7 ms ran 18 kblocks/s instead of ~100 and
  // never showed the table.
  if (guest.drawEma > 10 && guest.moving && !(a && a.active())) budget = Math.max(6, Math.round(22 - guest.drawEma));
  // An emulated PC (bare metal under QEMU TCG / DOSBox-X) draws a frame in
  // 70-100 ms: a 6-12 ms slice there left the guest ~10% of the CPU (NFS II
  // SE: one PRESENT per 20 s). Past 40 ms the slice is twice the draw, so
  // the guest keeps 2/3; real phones (<= 20 ms) never get here.
  if (guest.drawEma > 40) budget = Math.min(250, Math.round(guest.drawEma * 2));
  if (a && a.playing()) {
    var forced = +(env.params && env.params.slice), starved = a.starvedTotal ? a.starvedTotal() : 0;
    if (starved > (guest.starvedSeen || 0)) guest.longSliceUntil = Date.now() + 5000;
    guest.starvedSeen = starved;
    if (forced) budget = forced;
    else if (Date.now() < (guest.longSliceUntil || 0)) budget = 24;
  }
  if (ink) budget = 250;
  var benchBlocks = 0;
  if (!guest.booted) {
    budget = (env.params && +env.params.bootMs) || 300;
    benchBlocks = (env.params && +env.params.benchBlocks) || 0;
    guest.booted = true;
  }
  var t0 = Date.now(), prof = guest.prof;
  if (prof) prof.mark(JsProf.PH.SLICE, 0);
  try {
    // On the first frame keep going through idle parks (timers, Sleep)
    // until the budget is used; afterwards a park ends the slice.
    do { guest.run(benchBlocks ? 50 : Math.max(1, budget - (Date.now() - t0))); }
    while ((benchBlocks ? guest.stats.blocks < benchBlocks : budget > 100 && Date.now() - t0 < budget) &&
           !guest.exited && !guest.fatal);
    if (benchBlocks) env.log('[wine] bench blocks=' + guest.stats.blocks + ' wall-ms=' + (Date.now() - t0) +
      ' guest-run-ms=' + guest.stats.ms + ' runs=' + guest.stats.runs);
  } catch (e) {
    guestErr = String(e && e.message || e);
    env.log('[wine] guest fault: ' + guestErr);
    guest.fatal = guestErr;
  }
  if (guest.audio) guest.audio.pump();
  if (prof) prof.mark(JsProf.PH.SLICE, 1);
  guest.sliceMs = Date.now() - t0;
  guest.perf.runMs += guest.sliceMs;
  if (regDirty && Date.now() - regDirty > 5000) saveRegistry(env);
}

// Frame accounting: fps is guest frames that changed per second (what the
// program actually drew), ms is our whole render (guest slice + present).
function account(env, t0) {
  var p = guest.perf, now = Date.now(), ms = now - t0;
  p.frames++; p.drawMs += ms; p.maxMs = Math.max(p.maxMs, ms);
  var ver = guest.picVersion;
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
    var as = guest.audio && guest.audio.active() ? guest.audio.stats() : null;
    if (as) {
      line += ' audio=' + as.out + ' voices=' + as.live + '/' + as.voices + ' lead-ms=' + as.leadMs +
        ' mix-ms/block=' + as.mixMsPerBlock + ' max=' + as.mixMaxMs + ' underruns=' + as.underruns + ' starved=' + as.starved +
        ' frames=' + as.frames + ' stale=' + as.stale + ' late=' + as.late + ' pump-gap-max=' + as.gapMaxMs +
        (as.writeErrors ? ' write-errors=' + as.writeErrors : '');
      guest.audio.resetStats();
    }
    p.audio = as;
    // The same numbers, short, for a device test to read (stats=1 puts them
    // in a 1x1 hit zone id: XCUITest sees zones as buttons by id; 128 chars).
    p.stat = 'wine_stat:fps=' + p.fps + ' ms=' + p.avgMs + (as ? ' audio=' + as.out + ' v=' + as.live + '/' + as.voices +
      ' lead=' + as.leadMs + ' mix=' + as.mixMsPerBlock + ' ur=' + as.underruns + ' sl=' + as.stale + ' fr=' + as.frames +
      // Since the program started: underruns / stale ring blocks / pump gaps
      // over 70 ms / refused writes / late ring rewrites.
      ' T=' + guest.audio.totals.underruns + '/' + guest.audio.totals.stale + '/' + guest.audio.totals.gaps70 + '/' + guest.audio.totals.writeErr + '/' + guest.audio.totals.late +
      ' wom=' + guest.audio.counts.womDone + ' ds=' + guest.audio.counts.plays : guest.audio ? ' audio=idle' : ' audio=off');
    var mc = guest.audio && guest.audio.midi && guest.audio.midi.counts;
    // MIDI: synth loaded, seconds of music the synth alone has added so far.
    if (mc) p.stat += ' mid=' + mc.loaded + '/' + (mc.audible / 44100).toFixed(1);
    // GPU stream (engine/wine/gps/): presents/s / draws per present / errors.
    var gst = env.wine && env.wine.gpsStats ? env.wine.gpsStats() : null;
    if (gst && gst.kicks) {
      var dpres = gst.presents - (p.gpsPres | 0), ddraw = gst.draws - (p.gpsDraws | 0);
      // Share of the span the GL thread ran records / guests sat in SYNC kicks.
      var gbusy = ((gst.busyMs || 0) - (p.gpsBusy || 0)) * 100 / span, gwait = ((gst.syncWaitMs || 0) - (p.gpsWait || 0)) * 100 / span;
      p.gpsPres = gst.presents; p.gpsDraws = gst.draws; p.gpsBusy = gst.busyMs || 0; p.gpsWait = gst.syncWaitMs || 0;
      // The three ops that took the most GL time this span: name count/ms.
      var gops = gst.ops || {}, prevOps = p.gpsOps || {}, top = [];
      for (var on in gops) {
        var pr = prevOps[on] || [0, 0];
        top.push([on, gops[on][0] - pr[0], gops[on][1] - pr[1]]);
      }
      p.gpsOps = gops;
      var gup = gops.UPLOAD ? gops.UPLOAD[0] - (prevOps.UPLOAD ? prevOps.UPLOAD[0] : 0) : 0;
      var gupKb = gup ? Math.round(((gst.uploadBytes || 0) - (p.gpsUpBytes || 0)) / gup / 1024) : 0;
      p.gpsUpBytes = gst.uploadBytes || 0;
      top.sort(function (a, b) { return b[2] - a[2]; });
      var gtop = top.slice(0, 3).map(function (t) { return t[0] + ' ' + t[1] + '/' + Math.round(t[2]) + 'ms'; }).join(', ');
      var gpsRate = (dpres * 1000 / span).toFixed(1), gpsDpp = dpres ? Math.round(ddraw / dpres) : 0;
      // Right after ms=: the zone id is cut at 128 chars, and the audio part runs long.
      p.stat = p.stat.replace(/^(wine_stat:fps=\S+ ms=\S+)/, '$1 gps=' + gpsRate + '/' + gpsDpp + '/e' + gst.errors);
      // The GL thread's side for a device test (its own zone, stats=1):
      // busy % / SYNC wait %, guest ms per slice, top GL ops count/ms.
      p.gpsZone = 'wine_gps:busy=' + Math.round(gbusy) + ' wait=' + Math.round(gwait) + ' run=' + (p.runMs / p.frames).toFixed(1) +
        ' ' + top.slice(0, 3).map(function (t) { return t[0] + '=' + t[1] + '/' + Math.round(t[2]); }).join(' ');
      line += ' gps presents/s=' + gpsRate + ' draws/present=' + gpsDpp + ' errors=' + gst.errors +
        ' timeouts=' + gst.timeouts + ' gl-busy=' + Math.round(gbusy) + '% sync-wait=' + Math.round(gwait) + '% syncs=' + gst.syncKicks + ' top: ' + gtop + ' kB/upload=' + gupKb +
        ' [' + gst.backend + ']' + (gst.error ? ' error: ' + gst.error : '');
      // Software GL on the stream (upstream 09a8gt-gl-gps.wat, gl_gps_stat):
      // frames drawn on the GPU / in the guest's rasterizer (a decline sends
      // a frame to software), and the last decline reason seen this span.
      var ge = guest.exports;
      if (ge && ge.gl_gps_stat && ge.gl_gps_active && ge.gl_gps_active()) {
        var gf = ge.gl_gps_stat(10) >>> 0, sf = ge.gl_gps_stat(11) >>> 0, why = '';
        for (var r = 1; r < 32; r++) if ((ge.gl_gps_stat(16 + r) >>> 0) > ((p.glWhy || [])[r] || 0)) why += (why ? ',' : '') + r;
        p.glWhy = []; for (r = 1; r < 32; r++) p.glWhy[r] = ge.gl_gps_stat(16 + r) >>> 0;
        var gfs = (gf - (p.glGpu | 0)) + '/' + (sf - (p.glSw | 0));
        line += ' gl frames gpu/sw=' + gfs + (why ? ' declines=' + why : '');
        p.gpsZone += ' gl=' + gfs + (why ? ' d=' + why : '');
        p.glGpu = gf; p.glSw = sf;
      }
    }
    if (guest && guest.importCounts) {
      var ic = guest.importCounts, top = Object.keys(ic).sort(function (x, y) { return ic[y] - ic[x]; }).slice(0, 12);
      line += ' imports/s:' + top.map(function (k) { return ' ' + k + '=' + Math.round(ic[k] * 1000 / span); }).join('');
      guest.importCounts = {};
    }
    if (env.params && env.params.stats) {
      env.log(line);
      // Also kept in data/wine/perf.log (the last 60 lines), for a device
      // run read back without a debugger.
      var old = (env.fs.read(DATA_DIR + '/perf.log') || '').split('\n').filter(Boolean).slice(-59);
      old.push(new Date().toISOString() + ' ' + (env.params.audio === '0' ? 'audio=0 ' : '') + line);
      env.fs.write(DATA_DIR + '/perf.log', old.join('\n') + '\n');
    }
    p.last = line;
    p.t0 = now; p.frames = 0; p.versions = 0; p.drawMs = 0; p.runMs = 0; p.maxMs = 0;
  }
}

module.exports = {
  name: 'app.wine',

  init(env) {
    initState(env, { exe: null });
    WineApps.configure(env);   // full or store catalog (lib/_wine_apps.js)
    if (!env.wine) return;
    if (env.params && env.params.stats) ui.showFps = true;
    if (!guest) ui.kbd = false;
    exeCache = null;
    var id = env.params && env.params.app;
    if (id && WineApps.app(id) && (!guest || guestExe !== id)) { openApp(env, id); return; }
    var exe = findExe(env, env.params && env.params.exe);
    if (exe && (!guest || guestExe !== exe)) launch(env, exe);
  },

  destroy(env) { stop(env); },

  // For dev/winetest@full, which drives this module with synthetic events,
  // and providers/wine (the vibe-data remote: exe/error, and later()
  // for a key or button released a while after the press).
  _test: { guest: function () { return guest; }, ui: ui, layout: layout, icon: icon, windowTitle: windowTitle,
    forgetIcon: function (id) { delete icons[id]; delete shadowedIcons[id]; iconGen++; },
    exe: function () { return guestExe; }, error: function () { return guestErr; },
    later: function (ms, fn) { later.push({ at: Date.now() + (ms | 0), fn: fn }); } },

  onInput(events, env) {
    if (!env.wine) return false;
    var s = ui;
    return eachInputEvent(env, events, function (env, ev) {
      var input = env.input || {};
      var hit = input.hit || input.held || '';   // held: a long press (taskbar menu, right click)
      var kind = ev.kind || input.kind;
      // A real keyboard (env.desktopInput) types into the program through
      // deskPump: the tap copy of the key is not the program's, nor Back.
      if (guest && !s.dialog && deskOn(env) && (kind === 'key' || hit.indexOf('kbd:') === 0)) return claimed();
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
        if (hit === 'wine_dlg_src') { WineApps.openSource(env, s.dialog.app); return claimed(); }
        if (hit === 'wine_dlg_go') { fetchApp(env, s.dialog.app); return claimed(); }
        return claimed();   // modal
      }
      // A long press on a store game's icon: its licence, credit and source.
      if (kind === 'hold' && hit.indexOf('wine_app_') === 0) {
        var held = WineApps.app(hit.slice('wine_app_'.length));
        if (held && WineApps.license(held.id).credit) { s.dialog = { kind: 'about', app: held }; return claimed(); }
      }
      if (kind === 'tap') {
        if (hit.indexOf('wine_app_') === 0) { iconTap(env, hit.slice('wine_app_'.length)); return claimed(); }
        if (hit.indexOf('wine_sm_') === 0) { openApp(env, hit.slice('wine_sm_'.length)); return claimed(); }
        if (hit.indexOf('wine_open_') === 0) { launch(env, hit.slice('wine_open_'.length)); return claimed(); }
        if (hit === 'wine_start') { s.startOpen = !s.startOpen; return claimed(); }
        if (hit === 'wine_shutdown') { s.startOpen = false; stop(env); env.state.exe = null; env.back(); return claimed(); }
        if (hit === 'wine_kbd') { s.kbd = !s.kbd; s.kbdSeen = false; if (!s.kbd && env.hideKeyboard) env.hideKeyboard(); return claimed(); }
        if (hit === 'wine_rclick') { s.rclick = !s.rclick; return claimed(); }
        if (hit === 'wine_pad') { if (guest) padToggle(env); return claimed(); }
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
        if (hit === 'wine_close') { s.startOpen = false; s.taskMenu = false; closeProgram(env); return claimed(); }
        if (hit === 'wine_tm_min' || hit === 'wine_tm_restore') {
          s.taskMenu = false;
          var mw = guest && guest.mainWindow();
          if (mw) guest.sysCommand(mw.hwnd, hit === 'wine_tm_min' ? 0xF020 : 0xF120);
          return claimed();
        }
        if ((s.startOpen || s.taskMenu) && hit !== 'wine_win') { s.startOpen = false; s.taskMenu = false; return claimed(); }
      }
      if (kind === 'hold' && hit === 'wine_task') { s.startOpen = false; s.taskMenu = true; return claimed(); }
      // More icons than a screen: a vertical swipe turns the desktop's page.
      if (kind === 'swipe' && !guest && (s.deskPages || 1) > 1 && !s.startOpen) {
        var dir = input.swipe && input.swipe.dir;
        if (dir === 'up' || dir === 'down') {
          s.deskPage = Math.max(0, Math.min(s.deskPages - 1, (s.deskPage || 0) + (dir === 'up' ? 1 : -1)));
          return claimed();
        }
      }
      if (!guest) return false;
      if ((s.startOpen || s.taskMenu) && kind === 'tap') { s.startOpen = false; s.taskMenu = false; return claimed(); }
      if (Pad.input(guest, padSpec() || Pad.DEFAULT, s.padBand, ev, input, padFinger(env), padMulti(env))) return claimed();
      observeMouse(env);
      if (pointerEvent(env, ev, s)) return claimed();
      var k = kind === 'key' || input.key || (hit.indexOf('kbd:') === 0) ? keyOf(input) : null;
      if (k && sendKey(k)) return claimed();
      return false;
    });
  },

  // Retained (uiTreeMode): the guest's slice runs here, and the screen is a
  // tree of layers -- our desktop, one layer per top-level guest window
  // (moving a window moves its layer; its pixels are redrawn only when the
  // guest changed them), the open menu, the cursor, the pad, the taskbar and
  // dialogs (wineTree below). render() then only finishes the frame.
  layout(env) {
    if (!treeOn(env)) { ui.frame = null; return null; }
    var F = step(env);
    ui.frame = F;
    return wineTree(env, F);
  },

  render(ctx, env) {
    if (!env.wine) {
      drawUnavailable(ctx, env, 'Wine', 'Windows programs need a host built with the wine guest (BERRRY_WINE=1).', 'Not in this build');
      return;
    }
    var F = ui.frame;
    ui.frame = null;
    if (F && treeOn(env)) { statZones(env); finish(env, F); return; }
    // The painted frame (no layer engine, or layers=0): everything into the
    // framebuffer, the guest's windows flattened by compose().
    F = step(env);
    var s = ui, L = F.L;
    paintUnder(ctx, env, F);
    if (guest) {
      guestView(env, F);
      if (F.full) { ctx.setColor('#000000'); ctx.fillRect(0, 0, env.w, env.h); }
      paper(ctx, false);
      if (F.edge) env.hitZone(F.area.x, F.area.y, F.area.w, F.area.h, 'wine_edge');
      drawGuest(ctx, env, L, F.v, F.trackpad ? F.area : null);
      // Between the phases of a frame the JS mixer is fed and guest
      // threads' imports are answered (lib/_wine.js service): the frame's
      // chrome and controls took 30-50 ms on the A142 (jsprof=1), and with
      // one pump / serve per slice that was the wait.
      if (guest.service) guest.service();
      paper(ctx, !!F.single);
      mark(F, JsProf.PH.CTRL, 0);
      // The controls float over the game, translucent, in its empty margins
      // where they fit (the web's touch-controls).
      F.band = padBand(ctx, env, F.area, padPicture(F.v));
      F.finger = padFinger(env);
      paintCursor(ctx, env, F);
      if (F.band) Pad.draw(ctx, env, padSpec() || Pad.DEFAULT, F.band);
      mark(F, JsProf.PH.CTRL, 1);
      statZones(env);
    }
    paintTop(ctx, env, F);
    if (!F.single && !F.full) drawTaskbar(ctx, env, L, s);
    if (s.dialog) drawDialog(ctx, env, L);
    finish(env, F);
  },
};

// ---- one frame, in phases ----------------------------------------------------
// The painted render is step, paintUnder, the guest picture, the controls,
// paintTop, taskbar, dialog, finish. layout() runs step and builds the same
// screen as layers (wineTree); render() then runs finish.
function treeOn(env) {
  return !!env.wine && !!env._ctx && uiTreeMode(env) && !(env.params && String(env.params.layers) === '0');
}
function mark(F, ph, leave) { if (F.prof) F.prof.mark(ph, leave); }
function paper(ctx, on) { if (ctx.setPaper) ctx.setPaper(on); }

// The guest's slice and everything that is not drawing.
function step(env) {
  var s = ui, L = layout(env);
  var F = { t0: Date.now(), L: L, prof: guest && guest.prof, top: 0, full: false, single: !!(L.phone && guest) };
  // The controls as last drawn: what the finger is on now.
  var band = guest && padShown(env) ? s.padBand : null;
  F.prevBand = band;
  if (guest) {
    if (guest.service) guest.service();
    runLater(env);
    mark(F, JsProf.PH.TICK, 0);
    // Keys the pad holds, repeats or lets go reach the guest before its slice.
    Pad.tick(guest, padSpec() || Pad.DEFAULT, band, band ? padFingers(env, band) : null);
    releaseTaps();
    observeMouse(env);
    Mouse.tick(guest, mouseCfg(env), guest.view, padFinger(env), env.scale || 1);
    deskPump(env);
    mark(F, JsProf.PH.TICK, 1);
    runGuest(env);
    mark(F, JsProf.PH.WIN, 0);
    // A new window opens above the controls when there is room.
    guest.placeWindows(L.phone ? 0 : 80, band ? Math.floor(band.top / L.z) : 0);
    // Closing the program (ExitProcess), or its last window going away
    // (destroyed, not minimised), brings the desktop back.
    if (guest.mainWindow()) guest.seenWindow = Date.now();
    var gone = guest.exited || (guest.seenWindow && Date.now() - guest.seenWindow > 1500);
    if (gone && !guest.fatal) endProgram(env);
    else if (s.closing && Date.now() - s.closing > CLOSE_GRACE_MS) {
      endProgram(env, label(guestExe) + ' did not close; ended it');
    }
    mark(F, JsProf.PH.WIN, 1);
  }
  F.single = !!(L.phone && guest);
  // env.showKeyboard is immediate-mode: the engine clears keyboardVisible
  // at the start of every frame (engine/runtime.c), so it is asked for on
  // each frame it should stay up, and simply not asked for to hide it.
  // The user can also put the keyboard away with the iPad's own key: a
  // docked keyboard that was up (inset > 0) and is gone turns the toggle
  // off, so the next tap brings it back instead of doing nothing.
  var kbInset = env.system && env.system.keyboardInset || 0;
  if (s.kbd && kbInset > 0) s.kbdSeen = true;
  else if (s.kbd && s.kbdSeen && !kbInset) s.kbd = s.kbdSeen = false;
  if (s.kbd && env.showKeyboard) env.showKeyboard('text');
  return F;
}

// Under the guest: the phone's Berrry header around a program, or our
// desktop (and a full-screen game's black). Windows keeps its own grays
// (3D faces, the teal desktop), not paper; the header stays paper.
function paintUnder(ctx, env, F) {
  var s = ui;
  paper(ctx, !!F.single);
  mark(F, JsProf.PH.CHROME, 0);
  if (F.single) {
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    F.top = s.headerTop = drawHeader(ctx, env, windowTitle() || label(guestExe), {
      actions: [{ label: s.kbd ? 'Kbd ✓' : 'Kbd', id: 'wine_kbd' },
        { label: s.rclick ? 'Right ✓' : 'Right', id: 'wine_rclick' },
        { label: padShown(env) ? 'Pad ✓' : 'Pad', id: 'wine_pad' }],
    });
  } else {
    drawDesktop(ctx, env, F.L);
  }
  mark(F, JsProf.PH.CHROME, 1);
}

// What part of the guest screen shows where (viewRect), once per frame.
function guestView(env, F) {
  var L = F.L;
  // While a finger holds the mouse the mapping stays put: a fitted view
  // (phone) refits around a window as it moves, so the window ran away
  // from a title-bar drag.
  var v = Mouse.holding() && guest.view ? guest.view : viewRect(env, L, F.top, ui.padBand);
  guest.view = v;
  F.v = v;
  F.full = !v.desktop && !F.single;
  F.area = { x: 0, y: F.top, w: env.w, h: (F.single || F.full ? env.h : L.tbY) - F.top };
  F.mcfg = mouseCfg(env);
  // As a trackpad the whole screen around the picture is the pad (the
  // web's canvas covers it).
  F.trackpad = !v.desktop && Mouse.pick(guest, F.mcfg, v) === 'trackpad';
  // Or the black bars scroll the map (a zone under the picture's).
  F.edge = !F.trackpad && Mouse.edgeOn(guest, F.mcfg, v);
}

function paintCursor(ctx, env, F) {
  if (hostSupports(env, 'touch') || (env.params && env.params.cursor === '1')) {
    Mouse.draw(ctx, env, guest, F.mcfg, F.v, !!F.band, !!(F.finger && F.finger.hit === 'wine_win'));
  }
}

// stats=1: the perf line as a 1 px zone a UI test reads (any layout).
function statZones(env) {
  if (!guest || !(env.params && env.params.stats)) return;
  if (guest.perf.stat) env.hitZone(0, 0, 1, 1, guest.perf.stat.slice(0, 127));
  if (guest.prof) env.hitZone(1, 0, 1, 1, ('wine_jsprof:' + guest.prof.summary() + ' st=' + (guest.stalls | 0)).slice(0, 127));
  if (guest.perf.gpsZone) env.hitZone(2, 0, 1, 1, guest.perf.gpsZone.slice(0, 127));
}

// Over the guest, under the taskbar: the full-screen chips, the phone's
// Restore button, a stopped program's reason, the boot note, the Start and
// task menus.
function paintTop(ctx, env, F) {
  var s = ui, L = F.L, single = F.single, full = F.full;
  if (guest) {
    if (full) drawFullChips(ctx, env, F.finger, s);
    var mw = guest.mainWindow();
    if (single && mw && mw.minimized) {
      // No taskbar on a phone: the minimised program waits behind a button.
      ctx.setFont(FONT.body); ctx.setColor('#000000');
      drawButton(ctx, env, 'Restore ' + (mw.title || label(guestExe)), PAD, F.top + PAD, env.w - PAD * 2, 72, 'wine_task');
    }
    if (guest.fatal) {
      ctx.setFont(FONT.small); ctx.setColor('#FFFFFF');
      ctx.fillText('Stopped: ' + guest.fatal, PAD, (single || full ? env.h : L.tbY) - FONT.small - GAP, env.w - PAD * 2);
    }
  }
  if (!single && !full) {
    if ((guestErr || s.note) && !guest) {
      ctx.setFont(FONT.small); ctx.setColor('#FFFFFF');
      ctx.fillText(guestErr ? 'Could not start: ' + guestErr : s.note, PAD, L.tbY - FONT.small - GAP, env.w - PAD * 2);
    }
    if (s.startOpen) drawStartMenu(ctx, env, L);
    if (s.taskMenu) drawTaskMenu(ctx, env, L, s);
  }
}
function topShown(F) {
  var s = ui;
  if (guest && (F.full || guest.fatal)) return true;
  var mw = guest && guest.mainWindow();
  if (F.single && mw && mw.minimized) return true;
  return !F.single && !F.full && (((guestErr || s.note) && !guest) || s.startOpen || s.taskMenu);
}

function finish(env, F) {
  var s = ui;
  s.padBand = guest ? F.band || null : null;
  if (guest) {
    mark(F, JsProf.PH.ACCT, 0);
    account(env, F.t0);
    mark(F, JsProf.PH.ACCT, 1);
    var drawMs = Date.now() - F.t0 - (guest.sliceMs || 0);
    guest.drawEma = guest.drawEma == null ? drawMs : guest.drawEma * 0.9 + drawMs * 0.1;
    // While the program draws, aim at a 16 ms frame, not 16 ms after one:
    // the timer counts from the end of render, and SkiFree's 32 ms renders
    // on the A142 came every 54 ms. Idle programs keep the plain 16.
    var fv = guest.picVersion, moving = fv !== guest.timedVersion;
    guest.timedVersion = fv;
    guest.moving = moving;
    if (!guest.fatal) env.timer(isInk(env) ? 1000 : moving ? Math.max(1, 16 - (Date.now() - F.t0)) : 16);
  } else if (s.job) {
    env.timer(isInk(env) ? 1000 : 250);      // download progress
  } else {
    env.timer(isInk(env) ? 60000 : 15000);   // the clock
  }
}

// ---- the retained screen ----------------------------------------------------
// One layer per top-level guest window, like wine-assembly's renderer keeps a
// back canvas per window: guest.layers() hands each visible window's picture
// with a counter `n` that moves only when its pixels did, and that counter
// (plus how the picture is cut and scaled) is the canvas's deps. A window
// drag changes the layer's x/y and nothing else; a busy window repaints its
// own layer, not the desktop or its neighbours. On INK a window being
// dragged by its caption stays where it was until the finger lifts (one
// e-ink refresh for the move); on VSYNC it follows the finger.
// z bands: our desktop 0 (its icon zones above it), the guest desktop 950,
// windows 1000 + 2 * order, unclaimed GPU frames 40000, the open menu
// 50000, cursor 60000, pad 61000, top chrome 62000, taskbar 63000, dialog
// 64000 (each canvas's captured zones sit just above it).
// The stdlib's env.ui tree builders (this file's own `ui` is the shell's state).
var T = null;
var WIN_CUT = { duration: 0, ease: 'linear', enterScale: 1, exitScale: 1 };
var iconGen = 0;
function cut(node) { return node.enter({ opacity: 1, scale: 1 }).exit({ duration: 0 }); }

// Guest rect -> screen rect through the view (floats), clamped to what the
// view shows; null when nothing of it shows.
function viewPart(v, x, y, w, h) {
  var b = v.src;
  var x0 = Math.max(x, b.x), y0 = Math.max(y, b.y), x1 = Math.min(x + w, b.x + b.w), y1 = Math.min(y + h, b.y + b.h);
  if (x1 <= x0 || y1 <= y0) return null;
  return { gx: x0, gy: y0, gw: x1 - x0, gh: y1 - y0,
    sx: v.x + (x0 - b.x) * v.s, sy: v.y + (y0 - b.y) * v.s, sw: (x1 - x0) * v.s, sh: (y1 - y0) * v.s };
}
// A canvas showing guest picture `pic` (whose top-left is guest (px, py))
// for the part of guest rect (x, y, w, h) the view shows.
function picNode(key, v, pic, px, py, x, y, w, h, z, hit) {
  var p = viewPart(v, x, y, w, h);
  if (!p || !pic) return null;
  var cx = Math.floor(p.sx), cy = Math.floor(p.sy);
  var cw = Math.max(1, Math.ceil(p.sx + p.sw) - cx), ch = Math.max(1, Math.ceil(p.sy + p.sh) - cy);
  var sx = p.gx - px, sy = p.gy - py, smooth = v.s < 1;
  return cut(T.canvas({ key: key, x: cx, y: cy, w: cw, h: ch, z: z, hit: hit || '', transition: WIN_CUT,
    deps: [pic.n, sx, sy, p.gw, p.gh, p.sx - cx, p.sy - cy, p.sw, p.sh, cw, ch],
    draw: function (c) {
      paper(c, false);
      c.setImageSmoothing(smooth);
      c.drawImage(pic, sx, sy, p.gw, p.gh, p.sx - cx, p.sy - cy, p.sw, p.sh);
    } }));
}

// The pixel under screen point (x, y) as the layers show it: for the pad's
// keys, which pick a dark or light face by what they sit on (lightAt reads
// the frame in the painted path; a layer has nothing under it to read).
function underPixel(F, x, y) {
  var v = F.v, Ls = F.layers;
  function at(pic, ox, oy, gx, gy) {
    if (!pic) return null;
    var px = gx - ox, py = gy - oy;
    if (px < 0 || py < 0 || px >= pic.width || py >= pic.height) return null;
    var o = (py * pic.width + px) * 4, d = pic.data;
    return d[o + 3] ? [d[o], d[o + 1], d[o + 2], 255] : null;
  }
  if (v && Ls && x >= v.x && y >= v.y && x < v.x + v.w && y < v.y + v.h) {
    var g = toGuest(v, x, y), p = null;
    if (Ls.menu) p = at(Ls.menu.pic, Ls.menu.x, Ls.menu.y, g.x, g.y);
    if (!p && Ls.screen) p = at(Ls.screen, 0, 0, g.x, g.y);
    for (var i = Ls.windows.length - 1; !p && i >= 0; i--) {
      var w = Ls.windows[i];
      if (g.x >= w.x && g.y >= w.y && g.x < w.x + w.w && g.y < w.y + w.h) p = at(w.pic, w.x, w.y, g.x, g.y);
    }
    if (!p && Ls.desk && !v.desktop) p = at(Ls.desk, 0, 0, g.x, g.y);
    if (p) return p;
  }
  if (F.full) return [0, 0, 0, 255];
  if (F.single) return [255, 255, 255, 255];
  return [0, 128, 128, 255];
}
// Which of the pad's keys sit on a light backdrop (Pad's lightAt points).
function padLight(F, band) {
  var bits = '';
  function lit(x, y) {
    var p = underPixel(F, Math.max(0, Math.round(x)), Math.max(0, Math.round(y)));
    bits += (p[0] * 0.3 + p[1] * 0.59 + p[2] * 0.11) > 160 ? '1' : '0';
  }
  (band.captions || []).forEach(function (c) { lit(c.x, c.y); });
  if (band.dpad && !band.dpad.joystick) {
    [[1, 0], [0, 1], [2, 1], [1, 2]].forEach(function (c) { lit(band.dpad.x + c[0] * band.k + 2, band.dpad.y + c[1] * band.k + 2); });
  }
  band.items.forEach(function (b) { lit(b.x + b.w / 2, b.y + 1); });
  return bits;
}

function wineTree(env, F) {
  T = env.ui || T;
  var s = ui, L = F.L, W = env.w, H = env.h, nodes = [];
  var minute = Math.floor(Date.now() / 60000);
  var title = guest ? windowTitle() || label(guestExe) : '';
  var mw = guest && guest.mainWindow(), minimized = !!(mw && mw.minimized);
  if (F.single) F.top = s.headerTop != null ? s.headerTop : uiHeaderHeight(env);
  if (guest) {
    guestView(env, F);
    var prof = F.prof;
    if (prof) prof.mark(JsProf.PH.COMPOSE, 0);
    F.layers = guest.layers({ desk: !F.v.desktop });
    if (prof) prof.mark(JsProf.PH.COMPOSE, 1);
    if (guest.service) guest.service();
    var mc = env._ctx;
    mc.save();
    F.band = padBand(mc, env, F.area, padPicture(F.v));
    mc.restore();
    F.finger = padFinger(env);
  }
  // Our desktop / the phone header / a full-screen game's black.
  var scr = env.screen || {};
  nodes.push(cut(T.canvas({ key: 'under', x: 0, y: 0, w: W, h: H, z: 0, origin: 'widget', zones: true, transition: WIN_CUT,
    deps: [W, H, L.tbY, L.tbH, L.z, env.scale || 1, F.single, F.full, F.top, title, s.kbd, s.rclick, padShown(env),
      s.sel, s.deskPage || 0, iconGen, desktopIcons(env).length, scr.safeInsetLeft || 0, scr.safeInsetTop || 0, scr.safeInsetRight || 0],
    draw: function (c) {
      paintUnder(c, env, F);
      if (F.full) { c.setColor('#000000'); c.fillRect(0, 0, W, H); }
    } })));
  if (guest) {
    var v = F.v, Ls = F.layers, drag = layersAnimate(env) ? null : guest.dragging();
    if (!v.desktop) {
      // The guest's own desktop behind a fitted view.
      if (F.edge) {
        nodes.push(cut(T.group({ key: 'edge_area', x: F.area.x, y: F.area.y, w: F.area.w, h: F.area.h, z: 940,
          hit: 'wine_edge', transition: WIN_CUT }, [])));
      }
      var bg = picNode('gdesk', v, Ls.desk, 0, 0, v.src.x, v.src.y, v.src.w, v.src.h, 950, F.trackpad ? '' : 'wine_win');
      if (bg) nodes.push(bg);
      if (F.trackpad) {
        nodes.push(cut(T.group({ key: 'pad_area', x: F.area.x, y: F.area.y, w: F.area.w, h: F.area.h, z: 960,
          hit: 'wine_win', transition: WIN_CUT }, [])));
      }
    }
    for (var i = 0; i < Ls.windows.length; i++) {
      var w = Ls.windows[i], wx = w.x, wy = w.y;
      // INK: the dragged window stays put until the finger lifts.
      if (drag && drag.hwnd === w.hwnd) { wx = drag.x0; wy = drag.y0; }
      var n = picNode('win:' + (w.hwnd >>> 0).toString(16), v, w.pic, wx, wy, wx, wy, w.w, w.h, 1000 + 2 * i, v.desktop ? 'wine_win' : '');
      if (n) nodes.push(n);
    }
    if (Ls.screen) {
      var sn = picNode('gscreen', v, Ls.screen, 0, 0, v.src.x, v.src.y, v.src.w, v.src.h, 40000, '');
      if (sn) nodes.push(sn);
    }
    if (Ls.menu) {
      var m = Ls.menu, mn = picNode('menu', v, m.pic, m.x, m.y, m.x, m.y, m.w, m.h, 50000, v.desktop ? 'wine_win' : '');
      if (mn) nodes.push(mn);
    }
    var sp = (hostSupports(env, 'touch') || (env.params && env.params.cursor === '1')) ?
      Mouse.spot(guest, F.mcfg, v, !!F.band, !!(F.finger && F.finger.hit === 'wine_win')) : null;
    if (sp) {
      var img = sp.cur.image, R = Math.ceil(sp.u * Math.max(48, img ? Math.max(img.width, img.height) + 4 : 0));
      var kx = Math.floor(sp.x) - R, ky = Math.floor(sp.y) - R;
      var ckey = img ? 'i' + (guest.cursorHandle >>> 0) : sp.cur.shape;
      nodes.push(cut(T.canvas({ key: 'cursor', x: kx, y: ky, w: 2 * R, h: 2 * R, z: 60000, transition: WIN_CUT,
        deps: [ckey, sp.u, sp.x - Math.floor(sp.x), sp.y - Math.floor(sp.y), R],
        draw: function (c) { paper(c, !!F.single); Mouse.drawAt(c, sp.cur, sp.x - kx, sp.y - ky, sp.u); } })));
    }
    if (F.band) {
      var band = F.band, spec = padSpec() || Pad.DEFAULT;
      nodes.push(cut(T.canvas({ key: 'pad', x: 0, y: 0, w: W, h: H, z: 61000, origin: 'widget', zones: true, transition: WIN_CUT,
        deps: [guestExe || '', JSON.stringify(band), JSON.stringify(Pad._state.f), padLight(F, band)],
        draw: function (c) {
          paper(c, !!F.single);
          var read = c.getImageData;
          // lightAt asks what is under a key: the layers below, not this one.
          try { c.getImageData = function (x, y) { return { data: underPixel(F, x, y) }; }; } catch (e) { /* read-only ctx */ }
          try { Pad.draw(c, env, spec, band); } finally { try { c.getImageData = read; } catch (e2) { /* ignore */ } }
        } })));
    }
  }
  if (topShown(F)) {
    nodes.push(cut(T.canvas({ key: 'top', x: 0, y: 0, w: W, h: H, z: 62000, origin: 'widget', zones: true, transition: WIN_CUT,
      deps: [W, H, L.tbY, L.z, F.single, F.full, F.top, minimized, title, guest ? guest.fatal || '' : '', guestErr || '', s.note || '',
        !!guest, s.startOpen, s.taskMenu, s.kbd, padShown(env), F.finger ? F.finger.hit || '' : '', startItems(env).length, iconGen,
        JSON.stringify(s.taskRect || null), mw ? mw.hwnd : 0],
      draw: function (c) { paper(c, !!F.single); paintTop(c, env, F); } })));
  }
  if (!F.single && !F.full) {
    nodes.push(cut(T.canvas({ key: 'taskbar', x: 0, y: L.tbY, w: W, h: L.tbH, z: 63000, origin: 'widget', zones: true, transition: WIN_CUT,
      deps: [W, L.tbY, L.tbH, L.z, s.startOpen, s.kbd, s.rclick, guestExe || '', padShown(env), s.showFps,
        guest ? guest.perf.fps : null, guest ? guest.perf.avgMs : null, minute, title, minimized, iconGen],
      draw: function (c) { paper(c, false); drawTaskbar(c, env, L, s); } })));
  }
  if (s.dialog) {
    nodes.push(cut(T.canvas({ key: 'dialog', x: 0, y: 0, w: W, h: H, z: 64000, origin: 'widget', zones: true, transition: WIN_CUT,
      deps: [W, H, L.tbY, L.z, JSON.stringify(dialogContent(env, s.dialog))],
      draw: function (c) { paper(c, !!F.single); drawDialog(c, env, L); } })));
  }
  return T.zstack({ key: 'wine' }, nodes);
}

// Guest thread 0 may run on its own pthread (env.wine.threads): JS holds its
// instance lock from the first export call of a render or input batch, so
// hand it back when we are done rather than at the next guest slice.
['onInput', 'render'].forEach(function (k) {
  var f = module.exports[k], ph = k === 'render' ? JsProf.PH.RENDER : JsProf.PH.INPUT;
  module.exports[k] = function (a, b) {
    var prof = guest && guest.prof;
    if (prof) prof.mark(ph, 0);
    if (k === 'render' && guest) jsStall(b);
    try { return f.call(this, a, b); } finally {
      if (prof) prof.mark(JsProf.PH.REL, 0);
      if (guest && guest.release) guest.release();
      if (prof) { prof.mark(JsProf.PH.REL, 1); prof.mark(ph, 1); }
    }
  };
});

// jsstall=MS/EVERY_S (a test): every EVERY_S seconds a render first spins
// the JS thread for MS ms, as a long GC or a slow frame would. With the
// native mixer the sound must not underrun through it.
function jsStall(env) {
  var p = env && env.params && env.params.jsstall;
  if (!p || !guest) return;
  var m = /^(\d+)\/(\d+(?:\.\d+)?)$/.exec(String(p));
  if (!m) return;
  var now = Date.now();
  if (!guest.stallAt) guest.stallAt = now + (+m[2]) * 1000;
  if (now < guest.stallAt) return;
  guest.stallAt = now + (+m[2]) * 1000;
  guest.stalls = (guest.stalls || 0) + 1;
  var end = now + (+m[1]);
  while (Date.now() < end) { /* busy */ }
}
