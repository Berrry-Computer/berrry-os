//! x86_64 entry: the Limine boot protocol (BIOS or UEFI). Limine loads the
//! kernel ELF into the higher half (-2 GiB, linker-x86_64.ld), enters
//! `_start` in long mode with its own page tables, and answers the request
//! structs below (framebuffer, memory map, the root.tar module, the HHDM
//! offset, where the kernel image sits physically).
//!
//! `bootParse` then switches to our page tables: Limine's upper half (the
//! kernel image + the HHDM) kept as is, plus an identity map of the low
//! 4 GiB in 2 MiB pages, so the heap, MMIO BARs and the framebuffer are at
//! their physical addresses like on i386. Only the kernel image itself has
//! virtual != physical; `physAddr` translates it for DMA.
const std = @import("std");
const boot = @import("../../boot.zig");
const serial = @import("../../serial.zig");
const fb = @import("../../fb.zig");

const M0: u64 = 0xc7b1dd30df4c8b88;
const M1: u64 = 0x0a82e883a194f07b;

fn Request(comptime Resp: type) type {
    return extern struct { id: [4]u64, revision: u64 = 0, response: ?*const Resp = null };
}

const File = extern struct {
    revision: u64,
    address: [*]u8,
    size: u64,
    path: [*:0]const u8,
    cmdline: [*:0]const u8,
};
const Framebuffer = extern struct {
    address: [*]u8,
    width: u64,
    height: u64,
    pitch: u64,
    bpp: u16,
    memory_model: u8,
    red_size: u8,
    red_shift: u8,
    green_size: u8,
    green_shift: u8,
    blue_size: u8,
    blue_shift: u8,
};
const FbResp = extern struct { revision: u64, count: u64, fbs: [*]const *const Framebuffer };
const MemEntry = extern struct { base: u64, length: u64, kind: u64 };
const MemResp = extern struct { revision: u64, count: u64, entries: [*]const *const MemEntry };
const ModResp = extern struct { revision: u64, count: u64, modules: [*]const *const File };
const HhdmResp = extern struct { revision: u64, offset: u64 };
const AddrResp = extern struct { revision: u64, physical_base: u64, virtual_base: u64 };

// All in one section between the start and end markers (linker-x86_64.ld
// KEEPs it), so Limine finds them without scanning the whole image.
export var limine_requests_start: [4]u64 linksection(".limine_requests_start") = .{ 0xf6b8f4b39de7d1ae, 0xfab91a6940fcb9cf, 0x785c6ed015d3e316, 0x181e920a7852b9d9 };
export var limine_base_revision: [3]u64 linksection(".limine_requests") = .{ 0xf9562b2d5c95a6c8, 0x6a7b384944536bdc, 3 };
export var fb_req: Request(FbResp) linksection(".limine_requests") = .{ .id = .{ M0, M1, 0x9d5827dcd881dd75, 0xa3148604f6fab11b } };
export var mem_req: Request(MemResp) linksection(".limine_requests") = .{ .id = .{ M0, M1, 0x67cf3d9d378a806f, 0xe304acdfc50c3c62 } };
export var mod_req: Request(ModResp) linksection(".limine_requests") = .{ .id = .{ M0, M1, 0x3e7e279702be32af, 0xca1c4f3bd1280cee } };
export var hhdm_req: Request(HhdmResp) linksection(".limine_requests") = .{ .id = .{ M0, M1, 0x48dcf1cb8ad2b852, 0x63984e959a98244b } };
export var addr_req: Request(AddrResp) linksection(".limine_requests") = .{ .id = .{ M0, M1, 0x71ba76863cc55f63, 0xb2644a48c516a487 } };
export var limine_requests_end: [2]u64 linksection(".limine_requests_end") = .{ 0xadc0e0531bb10d03, 0x9572709f31764c62 };

// ---- entry ------------------------------------------------------------------

comptime {
    // SSE first: x86_64 code uses XMM registers everywhere (CR0.EM off,
    // CR0.MP on, CR4.OSFXSR + OSXMMEXCPT); Limine does not promise it.
    asm (
        \\.section .bss
        \\.align 16
        \\.global stack_bottom
        \\stack_bottom:
        \\.skip 8388608
        \\.global stack_top
        \\stack_top:
        \\.section .text
        \\.global _start
        \\.type _start, @function
        \\_start:
        \\  cli
        \\  cld
        \\  mov %cr0, %rax
        \\  and $0xfffffffffffffffb, %rax
        \\  or $0x22, %rax
        \\  mov %rax, %cr0
        \\  mov %cr4, %rax
        \\  or $0x600, %rax
        \\  mov %rax, %cr4
        \\  fninit
        \\  lea stack_top(%rip), %rsp
        \\  xor %ebp, %ebp
        \\  mov $0xff, %al
        \\  outb %al, $0x21
        \\  outb %al, $0xa1
        \\  xor %edi, %edi
        \\  xor %esi, %esi
        \\  call kmain
        \\1:
        \\  cli
        \\  hlt
        \\  jmp 1b
    );
}

// ---- paging -------------------------------------------------------------------

var pml4: [512]u64 align(4096) = @splat(0);
var pdpt_low: [512]u64 align(4096) = @splat(0);
var pd_low: [4][512]u64 align(4096) = @splat(@splat(0));

