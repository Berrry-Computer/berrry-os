//! pthreads on the kernel's cooperative fibers (fiber.zig), for the wine
//! guest: CreateThread, its audio mixer, the futex table behind wasm's
//! atomic wait/notify. docs/berrry-wine.md "Bare metal".
//!
//! One CPU, no preemption. A thread is a fiber with its own stack and its
//! own copy of the .wtls block (the guest's `_Thread_local` state,
//! fiber.zig swaps it). It runs until it blocks (a contended mutex, a cond
//! wait, a sleep, sched_yield) or, at a mutex unlock, once it has run for
//! `slice_ms`: that is the time slice, and wine's serial mode unlocks at the
//! end of every guest slice. The main context (the JS thread) runs the ready
//! fibers once per main-loop pass and whenever it blocks itself.
//!
//! pthread_create here is `berrry_wine_pthread_create` (wine_build.zig maps
//! the guest's calls to it): every other caller in the kernel still gets
//! EAGAIN and does its work inline, as before. Mutexes and conds are real
//! for everyone, but uncontended on the main context they cost what the old
//! no-op stubs did, and with no thread alive a cond wait on main returns at
//! once (nobody could signal it), as the stubs did.
//!
//! Layouts over musl's i386 types (zero = PTHREAD_*_INITIALIZER):
//!   pthread_mutex_t (24 B): kind, owner (fiber.currentId(), 0 = free), count
//!   pthread_mutexattr_t (4 B): kind
//!   pthread_cond_t (48 B): seq, clock id
//!   pthread_condattr_t (4 B): clock id
//!   pthread_attr_t (36 B): stack size (0 = default)
//!   mtx_t (C11, 24 B): as pthread_mutex_t
const std = @import("std");
const arch = @import("arch.zig");
const fiber = @import("fiber.zig");
const heap = @import("heap.zig");
const libc = @import("libc.zig");
const E = libc.E;

/// A thread that has run this long yields at its next mutex unlock.
pub const slice_ms = 8;
// musl's default is 128 KiB, but glibc/Darwin give 8 MiB/512 KiB and the
// wine audio mixer (TinySoundFont rendering) was written against those.
const default_stack = 1024 * 1024;

pub var stats: struct { created: u32 = 0, live: u32 = 0, slices: u64 = 0 } = .{};

const Mutex = extern struct { kind: u32, owner: u32, count: u32 };
const Cond = extern struct { seq: u32, clock: u32 };
const Timespec = libc.Timespec;
comptime {
    libc.time64Export(&__pthread_cond_timedwait_time64, "pthread_cond_timedwait");
}

fn me() u32 {
    return @intCast(fiber.currentId());
}

fn maybeYield() void {
    const f = fiber.currentFiber() orelse return;
    if (arch.millis() -% f.ran_at >= slice_ms) {
        stats.slices += 1;
        fiber.yieldNow();
    }
}

// ---- mutexes ----------------------------------------------------------------------

fn lockN(m: *Mutex, n: u32) void {
    const id = me();
    while (true) {
        const o = @as(*volatile u32, &m.owner).*;
        if (o == 0) {
            m.owner = id;
            m.count = n;
            return;
        }
        if (o == id) { // recursive (or a self-relock the stubs used to allow)
            m.count += n;
            return;
        }
        fiber.waitWord(&m.owner, o, 0);
    }
}

fn release(m: *Mutex) u32 {
    const n = m.count;
    m.count = 0;
    m.owner = 0;
    fiber.wakeWord(&m.owner, 1);
    return n;
}

