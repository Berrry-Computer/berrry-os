//! Linear framebuffer the loader set up (multiboot VBE info). The engine
//! renders into its own RGBA32 raster (bytes R,G,B,A); present() converts
//! rects of it into the panel's pixel layout. Also owns the mouse cursor,
//! drawn straight onto the panel and erased by re-presenting from the raster.
//!
//! The panel is either the loader's VBE memory or, with virtio-gpu
//! (virtio_gpu.zig), a guest-RAM resource the device copies from: every
//! write here grows a damage rect, and flush() hands it to `flush_hook`.
const std = @import("std");
const arch = @import("arch.zig");

pub var addr: [*]volatile u8 = undefined;
pub var pitch: u32 = 0;
pub var width: u32 = 0;
pub var height: u32 = 0;
pub var bpp: u8 = 0;
var rpos: u5 = 16;
var gpos: u5 = 8;
var bpos: u5 = 0;
pub var ok = false;
/// setup()'s arguments, so a driver that takes the panel over can restore it.
pub const Mode = struct { addr: usize, pitch: u32, width: u32, height: u32, bpp: u8, rpos: u8, gpos: u8, bpos: u8 };
pub var mode: Mode = undefined;

pub fn setup(a: usize, p: u32, w: u32, h: u32, b: u8, rp: u8, gp: u8, bp: u8) void {
    mode = .{ .addr = a, .pitch = p, .width = w, .height = h, .bpp = b, .rpos = rp, .gpos = gp, .bpos = bp };
    addr = @ptrFromInt(a);
    pitch = p;
    width = w;
    height = h;
    bpp = b;
    rpos = @intCast(rp);
    gpos = @intCast(gp);
    bpos = @intCast(bp);
    ok = (b == 32 or b == 24) and w > 0 and h > 0;
}

inline fn pack(r: u32, g: u32, b: u32) u32 {
    return (r << rpos) | (g << gpos) | (b << bpos);
}

inline fn putPixel(x: u32, y: u32, v: u32) void {
    const off = y * pitch + x * (bpp / 8);
    if (bpp == 32) {
        @as(*volatile u32, @ptrCast(@alignCast(addr + off))).* = v;
    } else {
        addr[off] = @truncate(v);
        addr[off + 1] = @truncate(v >> 8);
        addr[off + 2] = @truncate(v >> 16);
    }
}

pub fn fill(r: u8, g: u8, b: u8) void {
    fillRect(0, 0, width, height, r, g, b);
}

pub fn fillRect(x0: u32, y0: u32, w: u32, h: u32, r: u8, g: u8, b: u8) void {
    if (!ok) return;
    damage(x0, y0, @min(x0 + w, width), @min(y0 + h, height));
    const v = pack(r, g, b);
    var y = y0;
    while (y < @min(y0 + h, height)) : (y += 1) {
        var x = x0;
        while (x < @min(x0 + w, width)) : (x += 1) putPixel(x, y, v);
    }
}

