//! NE2000 (National DP8390 core) Ethernet: the ISA card (QEMU
//! `-device ne2k_isa`, DOSBox-X `[ne2000]`) and the RTL8029 PCI clone
//! (10ec:8029, QEMU `-nic model=ne2k_pci`). One register file at an I/O
//! base, 16-bit programmed I/O through the data port (base+0x10).
//!
//! Card memory (16 KiB, pages of 256 bytes at 0x40-0x7F):
//!   0x40-0x45  one transmit buffer (1536 bytes)
//!   0x46-0x7F  the receive ring (58 pages, 14.8 KB: 9 full frames)
//! QEMU and Bochs-derived cards (DOSBox-X) have 32 KiB, a real NE2000 16;
//! 16 is what every one of them has.
//!
//! RX and TX are polled from the main loop (net.zig); the IRQ only wakes
//! the CPU from `hlt` and acknowledges the card, so a level-triggered PCI
//! line drops. `poll` walks the ring from our next page up to CURR.
const std = @import("std");
const arch = @import("arch.zig");
const serial = @import("serial.zig");

// page 0 registers
const CR = 0x00;
const PSTART = 0x01;
const PSTOP = 0x02;
const BNRY = 0x03;
const TPSR = 0x04; // w
const TSR = 0x04; // r
const TBCR0 = 0x05;
const TBCR1 = 0x06;
const ISR = 0x07;
const RSAR0 = 0x08;
const RSAR1 = 0x09;
const RBCR0 = 0x0a;
const RBCR1 = 0x0b;
const RCR = 0x0c;
const TCR = 0x0d;
const DCR = 0x0e;
const IMR = 0x0f;
const DATA = 0x10;
const RESET = 0x1f;
// page 1
const PAR0 = 0x01;
const CURR = 0x07;
const MAR0 = 0x08;

// CR bits
const CR_STP = 0x01;
const CR_STA = 0x02;
const CR_TXP = 0x04;
const CR_RREAD = 0x08;
const CR_RWRITE = 0x10;
const CR_NODMA = 0x20;
const CR_PAGE1 = 0x40;

// ISR bits
const ISR_PRX = 0x01;
const ISR_PTX = 0x02;
const ISR_RXE = 0x04;
const ISR_TXE = 0x08;
const ISR_OVW = 0x10;
const ISR_RDC = 0x40;
const ISR_RST = 0x80;
/// What the card may interrupt for (RDC stays polled: the main loop owns it).
const IMR_BITS: u8 = ISR_PRX | ISR_PTX | ISR_RXE | ISR_TXE | ISR_OVW;

const TX_PAGE: u8 = 0x40;
const RX_START: u8 = 0x46;
const RX_STOP: u8 = 0x80;

pub var base: u16 = 0;
pub var irq: ?u4 = null;
pub var mac: [6]u8 = @splat(0);
pub var pci = false;
var next_page: u8 = RX_START + 1;
var irq_isr: u8 = 0; // bits the IRQ saw (for stats)

pub var rx_packets: u64 = 0;
pub var tx_packets: u64 = 0;
pub var rx_bytes: u64 = 0;
pub var tx_bytes: u64 = 0;
pub var overruns: u32 = 0;
pub var irqs: u32 = 0;

inline fn rd(reg: u16) u8 {
    return arch.inb(base + reg);
}
inline fn wr(reg: u16, v: u8) void {
    arch.outb(base + reg, v);
}

