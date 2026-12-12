//! The BerrryHost for bare x86, in Zig: fills the engine's host table
//! (engine/berrry_host.h) with callconv(.c) hooks and runs the main loop.
//! Display = the loader's linear framebuffer, or a virtio-gpu resource when
//! there is one (virtio_gpu.zig), touch = the PS/2 mouse (left
//! button down/move/up through the input kernel's gesture classifier, the
//! same path the Kindle and Android hosts take), keys = the PS/2 keyboard
//! as "kbd:<name>" hits with a full BerrryKeyEvent (Android keycodes).
//! Files = the ramfs. Audio = SB16 (sb16.zig), AC97 (ac97.zig), HDA (hda.zig)
//! or virtio-sound (virtio_snd.zig, aarch64 virt) through the
//! mixer (audio.zig), as env.pcm (pcm_js.zig) and BerrryHost.pcm_*. No
//! network, PTY or threads.
const std = @import("std");
const arch = @import("arch.zig");
const serial = @import("serial.zig");
const boot = @import("boot.zig");
const heap = @import("heap.zig");
const vfs = @import("vfs.zig");
const libc = @import("libc.zig");
const fb = @import("fb.zig");
const kbd = @import("kbd.zig");
const mouse = @import("mouse.zig");
const persist = @import("persist.zig");
const fat32 = @import("fat32.zig");
const entropy = @import("entropy.zig");
const berrry_io = @import("io.zig");
const fiber = @import("fiber.zig");
const fiber_selftest = @import("fiber_selftest.zig");
const audio = @import("audio.zig");
const sb16 = @import("sb16.zig");
const ac97 = @import("ac97.zig");
const hda = @import("hda.zig");
const virtio_gpu = @import("virtio_gpu.zig");
const pcm_js = @import("pcm_js.zig");
const net = @import("net.zig");
const http = @import("http.zig");
const claude_term = @import("claude_term.zig");
const voodoo = @import("voodoo.zig");
/// The devices of a machine without x86 ports (aarch64: virtio-mmio on QEMU
/// virt, the mailbox on a Pi). Only referenced when !arch.has_port_io.
const board = arch.impl.board;
const vlayers = @import("voodoo_layers.zig");
const build_options = @import("build_options");
// http_js.c: env.http's JS side (the request itself is http.zig on lwIP).
extern fn bm_js_http(?*c.JSContext, c_int, [*c]c.JSValueConst) callconv(.c) c.JSValue;
extern fn bm_http_pump(?*c.JSContext) callconv(.c) c_int;
extern fn bm_net_set_caps(?*c.JSContext, c.JSValue, c_int) callconv(.c) void;

/// engine.h, translated by build.zig (addTranslateC; @cImport is gone in 0.17).
pub const c = @import("engine_c");

const VIBE = "/vibe";
const PLATFORM = "/os";
const DEFAULT_BOOT = "app.home.launcher@full+scroll(columns~int)";

// ---- system bring-up --------------------------------------------------------------

/// Boot check of BerrryIo random/randomSecure: 16 bytes in hex (differ
/// every boot) and a chi-square over 64 KiB of output (255 degrees of
/// freedom: about 255, and between 190 and 330 for 99.9% of good runs).
fn randomSelftest() void {
    const io = berrry_io.io;
    var b: [16]u8 = undefined;
    io.randomSecure(&b) catch |e| {
        serial.print("random: randomSecure: {s} ({d} bits credited)\n", .{ @errorName(e), entropy.creditedBits() });
        io.random(&b);
    };
    var big: [4096]u8 = undefined;
    var counts: [256]u32 = @splat(0);
    for (0..16) |_| {
        io.random(&big);
        for (big) |x| counts[x] += 1;
    }
    var chi: u64 = 0;
    for (counts) |n| {
        const d: i64 = @as(i64, n) - 256;
        chi += @intCast(d * d);
    }
    const t0 = std.Io.Timestamp.now(io, .real);
    serial.print("random: {x} chi2(64 KiB)={d} now={d}s\n", .{ b, chi / 256, @divFloor(t0.nanoseconds, std.time.ns_per_s) });
}

fn vfsNow() i64 {
    return @divFloor(libc.realtimeMs(), 1000);
}

pub fn initSystem() void {
    @import("vm.zig").initHeap(boot.heap_start, boot.heap_end);
    arch.mark("heap.init", .{});
    libc.epoch_at_boot = arch.rtcEpochSeconds() - @as(i64, @intCast(arch.millis() / 1000));
    vfs.init(libc.epoch_at_boot);
    vfs.now_fn = vfsNow;
    arch.mark("vfs.init", .{});
    var i: usize = 0;
    while (i < boot.module_count) : (i += 1) {
        const m = boot.modules[i];
        const img = @as([*]const u8, @ptrFromInt(m.start))[0 .. m.end - m.start];
        const n = vfs.mountTar(img);
        serial.print("ramfs: mounted {s}: {d} files\n", .{ std.mem.sliceTo(&m.name, 0), n });
        arch.mark("ramfs mount {d} KB {d} files", .{ img.len / 1024, n });
    }
    // writable dirs the engine expects
    _ = vfs.mkdirP(VIBE ++ "/state") catch {};
    _ = vfs.mkdirP(VIBE ++ "/data") catch {};
    loadClockConf();
    arch.mark("clock.conf + RTC", .{});
    entropy.init(std.mem.asBytes(&boot.heap_end));
    arch.mark("entropy.init (4096 PIT jitter samples)", .{});
    randomSelftest();
    arch.mark("randomSelftest (64 KiB chi2)", .{});
    fiber_selftest.run(berrry_io.io);
    arch.mark("fiber_selftest", .{});
    @import("vm.zig").faultTest();
    fat32.now_fn = vfsNow;
    persist.init();
    arch.mark("persist.init (ATA + FAT32 load)", .{});
    @import("vm.zig").memStress();
    seedEntropy();
}

/// /vibe/data/entropy.seed (entropy.zig): mix it in, then overwrite it with
/// fresh output so the next boot does not reuse it (persist writes it back).
fn seedEntropy() void {
    const n = vfs.lookup(VIBE ++ "/data/entropy.seed") orelse return;
    const credit = entropy.addSeed(n.bytes());
    var next: [32]u8 = undefined;
    entropy.fill(&next);
    vfs.writeAt(n, 0, &next) catch {};
    vfs.truncate(n, next.len) catch {};
    std.crypto.secureZero(u8, &next);
    serial.print("entropy: seed file, credited {d} bits, now {d}\n", .{ credit, entropy.creditedBits() });
}

