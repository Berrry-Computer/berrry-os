// wine provider — remote control of the running wine program (vibe-data).
//
// A Mac-side agent sees what the guest shows and types / clicks into it,
// instead of asking a human:
//   vibe-data wine status
//   vibe-data wine key --key Down            (tap: down, released 100 ms later)
//   vibe-data wine key --key Enter --action down | up
//   vibe-data wine key --text "hello"        (each char as a tapped key)
//   vibe-data wine mouse --x 320 --y 240 --action click
//   vibe-data wine mouse --dx 40 --dy 0      (relative move)
//   vibe-data wine shot [--area view|screen|window] [--path wine/shots/x.png] [--format png|ppm]
//   vibe-data --host ip wine shot --inline --pull /tmp/shots   (bytes in the reply)
//   vibe-data wine open --app quake3_demo [--stats 1]
// (scripts/vibe-data --ios runs the same over afcclient on the iPad, --host
// over the network bridge, engine/bridge_net.c.)
//
// It drives the wine app's own module (apps/tools/wine@full, the same
// instance the screen runs: require() shares the module cache) through the
// paths dev/winetest@full uses: guest.key / typeChar / pointerDown / Move /
// Up. A key or button held for a while is released from the app's render
// (_test.later), so it only lets go while the wine screen is drawing.
// Coordinates are guest pixels (the Windows screen, guest.frame size).
// Every method answers {running:false} when no program runs.

var app = require('../../../apps/tools/wine@full/index.js');

function T() { return app && app._test; }
function guest() { var t = T(); return t ? t.guest() : null; }

function none(env) {
  var t = T();
  return { running: false, wine: !!env.wine, error: t && t.error ? t.error() : null,
    note: t && t.ui ? t.ui.note || null : null };
}

var VK = {
  Enter: 0x0D, Return: 0x0D, Backspace: 0x08, Tab: 0x09, Space: 0x20, ' ': 0x20,
  Escape: 0x1B, Esc: 0x1B, Shift: 0x10, Control: 0x11, Ctrl: 0x11, Alt: 0x12, Pause: 0x13,
  ArrowLeft: 0x25, ArrowUp: 0x26, ArrowRight: 0x27, ArrowDown: 0x28,
  Left: 0x25, Up: 0x26, Right: 0x27, Down: 0x28, Delete: 0x2E, Insert: 0x2D,
  Home: 0x24, End: 0x23, PageUp: 0x21, PageDown: 0x22,
  '`': 0xC0, '~': 0xC0, '-': 0xBD, '=': 0xBB, '[': 0xDB, ']': 0xDD, ';': 0xBA, "'": 0xDE,
  ',': 0xBC, '.': 0xBE, '/': 0xBF, '\\': 0xDC,
};
for (var f = 1; f <= 12; f++) VK['F' + f] = 0x6F + f;

// name / number -> {vk, ch}: ch is the WM_CHAR a typed key also sends.
function resolveKey(k) {
  if (typeof k === 'number') return { vk: k & 0xff, ch: 0 };
  k = String(k);
  if (/^0x[0-9a-f]+$/i.test(k)) return { vk: parseInt(k, 16) & 0xff, ch: 0 };
  var lower = k.toLowerCase(), named = null;
  for (var n in VK) if (n.toLowerCase() === lower) { named = VK[n]; break; }
  if (k.length === 1) {
    var c = k.toUpperCase();
    var vk = /[A-Z0-9]/.test(c) ? c.charCodeAt(0) : named;
    return vk ? { vk: vk, ch: k.charCodeAt(0) } : { vk: 0, ch: k.charCodeAt(0) };
  }
  if (named == null) return null;
  // Enter, Tab and Space also type a character (as the app's sendKey does).
  return { vk: named, ch: named === 0x0D || named === 0x09 || named === 0x20 ? named : 0 };
}

function windows(g) {
  var out = [], main = g.mainWindow();
  for (var k in g.windows) {
    var w = g.windows[k];
    if (w.child) continue;
    out.push({ hwnd: w.hwnd >>> 0, title: w.title || '', x: w.x, y: w.y, w: w.w, h: w.h,
      visible: !!w.visible, minimized: !!w.minimized, main: w === main });
  }
  return out;
}

function status(env) {
  var g = guest(), t = T();
  if (!g) return none(env);
  var p = g.perf || {}, f = g.frame, v = g.view;
  return {
    running: true,
    id: t.exe(),
    alive: !g.exited && !g.fatal,
    exited: !!g.exited, exitCode: g.exitCode == null ? null : g.exitCode,
    fatal: g.fatal || null,
    error: t.error(),
    title: t.windowTitle(),
    windows: windows(g),
    screen: f ? { w: f.width, h: f.height } : null,
    // The part of the guest screen the app shows (guest coords).
    view: v ? { x: v.src.x, y: v.src.y, w: v.src.w, h: v.src.h, desktop: !!v.desktop } : null,
    mouse: { x: g.mouseX | 0, y: g.mouseY | 0, buttons: g.mouseButtons | 0 },
    fps: p.fps == null ? null : p.fps,
    frameMs: p.avgMs == null ? null : p.avgMs,
    stat: p.stat || null,      // wine_stat:fps= ms= gps=presents/draws/eN audio=...
    gps: p.gpsZone || null,    // wine_gps:busy= wait= ... gl=gpu/sw
    perf: p.last || null,      // the full [wine] perf line (every 2 s)
    gpsStats: env.wine && env.wine.gpsStats ? env.wine.gpsStats() : null,
  };
}

