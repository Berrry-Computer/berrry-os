//! virtio-net on the virtio-mmio transport (QEMU virt's
//! virtio-net-device), polled: net.zig's NIC when there is no port I/O.
//! Queue 0 receives into 32 fixed buffers, queue 1 sends one frame at a
//! time from a fixed buffer (lwIP hands over one frame per linkoutput).
//! Every buffer starts with the 12-byte virtio_net_hdr (VERSION_1 layout).
const std = @import("std");
const vm = @import("virtio_mmio.zig");
const serial = @import("serial.zig");

const NRX = 32;
const NTX = 8;
const HDR = 12;
const BUF = 1536 + HDR;

var dev: vm.Dev = undefined;
pub var present = false;
pub var mac: [6]u8 = @splat(0);
pub var rx_packets: u64 = 0;
pub var tx_packets: u64 = 0;
pub var rx_bytes: u64 = 0;
pub var tx_bytes: u64 = 0;

var rxq: vm.Queue(NRX) align(4096) = .{};
var txq: vm.Queue(NTX) align(4096) = .{};
var rx_bufs: [NRX][BUF]u8 align(64) = undefined;
var tx_bufs: [NTX][BUF]u8 align(64) = undefined;
var tx_next: u16 = 0;
var tx_inflight: u16 = 0;

pub fn add(d: vm.Dev) void {
    if (present) return;
    dev = d;
    if (!d.beginWith(1 << 5)) { // VIRTIO_NET_F_MAC
        serial.print("virtio-net: {x}: FEATURES_OK refused\n", .{d.base});
        return;
    }
    for (&mac, 0..) |*b, i| b.* = d.cfgRd8(i);
    if (!rxq.setup(d, 0) or !txq.setup(d, 1)) {
        serial.print("virtio-net: {x}: queues\n", .{d.base});
        return;
    }
    for (0..NRX) |i| {
        rxq.desc[i] = .{ .addr = @intFromPtr(&rx_bufs[i]), .len = BUF, .flags = vm.DESC_WRITE, .next = 0 };
        rxq.push(@intCast(i));
    }
    d.ready();
    d.notify(0);
    present = true;
    serial.print("virtio-net: {x} mac {x:0>2}:{x:0>2}:{x:0>2}:{x:0>2}:{x:0>2}:{x:0>2}\n", .{ d.base, mac[0], mac[1], mac[2], mac[3], mac[4], mac[5] });
}

pub fn send(frame: []const u8) bool {
    if (!present or frame.len > BUF - HDR) return false;
    // Reclaim finished sends.
    while (txq.pop()) |_| tx_inflight -= 1;
    if (tx_inflight == NTX) return false;
    const i = tx_next;
    tx_next = (tx_next + 1) % NTX;
    const b = &tx_bufs[i];
    @memset(b[0..HDR], 0);
    @memcpy(b[HDR..][0..frame.len], frame);
    txq.desc[i] = .{ .addr = @intFromPtr(b), .len = @intCast(HDR + frame.len), .flags = 0, .next = 0 };
    txq.push(i);
    tx_inflight += 1;
    dev.notify(1);
    tx_packets += 1;
    tx_bytes += frame.len;
    return true;
}

/// Hand every received frame to `sink`, then give the buffers back.
pub fn poll(sink: *const fn ([]const u8) void) void {
    if (!present) return;
    var any = false;
    while (rxq.pop()) |u| {
        const n = u.len;
        if (n > HDR) {
            sink(rx_bufs[u.id][HDR..n]);
            rx_packets += 1;
            rx_bytes += n - HDR;
        }
        rxq.push(u.id);
        any = true;
    }
    if (any) {
        dev.notify(0);
        dev.wr(0x064, dev.rd(0x060));
    }
}
