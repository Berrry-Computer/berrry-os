//! env.http on bare metal: an HTTP/1.1 client on lwIP's raw TCP API.
//!
//! http_js.c owns the JavaScript side (arguments, the callback, building
//! {status, body, json, error}); this file owns the request: URL, DNS,
//! connect, send, receive, Content-Length / chunked / close framing, and
//! redirects (up to 5, like the curl -L other hosts use). Everything runs
//! from the main loop (lwIP callbacks fire inside net.poll()).
//!
//! https:// is the same request over std.crypto.tls.Client (tls.zig): the
//! TCP connect is the same; after it, a fiber runs the handshake and the
//! record layer, and decrypted bytes come back through `tlsPlain` into the
//! same framing code.
const std = @import("std");
const arch = @import("arch.zig");
const serial = @import("serial.zig");
const heap = @import("heap.zig");
const net = @import("net.zig");
const tls = @import("tls.zig");
const lw = net.lw;

const gpa = heap.allocator;
const MAX = 8; // MAX_HTTP_REQS in engine.h
const MAX_BODY = 8 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;

const State = enum { free, dns, connecting, sending, receiving, done };

const Req = struct {
    state: State = .free,
    gen: u32 = 0,
    status: c_int = 0,
    err: ?[*:0]const u8 = null,
    err_buf: [128]u8 = undefined,
    url: std.ArrayList(u8) = .empty,
    method: [16]u8 = undefined,
    method_len: usize = 0,
    headers: std.ArrayList(u8) = .empty,
    body: std.ArrayList(u8) = .empty,
    host: [256]u8 = undefined,
    host_len: usize = 0,
    port: u16 = 80,
    secure: bool = false,
    tls: ?*tls.Conn = null,
    t_tls: u64 = 0, // handshake done
    tls_ver: []const u8 = "",
    tls_cipher: []const u8 = "",
    path_off: usize = 0,
    ip: lw.ip_addr_t = .{ .addr = 0 },
    pcb: ?*lw.struct_tcp_pcb = null,
    out: std.ArrayList(u8) = .empty,
    sent: usize = 0,
    resp: std.ArrayList(u8) = .empty,
    hdr_end: ?usize = null,
    content_len: ?usize = null,
    chunked: bool = false,
    redirects: u8 = 0,
    t0: u64 = 0,
    t_dns: u64 = 0,
    t_conn: u64 = 0,
    t_first: u64 = 0,
    body_start: usize = 0,
    body_len: usize = 0,

    fn hostSlice(r: *Req) []const u8 {
        return r.host[0..r.host_len];
    }
};

var reqs: [MAX]Req = @splat(.{});

fn slotOf(r: *Req) usize {
    return (@intFromPtr(r) - @intFromPtr(&reqs[0])) / @sizeOf(Req);
}

fn fail(r: *Req, comptime f: []const u8, args: anytype) void {
    const s = std.mem.printSentinel(&r.err_buf, f, args, 0) catch "http error";
    r.err = s.ptr;
    r.status = 0;
    finish(r);
}

fn closePcb(r: *Req) void {
    if (r.tls) |t| {
        t.destroy();
        r.tls = null;
    }
    if (r.pcb) |p| {
        lw.tcp_arg(p, null);
        lw.tcp_recv(p, null);
        lw.tcp_sent(p, null);
        lw.tcp_err(p, null);
        if (lw.tcp_close(p) != lw.ERR_OK) lw.tcp_abort(p);
        r.pcb = null;
    }
}

/// From inside an lwIP callback on an error: abort (RST) instead of a
/// graceful close; the callback must then return ERR_ABRT.
fn abortPcb(r: *Req) void {
    if (r.tls) |t| {
        t.destroy();
        r.tls = null;
    }
    if (r.pcb) |p| {
        lw.tcp_arg(p, null);
        lw.tcp_recv(p, null);
        lw.tcp_sent(p, null);
        lw.tcp_err(p, null);
        lw.tcp_abort(p);
        r.pcb = null;
    }
}

