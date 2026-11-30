//! BerrryIo: the kernel's `std.Io`. Zig 0.17's std.Io is a vtable of ~110
//! slots (files, dirs, net, clocks, random, async, futex). We start from
//! `std.Io.failing` (every slot reports unsupported: EntropyUnavailable,
//! NetworkDown, NoSpaceLeft, ...) and override the slots our drivers back.
//! Implemented so far:
//!   now           real = RTC epoch + PIT millis; awake/boot = PIT millis
//!   random        entropy.fill (ChaCha, never fails)
//!   randomSecure  entropy.fillSecure (fails until 128 bits are credited)
//!   async, concurrent, await, cancel, group*, sleep, futex*, cancel
//!   protection: cooperative fibers (fiber.zig), driven by the main loop
//! std code that takes an `Io` (std.crypto.tls, std.http) runs on `io`.
const std = @import("std");
const arch = @import("arch.zig");
const libc = @import("libc.zig");
const entropy = @import("entropy.zig");
const fiber = @import("fiber.zig");
const Io = std.Io;

const vtable: Io.VTable = blk: {
    var v = Io.failing.vtable.*;
    v.now = now;
    v.random = random;
    v.randomSecure = randomSecure;
    v.async = fiber.async;
    v.concurrent = fiber.concurrent;
    v.await = fiber.await;
    v.cancel = fiber.cancel;
    v.groupAsync = fiber.groupAsync;
    v.groupConcurrent = fiber.groupConcurrent;
    v.groupAwait = fiber.groupAwait;
    v.groupCancel = fiber.groupCancel;
    v.recancel = fiber.recancel;
    v.swapCancelProtection = fiber.swapCancelProtection;
    v.checkCancel = fiber.checkCancel;
    v.sleep = fiber.sleep;
    v.futexWait = fiber.futexWait;
    v.futexWaitUncancelable = fiber.futexWaitUncancelable;
    v.futexWake = fiber.futexWake;
    break :blk v;
};

pub const io: Io = .{ .userdata = null, .vtable = &vtable };

fn now(_: ?*anyopaque, clock: Io.Clock) Io.Timestamp {
    const ms: i96 = switch (clock) {
        .real => libc.realtimeMs(),
        .awake, .boot => @intCast(arch.millis()),
        else => @intCast(arch.millis()), // one CPU, one process, one thread
    };
    return .{ .nanoseconds = ms * std.time.ns_per_ms };
}

fn random(_: ?*anyopaque, buf: []u8) void {
    entropy.fill(buf);
}

fn randomSecure(_: ?*anyopaque, buf: []u8) Io.RandomSecureError!void {
    return entropy.fillSecure(buf);
}
