//! USB HID on usb_dwc2.zig: keyboards in the boot protocol (8-byte reports,
//! usages turned into PC set-1 scancodes for kbd.zig, the path virtio-input
//! takes), and pointers from their report descriptor: relative mice (moved
//! from the screen centre, clamped), absolute tablets and touch screens
//! (X/Y scaled to the framebuffer; button 1 or the digitizer's tip switch
//! is the finger). The result is the same Sample stream board.pollPointer
//! hands host.zig on QEMU virt.
const std = @import("std");
const usb = @import("usb_dwc2.zig");
const kbd = @import("kbd.zig");
const fb = @import("fb.zig");
const serial = @import("serial.zig");

pub const Sample = struct { x: i32, y: i32, down: bool };

const Field = struct { off: u16 = 0, size: u8 = 0, present: bool = false, signed: bool = false, max: i32 = 0 };
const Layout = struct {
    report_id: u8 = 0,
    x: Field = .{},
    y: Field = .{},
    btn: Field = .{},
    relative: bool = false,
};

const Kind = enum { keyboard, pointer };
const Hid = struct {
    kind: Kind,
    pipe: usb.Pipe,
    buf: [64]u8 align(64) = undefined,
    last: [8]u8 = @splat(0),
    layout: Layout = .{},
};

var hids: [4]Hid = undefined;
var nhid: usize = 0;
pub var keyboards: u32 = 0;
pub var pointers: u32 = 0;

var px: i32 = 0;
var py: i32 = 0;
var pdown = false;
var samples: [32]Sample = undefined;
var s_head: usize = 0;
var s_tail: usize = 0;

pub fn register() void {
    for (&usb.class_hooks) |*h| {
        if (h.* == null) {
            h.* = probe;
            return;
        }
    }
}

fn probe(d: *usb.Device, iface: []const u8, _: []const u8) bool {
    if (iface[5] != 3) return false; // HID
    if (nhid == hids.len) return false;
    const ifnum = iface[2];
    const proto = iface[7];
    const ep = usb.endpoint(iface, true, .interrupt) orelse return false;
    const pipe = usb.openPipe(d, ep) catch |e| {
        serial.print("usb-hid: addr {d}: {s}\n", .{ d.addr, @errorName(e) });
        return false;
    };
    const h = &hids[nhid];
    if (iface[6] == 1 and proto == 1) {
        h.* = .{ .kind = .keyboard, .pipe = pipe };
        _ = usb.control(d, 0x21, 0x0b, 0, ifnum, usb.noData()) catch {}; // SET_PROTOCOL boot
        _ = usb.control(d, 0x21, 0x0a, 0, ifnum, usb.noData()) catch {}; // SET_IDLE 0: reports on change
        nhid += 1;
        keyboards += 1;
        serial.print("usb-hid: addr {d}: boot keyboard, ep {d}, every {d} ms\n", .{ d.addr, pipe.ep, pipe.interval_ms });
        return true;
    }
    // Pointer: find X, Y and a button/tip in the report descriptor.
    const rlen = hidReportLen(iface) orelse 128;
    var rd: [512]u8 = undefined;
    const n = usb.control(d, 0x81, 6, 0x22 << 8, ifnum, rd[0..@min(rlen, rd.len)]) catch |e| {
        serial.print("usb-hid: addr {d}: report descriptor: {s}\n", .{ d.addr, @errorName(e) });
        return false;
    };
    const lay = parse(rd[0..n]);
    if (!lay.x.present or !lay.y.present) {
        serial.print("usb-hid: addr {d} iface {d}: no X/Y in {d}-byte report descriptor\n", .{ d.addr, ifnum, n });
        return false;
    }
    h.* = .{ .kind = .pointer, .pipe = pipe, .layout = lay };
    _ = usb.control(d, 0x21, 0x0a, 0, ifnum, usb.noData()) catch {}; // SET_IDLE 0
    nhid += 1;
    pointers += 1;
    if (pointers == 1) {
        px = @intCast(fb.width / 2);
        py = @intCast(fb.height / 2);
    }
    serial.print("usb-hid: addr {d}: {s} pointer (id {d}, x {d}@{d} max {d}, y {d}@{d}, button {s}), ep {d}\n", .{ d.addr, if (lay.relative) "relative" else "absolute", lay.report_id, lay.x.size, lay.x.off, lay.x.max, lay.y.size, lay.y.off, if (lay.btn.present) "yes" else "no", pipe.ep });
    return true;
}

