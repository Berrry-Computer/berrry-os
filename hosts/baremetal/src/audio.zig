//! The audio sink: N mono PCM16 sources at 44.1 kHz, mixed (sum + clamp)
//! straight into the sound card's DMA half-buffer from its IRQ. The card
//! driver (sb16.zig) owns the hardware; this file owns the sources, the
//! clock and the statistics, so a second driver (AC97) can sit behind the
//! same `Driver` table.
//!
//! Threading: one CPU. The main loop writes into a source ring and moves
//! its `wr`; the IRQ reads and moves `rd`. Both are u32 frame counters
//! (wrapping; the ring index is the counter mod ring length), so each side
//! writes one aligned word and never a value the other side writes. The
//! IRQ code is integer only: the ISR stubs do not save the x87 state.
//!
//! Sources:
//!   0  env.pcm (pcm_js.zig): the widget PCM stream of iOS/Android
//!   1  BerrryHost.pcm_* (the native sink a C mixer feeds, e.g. wine)
//!   2  the boot test tone (/vibe/audiotest)
//!   3  env.audio, the file player (player_js.c)
const std = @import("std");
const arch = @import("arch.zig");
const serial = @import("serial.zig");
const heap = @import("heap.zig");

pub const RATE: u32 = 44100;
pub const NSRC = 4;
pub const SRC_PCM = 0;
pub const SRC_NATIVE = 1;
pub const SRC_TONE = 2;
pub const SRC_PLAYER = 3;

/// What a card driver gives the mixer.
pub const Driver = struct {
    name: []const u8,
    /// Hardware frames per IRQ block and the hardware rate.
    block: u32,
    rate: u32,
    /// Start the DMA engine (idempotent). false: the card failed.
    start: *const fn () bool,
    /// Hardware frames played within the current block (0..block), read
    /// from the DMA counter; called with interrupts off.
    inBlock: *const fn () u32,
};

pub var driver: ?*const Driver = null;

pub const Source = struct {
    ring: []i16 = &.{},
    rd: u32 = 0, // IRQ-owned
    wr: u32 = 0, // main-owned
    open: bool = false,
    /// Data has arrived since open: a short block counts as an underrun.
    started: bool = false,
    /// Close once empty (one-shot buffers); its final short block is not
    /// an underrun.
    drain: bool = false,
    /// Q8 gain (256 = 1.0).
    gain: i32 = 256,
    /// Times the source ran dry while playing: a block that found it short
    /// after a block that found it full. A stream left open after its last
    /// write counts one (its end); silence after that counts nothing.
    underruns: u32 = 0,
    dry: bool = false,
    /// Global heard frame (44.1 kHz units) when the source opened.
    t0: u64 = 0,

    pub fn queued(s: *const Source) u32 {
        return @as(*const volatile u32, &s.wr).* -% @as(*const volatile u32, &s.rd).*;
    }
    pub fn room(s: *const Source) u32 {
        return @as(u32, @intCast(s.ring.len)) - s.queued();
    }
};

pub var sources: [NSRC]Source = @splat(.{});

// ---- statistics (IRQ-written) ---------------------------------------------------
pub var blocks: u32 = 0; // IRQ blocks mixed since the card started
pub var underruns: u32 = 0; // times a started, non-draining source ran dry
pub var late: u32 = 0; // IRQs more than 1.5 block periods after the previous one
pub var max_gap_us: u32 = 0;
var last_irq_ms: u64 = 0;

/// Allocate a source's ring (power of two frames). Idempotent.
pub fn alloc(id: usize, frames: u32) bool {
    const s = &sources[id];
    if (s.ring.len != 0) return true;
    const p = heap.allocPinned(frames * 2) orelse return false; // IRQ-read
    const r: [*]i16 = @ptrCast(@alignCast(p));
    s.ring = r[0..frames];
    return true;
}

/// Start a source from empty. The card is started on the first open.
pub fn open(id: usize, drain: bool) bool {
    const d = driver orelse return false;
    const s = &sources[id];
    if (s.ring.len == 0) return false;
    const on = arch.irqSave();
    s.rd = s.wr;
    s.started = false;
    s.dry = false;
    s.drain = drain;
    s.underruns = 0;
    s.t0 = heardLocked();
    s.open = true;
    arch.irqRestore(on);
    return d.start();
}

pub fn close(id: usize) void {
    const on = arch.irqSave();
    const s = &sources[id];
    s.open = false;
    s.rd = s.wr;
    arch.irqRestore(on);
}

/// Copy up to pcm.len frames into the source; returns how many fit.
pub fn write(id: usize, pcm: []const i16) usize {
    const s = &sources[id];
    if (!s.open) return 0;
    const n: u32 = @intCast(@min(pcm.len, s.room()));
    const mask: u32 = @intCast(s.ring.len - 1);
    var wr = s.wr;
    for (pcm[0..n]) |v| {
        s.ring[wr & mask] = v;
        wr +%= 1;
    }
    @as(*volatile u32, &s.wr).* = wr;
    if (n > 0) s.started = true;
    return n;
}

/// Frames (44.1 kHz) the speaker has played since the card started.
pub fn heard() u64 {
    const on = arch.irqSave();
    defer arch.irqRestore(on);
    return heardLocked();
}

fn heardLocked() u64 {
    const d = driver orelse return 0;
    if (blocks < 2) return 0;
    const step = RATE / d.rate;
    // Two blocks are mixed ahead (the prefill): block `blocks - 2` plays.
    return (@as(u64, blocks - 2) * d.block + d.inBlock()) * step;
}

