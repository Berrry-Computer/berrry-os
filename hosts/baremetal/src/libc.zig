//! The libc the C engine and QuickJS link against, in Zig. The C side is
//! compiled against Zig's bundled musl *headers* (i386, 64-bit time_t; or
//! x86_64 / aarch64), so every symbol here keeps musl's ABI: struct layouts
//! below mirror that arch's musl, and on i386 the time64 entry points use
//! musl's redirected names (__stat_time64, __clock_gettime64, ...); the
//! 64-bit kernels export the same functions under their plain names
//! (`time64Export`). Only what the engine actually references is here; a
//! new reference shows up as a link error.
//!
//! Files go to the ramfs (vfs.zig); fd 0-2 and stdout/stderr go to COM1.
//! Threads only for the wine guest (threads.zig); sockets and pipes fail.
const std = @import("std");
const heap = @import("heap.zig");
const serial = @import("serial.zig");
const vfs = @import("vfs.zig");
const fmt = @import("fmt.zig");
const arch = @import("arch.zig");
const entropy = @import("entropy.zig");
const math = std.math;
const builtin = @import("builtin");
const is_i386 = builtin.cpu.arch == .x86;

/// Export `f` under its plain libc name too on the 64-bit kernels, where
/// musl has no time64 redirects (`__clock_gettime64` -> `clock_gettime`).
pub fn time64Export(comptime f: anytype, comptime plain: []const u8) void {
    if (!is_i386) @export(f, .{ .name = plain });
}

// ---- errno --------------------------------------------------------------------

pub const E = struct {
    pub const PERM = 1;
    pub const NOENT = 2;
    pub const BADF = 9;
    pub const AGAIN = 11;
    pub const BUSY = 16;
    pub const NOMEM = 12;
    pub const ACCES = 13;
    pub const EXIST = 17;
    pub const NOTDIR = 20;
    pub const ISDIR = 21;
    pub const INVAL = 22;
    pub const MFILE = 24;
    pub const NOSPC = 28;
    pub const SPIPE = 29;
    pub const RANGE = 34;
    pub const NAMETOOLONG = 36;
    pub const NOSYS = 38;
    pub const NOTEMPTY = 39;
    pub const AFNOSUPPORT = 97;
    pub const TIMEDOUT = 110;
};
var errno_val: c_int = 0;
export fn __errno_location() *c_int {
    return &errno_val;
}
pub fn fail(e: c_int) c_int {
    errno_val = e;
    return -1;
}

// ---- memory -------------------------------------------------------------------

export fn malloc(n: usize) ?*anyopaque {
    return @ptrCast(heap.alloc(n) orelse {
        errno_val = E.NOMEM;
        return null;
    });
}
export fn free(p: ?*anyopaque) void {
    if (p) |q| heap.free(@ptrCast(q));
}
export fn calloc(n: usize, size: usize) ?*anyopaque {
    const total = math.mul(usize, n, size) catch return null;
    const p = heap.alloc(total) orelse return null;
    @memset(p[0..total], 0);
    return @ptrCast(p);
}
export fn realloc(p: ?*anyopaque, n: usize) ?*anyopaque {
    if (p != null and n == 0) {
        free(p);
        return null;
    }
    return @ptrCast(heap.realloc(@ptrCast(p), n));
}
export fn malloc_usable_size(p: ?*anyopaque) usize {
    return if (p) |q| heap.usable(@ptrCast(q)) else 0;
}
export fn posix_memalign(out: *?*anyopaque, alignment: usize, n: usize) c_int {
    if (alignment <= 8) {
        out.* = malloc(n);
        return if (out.* == null) E.NOMEM else 0;
    }
    // over-allocate; never freed through free() in the engine
    const raw = heap.alloc(n + alignment) orelse return E.NOMEM;
    out.* = @ptrFromInt(std.mem.alignForward(usize, @intFromPtr(raw), alignment));
    return 0;
}
export fn aligned_alloc(alignment: usize, n: usize) ?*anyopaque {
    var p: ?*anyopaque = null;
    _ = posix_memalign(&p, alignment, n);
    return p;
}

// ---- string.h -------------------------------------------------------------------

export fn strlen(s: [*:0]const u8) usize {
    return std.mem.len(s);
}
export fn strnlen(s: [*]const u8, max: usize) usize {
    var i: usize = 0;
    while (i < max and s[i] != 0) i += 1;
    return i;
}
export fn strcmp(a: [*:0]const u8, b: [*:0]const u8) c_int {
    var i: usize = 0;
    while (a[i] != 0 and a[i] == b[i]) i += 1;
    return @as(c_int, a[i]) - @as(c_int, b[i]);
}
export fn strncmp(a: [*]const u8, b: [*]const u8, n: usize) c_int {
    var i: usize = 0;
    while (i < n) : (i += 1) {
        if (a[i] != b[i] or a[i] == 0) return @as(c_int, a[i]) - @as(c_int, b[i]);
    }
    return 0;
}
fn lowerc(c: u8) u8 {
    return std.ascii.toLower(c);
}
export fn strcasecmp(a: [*:0]const u8, b: [*:0]const u8) c_int {
    var i: usize = 0;
    while (a[i] != 0 and lowerc(a[i]) == lowerc(b[i])) i += 1;
    return @as(c_int, lowerc(a[i])) - @as(c_int, lowerc(b[i]));
}
export fn strncasecmp(a: [*]const u8, b: [*]const u8, n: usize) c_int {
    var i: usize = 0;
    while (i < n) : (i += 1) {
        const x = lowerc(a[i]);
        const y = lowerc(b[i]);
        if (x != y or x == 0) return @as(c_int, x) - @as(c_int, y);
    }
    return 0;
}
export fn strchr(s: [*:0]const u8, c: c_int) ?[*:0]const u8 {
    const ch: u8 = @truncate(@as(c_uint, @bitCast(c)));
    var i: usize = 0;
    while (true) : (i += 1) {
        if (s[i] == ch) return s + i;
        if (s[i] == 0) return null;
    }
}
export fn strrchr(s: [*:0]const u8, c: c_int) ?[*:0]const u8 {
    const ch: u8 = @truncate(@as(c_uint, @bitCast(c)));
    var last: ?[*:0]const u8 = null;
    var i: usize = 0;
    while (true) : (i += 1) {
        if (s[i] == ch) last = s + i;
        if (s[i] == 0) return last;
    }
}
export fn memchr(s: [*]const u8, c: c_int, n: usize) ?[*]const u8 {
    const ch: u8 = @truncate(@as(c_uint, @bitCast(c)));
    for (0..n) |i| if (s[i] == ch) return s + i;
    return null;
}
export fn memrchr(s: [*]const u8, c: c_int, n: usize) ?[*]const u8 {
    const ch: u8 = @truncate(@as(c_uint, @bitCast(c)));
    var i = n;
    while (i > 0) {
        i -= 1;
        if (s[i] == ch) return s + i;
    }
    return null;
}
export fn strstr(h: [*:0]const u8, n: [*:0]const u8) ?[*:0]const u8 {
    const hs = std.mem.span(h);
    const ns = std.mem.span(n);
    const i = std.mem.indexOf(u8, hs, ns) orelse return null;
    return h + i;
}
export fn strdup(s: [*:0]const u8) ?[*:0]u8 {
    const n = std.mem.len(s);
    const p = heap.alloc(n + 1) orelse return null;
    @memcpy(p[0 .. n + 1], s[0 .. n + 1]);
    return @ptrCast(p);
}
export fn strndup(s: [*]const u8, max: usize) ?[*:0]u8 {
    const n = strnlen(s, max);
    const p = heap.alloc(n + 1) orelse return null;
    @memcpy(p[0..n], s[0..n]);
    p[n] = 0;
    return @ptrCast(p);
}
export fn strcpy(d: [*]u8, s: [*:0]const u8) [*]u8 {
    const n = std.mem.len(s);
    @memcpy(d[0 .. n + 1], s[0 .. n + 1]);
    return d;
}
export fn strncpy(d: [*]u8, s: [*]const u8, n: usize) [*]u8 {
    var i: usize = 0;
    while (i < n and s[i] != 0) : (i += 1) d[i] = s[i];
    while (i < n) : (i += 1) d[i] = 0;
    return d;
}
export fn strcat(d: [*:0]u8, s: [*:0]const u8) [*:0]u8 {
    _ = strcpy(d + std.mem.len(d), s);
    return d;
}
export fn strncat(d: [*:0]u8, s: [*]const u8, n: usize) [*:0]u8 {
    const dl = std.mem.len(d);
    var i: usize = 0;
    while (i < n and s[i] != 0) : (i += 1) d[dl + i] = s[i];
    d[dl + i] = 0;
    return d;
}
fn inSet(c: u8, set: [*:0]const u8) bool {
    var i: usize = 0;
    while (set[i] != 0) : (i += 1) if (set[i] == c) return true;
    return false;
}
export fn strspn(s: [*:0]const u8, set: [*:0]const u8) usize {
    var i: usize = 0;
    while (s[i] != 0 and inSet(s[i], set)) i += 1;
    return i;
}
export fn strcspn(s: [*:0]const u8, set: [*:0]const u8) usize {
    var i: usize = 0;
    while (s[i] != 0 and !inSet(s[i], set)) i += 1;
    return i;
}
export fn strpbrk(s: [*:0]const u8, set: [*:0]const u8) ?[*:0]const u8 {
    const i = strcspn(s, set);
    return if (s[i] != 0) s + i else null;
}
export fn strtok_r(s: ?[*:0]u8, delim: [*:0]const u8, save: *?[*:0]u8) ?[*:0]u8 {
    var p = s orelse save.* orelse return null;
    p += strspn(p, delim);
    if (p[0] == 0) {
        save.* = null;
        return null;
    }
    const tok = p;
    p += strcspn(p, delim);
    if (p[0] != 0) {
        p[0] = 0;
        save.* = p + 1;
    } else save.* = null;
    return tok;
}
export fn strerror(e: c_int) [*:0]const u8 {
    return switch (e) {
        0 => "Success",
        E.NOENT => "No such file or directory",
        E.NOMEM => "Out of memory",
        E.INVAL => "Invalid argument",
        E.NOSYS => "Function not implemented",
        E.EXIST => "File exists",
        E.ISDIR => "Is a directory",
        E.NOTDIR => "Not a directory",
        E.BADF => "Bad file descriptor",
        else => "Error",
    };
}

