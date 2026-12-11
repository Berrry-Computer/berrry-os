//! Write-through of /vibe/state and /vibe/data to the FAT32 data partition
//! (MBR partition 2 of the boot disk), so env.state, env.fs writes and
//! everything else the engine saves there survive a reboot.
//!
//! Boot: the partition's /state and /data trees are copied into the ramfs
//! (the ramfs stays the only thing the engine reads). After that, vfs.hook
//! records changes; flush() (from the main loop, at most once a second)
//! deletes what was removed and rewrites each dirty file whole. A file
//! written as tmp + rename (the engine's atomic save) costs one write of
//! the final name: the tmp is gone before the flush sees it.
const std = @import("std");
const ata = @import("ata.zig");
const fat32 = @import("fat32.zig");
const vfs = @import("vfs.zig");
const heap = @import("heap.zig");
const serial = @import("serial.zig");
const arch = @import("arch.zig");

const A = heap.allocator;
const PREFIX = "/vibe";
const TREES = [_][]const u8{ "/state", "/data" };

pub var enabled = false;
var dirty: std.AutoArrayHashMapUnmanaged(*vfs.Node, void) = .{};
var removed: std.ArrayList([]u8) = .empty;
var mkdirs: std.AutoArrayHashMapUnmanaged(*vfs.Node, void) = .{};
var last_flush: u64 = 0;
pub var writes: u32 = 0;
/// Content hash of what each path last held on disk: the engine re-saves
/// unchanged state files (8 of them a second on the launcher), and those
/// are skipped instead of rewriting the disk.
var on_disk: std.StringHashMapUnmanaged(u64) = .{};

fn remember(path: []const u8, bytes: []const u8) bool {
    const h = std.hash.Wyhash.hash(0, bytes);
    const gop = on_disk.getOrPut(A, path) catch return true;
    if (gop.found_existing) {
        if (gop.value_ptr.* == h) return false;
    } else {
        gop.key_ptr.* = A.dupe(u8, path) catch {
            on_disk.removeByPtr(gop.key_ptr);
            return true;
        };
    }
    gop.value_ptr.* = h;
    return true;
}

fn forget(path: []const u8) void {
    if (on_disk.fetchRemove(path)) |kv| A.free(kv.key);
}

/// "/vibe/state/x.json" -> "/state/x.json" when under a persisted tree.
fn diskPath(p: []const u8) ?[]const u8 {
    if (!std.mem.startsWith(u8, p, PREFIX)) return null;
    const rest = p[PREFIX.len..];
    for (TREES) |t| {
        if (std.mem.eql(u8, rest, t)) return rest;
        if (std.mem.startsWith(u8, rest, t) and rest.len > t.len and rest[t.len] == '/') return rest;
    }
    return null;
}

fn onChange(e: vfs.Event) void {
    switch (e) {
        .dirty => |n| dirty.put(A, n, {}) catch {},
        .mkdir => |n| if (diskPath(n.path) != null) mkdirs.put(A, n, {}) catch {},
        .removed => |p| if (diskPath(p) != null) {
            const copy = A.dupe(u8, p) catch return;
            removed.append(A, copy) catch A.free(copy);
        },
    }
}

/// The second MBR partition, if it is FAT32 (type 0x0b/0x0c).
fn dataPartition() ?u32 {
    var mbr: [512]u8 align(4) = undefined;
    ata.read(0, &mbr) catch return null;
    if (mbr[510] != 0x55 or mbr[511] != 0xaa) return null;
    const e = mbr[446 + 16 ..][0..16];
    if (e[4] != 0x0b and e[4] != 0x0c) return null;
    return std.mem.readInt(u32, e[8..12], .little);
}

fn load(_: void, path: []const u8, e: *const fat32.Entry, bytes: ?[]const u8) void {
    var pb: [1100]u8 = undefined;
    const vp = std.fmt.bufPrint(&pb, PREFIX ++ "{s}", .{path}) catch return;
    if (bytes) |b| {
        const n = vfs.create(vp) catch return;
        vfs.writeAt(n, 0, b) catch return;
        n.mtime = e.mtime;
        _ = remember(path, b);
        loaded += 1;
    } else {
        _ = vfs.mkdirP(vp) catch return;
        _ = remember(path, "");
    }
}
var loaded: u32 = 0;

pub fn init() void {
    // Without port I/O the disk is the board's (virtio-blk on QEMU virt),
    // registered as ata.backend before the main board.init.
    if (comptime !arch.has_port_io) {
        if (@hasDecl(arch.impl.board, "initStorage")) arch.impl.board.initStorage();
    }
    ata.init();
    arch.mark("ata.init", .{});
    if (!ata.present) {
        serial.print("persist: no ATA disk, state is RAM-only\n", .{});
        return;
    }
    const lba = dataPartition() orelse {
        serial.print("persist: no FAT32 partition 2, state is RAM-only\n", .{});
        return;
    };
    fat32.mount(lba) catch |err| {
        serial.print("persist: mount failed: {s}\n", .{@errorName(err)});
        return;
    };
    @import("vm.zig").attachSwap();
    const t0 = arch.millis();
    for (TREES) |t| fat32.walk(t, {}, load) catch |err| serial.print("persist: load {s}: {s}\n", .{ t, @errorName(err) });
    serial.print("persist: loaded {d} files in {d} ms\n", .{ loaded, arch.millis() - t0 });
    vfs.hook = onChange;
    enabled = true;
}

pub fn pending() bool {
    return dirty.count() > 0 or removed.items.len > 0 or mkdirs.count() > 0;
}

/// Write pending changes, at most once per `min_ms` (0 = now).
pub fn flush(min_ms: u64) void {
    if (!enabled or !pending()) return;
    const now = arch.millis();
    if (min_ms != 0 and now - last_flush < min_ms) return;
    last_flush = now;
    const t0 = now;
    var n: u32 = 0;
    for (removed.items) |p| {
        // Still gone? (A path removed and then created again is just dirty.)
        const dp = diskPath(p).?;
        // Gone, and ever on disk? (The engine's atomic-save tmp files never are.)
        if (vfs.lookup(p) == null and on_disk.contains(dp)) {
            fat32.remove(dp) catch |err| serial.print("persist: rm {s}: {s}\n", .{ p, @errorName(err) });
            forget(dp);
            n += 1;
        }
        A.free(p);
    }
    removed.clearRetainingCapacity();
    for (mkdirs.keys()) |d| {
        if (vfs.lookup(d.path) != d) continue;
        const dp = diskPath(d.path) orelse continue;
        fat32.mkdirP(dp) catch |err| serial.print("persist: mkdir {s}: {s}\n", .{ dp, @errorName(err) });
        _ = remember(dp, "");
    }
    mkdirs.clearRetainingCapacity();
    for (dirty.keys()) |f| {
        if (vfs.lookup(f.path) != f) continue; // unlinked since
        const dp = diskPath(f.path) orelse continue;
        if (!remember(dp, f.bytes())) continue;
        fat32.writeFile(dp, f.bytes()) catch |err| serial.print("persist: write {s}: {s}\n", .{ dp, @errorName(err) });
        n += 1;
    }
    dirty.clearRetainingCapacity();
    writes += n;
    if (n > 0) serial.print("persist: flushed {d} in {d} ms\n", .{ n, arch.millis() - t0 });
}
