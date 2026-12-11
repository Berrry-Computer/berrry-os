//! Network time: one SNTP (RFC 4330) query once DHCP is bound, so the
//! wall clock is right on machines without a battery-backed RTC (a
//! Raspberry Pi starts at epoch 0) and TLS can check certificate dates.
//! Runs on every arch from net.poll() (lwIP raw UDP, main loop only).
//!
//! Up to 3 tries, 3 s each (DNS re-resolved per try: pool.ntp.org rotates
//! addresses). A reply counts only if it echoes our random transmit
//! timestamp, is a server/broadcast answer from a synchronized clock
//! (LI != 3, stratum 1..15) and is later than FLOOR. When every try fails,
//! the fallback is the Date header of a plain HTTP HEAD (port 80): no
//! UDP needed, same trust as SNTP (none: both are unauthenticated, and a
//! wrong clock fails TLS closed, not open).
//!
//! The clock is stepped once (libc.epoch_at_boot, whole seconds: the
//! error is under 1 s). /vibe/clock.conf (mk-image.sh --ntp):
//!   ntp=HOST      SNTP server (default pool.ntp.org)
//!   ntp=off       no network time
//!   timehttp=HOST fallback host for the Date header (default example.com,
//!                 `off` = none)
const std = @import("std");
const arch = @import("arch.zig");
const serial = @import("serial.zig");
const vfs = @import("vfs.zig");
const libc = @import("libc.zig");
const net = @import("net.zig");
const berrry_io = @import("io.zig");
const entropy = @import("entropy.zig");
const lw = net.lw;

/// 2026-01-01T00:00:00Z: an answer before this is wrong.
pub const FLOOR: i64 = 1767225600;
const NTP_UNIX_DELTA: i64 = 2208988800; // 1900-01-01 -> 1970-01-01
const TRY_MS = 3000;
const TRIES = 3;
const HTTP_MS = 8000;

pub const State = enum { idle, off, dns, wait, http_dns, http_wait, done, failed };
pub var state: State = .idle;
/// How the clock was set ("sntp", "http-date") and by how much it moved.
pub var source: []const u8 = "";
pub var step_ms: i64 = 0;
pub var synced_at_ms: u64 = 0;

var server_buf: [64:0]u8 = @splat(0);
var http_buf: [64:0]u8 = @splat(0);
var tries: u32 = 0;
var t_try: u64 = 0;
var t_send: u64 = 0;
var nonce: [8]u8 = undefined;
var pcb: ?*lw.struct_udp_pcb = null;
var tcp: ?*lw.struct_tcp_pcb = null;
var ip: lw.ip_addr_t = undefined;
var gen: usize = 1;
var hbuf: [1024]u8 = undefined;
var hlen: usize = 0;

fn conf() void {
    @memcpy(server_buf[0.."pool.ntp.org".len], "pool.ntp.org");
    @memcpy(http_buf[0.."example.com".len], "example.com");
    const n = vfs.lookup("/vibe/clock.conf") orelse return;
    var it = std.mem.tokenizeAny(u8, n.data, "\r\n");
    while (it.next()) |line| {
        if (std.mem.startsWith(u8, line, "ntp=")) setName(&server_buf, line[4..]);
        if (std.mem.startsWith(u8, line, "timehttp=")) setName(&http_buf, line[9..]);
    }
}

fn setName(buf: *[64:0]u8, v: []const u8) void {
    const s = std.mem.trim(u8, v, " \t");
    if (s.len >= buf.len) return;
    @memset(buf, 0);
    @memcpy(buf[0..s.len], s);
}

fn name(buf: *const [64:0]u8) []const u8 {
    return std.mem.sliceTo(buf, 0);
}

/// From net.zig once the lease is bound.
pub fn start() void {
    if (state != .idle) return;
    conf();
    if (std.mem.eql(u8, name(&server_buf), "off")) {
        state = .off;
        serial.write("sntp: off (/vibe/clock.conf)\n");
        return;
    }
    nextTry();
}

