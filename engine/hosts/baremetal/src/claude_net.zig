//! TCP and TLS byte streams for the Claude host (ClaudePlatform.net_*):
//! claude_http.c does HTTP/1.1 on top (one request per connection,
//! Connection: close) and turns every DATA event into a fetch "data" event,
//! so an SSE response reaches Claude Code as it arrives.
//!
//! lwIP raw TCP, like http.zig: DNS, connect and the pcb callbacks run in
//! the main loop (net.poll). TLS is tls.zig's Conn, unchanged: CONNECTED is
//! reported once TCP is up, and the first write (the whole request, which
//! is all claude_http.c ever writes) starts the Conn's fiber with it; the
//! handshake follows, decrypted bytes come back through the Sink. A TLS
//! failure is an ERROR event after CONNECTED, which the fetch reports the
//! same way.
//!
//! Events go to a queue that claude_platform.zig delivers from the Claude
//! fiber (inside ClaudePlatform.wait), never from an lwIP callback.
const std = @import("std");
const arch = @import("arch.zig");
const serial = @import("serial.zig");
const heap = @import("heap.zig");
const net = @import("net.zig");
const tls = @import("tls.zig");
const lw = net.lw;

const gpa = heap.allocator;

pub const CONNECTED: c_int = 1;
pub const DATA: c_int = 2;
pub const END: c_int = 3;
pub const ERROR: c_int = 4;

pub const Event = struct {
    sid: c_int,
    kind: c_int,
    data: []u8 = &.{},
    err: ?[:0]u8 = null,

    pub fn deinit(e: *Event) void {
        if (e.data.len > 0) gpa.free(e.data);
        if (e.err) |m| gpa.free(m);
    }
};

pub var events: std.ArrayList(Event) = .empty;
/// Called after every queued event (claude_platform wakes its fiber).
pub var notify: *const fn () void = struct {
    fn f() void {}
}.f;

const State = enum { free, dns, connecting, open, closing };

const Stream = struct {
    state: State = .free,
    gen: u32 = 0,
    sid: c_int = 0,
    secure: bool = false,
    host: [256]u8 = undefined,
    host_len: usize = 0,
    port: u16 = 0,
    ip: lw.ip_addr_t = .{ .addr = 0 },
    pcb: ?*lw.struct_tcp_pcb = null,
    conn: ?*tls.Conn = null,
    out: std.ArrayList(u8) = .empty, // plain: unsent bytes; TLS: the request
    sent: usize = 0,
    ended: bool = false, // END or ERROR reported
    t0: u64 = 0,
    t_conn: u64 = 0,
    rx: usize = 0,

    fn hostSlice(s: *Stream) []const u8 {
        return s.host[0..s.host_len];
    }
};

const MAX = 16;
var streams: [MAX]Stream = @splat(.{});

pub var stats: struct { opened: u32 = 0, rx_bytes: u64 = 0, tx_bytes: u64 = 0 } = .{};

fn push(s: *Stream, kind: c_int, data: []const u8, err: ?[]const u8) void {
    if (s.ended) return;
    if (kind == END or kind == ERROR) {
        s.ended = true;
        serial.print("claude-net: sid {d} {s} {s} after {d} ms, {d} B in, at boot+{d} ms\n", .{ s.sid, s.hostSlice(), if (kind == END) "end" else "error", arch.millis() - s.t0, s.rx, arch.micros() / 1000 });
    }
    var e: Event = .{ .sid = s.sid, .kind = kind };
    if (data.len > 0) e.data = gpa.dupe(u8, data) catch {
        e.kind = ERROR;
        s.ended = true;
        e.err = gpa.dupeSentinel(u8, "out of memory", 0) catch null;
        events.append(gpa, e) catch {};
        notify();
        return;
    };
    if (err) |m| e.err = gpa.dupeSentinel(u8, m, 0) catch null;
    events.append(gpa, e) catch e.deinit();
    notify();
}

fn fail(s: *Stream, comptime f: []const u8, args: anytype) void {
    var b: [200]u8 = undefined;
    const m = std.fmt.bufPrint(&b, f, args) catch "network error";
    serial.print("claude-net: sid {d} {s}:{d}: {s}\n", .{ s.sid, s.hostSlice(), s.port, m });
    push(s, ERROR, &.{}, m);
}

fn find(sid: c_int) ?*Stream {
    for (&streams) |*s| if (s.state != .free and s.sid == sid) return s;
    return null;
}

fn argFor(s: *Stream) ?*anyopaque {
    const slot = (@intFromPtr(s) - @intFromPtr(&streams[0])) / @sizeOf(Stream);
    return @ptrFromInt((((s.gen & 0xffffff) << 8) | slot) + 1);
}
fn streamFor(arg: ?*anyopaque) ?*Stream {
    const v = @intFromPtr(arg) - 1;
    if ((v & 0xff) >= MAX) return null;
    const s = &streams[v & 0xff];
    if (s.state == .free or (s.gen & 0xffffff) != (v >> 8)) return null;
    return s;
}

