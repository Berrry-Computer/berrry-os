//! 3dfx Voodoo Graphics (SST-1, PCI 121a:0001): the add-on 3D card that
//! DOSBox-X emulates ([voodoo] voodoo_card=software|opengl|auto). The driver
//! is just enough to use the card as a 2D compositor (voodoo_layers.zig):
//!
//!   - init: find the card, set a 16-bit RGB565 mode that matches the VBE
//!     panel (800x600 or 640x480, VESA timings, double buffered) and check
//!     the frame buffer and texture paths before the card takes the monitor
//!     over from the VGA (fbiInit0 VGA pass-through).
//!   - fast fill, LFB writes (ARGB8888, the engine's 0xAABBGGRR pixels as
//!     they are) and LFB reads (RGB565, the readback for dumpE9).
//!   - texture download into TMU0 (RGB565, ARGB1555, ARGB4444; one LOD per
//!     texture, at most 256x256 and 8:1, so the caller tiles anything
//!     bigger) and textured, alpha-blended triangles with an affine texel
//!     map, two per quad.
//!   - buffer swap synced to vertical retrace.
//!
//! The card's memory: 2 MB frame buffer (two 800x600x16 buffers take 1.95
//! MB) and one TMU with 2 MB of texture memory, 4 MB each with DOSBox-X's
//! voodoo_maxmem. The TMU size is probed at init (a texture at 2 MB that
//! aliases one at 0 means 2 MB).
//!
//! Every wait on the card is bounded. Any failure prints one serial line,
//! leaves the card's output off, and the VBE panel stays as it was.
//!
//! Register addresses (SST-1 data book; DOSBox-X voodoo_emu.cpp): BAR0 +
//! 0x000000 registers (chip select in byte address bits 13:10: 0 = all,
//! 0x800 = TMU0), + 0x400000 linear frame buffer, + 0x800000 texture
//! download. Paging is off on this kernel, so BAR0 is used as is.
const std = @import("std");
const arch = @import("arch.zig");
const pci = @import("pci.zig");
const serial = @import("serial.zig");

// ---- registers (byte offsets) ------------------------------------------------
const STATUS = 0x000;
const VERTEX_AX = 0x008;
const VERTEX_AY = 0x00c;
const VERTEX_BX = 0x010;
const VERTEX_BY = 0x014;
const VERTEX_CX = 0x018;
const VERTEX_CY = 0x01c;
const START_R = 0x020; // R G B Z A S T W, 4 bytes apart
const START_S = 0x034;
const START_T = 0x038;
const D_X = 0x040; // dRdX .. dWdX
const D_Y = 0x060; // dRdY .. dWdY
const DSDX = 0x054;
const DTDX = 0x058;
const DSDY = 0x074;
const DTDY = 0x078;
const TRIANGLE_CMD = 0x080;
const FBZ_COLOR_PATH = 0x104;
const FOG_MODE = 0x108;
const ALPHA_MODE = 0x10c;
const FBZ_MODE = 0x110;
const LFB_MODE = 0x114;
const CLIP_LEFT_RIGHT = 0x118;
const CLIP_LOW_HIGH_Y = 0x11c;
const NOP_CMD = 0x120;
const FASTFILL_CMD = 0x124;
const SWAPBUFFER_CMD = 0x128;
const COLOR0 = 0x144;
const COLOR1 = 0x148;
const FBI_INIT4 = 0x200;
const BACK_PORCH = 0x208;
const VIDEO_DIMENSIONS = 0x20c;
const FBI_INIT0 = 0x210;
const FBI_INIT1 = 0x214;
const FBI_INIT2 = 0x218;
const FBI_INIT3 = 0x21c;
const H_SYNC = 0x220;
const V_SYNC = 0x224;
const TEXTURE_MODE = 0x300;
const T_LOD = 0x304;
const T_DETAIL = 0x308;
const TEX_BASE_ADDR = 0x30c;

const CHIP_TMU0 = 0x800;
const CHIP_TMU1 = 0x1000;

const STATUS_BUSY: u32 = 1 << 9;
const STATUS_SWAPS: u32 = 7 << 28;