// ---- ctype ------------------------------------------------------------------------

export fn tolower(c: c_int) c_int {
    return if (c >= 'A' and c <= 'Z') c + 32 else c;
}
export fn toupper(c: c_int) c_int {
    return if (c >= 'a' and c <= 'z') c - 32 else c;
}
export fn isspace(c: c_int) c_int {
    return @intFromBool(c == ' ' or (c >= 9 and c <= 13));
}
export fn isalpha(c: c_int) c_int {
    return @intFromBool((c | 32) >= 'a' and (c | 32) <= 'z');
}
export fn isalnum(c: c_int) c_int {
    return @intFromBool(isalpha(c) != 0 or (c >= '0' and c <= '9'));
}
export fn isupper(c: c_int) c_int {
    return @intFromBool(c >= 'A' and c <= 'Z');
}
export fn islower(c: c_int) c_int {
    return @intFromBool(c >= 'a' and c <= 'z');
}
export fn isxdigit(c: c_int) c_int {
    return @intFromBool((c >= '0' and c <= '9') or ((c | 32) >= 'a' and (c | 32) <= 'f'));
}
export fn isprint(c: c_int) c_int {
    return @intFromBool(c >= 0x20 and c < 0x7f);
}

// ---- stdlib -------------------------------------------------------------------------

export fn abs(x: c_int) c_int {
    return if (x < 0) -%x else x;
}
export fn labs(x: c_long) c_long {
    return if (x < 0) -%x else x;
}
export fn llabs(x: c_longlong) c_longlong {
    return if (x < 0) -%x else x;
}

fn parseUnsigned(s: [*:0]const u8, end: ?*[*:0]const u8, base0: c_int, neg_out: *bool, overflow: *bool) u64 {
    var i: usize = 0;
    while (isspace(s[i]) != 0) i += 1;
    var neg = false;
    if (s[i] == '-' or s[i] == '+') {
        neg = s[i] == '-';
        i += 1;
    }
    var base: u64 = @intCast(base0);
    if ((base == 0 or base == 16) and s[i] == '0' and (s[i + 1] | 32) == 'x' and isxdigit(s[i + 2]) != 0) {
        i += 2;
        base = 16;
    } else if (base == 0) {
        base = if (s[i] == '0') 8 else 10;
    }
    const start = i;
    var v: u64 = 0;
    while (true) : (i += 1) {
        const c = s[i];
        const d: u64 = if (c >= '0' and c <= '9') c - '0' else if ((c | 32) >= 'a' and (c | 32) <= 'z') (c | 32) - 'a' + 10 else 99;
        if (d >= base) break;
        const r = @mulWithOverflow(v, base);
        const r2 = @addWithOverflow(r[0], d);
        if (r[1] != 0 or r2[1] != 0) overflow.* = true;
        v = r2[0];
    }
    if (end) |e| e.* = if (i == start) s else s + i;
    neg_out.* = neg;
    return v;
}
export fn strtol(s: [*:0]const u8, end: ?*[*:0]const u8, base: c_int) c_long {
    var neg = false;
    var ovf = false;
    const v = parseUnsigned(s, end, base, &neg, &ovf);
    if (ovf or v > @as(u64, math.maxInt(c_long)) + @intFromBool(neg)) {
        errno_val = E.RANGE;
        return if (neg) math.minInt(c_long) else math.maxInt(c_long);
    }
    const sv: i64 = @intCast(v);
    return @intCast(if (neg) -sv else sv);
}
export fn strtoll(s: [*:0]const u8, end: ?*[*:0]const u8, base: c_int) c_longlong {
    var neg = false;
    var ovf = false;
    const v = parseUnsigned(s, end, base, &neg, &ovf);
    if (ovf or v > @as(u64, math.maxInt(i64)) + @intFromBool(neg)) {
        errno_val = E.RANGE;
        return if (neg) math.minInt(i64) else math.maxInt(i64);
    }
    return if (neg) -%@as(i64, @bitCast(v)) else @intCast(v);
}
export fn strtoul(s: [*:0]const u8, end: ?*[*:0]const u8, base: c_int) c_ulong {
    var neg = false;
    var ovf = false;
    const v = parseUnsigned(s, end, base, &neg, &ovf);
    if (ovf or v > math.maxInt(c_ulong)) {
        errno_val = E.RANGE;
        return math.maxInt(c_ulong);
    }
    const r: c_ulong = @intCast(v);
    return if (neg) 0 -% r else r;
}
export fn strtoull(s: [*:0]const u8, end: ?*[*:0]const u8, base: c_int) c_ulonglong {
    var neg = false;
    var ovf = false;
    const v = parseUnsigned(s, end, base, &neg, &ovf);
    if (ovf) {
        errno_val = E.RANGE;
        return math.maxInt(u64);
    }
    return if (neg) 0 -% v else v;
}
export fn atoi(s: [*:0]const u8) c_int {
    return @truncate(strtol(s, null, 10));
}
export fn atol(s: [*:0]const u8) c_long {
    return strtol(s, null, 10);
}
export fn atoll(s: [*:0]const u8) c_longlong {
    return strtoll(s, null, 10);
}
export fn strtod(s: [*:0]const u8, end: ?*[*:0]const u8) f64 {
    var i: usize = 0;
    while (isspace(s[i]) != 0) i += 1;
    const start = i;
    if (s[i] == '-' or s[i] == '+') i += 1;
    while ((s[i] >= '0' and s[i] <= '9') or s[i] == '.') i += 1;
    if ((s[i] | 32) == 'e') {
        var j = i + 1;
        if (s[j] == '-' or s[j] == '+') j += 1;
        if (s[j] >= '0' and s[j] <= '9') {
            i = j;
            while (s[i] >= '0' and s[i] <= '9') i += 1;
        }
    }
    const v = std.fmt.parseFloat(f64, s[start..i]) catch {
        if (end) |e| e.* = s;
        return 0;
    };
    if (end) |e| e.* = s + i;
    return v;
}
export fn atof(s: [*:0]const u8) f64 {
    return strtod(s, null);
}

