//! Sound Blaster 16 (and the 8-bit DSPs before it): DSP reset/detect at
//! 0x220 then 0x240, IRQ and DMA channels from the SB16 mixer (0x80/0x81),
//! then /vibe/sb16.conf (a BLASTER string), then the usual 5/1/5, with the
//! IRQ confirmed by a forced DSP interrupt (0xF2). Output is one mono
//! stream in auto-init DMA over a two-block buffer: the card plays one
//! block while the IRQ mixes the other (audio.mix). 16-bit signed at
//! 44.1 kHz on the 16-bit channel (DSP 4.x); else 8-bit unsigned on the
//! 8-bit channel, 44.1 kHz on DSP 4.x, 22.05 kHz on DSP 2.x/3.x.
//!
//! The DMA buffer is a static 8 KiB array in .lowdma (8 KiB aligned),
//! which linker.ld places right after the multiboot header (1 MiB + 8 KiB):
//! below 16 MiB however big the kernel is (checked; 19 MiB with wine) and
//! never across a 64 KiB boundary (the 8237's page limit).
//! Paging is off, so its address is its physical address. The x86_64
//! image runs wherever Limine put it (near the top of RAM), so there the
//! buffer is the 8 KiB limine64.zig carves off the heap below 16 MiB
//! (boot.lowdma, identity-mapped).
const std = @import("std");
const arch = @import("arch.zig");
const serial = @import("serial.zig");
const audio = @import("audio.zig");
const vfs = @import("vfs.zig");
const boot = @import("boot.zig");

/// Hardware frames per IRQ block: 1024 frames = 23.2 ms at 44.1 kHz.
const BLOCK: u32 = 1024;
// align(4096), not 8192: an 8 KiB input alignment would raise .text's to
// 8 KiB and push the multiboot header to file offset 8192, past the first
// 8 KiB where the loader looks. linker.ld aligns .lowdma to 8 KiB itself.
var dma_static: [8192]u8 align(4096) linksection(".lowdma") = undefined;
var dma_buf: *align(4096) [8192]u8 = &dma_static;

var base: u16 = 0;
var irq: u4 = 5;
var dma8: u3 = 1;
var dma16: u3 = 5;
var ver: u16 = 0;
var bits16 = true;
var rate: u32 = audio.RATE;
var running = false;
/// The block the card is playing now (and the one the next IRQ refills).
var half: u32 = 0;
var irqs: u32 = 0;

// ---- DSP and mixer ports ------------------------------------------------------------

fn dspWrite(v: u8) bool {
    var n: u32 = 0;
    while (arch.inb(base + 0xc) & 0x80 != 0) : (n += 1) {
        if (n > 100_000) return false;
    }
    arch.outb(base + 0xc, v);
    return true;
}

fn dspRead() ?u8 {
    var n: u32 = 0;
    while (arch.inb(base + 0xe) & 0x80 == 0) : (n += 1) {
        if (n > 100_000) return null;
    }
    return arch.inb(base + 0xa);
}

fn mixerRead(reg: u8) u8 {
    arch.outb(base + 4, reg);
    return arch.inb(base + 5);
}

fn dspReset(port: u16) bool {
    base = port;
    arch.outb(port + 6, 1);
    for (0..8) |_| arch.ioWait(); // >= 3 us
    arch.outb(port + 6, 0);
    // The DSP answers 0xAA within 100 us.
    for (0..2000) |_| {
        if (arch.inb(port + 0xe) & 0x80 != 0 and arch.inb(port + 0xa) == 0xaa) return true;
        arch.ioWait();
    }
    return false;
}

// ---- 8237 DMA -----------------------------------------------------------------------

const page8 = [4]u16{ 0x87, 0x83, 0x81, 0x82 };
const page16 = [4]u16{ 0, 0x8b, 0x89, 0x8a }; // channels 4..7 (4 is the cascade)