fn finish(r: *Req) void {
    closePcb(r);
    r.state = .done;
    const ms = arch.millis() - r.t0;
    const kbs = if (ms > 0) r.body_len * 1000 / 1024 / ms else 0;
    var tb: [96]u8 = undefined;
    const tls_note: []const u8 = if (r.t_tls > 0)
        std.fmt.bufPrint(&tb, ", TLS {s} {s} handshake {d} ms", .{ r.tls_ver, r.tls_cipher, r.t_tls - r.t_conn }) catch ""
    else
        "";
    serial.print("http: {s} {s} -> {d}{s}{s} body={d} B; dns {d} ms, connect {d} ms{s}, first byte {d} ms, total {d} ms, {d} KB/s\n", .{
        r.method[0..r.method_len],
        r.url.items,
        r.status,
        if (r.err != null) " error=" else "",
        if (r.err) |e| std.mem.span(e) else "",
        r.body_len,
        if (r.t_dns > 0) r.t_dns - r.t0 else 0,
        if (r.t_conn > 0 and r.t_dns > 0) r.t_conn - r.t_dns else 0,
        tls_note,
        if (r.t_first > 0) r.t_first - r.t0 else 0,
        ms,
        kbs,
    });
}

// ---- URL ------------------------------------------------------------------------

fn startUrl(r: *Req) void {
    const url = r.url.items;
    const sep = std.mem.indexOf(u8, url, "://") orelse return fail(r, "bad url (no scheme)", .{});
    const scheme = url[0..sep];
    r.secure = std.ascii.eqlIgnoreCase(scheme, "https");
    if (!r.secure and !std.ascii.eqlIgnoreCase(scheme, "http")) return fail(r, "unsupported url scheme", .{});
    if (r.secure) tls.ensureRoots() catch |e| return fail(r, "TLS roots failed to load: {s}", .{@errorName(e)});
    const rest = url[sep + 3 ..];
    const auth_end = std.mem.indexOfAny(u8, rest, "/?#") orelse rest.len;
    var auth = rest[0..auth_end];
    if (std.mem.lastIndexOfScalar(u8, auth, '@')) |at| auth = auth[at + 1 ..];
    r.port = defaultPort(r);
    var host = auth;
    if (std.mem.lastIndexOfScalar(u8, auth, ':')) |colon| {
        host = auth[0..colon];
        r.port = std.fmt.parseInt(u16, auth[colon + 1 ..], 10) catch return fail(r, "bad url port", .{});
    }
    if (host.len == 0 or host.len >= r.host.len) return fail(r, "bad url host", .{});
    @memcpy(r.host[0..host.len], host);
    r.host_len = host.len;
    r.host[host.len] = 0;
    r.path_off = sep + 3 + auth_end;

    if (!net.up()) return fail(r, "network is down (no DHCP lease)", .{});
    r.state = .dns;
    const e = lw.dns_gethostbyname(@ptrCast(&r.host), &r.ip, dnsFound, argFor(r));
    if (e == lw.ERR_OK) {
        r.t_dns = arch.millis();
        connect(r);
    } else if (e != lw.ERR_INPROGRESS) {
        fail(r, "could not resolve host {s} (dns err {d})", .{ r.hostSlice(), e });
    }
}

/// DNS callbacks can arrive after the request was released and the slot
/// reused: the arg carries the slot generation too.
fn argFor(r: *Req) ?*anyopaque {
    return @ptrFromInt((((r.gen & 0xffffff) << 8) | slotOf(r)) + 1);
}
fn reqFor(arg: ?*anyopaque) ?*Req {
    const v = @intFromPtr(arg) - 1;
    const r = &reqs[v & 0xff];
    if ((r.gen & 0xffffff) != (v >> 8)) return null;
    return r;
}

fn dnsFound(_: [*c]const u8, ip: [*c]const lw.ip_addr_t, arg: ?*anyopaque) callconv(.c) void {
    const r = reqFor(arg) orelse return;
    if (r.state != .dns) return;
    if (ip == null) return fail(r, "could not resolve host {s}", .{r.hostSlice()});
    r.ip = ip[0];
    r.t_dns = arch.millis();
    var b: [16]u8 = undefined;
    serial.print("http: dns {s} -> {s} in {d} ms\n", .{ r.hostSlice(), net.fmtIp(&b, r.ip.addr), r.t_dns - r.t0 });
    connect(r);
}

