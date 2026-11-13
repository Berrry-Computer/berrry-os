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
    keys: {},
    t0: Date.now(),
    guestMs: 0,
    screenW: opts.screenW || SCREEN_W,
    screenH: opts.screenH || SCREEN_H,
    frame: null, frameVersion: 0, dirty: true,
    files: {},            // upper-case path -> {bytes}
    handles: {}, nextHandle: 0x100,
    stats: { runs: 0, blocks: 0, ms: 0 },
  };

  function mem() {
    // The wasm memory is fixed-size (initial === maximum), so views never
    // detach; refresh only if the host hands us a different buffer.
    if (!self.u8) {
      self.u8 = new Uint8Array(self.buffer);
      self.dv = new DataView(self.buffer);
    }
    return self.u8;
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

  function stub(name, ret) {
    return function () {
      if (!self.stubsHit[name]) {
        self.stubsHit[name] = 1;
        log('[wine] stub ' + name + '(' + Array.prototype.slice.call(arguments).join(',') + ')');
      } else self.stubsHit[name]++;
      return ret || 0;
    };
  }

  function guestNow() { return (Date.now() - self.t0) & 0x7fffffff; }

  // ---- windows ----------------------------------------------------------
  function win(h) { return self.windows[h | 0]; }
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
    get_ticks: function () { return guestNow(); },
    real_time_ms: function () { return guestNow(); },
    wall_clock: function (out, kind) {
      out >>>= 0; if (!out || kind > 4) return 0;
      mem(); var dv = self.dv, d = new Date();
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
    create_window: function (hwnd, style, x, y, cx, cy, titleP) {
      var top = !(style & 0x40000000);
      var w = {
        hwnd: hwnd, style: style >>> 0, title: readStr(titleP),
        x: useDefault(x) ? 20 : x, y: useDefault(y) ? 20 : y,
        w: useDefault(cx) ? 400 : cx, h: useDefault(cy) ? 300 : cy,
        visible: !!(style & 0x10000000), child: !top, z: self.nextZ++, surface: 0,
      };
      self.windows[hwnd] = w;
      self.dirty = true;
      log('[wine] CreateWindow 0x' + (hwnd >>> 0).toString(16) + ' "' + w.title + '" ' +
        w.x + ',' + w.y + ' ' + w.w + 'x' + w.h + (top ? '' : ' child'));
      return hwnd;
    },
    show_window: function (hwnd, cmd) {
      var w = win(hwnd); if (!w) return 0;
      w.visible = !(cmd === 0 || cmd === 2 || cmd === 6 || cmd === 7 || cmd === 11);
      if (cmd === 3 && !w.child) { w.x = 0; w.y = 0; w.w = self.screenW; w.h = self.screenH; }
      if (w.visible) w.z = self.nextZ++;
      self.dirty = true;
      return 0;
    },
    move_window: function (hwnd, x, y, cw, ch, flags) {
      var w = win(hwnd); if (!w) return;
      if (!(flags & 2)) { if (!useDefault(x)) w.x = x; if (!useDefault(y)) w.y = y; }
      if (!(flags & 1)) { if (!useDefault(cw)) w.w = Math.max(0, cw); if (!useDefault(ch)) w.h = Math.max(0, ch); }
      self.dirty = true;
    },
    set_window_zorder: function (hwnd) { var w = win(hwnd); if (w) w.z = self.nextZ++; self.dirty = true; },
    sync_window_client: function (hwnd, x, y, cw, ch) {
      var w = win(hwnd); if (w) w.client = { x: x, y: y, w: cw, h: ch };
    },
    destroy_window: function (hwnd) {
      if (self.exports.wnd_lookup_retire) self.exports.wnd_lookup_retire(hwnd);
      delete self.windows[hwnd | 0]; self.dirty = true; return 1;
    },
    get_window_rect: function (hwnd, rect) {
      var w = win(hwnd); mem();
      var r = w ? [w.x, w.y, w.x + w.w, w.y + w.h] : [0, 0, 0, 0];
      for (var i = 0; i < 4; i++) self.dv.setInt32((rect >>> 0) + i * 4, r[i], true);
    },
    get_window_client_size: function (hwnd) {
      var w = win(hwnd); if (!w) return 0;
      var c = w.client || { w: w.w, h: w.h };
      return (c.w & 0xffff) | ((c.h & 0xffff) << 16);
    },
    set_window_text: function (hwnd, p) { var w = win(hwnd); if (w) w.title = readStr(p); },
    set_parent: function (hwnd, parent) { var w = win(hwnd); if (w) w.parent = parent; },
    activate_window: function () { return 1; },
    foreground_window: function () {
      var best = null;
      for (var k in self.windows) { var w = self.windows[k]; if (!w.child && w.visible && (!best || w.z > best.z)) best = w; }
      return best ? best.hwnd : 0;
    },
    invalidate: function () { self.dirty = true; },
    invalidate_frame: function () { self.dirty = true; },
    paint_begin: function () {}, paint_end: function () { self.dirty = true; },
    set_cursor: function () {}, set_cursor_image: function () {},
    set_menu: function () {}, set_window_class: function () {},
    dialog_loaded: function (hwnd, parent) {
      var w = win(hwnd);
      if (!w) {
        self.windows[hwnd] = { hwnd: hwnd, x: 120, y: 100, w: 300, h: 200, visible: true,
          child: false, z: self.nextZ++, surface: 0, title: 'dialog' };
      }
      self.dirty = true;
    },
    register_dialog_frame: function () {},
    sys_command: function () {},

    // input
    check_input: function () {
      var e = self.inputQ.shift();
      self.lastEvt = e || null;
      if (!e) return 0;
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
      self.dirty = true;
      return 1;
    },
    gdi_surface_upload: function (id) {
      var s = self.surfaces[id >>> 0]; if (!s) return 0;
      if (s.hwnd) { var w = win(s.hwnd); if (w) attach(w, s); }
      self.dirty = true; return 1;
    },
    gdi_surface_attach: function (id, hwnd) {
      var s = self.surfaces[id >>> 0]; if (!s) return 0;
      if ((hwnd | 0) === -1) { self.desktopSurface = s.id; self.dirty = true; return 1; }
      if (!hwnd) { self.overlaySurface = s.id; self.dirty = true; return 1; }
      var w = win(hwnd); if (!w) return 0;
      s.hwnd = hwnd; attach(w, s); self.dirty = true;
      return 1;
    },
    gdi_surface_delete: function (id) {
      id >>>= 0;
      for (var k in self.windows) {
        var w = self.windows[k];
        if (w.surface === id) w.surface = 0;
        if (w.ddSurface === id) w.ddSurface = 0;
      }
      if (self.overlaySurface === id) self.overlaySurface = 0;
      delete self.surfaces[id]; self.dirty = true; return 1;
    },
    gdi_screen_readback: function () { return 1; },
    gdi_set_region_bands: function () { return 1; },
    gdi_set_window_rgn: function () { return 1; },

    // registry: empty hive. 2 = ERROR_FILE_NOT_FOUND.
    reg_open_key: function () { return 2; }, reg_create_key: function () { return 2; },
    reg_query_value: function () { return 2; }, reg_set_value: function () { return 0; },
    reg_close_key: function () { return 0; }, reg_flush_key: function () { return 0; },
    reg_enum_key: function () { return 259; }, reg_enum_value: function () { return 259; },
    reg_query_info: function () { return 2; }, reg_delete_key: function () { return 2; },
    reg_delete_value: function () { return 2; },

    has_dll_file: function () { return 0; },
    service_load_library: function () { return 0; },
    resolve_ordinal: function () { return 0; },
    midi_num_devs: function () { return 0; },
    fs_logical_drive_mask: function () { return 4; }, // C:
    fs_file_api_ansi: function () { return 1; },
    fs_drive_type: function () { return 3; },          // DRIVE_FIXED
    // Get{Private,}Profile{String,Int,Section}: no .ini files exist yet, so
    // every read answers its default (wine-assembly lib/storage.js shape).
    // kind 0 string: copy `def` (a wasm address) into the guest buffer;
    // 1 int: the default itself; 2 section: empty list. Result -> resultWA.
    ini_read_result: function (kind, appWA, keyWA, def, bufGA, size, fileWA, wide, resultWA) {
      var e = self.exports, u8 = mem(), result = 0, cw = wide ? 2 : 1;
      if (kind === 1) result = def | 0;
      else if (bufGA && size > 0) {
        var n = 0;
        if (kind === 0 && def) {
          while (n < size - 1 && (u8[(def >>> 0) + n * cw] | (wide ? u8[(def >>> 0) + n * cw + 1] : 0))) n++;
        }
        var bytes = (n + (kind === 2 ? 2 : 1)) * cw;
        for (var i = 0; i < bytes; i++) {
          var src = i < n * cw ? u8[(def >>> 0) + i] : 0;
          e.guest_write8((bufGA >>> 0) + i, src);
        }
        result = n;
      }
      self.dv.setInt32(resultWA >>> 0, result, true);
      return 0;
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
    if (self.files[key]) return self.files[key];
    if (self.files[base]) return self.files[base];
    if (opts.readFile) {
      var bytes = opts.readFile(base, path);
      if (bytes) { self.files[base] = { bytes: bytes }; return self.files[base]; }
    }
    return null;
  }
  imports.fs_create_file = function (pathP, access, share, disp, wide) {
    var path = guestPath(pathP, wide & 1);
    var f = lookupFile(path);
    if (!f) {
      if (!self.stubsHit['miss:' + path]) { self.stubsHit['miss:' + path] = 1; log('[wine] open miss ' + path); }
      return -1;
    }
    var h = self.nextHandle++;
    self.handles[h] = { file: f, pos: 0 };
    return h;
  };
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
    var h = imports.fs_create_file(pathWA, access, 0, creation, wide);
    self.dv.setInt32(resultWA >>> 0, h, true);
    return h === -1 ? 2 : 0;   // ERROR_FILE_NOT_FOUND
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
  imports.fs_close_handle = function (h) { if (self.handles[h]) { delete self.handles[h]; return 1; } return 0; };
  imports.fs_get_file_size = function (h) { var o = self.handles[h]; return o ? o.file.bytes.length : -1; };
  imports.fs_set_file_pointer = function (h, dist, method) {
    var o = self.handles[h]; if (!o) return -1;
    var base = method === 1 ? o.pos : method === 2 ? o.file.bytes.length : 0;
    o.pos = Math.max(0, base + (dist | 0));
    return o.pos;
  };
  imports.fs_get_file_attributes = function (pathP, wide) {
    return lookupFile(guestPath(pathP, wide & 1)) ? 0x20 : -1;
  };

  function attach(w, s) {
    // A DirectDraw primary owns the window while it exists; ordinary GDI
    // surfaces (menus, chrome) must not take it back (see wine-assembly
    // lib/renderer.js attachWindowSurface).
    if (s.dd) w.ddSurface = s.id; else w.surface = s.id;
  }

  // ---- composition ------------------------------------------------------
  // RGBA frame of the whole 640x480 desktop. Hosts with a native converter
  // (env.wine.blitSurface) pass it in opts.blit; otherwise this JS path runs.
  function blitSurfaceJS(dst, dw, dh, s, dx, dy) {
    var u8 = mem(), bpp = s.bpp, w = s.w, h = s.h, pal = null, i, x, y;
    if (bpp <= 8 && s.pal) {
      pal = [];
      for (i = 0; i < Math.min(s.palN || 256, 1 << bpp); i++) {
        var p = s.pal + i * 4;
        // DirectDraw palettes are PALETTEENTRY (r,g,b); DIB ones are RGBQUAD (b,g,r).
        pal.push(s.dd ? [u8[p], u8[p + 1], u8[p + 2]] : [u8[p + 2], u8[p + 1], u8[p]]);
      }
    }
    for (y = 0; y < h; y++) {
      var ty = dy + y; if (ty < 0 || ty >= dh) continue;
      var row = s.bits + (s.topDown ? y : (h - 1 - y)) * s.stride;
      for (x = 0; x < w; x++) {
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

  self.compose = function () {
    var W = self.screenW, H = self.screenH;
    if (!self.frame) self.frame = { width: W, height: H, data: new Uint8Array(W * H * 4), format: 'rgba' };
    if (!self.dirty) return self.frame;
    var d = self.frame.data;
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
    for (var j = 0; j < list.length; j++) {
      var w2 = list[j];
      var s = (w2.ddSurface && self.surfaces[w2.ddSurface]) || (w2.surface && self.surfaces[w2.surface]);
      if (!s) continue;
      // A DirectDraw primary covers the client area; a GDI window surface
      // is the whole window including the frame WAT drew.
      var ox = w2.x, oy = w2.y;
      if (s.dd && w2.client && s.w <= w2.client.w + 1) { ox += w2.client.x; oy += w2.client.y; }
      blit(d, W, H, s, ox, oy);
    }
    var ov = self.overlaySurface && self.surfaces[self.overlaySurface];
    if (ov) blit(d, W, H, ov, 0, 0);
    self.dirty = false;
    self.frameVersion++;
    self.frame.version = self.frameVersion;
    return self.frame;
  };

  // The part of the desktop worth showing: the union of the visible top-level
  // windows (clamped to the screen), or the whole screen when nothing is open.
  // A full-screen DirectDraw program's window is the whole screen anyway.
  // Lets a host fit a 250 px Minesweeper to its widget instead of a 640x480
  // desktop.
  self.focusRect = function () {
    var W = self.screenW, H = self.screenH, full = { x: 0, y: 0, w: W, h: H };
    var x0 = W, y0 = H, x1 = 0, y1 = 0, n = 0;
    for (var k in self.windows) {
      var w = self.windows[k];
      if (!w.visible || w.child || w.w <= 0 || w.h <= 0) continue;
      x0 = Math.min(x0, Math.max(0, w.x)); y0 = Math.min(y0, Math.max(0, w.y));
      x1 = Math.max(x1, Math.min(W, w.x + w.w)); y1 = Math.max(y1, Math.min(H, w.y + w.h));
      n++;
    }
    if (!n || x1 - x0 < 32 || y1 - y0 < 32) return full;
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  };

  // ---- input --------------------------------------------------------------
  function topWindowAt(x, y) {
    var best = null;
    for (var k in self.windows) {
      var w = self.windows[k];
      if (!w.visible || w.child) continue;
      if (x >= w.x && y >= w.y && x < w.x + w.w && y < w.y + w.h && (!best || w.z > best.z)) best = w;
    }
    return best;
  }
  self.mouse = function (x, y, buttons) {
    x |= 0; y |= 0;
    var prev = self.mouseButtons;
    self.mouseX = x; self.mouseY = y; self.mouseButtons = buttons;
    self.keys[1] = !!(buttons & 1); self.keys[2] = !!(buttons & 2);
    // Target: the deepest child under the point, its lParam relative to that
    // window's client origin -- both answered by the emulator's own window
    // tree (the same exports wine-assembly's renderer-input.js uses).
    var e = self.exports, w = topWindowAt(x, y);
    var cx = x, cy = y, hwnd = 0;
    if (w) {
      hwnd = w.hwnd;
      var deep = e.wnd_child_from_point_deep ? e.wnd_child_from_point_deep(hwnd, x, y) | 0 : 0;
      if (deep) hwnd = deep;
      if (e.wnd_mouse_msg_origin_x) {
        cx = x - (e.wnd_mouse_msg_origin_x(hwnd) | 0);
        cy = y - (e.wnd_mouse_msg_origin_y(hwnd) | 0);
      } else {
        var c = w.client || { x: 0, y: 0 };
        cx = x - w.x - c.x; cy = y - w.y - c.y;
      }
    }
    var lp = ((cy & 0xffff) << 16) | (cx & 0xffff);
    var mk = buttons & 3;
    var msg = (buttons & 1) && !(prev & 1) ? 0x201 : !(buttons & 1) && (prev & 1) ? 0x202 : 0x200;
    self.inputQ.push({ msg: msg, wParam: mk, lParam: lp, hwnd: hwnd, sx: x, sy: y });
  };
  self.key = function (vk, down, ch) {
    vk &= 0xff;
    self.keys[vk] = !!down;
    var lp = down ? 1 : (0xC0000001 | 0);
    self.inputQ.push({ msg: down ? 0x100 : 0x101, wParam: vk, lParam: lp });
    if (down && ch) self.inputQ.push({ msg: 0x102, wParam: ch & 0xff, lParam: 1 });
  };

  // ---- boot ---------------------------------------------------------------
  // Every import the module declares must exist; the ones this host does not
  // implement become logging stubs (0 / no-op).
  var names = opts.importNames || [];
  for (var n = 0; n < names.length; n++) {
    if (!imports[names[n]]) imports[names[n]] = stub(names[n], 0);
  }
  self.imports = imports;

  var inst = opts.instantiate(imports);
  self.exports = inst.exports;
  self.buffer = inst.buffer;   // ArrayBuffer over the whole linear memory
  mem();

  self.loadExe = function (bytes, name) {
    var e = self.exports;
    self.files[(name || 'APP.EXE').toUpperCase()] = { bytes: bytes };
    if (e.set_hwnd_base) e.set_hwnd_base(0x10001);  // first process session (wine-assembly lib/process-desktop.js)
    if (e.set_api_log) e.set_api_log(opts.apiLog ? 1 : 0);
    var staging = e.get_staging() >>> 0, cap = e.get_staging_size() >>> 0;
    if (bytes.length > cap) throw new Error('exe larger than staging (' + bytes.length + ' > ' + cap + ')');
    // Process identity first: load_pe may build argv while it resolves
    // imports (same order as wine-assembly test/run.js).
    if (e.set_exe_drive) e.set_exe_drive(2); // C:
    var nm = (name || 'APP.EXE');
    var u8 = mem();
    for (var i = 0; i < nm.length; i++) u8[staging + i] = nm.charCodeAt(i);
    if (e.set_exe_name) e.set_exe_name(staging, nm.length);
    u8.set(bytes, staging);
    var entry = e.load_pe(bytes.length) >>> 0;
    log('[wine] PE loaded, entry 0x' + entry.toString(16));
    if (e.init_dx_com_thunks) e.init_dx_com_thunks();
    return entry;
  };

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
    var hostInput = self.inputQ.length > 0;
    if (!(e.has_pending_message && e.has_pending_message()) && !hostInput) return false;
    var ret = e.guest_read32(e.get_esp()) >>> 0;
    var ok = !!e.resume_message_wait();
    if (opts.verbose) log('[wine] resume_message_wait input=' + self.inputQ.length + ' -> ' + ok);
    if (ok) { e.set_eip(ret); return true; }
    return false;
  }
  self.run = function (budgetMs, batch) {
    var e = self.exports, t0 = Date.now(), b = batch || 20000;
    self.idle = false;
    while (!self.exited && !self.fatal) {
      var now = Date.now();
      if (self.sleepUntil) {
        if (guestNow() < self.sleepUntil) { self.idle = true; break; }
        self.sleepUntil = 0;
      }
      var y0 = e.get_yield_reason() >>> 0;
      if (opts.verbose && self.inputQ.length) log('[wine] run: yield=' + y0 + ' input=' + self.inputQ.length);
      if (y0 === 7 && !messageWaitResume(e)) { self.idle = true; break; }
      e.run(b);
      self.stats.runs++;
      if (e.get_last_run_blocks) self.stats.blocks += e.get_last_run_blocks() >>> 0;
      if (e.get_sleep_yielded && e.get_sleep_yielded()) {
        var ms = e.get_sleep_timeout ? e.get_sleep_timeout() >>> 0 : 0;
        self.sleepUntil = ms ? guestNow() + ms : 0;
      }
      var y = e.get_yield_reason() >>> 0;
      if (y === 2) { self.exited = true; break; }
      if (y === 7) { /* handled at the top of the next iteration */ }
      else if (y === 14 || y === 15 || y === 13 || y === 9) { e.clear_yield(); if (Date.now() - now < 1) { self.idle = true; break; } }
      else if (y === 1) {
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
    return self.idle;
  };

  // Release the guest (env.wine.destroy detaches `buffer`): drop our views.
  self.destroy = function () {
    self.u8 = self.dv = null;
    self.buffer = null;
    if (opts.destroy) opts.destroy();
  };

  return self;
}

module.exports = { create: create, SCREEN_W: SCREEN_W, SCREEN_H: SCREEN_H };
