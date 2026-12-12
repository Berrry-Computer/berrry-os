/* Berrry OS bare-metal kernel (x86_64, Limine boot protocol). Linked in the
 * top 2 GiB (the kernel code model); Limine picks the physical pages and
 * reports them (arch/x86/limine64.zig translates for DMA). One PT_LOAD per
 * permission so Limine maps text RX, rodata R, data/bss RW. */
ENTRY(_start)

PHDRS
{
    text   PT_LOAD FLAGS(5);
    rodata PT_LOAD FLAGS(4);
    data   PT_LOAD FLAGS(6);
}

SECTIONS
{
    . = 0xffffffff80000000;
    kernel_start = .;

    .text : ALIGN(4K)
    {
        ro_start = .;
        *(.text .text.*)
        . = ALIGN(4K);
        text_end = .;
    } :text

    . = ALIGN(4K);
    .rodata : ALIGN(4K)
    {
        *(.rodata .rodata.*)
        . = ALIGN(4K);
        ro_end = .;
    } :rodata

    . = ALIGN(4K);
    .data : ALIGN(4K)
    {
        KEEP(*(.limine_requests_start))
        KEEP(*(.limine_requests))
        KEEP(*(.limine_requests_end))
        *(.data .data.*)
        . = ALIGN(16);
        wtls_start = .;
        KEEP(*(.wtls))
        wtls_end = .;
    } :data

    .bss : ALIGN(4K)
    {
        *(COMMON)
        *(.bss .bss.*)
    } :data

    kernel_end = .;

    /DISCARD/ :
    {
        *(.eh_frame*)
        *(.comment)
        *(.note .note.*)
    }
}