// ---- ClaudePlatform.net_* (Claude fiber) ----------------------------------------

pub fn connect(sid: c_int, host: []const u8, port: u16, secure: bool) bool {
    var slot: ?*Stream = null;
    for (&streams) |*s| if (s.state == .free) {
        slot = s;
        break;
    };
    const s = slot orelse return false;
    const gen = s.gen +% 1;
    s.* = .{ .state = .dns, .gen = gen, .sid = sid, .secure = secure, .port = port, .t0 = arch.millis() };
    stats.opened += 1;
    if (host.len == 0 or host.len >= s.host.len) {
        fail(s, "bad host", .{});
        return true;
    }
    @memcpy(s.host[0..host.len], host);
    s.host_len = host.len;
    s.host[host.len] = 0;
    if (!net.up()) {
        fail(s, "network is down (no DHCP lease)", .{});
        return true;
    }
    if (secure) tls.ensureRoots() catch |e| {
        fail(s, "TLS roots failed to load: {s}", .{@errorName(e)});
        return true;
    };
    const e = lw.dns_gethostbyname(@ptrCast(&s.host), &s.ip, dnsFound, argFor(s));
    if (e == lw.ERR_OK) {
        tcpConnect(s);
    } else if (e != lw.ERR_INPROGRESS) {
        fail(s, "could not resolve host {s} (dns err {d})", .{ s.hostSlice(), e });
    }
    return true;
}

pub fn write(sid: c_int, bytes: []const u8) isize {
    const s = find(sid) orelse return -1;
    if (s.state != .open or s.ended) return -1;
    if (s.secure) {
        // One request per connection: the first write starts the TLS fiber.
        if (s.conn != null) return -1;
        s.out.appendSlice(gpa, bytes) catch return -1;
        s.conn = tls.Conn.create(s.pcb.?, s.hostSlice(), s.out.items, .{ .ctx = s, .plain = tlsPlain }) catch return -1;
        stats.tx_bytes += bytes.len;
        return @intCast(bytes.len);
    }
    s.out.appendSlice(gpa, bytes) catch return -1;
    stats.tx_bytes += bytes.len;
    pump(s);
    return @intCast(bytes.len);
}

pub fn close(sid: c_int) void {
    const s = find(sid) orelse return;
    s.sid = -1; // events still queued for it are dropped by the platform
    s.ended = true;
    if (s.conn) |c| {
        // The fiber owns the Conn until it unwinds; poll() reaps it.
        if (!c.done()) c.abort("closed");
        detachPcb(s, false);
        s.state = .closing;
        return;
    }
    detachPcb(s, false);
    release(s);
}

/// Reap finished TLS connections and report their outcome (Claude fiber,
/// before it waits). True while a TLS fiber is still running (the caller
/// then waits with a short timeout: a fiber that finishes wakes nobody).
pub fn poll() bool {
    var busy = false;
    for (&streams) |*s| {
        const c = s.conn orelse continue;
        if (!c.done()) {
            busy = true;
            continue;
        }
        if (c.t_handshake > 0) serial.print("claude-net: TLS {s} {s} with {s}, handshake {d} ms, {d} B in, stack peak {d} KB\n", .{
            c.version, c.cipher, s.hostSlice(), c.t_handshake - c.t_start, s.rx, c.stack_used / 1024,
        });
        switch (c.outcome) {
            .running => {},
            .ok, .eof => push(s, END, &.{}, null),
            .failed => push(s, ERROR, &.{}, c.msg),
        }
        c.destroy();
        s.conn = null;
        detachPcb(s, false);
        if (s.state == .closing) release(s) else s.state = .open;
    }
    return busy;
}

fn release(s: *Stream) void {
    s.out.deinit(gpa);
    const gen = s.gen;
    s.* = .{ .gen = gen };
}

fn detachPcb(s: *Stream, abort: bool) void {
    const p = s.pcb orelse return;
    lw.tcp_arg(p, null);
    lw.tcp_recv(p, null);
    lw.tcp_sent(p, null);
    lw.tcp_err(p, null);
    if (abort or lw.tcp_close(p) != lw.ERR_OK) lw.tcp_abort(p);
    s.pcb = null;
}

// ---- lwIP side (main loop) ----------------------------------------------------------

fn dnsFound(_: [*c]const u8, ip: [*c]const lw.ip_addr_t, arg: ?*anyopaque) callconv(.c) void {
    const s = streamFor(arg) orelse return;
    if (s.state != .dns) return;
    if (ip == null) return fail(s, "could not resolve host {s}", .{s.hostSlice()});
    s.ip = ip[0];
    tcpConnect(s);
}

fn tcpConnect(s: *Stream) void {
    const p = lw.tcp_new() orelse return fail(s, "out of memory (tcp_new)", .{});
    s.pcb = p;
    lw.tcp_arg(p, argFor(s));
    lw.tcp_err(p, onErr);
    lw.tcp_recv(p, onRecv);
    lw.tcp_sent(p, onSent);
    s.state = .connecting;
    const e = lw.tcp_connect(p, &s.ip, s.port, onConnected);
    if (e != lw.ERR_OK) {
        detachPcb(s, true);
        fail(s, "connect failed (err {d})", .{e});
    }
}