// ---- TCP --------------------------------------------------------------------------

fn connect(r: *Req) void {
    const p = lw.tcp_new() orelse return fail(r, "out of memory (tcp_new)", .{});
    r.pcb = p;
    lw.tcp_arg(p, r);
    lw.tcp_err(p, onErr);
    lw.tcp_recv(p, onRecv);
    lw.tcp_sent(p, onSent);
    r.state = .connecting;
    const e = lw.tcp_connect(p, &r.ip, r.port, onConnected);
    if (e != lw.ERR_OK) fail(r, "connect failed (err {d})", .{e});
}

fn defaultPort(r: *const Req) u16 {
    return if (r.secure) 443 else 80;
}

fn buildRequest(r: *Req) !void {
    r.out.clearRetainingCapacity();
    const path = r.url.items[r.path_off..];
    const p = if (path.len == 0 or path[0] != '/') "/" else "";
    const frag = std.mem.indexOfScalar(u8, path, '#') orelse path.len;
    try r.out.print(gpa, "{s} {s}{s} HTTP/1.1\r\nHost: {s}", .{ r.method[0..r.method_len], p, path[0..frag], r.hostSlice() });
    if (r.port != defaultPort(r)) try r.out.print(gpa, ":{d}", .{r.port});
    try r.out.appendSlice(gpa, "\r\nConnection: close\r\nAccept-Encoding: identity\r\n");
    if (std.ascii.findIgnoreCase(r.headers.items, "user-agent:") == null)
        try r.out.appendSlice(gpa, "User-Agent: BerrryOS-baremetal\r\n");
    try r.out.appendSlice(gpa, r.headers.items);
    if (r.body.items.len > 0 or !std.mem.eql(u8, r.method[0..r.method_len], "GET"))
        try r.out.print(gpa, "Content-Length: {d}\r\n", .{r.body.items.len});
    try r.out.appendSlice(gpa, "\r\n");
    try r.out.appendSlice(gpa, r.body.items);
    r.sent = 0;
}

fn pump(r: *Req) void {
    const p = r.pcb orelse return;
    while (r.sent < r.out.items.len) {
        const room: usize = p.snd_buf;
        if (room == 0) break;
        const n: u16 = @intCast(@min(room, r.out.items.len - r.sent, 0xffff));
        const e = lw.tcp_write(p, r.out.items.ptr + r.sent, n, lw.TCP_WRITE_FLAG_COPY);
        if (e == lw.ERR_MEM) break;
        if (e != lw.ERR_OK) return fail(r, "send failed (err {d})", .{e});
        r.sent += n;
    }
    _ = lw.tcp_output(p);
    if (r.sent >= r.out.items.len) r.state = .receiving;
}

fn onConnected(arg: ?*anyopaque, _: ?*lw.struct_tcp_pcb, err: lw.err_t) callconv(.c) lw.err_t {
    const r: *Req = @ptrCast(@alignCast(arg orelse return lw.ERR_OK));
    if (err != lw.ERR_OK) {
        abortPcb(r);
        fail(r, "connect failed (err {d})", .{err});
        return lw.ERR_ABRT;
    }
    r.t_conn = arch.millis();
    buildRequest(r) catch {
        abortPcb(r);
        fail(r, "out of memory", .{});
        return lw.ERR_ABRT;
    };
    if (r.secure) {
        // The request goes out through the TLS fiber once the handshake is done.
        r.state = .receiving;
        r.tls = tls.Conn.create(r.pcb.?, r.hostSlice(), r.out.items, .{ .ctx = r, .plain = tlsPlain }) catch {
            abortPcb(r);
            fail(r, "out of memory (TLS)", .{});
            return lw.ERR_ABRT;
        };
        return lw.ERR_OK;
    }
    r.state = .sending;
    pump(r);
    return lw.ERR_OK;
}

