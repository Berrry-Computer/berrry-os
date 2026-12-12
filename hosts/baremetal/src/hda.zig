//! Intel High Definition Audio (PCI class 04:03: QEMU `-device intel-hda
//! -device hda-duplex` or `ich9-intel-hda`, and the sound of every PC since
//! about 2005) behind the same audio.Driver as the SB16 and the AC'97.
//!
//! Controller: CORB/RIRB rings for codec verbs (polled, one verb at a time),
//! one output stream descriptor with a 2-entry buffer descriptor list over
//! two blocks of BLOCK frames, 16-bit stereo 44.1 kHz, interrupt on each
//! block's completion. The IRQ asks the link position (LPIB) which block
//! the stream is in now and mixes the other one, so a lost or merged IRQ
//! never desynchronises the halves.
//!
//! Codec: every codec on the link is walked; its audio function group's
//! output-capable pins that are wired to something (config default
//! connectivity != none) are routed back to a DAC through the connection
//! lists (selectors get the index, mixers get the input unmuted, amps on the
//! way at 0 dB), and every DAC so reached gets the stream tag: the same
//! stream plays on line out, speaker and headphones at once.
const std = @import("std");
const arch = @import("arch.zig");
const serial = @import("serial.zig");
const audio = @import("audio.zig");
const pci = @import("pci.zig");

const BLOCK: u32 = 1024;
const BLOCK_BYTES = BLOCK * 4; // 16-bit stereo
const TAG: u32 = 1; // stream tag (1..15)
const FMT: u16 = 0x4011; // 44.1 kHz base, x1 /1, 16 bits, 2 channels

const Bde = extern struct { addr: u64, len: u32, ioc: u32 };
var bdl: [2]Bde align(128) = undefined;
var bufs: [2][BLOCK * 2]i16 align(128) = undefined;
var mono: [BLOCK]i16 = undefined;
var corb: [256]u32 align(1024) = undefined;
var rirb: [256]u64 align(2048) = undefined;

var base: usize = 0;
var sd: usize = 0; // output stream descriptor offset
var sd_index: u5 = 0;
var irq: u4 = 0;
var running = false;
var irqs: u32 = 0;
var corb_n: u16 = 256;
var rirb_n: u16 = 256;
var corb_wp: u16 = 0;
var rirb_rp: u16 = 0;

// controller registers
const GCAP = 0x00;
const GCTL = 0x08;
const STATESTS = 0x0e;
const INTCTL = 0x20;
const INTSTS = 0x24;
const CORBLBASE = 0x40;
const CORBUBASE = 0x44;
const CORBWP = 0x48;
const CORBRP = 0x4a;
const CORBCTL = 0x4c;
const CORBSIZE = 0x4e;
const RIRBLBASE = 0x50;
const RIRBUBASE = 0x54;
const RIRBWP = 0x58;
const RINTCNT = 0x5a;
const RIRBCTL = 0x5c;
const RIRBSTS = 0x5d;
const RIRBSIZE = 0x5e;
// stream descriptor registers (offsets from sd)
const SD_CTL = 0x00;
const SD_STS = 0x03;
const SD_LPIB = 0x04;
const SD_CBL = 0x08;
const SD_LVI = 0x0c;
const SD_FMT = 0x12;
const SD_BDPL = 0x18;
const SD_BDPU = 0x1c;

inline fn r8(off: usize) u8 {
    return @as(*volatile u8, @ptrFromInt(base + off)).*;
}
inline fn r16(off: usize) u16 {
    return @as(*volatile u16, @ptrFromInt(base + off)).*;
}
inline fn r32(off: usize) u32 {
    return @as(*volatile u32, @ptrFromInt(base + off)).*;
}
inline fn w8(off: usize, v: u8) void {
    @as(*volatile u8, @ptrFromInt(base + off)).* = v;
}
inline fn w16(off: usize, v: u16) void {
    @as(*volatile u16, @ptrFromInt(base + off)).* = v;
}
inline fn w32(off: usize, v: u32) void {
    @as(*volatile u32, @ptrFromInt(base + off)).* = v;
}

