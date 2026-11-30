//! PS/2 mouse on the 8042 aux port, IRQ12, standard 3-byte packets. The IRQ
//! assembles packets into a queue; the host turns them into a cursor
//! position and the left button into one finger (down / move / up).
const std = @import("std");
const arch = @import("arch.zig");
const entropy = @import("entropy.zig");
const serial = @import("serial.zig");

pub const Packet = struct { dx: i16, dy: i16, buttons: u8 };

var q: [128]Packet = undefined;
var qh: u8 = 0;
var qt: u8 = 0;
var buf: [3]u8 = undefined;
var idx: u8 = 0;

fn waitWrite() void {
    var n: u32 = 0;
    while (arch.inb(0x64) & 2 != 0 and n < 100000) : (n += 1) {}
}
fn waitRead() bool {
    var n: u32 = 0;
    while (n < 100000) : (n += 1) {
        if (arch.inb(0x64) & 1 != 0) return true;
    }
    return false;
}
fn cmd(c: u8) void {
    waitWrite();
    arch.outb(0x64, c);
}
fn auxWrite(v: u8) u8 {
    cmd(0xd4);
    waitWrite();
    arch.outb(0x60, v);
    return if (waitRead()) arch.inb(0x60) else 0;
}

fn irq() void {
    const status = arch.inb(0x64);
    if (status & 1 == 0) return;
    const b = arch.inb(0x60);
    entropy.mixByte(b);
    if (idx == 0 and b & 0x08 == 0) return; // out of sync: wait for a first byte
    buf[idx] = b;
    idx += 1;
    if (idx < 3) return;
    idx = 0;
    const f = buf[0];
    if (f & 0xc0 != 0) return; // overflow: drop
    var dx: i16 = buf[1];
    var dy: i16 = buf[2];
    if (f & 0x10 != 0) dx -= 256;
    if (f & 0x20 != 0) dy -= 256;
    const h = @as(*volatile u8, &qh).*;
    const nh: u8 = @intCast((@as(usize, h) + 1) % q.len);
    if (nh == qt) return;
    q[h] = .{ .dx = dx, .dy = -dy, .buttons = f & 7 };
    @as(*volatile u8, &qh).* = nh;
}

pub fn init() void {
    cmd(0xa8); // enable aux
    cmd(0x20); // read controller config
    var cfg: u8 = if (waitRead()) arch.inb(0x60) else 0;
    // IRQ1 + IRQ12 on, set 2 -> set 1 translation on: the loader may have
    // turned any of these off (Limine leaves translation off).
    cfg |= 0x43;
    cfg &= ~@as(u8, 0x30); // keyboard + aux clocks on
    cmd(0x60);
    waitWrite();
    arch.outb(0x60, cfg);
    const a = auxWrite(0xf6); // defaults: 4 counts/mm, 100 samples/s
    // 8 counts/mm and 200 samples/s: twice the counts per hand movement and
    // smaller, more frequent packets (the defaults felt slow in DOSBox-X).
    const r0 = auxWrite(0xe8);
    const r1 = auxWrite(0x03);
    const s0 = auxWrite(0xf3);
    const s1 = auxWrite(200);
    const b = auxWrite(0xf4); // streaming on
    serial.print("mouse: ack {x} res {x} {x} rate {x} {x} stream {x}\n", .{ a, r0, r1, s0, s1, b });
    arch.setIrqHandler(12, irq);
    arch.setIrqHandler(2, struct {
        fn f() void {}
    }.f); // cascade: unmasked so slave IRQs get through
}

pub fn poll() ?Packet {
    if (qt == @as(*volatile u8, &qh).*) return null;
    const p = q[qt];
    qt = @intCast((@as(usize, qt) + 1) % q.len);
    return p;
}
