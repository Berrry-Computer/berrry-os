//! ATA (IDE) disk, PIO mode, polled: the primary channel's master drive
//! (0x1F0-0x1F7, control 0x3F6), 28-bit LBA, 512-byte sectors. Enough for
//! QEMU's `-drive if=ide` and DOSBox-X's IDE hard disk. No DMA, no IRQ
//! (nIEN is set): every transfer busy-waits on the status register, with
//! a bound so a missing or wedged drive fails instead of hanging.
const std = @import("std");
const arch = @import("arch.zig");
const serial = @import("serial.zig");

const BASE: u16 = 0x1f0;
const CTRL: u16 = 0x3f6;
const DATA = BASE + 0;
const COUNT = BASE + 2;
const LBA0 = BASE + 3;
const LBA1 = BASE + 4;
const LBA2 = BASE + 5;
const DRIVE = BASE + 6;
const STATUS = BASE + 7; // read
const CMD = BASE + 7; // write

const BSY: u8 = 0x80;
const DRDY: u8 = 0x40;
const DF: u8 = 0x20;
const DRQ: u8 = 0x08;
const ERR: u8 = 0x01;

pub const Error = error{ NoDrive, Timeout, DeviceError, OutOfRange };

pub var present = false;
/// Without port I/O (aarch64) the disk is another driver's (virtio_blk.zig)
/// behind this same API: it sets `present`, `sectors` and these.
pub const Backend = struct {
    read: *const fn (lba: u32, buf: []u8) Error!void,
    write: *const fn (lba: u32, buf: []const u8) Error!void,
};
pub var backend: ?Backend = null;
/// Drive size in sectors (IDENTIFY words 60-61).
pub var sectors: u32 = 0;
pub var model: [40]u8 = @splat(' ');
/// Sectors per DRQ block for READ MULTIPLE (0 = plain READ SECTORS).
var mult: u8 = 0;

/// The 400 ns settle after selecting a drive or issuing a command: four
/// reads of the alternate status register.
fn delay400() void {
    for (0..4) |_| _ = arch.inb(CTRL);
}

fn waitNotBusy() Error!u8 {
    var n: u32 = 0;
    while (n < 10_000_000) : (n += 1) {
        const s = arch.inb(STATUS);
        if (s & BSY == 0) return s;
    }
    return error.Timeout;
}

fn waitDrq() Error!void {
    var n: u32 = 0;
    while (n < 10_000_000) : (n += 1) {
        const s = arch.inb(STATUS);
        if (s & BSY != 0) continue;
        if (s & (ERR | DF) != 0) return error.DeviceError;
        if (s & DRQ != 0) return;
    }
    return error.Timeout;
}

pub fn init() void {
    if (comptime !arch.has_port_io) {
        // The board's own disk (a Pi's SD card, sdhci.zig) sets `backend`.
        if (comptime @hasDecl(arch.impl.board, "blockInit")) arch.impl.board.blockInit();
        return;
    }
    arch.outb(CTRL, 0x02); // nIEN: no interrupts, we poll
    // A floating bus reads 0xff.
    if (arch.inb(STATUS) == 0xff) return;
    arch.outb(DRIVE, 0xa0);
    delay400();
    arch.outb(COUNT, 0);
    arch.outb(LBA0, 0);
    arch.outb(LBA1, 0);
    arch.outb(LBA2, 0);
    arch.outb(CMD, 0xec); // IDENTIFY DEVICE
    delay400();
    if (arch.inb(STATUS) == 0) return; // no drive
    _ = waitNotBusy() catch return;
    // ATAPI/SATA signatures: not a plain ATA disk.
    if (arch.inb(LBA1) != 0 or arch.inb(LBA2) != 0) return;
    waitDrq() catch return;
    var id: [256]u16 = undefined;
    for (&id) |*w| w.* = arch.inw(DATA);
    sectors = @as(u32, id[60]) | (@as(u32, id[61]) << 16);
    for (0..20) |i| {
        model[i * 2] = @truncate(id[27 + i] >> 8);
        model[i * 2 + 1] = @truncate(id[27 + i]);
    }
    present = sectors != 0;
    // READ MULTIPLE: one DRQ block per `mult` sectors instead of per sector
    // (QEMU turns each DRQ block into one async disk read; 16 sectors per
    // block makes reads ~6x faster there).
    const max_mult: u8 = @truncate(id[47]);
    if (present and max_mult > 1) {
        arch.outb(DRIVE, 0xa0);
        delay400();
        arch.outb(COUNT, max_mult);
        arch.outb(CMD, 0xc6); // SET MULTIPLE MODE
        delay400();
        const st = waitNotBusy() catch 0;
        if (st & ERR == 0) mult = max_mult;
    }
    serial.print("ata: {s}, {d} sectors ({d} MiB), multiple {d}\n", .{ std.mem.trimEnd(u8, &model, " "), sectors, sectors / 2048, mult });
}

