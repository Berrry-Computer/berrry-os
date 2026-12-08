//! Berrry OS on bare x86: kernel entry. A multiboot1 loader (Limine) drops
//! us in 32-bit protected mode with a linear framebuffer, a memory map and
//! the widget tree as a tar module. No OS underneath: these files are the
//! drivers, the libc the engine links against, and the BerrryHost.
const std = @import("std");
const builtin = @import("builtin");
const arch = @import("arch.zig");
const serial = @import("serial.zig");
const fb = @import("fb.zig");
const boot = @import("boot.zig");
const build_options = @import("build_options");

comptime {
    if (!build_options.demo) _ = @import("libc.zig");
    if (build_options.wine) _ = @import("libc_wine.zig");
}

// ---- multiboot1 header ------------------------------------------------------

const MB_MAGIC: u32 = 0x1badb002;
const MB_FLAGS: u32 = (1 << 0) | (1 << 1) | (1 << 2); // align modules, mem info, video mode

const MbHeader = extern struct {
    magic: u32,
    flags: u32,
    checksum: u32,
    header_addr: u32 = 0,
    load_addr: u32 = 0,
    load_end_addr: u32 = 0,
    bss_end_addr: u32 = 0,
    entry_addr: u32 = 0,
    mode_type: u32, // 0 = linear graphics
    width: u32,
    height: u32,
    depth: u32,
};

export const multiboot_header: MbHeader align(4) linksection(".multiboot") = .{
    .magic = MB_MAGIC,
    .flags = MB_FLAGS,
    .checksum = @bitCast(-%@as(i32, @bitCast(MB_MAGIC +% MB_FLAGS))),
    .mode_type = 0,
    .width = 800,
    .height = 600,
    .depth = 32,
};

// ---- entry --------------------------------------------------------------------

comptime {
    asm (
        \\.section .bss
        \\.align 16
        \\stack_bottom:
        \\.skip 8388608
        \\.global stack_top
        \\stack_top:
        \\.section .text
        \\.global _start
        \\.type _start, @function
        \\_start:
        \\  cli
        \\  cld
        \\  mov $stack_top, %esp
        \\  xor %ebp, %ebp
        \\  push %ebx
        \\  push %eax
        \\  mov $0xff, %al
        \\  outb %al, $0x21
        \\  outb %al, $0xa1
        \\
    ++ (if (std.Target.x86.featureSetHas(@import("builtin").cpu.features, .sse))
        // SSE builds (-Dcpu=pentium4): kmain itself already uses XMM
        // registers, so FPU/SSE must be on before the first Zig code runs:
        // CR0.EM off, CR0.MP on, CR4.OSFXSR + OSXMMEXCPT. arch.fpuInit
        // repeats this later and sets the x87 control word.
        \\  mov %cr0, %eax
        \\  and $0xfffffffb, %eax
        \\  or $0x22, %eax
        \\  mov %eax, %cr0
        \\  fninit
        \\  mov %cr4, %eax
        \\  or $0x600, %eax
        \\  mov %eax, %cr4
        \\
    else "") ++
        \\  call kmain
        \\1:
        \\  cli
        \\  hlt
        \\  jmp 1b
    );
}

export fn kmain(magic: u32, info_addr: u32) callconv(.c) noreturn {
    arch.mark("kmain", .{});
    arch.earlyInit();
    serial.init();
    arch.mark("serial.init", .{});
    serial.write("\nberrry\n");
    if (magic != 0x2badb002) {
        serial.print("not booted by a multiboot1 loader (eax={x})\n", .{magic});
        arch.halt();
    }
    boot.parse(info_addr);
    arch.mark("boot.parse", .{});
    arch.init();
    arch.sti();
    arch.mark("arch.init (GDT/IDT/PIC/PIT/x87)", .{});
    serial.print("arch: GDT/IDT/PIC/PIT up, ms={d}\n", .{arch.millis()});
    if (fb.ok) serial.print("fb: write-combining {s}\n", .{arch.mtrrWriteCombine(@intFromPtr(fb.addr), fb.pitch * fb.height)});
    if (build_options.demo) {
        @import("demo.zig").run();
    } else {
        @import("host.zig").run();
    }
    arch.halt();
}

pub fn panic(msg: []const u8, _: ?*std.builtin.StackTrace, ret_addr: ?usize) noreturn {
    arch.cli();
    serial.print("\n*** KERNEL PANIC: {s} (ret={x})\n", .{ msg, ret_addr orelse 0 });
    // Walk the ebp chain (frame pointers are kept): [ebp] = caller's ebp,
    // [ebp+4] = return address.
    var fp: usize = @frameAddress();
    var n: u32 = 0;
    while (fp >= 0x1000 and fp % 4 == 0 and n < 16) : (n += 1) {
        const frame: [*]const usize = @ptrFromInt(fp);
        if (frame[1] == 0) break;
        serial.print("    at {x}\n", .{frame[1]});
        if (frame[0] <= fp) break;
        fp = frame[0];
    }
    if (fb.ok) {
        fb.fillRect(0, 0, fb.width, 8, 255, 0, 0);
        fb.flush();
    }
    arch.halt();
}