/// wDescriptorLength of the HID descriptor's report entry.
fn hidReportLen(iface: []const u8) ?usize {
    var off: usize = iface[0];
    while (off + 9 <= iface.len and iface[off] >= 2) : (off += iface[off]) {
        if (iface[off + 1] == 4) return null;
        if (iface[off + 1] == 0x21 and iface[off + 6] == 0x22) return std.mem.readInt(u16, iface[off + 7 ..][0..2], .little);
    }
    return null;
}

/// A minimal report-descriptor walk: the first X/Y (Generic Desktop 0x30/
/// 0x31) of the first report that has them, plus button 1 or Tip Switch.
fn parse(d: []const u8) Layout {
    var l = Layout{};
    var page: u32 = 0;
    var rsize: u32 = 0;
    var rcount: u32 = 0;
    var lmin: i32 = 0;
    var lmax: i32 = 0;
    var rid: u8 = 0;
    var usages: [16]u32 = undefined;
    var nus: usize = 0;
    var umin: u32 = 0;
    var umax: u32 = 0;
    var have_range = false;
    var bit: u32 = 0; // offset inside the current report
    var bits_by_id: [256]u16 = @splat(0);
    var i: usize = 0;
    while (i < d.len) {
        const pfx = d[i];
        if (pfx == 0xfe) { // long item
            if (i + 1 >= d.len) break;
            i += 3 + d[i + 1];
            continue;
        }
        const sz: usize = switch (pfx & 3) {
            0 => 0,
            1 => 1,
            2 => 2,
            else => 4,
        };
        if (i + 1 + sz > d.len) break;
        var uv: u32 = 0;
        for (0..sz) |k| uv |= @as(u32, d[i + 1 + k]) << @intCast(k * 8);
        const sv: i32 = switch (sz) {
            1 => @as(i8, @bitCast(@as(u8, @truncate(uv)))),
            2 => @as(i16, @bitCast(@as(u16, @truncate(uv)))),
            4 => @bitCast(uv),
            else => 0,
        };
        const tag = pfx & 0xfc;
        switch (tag) {
            0x04 => page = uv, // Usage Page
            0x14 => lmin = sv,
            0x24 => lmax = if (lmin >= 0 and sv < 0 and sz < 4) @intCast(uv) else sv,
            0x74 => rsize = uv,
            0x94 => rcount = uv,
            0x84 => { // Report ID
                bits_by_id[rid] = @intCast(bit);
                rid = @truncate(uv);
                bit = bits_by_id[rid];
            },
            0x08 => if (nus < usages.len) { // Usage (with an optional page in the high half)
                usages[nus] = if (sz == 4) uv else (page << 16) | uv;
                nus += 1;
            },
            0x18 => {
                umin = if (sz == 4) uv else (page << 16) | uv;
                have_range = true;
            },
            0x28 => umax = if (sz == 4) uv else (page << 16) | uv,
            0x80 => { // Input
                const constant = uv & 1 != 0;
                const rel = uv & 4 != 0;
                var f: u32 = 0;
                while (f < rcount) : (f += 1) {
                    const usage: u32 = if (constant) 0 else if (nus > 0) usages[@min(@as(usize, f), nus - 1)] else if (have_range) umin + f else 0;
                    const at: u16 = @intCast(bit + f * rsize);
                    const fld = Field{ .off = at, .size = @intCast(@min(rsize, 32)), .present = true, .signed = lmin < 0, .max = lmax };
                    const same_report = !l.x.present or l.report_id == rid;
                    if (same_report and !constant) {
                        if (usage == 0x0001_0030 and !l.x.present) {
                            l.x = fld;
                            l.report_id = rid;
                            l.relative = rel;
                        } else if (usage == 0x0001_0031 and !l.y.present) {
                            l.y = fld;
                        } else if ((usage == 0x0009_0001 or usage == 0x000d_0042) and !l.btn.present) {
                            l.btn = fld;
                        }
                    }
                }
                bit += rcount * rsize;
                nus = 0;
                have_range = false;
            },
            0x90, 0xb0, 0xa0, 0xc0 => { // Output, Feature, Collection, End
                nus = 0;
                have_range = false;
            },
            else => {},
        }
        i += 1 + sz;
    }
    return l;
}

