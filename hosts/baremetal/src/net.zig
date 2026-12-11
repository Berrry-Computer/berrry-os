//! Networking: PCI scan -> NIC driver -> lwIP 2.2.1 (vendor/lwip,
//! NO_SYS=1 raw API) -> DHCP, DNS, TCP -> http.zig (env.http).
//!
//! Everything runs on the main loop: `poll()` drains the NIC's receive
//! ring into lwIP and runs lwIP's timers. The NIC IRQ only acknowledges
//! the card and wakes the CPU from `hlt`, so no lwIP call ever runs in
//! interrupt context and no locking is needed.
//!
//! /vibe/net.conf (optional, mk-image.sh --net-conf):
//!   off            no networking
//!   ne2k=0x300,9   an ISA NE2000 at this base/IRQ (default: probe
//!                  0x300/0x280/0x320/0x340/0x360, IRQ from the PIC)
//!   e1000=off      skip the Intel e1000 (use the NE2000 behind it)
//!
//! NIC order on a PC: Intel e1000 (e1000.zig), NE2000 PCI, NE2000 ISA.
const std = @import("std");
const arch = @import("arch.zig");
const serial = @import("serial.zig");
const vfs = @import("vfs.zig");
const pci = @import("pci.zig");
const ne2k = @import("ne2k.zig");
const virtio_net = @import("virtio_net.zig");
const usb_net = @import("usb_net.zig");
const e1000 = @import("e1000.zig");
const entropy = @import("entropy.zig");
const berrry_io = @import("io.zig");
pub const lw = @import("lwip_c");
const sntp = @import("sntp.zig");

pub const Nic = enum { none, ne2k_isa, ne2k_pci, e1000, virtio_mmio, usb_ecm };
pub var nic: Nic = .none;

var netif: lw.struct_netif = undefined;
var up_state: enum { down, dhcp, bound } = .down;
var t_dhcp_start: u64 = 0;
pub var lease_ms: u64 = 0;
var bound_seen = false;

/// True once DHCP gave us an address (the `network` capability).
pub fn up() bool {
    return up_state == .bound;
}

/// One-shot: true on the first poll after the lease was bound.
pub fn takeBoundEvent() bool {
    if (up_state == .bound and !bound_seen) {
        bound_seen = true;
        return true;
    }
    return false;
}

// ---- lwIP platform hooks ----------------------------------------------------

export fn sys_now() u32 {
    return @truncate(arch.millis());
}

/// LWIP_RAND (lwipopts.h): DHCP xid, DNS id + source port, ephemeral
/// ports, TCP ISNs. The secure path re-keys from the pool on every call;
/// before 128 bits are credited (not reached in practice: boot credits
/// 500+) it falls back to the unseeded-safe ChaCha stream.
export fn bm_lwip_rand() u32 {
    var b: [4]u8 = undefined;
    berrry_io.io.randomSecure(&b) catch entropy.fill(&b);
    return std.mem.readInt(u32, &b, .little);
}

// ---- netif -------------------------------------------------------------------

var tx_buf: [1536]u8 align(4) = undefined;
var rx_buf: [1536 + 2]u8 align(4) = undefined;

fn linkOutput(_: [*c]lw.struct_netif, p: [*c]lw.struct_pbuf) callconv(.c) lw.err_t {
    const len = lw.pbuf_copy_partial(p, &tx_buf, @intCast(tx_buf.len), 0);
    const ok = switch (nic) {
        .ne2k_isa, .ne2k_pci => if (comptime arch.has_port_io) ne2k.send(tx_buf[0..len]) else false,
        .e1000 => if (comptime arch.has_port_io) e1000.send(tx_buf[0..len]) else false,
        .virtio_mmio => virtio_net.send(tx_buf[0..len]),
        .usb_ecm => usb_net.send(tx_buf[0..len]),
        .none => false,
    };
    return if (ok) lw.ERR_OK else lw.ERR_IF;
}

fn rxSink(frame: []const u8) void {
    const p = lw.pbuf_alloc(lw.PBUF_RAW, @intCast(frame.len), lw.PBUF_POOL);
    if (p == null) return;
    _ = lw.pbuf_take(p, frame.ptr, @intCast(frame.len));
    if (netif.input.?(p, &netif) != lw.ERR_OK) _ = lw.pbuf_free(p);
}

