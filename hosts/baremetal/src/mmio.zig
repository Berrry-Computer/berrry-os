//! Device register access. On aarch64 every access is one plain `ldr`/`str`
//! with no writeback: a hypervisor emulating the device (hvf under QEMU)
//! decodes the access from the exception syndrome, which a pair, SIMD or
//! post-indexed access does not carry (QEMU hvf asserts `isv`). A volatile
//! pointer alone lets LLVM pick those forms.
const builtin = @import("builtin");
const a64 = builtin.cpu.arch == .aarch64;

pub inline fn r32(a: usize) u32 {
    if (comptime a64) return asm volatile ("ldr %[v:w], [%[a]]"
        : [v] "=r" (-> u32),
        : [a] "r" (a),
        : .{ .memory = true });
    return @as(*volatile u32, @ptrFromInt(a)).*;
}
pub inline fn w32(a: usize, v: u32) void {
    if (comptime a64) return asm volatile ("str %[v:w], [%[a]]"
        :
        : [a] "r" (a),
          [v] "r" (v),
        : .{ .memory = true });
    @as(*volatile u32, @ptrFromInt(a)).* = v;
}
pub inline fn r16(a: usize) u16 {
    if (comptime a64) return @truncate(asm volatile ("ldrh %[v:w], [%[a]]"
        : [v] "=r" (-> u32),
        : [a] "r" (a),
        : .{ .memory = true }));
    return @as(*volatile u16, @ptrFromInt(a)).*;
}
pub inline fn w16(a: usize, v: u16) void {
    if (comptime a64) return asm volatile ("strh %[v:w], [%[a]]"
        :
        : [a] "r" (a),
          [v] "r" (@as(u32, v)),
        : .{ .memory = true });
    @as(*volatile u16, @ptrFromInt(a)).* = v;
}
pub inline fn r8(a: usize) u8 {
    if (comptime a64) return @truncate(asm volatile ("ldrb %[v:w], [%[a]]"
        : [v] "=r" (-> u32),
        : [a] "r" (a),
        : .{ .memory = true }));
    return @as(*volatile u8, @ptrFromInt(a)).*;
}
pub inline fn w8(a: usize, v: u8) void {
    if (comptime a64) return asm volatile ("strb %[v:w], [%[a]]"
        :
        : [a] "r" (a),
          [v] "r" (@as(u32, v)),
        : .{ .memory = true });
    @as(*volatile u8, @ptrFromInt(a)).* = v;
}
