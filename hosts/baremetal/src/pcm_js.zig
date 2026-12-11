//! env.pcm on bare x86: the 44.1 kHz mono PCM16 stream contract of iOS
//! (hosts/ios/PCMPlayer.m) and Android (hosts/android/jni/pcm_android.c), so
//! lib/_tone.js, its users (app.chords, synthwave's env.midi music) and
//! lib/_wine_audio.js run unchanged:
//!
//!   env.pcm.start()    -> {playing, frames, lead, queued, underruns, error}; (re)opens it
//!   env.pcm.write(u8)  -> Promise, resolved (with the chunk's frame count) once the
//!                         mixer has taken those frames; rejected when the queue is
//!                         full (64 chunks or a full ring) or the stream is stopped
//!   env.pcm.status()   -> the same object as start()
//!   env.pcm.stop()
//!   env.pcm.mixes      true: the stream pauses nothing (see install)
//!
//! The stream is audio.zig source 0 (a 2^18-frame ring, 5.9 s). Promises
//! settle on the main loop (pump), never from the IRQ.
const std = @import("std");
const c = @import("engine_c");
const audio = @import("audio.zig");
const serial = @import("serial.zig");
const arch = @import("arch.zig");
const vfs = @import("vfs.zig");

const JSValue = c.JSValue;
const Ctx = ?*c.JSContext;

// QuickJS's JSValue: NaN-boxed on i386 (tag in the high word), a
// {union, int64 tag} struct on the 64-bit kernels. Its inline helpers
// (JS_FreeValue, JS_NewFloat64) do not survive translate-c, so these are the
// same few lines by hand.
const boxed = @sizeOf(usize) == 4;
fn mkval(tag: i32, v: u32) JSValue {
    if (comptime !boxed) return .{ .u = .{ .uint64 = v }, .tag = tag };
    return (@as(u64, @as(u32, @bitCast(tag))) << 32) | v;
}
const UNDEFINED = mkval(c.JS_TAG_UNDEFINED, 0);
const TAG_EXCEPTION: i32 = c.JS_TAG_EXCEPTION;
const TAG_FIRST: i32 = c.JS_TAG_FIRST;

fn tagOf(v: JSValue) i32 {
    if (comptime !boxed) return @truncate(v.tag);
    return @bitCast(@as(u32, @truncate(v >> 32)));
}

fn freeValue(ctx: Ctx, v: JSValue) void {
    // refcounted tags are the negative ones; the count sits just below the pointer
    if (@as(u32, @bitCast(tagOf(v))) >= @as(u32, @bitCast(TAG_FIRST))) {
        const p: usize = if (comptime boxed) @as(u32, @truncate(v)) else @intFromPtr(v.u.ptr);
        const rc: *i32 = @ptrFromInt(p - 4);
        rc.* -= 1;
        if (rc.* <= 0) c.__JS_FreeValue(ctx, v);
    }
}

fn newFloat(d: f64) JSValue {
    if (comptime !boxed) return .{ .u = .{ .float64 = d }, .tag = c.JS_TAG_FLOAT64 };
    if (std.math.isNan(d)) return 0x7ff8000000000000 -% (@as(u64, 0x7ff80000 - TAG_FIRST + 1) << 32);
    return @as(u64, @bitCast(d)) -% (@as(u64, 0x7ff80000 - TAG_FIRST + 1) << 32);
}

fn newInt(v: i32) JSValue {
    return mkval(c.JS_TAG_INT, @bitCast(v));
}

// ---- the stream -------------------------------------------------------------------

const RING: u32 = 1 << 18;
const MAX_PENDING = 64;

const Pending = struct { end: u32, frames: u32, resolve: JSValue, reject: JSValue };
var pending: [MAX_PENDING]Pending = undefined;
var npending: usize = 0;
var pctx: Ctx = null;
var err_buf: [96:0]u8 = @splat(0);

fn setError(msg: []const u8) void {
    const n = @min(msg.len, err_buf.len);
    @memcpy(err_buf[0..n], msg[0..n]);
    err_buf[n] = 0;
}