// fbzMode: clipping, RGB writes, draw into the back buffer.
const FBZ_DRAW_BACK: u32 = (1 << 0) | (1 << 9) | (1 << 14);
const FBZ_DRAW_FRONT: u32 = (1 << 0) | (1 << 9);
// fbzColorPath: RGB and alpha from the texture (c_other), the alpha scaled
// by color0's alpha (the layer opacity: cca_localselect = color0, mselect =
// a_local, reverse blend), texture on, subpixel start adjustment on.
const FBZCP_TEXTURED: u32 = 1 | (1 << 2) | (1 << 5) | (3 << 19) | (1 << 22) | (1 << 26) | (1 << 27);
// textureMode combine: the TMU outputs its own texel (zero other, add local).
const TEX_LOCAL: u32 = (1 << 12) | (1 << 18) | (1 << 21) | (1 << 27);
const TEX_CLAMP: u32 = (1 << 6) | (1 << 7);
const TEX_BILINEAR: u32 = (1 << 1) | (1 << 2);
// alphaMode: blend src * As + dst * (1 - As).
const ALPHA_BLEND: u32 = (1 << 4) | (1 << 8) | (5 << 12);

pub const Format = enum(u8) {
    rgb565 = 10,
    argb1555 = 11,
    argb4444 = 12,
};

// ---- state -------------------------------------------------------------------
pub var active = false; // the card drives the monitor
pub var width: u32 = 0;
pub var height: u32 = 0;
pub var tex_mem: u32 = 0; // TMU0 texture memory in bytes
var tmus: u32 = 1;
var regs: [*]volatile u32 = undefined;
var lfb: [*]volatile u32 = undefined;
var texmem: [*]volatile u32 = undefined;
var dev: ?*const pci.Device = null;
var waits_timed_out: u32 = 0;

inline fn wr(off: u32, v: u32) void {
    regs[off / 4] = v;
}
inline fn rd(off: u32) u32 {
    return regs[off / 4];
}
inline fn wrTmu(off: u32, v: u32) void {
    regs[(CHIP_TMU0 | off) / 4] = v;
}

fn fail(comptime why: []const u8, args: anytype) bool {
    serial.print("voodoo: " ++ why ++ "; staying on the VBE panel\n", args);
    active = false;
    return false;
}

/// Wait (at most `ms`) until the FBI/TMU pipeline is idle. False on timeout.
pub fn waitIdle(ms: u64) bool {
    const t0 = arch.millis();
    while (rd(STATUS) & STATUS_BUSY != 0) {
        if (arch.millis() - t0 >= ms) {
            waits_timed_out += 1;
            return false;
        }
    }
    return true;
}

// ---- mode set ------------------------------------------------------------------

const Timing = struct { w: u32, h: u32, htotal: u32, hsync: u32, hbp: u32, vtotal: u32, vsync: u32, vbp: u32 };
// VESA DMT 800x600@60 and VGA 640x480@60.
const timings = [_]Timing{
    .{ .w = 800, .h = 600, .htotal = 1056, .hsync = 128, .hbp = 88, .vtotal = 628, .vsync = 4, .vbp = 23 },
    .{ .w = 640, .h = 480, .htotal = 800, .hsync = 96, .hbp = 48, .vtotal = 525, .vsync = 2, .vbp = 33 },
};