fn waitFor(comptime T: type, off: usize, mask: T, want: T, ms: u64) bool {
    const t0 = arch.millis();
    while (true) {
        const v: T = switch (T) {
            u8 => r8(off),
            u16 => r16(off),
            else => r32(off),
        };
        if (v & mask == want) return true;
        if (arch.millis() - t0 > ms) return false;
        asm volatile ("pause");
    }
}

// ---- codec verbs over CORB/RIRB ---------------------------------------------------

fn ringSize(cap_reg: usize) struct { code: u8, n: u16 } {
    const cap = r8(cap_reg) >> 4;
    if (cap & 4 != 0) return .{ .code = 2, .n = 256 };
    if (cap & 2 != 0) return .{ .code = 1, .n = 16 };
    return .{ .code = 0, .n = 2 };
}

fn ringsInit() bool {
    w8(CORBCTL, 0);
    w8(RIRBCTL, 0);
    _ = waitFor(u8, CORBCTL, 2, 0, 10);
    _ = waitFor(u8, RIRBCTL, 2, 0, 10);
    const cs = ringSize(CORBSIZE);
    const rs = ringSize(RIRBSIZE);
    corb_n = cs.n;
    rirb_n = rs.n;
    w8(CORBSIZE, cs.code);
    w8(RIRBSIZE, rs.code);
    @memset(&corb, 0);
    @memset(&rirb, 0);
    const cp: u64 = arch.physAddr(&corb);
    const rp: u64 = arch.physAddr(&rirb);
    w32(CORBLBASE, @truncate(cp));
    w32(CORBUBASE, @truncate(cp >> 32));
    w32(RIRBLBASE, @truncate(rp));
    w32(RIRBUBASE, @truncate(rp >> 32));
    // CORB read pointer reset: set bit 15, (some controllers echo it), clear.
    w16(CORBRP, 0x8000);
    _ = waitFor(u16, CORBRP, 0x8000, 0x8000, 5);
    w16(CORBRP, 0);
    _ = waitFor(u16, CORBRP, 0x8000, 0, 5);
    w16(CORBWP, 0);
    corb_wp = 0;
    w16(RIRBWP, 0x8000); // reset the RIRB write pointer
    rirb_rp = 0;
    w16(RINTCNT, 1);
    w8(RIRBSTS, 0x05);
    w8(CORBCTL, 0x02); // run
    // DMA on + response "interrupt": QEMU only re-arms the CORB after RINTCNT
    // responses when RIRBSTS.RINTFL was raised and cleared; CIE stays off in
    // INTCTL, so it never reaches the IRQ line.
    w8(RIRBCTL, 0x03);
    return waitFor(u8, CORBCTL, 2, 2, 10);
}

fn verb(codec: u32, nid: u32, v: u32) ?u32 {
    corb_wp = (corb_wp + 1) % corb_n;
    corb[corb_wp] = codec << 28 | (nid & 0x7f) << 20 | (v & 0xfffff);
    asm volatile ("" ::: .{ .memory = true });
    w16(CORBWP, corb_wp);
    const t0 = arch.millis();
    while (r16(RIRBWP) & 0xff == rirb_rp) {
        if (arch.millis() - t0 > 50) {
            serial.print("hda: no answer to verb {x} on codec {d} node {d}\n", .{ v, codec, nid });
            return null;
        }
        asm volatile ("pause");
    }
    rirb_rp = (rirb_rp + 1) % rirb_n;
    asm volatile ("" ::: .{ .memory = true });
    const resp: u32 = @truncate(@as(*volatile u64, &rirb[rirb_rp]).*);
    w8(RIRBSTS, 0x05); // QEMU holds the CORB at RINTCNT responses until this
    return resp;
}

/// 12-bit verb + 8-bit payload, or 4-bit verb + 16-bit payload.
fn get(codec: u32, nid: u32, v12: u32, payload: u32) u32 {
    return verb(codec, nid, v12 << 8 | (payload & 0xff)) orelse 0;
}
fn set(codec: u32, nid: u32, v12: u32, payload: u32) void {
    _ = verb(codec, nid, v12 << 8 | (payload & 0xff));
}
fn set16(codec: u32, nid: u32, v4: u32, payload: u32) void {
    _ = verb(codec, nid, v4 << 16 | (payload & 0xffff));
}
fn param(codec: u32, nid: u32, p: u32) u32 {
    return get(codec, nid, 0xf00, p);
}

