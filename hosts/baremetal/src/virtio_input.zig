//! virtio-input (QEMU's virtio-keyboard-device / virtio-tablet-device on the
//! virtio-mmio transport): evdev events in a ring of 8-byte buffers. Keys
//! become PC set-1 scancodes for kbd.zig (evdev's KEY_* numbering *is* set 1
//! for the main block; the grey keys get their E0 prefix here); the
//! tablet's absolute position + left button become one pointer sample per
//! EV_SYN, scaled to the framebuffer.
const std = @import("std");
const vm = @import("virtio_mmio.zig");
const kbd = @import("kbd.zig");
const serial = @import("serial.zig");
const fb = @import("fb.zig");

const N = 64;
const Event = extern struct { typ: u16, code: u16, value: u32 };

const Input = struct {
    dev: vm.Dev,
    q: vm.Queue(N) align(4096) = .{},
    ev: [N]Event = undefined,
    abs_max_x: u32 = 32767,
    abs_max_y: u32 = 32767,
};

var devs: [4]Input align(4096) = undefined;
var ndev: usize = 0;

// Pointer state, accumulated until EV_SYN.
var px: u32 = 0;
var py: u32 = 0;
var pdown = false;
var pdirty = false;
pub const Sample = struct { x: i32, y: i32, down: bool };
var samples: [32]Sample = undefined;
var s_head: usize = 0;
var s_tail: usize = 0;

fn absMax(d: vm.Dev, axis: u8) u32 {
    d.cfgWr8(0, 0x12); // VIRTIO_INPUT_CFG_ABS_INFO
    d.cfgWr8(1, axis);
    if (d.cfgRd8(2) < 8) return 32767;
    return @max(d.rd(0x108 + 4), 1); // virtio_input_absinfo.max
}

pub fn add(d: vm.Dev) void {
    if (ndev == devs.len) return;
    const in = &devs[ndev];
    in.* = .{ .dev = d };
    if (!d.begin()) {
        serial.print("virtio-input: {x}: FEATURES_OK refused\n", .{d.base});
        return;
    }
    in.abs_max_x = absMax(d, 0);
    in.abs_max_y = absMax(d, 1);
    if (!in.q.setup(d, 0)) {
        serial.print("virtio-input: {x}: no event queue\n", .{d.base});
        return;
    }
    for (0..N) |i| {
        in.q.desc[i] = .{ .addr = @intFromPtr(&in.ev[i]), .len = @sizeOf(Event), .flags = vm.DESC_WRITE, .next = 0 };
        in.q.push(@intCast(i));
    }
    d.ready();
    d.notify(0);
    var name: [64]u8 = undefined;
    d.cfgWr8(0, 1); // ID_NAME
    d.cfgWr8(1, 0);
    var len = @min(d.cfgRd8(2), name.len);
    for (0..len) |i| name[i] = d.cfgRd8(8 + i);
    while (len > 0 and (name[len - 1] == 0 or name[len - 1] == ' ')) len -= 1;
    serial.print("virtio-input: {x} '{s}' abs max {d}x{d}\n", .{ d.base, name[0..len], in.abs_max_x, in.abs_max_y });
    ndev += 1;
}

fn e0(code: u16) ?u8 {
    return switch (code) {
        96 => 0x1c, // KP Enter
        97 => 0x1d, // right Ctrl
        98 => 0x35, // KP /
        100 => 0x38, // right Alt
        102 => 0x47, // Home
        103 => 0x48, // Up
        104 => 0x49, // PgUp
        105 => 0x4b, // Left
        106 => 0x4d, // Right
        107 => 0x4f, // End
        108 => 0x50, // Down
        109 => 0x51, // PgDn
        110 => 0x52, // Insert
        111 => 0x53, // Delete
        else => null,
    };
}

fn key(code: u16, value: u32) void {
    // value 2 (autorepeat) is another make code, as a PS/2 keyboard sends.
    const rel: u8 = if (value == 0) 0x80 else 0;
    if (code >= 1 and code <= 88 and code != 84) {
        kbd.pushScancode(@as(u8, @intCast(code)) | rel);
    } else if (e0(code)) |sc| {
        kbd.pushScancode(0xe0);
        kbd.pushScancode(sc | rel);
    }
}

fn event(in: *Input, e: Event) void {
    switch (e.typ) {
        1 => { // EV_KEY
            if (e.code == 0x110 or e.code == 0x14a) { // BTN_LEFT, BTN_TOUCH
                pdown = e.value != 0;
                pdirty = true;
            } else if (e.code < 0x100) key(e.code, e.value);
        },
        2 => { // EV_REL (a virtio mouse; QEMU's HMP mouse_move): moves the same pointer
            const d: i32 = @bitCast(e.value);
            if (e.code == 0) px = @intCast(std.math.clamp(@as(i64, px) + d, 0, @as(i64, fb.width) - 1));
            if (e.code == 1) py = @intCast(std.math.clamp(@as(i64, py) + d, 0, @as(i64, fb.height) - 1));
            pdirty = true;
        },
        3 => { // EV_ABS
            if (e.code == 0) px = @intCast(@as(u64, e.value) * fb.width / (@as(u64, in.abs_max_x) + 1));
            if (e.code == 1) py = @intCast(@as(u64, e.value) * fb.height / (@as(u64, in.abs_max_y) + 1));
            pdirty = true;
        },
        0 => if (pdirty) { // EV_SYN
            pdirty = false;
            const next = (s_head + 1) % samples.len;
            if (next != s_tail) {
                samples[s_head] = .{ .x = @intCast(px), .y = @intCast(py), .down = pdown };
                s_head = next;
            }
        },
        else => {},
    }
}

/// Reap every device's used ring; hand the buffers straight back.
pub fn poll() void {
    for (devs[0..ndev]) |*in| {
        var any = false;
        while (in.q.pop()) |u| {
            const ev: *volatile Event = &in.ev[u.id];
            event(in, ev.*);
            in.q.push(u.id);
            any = true;
        }
        if (any) {
            in.dev.notify(0);
            in.dev.wr(0x064, in.dev.rd(0x060)); // ack, harmless when polled
        }
    }
}

pub fn pollPointer() ?Sample {
    if (s_tail == s_head) return null;
    const s = samples[s_tail];
    s_tail = (s_tail + 1) % samples.len;
    return s;
}

pub fn count() usize {
    return ndev;
}
