//! Intel 8254x "e1000" (PCI 8086:100e 82540EM, QEMU's `-nic e1000` and
//! VirtualBox/VMware's default; plus the 82545/82546/82541/82547 ids and
//! the 82574L, which keeps the legacy descriptor format): net.zig's NIC.
//!
//! Registers through the memory BAR (BAR0), legacy RX/TX descriptor rings
//! in static kernel memory (never paged: vm.zig), 32 RX buffers of 2 KiB
//! and 8 TX buffers. Polled from the main loop like ne2k.zig; the IRQ
//! (shared PCI line) only reads ICR, which acknowledges the card and
//! wakes the CPU from `hlt`.
const std = @import("std");
const arch = @import("arch.zig");
const serial = @import("serial.zig");
const pci = @import("pci.zig");

const CTRL = 0x0000;
const STATUS = 0x0008;
const EERD = 0x0014;
const ICR = 0x00c0;
const IMS = 0x00d0;
const IMC = 0x00d8;
const RCTL = 0x0100;
const TCTL = 0x0400;
const TIPG = 0x0410;
const RDBAL = 0x2800;
const RDBAH = 0x2804;
const RDLEN = 0x2808;
const RDH = 0x2810;
const RDT = 0x2818;
const TDBAL = 0x3800;
const TDBAH = 0x3804;
const TDLEN = 0x3808;
const TDH = 0x3810;
const TDT = 0x3818;
const MTA = 0x5200;
const RAL0 = 0x5400;
const RAH0 = 0x5404;

const CTRL_ASDE: u32 = 1 << 5;
const CTRL_SLU: u32 = 1 << 6;
const CTRL_RST: u32 = 1 << 26;
const RCTL_EN: u32 = 1 << 1;
const RCTL_BAM: u32 = 1 << 15;
const RCTL_SECRC: u32 = 1 << 26;
const TCTL_EN: u32 = 1 << 1;
const TCTL_PSP: u32 = 1 << 3;
// RXT0 | RXO | RXDMT0 | LSC
const IRQ_BITS: u32 = (1 << 7) | (1 << 6) | (1 << 4) | (1 << 2);

const RxDesc = extern struct { addr: u64, len: u16, csum: u16, status: u8, errors: u8, special: u16 };
const TxDesc = extern struct { addr: u64, len: u16, cso: u8, cmd: u8, status: u8, css: u8, special: u16 };

const NRX = 32;
const NTX = 8;
const BUF = 2048;

var rx_ring: [NRX]RxDesc align(128) = undefined;
var tx_ring: [NTX]TxDesc align(128) = undefined;
var rx_bufs: [NRX][BUF]u8 align(16) = undefined;
var tx_bufs: [NTX][BUF]u8 align(16) = undefined;
var rx_next: u32 = 0;
var tx_next: u32 = 0;

var mmio: usize = 0;
pub var present = false;
pub var mac: [6]u8 = @splat(0);
pub var irq: ?u4 = null;
pub var rx_packets: u64 = 0;
pub var tx_packets: u64 = 0;
pub var rx_bytes: u64 = 0;
pub var tx_bytes: u64 = 0;
pub var irqs: u32 = 0;
pub var tx_full: u32 = 0;

const ids = [_]u16{ 0x100e, 0x100f, 0x1004, 0x1008, 0x1009, 0x100c, 0x1010, 0x1011, 0x1015, 0x1016, 0x1017, 0x1019, 0x101e, 0x1026, 0x1076, 0x1077, 0x1078, 0x1079, 0x107c, 0x10d3 };

inline fn rd(off: usize) u32 {
    return @as(*volatile u32, @ptrFromInt(mmio + off)).*;
}
inline fn wr(off: usize, v: u32) void {
    @as(*volatile u32, @ptrFromInt(mmio + off)).* = v;
}

