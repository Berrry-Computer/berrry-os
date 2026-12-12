//! Virtual memory: guard pages, and a demand-paged heap that swaps to disk.
//!
//! Paging on (x86: arch/x86/paging.zig; other arches keep paging as their
//! arch layer set it and get none of this: `ok` stays false):
//!
//! - Guard pages: page 0 (null pointers), one unmapped 4 KiB page below the boot stack, below
//!   every fiber stack (fiber.zig) and after each heap region. A fault on
//!   one is reported with the address, the code address and the fiber
//!   (a stack overflow faults again pushing the exception frame: the
//!   double-fault handler runs on its own stack and reports the same).
//!
//! - Swap ("window mode", RAM < 1536 MiB or /vibe/disk.conf `swap=on`; off
//!   with `swap=off`): heap.zig's `main` heap is a virtual window bigger
//!   than RAM. A page is mapped on first touch (zero-filled) from the frame
//!   pool; when the pool is empty a clock (second chance on the accessed
//!   bit) picks a victim, writes it to the swap file if it is dirty or was
//!   never written, and leaves its slot number in the not-present entry.
//!   A fault on such an entry reads the page back. Swap I/O is DMA straight
//!   to the frame (ata.readPhys/writePhys, AHCI or IDE bus master), so it
//!   needs no memory that could itself be paged.
//!
//!   A swap slot belongs to its page until the page is freed: a page read
//!   back keeps its slot as a clean copy (evicted again unchanged, it is
//!   only dropped; changed, it is rewritten in place). When heap.zig frees
//!   a large block of the window, `discard` gives its whole pages back:
//!   resident ones return their frame to the pool, swapped ones their slot,
//!   and the next touch zero-fills. So the swap file holds at most the live
//!   heap that does not fit in RAM, not every page the heap ever touched
//!   (a bitmap of slots; /vibe/disk.conf `swapfree=off` restores the old
//!   append-only log for A/B).
//!
//!   The swap device is the longest contiguous run of `/swap.bin` on the
//!   data partition (mk-image.sh --swap-mb N), attached once FAT32 is
//!   mounted (persist.zig). Before that, or without the file, running out
//!   of frames is out of memory.
//!
//!   Never paged: the kernel image, the boot stack, the `pinned` heap
//!   (fiber stacks, DMA and IRQ buffers: heap.allocPinned), page tables and
//!   this file's tables. The fault handler runs with interrupts off and
//!   touches nothing else, so a fault inside it cannot happen; a fault
//!   while the disk itself is busy (an IRQ handler touching paged memory
//!   in the middle of a transfer) is reported, not served.
const std = @import("std");
const arch = @import("arch.zig");
const serial = @import("serial.zig");
const heap = @import("heap.zig");
const ata = @import("ata.zig");

const pg = if (arch.is_x86) @import("arch/x86/paging.zig") else struct {
    pub const Entry = usize;
    pub const P: usize = 1;
    pub const W: usize = 2;
    pub const A: usize = 0x20;
    pub const D: usize = 0x40;
    pub const NX: usize = 0;
    pub var on = false;
    pub var nx_on = false;
    pub fn enableNx() bool {
        return false;
    }
    pub fn enableWp() void {}
    pub fn protect(_: usize, _: usize, _: usize, _: usize) usize {
        return 0;
    }
    pub fn nxIdentity() usize {
        return 0;
    }
    pub fn init(_: anytype) bool {
        return false;
    }
    pub fn leaf(_: usize, _: bool) ?*Entry {
        return null;
    }
    pub fn invlpg(_: usize) void {}
    pub fn setGuard(_: usize, _: bool) bool {
        return false;
    }
    pub fn mapped(_: usize) bool {
        return true;
    }
    pub fn cr2() usize {
        return 0;
    }
    pub fn unmapRange(_: usize, _: usize) void {}
};

const PAGE = 4096;
/// Not-present entry that holds a swap slot: slot << 12 | SWAPPED.
const SWAPPED: pg.Entry = 0x200;
const NONE: u32 = 0xffff_ffff;
const PINNED: u32 = 0xffff_fffe;

/// Paging is on (guard pages work).
pub var ok = false;
/// The main heap is the demand-paged window.
pub var window = false;
var win_base: usize = 0;
var win_end: usize = 0;

