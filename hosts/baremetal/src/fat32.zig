//! FAT32 with long file names, over ata.zig. One mounted volume. The whole
//! FAT is cached in RAM (4 bytes per cluster: 512 KiB for the 128 MiB data
//! partition mk-image.sh makes) and written back, to every FAT copy, after
//! each operation. Directories are read whole, edited and written back.
//!
//! Every name is stored with LFN entries (UTF-16, any case) plus a unique
//! 8.3 alias ("STATE~1.JSO" style), so DOS/Windows/Linux/mtools all read
//! the volume. Lookups are case-insensitive, as FAT is.
//!
//! Not crash-safe: rewriting a file frees its old chain before the new data
//! lands (a power cut mid-write loses that file, not the volume).
const std = @import("std");
const ata = @import("ata.zig");
const arch = @import("arch.zig");
const heap = @import("heap.zig");
const serial = @import("serial.zig");

const A = heap.allocator;
const EOC: u32 = 0x0fff_ffff;
const ATTR_RO: u8 = 0x01;
const ATTR_VOLUME: u8 = 0x08;
const ATTR_DIR: u8 = 0x10;
const ATTR_ARCHIVE: u8 = 0x20;
const ATTR_LFN: u8 = 0x0f;

pub const Error = ata.Error || std.mem.Allocator.Error || error{ NotMounted, BadVolume, NotFound, NotDir, IsDir, NoSpace, NameTooLong, BadName };

pub var mounted = false;
var part_lba: u32 = 0;
var spc: u32 = 0; // sectors per cluster
var cbytes: usize = 0; // bytes per cluster
var fat_lba: u32 = 0;
var fat_sectors: u32 = 0;
var nfats: u32 = 0;
var data_lba: u32 = 0;
var root_clus: u32 = 0;
var max_clus: u32 = 0; // highest valid cluster number + 1
var fat: []u32 = &.{};
var fat_dirty: std.DynamicBitSetUnmanaged = .{};
var alloc_hint: u32 = 2;

/// Seconds since the epoch, for directory-entry timestamps.
pub var now_fn: *const fn () i64 = struct {
    fn f() i64 {
        return 0;
    }
}.f;

fn rd16(b: []const u8, o: usize) u16 {
    return std.mem.readInt(u16, b[o..][0..2], .little);
}
fn rd32(b: []const u8, o: usize) u32 {
    return std.mem.readInt(u32, b[o..][0..4], .little);
}
fn wr16(b: []u8, o: usize, v: u16) void {
    std.mem.writeInt(u16, b[o..][0..2], v, .little);
}
fn wr32(b: []u8, o: usize, v: u32) void {
    std.mem.writeInt(u32, b[o..][0..4], v, .little);
}

// ---- mount ----------------------------------------------------------------------

pub fn mount(lba: u32) Error!void {
    var bs: [512]u8 align(4) = undefined;
    try ata.read(lba, &bs);
    if (rd16(&bs, 510) != 0xaa55 or rd16(&bs, 11) != 512) return error.BadVolume;
    spc = bs[13];
    const rsvd = rd16(&bs, 14);
    nfats = bs[16];
    fat_sectors = rd32(&bs, 36);
    root_clus = rd32(&bs, 44);
    const total = if (rd16(&bs, 19) != 0) rd16(&bs, 19) else rd32(&bs, 32);
    if (spc == 0 or nfats == 0 or fat_sectors == 0 or rd16(&bs, 22) != 0) return error.BadVolume; // FAT12/16 have fatsz16
    part_lba = lba;
    cbytes = spc * 512;
    fat_lba = lba + rsvd;
    data_lba = fat_lba + nfats * fat_sectors;
    max_clus = @min((total - (rsvd + nfats * fat_sectors)) / spc + 2, fat_sectors * 128);
    fat = try A.alloc(u32, fat_sectors * 128);
    arch.mark("fat32: alloc FAT {d} KB", .{fat_sectors / 2});
    try ata.read(fat_lba, std.mem.sliceAsBytes(fat));
    arch.mark("fat32: FAT read", .{});
    fat_dirty = try std.DynamicBitSetUnmanaged.initEmpty(A, fat_sectors);
    // FSInfo's free count goes stale as we allocate: mark it unknown once.
    const fsinfo = rd16(&bs, 48);
    if (fsinfo != 0 and fsinfo != 0xffff) {
        var fi: [512]u8 align(4) = undefined;
        try ata.read(lba + fsinfo, &fi);
        if (rd32(&fi, 0) == 0x41615252) {
            wr32(&fi, 488, 0xffff_ffff);
            wr32(&fi, 492, 0xffff_ffff);
            try ata.write(lba + fsinfo, &fi);
        }
    }
    arch.mark("fat32: FSInfo write+flush", .{});
    mounted = true;
    var free: u32 = 0;
    var c: u32 = 2;
    while (c < max_clus) : (c += 1) {
        if (fat[c] & EOC == 0) free += 1;
    }
    serial.print("fat32: lba {d}, {d} clusters of {d} B, {d} free ({d} KiB)\n", .{ lba, max_clus - 2, cbytes, free, free * cbytes / 1024 });
}