fn nextTry() void {
    if (tries >= TRIES) return startHttp();
    tries += 1;
    gen +%= 1;
    t_try = arch.millis();
    state = .dns;
    const e = lw.dns_gethostbyname(&server_buf, &ip, dnsFound, @ptrFromInt(gen));
    if (e == lw.ERR_OK) send() else if (e != lw.ERR_INPROGRESS) {
        serial.print("sntp: dns {s}: err {d}\n", .{ name(&server_buf), e });
        state = .wait; // tick() moves on after TRY_MS
    }
}

fn dnsFound(_: [*c]const u8, a: [*c]const lw.ip_addr_t, arg: ?*anyopaque) callconv(.c) void {
    if (@intFromPtr(arg) != gen) return;
    if (state == .dns) {
        if (a == null) {
            serial.print("sntp: could not resolve {s}\n", .{name(&server_buf)});
            state = .wait;
            return;
        }
        ip = a[0];
        send();
    } else if (state == .http_dns) {
        if (a == null) return httpFail("could not resolve");
        ip = a[0];
        httpConnect();
    }
}

fn send() void {
    state = .wait;
    if (pcb == null) {
        pcb = lw.udp_new() orelse return;
        lw.udp_recv(pcb, onRecv, null);
    }
    const p = lw.pbuf_alloc(lw.PBUF_TRANSPORT, 48, lw.PBUF_RAM) orelse return;
    var pkt: [48]u8 = @splat(0);
    pkt[0] = (0 << 6) | (4 << 3) | 3; // LI 0, version 4, mode 3 (client)
    berrry_io.io.randomSecure(&nonce) catch entropy.fill(&nonce);
    @memcpy(pkt[40..48], &nonce); // transmit timestamp: echoed as originate
    _ = lw.pbuf_take(p, &pkt, 48);
    t_send = arch.millis();
    const e = lw.udp_sendto(pcb, p, &ip, 123);
    _ = lw.pbuf_free(p);
    var b: [16]u8 = undefined;
    serial.print("sntp: try {d}: {s} ({s}) err {d}\n", .{ tries, name(&server_buf), net.fmtIp(&b, ip.addr), e });
}

fn onRecv(_: ?*anyopaque, _: ?*lw.struct_udp_pcb, p: ?*lw.struct_pbuf, _: [*c]const lw.ip_addr_t, port: u16) callconv(.c) void {
    const q = p orelse return;
    defer _ = lw.pbuf_free(q);
    if (state != .wait or port != 123 or q.tot_len < 48) return;
    var pkt: [48]u8 = undefined;
    _ = lw.pbuf_copy_partial(q, &pkt, 48, 0);
    const t_recv = arch.millis();
    const li = pkt[0] >> 6;
    const mode = pkt[0] & 7;
    const stratum = pkt[1];
    if (!std.mem.eql(u8, pkt[24..32], &nonce)) return; // not our query
    if (li == 3 or (mode != 4 and mode != 5) or stratum == 0 or stratum > 15) {
        serial.print("sntp: rejected reply (li {d} mode {d} stratum {d})\n", .{ li, mode, stratum });
        state = .wait;
        t_try = 0; // next try now
        return;
    }
    const sec: i64 = std.mem.readInt(u32, pkt[40..44], .big);
    const frac: i64 = std.mem.readInt(u32, pkt[44..48], .big);
    // NTP seconds wrap in 2036 (era 1): times below the floor are era 1.
    var unix = sec - NTP_UNIX_DELTA;
    if (unix < FLOOR) unix += 1 << 32;
    const rtt: i64 = @intCast(t_recv - t_send);
    const server_ms = unix * 1000 + @divFloor(frac * 1000, 1 << 32) + @divFloor(rtt, 2);
    if (!setClock(server_ms, "sntp")) {
        state = .wait;
        t_try = 0;
        return;
    }
    serial.print("sntp: stratum {d}, rtt {d} ms\n", .{ stratum, rtt });
}