// the frame pool (physical, identity-mapped)
var pool_base: usize = 0;
var nframes: usize = 0;
var owner: []u32 = &.{}; // virtual page number in the window, NONE, PINNED
var slot_of: []u32 = &.{}; // swap slot holding a clean copy, NONE
var fresh: usize = 0; // frames below this were handed out at least once
var free_frames: []u32 = &.{}; // frames given back by discard (a stack)
var nfree: usize = 0;
var hand: usize = 0;

// swap
var swap_lba: u32 = 0;
var swap_slots: u32 = 0;
var next_slot: u32 = 0; // swapfree=off: the log's end
var slot_map: []u32 = &.{}; // a bit per slot: in use
var slot_hint: u32 = 0;
var slots_used: u32 = 0;
var slots_peak: u32 = 0;
var swap_free = true;
pub var swap_on = false;

pub var stats: struct {
    faults: u64 = 0,
    zero_fills: u64 = 0,
    swap_ins: u64 = 0,
    swap_outs: u64 = 0,
    clean_drops: u64 = 0,
    discards: u64 = 0, // pages given back by heap frees
    in_us: u64 = 0,
    out_us: u64 = 0,
} = .{};


extern var stack_bottom: u8;
extern const ro_start: u8;
extern const text_end: u8;
extern const ro_end: u8;
extern const kernel_end: u8;

/// Kernel code and rodata read-only (CR0.WP makes ring 0 honour it), and on
/// x86_64 with NX: rodata, data, bss and the whole low identity map (heap,
/// MMIO, framebuffer) no-execute, and so are the window's pages. i386 runs
/// non-PAE tables, which have no NX bit. `/vibe/disk.conf` `wp=off` skips it.
pub var wp_on = false;

fn protectKernel() void {
    if (comptime !arch.is_x86) return;
    if (confWord("wp=off")) {
        serial.print("vm: wp=off: kernel code writable, no NX\n", .{});
        return;
    }
    const lo = @intFromPtr(&ro_start);
    const te = @intFromPtr(&text_end);
    const hi = @intFromPtr(&ro_end);
    const nx = pg.enableNx();
    const n_ro = pg.protect(lo, hi, pg.W, 0);
    var n_nx: usize = 0;
    var n_id: usize = 0;
    if (nx) {
        n_nx = pg.protect(te, std.mem.alignForward(usize, @intFromPtr(&kernel_end), PAGE), 0, pg.NX);
        n_id = pg.nxIdentity();
    }
    pg.enableWp();
    wp_on = true;
    serial.print("vm: kernel {x}-{x} read-only ({d} pages: code {d} KiB, rodata {d} KiB), NX {s}", .{ lo, hi, n_ro, (te - lo) >> 10, (hi - te) >> 10, if (nx) "on" else if (arch.is_x86_64) "not supported by the CPU" else "n/a (i386 non-PAE)" });
    if (nx) serial.print(": rodata/data/bss {d} pages, identity map {d} x 2 MiB, heap window", .{ n_nx, n_id });
    serial.print("\n", .{});
}

/// A line of /vibe/disk.conf, read straight from the boot ramfs tar: the
/// heap (and so vfs) does not exist yet when initHeap runs.
fn confWord(w: []const u8) bool {
    const boot = @import("boot.zig");
    for (boot.modules[0..boot.module_count]) |m| {
        const img = @as([*]const u8, @ptrFromInt(m.start))[0 .. m.end - m.start];
        var off: usize = 0;
        while (off + 512 <= img.len) {
            const h = img[off..][0..512];
            if (h[0] == 0) break;
            const name = std.mem.sliceTo(h[0..100], 0);
            const size = std.fmt.parseInt(usize, std.mem.trim(u8, std.mem.sliceTo(h[124..136], 0), " "), 8) catch break;
            const body = off + 512;
            if (body + size > img.len) break;
            if (std.mem.endsWith(u8, name, "vibe/disk.conf")) {
                var it = std.mem.tokenizeAny(u8, img[body..][0..size], "\r\n");
                while (it.next()) |line| if (std.mem.eql(u8, std.mem.trim(u8, line, " \t"), w)) return true;
                return false;
            }
            off = body + std.mem.alignForward(usize, size, 512);
        }
    }
    return false;
}