export fn pthread_mutex_init(m: *Mutex, a: ?*const u32) c_int {
    m.* = .{ .kind = if (a) |p| p.* else 0, .owner = 0, .count = 0 };
    return 0;
}
export fn pthread_mutex_destroy(_: ?*anyopaque) c_int {
    return 0;
}
export fn pthread_mutex_lock(m: *Mutex) c_int {
    lockN(m, 1);
    return 0;
}
export fn pthread_mutex_trylock(m: *Mutex) c_int {
    const o = m.owner;
    if (o != 0 and o != me()) return E.BUSY;
    lockN(m, 1);
    return 0;
}
export fn pthread_mutex_unlock(m: *Mutex) c_int {
    if (m.owner != me() or m.count == 0) return 0; // lenient, as the stubs were
    m.count -= 1;
    if (m.count == 0) {
        _ = release(m);
        maybeYield();
    }
    return 0;
}
export fn pthread_mutexattr_init(a: *u32) c_int {
    a.* = 0;
    return 0;
}
export fn pthread_mutexattr_destroy(_: ?*anyopaque) c_int {
    return 0;
}
export fn pthread_mutexattr_settype(a: *u32, kind: c_int) c_int {
    a.* = @intCast(kind);
    return 0;
}

// C11 (wasm2c's shared-memory lock)
export fn mtx_init(m: *Mutex, _: c_int) c_int {
    m.* = .{ .kind = 0, .owner = 0, .count = 0 };
    return 0; // thrd_success
}
export fn mtx_lock(m: *Mutex) c_int {
    lockN(m, 1);
    return 0;
}
export fn mtx_unlock(m: *Mutex) c_int {
    _ = pthread_mutex_unlock(m);
    return 0;
}
export fn mtx_destroy(_: ?*anyopaque) void {}

// ---- condition variables -------------------------------------------------------------

export fn pthread_condattr_init(a: *u32) c_int {
    a.* = 0;
    return 0;
}
export fn pthread_condattr_destroy(_: ?*anyopaque) c_int {
    return 0;
}
export fn pthread_condattr_setclock(a: *u32, clk: c_int) c_int {
    a.* = @intCast(clk);
    return 0;
}
export fn pthread_cond_init(c: *Cond, a: ?*const u32) c_int {
    c.* = .{ .seq = 0, .clock = if (a) |p| p.* else 0 };
    return 0;
}
export fn pthread_cond_destroy(_: ?*anyopaque) c_int {
    return 0;
}
export fn pthread_cond_signal(c: *Cond) c_int {
    c.seq +%= 1;
    fiber.wakeWord(&c.seq, 1);
    return 0;
}
export fn pthread_cond_broadcast(c: *Cond) c_int {
    c.seq +%= 1;
    fiber.wakeWord(&c.seq, std.math.maxInt(u32));
    return 0;
}

/// deadline: arch.millis() value, 0 = none.
fn condWait(c: *Cond, m: *Mutex, deadline: u64) c_int {
    if (stats.live == 0 and fiber.currentFiber() == null)
        return if (deadline != 0) E.TIMEDOUT else 0; // nobody to signal: the old stubs' answer
    const seq = c.seq;
    const n = if (m.owner == me()) release(m) else 0;
    fiber.waitWord(&c.seq, seq, deadline);
    const timed_out = deadline != 0 and @as(*volatile u32, &c.seq).* == seq and arch.millis() >= deadline;
    if (n != 0) lockN(m, n);
    return if (timed_out) E.TIMEDOUT else 0;
}

export fn pthread_cond_wait(c: *Cond, m: *Mutex) c_int {
    return condWait(c, m, 0);
}
export fn __pthread_cond_timedwait_time64(c: *Cond, m: *Mutex, ts: *const Timespec) c_int {
    const abs_ms: i64 = ts.sec * 1000 + @divFloor(ts.nsec, 1_000_000);
    const now: i64 = @intCast(arch.millis());
    // CLOCK_REALTIME (0) unless the condattr said CLOCK_MONOTONIC (1).
    const clock_now: i64 = if (c.clock == 1) now else libc.realtimeMs();
    const left = abs_ms - clock_now;
    if (left <= 0) {
        maybeYield();
        return E.TIMEDOUT;
    }
    return condWait(c, m, @intCast(now + left));
}

export fn pthread_once(once: *c_int, init: *const fn () callconv(.c) void) c_int {
    if (once.* == 0) {
        once.* = 1;
        init();
    }
    return 0;
}

