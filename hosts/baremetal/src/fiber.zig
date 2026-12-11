//! Cooperative fibers for BerrryIo's async/concurrent/await/cancel, groups,
//! sleep and futex slots. One CPU, no preemption: a fiber runs until it
//! blocks in an Io call (sleep, futexWait, await, groupAwait) and then
//! switches back to the scheduler, which is the kernel main loop
//! (`runReady`, once per pass) or a blocking Io call made from the main
//! context (it pumps the fibers and halts until the next IRQ).
//!
//! The context switch is std/Io/fiber.zig's x86_64 one in i386 registers
//! (std only covers aarch64/riscv64/x86_64): save sp/fp/pc of the old
//! context, load the new, every other register is a clobber. On the 64-bit
//! kernels it is a real function instead (`berrry_a64_switch`,
//! `berrry_x64_switch`): on aarch64 std's clobber list leaves out x18, which
//! LLVM allocates freely on freestanding targets, and LLVM kept a live
//! value in x30 across the inline version. A call makes the C ABI say what
//! survives, and the function saves the callee-saved rest itself
//! (aarch64 x18-x30 + d8-d15; x86_64 rbx, r12-r15, MXCSR, x87 CW).
//! Topology is a star: fibers only ever switch to and from the main context.
//!
//! IRQ handlers never touch fibers; a fiber waiting on hardware polls or is
//! woken by the main loop.
const std = @import("std");
const Io = std.Io;
const arch = @import("arch.zig");
const heap = @import("heap.zig");
const vm = @import("vm.zig");

pub const stack_size = 64 * 1024;

const builtin = @import("builtin");
/// Three words everywhere: stack pointer, frame pointer, resume address.
const Context = switch (builtin.cpu.arch) {
    .x86 => extern struct { esp: u32 = 0, ebp: u32 = 0, eip: u32 = 0 },
    .x86_64 => extern struct { rsp: u64 = 0, rbp: u64 = 0, rip: u64 = 0 },
    else => extern struct { sp: u64 = 0, fp: u64 = 0, pc: u64 = 0 },
};
const Switch = extern struct { old: *Context, new: *Context };
const zero_ctx: Context = .{};

