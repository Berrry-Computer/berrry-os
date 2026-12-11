//! The disk. On a PC: an AHCI (SATA) controller when there is one
//! (ahci.zig, plugged in as `backend`), else the primary IDE channel's
//! master drive (0x1F0-0x1F7, control 0x3F6), 512-byte sectors. IDE uses
//! PCI bus-master DMA (PIIX/ICH BAR4, a static bounce buffer, 48-bit LBA
//! when the drive has it) when the IDE function is on PCI, and PIO with
//! READ MULTIPLE otherwise (DOSBox-X, ISA). No IRQ (nIEN is set): every
//! transfer busy-waits, with a bound so a missing or wedged drive fails
//! instead of hanging.
const std = @import("std");
const arch = @import("arch.zig");
const serial = @import("serial.zig");
const pci = @import("pci.zig");
const ahci = @import("ahci.zig");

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
    /// Optional: DMA `count` sectors to/from a physical address (the swap
    /// path, vm.zig: no bounce copy, no heap pointer involved).
    readPhys: ?*const fn (lba: u32, phys: usize, count: u32) Error!void = null,
    writePhys: ?*const fn (lba: u32, phys: usize, count: u32) Error!void = null,
};
/// A command is on the wire (vm.zig will not start swap I/O then).
pub var busy = false;
/// vm.zig demand-pages the heap: PIO goes through the bounce buffer, so a
/// page fault never lands in the middle of a transfer.
pub var paged_heap = false;
/// Which path the disk runs on (logged, and in the load timings).
pub var mode: enum { none, pio, ide_dma, ahci, other } = .none;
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
        if (backend != null) mode = .other;
        return;
    }
    const pio_only = confHas("pio");
    if (!pio_only and ahci.init()) {
        backend = ahci.backend;
        sectors = @intCast(@min(ahci.sectors, 0xffff_ffff));
        model = ahci.model;
        present = true;
        mode = .ahci;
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
    if (present) {
        mode = .pio;
        lba48 = id[83] & (1 << 10) != 0;
        if (lba48) sectors = @intCast(@min(@as(u64, id[100]) | (@as(u64, id[101]) << 16) | (@as(u64, id[102]) << 32), 0xffff_ffff));
        if (!pio_only) dmaInit(&id);
    }
    serial.print("ata: {s}, {d} sectors ({d} MiB), multiple {d}, {s}{s}\n", .{ std.mem.trimEnd(u8, &model, " "), sectors, sectors / 2048, mult, @tagName(mode), if (lba48) ", lba48" else "" });
}

/// A line of /vibe/disk.conf (mk-image.sh --disk-conf).
pub fn confHas(word: []const u8) bool {
    const f = @import("vfs.zig").lookup("/vibe/disk.conf") orelse return false;
    var it = std.mem.tokenizeAny(u8, f.data, "\r\n");
    while (it.next()) |line| if (std.mem.eql(u8, std.mem.trim(u8, line, " \t"), word)) return true;
    return false;
}

// ---- bus-master DMA (PCI IDE: PIIX3/4, ICH; QEMU -machine pc) ----------------

var lba48 = false;
var bm: u16 = 0; // BAR4: the primary channel's bus-master registers
const BM_CMD = 0;
const BM_STATUS = 2;
const BM_PRDT = 4;
const Prd = extern struct { addr: u32, count: u16, flags: u16 };
const NPRD = 16;
var prdt: [NPRD]Prd align(128) = undefined;
/// Bounce buffer: 8 PRD entries of 64 KiB (an entry may not cross 64 KiB).
const BOUNCE = 512 * 1024;
var bounce: [BOUNCE]u8 align(65536) = undefined;

inline fn outl(port: u16, v: u32) void {
    asm volatile ("outl %[v], %[p]"
        :
        : [v] "{eax}" (v),
          [p] "{dx}" (port),
    );
}