fn netifInit(n: [*c]lw.struct_netif) callconv(.c) lw.err_t {
    const ni = &n[0];
    ni.name = .{ 'e', 'n' };
    ni.hwaddr_len = 6;
    @memcpy(ni.hwaddr[0..6], switch (nic) {
        .virtio_mmio => &virtio_net.mac,
        .usb_ecm => &usb_net.mac,
        .e1000 => &e1000.mac,
        else => &ne2k.mac,
    });
    ni.mtu = 1500;
    ni.flags = lw.NETIF_FLAG_BROADCAST | lw.NETIF_FLAG_ETHARP | lw.NETIF_FLAG_ETHERNET | lw.NETIF_FLAG_LINK_UP;
    ni.output = lw.etharp_output;
    ni.linkoutput = linkOutput;
    ni.hostname = "berrry";
    return lw.ERR_OK;
}

pub fn fmtIp(buf: []u8, a: u32) []const u8 {
    const b = std.mem.asBytes(&a); // network order in memory
    return std.fmt.bufPrint(buf, "{d}.{d}.{d}.{d}", .{ b[0], b[1], b[2], b[3] }) catch "?";
}

fn statusCallback(n: [*c]lw.struct_netif) callconv(.c) void {
    const addr = n[0].ip_addr.addr;
    if (addr == 0 or up_state == .bound) return;
    up_state = .bound;
    lease_ms = arch.millis() - t_dhcp_start;
    var b1: [16]u8 = undefined;
    var b2: [16]u8 = undefined;
    var b3: [16]u8 = undefined;
    var b4: [16]u8 = undefined;
    const dns0 = lw.dns_getserver(0);
    serial.print("net: dhcp bound in {d} ms: ip {s} mask {s} gw {s} dns {s}\n", .{
        lease_ms,
        fmtIp(&b1, addr),
        fmtIp(&b2, n[0].netmask.addr),
        fmtIp(&b3, n[0].gw.addr),
        fmtIp(&b4, if (dns0 != null) dns0[0].addr else 0),
    });
    sntp.start();
}

// ---- bring-up ----------------------------------------------------------------

fn parseNum(s: []const u8) ?u32 {
    const t = std.mem.trim(u8, s, " \t");
    if (std.mem.startsWith(u8, t, "0x")) return std.fmt.parseInt(u32, t[2..], 16) catch null;
    return std.fmt.parseInt(u32, t, 10) catch null;
}

pub fn init() void {
    if (comptime !arch.has_port_io) {
        // The board found (or not) a virtio-net device (arch/aarch64).
        if (offConf()) return;
        if (virtio_net.present) {
            nic = .virtio_mmio;
        } else if (usb_net.present) {
            nic = .usb_ecm; // a Pi's USB Ethernet (usb_net.zig)
        } else {
            serial.write("net: no virtio-net or USB Ethernet device\n");
            return;
        }
        return startLwip();
    }
    pci.scanOnce();
    arch.mark("net: pci.scan", .{});
    var isa_io: ?u16 = null;
    var isa_irq: ?u4 = null;
    var no_e1000 = false;
    if (vfs.lookup("/vibe/net.conf")) |f| {
        var it = std.mem.tokenizeAny(u8, f.data, "\r\n");
        while (it.next()) |line| {
            if (std.mem.eql(u8, std.mem.trim(u8, line, " "), "off")) {
                serial.write("net: off (/vibe/net.conf)\n");
                return;
            }
            if (std.mem.eql(u8, std.mem.trim(u8, line, " "), "e1000=off")) no_e1000 = true;
            if (std.mem.startsWith(u8, line, "ne2k=")) {
                var parts = std.mem.tokenizeScalar(u8, line[5..], ',');
                if (parts.next()) |p| isa_io = if (parseNum(p)) |v| @intCast(v) else null;
                if (parts.next()) |p| isa_irq = if (parseNum(p)) |v| @intCast(v & 15) else null;
            }
        }
    }
    const t0 = arch.millis();
    if (!no_e1000) {
        if (e1000.find()) |d| {
            if (e1000.init(d)) nic = .e1000;
        }
    }
    if (nic == .none) if (pci.find(0x10ec, 0x8029)) |d| {
        d.enable();
        if (d.ioBar(0)) |io| {
            if (ne2k.init(io, if (d.irq_line > 0 and d.irq_line < 16) @intCast(d.irq_line) else null, true)) nic = .ne2k_pci;
        }
    };
    if (nic == .none) {
        const found = if (isa_io) |io| ne2k.init(io, isa_irq, false) else ne2k.probeIsa(isa_irq);
        if (found) nic = .ne2k_isa;
    }
    if (nic == .none) {
        serial.write("net: no supported network card (e1000, NE2000 ISA/PCI)\n");
        return;
    }
    serial.print("net: {s} up in {d} ms\n", .{ @tagName(nic), arch.millis() - t0 });
    arch.mark("net: nic init", .{});
    startLwip();
}

