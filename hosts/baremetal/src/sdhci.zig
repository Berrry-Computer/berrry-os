//! SD card on an SD Host Controller (SDHCI 3.0 register layout): the
//! Raspberry Pi's Arasan "EMMC" (BCM2835/2837, 0x3f300000; QEMU raspi3b's
//! card, and QEMU raspi4b's too) and the Pi 4's EMMC2 (0xfe340000, the
//! card slot on a real Pi 4). PIO, polled, 512-byte blocks; registers are
//! touched with 32-bit accesses only (the BCM2835 Arasan block drops 8/16-bit
//! writes). Sits behind ata.zig's Backend, so fat32.zig and persist.zig
//! use the card the way they use the PC's IDE disk.
//!
//! Init: reset, 400 kHz, CMD0, CMD8, ACMD41 (HCS) until ready, CMD2, CMD3
//! (RCA), CMD9 (CSD -> size), CMD7, ACMD6 4-bit, 25 MHz. SDSC cards take a
//! byte address in CMD17/18/24/25, SDHC/SDXC a block number (OCR CCS).
const std = @import("std");
const mmio = @import("mmio.zig");
const arch = @import("arch.zig");
const serial = @import("serial.zig");
const ata = @import("ata.zig");

// Registers (offsets from the controller base).
const ARG2 = 0x00;
const BLKSIZECNT = 0x04;
const ARG1 = 0x08;
const CMDTM = 0x0c;
const RESP0 = 0x10;
const DATA = 0x20;
const STATUS = 0x24; // present state
const CONTROL0 = 0x28; // host control 1 + power + block gap
const CONTROL1 = 0x2c; // clock control + timeout + software reset
const INTERRUPT = 0x30;
const IRPT_MASK = 0x34; // status enable
const IRPT_EN = 0x38; // signal enable
const CAPS = 0x40;
const SLOTISR_VER = 0xfc;

// INTERRUPT bits
const INT_CMD_DONE: u32 = 1 << 0;
const INT_DATA_DONE: u32 = 1 << 1;
const INT_WRITE_RDY: u32 = 1 << 4;
const INT_READ_RDY: u32 = 1 << 5;
const INT_ERR: u32 = 1 << 15;
const INT_ERR_MASK: u32 = 0xffff_0000;

// CMDTM: transfer mode (low half) + command (high half)
const TM_BLKCNT_EN: u32 = 1 << 1;
const TM_AUTO_CMD12: u32 = 1 << 2;
const TM_DAT_DIR_READ: u32 = 1 << 4;
const TM_MULTI: u32 = 1 << 5;
const RSP_NONE: u32 = 0 << 16;
const RSP_136: u32 = 1 << 16;
const RSP_48: u32 = 2 << 16;
const RSP_48B: u32 = 3 << 16;
const CRC_EN: u32 = 1 << 19;
const IDX_EN: u32 = 1 << 20;
const DATA_PRESENT: u32 = 1 << 21;

fn cmdIdx(n: u32) u32 {
    return n << 24;
}

const R1 = RSP_48 | CRC_EN | IDX_EN;
const R1b = RSP_48B | CRC_EN | IDX_EN;
const R2 = RSP_136 | CRC_EN;
const R3 = RSP_48;
const R6 = RSP_48 | CRC_EN | IDX_EN;
const R7 = RSP_48 | CRC_EN | IDX_EN;

pub const Error = ata.Error;

var base: usize = 0;
var rca: u32 = 0;
var sdhc = false; // block addressing (OCR CCS)
var base_clock_hz: u32 = 0;
pub var present = false;
pub var sectors: u32 = 0;
pub var reads: u32 = 0;
pub var writes: u32 = 0;

inline fn rd(off: usize) u32 {
    return mmio.r32(base + off);
}
inline fn wr(off: usize, v: u32) void {
    mmio.w32(base + off, v);
}

fn delayMs(ms: u64) void {
    const t0 = arch.millis();
    while (arch.millis() - t0 < ms) asm volatile ("yield");
}

/// Wait for any of `bits` (or an error) in INTERRUPT; clears what it saw.
fn waitInt(bits: u32, ms: u64) Error!void {
    const t0 = arch.millis();
    while (true) {
        const i = rd(INTERRUPT);
        if (i & (INT_ERR | INT_ERR_MASK) != 0) {
            wr(INTERRUPT, i);
            last_err = i;
            return error.DeviceError;
        }
        if (i & bits != 0) {
            wr(INTERRUPT, i & bits);
            return;
        }
        if (arch.millis() - t0 > ms) return error.Timeout;
    }
}
var last_err: u32 = 0;

fn resetLines(mask: u32) void {
    wr(CONTROL1, rd(CONTROL1) | mask);
    const t0 = arch.millis();
    while (rd(CONTROL1) & mask != 0 and arch.millis() - t0 < 100) {}
}