/// Single mode, auto-init, memory -> device, over `bytes` bytes at `phys`.
fn dmaProgram(phys: u32, bytes: u32) void {
    if (bits16) {
        const i: u8 = dma16 - 4;
        const words = bytes / 2;
        const port: u16 = 0xc0 + @as(u16, i) * 4;
        arch.outb(0xd4, 4 | i); // mask
        arch.outb(0xd8, 0); // clear the flip-flop
        arch.outb(0xd6, 0x58 | i);
        arch.outb(port, @truncate(phys >> 1));
        arch.outb(port, @truncate(phys >> 9));
        arch.outb(port + 2, @truncate(words - 1));
        arch.outb(port + 2, @truncate((words - 1) >> 8));
        arch.outb(page16[i], @truncate(phys >> 16));
        arch.outb(0xd4, i); // unmask
    } else {
        const ch: u8 = dma8;
        const port: u16 = @as(u16, ch) * 2;
        arch.outb(0x0a, 4 | ch);
        arch.outb(0x0c, 0);
        arch.outb(0x0b, 0x58 | ch);
        arch.outb(port, @truncate(phys));
        arch.outb(port, @truncate(phys >> 8));
        arch.outb(port + 1, @truncate(bytes - 1));
        arch.outb(port + 1, @truncate((bytes - 1) >> 8));
        arch.outb(page8[ch], @truncate(phys >> 16));
        arch.outb(0x0a, ch);
    }
}

/// Transfers left in the current pass of the buffer (words or bytes),
/// i.e. frames, since the stream is mono.
fn dmaRemaining() u32 {
    var lo: u8 = 0;
    var hi: u8 = 0;
    if (bits16) {
        const port: u16 = 0xc2 + @as(u16, dma16 - 4) * 4;
        arch.outb(0xd8, 0);
        lo = arch.inb(port);
        hi = arch.inb(port);
    } else {
        const port: u16 = @as(u16, dma8) * 2 + 1;
        arch.outb(0x0c, 0);
        lo = arch.inb(port);
        hi = arch.inb(port);
    }
    return (@as(u32, hi) << 8 | lo) +% 1 & 0xffff;
}

fn inBlock() u32 {
    if (!running) return 0;
    const left = dmaRemaining();
    const total = 2 * BLOCK;
    const pos = if (left == 0 or left > total) 0 else total - left;
    if (pos / BLOCK == half) return pos % BLOCK;
    return BLOCK; // the block ended; its IRQ is pending
}

// ---- mixing into the DMA buffer -----------------------------------------------------

var tmp: [BLOCK]i16 = undefined;

fn fill(which: u32, prefill: bool) void {
    const step = audio.RATE / rate;
    if (bits16) {
        const words: [*]i16 = @ptrCast(@alignCast(dma_buf));
        audio.mix(words[which * BLOCK ..][0..BLOCK], step, prefill);
    } else {
        audio.mix(&tmp, step, prefill);
        const out = dma_buf[which * BLOCK ..][0..BLOCK];
        for (out, tmp) |*o, v| o.* = @intCast((@as(i32, v) >> 8) + 128);
    }
}

fn irqHandler() void {
    if (ver >= 0x400) {
        const st = mixerRead(0x82);
        if (st & 3 == 0) return; // not ours (shared line)
        if (st & 2 != 0) _ = arch.inb(base + 0xf);
        if (st & 1 != 0) _ = arch.inb(base + 0xe);
    } else {
        _ = arch.inb(base + 0xe);
    }
    irqs +%= 1;
    if (!running) return;
    // The card just finished block `half` and moved on to the other one.
    fill(half, false);
    half ^= 1;
}

// ---- IRQ probe ---------------------------------------------------------------------

var probe_hit: u8 = 0;

fn probeHandler(comptime n: u4) arch.IrqHandler {
    return struct {
        fn h() void {
            _ = arch.inb(base + 0xe);
            @as(*volatile u8, &probe_hit).* = n;
        }
    }.h;
}

