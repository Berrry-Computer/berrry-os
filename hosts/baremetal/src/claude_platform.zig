//! The bare-metal ClaudePlatform (engine/claude_host/claude_host.h), the
//! Zig half: claude_glue.c builds the table from these bm_claude_* exports.
//!
//! Claude Code runs on one fiber (claude_term.zig starts it). Everything
//! that feeds it (terminal input, resizes, network events from lwIP
//! callbacks and TLS fibers) only queues here and bumps `seq`; the queues
//! are handed to the host (claude_host_on_*) from the Claude fiber itself,
//! inside `wait`, so no host state is touched while its JS is running.
//! `poll_interrupt` (QuickJS's interrupt handler, every ~10k JS ops) gives
//! the main loop a turn every 20 ms of JS, so the screen and the network
//! keep moving while Claude Code computes.
const std = @import("std");
const arch = @import("arch.zig");
const heap = @import("heap.zig");
const fiber = @import("fiber.zig");
const libc = @import("libc.zig");
const serial = @import("serial.zig");
const berrry_io = @import("io.zig");
const claude_net = @import("claude_net.zig");

comptime {
    _ = @import("libc_extra.zig");
}

pub const Host = opaque {};
extern fn claude_host_on_stdin(h: *Host, p: ?[*]const u8, n: usize) void;
extern fn claude_host_on_net(h: *Host, sid: c_int, kind: c_int, p: ?[*]const u8, n: usize, err: ?[*:0]const u8) void;
extern fn claude_host_on_resize(h: *Host) void;
extern fn claude_host_pending(h: *Host) c_int;

const gpa = heap.allocator;

/// Bumped by every producer; the Claude fiber futex-waits on it.
var seq: u32 = 0;

pub fn bump() void {
    seq +%= 1;
    fiber.futexWake(null, &seq, 4);
}

// ---- terminal side (claude_term.zig) ------------------------------------------------

/// Where stdout/stderr go: the terminal job's output ring.
pub var sink: *const fn (bytes: []const u8) void = struct {
    fn f(b: []const u8) void {
        serial.write(b);
    }
}.f;
/// Also copy stdout to COM1 (claude.env BM_CLAUDE_SERIAL=1): headless tests.
pub var mirror_serial = false;
pub var cols: c_int = 80;
pub var rows: c_int = 24;

var stdin_q: std.ArrayList(u8) = .empty;
var stdin_on = false;
var resize_pending = false;

pub fn pushStdin(bytes: []const u8) void {
    stdin_q.appendSlice(gpa, bytes) catch return;
    if (std.mem.indexOfScalar(u8, bytes, '\r') != null)
        serial.print("claude-term: Enter at boot+{d} ms\n", .{arch.micros() / 1000});
    bump();
}

pub fn resized(c: c_int, r: c_int) void {
    cols = c;
    rows = r;
    resize_pending = true;
    bump();
}

/// A fresh job: drop what the last one left.
pub fn reset() void {
    stdin_q.clearRetainingCapacity();
    stdin_on = false;
    resize_pending = false;
    last_yield = arch.millis();
    for (claude_net.events.items) |*e| e.deinit();
    claude_net.events.clearRetainingCapacity();
}

pub fn init() void {
    claude_net.notify = bump;
}

// ---- clocks, entropy, stdio ------------------------------------------------------------

export fn bm_claude_now_ms() callconv(.c) f64 {
    return @floatFromInt(libc.realtimeMs());
}
export fn bm_claude_mono_ns() callconv(.c) f64 {
    return @as(f64, @floatFromInt(arch.micros())) * 1000.0;
}
export fn bm_claude_random(buf: [*]u8, n: usize) callconv(.c) c_int {
    berrry_io.io.randomSecure(buf[0..n]) catch return -1;
    return 0;
}
export fn bm_claude_write_out(fd: c_int, p: [*]const u8, n: usize) callconv(.c) c_long {
    const b = p[0..n];
    sink(b);
    if (fd == 2 or mirror_serial) serial.write(b);
    return @intCast(n);
}
export fn bm_claude_isatty(fd: c_int) callconv(.c) c_int {
    return @intFromBool(fd >= 0 and fd <= 2);
}
export fn bm_claude_term_size(c: *c_int, r: *c_int) callconv(.c) void {
    c.* = cols;
    r.* = rows;
}
export fn bm_claude_set_raw(_: c_int) callconv(.c) void {}
export fn bm_claude_stdin_start(_: *Host) callconv(.c) void {
    stdin_on = true;
    bump();
}
export fn bm_claude_stdin_read(p: [*]u8, n: usize) callconv(.c) c_long {
    if (stdin_q.items.len == 0) return -1; // EAGAIN: a TTY never ends
    const k = @min(n, stdin_q.items.len);
    @memcpy(p[0..k], stdin_q.items[0..k]);
    stdin_q.replaceRangeAssumeCapacity(0, k, &.{});
    return @intCast(k);
}

// ---- network ----------------------------------------------------------------------------