/// Frames already mixed into the DMA buffer but not yet heard (the device
/// lead a pacing mixer must stay ahead of).
pub fn lead() u32 {
    const d = driver orelse return 0;
    const on = arch.irqSave();
    defer arch.irqRestore(on);
    const step = RATE / d.rate;
    // At IRQ k the card plays block k while block k+1 is already mixed.
    return (2 * d.block - d.inBlock()) * step;
}

/// Called by the driver's IRQ: mix `out.len` hardware frames, each taking
/// `step` source frames (1 at 44.1 kHz, 2 at 22.05 kHz: pairs averaged).
pub fn mix(out: []i16, step: u32, prefill: bool) void {
    const now = arch.millis();
    if (!prefill and blocks > 2) {
        const d = driver.?;
        const gap: u32 = @intCast(@min(now - last_irq_ms, 1_000_000));
        const period_ms = d.block * 1000 / d.rate;
        if (gap * 1000 > max_gap_us) max_gap_us = gap * 1000;
        if (gap * 2 > period_ms * 3) late +%= 1;
    }
    last_irq_ms = now;
    blocks +%= 1;
    @memset(out, 0);
    var acc: [1024]i32 = undefined;
    const n = @min(out.len, acc.len);
    @memset(acc[0..n], 0);
    var any = false;
    for (&sources) |*s| {
        if (!s.open) continue;
        const want: u32 = @intCast(n * step);
        const have = s.queued();
        const take = @min(want, have);
        const mask: u32 = @intCast(s.ring.len - 1);
        var rd = s.rd;
        var i: u32 = 0;
        while (i < take / step) : (i += 1) {
            var v: i32 = 0;
            var k: u32 = 0;
            while (k < step) : (k += 1) {
                v += s.ring[rd & mask];
                rd +%= 1;
            }
            acc[i] += @divTrunc(v * s.gain, @as(i32, @intCast(step)) * 256);
        }
        @as(*volatile u32, &s.rd).* = s.rd +% (take / step) * step;
        if (take > 0) any = true;
        if (take < want and s.started) {
            if (s.drain) {
                s.open = false; // one-shot finished
            } else if (!s.dry) {
                s.dry = true;
                s.underruns +%= 1;
                underruns +%= 1;
            }
        } else if (take == want) {
            s.dry = false;
        }
    }
    if (!any) return;
    for (out[0..n], acc[0..n]) |*o, a| o.* = @intCast(std.math.clamp(a, -32768, 32767));
}

// ---- BerrryHost.pcm_* (engine/berrry_host.h): the native sink ---------------------

pub fn nativeOpen() callconv(.c) c_int {
    if (!alloc(SRC_NATIVE, 1 << 16)) return 0;
    return @intFromBool(open(SRC_NATIVE, false));
}
pub fn nativeWrite(pcm: [*c]const i16, n: c_int) callconv(.c) c_int {
    if (n <= 0) return 0;
    return @intCast(write(SRC_NATIVE, pcm[0..@intCast(n)]));
}
pub fn nativeStatus(h: [*c]u64, l: [*c]u32) callconv(.c) c_int {
    const s = &sources[SRC_NATIVE];
    if (!s.open) return 0;
    if (h != null) h.* = heard() - s.t0;
    if (l != null) l.* = lead();
    return 1;
}
pub fn nativeClose() callconv(.c) void {
    close(SRC_NATIVE);
}

// ---- the boot test tone -----------------------------------------------------------

/// /vibe/audiotest "tone HZ MS": a sine at half scale, written once into
/// source 2 and drained. Generated here on the main thread (x87 is fine
/// outside IRQs).
pub fn playTone(hz: u32, ms: u32) void {
    const frames: u32 = @min(RATE * ms / 1000, 1 << 17);
    if (!alloc(SRC_TONE, 1 << 17)) return;
    if (!open(SRC_TONE, true)) {
        serial.print("audiotest: no card\n", .{});
        return;
    }
    var buf: [1024]i16 = undefined;
    var i: u32 = 0;
    while (i < frames) {
        const n = @min(buf.len, frames - i);
        for (buf[0..n], 0..) |*v, k| {
            const t: f64 = @as(f64, @floatFromInt(i + k)) / @as(f64, @floatFromInt(RATE));
            v.* = @intFromFloat(@round(@sin(2.0 * std.math.pi * @as(f64, @floatFromInt(hz)) * t) * 16383.0));
        }
        i += @intCast(write(SRC_TONE, buf[0..n]));
    }
    serial.print("audiotest: tone {d} Hz, {d} frames queued at ms={d}\n", .{ hz, frames, arch.millis() });
    tone_watch = true;
}

var tone_watch = false;
var last_report: u64 = 0;

/// Main-loop housekeeping: report the tone's end and the IRQ statistics.
pub fn tick() void {
    const d = driver orelse return;
    if (tone_watch and !sources[SRC_TONE].open) {
        tone_watch = false;
        serial.print("audiotest: tone drained at ms={d}\n", .{arch.millis()});
        report(d);
    }
    const ms = arch.millis();
    if (blocks > 2 and ms - last_report >= 10000) {
        last_report = ms;
        report(d);
    }
}

pub fn report(d: *const Driver) void {
    const ms = arch.millis();
    serial.print("audio: {s} {d} Hz block={d} frames ({d} ms) blocks={d} underruns={d} late={d} max_gap={d} ms heard={d} at ms={d}\n", .{
        d.name, d.rate, d.block, d.block * 1000 / d.rate, blocks, underruns, late, max_gap_us / 1000, heard(), ms,
    });
}
