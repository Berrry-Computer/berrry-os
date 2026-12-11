//! Entropy pool + CSPRNG. There is no RDRAND on the CPUs we target
//! (pentium3, DOSBox-X), so the pool is fed from timing:
//!
//!   boot     RTC registers and epoch, the TSC, the memory map, and 4096
//!            samples of TSC jitter around PIT/port reads (credited by a
//!            most-common-value min-entropy estimate, divided by 4)
//!   IRQs     every interrupt mixes the TSC and the IRQ number into a
//!            64-word ring (no hashing in IRQ context); keyboard, mouse and
//!            disk IRQs credit 1 bit each, the 1 kHz timer none
//!   input    kbd scancodes and mouse bytes go into the same ring
//!   seed     /vibe/data/entropy.seed (32+ bytes from the installing host's
//!            CSPRNG, tools/baremetal/claude/install.sh --entropy-seed),
//!            credited 256 bits and replaced with fresh output at every
//!            boot. For emulators whose TSC is cycle-derived (DOSBox-X
//!            credits ~11 jitter bits), where nothing else reaches 128.
//!
//! The ring is folded into a BLAKE2s-256 pool from the main thread
//! (harvest). Output is ChaCha (std.Random.DefaultCsprng) keyed from the
//! pool, re-keyed from the pool on every secure request, so a state
//! compromise does not reveal earlier output. `fillSecure` refuses until
//! the pool has 128 credited bits; `fill` never refuses.
const std = @import("std");
const arch = @import("arch.zig");
const serial = @import("serial.zig");

const Blake2s = std.crypto.hash.blake2.Blake2s256;
const Csprng = std.Random.DefaultCsprng;

pub const min_secure_bits = 128;

/// The cycle counter: the TSC on x86, the generic timer's count on aarch64.
pub inline fn rdtsc() u64 {
    return arch.cycles();
}

// ---- IRQ side: single producer (interrupt gates clear IF, so IRQ handlers
// never nest), read by harvest() with interrupts off.
var ring: [64]u32 = @splat(0);
var ring_pos: u32 = 0;
var ring_credit: u32 = 0;

/// Called from isr_dispatch for every hardware IRQ.
pub fn irqEvent(irq: u8) void {
    const t: u32 = @truncate(rdtsc());
    const prev = ring[(ring_pos -% 1) & 63];
    ring[ring_pos & 63] ^= t ^ (@as(u32, irq) << 27) ^ std.math.rotl(u32, prev, 7);
    ring_pos +%= 1;
    if (irq != 0 and ring_credit < 4096) ring_credit += 1;
}

/// A data byte from an IRQ handler (scancode, mouse packet byte).
pub fn mixByte(b: u8) void {
    ring[ring_pos & 63] ^= @as(u32, b) << @as(u5, @intCast((ring_pos * 8) & 24));
}

// ---- main-thread side
var pool: Blake2s = Blake2s.init(.{});
var credited: u32 = 0;
var out_count: u64 = 0;
var rng: Csprng = undefined;
var rng_ready = false;
pub var boot_estimate: struct { samples: u32 = 0, maxcount: u32 = 0, bits_x100: u32 = 0 } = .{};

fn add(bytes: []const u8) void {
    pool.update(bytes);
}

fn addInt(v: anytype) void {
    add(std.mem.asBytes(&v));
}

/// Fold the IRQ ring into the pool.
pub fn harvest() void {
    var snap: [64]u32 = undefined;
    var credit: u32 = 0;
    var pos: u32 = 0;
    {
        const f = arch.irqSave();
        defer arch.irqRestore(f);
        snap = ring;
        pos = ring_pos;
        credit = ring_credit;
        ring_credit = 0;
    }
    add(std.mem.asBytes(&snap));
    addInt(pos);
    addInt(rdtsc());
    credited = @min(credited + credit, 1 << 20);
}

