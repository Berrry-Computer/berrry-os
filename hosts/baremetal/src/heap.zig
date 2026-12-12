//! The kernel heap: malloc/free/realloc for the C engine and QuickJS, and a
//! std.mem.Allocator for the Zig side. Single threaded, never returned.
//!
//! Two instances of the same allocator. `main` takes every ordinary
//! allocation; `pinned` takes what must stay resident at a fixed physical
//! address: fiber stacks (a page fault runs on them), DMA buffers, audio
//! rings an IRQ handler reads. Without demand paging (vm.zig) both are
//! one region (the biggest usable RAM range from the memory map), so
//! `allocPinned` is `alloc`. With it, `main` is vm.zig's virtual window
//! (demand-paged, swapped out under memory pressure) and `pinned` a slice
//! of identity-mapped RAM. free/realloc/usable route by address.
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
const FreeNode = struct { next: ?*FreeNode };
const LargeNode = struct { next: ?*LargeNode, size: usize };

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

inline fn hdrPtr(p: [*]u8) *u32 {
    return @ptrCast(@alignCast(p - HDR));
}

const Heap = struct {
    name: []const u8,
    base: usize = 0,
    bump: usize = 0,
    limit: usize = 0,
    bytes_live: usize = 0,
    peak: usize = 0,
    free_lists: [classes.len]?*FreeNode = @splat(null),
    large_free: ?*LargeNode = null,

    fn setup(h: *Heap, start: usize, end: usize) void {
        h.base = std.mem.alignForward(usize, start, 16);
        h.bump = h.base;
        h.limit = end;
    }

    fn contains(h: *const Heap, p: usize) bool {
        return p >= h.base and p < h.limit;
    }

    fn bumpAlloc(h: *Heap, total: usize) ?usize {
        const p = std.mem.alignForward(usize, h.bump, ALIGN);
        if (p + total > h.limit) return null;
        h.bump = p + total;
        return p;
    }

    fn alloc(h: *Heap, n0: usize) ?[*]u8 {
        const n = if (n0 == 0) 1 else n0;
        if (classFor(n)) |ci| {
            const blk: usize = if (h.free_lists[ci]) |node| blk: {
                h.free_lists[ci] = node.next;
                break :blk @intFromPtr(node) - HDR;
            } else h.bumpAlloc(classes[ci] + HDR) orelse return h.oom(n);
            const hp: *u32 = @ptrFromInt(blk);
            hp.* = MAGIC | @as(u32, @intCast(ci));
            @as(*u32, @ptrFromInt(blk + 4)).* = 0;
            h.bytes_live += classes[ci];
            if (h.bytes_live > h.peak) h.peak = h.bytes_live;
            return @ptrFromInt(blk + HDR);
        }
        // large
        const need = std.mem.alignForward(usize, n + HDR, 4096);
        var prev: ?*LargeNode = null;
        var cur = h.large_free;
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
                    if (prev) |p| p.next = tail else h.large_free = tail;
                    break addr;
                }
                if (prev) |p| p.next = node.next else h.large_free = node.next;
                break addr;
            }
        } else h.bumpAlloc(need) orelse return h.oom(n);
        // the size of a recycled block that was not split stays its full size
        var size = need;
        if (cur) |node| {
            if (node.size - need < 65536) size = node.size;
        }
        @as(*u32, @ptrFromInt(blk)).* = LARGE_FLAG | @as(u32, @intCast(size >> 12));
        @as(*u32, @ptrFromInt(blk + 4)).* = 0;
        h.bytes_live += size;
        if (h.bytes_live > h.peak) h.peak = h.bytes_live;
        return @ptrFromInt(blk + HDR);
    }

    fn oom(h: *Heap, n: usize) ?[*]u8 {
        serial.print("heap: {s}: out of memory ({d} bytes requested, {d} live)\n", .{ h.name, n, h.bytes_live });
        return null;
    }

    fn free(h: *Heap, p: [*]u8) void {
        const hd = hdrPtr(p).*;
        if (hd & LARGE_FLAG != 0) {
            const size = @as(usize, hd & ~LARGE_FLAG) << 12;
            const node: *LargeNode = @ptrFromInt(@intFromPtr(p) - HDR);
            node.* = .{ .next = h.large_free, .size = size };
            h.large_free = node;
            h.bytes_live -= size;
            // The demand-paged window: give the block's whole pages (all but
            // the one holding the node) back to vm.zig's frame pool and swap.
            if (h == &main_heap and split) vm_discard(@intFromPtr(node) + @sizeOf(LargeNode), size - @sizeOf(LargeNode));
            return;
        }
        if (hd & 0xffff_0000 != MAGIC) {
            serial.print("heap: free of a bad pointer {x} (header {x})\n", .{ @intFromPtr(p), hd });
            @panic("heap corruption");
        }
        const ci = hd & 0xffff;
        const node: *FreeNode = @ptrCast(@alignCast(p));
        node.next = h.free_lists[ci];
        h.free_lists[ci] = node;
        h.bytes_live -= classes[ci];
    }
};

var main_heap: Heap = .{ .name = "main" };
const vm_discard = @import("vm.zig").discard;
var pinned_heap: Heap = .{ .name = "pinned" };
/// True when `pinned` is its own region (vm.zig demand-pages `main`).
pub var split = false;

/// One region for everything (no demand paging).
pub fn init(start: usize, end: usize) void {
    main_heap.setup(start, end);
    split = false;
}

/// vm.zig: `main` in the virtual window, `pinned` in resident RAM.
pub fn initSplit(main_start: usize, main_end: usize, pinned_start: usize, pinned_end: usize) void {
    main_heap.setup(main_start, main_end);
    pinned_heap.setup(pinned_start, pinned_end);
    split = true;
}

inline fn owner(p: [*]u8) *Heap {
    return if (split and pinned_heap.contains(@intFromPtr(p))) &pinned_heap else &main_heap;
}

pub fn alloc(n: usize) ?[*]u8 {
    return main_heap.alloc(n);
}

/// Memory that never moves or pages out (fiber stacks, DMA, IRQ data).
pub fn allocPinned(n: usize) ?[*]u8 {
    return if (split) pinned_heap.alloc(n) else main_heap.alloc(n);
}

pub fn usable(p: [*]u8) usize {
    const h = hdrPtr(p).*;
    if (h & LARGE_FLAG != 0) return (@as(usize, h & ~LARGE_FLAG) << 12) - HDR;
    return classes[h & 0xffff];
}

pub fn free(p: [*]u8) void {
    owner(p).free(p);
}

pub fn realloc(p: ?[*]u8, n: usize) ?[*]u8 {
    const old = p orelse return alloc(n);
    const cap = usable(old);
    if (n <= cap and (n >= cap / 2 or cap <= 64)) return old;
    const q = owner(old).alloc(n) orelse return null;
    @memcpy(q[0..@min(n, cap)], old[0..@min(n, cap)]);
    free(old);
    return q;
}

pub fn stats() struct { live: usize, peak: usize, used: usize, total: usize, pinned_live: usize, pinned_total: usize } {
    const pl = if (split) pinned_heap.bytes_live else 0;
    return .{
        .live = main_heap.bytes_live + pl,
        .peak = main_heap.peak + (if (split) pinned_heap.peak else 0),
        .used = main_heap.bump - main_heap.base,
        .total = main_heap.limit - main_heap.base,
        .pinned_live = pl,
        .pinned_total = if (split) pinned_heap.limit - pinned_heap.base else 0,
    };
}

/// Where `main` ends (vm.zig puts a guard page after it).
pub fn mainLimit() usize {
    return main_heap.limit;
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
