//! PS/2 keyboard, IRQ1, scancode set 1 (what the 8042 hands us with
//! translation on, the BIOS default), US layout. The IRQ only queues raw
//! bytes; poll() decodes them on the main loop into key events with the
//! engine's key names ("a", "Enter", "ArrowUp", "Escape") and Android
//! keycodes, so widgets that look at keyCode behave as on the phone.
const std = @import("std");
const arch = @import("arch.zig");
const entropy = @import("entropy.zig");

pub const Key = struct {
    name: [24]u8 = @splat(0),
    name_len: u8 = 0,
    text: [4]u8 = @splat(0),
    text_len: u8 = 0,
    code: i32 = 0, // Android keycode
    shift: bool = false,
    ctrl: bool = false,
    alt: bool = false,

    pub fn nameSlice(self: *const Key) []const u8 {
        return self.name[0..self.name_len];
    }
    pub fn textSlice(self: *const Key) []const u8 {
        return self.text[0..self.text_len];
    }
};

var ring: [256]u8 = undefined;
var head: u8 = 0; // written by the IRQ
var tail: u8 = 0;

fn irq() void {
    const sc = arch.inb(0x60);
    entropy.mixByte(sc);
    const h = @as(*volatile u8, &head).*;
    if (h +% 1 != tail) {
        ring[h] = sc;
        @as(*volatile u8, &head).* = h +% 1;
    }
}

/// Queue a set-1 scancode from the main loop (virtio-input on aarch64
/// translates evdev codes, which equal set 1 for the main block).
pub fn pushScancode(sc: u8) void {
    if (head +% 1 != tail) {
        ring[head] = sc;
        head +%= 1;
    }
}

pub fn init() void {
    // Drain anything the loader left in the output buffer.
    var n: u32 = 0;
    while (arch.inb(0x64) & 1 != 0 and n < 64) : (n += 1) _ = arch.inb(0x60);
    arch.setIrqHandler(1, irq);
}

var shift_l = false;
var shift_r = false;
var ctrl = false;
var alt = false;
var caps = false;
var ext = false;

const lower = blk: {
    var t: [0x60]u8 = @splat(0);
    const s = "\x00\x1b1234567890-=\x08\tqwertyuiop[]\n\x00asdfghjkl;'`\x00\\zxcvbnm,./\x00*\x00 ";
    for (s, 0..) |c, i| t[i] = c;
    break :blk t;
};
const upper = blk: {
    var t: [0x60]u8 = @splat(0);
    const s = "\x00\x1b!@#$%^&*()_+\x08\tQWERTYUIOP{}\n\x00ASDFGHJKL:\"~\x00|ZXCVBNM<>?\x00*\x00 ";
    for (s, 0..) |c, i| t[i] = c;
    break :blk t;
};

fn setName(k: *Key, s: []const u8) void {
    const n = @min(s.len, k.name.len);
    @memcpy(k.name[0..n], s[0..n]);
    k.name_len = @intCast(n);
}

pub fn androidCodeForChar(c: u8) i32 {
    return switch (c) {
        'a'...'z' => 29 + @as(i32, c - 'a'),
        'A'...'Z' => 29 + @as(i32, c - 'A'),
        '0'...'9' => 7 + @as(i32, c - '0'),
        ' ' => 62,
        ',' => 55,
        '.' => 56,
        '-' => 69,
        '=' => 70,
        '/' => 76,
        ';' => 74,
        '\'' => 75,
        '[' => 71,
        ']' => 72,
        '\\' => 73,
        '`' => 68,
        else => 0,
    };
}

/// Next decoded key press, or null. Releases only update modifier state.
pub fn poll() ?Key {
    while (tail != @as(*volatile u8, &head).*) {
        const sc = ring[tail];
        tail +%= 1;
        if (sc == 0xe0) {
            ext = true;
            continue;
        }
        const release = sc & 0x80 != 0;
        const code = sc & 0x7f;
        const was_ext = ext;
        ext = false;
        // modifiers
        switch (code) {
            0x2a => {
                if (!was_ext) shift_l = !release;
                continue;
            },
            0x36 => {
                shift_r = !release;
                continue;
            },
            0x1d => {
                ctrl = !release;
                continue;
            },
            0x38 => {
                alt = !release;
                continue;
            },
            else => {},
        }
        if (release) continue;
        if (code == 0x3a) {
            caps = !caps;
            continue;
        }
        var k = Key{ .shift = shift_l or shift_r, .ctrl = ctrl, .alt = alt };
        if (was_ext) {
            const named: ?struct { []const u8, i32 } = switch (code) {
                0x48 => .{ "ArrowUp", 19 },
                0x50 => .{ "ArrowDown", 20 },
                0x4b => .{ "ArrowLeft", 21 },
                0x4d => .{ "ArrowRight", 22 },
                0x47 => .{ "Home", 122 },
                0x4f => .{ "End", 123 },
                0x49 => .{ "PageUp", 92 },
                0x51 => .{ "PageDown", 93 },
                0x53 => .{ "Delete", 112 },
                0x1c => .{ "Enter", 66 },
                else => null,
            };
            const n = named orelse continue;
            setName(&k, n[0]);
            k.code = n[1];
            if (code == 0x1c) {
                k.text[0] = '\n';
                k.text_len = 1;
            }
            return k;
        }
        if (code >= lower.len) {
            // F1..F12 etc: no engine meaning yet
            continue;
        }
        const lc = lower[code];
        if (lc == 0) continue;
        switch (lc) {
            0x1b => {
                setName(&k, "Escape");
                k.code = 111;
                return k;
            },
            0x08 => {
                setName(&k, "Backspace");
                k.code = 67;
                return k;
            },
            '\t' => {
                setName(&k, "Tab");
                k.code = 61;
                k.text[0] = '\t';
                k.text_len = 1;
                return k;
            },
            '\n' => {
                setName(&k, "Enter");
                k.code = 66;
                k.text[0] = '\n';
                k.text_len = 1;
                return k;
            },
            else => {},
        }
        var c = if (k.shift) upper[code] else lc;
        if (caps and std.ascii.isAlphabetic(lc)) c = if (k.shift) lc else std.ascii.toUpper(lc);
        k.code = androidCodeForChar(lc);
        // key name: the character itself (" " is spelled by the host as "space" in hits)
        k.name[0] = c;
        k.name_len = 1;
        if (!k.ctrl) {
            k.text[0] = c;
            k.text_len = 1;
        }
        return k;
    }
    return null;
}
