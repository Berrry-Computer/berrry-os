//! The layer engine's compositor on a Voodoo Graphics card (voodoo.zig):
//! BerrryHost.layers_present for bare metal, the same external-presenter
//! contract iOS's Core Animation presenter follows (engine/layers/
//! layer_scene.c). The engine keeps r->base layer-free and hands over the
//! scene back to front; the card draws base + layers into its back buffer
//! and swaps.
//!
//!   - base: r->base as RGB565 texture tiles (256x256, the edges cut into
//!     power-of-two spans, spans(); 800x600 = 20 tiles, ~1000 KB). After a
//!     frame that drew into base, base is diffed against r->shadow in
//!     16-row bands and only the changed span of each band is downloaded;
//!     a layer-only frame downloads nothing for base.
//!   - layers: one texture set per (texture_serial), re-downloaded when
//!     texture_version changes, tiled at 256x256. Format per tile, from
//!     its pixels: RGB565 when opaque (no blend), ARGB1555 when alpha is
//!     only 0 or 255 (exact colours, blended), ARGB4444 otherwise (soft
//!     edges; 4 bits a channel is what the SST-1 offers with alpha, and the
//!     price of a blended card). All three are 2 bytes a texel, so a new
//!     version reuses its memory.
//!   - a swipe's incoming page points into base: drawn from the base tiles,
//!     nothing downloaded. Its white backdrop (a 1x1 texture) is a fast fill.
//!   - per-layer translate/scale (any affine map; rotation uses the card's
//!     clip), opacity (color0 alpha times texture alpha) and clip rect.
//!   - the mouse cursor is a 16x32 ARGB1555 texture drawn last.
//!
//! Texture memory is a bump allocator after the base tiles; when it runs
//! out every layer texture is dropped and the scene downloaded again, and a
//! scene that still does not fit returns 0 (the engine blends that frame
//! in software, base and all, and the card shows base).
const std = @import("std");
const arch = @import("arch.zig");
const serial = @import("serial.zig");
const voodoo = @import("voodoo.zig");
const fb = @import("fb.zig");
const c = @import("engine_c");

const MAX_ITEMS = 64;
const MAX_ENTRIES = 48;
const MAX_TILES = 40; // up to 1024 x 1024 texels per layer, cut by spans()

const Tile = struct {
    tex: voodoo.Tex,
    x: u32, // where the tile sits in its image
    y: u32,
    w: u32, // texels of the image it holds (tex.w x tex.h is padded)
    h: u32,
};

const Entry = struct {
    serial: u32 = 0,
    version: u32 = 0,
    w: u32 = 0,
    h: u32 = 0,
    used: u32 = 0,
    ntiles: u8 = 0,
    tiles: [MAX_TILES]Tile = undefined,
};

const Kind = enum { texture, base, fill };

const Item = struct {
    kind: Kind,
    entry: u8 = 0,
    ox: u32 = 0, // base: the item's image starts at base (ox, oy)
    oy: u32 = 0,
    w: u32 = 0,
    h: u32 = 0,
    m: voodoo.Affine,
    opacity: f32,
    clip: [4]f32,
    color: u32 = 0,
    filter: bool = false,
};

var base_tiles: [MAX_TILES]Tile = undefined;
var nbase: usize = 0;
var cursor_tex: voodoo.Tex = undefined;
var dyn_start: u32 = 0;
var dyn_next: u32 = 0;
var entries: [MAX_ENTRIES]Entry = @splat(.{});
var scene: [MAX_ITEMS]Item = undefined;
var nscene: usize = 0;
var frame: u32 = 0;
var ready = false;

pub var stats = struct {
    presents: u32 = 0,
    fallbacks: u32 = 0,
    evictions: u32 = 0,
    culled: u32 = 0, // items skipped because they were off screen
    tex_bytes: u64 = 0, // layer texels downloaded
    base_bytes: u64 = 0, // base texels downloaded
}{};

