//! HTTPS for env.http: std.crypto.tls.Client (TLS 1.2 and 1.3) over a
//! connection that http.zig already opened with lwIP's raw TCP API.
//!
//! tls.Client is a blocking reader/writer pair, lwIP raw TCP is callbacks
//! from the main loop, so each connection runs its handshake and record
//! layer on its own fiber (fiber.spawn). lwIP callbacks only queue bytes
//! and bump `seq`; the fiber futex-waits on `seq` when it needs more input
//! or send room. The fiber never finishes a request itself: it records the
//! outcome and http.zig picks it up from the main loop (`done`), so the
//! request, its pcb and this struct are only torn down outside the fiber.
//!
//! Trust: the Mozilla roots curl publishes (vendor/cacert/cacert.pem,
//! pinned by tools/baremetal/vendor-cacert.sh), parsed once into a
//! Certificate.Bundle on the first https:// request. The chain must end at
//! one of them, the leaf must name the host (DNS or IP SAN), and every
//! certificate must be valid at the RTC's time. There is no switch that
//! turns any of that off. /vibe/ca-extra.pem, when the image has one
//! (mk-image.sh --extra-ca, for local test servers only), adds roots.
const std = @import("std");
const Io = std.Io;
const Certificate = std.crypto.Certificate;
const TlsClient = std.crypto.tls.Client;
const arch = @import("arch.zig");
const serial = @import("serial.zig");
const heap = @import("heap.zig");
const vfs = @import("vfs.zig");
const fiber = @import("fiber.zig");
const libc = @import("libc.zig");
const berrry_io = @import("io.zig");
const lw = @import("net.zig").lw;

const gpa = heap.allocator;
const io = berrry_io.io;

/// Measured peak during a handshake with RSA-2048 and P-256/P-384 chains:
/// see docs/baremetal-berrry-os.md, "HTTPS". tls.Client.init keeps two
/// 16 KiB cleartext buffers on its stack.
pub const fiber_stack = 384 * 1024;

const mozilla_pem = @embedFile("cacert.pem");
pub const extra_ca_path = "/vibe/ca-extra.pem";

// ---- roots -----------------------------------------------------------------------

var bundle: Certificate.Bundle = .empty;
var bundle_lock: Io.RwLock = .init;
var bundle_ready = false;

/// Base64-decode every PEM certificate in `text` into the bundle. Returns
/// how many were kept (expired and unparseable ones are skipped by
/// parseCert, duplicates by subject).
fn addPem(text: []const u8, now_sec: i64) !usize {
    const begin = "-----BEGIN CERTIFICATE-----";
    const end = "-----END CERTIFICATE-----";
    const before = bundle.map.count();
    var pos: usize = 0;
    while (std.mem.indexOfPos(u8, text, pos, begin)) |b| {
        const start = b + begin.len;
        const e = std.mem.indexOfPos(u8, text, start, end) orelse return error.MissingEndCertificateMarker;
        pos = e + end.len;
        // PEM wraps base64 at 64 columns: strip the line breaks first.
        var b64: std.ArrayList(u8) = .empty;
        defer b64.deinit(gpa);
        for (text[start..e]) |ch| if (ch != '\n' and ch != '\r' and ch != ' ' and ch != '\t') try b64.append(gpa, ch);
        const dec = std.base64.standard.Decoder;
        const n = try dec.calcSizeForSlice(b64.items);
        try bundle.bytes.ensureUnusedCapacity(gpa, n);
        const at: u32 = @intCast(bundle.bytes.items.len);
        try dec.decode(bundle.bytes.unusedCapacitySlice()[0..n], b64.items);
        bundle.bytes.items.len += n;
        try bundle.parseCert(gpa, at, now_sec);
    }
    return bundle.map.count() - before;
}