const Cmp = *const fn (?*const anyopaque, ?*const anyopaque) callconv(.c) c_int;
fn swapBytes(a: [*]u8, b: [*]u8, n: usize) void {
    for (0..n) |i| {
        const t = a[i];
        a[i] = b[i];
        b[i] = t;
    }
}
/// Heapsort: in place, O(n log n), no allocation.
export fn qsort(base: ?*anyopaque, n: usize, size: usize, cmp: Cmp) void {
    if (n < 2 or size == 0) return;
    const b: [*]u8 = @ptrCast(base.?);
    const S = struct {
        fn sift(arr: [*]u8, start: usize, end: usize, sz: usize, c: Cmp) void {
            var root = start;
            while (2 * root + 1 < end) {
                var child = 2 * root + 1;
                if (child + 1 < end and c(arr + child * sz, arr + (child + 1) * sz) < 0) child += 1;
                if (c(arr + root * sz, arr + child * sz) < 0) {
                    swapBytes(arr + root * sz, arr + child * sz, sz);
                    root = child;
                } else return;
            }
        }
    };
    var start = n / 2;
    while (start > 0) {
        start -= 1;
        S.sift(b, start, n, size, cmp);
    }
    var end = n;
    while (end > 1) {
        end -= 1;
        swapBytes(b, b + end * size, size);
        S.sift(b, 0, end, size, cmp);
    }
}
export fn bsearch(key: ?*const anyopaque, base: ?*const anyopaque, n: usize, size: usize, cmp: Cmp) ?*anyopaque {
    var lo: usize = 0;
    var hi = n;
    const b: [*]const u8 = @ptrCast(base orelse return null);
    while (lo < hi) {
        const mid = (lo + hi) / 2;
        const r = cmp(key, b + mid * size);
        if (r == 0) return @constCast(@ptrCast(b + mid * size));
        if (r < 0) hi = mid else lo = mid + 1;
    }
    return null;
}

/// The environment: fixed. BERRRY_SHAPING=0 selects the engine's stbtt
/// layout, since HarfBuzz (C++) is not linked here (see hb stubs below).
export fn getenv(name: [*:0]const u8) ?[*:0]const u8 {
    const n = std.mem.span(name);
    if (std.mem.eql(u8, n, "BERRRY_SHAPING")) return "0";
    if (std.mem.eql(u8, n, "HOME")) return "/vibe";
    // wine (engine/wine/wine_threads.c): one guest thread at a time, thread 0
    // inline in render; the cooperative fibers (threads.zig) need the
    // serial lock's hand-offs as yield points.
    if (std.mem.eql(u8, n, "WINE_SERIAL")) return "1";
    // wine's GPU stream executor: /vibe/gps.conf (gps_bm.zig).
    if (std.mem.eql(u8, n, "BERRRY_GPS")) return @import("gps_bm.zig").mode();
    return null;
}
export fn atexit(_: ?*const fn () callconv(.c) void) c_int {
    return 0;
}
export fn exit(code: c_int) noreturn {
    serial.print("exit({d})\n", .{code});
    arch.halt();
}
export fn _exit(code: c_int) noreturn {
    exit(code);
}
export fn abort() noreturn {
    @panic("abort() called");
}
export fn __assert_fail(expr: [*:0]const u8, file: [*:0]const u8, line: c_int, func: [*:0]const u8) noreturn {
    serial.print("assertion failed: {s} at {s}:{d} ({s})\n", .{ expr, file, line, func });
    @panic("assert");
}
export fn getpid() c_int {
    return 1;
}
export fn rand() c_int {
    rng_state = rng_state *% 1103515245 +% 12345;
    return @intCast((rng_state >> 16) & 0x7fff);
}
var rng_state: u32 = 1;
export fn srand(seed: c_uint) void {
    rng_state = seed;
}

// getrandom(2) semantics: GRND_RANDOM (2) asks for the secure pool and gets
// EAGAIN until it is seeded; otherwise the ChaCha stream, which never fails.
export fn getrandom(buf: [*]u8, len: usize, flags: c_uint) isize {
    if (flags & 2 != 0) {
        entropy.fillSecure(buf[0..len]) catch return fail(E.AGAIN);
    } else entropy.fill(buf[0..len]);
    return @intCast(len);
}
export fn getentropy(buf: [*]u8, len: usize) c_int {
    if (len > 256) return fail(E.INVAL);
    entropy.fill(buf[0..len]);
    return 0;
}
export fn arc4random_buf(buf: [*]u8, len: usize) void {
    entropy.fill(buf[0..len]);
}
export fn arc4random() u32 {
    var v: u32 = undefined;
    entropy.fill(std.mem.asBytes(&v));
    return v;
}

export fn realpath(path: [*:0]const u8, resolved: ?[*]u8) ?[*:0]u8 {
    var buf: [1024]u8 = undefined;
    const p = vfs.normalize(std.mem.span(path), &buf) orelse return null;
    if (vfs.lookup(p) == null) {
        errno_val = E.NOENT;
        return null;
    }
    const out: [*]u8 = resolved orelse (heap.alloc(4096) orelse return null);
    @memcpy(out[0..p.len], p);
    out[p.len] = 0;
    return @ptrCast(out);
}
export fn getcwd(buf: ?[*]u8, size: usize) ?[*:0]u8 {
    const out = buf orelse (heap.alloc(@max(size, 2)) orelse return null);
    if (size < 2 and buf != null) return null;
    out[0] = '/';
    out[1] = 0;
    return @ptrCast(out);
}

// ---- math (what Zig's compiler_rt does not already export) ----------------------

// sin and cos on the x87's own fsin/fcos. compiler_rt exports them weakly
// as musl's software versions: ~70 x87 operations a call, and under QEMU's
// TCG every x87 operation is a softfloat helper, so Math.sin cost 4.0 us per
// call in JS; fsin is one helper there (QEMU calls the host's sin on the
// double): 1.8 us. On a 387+ it is one instruction; its 66-bit pi leaves an
// absolute error near 2^-66 * |x|, so a result next to a multiple of pi has
// fewer correct digits than musl's (fine for drawing and audio). Past 2^62
// (fsin's limit is 2^63) the long-double sinl/cosl reduce exactly. exp stays
// musl's: f2xm1 under QEMU saved 12% and lost digits near the overflow edge.
extern fn sinl(x: f80) f80;
extern fn cosl(x: f80) f80;
fn x87trig(x: f64, comptime op: []const u8) f64 {
    if (!math.isFinite(x)) return math.nan(f64);
    if (@abs(x) >= 0x1p62) return @floatCast(if (op[1] == 's') sinl(x) else cosl(x));
    var v = x;
    asm volatile ("fldl (%[p])\n" ++ op ++ "\nfstpl (%[p])"
        :
        : [p] "r" (&v),
        : .{ .memory = true, .st0 = true });
    return v;
}
fn sinImpl(x: f64) callconv(.c) f64 {
    return x87trig(x, "fsin");
}
fn cosImpl(x: f64) callconv(.c) f64 {
    return x87trig(x, "fcos");
}
comptime {
    // x87 only on i386. The 64-bit kernels take compiler_rt's sin/cos (the
    // ones exp/log/tan come from on every arch): std.math.sin is @sin, which
    // LLVM lowers to a call to `sin`, so a wrapper here would call itself.
    if (is_i386) {
        @export(&sinImpl, .{ .name = "sin" });
        @export(&cosImpl, .{ .name = "cos" });
    }
}