/// Step the clock to `ms` (Unix, as of now). False when below FLOOR.
fn setClock(ms: i64, how: []const u8) bool {
    if (@divFloor(ms, 1000) < FLOOR) {
        serial.print("sntp: {s} answer {d} is before the floor, ignored\n", .{ how, @divFloor(ms, 1000) });
        return false;
    }
    const before = libc.realtimeMs();
    const mono: i64 = @intCast(arch.millis());
    libc.epoch_at_boot = @divFloor(ms - mono, 1000);
    step_ms = libc.realtimeMs() - before;
    source = how;
    synced_at_ms = arch.millis();
    state = .done;
    close();
    serial.print("sntp: clock set by {s} to {d} (stepped {d} ms) at boot+{d} ms\n", .{ how, @divFloor(libc.realtimeMs(), 1000), step_ms, synced_at_ms });
    return true;
}

fn close() void {
    if (pcb) |u| lw.udp_remove(u);
    pcb = null;
    if (tcp) |t| {
        lw.tcp_arg(t, null);
        lw.tcp_recv(t, null);
        lw.tcp_err(t, null);
        if (lw.tcp_close(t) != lw.ERR_OK) lw.tcp_abort(t);
    }
    tcp = null;
}

// ---- fallback: the Date header of a plain HTTP HEAD ----------------------------------

fn startHttp() void {
    close();
    if (std.mem.eql(u8, name(&http_buf), "off")) {
        state = .failed;
        serial.write("sntp: no answer, no fallback (timehttp=off); clock not set\n");
        return;
    }
    gen +%= 1;
    t_try = arch.millis();
    hlen = 0;
    state = .http_dns;
    const e = lw.dns_gethostbyname(&http_buf, &ip, dnsFound, @ptrFromInt(gen));
    if (e == lw.ERR_OK) httpConnect() else if (e != lw.ERR_INPROGRESS) httpFail("dns error");
}

fn httpFail(why: []const u8) void {
    close();
    state = .failed;
    serial.print("sntp: no answer; HTTP Date from {s} failed ({s}); clock not set\n", .{ name(&http_buf), why });
}

fn httpConnect() void {
    state = .http_wait;
    const t = lw.tcp_new() orelse return httpFail("tcp_new");
    tcp = t;
    lw.tcp_err(t, onTcpErr);
    lw.tcp_recv(t, onTcpRecv);
    if (lw.tcp_connect(t, &ip, 80, onTcpConnected) != lw.ERR_OK) httpFail("connect");
}

fn onTcpConnected(_: ?*anyopaque, t: ?*lw.struct_tcp_pcb, err: lw.err_t) callconv(.c) lw.err_t {
    if (err != lw.ERR_OK) {
        httpFail("connect");
        return lw.ERR_OK;
    }
    var req: [160]u8 = undefined;
    const s = std.fmt.bufPrint(&req, "HEAD / HTTP/1.0\r\nHost: {s}\r\nUser-Agent: berrry\r\n\r\n", .{name(&http_buf)}) catch unreachable;
    t_send = arch.millis();
    _ = lw.tcp_write(t, s.ptr, @intCast(s.len), lw.TCP_WRITE_FLAG_COPY);
    _ = lw.tcp_output(t);
    return lw.ERR_OK;
}

fn onTcpErr(_: ?*anyopaque, _: lw.err_t) callconv(.c) void {
    tcp = null; // freed by lwIP
    if (state == .http_wait) httpFail("connection error");
}