/// Find the card and set a mode of `want_w` x `want_h` (the VBE panel's).
/// True when the card is up and showing a cleared frame; false (one serial
/// line) otherwise, with the card's output left off.
pub fn init(want_w: u32, want_h: u32) bool {
    pci.scanOnce();
    const d = pci.find(0x121a, 0x0001) orelse {
        serial.write("voodoo: no SST-1 (121a:0001) on the PCI bus\n");
        return false;
    };
    dev = d;
    const bar = d.memBar(0) orelse return fail("BAR0 is not a memory BAR", .{});
    var t: ?Timing = null;
    for (timings) |tm| {
        if (tm.w == want_w and tm.h == want_h) t = tm;
    }
    const tm = t orelse return fail("panel {d}x{d} is neither 800x600 nor 640x480", .{ want_w, want_h });

    d.enable();
    // Write BAR0 back: DOSBox-X maps the LFB on a BAR write (VOODOO_PCI_SetLFB).
    d.write32(0x10, d.read32(0x10));
    regs = @ptrFromInt(bar);
    lfb = @ptrFromInt(bar + 0x400000);
    texmem = @ptrFromInt(bar + 0x800000);

    const st = rd(STATUS);
    if (st == 0xffff_ffff) return fail("status reads 0xffffffff (BAR0 {x} not decoded)", .{bar});

    d.write32(0x40, 1); // initEnable: fbiInit registers writable
    d.write32(0xc0, 0); // clock on (a write to 0xc0; 0xe0 turns it off)
    wr(FBI_INIT0, 0); // VGA pass-through: the VGA keeps the monitor for now
    wr(FBI_INIT0, (1 << 1) | (1 << 2)); // graphics + FIFO reset
    if (!waitIdle(100)) return fail("busy after reset (status {x})", .{rd(STATUS)});
    wr(FBI_INIT0, 0);

    // Row pitch: x_tiles * 64 pixels. Buffer 1 starts `pages` 4 KB pages in.
    const tiles = (tm.w + 63) / 64;
    const pitch_bytes = tiles * 64 * 2;
    const pages = (pitch_bytes * tm.h + 4095) / 4096;
    wr(FBI_INIT1, (1 << 3) | (tiles << 4)); // LFB on, x tiles
    wr(FBI_INIT2, (pages << 11) | (1 << 22) | (0x30 << 23)); // buffer offset, DRAM refresh
    wr(FBI_INIT3, 0);
    wr(FBI_INIT4, 0);
    wr(BACK_PORCH, (tm.vbp << 16) | (tm.hbp - 2));
    wr(H_SYNC, ((tm.htotal - tm.hsync - 1) << 16) | (tm.hsync - 1));
    wr(V_SYNC, ((tm.vtotal - tm.vsync) << 16) | tm.vsync);
    wr(VIDEO_DIMENSIONS, (tm.h << 16) | (tm.w - 1));
    width = tm.w;
    height = tm.h;

    // Defaults for everything a textured triangle iterates but does not use.
    var off: u32 = START_R;
    while (off <= 0x07c) : (off += 4) wr(off, 0);
    wr(FOG_MODE, 0);
    wr(ALPHA_MODE, 0);
    wr(LFB_MODE, 0);
    wr(T_DETAIL, 0);
    wrTmu(T_DETAIL, 0);
    // TMU1 (voodoo_maxmem) feeds TMU0, which ignores it: park it on LOD 8.
    regs[(CHIP_TMU1 | T_LOD) / 4] = (32 << 0) | (32 << 6);
    setClip(0, 0, width, height);

    // Frame buffer check: fast fill, then an LFB write, both read back.
    fill(0, 0, width, height, 0x00ff00, false);
    if (!waitIdle(100)) return fail("busy after fast fill", .{});
    const px = lfbRead(5, 5);
    if (px != 0x07e0) return fail("fast fill read back {x}, want 07e0 (no frame buffer)", .{px});
    lfbWrite(false, 4, 6, 2, 1, &[_]u32{ 0xff0000ff, 0xffff0000 }, 2);
    if (lfbRead(4, 6) != 0xf800 or lfbRead(5, 6) != 0x001f)
        return fail("LFB write read back {x} {x}, want f800 001f", .{ lfbRead(4, 6), lfbRead(5, 6) });

    // Texture check and TMU0 size: red at 2 MB, green at 0, draw the 2 MB one.
    // Green on screen: 2 MB wraps to 0, so TMU0 has 2 MB; red: 4 MB.
    tex_mem = 4 << 20;
    const probe_hi = Tex.make(2 << 20, 8, 8, .rgb565);
    const probe_lo = Tex.make(0, 8, 8, .rgb565);
    const red: [64]u32 = @splat(0xff0000ff);
    const green: [64]u32 = @splat(0xff00ff00);
    upload(&probe_hi, 0, 0, 8, 8, &red, 8, 8, 8);
    upload(&probe_lo, 0, 0, 8, 8, &green, 8, 8, 8);
    drawImage(&probe_hi, 0, 0, 8, 8, .{ .tx = 16, .ty = 16 }, 1.0, false, false);
    if (!waitIdle(100)) return fail("busy after the texture probe", .{});
    wr(LFB_MODE, 1 << 6); // read the back buffer, where triangles go
    const probe = lfbRead(19, 19);
    wr(LFB_MODE, 0);
    tex_mem = switch (probe) {
        0x07e0 => 2 << 20,
        0xf800 => 4 << 20,
        else => return fail("texture probe read back {x} (want f800 or 07e0)", .{probe}),
    };

    fill(0, 0, width, height, 0xffffff, false);
    fill(0, 0, width, height, 0xffffff, true);
    _ = waitIdle(100);
    wr(FBI_INIT0, 1); // the card takes the monitor (VGA pass-through off)
    active = true;
    serial.print("voodoo: SST-1 at {x}, {d}x{d} RGB565 double buffered ({d} KB per buffer), TMU0 {d} MB\n", .{ bar, width, height, pages * 4, tex_mem >> 20 });
    return true;
}