/// /vibe/clock.conf (written by mk-image.sh): `tz=+0100` (offset from UTC
/// as in `date +%z`) and `rtc=utc|local`. A PC that dual-boots Windows, and
/// DOSBox-X, keep the RTC in local time; QEMU keeps UTC. Without the file:
/// UTC RTC, UTC display.
fn loadClockConf() void {
    var rtc_local = false;
    var rtc_none = false;
    if (vfs.lookup(VIBE ++ "/clock.conf")) |n| {
        var it = std.mem.tokenizeAny(u8, n.data, "\r\n");
        while (it.next()) |line| {
            if (std.mem.startsWith(u8, line, "tz=")) {
                libc.tz_offset = parseTz(line[3..]) orelse 0;
            } else if (std.mem.eql(u8, line, "rtc=local")) {
                rtc_local = true;
            } else if (std.mem.eql(u8, line, "rtc=none")) {
                // Ignore the RTC (test a board without one, a Pi): the
                // clock starts at the epoch until sntp.zig sets it.
                libc.epoch_at_boot = -@as(i64, @intCast(arch.millis() / 1000));
                rtc_none = true;
            }
        }
    }
    if (rtc_local) libc.epoch_at_boot -= libc.tz_offset;
    serial.print("clock: rtc={s} tz_offset={d}s epoch={d}\n", .{ if (rtc_none) "none" else if (rtc_local) "local" else "utc", libc.tz_offset, @divFloor(libc.realtimeMs(), 1000) });
}

/// "+HHMM" / "-HHMM" -> seconds east of UTC.
fn parseTz(s: []const u8) ?i64 {
    if (s.len != 5 or (s[0] != '+' and s[0] != '-')) return null;
    const hh = std.fmt.parseInt(i64, s[1..3], 10) catch return null;
    const mm = std.fmt.parseInt(i64, s[3..5], 10) catch return null;
    const v = hh * 3600 + mm * 60;
    return if (s[0] == '-') -v else v;
}

// ---- host hooks -----------------------------------------------------------------------

var mouse_x: i32 = 0;
var mouse_y: i32 = 0;

/// Pointer acceleration, per packet on max(|dx|, |dy|) in counts (8/mm at
/// 200 Hz, mouse.init): small moves stay 1:1 so a tap lands where aimed,
/// faster ones go x2 above accel_t1 and x3 above accel_t2.
/// Overridable by /vibe/mouse.conf: "accel=T1,T2" (thresholds) and
/// "gain=G1,G2" (multipliers).
var accel_t1: i32 = 3;
var accel_t2: i32 = 8;
var accel_g1: i32 = 2;
var accel_g2: i32 = 3;

fn accelGain(dx: i16, dy: i16) i32 {
    const m = @max(@abs(@as(i32, dx)), @abs(@as(i32, dy)));
    if (m > accel_t2) return accel_g2;
    if (m > accel_t1) return accel_g1;
    return 1;
}

fn loadMouseConf() void {
    defer serial.print("mouse: accel >{d} x{d}, >{d} x{d}\n", .{ accel_t1, accel_g1, accel_t2, accel_g2 });
    const n = vfs.lookup(VIBE ++ "/mouse.conf") orelse return;
    var lines = std.mem.tokenizeAny(u8, n.data, "\r\n");
    while (lines.next()) |line| {
        const eq = std.mem.indexOfScalar(u8, line, '=') orelse continue;
        var it = std.mem.tokenizeScalar(u8, line[eq + 1 ..], ',');
        const a = std.fmt.parseInt(i32, std.mem.trim(u8, it.next() orelse continue, " "), 10) catch continue;
        const b = std.fmt.parseInt(i32, std.mem.trim(u8, it.next() orelse continue, " "), 10) catch continue;
        const key = std.mem.trim(u8, line[0..eq], " ");
        if (std.mem.eql(u8, key, "accel")) {
            accel_t1 = a;
            accel_t2 = b;
        } else if (std.mem.eql(u8, key, "gain")) {
            accel_g1 = a;
            accel_g2 = b;
        }
    }
}
var next_tick: i64 = 0;
var fbdump_at: u64 = 0;
var fbdump_every: u64 = 0;
var frames: u32 = 0;

fn hostDisplayOpen(rp: ?*c.Runner, _: c_int, _: c_int) callconv(.c) c_int {
    if (!fb.ok) return 0;
    const rr = rp.?;
    rr.width = @intCast(fb.width);
    rr.height = @intCast(fb.height);
    rr.has_fb = 1;
    return 1;
}

// ---- perf instrumentation (/vibe/perf.conf present => one serial line per frame)
extern var berrry_layers_perf_clock: ?*const fn () callconv(.c) c_longlong;
extern var berrry_layers_perf_us: c_longlong;
var perf_on = false;
var perf_present_us: u64 = 0;
var perf_presents: u32 = 0;
var perf_present_px: u32 = 0;

fn perfClock() callconv(.c) c_longlong {
    return @intCast(arch.micros());
}

fn loadPerfConf() void {
    if (vfs.lookup(VIBE ++ "/perf.conf") == null) {
        arch.boot_marks_on = false;
        return;
    }
    perf_on = true;
    berrry_layers_perf_clock = &perfClock;
    serial.print("perf: on\n", .{});
}

/// Print the boot marks (perf only): ms since kmain from the TSC, and the
/// delta from the previous mark.
fn dumpBootMarks() void {
    if (!perf_on) return;
    arch.boot_marks_on = false;
    const per = arch.tscPerMs();
    if (per == 0 or arch.boot_mark_count == 0) return;
    const t0 = arch.boot_marks[0].tsc;
    var prev = t0;
    serial.print("bootmark: tsc_per_ms={d} n={d}\n", .{ per, arch.boot_mark_count });
    for (arch.boot_marks[0..arch.boot_mark_count]) |m| {
        const at = (m.tsc -% t0) * 1000 / per;
        const d = (m.tsc -% prev) * 1000 / per;
        prev = m.tsc;
        serial.print("bootmark: at_us={d} d_us={d} pit_ms={d} tsc={d} {s}\n", .{ at, d, m.ms, m.tsc -% t0, m.tag[0..m.len] });
    }
}