fn onTcpRecv(_: ?*anyopaque, t: ?*lw.struct_tcp_pcb, p: ?*lw.struct_pbuf, _: lw.err_t) callconv(.c) lw.err_t {
    const q = p orelse {
        if (state == .http_wait) httpFail("closed without a Date header");
        return lw.ERR_OK;
    };
    lw.tcp_recved(t, q.tot_len);
    const room = hbuf.len - hlen;
    const n = lw.pbuf_copy_partial(q, hbuf[hlen..].ptr, @intCast(@min(room, q.tot_len)), 0);
    hlen += n;
    _ = lw.pbuf_free(q);
    if (state != .http_wait) return lw.ERR_OK;
    const head = hbuf[0..hlen];
    if (dateHeader(head)) |d| {
        const rtt: i64 = @intCast(arch.millis() - t_send);
        // Date has whole seconds: +500 ms is the expected truncation.
        if (parseImfDate(d)) |sec| {
            if (!setClock(sec * 1000 + 500 + @divFloor(rtt, 2), "http-date")) httpFail("date before the floor");
        } else httpFail("unparsed Date header");
        return lw.ERR_OK;
    }
    if (std.mem.indexOf(u8, head, "\r\n\r\n") != null or hlen == hbuf.len) httpFail("no Date header");
    return lw.ERR_OK;
}

fn dateHeader(head: []const u8) ?[]const u8 {
    var it = std.mem.splitSequence(u8, head, "\r\n");
    while (it.next()) |line| {
        if (line.len > 5 and std.ascii.eqlIgnoreCase(line[0..5], "date:")) {
            if (it.peek() == null) return null; // the line may be incomplete
            return std.mem.trim(u8, line[5..], " \t");
        }
    }
    return null;
}

/// "Sun, 06 Nov 1994 08:49:37 GMT" (RFC 9110 IMF-fixdate) -> Unix seconds.
pub fn parseImfDate(s: []const u8) ?i64 {
    var it = std.mem.tokenizeAny(u8, s, " ,:");
    _ = it.next() orelse return null; // weekday
    const day = std.fmt.parseInt(i64, it.next() orelse return null, 10) catch return null;
    const mon_s = it.next() orelse return null;
    const year = std.fmt.parseInt(i64, it.next() orelse return null, 10) catch return null;
    const hh = std.fmt.parseInt(i64, it.next() orelse return null, 10) catch return null;
    const mm = std.fmt.parseInt(i64, it.next() orelse return null, 10) catch return null;
    const ss = std.fmt.parseInt(i64, it.next() orelse return null, 10) catch return null;
    const months = [_][]const u8{ "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec" };
    var mon: i64 = 0;
    for (months, 1..) |m, i| {
        if (std.ascii.eqlIgnoreCase(m, mon_s)) mon = @intCast(i);
    }
    if (mon == 0 or day < 1 or day > 31 or hh > 23 or mm > 59 or ss > 60) return null;
    return daysFromCivil(year, mon, day) * 86400 + hh * 3600 + mm * 60 + ss;
}

/// Howard Hinnant's days_from_civil: days since 1970-01-01.
fn daysFromCivil(y0: i64, m: i64, d: i64) i64 {
    const y = if (m <= 2) y0 - 1 else y0;
    const era = @divFloor(y, 400);
    const yoe = y - era * 400;
    const mp = @mod(m + 9, 12);
    const doy = @divFloor(153 * mp + 2, 5) + d - 1;
    const doe = yoe * 365 + @divFloor(yoe, 4) - @divFloor(yoe, 100) + doy;
    return era * 146097 + doe - 719468;
}

/// From net.poll(): timeouts and retries.
pub fn tick() void {
    switch (state) {
        .dns, .wait => if (arch.millis() -% t_try >= TRY_MS or t_try == 0) {
            if (tries >= TRIES) serial.print("sntp: {s}: no answer after {d} tries\n", .{ name(&server_buf), tries });
            nextTry();
        },
        .http_dns, .http_wait => if (arch.millis() - t_try >= HTTP_MS) httpFail("timeout"),
        else => {},
    }
}

test parseImfDate {
    try std.testing.expectEqual(@as(?i64, 784111777), parseImfDate("Sun, 06 Nov 1994 08:49:37 GMT"));
    try std.testing.expectEqual(@as(?i64, 1765459200), parseImfDate("Thu, 11 Dec 2025 13:20:00 GMT"));
}
