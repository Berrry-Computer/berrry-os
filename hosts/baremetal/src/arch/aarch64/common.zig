//! What every aarch64 board does the same: the widget tree is linked into
//! the kernel (build.zig -Droot_tar=..., no loader modules on these boot
//! paths), and the heap runs from the end of the kernel image to wherever
//! the board's reserved memory (framebuffer) starts.
const std = @import("std");
const boot = @import("../../boot.zig");
const serial = @import("../../serial.zig");

const root_tar = @embedFile("root.tar");
extern const kernel_end: u8;

pub fn setHeapAndRoot(heap_end: usize) void {
    if (root_tar.len > 0) {
        boot.modules[0] = .{ .start = @intFromPtr(root_tar.ptr), .end = @intFromPtr(root_tar.ptr) + root_tar.len };
        @memcpy(boot.modules[0].name[0..8], "root.tar");
        boot.module_count = 1;
    } else serial.print("ramfs: no root.tar linked in (build with -Droot_tar=...)\n", .{});
    boot.heap_start = std.mem.alignForward(usize, @intFromPtr(&kernel_end), 4096);
    boot.heap_end = heap_end;
    boot.mem_total_kb = @intCast((heap_end - boot.heap_start) / 1024);
    serial.print("heap: {x}-{x} ({d} MiB)\n", .{ boot.heap_start, boot.heap_end, (boot.heap_end - boot.heap_start) >> 20 });
}