/// Cut one axis of an image into texture spans: 256 while at least 256 is
/// left, then the largest power of two that fits, down to a last piece
/// under 16 that is padded. 172 -> 128 + 32 + 12 (as 16), not one padded
/// 256: a 172x152 launcher tile takes 56 KB instead of 128 KB.
fn spans(len: u32, out: *[16][2]u32) usize {
    var n: usize = 0;
    var off: u32 = 0;
    while (off < len and n < out.len) {
        const rem = len - off;
        const size: u32 = if (rem >= 256) 256 else if (rem < 16) rem else std.math.floorPowerOfTwo(u32, rem);
        out[n] = .{ off, size };
        n += 1;
        off += size;
    }
    return if (off < len) 0 else n; // 0: over 16 spans (3072+ texels)
}

/// Tile a w x h image into power-of-two textures (see spans). False when
/// it needs more than MAX_TILES or the memory up to `limit`.
fn tileImage(w: u32, h: u32, out: *[MAX_TILES]Tile, n: *usize, next: *u32, limit: u32) bool {
    n.* = 0;
    var xs: [16][2]u32 = undefined;
    var ys: [16][2]u32 = undefined;
    const nx = spans(w, &xs);
    const ny = spans(h, &ys);
    if (nx == 0 or ny == 0) return false;
    for (ys[0..ny]) |ysp| {
        for (xs[0..nx]) |xsp| {
            if (n.* >= MAX_TILES) return false;
            const shape = voodoo.texShape(xsp[1], ysp[1]);
            const bytes = voodoo.Tex.bytes(shape[0], shape[1]);
            const addr = std.mem.alignForward(u32, next.*, 16);
            if (addr + bytes > limit) return false;
            next.* = addr + bytes;
            out[n.*] = .{ .tex = voodoo.Tex.make(addr, shape[0], shape[1], .rgb565), .x = xsp[0], .y = ysp[0], .w = xsp[1], .h = ysp[1] };
            n.* += 1;
        }
    }
    return true;
}

/// After voodoo.init: lay out the base tiles and the cursor.
pub fn init() bool {
    if (!voodoo.active) return false;
    var next: u32 = 0;
    if (!tileImage(voodoo.width, voodoo.height, &base_tiles, &nbase, &next, voodoo.tex_mem)) {
        serial.write("voodoo: base does not fit texture memory; compositor off\n");
        return false;
    }
    next = std.mem.alignForward(u32, next, 16);
    cursor_tex = voodoo.Tex.make(next, 16, 32, .argb1555);
    next += voodoo.Tex.bytes(16, 32);
    var px: [16 * 32]u32 = @splat(0);
    for (fb.cursor_bits, 0..) |row, y| {
        for (row, 0..) |ch, x| {
            px[y * 16 + x] = switch (ch) {
                'X' => 0xff000000,
                '.' => 0xffffffff,
                else => 0,
            };
        }
    }
    voodoo.upload(&cursor_tex, 0, 0, 16, 32, &px, 16, 16, 32);
    dyn_start = next;
    dyn_next = next;
    ready = true;
    serial.print("voodoo: compositor on, base {d} tiles, {d} KB of TMU0 free for layers\n", .{ nbase, (voodoo.tex_mem - dyn_start) / 1024 });
    return true;
}

pub fn on() bool {
    return ready;
}

fn resetTextures() void {
    for (&entries) |*e| e.* = .{};
    dyn_next = dyn_start;
    voodoo.unbind();
    stats.evictions += 1;
}

fn classify(px: [*]const u32, stride: u32, w: u32, h: u32) voodoo.Format {
    var binary = true;
    var y: u32 = 0;
    while (y < h) : (y += 1) {
        const row = px + y * stride;
        var x: u32 = 0;
        while (x < w) : (x += 1) {
            const a = row[x] >> 24;
            if (a == 255) continue;
            if (a != 0) return .argb4444;
            binary = false;
        }
    }
    return if (binary) .rgb565 else .argb1555;
}

