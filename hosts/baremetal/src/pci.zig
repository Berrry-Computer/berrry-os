//! PCI configuration space through mechanism #1 (ports 0xCF8 address,
//! 0xCFC data): what every PC since the i430 chipsets, QEMU's i440FX and
//! DOSBox-X (when it emulates a PCI bus) answer. Bus scan at boot: every
//! function is logged (vendor:device, class, BARs, IRQ line) and kept in
//! `devices` for the drivers to look up.
const std = @import("std");
const arch = @import("arch.zig");
const serial = @import("serial.zig");

pub const Device = struct {
    bus: u8,
    dev: u5,
    func: u3,
    vendor: u16,
    device: u16,
    class: u8,
    subclass: u8,
    prog_if: u8,
    header: u8,
    bars: [6]u32,
    irq_line: u8,
    irq_pin: u8,

    /// BAR n as an I/O port base, or null when it is a memory BAR / unset.
    pub fn ioBar(d: *const Device, n: usize) ?u16 {
        const b = d.bars[n];
        if (b & 1 == 0 or b & ~@as(u32, 3) == 0) return null;
        return @truncate(b & ~@as(u32, 3));
    }
    /// BAR n as a 32-bit memory address, or null.
    pub fn memBar(d: *const Device, n: usize) ?u32 {
        const b = d.bars[n];
        if (b & 1 != 0 or b & ~@as(u32, 15) == 0) return null;
        return b & ~@as(u32, 15);
    }
    pub fn read32(d: *const Device, off: u8) u32 {
        return read(d.bus, d.dev, d.func, off);
    }
    pub fn write32(d: *const Device, off: u8, v: u32) void {
        write(d.bus, d.dev, d.func, off, v);
    }
    /// Command register: I/O space, memory space, bus master on.
    pub fn enable(d: *const Device) void {
        const cmd = d.read32(0x04);
        d.write32(0x04, (cmd & 0xffff_0000) | (cmd & 0xffff) | 0x7);
    }
};

const MAX_DEVICES = 64;
pub var devices: [MAX_DEVICES]Device = undefined;
pub var count: usize = 0;

fn address(bus: u8, dev: u5, func: u3, off: u8) u32 {
    return 0x8000_0000 | (@as(u32, bus) << 16) | (@as(u32, dev) << 11) | (@as(u32, func) << 8) | (off & 0xfc);
}

pub fn read(bus: u8, dev: u5, func: u3, off: u8) u32 {
    const was = arch.irqSave();
    defer arch.irqRestore(was);
    outl(0xcf8, address(bus, dev, func, off));
    return inl(0xcfc);
}

pub fn write(bus: u8, dev: u5, func: u3, off: u8, v: u32) void {
    const was = arch.irqSave();
    defer arch.irqRestore(was);
    outl(0xcf8, address(bus, dev, func, off));
    outl(0xcfc, v);
}

inline fn outl(port: u16, v: u32) void {
    asm volatile ("outl %[v], %[p]"
        :
        : [v] "{eax}" (v),
          [p] "{dx}" (port),
    );
}
inline fn inl(port: u16) u32 {
    return asm volatile ("inl %[p], %[v]"
        : [v] "={eax}" (-> u32),
        : [p] "{dx}" (port),
    );
}

/// Is there a mechanism #1 host bridge? Write the enable bit to 0xCF8 and
/// read it back (a machine without PCI floats the port to 0xFFFFFFFF or
/// ignores the write).
fn present() bool {
    const was = arch.irqSave();
    defer arch.irqRestore(was);
    const old = inl(0xcf8);
    outl(0xcf8, 0x8000_0000);
    const back = inl(0xcf8);
    outl(0xcf8, old);
    return back == 0x8000_0000;
}

