// berrry-wine host core: runs wine-assembly (the Windows 98 emulator written
// in WAT, github.com/vgrichina/berrry-wine) on any engine that can hand us a
// wasm instance. On Berrry the instance is the wasm2c build linked into the
// engine (env.wine, engine/wine/); under Node, tools/wine/node-host.js
// passes a V8 WebAssembly instance. Same file in both, so the V8 run is the
// reference for the native one. See docs/berrry-wine.md.
//
// This is a deliberately small host: wine-assembly's own browser/CLI host is
// ~20k lines of JS (renderer, audio, threads, VFS, DLL graph). Everything the
// emulator itself does (x86, Win32, GDI rasterising, window chrome) is in the
// wasm; what we provide is window bookkeeping, surface composition, input,
// clock, a read-only file view and inert stubs for the rest. A stub that is
// reached logs its name once, so the next thing to implement is visible.
//
//   var Wine = require('_wine');
//   var w = Wine.create({ instantiate, readFile, log, screenW, screenH });
//   w.loadExe(bytes, 'SKI32.EXE');
//   w.run(budgetMs);           // one slice of guest time
//   w.compose()                // -> {width, height, data(RGBA), version}
//   w.mouse(x, y, buttons) / w.key(vk, down, ch)

'use strict';

var SCREEN_W = 640, SCREEN_H = 480;
var DESKTOP = [0x00, 0x80, 0x80];   // Win98 teal
var ORDINALS = require('_wine_ordinals');
var Registry = require('_wine_registry');
var COMPAT = require('_wine_compat');
var Glide = require('_wine_glide');
var WineAudio = require('_wine_audio');
var Icons = require('_wine_icons');
var REGIONS = require('_wine_regions');

// VK -> Set-1 scan code for a key's lParam, US layout (upstream
// lib/renderer-input.js _set1FromVk). 0 for keys with none.
var SCAN_VK = {
  0x08: 0x0E, 0x09: 0x0F, 0x0D: 0x1C, 0x10: 0x2A, 0x11: 0x1D, 0x12: 0x38, 0x13: 0x45, 0x14: 0x3A, 0x1B: 0x01,
  0x20: 0x39, 0x21: 0x49, 0x22: 0x51, 0x23: 0x4F, 0x24: 0x47, 0x25: 0x4B, 0x26: 0x48, 0x27: 0x4D,
  0x28: 0x50, 0x2D: 0x52, 0x2E: 0x53,
  0x60: 0x52, 0x61: 0x4F, 0x62: 0x50, 0x63: 0x51, 0x64: 0x4B, 0x65: 0x4C, 0x66: 0x4D, 0x67: 0x47,
  0x68: 0x48, 0x69: 0x49, 0x6A: 0x37, 0x6B: 0x4E, 0x6D: 0x4A, 0x6E: 0x53, 0x6F: 0x35,
  0x90: 0x45, 0x91: 0x46,
  0xBA: 0x27, 0xBB: 0x0D, 0xBC: 0x33, 0xBD: 0x0C, 0xBE: 0x34, 0xBF: 0x35,
  0xC0: 0x29, 0xDB: 0x1A, 0xDC: 0x2B, 0xDD: 0x1B, 0xDE: 0x28
};
var SCAN_LETTERS = [0x1E, 0x30, 0x2E, 0x20, 0x12, 0x21, 0x22, 0x23, 0x17, 0x24, 0x25, 0x26, 0x32,
  0x31, 0x18, 0x19, 0x10, 0x13, 0x1F, 0x14, 0x16, 0x2F, 0x11, 0x2D, 0x15, 0x2C];
function scanOfVk(vk) {
  if (vk >= 0x70 && vk <= 0x79) return 0x3B + (vk - 0x70);   // F1..F10
  if (vk === 0x7A || vk === 0x7B) return 0x57 + (vk - 0x7A); // F11, F12
  if (vk >= 0x31 && vk <= 0x39) return 0x02 + (vk - 0x31);   // 1..9
  if (vk === 0x30) return 0x0B;
  if (vk >= 0x41 && vk <= 0x5A) return SCAN_LETTERS[vk - 0x41];
  return SCAN_VK[vk] || 0;
}
// Arrows, Insert/Delete, Home/End/PageUp/PageDown, Win keys, numpad /, NumLock.
function extendedVk(vk) {
  return (vk >= 0x21 && vk <= 0x28) || vk === 0x2D || vk === 0x2E || vk === 0x5B || vk === 0x5C ||
    vk === 0x5D || vk === 0x6F || vk === 0x90;
}

// Why a GL draw left the GPU mid-frame: the $why codes upstream's
// 09a8gt-gl-gps.wat / 09a8g-gl-raster.wat pass to $glg_decline, read off
// that source (a6e88fb7d). Some codes have more than one cause.
var GL_WHY = {
  1: 'logic op (no CAP_LOGIC_OP)', 2: 'stencil op', 3: 'stipple / stencil op',
  4: 'stencil (no CAP_STENCIL) / stencil op', 5: 'stencil op', 6: 'both front+back buffers / stencil op',
  7: 'draw into a bitmap', 8: 'no or foreign render target', 9: '1D texture on a line/point',
  10: 'texture border / clamp mode', 11: 'second texture on a line/point', 12: 'projective texcoord on a line/point',
  13: 'glBitmap', 14: 'stencil DrawPixels', 15: 'glAccum', 17: 'target not y-flipped',
  18: 'texture over 2048', 22: 'texture missing or not 32 bpp', 23: 'point/line size over 13',
  25: 'texture env combine', 26: 'shader combine refused'
};

