//! x86 CPU plumbing (i386 and x86_64): port I/O, GDT, IDT + interrupt
//! stubs, 8259 PIC, 8253/8254 PIT (the millisecond clock), x87/SSE init and
//! the CMOS RTC. Everything runs in ring 0 with flat segments; paging is off
//! on i386, on x86_64 it is limine64.zig's (an identity map of the low
//! 4 GiB + the kernel in the higher half).
const std = @import("std");
const builtin = @import("builtin");
const x64 = builtin.cpu.arch == .x86_64;
const limine64 = if (x64) @import("limine64.zig") else struct {};
pub const bootParse = if (x64) limine64.bootParse else {};
pub const physAddr = if (x64) limine64.physAddr else {};
/// The board layer aarch64 has (host.zig names `arch.impl.board`): a PC has
/// no such thing, its drivers are the port-I/O ones host.zig brings up.
pub const board = struct {};
const serial = @import("../../serial.zig");
const entropy = @import("../../entropy.zig");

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
    const fl = asm volatile ((if (x64) "pushfq; popq %[f]; cli" else "pushfl; popl %[f]; cli")
        : [f] "=r" (-> usize),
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
// 0 null, 1 code, 2 data, 3-4: x86_64 the TSS (a 16-byte descriptor, for
// the double-fault IST stack); i386 the boot task's TSS (3) and the
// double-fault task's (4), reached through a task gate.
var gdt: [5]GdtEntry align(8) = undefined;

/// Where a double fault runs: a stack overflow into a guard page faults
/// again pushing the page-fault frame, so #DF needs a stack of its own.
var df_stack: [16384]u8 align(16) = undefined;
const Tss64 = extern struct { rsv0: u32 align(1) = 0, rsp: [3]u64 align(1) = @splat(0), rsv1: u64 align(1) = 0, ist: [7]u64 align(1) = @splat(0), rsv2: u64 align(1) = 0, rsv3: u16 align(1) = 0, iomap: u16 align(1) = 104 };
const Tss32 = extern struct {
    link: u32 = 0,
    esp0: u32 = 0,
    ss0: u32 = 0,
    esp1: u32 = 0,
    ss1: u32 = 0,
    esp2: u32 = 0,
    ss2: u32 = 0,
    cr3: u32 = 0,
    eip: u32 = 0,
    eflags: u32 = 0,
    eax: u32 = 0,
    ecx: u32 = 0,
    edx: u32 = 0,
    ebx: u32 = 0,
    esp: u32 = 0,
    ebp: u32 = 0,
    esi: u32 = 0,
    edi: u32 = 0,
    es: u32 = 0,
    cs: u32 = 0,
    ss: u32 = 0,
    ds: u32 = 0,
    fs: u32 = 0,
    gs: u32 = 0,
    ldt: u32 = 0,
    trap: u16 = 0,
    iomap: u16 = 104,
};
var tss64: Tss64 = .{};
var tss_main: Tss32 align(16) = .{};
var tss_df: Tss32 align(16) = .{};

fn tssDesc(base: usize, limit: u32) GdtEntry {
    return .{ .limit_lo = @truncate(limit), .base_lo = @truncate(base), .access = 0x89, .limit_hi = @truncate(limit >> 16), .flags = 0, .base_hi = @truncate(base >> 24) };
}

fn tssInit() void {
    if (x64) {
        const b = @intFromPtr(&tss64);
        tss64.ist[0] = (@intFromPtr(&df_stack) + df_stack.len) & ~@as(usize, 15);
        gdt[3] = tssDesc(b, @sizeOf(Tss64) - 1);
        gdt[4] = @bitCast(@as(u64, b >> 32));
    } else {
        gdt[3] = tssDesc(@intFromPtr(&tss_main), @sizeOf(Tss32) - 1);
        tss_df = .{
            .eip = @intFromPtr(&dfTask),
            .esp = (@intFromPtr(&df_stack) + df_stack.len) & ~@as(usize, 15),
            .eflags = 0x2,
            .cs = 0x08,
            .ss = 0x10,
            .ds = 0x10,
            .es = 0x10,
            .fs = 0x10,
            .gs = 0x10,
        };
        gdt[4] = tssDesc(@intFromPtr(&tss_df), @sizeOf(Tss32) - 1);
    }
    asm volatile ("ltr %[s]"
        :
        : [s] "r" (@as(u16, 0x18)),
    );
}

/// The double-fault task (i386): the faulting context is in tss_main.
fn dfTask() callconv(.c) noreturn {
    serial.mirror_e9 = true;
    const cr2v = readCr2();
    serial.print("\n*** DOUBLE FAULT eip={x} esp={x} ebp={x} cr2={x}\n", .{ tss_main.eip, tss_main.esp, tss_main.ebp, cr2v });
    vm_report(cr2v, tss_main.esp, tss_main.eip);
    halt();
}

/// i386 only: the CR3 the double-fault task loads (vm.zig turns paging on
/// after the TSS exists).
pub fn setDfCr3(cr3: usize) void {
    if (!x64) tss_df.cr3 = @intCast(cr3);
}

const vm = @import("../../vm.zig");
fn vm_report(addr: usize, sp: usize, ip: usize) void {
    vm.report(addr, sp, ip);
}
const DescPtr = if (x64) extern struct { limit: u16 align(1), base: u64 align(1) } else packed struct(u48) { limit: u16, base: u32 };
var gdt_ptr: DescPtr = undefined;

fn gdtInit() void {
    gdt[0] = @bitCast(@as(u64, 0));
    if (x64) {
        gdt[1] = gdtEntry(0x9a, 0xa); // ring-0 code, long mode (L)
        gdt[2] = gdtEntry(0x92, 0xc); // ring-0 data
        tssInit0();
        gdt_ptr = .{ .limit = @sizeOf(@TypeOf(gdt)) - 1, .base = @intFromPtr(&gdt) };
        asm volatile (
            \\lgdt (%[p])
            \\pushq $0x08
            \\leaq 1f(%%rip), %%rax
            \\pushq %%rax
            \\lretq
            \\1:
            \\mov $0x10, %%ax
            \\mov %%ax, %%ds
            \\mov %%ax, %%es
            \\mov %%ax, %%fs
            \\mov %%ax, %%gs
            \\mov %%ax, %%ss
            :
            : [p] "r" (&gdt_ptr),
            : .{ .rax = true, .memory = true });
        tssInit();
        return;
    }
    gdt[1] = gdtEntry(0x9a, 0xc); // ring-0 code, 4 GiB, 32-bit
    gdt[2] = gdtEntry(0x92, 0xc); // ring-0 data
    tssInit0();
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
    tssInit();
}

/// The TSS descriptors before lgdt (ltr comes after the reload).
fn tssInit0() void {
    gdt[3] = @bitCast(@as(u64, 0));
    gdt[4] = @bitCast(@as(u64, 0));
}

// ---- IDT + stubs ----------------------------------------------------------

/// What the common stub pushes, lowest address first.
pub const Frame = if (x64) extern struct {
    r15: u64,
    r14: u64,
    r13: u64,
    r12: u64,
    r11: u64,
    r10: u64,
    r9: u64,
    r8: u64,
    rdi: u64,
    rsi: u64,
    rbp: u64,
    rbx: u64,
    rdx: u64,
    rcx: u64,
    rax: u64,
    vec: u64,
    err: u64,
    eip: u64, // rip
    cs: u64,
    eflags: u64,
    rsp: u64,
    ss: u64,
} else extern struct {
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

const has_sse = std.Target.x86.featureSetHas(builtin.cpu.features, .sse);

// One tiny entry stub per vector (exceptions 0-31, IRQs 32-47), a common
// save/restore path, and a table of the stub addresses. Global asm: there is
// no .S file in the build.
// x86_64: the same shape with all 15 GPRs, FXSAVE always (SSE is baseline),
// iretq. The stack is 16-aligned for the call.
const isr_common_x64 =
    \\.section .text
    \\.global isr_common
    \\isr_common:
    \\  push %rax
    \\  push %rcx
    \\  push %rdx
    \\  push %rbx
    \\  push %rbp
    \\  push %rsi
    \\  push %rdi
    \\  push %r8
    \\  push %r9
    \\  push %r10
    \\  push %r11
    \\  push %r12
    \\  push %r13
    \\  push %r14
    \\  push %r15
    \\  cld
    \\  mov %rsp, %rbx
    \\  sub $512, %rsp
    \\  and $0xfffffffffffffff0, %rsp
    \\  fxsave (%rsp)
    \\  mov %rbx, %rdi
    \\  call isr_dispatch
    \\  fxrstor (%rsp)
    \\  mov %rbx, %rsp
    \\  pop %r15
    \\  pop %r14
    \\  pop %r13
    \\  pop %r12
    \\  pop %r11
    \\  pop %r10
    \\  pop %r9
    \\  pop %r8
    \\  pop %rdi
    \\  pop %rsi
    \\  pop %rbp
    \\  pop %rbx
    \\  pop %rdx
    \\  pop %rcx
    \\  pop %rax
    \\  add $16, %rsp
    \\  iretq
    \\
;
comptime {
    var s: []const u8 = if (x64) isr_common_x64 else
        \\.section .text
        \\.global isr_common
        \\isr_common:
        \\  pusha
        \\  cld
        \\
    ++ (if (has_sse)
        // SSE builds: the compiler uses XMM registers in integer code too
        // (struct copies, memcpy), so a handler must not clobber the
        // interrupted code's. 512-byte FXSAVE area, 16-byte aligned.
        \\  mov %esp, %ebp
        \\  sub $512, %esp
        \\  and $0xfffffff0, %esp
        \\  fxsave (%esp)
        \\  push %ebp
        \\  push %ebp
        \\  call isr_dispatch
        \\  add $4, %esp
        \\  pop %ebp
        \\  fxrstor (%esp)
        \\  mov %ebp, %esp
        \\
    else
        \\  push %esp
        \\  call isr_dispatch
        \\  add $4, %esp
        \\
    ) ++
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
    s = s ++ ".section .rodata\n.global isr_table\n.align 8\nisr_table:\n";
    for (0..NVEC) |v| s = s ++ std.fmt.comptimePrint(if (x64) "  .quad isr_stub_{d}\n" else "  .long isr_stub_{d}\n", .{v});
    asm (s);
}
extern const isr_table: [NVEC]usize;

const IdtEntry = packed struct(u64) {
    off_lo: u16,
    sel: u16,
    zero: u8,
    type_attr: u8,
    off_hi: u16,
};
const IdtEntry64 = extern struct { off_lo: u16, sel: u16, ist: u8, type_attr: u8, off_mid: u16, off_hi: u32, zero: u32 };
var idt: [256](if (x64) IdtEntry64 else IdtEntry) align(16) = undefined;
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
    if (f.vec == 14 and vm.handleFault(readCr2(), f.err)) return;
    if (f.vec < 32) {
        const name = if (f.vec < exc_names.len) exc_names[f.vec] else "exception";
        serial.mirror_e9 = true;
        serial.print("\n*** CPU EXCEPTION {d} ({s}) err={x} cs={x} eip={x} eflags={x}\n", .{ f.vec, name, f.err, f.cs, f.eip, f.eflags });
        if (f.eip >= 0x1000) {
            const code: [*]const u8 = @ptrFromInt(f.eip);
            serial.print("    code @eip: {x}\n", .{code[0..16]});
        }
        if (x64) {
            serial.print("    rax={x} rbx={x} rcx={x} rdx={x} rsi={x} rdi={x}\n    rbp={x} rsp={x} r8={x} r9={x} r10={x} r11={x}\n", .{ f.rax, f.rbx, f.rcx, f.rdx, f.rsi, f.rdi, f.rbp, f.rsp, f.r8, f.r9, f.r10, f.r11 });
            var fp = f.rbp;
            var n: u32 = 0;
            while (fp >= 0x1000 and fp % 8 == 0 and n < 16) : (n += 1) {
                const fr: [*]const usize = @ptrFromInt(fp);
                if (fr[1] == 0) break;
                serial.print("    at {x}\n", .{fr[1]});
                if (fr[0] <= fp) break;
                fp = fr[0];
            }
        } else serial.print("    eax={x} ebx={x} ecx={x} edx={x} esi={x} edi={x} ebp={x} esp={x}\n", .{ f.eax, f.ebx, f.ecx, f.edx, f.esi, f.edi, f.ebp, f.esp0 });
        if (f.vec == 14) serial.print("    cr2={x}: {s}, {s}{s}\n", .{
            readCr2(),
            if (f.err & 1 != 0) "protection violation" else "page not present",
            if (f.err & 16 != 0) "instruction fetch" else if (f.err & 2 != 0) "write" else "read",
            if (f.err & 16 != 0 and f.err & 1 != 0) " (no-execute page)" else if (f.err & 3 == 3) " (read-only page)" else "",
        });
        vm.report(if (f.vec == 14) readCr2() else 0, if (x64) f.rsp else f.esp0, f.eip);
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

fn readCr2() usize {
    return asm volatile ("mov %%cr2, %[r]"
        : [r] "=r" (-> usize),
    );
}

fn idtInit() void {
    for (&idt) |*e| e.* = std.mem.zeroes(@TypeOf(e.*));
    for (0..NVEC) |v| {
        const a = isr_table[v];
        idt[v] = if (x64)
            .{ .off_lo = @truncate(a), .sel = 0x08, .ist = 0, .type_attr = 0x8e, .off_mid = @truncate(a >> 16), .off_hi = @truncate(a >> 32), .zero = 0 }
        else
            .{ .off_lo = @truncate(a), .sel = 0x08, .zero = 0, .type_attr = 0x8e, .off_hi = @truncate(a >> 16) };
    }
    if (x64) idt[8].ist = 1 else idt[8] = .{ .off_lo = 0, .sel = 0x20, .zero = 0, .type_attr = 0x85, .off_hi = 0 };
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
    const t = cycles();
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
    const now = cycles();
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
    if (x64) {
        // limine64.zig's _start turned FPU + SSE on; reset the x87 state.
        asm volatile ("fninit");
        return;
    }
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
    if (has_sse) {
        // CR4.OSFXSR (FXSAVE + SSE on) and CR4.OSXMMEXCPT; MXCSR keeps its
        // reset value 0x1f80 (all masked, round to nearest).
        asm volatile (
            \\mov %%cr4, %%eax
            \\or $0x600, %%eax
            \\mov %%eax, %%cr4
            ::: .{ .eax = true, .memory = true });
    }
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

/// The raw ms counter (boot marks read it without the double read).
pub fn ticks() u64 {
    return ticks_ms;
}

pub fn halt() noreturn {
    while (true) {
        cli();
        hlt();
    }
}

/// TSC ticks per ms as calibrated against the PIT (0 before two ticks).
pub fn tscPerMs() u64 {
    return tsc_per_ms;
}

/// The cycle counter (boot marks, entropy, perf): the TSC.
pub inline fn cycles() u64 {
    var lo: u32 = undefined;
    var hi: u32 = undefined;
    asm volatile ("rdtsc"
        : [lo] "={eax}" (lo),
          [hi] "={edx}" (hi),
    );
    return (@as(u64, hi) << 32) | lo;
}

// ---- CPUID, MSRs, write-combining ---------------------------------------------

pub fn cpuid(leaf: u32) [4]u32 {
    var a: u32 = undefined;
    var b: u32 = undefined;
    var c: u32 = undefined;
    var d: u32 = undefined;
    asm volatile ("cpuid"
        : [a] "={eax}" (a),
          [b] "={ebx}" (b),
          [c] "={ecx}" (c),
          [d] "={edx}" (d),
        : [leaf] "{eax}" (leaf),
          [sub] "{ecx}" (@as(u32, 0)),
    );
    return .{ a, b, c, d };
}

/// CPUID itself: EFLAGS.ID (bit 21) can be toggled. A 486 without it would
/// fault on the instruction.
fn hasCpuid() bool {
    if (x64) return true;
    const changed = asm volatile (
        \\pushfl
        \\pushfl
        \\xorl $0x200000, (%%esp)
        \\popfl
        \\pushfl
        \\popl %[r]
        \\xorl (%%esp), %[r]
        \\popfl
        : [r] "=&r" (-> u32),
        :
        : .{ .memory = true });
    return changed & 0x200000 != 0;
}

fn rdmsr(msr: u32) u64 {
    var lo: u32 = undefined;
    var hi: u32 = undefined;
    asm volatile ("rdmsr"
        : [lo] "={eax}" (lo),
          [hi] "={edx}" (hi),
        : [msr] "{ecx}" (msr),
    );
    return (@as(u64, hi) << 32) | lo;
}

fn wrmsr(msr: u32, v: u64) void {
    asm volatile ("wrmsr"
        :
        : [msr] "{ecx}" (msr),
          [lo] "{eax}" (@as(u32, @truncate(v))),
          [hi] "{edx}" (@as(u32, @truncate(v >> 32))),
        : .{ .memory = true });
}

fn cr0Read() usize {
    return asm volatile ("mov %%cr0, %[r]"
        : [r] "=r" (-> usize),
    );
}

fn cr0Write(v: usize) void {
    asm volatile ("mov %[v], %%cr0"
        :
        : [v] "r" (v),
        : .{ .memory = true });
}

const MTRR_CAP = 0xfe;
const MTRR_DEF_TYPE = 0x2ff;
const MTRR_PHYS_BASE0 = 0x200; // MTRR_PHYS_MASK0 = 0x201, then pairs
const MTRR_TYPE_WC = 1;

/// Make [base, base + size) write-combining with a free variable-range MTRR
/// (no paging here, so no PAT). The BIOS leaves the linear framebuffer
/// uncached: every 32-bit store is its own bus write, and a full-screen
/// present on real hardware ran at a fraction of what the card takes.
/// Emulators accept the MSRs and ignore the type. Returns what it did, for
/// the serial log; anything unusual (no MTRRs, no WC, a range that would
/// overlap an existing one, misalignment) leaves the MTRRs untouched.
pub fn mtrrWriteCombine(base_addr: usize, size_bytes: usize) []const u8 {
    if (base_addr > 0xffff_ffff or size_bytes > 0xffff_ffff) return "above 4 GiB";
    const base: u32 = @intCast(base_addr);
    const size: u32 = @intCast(size_bytes);
    if (!hasCpuid()) return "no cpuid";
    if (cpuid(0)[0] < 1) return "no cpuid leaf 1";
    if (cpuid(1)[3] & (1 << 12) == 0) return "no MTRRs";
    const cap = rdmsr(MTRR_CAP);
    if (cap & (1 << 10) == 0) return "no WC type";
    if (size == 0 or size > 0x4000_0000) return "bad size";
    var sz: u32 = 4096;
    while (sz < size) sz <<= 1;
    if (base & (sz - 1) != 0) return "framebuffer not aligned to its size";
    const phys_bits: u6 = if (cpuid(0x8000_0000)[0] >= 0x8000_0008)
        @intCast(@min(cpuid(0x8000_0008)[0] & 0xff, 52))
    else
        36;
    const vcnt: u32 = @intCast(cap & 0xff);
    var free: ?u32 = null;
    var i: u32 = 0;
    while (i < vcnt) : (i += 1) {
        const mask = rdmsr(MTRR_PHYS_BASE0 + 2 * i + 1);
        if (mask & (1 << 11) == 0) {
            if (free == null) free = i;
            continue;
        }
        // A contiguous range: start = base & mask, length = ~mask + 1
        // (within the physical address width).
        const m: u64 = (mask & ~@as(u64, 0xfff)) & ((@as(u64, 1) << phys_bits) - 1);
        const start = rdmsr(MTRR_PHYS_BASE0 + 2 * i) & m;
        const len = ((@as(u64, 1) << phys_bits) - 1 - m) + 1;
        if (start < @as(u64, base) + sz and @as(u64, base) < start + len) {
            return if (rdmsr(MTRR_PHYS_BASE0 + 2 * i) & 0xff == MTRR_TYPE_WC) "already WC" else "overlaps an existing MTRR";
        }
    }
    const slot = free orelse return "no free MTRR";
    const mask_v: u64 = (((@as(u64, 1) << phys_bits) - 1) & ~@as(u64, sz - 1)) | (1 << 11);
    // Intel SDM vol. 3, 12.11.7.2: caches off and flushed, MTRRs off while
    // they change, then back on.
    const was_on = irqSave();
    const cr0 = cr0Read();
    cr0Write((cr0 | (1 << 30)) & ~@as(usize, 1 << 29));
    asm volatile ("wbinvd" ::: .{ .memory = true });
    const def = rdmsr(MTRR_DEF_TYPE);
    wrmsr(MTRR_DEF_TYPE, def & ~@as(u64, 1 << 11));
    wrmsr(MTRR_PHYS_BASE0 + 2 * slot, @as(u64, base) | MTRR_TYPE_WC);
    wrmsr(MTRR_PHYS_BASE0 + 2 * slot + 1, mask_v);
    wrmsr(MTRR_DEF_TYPE, def);
    asm volatile ("wbinvd" ::: .{ .memory = true });
    cr0Write(cr0);
    irqRestore(was_on);
    return "on";
}