// ---- codec graph -----------------------------------------------------------------

const MAXN = 128;
const W_OUT = 0;
const W_MIXER = 2;
const W_SELECTOR = 3;
const W_PIN = 4;

var wcaps: [MAXN]u32 = undefined;
var dac_used: [MAXN]bool = undefined;
var n_dacs: u32 = 0;
var n_pins: u32 = 0;

fn wtype(nid: u32) u32 {
    return (wcaps[nid] >> 20) & 0xf;
}

/// Connection list entry `i` of `nid` (short and long forms; ranges are not
/// expanded, a range end counts as one entry).
fn connList(codec: u32, nid: u32, out: *[16]u32) usize {
    if (wcaps[nid] & (1 << 8) == 0) return 0; // no connection list
    const lp = param(codec, nid, 0x0e);
    const long = lp & 0x80 != 0;
    const len = @min(lp & 0x7f, out.len);
    var i: u32 = 0;
    while (i < len) {
        const e = get(codec, nid, 0xf02, i);
        const per: u32 = if (long) 2 else 4;
        var k: u32 = 0;
        while (k < per and i < len) : ({
            k += 1;
            i += 1;
        }) {
            out[i] = if (long) (e >> @intCast(16 * k)) & 0x7fff else (e >> @intCast(8 * k)) & 0x7f;
        }
    }
    return len;
}

/// Output amp at 0 dB (the caps' offset), unmuted, both channels.
fn ampOut(codec: u32, nid: u32) void {
    if (wcaps[nid] & (1 << 2) == 0) return;
    var caps = if (wcaps[nid] & (1 << 3) != 0) param(codec, nid, 0x12) else 0;
    if (caps == 0) caps = param(codec, 1, 0x12);
    const gain = caps & 0x7f;
    set16(codec, nid, 0x3, 0xb000 | gain);
}
fn ampIn(codec: u32, nid: u32, idx: u32) void {
    if (wcaps[nid] & (1 << 1) == 0) return;
    var caps = if (wcaps[nid] & (1 << 3) != 0) param(codec, nid, 0x0d) else 0;
    if (caps == 0) caps = param(codec, 1, 0x0d);
    const gain = caps & 0x7f;
    set16(codec, nid, 0x3, 0x7000 | (idx & 0xf) << 8 | gain);
}

/// Route `nid` back to a DAC (depth-first, 5 hops); configures the path on
/// the way out. Returns the DAC's node id.
fn route(codec: u32, nid: u32, depth: u32) ?u32 {
    if (nid >= MAXN or depth > 5) return null;
    const t = wtype(nid);
    if (t == W_OUT) {
        set(codec, nid, 0x705, 0); // D0
        ampOut(codec, nid);
        return nid;
    }
    if (t != W_MIXER and t != W_SELECTOR and t != W_PIN) return null;
    var conns: [16]u32 = undefined;
    const n = connList(codec, nid, &conns);
    for (conns[0..n], 0..) |c, i| {
        const dac = route(codec, c, depth + 1) orelse continue;
        set(codec, nid, 0x705, 0);
        if (t == W_MIXER) ampIn(codec, nid, @intCast(i)) else if (n > 1) set(codec, nid, 0x701, @intCast(i));
        ampOut(codec, nid);
        return dac;
    }
    return null;
}