/// Perf only, after the boot marks: what QuickJS bytecode would save. For
/// each file: compile-only (parse + bytecode gen) time, JS_WriteObject size,
/// and JS_ReadObject time (what a precompiled image would pay instead). The
/// values are left to the GC (JS_FreeValue is inline, see mathSelfTest).
fn bytecodeProbe() void {
    if (!perf_on) return;
    const files = [_][]const u8{
        PLATFORM ++ "/lib/_stdlib.js",
        PLATFORM ++ "/lib/_runtime.js",
        PLATFORM ++ "/apps/system/home_launcher@full+scroll__columns~int/index.js",
        PLATFORM ++ "/lib/_android.js",
    };
    for (files) |path| {
        const n = vfs.lookup(path) orelse continue;
        const buf: [*]u8 = @ptrCast(c.malloc(n.data.len + 1) orelse return);
        @memcpy(buf[0..n.data.len], n.data);
        buf[n.data.len] = 0;
        const t0 = entropy.rdtsc();
        const fun = c.JS_Eval(ctx, buf, n.data.len, "<probe>", c.JS_EVAL_TYPE_GLOBAL | c.JS_EVAL_FLAG_COMPILE_ONLY);
        const t1 = entropy.rdtsc();
        var bc_len: usize = 0;
        const bc = c.JS_WriteObject(ctx, &bc_len, fun, c.JS_WRITE_OBJ_BYTECODE);
        const t2 = entropy.rdtsc();
        if (bc == null) {
            serial.print("bcprobe: {s}: JS_WriteObject failed\n", .{path});
            continue;
        }
        _ = c.JS_ReadObject(ctx, bc, bc_len, c.JS_READ_OBJ_BYTECODE);
        const t3 = entropy.rdtsc();
        serial.print("bcprobe: src={d} bc={d} compile_tsc={d} write_tsc={d} read_tsc={d} {s}\n", .{ n.data.len, bc_len, t1 - t0, t2 - t1, t3 - t2, path[PLATFORM.len..] });
    }
}

/// Time one frame and print `perf: kind=... total_us render_us comp_us present_us present_px`.
fn perfFrame(kind: []const u8, comptime f: anytype) void {
    if (!perf_on) {
        f();
        return;
    }
    const t0 = arch.micros();
    const c0 = berrry_layers_perf_us;
    perf_present_us = 0;
    perf_present_px = 0;
    const f0 = perf_presents;
    f();
    const total = arch.micros() - t0;
    const comp: u64 = @intCast(berrry_layers_perf_us - c0);
    const pres = perf_present_us;
    const rend = total -| comp -| pres;
    serial.print("perf: kind={s} ms={d} presented={d} total_us={d} render_us={d} comp_us={d} present_us={d} present_px={d}\n", .{ kind, arch.millis(), perf_presents - f0, total, rend, comp, pres, perf_present_px });
}

/// The panel to port 0xE9 (fb.dumpE9's format): the Voodoo's front buffer
/// when it drives the monitor, else the VBE framebuffer.
fn dumpPanel(step: u32) void {
    if (comptime arch.has_port_io) {
        if (voodoo.active) return voodoo.dumpE9(step);
    }
    fb.dumpE9(step);
}

fn presentAll(rr: *c.Runner) void {
    const w: u32 = @intCast(rr.width);
    const h: u32 = @intCast(rr.height);
    if (vlayers.on()) {
        // The Voodoo draws base + layers + cursor and swaps (voodoo_layers.zig).
        const t = vlayers.composite(rr, mouse_x, mouse_y);
        if (perf_on) {
            perf_present_us += t.base_us;
            perf_present_px += t.base_px;
            berrry_layers_perf_us += @intCast(t.draw_us);
            perf_presents += 1;
        }
        return;
    }
    const t0 = if (perf_on) arch.micros() else 0;
    if (rr.shadow != null) {
        // Only changed pixels: the cursor is not in the shadow, so put the
        // raster back under it first, then draw it again on top.
        fb.eraseCursor(@ptrCast(rr.base), w, h);
        perf_present_px += fb.presentDiff(@ptrCast(rr.base), @ptrCast(rr.shadow), w, h);
    } else {
        fb.present(@ptrCast(rr.base), w, h, 0, 0, w, h);
        perf_present_px += w * h;
    }
    fb.drawCursor(mouse_x, mouse_y);
    fb.flush();
    if (perf_on) {
        perf_present_us += arch.micros() - t0;
        perf_presents += 1;
    }
}

fn hostPresent(rp: ?*c.Runner) callconv(.c) void {
    const rr = rp.?;
    vlayers.base_dirty = true;
    presentAll(rr);
    frames += 1;
}

fn hostFrameEnd(rp: ?*c.Runner) callconv(.c) void {
    const rr = rp.?;
    const now: i64 = @intCast(arch.millis());
    next_tick = if (rr.timer_ms > 0) now + rr.timer_ms else 0;
    if (rr.timer_once != 0 and rr.timer_due_ms > 0) next_tick = rr.timer_due_ms;
}

fn setBool(jc: ?*c.JSContext, obj: c.JSValue, name: [*:0]const u8, v: bool) void {
    _ = c.JS_SetPropertyStr(jc, obj, name, c.JS_NewBool(jc, @intFromBool(v)));
}

/// A PC has a real keyboard, so the engine's overlay keyboard stays off:
/// keyboard_inset() >= 0 tells the engine "the host keyboard is native"
/// (0 px of screen). A touch-only machine opts back in with a file
/// /vibe/overlay-keyboard in the ramfs (mk-image.sh --overlay-keyboard).
var overlay_keyboard = false;

fn hostKeyboardInset() callconv(.c) c_int {
    return if (overlay_keyboard) -1 else 0;
}

fn hostKeyboardRequest(_: c_int, _: [*c]const u8) callconv(.c) void {}

fn hostDescribe(jc: ?*c.JSContext, _: ?*c.Runner, system: c.JSValue, caps: c.JSValue) callconv(.c) void {
    _ = c.JS_SetPropertyStr(jc, system, "platform", c.JS_NewString(jc, "baremetal"));
    setBool(jc, system, "hardwareKeyboard", !overlay_keyboard);
    setBool(jc, caps, "baremetal", true);
    setBool(jc, caps, "framebuffer", true);
    setBool(jc, caps, "touch", true);
    setBool(jc, caps, "hardwareKeyboard", !overlay_keyboard);
    setBool(jc, caps, "overlayKeyboard", overlay_keyboard);
    setBool(jc, caps, "eink", false);
    setBool(jc, caps, "network", net.up()); // netPoll flips it on once DHCP binds
    setBool(jc, caps, "pty", false);
    setBool(jc, caps, "terminal", false);
    setBool(jc, caps, "audio", audio.driver != null);
    setBool(jc, caps, "webview", false);
    setBool(jc, caps, "androidJni", false);
    setBool(jc, caps, "voodoo", vlayers.on()); // layers composited by a 3dfx card
    // terminal@full: an in-kernel line shell + the claude job (claude_term.zig)
    setBool(jc, caps, "pty", true);
    setBool(jc, caps, "terminal", true);
    setBool(jc, caps, "localCommands", true);
}

