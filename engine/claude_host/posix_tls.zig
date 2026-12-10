//! TLS for claude-qjs on POSIX (Kindle static musl, Mac): std.crypto.tls.Client
//! (TLS 1.2 and 1.3) over a blocking socket, the same client as bare metal
//! (hosts/baremetal/src/tls.zig). net_tls_posix.c owns the socket, the HTTPS_PROXY
//! CONNECT tunnel and the thread; this file only does the handshake, the record
//! layer and the trust store. Zig 0.17.
//!
//! Trust: SSL_CERT_FILE when set (only that file), else cacert.pem next to the
//! binary (the Mozilla roots curl publishes, hosts/baremetal/vendor/cacert,
//! shipped by the Kindle build), else the system store (Bundle.rescan: the
//! usual /etc/ssl paths on Linux, the system keychain on macOS). The chain
//! must end at one of those roots, the leaf must name the host, and every
//! certificate must be valid now. Nothing here turns verification off.
const std = @import("std");
const Io = std.Io;
const Certificate = std.crypto.Certificate;
const TlsClient = std.crypto.tls.Client;

const gpa = std.heap.c_allocator;
var threaded: Io.Threaded = .init_single_threaded;
fn io() Io {
    return threaded.io();
}

var bundle: Certificate.Bundle = .empty;
var bundle_lock: Io.RwLock = .init;

fn setErr(err: [*]u8, cap: usize, comptime f: []const u8, args: anytype) void {
    if (cap == 0) return;
    const s = std.fmt.bufPrint(err[0 .. cap - 1], f, args) catch err[0 .. cap - 1];
    err[s.len] = 0;
}

/// Load the roots (once; the caller serializes). `exe_pem` is the path of
/// cacert.pem next to the binary (may not exist). Returns the number of
/// roots, or -1 with `err` set.
export fn claude_tls_load_roots(exe_pem: ?[*:0]const u8, err: [*]u8, errcap: usize) callconv(.c) c_int {
    const now = Io.Clock.real.now(io());
    if (std.c.getenv("SSL_CERT_FILE")) |p| {
        const path = std.mem.span(p);
        bundle.addCertsFromFilePathAbsolute(gpa, io(), now, path) catch |e| {
            setErr(err, errcap, "SSL_CERT_FILE {s}: {s}", .{ path, @errorName(e) });
            return -1;
        };
    } else if (exe_pem) |p| {
        bundle.addCertsFromFilePathAbsolute(gpa, io(), now, std.mem.span(p)) catch {};
    }
    if (bundle.map.count() == 0 and std.c.getenv("SSL_CERT_FILE") == null) {
        bundle.rescan(gpa, io(), now) catch |e| {
            setErr(err, errcap, "no CA roots (system store: {s}); set SSL_CERT_FILE", .{@errorName(e)});
            return -1;
        };
    }
    if (bundle.map.count() == 0) {
        setErr(err, errcap, "no CA roots found; set SSL_CERT_FILE or ship cacert.pem next to the binary", .{});
        return -1;
    }
    return @intCast(bundle.map.count());
}

const Session = struct {
    fd: c_int,
    in: Io.Reader,
    out: Io.Writer,
    client: TlsClient = undefined,
    io_err: bool = false,
    errno: c_int = 0,
    eof: bool = false,
    in_buf: [TlsClient.min_buffer_len]u8 = undefined,
    out_buf: [TlsClient.min_buffer_len]u8 = undefined,
    plain_in: [TlsClient.min_buffer_len]u8 = undefined,
    plain_out: [4096]u8 = undefined,

    fn readVec(r: *Io.Reader, data: [][]u8) Io.Reader.Error!usize {
        const s: *Session = @alignCast(@fieldParentPtr("in", r));
        var bufs: [8][]u8 = undefined;
        const dest_n, const data_size = try r.writableVector(&bufs, data);
        var iov: [8]std.c.iovec = undefined;
        for (bufs[0..dest_n], 0..) |b, i| iov[i] = .{ .base = b.ptr, .len = b.len };
        while (true) {
            const rc = std.c.readv(s.fd, &iov, @intCast(dest_n));
            if (rc < 0) {
                if (std.c._errno().* == @intFromEnum(std.c.E.INTR)) continue;
                s.io_err = true;
                s.errno = std.c._errno().*;
                return error.ReadFailed;
            }
            if (rc == 0) {
                s.eof = true;
                return error.EndOfStream;
            }
            const n: usize = @intCast(rc);
            if (n > data_size) {
                r.end += n - data_size;
                return data_size;
            }
            return n;
        }
    }

    fn stream(r: *Io.Reader, w: *Io.Writer, limit: Io.Limit) Io.Reader.StreamError!usize {
        const dest = limit.slice(try w.writableSliceGreedy(1));
        var data: [1][]u8 = .{dest};
        const n = try readVec(r, &data);
        w.advance(n);
        return n;
    }

    fn send(s: *Session, bytes: []const u8) Io.Writer.Error!void {
        var off: usize = 0;
        while (off < bytes.len) {
            const rc = std.c.write(s.fd, bytes.ptr + off, bytes.len - off);
            if (rc < 0) {
                if (std.c._errno().* == @intFromEnum(std.c.E.INTR)) continue;
                s.io_err = true;
                s.errno = std.c._errno().*;
                return error.WriteFailed;
            }
            off += @intCast(rc);
        }
    }

    fn drain(w: *Io.Writer, data: []const []const u8, splat: usize) Io.Writer.Error!usize {
        const s: *Session = @alignCast(@fieldParentPtr("out", w));
        try s.send(w.buffered());
        w.end = 0;
        var n: usize = 0;
        for (data[0 .. data.len - 1]) |d| {
            try s.send(d);
            n += d.len;
        }
        const last = data[data.len - 1];
        for (0..splat) |_| {
            try s.send(last);
            n += last.len;
        }
        return n;
    }
};