/// One command; returns RESP0. Data commands stop after the command phase
/// (the caller moves the data).
fn command(idx: u32, flags: u32, arg: u32) Error!u32 {
    // CMD inhibit (and DAT inhibit for commands that use the data lines).
    const inhibit: u32 = if ((flags & DATA_PRESENT == 0 and flags & RSP_48B != RSP_48B) or idx == 12) 1 else 3;
    const t0 = arch.millis();
    while (rd(STATUS) & inhibit != 0) {
        if (arch.millis() - t0 > 500) return error.Timeout;
    }
    wr(INTERRUPT, 0xffff_ffff);
    wr(ARG1, arg);
    wr(CMDTM, cmdIdx(idx) | flags);
    waitInt(INT_CMD_DONE, 500) catch |e| {
        // Recover the CMD (and DAT) line state machines for the next try.
        resetLines(if (flags & DATA_PRESENT != 0) (3 << 25) else (1 << 25));
        return e;
    };
    if (flags & RSP_48B == RSP_48B and flags & DATA_PRESENT == 0) {
        // Busy: wait for the data-line release (transfer complete), tolerated
        // when the controller does not report it.
        waitInt(INT_DATA_DONE, 500) catch {};
    }
    return rd(RESP0);
}

fn appCommand(idx: u32, flags: u32, arg: u32) Error!u32 {
    _ = try command(55, R1, rca << 16);
    return command(idx, flags, arg);
}

/// SD clock = base / divisor (10-bit divided clock, SDHCI 3.0 / BCM2835).
fn setClock(hz: u32) bool {
    const t0 = arch.millis();
    while (rd(STATUS) & 3 != 0 and arch.millis() - t0 < 100) {}
    var c1 = rd(CONTROL1);
    c1 &= ~@as(u32, 1 << 2); // SD clock off
    wr(CONTROL1, c1);
    var div: u32 = 0;
    if (base_clock_hz > hz) {
        div = (base_clock_hz + 2 * hz - 1) / (2 * hz); // f = base / (2 * div)
        if (div > 0x3ff) div = 0x3ff;
    }
    c1 &= ~@as(u32, 0xffc0 | (0xf << 16));
    c1 |= ((div & 0xff) << 8) | (((div >> 8) & 3) << 6);
    c1 |= 0xe << 16; // data timeout: TMCLK * 2^27
    c1 |= 1; // internal clock on
    wr(CONTROL1, c1);
    const t1 = arch.millis();
    while (rd(CONTROL1) & 2 == 0) { // stable
        if (arch.millis() - t1 > 100) return false;
    }
    wr(CONTROL1, c1 | (1 << 2)); // SD clock on
    delayMs(2);
    return true;
}

/// Bring up the card behind the controller at `b`. `clock_hz` is the
/// controller's base clock (the mailbox's EMMC/EMMC2 rate; 0 = from CAPS).
pub fn init(b: usize, clock_hz: u32, label: []const u8) bool {
    base = b;
    const ver = (rd(SLOTISR_VER) >> 16) & 0xff;
    // Full controller reset.
    wr(CONTROL0, 0);
    wr(CONTROL1, 1 << 24);
    const t0 = arch.millis();
    while (rd(CONTROL1) & (7 << 24) != 0) {
        if (arch.millis() - t0 > 100) {
            serial.print("sd: {s}: reset timeout\n", .{label});
            return false;
        }
    }
    // Bus power on at 3.3 V (generic SDHCI; the BCM2835 ignores it).
    wr(CONTROL0, (0x7 << 9) | (1 << 8));
    base_clock_hz = clock_hz;
    if (base_clock_hz == 0) {
        const caps_mhz = (rd(CAPS) >> 8) & 0xff;
        base_clock_hz = if (caps_mhz != 0) caps_mhz * 1_000_000 else 100_000_000;
    }
    wr(IRPT_EN, 0); // no IRQ lines: polled
    wr(IRPT_MASK, 0xffff_ffff);
    wr(INTERRUPT, 0xffff_ffff);
    if (!setClock(400_000)) {
        serial.print("sd: {s}: clock not stable\n", .{label});
        return false;
    }
    _ = command(0, RSP_NONE, 0) catch {};
    // CMD8: a v2 card echoes the check pattern; a v1 card times out.
    var v2 = false;
    if (command(8, R7, 0x1aa)) |r| {
        v2 = r & 0xfff == 0x1aa;
    } else |_| {}
    var ocr: u32 = 0;
    var tries: u32 = 0;
    while (tries < 200) : (tries += 1) {
        ocr = appCommand(41, R3, 0x00ff_8000 | (if (v2) @as(u32, 1 << 30) else 0)) catch |e| {
            serial.print("sd: {s}: ACMD41: {s} (int {x})\n", .{ label, @errorName(e), last_err });
            return false;
        };
        if (ocr & (1 << 31) != 0) break;
        delayMs(10);
    }
    if (ocr & (1 << 31) == 0) {
        serial.print("sd: {s}: card never ready (ocr {x})\n", .{ label, ocr });
        return false;
    }
    sdhc = ocr & (1 << 30) != 0;
    _ = command(2, R2, 0) catch return false; // CID
    rca = ((command(3, R6, 0) catch return false) >> 16) & 0xffff;
    // CSD (R2: the 120 bits above the CRC, shifted down by 8).
    _ = command(9, R2, rca << 16) catch return false;
    const csd = @as(u128, rd(RESP0)) | (@as(u128, rd(RESP0 + 4)) << 32) | (@as(u128, rd(RESP0 + 8)) << 64) | (@as(u128, rd(RESP0 + 12)) << 96);
    const csd_ver: u32 = @truncate(csd >> (126 - 8) & 3);
    if (csd_ver == 1) {
        const c_size: u64 = @truncate(csd >> (48 - 8) & 0x3f_ffff);
        sectors = @intCast(@min((c_size + 1) * 1024, 0xffff_ffff));
    } else {
        const c_size: u64 = @truncate(csd >> (62 - 8) & 0xfff);
        const mult: u6 = @truncate(csd >> (47 - 8) & 7);
        const rbl: u6 = @truncate(csd >> (80 - 8) & 0xf);
        const bytes = (c_size + 1) << (mult + 2) << rbl;
        sectors = @intCast(bytes / 512);
    }
    _ = command(7, R1b, rca << 16) catch return false; // select
    if (!sdhc) _ = command(16, R1, 512) catch {};
    // 4-bit bus.
    if (appCommand(6, R1, 2)) |_| {
        wr(CONTROL0, rd(CONTROL0) | (1 << 1));
    } else |_| {}
    _ = setClock(25_000_000);
    wr(BLKSIZECNT, 512);
    present = sectors != 0;
    serial.print("sd: {s}: SDHCI v{d}, {s} card, {d} sectors ({d} MiB), rca {x}, base clock {d} MHz\n", .{ label, ver + 1, if (sdhc) "SDHC" else "SDSC", sectors, sectors / 2048, rca, base_clock_hz / 1_000_000 });
    return present;
}

