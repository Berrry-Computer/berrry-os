//! printf / scanf engines for the libc shims. C varargs arrive as a
//! std.builtin.VaList (a plain pointer on i386). On the 64-bit targets
//! Zig's own C varargs are out (aarch64: disabled for miscompilations in
//! 0.17; x86_64's va_list decays to a pointer, which Zig's by-value VaList
//! does not match), so the variadic entry points are C (src/libc_va.c) and
//! hand us a pointer to their va_list, read back through its bm_va_* helpers.
const std = @import("std");
const builtin = @import("builtin");

const zig_varargs = builtin.cpu.arch == .x86;
pub const VaList = if (zig_varargs) std.builtin.VaList else opaque {};

extern fn bm_va_int(ap: *VaList) c_int;
extern fn bm_va_uint(ap: *VaList) c_uint;
extern fn bm_va_long(ap: *VaList) c_long;
extern fn bm_va_ulong(ap: *VaList) c_ulong;
extern fn bm_va_longlong(ap: *VaList) c_longlong;
extern fn bm_va_ulonglong(ap: *VaList) c_ulonglong;
extern fn bm_va_double(ap: *VaList) f64;
extern fn bm_va_ldouble(ap: *VaList) f64;
extern fn bm_va_ptr(ap: *VaList) ?*anyopaque;

/// The next variadic argument as T (C's va_arg).
inline fn vaArg(ap: *VaList, comptime T: type) T {
    if (comptime zig_varargs) return @cVaArg(ap, T);
    return switch (T) {
        c_int => bm_va_int(ap),
        c_uint => bm_va_uint(ap),
        c_long => bm_va_long(ap),
        c_ulong => bm_va_ulong(ap),
        c_longlong => bm_va_longlong(ap),
        c_ulonglong => bm_va_ulonglong(ap),
        f64 => bm_va_double(ap),
        c_longdouble => bm_va_ldouble(ap),
        else => if (@typeInfo(T) == .optional) @ptrCast(@alignCast(bm_va_ptr(ap))) else @ptrCast(@alignCast(bm_va_ptr(ap).?)),
    };
}

/// Where formatted bytes go: a bounded buffer (snprintf) and/or a callback
/// (fprintf). `count` is what C returns: the full length, even if truncated.
pub const Sink = struct {
    buf: ?[*]u8 = null,
    cap: usize = 0, // bytes available for characters (excluding the NUL)
    len: usize = 0,
    count: usize = 0,
    flush_ctx: ?*anyopaque = null,
    flush_fn: ?*const fn (?*anyopaque, []const u8) void = null,

    fn put(self: *Sink, bytes: []const u8) void {
        self.count += bytes.len;
        if (self.flush_fn) |f| {
            f(self.flush_ctx, bytes);
            return;
        }
        if (self.buf) |b| {
            const room = self.cap - self.len;
            const n = @min(room, bytes.len);
            @memcpy(b[self.len .. self.len + n], bytes[0..n]);
            self.len += n;
        }
    }
    fn pad(self: *Sink, c: u8, n: usize) void {
        var i: usize = 0;
        const chunk: [16]u8 = @splat(c);
        while (i < n) {
            const k = @min(16, n - i);
            self.put(chunk[0..k]);
            i += k;
        }
    }
};

const Spec = struct {
    left: bool = false,
    plus: bool = false,
    space: bool = false,
    alt: bool = false,
    zero: bool = false,
    width: usize = 0,
    prec: ?usize = null,
};

fn emitPadded(s: *Sink, sp: Spec, prefix: []const u8, body: []const u8, numeric: bool) void {
    const total = prefix.len + body.len;
    const padn = if (sp.width > total) sp.width - total else 0;
    if (sp.left) {
        s.put(prefix);
        s.put(body);
        s.pad(' ', padn);
    } else if (sp.zero and numeric) {
        s.put(prefix);
        s.pad('0', padn);
        s.put(body);
    } else {
        s.pad(' ', padn);
        s.put(prefix);
        s.put(body);
    }
}