// ---- clusters and the FAT -----------------------------------------------------------

fn clusterLba(c: u32) u32 {
    return data_lba + (c - 2) * spc;
}
fn next(c: u32) u32 {
    return fat[c] & EOC;
}
fn isEnd(c: u32) bool {
    return c < 2 or c >= 0x0fff_fff8 or c >= max_clus;
}
fn setFat(c: u32, v: u32) void {
    fat[c] = (fat[c] & 0xf000_0000) | (v & EOC);
    fat_dirty.set(c / 128);
}

fn allocCluster() Error!u32 {
    var n: u32 = 0;
    var c = alloc_hint;
    while (n < max_clus) : (n += 1) {
        if (c >= max_clus) c = 2;
        if (fat[c] & EOC == 0) {
            setFat(c, EOC);
            alloc_hint = c + 1;
            return c;
        }
        c += 1;
    }
    return error.NoSpace;
}

fn freeChain(start: u32) void {
    var c = start;
    while (!isEnd(c)) {
        const nx = next(c);
        setFat(c, 0);
        if (c < alloc_hint) alloc_hint = c;
        c = nx;
    }
}

fn flushFat() Error!void {
    var it = fat_dirty.iterator(.{});
    const bytes = std.mem.sliceAsBytes(fat);
    while (it.next()) |s| {
        const sec = bytes[s * 512 ..][0..512];
        for (0..nfats) |f| try ata.write(fat_lba + @as(u32, @intCast(f)) * fat_sectors + @as(u32, @intCast(s)), sec);
    }
    fat_dirty.unsetAll();
}

/// Write `data` into a fresh cluster chain; returns its first cluster (0 if empty).
fn writeChain(data: []const u8) Error!u32 {
    if (data.len == 0) return 0;
    const tmp = try A.alloc(u8, cbytes);
    defer A.free(tmp);
    var first: u32 = 0;
    var prev: u32 = 0;
    var off: usize = 0;
    while (off < data.len) {
        const c = try allocCluster();
        if (prev == 0) first = c else setFat(prev, c);
        prev = c;
        const n = @min(cbytes, data.len - off);
        if (n == cbytes) {
            try ata.write(clusterLba(c), data[off..][0..cbytes]);
        } else {
            @memcpy(tmp[0..n], data[off..][0..n]);
            @memset(tmp[n..], 0);
            try ata.write(clusterLba(c), tmp);
        }
        off += n;
    }
    return first;
}

/// Read a chain, up to `limit` bytes (null = all of it).
fn readChain(start: u32, limit: ?usize, clusters: ?*std.ArrayList(u32)) Error![]u8 {
    var n: usize = 0;
    var c = start;
    while (!isEnd(c)) : (c = next(c)) {
        n += 1;
        if (n > max_clus) return error.BadVolume; // a loop in the FAT
    }
    var len = n * cbytes;
    if (limit) |l| len = @min(len, std.mem.alignForward(usize, l, cbytes));
    const buf = try A.alloc(u8, len);
    errdefer A.free(buf);
    c = start;
    var off: usize = 0;
    while (!isEnd(c) and off < len) {
        // Consecutive clusters go to the drive as one read (persist.init
        // walks hundreds of files: one request per 1 KiB cluster cost
        // 12 s of boot over virtio-blk).
        var run: u32 = 1;
        while (off + run * cbytes < len and next(c + run - 1) == c + run) run += 1;
        try ata.read(clusterLba(c), buf[off..][0 .. run * cbytes]);
        if (clusters) |l| for (0..run) |i| try l.append(A, c + @as(u32, @intCast(i)));
        off += run * cbytes;
        c = next(c + run - 1);
    }
    return buf;
}