export fn pow(x: f64, y: f64) f64 {
    return math.pow(f64, x, y);
}
export fn powf(x: f32, y: f32) f32 {
    return math.pow(f32, x, y);
}
export fn atan(x: f64) f64 {
    return math.atan(x);
}
export fn atan2(y: f64, x: f64) f64 {
    return math.atan2(y, x);
}
export fn atan2f(y: f32, x: f32) f32 {
    return math.atan2(y, x);
}
export fn asin(x: f64) f64 {
    return math.asin(x);
}
export fn acos(x: f64) f64 {
    return math.acos(x);
}
export fn sinh(x: f64) f64 {
    return math.sinh(x);
}
export fn cosh(x: f64) f64 {
    return math.cosh(x);
}
export fn tanh(x: f64) f64 {
    return math.tanh(x);
}
export fn asinh(x: f64) f64 {
    return math.asinh(x);
}
export fn acosh(x: f64) f64 {
    return math.acosh(x);
}
export fn atanh(x: f64) f64 {
    return math.atanh(x);
}
export fn cbrt(x: f64) f64 {
    return math.cbrt(x);
}
export fn expm1(x: f64) f64 {
    return math.expm1(x);
}
export fn log1p(x: f64) f64 {
    return math.log1p(x);
}
// hypot on the x87 registers: the FPU rounds to 53 bits (arch.zig FPU_CW)
// but keeps its 15-bit exponent, so x*x + y*y cannot overflow or underflow
// and it is one fsqrt. std's math.hypot scales in f64 and calls a software
// fma (compiler_rt): 9.5 -> 1.3 us per Math.hypot in QEMU. Measured against
// the Mac's libm: 97% bit-exact, the rest one ulp (std's: 83%, 37 cases
// off by 2+), which Math.hypot allows.
export fn hypot(x: f64, y: f64) f64 {
    if (math.isInf(x) or math.isInf(y)) return math.inf(f64);
    if (comptime !is_i386) return math.hypot(x, y);
    const a: f80 = x;
    const b: f80 = y;
    return @floatCast(@sqrt(a * a + b * b));
}

// fmin/fmax: compiler_rt's are generic code over the float bits. NaN is
// tested on the bits first: DOSBox-X's x87 takes an unordered compare as
// "greater" (see -Dx87_nan_safe).
export fn fmin(x: f64, y: f64) f64 {
    if (math.isNan(x)) return y;
    if (math.isNan(y)) return x;
    return if (y < x) y else x;
}
export fn fmax(x: f64, y: f64) f64 {
    if (math.isNan(x)) return y;
    if (math.isNan(y)) return x;
    return if (y > x) y else x;
}
export fn frexp(x: f64, e: *c_int) f64 {
    const r = math.frexp(x);
    e.* = r.exponent;
    return r.significand;
}
export fn ldexp(x: f64, e: c_int) f64 {
    return math.ldexp(x, e);
}
export fn scalbn(x: f64, e: c_int) f64 {
    return math.ldexp(x, e);
}
export fn modf(x: f64, ip: *f64) f64 {
    const r = math.modf(x);
    ip.* = r.ipart;
    return r.fpart;
}
fn roundEven(x: f64) f64 {
    // rint in the default rounding mode (to nearest, ties to even)
    const r = @round(x);
    if (@abs(x - @trunc(x)) == 0.5) return 2.0 * @round(x / 2.0);
    return r;
}
export fn rint(x: f64) f64 {
    return roundEven(x);
}
export fn nearbyint(x: f64) f64 {
    return roundEven(x);
}
export fn lrint(x: f64) c_long {
    return @intFromFloat(roundEven(x));
}
export fn lrintf(x: f32) c_long {
    return @intFromFloat(roundEven(x));
}
export fn llrint(x: f64) c_longlong {
    return @intFromFloat(roundEven(x));
}
export fn lround(x: f64) c_long {
    return @intFromFloat(@round(x));
}
export fn lroundf(x: f32) c_long {
    return @intFromFloat(@round(x));
}
export fn llround(x: f64) c_longlong {
    return @intFromFloat(@round(x));
}
export fn copysign(x: f64, y: f64) f64 {
    return math.copysign(x, y);
}
export fn hypotf(x: f32, y: f32) f32 {
    return math.hypot(x, y);
}

// ---- time ------------------------------------------------------------------------

/// musl time64 layouts: i386 packs them to 4-byte alignment; on the 64-bit
/// targets they are plain {i64, long}.
pub const Timespec = if (is_i386) extern struct { sec: i64 align(4), nsec: i32, _pad: i32 = 0 } else extern struct { sec: i64, nsec: i64, _pad: u0 = 0 };
const Timeval = if (is_i386) extern struct { sec: i64 align(4), usec: i64 align(4) } else extern struct { sec: i64, usec: i64 };
comptime {
    time64Export(&__clock_gettime64, "clock_gettime");
    time64Export(&__gettimeofday_time64, "gettimeofday");
    time64Export(&__time64, "time");
    time64Export(&__localtime64_r, "localtime_r");
    time64Export(&__gmtime64_r, "gmtime_r");
    time64Export(&__localtime64, "localtime");
    time64Export(&__gmtime64, "gmtime");
    time64Export(&__mktime64, "mktime");
    time64Export(&__nanosleep_time64, "nanosleep");
    time64Export(&__stat_time64, "stat");
    time64Export(&__lstat_time64, "lstat");
    time64Export(&__fstat_time64, "fstat");
    time64Export(&__utimes_time64, "utimes");
}
const Tm = extern struct {
    sec: c_int,
    min: c_int,
    hour: c_int,
    mday: c_int,
    mon: c_int,
    year: c_int,
    wday: c_int,
    yday: c_int,
    isdst: c_int,
    gmtoff: c_long,
    zone: ?[*:0]const u8,
};

pub var epoch_at_boot: i64 = 0;
/// Local time offset from UTC in seconds (the RTC keeps UTC under QEMU).
pub var tz_offset: i64 = 0;

fn nowMs() u64 {
    return arch.millis();
}
pub fn realtimeMs() i64 {
    return epoch_at_boot * 1000 + @as(i64, @intCast(nowMs()));
}

export fn __clock_gettime64(clk: c_int, ts: *Timespec) c_int {
    const ms: i64 = if (clk == 0) realtimeMs() else @intCast(nowMs());
    ts.* = .{ .sec = @divFloor(ms, 1000), .nsec = @intCast(@mod(ms, 1000) * 1_000_000) };
    return 0;
}
export fn __gettimeofday_time64(tv: ?*Timeval, _: ?*anyopaque) c_int {
    const ms = realtimeMs();
    if (tv) |t| t.* = .{ .sec = @divFloor(ms, 1000), .usec = @mod(ms, 1000) * 1000 };
    return 0;
}
/// utimes (engine/fs.c's conform mode): the ramfs keeps the mtime only.
export fn __utimes_time64(path: [*:0]const u8, tv: ?*const [2]Timeval) c_int {
    const n = vfs.lookup(std.mem.span(path)) orelse return fail(E.NOENT);
    n.mtime = if (tv) |t| t[1].sec else @divFloor(realtimeMs(), 1000);
    return 0;
}
export fn __time64(t: ?*i64) i64 {
    const s = @divFloor(realtimeMs(), 1000);
    if (t) |p| p.* = s;
    return s;
}