fn dmaInit(id: *const [256]u16) void {
    if (comptime !arch.has_port_io) return;
    if (id[49] & (1 << 8) == 0) return; // no DMA
    pci.scanOnce();
    for (pci.devices[0..pci.count]) |*d| {
        if (d.class != 0x01 or d.subclass != 0x01) continue;
        // prog-if bit 0: primary channel in native mode (BARs 0/1), which
        // is not where we probed; bit 7: bus master capable.
        if (d.prog_if & 0x01 != 0 or d.prog_if & 0x80 == 0) continue;
        const io = d.ioBar(4) orelse continue;
        d.enable();
        bm = io;
        break;
    }
    if (bm == 0) return;
    // The fastest Ultra DMA mode the drive offers (real drives want it set;
    // QEMU accepts anything).
    if (id[53] & 4 != 0 and id[88] & 0x7f != 0) {
        var m: u8 = 6;
        while (m > 0 and id[88] & (@as(u16, 1) << @intCast(m)) == 0) m -= 1;
        _ = waitNotBusy() catch {};
        arch.outb(DRIVE, 0xa0);
        delay400();
        arch.outb(BASE + 1, 0x03); // SET FEATURES: transfer mode
        arch.outb(COUNT, 0x40 | m);
        arch.outb(CMD, 0xef);
        delay400();
        _ = waitNotBusy() catch {};
    }
    mode = .ide_dma;
}

/// One DMA command: `count` sectors at `lba` to/from physical `phys`.
fn dmaXfer(lba: u32, phys: usize, count: u32, write_: bool) Error!void {
    if (lba + count > sectors) return error.OutOfRange;
    busy = true;
    defer busy = false;
    // PRDs: <= 64 KiB each, never across a 64 KiB boundary.
    var n: usize = 0;
    var a = phys;
    var left: usize = count * 512;
    while (left > 0) {
        if (n == NPRD) return error.OutOfRange;
        const room = 0x10000 - (a & 0xffff);
        const k = @min(left, room);
        prdt[n] = .{ .addr = @intCast(a), .count = @truncate(k), .flags = 0 };
        n += 1;
        a += k;
        left -= k;
    }
    prdt[n - 1].flags = 0x8000;
    _ = try waitNotBusy();
    arch.outb(bm + BM_CMD, 0);
    outl(bm + BM_PRDT, @intCast(arch.physAddr(&prdt)));
    arch.outb(bm + BM_STATUS, arch.inb(bm + BM_STATUS) | 0x06); // clear IRQ + error
    arch.outb(bm + BM_CMD, if (write_) 0 else 0x08);
    if (lba48) {
        arch.outb(DRIVE, 0x40);
        delay400();
        arch.outb(COUNT, @truncate(count >> 8));
        arch.outb(LBA0, @truncate(lba >> 24));
        arch.outb(LBA1, 0);
        arch.outb(LBA2, 0);
        arch.outb(COUNT, @truncate(count));
        arch.outb(LBA0, @truncate(lba));
        arch.outb(LBA1, @truncate(lba >> 8));
        arch.outb(LBA2, @truncate(lba >> 16));
        arch.outb(CMD, if (write_) 0x35 else 0x25); // WRITE/READ DMA EXT
    } else {
        if (lba > 0x0fff_ffff or count > 256) return error.OutOfRange;
        arch.outb(DRIVE, 0xe0 | @as(u8, @truncate(lba >> 24 & 0x0f)));
        delay400();
        arch.outb(COUNT, @truncate(count));
        arch.outb(LBA0, @truncate(lba));
        arch.outb(LBA1, @truncate(lba >> 8));
        arch.outb(LBA2, @truncate(lba >> 16));
        arch.outb(CMD, if (write_) 0xca else 0xc8); // WRITE/READ DMA
    }
    arch.outb(bm + BM_CMD, if (write_) 0x01 else 0x09);
    const t = arch.millis();
    var bs: u8 = 0;
    while (true) {
        bs = arch.inb(bm + BM_STATUS);
        if (bs & 0x02 != 0) break; // bus error
        if (bs & 0x01 == 0) break; // the PRD list is done
        if (arch.millis() - t > 10_000) {
            arch.outb(bm + BM_CMD, 0);
            return error.Timeout;
        }
        asm volatile ("pause");
    }
    arch.outb(bm + BM_CMD, 0);
    const st = try waitNotBusy();
    arch.outb(bm + BM_STATUS, bs | 0x06);
    if (bs & 0x02 != 0 or st & (ERR | DF) != 0) {
        serial.print("ata: dma {s} lba {d} n {d} failed: bm {x} status {x}\n", .{ if (write_) "write" else "read", lba, count, bs, st });
        return error.DeviceError;
    }
}