/// Hand the monitor back to the VGA (VBE panel).
pub fn shutdown() void {
    if (!active) return;
    wr(FBI_INIT0, 0);
    active = false;
}

// ---- 2D ------------------------------------------------------------------------

var clip_cur: [4]u32 = .{ 0xffff, 0, 0, 0 };

/// Clip rect [x0, x1) x [y0, y1). DOSBox-X drops the last column when a
/// span reaches the right clip edge (stopx = clipRight - 1), so triangles
/// get one more column here and are clipped exactly in software instead.
pub fn setClip(x0: u32, y0: u32, x1: u32, y1: u32) void {
    if (clip_cur[0] == x0 and clip_cur[1] == y0 and clip_cur[2] == x1 and clip_cur[3] == y1) return;
    clip_cur = .{ x0, y0, x1, y1 };
    wr(CLIP_LEFT_RIGHT, (x0 << 16) | @min(x1 + 1, 1023));
    wr(CLIP_LOW_HIGH_Y, (y0 << 16) | y1);
}

inline fn rgb565(rgb: u32) u32 {
    return ((rgb >> 8) & 0xf800) | ((rgb >> 5) & 0x07e0) | ((rgb >> 3) & 0x1f);
}

/// Fast fill [x, x+w) x [y, y+h) with 0xRRGGBB, into the back buffer (or the
/// front one).
pub fn fill(x: u32, y: u32, w: u32, h: u32, rgb: u32, back: bool) void {
    wr(FBZ_MODE, if (back) FBZ_DRAW_BACK else FBZ_DRAW_FRONT);
    wr(COLOR1, rgb);
    // fastfill takes the clip rect as is (no right-edge quirk).
    clip_cur = .{ 0xffff, 0, 0, 0 };
    wr(CLIP_LEFT_RIGHT, (x << 16) | (x + w));
    wr(CLIP_LOW_HIGH_Y, (y << 16) | (y + h));
    wr(FASTFILL_CMD, 0);
}

/// Copy engine pixels (0xAABBGGRR) into the back (or front) buffer through
/// the LFB: format ARGB8888 with ABGR lanes, one pixel per dword, rows 4 KB
/// apart; the card dithers nothing and drops alpha.
pub fn lfbWrite(back: bool, x: u32, y: u32, w: u32, h: u32, src: [*]const u32, stride: u32) void {
    _ = waitIdle(50);
    wr(LFB_MODE, 5 | (@as(u32, if (back) 1 else 0) << 4) | (1 << 9));
    var yy: u32 = 0;
    while (yy < h) : (yy += 1) {
        const row = (y + yy) * 1024 + x;
        const s = src + yy * stride;
        var xx: u32 = 0;
        while (xx < w) : (xx += 1) lfb[row + xx] = s[xx];
    }
    wr(LFB_MODE, 0);
}

/// One RGB565 pixel of the front buffer (LFB reads: two pixels a dword,
/// rows 2 KB apart).
pub fn lfbRead(x: u32, y: u32) u16 {
    const dw = lfb[(y * 2048 + (x & ~@as(u32, 1)) * 2) / 4];
    return @truncate(if (x & 1 != 0) dw >> 16 else dw);
}