/// Dump what is on the panel, every `step`th pixel, as hex RGB lines on
/// port 0xE9 only (instant in Bochs/DOSBox-X/QEMU -debugcon; the UART would
/// take a minute): "FB <w> <h>", then "F<y>,<x>:<rrggbb...>" in 40-pixel
/// chunks, then "FB end". tools/baremetal/e9-frame.py turns it into a PNG.
/// For emulators with no usable screenshot path (DOSBox-X headless).
pub fn dumpE9(step: u32) void {
    if (!ok or bpp != 32) return;
    const out = struct {
        fn s(bytes: []const u8) void {
            for (bytes) |ch| if (comptime arch.has_port_io) arch.outb(0xe9, ch) else @import("serial.zig").putc(ch);
        }
    }.s;
    const ow = width / step;
    const oh = height / step;
    var line: [256]u8 = undefined;
    out(std.fmt.bufPrint(&line, "FB {d} {d}\n", .{ ow, oh }) catch return);
    var oy: u32 = 0;
    while (oy < oh) : (oy += 1) {
        const row: [*]const volatile u32 = @ptrCast(@alignCast(addr + oy * step * pitch));
        var ox: u32 = 0;
        while (ox < ow) {
            const n = @min(40, ow - ox);
            var w: usize = (std.fmt.bufPrint(&line, "F{d},{d}:", .{ oy, ox }) catch return).len;
            for (0..n) |i| {
                const p = row[(ox + @as(u32, @intCast(i))) * step];
                const hex = "0123456789abcdef";
                inline for ([_]u5{ 20, 16, 12, 8, 4, 0 }) |sh| {
                    line[w] = hex[(p >> sh) & 15];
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

/// Copy rect (x, y, w, h) of an RGBA32 raster (rw pixels per row) to the panel.
pub fn present(raster: [*]const u32, rw: u32, rh: u32, x: u32, y: u32, w: u32, h: u32) void {
    if (!ok) return;
    const x1 = @min(@min(x + w, rw), width);
    const y1 = @min(@min(y + h, rh), height);
    damage(x, y, x1, y1);
    var yy = y;
    const fast = bpp == 32 and rpos == 16 and gpos == 8 and bpos == 0;
    while (yy < y1) : (yy += 1) {
        const src = raster + yy * rw;
        if (fast) {
            const dst: [*]volatile u32 = @ptrCast(@alignCast(addr + yy * pitch));
            var xx = x;
            while (xx < x1) : (xx += 1) {
                const p = src[xx];
                // RGBA bytes (0xAABBGGRR) -> 0x00RRGGBB
                dst[xx] = ((p & 0xff) << 16) | (p & 0xff00) | ((p >> 16) & 0xff);
            }
        } else {
            var xx = x;
            while (xx < x1) : (xx += 1) {
                const p = src[xx];
                putPixel(xx, yy, pack(p & 0xff, (p >> 8) & 0xff, (p >> 16) & 0xff));
            }
        }
    }
}

/// The whole raster to the panel, writing only pixels that differ from
/// `shadow` (what the panel shows, same layout as the raster; updated here).
/// Most frames change a fraction of the screen, and panel memory is slow to
/// write: an emulator traps every store to it (DOSBox-X spent ~half a game
/// frame here), real hardware without write-combining pays a bus cycle per
/// pixel. Comparing in RAM is cheaper than either. Returns pixels written.
pub fn presentDiff(raster: [*]const u32, shadow: [*]u32, rw: u32, rh: u32) u32 {
    if (!ok) return 0;
    const x1 = @min(rw, width);
    const y1 = @min(rh, height);
    const fast = bpp == 32 and rpos == 16 and gpos == 8 and bpos == 0;
    var changed: u32 = 0;
    var yy: u32 = 0;
    while (yy < y1) : (yy += 1) {
        const src = raster + yy * rw;
        const sh = shadow + yy * rw;
        const dst: [*]volatile u32 = @ptrCast(@alignCast(addr + yy * pitch));
        var lo: u32 = x1;
        var hi: u32 = 0;
        var xx: u32 = 0;
        while (xx < x1) : (xx += 1) {
            const p = src[xx];
            if (p == sh[xx]) continue;
            sh[xx] = p;
            changed += 1;
            if (xx < lo) lo = xx;
            hi = xx;
            if (fast) {
                dst[xx] = ((p & 0xff) << 16) | (p & 0xff00) | ((p >> 16) & 0xff);
            } else {
                putPixel(xx, yy, pack(p & 0xff, (p >> 8) & 0xff, (p >> 16) & 0xff));
            }
        }
        if (lo <= hi) damage(lo, yy, hi + 1, yy + 1);
    }
    return changed;
}

// ---- damage ---------------------------------------------------------------------

/// Set by virtio_gpu.zig: show rect (x, y, w, h) of the panel memory.
pub var flush_hook: ?*const fn (x: u32, y: u32, w: u32, h: u32) void = null;
var dmg_x0: u32 = std.math.maxInt(u32);
var dmg_y0: u32 = std.math.maxInt(u32);
var dmg_x1: u32 = 0;
var dmg_y1: u32 = 0;

/// Grow the damage rect by [x0, x1) x [y0, y1).
inline fn damage(x0: u32, y0: u32, x1: u32, y1: u32) void {
    if (x0 >= x1 or y0 >= y1) return;
    dmg_x0 = @min(dmg_x0, x0);
    dmg_y0 = @min(dmg_y0, y0);
    dmg_x1 = @max(dmg_x1, x1);
    dmg_y1 = @max(dmg_y1, y1);
}

/// End of a frame: the bounding rect of everything written since the last
/// flush goes to the device (one transfer + flush), nothing when unchanged.
/// A no-op on VBE, where the writes are already on screen.
pub fn flush() void {
    if (dmg_x1 > dmg_x0 and dmg_y1 > dmg_y0) {
        if (flush_hook) |f| f(dmg_x0, dmg_y0, dmg_x1 - dmg_x0, dmg_y1 - dmg_y0);
    }
    dmg_x0 = std.math.maxInt(u32);
    dmg_y0 = std.math.maxInt(u32);
    dmg_x1 = 0;
    dmg_y1 = 0;
}

// ---- cursor -----------------------------------------------------------------

const cursor_w = 12;
const cursor_h = 19;
// 'X' outline (black), '.' fill (white), ' ' transparent.
pub const cursor_bits = [cursor_h][]const u8{
    "X           ",
    "XX          ",
    "X.X         ",
    "X..X        ",
    "X...X       ",
    "X....X      ",
    "X.....X     ",
    "X......X    ",
    "X.......X   ",
    "X........X  ",
    "X.........X ",
    "X......XXXXX",
    "X...X..X    ",
    "X..XX..X    ",
    "X.X  X..X   ",
    "XX   X..X   ",
    "X     X..X  ",
    "      X..X  ",
    "       XX   ",
};

pub var cursor_x: i32 = -100;
pub var cursor_y: i32 = -100;

/// Set by virtio_gpu.zig: a hardware cursor, moved instead of drawn (the
/// software cursor then never touches the panel, so erase is a no-op).
pub var cursor_hook: ?*const fn (x: i32, y: i32) void = null;

pub fn drawCursor(x: i32, y: i32) void {
    if (!ok) return;
    if (cursor_hook) |move| return move(x, y);
    cursor_x = x;
    cursor_y = y;
    const black = pack(0, 0, 0);
    const white = pack(255, 255, 255);
    for (cursor_bits, 0..) |row, dy| {
        for (row, 0..) |c, dx| {
            if (c == ' ') continue;
            const px = x + @as(i32, @intCast(dx));
            const py = y + @as(i32, @intCast(dy));
            if (px < 0 or py < 0 or px >= width or py >= height) continue;
            putPixel(@intCast(px), @intCast(py), if (c == 'X') black else white);
        }
    }
    const x0: u32 = @intCast(std.math.clamp(x, 0, @as(i32, @intCast(width))));
    const y0: u32 = @intCast(std.math.clamp(y, 0, @as(i32, @intCast(height))));
    damage(x0, y0, @min(x0 + cursor_w, width), @min(y0 + cursor_h, height));
}

/// Erase the cursor by re-presenting what the raster has under it.
pub fn eraseCursor(raster: [*]const u32, rw: u32, rh: u32) void {
    if (cursor_x < -cursor_w or cursor_y < -cursor_h) return;
    const x0: u32 = @intCast(@max(cursor_x, 0));
    const y0: u32 = @intCast(@max(cursor_y, 0));
    present(raster, rw, rh, x0, y0, cursor_w, cursor_h);
    cursor_x = -100;
    cursor_y = -100;
}

pub fn cursorOverlaps(x: u32, y: u32, w: u32, h: u32) bool {
    if (cursor_x < -cursor_w) return false;
    const cx: i64 = cursor_x;
    const cy: i64 = cursor_y;
    return cx < @as(i64, x) + w and cx + cursor_w > x and cy < @as(i64, y) + h and cy + cursor_h > y;
}
