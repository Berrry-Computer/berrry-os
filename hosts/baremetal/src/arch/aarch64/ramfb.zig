//! QEMU's ramfb: a framebuffer in guest RAM that QEMU scans out, set up by
//! writing a 28-byte config to the fw_cfg file "etc/ramfb" (needs
//! `-device ramfb`). fw_cfg on arm virt is MMIO: data at +0, selector at +8,
//! DMA address at +16, all big-endian.
const std = @import("std");
const serial = @import("../../serial.zig");
const mmio = @import("../../mmio.zig");

const SEL_FILE_DIR = 0x19;

var base: usize = 0;

fn sel(s: u16) void {
    mmio.w16(base + 8, @byteSwap(s));
}
fn rd8() u8 {
    return mmio.r8(base);
}
fn rdBe32() u32 {
    var v: u32 = 0;
    for (0..4) |_| v = (v << 8) | rd8();
    return v;
}
fn rdBe16() u16 {
    return (@as(u16, rd8()) << 8) | rd8();
}

const Dma = extern struct { control: u32, length: u32, address: u64 };
var dma: Dma align(16) = undefined;
const Cfg = extern struct { addr: u64 align(4), fourcc: u32, flags: u32, width: u32, height: u32, stride: u32 };
var cfg: Cfg align(16) = undefined;

fn findFile(name: []const u8) ?u16 {
    sel(SEL_FILE_DIR);
    const n = rdBe32();
    var i: u32 = 0;
    while (i < n) : (i += 1) {
        _ = rdBe32(); // size
        const select = rdBe16();
        _ = rdBe16();
        var fname: [56]u8 = undefined;
        for (&fname) |*c| c.* = rd8();
        if (std.mem.eql(u8, std.mem.sliceTo(&fname, 0), name)) return select;
    }
    return null;
}

/// Point QEMU at a `w` x `h` XRGB8888 framebuffer at `fb_addr`. False if
/// there is no fw_cfg / ramfb.
pub fn setup(fwcfg: usize, fb_addr: usize, w: u32, h: u32) bool {
    base = fwcfg;
    // fw_cfg signature "QEMU"
    sel(0);
    if (rd8() != 'Q' or rd8() != 'E' or rd8() != 'M' or rd8() != 'U') return false;
    const f = findFile("etc/ramfb") orelse {
        serial.print("ramfb: no etc/ramfb (start QEMU with -device ramfb)\n", .{});
        return false;
    };
    cfg = .{
        .addr = @byteSwap(@as(u64, fb_addr)),
        .fourcc = @byteSwap(@as(u32, 0x34325258)), // DRM 'XR24'
        .flags = 0,
        .width = @byteSwap(w),
        .height = @byteSwap(h),
        .stride = @byteSwap(w * 4),
    };
    // control: select(16) | SELECT 0x08 | WRITE 0x10
    dma = .{
        .control = @byteSwap((@as(u32, f) << 16) | 0x08 | 0x10),
        .length = @byteSwap(@as(u32, @sizeOf(Cfg))),
        .address = @byteSwap(@as(u64, @intFromPtr(&cfg))),
    };
    asm volatile ("dsb sy" ::: .{ .memory = true });
    const a = @intFromPtr(&dma);
    mmio.w32(base + 16, @byteSwap(@as(u32, @truncate(a >> 32))));
    mmio.w32(base + 20, @byteSwap(@as(u32, @truncate(a)))); // the low half starts the transfer
    var spin: u32 = 0;
    const ctl: *volatile u32 = &dma.control;
    while (@byteSwap(ctl.*) & ~@as(u32, 1) != 0 and spin < 10_000_000) : (spin += 1) {}
    if (@byteSwap(ctl.*) & 1 != 0) {
        serial.print("ramfb: fw_cfg DMA error\n", .{});
        return false;
    }
    return true;
}