/// Flip front and back at the next vertical retrace and wait (bounded) for
/// it to happen. DOSBox-X swaps at once.
pub fn swap() void {
    _ = waitIdle(50);
    wr(SWAPBUFFER_CMD, 1); // sync to vretrace, no extra intervals
    const t0 = arch.millis();
    while (rd(STATUS) & STATUS_SWAPS != 0) {
        if (arch.millis() - t0 >= 40) {
            waits_timed_out += 1;
            break;
        }
    }
}

// ---- textures ------------------------------------------------------------------

/// One texture in TMU0 memory: a power-of-two w x h (<= 256, aspect <= 8:1)
/// at byte address `addr`, as one LOD. The card always lays the LOD chain
/// out from texBaseAddr (LOD 0 is the 256 one), so a small texture's base is
/// set that many bytes before `addr`, wrapping inside TMU memory.
pub const Tex = struct {
    addr: u32,
    w: u16,
    h: u16,
    fmt: Format,
    lod: u5,
    tlod: u32,
    base: u32,

    pub fn bytes(w: u32, h: u32) u32 {
        return w * h * 2;
    }

    pub fn make(addr: u32, w: u32, h: u32, fmt: Format) Tex {
        const big = @max(w, h);
        const lod: u5 = @intCast(8 - std.math.log2_int(u32, big));
        const aspect: u5 = @intCast(std.math.log2_int(u32, big / @min(w, h)));
        const s_wider: u32 = if (w >= h) 1 else 0;
        const l4: u32 = @as(u32, lod) << 2;
        const tlod = l4 | (l4 << 6) | (s_wider << 20) | (@as(u32, aspect) << 21);
        // LOD 0 dims and the bytes of the LODs before ours (voodoo_emu.cpp
        // recompute_texture_params: LODs 4 and up are at least 4 texels).
        var wm: u32 = 0xff;
        var hm: u32 = 0xff;
        if (s_wider == 1) hm >>= aspect else wm >>= aspect;
        var before: u32 = 0;
        var k: u5 = 0;
        while (k < lod) : (k += 1) {
            var n = ((wm >> k) + 1) * ((hm >> k) + 1);
            if (k >= 3 and n < 4) n = 4;
            before += n * 2;
        }
        const base = (addr -% before) & (tex_mem - 1);
        return .{ .addr = addr, .w = @intCast(w), .h = @intCast(h), .fmt = fmt, .lod = lod, .tlod = tlod, .base = base };
    }
};

var bound: ?*const Tex = null;
var bound_mode: u32 = 0;

fn bind(t: *const Tex, mode: u32) void {
    const m = mode | (@as(u32, @intFromEnum(t.fmt)) << 8);
    if (bound == t and bound_mode == m) return;
    wrTmu(TEXTURE_MODE, m);
    wrTmu(T_LOD, t.tlod);
    wrTmu(TEX_BASE_ADDR, t.base >> 3);
    bound = t;
    bound_mode = m;
}

/// The bound texture cache: a texture's memory may be reused by another.
pub fn unbind() void {
    bound = null;
}

/// 4x4 ordered-dither thresholds, (i + 0.5) / 16 of one step in 1/256ths.
const bayer = [16]u32{ 8, 136, 40, 168, 200, 72, 232, 104, 56, 184, 24, 152, 248, 120, 216, 88 };

/// An 8-bit channel to `max` + 1 levels, ordered-dithered.
inline fn dither(c8: u32, max: u32, t: u32) u32 {
    return @min(max, (c8 * max * 256 / 255 + t) >> 8);
}

/// What the card shows for the RGB565 base: 5/6 bits widened by bit
/// replication. Blended tiles aim at these values, not at the 8-bit ones,
/// so a layer over paper (#F5F0E6) averages to the base tile next to it
/// instead of a 1-step tint band.
inline fn exp5(c8: u32) u32 {
    const v = c8 >> 3;
    return (v << 3) | (v >> 2);
}
inline fn exp6(c8: u32) u32 {
    const v = c8 >> 2;
    return (v << 2) | (v >> 4);
}

