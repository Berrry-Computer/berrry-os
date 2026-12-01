//! i386 CPU plumbing: port I/O, GDT, IDT + interrupt stubs, 8259 PIC,
//! 8253/8254 PIT (the millisecond clock), x87 FPU init and the CMOS RTC.
//! Everything runs in ring 0 with flat segments and paging off.
const std = @import("std");
const serial = @import("serial.zig");
const entropy = @import("entropy.zig");

// ---- port I/O -------------------------------------------------------------

pub inline fn outb(port: u16, v: u8) void {
    asm volatile ("outb %[v], %[p]"
        :
        : [v] "{al}" (v),
          [p] "{dx}" (port),
    );
}
pub inline fn inb(port: u16) u8 {
    return asm volatile ("inb %[p], %[v]"
        : [v] "={al}" (-> u8),
        : [p] "{dx}" (port),
    );
}
pub inline fn outw(port: u16, v: u16) void {
    asm volatile ("outw %[v], %[p]"
        :
        : [v] "{ax}" (v),
          [p] "{dx}" (port),
    );
}
pub inline fn inw(port: u16) u16 {
    return asm volatile ("inw %[p], %[v]"
        : [v] "={ax}" (-> u16),
        : [p] "{dx}" (port),
    );
}
pub inline fn ioWait() void {
    outb(0x80, 0);
}
pub inline fn cli() void {
    asm volatile ("cli");
}
pub inline fn sti() void {
    asm volatile ("sti");
}
pub inline fn hlt() void {
    asm volatile ("hlt");
}
/// cli, returning whether interrupts were on (for irqRestore).
pub inline fn irqSave() bool {
    const fl = asm volatile ("pushfl; popl %[f]; cli"
        : [f] "=r" (-> u32),
        :
        : .{ .memory = true });
    return fl & 0x200 != 0;
}
pub inline fn irqRestore(was_on: bool) void {
    if (was_on) sti();
}
/// Atomically enable interrupts and halt: an IRQ that arrives between the
/// check and the halt still wakes us (sti's one-instruction shadow).
pub inline fn stiHlt() void {
    asm volatile ("sti; hlt");
}

// ---- GDT --------------------------------------------------------------------

const GdtEntry = packed struct(u64) {
    limit_lo: u16,
    base_lo: u24,
    access: u8,
    limit_hi: u4,
    flags: u4,
    base_hi: u8,
};
fn gdtEntry(access: u8, flags: u4) GdtEntry {
    return .{ .limit_lo = 0xffff, .base_lo = 0, .access = access, .limit_hi = 0xf, .flags = flags, .base_hi = 0 };
}
var gdt: [3]GdtEntry align(8) = undefined;
const DescPtr = packed struct(u48) { limit: u16, base: u32 };
var gdt_ptr: DescPtr = undefined;

fn gdtInit() void {
    gdt[0] = @bitCast(@as(u64, 0));
    gdt[1] = gdtEntry(0x9a, 0xc); // ring-0 code, 4 GiB, 32-bit
    gdt[2] = gdtEntry(0x92, 0xc); // ring-0 data
    gdt_ptr = .{ .limit = @sizeOf(@TypeOf(gdt)) - 1, .base = @intFromPtr(&gdt) };
    asm volatile (
        \\lgdt (%[p])
        \\ljmp $0x08, $1f
        \\1:
        \\mov $0x10, %%ax
        \\mov %%ax, %%ds
        \\mov %%ax, %%es
        \\mov %%ax, %%fs
        \\mov %%ax, %%gs
        \\mov %%ax, %%ss
        :
        : [p] "r" (&gdt_ptr),
        : .{ .eax = true, .memory = true }
    );
}

// ---- IDT + stubs ----------------------------------------------------------