// ---- directories ---------------------------------------------------------------------

pub const Entry = struct {
    name_buf: [256]u8 = undefined,
    name_len: usize = 0,
    attr: u8 = 0,
    cluster: u32 = 0,
    size: u32 = 0,
    mtime: i64 = 0,
    first_off: usize = 0, // first LFN slot (or the short entry)
    short_off: usize = 0,

    pub fn name(self: *const Entry) []const u8 {
        return self.name_buf[0..self.name_len];
    }
    pub fn isDir(self: *const Entry) bool {
        return self.attr & ATTR_DIR != 0;
    }
};

const Dir = struct {
    cluster: u32,
    clusters: std.ArrayList(u32) = .empty,
    bytes: []u8 = &.{},

    fn load(cluster: u32) Error!Dir {
        var d: Dir = .{ .cluster = cluster };
        d.bytes = try readChain(cluster, null, &d.clusters);
        return d;
    }
    fn deinit(d: *Dir) void {
        A.free(d.bytes);
        d.clusters.deinit(A);
    }
    fn store(d: *Dir) Error!void {
        for (d.clusters.items, 0..) |c, i| try ata.write(clusterLba(c), d.bytes[i * cbytes ..][0..cbytes]);
    }

    /// Next live entry at or after `off.*` (skips deleted, volume label, "." and "..").
    fn next(d: *const Dir, off: *usize, e: *Entry) bool {
        var lfn: [260]u16 = undefined;
        var lfn_ok = false;
        var lfn_sum: u8 = 0;
        var first: usize = off.*;
        while (off.* + 32 <= d.bytes.len) {
            const o = off.*;
            const b = d.bytes[o..][0..32];
            off.* += 32;
            if (b[0] == 0) return false;
            if (b[0] == 0xe5) {
                lfn_ok = false;
                continue;
            }
            if (b[11] & 0x3f == ATTR_LFN) {
                const ord = b[0] & 0x1f;
                if (b[0] & 0x40 != 0) {
                    lfn_ok = ord >= 1 and ord <= 20;
                    lfn_sum = b[13];
                    first = o;
                    @memset(&lfn, 0xffff);
                }
                if (!lfn_ok or ord == 0 or b[13] != lfn_sum) {
                    lfn_ok = false;
                    continue;
                }
                const base: usize = (@as(usize, ord) - 1) * 13;
                const spots = [_]usize{ 1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30 };
                for (spots, 0..) |s, i| lfn[base + i] = rd16(b, s);
                continue;
            }
            if (b[11] & ATTR_VOLUME != 0) {
                lfn_ok = false;
                continue;
            }
            if (b[0] == '.' and (b[1] == ' ' or (b[1] == '.' and b[2] == ' '))) {
                lfn_ok = false;
                continue;
            }
            e.* = .{
                .attr = b[11],
                .cluster = (@as(u32, rd16(b, 20)) << 16) | rd16(b, 26),
                .size = rd32(b, 28),
                .mtime = fatTimeToEpoch(rd16(b, 24), rd16(b, 22)),
                .first_off = if (lfn_ok) first else o,
                .short_off = o,
            };
            if (lfn_ok and checksum(b[0..11]) == lfn_sum) {
                var n: usize = 0;
                while (n < lfn.len and lfn[n] != 0 and lfn[n] != 0xffff) n += 1;
                e.name_len = std.unicode.utf16LeToUtf8(&e.name_buf, lfn[0..n]) catch 0;
            }
            if (e.name_len == 0) e.name_len = shortToName(b, &e.name_buf);
            return true;
        }
        return false;
    }

    fn find(d: *const Dir, name: []const u8, e: *Entry) bool {
        var off: usize = 0;
        while (d.next(&off, e)) {
            if (std.ascii.eqlIgnoreCase(e.name(), name)) return true;
        }
        return false;
    }

    fn shortTaken(d: *const Dir, short: *const [11]u8) bool {
        var o: usize = 0;
        while (o + 32 <= d.bytes.len) : (o += 32) {
            const b = d.bytes[o..][0..32];
            if (b[0] == 0) break;
            if (b[0] == 0xe5 or b[11] & 0x3f == ATTR_LFN) continue;
            if (std.mem.eql(u8, b[0..11], short)) return true;
        }
        return false;
    }

    /// Find `n` contiguous free slots, growing the directory if needed.
    fn freeRun(d: *Dir, n: usize) Error!usize {
        var run: usize = 0;
        var o: usize = 0;
        while (o + 32 <= d.bytes.len) : (o += 32) {
            const b0 = d.bytes[o];
            if (b0 == 0) {
                // everything after an end marker is free
                const left = (d.bytes.len - o) / 32;
                if (run + left >= n) return o - run * 32;
                break;
            }
            if (b0 == 0xe5) {
                run += 1;
                if (run == n) return o + 32 - run * 32;
            } else run = 0;
        }
        // grow by one cluster (zeroed), linked after the last
        const start = if (o + 32 <= d.bytes.len) o - run * 32 else d.bytes.len - run * 32;
        const c = try allocCluster();
        setFat(d.clusters.items[d.clusters.items.len - 1], c);
        try d.clusters.append(A, c);
        const nb = try A.alloc(u8, d.bytes.len + cbytes);
        @memcpy(nb[0..d.bytes.len], d.bytes);
        @memset(nb[d.bytes.len..], 0);
        A.free(d.bytes);
        d.bytes = nb;
        return start;
    }

    fn add(d: *Dir, name: []const u8, attr: u8, cluster: u32, size: u32) Error!void {
        var u16buf: [256]u16 = undefined;
        const n16 = std.unicode.utf8ToUtf16Le(&u16buf, name) catch return error.BadName;
        if (n16 == 0 or n16 > 255) return error.NameTooLong;
        var short: [11]u8 = undefined;
        try makeShort(d, name, &short);
        const nl = (n16 + 12) / 13;
        const at = try d.freeRun(nl + 1);
        const sum = checksum(&short);
        // LFN slots are stored last piece first.
        for (0..nl) |i| {
            const ord = nl - i; // 1-based piece number
            const b = d.bytes[at + i * 32 ..][0..32];
            @memset(b, 0);
            b[0] = @as(u8, @intCast(ord)) | (if (i == 0) @as(u8, 0x40) else 0);
            b[11] = ATTR_LFN;
            b[13] = sum;
            const spots = [_]usize{ 1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30 };
            for (spots, 0..) |s, k| {
                const idx = (ord - 1) * 13 + k;
                const ch: u16 = if (idx < n16) u16buf[idx] else if (idx == n16) 0 else 0xffff;
                wr16(b, s, ch);
            }
        }
        const b = d.bytes[at + nl * 32 ..][0..32];
        @memset(b, 0);
        @memcpy(b[0..11], &short);
        b[11] = attr;
        wr16(b, 20, @truncate(cluster >> 16));
        wr16(b, 26, @truncate(cluster));
        wr32(b, 28, size);
        stamp(b);
        try d.store();
    }

    fn remove(d: *Dir, e: *const Entry) Error!void {
        var o = e.first_off;
        while (o <= e.short_off) : (o += 32) d.bytes[o] = 0xe5;
        try d.store();
    }
};