inline fn texel(p: u32, fmt: Format, tx: u32, ty: u32) u32 {
    const r = p & 0xff;
    const g = (p >> 8) & 0xff;
    const b = (p >> 16) & 0xff;
    const a = p >> 24;
    const t = bayer[(ty & 3) * 4 + (tx & 3)];
    return switch (fmt) {
        .rgb565 => ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3),
        // Red and blue are the base's own 5 bits; green dithers to 6-bit green.
        .argb1555 => (@as(u32, if (a >= 128) 1 else 0) << 15) | ((r >> 3) << 10) | (dither(exp6(g), 31, t) << 5) | (b >> 3),
        .argb4444 => ((a >> 4) << 12) | (dither(exp5(r), 15, t) << 8) | (dither(exp6(g), 15, t) << 4) | dither(exp5(b), 15, t),
    };
}

/// Download texels [x, x+w) x [y, y+h) of `t` from an image whose pixel
/// (tx, ty) is src[ty * stride + tx], src_w x src_h (reads past it repeat
/// the edge, so the padding a bilinear sample reaches holds the edge
/// texel). x is rounded down to even: the card takes two texels a dword.
pub fn upload(t: *const Tex, x: u32, y: u32, w: u32, h: u32, src: [*]const u32, stride: u32, src_w: u32, src_h: u32) void {
    if (src_w == 0 or src_h == 0) return;
    // Texture writes go through the current tLOD/texBaseAddr/textureMode.
    bind(t, TEX_LOCAL | TEX_CLAMP);
    _ = waitIdle(50);
    const x0 = x & ~@as(u32, 1);
    const x1 = @min(x + w, t.w);
    const y1 = @min(y + h, t.h);
    const fmt = t.fmt;
    const lodbits = @as(u32, t.lod) << 17;
    var ty = y;
    while (ty < y1) : (ty += 1) {
        const sy = @min(ty, src_h - 1);
        const row = src + sy * stride;
        const dst = (lodbits | (ty << 9)) / 4;
        var tx = x0;
        while (tx < x1) : (tx += 2) {
            const p0 = texel(row[@min(tx, src_w - 1)], fmt, tx, ty);
            const p1 = texel(row[@min(tx + 1, src_w - 1)], fmt, tx + 1, ty);
            texmem[dst + tx / 2] = p0 | (p1 << 16);
        }
    }
}

/// Smallest texture shape for w x h texels: powers of two, aspect <= 8:1.
pub fn texShape(w: u32, h: u32) [2]u32 {
    var tw = std.math.ceilPowerOfTwo(u32, @max(w, 1)) catch 256;
    var th = std.math.ceilPowerOfTwo(u32, @max(h, 1)) catch 256;
    while (tw > th * 8) th *= 2;
    while (th > tw * 8) tw *= 2;
    return .{ tw, th };
}

// ---- drawing -------------------------------------------------------------------

/// Where texel (u, v) lands: x = a*u + c*v + tx, y = b*u + d*v + ty.
pub const Affine = struct {
    a: f32 = 1,
    b: f32 = 0,
    c: f32 = 0,
    d: f32 = 1,
    tx: f32 = 0,
    ty: f32 = 0,
};

const Pt = struct { x: f32, y: f32 };

inline fn fix4(v: f32) i32 {
    return @intFromFloat(@round(v * 16.0));
}

inline fn fix18(v: f32, shift: u5) u32 {
    const s: f32 = @floatFromInt(@as(u32, 1) << shift);
    const lim: f32 = 2147483000.0;
    const x = std.math.clamp(v * s, -lim, lim);
    return @bitCast(@as(i32, @intFromFloat(@round(x))));
}

/// Texel coordinates as a plane over the screen: u = u0 + dudx*x + dudy*y.
const Plane = struct { u0: f32, dudx: f32, dudy: f32, v0: f32, dvdx: f32, dvdy: f32 };

