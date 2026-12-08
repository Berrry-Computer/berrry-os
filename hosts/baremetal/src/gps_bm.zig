//! The wine GPU stream (engine/wine/gps/) on bare metal: which executor runs
//! a Glide / D3DIM / OpenGL program's records. There is no GL thread here
//! (BerrryHost.gl_worker_post is NULL), so the executor always runs inline
//! on the guest's fiber (gps_service.c mode 3, or 2 for null).
//!
//! /vibe/gps.conf (mk-image.sh --gps NAME), first word:
//!   null    count and validate, draw nothing (the guest alone)
//!   cpu     the software rasteriser, engine/wine/gps/gps_soft.c
//!   off     no executor: Glide stops at grSstWinOpen, D3DIM/GL stay in
//!           the guest's own rasteriser
//!   auto    (and no file) cpu
//! The answer is what getenv("BERRRY_GPS") returns (libc.zig).
const std = @import("std");
const vfs = @import("vfs.zig");
const serial = @import("serial.zig");

var buf: [16:0]u8 = @splat(0);
var done = false;

pub fn mode() ?[*:0]const u8 {
    if (!done) {
        done = true;
        var name: []const u8 = "auto";
        if (vfs.lookup("/vibe/gps.conf")) |n| {
            var it = std.mem.tokenizeAny(u8, n.data, " \t\r\n");
            if (it.next()) |w| name = w;
        }
        if (std.mem.eql(u8, name, "auto")) name = "cpu";
        if (std.mem.eql(u8, name, "off")) name = "0";
        const k = @min(name.len, buf.len);
        @memcpy(buf[0..k], name[0..k]);
        buf[k] = 0;
        serial.print("gps: executor {s}\n", .{buf[0..k]});
    }
    return &buf;
}