/// Page-table pages: pinned frames from the pool once it exists, else from
/// the pinned heap.
fn tableAlloc() ?usize {
    if (nframes > 0) {
        if (takeFrame(true)) |f| {
            owner[f] = PINNED;
            const a = pool_base + f * PAGE;
            return a;
        }
    }
    const p = heap.allocPinned(2 * PAGE) orelse return null;
    return std.mem.alignForward(usize, @intFromPtr(p), PAGE);
}

/// Set up the heap(s) over [start, end) of RAM. Replaces heap.init.
pub fn initHeap(start: usize, end0: usize) void {
    const end = end0 & ~@as(usize, PAGE - 1);
    if (comptime !arch.is_x86) return heap.init(start, end);
    // the pinned heap must exist before the first table is split
    const ram = end - start;
    var want_window = ram < 1536 << 20;
    if (confWord("swap=on")) want_window = true;
    if (confWord("swap=off") or confWord("vm=off")) want_window = false;
    if (confWord("vm=off")) return heap.init(start, end);

    if (want_window) {
        if (comptime arch.is_x86_64) {
            win_base = 0x1_0000_0000;
            win_end = 0x2_0000_0000;
        } else {
            // above RAM (+16 MiB for the ACPI tables past the usable range),
            // below where firmware puts PCI BARs on a small-RAM PC
            win_base = std.mem.alignForward(usize, end, 4 << 20) + (16 << 20);
            win_end = 0x8000_0000;
            if (win_base + (256 << 20) > win_end) want_window = false;
        }
    }
    const pinned: usize = if (!want_window) 0 else if (ram <= 512 << 20) 40 << 20 else 64 << 20;
    if (want_window) {
        // the pinned region first: tables, owner/slot arrays, fiber stacks
        heap.initSplit(win_base, win_end - PAGE, start, start + pinned - PAGE);
    } else {
        heap.init(start, end - PAGE);
    }
    if (!pg.init(tableAlloc)) {
        serial.print("vm: no paging (CPU without PSE); no guard pages, no swap\n", .{});
        if (want_window) heap.init(start, end);
        window = false;
        return;
    }
    ok = true;
    protectKernel();
    // guards: page 0 (null pointers; nothing reads the real-mode IVT/BDA),
    // the boot stack's lowest page, each heap region's last page
    _ = pg.setGuard(0, true);
    _ = pg.setGuard(@intFromPtr(&stack_bottom), true);
    if (want_window) {
        pg.unmapRange(win_base, win_end);
        _ = pg.setGuard(start + pinned - PAGE, true);
        pool_base = start + pinned;
        nframes = (end - pool_base) / PAGE;
        const o = heap.allocPinned(nframes * 4) orelse return fallback(start, end);
        const s = heap.allocPinned(nframes * 4) orelse return fallback(start, end);
        const ff = heap.allocPinned(nframes * 4) orelse return fallback(start, end);
        owner = @as([*]u32, @ptrCast(@alignCast(o)))[0..nframes];
        free_frames = @as([*]u32, @ptrCast(@alignCast(ff)))[0..nframes];
        slot_of = @as([*]u32, @ptrCast(@alignCast(s)))[0..nframes];
        @memset(owner, NONE);
        @memset(slot_of, NONE);
        window = true;
        ata.paged_heap = true;
        serial.print("vm: paging on, heap window {x}-{x} ({d} MiB virtual), {d} MiB pinned, {d} frames ({d} MiB) to page\n", .{ win_base, win_end, (win_end - win_base) >> 20, pinned >> 20, nframes, nframes * PAGE >> 20 });
    } else {
        _ = pg.setGuard(end - PAGE, true);
        serial.print("vm: paging on (identity heap, {d} MiB), guard pages\n", .{(end - start) >> 20});
    }
}

fn fallback(start: usize, end: usize) void {
    serial.print("vm: no room for the frame tables; identity heap\n", .{});
    heap.init(start, end - PAGE);
    nframes = 0;
    window = false;
}

