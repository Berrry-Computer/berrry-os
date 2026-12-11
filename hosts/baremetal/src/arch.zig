//! The CPU layer, picked by the target (build.zig -Darch=): src/arch/x86/
//! (i386, the default, and x86_64) or src/arch/aarch64/ (QEMU virt, the
//! Raspberry Pi). Everything above this file calls `arch.*` and never names
//! an architecture; the drivers that only exist on a PC (port I/O: PS/2,
//! SB16, NE2000, ATA, the PCI config ports) are compiled only where
//! `has_port_io` is true, and host.zig gates their bring-up on it.
//!
//! What every architecture provides (impl):
//!   earlyInit, init, halt, cli, sti, stiHlt, irqSave, irqRestore,
//!   millis, micros, ticks, cycles, tscPerMs, rtcEpochSeconds
//! x86 only (port I/O, the 8259, MTRRs): outb inb outw inw ioWait picIrr
//!   setIrqHandler shareIrqHandler clearIrqHandler irqInUse IrqHandler
//!   mtrrWriteCombine fpuInit cpuid
const std = @import("std");
const builtin = @import("builtin");

pub const impl = switch (builtin.cpu.arch) {
    .x86, .x86_64 => @import("arch/x86/cpu.zig"),
    .aarch64 => @import("arch/aarch64/cpu.zig"),
    else => @compileError("no arch layer for this CPU"),
};

pub const is_x86 = builtin.cpu.arch == .x86 or builtin.cpu.arch == .x86_64;
pub const is_i386 = builtin.cpu.arch == .x86;
pub const is_x86_64 = builtin.cpu.arch == .x86_64;
pub const is_aarch64 = builtin.cpu.arch == .aarch64;
/// x86 I/O ports exist (PS/2, COM1, CMOS, PIT, PIC, ISA cards, PCI CAM #1).
pub const has_port_io = is_x86;

pub const earlyInit = impl.earlyInit;
pub const init = impl.init;
pub const halt = impl.halt;
pub const cli = impl.cli;
pub const sti = impl.sti;
pub const stiHlt = impl.stiHlt;
pub const irqSave = impl.irqSave;
pub const irqRestore = impl.irqRestore;
pub const millis = impl.millis;
pub const micros = impl.micros;
pub const cycles = impl.cycles;
pub const tscPerMs = impl.tscPerMs;
pub const rtcEpochSeconds = impl.rtcEpochSeconds;

// x86 only: on another CPU these name `noPortIo`, and calling one is a
// compile error (the callers sit behind `if (comptime has_port_io)`).
const noPortIo = struct {};
pub const outb = if (is_x86) impl.outb else noPortIo;
pub const inb = if (is_x86) impl.inb else noPortIo;
pub const outw = if (is_x86) impl.outw else noPortIo;
pub const inw = if (is_x86) impl.inw else noPortIo;
pub const ioWait = if (is_x86) impl.ioWait else noPortIo;
pub const picIrr = if (is_x86) impl.picIrr else noPortIo;
pub const IrqHandler = impl.IrqHandler;
pub const setIrqHandler = impl.setIrqHandler;
pub const shareIrqHandler = if (is_x86) impl.shareIrqHandler else noPortIo;
pub const clearIrqHandler = if (is_x86) impl.clearIrqHandler else noPortIo;
pub const irqInUse = if (is_x86) impl.irqInUse else noPortIo;
pub const mtrrWriteCombine = if (is_x86) impl.mtrrWriteCombine else noPortIo;
pub const fpuInit = if (is_x86) impl.fpuInit else noPortIo;
pub const cpuid = if (is_x86) impl.cpuid else noPortIo;

/// The address a device sees for a kernel pointer (DMA descriptors). The
/// identity everywhere the kernel runs where it was loaded; x86_64 runs in
/// Limine's higher half and translates its own image.
pub inline fn physAddr(p: anytype) usize {
    const a: usize = if (@typeInfo(@TypeOf(p)) == .int or @typeInfo(@TypeOf(p)) == .comptime_int) p else @intFromPtr(p);
    return if (@hasDecl(impl, "physAddr") and @TypeOf(impl.physAddr) != void) impl.physAddr(a) else a;
}

// ---- boot marks (perf instrumentation: printed only with /vibe/perf.conf) ----

/// One boot event: the raw cycle counter and a short label. Recorded into a
/// fixed table (no serial I/O, so recording does not perturb the timing) and
/// printed by host.zig once the launcher is up when perf is on.
pub const BootMark = struct { tsc: u64, ms: u64, tag: [56]u8, len: u8 };
pub var boot_marks: [384]BootMark = undefined;
pub var boot_mark_count: usize = 0;
pub var boot_marks_on: bool = true;

pub fn mark(comptime f: []const u8, args: anytype) void {
    if (!boot_marks_on or boot_mark_count >= boot_marks.len) return;
    const m = &boot_marks[boot_mark_count];
    m.tsc = impl.cycles();
    m.ms = impl.ticks();
    const s = std.fmt.bufPrint(&m.tag, f, args) catch m.tag[0..];
    m.len = @intCast(s.len);
    boot_mark_count += 1;
}