fn checksum(short: []const u8) u8 {
    var s: u8 = 0;
    for (short[0..11]) |ch| s = ((s & 1) << 7) +% (s >> 1) +% ch;
    return s;
}

fn shortToName(b: []const u8, out: []u8) usize {
    var n: usize = 0;
    const lower_base = b[12] & 0x08 != 0;
    const lower_ext = b[12] & 0x10 != 0;
    for (b[0..8]) |ch| {
        if (ch == ' ') break;
        out[n] = if (lower_base) std.ascii.toLower(ch) else ch;
        n += 1;
    }
    if (b[8] != ' ') {
        out[n] = '.';
        n += 1;
        for (b[8..11]) |ch| {
            if (ch == ' ') break;
            out[n] = if (lower_ext) std.ascii.toLower(ch) else ch;
            n += 1;
        }
    }
    if (n > 0 and out[0] == 0x05) out[0] = 0xe5;
    return n;
}

fn shortChar(ch: u8) ?u8 {
    if (std.ascii.isAlphanumeric(ch)) return std.ascii.toUpper(ch);
    return switch (ch) {
        '!', '#', '$', '%', '&', '\'', '(', ')', '-', '@', '^', '_', '`', '{', '}', '~' => ch,
        ' ', '.' => null,
        else => '_',
    };
}