fn civil(days0: i64) struct { y: i64, m: u32, d: u32 } {
    const z = days0 + 719468;
    const era = @divFloor(z, 146097);
    const doe = z - era * 146097;
    const yoe = @divFloor(doe - @divFloor(doe, 1460) + @divFloor(doe, 36524) - @divFloor(doe, 146096), 365);
    const y = yoe + era * 400;
    const doy = doe - (365 * yoe + @divFloor(yoe, 4) - @divFloor(yoe, 100));
    const mp = @divFloor(5 * doy + 2, 153);
    const d: u32 = @intCast(doy - @divFloor(153 * mp + 2, 5) + 1);
    const m: u32 = @intCast(if (mp < 10) mp + 3 else mp - 9);
    return .{ .y = if (m <= 2) y + 1 else y, .m = m, .d = d };
}
fn fillTm(t: i64, off: i64, tm: *Tm) void {
    const s = t + off;
    const days = @divFloor(s, 86400);
    const sod = @mod(s, 86400);
    const c = civil(days);
    tm.* = .{
        .sec = @intCast(@mod(sod, 60)),
        .min = @intCast(@mod(@divFloor(sod, 60), 60)),
        .hour = @intCast(@divFloor(sod, 3600)),
        .mday = @intCast(c.d),
        .mon = @intCast(c.m - 1),
        .year = @intCast(c.y - 1900),
        .wday = @intCast(@mod(days + 4, 7)),
        .yday = 0,
        .isdst = 0,
        .gmtoff = @intCast(off),
        .zone = if (off == 0) "UTC" else "LCL",
    };
    // day of year
    const jan1 = blk: {
        const y = c.y - 1;
        break :blk y * 365 + @divFloor(y, 4) - @divFloor(y, 100) + @divFloor(y, 400) - 719162;
    };
    tm.yday = @intCast(days - jan1);
}
export fn __localtime64_r(t: *const i64, tm: *Tm) *Tm {
    fillTm(t.*, tz_offset, tm);
    return tm;
}
export fn __gmtime64_r(t: *const i64, tm: *Tm) *Tm {
    fillTm(t.*, 0, tm);
    return tm;
}
var tm_static: Tm = undefined;
export fn __localtime64(t: *const i64) *Tm {
    return __localtime64_r(t, &tm_static);
}
export fn __gmtime64(t: *const i64) *Tm {
    return __gmtime64_r(t, &tm_static);
}
export fn __mktime64(tm: *Tm) i64 {
    var y: i64 = @as(i64, tm.year) + 1900;
    var m: i64 = tm.mon;
    y += @divFloor(m, 12);
    m = @mod(m, 12);
    const yy = if (m < 2) y - 1 else y;
    const era = @divFloor(yy, 400);
    const yoe = yy - era * 400;
    const mp = if (m >= 2) m - 2 else m + 10;
    const doy = @divFloor(153 * mp + 2, 5) + @as(i64, tm.mday) - 1;
    const doe = yoe * 365 + @divFloor(yoe, 4) - @divFloor(yoe, 100) + doy;
    const days = era * 146097 + doe - 719468;
    return days * 86400 + @as(i64, tm.hour) * 3600 + @as(i64, tm.min) * 60 + tm.sec - tz_offset;
}

fn sleepMs(ms: u64) void {
    if (@import("threads.zig").fiberSleep(ms)) return;
    const until = nowMs() + ms;
    while (nowMs() < until) arch.stiHlt();
}
export fn __nanosleep_time64(req: *const Timespec, rem: ?*Timespec) c_int {
    const ms: u64 = @intCast(@max(0, req.sec * 1000 + @divFloor(req.nsec, 1_000_000)));
    sleepMs(ms);
    if (rem) |r| r.* = .{ .sec = 0, .nsec = 0 };
    return 0;
}
export fn usleep(us: c_uint) c_int {
    sleepMs(us / 1000);
    return 0;
}

// ---- files: fds over the ramfs ------------------------------------------------------

const O_ACCMODE: c_int = 3;
const O_WRONLY: c_int = 1;
const O_RDWR: c_int = 2;
const O_CREAT: c_int = 0o100;
const O_EXCL: c_int = 0o200;
const O_TRUNC: c_int = 0o1000;
const O_APPEND: c_int = 0o2000;
const O_DIRECTORY: c_int = 0o200000;

const Fd = struct { node: ?*vfs.Node = null, pos: usize = 0, flags: c_int = 0, used: bool = false, dev: ?*const Device = null };
var fds: [64]Fd = @splat(.{});

pub var opendir_count: u32 = 0;
pub var stat_count: u32 = 0;

/// A character device behind an fd (the terminal master of
/// claude_term.zig). read returns bytes, 0 at EOF, or -1 for "nothing yet"
/// (EAGAIN: the engine reads its terminals non-blocking). close is called
/// once, when the fd is closed.
pub const Device = struct {
    ctx: *anyopaque,
    read: *const fn (ctx: *anyopaque, buf: []u8) isize,
    write: *const fn (ctx: *anyopaque, buf: []const u8) isize,
    close: *const fn (ctx: *anyopaque) void,
};

pub fn openDevice(d: *const Device) c_int {
    for (&fds, 0..) |*f, i| {
        if (i < 3 or f.used) continue;
        f.* = .{ .dev = d, .used = true };
        return @intCast(i);
    }
    return fail(E.MFILE);
}

fn openNode(path: [*:0]const u8, flags: c_int) c_int {
    const p = std.mem.span(path);
    arch.mark("open {s}", .{if (p.len > 44) p[p.len - 44 ..] else p});
    var node = vfs.lookup(p);
    if (node) |n| {
        if (flags & O_CREAT != 0 and flags & O_EXCL != 0) return fail(E.EXIST);
        if (n.dir and flags & O_ACCMODE != 0) return fail(E.ISDIR);
        if (flags & O_DIRECTORY != 0 and !n.dir) return fail(E.NOTDIR);
        if (flags & O_TRUNC != 0 and !n.dir) vfs.truncate(n, 0) catch return fail(E.NOMEM);
    } else {
        if (flags & O_CREAT == 0) return fail(E.NOENT);
        node = vfs.create(p) catch return fail(E.NOENT);
    }
    for (&fds, 0..) |*f, i| {
        if (i < 3 or f.used) continue;
        f.* = .{ .node = node, .pos = 0, .flags = flags, .used = true };
        return @intCast(i);
    }
    return fail(E.MFILE);
}
fn open(path: [*:0]const u8, flags: c_int, ...) callconv(.c) c_int {
    return openNode(path, flags);
}
export fn close(fd: c_int) c_int {
    if (fd < 3) return 0;
    if (fd >= fds.len or !fds[@intCast(fd)].used) return fail(E.BADF);
    fds[@intCast(fd)].used = false;
    // a device closes with its last fd (dup shares it)
    if (fds[@intCast(fd)].dev) |d| {
        for (fds) |o| if (o.used and o.dev == d) return 0;
        d.close(d.ctx);
    }
    return 0;
}
fn fdGet(fd: c_int) ?*Fd {
    if (fd < 0 or fd >= fds.len) return null;
    const f = &fds[@intCast(fd)];
    return if (f.used) f else null;
}
export fn read(fd: c_int, buf: [*]u8, n: usize) isize {
    if (fd == 0) return 0;
    const f = fdGet(fd) orelse return fail(E.BADF);
    if (f.dev) |d| {
        const r = d.read(d.ctx, buf[0..n]);
        return if (r < 0) fail(E.AGAIN) else r;
    }
    const node = f.node.?;
    if (node.dir) return fail(E.ISDIR);
    const b = node.bytes();
    if (f.pos >= b.len) return 0;
    const k = @min(n, b.len - f.pos);
    @memcpy(buf[0..k], b[f.pos .. f.pos + k]);
    f.pos += k;
    return @intCast(k);
}
export fn write(fd: c_int, buf: [*]const u8, n: usize) isize {
    if (fd == 1 or fd == 2) {
        serial.write(buf[0..n]);
        return @intCast(n);
    }
    const f = fdGet(fd) orelse return fail(E.BADF);
    if (f.dev) |d| return d.write(d.ctx, buf[0..n]);
    const node = f.node.?;
    if (f.flags & O_APPEND != 0) f.pos = node.bytes().len;
    vfs.writeAt(node, f.pos, buf[0..n]) catch return fail(E.NOSPC);
    f.pos += n;
    return @intCast(n);
}
export fn lseek(fd: c_int, off: i64, whence: c_int) i64 {
    const f = fdGet(fd) orelse return fail(E.BADF);
    if (f.dev != null) return fail(E.SPIPE);
    const size: i64 = @intCast(f.node.?.bytes().len);
    const base: i64 = switch (whence) {
        0 => 0,
        1 => @intCast(f.pos),
        2 => size,
        else => return fail(E.INVAL),
    };
    const np = base + off;
    if (np < 0) return fail(E.INVAL);
    f.pos = @intCast(np);
    return np;
}
export fn fsync(_: c_int) c_int {
    return 0;
}
const F_DUPFD = 0;
const F_DUPFD_CLOEXEC = 1030;
fn fcntl(fd: c_int, cmd: c_int, ...) callconv(.c) c_int {
    if (cmd == F_DUPFD or cmd == F_DUPFD_CLOEXEC) {
        var ap = @cVaStart();
        const min = @cVaArg(&ap, c_int);
        @cVaEnd(&ap);
        return dupFd(fd, min);
    }
    return if (fdGet(fd) != null or (fd >= 0 and fd < 3)) 0 else fail(E.BADF);
}
/// F_DUPFD: a second fd on the same file or device. There is no shared
/// open-file description, so a dup of a writable file appends: the dups the
/// node shim makes for a child's stdout and stderr (toStdioFd) then
/// interleave like one fd instead of overwriting each other. The stdio fds
/// 0-2 have no slot and never close, so they dup to themselves.
fn dupFd(fd: c_int, min: c_int) c_int {
    if (fd >= 0 and fd < 3) return fd;
    const f = fdGet(fd) orelse return fail(E.BADF);
    for (&fds, 0..) |*g, i| {
        if (i < 3 or i < min or g.used) continue;
        g.* = f.*;
        if (g.dev == null and g.flags & O_ACCMODE != 0) g.flags |= O_APPEND;
        return @intCast(i);
    }
    return fail(E.MFILE);
}
export fn dup(fd: c_int) c_int {
    return dupFd(fd, 3);
}
export fn ftruncate(fd: c_int, len: i64) c_int {
    const f = fdGet(fd) orelse return fail(E.BADF);
    if (f.dev != null) return fail(E.INVAL);
    vfs.truncate(f.node.?, @intCast(len)) catch return fail(E.NOMEM);
    return 0;
}
export fn mkdir(path: [*:0]const u8, _: c_uint) c_int {
    if (vfs.lookup(std.mem.span(path)) != null) return fail(E.EXIST);
    _ = vfs.mkdirP(std.mem.span(path)) catch return fail(E.NOENT);
    return 0;
}
export fn unlink(path: [*:0]const u8) c_int {
    return if (vfs.unlink(std.mem.span(path))) 0 else fail(E.NOENT);
}
export fn rmdir(path: [*:0]const u8) c_int {
    return unlink(path);
}
export fn remove(path: [*:0]const u8) c_int {
    return unlink(path);
}
export fn rename(from: [*:0]const u8, to: [*:0]const u8) c_int {
    vfs.rename(std.mem.span(from), std.mem.span(to)) catch return fail(E.NOENT);
    return 0;
}
export fn access(path: [*:0]const u8, _: c_int) c_int {
    return if (vfs.lookup(std.mem.span(path)) != null) 0 else fail(E.NOENT);
}
export fn chmod(_: [*:0]const u8, _: c_uint) c_int {
    return 0;
}
export fn umask(_: c_uint) c_uint {
    return 0o022;
}
export fn isatty(_: c_int) c_int {
    return 0;
}