fn getBits(r: []const u8, f: Field) i32 {
    var v: u32 = 0;
    var b: u32 = 0;
    while (b < f.size) : (b += 1) {
        const at = @as(u32, f.off) + b;
        if (at / 8 >= r.len) break;
        if (r[at / 8] >> @intCast(at % 8) & 1 != 0) v |= @as(u32, 1) << @intCast(b);
    }
    if (f.signed and f.size > 0 and f.size < 32 and v & (@as(u32, 1) << @intCast(f.size - 1)) != 0) v |= ~((@as(u32, 1) << @intCast(f.size)) - 1);
    return @bitCast(v);
}

// ---- keyboard -------------------------------------------------------------------------

/// HID usage (0x04..0x67) -> set-1 scancode; 0x100 = E0-prefixed.
const usage_to_set1 = blk: {
    var t: [0x68]u16 = @splat(0);
    const letters = [_]u8{ 0x1e, 0x30, 0x2e, 0x20, 0x12, 0x21, 0x22, 0x23, 0x17, 0x24, 0x25, 0x26, 0x32, 0x31, 0x18, 0x19, 0x10, 0x13, 0x1f, 0x14, 0x16, 0x2f, 0x11, 0x2d, 0x15, 0x2c };
    for (letters, 0..) |sc, k| t[0x04 + k] = sc;
    for (0..9) |k| t[0x1e + k] = 0x02 + k; // 1..9
    t[0x27] = 0x0b; // 0
    const rest = [_][2]u16{
        .{ 0x28, 0x1c }, .{ 0x29, 0x01 }, .{ 0x2a, 0x0e }, .{ 0x2b, 0x0f }, .{ 0x2c, 0x39 },
        .{ 0x2d, 0x0c }, .{ 0x2e, 0x0d }, .{ 0x2f, 0x1a }, .{ 0x30, 0x1b }, .{ 0x31, 0x2b },
        .{ 0x32, 0x2b }, .{ 0x33, 0x27 }, .{ 0x34, 0x28 }, .{ 0x35, 0x29 }, .{ 0x36, 0x33 },
        .{ 0x37, 0x34 }, .{ 0x38, 0x35 }, .{ 0x39, 0x3a },
        .{ 0x44, 0x57 }, .{ 0x45, 0x58 }, .{ 0x47, 0x46 },
        .{ 0x49, 0x152 }, .{ 0x4a, 0x147 }, .{ 0x4b, 0x149 }, .{ 0x4c, 0x153 }, .{ 0x4d, 0x14f },
        .{ 0x4e, 0x151 }, .{ 0x4f, 0x14d }, .{ 0x50, 0x14b }, .{ 0x51, 0x150 }, .{ 0x52, 0x148 },
        .{ 0x53, 0x45 }, .{ 0x54, 0x135 }, .{ 0x55, 0x37 }, .{ 0x56, 0x4a }, .{ 0x57, 0x4e },
        .{ 0x58, 0x11c }, .{ 0x59, 0x4f }, .{ 0x5a, 0x50 }, .{ 0x5b, 0x51 }, .{ 0x5c, 0x4b },
        .{ 0x5d, 0x4c }, .{ 0x5e, 0x4d }, .{ 0x5f, 0x47 }, .{ 0x60, 0x48 }, .{ 0x61, 0x49 },
        .{ 0x62, 0x52 }, .{ 0x63, 0x53 }, .{ 0x64, 0x56 },
    };
    for (rest) |e| t[e[0]] = e[1];
    for (0..10) |k| t[0x3a + k] = 0x3b + k; // F1..F10
    break :blk t;
};
/// Modifier bits 0..7: LCtrl LShift LAlt LGUI RCtrl RShift RAlt RGUI.
const mod_to_set1 = [8]u16{ 0x1d, 0x2a, 0x38, 0x15b, 0x11d, 0x36, 0x138, 0x15c };