fn className(class: u8, sub: u8) []const u8 {
    return switch (class) {
        0x01 => switch (sub) {
            0x01 => "IDE",
            0x06 => "SATA",
            else => "storage",
        },
        0x02 => "network",
        0x03 => "display",
        0x04 => switch (sub) {
            0x01 => "audio",
            0x03 => "HD audio",
            else => "multimedia",
        },
        0x06 => switch (sub) {
            0x00 => "host bridge",
            0x01 => "ISA bridge",
            0x04 => "PCI bridge",
            else => "bridge",
        },
        0x0c => switch (sub) {
            0x03 => "USB",
            0x05 => "SMBus",
            else => "serial bus",
        },
        else => "other",
    };
}

fn probe(bus: u8, dev: u5, func: u3) ?Device {
    const id = read(bus, dev, func, 0);
    const vendor: u16 = @truncate(id);
    if (vendor == 0xffff or vendor == 0) return null;
    const cls = read(bus, dev, func, 0x08);
    const hdr = read(bus, dev, func, 0x0c);
    const intr = read(bus, dev, func, 0x3c);
    var d: Device = .{
        .bus = bus,
        .dev = dev,
        .func = func,
        .vendor = vendor,
        .device = @truncate(id >> 16),
        .class = @truncate(cls >> 24),
        .subclass = @truncate(cls >> 16),
        .prog_if = @truncate(cls >> 8),
        .header = @truncate(hdr >> 16),
        .bars = @splat(0),
        .irq_line = @truncate(intr),
        .irq_pin = @truncate(intr >> 8),
    };
    if (d.header & 0x7f == 0) {
        for (0..6) |i| d.bars[i] = read(bus, dev, func, @intCast(0x10 + i * 4));
    }
    return d;
}

fn log(d: *const Device) void {
    serial.print("pci {x:0>2}:{x:0>2}.{d} {x:0>4}:{x:0>4} class {x:0>2}{x:0>2}{x:0>2} {s}", .{ d.bus, d.dev, d.func, d.vendor, d.device, d.class, d.subclass, d.prog_if, className(d.class, d.subclass) });
    for (d.bars, 0..) |b, i| {
        if (b == 0) continue;
        if (b & 1 != 0) {
            serial.print(" bar{d}=io:{x}", .{ i, b & ~@as(u32, 3) });
        } else {
            serial.print(" bar{d}=mem:{x}", .{ i, b & ~@as(u32, 15) });
        }
    }
    if (d.irq_pin != 0) serial.print(" irq={d} pin={c}", .{ d.irq_line, @as(u8, 'A' - 1 + d.irq_pin) });
    serial.write("\n");
}

/// Scan every bus/device/function once. Brute force (256 x 32 x 8 reads
/// of one dword, about 3 ms in QEMU), so a bridge's secondary bus is found
/// without walking bridges.
pub fn scan() void {
    count = 0;
    scanned = true;
    if (!present()) {
        serial.write("pci: no configuration mechanism #1 (no PCI bus)\n");
        return;
    }
    const t0 = arch.millis();
    var bus: u16 = 0;
    while (bus < 256) : (bus += 1) {
        var dev: u8 = 0;
        while (dev < 32) : (dev += 1) {
            const d0 = probe(@intCast(bus), @intCast(dev), 0) orelse continue;
            const nfunc: u8 = if (d0.header & 0x80 != 0) 8 else 1;
            var f: u8 = 0;
            while (f < nfunc) : (f += 1) {
                const d = if (f == 0) d0 else probe(@intCast(bus), @intCast(dev), @intCast(f)) orelse continue;
                log(&d);
                if (count < MAX_DEVICES) {
                    devices[count] = d;
                    count += 1;
                }
            }
        }
    }
    serial.print("pci: {d} functions in {d} ms\n", .{ count, arch.millis() - t0 });
}

pub var scanned = false;

/// scan() unless something (the display, before the engine) already did.
pub fn scanOnce() void {
    if (!scanned) scan();
}

pub fn find(vendor: u16, device: u16) ?*const Device {
    for (devices[0..count]) |*d| {
        if (d.vendor == vendor and d.device == device) return d;
    }
    return null;
}