fn onConnected(arg: ?*anyopaque, _: ?*lw.struct_tcp_pcb, err: lw.err_t) callconv(.c) lw.err_t {
    const s = streamFor(arg) orelse return lw.ERR_OK;
    if (err != lw.ERR_OK) {
        detachPcb(s, true);
        fail(s, "connect failed (err {d})", .{err});
        return lw.ERR_ABRT;
    }
    s.state = .open;
    s.t_conn = arch.millis();
    var b: [16]u8 = undefined;
    serial.print("claude-net: sid {d} {s}:{d} ({s}) connected in {d} ms\n", .{ s.sid, s.hostSlice(), s.port, net.fmtIp(&b, s.ip.addr), s.t_conn - s.t0 });
    push(s, CONNECTED, &.{}, null);
    return lw.ERR_OK;
}

fn pump(s: *Stream) void {
    const p = s.pcb orelse return;
    while (s.sent < s.out.items.len) {
        const room: usize = p.snd_buf;
        if (room == 0) break;
        const n: u16 = @intCast(@min(room, s.out.items.len - s.sent, 0xffff));
        const e = lw.tcp_write(p, s.out.items.ptr + s.sent, n, lw.TCP_WRITE_FLAG_COPY);
        if (e == lw.ERR_MEM) break;
        if (e != lw.ERR_OK) return fail(s, "send failed (err {d})", .{e});
        s.sent += n;
    }
    _ = lw.tcp_output(p);
    if (s.sent == s.out.items.len) {
        s.out.clearRetainingCapacity();
        s.sent = 0;
    }
}

fn onSent(arg: ?*anyopaque, _: ?*lw.struct_tcp_pcb, _: u16) callconv(.c) lw.err_t {
    const s = streamFor(arg) orelse return lw.ERR_OK;
    if (s.conn != null) {
        s.conn.?.bump(); // send room for the TLS fiber
    } else pump(s);
    return lw.ERR_OK;
}

fn onErr(arg: ?*anyopaque, err: lw.err_t) callconv(.c) void {
    const s = streamFor(arg) orelse return;
    s.pcb = null; // freed by lwIP
    const what: []const u8 = switch (err) {
        lw.ERR_RST => "connection reset",
        lw.ERR_ABRT => "connection aborted",
        lw.ERR_TIMEOUT => "connection timed out",
        else => "connection error",
    };
    if (s.conn) |c| return c.abort(what);
    if (s.state == .connecting) {
        var b: [16]u8 = undefined;
        return fail(s, "{s} ({s}:{d}, err {d})", .{ what, net.fmtIp(&b, s.ip.addr), s.port, err });
    }
    fail(s, "{s} (err {d})", .{ what, err });
}

fn onRecv(arg: ?*anyopaque, pcb: ?*lw.struct_tcp_pcb, p: ?*lw.struct_pbuf, _: lw.err_t) callconv(.c) lw.err_t {
    const s = streamFor(arg) orelse {
        if (p) |q| _ = lw.pbuf_free(q);
        return lw.ERR_OK;
    };
    if (s.conn) |c| {
        const q = p orelse {
            c.finReceived();
            return lw.ERR_OK;
        };
        s.rx += q.tot_len;
        stats.rx_bytes += q.tot_len;
        c.received(q) catch {
            _ = lw.pbuf_free(q);
            c.abort("out of memory");
            detachPcb(s, true);
            return lw.ERR_ABRT;
        };
        _ = lw.pbuf_free(q);
        return lw.ERR_OK;
    }
    const q0 = p orelse {
        push(s, END, &.{}, null); // FIN
        return lw.ERR_OK;
    };
    const total: usize = q0.tot_len;
    const buf = gpa.alloc(u8, total) catch {
        _ = lw.pbuf_free(q0);
        detachPcb(s, true);
        fail(s, "out of memory", .{});
        return lw.ERR_ABRT;
    };
    defer gpa.free(buf);
    var off: usize = 0;
    var q: ?*lw.struct_pbuf = q0;
    while (q) |b| : (q = b.next) {
        const bytes: [*]const u8 = @ptrCast(b.payload);
        @memcpy(buf[off..][0..b.len], bytes[0..b.len]);
        off += b.len;
    }
    s.rx += total;
    stats.rx_bytes += total;
    push(s, DATA, buf, null);
    lw.tcp_recved(pcb, @intCast(total));
    _ = lw.pbuf_free(q0);
    return lw.ERR_OK;
}

/// Decrypted bytes from a TLS fiber (tls.Sink).
fn tlsPlain(ctx: *anyopaque, bytes: []const u8) error{ TooLarge, OutOfMemory }!tls.Feed {
    const s: *Stream = @ptrCast(@alignCast(ctx));
    push(s, DATA, bytes, null);
    return .more;
}