/// Download one image's tiles, each in its own format.
fn fillEntry(e: *Entry, px: [*]const u32, w: u32) void {
    for (e.tiles[0..e.ntiles]) |*t| {
        const src = px + t.y * w + t.x;
        const fmt = classify(src, w, t.w, t.h);
        t.tex = voodoo.Tex.make(t.tex.addr, t.tex.w, t.tex.h, fmt);
        voodoo.upload(&t.tex, 0, 0, t.tex.w, t.tex.h, src, w, t.w, t.h);
        stats.tex_bytes += voodoo.Tex.bytes(t.tex.w, t.tex.h);
    }
    voodoo.unbind();
}

/// The entry for (serial, version), downloaded if new. null: out of memory.
fn entryFor(it: *const c.LayerSceneItem) ?u8 {
    const w: u32 = @intCast(it.tex_w);
    const h: u32 = @intCast(it.tex_h);
    const px: [*]const u32 = @ptrCast(it.pixels);
    var free: ?usize = null;
    var oldest: usize = 0;
    for (&entries, 0..) |*e, i| {
        if (e.serial == 0) {
            if (free == null) free = i;
            continue;
        }
        if (e.used < entries[oldest].used) oldest = i;
        if (e.serial != it.texture_serial) continue;
        e.used = frame;
        if (e.version != it.texture_version or e.w != w or e.h != h) {
            if (e.w != w or e.h != h) {
                // New size: new memory (the old block is left until a reset).
                var next = dyn_next;
                var n: usize = 0;
                if (!tileImage(w, h, &e.tiles, &n, &next, voodoo.tex_mem)) return null;
                dyn_next = next;
                e.ntiles = @intCast(n);
                e.w = w;
                e.h = h;
            }
            e.version = it.texture_version;
            fillEntry(e, px, w);
        }
        return @intCast(i);
    }
    // A slot: a free one, else the least recently used one not in this frame.
    const slot = free orelse blk: {
        if (entries[oldest].used == frame) return null;
        break :blk oldest;
    };
    const e = &entries[slot];
    var next = dyn_next;
    var n: usize = 0;
    if (!tileImage(w, h, &e.tiles, &n, &next, voodoo.tex_mem)) return null;
    dyn_next = next;
    e.* = .{ .serial = it.texture_serial, .version = it.texture_version, .w = w, .h = h, .used = frame, .ntiles = @intCast(n), .tiles = e.tiles };
    fillEntry(e, px, w);
    return @intCast(slot);
}

fn near(a: f32, b: f32) bool {
    return @abs(a - b) < 0.001;
}

