//! COM1 (0x3F8) at 115200 8N1 (x86; elsewhere the arch layer's UART): the log, the panic channel, and stdout/stderr
//! of the C engine. QEMU: -serial stdio. Polled, never interrupt driven.
const std = @import("std");
const arch = @import("arch.zig");

const COM1: u16 = 0x3f8;
var ready = false;
/// Mirror every byte to the 0xE9 debug port: Bochs, QEMU -debugcon, and
/// DOSBox-X's `bochs debug port e9` (run-dosbox.sh turns it on; its log is
/// instant, while DOSBox's UART is paced at the baud rate and can wedge).
/// An unused port on real hardware.
pub var mirror_e9 = true;

pub fn init() void {
    if (comptime !arch.has_port_io) {
        // No COM1: the arch layer's UART (PL011 on aarch64).
        mirror_e9 = false;
        ready = arch.impl.uartInit();
        return;
    }
    arch.outb(COM1 + 1, 0x00); // no interrupts
    arch.outb(COM1 + 3, 0x80); // DLAB
    arch.outb(COM1 + 0, 0x01); // divisor 1 = 115200
    arch.outb(COM1 + 1, 0x00);
    arch.outb(COM1 + 3, 0x03); // 8N1
    arch.outb(COM1 + 2, 0xc7); // FIFO on, cleared
    arch.outb(COM1 + 4, 0x0b);
    // No UART answers with 0xff everywhere: probe the scratch register.
    arch.outb(COM1 + 7, 0x5a);
    ready = arch.inb(COM1 + 7) == 0x5a;
}

pub fn putc(c: u8) void {
    if (comptime !arch.has_port_io) {
        if (ready) arch.impl.uartPutc(c);
        return;
    }
    if (mirror_e9) arch.outb(0xe9, c);
    if (!ready) return;
    var spins: u32 = 0;
    while (arch.inb(COM1 + 5) & 0x20 == 0) : (spins += 1) {
        // DOSBox-X paces the UART at the real baud rate: wait it out
        // (QEMU's is always empty). The bound only guards a wedged port.
        if (spins > 50_000_000) return;
    }
    arch.outb(COM1, c);
}

/// A received byte, if any (polled): serial is the keyboard of a machine
/// with no other (aarch64 without virtio-input, a Pi with no USB driver).
pub fn getc() ?u8 {
    if (comptime !arch.has_port_io) return if (ready) arch.impl.uartGetc() else null;
    if (!ready or arch.inb(COM1 + 5) & 1 == 0) return null;
    return arch.inb(COM1);
}

pub fn write(bytes: []const u8) void {
    for (bytes) |c| {
        if (c == '\n') putc('\r');
        putc(c);
    }
}

// A std.Io.Writer with no buffer: every drain goes straight to the port.
fn drain(w: *std.Io.Writer, data: []const []const u8, splat: usize) std.Io.Writer.Error!usize {
    write(w.buffer[0..w.end]);
    w.end = 0;
    var n: usize = 0;
    for (data[0 .. data.len - 1]) |d| {
        write(d);
        n += d.len;
    }
    const last = data[data.len - 1];
    for (0..splat) |_| write(last);
    return n + last.len * splat;
}
var writer: std.Io.Writer = .{ .vtable = &.{ .drain = drain }, .buffer = &.{} };

pub fn print(comptime fmt: []const u8, args: anytype) void {
    writer.print(fmt, args) catch {};
}