/// Parse the roots once (main context). Errors are reported per request.
pub fn ensureRoots() !void {
    if (bundle_ready) return;
    const t0 = arch.millis();
    const now_sec = @divFloor(libc.realtimeMs(), 1000);
    const n = try addPem(mozilla_pem, now_sec);
    serial.print("tls: {d} Mozilla roots (of {d} in cacert.pem), {d} KB, parsed in {d} ms; clock {d}\n", .{
        n, std.mem.count(u8, mozilla_pem, "BEGIN CERTIFICATE"), bundle.bytes.items.len / 1024, arch.millis() - t0, now_sec,
    });
    if (vfs.lookup(extra_ca_path)) |f| {
        const m = try addPem(f.bytes(), now_sec);
        serial.print("tls: WARNING {d} extra root(s) from {s} (test image only)\n", .{ m, extra_ca_path });
    }
    bundle_ready = true;
}

// ---- one connection ----------------------------------------------------------------

pub const Feed = enum { more, done };

/// Where decrypted bytes go (http.zig): append them and say whether the
/// response is complete; an error ends the connection with that message.
pub const Sink = struct {
    ctx: *anyopaque,
    plain: *const fn (ctx: *anyopaque, bytes: []const u8) error{ TooLarge, OutOfMemory }!Feed,
};

pub const Outcome = enum { running, ok, eof, failed };