fn hostBattery() callconv(.c) c_int {
    return 100;
}

var host_table: c.BerrryHost = undefined;

/// BerrryHost.install_env: env.pcm/env.audio, and env.wine when the kernel
/// is built with the guest (-Dwine=true, wine_build.zig).
fn installEnv(jc: ?*c.JSContext, env: c.JSValue) callconv(.c) void {
    pcm_js.install(jc, env);
    if (build_options.wine) {
        const wine_install = @extern(*const fn (?*c.JSContext, c.JSValue) callconv(.c) void, .{ .name = "berrry_wine_install" });
        wine_install(jc, env);
    }
}

fn makeHost() void {
    host_table = std.mem.zeroes(c.BerrryHost);
    host_table.name = "baremetal";
    host_table.display_open = hostDisplayOpen;
    host_table.present = hostPresent;
    host_table.frame_end = hostFrameEnd;
    host_table.describe = hostDescribe;
    host_table.battery_percent = hostBattery;
    host_table.keyboard_inset = hostKeyboardInset;
    host_table.keyboard_request = hostKeyboardRequest;
    host_table.install_env = installEnv;
    host_table.pcm_open = audio.nativeOpen;
    host_table.pcm_write = audio.nativeWrite;
    host_table.pcm_status = audio.nativeStatus;
    host_table.pcm_close = audio.nativeClose;
    host_table.http = bm_js_http;
    claude_term.install(&host_table);
    host_table.raster_color = 1;
    // A Windows guest's JS side (lib/_wine.js: windows, GDI surfaces, file
    // buffers) needs more than the 16 MB default, as on the Kindle/Mac runners.
    if (build_options.wine) host_table.js_memory_limit = 256 << 20;
    host_table.env_layers = 1;
    host_table.layer_cadence = c.LAYER_CADENCE_VSYNC;
    if (vlayers.on()) {
        host_table.layers_present = vlayers.present;
        host_table.compositor_name = "voodoo";
    }
    c.berrry_engine_set_host(&host_table);
}

// ---- engine state -------------------------------------------------------------------

var opts: c.Options = undefined;
var r: c.Runner = undefined;
var ctx: ?*c.JSContext = null;
var rt: ?*c.JSRuntime = null;
var mod: c.JSValue = undefined;
var ctx_obj: c.JSValue = undefined;
var env_obj: c.JSValue = undefined;
var state_path: [*c]u8 = null;
var active_spec: [*c]u8 = null;
var widget_path: [*c]u8 = null;
var routes: c.RouteStack = undefined;

var widget_buf: [512:0]u8 = undefined;
var state_buf: [512:0]u8 = undefined;
var params_buf: [512:0]u8 = undefined;

fn copyZ(dst: []u8, src: []const u8) [*:0]const u8 {
    const n = @min(src.len, dst.len - 1);
    @memcpy(dst[0..n], src[0..n]);
    dst[n] = 0;
    return @ptrCast(dst.ptr);
}

fn bootSpec(buf: []u8) []const u8 {
    if (vfs.lookup(VIBE ++ "/boot")) |n| {
        const t = std.mem.trim(u8, n.bytes(), " \t\r\n");
        if (t.len > 0 and t.len < buf.len) {
            @memcpy(buf[0..t.len], t);
            return buf[0..t.len];
        }
    }
    return DEFAULT_BOOT;
}

fn layerFrame() void {
    // A Voodoo-presented layer frame returns 0: the scene still needs drawing.
    if (c.berrry_layers_frame(&r) != 0) {
        vlayers.base_dirty = true; // a software frame: the engine blended into base
        presentAll(&r);
    } else if (vlayers.on() and vlayers.dirty) {
        presentAll(&r);
    }
}

fn renderFrame() void {
    c.set_env_input(ctx, env_obj, null, 0, 0, 0);
    _ = c.render_persist_frame_to_state_report(ctx, &r, mod, ctx_obj, env_obj, &opts, state_path, 0, active_spec, &routes);
    c.drain_jobs(ctx);
}

// libm as the C engine links it (libc.zig or compiler_rt).
extern fn floor(f64) f64;
extern fn ceil(f64) f64;
extern fn round(f64) f64;
extern fn fmod(f64, f64) f64;
extern fn lrint(f64) c_long;
extern fn trunc(f64) f64;

/// Boot-time check of the float paths widgets lean on, printed to COM1.
/// `nan:000000000` is every NaN comparison false (x87 unordered compares;
/// an emulator that gets FUCOM/FNSTSW wrong prints 1s there).
fn mathSelfTest() void {
    serial.print("selftest C: floor(1.2)={d} ceil(1.2)={d} round(2.5)={d} round(-2.5)={d} fmod(7,5)={d} fmod(-7,5)={d} lrint(2.5)={d} trunc(-1.7)={d}\n", .{ floor(1.2), ceil(1.2), round(2.5), round(-2.5), fmod(7, 5), fmod(-7, 5), lrint(2.5), trunc(-1.7) });
    const src =
        \\[Math.floor(6/5), Math.round(2.5), Math.round(-2.5), 7%5, 7.5%5, -7%5, 1.2|0, (6/5)>>0, 2.7>>>0,
        \\ Math.ceil(1.2), Math.trunc(-1.7), parseInt('42px'), parseFloat('3.25'), (1.005).toFixed(2), (123.456).toFixed(1),
        \\ (0.1+0.2).toString(), String(1/3), Math.sqrt(2), Math.sin(1), Math.pow(2,0.5), Math.max(3,7), JSON.stringify({a:1.5}),
        \\ [0,1,2,3,4,5,6,7,8,9,10,11].map(function(i){return Math.floor(i/5)+':'+(i%5)+':'+Math.round(i*112.4)}).join(' '),
        \\ 'nan:' + (function(u,n){return [u<0,n<0,n>0,n<=0,n>=0,n==n,0<n,0>n,u<u].map(Number).join('')})(undefined, NaN)].join(' ')
    ;
    const v = c.JS_Eval(ctx, src, src.len, "<selftest>", c.JS_EVAL_TYPE_GLOBAL);
    const str = c.JS_ToCString(ctx, v);
    if (str != null) {
        serial.print("selftest JS: {s}\n", .{std.mem.span(str)});
        c.JS_FreeCString(ctx, str);
    } else serial.write("selftest JS: threw\n");
    // Cost of double compares (QuickJS's slow relational path; build.zig
    // -Dx87_nan_safe adds a NaN test there): 1M `<` on doubles.
    const bench = "(function(){var a=0.5,b=1.5,c=0;for(var i=0;i<1e6;i++){if(a<b)c++;a+=1e-9}return c})()";
    const t0 = arch.millis();
    _ = c.JS_Eval(ctx, bench, bench.len, "<selftest>", c.JS_EVAL_TYPE_GLOBAL);
    serial.print("selftest cmp: 1M double < in {d} ms\n", .{arch.millis() - t0});
    // v (a string) is left for the GC: QuickJS's inline JS_FreeValue does not
    // translate on 32-bit NaN-boxing (translate-c isize/usize mismatch).
}