/// One scene item to an Item (downloading its texture). false: out of
/// texture memory.
fn takeItem(r: *const c.Runner, it: *const c.LayerSceneItem, out: *Item) ?bool {
    const W: f32 = @floatFromInt(voodoo.width);
    const H: f32 = @floatFromInt(voodoo.height);
    if (it.opacity <= 0.001 or it.pixels == null or it.gl_surface != 0 or it.tex_w <= 0 or it.tex_h <= 0) return null;
    const tw: u32 = @intCast(it.tex_w);
    const th: u32 = @intCast(it.tex_h);
    // The map is in layer pixels; textures may be a different size.
    const lw: f32 = @floatFromInt(if (it.layer_w > 0) it.layer_w else it.tex_w);
    const lh: f32 = @floatFromInt(if (it.layer_h > 0) it.layer_h else it.tex_h);
    const sx = lw / @as(f32, @floatFromInt(tw));
    const sy = lh / @as(f32, @floatFromInt(th));
    const m = voodoo.Affine{ .a = it.a * sx, .b = it.b * sx, .c = it.c * sy, .d = it.d * sy, .tx = it.tx, .ty = it.ty };
    var clip = [4]f32{ 0, 0, W, H };
    if (it.clipped != 0) {
        clip[0] = @max(clip[0], @as(f32, @floatFromInt(it.clip[0])));
        clip[1] = @max(clip[1], @as(f32, @floatFromInt(it.clip[1])));
        clip[2] = @min(clip[2], @as(f32, @floatFromInt(it.clip[2])));
        clip[3] = @min(clip[3], @as(f32, @floatFromInt(it.clip[3])));
    }
    if (clip[2] <= clip[0] or clip[3] <= clip[1]) return null;
    // Off screen (a prefetched page parked beside the visible one): nothing
    // to draw, so no texture memory either. It is downloaded when it moves in.
    {
        const fw: f32 = @floatFromInt(tw);
        const fh: f32 = @floatFromInt(th);
        const xs = [4]f32{ m.tx, m.a * fw + m.tx, m.c * fh + m.tx, m.a * fw + m.c * fh + m.tx };
        const ys = [4]f32{ m.ty, m.b * fw + m.ty, m.d * fh + m.ty, m.b * fw + m.d * fh + m.ty };
        const x0 = @min(@min(xs[0], xs[1]), @min(xs[2], xs[3]));
        const x1 = @max(@max(xs[0], xs[1]), @max(xs[2], xs[3]));
        const y0 = @min(@min(ys[0], ys[1]), @min(ys[2], ys[3]));
        const y1 = @max(@max(ys[0], ys[1]), @max(ys[2], ys[3]));
        if (x1 <= clip[0] or x0 >= clip[2] or y1 <= clip[1] or y0 >= clip[3]) {
            stats.culled += 1;
            return null;
        }
    }
    const filter = !(near(m.a, 1) and near(m.d, 1) and m.b == 0 and m.c == 0);
    out.* = .{ .kind = .texture, .m = m, .opacity = @min(it.opacity, 1.0), .clip = clip, .w = tw, .h = th, .filter = filter };

    const p = @intFromPtr(it.pixels);
    const b0 = @intFromPtr(r.base);
    const bw: u32 = @intCast(r.width);
    const bh: u32 = @intCast(r.height);
    if (p >= b0 and p < b0 + @as(usize, bw) * bh * 4) {
        const off: u32 = @intCast((p - b0) / 4);
        out.kind = .base;
        out.ox = off % bw;
        out.oy = off / bw;
        if (out.oy + th > bh or out.ox + tw > bw) return null;
        return true;
    }
    if (tw == 1 and th == 1) {
        const px = it.pixels[0];
        if (px >> 24 == 255 and m.b == 0 and m.c == 0 and out.opacity >= 0.999) {
            out.kind = .fill;
            out.color = ((px & 0xff) << 16) | (px & 0xff00) | ((px >> 16) & 0xff);
            return true;
        }
    }
    out.entry = entryFor(it) orelse return false;
    return true;
}

/// BerrryHost.layers_present: keep the scene (textures downloaded now,
/// while the pixels are the engine's current ones); host.zig draws it at
/// the next present. (NULL, 0) takes the layers down.
pub fn present(rp: ?*c.Runner, items: [*c]const c.LayerSceneItem, count: c_int) callconv(.c) c_int {
    if (!ready) return 0;
    dirty = true;
    if (items == null or count <= 0) {
        nscene = 0;
        return 1;
    }
    const r = rp orelse return 0;
    const n: usize = @intCast(count);
    if (n > MAX_ITEMS) {
        stats.fallbacks += 1;
        nscene = 0;
        return 0;
    }
    const t0 = arch.micros();
    defer upload_us += arch.micros() - t0;
    frame +%= 1;
    var attempt: u32 = 0;
    while (attempt < 2) : (attempt += 1) {
        var k: usize = 0;
        var ok = true;
        for (items[0..n]) |*it| {
            const got = takeItem(r, it, &scene[k]) orelse continue;
            if (!got) {
                ok = false;
                break;
            }
            k += 1;
        }
        if (ok) {
            nscene = k;
            stats.presents += 1;
            return 1;
        }
        resetTextures();
    }
    stats.fallbacks += 1;
    if (stats.fallbacks < 8 or stats.fallbacks % 100 == 0)
        serial.print("voodoo: scene of {d} items does not fit {d} KB of textures; software frame ({d} so far)\n", .{ n, (voodoo.tex_mem - dyn_start) / 1024, stats.fallbacks });
    if (stats.fallbacks == 1) {
        // What did not fit, once: texture size, where it lands, its texture.
        for (items[0..n], 0..) |*it, i| {
            serial.print("voodoo:   item {d}: tex {d}x{d} layer {d}x{d} at {d},{d} serial {d} opacity {d}%\n", .{
                i,                                              it.tex_w,                      it.tex_h, it.layer_w, it.layer_h,
                @as(i32, @intFromFloat(it.tx)),                 @as(i32, @intFromFloat(it.ty)), it.texture_serial,
                @as(u32, @intFromFloat(@min(it.opacity, 1.0) * 100)),
            });
        }
    }
    nscene = 0;
    return 0;
}