fn probeIrq(line: u4) bool {
    if (arch.irqInUse(line)) return false;
    @as(*volatile u8, &probe_hit).* = 0;
    const h: arch.IrqHandler = switch (line) {
        5 => probeHandler(5),
        7 => probeHandler(7),
        9 => probeHandler(9),
        10 => probeHandler(10),
        else => return false,
    };
    arch.setIrqHandler(line, h);
    _ = dspWrite(0xf2); // DSP: raise the 8-bit IRQ once
    const t0 = arch.millis();
    while (arch.millis() - t0 < 30 and @as(*volatile u8, &probe_hit).* == 0) arch.stiHlt();
    const ok = @as(*volatile u8, &probe_hit).* == line;
    arch.clearIrqHandler(line);
    return ok;
}

// ---- configuration -----------------------------------------------------------------

const Conf = struct {
    port: ?u16 = null,
    irq: ?u4 = null,
    dma8: ?u3 = null,
    dma16: ?u3 = null,
    force8: bool = false,
    rate: ?u32 = null,
};

/// /vibe/sb16.conf: a BLASTER string ("A220 I5 D1 H5"), plus `bits=8`
/// (use the 8-bit path on an SB16) and `rate=22050`.
fn loadConf() Conf {
    var cf: Conf = .{};
    const n = vfs.lookup("/vibe/sb16.conf") orelse return cf;
    var it = std.mem.tokenizeAny(u8, n.data, " \t\r\n");
    while (it.next()) |t| {
        if (std.mem.eql(u8, t, "bits=8")) {
            cf.force8 = true;
        } else if (std.mem.startsWith(u8, t, "rate=")) {
            cf.rate = std.fmt.parseInt(u32, t[5..], 10) catch null;
        } else if (t.len >= 2) {
            const v = t[1..];
            switch (std.ascii.toUpper(t[0])) {
                'A' => cf.port = std.fmt.parseInt(u16, v, 16) catch null,
                'I' => cf.irq = blk: {
                    const x = std.fmt.parseInt(u8, v, 10) catch break :blk null;
                    break :blk if (x == 2) 9 else if (x < 16) @intCast(x) else null;
                },
                'D' => cf.dma8 = blk: {
                    const x = std.fmt.parseInt(u8, v, 10) catch break :blk null;
                    break :blk if (x <= 3) @intCast(x) else null;
                },
                'H' => cf.dma16 = blk: {
                    const x = std.fmt.parseInt(u8, v, 10) catch break :blk null;
                    break :blk if (x >= 5 and x <= 7) @intCast(x) else null;
                },
                else => {},
            }
        }
    }
    return cf;
}

// ---- start / init ------------------------------------------------------------------

fn start() bool {
    if (running) return true;
    const on = arch.irqSave();
    defer arch.irqRestore(on);
    half = 0;
    fill(0, true);
    fill(1, true);
    const bytes: u32 = if (bits16) 2 * BLOCK * 2 else 2 * BLOCK;
    dmaProgram(@intCast(arch.physAddr(dma_buf)), bytes);
    _ = dspWrite(0xd1); // speaker on (needed before DSP 4)
    const len = BLOCK - 1;
    if (ver >= 0x400) {
        _ = dspWrite(0x41); // output rate
        _ = dspWrite(@truncate(rate >> 8));
        _ = dspWrite(@truncate(rate));
        _ = dspWrite(if (bits16) 0xb6 else 0xc6); // auto-init DAC, FIFO on
        _ = dspWrite(if (bits16) 0x10 else 0x00); // mono, signed / unsigned
        _ = dspWrite(@truncate(len));
        _ = dspWrite(@truncate(len >> 8));
    } else {
        // Time constant: 256 - 1e6/rate, rounded. 22050 has no exact one:
        // 211 = 22222 Hz, so pre-SB16 cards play 0.8% sharp.
        _ = dspWrite(0x40);
        _ = dspWrite(@truncate(256 - (1_000_000 + rate / 2) / rate));
        _ = dspWrite(0x48); // block size
        _ = dspWrite(@truncate(len));
        _ = dspWrite(@truncate(len >> 8));
        _ = dspWrite(0x1c); // 8-bit auto-init DAC
    }
    running = true;
    serial.print("sb16: playing {d}-bit mono {d} Hz, DMA {d}, block {d} frames ({d} ms), buffer {d} B at {x}\n", .{
        @as(u32, if (bits16) 16 else 8), rate, @as(u32, if (bits16) dma16 else dma8), BLOCK, BLOCK * 1000 / rate, bytes, arch.physAddr(dma_buf),
    });
    return true;
}

