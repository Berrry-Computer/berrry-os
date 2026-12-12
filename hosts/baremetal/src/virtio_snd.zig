//! virtio-sound (QEMU's `-device virtio-sound-device` on the virtio-mmio
//! transport, device id 25) behind the same audio.Driver as the SB16 and
//! the AC'97: the sound path of the aarch64 `virt` board.
//!
//! One output PCM stream (the first with direction OUTPUT), S16 at 44.1 kHz,
//! mono when the device allows one channel, else stereo with the mono mix
//! on both. The control queue is used synchronously at start (SET_PARAMS,
//! PREPARE, START). The TX queue carries NBUF buffers of BLOCK frames, each
//! a chain of xfer header (stream id), PCM data and a device-written status.
//! QEMU hands a buffer back once its audio backend has taken the data; the
//! virtio-mmio interrupt (GIC SPI 48 + slot) then mixes the next block into
//! it and offers it again, as the AC'97 IRQ refills the block that played.
//! Two buffers in flight = audio.zig's "two blocks mixed ahead".
const std = @import("std");
const arch = @import("arch.zig");
const serial = @import("serial.zig");
const audio = @import("audio.zig");
const vm = @import("virtio_mmio.zig");

const BLOCK: u32 = 1024;
const NBUF = 2;
const QN = 8; // descriptors per queue: NBUF chains of 3 (tx), one request (ctl)

const R_PCM_INFO = 0x0100;
const R_PCM_SET_PARAMS = 0x0101;
const R_PCM_PREPARE = 0x0102;
const R_PCM_START = 0x0104;
const S_OK = 0x8000;
const FMT_S16 = 5;
const RATE_44100 = 6;

const PcmInfo = extern struct {
    hda_fn_nid: u32,
    features: u32,
    formats: u64,
    rates: u64,
    direction: u8,
    channels_min: u8,
    channels_max: u8,
    _pad: [5]u8,
};
const SetParams = extern struct {
    code: u32,
    stream_id: u32,
    buffer_bytes: u32,
    period_bytes: u32,
    features: u32,
    channels: u8,
    format: u8,
    rate: u8,
    _pad: u8,
};
const Status = extern struct { status: u32, latency: u32 };

var dev: vm.Dev = undefined;
var ctlq: vm.Queue(QN) align(4096) = .{};
var txq: vm.Queue(QN) align(4096) = .{};
var req: [64]u8 align(16) = undefined;
var resp: [4 + 32 * @sizeOf(PcmInfo)]u8 align(16) = undefined;

var xfer_hdr: [NBUF]u32 = @splat(0);
var bufs: [NBUF][BLOCK * 2]i16 align(16) = undefined;
var status: [NBUF]Status = undefined;
var mono: [BLOCK]i16 = undefined;

var stream: u32 = 0;
var channels: u8 = 1;
var present = false;
var running = false;
var irqs: u32 = 0;
var last_done_us: u64 = 0;

/// One control request: `req[0..n]` out, `resp[0..m]` back. Polled.
fn control(n: usize, m: usize) bool {
    ctlq.desc[0] = .{ .addr = @intFromPtr(&req), .len = @intCast(n), .flags = vm.DESC_NEXT, .next = 1 };
    ctlq.desc[1] = .{ .addr = @intFromPtr(&resp), .len = @intCast(m), .flags = vm.DESC_WRITE, .next = 0 };
    @memset(resp[0..4], 0);
    ctlq.push(0);
    dev.notify(0);
    const t0 = arch.millis();
    while (arch.millis() - t0 < 500) {
        if (ctlq.pop()) |_| {
            vm.barrier();
            return std.mem.readInt(u32, resp[0..4], .little) == S_OK;
        }
    }
    serial.print("virtio-snd: control {x} timed out\n", .{std.mem.readInt(u32, req[0..4], .little)});
    return false;
}

fn put32(off: usize, v: u32) void {
    std.mem.writeInt(u32, req[off..][0..4], v, .little);
}

fn pcmCmd(code: u32) bool {
    put32(0, code);
    put32(4, stream);
    return control(8, 4);
}

/// Mix the next block into buffer `i` and offer its chain (descriptors
/// 3i..3i+2) to the device.
fn fill(i: usize, prefill: bool) void {
    audio.mix(&mono, 1, prefill);
    const b = &bufs[i];
    if (channels == 2) {
        for (mono, 0..) |v, k| {
            b[2 * k] = v;
            b[2 * k + 1] = v;
        }
    } else @memcpy(b[0..BLOCK], &mono);
    const d: u16 = @intCast(3 * i);
    xfer_hdr[i] = stream;
    txq.desc[d] = .{ .addr = @intFromPtr(&xfer_hdr[i]), .len = 4, .flags = vm.DESC_NEXT, .next = d + 1 };
    txq.desc[d + 1] = .{ .addr = @intFromPtr(b), .len = BLOCK * 2 * @as(u32, channels), .flags = vm.DESC_NEXT, .next = d + 2 };
    txq.desc[d + 2] = .{ .addr = @intFromPtr(&status[i]), .len = @sizeOf(Status), .flags = vm.DESC_WRITE, .next = 0 };
    txq.push(d);
}

