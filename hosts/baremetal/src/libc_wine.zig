//! libc calls only the wine guest (engine/wine + wasm2c's runtime, built
//! with -Dwine=true) references, kept out of libc.zig: setjmp/longjmp (the
//! wasm trap path), signal-mask stubs (there are no signals) and the libm
//! functions the generated code uses that compiler_rt does not export.
//! Threads (pthreads on fibers, C11 mtx_*) are threads.zig.
const std = @import("std");
const math = std.math;

// ---- setjmp / longjmp (musl i386 jmp_buf: ebx esi edi ebp esp eip) ---------------
// sigsetjmp ignores the mask: nothing here ever changes one.
// aarch64: musl's jmp_buf (22 words): x19-x30 at 0-88, sp at 104, d8-d15
// at 112-168; x18 (allocated by LLVM freestanding, fiber.zig) in the
// unused word at 96.
const setjmp_a64 =
    \\.text
    \\.global setjmp
    \\.global _setjmp
    \\.global sigsetjmp
    \\.global __sigsetjmp
    \\.type setjmp, @function
    \\.type _setjmp, @function
    \\.type sigsetjmp, @function
    \\.type __sigsetjmp, @function
    \\setjmp:
    \\_setjmp:
    \\sigsetjmp:
    \\__sigsetjmp:
    \\  stp x19, x20, [x0, #0]
    \\  stp x21, x22, [x0, #16]
    \\  stp x23, x24, [x0, #32]
    \\  stp x25, x26, [x0, #48]
    \\  stp x27, x28, [x0, #64]
    \\  stp x29, x30, [x0, #80]
    \\  mov x2, sp
    \\  stp x18, x2, [x0, #96]
    \\  stp d8, d9, [x0, #112]
    \\  stp d10, d11, [x0, #128]
    \\  stp d12, d13, [x0, #144]
    \\  stp d14, d15, [x0, #160]
    \\  mov x0, #0
    \\  ret
    \\.global longjmp
    \\.global _longjmp
    \\.global siglongjmp
    \\.type longjmp, @function
    \\.type _longjmp, @function
    \\.type siglongjmp, @function
    \\longjmp:
    \\_longjmp:
    \\siglongjmp:
    \\  ldp x19, x20, [x0, #0]
    \\  ldp x21, x22, [x0, #16]
    \\  ldp x23, x24, [x0, #32]
    \\  ldp x25, x26, [x0, #48]
    \\  ldp x27, x28, [x0, #64]
    \\  ldp x29, x30, [x0, #80]
    \\  ldp x18, x2, [x0, #96]
    \\  mov sp, x2
    \\  ldp d8, d9, [x0, #112]
    \\  ldp d10, d11, [x0, #128]
    \\  ldp d12, d13, [x0, #144]
    \\  ldp d14, d15, [x0, #160]
    \\  cmp w1, #0
    \\  csinc w0, w1, wzr, ne
    \\  br x30
;
comptime {
    if (@import("builtin").cpu.arch == .aarch64) asm (setjmp_a64) else asm (
        \\.text
        \\.global setjmp
        \\.global _setjmp
        \\.global sigsetjmp
        \\.global __sigsetjmp
        \\.type setjmp, @function
        \\.type _setjmp, @function
        \\.type sigsetjmp, @function
        \\.type __sigsetjmp, @function
        \\setjmp:
        \\_setjmp:
        \\sigsetjmp:
        \\__sigsetjmp:
        \\  mov 4(%esp), %eax
        \\  mov %ebx, (%eax)
        \\  mov %esi, 4(%eax)
        \\  mov %edi, 8(%eax)
        \\  mov %ebp, 12(%eax)
        \\  lea 4(%esp), %ecx
        \\  mov %ecx, 16(%eax)
        \\  mov (%esp), %ecx
        \\  mov %ecx, 20(%eax)
        \\  xor %eax, %eax
        \\  ret
        \\.global longjmp
        \\.global _longjmp
        \\.global siglongjmp
        \\.type longjmp, @function
        \\.type _longjmp, @function
        \\.type siglongjmp, @function
        \\longjmp:
        \\_longjmp:
        \\siglongjmp:
        \\  mov 4(%esp), %edx
        \\  mov 8(%esp), %eax
        \\  cmp $1, %eax
        \\  adc $0, %eax
        \\  mov (%edx), %ebx
        \\  mov 4(%edx), %esi
        \\  mov 8(%edx), %edi
        \\  mov 12(%edx), %ebp
        \\  mov 16(%edx), %esp
        \\  jmp *20(%edx)
    );
}

// ---- signals: none ----------------------------------------------------------------

export fn sigemptyset(set: ?*[128]u8) c_int {
    if (set) |s| @memset(s, 0);
    return 0;
}
export fn sigaddset(_: ?*anyopaque, _: c_int) c_int {
    return 0;
}
export fn sigprocmask(_: c_int, _: ?*const anyopaque, old: ?*[128]u8) c_int {
    if (old) |s| @memset(s, 0);
    return 0;
}
export fn pthread_sigmask(_: c_int, _: ?*const anyopaque, old: ?*[128]u8) c_int {
    if (old) |s| @memset(s, 0);
    return 0;
}

// ---- libm the guest uses (exp2, log2, tan come from compiler_rt) ------------------------

/// wasm's f32.nearest: round half to even (as libc.zig's nearbyint).
export fn nearbyintf(x: f32) f32 {
    if (@abs(x - @trunc(x)) == 0.5) return 2.0 * @round(x / 2.0);
    return @round(x);
}
