//! virtio-blk on the virtio-mmio transport (QEMU virt's virtio-blk-device),
//! polled and synchronous: the disk behind ata.zig's API when there is no
//! port I/O, so persist.zig and fat32.zig (the data partition, Claude
//! Code's bytecode) run unchanged on aarch64. One request at a time:
//! header, data, status as a three-descriptor chain; the caller's buffer is
//! the data descriptor (memory is identity mapped and QEMU's DMA is cache
//! coherent), split into requests of at most MAX_REQ bytes.
const std = @import("std");
const vm = @import("virtio_mmio.zig");
const ata = @import("ata.zig");
const serial = @import("serial.zig");

const T_IN: u32 = 0;
const T_OUT: u32 = 1;
const T_FLUSH: u32 = 4;
const F_RO: u32 = 1 << 5;
const F_FLUSH: u32 = 1 << 9;
const MAX_REQ: usize = 4 << 20;

const Hdr = extern struct { type: u32, reserved: u32, sector: u64 };

var dev: vm.Dev = undefined;
var q: vm.Queue(8) align(4096) = .{};
var hdr: Hdr align(16) = undefined;
var status: u8 align(16) = 0;
var flush_ok = false;
var read_only = false;
pub var present = false;
pub var reads: u64 = 0;
pub var read_bytes: u64 = 0;

pub fn add(d: vm.Dev) void {
    if (present) return;
    dev = d;
    if (!d.beginWith(F_FLUSH | F_RO)) {
        serial.print("virtio-blk: {x}: FEATURES_OK refused\n", .{d.base});
        return;
    }
    const feats = blk: {
        d.wr(0x014, 0);
        break :blk d.rd(0x010);
    };
    flush_ok = feats & F_FLUSH != 0;
    read_only = feats & F_RO != 0;
    if (!q.setup(d, 0)) {
        serial.print("virtio-blk: {x}: queue\n", .{d.base});
        return;
    }
    d.ready();
    var cap: u64 = 0;
    for (0..8) |i| cap |= @as(u64, d.cfgRd8(i)) << @intCast(i * 8);
    present = true;
    ata.backend = .{ .read = read, .write = write };
    ata.sectors = @intCast(@min(cap, std.math.maxInt(u32)));
    ata.present = cap != 0;
    const m = "virtio-blk";
    @memcpy(ata.model[0..m.len], m);
    serial.print("virtio-blk: {x}: {d} sectors ({d} MiB){s}{s}\n", .{ d.base, cap, cap / 2048, if (flush_ok) ", flush" else "", if (read_only) ", read-only" else "" });
}

/// One request; `data` null for a flush.
fn request(kind: u32, sector: u64, data: ?[]u8) ata.Error!void {
    hdr = .{ .type = kind, .reserved = 0, .sector = sector };
    status = 0xff;
    q.desc[0] = .{ .addr = @intFromPtr(&hdr), .len = @sizeOf(Hdr), .flags = vm.DESC_NEXT, .next = 1 };
    if (data) |b| {
        q.desc[1] = .{ .addr = @intFromPtr(b.ptr), .len = @intCast(b.len), .flags = vm.DESC_NEXT | (if (kind == T_IN) vm.DESC_WRITE else 0), .next = 2 };
    } else q.desc[0].next = 2;
    q.desc[2] = .{ .addr = @intFromPtr(&status), .len = 1, .flags = vm.DESC_WRITE, .next = 0 };
    q.push(0);
    dev.notify(0);
    var spins: u64 = 0;
    while (q.pop() == null) : (spins += 1) {
        if (spins > 4_000_000_000) return error.Timeout;
        std.atomic.spinLoopHint();
    }
    // Acknowledge the interrupt the device raised (we poll; keep it quiet).
    dev.wr(0x064, dev.rd(0x060));
    vm.barrier();
    const st: *volatile u8 = &status;
    if (st.* != 0) return error.DeviceError;
}

fn transfer(kind: u32, lba: u32, buf: []u8) ata.Error!void {
    if (!present) return error.NoDrive;
    const total = buf.len / 512 * 512;
    if (@as(u64, lba) + total / 512 > ata.sectors) return error.OutOfRange;
    var off: usize = 0;
    while (off < total) {
        const n = @min(total - off, MAX_REQ);
        try request(kind, @as(u64, lba) + off / 512, buf[off..][0..n]);
        off += n;
    }
}

fn read(lba: u32, buf: []u8) ata.Error!void {
    try transfer(T_IN, lba, buf);
    reads += 1;
    read_bytes += buf.len;
}

fn write(lba: u32, buf: []const u8) ata.Error!void {
    if (read_only) return error.DeviceError;
    // The device only reads a T_OUT data buffer.
    try transfer(T_OUT, lba, @constCast(buf));
    if (flush_ok) try request(T_FLUSH, 0, null);
}