fn setup(lba: u32, count: u8) Error!void {
    if (!present) return error.NoDrive;
    if (lba >= sectors or lba > 0x0fff_ffff) return error.OutOfRange;
    _ = try waitNotBusy();
    arch.outb(DRIVE, 0xe0 | @as(u8, @truncate(lba >> 24 & 0x0f)));
    delay400();
    arch.outb(COUNT, count);
    arch.outb(LBA0, @truncate(lba));
    arch.outb(LBA1, @truncate(lba >> 8));
    arch.outb(LBA2, @truncate(lba >> 16));
}

/// Read `buf.len / 512` sectors starting at `lba` (up to 256 per command).
pub fn read(lba: u32, buf: []u8) Error!void {
    if (comptime !arch.has_port_io) return (backend orelse return error.NoDrive).read(lba, buf);
    var done: usize = 0;
    const total = buf.len / 512;
    while (done < total) {
        const n: usize = @min(total - done, 256);
        try setup(lba + @as(u32, @intCast(done)), @truncate(n)); // 0 = 256
        arch.outb(CMD, if (mult > 1) 0xc4 else 0x20); // READ MULTIPLE / READ SECTORS
        delay400();
        const blk: usize = if (mult > 1) mult else 1;
        var s: usize = 0;
        while (s < n) {
            try waitDrq();
            const k = @min(blk, n - s);
            const sec = buf[(done + s) * 512 ..][0 .. k * 512];
            // `rep insw`: the whole DRQ block straight into the buffer.
            if (comptime @import("builtin").cpu.arch == .x86_64) asm volatile ("rep insw"
                :
                : [d] "{rdi}" (@intFromPtr(sec.ptr)),
                  [c] "{rcx}" (k * 256),
                  [p] "{dx}" (DATA),
                : .{ .rdi = true, .rcx = true, .memory = true }) else asm volatile ("rep insw"
                :
                : [d] "{edi}" (@intFromPtr(sec.ptr)),
                  [c] "{ecx}" (k * 256),
                  [p] "{dx}" (DATA),
                : .{ .edi = true, .ecx = true, .memory = true });
            delay400();
            s += k;
        }
        done += n;
    }
}

/// Write `buf.len / 512` sectors starting at `lba`, then flush the drive's
/// write cache so the data survives a power cut.
pub fn write(lba: u32, buf: []const u8) Error!void {
    if (comptime !arch.has_port_io) return (backend orelse return error.NoDrive).write(lba, buf);
    var done: usize = 0;
    const total = buf.len / 512;
    while (done < total) {
        const n: usize = @min(total - done, 256);
        try setup(lba + @as(u32, @intCast(done)), @truncate(n));
        arch.outb(CMD, 0x30); // WRITE SECTORS
        delay400();
        for (0..n) |s| {
            try waitDrq();
            const sec = buf[(done + s) * 512 ..][0..512];
            var i: usize = 0;
            while (i < 512) : (i += 2) arch.outw(DATA, @as(u16, sec[i]) | (@as(u16, sec[i + 1]) << 8));
            delay400();
        }
        done += n;
    }
    _ = try waitNotBusy();
    arch.outb(CMD, 0xe7); // FLUSH CACHE
    delay400();
    const s = try waitNotBusy();
    if (s & (ERR | DF) != 0) return error.DeviceError;
}