pub var dirty = true;
/// Set by host.zig when r.base may have changed since the last composite.
pub var base_dirty = true;
var upload_us: u64 = 0;

fn drawTiles(tiles: []const Tile, ox: u32, oy: u32, w: u32, h: u32, m: voodoo.Affine, opacity: f32, filter: bool, clip: [4]f32) void {
    for (tiles) |*t| {
        const x0 = @max(ox, t.x);
        const y0 = @max(oy, t.y);
        const x1 = @min(ox + w, t.x + t.w);
        const y1 = @min(oy + h, t.y + t.h);
        if (x1 <= x0 or y1 <= y0) continue;
        // Item texel (u, v) = tile texel (u + ox - t.x, v + oy - t.y).
        const dx: f32 = @as(f32, @floatFromInt(t.x)) - @as(f32, @floatFromInt(ox));
        const dy: f32 = @as(f32, @floatFromInt(t.y)) - @as(f32, @floatFromInt(oy));
        var mt = m;
        mt.tx = m.tx + m.a * dx + m.c * dy;
        mt.ty = m.ty + m.b * dx + m.d * dy;
        const blend = t.tex.fmt != .rgb565;
        voodoo.drawImageClipped(&t.tex, @floatFromInt(x0 - t.x), @floatFromInt(y0 - t.y), @floatFromInt(x1 - x0), @floatFromInt(y1 - y0), mt, opacity, blend, filter, clip);
    }
}

/// Download what changed in base since the last present.
fn syncBase(r: *c.Runner) u32 {
    // Our own word compare against r.shadow, in bands of BAND rows: the
    // engine's diff_shadow memcmps each row, and memcmp here is bytewise.
    const W: u32 = @intCast(r.width);
    const Hh: u32 = @intCast(r.height);
    const base: [*]const u32 = @ptrCast(r.base);
    const sh: ?[*]u32 = if (r.shadow != null) @ptrCast(r.shadow) else null;
    const BAND = 16;
    var px: u32 = 0;
    var y: u32 = 0;
    while (y < Hh) : (y += BAND) {
        const ye = @min(y + BAND, Hh);
        var x0: u32 = W;
        var x1: u32 = 0;
        var yy = y;
        while (yy < ye) : (yy += 1) {
            const row = base + yy * W;
            if (sh != null and base_synced) {
                const srow = sh.? + yy * W;
                var xx: u32 = 0;
                while (xx < W) : (xx += 1) {
                    if (row[xx] == srow[xx]) continue;
                    srow[xx] = row[xx];
                    if (xx < x0) x0 = xx;
                    if (xx >= x1) x1 = xx + 1;
                }
            } else {
                if (sh) |s| @memcpy(s[yy * W .. yy * W + W], row[0..W]);
                x0 = 0;
                x1 = W;
            }
        }
        if (x1 <= x0) continue;
        for (base_tiles[0..nbase]) |*t| {
            const tx0 = @max(x0, t.x);
            const ty0 = @max(y, t.y);
            const tx1 = @min(x1, t.x + t.w);
            const ty1 = @min(ye, t.y + t.h);
            if (tx1 <= tx0 or ty1 <= ty0) continue;
            voodoo.upload(&t.tex, tx0 - t.x, ty0 - t.y, tx1 - tx0, ty1 - ty0, base + t.y * W + t.x, W, t.w, t.h);
            stats.base_bytes += (tx1 - tx0) * (ty1 - ty0) * 2;
            px += (tx1 - tx0) * (ty1 - ty0);
        }
    }
    base_synced = true;
    return px;
}
/// false until the first full download (the tiles start as garbage).
var base_synced = false;