/// musl struct stat: i386 (time64), then x86_64 and aarch64.
const Stat = if (builtin.cpu.arch == .x86_64) extern struct {
    dev: u64 = 0,
    ino: u64 = 0,
    nlink: u64 = 1,
    mode: u32 = 0,
    uid: u32 = 0,
    gid: u32 = 0,
    _pad0: u32 = 0,
    rdev: u64 = 0,
    size: i64 = 0,
    blksize: i64 = 4096,
    blocks: i64 = 0,
    atim: Timespec = .{ .sec = 0, .nsec = 0 },
    mtim: Timespec = .{ .sec = 0, .nsec = 0 },
    ctim: Timespec = .{ .sec = 0, .nsec = 0 },
    _unused: [3]i64 = .{ 0, 0, 0 },
} else if (builtin.cpu.arch == .aarch64) extern struct {
    dev: u64 = 0,
    ino: u64 = 0,
    mode: u32 = 0,
    nlink: u32 = 1,
    uid: u32 = 0,
    gid: u32 = 0,
    rdev: u64 = 0,
    _pad: u64 = 0,
    size: i64 = 0,
    blksize: i32 = 4096,
    _pad2: i32 = 0,
    blocks: i64 = 0,
    atim: Timespec = .{ .sec = 0, .nsec = 0 },
    mtim: Timespec = .{ .sec = 0, .nsec = 0 },
    ctim: Timespec = .{ .sec = 0, .nsec = 0 },
    _unused: [2]u32 = .{ 0, 0 },
} else extern struct {
    dev: u64 align(4) = 0,
    _dev_pad: c_int = 0,
    _ino_trunc: c_long = 0,
    mode: c_uint = 0,
    nlink: c_uint = 1,
    uid: c_uint = 0,
    gid: c_uint = 0,
    rdev: u64 align(4) = 0,
    _rdev_pad: c_int = 0,
    size: i64 align(4) = 0,
    blksize: c_long = 4096,
    blocks: i64 align(4) = 0,
    _atim32: [2]c_long = .{ 0, 0 },
    _mtim32: [2]c_long = .{ 0, 0 },
    _ctim32: [2]c_long = .{ 0, 0 },
    ino: u64 align(4) = 0,
    atim: Timespec = .{ .sec = 0, .nsec = 0 },
    mtim: Timespec = .{ .sec = 0, .nsec = 0 },
    ctim: Timespec = .{ .sec = 0, .nsec = 0 },
};
comptime {
    switch (builtin.cpu.arch) {
        .x86 => {
            std.debug.assert(@sizeOf(Stat) == 144);
            std.debug.assert(@offsetOf(Stat, "size") == 44);
            std.debug.assert(@offsetOf(Stat, "mtim") == 112);
        },
        .x86_64 => {
            std.debug.assert(@sizeOf(Stat) == 144);
            std.debug.assert(@offsetOf(Stat, "size") == 48);
            std.debug.assert(@offsetOf(Stat, "mtim") == 88);
        },
        else => {
            std.debug.assert(@sizeOf(Stat) == 128);
            std.debug.assert(@offsetOf(Stat, "size") == 48);
            std.debug.assert(@offsetOf(Stat, "mtim") == 88);
        },
    }
}
fn fillStat(n: *vfs.Node, st: *Stat) void {
    const t = Timespec{ .sec = n.mtime, .nsec = 0 };
    if (comptime !is_i386) {
        st.* = .{
            .mode = if (n.dir) 0o040755 else 0o100644,
            .size = @intCast(n.bytes().len),
            .blocks = @intCast((n.bytes().len + 511) / 512),
            .ino = @intFromPtr(n),
            .atim = t,
            .mtim = t,
            .ctim = t,
        };
        return;
    }
    st.* = .{
        .mode = if (n.dir) 0o040755 else 0o100644,
        .size = @intCast(n.bytes().len),
        .blocks = @intCast((n.bytes().len + 511) / 512),
        .ino = @intFromPtr(n),
        ._ino_trunc = @bitCast(@as(u32, @truncate(@intFromPtr(n)))),
        .atim = t,
        .mtim = t,
        .ctim = t,
        ._atim32 = .{ @truncate(n.mtime), 0 },
        ._mtim32 = .{ @truncate(n.mtime), 0 },
        ._ctim32 = .{ @truncate(n.mtime), 0 },
    };
}
export fn __stat_time64(path: [*:0]const u8, st: *Stat) c_int {
    stat_count += 1;
    const n = vfs.lookup(std.mem.span(path)) orelse return fail(E.NOENT);
    fillStat(n, st);
    return 0;
}
export fn __lstat_time64(path: [*:0]const u8, st: *Stat) c_int {
    return __stat_time64(path, st);
}
export fn __fstat_time64(fd: c_int, st: *Stat) c_int {
    const f = fdGet(fd) orelse return fail(E.BADF);
    if (f.dev != null) {
        st.* = .{ .mode = 0o020620 }; // a character device
        return 0;
    }
    fillStat(f.node.?, st);
    return 0;
}

// ---- dirent ---------------------------------------------------------------------------

const Dirent = extern struct {
    ino: u64 align(if (is_i386) 4 else 8),
    off: i64 align(if (is_i386) 4 else 8),
    reclen: u16,
    typ: u8,
    name: [256]u8,
};
const Dir = struct { node: *vfs.Node, idx: usize, ent: Dirent };

