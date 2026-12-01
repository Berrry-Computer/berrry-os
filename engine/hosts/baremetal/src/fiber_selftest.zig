//! Boot check of BerrryIo's fiber slots, through the public std.Io API
//! (Io.concurrent, Future.await/cancel, Io.Group, Io.sleep, futexWait/Wake).
//! Logs one line per case; then leaves a heartbeat fiber running that ticks
//! once a second for as long as the kernel runs (the "alive" line counts
//! it), which shows the main loop driving fibers alongside the UI.
const std = @import("std");
const Io = std.Io;
const arch = @import("arch.zig");
const serial = @import("serial.zig");
const fiber = @import("fiber.zig");

var order: [32]u8 = undefined;
var order_len: usize = 0;

fn ticker(io: Io, tag: u8, period_ms: i64) Io.Cancelable!u32 {
    var i: u32 = 0;
    while (i < 3) : (i += 1) {
        try io.sleep(.fromMilliseconds(period_ms), .awake);
        order[order_len] = tag;
        order_len += 1;
    }
    return @intCast(period_ms);
}

var word: u32 = 0;
var pings: u32 = 0;

fn pinger(io: Io, me: u32, rounds: u32) Io.Cancelable!void {
    var r: u32 = 0;
    while (r < rounds) : (r += 1) {
        while (true) {
            const v = @atomicLoad(u32, &word, .acquire);
            if (v == me) break;
            try io.futexWait(u32, &word, v);
        }
        pings += 1;
        @atomicStore(u32, &word, 1 - me, .release);
        io.futexWake(u32, &word, 1);
    }
}

fn longSleep(io: Io) Io.Cancelable!void {
    try io.sleep(.fromSeconds(30), .awake);
}

var group_sum: u32 = 0;

fn groupTask(io: Io, n: u32) Io.Cancelable!void {
    try io.sleep(.fromMilliseconds(5 * n), .awake);
    group_sum += n;
}

pub var heartbeats: u32 = 0;

fn heartbeat(io: Io) Io.Cancelable!void {
    while (true) {
        try io.sleep(.fromSeconds(1), .awake);
        heartbeats += 1;
    }
}

var hb_future: ?Io.Future(Io.Cancelable!void) = null;

pub fn run(io: Io) void {
    // 1. Three concurrent tickers (periods 10/20/30 ms, 3 ticks each): they
    //    interleave, and the whole thing takes ~90 ms, not 180.
    const t0 = arch.millis();
    var a = io.concurrent(ticker, .{ io, 'a', 10 }) catch return fail("concurrent a");
    var b = io.concurrent(ticker, .{ io, 'b', 20 }) catch return fail("concurrent b");
    var cc = io.concurrent(ticker, .{ io, 'c', 30 }) catch return fail("concurrent c");
    const ra = a.await(io) catch 0;
    const rb = b.await(io) catch 0;
    const rc = cc.await(io) catch 0;
    serial.print("fibers: concurrent order={s} results={d},{d},{d} in {d} ms\n", .{ order[0..order_len], ra, rb, rc, arch.millis() - t0 });

    // 2. Futex ping-pong: 2 fibers x 1000 rounds hand a word back and forth.
    const t1 = arch.millis();
    const sw0 = fiber.stats.switches;
    var p0 = io.concurrent(pinger, .{ io, 0, 1000 }) catch return fail("concurrent p0");
    var p1 = io.concurrent(pinger, .{ io, 1, 1000 }) catch return fail("concurrent p1");
    p0.await(io) catch {};
    p1.await(io) catch {};
    serial.print("fibers: futex ping-pong {d} handoffs, {d} switches in {d} ms\n", .{ pings, fiber.stats.switches - sw0, arch.millis() - t1 });

    // 3. Cancel: a fiber sleeping 30 s is canceled after 20 ms.
    const t2 = arch.millis();
    var s = io.concurrent(longSleep, .{io}) catch return fail("concurrent sleep");
    io.sleep(.fromMilliseconds(20), .awake) catch {};
    const res = s.cancel(io);
    serial.print("fibers: cancel -> {s} after {d} ms\n", .{ if (res) |_| "finished" else |e| @errorName(e), arch.millis() - t2 });

    // 4. Group: 4 tasks (5..20 ms) summed, awaited as a whole.
    const t3 = arch.millis();
    var g: Io.Group = .init;
    var n: u32 = 1;
    while (n <= 4) : (n += 1) g.concurrent(io, groupTask, .{ io, n }) catch return fail("group");
    g.await(io) catch {};
    serial.print("fibers: group sum={d} in {d} ms, live={d}\n", .{ group_sum, arch.millis() - t3, fiber.stats.live });

    // 5. Heartbeat left running under the main loop.
    hb_future = io.concurrent(heartbeat, .{io}) catch return fail("heartbeat");
}

fn fail(what: []const u8) void {
    serial.print("fibers: {s}: ConcurrencyUnavailable\n", .{what});
}