/// The first supported card on PCI, or null.
pub fn find() ?*const pci.Device {
    for (pci.devices[0..pci.count]) |*d| {
        if (d.vendor != 0x8086) continue;
        for (ids) |id| if (d.device == id) return d;
    }
    return null;
}

fn irqHandler() void {
    if (rd(ICR) != 0) irqs += 1; // reading ICR clears it
}

fn eepromWord(addr: u8) ?u16 {
    // 82540/82545: start bit 0, done bit 4, address << 8. 82541+/82574:
    // done bit 1, address << 2. Try the first, then the second.
    wr(EERD, 1 | (@as(u32, addr) << 8));
    var i: u32 = 0;
    while (i < 100_000) : (i += 1) {
        const v = rd(EERD);
        if (v & (1 << 4) != 0) return @truncate(v >> 16);
    }
    wr(EERD, 1 | (@as(u32, addr) << 2));
    i = 0;
    while (i < 100_000) : (i += 1) {
        const v = rd(EERD);
        if (v & (1 << 1) != 0) return @truncate(v >> 16);
    }
    return null;
}

fn delayMs(ms: u64) void {
    const t = arch.millis();
    var spins: u32 = 0;
    // millis() needs the PIT IRQ; bound the spin in case IRQs are off.
    while (arch.millis() - t < ms and spins < 50_000_000) : (spins += 1) asm volatile ("pause");
}

pub fn init(d: *const pci.Device) bool {
    const bar = d.memBar(0) orelse {
        serial.print("e1000: {x:0>4}: no memory BAR0\n", .{d.device});
        return false;
    };
    d.enable();
    mmio = bar;
    wr(IMC, 0xffff_ffff);
    wr(CTRL, rd(CTRL) | CTRL_RST);
    delayMs(2);
    var i: u32 = 0;
    while (rd(CTRL) & CTRL_RST != 0 and i < 1_000_000) : (i += 1) asm volatile ("pause");
    wr(IMC, 0xffff_ffff);
    _ = rd(ICR);
    // Link up, auto speed; drop link reset / PHY reset / VLAN mode.
    wr(CTRL, (rd(CTRL) | CTRL_SLU | CTRL_ASDE) & ~(@as(u32, 1 << 3) | (1 << 31) | (1 << 30) | (1 << 7)));

    // MAC: the receive address the EEPROM load put in RAL0/RAH0, else the
    // EEPROM itself.
    const ral = rd(RAL0);
    const rah = rd(RAH0);
    if (rah & (1 << 31) != 0 and (ral != 0 or rah & 0xffff != 0)) {
        mac = .{ @truncate(ral), @truncate(ral >> 8), @truncate(ral >> 16), @truncate(ral >> 24), @truncate(rah), @truncate(rah >> 8) };
    } else {
        for (0..3) |w| {
            const v = eepromWord(@intCast(w)) orelse {
                serial.write("e1000: no MAC (EEPROM read timed out)\n");
                return false;
            };
            mac[w * 2] = @truncate(v);
            mac[w * 2 + 1] = @truncate(v >> 8);
        }
        wr(RAL0, @as(u32, mac[0]) | (@as(u32, mac[1]) << 8) | (@as(u32, mac[2]) << 16) | (@as(u32, mac[3]) << 24));
        wr(RAH0, @as(u32, mac[4]) | (@as(u32, mac[5]) << 8) | (1 << 31));
    }
    for (0..128) |k| wr(MTA + k * 4, 0);

    // RX ring: every descriptor but one owned by the card.
    for (&rx_ring, 0..) |*r, k| r.* = .{ .addr = arch.physAddr(&rx_bufs[k]), .len = 0, .csum = 0, .status = 0, .errors = 0, .special = 0 };
    const rxp: u64 = arch.physAddr(&rx_ring);
    wr(RDBAL, @truncate(rxp));
    wr(RDBAH, @truncate(rxp >> 32));
    wr(RDLEN, @sizeOf(@TypeOf(rx_ring)));
    wr(RDH, 0);
    wr(RDT, NRX - 1);
    rx_next = 0;
    wr(RCTL, RCTL_EN | RCTL_BAM | RCTL_SECRC); // BSIZE 00 = 2048

    for (&tx_ring) |*t| t.* = .{ .addr = 0, .len = 0, .cso = 0, .cmd = 0, .status = 1, .css = 0, .special = 0 };
    const txp: u64 = arch.physAddr(&tx_ring);
    wr(TDBAL, @truncate(txp));
    wr(TDBAH, @truncate(txp >> 32));
    wr(TDLEN, @sizeOf(@TypeOf(tx_ring)));
    wr(TDH, 0);
    wr(TDT, 0);
    tx_next = 0;
    wr(TCTL, TCTL_EN | TCTL_PSP | (0x0f << 4) | (0x40 << 12));
    wr(TIPG, 0x0060_200a);

    irq = if (d.irq_line > 0 and d.irq_line < 16) @intCast(d.irq_line) else null;
    if (irq) |l| {
        if (comptime arch.is_x86) {
            if (!arch.shareIrqHandler(l, irqHandler)) {
                serial.print("e1000: IRQ {d} has no free handler slot; polling only\n", .{l});
                irq = null;
            }
        } else irq = null;
    }
    present = true;
    const st = rd(STATUS);
    serial.print("e1000: {x:0>4}:{x:0>4} mmio {x} irq {?d} mac {x:0>2}:{x:0>2}:{x:0>2}:{x:0>2}:{x:0>2}:{x:0>2} link {s} {d} Mb/s\n", .{
        d.vendor,                                  d.device, bar,    irq, mac[0], mac[1], mac[2], mac[3], mac[4], mac[5],
        if (st & 2 != 0) "up" else "down", @as(u32, switch ((st >> 6) & 3) {
            0 => 10,
            1 => 100,
            else => 1000,
        }),
    });
    return true;
}

