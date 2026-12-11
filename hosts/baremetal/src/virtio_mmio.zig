//! virtio over MMIO (the "virtio-mmio" transport, version 2), the way QEMU's
//! arm `virt` machine exposes its virtio devices: 32 register windows of
//! 0x200 bytes, no PCI. Polled, no interrupts: the main loop reaps the used
//! rings (virtio_input.zig). Memory is identity mapped, so a buffer's
//! address is its bus address.
const std = @import("std");
const serial = @import("serial.zig");
const mmio = @import("mmio.zig");

pub const MAGIC = 0x74726976; // "virt"

pub const Dev = struct {
    base: usize,
    id: u32,

    pub fn rd(self: Dev, off: usize) u32 {
        return mmio.r32(self.base + off);
    }
    pub fn wr(self: Dev, off: usize, v: u32) void {
        mmio.w32(self.base + off, v);
    }
    pub fn cfgRd8(self: Dev, off: usize) u8 {
        return mmio.r8(self.base + 0x100 + off);
    }
    pub fn cfgWr8(self: Dev, off: usize, v: u8) void {
        mmio.w8(self.base + 0x100 + off, v);
    }

    /// Reset, ACKNOWLEDGE + DRIVER, accept VIRTIO_F_VERSION_1 plus the
    /// device-specific `low` feature bits it offers, FEATURES_OK. False
    /// when the device refuses.
    pub fn begin(self: Dev) bool {
        return self.beginWith(0);
    }
    pub fn beginWith(self: Dev, low: u32) bool {
        self.wr(0x070, 0);
        self.wr(0x070, 1 | 2);
        self.wr(0x014, 0);
        const offered = self.rd(0x010);
        self.wr(0x024, 1);
        self.wr(0x020, 1); // feature bit 32: VERSION_1
        self.wr(0x024, 0);
        self.wr(0x020, low & offered);
        self.wr(0x070, 1 | 2 | 8);
        return self.rd(0x070) & 8 != 0;
    }
    pub fn ready(self: Dev) void {
        self.wr(0x070, 1 | 2 | 8 | 4);
    }
    pub fn notify(self: Dev, q: u32) void {
        self.wr(0x050, q);
    }
};

/// Walk the `count` windows from `base` (stride 0x200) and call `found` for
/// each live device.
pub fn scan(base: usize, count: usize, ctx: anytype, comptime found: fn (@TypeOf(ctx), Dev) void) void {
    var i: usize = 0;
    while (i < count) : (i += 1) {
        const d = Dev{ .base = base + i * 0x200, .id = 0 };
        if (d.rd(0x000) != MAGIC) continue;
        const ver = d.rd(0x004);
        const id = d.rd(0x008);
        if (id == 0) continue; // empty slot
        if (ver != 2) {
            serial.print("virtio-mmio: slot {d} device {d} is legacy (v{d}): start QEMU with -global virtio-mmio.force-legacy=false\n", .{ i, id, ver });
            continue;
        }
        found(ctx, .{ .base = d.base, .id = id });
    }
}

pub const Desc = extern struct { addr: u64, len: u32, flags: u16, next: u16 };
pub const DESC_NEXT: u16 = 1;
pub const DESC_WRITE: u16 = 2;

/// A split virtqueue of N entries in one page-aligned block.
pub fn Queue(comptime N: u16) type {
    return extern struct {
        const Self = @This();
        desc: [N]Desc align(4096) = undefined,
        avail_flags: u16 = 0,
        avail_idx: u16 = 0,
        avail_ring: [N]u16 = undefined,
        used_flags: u16 align(4) = 0,
        used_idx: u16 = 0,
        used_ring: [N]extern struct { id: u32, len: u32 } = undefined,
        last_used: u16 = 0,

        pub fn setup(self: *Self, d: Dev, q: u32) bool {
            d.wr(0x030, q);
            const max = d.rd(0x034);
            if (max == 0 or max < N) return false;
            d.wr(0x038, N);
            const a = @intFromPtr(&self.desc);
            const av = @intFromPtr(&self.avail_flags);
            const us = @intFromPtr(&self.used_flags);
            d.wr(0x080, @truncate(a));
            d.wr(0x084, @truncate(a >> 32));
            d.wr(0x090, @truncate(av));
            d.wr(0x094, @truncate(av >> 32));
            d.wr(0x0a0, @truncate(us));
            d.wr(0x0a4, @truncate(us >> 32));
            d.wr(0x044, 1);
            return true;
        }

        /// Offer descriptor `i` (already filled) to the device.
        pub fn push(self: *Self, i: u16) void {
            const idx: *volatile u16 = &self.avail_idx;
            const ring: *volatile u16 = &self.avail_ring[idx.* % N];
            ring.* = i;
            barrier();
            idx.* +%= 1;
            barrier();
        }

        /// The next descriptor the device has finished with, if any.
        pub fn pop(self: *Self) ?struct { id: u16, len: u32 } {
            barrier();
            const used: *volatile u16 = &self.used_idx;
            if (used.* == self.last_used) return null;
            barrier();
            const e: *volatile @TypeOf(self.used_ring[0]) = &self.used_ring[self.last_used % N];
            self.last_used +%= 1;
            return .{ .id = @intCast(e.id), .len = e.len };
        }
    };
}

pub inline fn barrier() void {
    switch (@import("builtin").cpu.arch) {
        .aarch64 => asm volatile ("dmb sy" ::: .{ .memory = true }),
        else => asm volatile ("" ::: .{ .memory = true }),
    }
}