/// What the common stub pushes, lowest address first.
pub const Frame = extern struct {
    edi: u32,
    esi: u32,
    ebp: u32,
    esp0: u32,
    ebx: u32,
    edx: u32,
    ecx: u32,
    eax: u32,
    vec: u32,
    err: u32,
    eip: u32,
    cs: u32,
    eflags: u32,
};

const NVEC = 48;

fn hasErrCode(v: usize) bool {
    return switch (v) {
        8, 10, 11, 12, 13, 14, 17, 21, 29, 30 => true,
        else => false,
    };
}

// One tiny entry stub per vector (exceptions 0-31, IRQs 32-47), a common
// save/restore path, and a table of the stub addresses. Global asm: there is
// no .S file in the build.
comptime {
    var s: []const u8 =
        \\.section .text
        \\.global isr_common
        \\isr_common:
        \\  pusha
        \\  cld
        \\  push %esp
        \\  call isr_dispatch
        \\  add $4, %esp
        \\  popa
        \\  add $8, %esp
        \\  iret
        \\
    ;
    for (0..NVEC) |v| {
        s = s ++ std.fmt.comptimePrint(
            \\isr_stub_{d}:
            \\{s}  push ${d}
            \\  jmp isr_common
            \\
        , .{ v, if (hasErrCode(v)) "" else "  push $0\n", v });
    }
    s = s ++ ".section .rodata\n.global isr_table\n.align 4\nisr_table:\n";
    for (0..NVEC) |v| s = s ++ std.fmt.comptimePrint("  .long isr_stub_{d}\n", .{v});
    asm (s);
}
extern const isr_table: [NVEC]u32;

const IdtEntry = packed struct(u64) {
    off_lo: u16,
    sel: u16,
    zero: u8,
    type_attr: u8,
    off_hi: u16,
};
var idt: [256]IdtEntry align(8) = undefined;
var idt_ptr: DescPtr = undefined;

pub const IrqHandler = *const fn () void;
/// Up to 4 handlers per line: PCI devices share one (QEMU puts AC'97 and
/// the NE2000 on IRQ 11). Each handler checks its own device's status.
const IRQ_SHARE = 4;
var irq_handlers: [16][IRQ_SHARE]?IrqHandler = @splat(@splat(null));

/// The line's only handler (ISA: an edge-triggered line can't be shared).
pub fn setIrqHandler(irq: u4, h: IrqHandler) void {
    irq_handlers[irq] = @splat(null);
    irq_handlers[irq][0] = h;
    picUnmask(irq);
}

/// Add a handler to a PCI line (level-triggered, so the PIC goes on raising
/// it while any device on it still asserts). False when the line is full.
pub fn shareIrqHandler(irq: u4, h: IrqHandler) bool {
    for (&irq_handlers[irq]) |*slot| {
        if (slot.* == null) {
            slot.* = h;
            setLevelTriggered(irq);
            picUnmask(irq);
            return true;
        }
    }
    return false;
}

/// ELCR (ports 0x4d0/0x4d1): level mode for one line. 0-2, 8 and 13 stay edge.
fn setLevelTriggered(irq: u4) void {
    if (irq < 3 or irq == 8 or irq == 13) return;
    const port: u16 = if (irq < 8) 0x4d0 else 0x4d1;
    const bit: u3 = @intCast(irq & 7);
    outb(port, inb(port) | (@as(u8, 1) << bit));
}

pub fn irqInUse(irq: u4) bool {
    return irq_handlers[irq][0] != null;
}

/// Mask the line and drop its handler (sb16.zig probes IRQ lines).
pub fn clearIrqHandler(irq: u4) void {
    if (irq == 2) {
        // the cascade stays open
    } else if (irq < 8) {
        outb(PIC1 + 1, inb(PIC1 + 1) | (@as(u8, 1) << @intCast(irq)));
    } else {
        outb(PIC2 + 1, inb(PIC2 + 1) | (@as(u8, 1) << @intCast(irq - 8)));
    }
    irq_handlers[irq] = @splat(null);
}