/// Boot-time seeding. Call once, after the RTC and PIT are up.
pub fn init(extra: []const u8) void {
    addInt(rdtsc());
    add(extra);
    const n = 4096;
    var hist: [256]u16 = @splat(0);
    if (comptime arch.has_port_io) {
        // CMOS RTC registers 0..9 + century.
        for ([_]u8{ 0, 2, 4, 6, 7, 8, 9, 0x32 }) |r| {
            arch.outb(0x70, r);
            add(&[_]u8{arch.inb(0x71)});
        }
        // TSC jitter: time a PIT latch + read and a port 0x61 read, 4096 times.
        // Keep the low byte of each delta for the estimate; hash all of it.
        var i: u32 = 0;
        while (i < n) : (i += 1) {
            const t0 = rdtsc();
            arch.outb(0x43, 0x00);
            const lo = arch.inb(0x40);
            const hi = arch.inb(0x40);
            const p = arch.inb(0x61);
            const d = rdtsc() -% t0;
            addInt(d ^ (@as(u64, lo) << 32) ^ (@as(u64, hi) << 40) ^ (@as(u64, p) << 48));
            hist[@as(u8, @truncate(d))] += 1;
        }
    } else {
        // No port to time: the arch layer's jitter probe (a device register
        // read timed by the cycle counter), same estimate.
        var i: u32 = 0;
        while (i < n) : (i += 1) {
            const t0 = rdtsc();
            const v = arch.impl.jitterProbe();
            const d = rdtsc() -% t0;
            addInt(d ^ (@as(u64, v) << 32));
            hist[@as(u8, @truncate(d))] += 1;
        }
    }
    var maxc: u32 = 0;
    for (hist) |h| maxc = @max(maxc, h);
    // Min-entropy per sample: -log2(maxc / n), credited at a quarter.
    const per = -std.math.log2(@as(f64, @floatFromInt(maxc)) / @as(f64, n));
    const bits: u32 = @intFromFloat(@floor(per * n / 4.0));
    credited = @min(bits, 1 << 20);
    boot_estimate = .{ .samples = n, .maxcount = maxc, .bits_x100 = @intFromFloat(per * 100.0) };
    addInt(rdtsc());
    harvest();
    rekey();
    serial.print("entropy: boot {d} jitter samples, most common {d}x, {d}.{d:0>2} bits/sample, credited {d} bits (secure at {d})\n", .{ n, maxc, boot_estimate.bits_x100 / 100, boot_estimate.bits_x100 % 100, credited, min_secure_bits });
}

fn rekey() void {
    var h = pool;
    h.update(std.mem.asBytes(&out_count));
    h.update("berrry-entropy-rekey");
    var key: [Csprng.secret_seed_length]u8 = undefined;
    h.final(&key);
    // Fold the key back so the pool moves on (forward secrecy for the key).
    pool.update(&key);
    if (rng_ready) rng.addEntropy(&key) else {
        rng = Csprng.init(key);
        rng_ready = true;
    }
    std.crypto.secureZero(u8, &key);
    out_count +%= 1;
}

/// A seed file's contents (see the header). Credits 256 bits for 32+ bytes.
pub fn addSeed(bytes: []const u8) u32 {
    add("berrry-entropy-seed");
    add(bytes);
    addInt(rdtsc());
    const c: u32 = if (bytes.len >= 32) 256 else 0;
    credited = @min(credited + c, 1 << 20);
    rekey();
    return c;
}

pub fn creditedBits() u32 {
    return credited;
}

/// Any-quality random bytes (std.Io.random): ChaCha output, never fails.
pub fn fill(buf: []u8) void {
    if (!rng_ready) rekey();
    rng.fill(buf);
}

/// Secure random bytes (std.Io.randomSecure): fresh pool input first; fails
/// until the pool has min_secure_bits credited.
pub fn fillSecure(buf: []u8) error{EntropyUnavailable}!void {
    harvest();
    if (credited < min_secure_bits) return error.EntropyUnavailable;
    rekey();
    rng.fill(buf);
}
