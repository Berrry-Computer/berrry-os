//! QEMU's arm `virt` machine (-M virt,gic-version=2): RAM from 1 GiB, a
//! GICv2, PL011 at 0x09000000, PL031 RTC, fw_cfg (ramfb), and 32 virtio-mmio
//! slots (input, net, blk, sound). Peripheral addresses are the fixed ones from QEMU's hw/arm/virt.c
//! memmap; only the RAM size comes from the device tree.
const std = @import("std");
const serial = @import("../../serial.zig");
const boot = @import("../../boot.zig");
const fb = @import("../../fb.zig");
const fdt = @import("fdt.zig");
const ramfb = @import("ramfb.zig");
const vm = @import("../../virtio_mmio.zig");
const vinput = @import("../../virtio_input.zig");
const vnet = @import("../../virtio_net.zig");
const vblk = @import("../../virtio_blk.zig");
const vsnd = @import("../../virtio_snd.zig");
const common = @import("common.zig");

pub const name = "QEMU virt";
pub const uart: usize = 0x0900_0000;
pub const gic: ?struct { dist: usize, cpu: usize } = .{ .dist = 0x0800_0000, .cpu = 0x0801_0000 };
pub const local_intc: ?usize = null;
pub const counter_hz_fallback: u64 = 62_500_000;
const rtc: usize = 0x0901_0000;
const fw_cfg: usize = 0x0902_0000;
const virtio_base: usize = 0x0a00_0000;
const ram_base: u64 = 0x4000_0000;

pub fn isRam(pa: u64) bool {
    return pa >= ram_base;
}

pub fn uartInit() bool {
    return true; // QEMU's PL011 needs no setup
}

pub fn rtcEpochSeconds() i64 {
    return @import("../../mmio.zig").r32(rtc);
}

const FB_W = 800;
const FB_H = 600;

pub fn bootParse(x0: usize) void {
    // ELF -kernel: QEMU does not pass x0, but puts the DTB at the base of RAM.
    const dtb: usize = if (fdt.valid(x0)) x0 else if (fdt.valid(ram_base)) ram_base else 0;
    var ram_end: u64 = ram_base + (512 << 20);
    if (dtb != 0) {
        if (fdt.memory(dtb)) |m| ram_end = m.base + m.size;
        serial.print("dtb: {x} ({d} bytes), RAM {x}-{x}\n", .{ dtb, fdt.totalSize(dtb), ram_base, ram_end });
    } else serial.print("dtb: none, assuming 512 MiB\n", .{});
    ram_end = @min(ram_end, 4 << 30); // the identity map covers 4 GiB
    // The framebuffer: the top 2 MiB-aligned chunk of RAM.
    const fb_bytes = std.mem.alignForward(usize, FB_W * FB_H * 4, 2 << 20);
    const fb_addr: usize = @intCast(ram_end - fb_bytes);
    common.setHeapAndRoot(fb_addr);
    if (ramfb.setup(fw_cfg, fb_addr, FB_W, FB_H)) {
        fb.setup(fb_addr, FB_W * 4, FB_W, FB_H, 32, 16, 8, 0);
        serial.print("ramfb: {d}x{d} at {x}\n", .{ FB_W, FB_H, fb_addr });
    }
}

fn found(_: void, d: vm.Dev) void {
    switch (d.id) {
        1 => vnet.add(d),
        2 => vblk.add(d),
        18 => vinput.add(d),
        // virtio-sound; slot i interrupts on SPI 16 + i (hw/arm/virt.c), GIC INTID 48 + i
        25 => vsnd.add(d, @intCast(48 + (d.base - virtio_base) / 0x200)),
        else => serial.print("virtio-mmio: {x}: device {d} (no driver)\n", .{ d.base, d.id }),
    }
}

fn foundStorage(_: void, d: vm.Dev) void {
    if (d.id == 2) vblk.add(d);
}

/// The data disk (virtio-blk) only: persist.init runs before init().
pub fn initStorage() void {
    vm.scan(virtio_base, 32, {}, foundStorage);
}

pub fn init() void {
    vm.scan(virtio_base, 32, {}, found);
}

pub fn pollInput() void {
    vinput.poll();
}

pub fn pollPointer() ?vinput.Sample {
    return vinput.pollPointer();
}