const exc_names = [_][]const u8{
    "divide error",       "debug",             "NMI",                  "breakpoint",
    "overflow",           "bound range",       "invalid opcode",       "device not available",
    "double fault",       "coproc overrun",    "invalid TSS",          "segment not present",
    "stack fault",        "general protection", "page fault",          "reserved",
    "x87 FP error",       "alignment check",   "machine check",        "SIMD FP error",
};

export fn isr_dispatch(f: *Frame) callconv(.c) void {
    if (f.vec < 32) {
        const name = if (f.vec < exc_names.len) exc_names[f.vec] else "exception";
        serial.mirror_e9 = true;
        serial.print("\n*** CPU EXCEPTION {d} ({s}) err={x} cs={x} eip={x} eflags={x}\n", .{ f.vec, name, f.err, f.cs, f.eip, f.eflags });
        if (f.eip >= 0x1000) {
            const code: [*]const u8 = @ptrFromInt(f.eip);
            serial.print("    code @eip: {x}\n", .{code[0..16]});
        }
        serial.print("    eax={x} ebx={x} ecx={x} edx={x} esi={x} edi={x} ebp={x} esp={x}\n", .{ f.eax, f.ebx, f.ecx, f.edx, f.esi, f.edi, f.ebp, f.esp0 });
        if (f.vec == 14) serial.print("    cr2={x}\n", .{readCr2()});
        halt();
    }
    const irq: u8 = @intCast(f.vec - 32);
    // Spurious IRQ7/15: no EOI (15 still needs the master's).
    if (irq == 7 and (picIsr() & 0x80) == 0) return;
    if (irq == 15 and (picIsr() & 0x8000) == 0) {
        outb(PIC1, 0x20);
        return;
    }
    entropy.irqEvent(irq);
    for (irq_handlers[irq]) |slot| if (slot) |h| h();
    if (irq >= 8) outb(PIC2, 0x20);
    outb(PIC1, 0x20);
}

fn readCr2() u32 {
    return asm volatile ("mov %%cr2, %[r]"
        : [r] "=r" (-> u32),
    );
}

fn idtInit() void {
    for (&idt) |*e| e.* = @bitCast(@as(u64, 0));
    for (0..NVEC) |v| {
        const a = isr_table[v];
        idt[v] = .{ .off_lo = @truncate(a), .sel = 0x08, .zero = 0, .type_attr = 0x8e, .off_hi = @truncate(a >> 16) };
    }
    idt_ptr = .{ .limit = @sizeOf(@TypeOf(idt)) - 1, .base = @intFromPtr(&idt) };
    asm volatile ("lidt (%[p])"
        :
        : [p] "r" (&idt_ptr),
        : .{ .memory = true }
    );
}

// ---- 8259 PIC ---------------------------------------------------------------

const PIC1: u16 = 0x20;
const PIC2: u16 = 0xa0;

fn picRemap() void {
    outb(PIC1, 0x11);
    ioWait();
    outb(PIC2, 0x11);
    ioWait();
    outb(PIC1 + 1, 32); // master vectors 32-39
    ioWait();
    outb(PIC2 + 1, 40); // slave vectors 40-47
    ioWait();
    outb(PIC1 + 1, 4); // slave on IRQ2
    ioWait();
    outb(PIC2 + 1, 2);
    ioWait();
    outb(PIC1 + 1, 1); // 8086 mode
    ioWait();
    outb(PIC2 + 1, 1);
    ioWait();
    outb(PIC1 + 1, 0xff & ~@as(u8, 1 << 2)); // all masked but the cascade
    outb(PIC2 + 1, 0xff);
}

fn picUnmask(irq: u4) void {
    if (irq < 8) {
        outb(PIC1 + 1, inb(PIC1 + 1) & ~(@as(u8, 1) << @intCast(irq)));
    } else {
        outb(PIC2 + 1, inb(PIC2 + 1) & ~(@as(u8, 1) << @intCast(irq - 8)));
    }
}