fn emit(sc: u16, release: bool) void {
    if (sc == 0) return;
    if (sc & 0x100 != 0) kbd.pushScancode(0xe0);
    kbd.pushScancode(@as(u8, @truncate(sc)) | (if (release) @as(u8, 0x80) else 0));
}

fn keyReport(h: *Hid, r: []const u8) void {
    if (r.len < 8) return;
    // Rollover error (all 0x01): ignore the report.
    if (r[2] == 1 and r[3] == 1) return;
    const old = h.last;
    for (0..8) |b| {
        const m: u8 = @as(u8, 1) << @intCast(b);
        if ((old[0] ^ r[0]) & m != 0) emit(mod_to_set1[b], r[0] & m == 0);
    }
    for (old[2..8]) |u| if (u >= 4 and u < usage_to_set1.len and std.mem.indexOfScalar(u8, r[2..8], u) == null) emit(usage_to_set1[u], true);
    for (r[2..8]) |u| if (u >= 4 and u < usage_to_set1.len and std.mem.indexOfScalar(u8, old[2..8], u) == null) emit(usage_to_set1[u], false);
    @memcpy(h.last[0..8], r[0..8]);
}

// ---- pointer --------------------------------------------------------------------------

fn pointerReport(h: *Hid, r_in: []const u8) void {
    const l = h.layout;
    var r = r_in;
    if (l.report_id != 0) {
        if (r.len == 0 or r[0] != l.report_id) return;
        r = r[1..];
    }
    const W: i32 = @intCast(fb.width);
    const H: i32 = @intCast(fb.height);
    const x = getBits(r, l.x);
    const y = getBits(r, l.y);
    if (l.relative) {
        px = std.math.clamp(px + x, 0, W - 1);
        py = std.math.clamp(py + y, 0, H - 1);
    } else {
        const mx: i64 = @max(l.x.max, 1);
        const my: i64 = @max(l.y.max, 1);
        px = @intCast(std.math.clamp(@divTrunc(@as(i64, x) * W, mx + 1), 0, W - 1));
        py = @intCast(std.math.clamp(@divTrunc(@as(i64, y) * H, my + 1), 0, H - 1));
    }
    if (l.btn.present) pdown = getBits(r, l.btn) & 1 != 0;
    const next = (s_head + 1) % samples.len;
    if (next != s_tail) {
        samples[s_head] = .{ .x = px, .y = py, .down = pdown };
        s_head = next;
    }
}

/// Collect whatever reports arrived (main loop).
pub fn poll() void {
    for (hids[0..nhid]) |*h| {
        // A few reports per call, so a burst of keys is not spread over frames.
        var k: u32 = 0;
        while (k < 4) : (k += 1) {
            const n = usb.pollIn(&h.pipe, h.buf[0..@max(h.pipe.mps, 8)]) orelse break;
            switch (h.kind) {
                .keyboard => keyReport(h, h.buf[0..n]),
                .pointer => pointerReport(h, h.buf[0..n]),
            }
        }
    }
}

pub fn pollPointer() ?Sample {
    if (s_tail == s_head) return null;
    const s = samples[s_tail];
    s_tail = (s_tail + 1) % samples.len;
    return s;
}