fn setupCodec(codec: u32) void {
    const vendor = param(codec, 0, 0x00);
    const sub = param(codec, 0, 0x04);
    var fg = sub >> 16 & 0xff;
    const nfg = sub & 0xff;
    var afg: ?u32 = null;
    while (fg < (sub >> 16 & 0xff) + nfg) : (fg += 1) {
        if (param(codec, fg, 0x05) & 0xff == 1) {
            afg = fg;
            break;
        }
    }
    const a = afg orelse {
        serial.print("hda: codec {d} ({x:0>8}): no audio function group\n", .{ codec, vendor });
        return;
    };
    set(codec, a, 0x705, 0); // the function group to D0
    const ws = param(codec, a, 0x04);
    const first = ws >> 16 & 0xff;
    const count = ws & 0xff;
    @memset(&wcaps, 0);
    var nid = first;
    while (nid < first + count and nid < MAXN) : (nid += 1) wcaps[nid] = param(codec, nid, 0x09);
    // Pins in order of preference: speaker, headphones, line out, the rest.
    const prefs = [_]u32{ 1, 2, 0, 0xff };
    var done: [MAXN]bool = @splat(false);
    for (prefs) |want| {
        nid = first;
        while (nid < first + count and nid < MAXN) : (nid += 1) {
            if (done[nid] or wtype(nid) != W_PIN) continue;
            if (param(codec, nid, 0x0c) & (1 << 4) == 0) continue; // not output capable
            const cfg = get(codec, nid, 0xf1c, 0);
            const dev = cfg >> 20 & 0xf;
            if (cfg >> 30 == 1) continue; // no physical connection
            if (want != 0xff and dev != want) continue;
            if (want == 0xff and dev > 2 and dev != 0xf) continue; // an input jack (mic, line in, ...)
            done[nid] = true;
            const dac = route(codec, nid, 0) orelse continue;
            const hp: u32 = if (dev == 2) 0x80 else 0;
            set(codec, nid, 0x707, 0x40 | hp); // out enable (+ HP amp)
            if (param(codec, nid, 0x0c) & (1 << 16) != 0) set(codec, nid, 0x70c, 0x02); // EAPD on
            if (!dac_used[dac]) {
                dac_used[dac] = true;
                n_dacs += 1;
                set16(codec, dac, 0x2, FMT);
                set(codec, dac, 0x706, TAG << 4); // stream tag, channel 0 (+1)
            }
            n_pins += 1;
            serial.print("hda: codec {d} ({x:0>8}) pin {d} (dev {d}, cfg {x:0>8}) <- dac {d}\n", .{ codec, vendor, nid, dev, cfg, dac });
        }
    }
}

// ---- the stream ------------------------------------------------------------------

fn fill(which: usize, prefill: bool) void {
    audio.mix(&mono, 1, prefill);
    for (mono, 0..) |v, i| {
        bufs[which][2 * i] = v;
        bufs[which][2 * i + 1] = v;
    }
}

fn irqHandler() void {
    if (r32(INTSTS) & (@as(u32, 1) << sd_index) == 0) return; // not ours
    const st = r8(sd + SD_STS);
    w8(sd + SD_STS, st & 0x1c); // write 1 to clear BCIS/FIFOE/DESE
    irqs +%= 1;
    if (!running or st & 0x04 == 0) return;
    // The block the stream is in now plays; the other one just finished.
    const pos = r32(sd + SD_LPIB);
    fill(if (pos < BLOCK_BYTES) 1 else 0, false);
}

fn inBlock() u32 {
    if (!running) return 0;
    return (r32(sd + SD_LPIB) % BLOCK_BYTES) / 4;
}

fn start() bool {
    if (running) return true;
    const on = arch.irqSave();
    defer arch.irqRestore(on);
    // Stream reset.
    w8(sd + SD_CTL, 0);
    _ = waitFor(u8, sd + SD_CTL, 2, 0, 10);
    w8(sd + SD_CTL, 1);
    _ = waitFor(u8, sd + SD_CTL, 1, 1, 10);
    w8(sd + SD_CTL, 0);
    _ = waitFor(u8, sd + SD_CTL, 1, 0, 10);
    for (&bdl, 0..) |*d, i| d.* = .{ .addr = arch.physAddr(&bufs[i]), .len = BLOCK_BYTES, .ioc = 1 };
    fill(0, true);
    fill(1, true);
    const bp: u64 = arch.physAddr(&bdl);
    w32(sd + SD_BDPL, @truncate(bp));
    w32(sd + SD_BDPU, @truncate(bp >> 32));
    w32(sd + SD_CBL, 2 * BLOCK_BYTES);
    w16(sd + SD_LVI, 1);
    w16(sd + SD_FMT, FMT);
    w8(sd + SD_CTL + 2, @intCast(TAG << 4));
    w8(sd + SD_STS, 0x1c);
    w32(INTCTL, r32(INTCTL) | 0x8000_0000 | @as(u32, 1) << sd_index);
    w8(sd + SD_CTL, 0x06); // run + interrupt on completion
    running = true;
    serial.print("hda: playing 16-bit stereo 44100 Hz on stream {d} (sd {d}), block {d} frames ({d} ms), buffers {d} B at {x}\n", .{
        TAG, sd_index, BLOCK, BLOCK * 1000 / audio.RATE, @sizeOf(@TypeOf(bufs)), arch.physAddr(&bufs),
    });
    return true;
}