fn offConf() bool {
    const f = vfs.lookup("/vibe/net.conf") orelse return false;
    var it = std.mem.tokenizeAny(u8, f.data, "\r\n");
    while (it.next()) |line| {
        if (std.mem.eql(u8, std.mem.trim(u8, line, " "), "off")) {
            serial.write("net: off (/vibe/net.conf)\n");
            return true;
        }
    }
    return false;
}

fn startLwip() void {
    lw.lwip_init();
    arch.mark("net: lwip_init", .{});
    var zero: lw.ip4_addr_t = .{ .addr = 0 };
    if (lw.netif_add(&netif, &zero, &zero, &zero, null, netifInit, lw.netif_input) == null) {
        serial.write("net: netif_add failed\n");
        nic = .none;
        return;
    }
    lw.netif_set_default(&netif);
    lw.netif_set_status_callback(&netif, statusCallback);
    lw.netif_set_up(&netif);
    if (comptime arch.has_port_io) {
        if (nic == .e1000) e1000.enableIrq() else ne2k.enableIrq();
    }
    t_dhcp_start = arch.millis();
    up_state = .dhcp;
    const e = lw.dhcp_start(&netif);
    serial.print("net: dhcp_start -> {d}\n", .{e});
}

/// Drain the NIC into lwIP and run lwIP's timers. Cheap when idle (one
/// port read for the card's ISR, one compare per timer).
pub fn poll() void {
    if (nic == .none) return;
    if (nic == .usb_ecm) usb_net.poll(rxSink) else if (nic == .virtio_mmio) virtio_net.poll(rxSink) else if (comptime arch.has_port_io) {
        if (nic == .e1000) e1000.poll(rxSink) else ne2k.poll(rxSink, &rx_buf);
    }
    lw.sys_check_timeouts();
    sntp.tick();
}

pub fn logStats() void {
    if (nic == .none) return;
    if (nic == .usb_ecm) return serial.print("net: rx {d} pkts {d} KB, tx {d} pkts {d} KB (usb)\n", .{ usb_net.rx_packets, usb_net.rx_bytes / 1024, usb_net.tx_packets, usb_net.tx_bytes / 1024 });
    if (nic == .virtio_mmio) return serial.print("net: rx {d} pkts {d} KB, tx {d} pkts {d} KB\n", .{ virtio_net.rx_packets, virtio_net.rx_bytes / 1024, virtio_net.tx_packets, virtio_net.tx_bytes / 1024 });
    if (comptime arch.has_port_io) {
        if (nic == .e1000) return serial.print("net: e1000 rx {d} pkts {d} KB, tx {d} pkts {d} KB, tx full {d}, irqs {d}\n", .{ e1000.rx_packets, e1000.rx_bytes / 1024, e1000.tx_packets, e1000.tx_bytes / 1024, e1000.tx_full, e1000.irqs });
    }
    serial.print("net: rx {d} pkts {d} KB, tx {d} pkts {d} KB, overruns {d}, irqs {d}\n", .{ ne2k.rx_packets, ne2k.rx_bytes / 1024, ne2k.tx_packets, ne2k.tx_bytes / 1024, ne2k.overruns, ne2k.irqs });
}
