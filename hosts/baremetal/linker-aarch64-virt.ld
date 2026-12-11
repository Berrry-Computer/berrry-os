/* Berrry OS bare-metal kernel, aarch64. QEMU virt: RAM starts at 1 GiB, QEMU puts the DTB at its base, so the kernel sits 2 MiB above it.
 * Identity mapped (cpu.zig turns the MMU on before kmain). _start
 * (.text.boot) comes first; the stack follows .bss, the heap follows the
 * stack (kernel_end). */
ENTRY(_start)

SECTIONS
{
    . = 0x40200000;
    kernel_start = .;

    .text : ALIGN(4K)
    {
        KEEP(*(.text.boot))
        . = ALIGN(2K);
        KEEP(*(.text.vectors))
        *(.text .text.*)
    }

    .rodata : ALIGN(4K)
    {
        *(.rodata .rodata.*)
    }

    .data : ALIGN(4K)
    {
        *(.data .data.*)
        . = ALIGN(16);
        wtls_start = .;
        KEEP(*(.wtls))
        wtls_end = .;
    }

    .bss (NOLOAD) : ALIGN(4K)
    {
        __bss_start = .;
        *(COMMON)
        *(.bss .bss.*)
        . = ALIGN(16);
        __bss_end = .;
    }

    . = ALIGN(16);
    . += 0x100000;
    __stack_top = .;
    kernel_end = .;

    /DISCARD/ :
    {
        *(.comment)
        *(.note .note.*)
        *(.eh_frame .eh_frame_hdr)
    }
}