function later(ms, fn) { T().later(ms, fn); }

// key: {key|vk, action: tap|down|up, holdMs (tap, default 100), alt} or {text}
function key(env, a) {
  var g = guest();
  if (!g) return none(env);
  var hold = a.holdMs == null ? 100 : +a.holdMs, alt = !!a.alt, sent = [];
  if (a.text != null) {
    // Each character a tapped key, one after another (gap = holdMs * 2).
    var text = String(a.text), at = 0;
    for (var i = 0; i < text.length; i++) {
      var c = text.charAt(i), r = c === '\n' ? resolveKey('Enter') : resolveKey(c);
      if (!r) continue;
      (function (r, at) {
        var press = function (g) {
          if (r.vk) { g.key(r.vk, true, r.ch, false); later(hold, function (g2) { if (g2) g2.key(r.vk, false, 0, false); }); }
          else g.typeChar(r.ch);
        };
        if (at === 0) press(g); else later(at, function (g2) { if (g2) press(g2); });
      })(r, at);
      sent.push(c);
      at += hold * 2;
    }
    return { running: true, typed: sent.join(''), ms: at };
  }
  var name = a.vk != null ? a.vk : a.key;
  var k = name == null ? null : resolveKey(name);
  if (!k || !k.vk) return Promise.reject('unknown key: ' + name);
  var action = a.action || 'tap';
  if (action === 'down') g.key(k.vk, true, k.ch, alt);
  else if (action === 'up') g.key(k.vk, false, 0, alt);
  else if (action === 'tap') {
    g.key(k.vk, true, k.ch, alt);
    if (hold > 0) later(hold, function (g2) { if (g2) g2.key(k.vk, false, 0, alt); });
    else g.key(k.vk, false, 0, alt);
  } else return Promise.reject('action: tap|down|up');
  return { running: true, vk: k.vk, action: action, holdMs: action === 'tap' ? hold : null };
}

// mouse: {x, y} absolute or {dx, dy} relative (guest px), action
// move|click|down|up|wheel, button left|right (1|2), holdMs (click, 60),
// delta (wheel: >0 down).
function mouse(env, a) {
  var g = guest();
  if (!g) return none(env);
  var x = g.mouseX | 0, y = g.mouseY | 0;
  if (a.x != null) x = +a.x | 0;
  if (a.y != null) y = +a.y | 0;
  if (a.dx != null) x += +a.dx | 0;
  if (a.dy != null) y += +a.dy | 0;
  var b = a.button === 'right' || +a.button === 2 ? 2 : 1, action = a.action || 'move';
  var hold = a.holdMs == null ? 60 : +a.holdMs;
  if (action === 'move') g.pointerMove(x, y);
  else if (action === 'down') { g.pointerMove(x, y); g.pointerDown(x, y, b); }
  else if (action === 'up') g.pointerUp(x, y, b);
  else if (action === 'click') {
    g.pointerMove(x, y);
    g.pointerDown(x, y, b);
    if (hold > 0) later(hold, function (g2) { if (g2) g2.pointerUp(x, y, b); });
    else g.pointerUp(x, y, b);
  } else if (action === 'wheel') g.wheel(x, y, +a.delta || 1);
  else return Promise.reject('action: move|click|down|up|wheel');
  return { running: true, action: action, x: x, y: y, button: b };
}

// ---- shot ---------------------------------------------------------------
var CRC = null;
function crc32(buf, start, end, crc) {
  if (!CRC) {
    CRC = new Int32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      CRC[n] = c;
    }
  }
  crc = ~crc;
  for (var i = start; i < end; i++) crc = CRC[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return ~crc >>> 0;
}

// RGB rows -> PNG with stored (uncompressed) deflate: no zlib here, and a
// 640x480 shot is under 1 MB.
function encodePng(rgb, w, h) {
  var raw = new Uint8Array((w * 3 + 1) * h);
  for (var y = 0; y < h; y++) raw.set(rgb.subarray(y * w * 3, (y + 1) * w * 3), y * (w * 3 + 1) + 1);
  var blocks = Math.ceil(raw.length / 65535) || 1;
  var zlen = 2 + raw.length + blocks * 5 + 4;
  var out = new Uint8Array(8 + 25 + 12 + zlen + 12), o = 0;
  function u32(v) { out[o++] = v >>> 24; out[o++] = v >>> 16 & 255; out[o++] = v >>> 8 & 255; out[o++] = v & 255; }
  function chunk(type, len, fill) {
    u32(len);
    var s = o;
    for (var i = 0; i < 4; i++) out[o++] = type.charCodeAt(i);
    fill();
    u32(crc32(out, s, o, 0));
  }
  [137, 80, 78, 71, 13, 10, 26, 10].forEach(function (b) { out[o++] = b; });
  chunk('IHDR', 13, function () { u32(w); u32(h); out[o++] = 8; out[o++] = 2; out[o++] = 0; out[o++] = 0; out[o++] = 0; });
  chunk('IDAT', zlen, function () {
    out[o++] = 0x78; out[o++] = 0x01;
    var a1 = 1, a2 = 0;
    for (var p = 0; p < raw.length || p === 0; p += 65535) {
      var n = Math.min(65535, raw.length - p), last = p + n >= raw.length;
      out[o++] = last ? 1 : 0; out[o++] = n & 255; out[o++] = n >>> 8; out[o++] = ~n & 255; out[o++] = (~n >>> 8) & 255;
      out.set(raw.subarray(p, p + n), o); o += n;
      for (var i = p; i < p + n; i++) { a1 = (a1 + raw[i]) % 65521; a2 = (a2 + a1) % 65521; }
      if (last) break;
    }
    u32(((a2 << 16) | a1) >>> 0);
  });
  chunk('IEND', 0, function () {});
  return out;
}