fn onSent(arg: ?*anyopaque, _: ?*lw.struct_tcp_pcb, _: u16) callconv(.c) lw.err_t {
    const r: *Req = @ptrCast(@alignCast(arg orelse return lw.ERR_OK));
    if (r.state == .sending) pump(r);
    return lw.ERR_OK;
}

fn onErr(arg: ?*anyopaque, err: lw.err_t) callconv(.c) void {
    const r: *Req = @ptrCast(@alignCast(arg orelse return));
    r.pcb = null; // already freed by lwIP
    if (r.state == .done or r.state == .free) return;
    if (r.tls) |t| {
        // The fiber owns the request until it finishes; tick() reports it.
        t.abort(switch (err) {
            lw.ERR_RST => "connection reset",
            lw.ERR_ABRT => "connection aborted",
            lw.ERR_TIMEOUT => "connection timed out",
            else => "connection error",
        });
        return;
    }
    const what: []const u8 = switch (err) {
        lw.ERR_RST => "connection refused or reset",
        lw.ERR_ABRT => "connection aborted",
        lw.ERR_TIMEOUT => "connection timed out",
        else => "connection error",
    };
    if (r.state == .connecting) {
        var b: [16]u8 = undefined;
        fail(r, "{s} ({s}:{d}, err {d})", .{ what, net.fmtIp(&b, r.ip.addr), r.port, err });
    } else if (r.hdr_end != null and err == lw.ERR_RST) {
        complete(r); // a server that resets after the body: keep what came
    } else {
        fail(r, "{s} (err {d})", .{ what, err });
    }
}

fn onRecv(arg: ?*anyopaque, pcb: ?*lw.struct_tcp_pcb, p: ?*lw.struct_pbuf, err: lw.err_t) callconv(.c) lw.err_t {
    const r: *Req = @ptrCast(@alignCast(arg orelse {
        if (p) |q| _ = lw.pbuf_free(q);
        return lw.ERR_OK;
    }));
    _ = err;
    if (r.tls) |t| {
        // Ciphertext for the TLS fiber; it acks (tcp_recved) as it reads.
        const q = p orelse {
            t.finReceived();
            return lw.ERR_OK;
        };
        if (t.cin.items.len - t.cin_off + q.tot_len > 1024 * 1024) {
            // A conforming peer cannot get here (the window is 8 x MSS).
            _ = lw.pbuf_free(q);
            t.abort("TLS input overrun");
            abortPcbKeepTls(r);
            return lw.ERR_ABRT;
        }
        t.received(q) catch {
            _ = lw.pbuf_free(q);
            t.abort("out of memory");
            abortPcbKeepTls(r);
            return lw.ERR_ABRT;
        };
        _ = lw.pbuf_free(q);
        return lw.ERR_OK;
    }
    const q0 = p orelse {
        // FIN: the server closed; whatever we have is the response.
        complete(r);
        return lw.ERR_OK;
    };
    if (r.t_first == 0) r.t_first = arch.millis();
    const total: usize = q0.tot_len;
    if (r.resp.items.len + total > MAX_BODY + 64 * 1024) {
        _ = lw.pbuf_free(q0);
        abortPcb(r);
        fail(r, "response too large (> {d} MiB)", .{MAX_BODY >> 20});
        return lw.ERR_ABRT;
    }
    r.resp.ensureUnusedCapacity(gpa, total) catch {
        _ = lw.pbuf_free(q0);
        abortPcb(r);
        fail(r, "out of memory", .{});
        return lw.ERR_ABRT;
    };
    var q: ?*lw.struct_pbuf = q0;
    while (q) |b| : (q = b.next) {
        const bytes: [*]const u8 = @ptrCast(b.payload);
        r.resp.appendSliceAssumeCapacity(bytes[0..b.len]);
    }
    lw.tcp_recved(pcb, @intCast(total));
    _ = lw.pbuf_free(q0);
    if (framedComplete(r)) complete(r);
    return lw.ERR_OK;
}

