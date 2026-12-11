//! Berrry OS on bare metal: kernel entry. The arch entry (src/arch/*: a
//! multiboot1 loader on i386, Limine's own protocol on x86_64, QEMU's
//! -kernel or the Pi firmware on aarch64) drops us here with a framebuffer,
//! a memory map and the widget tree as a tar module. No OS underneath:
//! these files are the drivers, the libc the engine links against, and the
//! BerrryHost.
const std = @import("std");
const builtin = @import("builtin");
const arch = @import("arch.zig");
const serial = @import("serial.zig");
const fb = @import("fb.zig");
const boot = @import("boot.zig");
const build_options = @import("build_options");

comptime {
    if (!build_options.demo) _ = @import("libc.zig");
    if (build_options.wine) _ = @import("libc_wine.zig");
    // The entry point (`_start`, which calls kmain) of this architecture.
    _ = switch (builtin.cpu.arch) {
        .x86 => @import("arch/x86/multiboot.zig"),
        .x86_64 => @import("arch/x86/limine64.zig"),
        .aarch64 => @import("arch/aarch64/start.zig"),
        else => unreachable,
    };
}

/// Called by the arch entry with its loader's two words: multiboot1's
/// magic + info block (i386), the DTB address (aarch64), nothing (x86_64:
/// Limine's answers are in its request structs).
export fn kmain(magic: usize, info_addr: usize) callconv(.c) noreturn {
    arch.mark("kmain", .{});
    arch.earlyInit();
    serial.init();
    arch.mark("serial.init", .{});
    serial.write("\nberrry\n");
    if (comptime arch.is_i386) {
        if (magic != 0x2badb002) {
            serial.print("not booted by a multiboot1 loader (eax={x})\n", .{magic});
            arch.halt();
        }
        boot.parse(info_addr);
    } else {
        arch.impl.bootParse(magic, info_addr);
    }
    arch.mark("boot.parse", .{});
    arch.init();
    arch.sti();
    arch.mark("arch.init (GDT/IDT/PIC/PIT/x87)", .{});
    serial.print(if (arch.has_port_io) "arch: GDT/IDT/PIC/PIT up, ms={d}\n" else "arch: vectors/GIC/timer up, ms={d}\n", .{arch.millis()});
    if (comptime arch.is_x86) if (fb.ok) serial.print("fb: write-combining {s}\n", .{arch.mtrrWriteCombine(@intFromPtr(fb.addr), fb.pitch * fb.height)});
    if (build_options.demo) {
        @import("demo.zig").run();
    } else {
        @import("host.zig").run();
    }
    arch.halt();
}

pub fn panic(msg: []const u8, _: ?*std.builtin.StackTrace, ret_addr: ?usize) noreturn {
    arch.cli();
    serial.print("\n*** KERNEL PANIC: {s} (ret={x})\n", .{ msg, ret_addr orelse 0 });
    // Walk the frame-pointer chain (kept on every arch): [fp] = caller's
    // fp, [fp + word] = return address (ebp/rbp on x86, x29 on aarch64).
    var fp: usize = @frameAddress();
    var n: u32 = 0;
    while (fp >= 0x1000 and fp % @sizeOf(usize) == 0 and n < 16) : (n += 1) {
        const frame: [*]const usize = @ptrFromInt(fp);
        if (frame[1] == 0) break;
        serial.print("    at {x}\n", .{frame[1]});
        if (frame[0] <= fp) break;
        fp = frame[0];
    }
    if (fb.ok) {
        fb.fillRect(0, 0, fb.width, 8, 255, 0, 0);
        fb.flush();
    }
    arch.halt();
}