fn picIsr() u16 {
    outb(PIC1, 0x0b);
    outb(PIC2, 0x0b);
    return @as(u16, inb(PIC1)) | (@as(u16, inb(PIC2)) << 8);
}

/// Interrupt request register (lines asserted, masked or not), slave in
/// the high byte: drivers probe which ISA line a card raises.
pub fn picIrr() u16 {
    outb(PIC1, 0x0a);
    outb(PIC2, 0x0a);
    return @as(u16, inb(PIC1)) | (@as(u16, inb(PIC2)) << 8);
}

// ---- PIT: 1 kHz tick ----------------------------------------------------------

var ticks_ms: u64 = 0;

var tsc_last: u64 = 0;
var tsc_per_ms: u64 = 0;

fn pitIrq() void {
    ticks_ms += 1;
    const t = entropy.rdtsc();
    if (tsc_last != 0) {
        const d = t -% tsc_last;
        tsc_per_ms = if (tsc_per_ms == 0) d else (tsc_per_ms * 15 + d) / 16;
    }
    tsc_last = t;
}

/// Microseconds since boot: the PIT ms plus the TSC's share of the current
/// tick (perf instrumentation only; ms resolution when the TSC is unusable).
pub fn micros() u64 {
    const on = irqSave();
    const ms = ticks_ms;
    const last = tsc_last;
    const per = tsc_per_ms;
    const now = entropy.rdtsc();
    irqRestore(on);
    var frac: u64 = 0;
    if (per > 0) frac = @min(999, (now -% last) * 1000 / per);
    return ms * 1000 + frac;
}

fn pitInit() void {
    const div: u16 = 1193; // 1193182 Hz / 1000
    outb(0x43, 0x36); // channel 0, lobyte/hibyte, mode 3
    outb(0x40, @truncate(div));
    outb(0x40, @truncate(div >> 8));
    setIrqHandler(0, pitIrq);
}

/// Milliseconds since boot. The IRQ writes a u64 in two halves, so read
/// until two reads agree.
pub fn millis() u64 {
    while (true) {
        const a = @as(*volatile u64, &ticks_ms).*;
        const b = @as(*volatile u64, &ticks_ms).*;
        if (a == b) return a;
    }
}

// ---- x87 FPU ----------------------------------------------------------------

/// x87 control word: all exceptions masked, round to nearest, and precision
/// control = 53-bit double (0x027f), not fninit's 64-bit extended (0x037f).
/// Every double op then rounds like an SSE2 machine. Without it the
/// compiler_rt/musl libm tricks that round through `x + 0x1p52 - 0x1p52`
/// (floor, ceil, round, trunc, rint) keep 11 stray fraction bits:
/// JS Math.floor(6/5) came back 0.2001953125, and the launcher grid drifted.
const FPU_CW: u16 = 0x027f;
var fpu_cw: u16 = FPU_CW;

fn fpuInit() void {
    asm volatile (
        \\mov %%cr0, %%eax
        \\and $0xfffffffb, %%eax
        \\or $0x22, %%eax
        \\mov %%eax, %%cr0
        \\fninit
        \\fldcw (%[cw])
        :
        : [cw] "r" (&fpu_cw),
        : .{ .eax = true, .memory = true }
    );
}

// ---- CMOS RTC -----------------------------------------------------------------

fn cmos(reg: u8) u8 {
    outb(0x70, reg);
    return inb(0x71);
}

const RtcRaw = struct { sec: u8, min: u8, hour: u8, day: u8, mon: u8, year: u8, cent: u8 };

fn rtcRead() RtcRaw {
    while (cmos(0x0a) & 0x80 != 0) {} // update in progress
    return .{
        .sec = cmos(0x00), .min = cmos(0x02), .hour = cmos(0x04), .day = cmos(0x07),
        .mon = cmos(0x08), .year = cmos(0x09), .cent = cmos(0x32),
    };
}

