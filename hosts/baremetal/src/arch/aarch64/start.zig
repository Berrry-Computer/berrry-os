//! aarch64 entry. QEMU's -kernel (virt) enters at EL1 (hvf, TCG) or EL2/EL3
//! (TCG with virtualization/secure on); the Pi firmware's armstub enters at
//! EL2 with x0 = the DTB. Secondary cores (if any got here) park. Then: drop
//! to EL1, FP/SIMD on (Zig and C use NEON registers in ordinary code), a
//! stack, zero .bss, the identity map + caches (cpu.zig), kmain(x0).
comptime {
    asm (
        \\.section .text.boot, "ax"
        \\.global _start
        \\_start:
        \\  mrs x9, mpidr_el1
        \\  and x9, x9, #0xff
        \\  cbz x9, 1f
        \\0:
        \\  wfe
        \\  b 0b
        \\1:
        \\  mov x19, x0
        \\  mrs x9, CurrentEL
        \\  lsr x9, x9, #2
        \\  cmp x9, #3
        \\  b.ne 2f
        // EL3 -> EL1: non-secure, lower ELs AArch64; EL2 also AArch64.
        \\  mov x9, #(1 << 0) | (1 << 10)
        \\  orr x9, x9, #(1 << 8)
        \\  msr scr_el3, x9
        \\  mov x9, #(1 << 31)
        \\  msr hcr_el2, x9
        \\  ldr x9, =0x30d00800
        \\  msr sctlr_el1, x9
        \\  mov x9, #0x3c5
        \\  msr spsr_el3, x9
        \\  adr x9, 3f
        \\  msr elr_el3, x9
        \\  eret
        \\2:
        \\  cmp x9, #2
        \\  b.ne 3f
        // EL2 -> EL1: AArch64 EL1, counters and timers for EL1, no offset.
        \\  mov x9, #(1 << 31)
        \\  msr hcr_el2, x9
        \\  mrs x9, cnthctl_el2
        \\  orr x9, x9, #3
        \\  msr cnthctl_el2, x9
        \\  msr cntvoff_el2, xzr
        \\  msr cptr_el2, xzr
        \\  ldr x9, =0x33ff
        \\  msr cptr_el2, x9
        \\  ldr x9, =0x30d00800
        \\  msr sctlr_el1, x9
        \\  mov x9, #0x3c5
        \\  msr spsr_el2, x9
        \\  adr x9, 3f
        \\  msr elr_el2, x9
        \\  eret
        \\3:
        \\  mov x9, #(3 << 20)
        \\  msr cpacr_el1, x9
        \\  isb
        \\  ldr x9, =__stack_top
        \\  mov sp, x9
        \\  ldr x9, =__bss_start
        \\  ldr x10, =__bss_end
        \\4:
        \\  cmp x9, x10
        \\  b.hs 5f
        \\  stp xzr, xzr, [x9], #16
        \\  b 4b
        \\5:
        \\  bl berrry_mmu_init
        \\  mov x0, x19
        \\  mov x1, #0
        \\  mov x29, xzr
        \\  mov x30, xzr
        \\  bl kmain
        \\6:
        \\  wfe
        \\  b 6b
        \\.ltorg
    );
}
