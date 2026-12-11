//! The kernel heap: malloc/free/realloc for the C engine and QuickJS, and a
//! std.mem.Allocator for the Zig side. One region (the biggest usable RAM
//! range from the memory map), single threaded, never returned.
//!
//! Small blocks (<= 64 KiB) come from segregated size classes (about 1.25x
//! apart) with a free list each, carved from a bump pointer. Larger blocks
//! are page-rounded and recycled through a first-fit list that splits but
//! does not coalesce. Every block has an 8-byte header holding its class
//! (or its size, for large blocks), so free() and malloc_usable_size() need
//! no lookup. QuickJS allocates many small objects and frees them in
//! bursts, which is what the class lists are good at.
const std = @import("std");
const serial = @import("serial.zig");

// 8 on i386; 16 on the 64-bit kernels (max_align_t: SSE/NEON spills of
// heap structs, aarch64 128-bit long double).
const ALIGN = if (@sizeOf(usize) == 8) 16 else 8;
const HDR = ALIGN;
const LARGE_FLAG: u32 = 0x8000_0000;
const MAGIC: u32 = 0x3bee_0000; // bit 31 clear: that is LARGE_FLAG

var bump: usize = 0;
var limit: usize = 0;
var base: usize = 0;

pub var bytes_live: usize = 0;
pub var peak: usize = 0;

const classes = blk: {
    var list: [64]u32 = undefined;
    var n = 0;
    var s: u32 = 16;
    while (s <= 65536) {
        list[n] = s;
        n += 1;
        var next = s + s / 4;
        next = (next + 7) & ~@as(u32, 7);
        s = next;
    }
    break :blk list[0..n].*;
};
var free_lists: [classes.len]?*FreeNode = @splat(null);
const FreeNode = struct { next: ?*FreeNode };

const LargeNode = struct { next: ?*LargeNode, size: usize };
var large_free: ?*LargeNode = null;

pub fn init(start: usize, end: usize) void {
    base = std.mem.alignForward(usize, start, 16);
    bump = base;
    limit = end;
}

fn classFor(n: usize) ?usize {
    if (n > classes[classes.len - 1]) return null;
    // binary search for the first class >= n
    var lo: usize = 0;
    var hi: usize = classes.len;
    while (lo < hi) {
        const mid = (lo + hi) / 2;
        if (classes[mid] < n) lo = mid + 1 else hi = mid;
    }
    return lo;
}

fn bumpAlloc(total: usize) ?usize {
    const p = std.mem.alignForward(usize, bump, ALIGN);
    if (p + total > limit) return null;
    bump = p + total;
    return p;
}

inline fn hdrPtr(p: [*]u8) *u32 {
    return @ptrCast(@alignCast(p - HDR));
}

pub fn alloc(n0: usize) ?[*]u8 {
    const n = if (n0 == 0) 1 else n0;
    if (classFor(n)) |ci| {
        const blk: usize = if (free_lists[ci]) |node| blk: {
            free_lists[ci] = node.next;
            break :blk @intFromPtr(node) - HDR;
        } else bumpAlloc(classes[ci] + HDR) orelse return oom(n);
        const hp: *u32 = @ptrFromInt(blk);
        hp.* = MAGIC | @as(u32, @intCast(ci));
        @as(*u32, @ptrFromInt(blk + 4)).* = 0;
        bytes_live += classes[ci];
        if (bytes_live > peak) peak = bytes_live;
        return @ptrFromInt(blk + HDR);
    }
    // large
    const need = std.mem.alignForward(usize, n + HDR, 4096);
    var prev: ?*LargeNode = null;
    var cur = large_free;
    const blk: usize = while (cur) |node| : ({
        prev = node;
        cur = node.next;
    }) {
        if (node.size >= need) {
            const addr = @intFromPtr(node);
            const rest = node.size - need;
            if (rest >= 65536) {
                const tail: *LargeNode = @ptrFromInt(addr + need);
                tail.* = .{ .next = node.next, .size = rest };
                if (prev) |p| p.next = tail else large_free = tail;
                break addr;
            }
            if (prev) |p| p.next = node.next else large_free = node.next;
            break addr;
        }
    } else bumpAlloc(need) orelse return oom(n);
    // the size of a recycled block that was not split stays its full size
    var size = need;
    if (cur) |node| {
        if (node.size - need < 65536) size = node.size;
    }
    @as(*u32, @ptrFromInt(blk)).* = LARGE_FLAG | @as(u32, @intCast(size >> 12));
    @as(*u32, @ptrFromInt(blk + 4)).* = 0;
    bytes_live += size;
    if (bytes_live > peak) peak = bytes_live;
    return @ptrFromInt(blk + HDR);
}

fn oom(n: usize) ?[*]u8 {
    serial.print("heap: out of memory ({d} bytes requested, {d} live)\n", .{ n, bytes_live });
    return null;
}

pub fn usable(p: [*]u8) usize {
    const h = hdrPtr(p).*;
    if (h & LARGE_FLAG != 0) return (@as(usize, h & ~LARGE_FLAG) << 12) - HDR;
    return classes[h & 0xffff];
}

pub fn free(p: [*]u8) void {
    const h = hdrPtr(p).*;
    if (h & LARGE_FLAG != 0) {
        const size = @as(usize, h & ~LARGE_FLAG) << 12;
        const node: *LargeNode = @ptrFromInt(@intFromPtr(p) - HDR);
        node.* = .{ .next = large_free, .size = size };
        large_free = node;
        bytes_live -= size;
        return;
    }
    if (h & 0xffff_0000 != MAGIC) {
        serial.print("heap: free of a bad pointer {x} (header {x})\n", .{ @intFromPtr(p), h });
        @panic("heap corruption");
    }
    const ci = h & 0xffff;
    const node: *FreeNode = @ptrCast(@alignCast(p));
    node.next = free_lists[ci];
    free_lists[ci] = node;
    bytes_live -= classes[ci];
}

pub fn realloc(p: ?[*]u8, n: usize) ?[*]u8 {
    const old = p orelse return alloc(n);
    const cap = usable(old);
    if (n <= cap and (n >= cap / 2 or cap <= 64)) return old;
    const q = alloc(n) orelse return null;
    @memcpy(q[0..@min(n, cap)], old[0..@min(n, cap)]);
    free(old);
    return q;
}

pub fn stats() struct { live: usize, peak: usize, used: usize, total: usize } {
    return .{ .live = bytes_live, .peak = peak, .used = bump - base, .total = limit - base };
}

// ---- std.mem.Allocator over the same heap ----------------------------------

fn zAlloc(_: *anyopaque, len: usize, alignment: std.mem.Alignment, _: usize) ?[*]u8 {
    if (alignment.toByteUnits() > ALIGN) return null;
    return alloc(len);
}
fn zResize(_: *anyopaque, buf: []u8, _: std.mem.Alignment, new_len: usize, _: usize) bool {
    return new_len <= usable(buf.ptr);
}
fn zFree(_: *anyopaque, buf: []u8, _: std.mem.Alignment, _: usize) void {
    free(buf.ptr);
}
pub const allocator = std.mem.Allocator{
    .ptr = undefined,
    .vtable = &.{ .alloc = zAlloc, .resize = zResize, .remap = std.mem.Allocator.noRemap, .free = zFree },
};