export fn bm_claude_net_connect(_: *Host, sid: c_int, host: [*:0]const u8, port: c_int, secure: c_int) callconv(.c) c_int {
    return if (claude_net.connect(sid, std.mem.span(host), @intCast(port), secure != 0)) 0 else -1;
}
export fn bm_claude_net_write(sid: c_int, p: [*]const u8, n: usize) callconv(.c) c_long {
    return claude_net.write(sid, p[0..n]);
}
export fn bm_claude_net_close(sid: c_int) callconv(.c) void {
    claude_net.close(sid);
}

// ---- the loop -------------------------------------------------------------------------

/// Hand everything queued to the host. Returns how many events went in.
fn deliver(h: *Host) usize {
    var n: usize = 0;
    if (resize_pending) {
        resize_pending = false;
        claude_host_on_resize(h);
        n += 1;
    }
    if (stdin_on and stdin_q.items.len > 0) {
        claude_host_on_stdin(h, stdin_q.items.ptr, stdin_q.items.len);
        stdin_q.clearRetainingCapacity();
        n += 1;
    }
    // claude_host_on_net may close or open streams, which can queue more:
    // take the list first.
    while (claude_net.events.items.len > 0) {
        var list = claude_net.events;
        claude_net.events = .empty;
        defer list.deinit(gpa);
        for (list.items) |*e| {
            defer e.deinit();
            if (e.sid < 0) continue;
            claude_host_on_net(h, e.sid, e.kind, if (e.data.len > 0) e.data.ptr else null, e.data.len, if (e.err) |m| m.ptr else null);
            n += 1;
        }
    }
    return n;
}

var last_yield: u64 = 0;
pub var stats: struct { yields: u64 = 0, waits: u64 = 0 } = .{};

fn sleepMs(ms: u64) void {
    fiber.sleep(null, .{ .duration = .{ .raw = .{ .nanoseconds = @as(i96, ms) * std.time.ns_per_ms }, .clock = .awake } }) catch {};
}

export fn bm_claude_wait(h: *Host, timeout_ms: f64) callconv(.c) void {
    const start = arch.millis();
    const limit: ?u64 = if (timeout_ms < 0) null else @intFromFloat(@ceil(timeout_ms));
    stats.waits += 1;
    while (true) {
        const tls_busy = claude_net.poll();
        if (deliver(h) > 0 or claude_host_pending(h) != 0) return;
        const waited = arch.millis() - start;
        if (limit) |l| if (waited >= l) {
            // A zero wait still lets the main loop run now and then.
            if (arch.millis() - last_yield >= 20) {
                last_yield = arch.millis();
                sleepMs(1);
            }
            return;
        };
        var ms: u64 = if (limit) |l| l - waited else 1000;
        if (tls_busy) ms = @min(ms, 20); // a finishing TLS fiber wakes nobody
        const expect = seq;
        fiber.futexWait(null, &seq, expect, .{ .duration = .{ .raw = .{ .nanoseconds = @as(i96, ms) * std.time.ns_per_ms }, .clock = .awake } }) catch {};
        last_yield = arch.millis();
    }
}

export fn bm_claude_poll_interrupt(_: *Host) callconv(.c) c_int {
    const now = arch.millis();
    if (now - last_yield >= 20) {
        stats.yields += 1;
        sleepMs(1);
        last_yield = arch.millis();
    }
    return 0;
}

// ---- crypto ------------------------------------------------------------------------------

const sha2 = std.crypto.hash.sha2;
const Sha1 = std.crypto.hash.Sha1;
const Md5 = std.crypto.hash.Md5;
const hmac = std.crypto.auth.hmac;

fn algIs(alg: [*:0]const u8, name: []const u8) bool {
    return std.ascii.eqlIgnoreCase(std.mem.span(alg), name);
}

fn hashInto(comptime H: type, p: []const u8, out: *[64]u8) c_int {
    var d: [H.digest_length]u8 = undefined;
    H.hash(p, &d, .{});
    @memcpy(out[0..d.len], &d);
    return d.len;
}

export fn bm_claude_digest(alg: [*:0]const u8, p: [*]const u8, n: usize, out: *[64]u8) callconv(.c) c_int {
    const b = p[0..n];
    if (algIs(alg, "sha256")) return hashInto(sha2.Sha256, b, out);
    if (algIs(alg, "sha1")) return hashInto(Sha1, b, out);
    if (algIs(alg, "sha512")) return hashInto(sha2.Sha512, b, out);
    if (algIs(alg, "sha384")) return hashInto(sha2.Sha384, b, out);
    if (algIs(alg, "md5")) return hashInto(Md5, b, out);
    return -1;
}

fn macInto(comptime M: type, key: []const u8, p: []const u8, out: *[64]u8) c_int {
    var d: [M.mac_length]u8 = undefined;
    M.create(&d, p, key);
    @memcpy(out[0..d.len], &d);
    return d.len;
}