fn startEngine() bool {
    overlay_keyboard = vfs.lookup(VIBE ++ "/overlay-keyboard") != null;
    // /vibe/fbdump (mk-image.sh --fbdump 'SEC [EVERY]'): dump the panel to
    // port 0xE9 SEC seconds after boot, then every EVERY seconds if given.
    if (vfs.lookup(VIBE ++ "/fbdump")) |n| {
        var it = std.mem.tokenizeAny(u8, n.data, " \t\r\n");
        const sec = std.fmt.parseInt(u64, it.next() orelse "", 10) catch 0;
        if (sec > 0) fbdump_at = sec * 1000;
        fbdump_every = (std.fmt.parseInt(u64, it.next() orelse "", 10) catch 0) * 1000;
    }
    serial.print("keyboard: {s}\n", .{if (overlay_keyboard) "overlay (touch-only)" else if (arch.has_port_io) "hardware (PS/2), no overlay" else "hardware (virtio-input / serial), no overlay"});
    makeHost();
    arch.mark("makeHost", .{});
    opts = std.mem.zeroes(c.Options);
    opts.module_root_path = PLATFORM;
    opts.stdlib_path = PLATFORM ++ "/lib/_stdlib.js";
    opts.font_path = VIBE ++ "/fonts/Inter-Regular.ttf";
    opts.fonts_dir = VIBE ++ "/fonts";
    opts.data_root_path = VIBE ++ "/data";
    opts.interactive = 1;
    opts.refresh_mode = c.REFRESH_NONE;
    opts.fallback_w = 800;
    opts.fallback_h = 600;
    opts.widget_path = copyZ(&widget_buf, PLATFORM ++ "/apps/system/home_launcher@full+scroll__columns~int/index.js");
    opts.state_path = copyZ(&state_buf, VIBE ++ "/state/home.json");

    if (c.initialize_runner(&r, &opts) != 0) {
        serial.write("engine: initialize_runner failed\n");
        return false;
    }
    arch.mark("initialize_runner (fb, metrics, TTF fonts)", .{});
    serial.print("engine: {d}x{d} dpi={d} scale={d:.2} font={s}\n", .{ r.width, r.height, r.screen_dpi, r.ui_scale, if (r.font.loaded != 0) "ttf" else "bitmap" });

    var sbuf: [256]u8 = undefined;
    const spec = bootSpec(&sbuf);
    var specz: [257]u8 = undefined;
    const spec_z = copyZ(&specz, spec);
    if (c.find_index_path_for_spec(&r, spec_z)) |p| {
        _ = copyZ(&widget_buf, std.mem.span(p));
        c.free(p);
    } else {
        serial.print("engine: boot spec {s} not found, using the launcher\n", .{spec});
    }
    const resolved = c.spec_for_widget_path(&r, opts.widget_path);
    // /vibe/boot-params: the boot widget's env.params as JSON (mk-image.sh
    // --boot-params), e.g. {"app":"sol"} for app.wine@full.
    var params_z: [*c]const u8 = null;
    if (vfs.lookup(VIBE ++ "/boot-params")) |n| {
        const t = std.mem.trim(u8, n.bytes(), " \t\r\n");
        if (t.len > 0 and t.len < params_buf.len) {
            params_z = copyZ(&params_buf, t);
            opts.params_json = params_z;
        }
    }
    if (c.state_path_for_route(VIBE ++ "/state/home.json", if (resolved != null) resolved else spec_z, params_z)) |sp| {
        _ = copyZ(&state_buf, std.mem.span(sp));
        c.free(sp);
    }
    arch.mark("boot spec resolve (opendir {d} stat {d})", .{ libc.opendir_count, libc.stat_count });
    serial.print("engine: boot {s} ({s}) state {s}\n", .{ if (resolved != null) std.mem.span(resolved) else spec, std.mem.span(opts.widget_path), std.mem.span(opts.state_path) });
    if (resolved != null) c.free(resolved);

    routes = std.mem.zeroes(c.RouteStack);
    if (c.create_js_context(&r, &rt, &ctx) != 0) {
        serial.write("engine: create_js_context failed\n");
        return false;
    }
    arch.mark("create_js_context (JS_NewRuntime/Context)", .{});
    mathSelfTest();
    arch.mark("mathSelfTest", .{});
    const t0 = arch.millis();
    if (c.load_js_app(ctx, &r, &opts, &mod, &ctx_obj, &env_obj, &state_path, &active_spec, &widget_path, &routes) != 0) {
        serial.write("engine: load_js_app failed\n");
        return false;
    }
    arch.mark("load_js_app (stdlib+kernel+launcher init) opendir {d} stat {d}", .{ libc.opendir_count, libc.stat_count });
    serial.print("engine: app loaded in {d} ms\n", .{arch.millis() - t0});
    c.services_start(ctx, env_obj, r.module_root, VIBE ++ "/state");
    arch.mark("services_start opendir {d} stat {d}", .{ libc.opendir_count, libc.stat_count });
    const t1 = arch.millis();
    renderFrame();
    arch.mark("first frame rendered+presented opendir {d} stat {d}", .{ libc.opendir_count, libc.stat_count });
    serial.print("engine: first frame in {d} ms, hit_zones={d}\n", .{ arch.millis() - t1, r.hit_zone_count });
    return true;
}

