//! AHCI (SATA) disk: the first port with an ATA drive on the first AHCI
//! controller (PCI class 01:06:01; QEMU `-device ahci` or q35's ICH9, real
//! PCs since ~2008). Polled, one command slot, 48-bit LBA DMA reads and
//! writes. Plugs into ata.zig as its `backend`, so fat32/persist/swap do not
//! know which controller they talk to.
//!
//! Transfers go through a static bounce buffer (identity-mapped kernel
//! memory, the only memory guaranteed to stay resident once vm.zig pages
//! the heap), except `readPhys`/`writePhys`, which DMA straight to a
//! physical page (the swap path: the frame is pinned while it moves).
const std = @import("std");
const arch = @import("arch.zig");
const serial = @import("serial.zig");
const pci = @import("pci.zig");
const ata = @import("ata.zig");

// HBA registers
const CAP = 0x00;
const GHC = 0x04;
const IS_G = 0x08;
const PI = 0x0c;
const GHC_AE: u32 = 1 << 31;
// port registers (0x100 + port * 0x80)
const P_CLB = 0x00;
const P_CLBU = 0x04;
const P_FB = 0x08;
const P_FBU = 0x0c;
const P_IS = 0x10;
const P_IE = 0x14;
const P_CMD = 0x18;
const P_TFD = 0x20;
const P_SIG = 0x24;
const P_SSTS = 0x28;
const P_SERR = 0x30;
const P_CI = 0x38;
const CMD_ST: u32 = 1 << 0;
const CMD_FRE: u32 = 1 << 4;
const CMD_FR: u32 = 1 << 14;
const CMD_CR: u32 = 1 << 15;
const IS_TFES: u32 = 1 << 30;

const CmdHeader = extern struct { dw0: u32, prdbc: u32, ctba: u32, ctbau: u32, rsv: [4]u32 = @splat(0) };
const Prd = extern struct { dba: u32, dbau: u32, rsv: u32 = 0, dbc: u32 };
const MAX_PRD = 8;
const CmdTable = extern struct { cfis: [64]u8, acmd: [16]u8, rsv: [48]u8, prdt: [MAX_PRD]Prd };

var cmd_list: [32]CmdHeader align(1024) = undefined;
var fis_rx: [256]u8 align(256) = undefined;
var table: CmdTable align(128) = undefined;
/// Bounce buffer: 4 MiB max per PRD entry; one entry of BOUNCE bytes.
const BOUNCE = 512 * 1024;
var bounce: [BOUNCE]u8 align(4096) = undefined;

var abar: usize = 0;
var port: usize = 0;
pub var present = false;
pub var model: [40]u8 = @splat(' ');
pub var sectors: u64 = 0;

inline fn hba(off: usize) *volatile u32 {
    return @ptrFromInt(abar + off);
}
inline fn preg(off: usize) *volatile u32 {
    return @ptrFromInt(abar + 0x100 + port * 0x80 + off);
}

fn waitClear(r: *volatile u32, mask: u32, ms: u64) bool {
    const t = arch.millis();
    while (r.* & mask != 0) {
        if (arch.millis() - t > ms) return false;
        asm volatile ("pause");
    }
    return true;
}

fn stopPort() void {
    preg(P_CMD).* &= ~CMD_ST;
    _ = waitClear(preg(P_CMD), CMD_CR, 500);
    preg(P_CMD).* &= ~CMD_FRE;
    _ = waitClear(preg(P_CMD), CMD_FR, 500);
}

fn startPort() void {
    _ = waitClear(preg(P_CMD), CMD_CR, 500);
    preg(P_CMD).* |= CMD_FRE;
    preg(P_CMD).* |= CMD_ST;
}

/// One command in slot 0: `phys`/`bytes` as one PRD (0 bytes: none).
fn issue(command: u8, lba: u64, count: u16, phys: usize, bytes: usize, is_write: bool) ata.Error!void {
    ata.busy = true;
    defer ata.busy = false;
    if (!waitClear(preg(P_TFD), 0x88, 2000)) return error.Timeout; // BSY | DRQ
    const f = &table.cfis;
    @memset(f, 0);
    f[0] = 0x27; // register FIS, host to device
    f[1] = 0x80; // command
    f[2] = command;
    f[4] = @truncate(lba);
    f[5] = @truncate(lba >> 8);
    f[6] = @truncate(lba >> 16);
    f[7] = 0x40; // LBA mode
    f[8] = @truncate(lba >> 24);
    f[9] = @truncate(lba >> 32);
    f[10] = @truncate(lba >> 40);
    f[12] = @truncate(count);
    f[13] = @truncate(count >> 8);
    var nprd: u32 = 0;
    if (bytes > 0) {
        table.prdt[0] = .{ .dba = @truncate(phys), .dbau = @truncate(@as(u64, phys) >> 32), .dbc = @intCast(bytes - 1) };
        nprd = 1;
    }
    const tp: u64 = arch.physAddr(&table);
    cmd_list[0] = .{
        .dw0 = 5 | (if (is_write) @as(u32, 1 << 6) else 0) | (nprd << 16),
        .prdbc = 0,
        .ctba = @truncate(tp),
        .ctbau = @truncate(tp >> 32),
    };
    preg(P_IS).* = 0xffff_ffff;
    asm volatile ("" ::: .{ .memory = true });
    preg(P_CI).* = 1;
    const t = arch.millis();
    while (true) {
        if (preg(P_IS).* & IS_TFES != 0) {
            serial.print("ahci: command {x} lba {d} failed, tfd {x}\n", .{ command, lba, preg(P_TFD).* });
            return error.DeviceError;
        }
        if (preg(P_CI).* & 1 == 0) break;
        if (arch.millis() - t > 10_000) return error.Timeout;
    }
    asm volatile ("" ::: .{ .memory = true });
    if (preg(P_TFD).* & 0x01 != 0) return error.DeviceError;
}

