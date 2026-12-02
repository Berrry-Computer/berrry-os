//! ramfs: the boot module is a ustar archive of /vibe (widget tree, fonts);
//! its files are served in place, read-only. Anything written (env.state,
//! env.fs.write, mkdir) lives in heap memory; `hook` reports each change so
//! persist.zig can write /vibe/state and /vibe/data through to the disk.
//! One tree of nodes keyed by absolute, normalized path.
const std = @import("std");
const heap = @import("heap.zig");
const serial = @import("serial.zig");

const A = heap.allocator;

pub const Node = struct {
    name: []const u8, // last path component (slice of path)
    path: []const u8, // absolute, normalized
    dir: bool,
    data: []const u8 = &.{}, // archive bytes, or `buf` contents
    buf: ?[]u8 = null, // owned when written
    len: usize = 0,
    mtime: i64 = 0,
    parent: ?*Node = null,
    children: std.ArrayList(*Node) = .empty,

    pub fn bytes(self: *const Node) []const u8 {
        if (self.buf) |b| return b[0..self.len];
        return self.data;
    }
};

/// A change to the tree, for write-through.
pub const Event = union(enum) {
    /// File created, written or truncated (its path may change by rename
    /// before anyone looks: read `node.path` at flush time).
    dirty: *Node,
    /// A path stopped existing (unlink, or the old name of a rename).
    removed: []const u8,
    mkdir: *Node,
};
pub var hook: ?*const fn (Event) void = null;
fn emit(e: Event) void {
    if (hook) |h| h(e);
}

var map: std.StringHashMapUnmanaged(*Node) = .{};
pub var root: *Node = undefined;
pub var boot_epoch: i64 = 0;

pub fn init(epoch: i64) void {
    boot_epoch = epoch;
    root = newNode("/", true) catch @panic("vfs");
}

fn newNode(path: []const u8, dir: bool) !*Node {
    const n = try A.create(Node);
    const p = try A.dupe(u8, path);
    const slash = std.mem.lastIndexOfScalar(u8, p, '/') orelse 0;
    n.* = .{ .name = if (p.len == 1) p else p[slash + 1 ..], .path = p, .dir = dir, .mtime = boot_epoch };
    try map.put(A, p, n);
    return n;
}

/// Normalize `path` (relative to "/") into buf: no "." / ".." / "//".
pub fn normalize(path: []const u8, buf: []u8) ?[]const u8 {
    var parts: [64][]const u8 = undefined;
    var np: usize = 0;
    var it = std.mem.tokenizeScalar(u8, path, '/');
    while (it.next()) |seg| {
        if (std.mem.eql(u8, seg, ".")) continue;
        if (std.mem.eql(u8, seg, "..")) {
            if (np > 0) np -= 1;
            continue;
        }
        if (np == parts.len) return null;
        parts[np] = seg;
        np += 1;
    }
    var w: usize = 0;
    if (np == 0) {
        buf[0] = '/';
        return buf[0..1];
    }
    for (parts[0..np]) |seg| {
        if (w + 1 + seg.len > buf.len) return null;
        buf[w] = '/';
        @memcpy(buf[w + 1 .. w + 1 + seg.len], seg);
        w += 1 + seg.len;
    }
    return buf[0..w];
}

pub fn lookup(path: []const u8) ?*Node {
    var buf: [1024]u8 = undefined;
    const p = normalize(path, &buf) orelse return null;
    return map.get(p);
}

/// Make the directory chain for `path` (normalized) and return its node.
fn ensureDir(path: []const u8) !*Node {
    if (map.get(path)) |n| return if (n.dir) n else error.NotDir;
    const slash = std.mem.lastIndexOfScalar(u8, path, '/') orelse 0;
    const parent = try ensureDir(if (slash == 0) "/" else path[0..slash]);
    const n = try newNode(path, true);
    n.parent = parent;
    try parent.children.append(A, n);
    return n;
}

pub fn mkdirP(path: []const u8) !*Node {
    var buf: [1024]u8 = undefined;
    const p = normalize(path, &buf) orelse return error.NameTooLong;
    const existed = map.get(p) != null;
    const n = try ensureDir(p);
    if (!existed) emit(.{ .mkdir = n });
    return n;
}

/// Create (or truncate) a writable file.
pub fn create(path: []const u8) !*Node {
    var buf: [1024]u8 = undefined;
    const p = normalize(path, &buf) orelse return error.NameTooLong;
    if (map.get(p)) |n| {
        if (n.dir) return error.IsDir;
        n.len = 0;
        n.mtime = now();
        if (n.buf == null) n.data = &.{};
        emit(.{ .dirty = n });
        return n;
    }
    const slash = std.mem.lastIndexOfScalar(u8, p, '/') orelse 0;
    const parent = map.get(if (slash == 0) "/" else p[0..slash]) orelse return error.NoParent;
    if (!parent.dir) return error.NotDir;
    const n = try newNode(p, false);
    n.parent = parent;
    n.mtime = now();
    try parent.children.append(A, n);
    emit(.{ .dirty = n });
    return n;
}

/// Make a node's bytes writable (copy an archive file into the heap).
pub fn writable(n: *Node, min_cap: usize) !void {
    if (n.buf) |b| {
        if (b.len >= min_cap) return;
        const nb = try A.alloc(u8, @max(min_cap, b.len * 2));
        @memcpy(nb[0..n.len], b[0..n.len]);
        A.free(b);
        n.buf = nb;
        return;
    }
    const nb = try A.alloc(u8, @max(min_cap, n.data.len, 64));
    @memcpy(nb[0..n.data.len], n.data);
    n.len = n.data.len;
    n.buf = nb;
}

