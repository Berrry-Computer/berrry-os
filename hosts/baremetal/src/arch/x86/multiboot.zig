//! i386 entry: the multiboot1 header Limine (BIOS) reads, and `_start`,
//! which sets the 8 MiB boot stack and calls main.zig's kmain with the
//! loader's eax (magic) and ebx (info block).
const std = @import("std");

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
        \\.global stack_bottom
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
