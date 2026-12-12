//! What the loader handed over: framebuffer, memory map, modules. On i386
//! `parse` reads the multiboot1 info block; the other arch entries fill
//! `modules`, `heap_start`/`heap_end` and fb.setup themselves. Everything
//! the kernel needs is copied out here, so the info block itself (wherever
//! the loader put it) is never read again and can be overwritten by the heap.
const std = @import("std");
const serial = @import("serial.zig");
const fb = @import("fb.zig");
const arch = @import("arch.zig");

extern const kernel_start: u8;
extern const kernel_end: u8;

pub const Module = struct { start: usize, end: usize, name: [64]u8 = @splat(0) };
pub var modules: [8]Module = undefined;
pub var module_count: usize = 0;

pub var heap_start: usize = 0;
pub var heap_end: usize = 0;
pub var mem_total_kb: u32 = 0;
/// 8 KiB of RAM below 16 MiB inside one 64 KiB page, carved off the heap by
/// a loader whose kernel image sits above 16 MiB (limine64.zig): the
/// SB16's ISA DMA buffer. 0 = none (the i386 image has .lowdma instead).
pub var lowdma: usize = 0;

fn rd32(a: u32) u32 {
    return @as(*align(1) const u32, @ptrFromInt(a)).*;
}
fn rd64(a: u32) u64 {
    return @as(*align(1) const u64, @ptrFromInt(a)).*;
}
fn rd8(a: u32) u8 {
    return @as(*const u8, @ptrFromInt(a)).*;
}

pub fn parse(info: u32) void {
    const flags = rd32(info);
    serial.print("multiboot: flags={x}\n", .{flags});
    if (flags & (1 << 9) != 0) {
        const name: [*:0]const u8 = @ptrFromInt(rd32(info + 64));
        serial.print("loader: {s}\n", .{name});
    }
    // modules
    if (flags & (1 << 3) != 0) {
        const count = rd32(info + 20);
        const base = rd32(info + 24);
        var i: u32 = 0;
        while (i < count and module_count < modules.len) : (i += 1) {
            const m = base + i * 16;
            var mod = Module{ .start = rd32(m), .end = rd32(m + 4) };
            const s = rd32(m + 8);
            if (s != 0) {
                const str: [*:0]const u8 = @ptrFromInt(s);
                const span = std.mem.span(str);
                const n = @min(span.len, mod.name.len - 1);
                @memcpy(mod.name[0..n], span[0..n]);
            }
            serial.print("module {d}: {x}-{x} ({d} KiB) '{s}'\n", .{ i, mod.start, mod.end, (mod.end - mod.start) / 1024, std.mem.sliceTo(&mod.name, 0) });
            modules[module_count] = mod;
            module_count += 1;
        }
    }
    // framebuffer
    if (flags & (1 << 12) != 0) {
        const lo = rd32(info + 88);
        const hi = rd32(info + 92);
        const pitch = rd32(info + 96);
        const w = rd32(info + 100);
        const h = rd32(info + 104);
        const bpp = rd8(info + 108);
        const typ = rd8(info + 109);
        var rp: u8 = 16;
        var gp: u8 = 8;
        var bp: u8 = 0;
        if (typ == 1) {
            rp = rd8(info + 110);
            gp = rd8(info + 112);
            bp = rd8(info + 114);
        }
        serial.print("framebuffer: {x}:{x} {d}x{d}x{d} pitch={d} type={d} rgb@{d},{d},{d}\n", .{ hi, lo, w, h, bpp, pitch, typ, rp, gp, bp });
        if (hi == 0 and typ == 1) fb.setup(lo, pitch, w, h, bpp, rp, gp, bp);
    } else {
        serial.print("framebuffer: none from the loader\n", .{});
    }
    // memory map: the biggest usable region above 1 MiB is the heap
    const kstart: u32 = @intFromPtr(&kernel_start);
    const kend: u32 = @intFromPtr(&kernel_end);
    serial.print("kernel: {x}-{x} ({d} KiB)\n", .{ kstart, kend, (kend - kstart) / 1024 });
    if (flags & (1 << 6) != 0) {
        const len = rd32(info + 44);
        const addr = rd32(info + 48);
        var p = addr;
        var best_lo: u32 = 0;
        var best_hi: u32 = 0;
        while (p < addr + len) {
            const size = rd32(p);
            const base = rd64(p + 4);
            const length = rd64(p + 12);
            const typ = rd32(p + 20);
            serial.print("  mem {x:0>9}-{x:0>9} type {d}\n", .{ base, base + length, typ });
            if (typ == 1 and base < 0x1_0000_0000) {
                mem_total_kb +%= @truncate(length / 1024);
                var lo: u64 = base;
                const hi: u64 = @min(base + length, 0xffff_f000);
                if (lo < 0x100000) lo = 0x100000;
                // step over the kernel and modules that sit inside this region
                if (kend > lo and kstart < hi) lo = @max(lo, kend);
                for (modules[0..module_count]) |m| {
                    if (m.end > lo and m.start < hi) lo = @max(lo, m.end);
                }
                lo = std.mem.alignForward(u64, lo, 4096);
                if (hi > lo and hi - lo > best_hi - best_lo) {
                    best_lo = @intCast(lo);
                    best_hi = @intCast(hi);
                }
            }
            p += size + 4;
        }
        heap_start = best_lo;
        heap_end = best_hi;
    } else {
        heap_start = std.mem.alignForward(u32, kend, 4096);
        heap_end = 0x100000 + rd32(info + 8) * 1024;
    }
    serial.print("heap: {x}-{x} ({d} MiB)\n", .{ heap_start, heap_end, (heap_end - heap_start) >> 20 });
}