fn fmtInt(s: *Sink, sp0: Spec, v: u64, neg: bool, base: u8, upper: bool, conv: u8) void {
    var sp = sp0;
    var tmp: [72]u8 = undefined;
    var i: usize = tmp.len;
    var x = v;
    const digits = if (upper) "0123456789ABCDEF" else "0123456789abcdef";
    while (x != 0) {
        i -= 1;
        tmp[i] = digits[@intCast(x % base)];
        x /= base;
    }
    // precision: minimum digits (0 with prec 0 prints nothing)
    const min_digits = sp.prec orelse 1;
    while (tmp.len - i < min_digits) {
        i -= 1;
        tmp[i] = '0';
    }
    if (sp.prec != null) sp.zero = false;
    var prefix_buf: [3]u8 = undefined;
    var pl: usize = 0;
    if (neg) {
        prefix_buf[0] = '-';
        pl = 1;
    } else if (sp.plus and (conv == 'd' or conv == 'i')) {
        prefix_buf[0] = '+';
        pl = 1;
    } else if (sp.space and (conv == 'd' or conv == 'i')) {
        prefix_buf[0] = ' ';
        pl = 1;
    }
    if (sp.alt and v != 0) {
        if (base == 16) {
            prefix_buf[pl] = '0';
            prefix_buf[pl + 1] = if (upper) 'X' else 'x';
            pl += 2;
        } else if (base == 8 and tmp[i] != '0') {
            i -= 1;
            tmp[i] = '0';
        }
    }
    emitPadded(s, sp, prefix_buf[0..pl], tmp[i..], true);
}

/// C-style exponent: "1.5e2" -> "1.5e+02".
fn cExponent(src: []const u8, out: []u8, upper: bool) []const u8 {
    const e = std.mem.indexOfScalar(u8, src, 'e') orelse return src;
    var w: usize = 0;
    @memcpy(out[0..e], src[0..e]);
    w = e;
    out[w] = if (upper) 'E' else 'e';
    w += 1;
    var exp = src[e + 1 ..];
    if (exp.len > 0 and exp[0] == '-') {
        out[w] = '-';
        exp = exp[1..];
    } else {
        out[w] = '+';
    }
    w += 1;
    if (exp.len < 2) {
        out[w] = '0';
        w += 1;
    }
    @memcpy(out[w .. w + exp.len], exp);
    w += exp.len;
    return out[0..w];
}

fn stripZeros(b: []const u8) []const u8 {
    const e = std.mem.indexOfAny(u8, b, "eE") orelse b.len;
    const dot = std.mem.indexOfScalar(u8, b[0..e], '.') orelse return b;
    var end = e;
    while (end > dot + 1 and b[end - 1] == '0') end -= 1;
    if (end == dot + 1) end = dot;
    if (end == e) return b;
    // shift the exponent left over the stripped zeros (in a static scratch)
    const S = struct {
        var buf: [400]u8 = undefined;
    };
    @memcpy(S.buf[0..end], b[0..end]);
    @memcpy(S.buf[end .. end + (b.len - e)], b[e..]);
    return S.buf[0 .. end + b.len - e];
}