// ---- input ------------------------------------------------------------------------------

var touching = false;
var touch_sx: c_int = 0;
var touch_sy: c_int = 0;
var touch_target: c.GestureTarget = undefined;
var counter: c_int = 0;
/// Set by the input script: a scripted click is a tap however long the
/// press-feedback frame takes (seconds under DOSBox-X, past the hold time).
var touch_clock: ?u64 = null;

fn touchMs() c_int {
    return @intCast(touch_clock orelse arch.millis());
}

fn hitOrNull(t: *const c.GestureTarget) [*c]const u8 {
    return if (t.hit[0] != 0) @ptrCast(&t.hit) else null;
}

fn touchDown(x: c_int, y: c_int) void {
    touching = true;
    touch_sx = x;
    touch_sy = y;
    c.gesture_target_at(&r, x, y, &touch_target);
    const hit = hitOrNull(&touch_target);
    serial.print("touch down {d},{d} hit={s}\n", .{ x, y, if (hit != null) std.mem.span(hit) else "(none)" });
    _ = c.kernel_touch(ctx, 0, x, y, touchMs(), hit);
    c.begin_input_dispatch(ctx, &r, hit, 1, x, y, &touch_target, "press");
    c.set_env_press_feedback_input(ctx, env_obj, x, y, hit);
    var a: c_longlong = 0;
    var b: c_longlong = 0;
    _ = c.render_feedback_frame(ctx, &r, mod, ctx_obj, env_obj, 0, &a, &b);
}

fn touchMove(x: c_int, y: c_int) void {
    const bits = c.kernel_touch(ctx, 1, x, y, touchMs(), null);
    if (bits & c.KERNEL_MOVE_DRAG != 0) {
        _ = c.dispatch_touch_drag(ctx, &r, &mod, ctx_obj, env_obj, &opts, &state_path, &active_spec, &widget_path, &routes, touch_sx, touch_sy, x, y, 0, null, &touch_target);
    }
}

fn touchUp(x: c_int, y: c_int) void {
    touching = false;
    const g = c.kernel_touch(ctx, 2, x, y, touchMs(), null);
    const code = g & 15;
    const kind: [*:0]const u8 = if (code == c.KERNEL_GESTURE_HOLD) "hold" else "tap";
    if (code == c.KERNEL_GESTURE_SWIPE) {
        const dir = c.kernel_swipe_dir(g);
        serial.print("touch swipe {s}\n", .{std.mem.span(dir)});
        _ = c.dispatch_touch_swipe(ctx, &r, &mod, ctx_obj, env_obj, &opts, &state_path, &active_spec, &widget_path, &routes, dir, touch_sx, touch_sy, x, y, &counter, &touch_target);
    } else if (code == c.KERNEL_GESTURE_DRAGEND) {
        _ = c.dispatch_touch_drag(ctx, &r, &mod, ctx_obj, env_obj, &opts, &state_path, &active_spec, &widget_path, &routes, touch_sx, touch_sy, x, y, 1, &counter, &touch_target);
        r.pending_render = 1;
    } else if (code == c.KERNEL_GESTURE_TAP or code == c.KERNEL_GESTURE_HOLD) {
        var target = touch_target;
        var hit = hitOrNull(&touch_target);
        if (g & c.KERNEL_GESTURE_CHECK_TARGET != 0) {
            var now: c.GestureTarget = undefined;
            c.gesture_target_at(&r, touch_sx, touch_sy, &now);
            if (c.touch_target_changed(&touch_target, &now) != 0) {
                serial.write("touch cancel (target changed)\n");
                _ = c.dispatch_hit_input_kind(ctx, &r, &mod, ctx_obj, env_obj, &opts, &state_path, &active_spec, &widget_path, &routes, null, 0, touch_sx, touch_sy, &touch_target, "cancel", 0);
                return;
            }
            target = now;
            hit = hitOrNull(&target);
        }
        serial.print("touch {s} {d},{d} hit={s}\n", .{ std.mem.span(kind), touch_sx, touch_sy, if (hit != null) std.mem.span(hit) else "(none)" });
        _ = c.dispatch_hit_input_kind(ctx, &r, &mod, ctx_obj, env_obj, &opts, &state_path, &active_spec, &widget_path, &routes, hit, 1, touch_sx, touch_sy, &touch_target, kind, 0);
    } else {
        _ = c.kernel_touch(ctx, 3, x, y, touchMs(), null);
        r.pending_render = 1;
    }
}

fn keyDispatch(k: *const kbd.Key) void {
    var ev = std.mem.zeroes(c.BerrryKeyEvent);
    const name = k.nameSlice();
    const text = k.textSlice();
    @memcpy(ev.key[0..name.len], name);
    @memcpy(ev.text[0..text.len], text);
    ev.key_code = k.code;
    ev.raw_key_code = k.code;
    ev.alt = @intFromBool(k.alt);
    ev.ctrl = @intFromBool(k.ctrl);
    var hit: [64]u8 = undefined;
    var n: usize = 0;
    for ("kbd:") |ch| {
        hit[n] = ch;
        n += 1;
    }
    if (std.mem.eql(u8, name, " ")) {
        for ("space") |ch| {
            hit[n] = ch;
            n += 1;
        }
    } else {
        for (name) |ch| {
            if (n >= hit.len - 1) break;
            hit[n] = std.ascii.toLower(ch);
            n += 1;
        }
    }
    hit[n] = 0;
    serial.print("key {s}\n", .{hit[0..n]});
    c.runner_set_key_event(&r, &ev);
    _ = c.dispatch_hit_input(ctx, &r, &mod, ctx_obj, env_obj, &opts, &state_path, &active_spec, &widget_path, &routes, @ptrCast(&hit), 0, 0, 0);
    c.runner_set_key_event(&r, null);
}

fn nextMouse() ?mouse.Packet {
    if (comptime arch.has_port_io) return mouse.poll();
    return null;
}