/// The response so far holds a whole Content-Length or chunked body.
fn framedComplete(r: *Req) bool {
    if (r.hdr_end == null) parseHeaders(r);
    const he = r.hdr_end orelse return false;
    if (r.content_len) |cl| return r.resp.items.len >= he + cl;
    return r.chunked and std.mem.endsWith(u8, r.resp.items, "0\r\n\r\n");
}

/// An error inside an lwIP callback of a TLS request: RST the pcb but keep
/// the Conn (its fiber is unwinding; tick() frees it and reports).
fn abortPcbKeepTls(r: *Req) void {
    const t = r.tls;
    r.tls = null;
    abortPcb(r);
    r.tls = t;
}

/// Decrypted bytes from the TLS fiber (tls.Sink).
fn tlsPlain(ctx: *anyopaque, bytes: []const u8) error{ TooLarge, OutOfMemory }!tls.Feed {
    const r: *Req = @ptrCast(@alignCast(ctx));
    if (r.t_first == 0) r.t_first = arch.millis();
    if (r.resp.items.len + bytes.len > MAX_BODY + 64 * 1024) return error.TooLarge;
    try r.resp.appendSlice(gpa, bytes);
    return if (framedComplete(r)) .done else .more;
}

/// A TLS request whose fiber has finished: free it, then complete or fail
/// the request from the main context.
fn tlsFinished(r: *Req) void {
    const t = r.tls.?;
    r.t_tls = t.t_handshake;
    r.tls_ver = t.version;
    r.tls_cipher = t.cipher;
    const outcome = t.outcome;
    var msg_buf: [160]u8 = undefined;
    const msg = msg_buf[0..t.msg.len];
    @memcpy(msg, t.msg);
    if (t.t_handshake > 0) serial.print("tls: {s} {s} with {s}, handshake {d} ms, fiber stack peak {d} KB of {d}\n", .{
        t.version, t.cipher, r.hostSlice(), t.t_handshake - t.t_start, t.stack_used / 1024, tls.fiber_stack / 1024,
    });
    t.destroy();
    r.tls = null;
    switch (outcome) {
        .running => unreachable,
        .failed => fail(r, "{s}", .{msg}),
        .ok => complete(r),
        .eof => {
            // TCP FIN without TLS close_notify: only a body whose framing
            // proves it is whole counts; a close-delimited one could be cut.
            if (framedComplete(r)) complete(r) else fail(r, "TLS connection truncated (no close_notify, body not framed)", .{});
        },
    }
}

fn headerValue(head: []const u8, name: []const u8) ?[]const u8 {
    var it = std.mem.splitSequence(u8, head, "\r\n");
    _ = it.next();
    while (it.next()) |line| {
        if (line.len > name.len and line[name.len] == ':' and std.ascii.eqlIgnoreCase(line[0..name.len], name))
            return std.mem.trim(u8, line[name.len + 1 ..], " \t");
    }
    return null;
}

fn parseHeaders(r: *Req) void {
    const he = std.mem.indexOf(u8, r.resp.items, "\r\n\r\n") orelse return;
    const head = r.resp.items[0..he];
    r.hdr_end = he + 4;
    // "HTTP/1.1 200 OK"
    if (std.mem.indexOfScalar(u8, head, ' ')) |sp| {
        const code = head[sp + 1 .. @min(head.len, sp + 4)];
        r.status = std.fmt.parseInt(c_int, code, 10) catch 0;
    }
    if (headerValue(head, "content-length")) |v| r.content_len = std.fmt.parseInt(usize, v, 10) catch null;
    if (headerValue(head, "transfer-encoding")) |v| r.chunked = std.ascii.findIgnoreCase(v, "chunked") != null;
    if (r.chunked) r.content_len = null;
}

/// Decode a chunked body in place; returns its length.
fn dechunk(buf: []u8) usize {
    var rd: usize = 0;
    var wr: usize = 0;
    while (rd < buf.len) {
        const eol = std.mem.indexOfPos(u8, buf, rd, "\r\n") orelse break;
        var size_s = buf[rd..eol];
        if (std.mem.indexOfScalar(u8, size_s, ';')) |semi| size_s = size_s[0..semi];
        const n = std.fmt.parseInt(usize, std.mem.trim(u8, size_s, " "), 16) catch break;
        rd = eol + 2;
        if (n == 0) break;
        const take = @min(n, buf.len - rd);
        std.mem.copyForwards(u8, buf[wr .. wr + take], buf[rd .. rd + take]);
        wr += take;
        rd += take + 2;
    }
    return wr;
}