/// mk-image.sh --swap-mb: once the data partition is mounted.
pub fn attachSwap() void {
    if (!window) return;
    const fat32 = @import("fat32.zig");
    const r = fat32.longestRun("/swap.bin") catch |e| {
        serial.print("vm: no swap ({s}: /swap.bin on the data partition); RAM only\n", .{@errorName(e)});
        return;
    };
    swap_lba = r.lba;
    swap_slots = r.sectors / 8;
    if (swap_slots == 0) return;
    swap_free = !@import("ata.zig").confHas("swapfree=off");
    if (swap_free) {
        const words = (swap_slots + 31) / 32;
        const m = heap.allocPinned(words * 4) orelse {
            serial.print("vm: no room for the swap slot map\n", .{});
            return;
        };
        slot_map = @as([*]u32, @ptrCast(@alignCast(m)))[0..words];
        @memset(slot_map, 0);
    }
    swap_on = true;
    serial.print("vm: swap /swap.bin lba {d}, {d} MiB ({d} slots, {s}), disk {s}\n", .{
        swap_lba, swap_slots / 256, swap_slots, if (swap_free) "freed with their pages" else "append-only (swapfree=off)", @tagName(ata.mode),
    });
}

fn allocSlot() ?u32 {
    if (!swap_free) {
        if (next_slot >= swap_slots) return null;
        next_slot += 1;
        slots_used = next_slot;
        slots_peak = next_slot;
        return next_slot - 1;
    }
    const words: u32 = @intCast(slot_map.len);
    var i: u32 = 0;
    while (i < words) : (i += 1) {
        const w = (slot_hint + i) % words;
        const v = slot_map[w];
        if (v == 0xffff_ffff) continue;
        const b: u32 = @ctz(~v);
        const slot = w * 32 + b;
        if (slot >= swap_slots) continue;
        slot_map[w] = v | @as(u32, 1) << @intCast(b);
        slot_hint = w;
        slots_used += 1;
        if (slots_used > slots_peak) slots_peak = slots_used;
        return slot;
    }
    return null;
}

fn freeSlot(slot: u32) void {
    if (!swap_free or slot == NONE) return;
    const w = slot / 32;
    const bit = @as(u32, 1) << @intCast(slot % 32);
    if (slot_map[w] & bit == 0) {
        serial.print("vm: swap slot {d} freed twice\n", .{slot});
        return;
    }
    slot_map[w] &= ~bit;
    slots_used -= 1;
}

/// A frame index: one given back by discard, a never-used one, else a
/// victim of the clock.
fn takeFrame(for_table: bool) ?usize {
    if (nfree > 0) {
        nfree -= 1;
        return free_frames[nfree];
    }
    if (fresh < nframes) {
        fresh += 1;
        return fresh - 1;
    }
    _ = for_table;
    return evict();
}

fn evict() ?usize {
    var scanned: usize = 0;
    while (scanned < 3 * nframes) : (scanned += 1) {
        const f = hand;
        hand += 1;
        if (hand == nframes) hand = 0;
        const vpn = owner[f];
        if (vpn == NONE or vpn == PINNED) continue;
        const va = @as(usize, vpn) * PAGE;
        const e = pg.leaf(va, false) orelse continue;
        if (e.* & pg.A != 0) {
            e.* &= ~pg.A;
            pg.invlpg(va);
            continue;
        }
        if (!swap_on) return null;
        var slot = slot_of[f];
        if (e.* & pg.D != 0 or slot == NONE) {
            if (slot == NONE) {
                slot = allocSlot() orelse {
                    serial.print("vm: swap full ({d} slots)\n", .{swap_slots});
                    return null;
                };
            }
            const t0 = arch.micros();
            ata.busy = true;
            ata.writePhys(swap_lba + slot * 8, pool_base + f * PAGE, 8) catch |err| {
                ata.busy = false;
                serial.print("vm: swap write slot {d}: {s}\n", .{ slot, @errorName(err) });
                return null;
            };
            ata.busy = false;
            stats.out_us += arch.micros() - t0;
            stats.swap_outs += 1;
        } else stats.clean_drops += 1;
        e.* = (@as(pg.Entry, slot) << 12) | SWAPPED;
        pg.invlpg(va);
        owner[f] = NONE;
        slot_of[f] = NONE;
        return f;
    }
    return null;
}

