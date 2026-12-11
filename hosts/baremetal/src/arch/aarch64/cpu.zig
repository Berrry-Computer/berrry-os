//! aarch64 CPU plumbing at EL1: exception vectors, the interrupt controller
//! (GICv2 on QEMU virt and the Pi 4's GIC-400; the BCM2836 per-core
//! controller on the Pi 3), the generic timer (the millisecond clock and a
//! 1 kHz tick), the MMU (identity map: RAM normal write-back, MMIO device)
//! and the PL011 UART. start.zig gets here from EL3/EL2/EL1, whatever the
//! loader used; the board (board_virt.zig / board_pi.zig) supplies the
//! addresses and the devices.
const std = @import("std");
const serial = @import("../../serial.zig");
const entropy = @import("../../entropy.zig");
const build_options = @import("build_options");

pub const board = switch (build_options.board) {
    .virt => @import("board_virt.zig"),
    .raspi3, .raspi4 => @import("board_pi.zig"),
    else => @compileError("aarch64 needs -Dboard=virt|raspi3|raspi4"),
};

// ---- interrupts on/off ---------------------------------------------------------

pub inline fn cli() void {
    asm volatile ("msr daifset, #2" ::: .{ .memory = true });
}
pub inline fn sti() void {
    asm volatile ("msr daifclr, #2" ::: .{ .memory = true });
}
pub inline fn irqSave() bool {
    const daif = asm volatile ("mrs %[d], daif"
        : [d] "=r" (-> u64),
    );
    cli();
    return daif & (1 << 7) == 0;
}
pub inline fn irqRestore(was_on: bool) void {
    if (was_on) sti();
}
/// Wait for an interrupt, then take it: WFI wakes on a pending IRQ even
/// while PSTATE.I masks it, so nothing that arrives before the WFI is lost.
pub inline fn stiHlt() void {
    asm volatile ("wfi\nmsr daifclr, #2" ::: .{ .memory = true });
}
pub fn halt() noreturn {
    while (true) {
        cli();
        asm volatile ("wfi");
    }
}

inline fn isb() void {
    asm volatile ("isb" ::: .{ .memory = true });
}
inline fn dsb() void {
    asm volatile ("dsb sy" ::: .{ .memory = true });
}

// ---- generic timer: the clock ---------------------------------------------------

var cnt_freq: u64 = 0;
var cnt_per_ms: u64 = 1;
var cnt_base: u64 = 0;
var tick_step: u64 = 0;
var ticks_ms: u64 = 0;

pub inline fn cycles() u64 {
    return asm volatile ("isb\nmrs %[c], cntvct_el0"
        : [c] "=r" (-> u64),
    );
}
/// Counter ticks per ms (the boot marks' "TSC" rate).
pub fn tscPerMs() u64 {
    return cnt_per_ms;
}
/// Milliseconds since boot, from the counter (exact; the IRQ tick only
/// wakes the main loop).
pub fn millis() u64 {
    if (cnt_freq == 0) return 0;
    return (cycles() - cnt_base) / cnt_per_ms;
}
pub fn micros() u64 {
    if (cnt_freq == 0) return 0;
    return (cycles() - cnt_base) * 1000 / cnt_per_ms;
}
pub fn ticks() u64 {
    return millis();
}

fn timerInit() void {
    cnt_freq = asm volatile ("mrs %[f], cntfrq_el0"
        : [f] "=r" (-> u64),
    );
    if (cnt_freq == 0) cnt_freq = board.counter_hz_fallback;
    cnt_per_ms = @max(cnt_freq / 1000, 1);
    cnt_base = cycles();
    tick_step = cnt_per_ms;
    asm volatile ("msr cntv_cval_el0, %[v]"
        :
        : [v] "r" (cnt_base + tick_step),
    );
    asm volatile ("msr cntv_ctl_el0, %[v]"
        :
        : [v] "r" (@as(u64, 1)), // enabled, not masked
    );
    isb();
}

fn timerTick() void {
    ticks_ms += 1;
    // Next deadline one step after the previous one; if we fell behind
    // (a long IRQs-off stretch), one step from now.
    var cval = asm volatile ("mrs %[v], cntv_cval_el0"
        : [v] "=r" (-> u64),
    );
    cval += tick_step;
    const now = cycles();
    if (cval <= now) cval = now + tick_step;
    asm volatile ("msr cntv_cval_el0, %[v]"
        :
        : [v] "r" (cval),
    );
}