export fn opendir(path: [*:0]const u8) ?*Dir {
    opendir_count += 1;
    const n = vfs.lookup(std.mem.span(path)) orelse {
        errno_val = E.NOENT;
        return null;
    };
    if (!n.dir) {
        errno_val = E.NOTDIR;
        return null;
    }
    const d = heap.allocator.create(Dir) catch return null;
    d.* = .{ .node = n, .idx = 0, .ent = undefined };
    return d;
}
export fn readdir(d: *Dir) ?*Dirent {
    const kids = d.node.children.items;
    if (d.idx >= kids.len) return null;
    const k = kids[d.idx];
    d.idx += 1;
    const len = @min(k.name.len, 255);
    d.ent = .{ .ino = @intFromPtr(k), .off = @intCast(d.idx), .reclen = @sizeOf(Dirent), .typ = if (k.dir) 4 else 8, .name = undefined };
    @memcpy(d.ent.name[0..len], k.name[0..len]);
    d.ent.name[len] = 0;
    return &d.ent;
}
export fn closedir(d: *Dir) c_int {
    heap.allocator.destroy(d);
    return 0;
}
export fn rewinddir(d: *Dir) void {
    d.idx = 0;
}

// ---- stdio ---------------------------------------------------------------------------------

pub const FILE = extern struct {
    fd: c_int,
    eof: c_int = 0,
    err: c_int = 0,
    unget: c_int = -1,
};
var stdin_file = FILE{ .fd = 0 };
var stdout_file = FILE{ .fd = 1 };
var stderr_file = FILE{ .fd = 2 };
export var stdin: *FILE = &stdin_file;
export var stdout: *FILE = &stdout_file;
export var stderr: *FILE = &stderr_file;

export fn fopen(path: [*:0]const u8, mode: [*:0]const u8) ?*FILE {
    const m = std.mem.span(mode);
    var flags: c_int = 0;
    const plus = std.mem.indexOfScalar(u8, m, '+') != null;
    switch (m[0]) {
        'r' => flags = if (plus) O_RDWR else 0,
        'w' => flags = (if (plus) O_RDWR else O_WRONLY) | O_CREAT | O_TRUNC,
        'a' => flags = (if (plus) O_RDWR else O_WRONLY) | O_CREAT | O_APPEND,
        else => {
            errno_val = E.INVAL;
            return null;
        },
    }
    const fd = openNode(path, flags);
    if (fd < 0) return null;
    if (fds[@intCast(fd)].node.?.dir) {
        _ = close(fd);
        errno_val = E.ISDIR;
        return null;
    }
    const f = heap.allocator.create(FILE) catch {
        _ = close(fd);
        return null;
    };
    f.* = .{ .fd = fd };
    return f;
}
export fn fdopen(fd: c_int, _: [*:0]const u8) ?*FILE {
    const f = heap.allocator.create(FILE) catch return null;
    f.* = .{ .fd = fd };
    return f;
}
export fn fclose(f: *FILE) c_int {
    const r = close(f.fd);
    if (f != stdout and f != stderr and f != stdin) heap.allocator.destroy(f);
    return r;
}
export fn fileno(f: *FILE) c_int {
    return f.fd;
}
export fn fread(buf: [*]u8, size: usize, n: usize, f: *FILE) usize {
    const total = size * n;
    if (total == 0) return 0;
    var got: usize = 0;
    if (f.unget >= 0) {
        buf[0] = @intCast(f.unget);
        f.unget = -1;
        got = 1;
    }
    const r = read(f.fd, buf + got, total - got);
    if (r < 0) {
        f.err = 1;
        return got / size;
    }
    got += @intCast(r);
    if (got < total) f.eof = 1;
    return got / size;
}
export fn fwrite(buf: [*]const u8, size: usize, n: usize, f: *FILE) usize {
    const total = size * n;
    if (total == 0) return 0;
    const r = write(f.fd, buf, total);
    if (r < 0) {
        f.err = 1;
        return 0;
    }
    return n;
}
export fn fgetc(f: *FILE) c_int {
    var c: [1]u8 = undefined;
    return if (fread(&c, 1, 1, f) == 1) c[0] else -1;
}
export fn getc(f: *FILE) c_int {
    return fgetc(f);
}
export fn ungetc(c: c_int, f: *FILE) c_int {
    if (c < 0) return -1;
    f.unget = c & 0xff;
    f.eof = 0;
    return c;
}
export fn fgets(buf: [*]u8, n: c_int, f: *FILE) ?[*]u8 {
    if (n <= 0) return null;
    var i: usize = 0;
    const max: usize = @intCast(n - 1);
    while (i < max) {
        const c = fgetc(f);
        if (c < 0) break;
        buf[i] = @intCast(c);
        i += 1;
        if (c == '\n') break;
    }
    if (i == 0) return null;
    buf[i] = 0;
    return buf;
}
export fn fputc(c: c_int, f: *FILE) c_int {
    const b = [1]u8{@truncate(@as(c_uint, @bitCast(c)))};
    return if (fwrite(&b, 1, 1, f) == 1) c & 0xff else -1;
}
export fn putc(c: c_int, f: *FILE) c_int {
    return fputc(c, f);
}
export fn putchar(c: c_int) c_int {
    return fputc(c, stdout);
}
export fn fputs(s: [*:0]const u8, f: *FILE) c_int {
    const n = std.mem.len(s);
    return if (fwrite(s, 1, n, f) == n) 0 else -1;
}
export fn puts(s: [*:0]const u8) c_int {
    _ = fputs(s, stdout);
    return fputc('\n', stdout);
}
export fn fflush(_: ?*FILE) c_int {
    return 0;
}
export fn setvbuf(_: *FILE, _: ?[*]u8, _: c_int, _: usize) c_int {
    return 0;
}
export fn fseeko(f: *FILE, off: i64, whence: c_int) c_int {
    f.unget = -1;
    f.eof = 0;
    return if (lseek(f.fd, off, whence) < 0) -1 else 0;
}
export fn fseek(f: *FILE, off: c_long, whence: c_int) c_int {
    return fseeko(f, off, whence);
}
export fn ftello(f: *FILE) i64 {
    const p = lseek(f.fd, 0, 1);
    return if (f.unget >= 0 and p > 0) p - 1 else p;
}
export fn ftell(f: *FILE) c_long {
    return @intCast(ftello(f));
}
export fn rewind(f: *FILE) void {
    _ = fseeko(f, 0, 0);
    f.err = 0;
}
export fn feof(f: *FILE) c_int {
    return f.eof;
}
export fn ferror(f: *FILE) c_int {
    return f.err;
}
export fn clearerr(f: *FILE) void {
    f.eof = 0;
    f.err = 0;
}
export fn perror(s: ?[*:0]const u8) void {
    serial.print("{s}: {s}\n", .{ if (s) |p| std.mem.span(p) else "", std.mem.span(strerror(errno_val)) });
}

fn fileSink(ctx: ?*anyopaque, bytes: []const u8) void {
    const f: *FILE = @ptrCast(@alignCast(ctx.?));
    _ = fwrite(bytes.ptr, 1, bytes.len, f);
}
fn vfprintf(f: *FILE, format: [*:0]const u8, ap: fmt.VaList) callconv(.c) c_int {
    var a = ap;
    var s = fmt.Sink{ .flush_ctx = f, .flush_fn = fileSink };
    fmt.vformat(&s, format, &a);
    return @intCast(s.count);
}
fn fprintf(f: *FILE, format: [*:0]const u8, ...) callconv(.c) c_int {
    var ap = @cVaStart();
    defer @cVaEnd(&ap);
    return vfprintf(f, format, ap);
}
fn vprintf(format: [*:0]const u8, ap: fmt.VaList) callconv(.c) c_int {
    return vfprintf(stdout, format, ap);
}
fn printf(format: [*:0]const u8, ...) callconv(.c) c_int {
    var ap = @cVaStart();
    defer @cVaEnd(&ap);
    return vfprintf(stdout, format, ap);
}
fn vsnprintf(buf: ?[*]u8, n: usize, format: [*:0]const u8, ap: fmt.VaList) callconv(.c) c_int {
    var a = ap;
    var s = fmt.Sink{ .buf = buf, .cap = if (n > 0) n - 1 else 0 };
    fmt.vformat(&s, format, &a);
    if (n > 0) buf.?[s.len] = 0;
    return @intCast(s.count);
}
fn snprintf(buf: ?[*]u8, n: usize, format: [*:0]const u8, ...) callconv(.c) c_int {
    var ap = @cVaStart();
    defer @cVaEnd(&ap);
    return vsnprintf(buf, n, format, ap);
}
fn vsprintf(buf: [*]u8, format: [*:0]const u8, ap: fmt.VaList) callconv(.c) c_int {
    return vsnprintf(buf, std.math.maxInt(usize) / 2, format, ap);
}
fn sprintf(buf: [*]u8, format: [*:0]const u8, ...) callconv(.c) c_int {
    var ap = @cVaStart();
    defer @cVaEnd(&ap);
    return vsprintf(buf, format, ap);
}
fn vsscanf(s: [*:0]const u8, format: [*:0]const u8, ap: fmt.VaList) callconv(.c) c_int {
    var a = ap;
    return fmt.vscan(s, format, &a);
}
fn sscanf(s: [*:0]const u8, format: [*:0]const u8, ...) callconv(.c) c_int {
    var ap = @cVaStart();
    defer @cVaEnd(&ap);
    return vsscanf(s, format, ap);
}

