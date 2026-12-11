//! USB Ethernet, CDC-ECM (communications class 2/6, data class 0x0a with
//! bulk IN/OUT in alternate setting 1) on usb_dwc2.zig: QEMU's usb-net, and
//! the many ECM adapters/phones that speak it. Raw Ethernet frames, one per
//! bulk transfer (a short packet or a zero-length one ends it), handed to
//! net.zig's lwIP netif like virtio-net's.
//!
//! Not here: the Pi 3B/3B+'s on-board LAN9514/LAN7515 (SMSC vendor
//! protocol, smsc95xx/lan78xx, which QEMU does not model) and RNDIS.
const std = @import("std");
const usb = @import("usb_dwc2.zig");
const serial = @import("serial.zig");

pub var present = false;
pub var mac: [6]u8 = .{ 0x02, 0x00, 0x00, 0x00, 0x00, 0x01 };
pub var rx_packets: u32 = 0;
pub var rx_bytes: u64 = 0;
pub var tx_packets: u32 = 0;
pub var tx_bytes: u64 = 0;

var in_pipe: usb.Pipe = undefined;
var out_pipe: usb.Pipe = undefined;
var rx_buf: [2048]u8 align(64) = undefined;
var tx_buf: [2048]u8 align(64) = undefined;

pub fn register() void {
    for (&usb.class_hooks) |*h| {
        if (h.* == null) {
            h.* = probe;
            return;
        }
    }
}

fn hexNibble(c: u16) ?u8 {
    return switch (c) {
        '0'...'9' => @intCast(c - '0'),
        'a'...'f' => @intCast(c - 'a' + 10),
        'A'...'F' => @intCast(c - 'A' + 10),
        else => null,
    };
}

fn probe(d: *usb.Device, iface: []const u8, cfg: []const u8) bool {
    if (present or iface[5] != 2 or iface[6] != 6) return false;
    const comm_if = iface[2];
    // The Ethernet functional descriptor (CS_INTERFACE 0x24, subtype 0x0f): iMACAddress.
    var mac_idx: u8 = 0;
    var off: usize = iface[0];
    while (off + 2 <= iface.len and iface[off] >= 2) : (off += iface[off]) {
        if (iface[off + 1] == 4) break;
        if (iface[off + 1] == 0x24 and off + 4 <= iface.len and iface[off + 2] == 0x0f) mac_idx = iface[off + 3];
    }
    // The data interface's alternate setting with the bulk endpoints.
    off = 0;
    var data: ?[]const u8 = null;
    while (off + 9 <= cfg.len and cfg[off] >= 2) : (off += cfg[off]) {
        if (cfg[off + 1] == 4 and cfg[off + 5] == 0x0a and usb.endpoint(cfg[off..], true, .bulk) != null) {
            data = cfg[off..];
            break;
        }
    }
    const di = data orelse {
        serial.print("usb-net: addr {d}: no data interface\n", .{d.addr});
        return false;
    };
    const ep_in = usb.endpoint(di, true, .bulk).?;
    const ep_out = usb.endpoint(di, false, .bulk) orelse return false;
    in_pipe = usb.openPipe(d, ep_in) catch return false;
    out_pipe = usb.openPipe(d, ep_out) catch return false;
    _ = usb.control(d, 0x01, 11, di[3], di[2], usb.noData()) catch |e| { // SET_INTERFACE
        serial.print("usb-net: SET_INTERFACE: {s}\n", .{@errorName(e)});
    };
    // Directed + broadcast + multicast (SET_ETHERNET_PACKET_FILTER).
    _ = usb.control(d, 0x21, 0x43, 0x1c, comm_if, usb.noData()) catch {};
    if (mac_idx != 0) {
        var sd: [32]u8 = undefined;
        if (usb.getDescriptor(d, 3, mac_idx, 0x0409, &sd)) |n| {
            if (n >= 2 + 24) {
                var ok = true;
                for (0..6) |k| {
                    const hi = hexNibble(std.mem.readInt(u16, sd[2 + k * 4 ..][0..2], .little));
                    const lo = hexNibble(std.mem.readInt(u16, sd[4 + k * 4 ..][0..2], .little));
                    if (hi == null or lo == null) ok = false else mac[k] = (hi.? << 4) | lo.?;
                }
                // That is the adapter's own address; the host side uses another
                // one (as Linux's cdc_ether does with a locally administered bit).
                if (ok) mac[5] ^= 1;
                if (ok) mac[0] |= 2;
            }
        } else |_| {}
    }
    present = true;
    serial.print("usb-net: addr {d}: CDC-ECM, mac {x:0>2}:{x:0>2}:{x:0>2}:{x:0>2}:{x:0>2}:{x:0>2}, bulk in {d}/out {d} mps {d}\n", .{ d.addr, mac[0], mac[1], mac[2], mac[3], mac[4], mac[5], in_pipe.ep, out_pipe.ep, in_pipe.mps });
    return true;
}

pub fn send(frame: []const u8) bool {
    if (!present or frame.len > tx_buf.len) return false;
    @memcpy(tx_buf[0..frame.len], frame);
    usb.bulkOut(&out_pipe, tx_buf[0..frame.len], true) catch return false;
    tx_packets += 1;
    tx_bytes += frame.len;
    return true;
}

pub fn poll(sink: *const fn ([]const u8) void) void {
    if (!present) return;
    var k: u32 = 0;
    while (k < 8) : (k += 1) {
        const n = usb.pollIn(&in_pipe, rx_buf[0..1600]) orelse return;
        if (n < 14) continue;
        rx_packets += 1;
        rx_bytes += n;
        sink(rx_buf[0..n]);
    }
}