fn complete(r: *Req) void {
    if (r.state == .done) return;
    if (r.hdr_end == null) parseHeaders(r);
    const he = r.hdr_end orelse return fail(r, "malformed HTTP response ({d} bytes, no header end)", .{r.resp.items.len});
    if (r.status >= 300 and r.status < 400 and r.redirects < MAX_REDIRECTS) {
        if (headerValue(r.resp.items[0 .. he - 4], "location")) |loc| {
            if (redirect(r, loc)) return;
        }
    }
    var body = r.resp.items[he..];
    if (r.chunked) {
        body = body[0..dechunk(body)];
    } else if (r.content_len) |cl| {
        if (body.len < cl) return fail(r, "connection closed after {d} of {d} body bytes", .{ body.len, cl });
        body = body[0..cl];
    }
    r.body_start = he;
    r.body_len = body.len;
    finish(r);
}

const Origin = struct { secure: bool, host: []const u8, port: u16 };

/// scheme + host + port of an http(s) URL (the same split startUrl makes);
/// null for anything else.
fn parseOrigin(url: []const u8) ?Origin {
    const sep = std.mem.indexOf(u8, url, "://") orelse return null;
    const scheme = url[0..sep];
    const secure = std.ascii.eqlIgnoreCase(scheme, "https");
    if (!secure and !std.ascii.eqlIgnoreCase(scheme, "http")) return null;
    const rest = url[sep + 3 ..];
    const auth_end = std.mem.indexOfAny(u8, rest, "/?#") orelse rest.len;
    var auth = rest[0..auth_end];
    if (std.mem.lastIndexOfScalar(u8, auth, '@')) |at| auth = auth[at + 1 ..];
    var port: u16 = if (secure) 443 else 80;
    var host = auth;
    if (std.mem.lastIndexOfScalar(u8, auth, ':')) |colon| {
        host = auth[0..colon];
        port = std.fmt.parseInt(u16, auth[colon + 1 ..], 10) catch return null;
    }
    return .{ .secure = secure, .host = host, .port = port };
}

/// A redirect to another origin: drop the widget's Authorization, Cookie
/// and Proxy-Authorization headers ("Name: value\r\n" lines in r.headers).
fn dropCredentials(r: *Req) void {
    var kept: std.ArrayList(u8) = .empty;
    var it = std.mem.splitSequence(u8, r.headers.items, "\r\n");
    while (it.next()) |line| {
        if (line.len == 0) continue;
        const colon = std.mem.indexOfScalar(u8, line, ':') orelse line.len;
        const name = std.mem.trim(u8, line[0..colon], " \t");
        if (std.ascii.eqlIgnoreCase(name, "authorization") or
            std.ascii.eqlIgnoreCase(name, "cookie") or
            std.ascii.eqlIgnoreCase(name, "proxy-authorization"))
        {
            serial.print("http: cross-origin redirect, dropping {s} header\n", .{name});
            continue;
        }
        kept.appendSlice(gpa, line) catch {};
        kept.appendSlice(gpa, "\r\n") catch {};
    }
    r.headers.deinit(gpa);
    r.headers = kept;
}