export fn bm_claude_hmac(alg: [*:0]const u8, key: [*]const u8, klen: usize, p: [*]const u8, n: usize, out: *[64]u8) callconv(.c) c_int {
    const k = key[0..klen];
    const b = p[0..n];
    if (algIs(alg, "sha256")) return macInto(hmac.sha2.HmacSha256, k, b, out);
    if (algIs(alg, "sha1")) return macInto(hmac.HmacSha1, k, b, out);
    if (algIs(alg, "sha512")) return macInto(hmac.sha2.HmacSha512, k, b, out);
    if (algIs(alg, "sha384")) return macInto(hmac.sha2.HmacSha384, k, b, out);
    if (algIs(alg, "md5")) return macInto(hmac.HmacMd5, k, b, out);
    return -1;
}

fn ecb(comptime Aes: type, encrypt: bool, key: []const u8, in: []const u8, out: []u8) void {
    var i: usize = 0;
    if (encrypt) {
        const ctx = Aes.initEnc(key[0..Aes.key_bits / 8].*);
        while (i < in.len) : (i += 16) ctx.encrypt(out[i..][0..16], in[i..][0..16]);
    } else {
        const ctx = Aes.initDec(key[0..Aes.key_bits / 8].*);
        while (i < in.len) : (i += 16) ctx.decrypt(out[i..][0..16], in[i..][0..16]);
    }
}

export fn bm_claude_aes_ecb(encrypt: c_int, key: [*]const u8, klen: usize, in: [*]const u8, out: [*]u8, len: usize) callconv(.c) c_int {
    if (len % 16 != 0) return -1;
    const aes = std.crypto.core.aes;
    switch (klen) {
        16 => ecb(aes.Aes128, encrypt != 0, key[0..klen], in[0..len], out[0..len]),
        32 => ecb(aes.Aes256, encrypt != 0, key[0..klen], in[0..len], out[0..len]),
        else => return -1,
    }
    return 0;
}

export fn bm_claude_pbkdf2(alg: [*:0]const u8, pass: [*]const u8, plen: usize, salt: [*]const u8, slen: usize, iterations: c_uint, out: [*]u8, outlen: usize) callconv(.c) c_int {
    const pw = pass[0..plen];
    const s = salt[0..slen];
    const dk = out[0..outlen];
    const r = if (algIs(alg, "sha256"))
        std.crypto.pwhash.pbkdf2(dk, pw, s, iterations, hmac.sha2.HmacSha256)
    else if (algIs(alg, "sha1"))
        std.crypto.pwhash.pbkdf2(dk, pw, s, iterations, hmac.HmacSha1)
    else if (algIs(alg, "sha512"))
        std.crypto.pwhash.pbkdf2(dk, pw, s, iterations, hmac.sha2.HmacSha512)
    else
        return -1;
    r catch return -1;
    return 0;
}

// ---- zlib ---------------------------------------------------------------------------------

const flate = std.compress.flate;
const Z_DATA_ERROR: c_int = -3;
const Z_MEM_ERROR: c_int = -4;

/// kind: 0 inflate 1 deflate 2 gunzip 3 gzip 4 inflateRaw 5 deflateRaw
/// 6 unzip (zlib or gzip); 7/8 brotli are not offered.
export fn bm_claude_zlib(kind: c_int, in: [*]const u8, n: usize, outp: *?[*]u8, outn: *usize) callconv(.c) c_int {
    if (kind < 0 or kind > 6) return Z_DATA_ERROR;
    const src = in[0..n];
    var aw: std.Io.Writer.Allocating = .init(gpa);
    defer aw.deinit();
    if (kind == 1 or kind == 3 or kind == 5) {
        const container: flate.Container = switch (kind) {
            1 => .zlib,
            3 => .gzip,
            else => .raw,
        };
        const window = gpa.alloc(u8, flate.max_window_len) catch return Z_MEM_ERROR;
        defer gpa.free(window);
        var comp = flate.Compress.init(&aw.writer, window, container, .default) catch return Z_MEM_ERROR;
        comp.writer.writeAll(src) catch return Z_MEM_ERROR;
        comp.finish() catch return Z_MEM_ERROR;
    } else {
        const container: flate.Container = switch (kind) {
            0 => .zlib,
            2 => .gzip,
            4 => .raw,
            else => if (n >= 2 and src[0] == 0x1f and src[1] == 0x8b) .gzip else .zlib,
        };
        var r: std.Io.Reader = .fixed(src);
        var dec = flate.Decompress.init(&r, container, &.{});
        _ = dec.reader.streamRemaining(&aw.writer) catch return Z_DATA_ERROR;
    }
    const bytes = aw.written();
    const buf = libc_malloc(@max(bytes.len, 1)) orelse return Z_MEM_ERROR;
    @memcpy(buf[0..bytes.len], bytes);
    outp.* = buf;
    outn.* = bytes.len;
    return 0;
}

/// The host frees zlib output with free(): it must come from malloc.
fn libc_malloc(n: usize) ?[*]u8 {
    return heap.alloc(n);
}

// ---- os -----------------------------------------------------------------------------------

export fn bm_claude_rss() callconv(.c) f64 {
    return @floatFromInt(heap.stats().live);
}
export fn bm_claude_totalmem() callconv(.c) f64 {
    return @floatFromInt(heap.stats().total);
}