fn fmtFloat(s: *Sink, sp0: Spec, v: f64, conv: u8) void {
    var sp = sp0;
    const upper = conv == 'F' or conv == 'E' or conv == 'G';
    var prefix: []const u8 = "";
    var x = v;
    if (std.math.signbit(x)) {
        prefix = "-";
        x = -x;
    } else if (sp.plus) {
        prefix = "+";
    } else if (sp.space) {
        prefix = " ";
    }
    if (std.math.isNan(x) or std.math.isInf(x)) {
        sp.zero = false;
        const t = if (std.math.isNan(x)) (if (upper) "NAN" else "nan") else (if (upper) "INF" else "inf");
        emitPadded(s, sp, prefix, t, false);
        return;
    }
    var buf: [400]u8 = undefined;
    var out: [420]u8 = undefined;
    var p = sp.prec orelse 6;
    if (p > 60) p = 60;
    var body: []const u8 = undefined;
    switch (conv) {
        'f', 'F' => {
            body = std.fmt.float.render(&buf, x, .{ .mode = .decimal, .precision = p }) catch "?";
            if (sp.alt and p == 0) {
                @memcpy(out[0..body.len], body);
                out[body.len] = '.';
                body = out[0 .. body.len + 1];
            }
        },
        'e', 'E' => {
            const raw = std.fmt.float.render(&buf, x, .{ .mode = .scientific, .precision = p }) catch "?";
            body = cExponent(raw, &out, upper);
        },
        'g', 'G' => {
            if (p == 0) p = 1;
            var exp: i32 = 0;
            if (x != 0) {
                const sci = std.fmt.float.render(&buf, x, .{ .mode = .scientific, .precision = p - 1 }) catch "0e0";
                const ei = std.mem.indexOfScalar(u8, sci, 'e') orelse sci.len;
                exp = std.fmt.parseInt(i32, sci[ei + 1 ..], 10) catch 0;
            }
            if (exp < -4 or exp >= @as(i32, @intCast(p))) {
                const raw = std.fmt.float.render(&buf, x, .{ .mode = .scientific, .precision = p - 1 }) catch "?";
                body = cExponent(raw, &out, upper);
            } else {
                const fp: usize = @intCast(@as(i32, @intCast(p)) - 1 - exp);
                body = std.fmt.float.render(&buf, x, .{ .mode = .decimal, .precision = fp }) catch "?";
            }
            if (!sp.alt) body = stripZeros(body);
        },
        else => { // 'a': rare; print as %g
            body = std.fmt.float.render(&buf, x, .{ .mode = .scientific }) catch "?";
        },
    }
    emitPadded(s, sp, prefix, body, true);
}