fn insw(port: u16, dst: [*]u8, words: usize) void {
    if (comptime @import("builtin").cpu.arch == .x86_64) return asm volatile ("rep insw"
        :
        : [d] "{rdi}" (dst),
          [n] "{rcx}" (words),
          [p] "{dx}" (port),
        : .{ .rdi = true, .rcx = true, .memory = true });
    asm volatile (
        \\movl %[d], %%edi
        \\movl %[n], %%ecx
        \\rep insw
        :
        : [d] "r" (dst),
          [n] "r" (words),
          [p] "{dx}" (port),
        : .{ .edi = true, .ecx = true, .memory = true });
}
fn outsw(port: u16, src: [*]const u8, words: usize) void {
    if (comptime @import("builtin").cpu.arch == .x86_64) return asm volatile ("rep outsw"
        :
        : [s] "{rsi}" (src),
          [n] "{rcx}" (words),
          [p] "{dx}" (port),
        : .{ .rsi = true, .rcx = true, .memory = true });
    asm volatile (
        \\movl %[s], %%esi
        \\movl %[n], %%ecx
        \\rep outsw
        :
        : [s] "r" (src),
          [n] "r" (words),
          [p] "{dx}" (port),
        : .{ .esi = true, .ecx = true, .memory = true });
}

fn waitMs(ms: u64) void {
    const t = arch.millis();
    while (arch.millis() - t < ms) asm volatile ("pause");
}

/// Wait for remote DMA complete, then acknowledge it.
fn waitRdc() bool {
    var i: u32 = 0;
    while (i < 200000) : (i += 1) {
        if (rd(ISR) & ISR_RDC != 0) {
            wr(ISR, ISR_RDC);
            return true;
        }
    }
    serial.write("ne2k: remote DMA timeout\n");
    return false;
}

/// Remote-DMA `len` bytes from card address `addr` into dst (len rounded
/// up to even: dst must have room for one more byte).
fn readMem(addr: u16, dst: [*]u8, len: usize) void {
    const n: u16 = @intCast((len + 1) & ~@as(usize, 1));
    wr(CR, CR_NODMA | CR_STA);
    wr(RBCR0, @truncate(n));
    wr(RBCR1, @truncate(n >> 8));
    wr(RSAR0, @truncate(addr));
    wr(RSAR1, @truncate(addr >> 8));
    wr(CR, CR_RREAD | CR_STA);
    insw(base + DATA, dst, n / 2);
    _ = waitRdc();
}

fn writeMem(addr: u16, src: []const u8) void {
    const n: u16 = @intCast((src.len + 1) & ~@as(usize, 1));
    wr(ISR, ISR_RDC);
    wr(CR, CR_NODMA | CR_STA);
    wr(RBCR0, @truncate(n));
    wr(RBCR1, @truncate(n >> 8));
    wr(RSAR0, @truncate(addr));
    wr(RSAR1, @truncate(addr >> 8));
    wr(CR, CR_RWRITE | CR_STA);
    outsw(base + DATA, src.ptr, src.len / 2);
    if (src.len & 1 != 0) arch.outw(base + DATA, src[src.len - 1]);
    _ = waitRdc();
}

/// Reset the card; true when something answered like a DP8390 at `io`.
fn reset(io: u16) bool {
    base = io;
    const r = rd(RESET);
    wr(RESET, r);
    const t = arch.millis();
    while (rd(ISR) & ISR_RST == 0) {
        if (arch.millis() - t > 20) return false;
    }
    wr(ISR, 0xff);
    // Stop with DMA aborted, page 0, and read it back: an empty port reads
    // 0xFF (QEMU leaves CR as it was across the reset, so it is set here).
    wr(CR, CR_NODMA | CR_STP);
    return rd(CR) == CR_NODMA | CR_STP;
}

/// Stop, set word mode, read the station address PROM. The PROM is 16
/// bytes doubled for word mode: word i = mac[i] | mac[i] << 8, and bytes
/// 14/15 are 0x57 ('W') on an NE2000.
fn readProm() bool {
    wr(CR, CR_NODMA | CR_STP);
    wr(DCR, 0x49); // word transfers, normal mode, FIFO threshold 8 bytes
    wr(RBCR0, 0);
    wr(RBCR1, 0);
    wr(IMR, 0);
    wr(ISR, 0xff);
    wr(RCR, 0x20); // monitor
    wr(TCR, 0x02); // internal loopback
    var prom: [32]u8 = undefined;
    readMem(0, &prom, 32);
    for (0..6) |i| mac[i] = prom[i * 2];
    return prom[28] == 0x57 and prom[30] == 0x57;
}