pub const Timing = struct { base_us: u64, draw_us: u64, base_px: u32 };

/// Draw base + scene + cursor into the back buffer and swap. base_us: the
/// base diff and download; draw_us: the scene's downloads (since the last
/// composite) plus drawing and the swap.
pub fn composite(r: *c.Runner, cursor_x: i32, cursor_y: i32) Timing {
    const t0 = arch.micros();
    // Diffing 800x600 against the shadow costs ~60 ms under DOSBox-X: only
    // after a frame that drew into base (a render or a software layer frame).
    const base_px = if (base_dirty) syncBase(r) else 0;
    base_dirty = false;
    const t1 = arch.micros();
    const W: f32 = @floatFromInt(voodoo.width);
    const H: f32 = @floatFromInt(voodoo.height);
    const screen = [4]f32{ 0, 0, W, H };
    // An opaque fill over the whole screen (a full-height swipe's backdrop)
    // hides base and everything before it.
    var first: usize = 0;
    var draw_base = true;
    for (scene[0..nscene], 0..) |*it, i| {
        if (it.kind == .fill and it.clip[0] <= 0 and it.clip[1] <= 0 and it.clip[2] >= W and it.clip[3] >= H) {
            const x0 = it.m.tx;
            const y0 = it.m.ty;
            if (x0 <= it.clip[0] and y0 <= it.clip[1] and x0 + it.m.a >= it.clip[2] and y0 + it.m.d >= it.clip[3]) {
                first = i;
                draw_base = false;
            }
        }
    }
    if (draw_base) drawTiles(base_tiles[0..nbase], 0, 0, voodoo.width, voodoo.height, .{}, 1.0, false, screen);
    for (scene[first..nscene]) |*it| {
        switch (it.kind) {
            .fill => {
                var x0 = @max(it.m.tx, it.clip[0]);
                var y0 = @max(it.m.ty, it.clip[1]);
                const x1 = @min(it.m.tx + it.m.a, it.clip[2]);
                const y1 = @min(it.m.ty + it.m.d, it.clip[3]);
                x0 = @round(x0);
                y0 = @round(y0);
                if (x1 <= x0 or y1 <= y0) continue;
                const ix: u32 = @intFromFloat(x0);
                const iy: u32 = @intFromFloat(y0);
                voodoo.fill(ix, iy, @as(u32, @intFromFloat(@round(x1))) - ix, @as(u32, @intFromFloat(@round(y1))) - iy, it.color, true);
            },
            .base => drawTiles(base_tiles[0..nbase], it.ox, it.oy, it.w, it.h, it.m, it.opacity, it.filter, it.clip),
            .texture => {
                const e = &entries[it.entry];
                drawTiles(e.tiles[0..e.ntiles], 0, 0, it.w, it.h, it.m, it.opacity, it.filter, it.clip);
            },
        }
    }
    if (cursor_x >= 0 and cursor_y >= 0)
        voodoo.drawImage(&cursor_tex, 0, 0, 12, 19, .{ .tx = @floatFromInt(cursor_x), .ty = @floatFromInt(cursor_y) }, 1.0, true, false);
    voodoo.swap();
    dirty = false;
    const t2 = arch.micros();
    const up = upload_us;
    upload_us = 0;
    return .{ .base_us = t1 - t0, .draw_us = t2 - t1 + up, .base_px = base_px };
}