/// Enable card interrupts (after the stack is ready to be polled).
pub fn enableIrq() void {
    if (!present or irq == null) return;
    _ = rd(ICR);
    wr(IMS, IRQ_BITS);
}

/// Hand every received frame to `sink`, then give the descriptors back.
pub fn poll(sink: *const fn ([]const u8) void) void {
    if (!present) return;
    var n: u32 = 0;
    while (n < NRX) : (n += 1) {
        const r: *volatile RxDesc = &rx_ring[rx_next];
        const status = r.status;
        if (status & 1 == 0) break; // DD
        // EOP with no errors: one whole frame (2 KiB buffers, 1518 max)
        if (status & 2 != 0 and r.errors == 0 and r.len > 0) {
            sink(rx_bufs[rx_next][0..r.len]);
            rx_packets += 1;
            rx_bytes += r.len;
        }
        r.status = 0;
        wr(RDT, rx_next);
        rx_next = (rx_next + 1) % NRX;
    }
}

/// Queue one frame (no FCS: the card appends it).
pub fn send(frame: []const u8) bool {
    if (!present or frame.len > BUF) return false;
    const t: *volatile TxDesc = &tx_ring[tx_next];
    // The slot must be done (DD) before it is reused.
    var i: u32 = 0;
    while (t.status & 1 == 0) : (i += 1) {
        if (i > 1_000_000) {
            tx_full += 1;
            return false;
        }
        asm volatile ("pause");
    }
    @memcpy(tx_bufs[tx_next][0..frame.len], frame);
    t.addr = arch.physAddr(&tx_bufs[tx_next]);
    t.len = @intCast(frame.len);
    t.cso = 0;
    t.status = 0;
    t.cmd = 0x01 | 0x02 | 0x08; // EOP | IFCS | RS
    tx_next = (tx_next + 1) % NTX;
    asm volatile ("" ::: .{ .memory = true });
    wr(TDT, tx_next);
    tx_packets += 1;
    tx_bytes += frame.len;
    return true;
}
