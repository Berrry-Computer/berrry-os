//! `zig build -Ddemo=true`: the driver bring-up screen, no engine linked.
//! Fills the panel, draws a seven-segment HH:MM:SS clock from the RTC + PIT,
//! echoes key presses to serial and moves a mouse cursor. Milestones M0/M1.
const std = @import("std");
const arch = @import("arch.zig");
const serial = @import("serial.zig");
const fb = @import("fb.zig");
const kbd = @import("kbd.zig");
const mouse = @import("mouse.zig");

const segs = [10]u7{ 0x3f, 0x06, 0x5b, 0x4f, 0x66, 0x6d, 0x7d, 0x07, 0x7f, 0x6f };

fn digit(x: u32, y: u32, d: u8) void {
    const s = segs[d];
    const w = 40;
    const h = 70;
    const t = 8;
    fb.fillRect(x, y, w, h, 255, 255, 255);
    if (s & 1 != 0) fb.fillRect(x, y, w, t, 0, 0, 0);
    if (s & 2 != 0) fb.fillRect(x + w - t, y, t, h / 2, 0, 0, 0);
    if (s & 4 != 0) fb.fillRect(x + w - t, y + h / 2, t, h / 2, 0, 0, 0);
    if (s & 8 != 0) fb.fillRect(x, y + h - t, w, t, 0, 0, 0);
    if (s & 16 != 0) fb.fillRect(x, y + h / 2, t, h / 2, 0, 0, 0);
    if (s & 32 != 0) fb.fillRect(x, y, t, h / 2, 0, 0, 0);
    if (s & 64 != 0) fb.fillRect(x, y + h / 2 - t / 2, w, t, 0, 0, 0);
}

pub fn run() void {
    fb.fill(0xf5, 0xf0, 0xe6);
    fb.fillRect(0, 0, fb.width, 40, 0, 0, 0);
    kbd.init();
    mouse.init();
    const epoch = arch.rtcEpochSeconds();
    const boot_ms = arch.millis();
    var last_sec: i64 = -1;
    var mx: i32 = @intCast(fb.width / 2);
    var my: i32 = @intCast(fb.height / 2);
    var typed: u32 = 0;
    while (true) {
        const now = epoch + @as(i64, @intCast((arch.millis() - boot_ms) / 1000));
        if (now != last_sec) {
            last_sec = now;
            const sod: u32 = @intCast(@mod(now, 86400));
            const v = [_]u32{ sod / 3600, (sod / 60) % 60, sod % 60 };
            const x0 = (fb.width - 6 * 50 - 2 * 20) / 2;
            for (v, 0..) |n, i| {
                const x = x0 + @as(u32, @intCast(i)) * 120;
                digit(x, 200, @intCast(n / 10));
                digit(x + 50, 200, @intCast(n % 10));
            }
            serial.print("tick {d} ms={d}\n", .{ sod, arch.millis() });
        }
        while (kbd.poll()) |k| {
            serial.print("key name='{s}' text='{s}' code={d} shift={} ctrl={} alt={}\n", .{ k.nameSlice(), k.textSlice(), k.code, k.shift, k.ctrl, k.alt });
            fb.fillRect(20 + (typed % 40) * 14, 400 + (typed / 40 % 10) * 14, 10, 10, 0, 0, 0);
            typed += 1;
        }
        var moved = false;
        while (mouse.poll()) |p| {
            mx = std.math.clamp(mx + p.dx, 0, @as(i32, @intCast(fb.width - 1)));
            my = std.math.clamp(my + p.dy, 0, @as(i32, @intCast(fb.height - 1)));
            if (p.buttons & 1 != 0) fb.fillRect(@intCast(mx), @intCast(my), 4, 4, 200, 0, 0);
            moved = true;
        }
        if (moved) {
            serial.print("mouse {d},{d}\n", .{ mx, my });
            fb.drawCursor(mx, my);
        }
        arch.stiHlt();
    }
}
