//! Intel ICH AC'97 (PCI 8086:2415, QEMU `-device AC97`) behind the same
//! audio.Driver as the SB16. The codec is set to 44.1 kHz through variable
//! rate audio (VRA); the controller always moves 16-bit stereo, so the
//! mono mix is written to both channels. The PCM-out buffer descriptor list
//! has 32 entries over two blocks of BLOCK frames, each with
//! interrupt-on-completion: every IRQ refills the block that just played
//! and moves the last valid index along, so the engine never stops.
//!
//! PCI config access (mechanism 1, 0xCF8/0xCFC) is private to this file.
const std = @import("std");
const arch = @import("arch.zig");
const serial = @import("serial.zig");
const audio = @import("audio.zig");

const BLOCK: u32 = 1024;
const NBD = 32;

const Bd = extern struct { addr: u32, samples: u16, flags: u16 };
var bdl: [NBD]Bd align(8) = undefined;
var bufs: [2][BLOCK * 2]i16 align(16) = undefined;
var mono: [BLOCK]i16 = undefined;

var nam: u16 = 0; // mixer registers (BAR0)
var nabm: u16 = 0; // bus master registers (BAR1)
var irq: u4 = 0;
var running = false;
var irqs: u32 = 0;

// PCM out box: NABM + 0x10
const PO_BDBAR = 0x10;
const PO_CIV = 0x14;
const PO_LVI = 0x15;
const PO_SR = 0x16;
const PO_PICB = 0x18;
const PO_CR = 0x1b;
const GLOB_CNT = 0x2c;
const GLOB_STA = 0x30;

// 32-bit port I/O, local so arch.zig stays as it is for the other branches.
inline fn outl(port: u16, v: u32) void {
    asm volatile ("outl %[v], %[p]"
        :
        : [v] "{eax}" (v),
          [p] "{dx}" (port),
    );
}
inline fn inl(port: u16) u32 {
    return asm volatile ("inl %[p], %[v]"
        : [v] "={eax}" (-> u32),
        : [p] "{dx}" (port),
    );
}

fn pciRead(bus: u32, dev: u32, func: u32, off: u32) u32 {
    outl(0xcf8, 0x8000_0000 | bus << 16 | dev << 11 | func << 8 | (off & 0xfc));
    return inl(0xcfc);
}
fn pciWrite(bus: u32, dev: u32, func: u32, off: u32, v: u32) void {
    outl(0xcf8, 0x8000_0000 | bus << 16 | dev << 11 | func << 8 | (off & 0xfc));
    outl(0xcfc, v);
}

fn fill(which: usize, prefill: bool) void {
    audio.mix(&mono, 1, prefill);
    for (mono, 0..) |v, i| {
        bufs[which][2 * i] = v;
        bufs[which][2 * i + 1] = v;
    }
}

fn irqHandler() void {
    const sr = arch.inw(nabm + PO_SR);
    if (sr & 0x1c == 0) return; // not ours
    arch.outw(nabm + PO_SR, sr & 0x1c); // write 1 to clear BCIS/LVBCI/FIFOE
    irqs +%= 1;
    if (!running or sr & 0x08 == 0) return;
    // Entry civ is playing; the one before it just finished.
    const civ = arch.inb(nabm + PO_CIV) & 31;
    const done = (civ + NBD - 1) % NBD;
    fill(done % 2, false);
    arch.outb(nabm + PO_LVI, @intCast(done));
}

fn inBlock() u32 {
    if (!running) return 0;
    const picb: u32 = arch.inw(nabm + PO_PICB); // samples left in this entry
    return BLOCK - @min(BLOCK, picb / 2);
}

fn start() bool {
    if (running) return true;
    const on = arch.irqSave();
    defer arch.irqRestore(on);
    for (&bdl, 0..) |*d, i| d.* = .{ .addr = @intCast(@intFromPtr(&bufs[i % 2])), .samples = BLOCK * 2, .flags = 0x8000 };
    fill(0, true);
    fill(1, true);
    arch.outb(nabm + PO_CR, 0x02); // reset the box
    var n: u32 = 0;
    while (arch.inb(nabm + PO_CR) & 0x02 != 0 and n < 100_000) : (n += 1) {}
    outl(nabm + PO_BDBAR, @intCast(@intFromPtr(&bdl)));
    arch.outb(nabm + PO_LVI, NBD - 1);
    arch.outb(nabm + PO_CR, 0x11); // run + interrupt on completion
    running = true;
    serial.print("ac97: playing 16-bit stereo 44100 Hz, block {d} frames ({d} ms), {d} descriptors, buffers {d} B at {x}\n", .{
        BLOCK, BLOCK * 1000 / audio.RATE, NBD, @sizeOf(@TypeOf(bufs)), @intFromPtr(&bufs),
    });
    return true;
}

const drv_template = audio.Driver{ .name = "ac97", .block = BLOCK, .rate = audio.RATE, .start = start, .inBlock = inBlock };
var drv: audio.Driver = drv_template;

pub fn init() bool {
    var found: ?[2]u32 = null;
    var bus: u32 = 0;
    outer: while (bus < 8) : (bus += 1) {
        var dev: u32 = 0;
        while (dev < 32) : (dev += 1) {
            const id = pciRead(bus, dev, 0, 0);
            if (id == 0x2415_8086) {
                found = .{ bus, dev };
                break :outer;
            }
        }
    }
    const bd = found orelse {
        serial.print("ac97: no 8086:2415 on PCI\n", .{});
        return false;
    };
    const b = bd[0];
    const d = bd[1];
    nam = @truncate(pciRead(b, d, 0, 0x10) & 0xfffc);
    nabm = @truncate(pciRead(b, d, 0, 0x14) & 0xffc0);
    irq = @truncate(pciRead(b, d, 0, 0x3c));
    pciWrite(b, d, 0, 0x04, pciRead(b, d, 0, 0x04) | 0x05); // I/O space + bus master
    // Cold reset off, interrupts on; wait for the primary codec.
    outl(nabm + GLOB_CNT, 0x02);
    const t0 = arch.millis();
    while (inl(nabm + GLOB_STA) & 0x100 == 0) {
        if (arch.millis() - t0 > 200) {
            serial.print("ac97: codec not ready\n", .{});
            return false;
        }
        arch.stiHlt();
    }
    arch.outw(nam + 0x00, 0); // codec reset
    arch.outw(nam + 0x02, 0x0000); // master volume: 0 dB, unmuted
    arch.outw(nam + 0x18, 0x0808); // PCM out: 0 dB
    arch.outw(nam + 0x2a, arch.inw(nam + 0x2a) | 1); // VRA on
    arch.outw(nam + 0x2c, audio.RATE); // front DAC rate
    const rate = arch.inw(nam + 0x2c);
    if (rate != audio.RATE) {
        serial.print("ac97: codec runs at {d} Hz, not 44100 (no VRA)\n", .{rate});
        return false;
    }
    if (irq == 0 or irq > 15 or arch.irqInUse(irq)) {
        serial.print("ac97: IRQ {d} unusable\n", .{irq});
        return false;
    }
    arch.setIrqHandler(irq, irqHandler);
    serial.print("ac97: {d}:{d} NAM {x} NABM {x} IRQ {d}, codec 44100 Hz (VRA)\n", .{ b, d, nam, nabm, irq });
    audio.driver = &drv;
    return true;
}