pub fn vformat(s: *Sink, fmt: [*:0]const u8, ap: *VaList) void {
    var i: usize = 0;
    while (fmt[i] != 0) {
        if (fmt[i] != '%') {
            const start = i;
            while (fmt[i] != 0 and fmt[i] != '%') i += 1;
            s.put(fmt[start..i]);
            continue;
        }
        i += 1;
        if (fmt[i] == '%') {
            s.put("%");
            i += 1;
            continue;
        }
        var sp = Spec{};
        // flags
        while (true) : (i += 1) {
            switch (fmt[i]) {
                '-' => sp.left = true,
                '+' => sp.plus = true,
                ' ' => sp.space = true,
                '#' => sp.alt = true,
                '0' => sp.zero = true,
                else => break,
            }
        }
        // width
        if (fmt[i] == '*') {
            const w = vaArg(ap, c_int);
            if (w < 0) {
                sp.left = true;
                sp.width = @intCast(-w);
            } else sp.width = @intCast(w);
            i += 1;
        } else {
            while (fmt[i] >= '0' and fmt[i] <= '9') : (i += 1) sp.width = sp.width * 10 + (fmt[i] - '0');
        }
        // precision
        if (fmt[i] == '.') {
            i += 1;
            if (fmt[i] == '*') {
                const pv = vaArg(ap, c_int);
                sp.prec = if (pv < 0) null else @intCast(pv);
                i += 1;
            } else {
                var pv: usize = 0;
                while (fmt[i] >= '0' and fmt[i] <= '9') : (i += 1) pv = pv * 10 + (fmt[i] - '0');
                sp.prec = pv;
            }
        }
        // length
        var len: u8 = 0; // 0 int, 'H' char, 'h' short, 'l' long, 'q' long long, 'z' size_t, 'L' long double
        while (true) : (i += 1) {
            switch (fmt[i]) {
                'h' => len = if (len == 'h') 'H' else 'h',
                'l' => len = if (len == 'l') 'q' else 'l',
                'q', 'j' => len = 'q',
                'z', 't' => len = 'z',
                'L' => len = 'L',
                else => break,
            }
        }
        const conv = fmt[i];
        if (conv == 0) break;
        i += 1;
        switch (conv) {
            'd', 'i' => {
                const v: i64 = switch (len) {
                    'q' => vaArg(ap, c_longlong),
                    'H' => @as(i8, @truncate(vaArg(ap, c_int))),
                    'h' => @as(i16, @truncate(vaArg(ap, c_int))),
                    'l', 'z' => vaArg(ap, c_long),
                    else => vaArg(ap, c_int),
                };
                fmtInt(s, sp, if (v < 0) @as(u64, @bitCast(-%v)) else @intCast(v), v < 0, 10, false, conv);
            },
            'u', 'x', 'X', 'o' => {
                const v: u64 = switch (len) {
                    'q' => vaArg(ap, c_ulonglong),
                    'H' => @as(u8, @truncate(vaArg(ap, c_uint))),
                    'h' => @as(u16, @truncate(vaArg(ap, c_uint))),
                    'l', 'z' => vaArg(ap, c_ulong),
                    else => vaArg(ap, c_uint),
                };
                const base: u8 = switch (conv) {
                    'x', 'X' => 16,
                    'o' => 8,
                    else => 10,
                };
                fmtInt(s, sp, v, false, base, conv == 'X', conv);
            },
            'p' => {
                const v = @intFromPtr(vaArg(ap, ?*anyopaque));
                var sp2 = sp;
                sp2.alt = true;
                fmtInt(s, sp2, v, false, 16, false, 'x');
            },
            'c' => {
                const ch: u8 = @truncate(@as(c_uint, @bitCast(vaArg(ap, c_int))));
                sp.zero = false;
                emitPadded(s, sp, "", &[_]u8{ch}, false);
            },
            's' => {
                const p = vaArg(ap, ?[*:0]const u8);
                var str: []const u8 = "(null)";
                if (p) |ptr| {
                    if (sp.prec) |pr| {
                        var n: usize = 0;
                        while (n < pr and ptr[n] != 0) n += 1;
                        str = ptr[0..n];
                    } else str = std.mem.span(ptr);
                }
                sp.zero = false;
                emitPadded(s, sp, "", str, false);
            },
            'f', 'F', 'e', 'E', 'g', 'G', 'a', 'A' => {
                const v: f64 = if (len == 'L') @floatCast(vaArg(ap, c_longdouble)) else vaArg(ap, f64);
                fmtFloat(s, sp, v, conv);
            },
            'n' => {
                const p = vaArg(ap, *c_int);
                p.* = @intCast(s.count);
            },
            else => {
                s.put("%");
                s.put(&[_]u8{conv});
            },
        }
    }
}

// ---- scanf (the subset the engine uses: %d %u %x %c %s %f, widths, literals) --

fn isSpace(c: u8) bool {
    return c == ' ' or c == '\t' or c == '\n' or c == '\r' or c == 0x0b or c == 0x0c;
}