extern fn berrry_a64_switch(s: *const Switch) callconv(.c) *const Switch;
extern fn berrry_x64_switch(s: *const Switch) callconv(.c) *const Switch;
const a64_switch_asm = if (builtin.cpu.arch == .aarch64)
    \\.text
    \\.global berrry_a64_switch
    \\.type berrry_a64_switch, %function
    \\berrry_a64_switch:
    \\  sub sp, sp, #176
    \\  stp x18, x19, [sp, #0]
    \\  stp x20, x21, [sp, #16]
    \\  stp x22, x23, [sp, #32]
    \\  stp x24, x25, [sp, #48]
    \\  stp x26, x27, [sp, #64]
    \\  stp x28, x29, [sp, #80]
    \\  str x30, [sp, #96]
    \\  stp d8, d9, [sp, #112]
    \\  stp d10, d11, [sp, #128]
    \\  stp d12, d13, [sp, #144]
    \\  stp d14, d15, [sp, #160]
    \\  ldp x9, x10, [x0]
    \\  mov x11, sp
    \\  adr x12, 1f
    \\  stp x11, x29, [x9]
    \\  str x12, [x9, #16]
    \\  ldp x11, x29, [x10]
    \\  ldr x12, [x10, #16]
    \\  mov sp, x11
    \\  br x12
    \\1:
    \\  ldp x18, x19, [sp, #0]
    \\  ldp x20, x21, [sp, #16]
    \\  ldp x22, x23, [sp, #32]
    \\  ldp x24, x25, [sp, #48]
    \\  ldp x26, x27, [sp, #64]
    \\  ldp x28, x29, [sp, #80]
    \\  ldr x30, [sp, #96]
    \\  ldp d8, d9, [sp, #112]
    \\  ldp d10, d11, [sp, #128]
    \\  ldp d12, d13, [sp, #144]
    \\  ldp d14, d15, [sp, #160]
    \\  add sp, sp, #176
    \\  ret
else if (builtin.cpu.arch == .x86_64)
    // x86_64: the SysV callee-saved set (rbx, rbp, r12-r15) plus the x87
    // control word and MXCSR, then the same three words as everywhere.
    \\.text
    \\.global berrry_x64_switch
    \\.type berrry_x64_switch, @function
    \\berrry_x64_switch:
    \\  push %rbx
    \\  push %r12
    \\  push %r13
    \\  push %r14
    \\  push %r15
    \\  sub $16, %rsp
    \\  stmxcsr 8(%rsp)
    \\  fnstcw (%rsp)
    \\  mov 0(%rdi), %r8
    \\  mov 8(%rdi), %r9
    \\  lea 1f(%rip), %r10
    \\  mov %rsp, 0(%r8)
    \\  mov %rbp, 8(%r8)
    \\  mov %r10, 16(%r8)
    \\  mov 0(%r9), %rsp
    \\  mov 8(%r9), %rbp
    \\  jmp *16(%r9)
    \\1:
    \\  ldmxcsr 8(%rsp)
    \\  fldcw (%rsp)
    \\  add $16, %rsp
    \\  pop %r15
    \\  pop %r14
    \\  pop %r13
    \\  pop %r12
    \\  pop %rbx
    \\  mov %rdi, %rax
    \\  ret
else
    "";
comptime {
    asm (a64_switch_asm);
}

inline fn contextSwitch(s: *const Switch) *const Switch {
    if (comptime builtin.cpu.arch == .aarch64) return berrry_a64_switch(s);
    if (comptime builtin.cpu.arch == .x86_64) return berrry_x64_switch(s);
    return asm volatile (
        \\ movl 0(%%esi), %%eax
        \\ movl 4(%%esi), %%ecx
        \\ movl $0f, %%edx
        \\ movl %%esp, 0(%%eax)
        \\ movl %%ebp, 4(%%eax)
        \\ movl %%edx, 8(%%eax)
        \\ movl 0(%%ecx), %%esp
        \\ movl 4(%%ecx), %%ebp
        \\ jmpl *8(%%ecx)
        \\0:
        : [received] "={esi}" (-> *const Switch),
        : [send] "{esi}" (s),
        : .{ .eax = true, .ecx = true, .edx = true, .ebx = true, .esi = true, .edi = true, .st0 = true, .st1 = true, .st2 = true, .st3 = true, .st4 = true, .st5 = true, .st6 = true, .st7 = true, .fpsr = true, .eflags = true, .dirflag = true, .memory = true });
}

const State = enum { ready, waiting, done };

pub const Fiber = struct {
    ctx: Context = zero_ctx,
    stack: []u8,
    // The pinned block the stack was carved from, and its guard page below
    // the stack (0: no paging, no guard).
    stack_mem: [*]u8 = undefined,
    guard_page: usize = 0,
    state: State = .ready,
    start: ?*const fn (*const anyopaque, *anyopaque) void = null,
    group_start: ?*const fn (*const anyopaque) void = null,
    arg: []u8,
    result: []u8,
    arg_align: std.mem.Alignment,
    result_align: std.mem.Alignment,
    // Blocking: woken at wake_at (ms, 0 = never), by futexWake on wait_ptr,
    // by its future/group finishing, or by a cancel request.
    wake_at: u64 = 0,
    wait_ptr: ?*const u32 = null,
    woken: bool = false,
    cancel_pending: bool = false,
    protection: Io.CancelProtection = .unblocked,
    group: ?*Io.Group = null,
    awaiter: ?*Fiber = null, // fiber blocked in await on us (null: main or nobody)
    // Per-fiber copy of the .wtls block (threads.zig: the wine guest's
    // `_Thread_local` variables), swapped in while this fiber runs.
    tls: ?[]u8 = null,
    // arch.millis() when it was last switched in (threads.zig's time slice).
    ran_at: u64 = 0,
};

var fibers: std.ArrayList(*Fiber) = .empty;
var current: ?*Fiber = null; // null = the main context
var main_ctx: Context = zero_ctx;
var main_cancel_pending = false;
var main_protection: Io.CancelProtection = .unblocked;

pub var stats: struct { spawned: u32 = 0, switches: u64 = 0, live: u32 = 0, fiber_ms: u64 = 0 } = .{};

const gpa = heap.allocator;

// ---- creation ---------------------------------------------------------------

fn create(arg: []const u8, arg_align: std.mem.Alignment, result_len: usize, result_align: std.mem.Alignment) ?*Fiber {
    return createSized(stack_size, arg, arg_align, result_len, result_align);
}

fn createSized(stack_bytes: usize, arg: []const u8, arg_align: std.mem.Alignment, result_len: usize, result_align: std.mem.Alignment) ?*Fiber {
    const f = gpa.create(Fiber) catch return null;
    // Pinned (a page fault runs on this stack, so it never pages out),
    // with an unmapped guard page below it when paging is on (vm.zig).
    // The stack top is rounded down to 16 below.
    const st = allocStack(stack_bytes) orelse {
        gpa.destroy(f);
        return null;
    };
    const stack = st.stack;
    const a = gpa.rawAlloc(@max(arg.len, 1), arg_align, @returnAddress()) orelse {
        freeStack(st.mem, st.guard);
        gpa.destroy(f);
        return null;
    };
    const r = gpa.rawAlloc(@max(result_len, 1), result_align, @returnAddress()) orelse {
        gpa.rawFree(a[0..@max(arg.len, 1)], arg_align, @returnAddress());
        freeStack(st.mem, st.guard);
        gpa.destroy(f);
        return null;
    };
    @memcpy(a[0..arg.len], arg);
    @memset(stack, stack_fill); // for stackUsed()
    f.* = .{ .stack = stack, .stack_mem = st.mem, .guard_page = st.guard, .arg = a[0..arg.len], .result = r[0..result_len], .arg_align = arg_align, .result_align = result_align };
    // First switch "returns" into entry with esp at the stack top (16-aligned)
    // and ebp 0 (ends frame-pointer walks).
    const top = (@intFromPtr(stack.ptr) + stack_bytes - 16) & ~@as(usize, 15);
    f.ctx = switch (builtin.cpu.arch) {
        .x86 => .{ .esp = top, .ebp = 0, .eip = @intFromPtr(&entry) },
        .x86_64 => .{ .rsp = top, .rbp = 0, .rip = @intFromPtr(&entry) },
        else => .{ .sp = top, .fp = 0, .pc = @intFromPtr(&entry) },
    };
    fibers.append(gpa, f) catch {
        destroy(f);
        return null;
    };
    stats.spawned += 1;
    stats.live += 1;
    return f;
}

fn destroy(f: *Fiber) void {
    gpa.rawFree(f.arg.ptr[0..@max(f.arg.len, 1)], f.arg_align, @returnAddress());
    gpa.rawFree(f.result.ptr[0..@max(f.result.len, 1)], f.result_align, @returnAddress());
    freeStack(f.stack_mem, f.guard_page);
    for (fibers.items, 0..) |g, i| if (g == f) {
        _ = fibers.swapRemove(i);
        break;
    };
    gpa.destroy(f);
    stats.live -= 1;
}

const PAGE = 4096;

fn allocStack(n: usize) ?struct { stack: []u8, mem: [*]u8, guard: usize } {
    if (!vm.ok) {
        const p = heap.allocPinned(n) orelse return null;
        return .{ .stack = p[0..n], .mem = p, .guard = 0 };
    }
    const p = heap.allocPinned(n + 2 * PAGE) orelse return null;
    const g = std.mem.alignForward(usize, @intFromPtr(p), PAGE);
    _ = vm.guard(g, true);
    const s: [*]u8 = @ptrFromInt(g + PAGE);
    return .{ .stack = s[0..n], .mem = p, .guard = g };
}

fn freeStack(mem: [*]u8, guard: usize) void {
    if (guard != 0) _ = vm.guard(guard, false);
    heap.free(mem);
}

/// The fault reporter (vm.report): which fiber's stack holds `sp` or
/// `addr`, and whether `addr` is its guard page.
pub fn reportFault(addr: usize, sp: usize) void {
    for (fibers.items, 0..) |f, i| {
        const lo = @intFromPtr(f.stack.ptr);
        const hi = lo + f.stack.len;
        const in_guard = f.guard_page != 0 and addr >= f.guard_page and addr < f.guard_page + PAGE;
        const in_stack = sp >= lo - PAGE and sp < hi;
        if (!in_guard and !in_stack) continue;
        const entry_fn: usize = if (f.start) |x| @intFromPtr(x) else if (f.group_start) |x| @intFromPtr(x) else 0;
        @import("serial.zig").print("    fiber #{d} of {d}{s}: stack {x}-{x} ({d} KiB), entry {x}{s}\n", .{
            i,                         fibers.items.len, if (current == f) " (running)" else "", lo, hi, f.stack.len / 1024, entry_fn,
            if (in_guard) ", STACK OVERFLOW into its guard page" else "",
        });
        return;
    }
    @import("serial.zig").print("    in the {s} (sp {x})\n", .{ if (current == null) "main context" else "running fiber (stack not found)", sp });
}

fn entry() callconv(.naked) noreturn {
    if (comptime builtin.cpu.arch == .aarch64) {
        asm volatile ("mov x30, xzr\nbl berrry_fiber_main");
    } else {
        asm volatile ("call berrry_fiber_main");
    }
}

export fn berrry_fiber_main() callconv(.c) noreturn {
    const f = current.?;
    if (f.start) |s| s(f.arg.ptr, f.result.ptr) else if (f.group_start) |s| s(f.arg.ptr);
    f.state = .done;
    if (f.awaiter) |w| wake(w);
    if (f.group) |g| {
        g.state -= 1;
        if (g.state == 0) wakeGroupWaiters(g);
    }
    yieldToMain();
    unreachable;
}

// ---- fibers outside std.Io's futures ---------------------------------------------

const stack_fill: u8 = 0xa5;

/// A fiber with its own stack size that nobody awaits: the owner polls
/// `finished` from the main loop and frees it with `reap`. http.zig runs
/// each TLS connection on one (std.crypto.tls.Client.init alone keeps two
/// 16 KiB record buffers on the stack, too much for `stack_size`).
/// `ctx` is passed to `start` as is.
pub fn spawn(stack_bytes: usize, start: *const fn (*const anyopaque) void, ctx: *const anyopaque) ?*Fiber {
    const f = createSized(stack_bytes, std.mem.asBytes(&ctx), .of(*const anyopaque), 0, .@"1") orelse return null;
    f.group_start = start;
    return f;
}

pub fn finished(f: *const Fiber) bool {
    return f.state == .done;
}

pub fn reap(f: *Fiber) void {
    std.debug.assert(f.state == .done);
    destroy(f);
}

/// Deepest stack use so far (bytes below the top that no longer hold the
/// fill pattern).
pub fn stackUsed(f: *const Fiber) usize {
    var i: usize = 0;
    while (i < f.stack.len and f.stack[i] == stack_fill) i += 1;
    return f.stack.len - i;
}

// ---- switching ----------------------------------------------------------------

extern var wtls_start: u8;
extern var wtls_end: u8;
var main_tls: []u8 = &.{};

/// The .wtls block (linker.ld): every `_Thread_local` of the wine guest,
/// compiled as a plain global in that section (wine_build.zig). Empty
/// without wine.
pub fn tlsBlock() []u8 {
    const a = @intFromPtr(&wtls_start);
    const b = @intFromPtr(&wtls_end);
    return @as([*]u8, @ptrCast(&wtls_start))[0 .. b - a];
}

fn switchTo(f: *Fiber) void {
    const prev = current;
    current = f;
    stats.switches += 1;
    const blk = tlsBlock();
    if (f.tls) |t| {
        if (main_tls.len != blk.len) main_tls = gpa.alloc(u8, blk.len) catch unreachable;
        @memcpy(main_tls, blk);
        @memcpy(blk, t);
    }
    f.ran_at = arch.millis();
    const s: Switch = .{ .old = &main_ctx, .new = &f.ctx };
    _ = contextSwitch(&s);
    stats.fiber_ms += arch.millis() -% f.ran_at;
    if (f.tls) |t| {
        @memcpy(t, blk);
        @memcpy(blk, main_tls);
    }
    current = prev;
}

// ---- for threads.zig (pthreads on fibers) -------------------------------------

/// 1 for the main context, else the running fiber's address.
pub fn currentId() usize {
    return if (current) |f| @intFromPtr(f) else 1;
}

pub fn currentFiber() ?*Fiber {
    return current;
}

/// Block until *ptr != expected, a wakeWord on ptr, or deadline (ms, 0 =
/// none). A fiber parks; the main context runs the fibers and halts.
pub fn waitWord(ptr: *const u32, expected: u32, deadline: u64) void {
    block(FutexWait{ .ptr = ptr, .expected = expected }, futexChanged, deadline, ptr, false) catch unreachable;
}

pub fn wakeWord(ptr: *const u32, max_waiters: u32) void {
    futexWake(null, ptr, max_waiters);
}

/// Give the other fibers (and the main loop) a turn: a fiber stays ready
/// and switches to main; the main context runs the ready fibers once.
pub fn yieldNow() void {
    if (current) |f| {
        f.state = .ready;
        yieldToMain();
    } else runReady();
}

fn yieldToMain() void {
    const f = current.?;
    const s: Switch = .{ .old = &f.ctx, .new = &main_ctx };
    _ = contextSwitch(&s);
}

fn wake(f: *Fiber) void {
    if (f.state == .waiting) {
        f.woken = true;
        f.state = .ready;
    }
}

fn wakeGroupWaiters(g: *Io.Group) void {
    for (fibers.items) |f| if (f.state == .waiting and f.wait_ptr == groupWord(g)) wake(f);
}

fn groupWord(g: *Io.Group) *const u32 {
    return @ptrCast(&g.state);
}

/// Run every runnable fiber once. Called by the main loop each pass and by
/// blocking calls made from the main context. Frees finished group tasks.
/// Passes repeat while a fiber woke another (up to max_passes, so the main
/// loop still gets its turn when fibers keep each other busy), and only
/// while the fibers have had less time in this call than the main context
/// had since the last one (at least min_share_ms): busy threads that keep
/// yielding to each other (NFS II SE's loader threads under QEMU TCG) took
/// all 64 passes, ~10 s, per main-loop frame.
pub const max_passes = 64;
pub const min_share_ms = 8;
var main_since: u64 = 0;

pub fn runReady() void {
    if (current != null) return;
    const start = arch.millis();
    const share = @max(min_share_ms, start -% main_since);
    defer main_since = arch.millis();
    var pass: u32 = 0;
    while (pass < max_passes) : (pass += 1) {
        const now = arch.millis();
        if (pass > 0 and now -% start >= share) break;
        var ran = false;
        var i: usize = 0;
        while (i < fibers.items.len) : (i += 1) {
            const f = fibers.items[i];
            if (f.state == .waiting and f.wake_at != 0 and now >= f.wake_at) f.state = .ready;
            if (f.state == .ready) {
                switchTo(f);
                ran = true;
            }
        }
        if (!ran) break;
    }
    var i: usize = 0;
    // Group tasks free themselves when they finish (std.Io.Group's contract).
    while (i < fibers.items.len) {
        const f = fibers.items[i];
        if (f.state == .done and f.group != null) {
            destroy(f);
        } else i += 1;
    }
}

pub fn pending() bool {
    for (fibers.items) |f| if (f.state != .done) return true;
    return false;
}

/// Block the current context until `done()` or the timeout or a cancel.
/// In a fiber: park and switch to main. In main: pump fibers and hlt.
fn block(ctx: anytype, comptime done: fn (@TypeOf(ctx)) bool, deadline: u64, wait_ptr: ?*const u32, cancelable: bool) Io.Cancelable!void {
    while (!done(ctx)) {
        if (cancelable) try checkCancelNow();
        if (deadline != 0 and arch.millis() >= deadline) return;
        if (current) |f| {
            f.state = .waiting;
            f.wake_at = deadline;
            f.wait_ptr = wait_ptr;
            f.woken = false;
            yieldToMain();
            f.wait_ptr = null;
            if (wait_ptr != null and f.woken) return; // futex: woken counts as done
        } else {
            runReady();
            if (!done(ctx)) arch.stiHlt();
        }
    }
}

// ---- cancelation --------------------------------------------------------------

fn checkCancelNow() Io.Cancelable!void {
    if (current) |f| {
        if (f.cancel_pending and f.protection == .unblocked) {
            f.cancel_pending = false;
            return error.Canceled;
        }
    } else if (main_cancel_pending and main_protection == .unblocked) {
        main_cancel_pending = false;
        return error.Canceled;
    }
}

fn requestCancel(f: *Fiber) void {
    f.cancel_pending = true;
    wake(f);
}

// ---- std.Io vtable slots -------------------------------------------------------

fn deadlineMs(t: Io.Timeout) u64 {
    return switch (t) {
        .none => 0,
        .duration => |d| arch.millis() + nsToMs(d.raw.nanoseconds),
        .deadline => |d| blk: {
            const now: i96 = switch (d.clock) {
                .real => @as(i96, @import("libc.zig").realtimeMs()) * std.time.ns_per_ms,
                else => @as(i96, arch.millis()) * std.time.ns_per_ms,
            };
            break :blk arch.millis() + nsToMs(d.raw.nanoseconds - now);
        },
    };
}

fn nsToMs(ns: i96) u64 {
    if (ns <= 0) return 1; // already due: wake on the next pass
    return @intCast(@max(1, @divFloor(ns + std.time.ns_per_ms - 1, std.time.ns_per_ms)));
}

pub fn async(_: ?*anyopaque, result: []u8, result_alignment: std.mem.Alignment, context: []const u8, context_alignment: std.mem.Alignment, start: *const fn (*const anyopaque, *anyopaque) void) ?*Io.AnyFuture {
    const f = create(context, context_alignment, result.len, result_alignment) orelse {
        start(context.ptr, result.ptr); // no memory: run it now (allowed by async)
        return null;
    };
    f.start = start;
    return @ptrCast(f);
}

pub fn concurrent(_: ?*anyopaque, result_len: usize, result_alignment: std.mem.Alignment, context: []const u8, context_alignment: std.mem.Alignment, start: *const fn (*const anyopaque, *anyopaque) void) Io.ConcurrentError!*Io.AnyFuture {
    const f = create(context, context_alignment, result_len, result_alignment) orelse return error.ConcurrencyUnavailable;
    f.start = start;
    return @ptrCast(f);
}

fn isDone(f: *Fiber) bool {
    return f.state == .done;
}

pub fn await(_: ?*anyopaque, any_future: *Io.AnyFuture, result: []u8, result_alignment: std.mem.Alignment) void {
    const f: *Fiber = @ptrCast(@alignCast(any_future));
    if (current) |me| f.awaiter = me;
    block(f, isDone, 0, null, false) catch unreachable;
    @memcpy(result, f.result[0..result.len]);
    _ = result_alignment;
    destroy(f);
}

pub fn cancel(ud: ?*anyopaque, any_future: *Io.AnyFuture, result: []u8, result_alignment: std.mem.Alignment) void {
    const f: *Fiber = @ptrCast(@alignCast(any_future));
    if (f.state != .done) requestCancel(f);
    await(ud, any_future, result, result_alignment);
}

const group_token: u8 = 0;

fn groupSpawn(g: *Io.Group, context: []const u8, context_alignment: std.mem.Alignment, start: *const fn (*const anyopaque) void) ?*Fiber {
    const f = create(context, context_alignment, 0, .@"1") orelse return null;
    f.group_start = start;
    f.group = g;
    g.state += 1;
    g.token.store(@constCast(@ptrCast(&group_token)), .release);
    return f;
}

pub fn groupAsync(_: ?*anyopaque, g: *Io.Group, context: []const u8, context_alignment: std.mem.Alignment, start: *const fn (*const anyopaque) void) void {
    if (groupSpawn(g, context, context_alignment, start) == null) start(context.ptr);
}

pub fn groupConcurrent(_: ?*anyopaque, g: *Io.Group, context: []const u8, context_alignment: std.mem.Alignment, start: *const fn (*const anyopaque) void) Io.ConcurrentError!void {
    _ = groupSpawn(g, context, context_alignment, start) orelse return error.ConcurrencyUnavailable;
}

fn groupIdle(g: *Io.Group) bool {
    return g.state == 0;
}

pub fn groupAwait(_: ?*anyopaque, g: *Io.Group, _: *anyopaque) Io.Cancelable!void {
    var canceled = false;
    while (!groupIdle(g)) {
        block(g, groupIdle, 0, groupWord(g), true) catch {
            // Propagate to the members, keep waiting, report at the end.
            canceled = true;
            for (fibers.items) |f| if (f.group == g and f.state != .done) requestCancel(f);
        };
    }
    g.token.store(null, .release);
    if (canceled) return error.Canceled;
}

pub fn groupCancel(_: ?*anyopaque, g: *Io.Group, _: *anyopaque) void {
    for (fibers.items) |f| if (f.group == g and f.state != .done) requestCancel(f);
    while (!groupIdle(g)) block(g, groupIdle, 0, groupWord(g), false) catch unreachable;
    g.token.store(null, .release);
}

pub fn recancel(_: ?*anyopaque) void {
    if (current) |f| f.cancel_pending = true else main_cancel_pending = true;
}

pub fn swapCancelProtection(_: ?*anyopaque, new: Io.CancelProtection) Io.CancelProtection {
    const p = if (current) |f| &f.protection else &main_protection;
    const old = p.*;
    p.* = new;
    return old;
}

pub fn checkCancel(_: ?*anyopaque) Io.Cancelable!void {
    return checkCancelNow();
}

fn never(_: void) bool {
    return false;
}

pub fn sleep(_: ?*anyopaque, t: Io.Timeout) Io.Cancelable!void {
    const d = deadlineMs(t);
    try block({}, never, if (d == 0) std.math.maxInt(u64) else d, null, true);
}

const FutexWait = struct { ptr: *const u32, expected: u32 };
fn futexChanged(w: FutexWait) bool {
    return @as(*const volatile u32, w.ptr).* != w.expected;
}

pub fn futexWait(_: ?*anyopaque, ptr: *const u32, expected: u32, t: Io.Timeout) Io.Cancelable!void {
    try block(FutexWait{ .ptr = ptr, .expected = expected }, futexChanged, deadlineMs(t), ptr, true);
}

pub fn futexWaitUncancelable(_: ?*anyopaque, ptr: *const u32, expected: u32) void {
    block(FutexWait{ .ptr = ptr, .expected = expected }, futexChanged, 0, ptr, false) catch unreachable;
}

pub fn futexWake(_: ?*anyopaque, ptr: *const u32, max_waiters: u32) void {
    var n: u32 = 0;
    for (fibers.items) |f| {
        if (n >= max_waiters) break;
        if (f.state == .waiting and f.wait_ptr == ptr) {
            wake(f);
            n += 1;
        }
    }
}