function create(opts) {
  var log = opts.log || function () {};
  var self = {
    exports: null, buffer: null, u8: null, dv: null,
    windows: {},          // hwnd -> {x,y,w,h,visible,child,parent,z,surface,title}
    surfaces: {},         // id -> {w,h,bpp,bits,stride,topDown,pal,palN,masks,dd}
    nextZ: 1,
    exited: false, exitCode: 0,
    fatal: null,
    stubsHit: {},
    calls: 0,
    inputQ: [], lastEvt: null,
    mouseX: 0, mouseY: 0, mouseButtons: 0,
    cursorHandle: 0x67F00, cursorImages: {},   // set_cursor / set_cursor_image
    keys: {},
    t0: Date.now(),
    guestMs: 0,
    screenW: opts.screenW || SCREEN_W,
    screenH: opts.screenH || SCREEN_H,
    frameVersion: 0, picVersion: 0, dirty: true, batch: 20000,
    files: {},            // upper-case path -> {bytes, attrs, path, ct/at/wt}
    deleted: {},          // upper-case full path -> 1: DeleteFile'd, hides the app's copy
    dirs: {},             // upper-case full path -> 1: CreateDirectory'd (and Win98's own)
    handles: {}, nextHandle: 0x100,
    stats: { runs: 0, blocks: 0, ms: 0 },
  };
  // The composed RGBA frame. A layered host never calls compose(); a reader
  // of the frame (vibe-data wine shot/status) then gets one composed on
  // demand from what the layers last showed.
  var frameObj = null;
  Object.defineProperty(self, 'frame', {
    enumerable: true,
    get: function () {
      if (self.frameStale && frameObj && !self.composing) { self.dirty = true; self.compose(); }
      return frameObj;
    },
    set: function (f) { frameObj = f; },
  });

  function mem() {
    // The wasm memory is fixed-size (initial === maximum), so views never
    // detach; refresh only if the host hands us a different buffer.
    if (!self.u8) {
      self.u8 = new Uint8Array(self.buffer);
      self.dv = new DataView(self.buffer);
    }
    return self.u8;
  }

  // A top-level window's client rect, as wine-assembly lib/renderer.js
  // _computeClientRect: the guest's own rect when it has one, else the frame
  // math it uses (3 px border, 19 px caption, 18 px menu bar).
  function clientRect(w) {
    var e = self.exports, h = w.hwnd;
    if (e && e.get_client_rect_l) {
      var l = e.get_client_rect_l(h) | 0, t = e.get_client_rect_t(h) | 0;
      var r = e.get_client_rect_r(h) | 0, b = e.get_client_rect_b(h) | 0;
      if (r > l && b > t) return { w: r - l, h: b - t };
    }
    var st = e && e.wnd_get_style_export ? e.wnd_get_style_export(h) >>> 0 : w.style >>> 0;
    var cap = (st & 0x00C00000) === 0x00C00000 || (!w.child && !!(st & 0x00800000) && !!(st & 0x00080000));
    var border = cap || !!(st & 0x00800000), bw = border ? 3 : 0;
    var top = bw + (cap ? 19 : 0) + (!w.child && e && e.menu_bar_count && (e.menu_bar_count(h) | 0) > 0 ? 18 : 0) + (border ? 1 : 0);
    var cw = w.w - 2 * bw, ch = w.h - top - (border ? 4 : 0);
    return cw > 0 && ch > 0 ? { w: cw, h: ch } : null;
  }
  function readStr(p, max) {
    if (!p) return '';
    var u8 = mem(), s = '', n = max || 260;
    for (var i = 0; i < n; i++) {
      var c = u8[(p >>> 0) + i];
      if (!c) break;
      s += String.fromCharCode(c);
    }
    return s;
  }

  // Beep ownership (the beep_* imports): unsigned 64-bit ids as [hi, lo].
  var beepState = { epoch: null, owners: {}, stopped: false };
  var hostMenus = {};   // menu_* imports: handle -> items
  function id64cmp(a, b) { return a[0] !== b[0] ? (a[0] < b[0] ? -1 : 1) : a[1] !== b[1] ? (a[1] < b[1] ? -1 : 1) : 0; }
  function beepRetire(tid, root) {
    var o = beepState.owners[tid];
    if (!o || id64cmp(o.root, root) !== 0) return 0;
    o.retired = true;
    return 1;
  }
  function beepShutdown() {
    beepState.stopped = true;
    for (var k in beepState.owners) beepState.owners[k].retired = true;
    return 1;
  }

  function stub(name, ret) {
    return function () {
      if (!self.stubsHit[name]) {
        self.stubsHit[name] = 1;
        log('[wine] stub ' + name + '(' + Array.prototype.slice.call(arguments).join(',') + ')');
        // Logged once; from now on C answers it (constSet), no round trip.
        constSet(name, ret || 0);
      } else self.stubsHit[name]++;
      return ret || 0;
    };
  }

  // env.wine.threads (engine/wine/wine_threads.c) when the host has guest
  // threads: the sync table, CreateThread, and the imports guest threads
  // ask this JS thread to run. Absent on V8 (tools/wine/node-host.js).
  var N = opts.native && opts.native.threads || null;
  // env.wine's GPU stream frames (engine/wine/gps/): Glide / OpenGL / D3D
  // programs the host's GL thread drew. Absent on hosts without the executor.
  var G = opts.native && opts.native.gpsSerial ? opts.native : null;
  // One clock with the C side, which serves get_ticks itself.
  // benchRun (below) swaps in wine-assembly's batch clock: the C one
  // (threads.benchClock) where there is N, this copy of it on V8.
  var BC = { on: false, batch: 0, step: 0, calls: 0, last: 0 };
  function benchTicks() {
    var base = (BC.batch * BC.step) & 0x7fffffff, cand = (base + BC.calls++) & 0x7fffffff;
    if (BC.step && cand >= base + BC.step) cand = base + BC.step - 1;
    if (cand < BC.last && BC.last - cand < 0x40000000) return BC.last;
    BC.last = cand;
    return cand;
  }
  function guestNow() {
    if (N) return N.ticks();
    return BC.on ? benchTicks() : (Date.now() - self.t0) & 0x7fffffff;
  }

  // ---- windows ----------------------------------------------------------
  function win(h) { return self.windows[h | 0]; }
  var foreground = null;
  function foregroundWindow() {
    if (foreground && foreground.visible) return foreground;
    var best = null;
    for (var k in self.windows) {
      var w = self.windows[k];
      if (!w.child && !w.isPopup && w.visible && (!best || w.z > best.z)) best = w;
    }
    return best;
  }

  // Raise a top-level window with its owner and everything that owner owns
  // (wine-assembly lib/renderer.js _raiseWindowGroup): USER keeps owned
  // windows above their owner whichever of them is clicked. SimCity 2000's
  // tool palette went behind the city at the first click on the map.
  function ownerOf(w) {
    var e = self.exports;
    if (!w || w.child) return null;
    var o = win(w.owner || (e && e.wnd_get_owner ? e.wnd_get_owner(w.hwnd) : 0));
    return o && o !== w && !o.child ? o : null;
  }
  function raiseGroup(w) {
    if (w.child || w.isPopup) { w.z = self.nextZ++ + (w.isPopup ? 1000000 : 0); return; }
    var root = w, n = 0, o;
    while (n++ < 32 && (o = ownerOf(root))) root = o;
    function within(x, top) { for (var i = 0; x && i < 32; i++) { if (x === top) return true; x = ownerOf(x); } return false; }
    var group = [];
    for (var k in self.windows) {
      var c = self.windows[k];
      if (!c.child && !c.isPopup && (c.visible || c === w) && within(c, root)) {
        group.push({ w: c, r: c === root ? 0 : within(c, w) ? 2 : 1, d: c === w ? 0 : 1 });
      }
    }
    group.sort(function (a, b) { return (a.r - b.r) || (a.r === 2 ? a.d - b.d : 0) || (a.w.z - b.w.z); });
    group.forEach(function (g) { g.w.z = self.nextZ++; });
  }

  // ---- what changed, per top-level window (layered hosts) ----------------
  // self.dirty stays the one "something changed" flag compose() and the
  // slice loop read. A layered host (apps/tools/wine@full layout(): a layer
  // per top-level window, as wine-assembly lib/renderer.js keeps a back
  // canvas per window) also needs to know WHICH window: each top-level
  // window carries a generation `gen` bumped when its pixels may have
  // changed, and self.allGen is bumped where we cannot tell (pointer work
  // inside WAT menus / caption buttons), which repaints every window: no
  // worse than one compose. Moves, z-order and resizes are not content: the
  // host moves the layer (a resize gets a new picture anyway). Requests made
  // while a picture is being built (the menu-bar paint calls back into
  // paint_end / gdi_surface_upload) are dropped, as the web's repaint()
  // drops its mid-paint requests: the picture being built already has them.
  function topOf(h) {
    var w = win(h), e = self.exports, n = 0;
    while (w && w.child && n++ < 32) {
      var p = w.parent || (e && e.wnd_get_parent ? e.wnd_get_parent(w.hwnd) >>> 0 : 0);
      w = p ? win(p) : null;
    }
    return w && !w.child ? w : null;
  }
  function touchAll() {
    self.dirty = true;
    if (!self.composing) self.allGen = (self.allGen | 0) + 1;
  }
  function touchWin(h) {
    self.dirty = true;
    if (self.composing) return;
    var t = topOf(h);
    if (t) t.gen = (t.gen | 0) + 1;
    else if (win(h)) self.allGen = (self.allGen | 0) + 1;   // a child we cannot place
  }
  // A surface changed: the window(s) showing it, the desktop, or the menu
  // overlay. An off-screen surface (a memory DC, a DirectDraw back buffer)
  // is shown by nothing, so only the old flag is set.
  function touchSurface(id) {
    self.dirty = true;
    if (self.composing || !id) return;
    if (id === self.desktopSurface) { self.deskGen = (self.deskGen | 0) + 1; return; }
    if (id === self.overlaySurface) { self.ovGen = (self.ovGen | 0) + 1; return; }
    var s = self.surfaces[id];
    if (s && s.hwnd && win(s.hwnd)) { touchWin(s.hwnd); return; }
    for (var k in self.windows) {
      var w = self.windows[k];
      if (w.surface === id || w.ddSurface === id) touchWin(w.hwnd);
    }
  }
  function useDefault(v) { return v === -2147483648; }

  var imports = {
    log: function (p, len) { if (opts.verbose) log('[guest] ' + readStr(p, len || 256)); },
    log_i32: function () {}, log_api_exit: function () {}, log_block: function () {},
    log_eip: function () {}, dx_trace: function () {}, ctrl_paint_trace: function () {},
    erase_trace: function () {}, unmapped_trace: function () {}, heap_oom_trace: function () {},
    ctrl_sb_trace: function () {}, note_richedit_charformat_size: function () {},
    crash_unimplemented: function (namePtr, esp, eip) {
      var name = readStr(namePtr, 128) || '(ordinal)';
      self.fatal = 'unimplemented API ' + name + ' at eip 0x' + (eip >>> 0).toString(16);
      log('[wine] ' + self.fatal);
    },
    unhandled_exception: function (code, eip) {
      self.fatal = 'unhandled exception 0x' + (code >>> 0).toString(16) + ' at 0x' + (eip >>> 0).toString(16);
      log('[wine] ' + self.fatal);
    },
    cxx_throw: function () { log('[wine] guest C++ throw'); },
    exit: function (code) { self.exited = true; self.exitCode = code | 0; log('[wine] exit ' + code); },
    message_box: function (textP, capP) {
      log('[wine] MessageBox "' + readStr(capP) + '": ' + readStr(textP, 512));
      return 1; // IDOK
    },
    has_dom: function () { return 0; },
    yield: function () {},
    cs_pump: function () { return 0; },
    // LeaveCriticalSection asks whether a cooperative waiter names this
    // section, so the releasing slice can end (wine-assembly
    // thread-manager.js criticalSectionReleased). Guest threads here run on
    // their own host threads (engine/wine/wine_threads.c), or there are none:
    // no slice to end, which is the web's answer for its worker backend and
    // its single-thread host too.
    cs_released: function () { return 0; },
    // GetMessageExtraInfo: the extraInfo of the input event being delivered.
    // Only SendInput-style injection carries one on the web; this host's
    // events come from the screen, which never sets it.
    check_input_extra_info: function () { return 0; },
    // DuplicateHandle of a child's primary-thread handle (0x00E5xxxx, from
    // CreateProcess). This host spawns no children, so no handle is one:
    // 0 = "not mine", and the guest goes on to its other handle kinds
    // (lib/host-imports.js answers the same without a process tree).
    duplicate_primary_thread: function () { return 0; },
    // The runtime µop JIT benchmark's call (wine-assembly uop-tier-design
    // §53): only its preload arms it, so reaching this is a bug, as on the web.
    uop_jit_call: function () { throw new Error('uop_jit_call: the runtime µop JIT is not armed'); },
    // A message-pump query found nothing (PeekMessage / GetMessage idle).
    // The web uses it to complete a hover it holds back until the guest has
    // looked (renderer-input.js nativeInputPumpIdle marks pending pointer
    // moves polled). This host queues pointer moves as plain input events
    // that check_input hands over in order, so no move is ever held: there
    // is nothing to complete.
    input_pump_idle: function () {},
    // Process control (host.js process_ctl). This host runs no child
    // processes (process_spawn), so it answers as wine-assembly's
    // single-process default (lib/host-imports.js defaultProcessCtl, guest
    // 3fdef0cc2): the only process is this one. OpenProcess of its own pid
    // (15/16) issues 0x00E6xxxx aliases (PROCESS_* access in arg) that the
    // handle ops 4-8 and 17 resolve; query/terminate of anything else -1,
    // duplicate ERROR_NOT_SUPPORTED, the WinExec readiness ops (9/10/12) -1.
    // 18 is WaitForInputIdle on this process (the guest's INPUT_IDLE_STATE
    // word), 20/21 Get/SetHandleInformation flags (inherit, protect) of an
    // alias or a file handle. Op 11 is this process telling the host it is
    // ready for input: recorded, answered 1 as on the web. 13/14
    // (GetExitCodeThread) and 19 (the ms clock) never get here: C answers
    // them (tools/wine/gen-bind.py C_FIRST).
    process_ctl: function (op, pid, arg) {
      if (op === 11) { self.inputIdleReady = true; return 1; }
      var P = self.procAliases || (self.procAliases = { map: {}, next: 1 });
      var e = self.exports, h = pid >>> 0;
      if (op === 15 || op === 16) {
        var me = ((e && e.get_process_id && e.get_process_id()) || 1000) >>> 0;
        if (h !== me) return -87;
        if ((arg >>> 0) & ~0x100641) return -50;
        if (P.next > 0xFFFF) return -4;
        var nh = (0x00E60000 | P.next++) >>> 0;
        P.map[nh] = { access: arg >>> 0, inherit: op === 16 };
        return nh;
      }
      var ent = P.map[h];
      if (op === 20 || op === 21) {
        var ref = ent || self.handles[h];
        if (!ref) return -6;
        if (op === 21) {
          var mask = arg >>> 2 & 3;
          if (mask & 1) ref.inherit = !!(arg & 1);
          if (mask & 2) ref.protectFromClose = !!(arg & 2);
        }
        return (ref.inherit ? 1 : 0) | (ref.protectFromClose ? 2 : 0);
      }
      if (op === 18) {
        if (h !== 0xFFFFFFFF && !ent) return -6;
        if (ent && !(ent.access & 0x100000)) return -5;
        var iw = new Int32Array(self.buffer, REGIONS.INPUT_IDLE_STATE, 1);
        var st = typeof Atomics !== 'undefined' ? Atomics.load(iw, 0) : iw[0];
        return (st & 6) || !(st & 1) ? 0 : 0x102;
      }
      if (op === 17) return ent ? 1 : -6;
      if (op >= 4 && op <= 8) {
        if (!ent) return op === 8 ? -1 : -6;
        if (op === 7) { delete P.map[h]; return 1; }
        if (op === 6) return (ent.access & arg) === arg ? 1 : -5;
        if (op === 4) return 259;
        if (op === 8) return ent.access & 0x100000 ? 0x102 : -1;
        return -50;
      }
      return op === 3 ? -50 : -1;
    },
    // Beep's ownership protocol (lib/host-audio.js _beep*): a process epoch,
    // per-thread owners (root identity, retired), tones as tokens. The
    // bookkeeping is the web's, so the guest sees the same accept/refuse
    // answers; beep_start has no tone output on this host and answers
    // ERROR_NOT_SUPPORTED (-50), the web's answer when its AudioContext is
    // not running. 64-bit identities are compared as [hi, lo] pairs.
    beep_process_begin: function (lo, hi) {
      var ep = [hi >>> 0, lo >>> 0], B = beepState;
      if (!(ep[0] || ep[1]) || (B.epoch && id64cmp(ep, B.epoch) <= 0)) return -995;
      beepShutdown();
      B.epoch = ep; B.owners = {}; B.stopped = false;
      return 1;
    },
    beep_thread_begin: function (tid, lo, hi, epLo, epHi) {
      tid >>>= 0;
      var B = beepState, root = [hi >>> 0, lo >>> 0], prior = B.owners[tid];
      if (tid < 1 || tid > 16 || !(root[0] || root[1]) || B.stopped || !B.epoch ||
          id64cmp([epHi >>> 0, epLo >>> 0], B.epoch) !== 0 ||
          (prior && (id64cmp(root, prior.root) < 0 || (id64cmp(root, prior.root) === 0 && prior.retired)))) return -995;
      if (prior && id64cmp(root, prior.root) === 0) return 1;
      if (prior) beepRetire(tid, prior.root);
      B.owners[tid] = { root: root, retired: false };
      return 1;
    },
    beep_retire_thread: function (tid, lo, hi) { return beepRetire(tid >>> 0, [hi >>> 0, lo >>> 0]); },
    beep_shutdown: function () { return beepShutdown(); },
    beep_start: function (freq, dur, tid, lo, hi) {
      freq >>>= 0; dur >>>= 0;
      var B = beepState, owner = B.owners[tid >>> 0];
      if (B.stopped || !owner || owner.retired || id64cmp(owner.root, [hi >>> 0, lo >>> 0]) !== 0) return -995;
      if (freq < 37 || freq > 32767 || dur === 0) return -87;
      return -50;
    },
    // No token is ever issued (beep_start), so every token is unknown.
    beep_status: function () { return -6; },
    beep_cancel: function () { return -6; },
    // FindWindow's desktop-wide query (host-window.js find_window): -1 is
    // "this host has no shared desktop", and the guest answers from its own
    // window table (find_window_local_match). One program runs per guest
    // here, so its table is the whole desktop. 0 would mean "searched, no
    // match" and hide the program's own windows from it.
    find_window: function () { return -1; },
    // DirectInput mouse receipts belong to the web's guarded-input harness;
    // an unarmed host answers 0, as lib/host-window.js does.
    di_mouse_receipt: function () { return 0; },
    // Host-side menus (CreateMenu/AppendMenu/RemoveMenu/DestroyMenu bookkeeping,
    // lib/host-window.js menu_*): handles from 0x800001, items in order.
    menu_create: function () {
      var h = self.nextHostMenu || 0x800001;
      self.nextHostMenu = h + 1;
      hostMenus[h] = [];
      return h;
    },
    menu_destroy: function (hMenu) { delete hostMenus[hMenu >>> 0]; return 1; },
    menu_append: function (hMenu, flags, idOrSub, textWA, isWide) {
      var h = hMenu >>> 0, f = flags >>> 0;
      if (!hostMenus[h]) hostMenus[h] = [];
      hostMenus[h].push({ flags: f, id: idOrSub >>> 0, submenu: f & 0x10 ? idOrSub >>> 0 : 0,
        popup: !!(f & 0x10), separator: !!(f & 0x800), disabled: !!(f & 3),
        text: textWA ? readWide(textWA, isWide) : '', isWide: !!isWide });
      return 1;
    },
    menu_remove: function (hMenu, item, flags, destroySub) {
      var items = hostMenus[hMenu >>> 0];
      if (!items) return 0;
      var idx = -1;
      if ((flags >>> 0) & 0x400) idx = item | 0;   // MF_BYPOSITION
      else for (var i = 0; i < items.length; i++) if (items[i].id === item >>> 0) { idx = i; break; }
      if (idx < 0 || idx >= items.length) return 0;
      var removed = items.splice(idx, 1)[0];
      if (destroySub && removed && removed.submenu) (function drop(h) {
        var kids = hostMenus[h >>> 0];
        if (!kids) return;
        for (var k = 0; k < kids.length; k++) if (kids[k] && kids[k].submenu) drop(kids[k].submenu);
        delete hostMenus[h >>> 0];
      })(removed.submenu);
      return 1;
    },
    // ClipCursor's barrier: the web flushes queued cursor warps to the
    // renderer before the guest reads the point. This host delivers pointer
    // events into the guest synchronously, so nothing is queued.
    publish_clip_cursor: function () {},
    get_ticks: function () { return guestNow(); },
    real_time_ms: function () { return guestNow(); },
    // The process pointer key (EncodePointer). The web uses the CSPRNG;
    // QuickJS has none, and the key only has to differ per process.
    entropy_u32: function () { return (Math.random() * 0x100000000) ^ Date.now(); },
    // The web harness's guarded input (an agent proving its events landed):
    // token 0 = off, so the guest never asks the other two.
    check_input_token: function () { return 0; },
    input_validate: function () { return 0; },
    input_consumed: function () { return 0; },
    wall_clock: function (out, kind) {
      out >>>= 0; if (!out || kind > 5) return 0;
      mem(); var dv = self.dv, d = new Date();
      if (kind === 5) {
        // MSVCRT's 32-bit _timeb. Date exposes the current offset, so
        // compare winter and summer offsets to recover standard time.
        var year = d.getFullYear(), current = d.getTimezoneOffset();
        var standard = Math.max(current, new Date(year, 0, 1).getTimezoneOffset(),
          new Date(year, 6, 1).getTimezoneOffset());
        dv.setInt32(out, Math.floor(d.getTime() / 1000), true);
        dv.setUint16(out + 4, d.getMilliseconds(), true);
        dv.setInt16(out + 6, standard, true);
        dv.setInt16(out + 8, current !== standard ? 1 : 0, true);
        return 1;
      }
      if (kind === 4) return 0;
      if (kind === 3) { dv.setInt32(out, d.getTimezoneOffset(), true); return 1; }
      if (kind === 2) {
        var ms = d.getTime(), t = 11644473600000 + ms; // ms since 1601
        var lo = (t % 429496.7296) * 10000, hi = Math.floor(t / 429496.7296);
        dv.setUint32(out, (lo >>> 0), true); dv.setUint32(out + 4, hi >>> 0, true);
        return 1;
      }
      var L = kind === 1;
      var f = [L ? d.getFullYear() : d.getUTCFullYear(), (L ? d.getMonth() : d.getUTCMonth()) + 1,
        L ? d.getDay() : d.getUTCDay(), L ? d.getDate() : d.getUTCDate(),
        L ? d.getHours() : d.getUTCHours(), L ? d.getMinutes() : d.getUTCMinutes(),
        L ? d.getSeconds() : d.getUTCSeconds(), L ? d.getMilliseconds() : d.getUTCMilliseconds()];
      for (var i = 0; i < 8; i++) dv.setUint16(out + i * 2, f[i], true);
      return 1;
    },
    math_sin: Math.sin, math_cos: Math.cos, math_tan: Math.tan, math_atan2: Math.atan2,
    math_log2: Math.log2, math_pow: Math.pow,
    math_pow2: function (x) { return Math.pow(2, x); },
    get_screen_size: function () { return (self.screenW & 0xffff) | ((self.screenH & 0xffff) << 16); },

    // windows
    create_window: function (hwnd, style, x, y, cx, cy, titleP, menuId) {
      var top = !(style & 0x40000000);
      var w = {
        hwnd: hwnd, style: style >>> 0, title: readStr(titleP), menuId: top ? menuId >>> 0 : 0,
        x: useDefault(x) ? 20 : x, y: useDefault(y) ? 20 : y,
        w: useDefault(cx) ? 400 : cx, h: useDefault(cy) ? 300 : cy,
        visible: !!(style & 0x10000000), child: !top, z: self.nextZ++, surface: 0,
      };
      self.windows[hwnd] = w;
      updateDiKeyboardForeground();
      touchWin(hwnd);
      log('[wine] CreateWindow 0x' + (hwnd >>> 0).toString(16) + ' "' + w.title + '" ' +
        w.x + ',' + w.y + ' ' + w.w + 'x' + w.h + (top ? '' : ' child'));
      return hwnd;
    },
    show_window: function (hwnd, cmd) {
      var w = win(hwnd); if (!w) return 0;
      var min = cmd === 2 || cmd === 6 || cmd === 7 || cmd === 11, wasMin = w.minimized;
      w.visible = !(cmd === 0 || min);
      // Minimised is not closed: the taskbar keeps the program and its
      // button restores it (SC_RESTORE -> SW_RESTORE 9).
      w.minimized = min && !w.child;
      if (cmd === 3 && !w.child) {
        if (!w.restore) w.restore = { x: w.x, y: w.y, w: w.w, h: w.h };
        w.x = 0; w.y = 0; w.w = self.screenW; w.h = self.screenH;
      } else if (cmd === 9 && w.restore && !wasMin) {
        w.x = w.restore.x; w.y = w.restore.y; w.w = w.restore.w; w.h = w.restore.h; w.restore = null;
      }
      if (w.visible) raiseGroup(w);
      else if (foreground === w) foreground = null;
      updateDiKeyboardForeground();
      touchWin(hwnd);
      // The guest takes its client size from this answer (src/01-header.wat:
      // "packed client size (w | h<<16) after resize"). It was 0, so a
      // maximised window kept the client it was created with: Heroes II makes
      // its window 0x0, maximises it, sees a client that is not its 640x480
      // frame and calls WinGStretchBlt, which the guest does not have.
      var c = clientRect(w);
      return c ? (c.w & 0xffff) | ((c.h & 0xffff) << 16) : 0;
    },
    move_window: function (hwnd, x, y, cw, ch, flags) {
      var w = win(hwnd); if (!w) return;
      if (!(flags & 2)) { if (!useDefault(x)) w.x = x; if (!useDefault(y)) w.y = y; }
      if (!(flags & 1)) { if (!useDefault(cw)) w.w = Math.max(0, cw); if (!useDefault(ch)) w.h = Math.max(0, ch); }
      // USER updates WS_VISIBLE and schedules guest paint. Mirror visibility
      // here for composition, hit testing and the host foreground query.
      // SetWindowPos commits z-order separately unless SWP_NOZORDER is set.
      if (flags & 0xC0) {
        w.visible = !(flags & 0x80); // SWP_HIDEWINDOW wins if both bits are set
        if (w.visible) {
          w.style |= 0x10000000;
          w.minimized = false;
          // USER can move a reused dropdown directly, with no z-order call.
          if (w.isPopup && !(flags & 4)) w.z = self.nextZ++ + 1000000;
        } else {
          w.style &= ~0x10000000;
          if (foreground === w) foreground = null;
        }
        updateDiKeyboardForeground();
        touchWin(hwnd);
      }
      self.dirty = true;
      // ChangeDisplaySettings moves the display's owner here; fit the
      // program's full-screen window now, before it paints (fitDisplayMode).
      if (displayMode()) fitDisplayMode();
    },
    // after: 0 HWND_TOP, -1 TOPMOST, 1 BOTTOM, else the window to go right
    // below (wine-assembly lib/host-window.js set_window_zorder).
    set_window_zorder: function (hwnd, after) {
      var w = win(hwnd);
      if (!w) return;
      after |= 0;
      if (w.isPopup || after === 0 || after === -1 || (w.child && after === -2)) raiseGroup(w);
      else {
        var list = [], at = 0;
        for (var k in self.windows) {
          var o = self.windows[k];
          if (o !== w && !o.isPopup && !o.child === !w.child && (!w.child || o.parent === w.parent)) list.push(o);
        }
        list.sort(function (a, b) { return a.z - b.z; });
        if (after !== 1) {
          at = list.indexOf(win(after));
          if (at < 0) return;
        }
        list.splice(at, 0, w);
        list.forEach(function (o) { o.z = self.nextZ++; });
      }
      updateDiKeyboardForeground();
      self.dirty = true;
    },
    sync_window_client: function (hwnd, x, y, cw, ch) {
      var w = win(hwnd); if (w) w.client = { x: x, y: y, w: cw, h: ch };
    },
    destroy_window: function (hwnd) {
      if (self.exports.wnd_lookup_retire) self.exports.wnd_lookup_retire(hwnd);
      if (foreground === win(hwnd)) foreground = null;
      touchWin(hwnd); delete self.windows[hwnd | 0];
      updateDiKeyboardForeground();
      if (G) G.gpsForget(hwnd >>> 0);   // its GPU frame goes with it
      return 1;
    },
    get_window_rect: function (hwnd, rect) {
      var w = win(hwnd); mem();
      // GetWindowRect(GetDesktopWindow()) is the screen: the desktop's
      // pseudo HWND 0x10000 has no record here. Moorhuhn centres its
      // "Loading" splash with it and used to put it at -58,-174. Once the
      // program has taken a mode with ChangeDisplaySettings the screen is
      // that mode, as SM_CXSCREEN already says (the WAT keeps the mode after
      // ChangeDisplaySettings(NULL)): Pinball sizes its full-screen window
      // from this rect, and the web answers 640x480 here.
      var dm = displayMode() || (self.modeTaken && modeSize());
      var r = w ? [w.x, w.y, w.x + w.w, w.y + w.h]
        : (hwnd | 0) === 0x10000 ? [0, 0, dm ? dm.w : self.screenW, dm ? dm.h : self.screenH] : [0, 0, 0, 0];
      // A child's record is parent-relative; GetWindowRect is in screen
      // coordinates. The guest's tree knows them (wine-assembly
      // lib/host-window.js asks the same exports). VBRUN100 lays its
      // controls out from GetWindowRect + ScreenToClient.
      var e = self.exports;
      // A control the WAT made itself (a dialog template's) has no record here
      // at all: Winamp puts its About page where a placeholder control is,
      // and an empty rect put it over the tabs.
      if ((w ? w.child : hwnd && (hwnd | 0) !== 0x10000) && e.wnd_window_screen_x && !self.inRectQuery) {
        self.inRectQuery = true;
        try {
          if (w || (e.wnd_get_style_export(hwnd) & 0x40000000)) {
            var sx = e.wnd_window_screen_x(hwnd) | 0, sy = e.wnd_window_screen_y(hwnd) | 0;
            r = [sx, sy, sx + (e.wnd_screen_w(hwnd) | 0), sy + (e.wnd_screen_h(hwnd) | 0)];
          }
        } finally { self.inRectQuery = false; }
        mem();
      }
      for (var i = 0; i < 4; i++) self.dv.setInt32((rect >>> 0) + i * 4, r[i], true);
    },
    get_window_client_size: function (hwnd) {
      var w = win(hwnd); if (!w) return 0;
      var c = w.client || { w: w.w, h: w.h };
      return (c.w & 0xffff) | ((c.h & 0xffff) << 16);
    },
    // IsWindow & co. for a handle the WAT table does not hold: the host's
    // window list (wine-assembly lib/host-window.js get_window_info).
    // prop 0 style, 1 visible, 2 enabled, 3 owning process, 4 exists.
    // The guest's virtual LAN (src/09d-winsock.wat) with no wire: a solo
    // run is as connected as it will ever be. net_link_open answering 0
    // means "not yet" and the guest parks and asks again forever (Moorhuhn
    // spun in socket() at boot). Same answers as wine-assembly
    // lib/host-imports.js without ctx.vlanWire.
    net_link_open: function () { return 1; },
    net_frame_send: function () { return 1; },
    net_frame_peek: function () { return 0; },
    net_frame_commit: function () {},
    // PostMessage to a window in this process (wine-assembly
    // lib/host-window.js): Storm's timer thread posts WM_TIMER to Diablo's
    // menu dialog this way.
    post_window_message: function (hwnd, msg, wp, lp) {
      var e = self.exports;
      if (!e.post_message_q) return 0;
      if (!win(hwnd) && !(e.wnd_lookup_live && e.wnd_lookup_live(hwnd))) return 0;
      e.post_message_q(hwnd >>> 0, msg >>> 0, wp >>> 0, lp >>> 0);
      return 1;
    },
    get_window_text_length: function (hwnd) { var w = win(hwnd); return w ? (w.title || '').length : 0; },
    get_window_text: function (hwnd, bufWA, maxLen) {
      var w = win(hwnd), t = (w && w.title) || '';
      if (maxLen <= 0) return 0;
      var u8 = mem(), len = Math.min(t.length, maxLen - 1);
      for (var i = 0; i < len; i++) u8[(bufWA >>> 0) + i] = t.charCodeAt(i) & 0xff;
      u8[(bufWA >>> 0) + len] = 0;
      return len;
    },
    // GetWindow: siblings in z order (top first), GW_CHILD, GW_OWNER unknown
    // here (wine-assembly lib/host-window.js get_window_related).
    get_window_related: function (hwnd, cmd) {
      var e = self.exports, me = win(hwnd), list = [];
      var parentOf = function (w) { return w.child && e.wnd_get_parent ? e.wnd_get_parent(w.hwnd) >>> 0 : 0; };
      function byZ(f) {
        var out = [];
        for (var k in self.windows) { var w = self.windows[k]; if (f(w)) out.push(w); }
        return out.sort(function (a, b) { return (b.z - a.z) || (b.hwnd - a.hwnd); });
      }
      if (!me) {
        if ((hwnd >>> 0) !== 0x10000 && hwnd) return 0;
        if (cmd !== 5) return 0;
        list = byZ(function (w) { return !w.child; });
        return list.length ? list[0].hwnd >>> 0 : 0;
      }
      if (cmd <= 3) {
        var p = parentOf(me);
        list = byZ(function (w) { return !!w.child === !!me.child && (!me.child || parentOf(w) === p); });
        if (!list.length) return 0;
        if (cmd === 0) return list[0].hwnd >>> 0;
        if (cmd === 1) return list[list.length - 1].hwnd >>> 0;
        var at = -1;
        for (var i = 0; i < list.length; i++) if ((list[i].hwnd >>> 0) === (hwnd >>> 0)) at = i;
        if (at < 0) return 0;
        if (cmd === 2) return at + 1 < list.length ? list[at + 1].hwnd >>> 0 : 0;
        return at > 0 ? list[at - 1].hwnd >>> 0 : 0;
      }
      if (cmd === 5) {
        list = byZ(function (w) { return w.child && parentOf(w) === (hwnd >>> 0); });
        return list.length ? list[0].hwnd >>> 0 : 0;
      }
      return 0;
    },
    get_window_info: function (hwnd, prop) {
      var w = win(hwnd); if (!w) return 0;
      if (prop === 0) return w.style | 0;
      if (prop === 1) return w.visible ? 1 : 0;
      if (prop === 2 || prop === 4) return 1;
      if (prop === 3) return self.exports.get_process_id();
      return 0;
    },
    set_window_text: function (hwnd, p) { var w = win(hwnd); if (w) w.title = readStr(p); },
    set_parent: function (hwnd, parent) { var w = win(hwnd); if (w) w.parent = parent; },
    activate_window: function (hwnd) {
      var w = topOf(hwnd);
      if (!w) return 0;
      foreground = w;
      updateDiKeyboardForeground();
      return 1;
    },
    foreground_window: function () {
      var w = foregroundWindow();
      return w ? w.hwnd : 0;
    },
    invalidate: function (hwnd) { touchWin(hwnd); },
    invalidate_frame: function (hwnd) { touchWin(hwnd); },
    paint_begin: function () {}, paint_end: function (hwnd) { touchWin(hwnd); },
    // The guest's cursor (wine-assembly lib/host-window.js set_cursor /
    // set_cursor_image): the handle SetCursor (or DefWindowProc's
    // WM_SETCURSOR) last selected, and the pixels of the cursors the guest
    // BUILT (CreateIconIndirect: WAT composites the AND/XOR planes into
    // BGRA, sent once per handle, bgraWa 0 after that). cursorImage() below
    // resolves the handle to a picture for the drawn touch cursor.
    set_cursor: function (hcur) { self.cursorHandle = hcur >>> 0; },
    set_cursor_image: function (hcur, w, h, hotX, hotY, bgraWa) {
      hcur = hcur >>> 0;
      if (bgraWa && w > 0 && h > 0 && w <= 256 && h <= 256) {
        var u8 = mem(), src = bgraWa >>> 0, px = new Uint8Array(w * h * 4);
        for (var i = 0; i < w * h * 4; i += 4) {
          px[i] = u8[src + i + 2]; px[i + 1] = u8[src + i + 1]; px[i + 2] = u8[src + i]; px[i + 3] = u8[src + i + 3];
        }
        self.cursorImages[hcur] = { width: w, height: h, data: px, format: 'rgba', hotX: hotX | 0, hotY: hotY | 0 };
      }
      self.cursorHandle = hcur;
    },
    // Menus are WAT-owned (parse, layout, hit-test, paint); the host only
    // says which window has one and asks for the bar to be painted.
    set_menu: function (hwnd, id) {
      var w = win(hwnd); if (!w) return;
      w.menuId = id >>> 0; w.menuLoaded = false; touchWin(hwnd);
    },
    // The class name GetClassName answers (wine-assembly lib/host-window.js);
    // VBRUN100 checks its own form windows' class this way.
    set_window_class: function (hwnd, classPtr) {
      var w = win(hwnd); if (!w || (classPtr | 0) === -2) return;
      var builtin = ['Button', 'Edit', 'Static', 'ListBox', 'ScrollBar', 'ComboBox'];
      w.className = classPtr >= 0x80 && classPtr <= 0x85 ? builtin[classPtr - 0x80] : classPtr ? readStr(classPtr) : '';
    },
    get_window_class: function (hwnd, bufWA, maxLen) {
      var w = win(hwnd), name = (w && w.className) || '';
      if (maxLen <= 0) return 0;
      var u8 = mem(), len = Math.min(name.length, maxLen - 1);
      for (var i = 0; i < len; i++) u8[(bufWA >>> 0) + i] = name.charCodeAt(i) & 0xff;
      u8[(bufWA >>> 0) + len] = 0;
      return len;
    },
    dialog_loaded: function (hwnd, parent) {
      var w = win(hwnd), e = self.exports;
      if (!w) {
        // The guest has already turned the template's dialog units into
        // pixels and added the frame: take that size, as the web does
        // (wine-assembly renderer.js createDialog). WAT then places the
        // dialog with move_window, which leaves the size alone: at a made-up
        // 300x200, Winamp's About page covered its own tabs.
        var ds = e.dlg_get_style ? e.dlg_get_style(hwnd) >>> 0 : 0x10000000;
        var wh = e.ctrl_get_wh ? e.ctrl_get_wh(hwnd) >>> 0 : 0, xy = wh ? e.ctrl_get_xy(hwnd) | 0 : 0;
        w = self.windows[hwnd] = { hwnd: hwnd, style: ds,
          x: !wh ? 120 : e.dlg_get_x && e.dlg_get_x(hwnd) === -32768 ? 40 : (xy << 16) >> 16, y: wh ? xy >> 16 : 100,
          w: wh ? wh & 0xFFFF : 300, h: wh ? wh >>> 16 : 200,
          visible: !!(ds & 0x10000000), child: false, z: self.nextZ++, surface: 0, title: '' };
      }
      // The template's caption (wine-assembly renderer.js createDialog):
      // Calculator is a dialog, and the phone header showed "dialog".
      if (!w.title && e.dlg_get_title_wa) w.title = readStr(e.dlg_get_title_wa(hwnd) >>> 0, 256);
      // Child dialogs paint into their ancestor's surface. Giving one a
      // desktop layer of its own covers that paint with an empty rectangle.
      var child = !!(parent && e.dlg_get_style && (e.dlg_get_style(hwnd) & 0x40000000));
      w.child = child;
      w.parent = child ? parent | 0 : 0;
      w.owner = child ? 0 : parent | 0;
      w.isDialog = true;
      updateDiKeyboardForeground();
      touchWin(hwnd);
    },
    // A dialog the WAT builds itself (MessageBox, the common dialogs, a
    // DialogBox frame): no create_window comes for it, only this. Cascaded
    // 40 px off its owner and kept on screen, as the web renderer does
    // (wine-assembly lib/host-imports.js register_dialog_frame); WAT moves
    // it with move_window if it wants it elsewhere. kind bit 2: WS_POPUP.
    register_dialog_frame: function (hwnd, owner, titleP, cw, ch, kind) {
      var popup = !!(kind & 4), o = win(owner);
      var px = o ? o.x : 0, py = o ? o.y : 0;
      if (!popup) {
        px = Math.max(0, Math.min(px, self.screenW - cw - 40));
        py = Math.max(0, Math.min(py, self.screenH - ch - 40));
      }
      var w = win(hwnd) || (self.windows[hwnd] = { hwnd: hwnd, surface: 0 });
      w.style = popup ? 0x80000000 : 0x80C80000;
      w.title = readStr(titleP);
      w.x = px + 40; w.y = py + 40; w.w = cw; w.h = ch;
      w.visible = !popup; w.child = false; w.isDialog = !popup; w.isPopup = popup; w.owner = owner | 0;
      w.z = self.nextZ++ + (popup ? 1000000 : 0);
      updateDiKeyboardForeground();
      touchWin(hwnd);
      log('[wine] dialog 0x' + (hwnd >>> 0).toString(16) + ' "' + w.title + '" ' + cw + 'x' + ch);
    },
    // DefWindowProc's SC_MINIMIZE / SC_MAXIMIZE / SC_RESTORE arm reports the
    // command here (the caption buttons, the taskbar): each is an SW_* by
    // another name, applied as ShowWindow would (wine-assembly host-window.js).
    sys_command: function (hwnd, sc) {
      sc &= 0xFFF0;
      var sw = sc === 0xF020 ? 6 : sc === 0xF030 ? 3 : sc === 0xF120 ? 9 : 0;
      if (sw) imports.show_window(hwnd, sw);
    },

    // input
    check_input: function () {
      var e = takeInput();
      self.lastEvt = e || null;
      if (!e) return 0;
      if (e.sx !== undefined) { self.mouseX = e.sx; self.mouseY = e.sy; }
      return ((e.wParam & 0xffff) << 16) | (e.msg & 0xffff);
    },
    check_input_lparam: function () { return self.lastEvt ? self.lastEvt.lParam | 0 : 0; },
    check_input_wparam: function () { return self.lastEvt ? self.lastEvt.wParam | 0 : 0; },
    check_input_hwnd: function (focus) {
      var e = self.lastEvt; if (!e) return 0;
      if (e.hwnd) return e.hwnd;
      if (e.msg >= 0x100 && e.msg <= 0x108) return focus | 0;
      return 0;
    },
    get_mouse_position: function () { return (self.mouseX & 0xffff) | ((self.mouseY & 0xffff) << 16); },
    set_mouse_position: function (x, y) { self.mouseX = x; self.mouseY = y; },
    get_mouse_buttons: function () { return self.mouseButtons; },
    get_mouse_buttons_live: function () { return self.mouseButtons; },
    get_async_key_state: function (vk) { return self.keys[vk & 0xff] ? 0x8000 : 0; },
    get_key_down_state: function (vk) { return self.keys[vk & 0xff] ? 0x8000 : 0; },
    set_key_down_state: function (vk, down) { self.keys[vk & 0xff] = !!down; },
    get_keyboard_state: function (out) {
      var u8 = mem();
      for (var i = 0; i < 256; i++) u8[(out >>> 0) + i] = self.keys[i] ? 0x80 : 0;
      return 1;
    },

    // GDI surfaces: the emulator rasterises into wasm memory; we only learn
    // where each surface lives and which window shows it.
    gdi_surface_create: function (id, w, h, bpp, bits, stride, topDown, palP, palN, rm, gm, bm) {
      id >>>= 0;
      if (!id || w <= 0 || h <= 0 || !bits || stride <= 0) return 0;
      var dd = id >= 0x200000 && id < 0x300000;
      var s = self.surfaces[id] || {};
      s.id = id; s.w = w; s.h = h; s.bpp = bpp; s.bits = bits >>> 0; s.stride = stride;
      s.topDown = !!topDown; s.pal = palP >>> 0; s.palN = palN | 0; s.dd = dd;
      s.masks = bpp === 16 && (rm || gm || bm) ? [rm >>> 0, gm >>> 0, bm >>> 0] : null;
      if (!self.surfaces[id] && bpp === 32 && id >= 0x610001 && id <= 0x610100) {
        // Canonical top-level window surface: seed COLOR_BTNFACE like the
        // reference host does, so untouched pixels are not black.
        var u32 = new Uint32Array(mem().buffer, s.bits, (stride * h) >>> 2);
        u32.fill(0xFFC0C0C0);
      }
      self.surfaces[id] = s;
      touchSurface(id);
      return 1;
    },
    gdi_surface_upload: function (id) {
      var s = self.surfaces[id >>> 0]; if (!s) return 0;
      if (s.hwnd) { var w = win(s.hwnd); if (w) attach(w, s); }
      touchSurface(id >>> 0); return 1;
    },
    gdi_surface_attach: function (id, hwnd) {
      var s = self.surfaces[id >>> 0]; if (!s) return 0;
      if ((hwnd | 0) === -1) { self.desktopSurface = s.id; touchSurface(s.id); return 1; }
      if (!hwnd) { self.overlaySurface = s.id; touchSurface(s.id); return 1; }
      var w = win(hwnd); if (!w) return 0;
      s.hwnd = hwnd; attach(w, s); touchWin(hwnd);
      return 1;
    },
    gdi_surface_delete: function (id) {
      id >>>= 0;
      touchSurface(id);
      for (var k in self.windows) {
        var w = self.windows[k];
        if (w.surface === id) w.surface = 0;
        if (w.ddSurface === id) w.ddSurface = 0;
      }
      if (self.overlaySurface === id) self.overlaySurface = 0;
      delete self.surfaces[id]; return 1;
    },
    gdi_screen_readback: function () { return 1; },
    gdi_set_region_bands: function () { return 1; },
    gdi_set_window_rgn: function () { return 1; },

    // registry: empty hive. 2 = ERROR_FILE_NOT_FOUND.

    // LoadLibrary asks before it yields (5) for the host to map the file.
    has_dll_file: function (nameWA) {
      var nm = readStr(nameWA, 260);
      return nm && !NEVER_FILE.test(nm.split('\\').pop()) && lookupFile(nm) ? 1 : 0;
    },
    service_load_library: function () { return 0; },
    // A system DLL import by ordinal (SHELL32 #61, DSOUND #1): the guest API
    // id from the web's ORDINAL_MAP (lib/_wine_ordinals.js), else -1 like the
    // web. Was 0, which is API #0 (a C++ destructor), not "none".
    resolve_ordinal: function (dllWA, ordinal) {
      var id = ORDINALS[String(readStr(dllWA, 64) || '').toUpperCase() + '#' + (ordinal | 0)];
      return id == null ? -1 : id;
    },
    midi_num_devs: function () { return 0; },
    fs_logical_drive_mask: function () { return 4; }, // C:
    fs_file_api_ansi: function () { return 1; },
    fs_drive_type: function () { return 3; },          // DRIVE_FIXED
    // GetDiskFreeSpace(Ex)'s root check (wine-assembly lib/host-imports.js):
    // 0 when the path names a mounted drive's root (or, for the Ex form, an
    // existing directory on it), else ERROR_PATH_NOT_FOUND. The guest passes a
    // GUEST address; NULL means the current drive. Only C: is mounted.
    fs_disk_path_error: function (rootGA, wide, directory) {
      var raw = '';
      if (rootGA) {
        mem(); var u8 = self.u8;
        for (var i = 0; i < 32768; i++) {
          var at = rootGA + i * (wide ? 2 : 1), c = u8[g2w(at)] | (wide ? u8[g2w(at + 1)] << 8 : 0);
          if (!c) break;
          raw += String.fromCharCode(c);
        }
      } else raw = 'C:\\';
      if (!raw || /[<>"|?*]/.test(raw)) return 3;
      var path = raw.replace(/\//g, '\\');
      if (path.slice(0, 2) === '\\\\' || path.slice(2).indexOf(':') >= 0 ||
          (path.indexOf(':') >= 0 && !/^[a-z]:/i.test(path))) return 3;
      if (!directory && !/^(?:[a-z]:)?\\$/i.test(path)) return 3;
      var abs = fullPath(path).toUpperCase();
      if (abs.charAt(0) !== 'C' || abs.charAt(1) !== ':') return 3;
      return isDir(abs) ? 0 : 3;
    },
    // Get{Private,}Profile{String,Int,Section}: answered from the .ini file
    // the guest sees (wine-assembly lib/storage.js ini_read_result). Was every
    // read's default, so Winamp never saw the winamp.ini it ships with and
    // opened its first-run "User information" dialog over the player.
    // kind 0 string (a NULL app or key lists the section or key names),
    // 1 int, 2 section lines: app/key/default/file are wasm addresses.
    // Kinds 3 string, 4 int, 5 section, 6 string (a struct's staged copy)
    // pass guest addresses instead; 7 string and 8 int are the default
    // profile (win.ini): guest app/key/default, the file name a wasm
    // address. A guest that sent 4 to a host knowing only 1 got 0 back for
    // every GetPrivateProfileInt: Minesweeper read Color=0 and drew its
    // black-and-white bitmaps.
    ini_read_result: function (kind, appWA, keyWA, def, bufGA, size, fileWA, wide, resultWA) {
      var g = kind >= 3, rd = g ? readGuestText : readWide;
      var ini = iniResolve(kind === 7 || kind === 8 ? readWide(fileWA, wide) : rd(fileWA, wide)), result = 0;
      var app = appWA ? rd(appWA, wide) : null, sec = app === null ? null : ini[iniName(ini, app)];
      if (kind === 1 || kind === 4 || kind === 8) {
        var k = sec && iniName(sec, keyWA ? rd(keyWA, wide) : ''), v = k ? parseInt(iniUnquote(sec[k]), 10) : NaN;
        result = isNaN(v) ? def | 0 : v;
      } else if (kind === 2 || kind === 5) {
        result = writeMulti(bufGA, sec ? Object.keys(sec).map(function (k) { return k + '=' + sec[k]; }) : [], size, wide);
      } else if (kind !== 0 && kind !== 3 && kind !== 6 && kind !== 7) {
        throw new Error('ini_read_result: unknown kind ' + kind);
      } else if (app === null) {
        result = writeMulti(bufGA, Object.keys(ini), size, wide);
      } else if (!keyWA) {
        result = writeMulti(bufGA, sec ? Object.keys(sec) : [], size, wide);
      } else {
        var key = sec && iniName(sec, rd(keyWA, wide));
        result = writeText(bufGA, key ? iniUnquote(sec[key]) : def ? rd(def, wide) : '', size, wide);
      }
      self.dv.setInt32(resultWA >>> 0, result, true);
      return 0;
    },
    // The older single-purpose reads (wasm addresses, the buffer a guest
    // address): the ICM codec lookup and Win16 driver names still call
    // ini_get_string directly.
    ini_get_string: function (appWA, keyWA, defWA, bufGA, size, fileWA, wide) {
      var ini = iniResolve(readWide(fileWA, wide));
      if (!appWA) return writeMulti(bufGA, Object.keys(ini), size, wide);
      var sec = ini[iniName(ini, readWide(appWA, wide))];
      if (!keyWA) return writeMulti(bufGA, sec ? Object.keys(sec) : [], size, wide);
      var key = sec && iniName(sec, readWide(keyWA, wide));
      return writeText(bufGA, key ? iniUnquote(sec[key]) : defWA ? readWide(defWA, wide) : '', size, wide);
    },
    ini_get_int: function (appWA, keyWA, def, fileWA, wide) {
      var ini = iniResolve(readWide(fileWA, wide)), sec = ini[iniName(ini, readWide(appWA, wide))];
      var k = sec && iniName(sec, readWide(keyWA, wide)), v = k ? parseInt(iniUnquote(sec[k]), 10) : NaN;
      return isNaN(v) ? def | 0 : v;
    },
    ini_get_section: function (appWA, bufGA, size, fileWA, wide) {
      var ini = iniResolve(readWide(fileWA, wide)), sec = ini[iniName(ini, readWide(appWA, wide))];
      return writeMulti(bufGA, sec ? Object.keys(sec).map(function (k) { return k + '=' + sec[k]; }) : [], size, wide);
    },
    // Readiness for a profile read: every file this host serves is already
    // in memory (the VFS has no pending reads), so it is always ready.
    ini_prepare_read: function () { return 0; },
    // WritePrivateProfileString: TRUE/FALSE. A NULL key drops the section, a
    // NULL value the key. The file is rewritten in the session's overlay.
    // `wide` bit 0 = UTF-16; 2 = every string a guest address
    // (WritePrivateProfileString{A,W}); 4 = WriteProfileString: guest
    // app/key/value, the win.ini name a wasm address; neither = all wasm.
    ini_write_string: function (appWA, keyWA, valueWA, fileWA, mode) {
      var wide = mode & 1, rd = mode & 6 ? readGuestText : readWide;
      var file = mode & 4 ? readWide(fileWA, wide) : rd(fileWA, wide), app = rd(appWA, wide), ini = iniResolve(file);
      var name = iniName(ini, app);
      if (!keyWA) return iniWriteSection(file, app, null) === 0 ? 1 : 0;
      var sec = name ? ini[name] : {}, key = iniName(sec, rd(keyWA, wide)) || rd(keyWA, wide);
      if (!valueWA) delete sec[key]; else sec[key] = rd(valueWA, wide);
      return iniWriteSection(file, app, Object.keys(sec).map(function (k) { return k + '=' + sec[k]; })) === 0 ? 1 : 0;
    },
    // WritePrivateProfileSection: a Win32 error code (the guest owns the BOOL).
    ini_write_section: function (appWA, stringsWA, fileWA, wide) {
      if (!appWA && !stringsWA && !fileWA) return 0;
      if (!appWA || !fileWA) return 87;
      var entries = null;
      if (stringsWA) {
        entries = []; mem();
        var cw = wide ? 2 : 1, pos = stringsWA >>> 0, line = '';
        for (var n = 0; n < 65535; n++, pos += cw) {
          var ch = wide ? self.dv.getUint16(pos, true) : self.dv.getUint8(pos);
          if (ch) line += String.fromCharCode(ch);
          else if (!line) break;
          else { entries.push(line); line = ''; }
        }
      }
      return iniWriteSection(readWide(fileWA, wide), readWide(appWA, wide), entries);
    },
  };

  // Files: a read-only view of opts.readFile plus the exe itself. Enough for
  // games that reopen their own exe or read a data file next to it.
  function guestPath(p, wide) {
    var s = '';
    if (wide) { mem(); for (var i = 0; i < 520; i += 2) { var c = self.dv.getUint16((p >>> 0) + i, true); if (!c) break; s += String.fromCharCode(c); } }
    else s = readStr(p, 520);
    return s;
  }
  function lookupFile(path) {
    var key = path.toUpperCase().replace(/\//g, '\\');
    var base = key.split('\\').pop();
    var abs = fullPath(path).toUpperCase();
    // A deleted file stays gone, though the app's cache still holds it.
    if (self.deleted[abs]) return null;
    if (self.files[key]) return self.files[key];
    if (self.files[abs]) return self.files[abs];
    if (self.files[base] && !self.deleted[self.files[base].path]) return self.files[base];
    if (opts.readFile) {
      var bytes = opts.readFile(base, path);
      // Cached under the path asked for: two directories may hold files of
      // the same name (a catalog app's data tree).
      if (bytes) {
        var saved = persist && persist.has && persist.has(abs);
        self.files[key] = { bytes: bytes, path: abs, name: saved ? abs.split('\\').pop().toLowerCase() : null };
        return self.files[key];
      }
    }
    return null;
  }
  // The VFS around self.files (wine-assembly lib/filesystem.js VirtualFS):
  // directories are Win98's own, the ones CreateDirectory made and every
  // parent of a known file; an entry carries its attributes and FILETIMEs.
  ['C:\\WINDOWS', 'C:\\WINDOWS\\SYSTEM', 'C:\\WINDOWS\\TEMP', 'C:\\WINDOWS\\DESKTOP',
    'C:\\WINDOWS\\APPLICATION DATA', 'C:\\WINDOWS\\START MENU', 'C:\\WINDOWS\\START MENU\\PROGRAMS',
    'C:\\WINDOWS\\START MENU\\PROGRAMS\\STARTUP'].forEach(function (d) { self.dirs[d] = 1; });
  function parentOf(absU) { var i = absU.replace(/\\+$/, '').lastIndexOf('\\'); return i > 0 ? absU.slice(0, i) : absU; }
  function isDir(absU) {
    absU = absU.replace(/\\+$/, '');
    if (/^[A-Z]:$/.test(absU) || self.dirs[absU]) return true;
    return !self.deleted[absU] && listDir(absU).length > 0;
  }
  function ensureDirs(absU) {
    for (var d = absU.replace(/\\+$/, ''); !/^[A-Z]:$/.test(d) && d.indexOf('\\') > 0; d = parentOf(d)) {
      self.dirs[d] = 1; delete self.deleted[d];
    }
  }
  // FILETIME of now, as {lo, hi} (100 ns since 1601) without BigInt.
  function fileTimeNow() {
    var t = Date.now() + 11644473600000, a = t % 65536, p = Math.floor(t / 65536) * 10000;
    var low = (p % 65536) * 65536 + a * 10000;
    return { lo: low % 4294967296 >>> 0, hi: Math.floor(p / 65536) + Math.floor(low / 4294967296) >>> 0 };
  }
  function times(f) {
    if (!f.wt) { var n = fileTimeNow(); f.ct = f.ct || n; f.at = f.at || n; f.wt = n; }
    return [f.ct, f.at, f.wt];
  }
  function touch(f) { times(f); f.wt = f.at = fileTimeNow(); }
  function newEntry(abs) {
    var f = { bytes: new Uint8Array(0), attrs: 0x80, path: abs.toUpperCase(), name: abs.split('\\').pop() };
    times(f);
    return f;
  }
  // Access masks as the web's fileAccessMask: generic rights to file rights.
  function fileAccessMask(access) {
    var m = access & 0x0fffffff;
    if (access & 0x80000000) m |= 0x00120089;
    if (access & 0x40000000) m |= 0x00120116;
    if (access & 0x20000000) m |= 0x001200a0;
    if (access & 0x10000000) m |= 0x001f01ff;
    return m >>> 0;
  }
  function dropLocks(o) {
    (o.locks || []).forEach(function (l) { var ls = l.file.locks, i = ls ? ls.indexOf(l) : -1; if (i >= 0) ls.splice(i, 1); });
    o.locks = [];
  }
  // Files kept past the session: the guest paths a catalog app lists in
  // persistFiles (wine-assembly lib/vfs-persistence.js, which keeps them in
  // localStorage). opts.persist (or opts.readFile.persist, from
  // lib/_wine_apps.js fileReader) = {match(absU), list(), write(absU, bytes),
  // remove(absU)}; the reader then serves the saved copy. A changed file is
  // written when its last handle closes, on FlushFileBuffers, 2 s after the
  // first unsaved change and when the guest stops; the web flushes on the
  // next microtask, which here would rewrite a save file per WriteFile.
  var persist = opts.persist || (opts.readFile && opts.readFile.persist) || null;
  var persistPending = {}, persistAt = 0;
  function persistMark(f, gone) {
    if (!persist || !f.path || !persist.match(f.path)) return;
    f.persistDirty = !gone;
    persistPending[f.path] = gone ? null : f;
    if (!persistAt) persistAt = Date.now();
  }
  function persistFlush() {
    var pend = persistPending;
    persistPending = {}; persistAt = 0;
    for (var k in pend) {
      var f = pend[k];
      try {
        if (!f || self.deleted[k]) persist.remove(k);
        else if (!f.bytes.lazy) { persist.write(k, f.bytes); f.persistDirty = false; }
      } catch (e) { log('[wine] saving ' + k + ' failed: ' + (e && e.message || e)); }
    }
  }
  self.persistFlush = function () { if (persist) persistFlush(); };
  // Profile files. A bare name is C:\Windows\<name>, else the first file of
  // that name; sections and keys match without case; a value keeps its text
  // and loses one pair of quotes only when read as a value (Moorhuhn 3 writes
  // Version="1").
  function readWide(wa, wide) { return wa ? guestPath(wa, wide) : ''; }
  // A string at a guest address, read byte by byte through the guest's own
  // mapping (wine-assembly storage.js iniReadGuestString: 260 code units, a
  // WCHAR may straddle two mappings).
  function readGuestText(ga, wide) {
    if (!ga) return '';
    var e = self.exports, s = '', cw = wide ? 2 : 1;
    for (var i = 0; i < 260; i++) {
      var a = (ga + i * cw) >>> 0, c = e.guest_read8(a) | (wide ? e.guest_read8((a + 1) >>> 0) << 8 : 0);
      if (!c) break;
      s += String.fromCharCode(c);
    }
    return s;
  }
  function iniPath(name) { return /[\\\/:]/.test(name) ? fullPath(name) : 'C:\\WINDOWS\\' + name; }
  function iniBytes(name) {
    var f = lookupFile(iniPath(name)) || (/[\\\/:]/.test(name) ? null : lookupFile(name));
    var b = f && f.bytes;
    return b && b.lazy ? b.subarray(0, Math.min(b.length, 1 << 20)) : b || null;
  }
  function iniText(b) {
    var t = '', i;
    if (b[0] === 0xff && b[1] === 0xfe) for (i = 2; i + 1 < b.length; i += 2) t += String.fromCharCode(b[i] | b[i + 1] << 8);
    else for (i = 0; i < b.length; i++) t += String.fromCharCode(b[i]);
    return t;
  }
  function iniParse(text) {
    var out = {}, cur = null, lines = text.split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var t = lines[i].replace(/^\uFEFF/, '').trim();
      if (!t || t.charAt(0) === ';' || t.charAt(0) === '#') continue;
      var m = /^\[([^\]]+)\]$/.exec(t);
      if (m) { cur = m[1]; if (!out[cur]) out[cur] = {}; continue; }
      var eq = t.indexOf('=');
      if (cur && eq >= 0) out[cur][t.slice(0, eq).trim()] = t.slice(eq + 1).trim();
    }
    return out;
  }
  function iniName(obj, name) {
    if (!obj) return null;
    var want = String(name || '').toLowerCase();
    for (var k in obj) if (k.toLowerCase() === want) return k;
    return null;
  }
  function iniUnquote(v) {
    var q = v.charAt(0);
    return v.length > 1 && (q === '"' || q === "'") && v.charAt(v.length - 1) === q ? v.slice(1, -1) : v;
  }
  // The web's defaults for the MCI device names, so mciSendString finds them.
  function iniResolve(name) {
    var b = iniBytes(name), ini = b ? iniParse(iniText(b)) : {};
    var base = name.toLowerCase().replace(/\//g, '\\').split('\\').pop(), sec, n;
    if (base === 'system.ini') {
      n = iniName(ini, 'mci') || 'mci'; sec = ini[n] = ini[n] || {};
      if (!iniName(sec, 'waveaudio')) sec.waveaudio = 'mciwave.drv';
      if (!iniName(sec, 'sequencer')) sec.sequencer = 'mciseq.drv';
    } else if (base === 'win.ini') {
      n = iniName(ini, 'MCI Extensions') || 'MCI Extensions'; sec = ini[n] = ini[n] || {};
      var ext = { mid: 'Sequencer', midi: 'Sequencer', rmi: 'Sequencer', wav: 'WaveAudio' };
      for (var x in ext) if (!iniName(sec, x)) sec[x] = ext[x];
    }
    return ini;
  }
  // Replace (entries) or drop (null) one section, keeping the rest of the
  // file's lines as written. -> Win32 error code.
  function iniWriteSection(name, app, entries) {
    var b = iniBytes(name), text = b ? iniText(b) : '', out = [], replacing = false, found = false;
    var lines = text ? text.split(/\r?\n/) : [];
    for (var i = 0; i < lines.length; i++) {
      var h = /^\[([^\]]+)\]$/.exec(lines[i].trim());
      if (h) {
        replacing = h[1].toLowerCase() === app.toLowerCase();
        if (replacing) { if (!found && entries) out.push.apply(out, ['[' + h[1] + ']'].concat(entries)); found = true; }
      }
      if (!replacing) out.push(lines[i]);
    }
    if (!found && entries) out.push.apply(out, ['[' + app + ']'].concat(entries));
    var s = out.join('\r\n'), uni = b && b[0] === 0xff && b[1] === 0xfe;
    var bytes = new Uint8Array(uni ? 2 + s.length * 2 : s.length);
    if (uni) { bytes[0] = 0xff; bytes[1] = 0xfe; }
    for (var j = 0; j < s.length; j++) {
      var c = s.charCodeAt(j);
      if (uni) { bytes[2 + j * 2] = c & 0xff; bytes[3 + j * 2] = c >>> 8; } else bytes[j] = c <= 255 ? c : 63;
    }
    var f = lookupFile(iniPath(name)) || (/[\\\/:]/.test(name) ? null : lookupFile(name));
    if (f) { f.bytes = bytes; fsRebind(f); } else self.files[iniPath(name).toUpperCase()] = { bytes: bytes };
    return 0;
  }
  // GetProfileString's buffers: the text (cut to size - 1) and a NUL;
  // a list adds a NUL after each entry and one more at the end.
  function writeText(ga, str, size, wide) {
    if (!ga || size <= 0) return 0;
    var n = Math.min(str.length, size - 1), cw = wide ? 2 : 1, e = self.exports;
    for (var i = 0; i <= n; i++) {
      var c = i < n ? str.charCodeAt(i) : 0;
      e.guest_write8((ga >>> 0) + i * cw, c & 0xff);
      if (wide) e.guest_write8((ga >>> 0) + i * cw + 1, c >>> 8);
    }
    return n;
  }
  function writeMulti(ga, entries, size, wide) {
    if (!ga || size <= 0) return 0;
    if (size === 1) { writeText(ga, '', 1, wide); return 0; }
    var v = entries.length ? entries.join('\0') + '\0' : '';
    var n = v.length + 1 > size ? size - 2 : v.length;
    writeText(ga, v.slice(0, n), n + 1, wide);
    writeText((ga >>> 0) + (n + 1) * (wide ? 2 : 1), '', 1, wide);
    return n;
  }
  // CreateFile (wine-assembly lib/filesystem.js createFileResult). Writes go
  // to an in-memory overlay that lasts the session: a program that creates
  // its save or config file (NFS3's player*.spc) finds it again; a path the
  // catalog lists in persistFiles is also saved to disk (see persist below).
  // disp: 1 CREATE_NEW, 2 CREATE_ALWAYS, 3 OPEN_EXISTING, 4 OPEN_ALWAYS,
  // 5 TRUNCATE_EXISTING. -> {h, err}: an existing file opened by
  // CREATE_ALWAYS / OPEN_ALWAYS succeeds with ERROR_ALREADY_EXISTS (183);
  // a miss is ERROR_FILE_NOT_FOUND, or ERROR_PATH_NOT_FOUND (3) when the
  // directory is missing too; a directory is ERROR_ACCESS_DENIED (Myth reads
  // that as "exists").
  function createFile(path, access, disp) {
    var f = lookupFile(path), full = fullPath(path), abs = full.toUpperCase(), rights = fileAccessMask(access);
    if (disp < 1 || disp > 5) return { h: -1, err: 87 };
    if (disp === 5 && !(rights & 2)) return { h: -1, err: 5 };
    if (/^[\\\/]{2}\.[\\\/]/.test(path)) return { h: -1, err: 2 };   // \\.\DEVICE
    if (!f && isDir(abs)) return { h: -1, err: 5 };
    var exists = !!f;
    if (disp === 1 && exists) return { h: -1, err: 80 };                // ERROR_FILE_EXISTS
    if (!exists && (disp === 3 || disp === 5)) {
      if (!self.stubsHit['miss:' + path]) { self.stubsHit['miss:' + path] = 1; log('[wine] open miss ' + path); }
      return { h: -1, err: isDir(parentOf(abs)) ? 2 : 3 };
    }
    if (!exists) {
      f = self.files[abs] = newEntry(full);
      delete self.deleted[abs];
      ensureDirs(parentOf(abs));
    } else if (disp === 2 || disp === 5) {
      // Truncation keeps the file's identity (other handles see it).
      if (f.bytes.lazy) return { h: -1, err: 5 };
      f.bytes = new Uint8Array(0); touch(f); fsRebind(f);
    }
    if (!f.path) f.path = abs;
    if (disp !== 3) persistMark(f);
    var h = self.nextHandle++;
    self.handles[h] = { file: f, pos: 0, access: access >>> 0, refs: 1 };
    fsAttach(h, self.handles[h]);
    return { h: h, err: exists && (disp === 2 || disp === 4) ? 183 : 0 };
  }
  // The read side of an open file in C (env.wine.fs, engine/wine/wine_fs.c):
  // a guest thread's ReadFile / SetFilePointer / GetFileSize on it never
  // waits for this thread (NFS II SE streams its music on its sound
  // thread). C keeps the position (the record's pos is an accessor) and a
  // reference to the bytes; whatever replaces f.bytes calls fsRebind(f).
  // Not for a streamed (lazy) file. Without env.wine.fs all of it is JS.
  var NF = opts.native && opts.native.fs || null;
  function fsAttach(h, o) {
    var b = o.file.bytes;
    if (!NF || !(b instanceof Uint8Array) || !NF.attach(h, b)) return;
    (o.file.nativeHandles = o.file.nativeHandles || []).push(h);
    Object.defineProperty(o, 'pos', { configurable: true, enumerable: true,
      get: function () { return NF.pos(h); }, set: function (v) { NF.setPos(h, v); } });
  }
  function fsPlain(h, o, pos) {
    Object.defineProperty(o, 'pos', { configurable: true, enumerable: true, writable: true, value: pos });
  }
  function fsRebind(f) {
    if (!NF || !f || !f.nativeHandles) return;
    f.nativeHandles = f.nativeHandles.filter(function (h) {
      var o = self.handles[h];
      if (!o || o.file !== f) return false;
      var pos = NF.pos(h);
      if (f.bytes instanceof Uint8Array && NF.rebind(h, f.bytes)) return true;
      NF.detach(h); fsPlain(h, o, pos);
      return false;
    });
  }
  function fsDetach(h, o) {
    if (!NF || !o.file.nativeHandles || o.file.nativeHandles.indexOf(h) < 0) return;
    fsPlain(h, o, NF.detach(h));
    o.file.nativeHandles = o.file.nativeHandles.filter(function (x) { return x !== h; });
  }
  // (path, access, disposition, flags and attributes, wide): the web's
  // order, as fs_create_file_result / fs_create_legacy_file.
  imports.fs_create_file = function (pathP, access, disp, flags, wide) {
    return createFile(guestPath(pathP, wide & 1), access, disp).h;
  };
  // _lopen/_lcreat: the same open, under a 16-bit HFILE (ours start at
  // 0x100, inside it). VBRUN100 reads the task's own exe this way.
  imports.fs_create_legacy_file = function (pathWA, access, creation, flagsAttrs, wide) {
    var h = imports.fs_create_file(pathWA, access, creation, flagsAttrs, wide);
    return h > 0 && h < 0xffff ? h : -1;
  };
  // Every read here completes in the call: never "park and retry".
  imports.fs_read_pending = function () { return 0; };
  // Buffer and byte-count pointers are guest addresses: translate them a
  // page at a time (sparse VirtualAlloc backings are not contiguous in wasm
  // memory; wine-assembly lib/filesystem.js guestChunk does the same).
  imports.fs_read_file = function (h, bufGA, n, nReadGA) {
    var o = self.handles[h]; if (!o) return 0;
    var e = self.exports, u8 = mem(), b = o.file.bytes;
    var take = Math.max(0, Math.min(n >>> 0, b.length - o.pos));
    var done = 0, ga = bufGA >>> 0;
    while (done < take) {
      var chunk = Math.min(take - done, 4096 - ((ga + done) & 4095));
      u8.set(b.subarray(o.pos + done, o.pos + done + chunk), e.guest_to_wasm(ga + done) >>> 0);
      done += chunk;
    }
    o.pos += take;
    if (nReadGA) e.guest_write32(nReadGA >>> 0, take);
    return 1;
  };
  // The *_result variants return a Win32 error code (0 = success) and pass
  // the value out through a wasm address (wine-assembly lib/filesystem.js).
  imports.fs_create_file_result = function (pathWA, access, creation, flags, wide, resultWA) {
    var r = createFile(guestPath(pathWA, wide & 1), access, creation);
    self.dv.setInt32(resultWA >>> 0, r.h, true);
    return r.err;
  };
  imports.fs_read_file_result = function (h, bufGA, n, nReadGA) {
    return imports.fs_read_file(h, bufGA, n, nReadGA) ? 0 : 6;   // ERROR_INVALID_HANDLE
  };
  imports.fs_seek_result = function (h, low, highGA, method, resultWA) {
    var pos = imports.fs_set_file_pointer(h, low, method);
    self.dv.setUint32(resultWA >>> 0, pos >>> 0, true);
    if (pos === -1) return 6;
    if (highGA) self.exports.guest_write32(highGA >>> 0, 0);
    return 0;
  };
  // A duplicated handle shares its record (and so the seek position) with
  // the original; the record's locks go when its last handle closes. A
  // persisted file is saved when its last handle closes.
  imports.fs_close_handle = function (h) {
    var o = self.handles[h];
    if (o) {
      delete self.handles[h];
      fsDetach(h, o);
      if (--o.refs <= 0) { dropLocks(o); if (o.file.persistDirty) persistFlush(); }
      return 1;
    }
    if (self.mappings[h]) { delete self.mappings[h]; return 1; }
    if (self.watches && self.watches[h >>> 0]) { delete self.watches[h >>> 0]; return 1; }
    return 0;
  };

  // File mappings (wine-assembly lib/filesystem.js, the copy path): a view is
  // guest_map_alloc'd and filled from the file or the pagefile section; a
  // writable view is copied back on FlushViewOfFile/UnmapViewOfFile. Named
  // sections are found again by name (RollerCoaster Tycoon maps its
  // scenarios, Moorhuhn publishes a named section). No async provider reads:
  // a lazy file is materialized through its own subarray.
  self.mappings = {};
  var sections = {}, views = {};
  function finishTo(resultWA, value, err) {
    if (resultWA == null) return value;
    self.dv.setUint32(resultWA >>> 0, value >>> 0, true);
    return err | 0;
  }
  function mapHandle(sec) { var h = self.nextHandle++; self.mappings[h] = sec; return h; }
  imports.fs_create_file_mapping = function (hFile, protect, sizeHi, sizeLo, nameWA, resultWA) {
    var name = nameWA ? readStr(nameWA, 260).toLowerCase() : '';
    var prot = protect & 0xff, writable = prot === 4 || prot === 0x40;
    if (sizeHi) return finishTo(resultWA, 0, 87);
    if (name && sections[name]) return finishTo(resultWA, mapHandle(sections[name]), 183);  // ERROR_ALREADY_EXISTS
    var sec;
    if ((hFile >>> 0) === 0xFFFFFFFF) {
      if (!(sizeLo >>> 0)) return finishTo(resultWA, 0, 87);
      sec = { anon: new Uint8Array(sizeLo >>> 0), writable: writable, size: sizeLo >>> 0 };
    } else {
      var o = self.handles[hFile];
      if (!o) return finishTo(resultWA, 0, 6);
      var f = o.file, size = (sizeLo >>> 0) || f.bytes.length;
      if (!size) return finishTo(resultWA, 0, 1006);     // ERROR_FILE_INVALID
      if (size > f.bytes.length) {
        if (!writable || f.bytes.lazy) return finishTo(resultWA, 0, 5);
        var nb = new Uint8Array(size); nb.set(f.bytes); f.bytes = nb; fsRebind(f);
      }
      sec = { file: f, writable: writable, size: size };
    }
    if (name) sections[name] = sec;
    return finishTo(resultWA, mapHandle(sec), 0);
  };
  imports.fs_create_file_mapping_result = function (hFile, protect, sizeHi, sizeLo, nameWA, resultWA) {
    return imports.fs_create_file_mapping(hFile, protect, sizeHi, sizeLo, nameWA, resultWA);
  };
  // In one process an unclaimed name genuinely does not exist: 0 + ERROR_FILE_NOT_FOUND.
  imports.fs_open_file_mapping = function (nameWA, access, inherit, wide, resultWA) {
    var name = nameWA ? (wide ? guestPath(nameWA, 1) : readStr(nameWA, 260)).toLowerCase() : '';
    if (!name) return finishTo(resultWA, 0, 87);
    return sections[name] ? finishTo(resultWA, mapHandle(sections[name]), 0) : finishTo(resultWA, 0, 2);
  };
  imports.fs_open_file_mapping_result = function (nameWA, access, inherit, wide, resultWA) {
    return imports.fs_open_file_mapping(nameWA, access, inherit, wide, resultWA);
  };
  function copyToGuest(ga, src) {
    var e = self.exports, u8 = mem();
    for (var done = 0; done < src.length;) {
      var chunk = Math.min(src.length - done, 4096 - ((ga + done) & 4095));
      u8.set(src.subarray(done, done + chunk), e.guest_to_wasm(ga + done) >>> 0);
      done += chunk;
    }
  }
  function syncView(base, from, span) {
    var v = views[base];
    if (!v || !(v.access & 2) || !v.sec.writable) return;
    var e = self.exports, u8 = mem(), dst = v.sec.anon || v.sec.file.bytes;
    if (dst.lazy) return;
    for (var done = 0, ga = from >>> 0; done < span;) {
      var chunk = Math.min(span - done, 4096 - ((ga + done) & 4095)), wa = e.guest_to_wasm(ga + done) >>> 0;
      dst.set(u8.subarray(wa, wa + chunk), v.offset + (ga - base) + done);
      done += chunk;
    }
  }
  imports.fs_map_view_of_file = function (hMapping, access, offHi, offLo, size, threadId, resultWA) {
    var sec = self.mappings[hMapping], e = self.exports;
    if (!sec) return finishTo(resultWA, 0, 6);
    if (!(access & 7) || ((access & 2) && !sec.writable) || offHi) return finishTo(resultWA, 0, 87);
    var off = offLo >>> 0;
    if (off % 65536) return finishTo(resultWA, 0, 87);
    var n = (size >>> 0) || (sec.size - off);
    if (n <= 0 || off >= sec.size || n > sec.size - off) return finishTo(resultWA, 0, 87);
    var alloc = e.guest_map_alloc || e.guest_alloc, ga = alloc(n) >>> 0;
    if (!ga) return finishTo(resultWA, 0, 8);
    var data = sec.anon || sec.file.bytes;
    copyToGuest(ga, data.subarray(off, Math.min(off + n, data.length)));
    views[ga] = { sec: sec, offset: off, size: n, access: access >>> 0 };
    return finishTo(resultWA, ga, 0);
  };
  imports.fs_map_view_of_file_result = function (hMapping, access, offHi, offLo, size, resultWA, threadId) {
    return imports.fs_map_view_of_file(hMapping, access, offHi, offLo, size, threadId, resultWA);
  };
  imports.fs_unmap_view = function (base) {
    base >>>= 0;
    var v = views[base], e = self.exports;
    if (!v) return 0;
    syncView(base, base, v.size);
    delete views[base];
    if (e.guest_map_free) e.guest_map_free(base);
    return 1;
  };
  imports.fs_flush_view = function (addr, bytes) {
    addr >>>= 0; bytes >>>= 0;
    for (var k in views) {
      var base = +k, v = views[k];
      if (addr < base || addr >= base + v.size) continue;
      syncView(base, addr, bytes ? Math.min(bytes, base + v.size - addr) : base + v.size - addr);
      return 1;
    }
    return 0;
  };

  // mciSendString: the web's device table (lib/host-audio.js
  // _mciStringCommand). A sequencer (type sequencer, "sequencer!file", or a
  // .mid / .midi / .rmi element) plays through lib/_wine_midi.js when the
  // host has a synth; every other device opens under its alias without
  // playback, play/stop/close succeed and "status" answers stopped/0.
  // Half-Life's launcher opens its intro AVI this way and stops with "Could
  // not open MCI file for playback" when open fails.
  var mci = { next: 1, devices: {}, aliases: {} };
  function mciTokens(cmd) {
    var out = [], re = /"([^"]*)"|(\S+)/g, m;
    while ((m = re.exec(cmd))) out.push(m[1] != null ? m[1] : m[2]);
    return out;
  }
  // The web's _mciSplitCompound + extension rule: -> {type, element}.
  var MCI_COMPOUND = { sequencer: 1, waveaudio: 1, waveformaudio: 1, cdaudio: 1, avivideo: 1 };
  function mciElement(type, element) {
    var bang = element.indexOf('!');
    if (bang > 0 && MCI_COMPOUND[element.slice(0, bang).toLowerCase()] && element.length > bang + 1)
      return { type: type || element.slice(0, bang).toLowerCase(), element: element.slice(bang + 1) };
    if (!type && /\.(mid|midi|rmi)$/i.test(element)) type = 'sequencer';
    return { type: type, element: element };
  }
  // A sequencer device: the file from the guest's view, parsed by the synth.
  function mciSeq(el) {
    var A = self.audio && self.audio.midi;
    if (!A || el.type !== 'sequencer') return null;
    var f = el.element ? lookupFile(el.element) : null;
    return A.seqOpen(f && f.bytes, el.element);
  }
  function mciDrop(id) {
    var dev = mci.devices[id];
    if (dev && dev.seq) self.audio.midi.seqClose(dev.seq);
    for (var a in mci.aliases) if (mci.aliases[a] === id) delete mci.aliases[a];
    delete mci.devices[id];
  }
  function mciRet(retWA, retLen, v) {
    if (!retWA || !retLen) return;
    var m = mem(), n = Math.min(v.length, (retLen >>> 0) - 1);
    for (var i = 0; i < n; i++) m[(retWA >>> 0) + i] = v.charCodeAt(i);
    m[(retWA >>> 0) + n] = 0;
  }
  imports.mci_string = function (cmdWA, retWA, retLen) {
    var cmd = cmdWA ? readStr(cmdWA, 512).trim() : '';
    if (!cmd) return 0;
    var t = mciTokens(cmd), lower = t.map(function (s) { return s.toLowerCase(); }), verb = lower[0];
    function after(name) { var i = lower.indexOf(name); return i >= 0 && i + 1 < t.length ? t[i + 1] : ''; }
    if (verb === 'open') {
      if (lower[1] === 'cdaudio' || after('type').toLowerCase() === 'cdaudio') return 0x114;  // MCIERR_DEVICE_NOT_READY
      var type = after('type').toLowerCase(), named = lower[1] === 'sequencer' || lower[1] === 'waveaudio';
      if (!type && named) type = lower[1];
      var el = mciElement(type, named || lower[1] === 'type' || lower[1] === 'alias' ? '' : t[1] || '');
      var id = mci.next++;
      mci.devices[id] = { element: el.element, type: el.type, seq: mciSeq(el) };
      mci.aliases[(after('alias') || String(id)).toLowerCase()] = id;
      return 0;
    }
    var name = (t[1] || '').toLowerCase();
    if (verb === 'close' && name === 'all') { for (var k in mci.devices) if (!mci.devices[k].cmd) mciDrop(+k); return 0; }
    var dev = mci.aliases[name] || (Number(name) >>> 0), d = mci.devices[dev];
    if (!d) return 0x106;   // MCIERR_INVALID_DEVICE_ID
    if (verb === 'close') mciDrop(dev);
    else if (d.seq) {
      var r = self.audio.midi.seqString(d.seq, t, lower, dev);
      if (r.ret != null) mciRet(retWA, retLen, r.ret);
      return r.err;
    } else if (verb === 'status') mciRet(retWA, retLen, lower.indexOf('mode') >= 0 ? 'stopped' : lower.indexOf('tracks') >= 0 ? '1' : '0');
    return 0;
  };
  // The mciSendCommand side of the same table: MCI_OPEN makes a device (its
  // id is the answer, 0 = failure), MCI_GETDEVCAPS answers like the web, a
  // sequencer plays, everything else succeeds without playing. The guest
  // hands the program the lowest free slot of its own table (1..15) for each
  // device opened this way; the same slot is kept here, because it is the
  // device id MM_MCINOTIFY carries.
  function mciSlot() {
    var used = {};
    for (var k in mci.devices) if (mci.devices[k].cmd) used[mci.devices[k].slot] = 1;
    for (var s = 1; s < 16; s++) if (!used[s]) return s;
    return 0;
  }
  function mciOpen(typeWA, elemWA, flags, wide) {
    var rd = function (wa) { return wide ? guestPath(wa, 1) : readStr(wa, 260); };
    var type = (flags & 0x1000) === 0 && typeWA ? rd(typeWA).toLowerCase() : String(typeWA >>> 0);
    if (type === 'cdaudio' || type === '516') return 0;
    if ((flags & 0x1000) && ((typeWA >>> 0) & 0xFFFF) === 523) type = 'sequencer';   // MCI_DEVTYPE_SEQUENCER
    var element = elemWA ? rd(elemWA) : '';
    // A file name in the type field (no element): the web's rule.
    if (!element && /\.(mid|midi|rmi|wav)$/i.test(type)) { element = type; type = ''; }
    var el = mciElement(/^\d+$/.test(type) ? '' : type, element);
    var id = mci.next++;
    mci.devices[id] = { element: el.element, type: el.type || type, cmd: true, slot: mciSlot(), seq: mciSeq(el) };
    mci.aliases[String(id)] = id;
    return id;
  }
  imports.mci_open = function (typeWA, elemWA, flags) { return mciOpen(typeWA, elemWA, flags, false); };
  imports.mci_open_w = function (typeWA, elemWA, flags) { return mciOpen(typeWA, elemWA, flags, true); };
  imports.mci_command = function (id, command, flags, paramsWA) {
    var dev = mci.devices[id >>> 0];
    command >>>= 0;
    if (!dev) return 0x101;   // MCIERR_INVALID_DEVICE_ID
    if (command === 0x080B && paramsWA) {   // MCI_GETDEVCAPS
      mem();
      var item = self.dv.getUint32((paramsWA >>> 0) + 8, true);
      var v = item === 2 || item === 5 || item === 6 || item === 8 ? 1 : item === 4 ? (dev.seq ? 0x20B : 0x20A) : 0;
      self.dv.setUint32((paramsWA >>> 0) + 4, v, true);
      return 0;
    }
    if (command === 0x0804) { mciDrop(id >>> 0); return 0; }   // MCI_CLOSE
    if (dev.seq) return self.audio.midi.seqCommand(dev.seq, command, flags >>> 0, paramsWA >>> 0, dev.slot || (id >>> 0));
    return 0;
  };
  imports.mci_get_device_id = function (nameWA) {
    var name = nameWA ? readStr(nameWA, 512).trim().toLowerCase() : '';
    return name && mci.aliases[name] || 0;
  };
  imports.fs_write_file_result = function (h, bufGA, n, nWrittenGA) {
    var o = self.handles[h]; if (!o) return 6;
    var f = o.file, e = self.exports, u8 = mem(), end = o.pos + (n >>> 0);
    if (f.bytes.lazy) return 5;   // ERROR_ACCESS_DENIED: a streamed file is read-only
    if (end > f.bytes.length) {
      var nb = new Uint8Array(Math.max(end, f.bytes.length * 2));
      nb.set(f.bytes); f.bytes = nb.subarray(0, end); fsRebind(f);
    }
    for (var done = 0, ga = bufGA >>> 0; done < (n >>> 0);) {
      var chunk = Math.min((n >>> 0) - done, 4096 - ((ga + done) & 4095)), wa = e.guest_to_wasm(ga + done) >>> 0;
      f.bytes.set(u8.subarray(wa, wa + chunk), o.pos + done);
      done += chunk;
    }
    o.pos = end;
    if (n >>> 0) { touch(f); persistMark(f); }
    if (nWrittenGA) e.guest_write32(nWrittenGA >>> 0, n >>> 0);
    return 0;
  };
  imports.fs_write_file = function (h, bufGA, n, nWrittenGA) {
    return imports.fs_write_file_result(h, bufGA, n, nWrittenGA) === 0 ? 1 : 0;
  };
  imports.fs_set_end_of_file_result = function (h) {
    var o = self.handles[h]; if (!o) return 6;
    var f = o.file;
    if (f.bytes.lazy) return 5;
    if (o.pos <= f.bytes.length) f.bytes = f.bytes.slice(0, o.pos);
    else { var nb = new Uint8Array(o.pos); nb.set(f.bytes); f.bytes = nb; }
    fsRebind(f);
    touch(f); persistMark(f);
    return 0;
  };
  imports.fs_set_end_of_file = function (h) { return imports.fs_set_end_of_file_result(h) === 0 ? 1 : 0; };
  // Directories: the current one, full paths and FindFirstFile over the
  // files the host lists (opts.listFiles: [{p: 'C:\\DIR\\NAME', n: size}],
  // a catalog app's file list) plus the files written this session.
  var cwd = (opts.cwd || 'C:\\').replace(/\\?$/, '\\');
  function writeGuest(ga, bytes) {
    var e = self.exports, u8 = mem();
    for (var done = 0; done < bytes.length;) {
      var chunk = Math.min(bytes.length - done, 4096 - ((ga + done) & 4095));
      u8.set(bytes.subarray(done, done + chunk), e.guest_to_wasm(ga + done) >>> 0);
      done += chunk;
    }
  }
  function encodeStr(str, wide) {
    var b = new Uint8Array((str.length + 1) * (wide ? 2 : 1));
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (wide) { b[2 * i] = c & 255; b[2 * i + 1] = c >> 8; } else b[i] = c < 256 ? c : 63;
    }
    return b;
  }
  function fullPath(p) {
    // Windows reads a run of separators as one: Quake 3 asks for
    // C:\\demoq3\*.pk3 (its base path C:\ plus "\demoq3").
    p = p.replace(/[\/\\]+/g, '\\');
    if (/^[A-Za-z]:\\/.test(p)) return p;
    if (p.charAt(0) === '\\') return cwd.slice(0, 2) + p;
    var parts = (cwd + p).split('\\'), out = [];
    for (var i = 0; i < parts.length; i++) {
      if (parts[i] === '.' || (parts[i] === '' && i > 0)) continue;
      if (parts[i] === '..') { if (out.length > 1) out.pop(); continue; }
      out.push(parts[i]);
    }
    return out.join('\\');
  }
  imports.fs_get_current_directory = function (bufSize, bufGA, wide) {
    var c = cwd.length > 3 ? cwd.slice(0, -1) : cwd;
    if ((bufSize >>> 0) <= c.length) return c.length + 1;
    writeGuest(bufGA >>> 0, encodeStr(c, wide & 1));
    return c.length;
  };
  imports.fs_get_full_path_name = function (fileWA, bufSize, bufGA, filePartGA, wide) {
    var f = guestPath(fileWA, wide & 1);
    if (!f) return 0;
    var full = fullPath(f);
    if ((bufSize >>> 0) <= full.length) return full.length + 1;
    writeGuest(bufGA >>> 0, encodeStr(full, wide & 1));
    if (filePartGA) {
      var cut = full.lastIndexOf('\\') + 1;
      self.exports.guest_write32(filePartGA >>> 0, /\\$/.test(full) ? 0 : (bufGA >>> 0) + cut * (wide & 1 ? 2 : 1));
    }
    return full.length;
  };
  function listDir(dir) {   // dir: upper-case full path without the trailing '\'
    var seen = {}, out = [];
    function add(p, n, fileName) {
      var up = p.toUpperCase();
      if (up.lastIndexOf(dir + '\\', 0) !== 0) return;
      var rest = p.slice(dir.length + 1), cut = rest.indexOf('\\');
      var name = cut < 0 ? fileName || rest : rest.slice(0, cut);
      if (!name || seen[name.toUpperCase()]) return;
      seen[name.toUpperCase()] = 1;
      out.push({ name: name, size: cut < 0 ? n : 0, dir: cut >= 0 });
    }
    // This session's files first (their size is the current one), then
    // the saved ones, then the app's; a deleted file is not listed.
    for (var k in self.files) {
      var f = self.files[k];
      if (/^[A-Z]:\\/.test(k) && !self.deleted[k]) add(k, f.bytes.length, f.name);
    }
    var list = (persist && persist.list ? persist.list() : []).concat(opts.listFiles ? opts.listFiles() : []);
    for (var i = 0; i < list.length; i++) if (!self.deleted[list[i].p.toUpperCase()]) add(list[i].p, list[i].n || 0);
    for (var d in self.dirs) if (d.length > dir.length + 1) add(d + '\\', 0);
    return out;
  }
  function globRe(pat) {
    var re = pat.toUpperCase().replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    return new RegExp('^' + (pat === '*.*' ? '.*' : re) + '$');
  }
  function fillFind(ga, ent, wide) {
    var b = new Uint8Array(wide ? 592 : 320), dv = new DataView(b.buffer);
    var f = ent.dir ? null : self.files[ent.full], t = f ? times(f) : null;
    dv.setUint32(0, ent.dir ? 0x10 : (f && f.attrs) || 0x80, true);
    if (t) for (var i = 0; i < 3; i++) { dv.setUint32(4 + i * 8, t[i].lo, true); dv.setUint32(8 + i * 8, t[i].hi, true); }
    dv.setUint32(32, ent.size >>> 0, true);
    b.set(encodeStr(ent.name, wide).subarray(0, wide ? 518 : 259), 44);
    writeGuest(ga >>> 0, b);
  }
  self.finds = {};
  imports.fs_find_first_file = function (patWA, findGA, wide) {
    var full = fullPath(guestPath(patWA, wide & 1)), cut = full.lastIndexOf('\\');
    var re = globRe(full.slice(cut + 1));
    var dirU = full.slice(0, cut).toUpperCase();
    var hits = listDir(dirU).filter(function (e) { return re.test(e.name.toUpperCase()); });
    hits.forEach(function (e) { e.full = dirU + '\\' + e.name.toUpperCase(); });
    if (!hits.length) return -1;
    var h = self.nextHandle++;
    self.finds[h] = { hits: hits, i: 1 };
    fillFind(findGA, hits[0], wide & 1);
    return h;
  };
  imports.fs_find_next_file = function (h, findGA, wide) {
    var f = self.finds[h];
    if (!f || f.i >= f.hits.length) return 0;
    fillFind(findGA, f.hits[f.i++], wide & 1);
    return 1;
  };
  imports.fs_find_close = function (h) { if (self.finds[h]) { delete self.finds[h]; return 1; } return 0; };
  // SetCurrentDirectory: any directory the file list or this session's
  // writes put something in.
  imports.fs_set_current_directory = function (pathWA, wide) {
    var full = fullPath(guestPath(pathWA, wide & 1)).replace(/\\+$/, '');
    if (!/^[A-Za-z]:$/.test(full) && !isDir(full.toUpperCase())) return 0;
    cwd = full + '\\';
    return 1;
  };
  // ReadFile at an offset (OVERLAPPED / positional): the handle's own
  // position is left where it was. Returns a Win32 error, 38 at end of file.
  imports.fs_read_file_at = function (h, bufGA, n, nReadGA, offLo, offHi) {
    var o = self.handles[h];
    if (nReadGA) self.exports.guest_write32(nReadGA >>> 0, 0);
    if (!o) return 6;
    if (offHi) return 38;
    var keep = o.pos, start = offLo >>> 0;
    o.pos = start;
    imports.fs_read_file(h, bufGA, n, nReadGA);
    var moved = o.pos !== start;
    o.pos = keep;
    return (n >>> 0) && !moved ? 38 : 0;
  };
  // GetFileSize/GetFileSizeEx: status apart from the size (0xffffffff is a
  // legal low DWORD). wine-assembly lib/filesystem.js does the same.
  imports.fs_file_size_result = function (h, lowWA, highGA) {
    var o = self.handles[h]; if (!o) return 6;   // ERROR_INVALID_HANDLE
    self.dv.setUint32(lowWA >>> 0, o.file.bytes.length >>> 0, true);
    if (highGA) self.exports.guest_write32(highGA >>> 0, 0);
    return 0;
  };
  // CRT _open (the web's fs_crt_open): the access and disposition from the
  // _O_* flags (_O_WRONLY 1, _O_RDWR 2, _O_APPEND 8, _O_CREAT 0x100,
  // _O_TRUNC 0x200, _O_EXCL 0x400), the flags kept on the handle for
  // _fdopen; _O_APPEND seeks to the end.
  imports.fs_crt_open = function (pathWA, flags) {
    if ((flags & 3) === 3 || (flags & 0xc000) === 0xc000) return -1;
    var access = flags & 2 ? 0xc0000000 : flags & 1 ? 0x40000000 : 0x80000000;
    var creation = flags & 0x100 ? (flags & 0x400 ? 1 : flags & 0x200 ? 2 : 4) : (flags & 0x200 ? 5 : 3);
    var h = imports.fs_create_file(pathWA, access, creation, 0x80, 0);
    if (h !== -1) {
      self.handles[h].crtOpenFlags = flags >>> 0;
      if (flags & 8) self.handles[h].pos = self.handles[h].file.bytes.length;
    }
    return h;
  };
  imports.fs_get_file_size = function (h) { var o = self.handles[h]; return o ? o.file.bytes.length : -1; };
  imports.fs_set_file_pointer = function (h, dist, method) {
    var o = self.handles[h]; if (!o) return -1;
    var base = method === 1 ? o.pos : method === 2 ? o.file.bytes.length : 0;
    o.pos = Math.max(0, base + (dist | 0));
    return o.pos;
  };
  // A file's attributes are what the program set (FILE_ATTRIBUTE_NORMAL
  // 0x80 until then, as the web's VFS); a directory is 0x10.
  imports.fs_get_file_attributes = function (pathP, wide) {
    var path = guestPath(pathP, wide & 1);
    if (!path) return -1;
    var f = lookupFile(path);
    if (f) return f.attrs || 0x80;
    return isDir(fullPath(path).toUpperCase()) ? 0x10 : -1;
  };
  require('_wine_fs').install(self, imports, {
    opts: opts, persist: persist, mem: mem, log: log, guestPath: guestPath, readStr: readStr,
    fullPath: fullPath, lookupFile: lookupFile, listDir: listDir, isDir: isDir, parentOf: parentOf,
    ensureDirs: ensureDirs, newEntry: newEntry, touch: touch, times: times, writeGuest: writeGuest,
    encodeStr: encodeStr, fileAccessMask: fileAccessMask, persistMark: persistMark,
    persistFlush: persistFlush, getCwd: function () { return cwd; },
  });

  function attach(w, s) {
    // A DirectDraw primary owns the window while it exists; ordinary GDI
    // surfaces (menus, chrome) must not take it back (see wine-assembly
    // lib/renderer.js attachWindowSurface).
    if (s.dd) w.ddSurface = s.id; else w.surface = s.id;
  }

  // ---- composition ------------------------------------------------------
  // RGBA frame of the whole 640x480 desktop. Hosts with a native converter
  // (env.wine.blitSurface) pass it in opts.blit; otherwise this JS path runs.
  function blitSurfaceJS(dst, dw, dh, s, dx, dy, clip) {
    var u8 = mem(), bpp = s.bpp, w = s.w, h = s.h, pal = null, i, x, y;
    var y0 = 0, y1 = h, x0 = 0, x1 = w;
    if (clip) {
      y0 = Math.max(0, clip.y - dy); y1 = Math.min(h, clip.y + clip.h - dy);
      x0 = Math.max(0, clip.x - dx); x1 = Math.min(w, clip.x + clip.w - dx);
    }
    if (bpp <= 8 && s.pal) {
      pal = [];
      for (i = 0; i < Math.min(s.palN || 256, 1 << bpp); i++) {
        var p = s.pal + i * 4;
        // DirectDraw palettes are PALETTEENTRY (r,g,b); DIB ones are RGBQUAD (b,g,r).
        pal.push(s.dd ? [u8[p], u8[p + 1], u8[p + 2]] : [u8[p + 2], u8[p + 1], u8[p]]);
      }
    }
    for (y = y0; y < y1; y++) {
      var ty = dy + y; if (ty < 0 || ty >= dh) continue;
      var row = s.bits + (s.topDown ? y : (h - 1 - y)) * s.stride;
      for (x = x0; x < x1; x++) {
        var tx = dx + x; if (tx < 0 || tx >= dw) continue;
        var r, g, b, o = (ty * dw + tx) * 4;
        if (bpp === 32 || bpp === 24) {
          var q = row + x * (bpp >> 3);
          b = u8[q]; g = u8[q + 1]; r = u8[q + 2];
        } else if (bpp === 16) {
          var v = u8[row + x * 2] | (u8[row + x * 2 + 1] << 8);
          if (s.masks && s.masks[1] === 0x7e0) { r = (v >> 11) << 3; g = ((v >> 5) & 63) << 2; b = (v & 31) << 3; }
          else { r = ((v >> 10) & 31) << 3; g = ((v >> 5) & 31) << 3; b = (v & 31) << 3; }
        } else {
          var idx;
          if (bpp === 8) idx = u8[row + x];
          else if (bpp === 4) idx = (u8[row + (x >> 1)] >> ((x & 1) ? 0 : 4)) & 15;
          else idx = (u8[row + (x >> 3)] >> (7 - (x & 7))) & 1;
          var c = pal && pal[idx] || [idx, idx, idx];
          r = c[0]; g = c[1]; b = c[2];
        }
        dst[o] = r; dst[o + 1] = g; dst[o + 2] = b; dst[o + 3] = 255;
      }
    }
  }

  // ---- menus ---------------------------------------------------------------
  // CreateWindow/SetMenu name the menu; WAT parses it from the PE resource
  // (menu_load) and paints the bar into the window surface and the open
  // dropdown into its screen-sized overlay (menu_prepare_overlay). Same calls
  // as wine-assembly lib/renderer.js _menuPaintBar / _menuPaintDropdown.
  function ensureMenu(w) {
    var e = self.exports;
    if (w.menuLoaded || !w.menuId || !e.menu_load) return;
    w.menuLoaded = true;
    if (!(e.menu_bar_count && (e.menu_bar_count(w.hwnd) | 0) > 0)) e.menu_load(w.hwnd, w.menuId);
  }
  function paintMenuBar(w) {
    var e = self.exports;
    if (w.child || !e.menu_paint_bar || !e.menu_bar_count) return;
    ensureMenu(w);
    if (!((e.menu_bar_count(w.hwnd) | 0) > 0)) return;
    var bx = (e.menu_bar_screen_x(w.hwnd) | 0) - w.x, by = (e.menu_bar_screen_y(w.hwnd) | 0) - w.y;
    var open = (e.menu_open_hwnd() | 0) === (w.hwnd | 0) ? e.menu_open_top() | 0 : -1;
    // Repainted on every composite, like the web host's drawWindow: a frame
    // repaint (WM_NCPAINT) covers the bar with the face colour.
    e.menu_paint_bar(w.hwnd, bx, by, w.w - bx * 2, open);
  }
  // The menu exports measure text in the scratch the guest's own drawing uses:
  // call them only with thread 0 between batches (SimCity 2000's title read
  // "Ctrl+X" from its own File menu).
  function menuSettle(ms) { return !N || !N.settle || N.settle(ms); }
  // The open dropdown's screen rect(s), or null.
  var lastDropdown = null;
  function dropdownRects() {
    var e = self.exports;
    if (!e.menu_open_hwnd) return null;
    var hwnd = e.menu_open_hwnd() | 0; if (!hwnd) return lastDropdown = null;
    var top = e.menu_open_top() | 0; if (top < 0) return lastDropdown = null;
    if (!menuSettle(6)) return lastDropdown;
    var hover = e.menu_open_hover() | 0;
    var ex = e.menu_open_x ? e.menu_open_x() | 0 : -1, ey = e.menu_open_y ? e.menu_open_y() | 0 : -1;
    var dx = ex >= 0 ? ex : (e.menu_bar_screen_x(hwnd) | 0) + (e.menu_bar_item_x(hwnd, top) | 0);
    var dy = ey >= 0 ? ey : (e.menu_bar_screen_y(hwnd) | 0) + (e.menu_bar_screen_h() | 0);
    var dh = e.menu_dropdown_height(hwnd, top) | 0, dw = e.menu_dropdown_width ? e.menu_dropdown_width(hwnd, top) | 0 : 180;
    var rects = [];
    if (dh > 0 && dw > 0) rects.push({ x: dx, y: dy, w: dw, h: dh });
    if (hover >= 0 && e.menu_child_sub_count && (e.menu_child_sub_count(hwnd, top, hover) | 0) > 0) {
      rects.push({ x: dx + dw, y: dy + 2 + hover * 20,
        w: e.menu_submenu_width ? e.menu_submenu_width(hwnd, top, hover) | 0 : 180,
        h: e.menu_submenu_height ? e.menu_submenu_height(hwnd, top, hover) | 0 : 0 });
    }
    return lastDropdown = { hwnd: hwnd, top: top, hover: hover, dx: dx, dy: dy, rects: rects,
      key: [hwnd, top, hover, e.menu_open_sub_hover ? e.menu_open_sub_hover() | 0 : -1, dx, dy].join(':') };
  }
  self.menuRects = function () { var m = dropdownRects(); return m ? m.rects : []; };

  self.compose = function () {
    if (self.composing) return frameObj;
    self.composing = true;
    try { return composeFrame(); } finally { self.composing = false; }
  };
  function composeFrame() {
    var ext = screenExtent(), W = ext.w, H = ext.h;
    if (!frameObj || frameObj.width !== W || frameObj.height !== H) {
      frameObj = { width: W, height: H, data: new Uint8Array(W * H * 4), format: 'rgba' };
      self.dirty = true;
    }
    if (G) {
      var gser = G.gpsSerial();
      if (gser !== self.gpsSerial) { self.gpsSerial = gser; self.dirty = true; }
    }
    if (!self.dirty) return frameObj;
    // The menu exports draw through WAT's GDI, whose DrawText decodes into
    // one shared text scratch: run while thread 0 is parked inside its own
    // DrawText (waiting on an import), they turned Calculator's "C", "MC"
    // and "0." into the bar's "Help" ("H", "He"). Let it finish first; if
    // it cannot (yet), leave the bar for the next compose.
    // Only with a menu to paint: settling every frame cost SkiFree (no menu,
    // thread 0 nearly always mid-import) ~8 ms a frame on the A142.
    var menus = !!(self.exports.menu_open_hwnd && self.exports.menu_open_hwnd() | 0);
    for (var mk0 in self.windows) { var w0 = self.windows[mk0]; if (w0.visible && !w0.child && w0.menuId) menus = true; }
    var settled = !menus || !N || !N.settle || N.settle(6);
    if (settled) for (var mk in self.windows) { var mw = self.windows[mk]; if (mw.visible && !mw.child) paintMenuBar(mw); }
    var menu = dropdownRects();
    if (menu && !settled && self.menuPaintKey === menu.key) { /* the overlay still holds it */ }
    else if (menu && settled && self.exports.menu_prepare_overlay && self.exports.menu_prepare_overlay()) {
      if (self.menuPaintKey !== menu.key) {
        self.menuPaintKey = menu.key;
        self.exports.menu_paint_dropdown(menu.hwnd, menu.top, menu.dx, menu.dy, menu.hover);
      }
    } else { self.menuPaintKey = null; menu = null; }
    var d = frameObj.data;
    var desk = self.desktopSurface && self.surfaces[self.desktopSurface];
    if (opts.fill) opts.fill(d, W, H, DESKTOP[0], DESKTOP[1], DESKTOP[2]);
    else for (var i = 0; i < d.length; i += 4) { d[i] = DESKTOP[0]; d[i + 1] = DESKTOP[1]; d[i + 2] = DESKTOP[2]; d[i + 3] = 255; }
    var blit = opts.blit || blitSurfaceJS;
    if (desk) blit(d, W, H, desk, 0, 0);
    var list = [];
    for (var k in self.windows) {
      var w = self.windows[k];
      if (w.visible && !w.child) list.push(w);
    }
    list.sort(function (a, b) { return a.z - b.z; });
    var glideLayer = null;
    for (var j = 0; j < list.length; j++) {
      var w2 = list[j];
      var s = (w2.ddSurface && self.surfaces[w2.ddSurface]) || (w2.surface && self.surfaces[w2.surface]);
      if (!s) continue;
      // A DirectDraw primary covers the client area; a GDI window surface
      // is the whole window including the frame WAT drew.
      var ox = w2.x, oy = w2.y;
      if (s.dd && w2.client && s.w <= w2.client.w + 1) { ox += w2.client.x; oy += w2.client.y; }
      blit(d, W, H, s, ox, oy);
      if (self.glideHwnd && (w2.hwnd | 0) === (self.glideHwnd | 0)) glideLayer = w2;
    }
    // GPU stream frames (PRESENT): over the client area of the window they
    // name, or of the DirectX present window, or the screen origin.
    if (G && self.gpsSerial) {
      var gf = G.gpsFrames();
      for (var g = 0; g < gf.length; g++) {
        var f = gf[g], fw = win(f.surface);
        if (!fw && !f.surface && self.exports && self.exports.get_dx_present_hwnd) fw = win(self.exports.get_dx_present_hwnd());
        if (fw && !fw.visible) continue;
        var fx = fw ? fw.x + (fw.client ? fw.client.x : 0) : 0, fy = fw ? fw.y + (fw.client ? fw.client.y : 0) : 0;
        G.gpsBlit(d, W, H, f.surface, fx + f.x, fy + f.y);
      }
    }
    // The Glide front buffer: over its window's client area, or the screen
    // origin when that window is not one we know.
    var gs = self.glideHwnd && self.glide.surface();
    if (gs) {
      var gx = glideLayer ? glideLayer.x + (glideLayer.client ? glideLayer.client.x : 0) : 0;
      var gy = glideLayer ? glideLayer.y + (glideLayer.client ? glideLayer.client.y : 0) : 0;
      blit(d, W, H, gs, gx, gy);
    }
    // The overlay is screen-sized; only the open dropdown's rects are menu.
    var ov = menu && self.overlaySurface && self.surfaces[self.overlaySurface];
    if (ov) for (var r = 0; r < menu.rects.length; r++) blitSurfaceJS(d, W, H, ov, 0, 0, menu.rects[r]);
    self.dirty = !settled;   // paint the bar next time
    if (!settled) self.stats.unsettled = (self.stats.unsettled | 0) + 1;
    self.frameVersion++;
    self.picVersion++;
    self.frameStale = false;
    frameObj.version = self.frameVersion;
    return frameObj;
  }

  // ---- layers: one picture per top-level window ---------------------------
  // What a layered host shows instead of compose()'s one frame (wine-assembly
  // lib/renderer.js keeps a back canvas per window and composites them on the
  // GPU): the visible top-level windows bottom to top, each with an RGBA
  // picture of its own rect (its surface, then its GPU-stream and Glide
  // frames over its client area) that is rebuilt only when that window's
  // generation moved (touchWin / touchAll above). The picture's `n` changes
  // exactly when its pixels do: a host keys its layer's repaint on it, and a
  // moved window is the same picture somewhere else.
  //   opts.desk: also the guest desktop (colour + desktop surface) as a
  //   screen-sized picture, for a host that shows the guest's own desktop.
  // -> {windows: [{hwnd, x, y, w, h, z, pic, title, dd, caption, dialog,
  //     exclusive}], menu: {x, y, w, h, pic} | null, screen: pic | null
  //     (GPU frames with no window: over everything at the origin),
  //     desk: pic | null, changed: bool}
  function newPic(w, h) { return { width: w, height: h, data: new Uint8Array(w * h * 4), format: 'rgba', n: 0 }; }
  self.layers = function (lopts) {
    if (self.composing) return self.lastLayers || null;
    self.composing = true;
    try { return buildLayers(lopts || {}); } finally { self.composing = false; }
  };
  function buildLayers(lopts) {
    var ext = screenExtent(), W = ext.w, H = ext.h, e = self.exports;
    var blit = opts.blit || blitSurfaceJS, changed = false;
    var list = [];
    for (var k in self.windows) {
      var w = self.windows[k];
      if (w.visible && !w.child && w.w > 0 && w.h > 0) list.push(w);
    }
    list.sort(function (a, b) { return a.z - b.z; });
    // GPU stream frames, by the window they land on (compose()'s rule).
    var gpsOf = {}, orphan = [];
    if (G) {
      var gser = G.gpsSerial();
      if (gser !== self.gpsSerial) self.gpsSerial = gser;
      if (self.gpsSerial) {
        var gf = G.gpsFrames();
        for (var g = 0; g < gf.length; g++) {
          var f = gf[g], fw = win(f.surface);
          if (!fw && !f.surface && e && e.get_dx_present_hwnd) fw = win(e.get_dx_present_hwnd());
          if (fw && fw.child) fw = topOf(fw.hwnd);
          if (fw && !fw.visible) continue;
          if (!fw) { orphan.push(f); continue; }
          (gpsOf[fw.hwnd] = gpsOf[fw.hwnd] || []).push(f);
        }
      }
    }
    var gs = self.glideHwnd && self.glide.surface();
    var glideWin = gs && self.glideHwnd > 0 ? win(self.glideHwnd) : null;
    if (glideWin && glideWin.child) glideWin = topOf(glideWin.hwnd);
    // The open menu's owner shows it in its bar (the open item pressed).
    var openHwnd = e.menu_open_hwnd ? e.menu_open_hwnd() | 0 : 0;
    var openSig = openHwnd ? openHwnd + ':' + (e.menu_open_top() | 0) : '';
    if (openSig !== (self.menuOpenSig || '')) {
      var was = self.menuOpenSig ? win(+self.menuOpenSig.split(':')[0]) : null;
      if (was) was.gen = (was.gen | 0) + 1;
      if (openHwnd && win(openHwnd)) win(openHwnd).gen = (win(openHwnd).gen | 0) + 1;
      self.menuOpenSig = openSig;
    }
    function gpsSig(w) {
      var a = gpsOf[w.hwnd]; if (!a) return '';
      return a.map(function (f) { return f.serial + '@' + f.x + ',' + f.y; }).join(' ');
    }
    function stale(w) {
      var p = w.pic;
      return !p || p.width !== w.w || p.height !== w.h || w.picGen !== (w.gen | 0) || w.picAll !== (self.allGen | 0) ||
        w.picSurf !== ((w.ddSurface || 0) + ':' + (w.surface || 0)) || w.picGps !== gpsSig(w) ||
        (glideWin === w) !== !!w.picGlide || (glideWin === w && w.picGlideN !== (self.glideN | 0));
    }
    var todo = list.filter(stale);
    // Menu bars are painted before their window's picture is taken; WAT's
    // shared DrawText scratch must be idle for it (see compose()).
    var menus = !!openHwnd;
    for (var t = 0; t < todo.length; t++) if (todo[t].menuId) menus = true;
    var settled = !menus || !N || !N.settle || N.settle(6);
    for (t = 0; t < todo.length; t++) {
      var tw = todo[t], ww = Math.min(tw.w, 4 * W), wh = Math.min(tw.h, 4 * H);
      var fits = tw.pic && tw.pic.width === ww && tw.pic.height === wh;
      // Thread 0 is in the middle of drawing: show the last whole picture a
      // few frames longer rather than a window without its title or menu.
      if (!settled && fits && tw.picGen !== undefined && (tw.picHeld = (tw.picHeld | 0) + 1) < 8) { tw.picGen = -1; continue; }
      tw.picHeld = 0;
      if (settled) paintMenuBar(tw);
      var pic = fits ? tw.pic : newPic(ww, wh);
      var s = (tw.ddSurface && self.surfaces[tw.ddSurface]) || (tw.surface && self.surfaces[tw.surface]);
      var ox = 0, oy = 0, cx = tw.client ? tw.client.x : 0, cy = tw.client ? tw.client.y : 0;
      if (s && s.dd && tw.client && s.w <= tw.client.w + 1) { ox = cx; oy = cy; }
      // Where the surface does not reach, compose() shows the desktop colour.
      if (!s || ox > 0 || oy > 0 || s.w < ww || s.h < wh) {
        if (opts.fill) opts.fill(pic.data, ww, wh, DESKTOP[0], DESKTOP[1], DESKTOP[2]);
        else for (var i = 0; i < pic.data.length; i += 4) { pic.data[i] = DESKTOP[0]; pic.data[i + 1] = DESKTOP[1]; pic.data[i + 2] = DESKTOP[2]; pic.data[i + 3] = 255; }
      }
      if (s) blit(pic.data, ww, wh, s, ox, oy);
      var fl = gpsOf[tw.hwnd] || [];
      for (var q = 0; q < fl.length; q++) G.gpsBlit(pic.data, ww, wh, fl[q].surface, cx + fl[q].x, cy + fl[q].y);
      if (glideWin === tw) blit(pic.data, ww, wh, gs, cx, cy);
      pic.n = (self.picSeq = (self.picSeq | 0) + 1);
      tw.pic = pic;
      // Not settled: the bar is still owed, so the picture stays stale.
      tw.picGen = settled || !tw.menuId ? (tw.gen | 0) : -1;
      tw.picAll = self.allGen | 0;
      tw.picSurf = (tw.ddSurface || 0) + ':' + (tw.surface || 0);
      tw.picGps = gpsSig(tw);
      tw.picGlide = glideWin === tw;
      tw.picGlideN = glideWin === tw ? (self.glideN | 0) : 0;
      changed = true;
    }
    // The open dropdown: the overlay's menu rects, one picture over their
    // bounding box (transparent between them).
    var menu = dropdownRects(), mout = null;
    if (menu && !settled && self.menuPaintKey === menu.key) { /* the overlay still holds it */ }
    else if (menu && settled && e.menu_prepare_overlay && e.menu_prepare_overlay()) {
      if (self.menuPaintKey !== menu.key) {
        self.menuPaintKey = menu.key;
        e.menu_paint_dropdown(menu.hwnd, menu.top, menu.dx, menu.dy, menu.hover);
        self.ovGen = (self.ovGen | 0) + 1;
      }
    } else { self.menuPaintKey = null; menu = null; }
    var ov = menu && self.overlaySurface && self.surfaces[self.overlaySurface];
    if (ov && menu.rects.length) {
      var x0 = W, y0 = H, x1 = 0, y1 = 0;
      menu.rects.forEach(function (r) {
        x0 = Math.min(x0, Math.max(0, r.x)); y0 = Math.min(y0, Math.max(0, r.y));
        x1 = Math.max(x1, Math.min(W, r.x + r.w)); y1 = Math.max(y1, Math.min(H, r.y + r.h));
      });
      if (x1 > x0 && y1 > y0) {
        var msig = [menu.key, self.ovGen | 0, x0, y0, x1, y1].join(':'), mp = self.menuPic;
        if (!mp || self.menuPicSig !== msig) {
          mp = self.menuPic = newPic(x1 - x0, y1 - y0);
          for (var r = 0; r < menu.rects.length; r++) {
            var mr = menu.rects[r];
            blitSurfaceJS(mp.data, mp.width, mp.height, ov, -x0, -y0, { x: mr.x - x0, y: mr.y - y0, w: mr.w, h: mr.h });
          }
          mp.n = (self.picSeq = (self.picSeq | 0) + 1);
          self.menuPicSig = msig;
          changed = true;
        }
        mout = { x: x0, y: y0, w: x1 - x0, h: y1 - y0, pic: mp };
      }
    }
    if (!mout && self.menuPic) { self.menuPic = null; self.menuPicSig = null; changed = true; }
    // GPU / Glide frames no window claims: over everything, at the origin.
    var scr = null;
    var orphanGlide = gs && !glideWin;
    if (orphan.length || orphanGlide) {
      var ssig = orphan.map(function (f) { return f.surface + ':' + f.serial + '@' + f.x + ',' + f.y; }).join(' ') +
        (orphanGlide ? ' glide:' + (self.glideN | 0) : '');
      scr = self.screenPic && self.screenPic.width === W && self.screenPic.height === H ? self.screenPic : null;
      if (!scr || self.screenPicSig !== ssig) {
        scr = self.screenPic = newPic(W, H);
        for (var o = 0; o < orphan.length; o++) G.gpsBlit(scr.data, W, H, orphan[o].surface, orphan[o].x, orphan[o].y);
        if (orphanGlide) blit(scr.data, W, H, gs, 0, 0);
        scr.n = (self.picSeq = (self.picSeq | 0) + 1);
        self.screenPicSig = ssig;
        changed = true;
      }
    } else if (self.screenPic) { self.screenPic = null; changed = true; }
    var desk = null;
    if (lopts.desk) {
      var dsurf = self.desktopSurface && self.surfaces[self.desktopSurface];
      desk = self.deskPic && self.deskPic.width === W && self.deskPic.height === H ? self.deskPic : null;
      var dsig = (self.deskGen | 0) + ':' + (self.allGen | 0) + ':' + (self.desktopSurface | 0);
      if (!desk || self.deskPicSig !== dsig) {
        desk = self.deskPic = newPic(W, H);
        if (opts.fill) opts.fill(desk.data, W, H, DESKTOP[0], DESKTOP[1], DESKTOP[2]);
        else for (var di2 = 0; di2 < desk.data.length; di2 += 4) { desk.data[di2] = DESKTOP[0]; desk.data[di2 + 1] = DESKTOP[1]; desk.data[di2 + 2] = DESKTOP[2]; desk.data[di2 + 3] = 255; }
        if (dsurf) blit(desk.data, W, H, dsurf, 0, 0);
        desk.n = (self.picSeq = (self.picSeq | 0) + 1);
        self.deskPicSig = dsig;
        changed = true;
      }
    }
    // Drop pictures of windows that are gone or hidden (memory).
    for (var k2 in self.windows) {
      var hw = self.windows[k2];
      if (hw.pic && (!hw.visible || hw.child)) hw.pic = null;
    }
    var exHwnd = e && e.get_dx_exclusive_hwnd ? e.get_dx_exclusive_hwnd() >>> 0 : 0, dm = displayMode();
    var out = list.map(function (w) {
      return { hwnd: w.hwnd, x: w.x, y: w.y, w: w.w, h: w.h, z: w.z, pic: w.pic, title: w.title || '',
        dd: !!w.ddSurface, caption: (w.style & 0x00C00000) === 0x00C00000, dialog: !!w.isDialog,
        exclusive: exHwnd !== 0 && (w.hwnd >>> 0) === exHwnd || modeWindow(w, dm) };
    });
    self.dirty = !settled;
    if (changed) { self.picVersion++; self.frameStale = true; }
    self.lastLayers = { windows: out, menu: mout, screen: scr, desk: desk, changed: changed };
    return self.lastLayers;
  }
  // The window a caption drag is moving now (hwnd), or 0.
  // -> {hwnd, x0, y0} (where it was when the drag began) or null.
  self.dragging = function () {
    var d = ptr.drag;
    return d && d.kind === 'move' ? { hwnd: d.w.hwnd, x0: d.x0, y0: d.y0 } : null;
  };

  // The part of the desktop worth showing: the union of the visible top-level
  // windows (clamped to the screen), or the whole screen when nothing is open.
  // A full-screen DirectDraw program's window is the whole screen anyway.
  // Lets a host fit a 250 px Minesweeper to its widget instead of a 640x480
  // desktop.
  self.focusRect = function () {
    var ext = screenExtent(), W = ext.w, H = ext.h, full = { x: 0, y: 0, w: W, h: H };
    var x0 = W, y0 = H, x1 = 0, y1 = 0, n = 0;
    for (var k in self.windows) {
      var w = self.windows[k];
      if (!w.visible || w.child || w.w <= 0 || w.h <= 0) continue;
      x0 = Math.min(x0, Math.max(0, w.x)); y0 = Math.min(y0, Math.max(0, w.y));
      x1 = Math.max(x1, Math.min(W, w.x + w.w)); y1 = Math.max(y1, Math.min(H, w.y + w.h));
      n++;
    }
    if (!n || x1 - x0 < 32 || y1 - y0 < 32) return full;
    // An open dropdown can hang below the window: keep it in view.
    var mr = self.menuRects();
    for (var i = 0; i < mr.length; i++) {
      x0 = Math.max(0, Math.min(x0, mr[i].x)); y0 = Math.max(0, Math.min(y0, mr[i].y));
      x1 = Math.min(W, Math.max(x1, mr[i].x + mr[i].w)); y1 = Math.min(H, Math.max(y1, mr[i].y + mr[i].h));
    }
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  };

  // Place each captioned top-level window once, the first time it is seen
  // visible: inside the screen (a phone-sized desktop is narrower than the
  // 600 px Solitaire asks for), and right of `left` when it fits there (a
  // host keeps its desktop icons in that column). Moves go through
  // host_move_commit, so the guest sees an ordinary WM_MOVE.
  // left: keep windows clear of the host's desktop icons; bottom: of its
  // controls band (a window taller than the room left still starts at 0).
  self.placeWindows = function (left, bottom) {
    var e = self.exports, W = self.screenW, H = self.screenH;
    for (var k in self.windows) {
      var w = self.windows[k];
      if (w.placed || !w.visible || w.child || (w.style & 0x00C00000) !== 0x00C00000) continue;
      // The live style: Pinball boots full screen with its caption taken
      // off (SetWindowLong) and was moved off the origin, right of the icons.
      if (e.wnd_get_style_export && ((e.wnd_get_style_export(w.hwnd) >>> 0) & 0x00C00000) !== 0x00C00000) continue;
      w.placed = true;
      var nx = w.x, ny = w.y;
      if (left && nx < left && left + w.w <= W) nx = left;
      if (nx + w.w > W) nx = Math.max(0, W - w.w);
      var maxY = bottom && bottom < H ? bottom : H;
      if (ny + w.h > maxY) ny = Math.max(0, maxY - w.h);
      if (nx < 0) nx = 0;
      if (ny < 0) ny = 0;
      if ((nx !== w.x || ny !== w.y) && e.host_move_commit) {
        w.x = nx; w.y = ny; e.host_move_commit(w.hwnd, nx, ny); self.dirty = true;
      }
    }
  };

  // The display mode a program took with ChangeDisplaySettings (the GDI
  // way to go full screen: Pinball's Options > Full Screen, F4), or null.
  // wine-assembly exports it for lib/renderer.js _isExclusiveFullscreenWindow.
  function modeSize() {
    var e = self.exports;
    if (!e || !e.get_display_mode_active || !e.get_display_mode_active()) return null;
    var w = e.get_display_mode_w() | 0, h = e.get_display_mode_h() | 0;
    return w > 0 && h > 0 ? { w: w, h: h } : null;
  }
  // What the guest's screen is while a program holds a display mode: the
  // mode where it is larger than the screen the guest booted with. A phone
  // or a portrait window boots a 640x772 desktop, and Blobby Volley's
  // 800x600 mode window was clamped to 640x600 there: its right fifth never
  // reached the screen (the guest itself already answers GetSystemMetrics
  // and the desktop rect with the mode). The mode counts when it was taken
  // with ChangeDisplaySettings(CDS_FULLSCREEN) or by a DirectDraw exclusive
  // owner (SetDisplayMode leaves get_display_fullscreen 0). -> {w, h}
  function screenExtent() {
    var W = self.screenW, H = self.screenH, e = self.exports;
    var dm = displayMode() || (e && e.get_dx_exclusive_hwnd && e.get_dx_exclusive_hwnd() ? modeSize() : null);
    return dm ? { w: Math.max(W, dm.w), h: Math.max(H, dm.h) } : { w: W, h: H };
  }
  self.screenExtent = screenExtent;
  function displayMode() {
    var e = self.exports;
    if (!e || !e.get_display_fullscreen || !e.get_display_fullscreen()) return null;
    var m = modeSize();
    if (m) self.modeTaken = true;
    return m;
  }
  // A window that is that whole display (the web's rule): top level, at the
  // origin, no caption or menu bar (the live style: Pinball takes its
  // caption off with SetWindowLong), and covering the mode.
  function modeWindow(w, dm, anyMenu) {
    var e = self.exports;
    if (!dm || w.child || !w.visible || w.x > 0 || w.y > 0 || w.w < dm.w || w.h < dm.h) return false;
    var st = e.wnd_get_style_export ? e.wnd_get_style_export(w.hwnd) >>> 0 : w.style >>> 0;
    if ((st & 0x00C00000) === 0x00C00000) return false;
    return anyMenu || !(e.menu_bar_count && (e.menu_bar_count(w.hwnd) | 0) > 0);
  }
  // The window that owns the display follows the mode (the WAT's
  // change_display_settings_core resizes $main_hwnd to it). Pinball sizes
  // its window from GetWindowRect(GetDesktopWindow()) BEFORE it asks for
  // the mode, and at boot ($main_hwnd still its 1x1 helper) nothing shrank
  // it: an 821x1153 window on the iPad with the table drawn small in its
  // middle. A full-screen window larger than the mode gets the mode's size,
  // with the WM_SIZE a resize owes it. Its menu bar may still be on (Pinball
  // takes it off after the switch).
  function fitDisplayMode() {
    var dm = displayMode(), e = self.exports;
    if (!dm || !e.host_resize_commit) return;
    for (var k in self.windows) {
      var w = self.windows[k];
      // (on a phone the old desktop is narrower than the mode: 601x757)
      var cover = { w: Math.min(dm.w, self.screenW), h: Math.min(dm.h, self.screenH) };
      if ((w.w > dm.w + 1 || w.h > dm.h + 1) && modeWindow(w, cover, true)) {
        w.x = 0; w.y = 0; w.w = dm.w; w.h = dm.h;
        e.host_resize_commit(w.hwnd, 0, 0, dm.w, dm.h);
        self.dirty = true;
      }
    }
  }

  // What a host that draws its own desktop has to copy from the frame: the
  // visible top-level windows bottom to top, then the open dropdown, each
  // clamped to the screen. {x, y, w, h, hwnd, title, dd, caption}.
  self.visibleRects = function () {
    var ext = screenExtent(), W = ext.w, H = ext.h, out = [];
    function push(r) {
      var x0 = Math.max(0, r.x), y0 = Math.max(0, r.y);
      var x1 = Math.min(W, r.x + r.w), y1 = Math.min(H, r.y + r.h);
      if (x1 > x0 && y1 > y0) { r.x = x0; r.y = y0; r.w = x1 - x0; r.h = y1 - y0; out.push(r); }
    }
    var list = [];
    for (var k in self.windows) { var w = self.windows[k]; if (w.visible && !w.child && w.w > 0 && w.h > 0) list.push(w); }
    list.sort(function (a, b) { return a.z - b.z; });
    // The window DirectDraw presents to under DDSCL_EXCLUSIVE owns the
    // display whatever its style or position (wine-assembly lib/renderer.js
    // _isExclusiveFullscreenWindow). Moorhuhn centers its 640x480 window on
    // our wider screen, so the old "borderless at 0,0" guess missed it.
    var e = self.exports, exHwnd = e && e.get_dx_exclusive_hwnd ? e.get_dx_exclusive_hwnd() >>> 0 : 0;
    var dm = displayMode();
    list.forEach(function (w) {
      push({ x: w.x, y: w.y, w: w.w, h: w.h, hwnd: w.hwnd, title: w.title || '',
        dd: !!w.ddSurface, caption: (w.style & 0x00C00000) === 0x00C00000, dialog: !!w.isDialog,
        exclusive: exHwnd !== 0 && (w.hwnd >>> 0) === exHwnd || modeWindow(w, dm) });
    });
    self.menuRects().forEach(function (r) { push({ x: r.x, y: r.y, w: r.w, h: r.h, menu: true }); });
    return out;
  };

  // ---- input --------------------------------------------------------------
  // The pointer model is a port of the parts of wine-assembly
  // lib/renderer-input.js (handleMouseDown/Move/Up, takeInput) a touch host
  // needs: an open menu owns the pointer, caption buttons and the caption
  // drag are non-client work the WAT side does (nc_sysbutton_*,
  // host_move_commit), menu bars open through menu_handle_bar_click,
  // dialogs route through dialog_route_mouse_screen, and everything else is
  // a WM_NCHITTEST + button message posted to the deepest enabled child
  // under the point. The release goes to the window that got the press (or
  // to the capture window). A second press within 500 ms / 4 px is folded
  // into WM_LBUTTONDBLCLK, as the web host does.
  function topWindowAt(x, y) {
    var best = null;
    for (var k in self.windows) {
      var w = self.windows[k];
      if (!w.visible || w.child) continue;
      if (x >= w.x && y >= w.y && x < w.x + w.w && y < w.y + w.h && (!best || w.z > best.z)) best = w;
    }
    return best;
  }
  function lp16(x, y) { return ((y & 0xffff) << 16) | (x & 0xffff); }
  function origin(h) {
    var e = self.exports;
    return { x: e.wnd_mouse_msg_origin_x(h) | 0, y: e.wnd_mouse_msg_origin_y(h) | 0 };
  }
  function disabled(h) {
    var e = self.exports;
    return !!(h && e.wnd_get_style_export && ((e.wnd_get_style_export(h) >>> 0) & 0x08000000));
  }
  function post(hwnd, msg, wp, lp, x, y) {
    var q = self.inputQ, t = q[q.length - 1];
    var ev = { msg: msg, wParam: wp, lParam: lp, hwnd: hwnd, sx: x, sy: y };
    // Windows coalesces queued WM_MOUSEMOVEs for one window.
    if (msg === 0x200 && t && t.msg === 0x200 && t.hwnd === hwnd && t.wParam === wp) q[q.length - 1] = ev;
    else q.push(ev);
    // ... and a hover's hit test and cursor query go with the move they lead.
    var n = q.length;
    if (msg === 0x200 && n >= 6) {
      var a = q[n - 6], b = q[n - 5], c = q[n - 4];
      if (a.msg === 0x84 && b.msg === 0x20 && c.msg === 0x200 && c.wParam === wp && q[n - 3].msg === 0x84 && q[n - 2].msg === 0x20 &&
          a.hwnd === hwnd && b.hwnd === hwnd && c.hwnd === hwnd) q.splice(n - 6, 3);
    }
    inputConst();
  }
  function isDown(m) { return m === 0x201 || m === 0x203 || m === 0x204; }
  function isUp(m) { return m === 0x202 || m === 0x205; }
  // A release is never handed over in the same pump as its press, nor a
  // press in the same pump as the move that brought the pointer there: the
  // guest must poll the queue empty once and HOLD_MS must pass (wine-assembly
  // takeInput). A tap otherwise lands down+up back to back and a game that
  // reads button state once a frame never sees it pressed.
  var HOLD_MS = 30;
  var hold = { press: null, move: null };
  // check_input is answered 0 in C while the queue is empty (inputConst),
  // so the guest's empty polls are its hit count: a new one marks the held
  // press / move polled, as takeInput's empty branch does.
  var pollHits = 0;
  function notePolls() {
    var n = constHits('check_input');
    if (n === pollHits) return;
    pollHits = n;
    if (hold.press) hold.press.polled = true;
    if (hold.move) hold.move.polled = true;
  }
  function inputConst() {
    if (self.inputQ.length) constClear('check_input'); else constSet('check_input', 0);
  }
  function headHold() {
    notePolls();
    var h = self.inputQ[0];
    if (!h) return null;
    if (isUp(h.msg) && hold.press) return hold.press;
    if (isDown(h.msg) && hold.move && hold.move.pending) return hold.move;
    return null;
  }
  function inputReady() {
    if (!self.inputQ.length) return false;
    var hd = headHold();
    return !hd || !hd.polled || Date.now() - hd.at >= HOLD_MS;
  }
  self.inputReady = inputReady;
  function takeInput() {
    var q = self.inputQ;
    if (!q.length) {
      if (hold.press) hold.press.polled = true;
      if (hold.move) hold.move.polled = true;
      return null;
    }
    var hd = headHold();
    if (hd && (!hd.polled || Date.now() - hd.at < HOLD_MS)) { hd.polled = true; return null; }
    var ev = q.shift();
    inputConst();
    if (isDown(ev.msg)) { hold.press = { at: Date.now(), polled: false }; if (hold.move) hold.move.pending = false; }
    else if (isUp(ev.msg)) hold.press = null;
    else if (ev.msg === 0x200) hold.move = { at: Date.now(), polled: false, pending: true };
    if (N && self.threaded) N.input(inputReady() ? 1 : 0);
    return ev;
  }

  // ---- the DirectInput mouse (wine-assembly lib/renderer-input.js) ---------
  // A DirectInput mouse never reads WM_MOUSE*: GetDeviceState takes the two
  // movement accumulators (and the live buttons, get_mouse_buttons_live),
  // GetDeviceData drains one ordered FIFO of motion and button records. Both
  // live in guest memory at DI_MOUSE_INPUT_STATE (src/09a8-handlers-directx
  // .wat di_mouse_*), which the host fills:
  //   +0 / +4     dx / dy since the last GetDeviceState
  //   +8 / +12    FIFO head (the guest's) / tail (ours)
  //   +16..+271   64 event words: type in the high nibble; 1..4 left/right
  //               down/up and 7/8 middle over the guest-clock ms (low 28
  //               bits), 5/6/9 over a signed 28-bit X/Y/wheel delta
  //   +272..+280  X/Y/wheel motion that met a nearly full FIFO (the last 4
  //               slots are kept for button edges), flushed before the next
  //               edge so a click is never crowded out
  //   +284        wheel (lZ) since the last GetDeviceState
  // The address is the pinned guest's region map (lib/_wine_regions.js,
  // generated from its lib/region-map.generated.js with gps_layout.h by
  // tools/wine/gen-gps-header.js; build-wine.sh refuses a stale one). The
  // literal it replaced (0x07B8F300) was already wrong at e8e4bd206
  // (0x07B91300): the region moves whenever one before it grows. The guest reads it with
  // wasm atomics, from whichever pthread runs the game: QuickJS's Atomics
  // are C11 atomics on a plain ArrayBuffer too, so the JS thread's stores
  // are seen whole and in order (the slot before the tail), as the web's
  // Atomics on its SharedArrayBuffer.
  //
  // Only physical motion is reported: the guest's SetCursorPos moves the
  // Win32 cursor (set_mouse_position), never this, and a finger that lands
  // somewhere (a tap, the start of a direct drag) appears there without
  // travelling (the web's motion.teleport). Quake 3 reads its menu cursor,
  // aim and buttons from here only.
  var DI_BASE = REGIONS.DI_MOUSE_INPUT_STATE, DI_SIZE = 0x120, DI_CAP = 64, DI_RESERVE = 4;
  var AT = typeof Atomics !== 'undefined' ? Atomics : null;
  var di = { point: null, events: {}, words: null, keys: {}, keyboards: new Map(), keySequence: 0 };

  function updateDiKeyboardForeground() {
    if (!di.keyboards.size) return;
    var active = foregroundWindow();
    di.keyboards.forEach(function (b, id) {
      if (b.foreground && b.foreground !== active) di.keyboards.set(id, { lost: true });
    });
  }

  // wine-assembly's di_keyboard_buffer ABI (renderer-input.js). Berrry's
  // input API carries VKs, so use the guest's numeric mapping for keys whose
  // physical identity (e.g. left/right Shift or numpad Enter) is ambiguous.
  imports.di_keyboard_buffer = function (device, op, value) {
    var devices = di.keyboards, b = devices.get(device);
    value >>>= 0;
    if (op === 14) return -1; // immediate state: use the guest's VK fallback
    if (op === 1 || (op === 0 && !value)) { devices.delete(device); return 0; }
    if (op === 0 || op === 8 || op === 12) {
      if (value > 4096) return 1;
      var capacity = Math.max(0, value - 1), slots = capacity;
      devices.forEach(function (other, id) {
        if (id !== device) slots += other.capacity || 0;
      });
      if (slots > 65536) return 1;
      devices.set(device, { capacity: capacity, events: new Array(capacity),
        head: 0, length: 0, overflow: false, active: op === 0,
        selected: op === 0 ? null : new Set() });
      return 0;
    }
    if (op === 11) return b && b.lost ? 1 : 0;
    if (op === 10) {
      if (!b || !b.selected || b.active) return 1;
      var active = foregroundWindow();
      if (value && (!active || active.hwnd !== value)) return 2; // other app has priority
      b.foreground = value ? active : null;
      b.active = true;
      return 0;
    }
    if (!b || b.lost) return 0;
    if (op === 9) {
      if (b.selected && !b.active && value > 0 && value < 256) b.selected.add(value);
      return 0;
    }
    if (op === 13) return 0; // exact DIK filter only applies to tagged physical edges
    if (op === 2) return b.length;
    if (op === 7) return b.overflow ? 1 : 0;
    if (op === 6) {
      var n = Math.min(value, b.length);
      if (b.capacity) b.head = (b.head + n) % b.capacity;
      b.length -= n;
      b.overflow = false;
      return 0;
    }
    if (value >= b.length) return 0;
    var event = b.events[(b.head + value) % b.capacity];
    if (op === 3) return event.key;
    if (op === 4) return event.stamp;
    if (op === 5) return event.sequence;
    return 0;
  };

  function diKey(vk, down) {
    if (!!di.keys[vk] === down) return; // ignore host auto-repeat for DirectInput
    di.keys[vk] = down;
    if (!di.keyboards.size) { diSignal(1); return; }
    var event = { key: vk | (down ? 0x100 : 0), stamp: guestNow(), sequence: ++di.keySequence >>> 0 };
    di.keyboards.forEach(function (b) {
      if (!b.active || (b.selected && !b.selected.has(vk))) return;
      if (b.length === b.capacity) { b.overflow = true; return; }
      b.events[(b.head + b.length++) % b.capacity] = event;
    });
    diSignal(1);
  }
  function diWords() {
    if (!di.words && self.buffer && self.buffer.byteLength >= DI_BASE + DI_SIZE) di.words = new Int32Array(self.buffer, DI_BASE, DI_SIZE >> 2);
    return di.words;
  }
  function diLoad(w, i) { return AT ? AT.load(w, i) : w[i]; }
  function diStore(w, i, v) { if (AT) AT.store(w, i, v | 0); else w[i] = v | 0; }
  function diAdd(w, i, v) { if (AT) AT.add(w, i, v | 0); else w[i] = (w[i] + (v | 0)) | 0; }
  function diXchg(w, i, v) { if (AT) return AT.exchange(w, i, v | 0); var o = w[i] | 0; w[i] = v | 0; return o; }
  var DI_OVER = { 5: 68, 6: 69, 9: 70 };   // +272/+276/+280 as word indices
  // One FIFO record (renderer-input.js _queueDirectInputMouseEvent).
  function diEvent(type, data) {
    var w = diWords();
    if (!w || type < 1 || type > 9) return false;
    function enqueue(code) {
      var head = diLoad(w, 2) >>> 0, tail = diLoad(w, 3) >>> 0;
      if (((tail - head) >>> 0) >= DI_CAP) return false;
      diStore(w, 4 + (tail & (DI_CAP - 1)), code);
      diStore(w, 3, (tail + 1) >>> 0);
      return true;
    }
    function motion(t, d) { return ((t << 28) | ((d || 0) & 0x0FFFFFFF)) | 0; }
    if (type === 5 || type === 6 || type === 9) {
      var head = diLoad(w, 2) >>> 0, tail = diLoad(w, 3) >>> 0;
      // Once motion overflows, later motion stays behind it.
      if (diLoad(w, 68) || diLoad(w, 69) || diLoad(w, 70) || ((tail - head) >>> 0) >= DI_CAP - DI_RESERVE) {
        diAdd(w, DI_OVER[type], data);
        return true;
      }
      return enqueue(motion(type, data));
    }
    // A button edge: the overflowed motion goes first, so the click is
    // hit-tested where the cursor was.
    var order = [5, 6, 9];
    for (var k = 0; k < 3; k++) {
      var d = diXchg(w, DI_OVER[order[k]], 0);
      if (d && !enqueue(motion(order[k], d))) { diAdd(w, DI_OVER[order[k]], d); return false; }
    }
    return enqueue(((type << 28) | (guestNow() & 0x0FFFFFFF)) | 0);
  }
  // A device the guest armed with SetEventNotification
  // (di_set_event_notification; 1 keyboard, 2 mouse) hears its data changed.
  function diSignal(type) {
    var h = di.events[type] >>> 0;
    if (h && N && N.setEvent) N.setEvent(h);
  }
  function diMotion(dx, dy) {
    var w = diWords();
    dx |= 0; dy |= 0;
    if (!w || (!dx && !dy)) return;
    if (dx) { diAdd(w, 0, dx); diEvent(5, dx); }
    if (dy) { diAdd(w, 1, dy); diEvent(6, dy); }
    diSignal(2);
  }
  // Pointer motion to guest point (x, y). rel {dx, dy}: the physical counts
  // (a trackpad drag, the mouse stick), which may be more than the cursor
  // moved when it is pinned to the picture's edge. teleport: the pointer
  // appeared at (x, y), nothing travelled. Otherwise the travel from where
  // DirectInput last saw the pointer.
  function diMove(x, y, rel, teleport) {
    var p = di.point;
    if (rel) diMotion(rel.dx, rel.dy);
    else if (p && !teleport) diMotion(x - p.x, y - p.y);
    di.point = { x: x, y: y };
  }
  function diButton(mask, down) {
    var type = mask === 1 ? (down ? 1 : 2) : mask === 2 ? (down ? 3 : 4) : mask === 0x10 ? (down ? 7 : 8) : 0;
    if (type && diEvent(type, 0)) diSignal(2);
  }
  function diWheel(delta) {
    var w = diWords();
    if (!w || !(delta | 0)) return;
    diAdd(w, 71, delta);
    if (diEvent(9, delta)) diSignal(2);
  }
  imports.di_set_event_notification = function (deviceType, handle) {
    if (handle) di.events[deviceType >>> 0] = handle >>> 0;
    else delete di.events[deviceType >>> 0];
    if (handle && N && N.setEvent) N.setEvent(handle >>> 0);
    return 1;
  };
  self.diMouse = function () {
    var w = diWords();
    return w ? { dx: diLoad(w, 0), dy: diLoad(w, 1), head: diLoad(w, 2) >>> 0, tail: diLoad(w, 3) >>> 0,
      overflow: [diLoad(w, 68), diLoad(w, 69), diLoad(w, 70)], point: di.point } : null;
  };

  var ptr = { drag: null, last: null };
  function setButtons(mask, down) {
    self.mouseButtons = down ? (self.mouseButtons | mask) : (self.mouseButtons & ~mask);
    mouseConst();
    self.keys[1] = !!(self.mouseButtons & 1); self.keys[2] = !!(self.mouseButtons & 2);
  }
  // The guest's current cursor as the web's touch cursor sees it
  // (lib/touch-cursor.js reading host-window.js's canvas.style.cursor):
  //   {image: {width, height, data, format, hotX, hotY}}  a cursor the guest
  //        built (set_cursor_image) or one of its own RT_GROUP_CURSOR
  //        resources (handle 0x680000 | id, host-imports.js
  //        _decodeCursorResource: the group's best entry up to 32 px, its
  //        RT_CURSOR DIB after the hotspot words)
  //   {shape: 'default'|'text'|'wait'|...}  a system IDC_* (the web's CSS
  //        keyword table), or null for SetCursor(NULL).
  var IDC_SHAPE = { 0x7F00: 'default', 0x7F01: 'text', 0x7F02: 'wait', 0x7F03: 'crosshair',
    0x7F04: 'crosshair', 0x7F82: 'nwse-resize', 0x7F83: 'nesw-resize', 0x7F84: 'ew-resize',
    0x7F85: 'ns-resize', 0x7F86: 'move', 0x7F88: 'not-allowed', 0x7F89: 'pointer',
    0x7F8A: 'progress', 0x7F8B: 'help' };
  var resCursors = {};
  function rsrcBytes(type, id) {
    var e = self.exports;
    if (!e || !e.rsrc_find_data_wa || !e.rsrc_last_size) return null;
    var p = e.rsrc_find_data_wa(type >>> 0, id >>> 0) >>> 0;
    if (!p) return null;
    var n = e.rsrc_last_size() >>> 0;
    return n ? mem().slice(p, p + n) : null;
  }
  function resourceCursor(id) {
    if (id in resCursors) return resCursors[id];
    var img = null;
    try {
      var g = rsrcBytes(12, id), best = -1, bestScore = -1;
      for (var i = 0; g && g.length >= 6 && i < (g[4] | g[5] << 8); i++) {
        var o = 6 + i * 14;
        if (o + 14 > g.length) break;
        var w = g[o] || 256, h = g[o + 1] || 256, bytes = (g[o + 8] | g[o + 9] << 8 | g[o + 10] << 16 | g[o + 11] << 24) >>> 0;
        var score = (w <= 32 ? 1000 + w : 512 - w) * 1000 + (h <= 32 ? h : 0) * 10 + Math.min(bytes, 999);
        if (score > bestScore) { bestScore = score; best = o; }
      }
      var b = best >= 0 ? rsrcBytes(1, g[best + 12] | g[best + 13] << 8) : null;
      if (b && b.length > 44) {
        var hx = g[best + 4] | g[best + 5] << 8, hy = g[best + 6] | g[best + 7] << 8;
        var dibAt = function (o) { var v = b[o] | b[o + 1] << 8 | b[o + 2] << 16 | b[o + 3] << 24; return v === 40 || v === 108 || v === 124; };
        if (dibAt(4) && !dibAt(0)) { hx = b[0] | b[1] << 8; hy = b[2] | b[3] << 8; b = b.subarray(4); }
        img = Icons.iconImage(b);
        if (img) {
          // A masked pixel that still has colour is an inverting one (AND 1,
          // XOR 1): a browser draws those dark, so draw it black.
          var d = img.data;
          for (var k = 0; k < d.length; k += 4) if (!d[k + 3] && (d[k] | d[k + 1] | d[k + 2])) { d[k] = d[k + 1] = d[k + 2] = 0; d[k + 3] = 255; }
          img.hotX = hx; img.hotY = hy;
        }
      }
    } catch (err) { img = null; }
    return (resCursors[id] = img);
  }
  self.cursorImage = function () {
    var h = self.cursorHandle >>> 0;
    if (!h) return null;
    if (self.cursorImages[h]) return { image: self.cursorImages[h] };
    if ((h & 0xFF0000) === 0x680000) {
      var img = resourceCursor(h & 0xFFFF);
      return img ? { image: img } : { shape: 'default' };
    }
    return { shape: IDC_SHAPE[h & 0xFFFF] || 'default' };
  };

  self.menuOpen = function () { var e = self.exports; return !!(e.menu_open_hwnd && e.menu_open_hwnd()); };

  self.pointerDown = function (x, y, button) {
    var e = self.exports, right = button === 2, mask = right ? 2 : 1;
    x |= 0; y |= 0;
    self.mouseX = x; self.mouseY = y;
    // A press where the pointer already is, or where a finger just landed:
    // DirectInput sees the edge, never a jump to it.
    diMove(x, y, null, true);
    var was = !!(self.mouseButtons & mask);
    setButtons(mask, true);
    if (!was) diButton(mask, true);
    touchAll();
    var now = Date.now(), l = ptr.last;
    var dbl = !right && l && now - l.t < 500 && Math.abs(l.x - x) <= 4 && Math.abs(l.y - y) <= 4;
    ptr.last = dbl ? null : { x: x, y: y, t: now };
    var msg = right ? 0x204 : dbl ? 0x203 : 0x201;
    ptr.drag = null;

    var modal = e.modal_dialog_hwnd ? e.modal_dialog_hwnd() | 0 : 0;
    if (modal && self.windows[modal]) {
      var mx = e.wnd_window_screen_x(modal) | 0, my = e.wnd_window_screen_y(modal) | 0;
      if (x < mx || y < my || x >= mx + (e.wnd_screen_w(modal) | 0) || y >= my + (e.wnd_screen_h(modal) | 0)) return;
    }
    if (self.menuOpen()) {
      menuSettle(20);
      if ((e.menu_handle_mouse_open(x, y) | 0) && e.get_capture_hwnd() && e.release_capture) e.release_capture();
      ptr.drag = { kind: 'menu' };
      return;
    }
    var w = topWindowAt(x, y);
    if (!w || disabled(w.hwnd)) return;
    raiseGroup(w);
    updateDiKeyboardForeground();
    // A dialog's create call brings no style here (Calculator's main window is
    // one): the guest's own hit test says whether its title buttons were hit.
    if (!right && (w.isDialog || (w.style & 0x00C00000) === 0x00C00000) && e.nc_sysbutton_down &&
        (e.nc_sysbutton_down(w.hwnd, x, y) | 0)) { ptr.drag = { kind: 'sys' }; return; }
    var hit = e.hittest_sync ? e.hittest_sync(w.hwnd, x, y) | 0 : 1;
    if (!right && hit === 2) { ptr.drag = { kind: 'move', w: w, ox: x - w.x, oy: y - w.y, x0: w.x, y0: w.y }; return; }
    ensureMenu(w);
    if (!right && w.menuId) menuSettle(20);
    if (!right && e.menu_handle_bar_click && (e.menu_handle_bar_click(w.hwnd, x, y) | 0)) { ptr.drag = { kind: 'menu' }; return; }
    if (!right && w.isDialog && e.dialog_route_mouse_screen &&
        (e.dialog_route_mouse_screen(w.hwnd, msg, mask, x, y) | 0)) {
      ptr.drag = { kind: 'dialog', parent: w.hwnd }; return;
    }
    var deep = e.wnd_child_from_point_deep ? e.wnd_child_from_point_deep(w.hwnd, x, y) >>> 0 : 0;
    if (deep && disabled(deep)) deep = 0;
    var target = deep || w.hwnd;
    if (disabled(target)) return;
    // A combobox opens from its parent's router (the web host does the same).
    if (!right && deep && e.ctrl_get_class && (e.ctrl_get_class(deep) | 0) === 5 && e.dialog_route_mouse_screen) {
      var par = (e.wnd_get_parent(deep) >>> 0) || w.hwnd;
      if (e.dialog_route_mouse_screen(par, msg, mask, x, y) | 0) { ptr.drag = { kind: 'dialog', parent: par }; return; }
    }
    var o = origin(target);
    post(target, 0x84, 0, lp16(x, y), x, y);
    post(target, msg, mask, lp16(x - o.x, y - o.y), x, y);
    ptr.drag = { kind: 'direct', target: target, ox: o.x, oy: o.y };
  };

  // rel {dx, dy}: physical counts for DirectInput (see diMove); teleport:
  // the pointer appeared here (no DirectInput motion).
  self.pointerMove = function (x, y, rel, teleport) {
    var e = self.exports, d = ptr.drag;
    x |= 0; y |= 0;
    diMove(x, y, rel && (rel.dx || rel.dy) ? rel : null, !!teleport);
    if (x === self.mouseX && y === self.mouseY && self.mouseButtons) return;
    self.mouseX = x; self.mouseY = y;
    if (self.menuOpen()) {
      menuSettle(6);
      if (e.menu_hover_from_point) { e.menu_hover_from_point(x, y); touchAll(); }
      return;
    }
    if (d && d.kind === 'sys') { if (e.nc_sysbutton_move(x, y)) touchAll(); return; }
    if (d && d.kind === 'move') {
      d.w.x = x - d.ox; d.w.y = y - d.oy; self.dirty = true; return;
    }
    if (d && d.kind === 'menu') return;
    var cap = e.get_capture_hwnd ? e.get_capture_hwnd() | 0 : 0;
    if (cap) {
      var co = origin(cap), lp = lp16(x - co.x, y - co.y);
      if (e.ctrl_get_class && (e.ctrl_get_class(cap) | 0) && e.send_message) e.send_message(cap, 0x200, self.mouseButtons, lp);
      else post(cap, 0x200, self.mouseButtons, lp, x, y);
      touchAll();
      return;
    }
    if (d && d.kind === 'direct') { post(d.target, 0x200, self.mouseButtons, lp16(x - d.ox, y - d.oy), x, y); return; }
    if (d) return;
    var w = topWindowAt(x, y);
    // Our desktop has no window to ask: its cursor is the arrow.
    if (!w) { self.cursorHandle = 0x67F00; return; }
    var deep = e.wnd_child_from_point_deep ? e.wnd_child_from_point_deep(w.hwnd, x, y) >>> 0 : 0;
    var t = deep && !disabled(deep) ? deep : w.hwnd, o = origin(t);
    // WM_NCHITTEST and WM_SETCURSOR go ahead of the move, as on Windows and
    // the web (renderer-input.js handleMouseMove): they put the arrow back
    // over title and menu bars (SimCity 2000's crosshair stayed). Of a
    // child's own hit code only its scrollbars count.
    var hit = e.hittest_sync ? e.hittest_sync(t, x, y) | 0 : 1;
    if (t !== w.hwnd && hit !== 4 && hit !== 6 && hit !== 7) hit = 1;
    post(t, 0x84, 0, lp16(x, y), x, y);
    post(t, 0x20, t, lp16(hit, 0x200), x, y);
    post(t, 0x200, self.mouseButtons, lp16(x - o.x, y - o.y), x, y);
  };

  self.pointerUp = function (x, y, button) {
    var e = self.exports, right = button === 2, mask = right ? 2 : 1, d = ptr.drag;
    x |= 0; y |= 0;
    self.mouseX = x; self.mouseY = y;
    diMove(x, y, null, true);
    var was = !!(self.mouseButtons & mask);
    setButtons(mask, false);
    if (was) diButton(mask, false);
    ptr.drag = null;
    touchAll();
    var up = right ? 0x205 : 0x202;
    if (d && d.kind === 'move') {
      var nx = x - d.ox, ny = y - d.oy;
      d.w.x = nx; d.w.y = ny;
      if (e.host_move_commit) e.host_move_commit(d.w.hwnd, nx, ny);
      return;
    }
    if (d && d.kind === 'sys') { e.nc_sysbutton_up(x, y); return; }
    if (d && d.kind === 'menu') return;
    if (d && d.kind === 'dialog') { e.dialog_route_mouse_screen(d.parent, up, 0, x, y); return; }
    if (d && d.kind === 'direct') { post(d.target, up, 0, lp16(x - d.ox, y - d.oy), x, y); return; }
    var cap = e.get_capture_hwnd ? e.get_capture_hwnd() | 0 : 0;
    if (cap) { var co = origin(cap); post(cap, up, 0, lp16(x - co.x, y - co.y), x, y); return; }
    var w = topWindowAt(x, y); if (!w) return;
    var deep = e.wnd_child_from_point_deep ? e.wnd_child_from_point_deep(w.hwnd, x, y) >>> 0 : 0;
    var t = deep && !disabled(deep) ? deep : w.hwnd, o = origin(t);
    post(t, up, 0, lp16(x - o.x, y - o.y), x, y);
  };

  // One wheel notch at guest point (x, y), as wine-assembly
  // renderer-input.js handleWheel: deltaY > 0 is -120 (down), WM_MOUSEWHEEL
  // to the focus window with screen coordinates and the MK_ button flags;
  // the cursor stays put.
  // A DirectInput mouse gets it too (lZ and a type-9 record), focus or not.
  self.wheel = function (x, y, deltaY) {
    var e = self.exports, target = e.get_focus_hwnd ? e.get_focus_hwnd() | 0 : 0;
    var delta = deltaY > 0 ? -120 : 120;
    diWheel(delta);
    if (!target) return false;
    var wp = (((delta & 0xFFFF) << 16) | (self.mouseButtons & 3)) >>> 0;
    var lp = ((((y | 0) & 0xFFFF) << 16) | ((x | 0) & 0xFFFF)) >>> 0;
    // Sent, as the web does: a posted WM_MOUSEWHEEL never reached the edit
    // control's scroll (Notepad stayed put).
    if (e.send_message) e.send_message(target, 0x020A, wp, lp);
    else post(target, 0x020A, wp, lp);
    touchAll();
    return true;
  };
  // Old one-call form: buttons is the new button mask.
  self.mouse = function (x, y, buttons) {
    var was = self.mouseButtons & 1;
    if ((buttons & 1) && !was) self.pointerDown(x, y, 1);
    else if (!(buttons & 1) && was) self.pointerUp(x, y, 1);
    else self.pointerMove(x, y);
  };
  // A character with no key behind it (a soft keyboard symbol): WM_CHAR only.
  self.typeChar = function (ch) {
    self.inputQ.push({ msg: 0x102, wParam: ch & 0xffff, lParam: 1 });
    inputConst();
  };
  // alt: Alt is held. Win98 then reports a SYSTEM key (WM_SYSKEYDOWN/UP,
  // lParam bit 29), which is what DefWindowProc turns into Alt+F4 = SC_CLOSE
  // and Alt+letter = the menu; a character becomes WM_SYSCHAR.
  self.key = function (vk, down, ch, alt) {
    vk &= 0xff;
    // An open menu tracks the keyboard itself (Escape closes it, arrows and
    // Enter choose), as the web host does in handleKeyDown.
    if (down && self.menuOpen()) {
      menuSettle(20);
      if (self.exports.menu_handle_key_open && (self.exports.menu_handle_key_open(vk) | 0)) {
        self.menuKeyHeld = vk; touchAll(); self.dirty = true;
        return;
      }
    }
    if (!down && self.menuKeyHeld === vk) { self.menuKeyHeld = 0; return; }
    self.keys[vk] = !!down;
    self.keys[18] = !!alt && !!down;
    // lParam carries the Set-1 scan code (bits 16-23) and the extended-key
    // flag: the Quake engines' MapKey reads only the scan code, so without
    // it every key (and every pad button) reached Quake 3 / Hexen II as none.
    var scan = (scanOfVk(vk) << 16) | (extendedVk(vk) ? 0x01000000 : 0);
    var lp = (down ? 1 : (0xC0000001 | 0)) | scan | (alt ? 0x20000000 : 0);
    self.inputQ.push({ msg: (down ? 0x100 : 0x101) | (alt ? 4 : 0), wParam: vk, lParam: lp });
    if (down && ch) self.inputQ.push({ msg: alt ? 0x106 : 0x102, wParam: ch & 0xff, lParam: (alt ? 0x20000001 : 1) | scan });
    inputConst();
    diKey(vk, !!down);
    // Win98 DefWindowProc answers WM_SYSKEYDOWN VK_F4 with SC_CLOSE; the WAT
    // one does not (the web host leaves Alt+F4 to the browser), so the host
    // sends the SC_CLOSE behind the key.
    if (alt && down && vk === 0x73) { var m = self.mainWindow(); if (m) self.sysCommand(m.hwnd, 0xF060); }
  };
  // A WM_SYSCOMMAND on the program's own pump, as the Win98 taskbar sends it:
  // SC_CLOSE 0xF060, SC_MINIMIZE 0xF020, SC_RESTORE 0xF120. The program's
  // own SC_CLOSE / WM_CLOSE handling runs, so it can still ask to save.
  self.sysCommand = function (hwnd, sc) {
    if (!hwnd || !self.windows[hwnd]) return false;
    self.inputQ.push({ msg: 0x112, wParam: sc & 0xffff, lParam: 0, hwnd: hwnd });
    inputConst();
    self.dirty = true;
    return true;
  };
  // A menu command as a game-pad button (wine-assembly lib/touch-controls.js
  // _command): WM_COMMAND, wParam = the id, lParam 0, posted (never sent) to
  // the topmost visible top-level window. Queued with the host input, like
  // sysCommand, so it wakes a guest parked in GetMessage and is safe while
  // guest thread 0 runs on its own pthread.
  self.command = function (id) {
    var top = null;
    for (var k in self.windows) {
      var w = self.windows[k];
      if (w.child || !w.visible) continue;
      if (!top || (w.z || 0) > (top.z || 0)) top = w;
    }
    if (!top) return false;
    self.inputQ.push({ msg: 0x111, wParam: id & 0xffff, lParam: 0, hwnd: top.hwnd });
    inputConst();
    self.dirty = true;
    return true;
  };
  // The program's main window: the topmost captioned top-level window, shown
  // or minimised (minimised windows are not visible but still the program's).
  self.mainWindow = function () {
    var best = null;
    for (var k in self.windows) {
      var w = self.windows[k];
      if (w.child || !(w.visible || w.minimized)) continue;
      var cap = (w.style & 0x00C00000) === 0x00C00000 ? 1 : 0;
      // An owned window (Winamp's equalizer) stays above its owner without
      // being the program's main one; a dialog is what the user is looking at.
      cap = cap * 2 + (w.isDialog || !ownerOf(w) ? 1 : 0);
      if (!best || cap > best.cap || (cap === best.cap && w.z > best.w.z)) best = { w: w, cap: cap };
    }
    return best ? best.w : null;
  };

  // ---- Win16 (NE) modules -------------------------------------------------
  // Port of wine-assembly lib/dll-loader.js loadWin16Dlls and host.js
  // _stageWin16Module. load_pe takes an NE task as it takes a PE; what the
  // host adds is the task's own DLLs: the ones it imports are staged and
  // loaded right after load_pe (their segments continue the task's selector
  // arena), the ones it only LoadLibrary's (opts.win16Modules, the catalog's
  // list: Rodent's Revenge reaches WEPUTIL that way) get a module id and
  // their bytes arrive through host.win16_stage_module when asked for.
  // Files are read synchronously, so no eager preload is needed (the web
  // fetches them up front for the same reason, lib/app-files.js).
  var WIN16_MODULE_IDS = { KERNEL: 1, USER: 2, GDI: 3, KEYBOARD: 4, SOUND: 5, SHELL: 6, MMSYSTEM: 7, COMMDLG: 8, CARDS: 9 };
  var WIN16_SYSTEM_MODULES = 8, WIN16_DYNAMIC_BASE = 13, WIN16_DYNAMIC_MODULES = 24;
  var WIN16_EMULATED = { DDEML: 1, WIN87EM: 1, VER: 1, TOOLHELP: 1, AVIFILE: 1, MSVIDEO: 1, DISPLAY: 1, LZEXPAND: 1 };
  function win16ModuleNames(b) {
    if (!b || b.length < 0x40 || b[0] !== 0x4D || b[1] !== 0x5A) return [];
    var ne = (b[0x3c] | b[0x3d] << 8 | b[0x3e] << 16 | b[0x3f] << 24) >>> 0;
    if (ne + 0x40 > b.length || b[ne] !== 0x4E || b[ne + 1] !== 0x45) return [];
    var count = b[ne + 0x1e] | b[ne + 0x1f] << 8;
    var modTab = ne + (b[ne + 0x28] | b[ne + 0x29] << 8), nameTab = ne + (b[ne + 0x2a] | b[ne + 0x2b] << 8), out = [];
    for (var i = 0; i < count; i++) {
      var q = nameTab + (b[modTab + i * 2] | b[modTab + i * 2 + 1] << 8), n = b[q], name = '';
      for (var j = 0; j < n; j++) name += String.fromCharCode(b[q + 1 + j]);
      out.push(name);
    }
    return out;
  }
  // A module's file: NAME.DLL, .VBX or .EXE (wine-assembly lib/vfs-seed.js
  // win16FileCandidates; the reader is case-blind).
  function win16File(name) {
    if (!opts.readFile) return null;
    var stem = String(name).replace(/^.*[\\\/]/, '').replace(/\.(?:dll|vbx|exe)$/i, '');
    var ext = ['.DLL', '.VBX', '.EXE'];
    for (var i = 0; i < ext.length; i++) {
      var b = opts.readFile(stem + ext[i], stem + ext[i]);
      if (b && !b.lazy) return b;
    }
    return null;
  }
  self.win16Files = {};
  function loadWin16Dlls(exeBytes) {
    var e = self.exports;
    if (!e.load_ne_dll || !e.is_win16 || !e.is_win16()) return;
    var stride = e.win16_dll_staging(1) - e.win16_dll_staging(0);
    var appStride = e.win16_app_dll_staging_size ? e.win16_app_dll_staging_size() >>> 0 : 0x100000;
    var importedList = win16ModuleNames(exeBytes), imported = {}, staged = {}, loadedMods = [];
    importedList.forEach(function (n) { imported[n] = 1; });
    function stage(name, id) {
      var bytes = win16File(name);
      if (!bytes) return false;
      var room = id >= WIN16_DYNAMIC_BASE ? appStride : stride;
      if (bytes.length > room) { log('[win16] ' + name + ': ' + bytes.length + ' bytes exceeds the staging slot'); return false; }
      var base = e.win16_dll_staging(id) >>> 0, u8 = mem();
      u8.fill(0, base, base + room);
      u8.set(bytes, base);
      staged[id] = bytes;
      self.win16Files[name.toUpperCase()] = bytes;
      return true;
    }
    for (var name in WIN16_MODULE_IDS) {
      var id = WIN16_MODULE_IDS[name];
      if (id <= WIN16_SYSTEM_MODULES) continue;
      if (!stage(name, id)) continue;
      if (!imported[name]) continue;
      if (e.load_ne_dll(id)) { loadedMods.push({ name: name, id: id }); log('[win16] loaded ' + name); }
    }
    if (e.win16_dynamic_module_slot) {
      var slotName = function (i) {
        var at = e.win16_dynamic_module_slot(i) >>> 0, u8 = mem(), n = u8[at], s = '';
        for (var j = 0; j < n; j++) s += String.fromCharCode(u8[at + 1 + j]);
        return n ? s : null;
      };
      var claimed = {}, next = WIN16_DYNAMIC_BASE, i, nm;
      // load_pe already named the modules the task's fixups refer to; keep
      // their ids.
      for (i = 0; i < WIN16_DYNAMIC_MODULES; i++) {
        nm = slotName(i);
        if (!nm) break;
        claimed[nm] = 1;
        next = WIN16_DYNAMIC_BASE + i + 1;
        if (WIN16_EMULATED[nm.toUpperCase()]) continue;
        if (!stage(nm, WIN16_DYNAMIC_BASE + i)) { log('[win16] ' + nm + ': no DLL found, imports from it will stop the task'); continue; }
        if (e.load_ne_dll(WIN16_DYNAMIC_BASE + i)) { loadedMods.push({ name: nm, id: WIN16_DYNAMIC_BASE + i }); log('[win16] loaded ' + nm + ' as module ' + (WIN16_DYNAMIC_BASE + i)); }
        else log('[win16] ' + nm + ': not a loadable NE');
      }
      var rest = importedList.concat(opts.win16Modules || []);
      for (i = 0; i < rest.length; i++) {
        nm = rest[i];
        if (WIN16_MODULE_IDS[nm.toUpperCase()] || WIN16_EMULATED[nm.toUpperCase()] || claimed[nm]) continue;
        claimed[nm] = 1;
        if (next >= WIN16_DYNAMIC_BASE + WIN16_DYNAMIC_MODULES) { log('[win16] ' + nm + ': no module slot left'); continue; }
        var isImport = !!imported[nm];
        if (!isImport) {
          var b = win16File(nm);
          if (!b || b.length > appStride) continue;
        } else if (!stage(nm, next)) { log('[win16] ' + nm + ': no DLL found, imports from it will stop the task'); continue; }
        var slot = e.win16_dynamic_module_slot(next - WIN16_DYNAMIC_BASE) >>> 0, u8 = mem();
        u8[slot] = nm.length;
        for (var k = 0; k < nm.length; k++) u8[slot + 1 + k] = nm.charCodeAt(k);
        if (!isImport) { log('[win16] registered ' + nm + ' as module ' + next + ' for LoadLibrary'); next++; continue; }
        if (e.load_ne_dll(next)) { loadedMods.push({ name: nm, id: next }); log('[win16] loaded ' + nm + ' as module ' + next); next++; }
        else { mem()[slot] = 0; log('[win16] ' + nm + ': not a loadable NE'); }
      }
    }
    // LibEntry of every imported DLL before the task, dependencies first
    // (wine-assembly queueWin16DllInits).
    if (!e.win16_queue_dll_init || !e.win16_begin_dll_inits || !loadedMods.length) return;
    var byName = {}, seen = {};
    loadedMods.forEach(function (m) { byName[m.name.toUpperCase()] = m; });
    function visit(m) {
      if (seen[m.id]) return;
      seen[m.id] = 1;
      win16ModuleNames(staged[m.id]).forEach(function (d) { var x = byName[d.toUpperCase()]; if (x) visit(x); });
      e.win16_queue_dll_init(m.id);
    }
    loadedMods.forEach(visit);
    e.win16_begin_dll_inits();
  }
  // A 16-bit LoadLibrary of a module nothing imported: put its bytes in the
  // id's staging slot (wine-assembly host.js _stageWin16Module). 0 = no such
  // file, a LoadLibrary failure.
  imports.win16_stage_module = function (pstr, id) {
    var e = self.exports, u8 = mem(), n = u8[pstr >>> 0], name = '';
    for (var i = 0; i < n; i++) name += String.fromCharCode(u8[(pstr >>> 0) + 1 + i]);
    var bytes = self.win16Files[name.toUpperCase().replace(/\.(?:DLL|VBX|EXE)$/, '')] || win16File(name);
    if (!bytes || !e.win16_dll_staging) return 0;
    var room = e.win16_app_dll_staging_size ? e.win16_app_dll_staging_size() >>> 0 : 0x100000;
    if (bytes.length > room) return 0;
    var base = e.win16_dll_staging(id) >>> 0;
    u8 = mem();
    u8.fill(0, base, base + room);
    u8.set(bytes, base);
    return bytes.length;
  };

  // ---- audio (lib/_wine_audio.js): waveOut + DirectSound, one JS mix ----
  // opts.audioOut is the output ({start, write, status, stop}: env.pcm via
  // _tone.js) or null for a silent wall-clock mixer; opts.audioCapture keeps
  // that many seconds of the mix for tests.
  // The host's native mixer (env.wine.audio, engine/wine/wine_audio.c) when
  // it has one; opts.audioMix 'js' keeps the JS mixer. Never with
  // opts.audioOff (the imports stay the logging stubs). opts.audioAB: extra
  // start() knobs for A/B (docs/berrry-wine.md, The native mixer).
  var nativeMix = !opts.audioOff && opts.audioMix !== 'js' && opts.native && opts.native.audio || null;
  self.audio = WineAudio.create({
    nativeMix: nativeMix, lead: opts.audioLead || 0, ahead: opts.audioAhead !== false, ab: opts.audioAB || null,
    mem: mem, exports: function () { return self.exports; }, native: N,
    out: opts.audioOut || null, capture: opts.audioCapture || 0, log: log, cursor: opts.audioCursor, legacyLead: opts.audioLegacyLead,
    // MIDI: opts.midi is env.midi (absent: midiOutGetNumDevs stays 0),
    // opts.soundfont() the SoundFont's absolute path or null while it is not
    // fetched, opts.onMidiWant() asks the app to fetch it.
    midi: opts.audioOff ? null : opts.midi || null, soundfont: opts.soundfont, onMidiWant: opts.onMidiWant,
    onMidiBusy: function (b) { if (b) constClear('midi_stream_service'); else constSet('midi_stream_service', 0); },
    threaded: function () { return !!self.threaded; },
    // opts.benchClock: the JS mixer's clock is the guest's (benchRun).
    now: opts.benchClock ? function () { return guestNow(); } : null,
  });
  // opts.audioOff: leave voice_* / wave_out_* as the logging stubs (A/B).
  if (!opts.audioOff) Object.keys(self.audio.imports).forEach(function (k) { imports[k] = self.audio.imports[k]; });

  // ---- Glide (lib/_wine_glide.js): the web's software 3dfx path ----------
  // Packets become draws the wasm's own D3D rasteriser shades; the front
  // buffer is a 32 bpp surface in guest memory that compose() lays over the
  // window's client area, as the web's GPU frame layer (renderer.js
  // _frameLayerOffset). A null hwnd means the DirectX present window.
  self.glide = Glide.createBridge({
    exports: function () { return self.exports; }, mem: mem, log: log, statsMs: 10000,
    onPresent: function (f) {
      var h = f.hwnd >>> 0, e = self.exports;
      if (!h && e && e.get_dx_present_hwnd) h = e.get_dx_present_hwnd() >>> 0;
      self.glideHwnd = h || -1; self.glideN = (self.glideN | 0) + 1; if (h) touchWin(h); else touchAll();
    },
    onClose: function () { self.glideHwnd = 0; touchAll(); },
  });
  imports.glide_submit = self.glide.submit;

  // ---- constant answers (engine/wine/wine_bind.h wine_const) --------------
  // An import whose answer only changes when JS changes it is answered in C
  // while it holds (env.wine.threads.constSet): a guest thread then never
  // waits on this thread for it. Off with importStats (those count in JS).
  var constIdx = {};
  function constOn() { return !!(N && N.constSet) && !opts.importStats; }
  function constSet(name, v) { var i = constIdx[name]; if (i !== undefined && constOn()) N.constSet(i, v >>> 0); }
  function constClear(name) { var i = constIdx[name]; if (i !== undefined && constOn()) N.constClear(i); }
  function constHits(name) { var i = constIdx[name]; return i !== undefined && constOn() ? N.constHits(i) >>> 0 : 0; }
  function mouseConst() {
    constSet('get_mouse_buttons_live', self.mouseButtons);
    constSet('get_mouse_buttons', self.mouseButtons);
  }

  // ---- boot ---------------------------------------------------------------
  // Every import the module declares must exist; the ones this host does not
  // implement become logging stubs (0 / no-op).
  var names = opts.importNames || [];
  for (var n = 0; n < names.length; n++) {
    if (!imports[names[n]]) imports[names[n]] = stub(names[n], 0);
    constIdx[names[n]] = n;
  }
  // Answers that only change when JS changes them, left in C from the start.
  constSet('net_frame_peek', 0);          // no virtual LAN wire
  constSet('midi_stream_service', 0);   // no stream queued yet (onMidiBusy)
  constSet('cs_released', 0);           // always 0 here (see imports.cs_released)
  inputConst();
  mouseConst();
  // importStats: count calls per import (the perf line prints the top ones;
  // what is hot decides which imports the C glue serves natively).
  if (opts.importStats) {
    self.importCounts = {};
    Object.keys(imports).forEach(function (k) {
      var f = imports[k];
      imports[k] = function () { self.importCounts[k] = (self.importCounts[k] || 0) + 1; return f.apply(null, arguments); };
    });
  }
  // The registry (lib/_wine_registry.js, the web's lib/storage.js rules).
  // opts.registry is the program's saved key tree (JSON), changed in place;
  // opts.onRegistry fires after each write so the caller can persist it.
  // The reg_* imports used to fail every call: Heroes II then took its
  // no-settings path into WinGStretchBlt, which the guest does not have.
  self.registry = Registry.create({
    exports: function () { return self.exports; }, mem: mem,
    data: opts.registry || {}, onChange: opts.onRegistry,
  });
  Object.keys(self.registry.imports).forEach(function (k) { imports[k] = self.registry.imports[k]; });
  self.imports = imports;

  var inst = opts.instantiate(imports);
  self.exports = inst.exports;
  self.buffer = inst.buffer;   // ArrayBuffer over the whole linear memory
  mem();

  self.loadExe = function (bytes, name, args) {
    var e = self.exports;
    self.files[(name || 'APP.EXE').toUpperCase()] = { bytes: bytes };
    if (e.set_hwnd_base) e.set_hwnd_base(0x10001);  // first process session (wine-assembly lib/process-desktop.js)
    if (e.set_api_log) e.set_api_log(opts.apiLog ? 1 : 0);
    // The uop tier is off in the guest until the host turns it on; the web
    // host does so for every app unless the catalog says uop:false
    // (wine-assembly host.js set_uop). Without it block-heavy loaders
    // (Moorhuhn's LZ decode) run several times slower.
    if (e.set_uop) e.set_uop(opts.uop === false ? 0 : 1);
    // The catalog's desktopColorDepth (wine-assembly host.js): 8 = an indexed
    // desktop, set before any window exists.
    if (e.set_desktop_color_depth) e.set_desktop_color_depth(opts.colorDepth === 8 ? 8 : 32);
    // timeSetEvent callbacks on a winmm timer guest thread, started by the
    // first timeSetEvent (the Windows model; on by default in the web's
    // browser and test/run.js). Without it they wait for the main thread's
    // pump or a slice boundary. opts.mmTimerThread false keeps that (A/B).
    if (e.set_mm_timer_thread_mode && opts.mmTimerThread !== false) e.set_mm_timer_thread_mode(1);
    // Direct3D immediate mode on GPU stream v2 (src/09abg-d3dim-gps.wat):
    // WAT lowers D3DIM itself and the host's GL thread draws it (env.wine
    // gps*), the frames coming back through Lock (READBACK) with the web's
    // lazy sync. Since wine-assembly 36cfef40c that is the only D3DIM path
    // (the guest's software rasterizer is gone): a host without an executor
    // (the Kindle) refuses the kick and the draw traps. Glide is always on
    // the stream; OpenGL and D3D9 need the web's host-side GL frontend
    // (lib/gl-compat.js), which this host does not have.
    var gpsOn = G && G.gpsStats().backend !== 'none';
    if (gpsOn && e.d3dim_lazy_enable) e.d3dim_lazy_enable(1);
    var staging = e.get_staging() >>> 0, cap = e.get_staging_size() >>> 0;
    if (bytes.length > cap) throw new Error('exe larger than staging (' + bytes.length + ' > ' + cap + ')');
    // Process identity first: load_pe may build argv while it resolves
    // imports (same order as wine-assembly test/run.js).
    if (e.set_exe_drive) e.set_exe_drive(2); // C:
    var nm = (name || 'APP.EXE');
    var u8 = mem();
    for (var i = 0; i < nm.length; i++) u8[staging + i] = nm.charCodeAt(i);
    if (e.set_exe_name) e.set_exe_name(staging, nm.length);
    // The catalog's launch arguments (Heroes II's /R0), after the exe name as
    // the web's configureExeOwned does: GetCommandLineA appends them.
    if (args && e.set_extra_cmdline) {
      for (i = 0; i < args.length; i++) u8[staging + i] = args.charCodeAt(i) & 0xff;
      e.set_extra_cmdline(staging, args.length);
    }
    u8.set(bytes, staging);
    var entry = e.load_pe(bytes.length) >>> 0;
    // opts.environment: the catalog's process environment, staged name\0value\0
    // (wine-assembly lib/process-boot.js stageEnvironmentVariable).
    Object.keys(opts.environment || {}).forEach(function (k) {
      var v = String(opts.environment[k]), m = mem(), at = e.get_staging() >>> 0;
      for (var j = 0; j < k.length; j++) m[at + j] = k.charCodeAt(j) & 0xff;
      m[at + k.length] = 0;
      for (j = 0; j < v.length; j++) m[at + k.length + 1 + j] = v.charCodeAt(j) & 0xff;
      m[at + k.length + 1 + v.length] = 0;
      if (!e.set_process_environment_a || !e.set_process_environment_a(at, at + k.length + 1)) log('[wine] could not set ' + k);
    });
    log('[wine] PE loaded, entry 0x' + entry.toString(16));
    applyCompat(name);
    // A 16-bit task's DLLs continue the selector arena load_pe started.
    loadWin16Dlls(bytes);
    if (e.init_dx_com_thunks) e.init_dx_com_thunks();
    // An NE task's DLLs are NE modules, loaded above; the PE loader would
    // only reject them.
    if (!(e.is_win16 && e.is_win16())) loadStaticDlls();
    return entry;
  };

  // The web's per-exe byte patches (lib/_wine_compat.js), each written only
  // over exactly the bytes it expects (wine-assembly lib/app-profiles.js
  // applyExeCompatibilityPatches).
  function applyCompat(exeName) {
    var list = COMPAT[String(exeName || '').replace(/^.*[\\\/]/, '').toLowerCase()] || [];
    list.forEach(function (p) {
      var e = self.exports, u8 = mem(), wa = [], i;
      for (i = 0; i < p.expected.length; i++) {
        wa.push(e.guest_to_wasm(p.addr + i) >>> 0);
        if (u8[wa[i]] !== p.expected[i]) { log('[wine] compat: not patching ' + p.label + ' (unexpected bytes)'); return; }
      }
      for (i = 0; i < wa.length; i++) u8[wa[i]] = p.replacement[i];
      log('[wine] compat: ' + p.label);
    });
  }

  // ---- static DLLs ---------------------------------------------------------
  // A program's own DLLs (SOL.EXE -> CARDS.DLL, CALC.EXE -> MSVCRT.DLL,
  // WORDPAD -> RICHED20 -> USP10) are real PE images. Every import that we
  // have a file for is mapped, recursively, dependencies first (wine-assembly
  // lib/process-boot.js resolveDllGraph); the exe's IAT and each DLL's IAT
  // are patched against the mapped set; DllMains run in load order; then the
  // thunk table is sealed. Which DLLs are real files is decided by what the
  // program ships and what the catalog fetched (lib/_wine_catalog.js lists
  // the web's dll-registry DLL_PATHS ones per app); the rest are the
  // emulator's built-in thunks. A single-threaded port of lib/dll-loader.js
  // (loadDll, patchExeImportsLocked, patchDllImportsLocked, dllMainSteps,
  // initCardsDllSteps).
  // comctl32: the guest's common controls are WAT only (wine-assembly
  // a6e88fb7d); the Win98 file's DllMain thunks to 16-bit COMMCTRL and traps.
  var NEVER_FILE = /^(kernel32|user32|gdi32|advapi32|ntdll|shell32|ole32|winmm|ddraw|dsound|dinput|version|comctl32)(\.dll)?$/i;
  // Import DLL names of a PE image in a byte array (file offsets via the
  // section table); [] for anything that is not a PE32.
  function peImportNames(b) {
    function u16(o) { return b[o] | b[o + 1] << 8; }
    function u32(o) { return (b[o] | b[o + 1] << 8 | b[o + 2] << 16 | b[o + 3] << 24) >>> 0; }
    if (!b || b.length < 0x40 || u16(0) !== 0x5A4D) return [];
    var pe = u32(0x3c);
    if (pe + 0x100 > b.length || u32(pe) !== 0x4550) return [];
    var nsec = u16(pe + 6), opt = pe + 24, sec = opt + u16(pe + 20);
    var impRva = u32(opt + 104);
    function off(rva) {
      for (var i = 0; i < nsec; i++) {
        var o = sec + i * 40, va = u32(o + 12), sz = Math.max(u32(o + 8), u32(o + 16));
        if (rva >= va && rva < va + sz) return rva - va + u32(o + 20);
      }
      return -1;
    }
    var d = impRva ? off(impRva) : -1, out = [];
    for (; d >= 0 && d + 20 <= b.length; d += 20) {
      var ilt = u32(d), nameRva = u32(d + 12);
      if (!ilt && !nameRva) break;
      var n = off(nameRva), str = '';
      for (; n >= 0 && n < b.length && b[n] && str.length < 64; n++) str += String.fromCharCode(b[n]);
      if (str) out.push(str);
    }
    return out;
  }
  self.peImportNames = peImportNames;
  // DLL file names to map for `names`, dependencies before dependants.
  function dllGraph(names, seen, order) {
    for (var i = 0; i < names.length; i++) {
      var nm = names[i].toUpperCase();
      if (!/\./.test(nm)) nm += '.DLL';
      if (seen[nm]) continue;
      // opts.loadable: the web's rule (dll-registry LOADABLE_DLLS: DLL_PATHS
      // plus APP_LOCAL_DLLS); without it, any file but a core system DLL.
      if ((opts.loadable && opts.loadable.indexOf(nm.toLowerCase()) < 0) || NEVER_FILE.test(nm)) continue;
      seen[nm] = true;
      var f = lookupFile(nm);
      if (!f) continue;
      dllGraph(peImportNames(f.bytes), seen, order);
      order.push({ name: nm, file: f });
    }
    return order;
  }
  function g2w(ga) { return self.exports.guest_to_wasm(ga >>> 0) >>> 0; }
  function cstr(wa, max) {
    var u8 = mem(), s = '';
    for (var i = 0; i < (max || 256); i++) { var c = u8[wa + i]; if (!c) break; s += String.fromCharCode(c); }
    return s;
  }
  function exeImportNames() {
    var e = self.exports, dv = self.dv, base = e.get_image_base() >>> 0, out = [];
    var peOff = dv.getUint32(g2w(base + 0x3c), true);
    if (dv.getUint32(g2w(base + peOff), true) !== 0x4550) return out;
    var importRva = dv.getUint32(g2w(base + peOff + 128), true);
    if (!importRva) return out;
    for (var d = g2w(base + importRva); ; d += 20) {
      var ilt = dv.getUint32(d, true), nameRva = dv.getUint32(d + 12, true);
      if (!ilt && !nameRva) break;
      out.push({ name: cstr(g2w(base + nameRva)), nameRva: nameRva, importRva: importRva });
    }
    return out;
  }
  function dllRow(di) { return self.exports.get_dll_table() + di * 32; }
  function dllExportName(di) {
    var dv = self.dv, row = dllRow(di);
    var addr = dv.getUint32(row, true) >>> 0, expRva = dv.getUint32(row + 8, true) >>> 0;
    if (!expRva) return '';
    return cstr(g2w(addr + dv.getUint32(g2w(addr + expRva) + 12, true)));
  }
  self.findDllExport = function (dllBase, name) {
    var e = self.exports, dv = self.dv, n = e.get_dll_count() >>> 0, expRva = 0;
    for (var di = 0; di < n; di++) if ((dv.getUint32(dllRow(di), true) >>> 0) === dllBase) { expRva = dv.getUint32(dllRow(di) + 8, true); break; }
    if (!expRva) return 0;
    var ed = g2w(dllBase + expRva);
    var num = dv.getUint32(ed + 24, true), funcs = dv.getUint32(ed + 28, true);
    var names = dv.getUint32(ed + 32, true), ords = dv.getUint32(ed + 36, true);
    for (var i = 0; i < num; i++) {
      if (cstr(g2w(dllBase + dv.getUint32(g2w(dllBase + names + i * 4), true)), 64) !== name) continue;
      var ord = dv.getUint16(g2w(dllBase + ords + i * 2), true);
      return (dllBase + dv.getUint32(g2w(dllBase + funcs + ord * 4), true)) >>> 0;
    }
    return 0;
  };
  // Call guest code at `addr` with stdcall `args` on the current stack and run
  // it to the 0 sentinel return address, then restore the caller's CPU state.
  self.callGuest = function (addr, args, what) {
    var e = self.exports, dv = self.dv;
    var regs = ['eax', 'ecx', 'edx', 'ebx', 'ebp', 'esi', 'edi'].filter(function (r) { return e['get_' + r] && e['set_' + r]; })
      .map(function (r) { return [r, e['get_' + r]()]; });
    var eip = e.get_eip(), esp = e.get_esp();
    var yr = e.get_yield_reason ? e.get_yield_reason() : 0, yf = e.get_yield_flag ? e.get_yield_flag() : 0;
    var fs = e.get_fs_base ? e.get_fs_base() >>> 0 : 0, seh = fs ? dv.getUint32(g2w(fs), true) : 0;
    var sp = esp >>> 0;
    for (var i = args.length - 1; i >= 0; i--) { sp -= 4; dv.setUint32(g2w(sp), args[i] >>> 0, true); }
    sp -= 4; dv.setUint32(g2w(sp), 0, true);
    e.set_esp(sp); e.set_eip(addr);
    if (e.clear_yield) e.clear_yield();
    if (e.set_yield_state) e.set_yield_state(0, 0);
    var ret = 0, ok = false;
    try {
      for (var n = 0; n < 64; n++) {
        e.run(2000000);
        if ((e.get_eip() >>> 0) <= 2) { ok = true; ret = e.get_eax() >>> 0; break; }
        // A Sleep in here must take its time: GTA 2's d3ddll.dll clocks the
        // CPU over Sleep(500) in its DllMain and divides by the ticks between
        // (wine-assembly lib/dll-loader.js callDllMain, advanceGuestTime).
        if (e.get_sleep_yielded && e.get_sleep_yielded()) {
          var nap = e.get_sleep_timeout ? e.get_sleep_timeout() >>> 0 : 0;
          if (nap && opts.native && opts.native.sleep) opts.native.sleep(nap);
        }
        var y = e.get_yield_reason ? e.get_yield_reason() >>> 0 : 0;
        if (y === 2) break;
        if (y) e.clear_yield();
      }
      if (!ok) log('[wine] ' + what + ' did not return');
    } finally {
      if (!(e.get_yield_reason && (e.get_yield_reason() >>> 0) === 2)) {
        e.set_esp(esp); e.set_eip(eip);
        regs.forEach(function (r) { e['set_' + r[0]](r[1]); });
        if (e.set_yield_state) e.set_yield_state(yr, yf);
        if (fs) dv.setUint32(g2w(fs), seh, true);
      }
    }
    return ret;
  };
  function baseOf(n) { return n.toUpperCase().replace(/\.DLL$/, ''); }
  function patchImports(imageBase, importRva, rows) {
    var e = self.exports, dv = self.dv;
    if (!importRva) return;
    for (var d = g2w(imageBase + importRva); ; d += 20) {
      var ilt = dv.getUint32(d, true), nameRva = dv.getUint32(d + 12, true);
      if (!ilt && !nameRva) break;
      var want = baseOf(cstr(g2w(imageBase + nameRva)));
      for (var i = 0; i < rows.length; i++) {
        var r = rows[i];
        if (r.addr === imageBase || (baseOf(r.name) !== want && baseOf(r.exportName) !== want)) continue;
        if (e.bind_dll_dependency && !e.bind_dll_dependency(imageBase, r.di)) continue;
        e.patch_caller_iat(imageBase, importRva, imageBase + nameRva, r.di);
        break;
      }
    }
  }
  self.loaded = {};   // DLL file name -> base address, every DLL mapped so far
  function loadStaticDlls() {
    var e = self.exports;
    if (!e.load_dll || !e.get_dll_table) return;
    var order = dllGraph(exeImportNames().map(function (x) { return x.name; }).concat(opts.dlls || []), {}, []);
    var base = e.get_image_base() >>> 0;
    var imps = exeImportNames();
    mapDlls(order, function (rows) { patchImports(base, imps.length ? imps[0].importRva : 0, rows); });
    if (e.seal_thunks) e.seal_thunks();
  }
  // Map `order` (dependencies first), patch each one's imports against
  // everything mapped (patchMore: the exe too, at boot), run the DllMains.
  function mapDlls(order, patchMore) {
    var e = self.exports, rows = [];
    for (var i = 0; i < order.length; i++) {
      var nm = order[i].name, bytes = order[i].file.bytes;
      if (bytes.length > (e.get_staging_size() >>> 0)) { log('[wine] ' + nm + ' too large'); continue; }
      if (e.dll_load_lock_begin) e.dll_load_lock_begin();
      mem().set(bytes, e.get_staging() >>> 0);
      var addr = e.get_next_dll_addr() >>> 0;
      if (e.set_next_dll_explicit_root) e.set_next_dll_explicit_root(1);
      var main = e.load_dll(bytes.length, addr) >>> 0;
      if (e.dll_load_lock_end) e.dll_load_lock_end();
      var di = e.get_last_loaded_dll_index ? e.get_last_loaded_dll_index() | 0 : (e.get_dll_count() | 0) - 1;
      if (di < 0) { log('[wine] ' + nm + ' rejected by the loader'); continue; }
      addr = self.dv.getUint32(dllRow(di), true) >>> 0;
      log('[wine] DLL ' + nm + ' at 0x' + addr.toString(16) + ' DllMain 0x' + main.toString(16));
      self.loaded[nm] = addr;
      var peOff = self.dv.getUint32(g2w(addr + 0x3c), true);
      rows.push({ name: nm, addr: addr, main: main, di: di, exportName: dllExportName(di),
        importRva: self.dv.getUint32(g2w(addr + peOff + 128), true) >>> 0 });
    }
    if (!rows.length) return rows;
    if (patchMore) patchMore(rows);
    var all = rows.slice();
    for (var k in self.loaded) {
      if (rows.some(function (r) { return r.name === k; })) continue;
      var di = dllIndexOf(self.loaded[k]);
      if (di >= 0) all.push({ name: k, addr: self.loaded[k], di: di, exportName: dllExportName(di) });
    }
    rows.forEach(function (r) { patchImports(r.addr, r.importRva, all); });
    rows.forEach(function (l) {
      var ok = 1;
      if (l.main) ok = self.callGuest(l.main, [l.addr, 1, 1], l.name + '!DllMain');
      if (e.complete_dll_initialize && e.get_dll_generation) {
        var gen = e.get_dll_generation(l.di) >>> 0;
        e.complete_dll_initialize(l.di, gen, ok ? 1 : 2);
      } else if (e.mark_dll_initialized) e.mark_dll_initialized(l.addr);
      if (/^cards(\.dll)?$/i.test(l.name) && e.guest_alloc) {
        // Prime CARDS.DLL's card geometry before the first cdtDraw (same as
        // wine-assembly initCardsDllSteps).
        var init = self.findDllExport(l.addr, 'cdtInit');
        if (init) {
          var p = e.guest_alloc(8) >>> 0;
          e.guest_write32(p, 0); e.guest_write32(p + 4, 0);
          self.callGuest(init, [p, p + 4], 'CARDS!cdtInit');
          log('[wine] cdtInit card ' + (e.guest_read32(p) >>> 0) + 'x' + (e.guest_read32(p + 4) >>> 0));
        }
      }
    });
    return rows;
  }
  function dllIndexOf(addr) {
    var e = self.exports, n = e.get_dll_count ? e.get_dll_count() | 0 : 0;
    for (var i = 0; i < n; i++) if ((self.dv.getUint32(dllRow(i), true) >>> 0) === addr) return i;
    return -1;
  }
  // LoadLibrary at run time (yield 5, wine-assembly lib/process-boot.js
  // completeLoadLibrarySteps): map the named file and the registry DLLs it
  // imports that are not mapped yet, run their DllMains, and answer the
  // parked call with the module (or 0 + ERROR_MOD_NOT_FOUND).
  function serviceLoadLibrary() {
    var e = self.exports;
    // The same yield carries FreeLibrary (and the DLL detach at exit). The
    // module stays mapped (no detach callbacks, no unmapping): a leaked DLL
    // is harmless here and a later LoadLibrary finds it again. FreeLibrary
    // answers TRUE; FreeLibraryAndExitThread ends the thread as asked.
    var unload = e.take_dll_unload_kind ? e.take_dll_unload_kind() | 0 : 0;
    if (unload) {
      if (unload === 2 && e.exit_thread_after_dll_unload) {
        e.exit_thread_after_dll_unload(e.get_dll_unload_exit_code() >>> 0);
        return;
      }
      if (unload !== 3) e.set_eax(1);
      e.clear_yield();
      resumeSentinel();
      return;
    }
    var keep = e.take_loadlib_keep_regs ? e.take_loadlib_keep_regs() : 0;
    var saved = keep ? [e.get_eax(), e.get_ecx(), e.get_edx()] : null;
    var nameWA = e.get_loadlib_name ? e.get_loadlib_name() >>> 0 : 0;
    var full = nameWA ? cstr(nameWA, 260) : '';
    var file = full.split('\\').pop().toUpperCase();
    if (file && !/\./.test(file)) file += '.DLL';
    var addr = self.loaded[file] || 0;
    if (!addr && file) {
      var f = lookupFile(full) || lookupFile(file);
      if (f) {
        var seen = {}; for (var k in self.loaded) seen[k] = true;
        seen[file] = true;
        var order = dllGraph(peImportNames(f.bytes), seen, []);
        order.push({ name: file, file: f });
        try { mapDlls(order); } catch (err) { log('[wine] LoadLibrary ' + file + ': ' + (err && err.message || err)); }
        addr = self.loaded[file] || 0;
      }
    }
    log('[wine] LoadLibrary ' + (full || '?') + ' -> 0x' + addr.toString(16));
    if (!addr && e.set_last_error) e.set_last_error(126);
    if (saved) { e.set_eax(saved[0]); e.set_ecx(saved[1]); e.set_edx(saved[2]); }
    else e.set_eax(addr);
    e.clear_yield();
    resumeSentinel();
  }
  // A call that parked with EIP 0 (the sentinel) returns to the address on
  // top of the guest stack (wine-assembly dll-loader.js
  // resumeAfterLoadLibraryYield). Without this the guest ran at address 0.
  function resumeSentinel() {
    var e = self.exports;
    if ((e.get_eip() >>> 0) !== 0 || !e.set_eip || !e.set_esp) return;
    var esp = e.get_esp() >>> 0, ret = self.dv.getUint32(g2w(esp), true) >>> 0;
    if (!ret) return;
    e.set_eip(ret); e.set_esp((esp + 4) >>> 0);
  }

  // Run guest blocks until `budgetMs` of host time is used or the guest
  // parks (idle in GetMessage, waiting). Returns blocks run.
  // Main-thread scheduling follows wine-assembly lib/thread-manager.js
  // (checkMainYield / checkMainMessageWaitOwned) and lib/guest-main-owner.js:
  //   7  GetMessage parked: resume only when a message is pending (posted,
  //      timer due, or host input), by completing the call and jumping to its
  //      return address. Clearing the yield instead re-enters GetMessage with
  //      its frame already consumed and the guest returns into its stack.
  //   Sleep(n): leaves yield 0 but sets sleep_yielded; hold main until due.
  //   14/15 spin parks: give up the slice.
  // Returns true when the guest is idle (nothing to do until input/time).
  self.idle = false;
  self.sleepUntil = 0;
  function messageWaitResume(e) {
    var hostInput = inputReady();
    if (!(e.has_pending_message && e.has_pending_message()) && !hostInput) return false;
    var ret = e.guest_read32(e.get_esp()) >>> 0, parked = e.get_eip() >>> 0;
    var ok = !!e.resume_message_wait();
    if (opts.verbose) log('[wine] resume_message_wait input=' + self.inputQ.length + ' -> ' + ok);
    // A message that entered a USER hook (WH_KEYBOARD) already set EIP.
    if (ok) { if ((e.get_eip() >>> 0) === parked) e.set_eip(ret); return true; }
    return false;
  }
  // Guest thread 0 on its own pthread (env.wine.threads.start): this JS
  // thread only answers the imports it posts (serve), maps DLLs for its
  // LoadLibrary yields, and passes on whether host input is waiting.
  function runThreaded(budgetMs) {
    var t0 = Date.now();
    // A frame slice (not boot, not INK, no sound) ends as soon as thread 0
    // has drawn and gone back to wait for its next message: SkiFree's frame
    // takes ~2 ms of its 12, and the rest kept the A142 at 25 renders/s.
    var seq = budgetMs <= 30 && !self.audio.active() && self.threadStatus ? self.threadStatus.idleSeq : undefined;
    for (;;) {
      var left = budgetMs - (Date.now() - t0);
      N.input(inputReady() ? 1 : 0);
      self.audio.pump();
      // Serve in short turns while sound plays, so the mix stays ahead.
      N.serve(left > 0 ? (self.audio.active() && left > 8 ? 8 : left) : 0, seq);
      var st = N.status();
      threadLog(st);
      if (st.t0 === 'loadlibrary') { serviceLoadLibrary(); N.resume(); continue; }
      if (st.t0 === 'exited') { self.exited = true; break; }
      if (st.t0 === 'trapped') { self.fatal = self.fatal || 'guest thread 0 trapped (see log)'; break; }
      if (self.exited || self.fatal || Date.now() - t0 >= budgetMs) break;
      if (seq !== undefined && st.idleSeq !== seq) { seq = st.idleSeq; if (self.dirty) break; }
    }
    self.idle = false;
    return false;
  }
  // GL draws the guest moved off the GPU (upstream $glg_decline: stat 14
  // counts them, 16+why each reason): logged once per change of reasons and
  // at most every 5 s; opts.glStrict (wine@full glStrict=1) stops the
  // program on the first one, so a fallback is a failure, not a slow frame.
  var glDecl = 0, glWhy = [], glSeen = '', glLogAt = 0;
  function glFallbacks() {
    var e = self.exports;
    if (!e || !e.gl_gps_stat || !e.gl_gps_active || !e.gl_gps_active()) return;
    var n = e.gl_gps_stat(14) >>> 0;
    if (n === glDecl) return;
    var got = [], keys = [];
    for (var r = 1; r < 32; r++) {
      var c = e.gl_gps_stat(16 + r) >>> 0, d = c - (glWhy[r] || 0);
      if (d > 0) { got.push('why=' + r + ' ' + (GL_WHY[r] || '?') + ' x' + d); keys.push(r); }
      glWhy[r] = c;
    }
    var line = '[wine] GL fallback to software: ' + (n - glDecl) + ' (total ' + n + ') ' + got.join(', ');
    glDecl = n;
    if (opts.glStrict) { log(line); self.fatal = self.fatal || 'GL fallback: ' + got.join(', '); return; }
    var now = Date.now(), k = keys.join(',');
    if (k !== glSeen || now - glLogAt >= 5000) { log(line); glSeen = k; glLogAt = now; }
  }
  function threadLog(st) {
    for (var i = 0; i < st.log.length; i++) log(st.log[i]);
    if (self.threaded) { self.stats.blocks = st.blocks; self.stats.ms = st.runMs; }
    self.threadStatus = st;
  }
  // End of a render / onInput: let thread 0's pthread back in (JS keeps the
  // instance lock from its first export call until here or the next serve).
  self.release = function () { if (N) N.release(); };
  // Between the phases of a frame (apps/tools/wine@full): feed the JS mixer
  // and answer the imports guest threads posted meanwhile. NFS II SE's sound
  // thread reads its music file (fs_read_file_result, ~40 a second) between
  // reading the play cursor and writing the ring; each read waited for the
  // JS thread's whole frame (up to 64 ms on the A142) and the write landed
  // behind the mix (late rewrites).
  self.service = function () {
    self.audio.pump();
    if (N && self.threaded && !self.exited && !self.fatal) N.serve(0);
  };
  self.run = function (budgetMs, batch) {
    var r = runGuest(budgetMs, batch);
    glFallbacks();
    return r;
  };
  function runGuest(budgetMs, batch) {
    if (persistAt && Date.now() - persistAt > 2000) persistFlush();
    fitDisplayMode();
    if (N && !self.started) {
      self.started = true;
      self.threaded = !!N.start();
      log('[wine] threads: ' + N.status().mode);
    }
    if (self.threaded) return runThreaded(budgetMs);
    if (!N) return runSlice(budgetMs, batch);
    // Thread 0 runs here, on the JS thread. When it is idle (Sleep, a
    // message wait, a handle wait), answer the other guest threads in short
    // turns and run thread 0 again as soon as it may continue: a thread it
    // waits for may finish in microseconds, and a Sleep(5) loop polling a
    // worker's flag (NFS2 SE) stalled when the whole remaining slice went
    // to serving.
    var start = Date.now();
    for (;;) {
      var idle = runSlice(budgetMs - (Date.now() - start), batch);
      var rest = budgetMs - (Date.now() - start);
      if (!idle || self.exited || self.fatal || rest <= 0 || !N.status().threads) return idle;
      var turn = Math.min(rest, 2);
      if (self.sleepUntil) turn = Math.min(rest, Math.max(0, self.sleepUntil - guestNow()));
      if (self.audio.active()) turn = Math.min(turn, 8);
      N.serve(turn);
      self.audio.pump();
    }
  }
  function runSlice(budgetMs, batch) {
    // Blocks per e.run: adapted so one call stays well inside the budget.
    // A D3D program that never waits renders many frames per 20000 blocks,
    // which overran a 20 ms slice to ~70 ms on the iPad (10 fps shown).
    var e = self.exports, t0 = Date.now(), b = batch || self.batch;
    self.idle = false;
    while (!self.exited && !self.fatal) {
      var now = Date.now();
      if (N) { N.serve(0); threadLog(N.status()); }
      if (self.sleepUntil) {
        if (guestNow() < self.sleepUntil) { self.idle = true; break; }
        self.sleepUntil = 0;
      }
      // Cross-thread SendMessage (engine/wine/wine_threads.c send_step):
      // thread 0's own (yield 10) and the ones waiting for it.
      if (N && N.sends) N.sends();
      self.audio.pump();
      if (N && N.fireWaveCallbacks) N.fireWaveCallbacks();
      if (self.audio.midi) self.audio.midi.fireCallbacks();
      var y0 = e.get_yield_reason() >>> 0;
      if (opts.verbose && self.inputQ.length) log('[wine] run: yield=' + y0 + ' input=' + self.inputQ.length);
      if (y0 === 7 && !messageWaitResume(e)) { self.idle = true; break; }
      e.run(b);
      if (!batch) {
        var dt = Date.now() - now;
        if (dt * 4 > budgetMs && b > 500) b = self.batch = b >> 1;
        else if (dt * 16 < budgetMs && b < 20000) b = self.batch = Math.min(20000, b * 2);
      }
      self.stats.runs++;
      if (e.get_last_run_blocks) self.stats.blocks += e.get_last_run_blocks() >>> 0;
      if (e.get_sleep_yielded && e.get_sleep_yielded()) {
        var ms = e.get_sleep_timeout ? e.get_sleep_timeout() >>> 0 : 0;
        self.sleepUntil = ms ? guestNow() + ms : 0;
      }
      if (N && N.sends) N.sends();
      var y = e.get_yield_reason() >>> 0;
      if (y === 2) { self.exited = true; break; }
      if (y === 7) { /* handled at the top of the next iteration */ }
      else if (y === 5) serviceLoadLibrary();
      else if (y === 14 || y === 15 || y === 13 || y === 9) { e.clear_yield(); if (Date.now() - now < 1) { self.idle = true; break; } }
      else if (y === 1) {
        if (N) {
          // Parked on a handle another guest thread may signal: poll it.
          if (!self.waitSince) self.waitSince = guestNow();
          if (N.pollWait(guestNow() - self.waitSince)) { self.waitSince = 0; continue; }
          self.idle = true; break;
        }
        // WaitForSingleObject & co. on one thread: nothing else can signal,
        // so the timeout path is the only way out. Count and move on.
        if (!self.stubsHit['yield:1']) { self.stubsHit['yield:1'] = 1; log('[wine] guest waits on a handle (no threads yet)'); }
        e.clear_yield();
        self.idle = true; break;
      } else if (y) {
        if (!self.stubsHit['yield:' + y]) { self.stubsHit['yield:' + y] = 1; log('[wine] yield reason ' + y + ' (unhandled, cleared)'); }
        e.clear_yield();
      }
      if (Date.now() - t0 >= budgetMs) break;
    }
    self.stats.ms += Date.now() - t0;
    if (N) threadLog(N.status());
    return self.idle;
  }

  // Fixed-work benchmark, the same on V8 (tools/wine/node-host.js --bench)
  // and wasm2c (app.wine@full bench=...): wine-assembly test/run.js's
  // headless route. Batch b sets the guest clock to b * tickMs (batch
  // clock), then runs one e.run(batch) slice with the usual yield handling;
  // nothing is composed. cfg: { batch, tickMs, from, to, branchClock,
  // inputs: { <batch>: [[vk, down], ...] }, cpu: () => user ms }.
  // CPU and wall are read at batch `from` and after batch `to - 1`.
  // Thread 0 must run here (inline): WINE_T0_THREAD=0 on a native host.
  self.benchRun = function (cfg) {
    var e = self.exports, r = { from: cfg.from, to: cfg.to, batches: 0 };
    if (cfg.branchClock) {
      if (!e.set_branch_clock) throw new Error('guest has no set_branch_clock');
      e.set_branch_clock(1);
    }
    BC.on = true; BC.step = cfg.tickMs;
    for (var b = 0; b < cfg.to; b++) {
      if (N) N.benchClock(b, cfg.tickMs); else if (b !== BC.batch) { BC.batch = b; BC.calls = 0; }
      if (b === cfg.from) { r.cpu0 = cfg.cpu(); r.wall0 = Date.now(); r.blocks0 = self.stats.blocks; r.runs0 = self.stats.runs; }
      var ins = cfg.inputs && cfg.inputs[b];
      if (ins) for (var k = 0; k < ins.length; k++) self.key(ins[k][0], !!ins[k][1], ins[k][1] ? ins[k][0] : 0);
      runGuest(0, cfg.batch);
      r.batches = b + 1;
      if (self.exited || self.fatal) break;
    }
    r.cpu1 = cfg.cpu(); r.wall1 = Date.now();
    r.blocks = self.stats.blocks - (r.blocks0 || 0); r.runs = self.stats.runs - (r.runs0 || 0);
    r.user = r.cpu0 ? r.cpu1.user - r.cpu0.user : null;
    r.sys = r.cpu0 ? r.cpu1.sys - r.cpu0.sys : null;
    r.wall = r.wall0 ? r.wall1 - r.wall0 : null;
    r.exited = !!self.exited; r.fatal = self.fatal || null;
    if (e.gl_gps_stat) { r.glDeclines = e.gl_gps_stat(14) >>> 0; }
    r.threads = N ? N.status().threads : 0;
    // The whole guest memory's hash: equal across builds of the same guest
    // (bounds checks vs mask) when the run did the same work.
    if (opts.native && opts.native.memHash) r.mem = opts.native.memHash();
    if (opts.native && opts.native.memcheck) r.memcheck = opts.native.memcheck;
    if (G) r.gps = G.gpsStats();
    return r;
  };

  // Release the guest (env.wine.destroy detaches `buffer`): drop our views.
  self.destroy = function () {
    if (persist) persistFlush();
    if (self.audio) self.audio.close();
    if (NF) NF.clear();
    self.u8 = self.dv = null;
    di.words = null;
    self.buffer = null;
    // The imports close over `self`, so a dead guest is a cycle only the
    // cycle collector frees -- and QuickJS does not run it for big buffer
    // allocations, so a few launches hit the heap limit. Drop the large
    // parts (the frame, file bytes, surfaces) now; the cycle left is small.
    self.frame = null; self.files = {}; self.surfaces = {}; self.windows = {};
    if (self.glide) { self.glide.device = null; self.glide.view = null; } // 8 MB of TMU RAM; guest memory goes with the guest
    self.glideHwnd = 0;
    self.handles = {}; self.inputQ = []; self.imports = null; self.exports = null;
    if (opts.destroy) opts.destroy();
  };

  return self;
}

module.exports = { create: create, SCREEN_W: SCREEN_W, SCREEN_H: SCREEN_H };
