//! x86 page tables for vm.zig: i386 two-level (non-PAE, 4 MiB PSE pages
//! for the identity map, split into 4 KiB tables where a guard page or the
//! demand-paged window needs them) and x86_64 four-level (limine64.zig
//! already runs on its own tables: an identity map of the low 4 GiB in
//! 2 MiB pages plus Limine's higher half).
//!
//! Every page table this file creates or walks sits in identity-mapped
//! memory below 4 GiB, so a table's physical address is also a pointer.
//! Entry bits are the same on both: P=1 W=2 A=0x20 D=0x40 PS=0x80; a
//! not-present entry's other bits are free for vm.zig (the swap slot).
const std = @import("std");
const builtin = @import("builtin");
const x64 = builtin.cpu.arch == .x86_64;
const cpu = @import("cpu.zig");

pub const Entry = if (x64) u64 else u32;
pub const P: Entry = 1;
pub const W: Entry = 2;
pub const A: Entry = 0x20;
pub const D: Entry = 0x40;
pub const PS: Entry = 0x80;
/// No-execute (x86_64 with EFER.NXE; i386 runs non-PAE tables: no NX bit).
pub const NX: Entry = if (x64) 1 << 63 else 0;
pub var nx_on = false;
const ADDR: Entry = if (x64) 0x000f_ffff_ffff_f000 else 0xffff_f000;

/// A zeroed, 4 KiB-aligned, identity-mapped page for a new table.
pub const TableAlloc = *const fn () ?usize;
var table_alloc: ?TableAlloc = null;

pub var on = false;

var pd32: [1024]u32 align(4096) = undefined;

fn readCr3() usize {
    return asm volatile ("mov %%cr3, %[r]"
        : [r] "=r" (-> usize),
    );
}

pub fn cr2() usize {
    return asm volatile ("mov %%cr2, %[r]"
        : [r] "=r" (-> usize),
    );
}

pub inline fn invlpg(va: usize) void {
    asm volatile ("invlpg (%[a])"
        :
        : [a] "r" (va),
        : .{ .memory = true });
}

/// i386: identity-map all 4 GiB with 4 MiB pages and turn paging on
/// (false without PSE: a CPU that old keeps paging off). x86_64: limine64
/// did it; nothing to do.
pub fn init(alloc: TableAlloc) bool {
    table_alloc = alloc;
    if (x64) {
        on = true;
        return true;
    }
    const r = cpu.cpuid(1);
    if (r[3] & (1 << 3) == 0) return false; // no PSE
    for (&pd32, 0..) |*e, i| e.* = @as(u32, @intCast(i)) << 22 | @as(u32, P | W | PS);
    asm volatile (
        \\mov %%cr4, %%eax
        \\or $0x10, %%eax
        \\mov %%eax, %%cr4
        \\mov %[pd], %%cr3
        \\mov %%cr0, %%eax
        \\or $0x80000000, %%eax
        \\mov %%eax, %%cr0
        \\jmp 1f
        \\1:
        :
        : [pd] "r" (@intFromPtr(&pd32)),
        : .{ .eax = true, .memory = true });
    cpu.setDfCr3(@intFromPtr(&pd32));
    on = true;
    return true;
}

fn newTable() ?[*]Entry {
    const a = (table_alloc orelse return null)() orelse return null;
    const t: [*]Entry = @ptrFromInt(a);
    @memset(t[0 .. 4096 / @sizeOf(Entry)], 0);
    return t;
}

/// Replace the large page `e` (4 MiB on i386, 2 MiB on x86_64) with a
/// table of 4 KiB pages mapping the same memory.
fn split(e: *Entry) bool {
    const t = newTable() orelse return false;
    const n = 4096 / @sizeOf(Entry);
    const flags = (e.* & (0xfff & ~PS)) | (e.* & NX);
    const base = if (x64) e.* & 0x000f_ffff_ffe0_0000 else e.* & 0xffc0_0000;
    for (0..n) |i| t[i] = (base + @as(Entry, @intCast(i)) * 4096) | flags;
    e.* = @as(Entry, @intCast(@intFromPtr(t))) | P | W;
    return true;
}

/// The next level's table behind entry `e`, creating it (create = true) or
/// splitting a large page into one. null: nothing mapped there.
fn next(e: *Entry, create: bool) ?[*]Entry {
    if (e.* & P == 0) {
        if (!create or e.* != 0) return null;
        const t = newTable() orelse return null;
        e.* = @as(Entry, @intCast(@intFromPtr(t))) | P | W;
        return t;
    }
    if (e.* & PS != 0) {
        if (!create) return null;
        if (!split(e)) return null;
    }
    return @ptrFromInt(@as(usize, @intCast(e.* & ADDR)));
}

/// The 4 KiB-level entry for `va`. create: build missing tables and split
/// a large page that covers va (needed before changing one page of it).
pub fn leaf(va: usize, create: bool) ?*Entry {
    if (!on) return null;
    if (x64) {
        const pml4: [*]Entry = @ptrFromInt(readCr3() & ~@as(usize, 0xfff));
        const pdpt = next(&pml4[(va >> 39) & 511], create) orelse return null;
        const pd = next(&pdpt[(va >> 30) & 511], create) orelse return null;
        const pt = next(&pd[(va >> 21) & 511], create) orelse return null;
        return &pt[(va >> 12) & 511];
    }
    const pt = next(&pd32[va >> 22], create) orelse return null;
    return &pt[(va >> 12) & 1023];
}

