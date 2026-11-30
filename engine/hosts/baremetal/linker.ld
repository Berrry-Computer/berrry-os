/* Berrry OS bare-metal kernel (i386, multiboot1). Linked at 1 MiB, identity
 * mapped, paging off. The multiboot header must sit in the first 8 KiB of the
 * file, so .multiboot goes first. */
ENTRY(_start)

SECTIONS
{
    . = 1M;
    kernel_start = .;

    .text : ALIGN(4K)
    {
        KEEP(*(.multiboot))
        *(.text .text.*)
    }

    .rodata : ALIGN(4K)
    {
        *(.rodata .rodata.*)
    }

    .data : ALIGN(4K)
    {
        *(.data .data.*)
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