fn dmaRead(lba: u32, buf: []u8) Error!void {
    var done: usize = 0;
    const total = buf.len / 512;
    while (done < total) {
        const n: u32 = @intCast(@min(total - done, @as(usize, if (lba48) BOUNCE / 512 else 256)));
        try dmaXfer(lba + @as(u32, @intCast(done)), arch.physAddr(&bounce), n, false);
        @memcpy(buf[done * 512 ..][0 .. n * 512], bounce[0 .. n * 512]);
        done += n;
    }
}

fn dmaWrite(lba: u32, buf: []const u8) Error!void {
    var done: usize = 0;
    const total = buf.len / 512;
    while (done < total) {
        const n: u32 = @intCast(@min(total - done, @as(usize, if (lba48) BOUNCE / 512 else 256)));
        @memcpy(bounce[0 .. n * 512], buf[done * 512 ..][0 .. n * 512]);
        try dmaXfer(lba + @as(u32, @intCast(done)), arch.physAddr(&bounce), n, true);
        done += n;
    }
    try flush();
}

fn flush() Error!void {
    _ = try waitNotBusy();
    arch.outb(CMD, if (lba48) 0xea else 0xe7); // FLUSH CACHE (EXT)
    delay400();
    const s = try waitNotBusy();
    if (s & (ERR | DF) != 0) return error.DeviceError;
}

/// `count` sectors to/from physical memory without a bounce copy (swap).
/// The caller keeps the pages resident until this returns.
pub fn readPhys(lba: u32, phys: usize, count: u32) Error!void {
    if (backend) |b| if (b.readPhys) |f| return f(lba, phys, count);
    if (comptime arch.has_port_io) {
        if (bm != 0) return dmaXfer(lba, phys, count, false);
    }
    // PIO / a backend without the call: the identity map makes phys a pointer
    const p: [*]u8 = @ptrFromInt(phys);
    if (backend) |b| return b.read(lba, p[0 .. count * 512]);
    return pioRead(lba, p[0 .. count * 512]);
}
pub fn writePhys(lba: u32, phys: usize, count: u32) Error!void {
    if (backend) |b| if (b.writePhys) |f| return f(lba, phys, count);
    if (comptime arch.has_port_io) {
        if (bm != 0) return dmaXfer(lba, phys, count, true);
    }
    const p: [*]const u8 = @ptrFromInt(phys);
    if (backend) |b| return b.write(lba, p[0 .. count * 512]);
    return pioWrite(lba, p[0 .. count * 512]);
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
    if (backend) |b| return b.read(lba, buf);
    if (comptime !arch.has_port_io) return error.NoDrive;
    if (bm != 0) return dmaRead(lba, buf);
    if (!paged_heap) return pioRead(lba, buf);
    // Demand-paged heap: a page fault in the middle of a PIO transfer would
    // start swap I/O on a busy drive, so go through the resident bounce.
    var done: usize = 0;
    const total = buf.len / 512;
    while (done < total) {
        const n: usize = @min(total - done, BOUNCE / 512);
        try pioRead(lba + @as(u32, @intCast(done)), bounce[0 .. n * 512]);
        @memcpy(buf[done * 512 ..][0 .. n * 512], bounce[0 .. n * 512]);
        done += n;
    }
}

fn pioRead(lba: u32, buf: []u8) Error!void {
    busy = true;
    defer busy = false;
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
    if (backend) |b| return b.write(lba, buf);
    if (comptime !arch.has_port_io) return error.NoDrive;
    if (bm != 0) return dmaWrite(lba, buf);
    try writeNoFlush(lba, buf);
    _ = try waitNotBusy();
    arch.outb(CMD, 0xe7); // FLUSH CACHE
    delay400();
    const s = try waitNotBusy();
    if (s & (ERR | DF) != 0) return error.DeviceError;
}

fn writeNoFlush(lba: u32, buf: []const u8) Error!void {
    if (backend) |b| return b.write(lba, buf);
    if (comptime !arch.has_port_io) return error.NoDrive;
    if (!paged_heap) return pioWrite(lba, buf);
    var done: usize = 0;
    const total = buf.len / 512;
    while (done < total) {
        const n: usize = @min(total - done, BOUNCE / 512);
        @memcpy(bounce[0 .. n * 512], buf[done * 512 ..][0 .. n * 512]);
        try pioWrite(lba + @as(u32, @intCast(done)), bounce[0 .. n * 512]);
        done += n;
    }
}

fn pioWrite(lba: u32, buf: []const u8) Error!void {
    busy = true;
    defer busy = false;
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
}