// ---- interrupt controller ---------------------------------------------------------

const TIMER_PPI = 27; // EL1 virtual timer

pub const IrqHandler = *const fn () void;
var irq_handlers: [128]?IrqHandler = @splat(null);

const mmio = @import("../../mmio.zig");

fn gicInit() void {
    if (board.gic) |g| {
        const d = g.dist;
        const cpu = g.cpu;
        mmio.w32(d + 0x000, 0); // GICD_CTLR off while configuring
        const lines = ((mmio.r32(d + 0x004) & 0x1f) + 1) * 32;
        var i: usize = 0;
        while (i < lines) : (i += 32) {
            mmio.w32(d + 0x180 + i / 8, 0xffff_ffff); // ICENABLER: all off
            mmio.w32(d + 0x080 + i / 8, 0xffff_ffff); // IGROUPR: group 1 (RAZ/WI when not secure)
        }
        i = 0;
        while (i < lines) : (i += 4) mmio.w32(d + 0x400 + i, 0xa0a0_a0a0); // priorities
        i = 32;
        while (i < lines) : (i += 4) mmio.w32(d + 0x800 + i, 0x0101_0101); // SPIs -> CPU 0
        mmio.w32(d + 0x100, 1 << TIMER_PPI); // ISENABLER0: the timer PPI
        mmio.w32(d + 0x000, 3); // both groups
        mmio.w32(cpu + 0x004, 0xf0); // GICC_PMR: everything above 0xf0
        // GICC_CTLR: both groups, as IRQ; AckCtl (bit 2) so that a Secure
        // view (QEMU's GIC takes hvf's accesses as Secure) acknowledges group
        // 1 too, instead of IAR answering 1022 forever. Ignored when Non-secure.
        mmio.w32(cpu + 0x000, 7);
    } else if (board.local_intc) |l| {
        // BCM2836 per-core controller (Pi 3): core 0's virtual timer -> IRQ.
        mmio.w32(l + 0x40, 1 << 3); // CNTVIRQ
    }
}

/// Route SPI `irq` (GIC INTID) to `h` and unmask it.
pub fn setIrqHandler(irq: u32, h: IrqHandler) void {
    irq_handlers[irq] = h;
    if (board.gic) |g| mmio.w32(g.dist + 0x100 + (irq / 32) * 4, @as(u32, 1) << @intCast(irq % 32));
}

fn handleIrq() void {
    if (board.gic) |g| {
        while (true) {
            const iar = mmio.r32(g.cpu + 0x00c);
            const id = iar & 0x3ff;
            if (id >= 1020) return; // spurious: nothing pending
            entropy.irqEvent(@truncate(id));
            if (id == TIMER_PPI) timerTick() else if (id < irq_handlers.len) {
                if (irq_handlers[id]) |h| h();
            }
            mmio.w32(g.cpu + 0x010, iar); // EOIR
        }
    } else if (board.local_intc) |l| {
        const src = mmio.r32(l + 0x60);
        if (src & (1 << 3) != 0) {
            entropy.irqEvent(0);
            timerTick();
        }
    }
}

// ---- exception vectors -----------------------------------------------------------

/// What the vector stub saves, lowest address first.
pub const Frame = extern struct {
    x: [31]u64,
    elr: u64,
    spsr: u64,
    fpsr: u64,
    fpcr: u64,
    _pad: u64,
    q: [32]u128,
};
comptime {
    std.debug.assert(@sizeOf(Frame) == 800);
}