/// Handshake on the connected blocking socket `fd` (not owned). Returns the
/// session, or null with `err` set. The roots must be loaded.
export fn claude_tls_connect(fd: c_int, host: [*:0]const u8, err: [*]u8, errcap: usize) callconv(.c) ?*Session {
    const s = gpa.create(Session) catch {
        setErr(err, errcap, "TLS: out of memory", .{});
        return null;
    };
    s.* = .{
        .fd = fd,
        .in = .{ .vtable = &.{ .stream = Session.stream, .readVec = Session.readVec }, .buffer = &s.in_buf, .seek = 0, .end = 0 },
        .out = .{ .vtable = &.{ .drain = Session.drain }, .buffer = &s.out_buf },
    };
    const h = std.mem.span(host);
    var entropy: [TlsClient.Options.entropy_len]u8 = undefined;
    defer std.crypto.secureZero(u8, &entropy);
    io().randomSecure(&entropy) catch {
        setErr(err, errcap, "TLS: no entropy", .{});
        gpa.destroy(s);
        return null;
    };
    var alert: std.crypto.tls.Alert = undefined;
    const now = Io.Clock.real.now(io());
    s.client = TlsClient.init(&s.in, &s.out, .{
        .host = .{ .explicit = h },
        .ca = .{ .bundle = .{ .gpa = gpa, .io = io(), .lock = &bundle_lock, .bundle = &bundle } },
        .read_buffer = &s.plain_in,
        .write_buffer = &s.plain_out,
        .entropy = &entropy,
        .realtime_now = now,
        .alert = &alert,
        // EOF without close_notify ends the stream as an error here; the C
        // side then closes its end and the HTTP framing (Content-Length,
        // chunked) decides whether the response was complete.
        .allow_truncation_attacks = false,
    }) catch |e| {
        const secs = @divFloor(now.nanoseconds, std.time.ns_per_s);
        switch (e) {
            error.ReadFailed, error.WriteFailed => if (s.eof)
                setErr(err, errcap, "TLS handshake failed: server closed the connection", .{})
            else
                if (s.io_err)
                setErr(err, errcap, "TLS handshake failed: socket error {d} ({s})", .{ s.errno, @errorName(e) })
            else
                setErr(err, errcap, "TLS handshake failed: {s}", .{@errorName(e)}),
            error.TlsAlert => setErr(err, errcap, "TLS handshake failed: server alert {s}", .{@tagName(alert.description)}),
            error.CertificateHostMismatch => setErr(err, errcap, "TLS: certificate is not for {s}", .{h}),
            error.CertificateExpired => setErr(err, errcap, "TLS: certificate expired (clock {d})", .{secs}),
            error.CertificateNotYetValid => setErr(err, errcap, "TLS: certificate not yet valid (clock {d})", .{secs}),
            error.TlsCertificateNotVerified => setErr(err, errcap, "TLS: certificate not trusted (no known root)", .{}),
            else => setErr(err, errcap, "TLS handshake failed: {s}", .{@errorName(e)}),
        }
        gpa.destroy(s);
        return null;
    };
    return s;
}

/// Bytes the next claude_tls_read can start on without waiting for the
/// socket: decrypted plaintext or buffered ciphertext.
export fn claude_tls_pending(s: *Session) callconv(.c) usize {
    return s.client.reader.bufferedLen() + s.in.bufferedLen();
}

/// Up to `cap` plaintext bytes; blocks until at least one. 0 = the stream
/// ended (close_notify, or EOF/error: the session is done either way).
export fn claude_tls_read(s: *Session, buf: [*]u8, cap: usize) callconv(.c) isize {
    const got = s.client.reader.peekGreedy(1) catch return 0;
    const n = @min(got.len, cap);
    @memcpy(buf[0..n], got[0..n]);
    s.client.reader.toss(n);
    return @intCast(n);
}

/// Encrypt and send all of `p`. 0 ok, -1 failed.
export fn claude_tls_write(s: *Session, p: [*]const u8, n: usize) callconv(.c) c_int {
    s.client.writer.writeAll(p[0..n]) catch return -1;
    s.client.writer.flush() catch return -1;
    s.out.flush() catch return -1;
    return 0;
}

/// "1.3 TLS_AES_128_GCM_SHA256" style, for logs.
export fn claude_tls_describe(s: *Session, out: [*]u8, cap: usize) callconv(.c) void {
    const v: []const u8 = switch (s.client.tls_version) {
        .tls_1_3 => "1.3",
        .tls_1_2 => "1.2",
        else => "?",
    };
    setErr(out, cap, "TLS {s} {s}", .{ v, @tagName(s.client.application_cipher) });
}

export fn claude_tls_free(s: *Session) callconv(.c) void {
    std.crypto.secureZero(u8, std.mem.asBytes(&s.client)); // traffic keys
    gpa.destroy(s);
}