/// The page-fault hook (arch isr_dispatch): true when the fault was a
/// window page that is now mapped (the instruction is retried).
pub fn handleFault(addr: usize, err: usize) bool {
    // the window's last page is the main heap's end guard: never mapped
    if (!window or addr < win_base or addr >= win_end - PAGE) return false;
    if (err & 1 != 0) return false; // a protection fault, not a missing page
    if (ata.busy) {
        serial.print("vm: fault at {x} while the disk is busy (IRQ handler on paged memory?)\n", .{addr});
        return false;
    }
    stats.faults += 1;
    const va = addr & ~@as(usize, PAGE - 1);
    const e = pg.leaf(va, true) orelse {
        serial.print("vm: no page table for {x}\n", .{va});
        return false;
    };
    if (e.* & pg.P != 0) return true; // raced in by a table allocation? retry
    const f = takeFrame(false) orelse {
        serial.print("vm: out of memory at {x}: {d} frames, swap {s} ({d}/{d} slots)\n", .{ addr, nframes, if (swap_on) "full" else "off", slots_used, swap_slots });
        return false;
    };
    const phys = pool_base + f * PAGE;
    const old = e.*;
    if (old & SWAPPED != 0) {
        const slot: u32 = @intCast(old >> 12);
        const t0 = arch.micros();
        ata.busy = true;
        ata.readPhys(swap_lba + slot * 8, phys, 8) catch |er| {
            ata.busy = false;
            serial.print("vm: swap read slot {d}: {s}\n", .{ slot, @errorName(er) });
            return false;
        };
        ata.busy = false;
        stats.in_us += arch.micros() - t0;
        stats.swap_ins += 1;
        slot_of[f] = slot;
    } else {
        @memset(@as([*]u8, @ptrFromInt(phys))[0..PAGE], 0);
        stats.zero_fills += 1;
        slot_of[f] = NONE;
    }
    owner[f] = @intCast(va / PAGE);
    // A set: the next clock pass gives it a second chance, so an
    // instruction faulting on two pages cannot evict its first one.
    e.* = @as(pg.Entry, @intCast(phys)) | pg.P | pg.W | pg.A | (if (pg.nx_on) pg.NX else 0);
    pg.invlpg(va);
    return true;
}

/// heap.zig freed [addr, addr + len) of the window: give its whole pages
/// back (frames to the pool, swap slots to the map). Their contents are
/// garbage now; the next touch zero-fills. Runs with interrupts off, like
/// the fault handler, since both edit the same tables.
pub fn discard(addr: usize, len: usize) void {
    if (!window or !swap_free) return;
    var va = std.mem.alignForward(usize, addr, PAGE);
    const end = (addr + len) & ~@as(usize, PAGE - 1);
    if (va < win_base or end > win_end or va >= end) return;
    const on = arch.irqSave();
    defer arch.irqRestore(on);
    while (va < end) : (va += PAGE) {
        const e = pg.leaf(va, false) orelse {
            // no table: nothing in this 4 MiB / 2 MiB stretch was touched
            va = std.mem.alignForward(usize, va + 1, if (arch.is_x86_64) 2 << 20 else 4 << 20) - PAGE;
            continue;
        };
        const old = e.*;
        if (old & pg.P != 0) {
            const phys: usize = @intCast(old & ~(@as(pg.Entry, PAGE - 1) | pg.NX));
            const f = (phys - pool_base) / PAGE;
            freeSlot(slot_of[f]);
            slot_of[f] = NONE;
            owner[f] = NONE;
            free_frames[nfree] = @intCast(f);
            nfree += 1;
        } else if (old & SWAPPED != 0) {
            freeSlot(@intCast(old >> 12));
        } else continue;
        e.* = 0;
        pg.invlpg(va);
        stats.discards += 1;
    }
}

/// Unmap (or restore) one page as a guard. False without paging.
pub fn guard(va: usize, on: bool) bool {
    if (!ok) return false;
    return pg.setGuard(va, on);
}

pub fn isGuardOrUnmapped(va: usize) bool {
    return ok and !pg.mapped(va);
}