fn playing() bool {
    return audio.driver != null and audio.sources[audio.SRC_PCM].open;
}

fn settleAll(ctx: Ctx, why: [*:0]const u8) void {
    for (pending[0..npending]) |p| {
        const msg = c.JS_NewString(ctx, why);
        var args = [1]JSValue{msg};
        freeValue(ctx, c.JS_Call(ctx, p.reject, UNDEFINED, 1, &args));
        freeValue(ctx, msg);
        freeValue(ctx, p.resolve);
        freeValue(ctx, p.reject);
    }
    npending = 0;
}

fn stopHere(ctx: Ctx) void {
    audio.close(audio.SRC_PCM);
    settleAll(ctx, "PCM playback stopped");
}

fn setProp(ctx: Ctx, o: JSValue, name: [*:0]const u8, v: JSValue) void {
    _ = c.JS_SetPropertyStr(ctx, o, name, v);
}

fn statusObj(ctx: Ctx) JSValue {
    const o = c.JS_NewObject(ctx);
    const s = &audio.sources[audio.SRC_PCM];
    const on = playing();
    setProp(ctx, o, "playing", c.JS_NewBool(ctx, @intFromBool(on)));
    setProp(ctx, o, "frames", newFloat(if (on) @floatFromInt(audio.heard() - s.t0) else 0));
    setProp(ctx, o, "lead", newFloat(if (on) @floatFromInt(audio.lead()) else 0));
    setProp(ctx, o, "queued", newInt(@intCast(npending)));
    setProp(ctx, o, "underruns", newInt(@bitCast(s.underruns)));
    setProp(ctx, o, "error", c.JS_NewString(ctx, &err_buf));
    return o;
}

fn jsStart(ctx: Ctx, _: JSValue, _: c_int, _: [*c]JSValue) callconv(.c) JSValue {
    stopHere(ctx);
    setError("");
    if (audio.driver == null) {
        setError("No sound card");
    } else if (!audio.alloc(audio.SRC_PCM, RING)) {
        setError("Out of memory");
    } else if (!audio.open(audio.SRC_PCM, false)) {
        setError("Sound card failed to start");
    }
    return statusObj(ctx);
}

fn jsStop(ctx: Ctx, _: JSValue, _: c_int, _: [*c]JSValue) callconv(.c) JSValue {
    stopHere(ctx);
    return UNDEFINED;
}

fn jsStatus(ctx: Ctx, _: JSValue, _: c_int, _: [*c]JSValue) callconv(.c) JSValue {
    return statusObj(ctx);
}

fn rejected(ctx: Ctx, why: [*:0]const u8) JSValue {
    var fns: [2]JSValue = undefined;
    const p = c.JS_NewPromiseCapability(ctx, &fns);
    if (tagOf(p) == TAG_EXCEPTION) return p;
    const msg = c.JS_NewString(ctx, why);
    var args = [1]JSValue{msg};
    freeValue(ctx, c.JS_Call(ctx, fns[1], UNDEFINED, 1, &args));
    freeValue(ctx, msg);
    freeValue(ctx, fns[0]);
    freeValue(ctx, fns[1]);
    return p;
}