fn pollInput() void {
    if (comptime !arch.has_port_io) board.pollInput();
    while (kbd.poll()) |k| {
        if (k.name_len == 0) continue;
        keyDispatch(&k);
        c.drain_jobs(ctx);
    }
    var moved = false;
    const W: i32 = @intCast(fb.width);
    const H: i32 = @intCast(fb.height);
    if (comptime !arch.has_port_io) {
        // An absolute pointer (virtio tablet): position + left button.
        while (board.pollPointer()) |p| {
            mouse_x = std.math.clamp(p.x, 0, W - 1);
            mouse_y = std.math.clamp(p.y, 0, H - 1);
            const down = p.down;
            if (down and !touching) {
                touchDown(mouse_x, mouse_y);
            } else if (down and touching) {
                touchMove(mouse_x, mouse_y);
            } else if (!down and touching) {
                touchMove(mouse_x, mouse_y);
                touchUp(mouse_x, mouse_y);
            }
            c.drain_jobs(ctx);
            moved = true;
        }
        // Serial as a keyboard (a Pi with no USB driver, a headless run).
        while (serial.getc()) |ch| {
            switch (ch) {
                '\r', '\n' => scriptKey("Enter", 0),
                0x7f, 0x08 => scriptKey("Backspace", 0),
                0x1b => scriptKey("Escape", 0),
                '\t' => scriptKey("Tab", 0),
                0x20...0x7e => scriptKey(&[_]u8{ch}, ch),
                else => {},
            }
            r.pending_render = 1;
        }
    }
    while (nextMouse()) |p| {
        const g = accelGain(p.dx, p.dy);
        mouse_x = std.math.clamp(mouse_x + @as(i32, p.dx) * g, 0, W - 1);
        mouse_y = std.math.clamp(mouse_y + @as(i32, p.dy) * g, 0, H - 1);
        const down = p.buttons & 1 != 0;
        if (down and !touching) {
            touchDown(mouse_x, mouse_y);
        } else if (down and touching) {
            touchMove(mouse_x, mouse_y);
        } else if (!down and touching) {
            touchMove(mouse_x, mouse_y);
            touchUp(mouse_x, mouse_y);
        }
        c.drain_jobs(ctx);
        moved = true;
    }
    if (moved and vlayers.on()) {
        presentAll(&r);
    } else if (moved) {
        fb.eraseCursor(@ptrCast(r.base), @intCast(r.width), @intCast(r.height));
        fb.drawCursor(mouse_x, mouse_y);
        fb.flush();
    }
}

// ---- scripted input (/vibe/inputtest, mk-image.sh --inputtest FILE) ------------------
// For emulators with no input channel to script (DOSBox-X: no monitor, and
// AUTOTYPE before `boot` stops the boot). One command per line, SEC after
// boot: "SEC click X Y" (a tap at panel pixels, through the same touch path
// as the PS/2 mouse), "SEC type TEXT" (one key per character), "SEC key
// NAME" (Enter, Backspace, Escape, Tab) and "SEC fbdump [STEP]" (panel to
// 0xE9; STEP 1 = full size, default 2 = half).

var input_script: []const u8 = "";
var input_pos: usize = 0;

fn inputScriptInit() void {
    const n = vfs.lookup(VIBE ++ "/inputtest") orelse return;
    input_script = n.data;
    serial.print("inputtest: {d} bytes\n", .{n.data.len});
}

fn scriptKey(name: []const u8, ch: u8) void {
    var k = kbd.Key{};
    const len = @min(name.len, k.name.len);
    @memcpy(k.name[0..len], name[0..len]);
    k.name_len = @intCast(len);
    if (ch != 0) {
        k.text[0] = ch;
        k.text_len = 1;
        k.code = kbd.androidCodeForChar(std.ascii.toLower(ch));
    } else if (std.mem.eql(u8, name, "Enter")) {
        k.text[0] = '\n';
        k.text_len = 1;
        k.code = 66;
    } else if (std.mem.eql(u8, name, "Backspace")) {
        k.code = 67;
    } else if (std.mem.eql(u8, name, "Escape")) {
        k.code = 111;
    } else if (std.mem.eql(u8, name, "Tab")) {
        k.text[0] = '\t';
        k.text_len = 1;
        k.code = 61;
    }
    keyDispatch(&k);
    c.drain_jobs(ctx);
}

fn inputScriptStep() void {
    while (input_pos < input_script.len) {
        const rest = input_script[input_pos..];
        const eol = std.mem.indexOfScalar(u8, rest, '\n') orelse rest.len;
        const line = std.mem.trim(u8, rest[0..eol], " \r");
        var it = std.mem.tokenizeScalar(u8, line, ' ');
        const sec = std.fmt.parseInt(u64, it.next() orelse "", 10) catch 0;
        if (line.len > 0 and arch.millis() < sec * 1000) return;
        input_pos += @min(eol + 1, rest.len);
        const cmd = it.next() orelse continue;
        serial.print("inputtest: {s}\n", .{line});
        if (std.mem.eql(u8, cmd, "click")) {
            const x = std.fmt.parseInt(i32, it.next() orelse "0", 10) catch 0;
            const y = std.fmt.parseInt(i32, it.next() orelse "0", 10) catch 0;
            mouse_x = x;
            mouse_y = y;
            touch_clock = arch.millis();
            touchDown(x, y);
            touch_clock.? += 80;
            touchUp(x, y);
            touch_clock = null;
            c.drain_jobs(ctx);
            r.pending_render = 1;
        } else if (std.mem.eql(u8, cmd, "type")) {
            const text = std.mem.trimStart(u8, it.rest(), " ");
            for (text) |ch| scriptKey(&[_]u8{ch}, ch);
            r.pending_render = 1;
        } else if (std.mem.eql(u8, cmd, "key")) {
            scriptKey(it.next() orelse "", 0);
            r.pending_render = 1;
        } else if (std.mem.eql(u8, cmd, "fbdump")) {
            // "SEC fbdump 1": full size (default half), for reading text
            dumpPanel(std.fmt.parseInt(u32, it.next() orelse "2", 10) catch 2);
        }
    }
}

/// /vibe/audiotest (mk-image.sh --audiotest): "tone HZ MS" plays a sine
/// from the kernel through the mixer, "js HZ MS" / "stream HZ MS" through
/// env.pcm (pcm_js.selftest).
fn audioTest() void {
    const n = vfs.lookup(VIBE ++ "/audiotest") orelse return;
    var it = std.mem.tokenizeAny(u8, n.data, " \r\n");
    const mode = it.next() orelse return;
    const hz = std.fmt.parseInt(u32, it.next() orelse "440", 10) catch 440;
    const ms = std.fmt.parseInt(u32, it.next() orelse "1000", 10) catch 1000;
    if (std.mem.eql(u8, mode, "tone")) {
        audio.playTone(hz, ms);
    } else if (std.mem.eql(u8, mode, "js") or std.mem.eql(u8, mode, "stream")) {
        pcm_js.selftest(ctx, env_obj, mode[0] == 's', hz, ms);
        c.drain_jobs(ctx);
    }
}