fn setup() void {
    wr(CR, CR_NODMA | CR_STP);
    wr(DCR, 0x49);
    wr(RBCR0, 0);
    wr(RBCR1, 0);
    wr(RCR, 0x20);
    wr(TCR, 0x02);
    wr(TPSR, TX_PAGE);
    wr(PSTART, RX_START);
    wr(PSTOP, RX_STOP);
    wr(BNRY, RX_START);
    wr(ISR, 0xff);
    wr(IMR, 0);
    const was = arch.irqSave();
    wr(CR, CR_NODMA | CR_STP | CR_PAGE1);
    for (0..6) |i| wr(PAR0 + @as(u16, @intCast(i)), mac[i]);
    for (0..8) |i| wr(MAR0 + @as(u16, @intCast(i)), 0xff);
    next_page = RX_START + 1;
    wr(CURR, next_page);
    wr(CR, CR_NODMA | CR_STP);
    arch.irqRestore(was);
    wr(CR, CR_NODMA | CR_STA);
    wr(TCR, 0x00); // normal transmit
    wr(RCR, 0x04 | 0x08); // accept broadcast + multicast (hashed), no runts/errors
    wr(ISR, 0xff);
}

/// Which IRQ line is the card on? Make it raise one (remote DMA complete
/// with RDC unmasked) while every candidate is masked at the PIC, and see
/// which IRR bit latched.
fn probeIrq() ?u4 {
    const cands = [_]u4{ 3, 5, 9, 10, 11 };
    const before = arch.picIrr();
    wr(ISR, 0xff);
    wr(IMR, ISR_RDC);
    var tmp: [4]u8 = undefined;
    // readMem would ack RDC itself; do the DMA by hand and leave it set.
    wr(CR, CR_NODMA | CR_STA);
    wr(RBCR0, 2);
    wr(RBCR1, 0);
    wr(RSAR0, 0);
    wr(RSAR1, 0);
    wr(CR, CR_RREAD | CR_STA);
    insw(base + DATA, &tmp, 1);
    waitMs(2);
    const after = arch.picIrr();
    wr(IMR, 0);
    wr(ISR, 0xff);
    for (cands) |c| {
        const bit = @as(u16, 1) << c;
        if (after & bit != 0 and before & bit == 0) return c;
    }
    return null;
}

fn irqHandler() void {
    irqs += 1;
    const s = rd(ISR) & IMR_BITS;
    if (s != 0) wr(ISR, s);
    irq_isr |= s;
}

/// Bring up an NE2000 at `io`. `irq_hint` is the PCI interrupt line (or
/// a configured ISA line); null probes the ISA line.
pub fn init(io: u16, irq_hint: ?u4, is_pci: bool) bool {
    if (!reset(io)) return false;
    if (!readProm()) {
        serial.print("ne2k: io={x}: no NE2000 PROM signature\n", .{io});
        return false;
    }
    pci = is_pci;
    irq = irq_hint orelse probeIrq();
    setup();
    if (irq) |l| {
        if (!pci) {
            arch.setIrqHandler(l, irqHandler);
        } else if (!arch.shareIrqHandler(l, irqHandler)) {
            serial.print("ne2k: IRQ {d} has no free handler slot; polling only\n", .{l});
        }
    }
    serial.print("ne2k: {s} io={x} irq={?d} mac={x:0>2}:{x:0>2}:{x:0>2}:{x:0>2}:{x:0>2}:{x:0>2}\n", .{ if (is_pci) "pci" else "isa", io, irq, mac[0], mac[1], mac[2], mac[3], mac[4], mac[5] });
    return true;
}

/// Probe the usual ISA bases.
pub fn probeIsa(irq_hint: ?u4) bool {
    for ([_]u16{ 0x300, 0x280, 0x320, 0x340, 0x360 }) |io| {
        if (init(io, irq_hint, false)) return true;
    }
    base = 0;
    return false;
}

fn readCurr() u8 {
    const was = arch.irqSave();
    defer arch.irqRestore(was);
    wr(CR, CR_NODMA | CR_STA | CR_PAGE1);
    const c = rd(CURR);
    wr(CR, CR_NODMA | CR_STA);
    return c;
}