fn jsWrite(ctx: Ctx, _: JSValue, argc: c_int, argv: [*c]JSValue) callconv(.c) JSValue {
    if (argc != 1) return c.JS_ThrowTypeError(ctx, "Expected PCM16 Uint8Array");
    var off: usize = 0;
    var len: usize = 0;
    var el: usize = 0;
    var size: usize = 0;
    const buf = c.JS_GetTypedArrayBuffer(ctx, argv[0], &off, &len, &el);
    if (tagOf(buf) == TAG_EXCEPTION) return buf;
    const bytes = c.JS_GetArrayBuffer(ctx, &size, buf);
    if (bytes == null or el != 1 or len == 0 or len % 2 != 0 or off > size or len > size - off or len / 2 > RING) {
        freeValue(ctx, buf);
        return c.JS_ThrowTypeError(ctx, "Expected bounded mono PCM16 bytes");
    }
    if (!playing()) {
        freeValue(ctx, buf);
        return rejected(ctx, "PCM playback is not running");
    }
    const s = &audio.sources[audio.SRC_PCM];
    const n: u32 = @intCast(len / 2);
    if (npending >= MAX_PENDING or n > s.room()) {
        freeValue(ctx, buf);
        return rejected(ctx, "PCM queue is full");
    }
    // Little-endian bytes -> i16, in 1 KiB-frame pieces.
    const src = bytes[off..][0..len];
    var tmpbuf: [1024]i16 = undefined;
    var i: usize = 0;
    while (i < n) {
        const k = @min(tmpbuf.len, n - i);
        for (tmpbuf[0..k], 0..) |*v, j| v.* = @bitCast(@as(u16, src[2 * (i + j)]) | @as(u16, src[2 * (i + j) + 1]) << 8);
        _ = audio.write(audio.SRC_PCM, tmpbuf[0..k]);
        i += k;
    }
    freeValue(ctx, buf);
    var fns: [2]JSValue = undefined;
    const p = c.JS_NewPromiseCapability(ctx, &fns);
    if (tagOf(p) == TAG_EXCEPTION) return p;
    pending[npending] = .{ .end = s.wr, .frames = n, .resolve = fns[0], .reject = fns[1] };
    npending += 1;
    pctx = ctx;
    return p;
}

/// Main loop: resolve the writes the mixer has fully taken. Returns how
/// many settled (the caller drains the job queue after).
pub fn pump() usize {
    if (audio.driver != null) bm_player_pump();
    if (npending == 0) return 0;
    const ctx = pctx;
    const rd = @as(*const volatile u32, &audio.sources[audio.SRC_PCM].rd).*;
    var done: usize = 0;
    while (done < npending and @as(i32, @bitCast(rd -% pending[done].end)) >= 0) : (done += 1) {
        const p = pending[done];
        var args = [1]JSValue{newInt(@intCast(p.frames))};
        freeValue(ctx, c.JS_Call(ctx, p.resolve, UNDEFINED, 1, &args));
        freeValue(ctx, p.resolve);
        freeValue(ctx, p.reject);
    }
    if (done > 0) {
        std.mem.copyForwards(Pending, pending[0 .. npending - done], pending[done..npending]);
        npending -= done;
    }
    return done;
}

fn cfunc(ctx: Ctx, f: c.JSCFunction, name: [*:0]const u8, n: c_int) JSValue {
    return c.JS_NewCFunction2(ctx, f, name, n, c.JS_CFUNC_generic, 0);
}

/// BerrryHost.install_env: attach env.pcm (only when a card was found, so
/// _tone.js reports no output otherwise).
pub fn install(ctx: Ctx, env: JSValue) callconv(.c) void {
    if (audio.driver == null) return;
    const pcm = c.JS_NewObject(ctx);
    setProp(ctx, pcm, "start", cfunc(ctx, jsStart, "start", 0));
    setProp(ctx, pcm, "stop", cfunc(ctx, jsStop, "stop", 0));
    setProp(ctx, pcm, "status", cfunc(ctx, jsStatus, "status", 0));
    setProp(ctx, pcm, "write", cfunc(ctx, jsWrite, "write", 1));
    // Nothing else plays here to pause or duck, so _tone.js may use this
    // stream for sounds that must mix (app.grill's ticks, `mix: true`).
    setProp(ctx, pcm, "mixes", c.JS_NewBool(ctx, 1));
    setProp(ctx, env, "pcm", pcm);
    bm_player_install(ctx, env);
}

// ---- env.audio (player_js.c): the file player on mixer source 3 ------------------

extern fn bm_player_install(ctx: Ctx, env: JSValue) void;
extern fn bm_player_pump() void;