/// Is `va` mapped (any page size)? For the fault reporter.
pub fn mapped(va: usize) bool {
    if (!on) return true;
    if (x64) {
        const pml4: [*]Entry = @ptrFromInt(readCr3() & ~@as(usize, 0xfff));
        var t: [*]Entry = pml4;
        var shift: u6 = 39;
        while (true) : (shift -= 9) {
            const e = t[(va >> shift) & 511];
            if (e & P == 0) return false;
            if (shift == 12 or e & PS != 0) return true;
            t = @ptrFromInt(@as(usize, @intCast(e & ADDR)));
        }
    }
    const e = pd32[va >> 22];
    if (e & P == 0) return false;
    if (e & PS != 0) return true;
    const pt: [*]const Entry = @ptrFromInt(e & ADDR);
    return pt[(va >> 12) & 1023] & P != 0;
}

/// CR0.WP: supervisor writes honour read-only pages (Limine sets it on
/// x86_64; i386 boots with it clear).
pub fn enableWp() void {
    if (x64) {
        asm volatile (
            \\mov %%cr0, %%rax
            \\or $0x10000, %%rax
            \\mov %%rax, %%cr0
            ::: .{ .rax = true, .memory = true });
    } else {
        asm volatile (
            \\mov %%cr0, %%eax
            \\or $0x10000, %%eax
            \\mov %%eax, %%cr0
            ::: .{ .eax = true, .memory = true });
    }
}

/// x86_64: EFER.NXE when the CPU has NX (CPUID 0x80000001 EDX bit 20).
pub fn enableNx() bool {
    if (!x64) return false;
    if (cpu.cpuid(0x8000_0000)[0] < 0x8000_0001) return false;
    if (cpu.cpuid(0x8000_0001)[3] & (1 << 20) == 0) return false;
    var lo: u32 = undefined;
    var hi: u32 = undefined;
    asm volatile ("rdmsr"
        : [lo] "={eax}" (lo),
          [hi] "={edx}" (hi),
        : [msr] "{ecx}" (@as(u32, 0xc000_0080)),
    );
    lo |= 1 << 11;
    asm volatile ("wrmsr"
        :
        : [msr] "{ecx}" (@as(u32, 0xc000_0080)),
          [lo] "{eax}" (lo),
          [hi] "{edx}" (hi),
        : .{ .memory = true });
    nx_on = true;
    return true;
}

/// Change the 4 KiB entries over [lo, hi) (page aligned): clear `clr`, set
/// `set` (large pages are split first). Returns the pages changed.
pub fn protect(lo: usize, hi: usize, clr: Entry, set: Entry) usize {
    var n: usize = 0;
    var va = lo;
    while (va < hi) : (va += 4096) {
        const e = leaf(va, true) orelse continue;
        if (e.* & P == 0) continue;
        e.* = (e.* & ~clr) | set;
        invlpg(va);
        n += 1;
    }
    return n;
}

/// x86_64: NX on every 2 MiB page of the low identity map (heap, MMIO,
/// framebuffer: data only; the kernel runs from its higher-half map).
pub fn nxIdentity() usize {
    if (!x64 or !nx_on) return 0;
    const pml4: [*]Entry = @ptrFromInt(readCr3() & ~@as(usize, 0xfff));
    var n: usize = 0;
    const pdpt = next(&pml4[0], false) orelse return 0;
    for (0..4) |g| {
        if (pdpt[g] & P == 0 or pdpt[g] & PS != 0) continue;
        const pd: [*]Entry = @ptrFromInt(@as(usize, @intCast(pdpt[g] & ADDR)));
        for (0..512) |i| {
            if (pd[i] & P == 0) continue;
            if (pd[i] & PS != 0) {
                pd[i] |= NX;
            } else {
                const pt: [*]Entry = @ptrFromInt(@as(usize, @intCast(pd[i] & ADDR)));
                for (0..512) |k| pt[k] |= NX;
            }
            n += 1;
        }
    }
    asm volatile (
        \\mov %%cr3, %%rax
        \\mov %%rax, %%cr3
        ::: .{ .rax = true, .memory = true });
    return n;
}

/// Unmap one 4 KiB page of the identity map (a guard page) or map it back.
pub fn setGuard(va: usize, guard: bool) bool {
    const e = leaf(va, true) orelse return false;
    if (guard) e.* &= ~P else e.* |= P;
    invlpg(va);
    return true;
}

/// i386: drop the identity map over [lo, hi) (4 MiB aligned), so the
/// demand-paged window faults on first touch instead of reaching
/// whatever sits at that physical address. x86_64: the window is above
/// the identity map already.
pub fn unmapRange(lo: usize, hi: usize) void {
    if (x64 or !on) return;
    var a = lo;
    while (a < hi) : (a += 4 << 20) {
        pd32[a >> 22] = 0;
        invlpg(a);
    }
}
