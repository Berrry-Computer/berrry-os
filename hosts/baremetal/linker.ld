/* Berrry OS bare-metal kernel (i386, multiboot1). Linked at 1 MiB, identity
 * mapped, paging off. The multiboot header must sit in the first 8 KiB of the
 * file, so .multiboot goes first, then .lowdma (memory an ISA DMA
 * controller can reach: the first 16 MiB). */
ENTRY(_start)

SECTIONS
{
    . = 1M;
    kernel_start = .;

    .text : ALIGN(4K)
    {
        KEEP(*(.multiboot))
        /* ISA DMA buffers (sb16.zig): right after the header, so they stay
         * below 16 MiB however big the kernel grows (19 MiB with wine). */
        . = ALIGN(8K);
        KEEP(*(.lowdma))
        /* From here to ro_end: write-protected once paging is on (vm.zig). */
        . = ALIGN(4K);
        ro_start = .;
        *(.text .text.*)
        . = ALIGN(4K);
        text_end = .;
    }

    .rodata : ALIGN(4K)
    {
        *(.rodata .rodata.*)
        . = ALIGN(4K);
        ro_end = .;
    }

    .data : ALIGN(4K)
    {
        *(.data .data.*)
        /* The wine guest's thread locals (wine_build.zig), swapped per fiber
         * by fiber.zig. */
        . = ALIGN(16);
        wtls_start = .;
        KEEP(*(.wtls))
        wtls_end = .;
    }

    .bss : ALIGN(4K)
    {
        *(COMMON)
        *(.bss .bss.*)
    }

    kernel_end = .;

    /DISCARD/ :
    {
        *(.comment)
        *(.note .note.*)
    }
}