/// Card present per the controller's card-detect (unwired on the Pi 3's
/// EMMC: only used to choose between the Pi 4's two controllers).
pub fn cardInserted(b: usize) bool {
    return mmio.r32(b + STATUS) & (1 << 16) != 0;
}

fn transfer(lba: u32, buf: []u8, write: bool) Error!void {
    if (!present) return error.NoDrive;
    const total: u32 = @intCast(buf.len / 512);
    if (total == 0) return;
    if (lba +| total > sectors) return error.OutOfRange;
    var done: u32 = 0;
    while (done < total) {
        const n: u32 = @min(total - done, 0xffff);
        const addr = if (sdhc) lba + done else (lba + done) * 512;
        wr(BLKSIZECNT, 512 | (n << 16));
        const multi = n > 1;
        const tm: u32 = (if (write) 0 else TM_DAT_DIR_READ) | (if (multi) TM_MULTI | TM_BLKCNT_EN | TM_AUTO_CMD12 else 0);
        const idx: u32 = if (write) (if (multi) 25 else 24) else (if (multi) 18 else 17);
        _ = command(idx, R1 | DATA_PRESENT | tm, addr) catch |e| {
            serial.print("sd: CMD{d} lba {d}: {s} (int {x})\n", .{ idx, lba + done, @errorName(e), last_err });
            return e;
        };
        var blk: u32 = 0;
        while (blk < n) : (blk += 1) {
            waitInt(if (write) INT_WRITE_RDY else INT_READ_RDY, 1000) catch |e| {
                serial.print("sd: {s} block {d}: {s} (int {x})\n", .{ if (write) "write" else "read", lba + done + blk, @errorName(e), last_err });
                resetLines(3 << 25);
                return e;
            };
            const p = buf[(done + blk) * 512 ..][0..512];
            var i: usize = 0;
            if (write) {
                while (i < 512) : (i += 4) wr(DATA, std.mem.readInt(u32, p[i..][0..4], .little));
            } else {
                while (i < 512) : (i += 4) std.mem.writeInt(u32, p[i..][0..4], rd(DATA), .little);
            }
        }
        waitInt(INT_DATA_DONE, 2000) catch |e| {
            serial.print("sd: transfer end lba {d}: {s} (int {x})\n", .{ lba + done, @errorName(e), last_err });
            resetLines(3 << 25);
            return e;
        };
        done += n;
    }
    if (write) writes += total else reads += total;
}

fn readFn(lba: u32, buf: []u8) Error!void {
    return transfer(lba, buf, false);
}
fn writeFn(lba: u32, buf: []const u8) Error!void {
    return transfer(lba, @constCast(buf), true);
}

/// Hand the card to ata.zig (so persist.zig finds partition 2 on it).
pub fn attach() void {
    ata.backend = .{ .read = readFn, .write = writeFn };
    ata.sectors = sectors;
    ata.present = present;
    const m = "SD card";
    @memcpy(ata.model[0..m.len], m);
}