fn tri(p: [3]Pt, pl: *const Plane, shift: u5) void {
    // Sort by y (the SST-1 wants A at the top); DOSBox-X sorts by itself.
    var v = p;
    if (v[1].y < v[0].y) std.mem.swap(Pt, &v[0], &v[1]);
    if (v[2].y < v[1].y) std.mem.swap(Pt, &v[1], &v[2]);
    if (v[1].y < v[0].y) std.mem.swap(Pt, &v[0], &v[1]);
    const ax = fix4(v[0].x);
    const ay = fix4(v[0].y);
    const bx = fix4(v[1].x);
    const by = fix4(v[1].y);
    const cx = fix4(v[2].x);
    const cy = fix4(v[2].y);
    // Values at vertex A itself; fbzColorPath bit 26 moves them to the pixel
    // centre the card starts iterating from.
    const fax = @as(f32, @floatFromInt(ax)) / 16.0;
    const fay = @as(f32, @floatFromInt(ay)) / 16.0;
    wr(VERTEX_AX, @bitCast(ax));
    wr(VERTEX_AY, @bitCast(ay));
    wr(VERTEX_BX, @bitCast(bx));
    wr(VERTEX_BY, @bitCast(by));
    wr(VERTEX_CX, @bitCast(cx));
    wr(VERTEX_CY, @bitCast(cy));
    wr(START_S, fix18(pl.u0 + pl.dudx * fax + pl.dudy * fay, shift));
    wr(START_T, fix18(pl.v0 + pl.dvdx * fax + pl.dvdy * fay, shift));
    wr(DSDX, fix18(pl.dudx, shift));
    wr(DTDX, fix18(pl.dvdx, shift));
    wr(DSDY, fix18(pl.dudy, shift));
    wr(DTDY, fix18(pl.dvdy, shift));
    // Bit 31: the sign of the area (B right of AC or left), as Glide sends it.
    const area = @as(i64, ax - bx) * @as(i64, by - cy) - @as(i64, bx - cx) * @as(i64, ay - by);
    wr(TRIANGLE_CMD, if (area < 0) 0x8000_0000 else 0);
}

/// Draw texels [u0, u0+uw) x [v0, v0+vh) of `t` through `m`, with the layer
/// opacity, clipped to the current clip rect. An axis-aligned map is also
/// clipped here (exact edges, see setClip); a rotated one relies on the
/// card's clip. `filter`: bilinear (for a scaled or fractional map).
pub fn drawImage(t: *const Tex, iu: f32, iv: f32, uw: f32, vh: f32, m: Affine, opacity: f32, blend: bool, filter: bool) void {
    drawImageClipped(t, iu, iv, uw, vh, m, opacity, blend, filter, .{ 0, 0, @floatFromInt(width), @floatFromInt(height) });
}