pub fn writeAt(n: *Node, off: usize, src: []const u8) !void {
    try writable(n, off + src.len);
    const b = n.buf.?;
    if (off > n.len) @memset(b[n.len..off], 0);
    @memcpy(b[off .. off + src.len], src);
    if (off + src.len > n.len) n.len = off + src.len;
    n.mtime = now();
    emit(.{ .dirty = n });
}

pub fn truncate(n: *Node, len: usize) !void {
    try writable(n, len);
    if (len > n.len) @memset(n.buf.?[n.len..len], 0);
    n.len = len;
    emit(.{ .dirty = n });
}

fn detach(n: *Node) void {
    if (n.parent) |p| {
        for (p.children.items, 0..) |c, i| {
            if (c == n) {
                _ = p.children.orderedRemove(i);
                break;
            }
        }
    }
    _ = map.remove(n.path);
}

pub fn unlink(path: []const u8) bool {
    const n = lookup(path) orelse return false;
    if (n == root or (n.dir and n.children.items.len > 0)) return false;
    emit(.{ .removed = n.path });
    detach(n);
    return true;
}

pub fn rename(from: []const u8, to: []const u8) !void {
    const n = lookup(from) orelse return error.NotFound;
    if (n.dir) return error.IsDir; // the engine only renames files (atomic writes)
    var buf: [1024]u8 = undefined;
    const p = normalize(to, &buf) orelse return error.NameTooLong;
    if (map.get(p)) |old| {
        if (old.dir) return error.IsDir;
        detach(old);
    }
    const slash = std.mem.lastIndexOfScalar(u8, p, '/') orelse 0;
    const parent = map.get(if (slash == 0) "/" else p[0..slash]) orelse return error.NoParent;
    emit(.{ .removed = n.path });
    detach(n);
    const np = try A.dupe(u8, p);
    n.path = np;
    n.name = np[(std.mem.lastIndexOfScalar(u8, np, '/') orelse 0) + 1 ..];
    n.parent = parent;
    n.mtime = now();
    try map.put(A, np, n);
    try parent.children.append(A, n);
    emit(.{ .dirty = n });
}

pub var now_fn: *const fn () i64 = struct {
    fn f() i64 {
        return 0;
    }
}.f;
fn now() i64 {
    return now_fn();
}

// ---- ustar ------------------------------------------------------------------

fn octal(field: []const u8) usize {
    var v: usize = 0;
    for (field) |c| {
        if (c < '0' or c > '7') {
            if (c == 0 or c == ' ') {
                if (v != 0) break else continue;
            }
            break;
        }
        v = v * 8 + (c - '0');
    }
    return v;
}

/// Mount a ustar archive at "/". Returns the file count.
pub fn mountTar(img: []const u8) usize {
    var off: usize = 0;
    var files: usize = 0;
    var long_name: ?[]const u8 = null;
    while (off + 512 <= img.len) {
        const h = img[off .. off + 512];
        if (h[0] == 0) break;
        const size = octal(h[124..136]);
        const typ = h[156];
        const body = img[off + 512 .. @min(img.len, off + 512 + size)];
        off += 512 + std.mem.alignForward(usize, size, 512);
        if (typ == 'x' or typ == 'L') {
            // pax extended header / GNU long name: take the path
            if (typ == 'L') {
                long_name = std.mem.sliceTo(body, 0);
            } else {
                var it = std.mem.splitScalar(u8, body, '\n');
                while (it.next()) |rec| {
                    const sp = std.mem.indexOfScalar(u8, rec, ' ') orelse continue;
                    const kv = rec[sp + 1 ..];
                    if (std.mem.startsWith(u8, kv, "path=")) long_name = kv[5..];
                }
            }
            continue;
        }
        if (typ == 'g') continue;
        var name_buf: [512]u8 = undefined;
        const name = if (long_name) |ln| ln else blk: {
            const n = std.mem.sliceTo(h[0..100], 0);
            const prefix = std.mem.sliceTo(h[345..500], 0);
            if (prefix.len > 0) {
                @memcpy(name_buf[0..prefix.len], prefix);
                name_buf[prefix.len] = '/';
                @memcpy(name_buf[prefix.len + 1 .. prefix.len + 1 + n.len], n);
                break :blk name_buf[0 .. prefix.len + 1 + n.len];
            }
            break :blk n;
        };
        long_name = null;
        var pb: [1024]u8 = undefined;
        const p = normalize(name, &pb) orelse continue;
        const mtime: i64 = @intCast(octal(h[136..148]));
        if (typ == '5') {
            const d = ensureDir(p) catch continue;
            d.mtime = mtime;
        } else if (typ == '0' or typ == 0) {
            const slash = std.mem.lastIndexOfScalar(u8, p, '/') orelse 0;
            const parent = ensureDir(if (slash == 0) "/" else p[0..slash]) catch continue;
            if (map.get(p) != null) continue;
            const n = newNode(p, false) catch continue;
            n.data = body;
            n.len = body.len;
            n.mtime = mtime;
            n.parent = parent;
            parent.children.append(A, n) catch {};
            files += 1;
        }
    }
    return files;
}