fn identify() bool {
    issue(0xec, 0, 0, arch.physAddr(&bounce), 512, false) catch return false;
    const id: [*]const u16 = @ptrCast(@alignCast(&bounce));
    for (0..20) |i| {
        model[i * 2] = @truncate(id[27 + i] >> 8);
        model[i * 2 + 1] = @truncate(id[27 + i]);
    }
    sectors = if (id[83] & (1 << 10) != 0)
        @as(u64, id[100]) | (@as(u64, id[101]) << 16) | (@as(u64, id[102]) << 32)
    else
        @as(u64, id[60]) | (@as(u64, id[61]) << 16);
    return sectors != 0;
}

/// Find a controller and a disk on it; true when ata.zig should use us.
pub fn init() bool {
    if (comptime !arch.has_port_io) return false;
    pci.scanOnce();
    var dev: ?*const pci.Device = null;
    for (pci.devices[0..pci.count]) |*d| {
        if (d.class == 0x01 and d.subclass == 0x06 and d.prog_if == 0x01) {
            dev = d;
            break;
        }
    }
    const d = dev orelse return false;
    d.enable();
    abar = d.memBar(5) orelse return false;
    hba(GHC).* |= GHC_AE;
    const pi = hba(PI).*;
    var found = false;
    for (0..32) |p| {
        if (pi & (@as(u32, 1) << @intCast(p)) == 0) continue;
        port = p;
        if (preg(P_SSTS).* & 0xf != 3) continue; // no device / no PHY
        if (preg(P_SIG).* != 0x0000_0101) continue; // not an ATA disk (ATAPI = 0xeb140101)
        found = true;
        break;
    }
    if (!found) {
        serial.print("ahci: {x:0>4}:{x:0>4} abar {x}: no ATA disk on ports {x}\n", .{ d.vendor, d.device, abar, pi });
        return false;
    }
    stopPort();
    @memset(std.mem.asBytes(&cmd_list), 0);
    @memset(&fis_rx, 0);
    const clb: u64 = arch.physAddr(&cmd_list);
    const fb: u64 = arch.physAddr(&fis_rx);
    preg(P_CLB).* = @truncate(clb);
    preg(P_CLBU).* = @truncate(clb >> 32);
    preg(P_FB).* = @truncate(fb);
    preg(P_FBU).* = @truncate(fb >> 32);
    preg(P_SERR).* = 0xffff_ffff;
    preg(P_IS).* = 0xffff_ffff;
    preg(P_IE).* = 0; // polled
    startPort();
    if (!identify()) {
        serial.print("ahci: port {d}: IDENTIFY failed\n", .{port});
        return false;
    }
    present = true;
    serial.print("ahci: {x:0>4}:{x:0>4} abar {x} port {d}: {s}, {d} sectors ({d} MiB), polled DMA\n", .{ d.vendor, d.device, abar, port, std.mem.trimEnd(u8, &model, " "), sectors, sectors / 2048 });
    return true;
}

const per_cmd = BOUNCE / 512;

pub fn read(lba: u32, buf: []u8) ata.Error!void {
    var done: usize = 0;
    const total = buf.len / 512;
    while (done < total) {
        const n: usize = @min(total - done, per_cmd);
        try issue(0x25, @as(u64, lba) + done, @intCast(n), arch.physAddr(&bounce), n * 512, false);
        @memcpy(buf[done * 512 ..][0 .. n * 512], bounce[0 .. n * 512]);
        done += n;
    }
}

pub fn write(lba: u32, buf: []const u8) ata.Error!void {
    var done: usize = 0;
    const total = buf.len / 512;
    while (done < total) {
        const n: usize = @min(total - done, per_cmd);
        @memcpy(bounce[0 .. n * 512], buf[done * 512 ..][0 .. n * 512]);
        try issue(0x35, @as(u64, lba) + done, @intCast(n), arch.physAddr(&bounce), n * 512, true);
        done += n;
    }
    try issue(0xea, 0, 0, 0, 0, false); // FLUSH CACHE EXT
}

/// DMA `count` sectors straight to/from physical memory (pinned frames).
pub fn readPhys(lba: u32, phys: usize, count: u32) ata.Error!void {
    try issue(0x25, lba, @intCast(count), phys, count * 512, false);
}
pub fn writePhys(lba: u32, phys: usize, count: u32) ata.Error!void {
    try issue(0x35, lba, @intCast(count), phys, count * 512, true);
}

pub const backend: ata.Backend = .{ .read = read, .write = write, .readPhys = readPhys, .writePhys = writePhys };