pub const Conn = struct {
    pcb: ?*lw.struct_tcp_pcb,
    host: []const u8,
    request: []const u8,
    sink: Sink,
    fib: ?*fiber.Fiber = null,

    /// Bumped by every lwIP event (data, FIN, error, send room); the fiber
    /// futex-waits on it.
    seq: u32 = 0,
    cin: std.ArrayList(u8) = .empty,
    cin_off: usize = 0,
    fin: bool = false,
    net_err: ?[]const u8 = null,

    outcome: Outcome = .running,
    msg_buf: [160]u8 = undefined,
    msg: []const u8 = "",
    t_start: u64 = 0,
    t_handshake: u64 = 0,
    version: []const u8 = "",
    cipher: []const u8 = "",
    stack_used: usize = 0,

    in: Io.Reader,
    out: Io.Writer,
    client: TlsClient = undefined,
    in_buf: [TlsClient.min_buffer_len]u8 = undefined,
    out_buf: [TlsClient.min_buffer_len]u8 = undefined,
    plain_in: [TlsClient.min_buffer_len + 8192]u8 = undefined,
    plain_out: [2048]u8 = undefined,

    fn wait(c: *Conn) void {
        fiber.futexWaitUncancelable(null, &c.seq, c.seq);
    }

    pub fn bump(c: *Conn) void {
        c.seq +%= 1;
        fiber.futexWake(null, &c.seq, 1);
    }

    // lwIP side (main context, from http.zig's callbacks) -----------------------

    /// Ciphertext from tcp_recv. tcp_recved is called as the fiber consumes
    /// it, so the TCP window is the flow control.
    pub fn received(c: *Conn, p: *lw.struct_pbuf) !void {
        if (c.cin_off > 0 and c.cin_off == c.cin.items.len) {
            c.cin.clearRetainingCapacity();
            c.cin_off = 0;
        }
        try c.cin.ensureUnusedCapacity(gpa, p.tot_len);
        var q: ?*lw.struct_pbuf = p;
        while (q) |b| : (q = b.next) {
            const bytes: [*]const u8 = @ptrCast(b.payload);
            c.cin.appendSliceAssumeCapacity(bytes[0..b.len]);
        }
        c.bump();
    }

    pub fn finReceived(c: *Conn) void {
        c.fin = true;
        c.bump();
    }

    /// The pcb is gone (lwIP error callback) or the request timed out.
    pub fn abort(c: *Conn, why: []const u8) void {
        if (c.net_err == null) c.net_err = why;
        c.pcb = null;
        c.bump();
    }

    // std.Io.Reader over `cin` (fiber) -------------------------------------------

    fn readVec(r: *Io.Reader, data: [][]u8) Io.Reader.Error!usize {
        const c: *Conn = @alignCast(@fieldParentPtr("in", r));
        while (c.cin_off == c.cin.items.len) {
            if (c.net_err != null) return error.ReadFailed;
            if (c.fin) return error.EndOfStream;
            c.wait();
        }
        var bufs: [8][]u8 = undefined;
        const dest_n, const data_size = try r.writableVector(&bufs, data);
        var n: usize = 0;
        for (bufs[0..dest_n]) |d| {
            const take = @min(d.len, c.cin.items.len - c.cin_off);
            @memcpy(d[0..take], c.cin.items[c.cin_off..][0..take]);
            c.cin_off += take;
            n += take;
            if (take < d.len) break;
        }
        if (c.pcb) |p| lw.tcp_recved(p, @intCast(n));
        if (n > data_size) {
            r.end += n - data_size;
            return data_size;
        }
        return n;
    }

    fn stream(r: *Io.Reader, w: *Io.Writer, limit: Io.Limit) Io.Reader.StreamError!usize {
        const dest = limit.slice(try w.writableSliceGreedy(1));
        var data: [1][]u8 = .{dest};
        const n = try readVec(r, &data);
        w.advance(n);
        return n;
    }

    // std.Io.Writer onto the pcb (fiber) ----------------------------------------

    fn send(c: *Conn, bytes: []const u8) Io.Writer.Error!void {
        var off: usize = 0;
        while (off < bytes.len) {
            if (c.net_err != null) return error.WriteFailed;
            const p = c.pcb orelse return error.WriteFailed;
            const room: usize = p.snd_buf;
            if (room == 0) {
                _ = lw.tcp_output(p);
                c.wait();
                continue;
            }
            const n: u16 = @intCast(@min(room, bytes.len - off, 0xffff));
            const e = lw.tcp_write(p, bytes.ptr + off, n, lw.TCP_WRITE_FLAG_COPY);
            if (e == lw.ERR_MEM) {
                _ = lw.tcp_output(p);
                c.wait();
                continue;
            }
            if (e != lw.ERR_OK) {
                c.net_err = "send failed";
                return error.WriteFailed;
            }
            off += n;
        }
    }

    fn drain(w: *Io.Writer, data: []const []const u8, splat: usize) Io.Writer.Error!usize {
        const c: *Conn = @alignCast(@fieldParentPtr("out", w));
        try c.send(w.buffered());
        w.end = 0;
        var n: usize = 0;
        for (data[0 .. data.len - 1]) |d| {
            try c.send(d);
            n += d.len;
        }
        const last = data[data.len - 1];
        for (0..splat) |_| {
            try c.send(last);
            n += last.len;
        }
        if (c.pcb) |p| _ = lw.tcp_output(p);
        return n;
    }

    // the fiber ------------------------------------------------------------------

    fn fail(c: *Conn, comptime f: []const u8, args: anytype) void {
        c.msg = std.fmt.bufPrint(&c.msg_buf, f, args) catch "TLS error";
        c.outcome = .failed;
    }

    fn main(arg: *const anyopaque) void {
        const c: *Conn = @ptrCast(@alignCast(@constCast(@as(*const *const anyopaque, @ptrCast(@alignCast(arg))).*)));
        c.run();
        if (c.fib) |f| c.stack_used = fiber.stackUsed(f);
    }

    fn run(c: *Conn) void {
        var entropy: [TlsClient.Options.entropy_len]u8 = undefined;
        io.randomSecure(&entropy) catch return c.fail("TLS: not enough entropy yet", .{});
        defer std.crypto.secureZero(u8, &entropy);
        var alert: std.crypto.tls.Alert = undefined;
        c.client = TlsClient.init(&c.in, &c.out, .{
            .host = .{ .explicit = c.host },
            .ca = .{ .bundle = .{ .gpa = gpa, .io = io, .lock = &bundle_lock, .bundle = &bundle } },
            .read_buffer = &c.plain_in,
            .write_buffer = &c.plain_out,
            .entropy = &entropy,
            .realtime_now = Io.Clock.real.now(io),
            .alert = &alert,
            // EOF without close_notify is an error unless the HTTP framing
            // (Content-Length, chunked) says the body is complete: http.zig
            // decides from `eof`.
            .allow_truncation_attacks = false,
        }) catch |e| return c.handshakeFailed(e, alert);
        c.t_handshake = arch.millis();
        c.version = switch (c.client.tls_version) {
            .tls_1_3 => "1.3",
            .tls_1_2 => "1.2",
            else => "?",
        };
        c.cipher = @tagName(c.client.application_cipher);

        c.client.writer.writeAll(c.request) catch return c.ioFailed("send");
        c.client.writer.flush() catch return c.ioFailed("send");
        c.out.flush() catch return c.ioFailed("send");

        const r = &c.client.reader;
        while (true) {
            const got = r.peekGreedy(1) catch |e| switch (e) {
                error.EndOfStream => break, // close_notify
                error.ReadFailed => {
                    if (c.client.read_err) |re| if (re == error.TlsConnectionTruncated and c.net_err == null) {
                        c.outcome = .eof; // FIN without close_notify: framing decides
                        return;
                    };
                    return c.ioFailed("receive");
                },
            };
            const feed = c.sink.plain(c.sink.ctx, got) catch |e| switch (e) {
                error.TooLarge => return c.fail("response too large", .{}),
                error.OutOfMemory => return c.fail("out of memory", .{}),
            };
            r.toss(got.len);
            if (feed == .done) break;
        }
        c.outcome = .ok;
    }

    fn ioFailed(c: *Conn, what: []const u8) void {
        if (c.net_err) |e| return c.fail("{s} (during TLS {s})", .{ e, what });
        if (c.client.read_err) |e| return c.fail("TLS {s} failed: {s}", .{ what, @errorName(e) });
        c.fail("TLS {s} failed", .{what});
    }

    fn handshakeFailed(c: *Conn, e: TlsClient.InitError, alert: std.crypto.tls.Alert) void {
        switch (e) {
            error.ReadFailed, error.WriteFailed => {
                if (c.net_err) |ne| return c.fail("{s} (during TLS handshake)", .{ne});
                if (c.fin) return c.fail("TLS handshake failed: server closed the connection", .{});
                return c.fail("TLS handshake failed: {s}", .{@errorName(e)});
            },
            error.TlsAlert => return c.fail("TLS handshake failed: server alert {s}", .{@tagName(alert.description)}),
            error.CertificateHostMismatch => return c.fail("TLS: certificate is not for {s}", .{c.host}),
            error.CertificateExpired => return c.fail("TLS: certificate expired", .{}),
            error.CertificateNotYetValid => return c.fail("TLS: certificate not yet valid (clock {d})", .{@divFloor(libc.realtimeMs(), 1000)}),
            error.TlsCertificateNotVerified => return c.fail("TLS: certificate not trusted (no known root)", .{}),
            else => return c.fail("TLS handshake failed: {s}", .{@errorName(e)}),
        }
    }

    // http.zig's side ----------------------------------------------------------

    /// Start the handshake on a connected pcb. The roots must be loaded
    /// (ensureRoots). `host` and `request` must outlive the connection.
    pub fn create(pcb: *lw.struct_tcp_pcb, host: []const u8, request: []const u8, sink: Sink) !*Conn {
        const c = try gpa.create(Conn);
        c.* = .{
            .pcb = pcb,
            .host = host,
            .request = request,
            .sink = sink,
            .t_start = arch.millis(),
            .in = .{ .vtable = &.{ .stream = stream, .readVec = readVec }, .buffer = &c.in_buf, .seek = 0, .end = 0 },
            .out = .{ .vtable = &.{ .drain = drain }, .buffer = &c.out_buf },
        };
        const self: *const anyopaque = c;
        c.fib = fiber.spawn(fiber_stack, main, self) orelse {
            gpa.destroy(c);
            return error.OutOfMemory;
        };
        return c;
    }

    pub fn done(c: *const Conn) bool {
        return c.fib == null or fiber.finished(c.fib.?);
    }

    /// Free a finished connection (main context).
    pub fn destroy(c: *Conn) void {
        if (c.fib) |f| {
            // Release of a request still in flight: fail its I/O and let
            // the fiber unwind (it only blocks on `seq`).
            if (!fiber.finished(f)) c.abort("request released");
            while (!fiber.finished(f)) fiber.runReady();
            fiber.reap(f);
        }
        c.cin.deinit(gpa);
        std.crypto.secureZero(u8, std.mem.asBytes(&c.client)); // traffic keys
        gpa.destroy(c);
    }
};