/// A unique 8.3 alias: up to 6 chars of the stem + "~N" + up to 3 of the
/// extension (the Windows "numeric tail" basis).
fn makeShort(d: *const Dir, name: []const u8, out: *[11]u8) Error!void {
    const dot = std.mem.lastIndexOfScalar(u8, name, '.');
    const stem = if (dot) |i| (if (i == 0) name else name[0..i]) else name;
    const ext = if (dot) |i| (if (i == 0) "" else name[i + 1 ..]) else "";
    var base: [8]u8 = undefined;
    var bl: usize = 0;
    for (stem) |ch| {
        if (bl == 8) break;
        if (shortChar(ch)) |sc| {
            base[bl] = sc;
            bl += 1;
        }
    }
    if (bl == 0) {
        base[0] = '_';
        bl = 1;
    }
    @memset(out, ' ');
    var el: usize = 0;
    for (ext) |ch| {
        if (el == 3) break;
        if (shortChar(ch)) |sc| {
            out[8 + el] = sc;
            el += 1;
        }
    }
    var n: u32 = 1;
    while (n < 1_000_000) : (n += 1) {
        var tail_buf: [8]u8 = undefined;
        const tail = std.fmt.bufPrint(&tail_buf, "~{d}", .{n}) catch unreachable;
        const keep = @min(bl, 8 - tail.len);
        @memset(out[0..8], ' ');
        @memcpy(out[0..keep], base[0..keep]);
        @memcpy(out[keep .. keep + tail.len], tail);
        if (!d.shortTaken(out)) return;
    }
    return error.NoSpace;
}

// ---- timestamps ------------------------------------------------------------------------

fn stamp(b: []u8) void {
    const s = now_fn();
    const days = @divFloor(s, 86400);
    const sod: u32 = @intCast(@mod(s, 86400));
    // civil from days (Howard Hinnant)
    const z = days + 719468;
    const era = @divFloor(z, 146097);
    const doe = z - era * 146097;
    const yoe = @divFloor(doe - @divFloor(doe, 1460) + @divFloor(doe, 36524) - @divFloor(doe, 146096), 365);
    const doy = doe - (365 * yoe + @divFloor(yoe, 4) - @divFloor(yoe, 100));
    const mp = @divFloor(5 * doy + 2, 153);
    const d: u32 = @intCast(doy - @divFloor(153 * mp + 2, 5) + 1);
    const m: u32 = @intCast(if (mp < 10) mp + 3 else mp - 9);
    const y: i64 = yoe + era * 400 + @as(i64, if (m <= 2) 1 else 0);
    const fy: u32 = @intCast(std.math.clamp(y - 1980, 0, 127));
    const date: u16 = @intCast((fy << 9) | (m << 5) | d);
    const time: u16 = @intCast(((sod / 3600) << 11) | ((sod / 60 % 60) << 5) | (sod % 60 / 2));
    for ([_]usize{ 14, 22 }) |o| wr16(b, o, time);
    for ([_]usize{ 16, 18, 24 }) |o| wr16(b, o, date);
}