// ---- threads ---------------------------------------------------------------------------

const Thread = struct {
    start: *const fn (?*anyopaque) callconv(.c) ?*anyopaque,
    arg: ?*anyopaque,
    ret: ?*anyopaque = null,
    done: u32 = 0,
    f: ?*fiber.Fiber = null,
    tls: []u8 = &.{},
};

fn threadMain(arg: *const anyopaque) void {
    // fiber.spawn hands start a pointer to its copy of ctx
    const t: *Thread = @ptrCast(@alignCast(@constCast(@as(*const *const anyopaque, @ptrCast(@alignCast(arg))).*)));
    t.ret = t.start(t.arg);
    t.done = 1;
    stats.live -= 1;
    fiber.wakeWord(&t.done, std.math.maxInt(u32));
}

export fn pthread_attr_init(a: *u32) c_int {
    a.* = 0;
    return 0;
}
export fn pthread_attr_destroy(_: ?*anyopaque) c_int {
    return 0;
}
export fn pthread_attr_setstacksize(a: *u32, n: usize) c_int {
    a.* = @truncate(n);
    return 0;
}

export fn berrry_wine_pthread_create(out: *c_ulong, attr: ?*const u32, start: *const fn (?*anyopaque) callconv(.c) ?*anyopaque, arg: ?*anyopaque) c_int {
    const gpa = heap.allocator;
    const t = gpa.create(Thread) catch return E.AGAIN;
    t.* = .{ .start = start, .arg = arg };
    const blk = fiber.tlsBlock();
    t.tls = gpa.alloc(u8, blk.len) catch {
        gpa.destroy(t);
        return E.AGAIN;
    };
    @memset(t.tls, 0); // every guest thread local starts zero (none has an initializer)
    const stack = if (attr) |a| (if (a.* != 0) a.* else default_stack) else default_stack;
    const f = fiber.spawn(stack, threadMain, t) orelse {
        gpa.free(t.tls);
        gpa.destroy(t);
        return E.AGAIN;
    };
    f.tls = t.tls;
    t.f = f;
    stats.created += 1;
    stats.live += 1;
    @import("serial.zig").print("threads: #{d} stack {d} KiB, {d} live\n", .{ stats.created, stack / 1024, stats.live });
    out.* = @intFromPtr(t);
    return 0;
}

export fn berrry_wine_pthread_join(th: c_ulong, ret: ?*?*anyopaque) c_int {
    const t: *Thread = @ptrFromInt(th);
    while (@as(*volatile u32, &t.done).* == 0) fiber.waitWord(&t.done, 0, 0);
    // It set done just before returning: let it finish switching out.
    while (!fiber.finished(t.f.?)) fiber.yieldNow();
    if (ret) |r| r.* = t.ret;
    fiber.reap(t.f.?);
    const gpa = heap.allocator;
    gpa.free(t.tls);
    gpa.destroy(t);
    return 0;
}

// Everyone else: no threads (callers fall back to doing the work inline).
export fn pthread_create(_: ?*anyopaque, _: ?*const anyopaque, _: ?*const anyopaque, _: ?*anyopaque) c_int {
    return E.AGAIN;
}
export fn pthread_join(_: c_ulong, _: ?*?*anyopaque) c_int {
    return 0;
}
export fn pthread_self() c_ulong {
    return fiber.currentId();
}
export fn pthread_equal(a: c_ulong, b: c_ulong) c_int {
    return @intFromBool(a == b);
}

export fn sched_yield() c_int {
    fiber.yieldNow();
    return 0;
}

/// libc's sleeps from a fiber: park until the deadline instead of halting
/// the CPU (which would stop every other thread and the main loop).
pub fn fiberSleep(ms: u64) bool {
    if (fiber.currentFiber() == null) return false;
    if (ms == 0) {
        fiber.yieldNow();
        return true;
    }
    var w: u32 = 0;
    const until = arch.millis() + ms;
    while (arch.millis() < until) fiber.waitWord(&w, 0, until);
    return true;
}