export fn bm_player_file(path: [*:0]const u8, data: *[*]const u8, len: *usize) c_int {
    const n = vfs.lookup(std.mem.span(path)) orelse return 0;
    if (n.dir) return 0;
    const b = n.bytes();
    data.* = b.ptr;
    len.* = b.len;
    return 1;
}
export fn bm_player_open() c_int {
    if (!audio.alloc(audio.SRC_PLAYER, 1 << 16)) return 0;
    return @intFromBool(audio.open(audio.SRC_PLAYER, false));
}
export fn bm_player_close() void {
    audio.close(audio.SRC_PLAYER);
}
export fn bm_player_room() u32 {
    const s = &audio.sources[audio.SRC_PLAYER];
    return if (s.open) s.room() else 0;
}
export fn bm_player_queued() u32 {
    const s = &audio.sources[audio.SRC_PLAYER];
    return if (s.open) s.queued() else 0;
}
export fn bm_player_write(pcm: [*]const i16, n: usize) usize {
    return audio.write(audio.SRC_PLAYER, pcm[0..n]);
}
export fn bm_player_gain(q8: c_int) void {
    audio.sources[audio.SRC_PLAYER].gain = q8;
}
export fn bm_player_millis() u32 {
    return @truncate(arch.millis());
}

/// /vibe/audiotest "js HZ MS": the env.pcm path end to end, a sine at half
/// scale synthesized in JS and written as 4 chunks, each resolve logged.
/// "stream HZ MS": the same sine as 50 ms chunks, 4 in flight, the next
/// written from each resolve (how a paced player feeds it), under whatever
/// the boot app renders meanwhile.
pub fn selftest(ctx: Ctx, env: JSValue, stream: bool, hz: u32, ms: u32) void {
    const src =
        \\(function (env, stream, hz, ms) {
        \\  var st = env.pcm.start();
        \\  env.log('audiotest js: start ' + JSON.stringify(st));
        \\  if (!st.playing) return;
        \\  var SR = 44100, total = Math.round(SR * ms / 1000), t0 = Date.now();
        \\  var per = stream ? 2205 : Math.ceil(total / 4), i0 = 0, k = 0, done = 0, chunks = Math.ceil(total / per);
        \\  function next() {
        \\    if (i0 >= total) return;
        \\    var n = Math.min(per, total - i0), u8 = new Uint8Array(n * 2), c = k++;
        \\    for (var i = 0; i < n; i++) {
        \\      var v = Math.round(Math.sin(2 * Math.PI * hz * (i0 + i) / SR) * 16383);
        \\      u8[2 * i] = v & 255; u8[2 * i + 1] = (v >> 8) & 255;
        \\    }
        \\    i0 += n;
        \\    env.pcm.write(u8).then(function (f) {
        \\      var s = env.pcm.status();
        \\      done++;
        \\      if (!stream || done === chunks || done % 20 === 0)
        \\        env.log('audiotest js: chunk ' + c + ' (' + f + ' frames) taken at +' + (Date.now() - t0) +
        \\          ' ms, frames=' + s.frames + ' lead=' + s.lead + ' queued=' + s.queued + ' underruns=' + s.underruns);
        \\      if (stream) next();
        \\    }, function (e) { env.log('audiotest js: chunk ' + c + ' rejected: ' + e); });
        \\  }
        \\  for (var j = 0; j < (stream ? 4 : chunks); j++) next();
        \\  env.log('audiotest js: ' + i0 + ' of ' + total + ' frames written in ' + (Date.now() - t0) + ' ms');
        \\})
    ;
    const f = c.JS_Eval(ctx, src, src.len, "<audiotest>", c.JS_EVAL_TYPE_GLOBAL);
    if (tagOf(f) == TAG_EXCEPTION) {
        serial.write("audiotest js: eval threw\n");
        return;
    }
    var args = [4]JSValue{ env, c.JS_NewBool(ctx, @intFromBool(stream)), newInt(@intCast(hz)), newInt(@intCast(ms)) };
    const r = c.JS_Call(ctx, f, UNDEFINED, 4, &args);
    if (tagOf(r) == TAG_EXCEPTION) serial.write("audiotest js: call threw\n");
    freeValue(ctx, r);
    freeValue(ctx, f);
    serial.print("audiotest js: queued at ms={d}\n", .{arch.millis()});
}