fn fatTimeToEpoch(date: u16, time: u16) i64 {
    if (date == 0) return 0;
    const y: i64 = 1980 + @as(i64, date >> 9);
    const m: i64 = (date >> 5) & 15;
    const d: i64 = date & 31;
    const yy = if (m <= 2) y - 1 else y;
    const era = @divFloor(yy, 400);
    const yoe = yy - era * 400;
    const mp = if (m > 2) m - 3 else m + 9;
    const doy = @divFloor(153 * mp + 2, 5) + d - 1;
    const doe = yoe * 365 + @divFloor(yoe, 4) - @divFloor(yoe, 100) + doy;
    const days = era * 146097 + doe - 719468;
    return days * 86400 + @as(i64, time >> 11) * 3600 + @as(i64, (time >> 5) & 63) * 60 + @as(i64, time & 31) * 2;
}

// ---- paths -------------------------------------------------------------------------------

/// The directory cluster for `path` ("/a/b"); `create` makes missing parts.
fn dirCluster(path: []const u8, create: bool) Error!u32 {
    var cur = root_clus;
    var it = std.mem.tokenizeScalar(u8, path, '/');
    while (it.next()) |comp| {
        var d = try Dir.load(cur);
        defer d.deinit();
        var e: Entry = .{};
        if (d.find(comp, &e)) {
            if (!e.isDir()) return error.NotDir;
            cur = e.cluster;
            continue;
        }
        if (!create) return error.NotFound;
        cur = try makeDir(&d, comp);
    }
    return cur;
}

fn makeDir(parent: *Dir, name: []const u8) Error!u32 {
    const c = try allocCluster();
    const buf = try A.alloc(u8, cbytes);
    defer A.free(buf);
    @memset(buf, 0);
    const dots = [_][]const u8{ ".          ", "..         " };
    for (dots, 0..) |dn, i| {
        const b = buf[i * 32 ..][0..32];
        @memcpy(b[0..11], dn);
        b[11] = ATTR_DIR;
        const target = if (i == 0) c else (if (parent.cluster == root_clus) 0 else parent.cluster);
        wr16(b, 20, @truncate(target >> 16));
        wr16(b, 26, @truncate(target));
        stamp(b);
    }
    try ata.write(clusterLba(c), buf);
    try parent.add(name, ATTR_DIR, c, 0);
    return c;
}

fn split(path: []const u8) struct { dir: []const u8, base: []const u8 } {
    const t = std.mem.trimEnd(u8, path, "/");
    const s = std.mem.lastIndexOfScalar(u8, t, '/') orelse return .{ .dir = "", .base = t };
    return .{ .dir = t[0..s], .base = t[s + 1 ..] };
}

pub fn mkdirP(path: []const u8) Error!void {
    if (!mounted) return error.NotMounted;
    _ = try dirCluster(path, true);
    try flushFat();
}

/// Create or replace a file with `data`, making parent directories.
pub fn writeFile(path: []const u8, data: []const u8) Error!void {
    if (!mounted) return error.NotMounted;
    const sp = split(path);
    if (sp.base.len == 0) return error.BadName;
    var d = try Dir.load(try dirCluster(sp.dir, true));
    defer d.deinit();
    var e: Entry = .{};
    if (d.find(sp.base, &e)) {
        if (e.isDir()) return error.IsDir;
        freeChain(e.cluster);
        const c = try writeChain(data);
        const b = d.bytes[e.short_off..][0..32];
        wr16(b, 20, @truncate(c >> 16));
        wr16(b, 26, @truncate(c));
        wr32(b, 28, @intCast(data.len));
        b[11] |= ATTR_ARCHIVE;
        stamp(b);
        try d.store();
    } else {
        const c = try writeChain(data);
        try d.add(sp.base, ATTR_ARCHIVE, c, @intCast(data.len));
    }
    try flushFat();
}

fn freeTree(dir_c: u32) Error!void {
    var d = try Dir.load(dir_c);
    defer d.deinit();
    var off: usize = 0;
    var e: Entry = .{};
    while (d.next(&off, &e)) {
        if (e.isDir()) try freeTree(e.cluster) else freeChain(e.cluster);
    }
    freeChain(dir_c);
}

/// Delete a file, or a directory and everything under it. Missing is fine.
pub fn remove(path: []const u8) Error!void {
    if (!mounted) return error.NotMounted;
    const sp = split(path);
    var d = try Dir.load(dirCluster(sp.dir, false) catch |err| return if (err == error.NotFound) {} else err);
    defer d.deinit();
    var e: Entry = .{};
    if (!d.find(sp.base, &e)) return;
    if (e.isDir()) try freeTree(e.cluster) else freeChain(e.cluster);
    try d.remove(&e);
    try flushFat();
}