// The variadic entry points. i386: these Zig functions (Zig's C varargs).
// The 64-bit targets: src/libc_va.c defines them in C and calls the bm_*
// functions below with a pointer to its va_list (fmt.zig, VaList).
comptime {
    if (arch.is_i386) {
        @export(&open, .{ .name = "open" });
        @export(&fcntl, .{ .name = "fcntl" });
        @export(&vfprintf, .{ .name = "vfprintf" });
        @export(&fprintf, .{ .name = "fprintf" });
        @export(&vprintf, .{ .name = "vprintf" });
        @export(&printf, .{ .name = "printf" });
        @export(&vsnprintf, .{ .name = "vsnprintf" });
        @export(&snprintf, .{ .name = "snprintf" });
        @export(&vsprintf, .{ .name = "vsprintf" });
        @export(&sprintf, .{ .name = "sprintf" });
        @export(&vsscanf, .{ .name = "vsscanf" });
        @export(&sscanf, .{ .name = "sscanf" });
    } else {
        @export(&bm_vfprintf, .{ .name = "bm_vfprintf" });
        @export(&bm_vsnprintf, .{ .name = "bm_vsnprintf" });
        @export(&bm_vsscanf, .{ .name = "bm_vsscanf" });
        @export(&bm_open, .{ .name = "bm_open" });
        @export(&bm_fcntl, .{ .name = "bm_fcntl" });
    }
}
fn bm_vfprintf(f: *FILE, format: [*:0]const u8, ap: *fmt.VaList) callconv(.c) c_int {
    var s = fmt.Sink{ .flush_ctx = f, .flush_fn = fileSink };
    fmt.vformat(&s, format, ap);
    return @intCast(s.count);
}
fn bm_vsnprintf(buf: ?[*]u8, n: usize, format: [*:0]const u8, ap: *fmt.VaList) callconv(.c) c_int {
    var s = fmt.Sink{ .buf = buf, .cap = if (n > 0) n - 1 else 0 };
    fmt.vformat(&s, format, ap);
    if (n > 0) buf.?[s.len] = 0;
    return @intCast(s.count);
}
fn bm_vsscanf(str: [*:0]const u8, format: [*:0]const u8, ap: *fmt.VaList) callconv(.c) c_int {
    return fmt.vscan(str, format, ap);
}
fn bm_open(path: [*:0]const u8, flags: c_int) callconv(.c) c_int {
    return openNode(path, flags);
}
fn bm_fcntl(fd: c_int, cmd: c_int, arg: c_int) callconv(.c) c_int {
    if (cmd == F_DUPFD or cmd == F_DUPFD_CLOEXEC) return dupFd(fd, arg);
    return if (fdGet(fd) != null or (fd >= 0 and fd < 3)) 0 else fail(E.BADF);
}

// ---- poll, pipes, sockets: nothing here ------------------------------------------------

export fn poll(_: ?*anyopaque, _: c_ulong, timeout: c_int) c_int {
    if (timeout > 0) sleepMs(@intCast(timeout));
    return 0;
}
export fn pipe(_: *[2]c_int) c_int {
    return fail(E.NOSYS);
}
export fn socket(_: c_int, _: c_int, _: c_int) c_int {
    return fail(E.AFNOSUPPORT);
}
export fn bind(_: c_int, _: ?*const anyopaque, _: c_uint) c_int {
    return fail(E.NOSYS);
}
export fn listen(_: c_int, _: c_int) c_int {
    return fail(E.NOSYS);
}
export fn accept(_: c_int, _: ?*anyopaque, _: ?*c_uint) c_int {
    return fail(E.NOSYS);
}
export fn recv(_: c_int, _: ?*anyopaque, _: usize, _: c_int) isize {
    return fail(E.NOSYS);
}
export fn send(_: c_int, _: ?*const anyopaque, _: usize, _: c_int) isize {
    return fail(E.NOSYS);
}
export fn setsockopt(_: c_int, _: c_int, _: c_int, _: ?*const anyopaque, _: c_uint) c_int {
    return fail(E.NOSYS);
}
export fn shutdown(_: c_int, _: c_int) c_int {
    return fail(E.NOSYS);
}
export fn getsockopt(_: c_int, _: c_int, _: c_int, _: ?*anyopaque, _: ?*c_uint) c_int {
    return fail(E.NOSYS);
}
export fn htonl(x: u32) u32 {
    return @byteSwap(x);
}
export fn htons(x: u16) u16 {
    return @byteSwap(x);
}
export fn ntohl(x: u32) u32 {
    return @byteSwap(x);
}
export fn inet_ntop(_: c_int, _: ?*const anyopaque, _: ?[*]u8, _: c_uint) ?[*:0]const u8 {
    return null;
}
export fn inet_pton(_: c_int, _: ?[*:0]const u8, _: ?*anyopaque) c_int {
    return 0;
}

// ---- pthread: threads.zig (cooperative fibers) ------------------------------------

comptime {
    _ = @import("threads.zig");
}

// ---- HarfBuzz: not linked (C++). The engine runs its stbtt layout
// (BERRRY_SHAPING=0 above); these keep the shaped path linkable. -------------

export fn hb_blob_create(_: ?*const anyopaque, _: c_uint, _: c_int, _: ?*anyopaque, _: ?*const anyopaque) ?*anyopaque {
    return null;
}
export fn hb_blob_destroy(_: ?*anyopaque) void {}
export fn hb_face_create(_: ?*anyopaque, _: c_uint) ?*anyopaque {
    return null;
}
export fn hb_face_destroy(_: ?*anyopaque) void {}
export fn hb_face_get_upem(_: ?*anyopaque) c_uint {
    return 1000;
}
export fn hb_font_create(_: ?*anyopaque) ?*anyopaque {
    return null;
}
export fn hb_font_destroy(_: ?*anyopaque) void {}
export fn hb_font_set_scale(_: ?*anyopaque, _: c_int, _: c_int) void {}
export fn hb_buffer_create() ?*anyopaque {
    return null;
}
export fn hb_buffer_allocation_successful(_: ?*anyopaque) c_int {
    return 0;
}
export fn hb_buffer_clear_contents(_: ?*anyopaque) void {}
export fn hb_buffer_add_codepoints(_: ?*anyopaque, _: ?*const u32, _: c_int, _: c_uint, _: c_int) void {}
export fn hb_buffer_set_direction(_: ?*anyopaque, _: c_int) void {}
export fn hb_buffer_set_script(_: ?*anyopaque, _: u32) void {}
export fn hb_buffer_set_language(_: ?*anyopaque, _: ?*const anyopaque) void {}
export fn hb_buffer_get_glyph_infos(_: ?*anyopaque, n: ?*c_uint) ?*anyopaque {
    if (n) |p| p.* = 0;
    return null;
}
export fn hb_buffer_get_glyph_positions(_: ?*anyopaque, n: ?*c_uint) ?*anyopaque {
    if (n) |p| p.* = 0;
    return null;
}
export fn hb_language_get_default() ?*const anyopaque {
    return null;
}
export fn hb_shape(_: ?*anyopaque, _: ?*anyopaque, _: ?*const anyopaque, _: c_uint) void {}
export fn hb_unicode_funcs_get_default() ?*anyopaque {
    return null;
}
export fn hb_unicode_general_category(_: ?*anyopaque, _: u32) c_int {
    return 0;
}
export fn hb_unicode_script(_: ?*anyopaque, _: u32) u32 {
    return 0;
}