fn irqHandler() void {
    const isr = dev.rd(0x060);
    dev.wr(0x064, isr);
    irqs +%= 1;
    if (!running) return;
    var any = false;
    while (txq.pop()) |u| {
        last_done_us = arch.micros();
        fill(u.id / 3, false);
        any = true;
    }
    if (any) dev.notify(2);
}

fn start() bool {
    if (running) return true;
    if (!present) return false;
    const on = arch.irqSave();
    defer arch.irqRestore(on);
    var p: SetParams = .{
        .code = R_PCM_SET_PARAMS,
        .stream_id = stream,
        .buffer_bytes = NBUF * BLOCK * 2 * @as(u32, channels),
        .period_bytes = BLOCK * 2 * @as(u32, channels),
        .features = 0,
        .channels = channels,
        .format = FMT_S16,
        .rate = RATE_44100,
        ._pad = 0,
    };
    @memcpy(req[0..@sizeOf(SetParams)], std.mem.asBytes(&p));
    if (!control(@sizeOf(SetParams), 4)) {
        serial.print("virtio-snd: SET_PARAMS refused\n", .{});
        return false;
    }
    if (!pcmCmd(R_PCM_PREPARE)) {
        serial.print("virtio-snd: PREPARE refused\n", .{});
        return false;
    }
    running = true;
    for (0..NBUF) |i| fill(i, true);
    dev.notify(2);
    last_done_us = arch.micros();
    if (!pcmCmd(R_PCM_START)) {
        serial.print("virtio-snd: START refused\n", .{});
        running = false;
        return false;
    }
    serial.print("virtio-snd: stream {d} started, {d} ch, {d} x {d} frames ({d} ms) at ms={d}\n", .{
        stream, channels, NBUF, BLOCK, BLOCK * 1000 / audio.RATE, arch.millis(),
    });
    return true;
}

/// Frames of the current block played: the time since the device last
/// took a buffer (no position register on virtio-sound).
fn inBlock() u32 {
    if (!running) return 0;
    const us = arch.micros() -% last_done_us;
    return @intCast(@min(us * audio.RATE / 1_000_000, BLOCK - 1));
}

const drv = audio.Driver{ .name = "virtio-snd", .block = BLOCK, .rate = audio.RATE, .start = start, .inBlock = inBlock };

/// A virtio-sound device was found at `d`; `irq` is its GIC INTID.
pub fn add(d: vm.Dev, irq: u32) void {
    if (present) return;
    dev = d;
    if (!d.begin()) {
        serial.print("virtio-snd: {x}: FEATURES_OK refused\n", .{d.base});
        return;
    }
    if (!ctlq.setup(d, 0) or !txq.setup(d, 2)) {
        serial.print("virtio-snd: {x}: queues refused\n", .{d.base});
        return;
    }
    d.ready();
    const nstreams = d.rd(0x104);
    serial.print("virtio-snd: {x}: jacks {d} streams {d} chmaps {d}\n", .{ d.base, d.rd(0x100), nstreams, d.rd(0x108) });
    const n: u32 = @min(nstreams, 32); // (a bare @min is a u6: n * 32 overflowed)
    put32(0, R_PCM_INFO);
    put32(4, 0);
    put32(8, n);
    put32(12, @sizeOf(PcmInfo));
    const ok = n != 0 and control(16, 4 + n * @sizeOf(PcmInfo));
    if (!ok) {
        serial.print("virtio-snd: {x}: {d} streams, PCM_INFO failed\n", .{ d.base, nstreams });
        return;
    }
    var found = false;
    for (0..n) |i| {
        var info: PcmInfo = undefined;
        @memcpy(std.mem.asBytes(&info), resp[4 + i * @sizeOf(PcmInfo) ..][0..@sizeOf(PcmInfo)]);
        if (info.direction != 0) continue;
        serial.print("virtio-snd: stream {d}: dir {d} formats {x} rates {x} channels {d}-{d}\n", .{ i, info.direction, info.formats, info.rates, info.channels_min, info.channels_max });
        if (info.formats & (1 << FMT_S16) == 0 or info.rates & (1 << RATE_44100) == 0) continue;
        stream = @intCast(i);
        channels = if (info.channels_min <= 1) 1 else 2;
        found = true;
        break;
    }
    if (!found) {
        serial.print("virtio-snd: {x}: no S16 44.1 kHz output stream among {d}\n", .{ d.base, n });
        return;
    }
    present = true;
    arch.setIrqHandler(irq, irqHandler);
    audio.driver = &drv;
    serial.print("virtio-snd: {x} irq {d}: {d} streams, output stream {d}, {d} ch S16 44100 Hz\n", .{ d.base, irq, nstreams, stream, channels });
}