// 16 entries x 0x80: (current EL with SP0, current EL with SPx, lower EL
// AArch64, lower EL AArch32) x (sync, IRQ, FIQ, SError). Each saves x0/x1,
// puts its index in x0 and joins the common path, which saves the rest
// (FP/SIMD too: Zig and C use q registers in ordinary code) and calls
// aarch64_exception(index, frame).
comptime {
    var s: []const u8 =
        \\.section .text.vectors, "ax"
        \\.balign 2048
        \\.global berrry_vectors
        \\berrry_vectors:
        \\
    ;
    for (0..16) |v| {
        s = s ++ std.fmt.comptimePrint(
            \\.balign 128
            \\  sub sp, sp, #800
            \\  stp x0, x1, [sp, #0]
            \\  mov x0, #{d}
            \\  b berrry_exc_common
            \\
        , .{v});
    }
    s = s ++
        \\.section .text
        \\berrry_exc_common:
        \\  stp x2, x3, [sp, #16]
        \\  stp x4, x5, [sp, #32]
        \\  stp x6, x7, [sp, #48]
        \\  stp x8, x9, [sp, #64]
        \\  stp x10, x11, [sp, #80]
        \\  stp x12, x13, [sp, #96]
        \\  stp x14, x15, [sp, #112]
        \\  stp x16, x17, [sp, #128]
        \\  stp x18, x19, [sp, #144]
        \\  stp x20, x21, [sp, #160]
        \\  stp x22, x23, [sp, #176]
        \\  stp x24, x25, [sp, #192]
        \\  stp x26, x27, [sp, #208]
        \\  stp x28, x29, [sp, #224]
        \\  mrs x2, elr_el1
        \\  stp x30, x2, [sp, #240]
        \\  mrs x2, spsr_el1
        \\  mrs x3, fpsr
        \\  stp x2, x3, [sp, #256]
        \\  mrs x2, fpcr
        \\  str x2, [sp, #272]
        \\  add x2, sp, #288
        \\  stp q0, q1, [x2, #0]
        \\  stp q2, q3, [x2, #32]
        \\  stp q4, q5, [x2, #64]
        \\  stp q6, q7, [x2, #96]
        \\  stp q8, q9, [x2, #128]
        \\  stp q10, q11, [x2, #160]
        \\  stp q12, q13, [x2, #192]
        \\  stp q14, q15, [x2, #224]
        \\  stp q16, q17, [x2, #256]
        \\  stp q18, q19, [x2, #288]
        \\  stp q20, q21, [x2, #320]
        \\  stp q22, q23, [x2, #352]
        \\  stp q24, q25, [x2, #384]
        \\  stp q26, q27, [x2, #416]
        \\  stp q28, q29, [x2, #448]
        \\  stp q30, q31, [x2, #480]
        \\  mov x1, sp
        \\  mov x29, xzr
        \\  bl aarch64_exception
        \\  add x2, sp, #288
        \\  ldp q0, q1, [x2, #0]
        \\  ldp q2, q3, [x2, #32]
        \\  ldp q4, q5, [x2, #64]
        \\  ldp q6, q7, [x2, #96]
        \\  ldp q8, q9, [x2, #128]
        \\  ldp q10, q11, [x2, #160]
        \\  ldp q12, q13, [x2, #192]
        \\  ldp q14, q15, [x2, #224]
        \\  ldp q16, q17, [x2, #256]
        \\  ldp q18, q19, [x2, #288]
        \\  ldp q20, q21, [x2, #320]
        \\  ldp q22, q23, [x2, #352]
        \\  ldp q24, q25, [x2, #384]
        \\  ldp q26, q27, [x2, #416]
        \\  ldp q28, q29, [x2, #448]
        \\  ldp q30, q31, [x2, #480]
        \\  ldr x2, [sp, #272]
        \\  msr fpcr, x2
        \\  ldp x2, x3, [sp, #256]
        \\  msr spsr_el1, x2
        \\  msr fpsr, x3
        \\  ldp x30, x2, [sp, #240]
        \\  msr elr_el1, x2
        \\  ldp x0, x1, [sp, #0]
        \\  ldp x2, x3, [sp, #16]
        \\  ldp x4, x5, [sp, #32]
        \\  ldp x6, x7, [sp, #48]
        \\  ldp x8, x9, [sp, #64]
        \\  ldp x10, x11, [sp, #80]
        \\  ldp x12, x13, [sp, #96]
        \\  ldp x14, x15, [sp, #112]
        \\  ldp x16, x17, [sp, #128]
        \\  ldp x18, x19, [sp, #144]
        \\  ldp x20, x21, [sp, #160]
        \\  ldp x22, x23, [sp, #176]
        \\  ldp x24, x25, [sp, #192]
        \\  ldp x26, x27, [sp, #208]
        \\  ldp x28, x29, [sp, #224]
        \\  add sp, sp, #800
        \\  eret
        \\
    ;
    asm (s);
}
extern const berrry_vectors: u8;

const kinds = [4][]const u8{ "sync", "IRQ", "FIQ", "SError" };
const origins = [4][]const u8{ "EL1/SP0", "EL1", "EL0 a64", "EL0 a32" };

export fn aarch64_exception(index: u64, f: *Frame) callconv(.c) void {
    const kind = index & 3;
    if (kind == 1 or kind == 2) return handleIrq();
    const esr = asm volatile ("mrs %[r], esr_el1"
        : [r] "=r" (-> u64),
    );
    const far = asm volatile ("mrs %[r], far_el1"
        : [r] "=r" (-> u64),
    );
    serial.print("\n*** CPU EXCEPTION {s} from {s}: ESR={x} (EC {x}) ELR={x} FAR={x} SPSR={x}\n", .{ kinds[kind], origins[index >> 2], esr, esr >> 26, f.elr, far, f.spsr });
    var i: usize = 0;
    while (i < 31) : (i += 4) {
        serial.print("    x{d}={x} x{d}={x} x{d}={x} x{d}={x}\n", .{ i, f.x[i], i + 1, if (i + 1 < 31) f.x[i + 1] else 0, i + 2, if (i + 2 < 31) f.x[i + 2] else 0, i + 3, if (i + 3 < 31) f.x[i + 3] else 0 });
    }
    // Frame-pointer walk from the faulting frame.
    var fp: u64 = f.x[29];
    var n: u32 = 0;
    serial.print("    at {x}\n    at {x}\n", .{ f.elr, f.x[30] });
    while (fp >= 0x1000 and fp % 8 == 0 and n < 16) : (n += 1) {
        const frame: [*]const u64 = @ptrFromInt(fp);
        if (frame[1] == 0) break;
        serial.print("    at {x}\n", .{frame[1]});
        if (frame[0] <= fp) break;
        fp = frame[0];
    }
    halt();
}

// ---- MMU: identity map ----------------------------------------------------------

// 4 KiB granule, 32-bit VA (T0SZ = 32), walk starts at level 1: four L1
// entries, each a table of 512 x 2 MiB L2 blocks, so every 2 MiB of the
// first 4 GiB picks normal (RAM) or device (MMIO) memory.
var l1: [512]u64 align(4096) = undefined;
var l2: [4][512]u64 align(4096) = undefined;

const ATTR_DEVICE: u64 = 0; // MAIR index 0: Device-nGnRnE
const ATTR_NORMAL: u64 = 1; // MAIR index 1: Normal, inner/outer write-back
const ATTR_NC: u64 = 2; // MAIR index 2: Normal, non-cacheable (shared framebuffers)
const MAIR: u64 = 0x00 | (0xff << 8) | (0x44 << 16);

fn blockDesc(pa: u64, attr: u64) u64 {
    const af: u64 = 1 << 10;
    const block: u64 = 1;
    return switch (attr) {
        ATTR_DEVICE => pa | block | af | (ATTR_DEVICE << 2) | (1 << 53) | (1 << 54), // PXN UXN
        else => pa | block | af | (attr << 2) | (3 << 8), // inner shareable
    };
}

/// Called by start.zig before kmain, MMU and D-cache still off: data
/// accesses are Device memory, so only aligned stores here.
export fn berrry_mmu_init() callconv(.c) void {
    var gib: usize = 0;
    while (gib < 4) : (gib += 1) {
        var i: usize = 0;
        while (i < 512) : (i += 1) {
            const pa: u64 = (@as(u64, gib) << 30) | (@as(u64, i) << 21);
            const v: *volatile u64 = &l2[gib][i];
            v.* = blockDesc(pa, if (board.isRam(pa)) ATTR_NORMAL else ATTR_DEVICE);
        }
        const t: *volatile u64 = &l1[gib];
        t.* = @intFromPtr(&l2[gib]) | 3; // table
    }
    var i: usize = 4;
    while (i < 512) : (i += 1) {
        const t: *volatile u64 = &l1[i];
        t.* = 0;
    }
    const mmfr0 = asm volatile ("mrs %[r], id_aa64mmfr0_el1"
        : [r] "=r" (-> u64),
    );
    const ips: u64 = @min(mmfr0 & 0xf, 2); // 32/36/40-bit PA, all we need
    // T0SZ=32, IRGN0=WB, ORGN0=WB, SH0=inner, TG0=4K, EPD1 (no TTBR1 walks), IPS.
    const tcr: u64 = 32 | (1 << 8) | (1 << 10) | (3 << 12) | (0 << 14) | (1 << 23) | (ips << 32);
    asm volatile (
        \\dsb sy
        \\msr mair_el1, %[mair]
        \\msr tcr_el1, %[tcr]
        \\msr ttbr0_el1, %[ttbr]
        \\isb
        \\tlbi vmalle1
        \\ic iallu
        \\dsb sy
        \\isb
        \\mrs x9, sctlr_el1
        \\orr x9, x9, #(1 << 0)
        \\orr x9, x9, #(1 << 2)
        \\orr x9, x9, #(1 << 12)
        \\bic x9, x9, #(1 << 1)
        \\msr sctlr_el1, x9
        \\isb
        :
        : [mair] "r" (MAIR),
          [tcr] "r" (tcr),
          [ttbr] "r" (@intFromPtr(&l1)),
        : .{ .x9 = true, .memory = true });
}

/// Remap [base, base + size) (2 MiB granular) as normal non-cacheable: a
/// framebuffer another bus master reads (the Pi's VideoCore).
pub fn mapUncached(base: usize, size: usize) void {
    var a = base & ~@as(usize, (2 << 20) - 1);
    while (a < base + size and a < (4 << 30)) : (a += 2 << 20) {
        l2[a >> 30][(a >> 21) & 511] = blockDesc(a, ATTR_NC);
    }
    asm volatile (
        \\dsb ishst
        \\tlbi vmalle1
        \\dsb ish
        \\isb
        ::: .{ .memory = true });
}

/// Clean (write back) the data cache over [p, p + n): before a device reads
/// memory we wrote (the Pi mailbox).
pub fn cacheClean(p: usize, n: usize) void {
    var a = p & ~@as(usize, 63);
    while (a < p + n) : (a += 64) asm volatile ("dc cvac, %[a]"
        :
        : [a] "r" (a),
        : .{ .memory = true });
    dsb();
}
/// Clean + invalidate: after a device wrote memory we are about to read.
pub fn cacheInvalidate(p: usize, n: usize) void {
    var a = p & ~@as(usize, 63);
    while (a < p + n) : (a += 64) asm volatile ("dc civac, %[a]"
        :
        : [a] "r" (a),
        : .{ .memory = true });
    dsb();
}

// ---- PL011 UART -------------------------------------------------------------------

pub fn uartInit() bool {
    return board.uartInit();
}
pub fn uartPutc(c: u8) void {
    const base = board.uart;
    var n: u32 = 0;
    while (mmio.r32(base + 0x18) & (1 << 5) != 0 and n < 1_000_000) : (n += 1) {} // TXFF
    mmio.w32(base, c);
}
pub fn uartGetc() ?u8 {
    const base = board.uart;
    if (mmio.r32(base + 0x18) & (1 << 4) != 0) return null; // RXFE
    return @truncate(mmio.r32(base));
}

/// A device register read for the boot entropy estimate (entropy.zig).
pub fn jitterProbe() u32 {
    return mmio.r32(board.uart + 0x18);
}

// ---- RTC ---------------------------------------------------------------------------

pub fn rtcEpochSeconds() i64 {
    return board.rtcEpochSeconds();
}

// ---- bring-up ------------------------------------------------------------------------

pub fn earlyInit() void {
    asm volatile (
        \\msr vbar_el1, %[v]
        \\isb
        :
        : [v] "r" (@intFromPtr(&berrry_vectors)),
        : .{ .memory = true });
}

pub fn init() void {
    gicInit();
    timerInit();
    serial.print("arch: aarch64 EL1, {s}, generic timer {d} Hz (tick 1 kHz), {s}\n", .{ board.name, cnt_freq, if (board.gic != null) "GICv2" else "BCM2836 local intc" });
}

pub fn bootParse(x0: usize, _: usize) void {
    board.bootParse(x0);
}