// shot: {area: view (default: what the app shows) | screen | window (the
// main window), path (data-relative, default wine/shots/shot.<format>),
// format png|ppm} -> {path, w, h, area, rect}
function shot(env, a) {
  var g = guest();
  if (!g) return none(env);
  var f = g.frame || g.compose();
  if (!f || !f.data) return Promise.reject('no frame yet');
  var W = f.width, H = f.height, area = a.area || 'view', r = { x: 0, y: 0, w: W, h: H };
  if (area === 'view' && g.view && !g.view.desktop) r = { x: g.view.src.x, y: g.view.src.y, w: g.view.src.w, h: g.view.src.h };
  else if (area === 'window') {
    var m = g.mainWindow();
    if (m) r = { x: m.x, y: m.y, w: m.w, h: m.h };
  } else if (area !== 'view' && area !== 'screen') return Promise.reject('area: view|screen|window');
  var x0 = Math.max(0, r.x | 0), y0 = Math.max(0, r.y | 0);
  var x1 = Math.min(W, (r.x + r.w) | 0), y1 = Math.min(H, (r.y + r.h) | 0);
  var w = Math.max(1, x1 - x0), h = Math.max(1, y1 - y0), d = f.data;
  var rgb = new Uint8Array(w * h * 3), q = 0;
  for (var y = y0; y < y0 + h; y++) for (var x = x0; x < x0 + w; x++) {
    var i = (y * W + x) * 4;
    rgb[q++] = d[i]; rgb[q++] = d[i + 1]; rgb[q++] = d[i + 2];
  }
  var format = a.format === 'ppm' ? 'ppm' : 'png';
  var path = a.path || 'wine/shots/shot.' + format, bytes;
  if (format === 'ppm') {
    var head = 'P6\n' + w + ' ' + h + '\n255\n';
    bytes = new Uint8Array(head.length + rgb.length);
    for (var c = 0; c < head.length; c++) bytes[c] = head.charCodeAt(c);
    bytes.set(rgb, head.length);
  } else bytes = encodePng(rgb, w, h);
  var out = { running: true, path: path, w: w, h: h, area: area, rect: { x: x0, y: y0, w: w, h: h },
    frameVersion: f.version == null ? null : f.version, bytes: bytes.length };
  // inline: the bytes ride in the reply (claude_bridge sends a Uint8Array as
  // {$bytes: base64}), one round trip over vibe-data --host; nothing is
  // written unless a path was named too.
  if (a.inline) {
    out.data = bytes;
    out.name = path.replace(/^.*\//, '');
    if (!a.path) { delete out.path; return out; }
  }
  if (!env.fs.writeBytes(path, bytes)) return Promise.reject('write failed: ' + path);
  return out;
}

// open: {app: catalog id | exe: staged .exe, plus app params (stats, ...)}
// -> pushes app.wine@full with them, as a berrry://app.wine@full?app= link.
function open(env, a) {
  var params = {};
  for (var k in a) if (a[k] != null && a[k] !== true) params[k] = String(a[k]);
  if (!params.app && !params.exe) return Promise.reject('open: --app <catalog id> or --exe <file>');
  // A running program's screen is the one replaced, not covered: each open
  // used to push, so a sweep kept every earlier guest alive underneath and
  // the 8th open was refused (stack full) with the old program still on top.
  // Pop and push queue in order (lib/_runtime.js navRequest).
  if (guest()) env.back();
  env.navigate('app.wine@full()', params);
  return { opening: params };
}

// prof: what guest threads waited on since the last prof (engine/wine/
// wine_threads.c status(true)): rpcTop "import calls/total ms/max ms" for
// the 8 imports waited on longest, guest run ms, the RPC count.
function prof(env) {
  var th = env.wine && env.wine.threads;
  if (!guest() || !th || !th.status) return none(env);
  var s = th.status(true);
  return { running: true, t0: s.t0, mode: s.mode, runMs: s.runMs, rpcs: s.rpcs, rpcTop: s.rpcTop, prof: s.prof || null };
}

module.exports = { status: status, key: key, mouse: mouse, shot: shot, open: open, prof: prof };