/// The RTC's date and time as seconds since the Unix epoch, taken as if the
/// RTC were UTC (the caller corrects a local-time RTC: DOSBox-X keeps host
/// local time, QEMU defaults to UTC). Read until two reads agree, so a
/// rollover between registers can't produce e.g. 12:59 -> 12:00.
pub fn rtcEpochSeconds() i64 {
    var r = rtcRead();
    var tries: u32 = 0;
    while (tries < 8) : (tries += 1) {
        const r2 = rtcRead();
        if (std.meta.eql(r, r2)) break;
        r = r2;
    }
    var sec = r.sec;
    var min = r.min;
    var hour = r.hour;
    var day = r.day;
    var mon = r.mon;
    var year = r.year;
    var cent = r.cent;
    const regb = cmos(0x0b);
    if (regb & 0x04 == 0) {
        const bcd = struct {
            fn f(v: u8) u8 {
                return (v & 0x0f) + (v >> 4) * 10;
            }
        }.f;
        sec = bcd(sec);
        min = bcd(min);
        hour = bcd(hour & 0x7f) | (hour & 0x80);
        day = bcd(day);
        mon = bcd(mon);
        year = bcd(year);
        cent = bcd(cent);
    }
    if (regb & 0x02 == 0 and hour & 0x80 != 0) hour = ((hour & 0x7f) + 12) % 24;
    // Century register 0x32 (ACPI default; QEMU and DOSBox-X fill it). A
    // machine without one reads 0 or junk: assume 20xx then.
    const y: i64 = @as(i64, if (cent >= 19 and cent <= 21) cent else 20) * 100 + @as(i64, year);
    // days from civil (Howard Hinnant)
    const yy = if (mon <= 2) y - 1 else y;
    const era = @divFloor(yy, 400);
    const yoe = yy - era * 400;
    const m: i64 = mon;
    const mp = if (m > 2) m - 3 else m + 9;
    const doy = @divFloor(153 * mp + 2, 5) + @as(i64, day) - 1;
    const doe = yoe * 365 + @divFloor(yoe, 4) - @divFloor(yoe, 100) + doy;
    const days = era * 146097 + doe - 719468;
    return days * 86400 + @as(i64, hour) * 3600 + @as(i64, min) * 60 + sec;
}

// ---- bring-up -----------------------------------------------------------------

/// GDT + IDT only, first thing at entry: a fault anywhere after this is
/// reported on COM1/0xE9 instead of going through the loader's tables.
pub fn earlyInit() void {
    gdtInit();
    idtInit();
}

pub fn init() void {
    picRemap();
    fpuInit();
    pitInit();
}

pub fn halt() noreturn {
    while (true) {
        cli();
        hlt();
    }
}

// ---- boot marks (perf instrumentation: printed only with /vibe/perf.conf) ----

/// One boot event: the raw TSC and a short label. Recorded into a fixed
/// table (no serial I/O, so recording does not perturb the timing) and
/// printed by host.zig once the launcher is up when perf is on.
pub const BootMark = struct { tsc: u64, ms: u64, tag: [56]u8, len: u8 };
pub var boot_marks: [384]BootMark = undefined;
pub var boot_mark_count: usize = 0;
pub var boot_marks_on: bool = true;

pub fn mark(comptime f: []const u8, args: anytype) void {
    if (!boot_marks_on or boot_mark_count >= boot_marks.len) return;
    const m = &boot_marks[boot_mark_count];
    m.tsc = entropy.rdtsc();
    m.ms = ticks_ms;
    const s = std.fmt.bufPrint(&m.tag, f, args) catch m.tag[0..];
    m.len = @intCast(s.len);
    boot_mark_count += 1;
}

/// TSC ticks per ms as calibrated against the PIT (0 before two ticks).
pub fn tscPerMs() u64 {
    return tsc_per_ms;
}