fn redirect(r: *Req, loc: []const u8) bool {
    var next: std.ArrayList(u8) = .empty;
    if (std.mem.indexOf(u8, loc, "://") != null) {
        next.appendSlice(gpa, loc) catch return false;
    } else if (loc.len > 0 and loc[0] == '/') {
        const scheme_end = std.mem.indexOf(u8, r.url.items, "://").? + 3;
        next.appendSlice(gpa, r.url.items[0..r.path_off]) catch return false;
        _ = scheme_end;
        next.appendSlice(gpa, loc) catch return false;
    } else return false;
    const from = parseOrigin(r.url.items);
    const to = parseOrigin(next.items) orelse {
        next.deinit(gpa);
        fail(r, "redirect to an unsupported url", .{});
        return true;
    };
    if (from) |f| {
        // Never downgrade: the response of an https request must not be
        // fetched again in clear text (curl --proto-redir and
        // HttpURLConnection refuse the same).
        if (f.secure and !to.secure) {
            next.deinit(gpa);
            fail(r, "refused https -> http redirect", .{});
            return true;
        }
        // Credentials were meant for the first origin only.
        if (f.secure != to.secure or f.port != to.port or !std.ascii.eqlIgnoreCase(f.host, to.host))
            dropCredentials(r);
    } else dropCredentials(r);
    serial.print("http: {d} redirect -> {s}\n", .{ r.status, next.items });
    closePcb(r);
    r.url.deinit(gpa);
    r.url = next;
    r.redirects += 1;
    if (r.status == 303 or ((r.status == 301 or r.status == 302) and std.mem.eql(u8, r.method[0..r.method_len], "POST"))) {
        @memcpy(r.method[0..3], "GET");
        r.method_len = 3;
        r.body.clearRetainingCapacity();
    }
    r.resp.clearRetainingCapacity();
    r.hdr_end = null;
    r.content_len = null;
    r.chunked = false;
    r.status = 0;
    r.t_first = 0;
    startUrl(r);
    return true;
}

// ---- the C side (http_js.c) ------------------------------------------------------

/// Start a request. Always returns a slot (>= 0) unless all are busy (-1):
/// an immediate failure (bad URL, https, no network) completes
/// asynchronously through bm_http_result like any other.
export fn bm_http_start(url: [*:0]const u8, method: ?[*:0]const u8, headers: ?[*]const u8, headers_len: usize, body: ?[*]const u8, body_len: usize) c_int {
    for (&reqs, 0..) |*r, i| {
        if (r.state != .free) continue;
        const gen = r.gen +% 1;
        r.* = .{};
        r.gen = gen;
        r.t0 = arch.millis();
        const m = if (method) |mp| std.mem.span(mp) else "GET";
        r.method_len = @min(m.len, r.method.len);
        for (m[0..r.method_len], 0..) |ch, k| r.method[k] = std.ascii.toUpper(ch);
        r.state = .dns;
        r.url.appendSlice(gpa, std.mem.span(url)) catch {};
        if (headers) |h| r.headers.appendSlice(gpa, h[0..headers_len]) catch {};
        if (body) |b| r.body.appendSlice(gpa, b[0..body_len]) catch {};
        startUrl(r);
        return @intCast(i);
    }
    serial.print("http: too many in-flight requests, dropping {s}\n", .{url});
    return -1;
}

/// A finished request's result; 0 while it is still running.
export fn bm_http_result(id: c_int, status: *c_int, body: *[*]const u8, len: *usize, err: *?[*:0]const u8) c_int {
    if (id < 0 or id >= MAX) return 0;
    const r = &reqs[@intCast(id)];
    if (r.state != .done) return 0;
    status.* = r.status;
    body.* = r.resp.items.ptr + r.body_start;
    len.* = r.body_len;
    err.* = r.err;
    return 1;
}

export fn bm_http_release(id: c_int) void {
    if (id < 0 or id >= MAX) return;
    const r = &reqs[@intCast(id)];
    closePcb(r);
    r.url.deinit(gpa);
    r.headers.deinit(gpa);
    r.body.deinit(gpa);
    r.out.deinit(gpa);
    r.resp.deinit(gpa);
    const gen = r.gen;
    r.* = .{};
    r.gen = gen;
}

/// Timeouts; called from the main loop after net.poll().
pub fn tick() void {
    const now = arch.millis();
    for (&reqs) |*r| {
        if (r.state == .free or r.state == .done) continue;
        if (r.tls) |t| {
            if (t.done()) {
                tlsFinished(r);
                continue;
            }
            if (now - r.t0 > TIMEOUT_MS) t.abort("timed out");
            continue;
        }
        if (now - r.t0 > TIMEOUT_MS) fail(r, "timed out after {d} ms", .{TIMEOUT_MS});
    }
}