pub fn drawImageClipped(t: *const Tex, iu: f32, iv: f32, uw: f32, vh: f32, m: Affine, opacity: f32, blend: bool, filter: bool, clip: [4]f32) void {
    const det = m.a * m.d - m.b * m.c;
    if (@abs(det) < 1e-6 or uw <= 0 or vh <= 0) return;
    const ia = m.d / det;
    const ib = -m.b / det;
    const ic = -m.c / det;
    const id = m.a / det;
    // u = ia*(x - tx) + ic*(y - ty), v = ib*(x - tx) + id*(y - ty).
    const pl = Plane{
        .u0 = -(ia * m.tx + ic * m.ty),
        .dudx = ia,
        .dudy = ic,
        .v0 = -(ib * m.tx + id * m.ty),
        .dvdx = ib,
        .dvdy = id,
    };
    bind(t, TEX_LOCAL | TEX_CLAMP | (if (filter) TEX_BILINEAR else 0));
    const alpha: u32 = @intFromFloat(std.math.clamp(opacity, 0, 1) * 255.0 + 0.5);
    wr(COLOR0, alpha << 24);
    wr(FBZ_COLOR_PATH, FBZCP_TEXTURED);
    wr(ALPHA_MODE, if (blend or alpha < 255) ALPHA_BLEND else 0);
    wr(FBZ_MODE, FBZ_DRAW_BACK);
    const shift: u5 = 18 + @as(u5, t.lod);
    if (m.b == 0 and m.c == 0) {
        var x0 = m.a * iu + m.tx;
        var x1 = m.a * (iu + uw) + m.tx;
        var y0 = m.d * iv + m.ty;
        var y1 = m.d * (iv + vh) + m.ty;
        if (x1 < x0) std.mem.swap(f32, &x0, &x1);
        if (y1 < y0) std.mem.swap(f32, &y0, &y1);
        x0 = @max(x0, clip[0]);
        y0 = @max(y0, clip[1]);
        x1 = @min(x1, clip[2]);
        y1 = @min(y1, clip[3]);
        if (x1 <= x0 or y1 <= y0) return;
        setClip(0, 0, width, height);
        tri(.{ .{ .x = x0, .y = y0 }, .{ .x = x1, .y = y0 }, .{ .x = x0, .y = y1 } }, &pl, shift);
        tri(.{ .{ .x = x1, .y = y0 }, .{ .x = x1, .y = y1 }, .{ .x = x0, .y = y1 } }, &pl, shift);
        return;
    }
    const cx0: u32 = @intFromFloat(@max(clip[0], 0));
    const cy0: u32 = @intFromFloat(@max(clip[1], 0));
    const cx1: u32 = @intFromFloat(@min(clip[2], @as(f32, @floatFromInt(width))));
    const cy1: u32 = @intFromFloat(@min(clip[3], @as(f32, @floatFromInt(height))));
    if (cx1 <= cx0 or cy1 <= cy0) return;
    setClip(cx0, cy0, cx1, cy1);
    const p00 = Pt{ .x = m.a * iu + m.c * iv + m.tx, .y = m.b * iu + m.d * iv + m.ty };
    const p10 = Pt{ .x = m.a * (iu + uw) + m.c * iv + m.tx, .y = m.b * (iu + uw) + m.d * iv + m.ty };
    const p01 = Pt{ .x = m.a * iu + m.c * (iv + vh) + m.tx, .y = m.b * iu + m.d * (iv + vh) + m.ty };
    const p11 = Pt{ .x = m.a * (iu + uw) + m.c * (iv + vh) + m.tx, .y = m.b * (iu + uw) + m.d * (iv + vh) + m.ty };
    tri(.{ p00, p10, p01 }, &pl, shift);
    tri(.{ p10, p11, p01 }, &pl, shift);
    setClip(0, 0, width, height);
}

// ---- readback ------------------------------------------------------------------

/// The front buffer, every `step`th pixel, on port 0xE9 in fb.dumpE9's
/// format ("FB w h", "F<y>,<x>:<rrggbb...>" in 40-pixel chunks, "FB end"),
/// read back through the LFB as RGB565 and widened to 8 bits a channel.
/// tools/baremetal/e9-frame.py turns it into a PNG.
pub fn dumpE9(step: u32) void {
    if (!active) return;
    _ = waitIdle(100);
    wr(LFB_MODE, 0); // read the front buffer
    const out = struct {
        fn s(bytes: []const u8) void {
            for (bytes) |ch| arch.outb(0xe9, ch);
        }
    }.s;
    const ow = width / step;
    const oh = height / step;
    var line: [256]u8 = undefined;
    out(std.fmt.bufPrint(&line, "FB {d} {d}\n", .{ ow, oh }) catch return);
    var oy: u32 = 0;
    while (oy < oh) : (oy += 1) {
        var ox: u32 = 0;
        while (ox < ow) {
            const n = @min(40, ow - ox);
            var w: usize = (std.fmt.bufPrint(&line, "F{d},{d}:", .{ oy, ox }) catch return).len;
            for (0..n) |i| {
                const p: u32 = lfbRead((ox + @as(u32, @intCast(i))) * step, oy * step);
                const r5 = (p >> 11) & 31;
                const g6 = (p >> 5) & 63;
                const b5 = p & 31;
                const rgb = (((r5 << 3) | (r5 >> 2)) << 16) | (((g6 << 2) | (g6 >> 4)) << 8) | ((b5 << 3) | (b5 >> 2));
                const hex = "0123456789abcdef";
                inline for ([_]u5{ 20, 16, 12, 8, 4, 0 }) |sh| {
                    line[w] = hex[(rgb >> sh) & 15];
                    w += 1;
                }
            }
            line[w] = '\n';
            out(line[0 .. w + 1]);
            ox += n;
        }
    }
    out("FB end\n");
}

pub fn timeouts() u32 {
    return waits_timed_out;
}