pub fn logStats() void {
    if (!window) return;
    serial.print("vm: faults {d} (zero {d}, in {d} {d} ms, out {d} {d} ms, clean drops {d}, discards {d}), frames {d}/{d} used, swap {d}/{d} slots (peak {d})\n", .{
        stats.faults,      stats.zero_fills, stats.swap_ins,  stats.in_us / 1000, stats.swap_outs, stats.out_us / 1000,
        stats.clean_drops, stats.discards,   fresh - nfree,   nframes,            slots_used,      swap_slots,
        slots_peak,
    });
}

/// The exception reporter (arch isr_dispatch, the double-fault task):
/// what `addr` is, and which fiber was running on `sp`.
pub fn report(addr: usize, sp: usize, ip: usize) void {
    _ = ip;
    const d = describe(addr);
    if (d.len > 0) serial.print("    {x}: {s}\n", .{ addr, d });
    @import("fiber.zig").reportFault(addr, sp);
}

/// What a fault report says about `addr`.
pub fn describe(addr: usize) []const u8 {
    if (addr < PAGE) return "null page";
    if (wp_on and addr >= @intFromPtr(&ro_start) and addr < @intFromPtr(&text_end)) return "kernel code (read-only: a write to code)";
    if (wp_on and addr >= @intFromPtr(&text_end) and addr < @intFromPtr(&ro_end)) return "kernel rodata (read-only)";
    const sb = @intFromPtr(&stack_bottom);
    if (addr >= sb and addr < sb + PAGE) return "boot stack guard (overflow)";
    if (window and addr >= win_end - PAGE and addr < win_end) return "heap window end guard";
    if (window and addr >= win_base and addr < win_end) return "heap window";
    return "";
}

// ---- /vibe/disk.conf `faulttest=fiber|null|heap`: crash on purpose ----------
// (mk-image.sh --disk-conf faulttest=fiber) to check the fault reports.

fn recurse(depth: usize) usize {
    var pad: [256]u8 = undefined;
    const p: *volatile [256]u8 = &pad;
    p[0] = @truncate(depth);
    return recurse(depth + 1) + p[0];
}

fn overflowFiber(_: *const anyopaque) void {
    _ = recurse(0);
}

pub fn faultTest() void {
    const ata_ = @import("ata.zig");
    if (ata_.confHas("faulttest=fiber")) {
        serial.print("vm: faulttest: a fiber recursing past its 16 KiB stack\n", .{});
        const fiber = @import("fiber.zig");
        _ = fiber.spawn(16 * 1024, overflowFiber, @ptrCast(&stats)) orelse return;
        fiber.runReady();
    } else if (ata_.confHas("faulttest=null")) {
        serial.print("vm: faulttest: write to address 16\n", .{});
        @as(*volatile u32, @ptrFromInt(16)).* = 1;
    } else if (ata_.confHas("faulttest=wtext")) {
        const target = @intFromPtr(&faultTest);
        serial.print("vm: faulttest: write to kernel code at {x} (faultTest)\n", .{target});
        @as(*volatile u8, @ptrFromInt(target)).* = 0xcc;
        serial.print("vm: faulttest: the write to code went through (no write protection)\n", .{});
    } else if (arch.is_x86 and ata_.confHas("faulttest=xheap")) { // x86 code: ret
        const p = heap.alloc(64) orelse return;
        p[0] = 0xc3; // ret
        serial.print("vm: faulttest: call into the heap at {x}\n", .{@intFromPtr(p)});
        const f: *const fn () callconv(.c) void = @ptrFromInt(@intFromPtr(p));
        f();
        serial.print("vm: faulttest: heap code ran (no NX)\n", .{});
    } else if (ata_.confHas("faulttest=heap")) {
        serial.print("vm: faulttest: write to the heap's end guard\n", .{});
        @as(*volatile u32, @ptrFromInt(if (window) win_end - 64 else heap.mainLimit() + 64)).* = 1;
    }
}

// ---- /vibe/disk.conf `memstress=ROUNDS[,LIVE_MB]`: swap under pressure -------
// (mk-image.sh --disk-conf memstress=400,340) at boot, once swap is attached:
// 96 heap blocks of 256 KiB..2x the mean, LIVE_MB in all (default 340: more
// than a 320 MiB guest's frames), one replaced per round. Every page gets a
// tag on allocation that is checked before the free, so a page that comes
// back from swap wrong is counted. Logs the swap slots in use as it goes.

