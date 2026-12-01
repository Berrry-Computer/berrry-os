//! libc calls only the wine guest (engine/wine + wasm2c's runtime, built
//! with -Dwine=true) references, kept out of libc.zig: setjmp/longjmp (the
//! wasm trap path), signal-mask stubs (there are no signals) and the libm
//! functions the generated code uses that compiler_rt does not export.
//! Threads (pthreads on fibers, C11 mtx_*) are threads.zig.
const std = @import("std");
const math = std.math;

// ---- setjmp / longjmp (musl i386 jmp_buf: ebx esi edi ebp esp eip) ---------------
// sigsetjmp ignores the mask: nothing here ever changes one.
comptime {
    asm (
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