// ---- main loop --------------------------------------------------------------------------

/// NIC -> lwIP, request timeouts, finished env.http callbacks, and the
/// `network` capability once DHCP has bound an address.
fn netPoll() void {
    net.poll();
    http.tick();
    if (bm_http_pump(ctx) > 0) r.pending_render = 1;
    if (net.takeBoundEvent()) {
        bm_net_set_caps(ctx, env_obj, 1);
        r.pending_render = 1;
    }
}

/// The panel changed size or memory under the engine (virtio-gpu fell back
/// to VBE): re-allocate the raster at the new size, which also inverts the
/// shadow so the next present rewrites every pixel, and render it all again
/// (the iOS host's resize path). With no panel left, nothing to do.
fn panelChanged() void {
    if (!fb.ok) return;
    const w: c_int = @intCast(fb.width);
    const h: c_int = @intCast(fb.height);
    if (c.raster_alloc(&r, w, h) != 0) {
        serial.print("gpu: raster {d}x{d}: out of memory\n", .{ w, h });
        return;
    }
    opts.fallback_w = w;
    opts.fallback_h = h;
    c.init_screen_metrics(&r, &opts);
    c.kernel_configure_gestures(ctx, &r, &opts);
    r.clip_enabled = 0;
    r.draw_offset_x = 0;
    r.draw_offset_y = 0;
    c.dirty_init(&r);
    c.mark_dirty_all(&r);
    c.update_env_geometry(ctx, &r, env_obj);
    touching = false;
    mouse_x = @min(mouse_x, w - 1);
    mouse_y = @min(mouse_y, h - 1);
    r.pending_render = 1;
}

pub fn run() void {
    initSystem();
    if (comptime arch.has_port_io) {
        kbd.init();
        arch.mark("kbd.init", .{});
        mouse.init();
        arch.mark("mouse.init", .{});
    }
    loadMouseConf();
    loadPerfConf();
    // Before display_open: a virtio-gpu replaces the VBE panel (and maybe its size).
    if (comptime arch.has_port_io) {
        virtio_gpu.init();
        @import("virgl.zig").probe();
        arch.mark("virtio_gpu.init (PCI scan + virtio-gpu) -> {}", .{virtio_gpu.active});
    } else {
        // The board's devices: virtio-mmio (gpu, input, ...) on QEMU virt,
        // the mailbox framebuffer on a Pi.
        board.init();
        arch.mark("board.init", .{});
    }
    mouse_x = @intCast(fb.width / 2);
    mouse_y = @intCast(fb.height / 2);
    var card = false;
    if (comptime arch.has_port_io) {
        const sb = sb16.init();
        arch.mark("sb16.init -> {}", .{sb});
        card = sb or ac97.init();
        arch.mark("ac97.init (if no sb16) -> {}", .{card});
        card = card or hda.init();
        arch.mark("hda.init (if no sb16/ac97) -> {}", .{card});
        // A Voodoo (DOSBox-X) takes the monitor over from the VBE panel; not
        // over a virtio-gpu, which already replaced it.
        if (!virtio_gpu.active and voodoo.init(fb.width, fb.height) and !vlayers.init()) voodoo.shutdown();
        arch.mark("voodoo.init -> {}", .{vlayers.on()});
    }
    // A board's own card (virtio-sound on aarch64 virt) registered itself in board.init.
    if (audio.driver != null) card = true;
    if (!startEngine()) {
        fb.fillRect(0, 0, fb.width, 8, 255, 0, 0);
        fb.flush();
        return;
    }
    if (card) audioTest();
    net.init();
    arch.mark("net.init (PCI scan + NE2000 + lwIP + dhcp_start)", .{});
    var last_report: u64 = 0;
    var first_loop = true;
    while (true) {
        if (first_loop) {
            first_loop = false;
            arch.mark("main loop: ready for input", .{});
            dumpBootMarks();
            bytecodeProbe();
            inputScriptInit();
        }
        pollInput();
        if (input_pos < input_script.len) inputScriptStep();
        netPoll();
        fiber.runReady();
        claude_term.poll();
        if (c.drain_terminal_output(&r) > 0) r.pending_render = 1;
        audio.tick();
        if (pcm_js.pump() > 0) c.drain_jobs(ctx);
        if (c.services_tick(ctx) != 0) r.pending_render = 1;
        c.drain_jobs(ctx);
        if (c.handle_pending_navigation(ctx, &r, &mod, ctx_obj, env_obj, &opts, &state_path, &active_spec, &widget_path, &routes) > 0) {
            serial.print("nav -> {s} (depth {d})\n", .{ if (active_spec != null) std.mem.span(active_spec) else "?", routes.count });
            touching = false;
            r.pending_render = 1;
        }
        if (comptime arch.has_port_io) {
            if (virtio_gpu.takeFallback()) panelChanged();
        }
        const now: i64 = @intCast(arch.millis());
        if (next_tick > 0 and now >= next_tick) r.pending_render = 1;
        if (r.pending_render != 0) {
            r.pending_render = 0;
            perfFrame("render", renderFrame);
        } else {
            const lw = c.berrry_layers_wait_ms(&r);
            if (lw == 0) perfFrame("layer", layerFrame);
            _ = c.persist_state_if_due(ctx, env_obj, &opts, state_path, active_spec, &routes);
            persist.flush(1000);
        }
        const ms = arch.millis();
        if (fbdump_at > 0 and ms >= fbdump_at) {
            fbdump_at = if (fbdump_every > 0) ms + fbdump_every else 0;
            serial.print("fbdump: panel -> port 0xE9 at ms={d}\n", .{ms});
            dumpPanel(2);
        }
        if (ms - last_report >= 10000) {
            last_report = ms;
            const st = heap.stats();
            serial.print("alive ms={d} frames={d} heap live={d}K peak={d}K fibers={d} switches={d} fiber-ms={d} heartbeat={d}\n", .{ ms, frames, st.live / 1024, st.peak / 1024, fiber.stats.live, fiber.stats.switches, fiber.stats.fiber_ms, fiber_selftest.heartbeats });
            net.logStats();
            @import("vm.zig").logStats();
        }
        if (r.pending_render == 0) arch.stiHlt();
    }
}