fn lowestBit(m: u8, lo: u3, hi: u3) ?u3 {
    var i: u4 = lo;
    while (i <= hi) : (i += 1) {
        if (m & (@as(u8, 1) << @intCast(i)) != 0) return @intCast(i);
    }
    return null;
}

const drv_template = audio.Driver{ .name = "sb16", .block = BLOCK, .rate = audio.RATE, .start = start, .inBlock = inBlock };
var drv: audio.Driver = drv_template;

/// Detect and configure the card; on success register it as the audio
/// driver. The DMA engine starts on the first audio.open().
pub fn init() bool {
    var addr = arch.physAddr(dma_buf);
    if (addr + dma_buf.len > 16 << 20 and boot.lowdma != 0) {
        dma_buf = @ptrFromInt(boot.lowdma);
        addr = arch.physAddr(dma_buf);
    }
    if (addr + dma_buf.len > 16 << 20 or addr >> 16 != (addr + dma_buf.len - 1) >> 16) {
        serial.print("sb16: DMA buffer at {x} is not ISA-reachable\n", .{addr});
        return false;
    }
    const cf = loadConf();
    var found = false;
    for ([_]u16{ cf.port orelse 0x220, 0x220, 0x240 }) |p| {
        if (dspReset(p)) {
            found = true;
            break;
        }
    }
    if (!found) {
        serial.print("sb16: no DSP at 0x220/0x240\n", .{});
        return false;
    }
    if (!dspWrite(0xe1)) return false;
    const major = dspRead() orelse 0;
    const minor = dspRead() orelse 0;
    ver = @as(u16, major) << 8 | minor;

    // IRQ and DMA: the SB16 mixer knows its jumpers/PnP setup.
    var irq_guess: ?u4 = cf.irq;
    if (ver >= 0x400) {
        const m80 = mixerRead(0x80);
        const m81 = mixerRead(0x81);
        serial.print("sb16: mixer irq=0x{x} dma=0x{x}\n", .{ m80, m81 });
        if (irq_guess == null) irq_guess = if (m80 & 2 != 0) 5 else if (m80 & 4 != 0) 7 else if (m80 & 1 != 0) 9 else if (m80 & 8 != 0) 10 else null;
        if (cf.dma8 == null) if (lowestBit(m81, 0, 3)) |d| {
            dma8 = d;
        };
        if (cf.dma16 == null) if (lowestBit(m81, 5, 7)) |d| {
            dma16 = d;
        };
    }
    if (cf.dma8) |d| dma8 = d;
    if (cf.dma16) |d| dma16 = d;
    if (dma8 == 2) dma8 = 1; // channel 2 is the floppy

    var line: ?u4 = null;
    const order = [_]u4{ irq_guess orelse 5, 5, 7, 9, 10 };
    for (order) |l| {
        if (probeIrq(l)) {
            line = l;
            break;
        }
    }
    irq = line orelse {
        serial.print("sb16: DSP {d}.{d} at {x}, but no IRQ answered (tried {any})\n", .{ major, minor, base, order });
        return false;
    };

    bits16 = ver >= 0x400 and !cf.force8;
    rate = cf.rate orelse if (ver >= 0x400) audio.RATE else audio.RATE / 2;
    if (rate != audio.RATE and rate != audio.RATE / 2) rate = audio.RATE;
    if (ver < 0x400) rate = audio.RATE / 2;
    drv.rate = rate;
    arch.setIrqHandler(irq, irqHandler);
    serial.print("sb16: DSP {d}.{d} at {x}, IRQ {d} (probed), DMA8 {d}, DMA16 {d}, {d}-bit {d} Hz\n", .{
        major, minor, base, irq, dma8, dma16, @as(u32, if (bits16) 16 else 8), rate,
    });
    audio.driver = &drv;
    return true;
}

pub fn irqCount() u32 {
    return irqs;
}