fn confValue(key: []const u8) ?[]const u8 {
    const f = @import("vfs.zig").lookup("/vibe/disk.conf") orelse return null;
    var it = std.mem.tokenizeAny(u8, f.data, "\r\n");
    while (it.next()) |line0| {
        const line = std.mem.trim(u8, line0, " \t");
        if (std.mem.startsWith(u8, line, key) and line.len > key.len and line[key.len] == '=') return line[key.len + 1 ..];
    }
    return null;
}

pub fn memStress() void {
    const v = confValue("memstress") orelse return;
    var it = std.mem.tokenizeScalar(u8, v, ',');
    const rounds = std.fmt.parseInt(u32, it.next() orelse "0", 10) catch 0;
    const live_mb = std.fmt.parseInt(usize, it.next() orelse "340", 10) catch 340;
    const N = 96;
    const mean = (live_mb << 20) / N;
    const lo: usize = 256 << 10;
    const hi: usize = @max(lo + PAGE, 2 * mean - lo);
    var blocks: [N]?[*]u8 = @splat(null);
    var sizes: [N]usize = @splat(0);
    var tags: [N]u32 = @splat(0);
    var prng = std.Random.DefaultPrng.init(0x5eed_1234);
    const rnd = prng.random();
    var errors: u32 = 0;
    var written: u64 = 0;
    const t0 = arch.millis();
    serial.print("memstress: {d} rounds, {d} blocks of {d}-{d} KiB, ~{d} MiB live, swap {s}\n", .{ rounds, N, lo >> 10, hi >> 10, live_mb, if (swap_free) "reuse" else "append-only" });
    var round: u32 = 0;
    while (round < rounds + N) : (round += 1) {
        // the first N rounds fill every block; then one random block per round
        const i: usize = if (round < N) round else rnd.uintLessThan(usize, N);
        if (blocks[i]) |p| {
            var off: usize = 0;
            var k: u32 = 0;
            while (off + 4 <= sizes[i]) : ({
                off += PAGE;
                k += 1;
            }) {
                const got = @as(*align(1) volatile u32, @ptrCast(p + off)).*;
                if (got != tags[i] +% k *% 0x9e37_79b1) {
                    if (errors < 5) serial.print("memstress: block {d} page {d} at {x}: {x}, want {x}\n", .{ i, k, @intFromPtr(p + off), got, tags[i] +% k *% 0x9e37_79b1 });
                    errors += 1;
                }
            }
            heap.free(p);
            blocks[i] = null;
        }
        const size = lo + rnd.uintLessThan(usize, hi - lo);
        const p = heap.alloc(size) orelse {
            serial.print("memstress: alloc {d} KiB failed at round {d}\n", .{ size >> 10, round });
            break;
        };
        tags[i] = rnd.int(u32);
        var off: usize = 0;
        var k: u32 = 0;
        while (off + 4 <= size) : ({
            off += PAGE;
            k += 1;
        }) @as(*align(1) volatile u32, @ptrCast(p + off)).* = tags[i] +% k *% 0x9e37_79b1;
        blocks[i] = p;
        sizes[i] = size;
        written += size;
        if (round >= N and (round - N) % 50 == 0) {
            const hs = heap.stats();
            serial.print("memstress: round {d} live {d} MiB heap used {d} MiB, swap {d} slots (peak {d}), errors {d}, {d} ms\n", .{ round - N, hs.live >> 20, hs.used >> 20, slots_used, slots_peak, errors, arch.millis() - t0 });
        }
    }
    for (&blocks) |*b| if (b.*) |p| {
        heap.free(p);
        b.* = null;
    };
    const hs = heap.stats();
    serial.print("memstress: done {d} rounds, {d} MiB written, {d} page errors, heap used {d} MiB, swap {d}/{d} slots in use after the frees (peak {d}), {d} ms\n", .{
        round -| N, written >> 20, errors, hs.used >> 20, slots_used, swap_slots, slots_peak, arch.millis() - t0,
    });
    logStats();
}