/// Overwrite warning: the ring filled. The DP8390's recovery: stop, clear
/// the byte count, loopback, restart, drain, then normal transmit again.
fn recoverOverflow(sink: *const fn ([]const u8) void, buf: []u8) void {
    overruns += 1;
    const txp = rd(CR) & CR_TXP != 0;
    wr(CR, CR_NODMA | CR_STP);
    waitMs(2);
    wr(RBCR0, 0);
    wr(RBCR1, 0);
    const resend = txp and rd(ISR) & (ISR_PTX | ISR_TXE) == 0;
    wr(TCR, 0x02);
    wr(CR, CR_NODMA | CR_STA);
    drain(sink, buf);
    wr(ISR, ISR_OVW);
    wr(TCR, 0x00);
    if (resend) wr(CR, CR_NODMA | CR_STA | CR_TXP);
}

fn drain(sink: *const fn ([]const u8) void, buf: []u8) void {
    var n: u32 = 0;
    while (n < 64) : (n += 1) {
        const curr = readCurr();
        if (curr == next_page) break;
        var hdr: [4]u8 = undefined;
        readMem(@as(u16, next_page) << 8, &hdr, 4);
        const nxt = hdr[1];
        const total: usize = @as(usize, hdr[2]) | (@as(usize, hdr[3]) << 8);
        if (nxt < RX_START or nxt >= RX_STOP or total < 4 + 14 or total > 4 + 1518) {
            serial.print("ne2k: bad ring header st={x} next={x} len={d}; resetting ring\n", .{ hdr[0], nxt, total });
            setup();
            return;
        }
        const len = total - 4;
        const start: u16 = (@as(u16, next_page) << 8) + 4;
        const ring_end: u16 = @as(u16, RX_STOP) << 8;
        if (hdr[0] & 0x01 != 0 and len <= buf.len - 1) {
            if (start + len > ring_end) {
                const first = ring_end - start;
                readMem(start, buf.ptr, first);
                readMem(@as(u16, RX_START) << 8, buf.ptr + first, len - first);
            } else {
                readMem(start, buf.ptr, len);
            }
            rx_packets += 1;
            rx_bytes += len;
            sink(buf[0..len]);
        }
        next_page = nxt;
        wr(BNRY, if (next_page == RX_START) RX_STOP - 1 else next_page - 1);
    }
}

/// Deliver every frame in the ring to `sink`. buf: scratch of >= 1519 bytes.
pub fn poll(sink: *const fn ([]const u8) void, buf: []u8) void {
    if (base == 0) return;
    const s = rd(ISR);
    if (s & ISR_OVW != 0) {
        recoverOverflow(sink, buf);
        return;
    }
    if (s & (ISR_PRX | ISR_RXE | ISR_PTX | ISR_TXE) != 0) wr(ISR, s & (ISR_PRX | ISR_RXE | ISR_PTX | ISR_TXE));
    drain(sink, buf);
}

/// Send one frame (14-byte header + payload, without FCS). Waits for the
/// previous transmit to finish: there is one TX buffer.
pub fn send(frame: []const u8) bool {
    if (base == 0 or frame.len > 1514) return false;
    var i: u32 = 0;
    while (rd(CR) & CR_TXP != 0) : (i += 1) {
        if (i > 1_000_000) {
            serial.write("ne2k: transmit stuck\n");
            break;
        }
    }
    writeMem(@as(u16, TX_PAGE) << 8, frame);
    const n: u16 = @intCast(@max(frame.len, 60));
    wr(TPSR, TX_PAGE);
    wr(TBCR0, @truncate(n));
    wr(TBCR1, @truncate(n >> 8));
    wr(CR, CR_NODMA | CR_STA | CR_TXP);
    tx_packets += 1;
    tx_bytes += frame.len;
    return true;
}

/// Enable card interrupts (after the stack is ready to be polled).
pub fn enableIrq() void {
    if (base == 0) return;
    wr(ISR, 0xff);
    wr(IMR, IMR_BITS);
}