pub fn vscan(input: [*:0]const u8, fmt: [*:0]const u8, ap: *VaList) c_int {
    var in: usize = 0;
    var i: usize = 0;
    var assigned: c_int = 0;
    while (fmt[i] != 0) {
        const f = fmt[i];
        if (isSpace(f)) {
            while (isSpace(input[in])) in += 1;
            i += 1;
            continue;
        }
        if (f != '%') {
            if (input[in] != f) return if (input[in] == 0 and assigned == 0) -1 else assigned;
            in += 1;
            i += 1;
            continue;
        }
        i += 1;
        if (fmt[i] == '%') {
            if (input[in] != '%') return assigned;
            in += 1;
            i += 1;
            continue;
        }
        var suppress = false;
        if (fmt[i] == '*') {
            suppress = true;
            i += 1;
        }
        var width: usize = 0;
        while (fmt[i] >= '0' and fmt[i] <= '9') : (i += 1) width = width * 10 + (fmt[i] - '0');
        var len: u8 = 0;
        while (fmt[i] == 'h' or fmt[i] == 'l' or fmt[i] == 'z' or fmt[i] == 'L') : (i += 1) {
            len = if (fmt[i] == 'l' and len == 'l') 'q' else fmt[i];
        }
        const conv = fmt[i];
        if (conv == 0) break;
        i += 1;
        const maxw = if (width == 0) std.math.maxInt(usize) else width;
        switch (conv) {
            'c' => {
                if (input[in] == 0) return if (assigned == 0) -1 else assigned;
                const n = if (width == 0) 1 else width;
                var k: usize = 0;
                const dst = if (suppress) null else vaArg(ap, [*]u8);
                while (k < n and input[in] != 0) : (k += 1) {
                    if (dst) |d| d[k] = input[in];
                    in += 1;
                }
                if (!suppress) assigned += 1;
            },
            's' => {
                while (isSpace(input[in])) in += 1;
                if (input[in] == 0) return if (assigned == 0) -1 else assigned;
                const dst = if (suppress) null else vaArg(ap, [*]u8);
                var k: usize = 0;
                while (k < maxw and input[in] != 0 and !isSpace(input[in])) : (k += 1) {
                    if (dst) |d| d[k] = input[in];
                    in += 1;
                }
                if (dst) |d| d[k] = 0;
                if (!suppress) assigned += 1;
            },
            'd', 'i', 'u', 'x', 'X', 'o' => {
                while (isSpace(input[in])) in += 1;
                if (input[in] == 0) return if (assigned == 0) -1 else assigned;
                var base: u8 = switch (conv) {
                    'x', 'X' => 16,
                    'o' => 8,
                    'i' => 0,
                    else => 10,
                };
                var k: usize = 0;
                var neg = false;
                if (k < maxw and (input[in] == '-' or input[in] == '+')) {
                    neg = input[in] == '-';
                    in += 1;
                    k += 1;
                }
                if (base == 0) {
                    base = 10;
                    if (input[in] == '0') {
                        base = 8;
                        if (input[in + 1] == 'x' or input[in + 1] == 'X') {
                            base = 16;
                            in += 2;
                            k += 2;
                        }
                    }
                }
                var v: u64 = 0;
                var nd: usize = 0;
                while (k < maxw) : (k += 1) {
                    const ch = input[in];
                    const d: u8 = switch (ch) {
                        '0'...'9' => ch - '0',
                        'a'...'f' => ch - 'a' + 10,
                        'A'...'F' => ch - 'A' + 10,
                        else => 99,
                    };
                    if (d >= base) break;
                    v = v *% base +% d;
                    in += 1;
                    nd += 1;
                }
                if (nd == 0) return assigned;
                if (neg) v = 0 -% v;
                if (!suppress) {
                    switch (len) {
                        'q' => vaArg(ap, *u64).* = v,
                        'h' => vaArg(ap, *u16).* = @truncate(v),
                        else => vaArg(ap, *u32).* = @truncate(v),
                    }
                    assigned += 1;
                }
            },
            'f', 'g', 'e', 'F', 'G', 'E' => {
                while (isSpace(input[in])) in += 1;
                const start = in;
                var k: usize = 0;
                while (k < maxw) : (k += 1) {
                    const ch = input[in];
                    if ((ch >= '0' and ch <= '9') or ch == '.' or ch == '-' or ch == '+' or ch == 'e' or ch == 'E') in += 1 else break;
                }
                if (in == start) return assigned;
                const v = std.fmt.parseFloat(f64, input[start..in]) catch return assigned;
                if (!suppress) {
                    if (len == 'l' or len == 'L') vaArg(ap, *f64).* = v else vaArg(ap, *f32).* = @floatCast(v);
                    assigned += 1;
                }
            },
            else => return assigned,
        }
    }
    return assigned;
}