var kernel_vbase: u64 = 0;
var kernel_pbase: u64 = 0;
var hhdm: u64 = 0;

/// A kernel-image address (higher half) to the physical one; anything else
/// (heap, MMIO, framebuffer: identity-mapped) as is.
pub fn physAddr(a: usize) usize {
    if (kernel_vbase != 0 and a >= kernel_vbase) return a - kernel_vbase + kernel_pbase;
    return a;
}

fn readCr3() u64 {
    return asm volatile ("mov %%cr3, %[r]"
        : [r] "=r" (-> u64),
    );
}

const P = 1; // present
const W = 2; // writable
const PS = 0x80; // 2 MiB page

fn pagingInit() void {
    // Limine's upper half: the HHDM (256..) and the kernel (511).
    const old: [*]const u64 = @ptrFromInt(hhdm + (readCr3() & ~@as(u64, 0xfff)));
    for (256..512) |i| pml4[i] = old[i];
    for (0..4) |g| {
        for (0..512) |i| pd_low[g][i] = ((@as(u64, g) << 30) + (@as(u64, i) << 21)) | P | W | PS;
        pdpt_low[g] = physAddr(@intFromPtr(&pd_low[g])) | P | W;
    }
    pml4[0] = physAddr(@intFromPtr(&pdpt_low)) | P | W;
    const cr3 = physAddr(@intFromPtr(&pml4));
    asm volatile ("mov %[v], %%cr3"
        :
        : [v] "r" (cr3),
        : .{ .memory = true });
}

// ---- what the loader handed over ------------------------------------------------

pub fn bootParse(_: usize, _: usize) void {
    if (limine_base_revision[2] != 0) serial.print("limine: base revision 3 not supported by this loader\n", .{});
    const h = hhdm_req.response orelse {
        serial.print("limine: no HHDM response (not booted by Limine?)\n", .{});
        @import("cpu.zig").halt();
    };
    hhdm = h.offset;
    if (addr_req.response) |a| {
        kernel_vbase = a.virtual_base;
        kernel_pbase = a.physical_base;
    }
    serial.print("limine: kernel {x} at phys {x}, hhdm {x}\n", .{ kernel_vbase, kernel_pbase, hhdm });
    pagingInit();

    // Heap: the biggest usable range below 4 GiB (the identity map).
    var best_base: u64 = 0;
    var best_len: u64 = 0;
    var total: u64 = 0;
    if (mem_req.response) |m| {
        for (m.entries[0..m.count]) |e| {
            if (e.kind != 0) continue;
            total += e.length;
            var base = e.base;
            var len = e.length;
            if (base >= 0x1_0000_0000) continue;
            if (base + len > 0x1_0000_0000) len = 0x1_0000_0000 - base;
            if (base < 0x10_0000) { // keep clear of the low 1 MiB
                if (base + len <= 0x10_0000) continue;
                len -= 0x10_0000 - base;
                base = 0x10_0000;
            }
            if (len > best_len) {
                best_len = len;
                best_base = base;
            }
        }
    }
    boot.heap_start = std.mem.alignForward(usize, best_base, 4096);
    boot.heap_end = best_base + best_len;
    // An ISA DMA buffer (sb16.zig) for when the image is above 16 MiB:
    // the first 8 KiB-aligned 8 KiB of the heap, if that is below 16 MiB
    // (an 8 KiB-aligned 8 KiB block never crosses a 64 KiB page).
    const ld = std.mem.alignForward(usize, boot.heap_start, 8192);
    if (ld + 8192 <= 16 << 20 and ld + 8192 <= boot.heap_end) {
        boot.lowdma = ld;
        boot.heap_start = ld + 8192;
    }
    boot.mem_total_kb = @intCast(total / 1024);
    serial.print("heap: {x}-{x} ({d} MiB of {d} MiB usable)\n", .{ boot.heap_start, boot.heap_end, best_len >> 20, total >> 20 });

    if (mod_req.response) |r| {
        for (r.modules[0..r.count]) |f| {
            if (boot.module_count == boot.modules.len) break;
            const start = @intFromPtr(f.address) - hhdm; // identity-mapped below 4 GiB
            var mod = boot.Module{ .start = start, .end = start + f.size };
            const s = std.mem.span(f.cmdline);
            const n = @min(s.len, mod.name.len - 1);
            @memcpy(mod.name[0..n], s[0..n]);
            serial.print("module {d}: {x}-{x} ({d} KiB) '{s}'\n", .{ boot.module_count, mod.start, mod.end, f.size / 1024, s });
            boot.modules[boot.module_count] = mod;
            boot.module_count += 1;
        }
    }

    if (fb_req.response) |r| {
        if (r.count > 0) {
            const f = r.fbs[0];
            const phys = @intFromPtr(f.address) - hhdm;
            serial.print("fb: {d}x{d}x{d} pitch {d} at {x}\n", .{ f.width, f.height, f.bpp, f.pitch, phys });
            if (f.bpp == 32) fb.setup(phys, @intCast(f.pitch), @intCast(f.width), @intCast(f.height), 32, f.red_shift, f.green_shift, f.blue_shift);
        }
    }
}