/// The whole file at `path`, in a heap buffer the caller owns (A.free).
/// The buffer is the cluster-rounded read; the file is its first `size`
/// bytes. Runs of consecutive clusters (a file mcopy'd onto a fresh volume
/// is one run) go to the drive as one read each, not one per cluster.
pub fn readFile(path: []const u8) Error!struct { buf: []u8, size: usize } {
    if (!mounted) return error.NotMounted;
    const sp = split(path);
    var d = try Dir.load(try dirCluster(sp.dir, false));
    defer d.deinit();
    var e: Entry = .{};
    if (!d.find(sp.base, &e)) return error.NotFound;
    if (e.isDir()) return error.IsDir;
    if (e.size == 0) return .{ .buf = &.{}, .size = 0 };
    const len = std.mem.alignForward(usize, e.size, cbytes);
    const buf = try A.alloc(u8, len);
    errdefer A.free(buf);
    var off: usize = 0;
    var c = e.cluster;
    var guard: u32 = 0;
    while (!isEnd(c) and off < len) {
        var run: u32 = 1;
        while (off + run * cbytes < len and next(c + run - 1) == c + run) run += 1;
        try ata.read(clusterLba(c), buf[off..][0 .. run * cbytes]);
        off += run * cbytes;
        guard += run;
        if (guard > max_clus) return error.BadVolume;
        c = next(c + run - 1);
    }
    if (off < len) return error.BadVolume;
    return .{ .buf = buf, .size = e.size };
}

/// The longest run of consecutive clusters in the file at `path`, as a
/// sector range (vm.zig's swap file: written page by page with no FAT
/// walk, so it wants one stretch of disk).
pub fn longestRun(path: []const u8) Error!struct { lba: u32, sectors: u32 } {
    if (!mounted) return error.NotMounted;
    const sp = split(path);
    var d = try Dir.load(try dirCluster(sp.dir, false));
    defer d.deinit();
    var e: Entry = .{};
    if (!d.find(sp.base, &e)) return error.NotFound;
    if (e.isDir()) return error.IsDir;
    var best_c: u32 = 0;
    var best_n: u32 = 0;
    var c = e.cluster;
    var guard: u32 = 0;
    while (!isEnd(c)) {
        var run: u32 = 1;
        while (next(c + run - 1) == c + run) run += 1;
        if (run > best_n) {
            best_n = run;
            best_c = c;
        }
        guard += run;
        if (guard > max_clus) return error.BadVolume;
        c = next(c + run - 1);
    }
    if (best_n == 0) return error.NotFound;
    return .{ .lba = clusterLba(best_c), .sectors = best_n * spc };
}

/// Visit every file and directory under `path`, depth first. `visit` gets
/// the path relative to the volume root, the entry, and the file bytes
/// (null for a directory; freed after the call).
pub fn walk(path: []const u8, ctx: anytype, comptime visit: fn (@TypeOf(ctx), []const u8, *const Entry, ?[]const u8) void) Error!void {
    if (!mounted) return error.NotMounted;
    const c = dirCluster(path, false) catch |err| return if (err == error.NotFound) {} else err;
    try walkDir(c, path, ctx, visit, 0);
}

fn walkDir(c: u32, path: []const u8, ctx: anytype, comptime visit: anytype, depth: u32) Error!void {
    if (depth > 32) return;
    var d = try Dir.load(c);
    defer d.deinit();
    var off: usize = 0;
    var e: Entry = .{};
    while (d.next(&off, &e)) {
        var pb: [1024]u8 = undefined;
        const p = std.fmt.bufPrint(&pb, "{s}/{s}", .{ path, e.name() }) catch continue;
        if (e.isDir()) {
            visit(ctx, p, &e, null);
            try walkDir(e.cluster, p, ctx, visit, depth + 1);
        } else {
            const bytes = try readChain(e.cluster, e.size, null);
            defer A.free(bytes);
            visit(ctx, p, &e, bytes[0..@min(bytes.len, e.size)]);
        }
    }
}