const drv_template = audio.Driver{ .name = "hda", .block = BLOCK, .rate = audio.RATE, .start = start, .inBlock = inBlock };
var drv: audio.Driver = drv_template;

pub fn init() bool {
    if (comptime !arch.has_port_io) return false;
    pci.scanOnce();
    var dev: ?*const pci.Device = null;
    for (pci.devices[0..pci.count]) |*d| {
        if (d.class == 0x04 and d.subclass == 0x03) {
            dev = d;
            break;
        }
    }
    const d = dev orelse {
        serial.print("hda: no class 04:03 controller on PCI\n", .{});
        return false;
    };
    const bar = d.memBar(0) orelse {
        serial.print("hda: {x:0>4}:{x:0>4} has no memory BAR0\n", .{ d.vendor, d.device });
        return false;
    };
    // Memory space + bus master, INTx on.
    const cmd = d.read32(0x04);
    d.write32(0x04, (cmd & ~@as(u32, 0x400)) | 0x6);
    base = bar;
    irq = @truncate(d.irq_line);
    // Controller reset: CRST low, then high, then let the codecs announce.
    w32(GCTL, r32(GCTL) & ~@as(u32, 1));
    if (!waitFor(u32, GCTL, 1, 0, 100)) serial.print("hda: CRST stuck high\n", .{});
    arch.stiHlt();
    w32(GCTL, r32(GCTL) | 1);
    if (!waitFor(u32, GCTL, 1, 1, 100)) {
        serial.print("hda: {x:0>4}:{x:0>4} at {x}: controller did not leave reset\n", .{ d.vendor, d.device, bar });
        return false;
    }
    // Codecs need 521 us after reset to request a state change.
    const t0 = arch.millis();
    while (arch.millis() - t0 < 2) arch.stiHlt();
    const codecs = r16(STATESTS) & 0x7fff;
    const gcap = r16(GCAP);
    const iss: u32 = gcap >> 8 & 0xf;
    const oss: u32 = gcap >> 12 & 0xf;
    if (oss == 0 or codecs == 0) {
        serial.print("hda: {x:0>4}:{x:0>4}: {d} output streams, codecs {x}: nothing to play on\n", .{ d.vendor, d.device, oss, codecs });
        return false;
    }
    sd_index = @intCast(iss);
    sd = 0x80 + 0x20 * iss;
    w32(INTCTL, 0);
    if (!ringsInit()) {
        serial.print("hda: CORB did not start\n", .{});
        return false;
    }
    @memset(&dac_used, false);
    var c: u32 = 0;
    while (c < 15) : (c += 1) {
        if (codecs & (@as(u16, 1) << @intCast(c)) != 0) setupCodec(c);
    }
    if (n_dacs == 0) {
        serial.print("hda: no output path on codecs {x}\n", .{codecs});
        return false;
    }
    if (irq == 0 or irq > 15 or !arch.shareIrqHandler(irq, irqHandler)) {
        serial.print("hda: IRQ {d} unusable\n", .{irq});
        return false;
    }
    serial.print("hda: {x:0>4}:{x:0>4} at {x} IRQ {d}, {d} in / {d} out streams, codecs {x}, {d} pins on {d} DACs\n", .{
        d.vendor, d.device, bar, irq, iss, oss, codecs, n_pins, n_dacs,
    });
    audio.driver = &drv;
    return true;
}
