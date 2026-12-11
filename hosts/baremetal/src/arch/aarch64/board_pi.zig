//! Raspberry Pi 3 (BCM2837, -Dboard=raspi3) and Pi 4 (BCM2711,
//! -Dboard=raspi4): kernel8.img at 0x80000 from the GPU firmware, PL011
//! UART0 on GPIO 14/15, the VideoCore mailbox for the framebuffer and the
//! RAM size, the generic timer for the clock. Interrupts: the Pi 4's GIC-400;
//! the Pi 3's per-core controller (BCM2836 "local intc") at 0x40000000.
//! No RTC on either: the clock starts at the build's epoch.
//!
//! Verified on QEMU raspi3b / raspi4b only (README, docs/baremetal-berrry-os.md).
const std = @import("std");
const build_options = @import("build_options");
const serial = @import("../../serial.zig");
const fb = @import("../../fb.zig");
const fdt = @import("fdt.zig");
const common = @import("common.zig");
const cpu = @import("cpu.zig");

const pi4 = build_options.board == .raspi4;
pub const name = if (pi4) "Raspberry Pi 4 (BCM2711)" else "Raspberry Pi 3 (BCM2837)";
/// The ARM's view of the peripheral bus ("low peripheral" mode on the Pi 4).
const periph: usize = if (pi4) 0xfe00_0000 else 0x3f00_0000;
pub const uart: usize = periph + 0x20_1000;
pub const gic: ?struct { dist: usize, cpu: usize } = if (pi4) .{ .dist = 0xff84_1000, .cpu = 0xff84_2000 } else null;
pub const local_intc: ?usize = if (pi4) null else 0x4000_0000;
pub const counter_hz_fallback: u64 = if (pi4) 54_000_000 else 19_200_000;
const mbox: usize = periph + 0xb880;
const gpio: usize = periph + 0x20_0000;

pub fn isRam(pa: u64) bool {
    // Everything below the peripheral window (the Pi 4's 1 GiB+ banks
    // above 4 GiB are not mapped: the identity map stops at 4 GiB).
    return pa < periph and !(pi4 == false and pa >= 0x4000_0000);
}

const mmio = @import("../../mmio.zig");

fn delay(n: u32) void {
    var i: u32 = 0;
    while (i < n) : (i += 1) asm volatile ("nop");
}

/// UART0 (PL011) on GPIO 14/15 (ALT0), 115200 8N1 from the firmware's
/// 48 MHz UART clock (config.txt: enable_uart=1, dtoverlay=disable-bt on a
/// Pi 3/4 so UART0 is on the header pins, not the Bluetooth module).
pub fn uartInit() bool {
    mmio.w32(uart + 0x30, 0); // CR: off
    // GPIO 14, 15 -> ALT0 (FSEL1 bits 12-17)
    var sel = mmio.r32(gpio + 0x04);
    sel &= ~@as(u32, (7 << 12) | (7 << 15));
    sel |= (4 << 12) | (4 << 15);
    mmio.w32(gpio + 0x04, sel);
    if (pi4) {
        // GPIO_PUP_PDN_CNTRL_REG0: no pull on 14/15
        var p = mmio.r32(gpio + 0xe4);
        p &= ~@as(u32, (3 << 28) | (3 << 30));
        mmio.w32(gpio + 0xe4, p);
    } else {
        mmio.w32(gpio + 0x94, 0);
        delay(150);
        mmio.w32(gpio + 0x98, (1 << 14) | (1 << 15));
        delay(150);
        mmio.w32(gpio + 0x98, 0);
    }
    mmio.w32(uart + 0x44, 0x7ff); // ICR: clear all
    mmio.w32(uart + 0x24, 26); // IBRD: 48 MHz / (16 * 115200) = 26.04
    mmio.w32(uart + 0x28, 3); // FBRD
    mmio.w32(uart + 0x2c, (3 << 5) | (1 << 4)); // 8 bits, FIFO
    mmio.w32(uart + 0x38, 0); // IMSC: polled
    mmio.w32(uart + 0x30, (1 << 0) | (1 << 8) | (1 << 9)); // UARTEN TXE RXE
    return true;
}

pub fn rtcEpochSeconds() i64 {
    return 0; // no RTC; libc's clock then starts at 1970 (clock.conf can't fix that)
}

// ---- mailbox (property channel 8) --------------------------------------------------

var mb: [64]u32 align(16) = undefined;

fn mboxCall(ch: u4) bool {
    const addr: u32 = @intCast(@intFromPtr(&mb));
    cpu.cacheClean(@intFromPtr(&mb), @sizeOf(@TypeOf(mb)));
    while (mmio.r32(mbox + 0x38) & 0x8000_0000 != 0) {} // STATUS: full
    mmio.w32(mbox + 0x20, (addr & ~@as(u32, 0xf)) | ch); // WRITE
    while (true) {
        while (mmio.r32(mbox + 0x18) & 0x4000_0000 != 0) {} // STATUS: empty
        const r = mmio.r32(mbox + 0x00); // READ
        if (r & 0xf == ch and r & ~@as(u32, 0xf) == addr) break;
    }
    cpu.cacheInvalidate(@intFromPtr(&mb), @sizeOf(@TypeOf(mb)));
    const v: *volatile u32 = &mb[1];
    return v.* == 0x8000_0000;
}

fn armMemory() ?struct { base: u32, size: u32 } {
    mb = @splat(0);
    mb[0] = 8 * 4;
    mb[1] = 0;
    mb[2] = 0x0001_0005; // GET_ARM_MEMORY
    mb[3] = 8;
    mb[4] = 0;
    mb[7] = 0;
    if (!mboxCall(8)) return null;
    return .{ .base = mb[5], .size = mb[6] };
}

const FB_W = 800;
const FB_H = 600;

/// Ask the firmware for an 800x600x32 framebuffer; returns its ARM address.
fn mailboxFb() ?struct { addr: usize, pitch: u32, w: u32, h: u32, bgr: bool } {
    mb = @splat(0);
    var i: usize = 2;
    const tags = [_]u32{
        0x0004_8003, 8, 8, FB_W, FB_H, // physical size
        0x0004_8004, 8, 8, FB_W, FB_H, // virtual size
        0x0004_8009, 8, 8, 0, 0, // virtual offset
        0x0004_8005, 4, 4, 32, // depth
        0x0004_8006, 4, 4, 1, // pixel order: RGB
        0x0004_0001, 8, 8, 4096, 0, // allocate buffer (align 4096) -> addr, size
        0x0004_0008, 4, 4, 0, // pitch
        0,
    };
    for (tags) |t| {
        mb[i] = t;
        i += 1;
    }
    mb[0] = @intCast(i * 4);
    mb[1] = 0;
    if (!mboxCall(8)) return null;
    // Offsets of the answers in the request above.
    const w = mb[5];
    const h = mb[6];
    const order = mb[24];
    const bus = mb[28];
    const pitch = mb[33];
    if (bus == 0 or pitch == 0) return null;
    return .{ .addr = bus & 0x3fff_ffff, .pitch = pitch, .w = w, .h = h, .bgr = order == 0 };
}

pub fn bootParse(x0: usize) void {
    var ram_end: u64 = if (pi4) 0x3c00_0000 else 0x3c00_0000;
    if (armMemory()) |m| {
        ram_end = @as(u64, m.base) + m.size;
        serial.print("mailbox: ARM memory {x}-{x}\n", .{ m.base, ram_end });
    } else if (fdt.valid(x0)) {
        if (fdt.memory(x0)) |m| ram_end = m.base + m.size;
    } else serial.print("mailbox: no answer, assuming RAM to {x}\n", .{ram_end});
    if (fdt.valid(x0)) serial.print("dtb: {x} ({d} bytes)\n", .{ x0, fdt.totalSize(x0) });
    common.setHeapAndRoot(@intCast(ram_end));
    if (mailboxFb()) |f| {
        // The VideoCore reads the framebuffer straight from RAM: map it
        // non-cacheable so what fb.zig writes is what scans out.
        cpu.mapUncached(f.addr, f.pitch * f.h);
        // The tag names the byte order in memory: RGB (1) puts red in the
        // low byte of each little-endian word, BGR (0) the usual XRGB8888.
        // (QEMU raspi4b answers 1 and shows red at bit 0; a real Pi's
        // firmware is untested here.)
        if (f.bgr) fb.setup(f.addr, f.pitch, f.w, f.h, 32, 16, 8, 0) else fb.setup(f.addr, f.pitch, f.w, f.h, 32, 0, 8, 16);
        serial.print("mailbox fb: {d}x{d} pitch {d} at {x} ({s})\n", .{ f.w, f.h, f.pitch, f.addr, if (f.bgr) "BGR" else "RGB" });
    } else serial.print("mailbox fb: refused\n", .{});
}

/// GET_CLOCK_RATE (mailbox tag 0x00030002): 1 = EMMC, 12 = EMMC2.
fn clockRate(id: u32) u32 {
    mb = @splat(0);
    mb[0] = 8 * 4;
    mb[2] = 0x0003_0002;
    mb[3] = 8;
    mb[5] = id;
    if (!mboxCall(8)) return 0;
    return mb[6];
}

// ---- SD card (sdhci.zig) -----------------------------------------------------------

const sdhci = @import("../../sdhci.zig");
const emmc: usize = periph + 0x30_0000; // Arasan SDHCI ("EMMC")
const emmc2: usize = periph + 0x34_0000; // Pi 4 only

/// GPIO 48-53 to ALT3: the Pi 3's SD slot on the Arasan controller instead
/// of the firmware's SDHOST (QEMU switches the card with the same pins).
fn sdPins() void {
    var f4 = mmio.r32(gpio + 0x10); // 48, 49: bits 24-29
    f4 &= ~@as(u32, 0x3f << 24);
    f4 |= (7 << 24) | (7 << 27);
    mmio.w32(gpio + 0x10, f4);
    var f5 = mmio.r32(gpio + 0x14); // 50-53: bits 0-11
    f5 &= ~@as(u32, 0xfff);
    f5 |= 7 | (7 << 3) | (7 << 6) | (7 << 9);
    mmio.w32(gpio + 0x14, f5);
    if (!pi4) {
        // Pull-ups on CMD and DAT0-3 (49-53), none on CLK (48).
        mmio.w32(gpio + 0x94, 2);
        delay(150);
        mmio.w32(gpio + 0x9c, 0x1f << (49 - 32));
        delay(150);
        mmio.w32(gpio + 0x94, 0);
        mmio.w32(gpio + 0x9c, 0);
    }
}

/// The SD card as the disk behind ata.zig (called from ata.init, before
/// persist.zig looks for the data partition). Pi 4: EMMC2 when it sees a
/// card (a real Pi 4's slot), else the Arasan EMMC (where QEMU raspi4b puts
/// the -drive if=sd card). Pi 3: the Arasan EMMC.
pub fn blockInit() void {
    const t0 = cpu.millis();
    var ok = false;
    if (pi4 and sdhci.cardInserted(emmc2)) ok = sdhci.init(emmc2, clockRate(12), "emmc2");
    if (!ok) {
        sdPins();
        ok = sdhci.init(emmc, clockRate(1), "emmc");
    }
    if (!ok) {
        serial.print("sd: no card\n", .{});
        return;
    }
    sdhci.attach();
    serial.print("sd: up in {d} ms\n", .{cpu.millis() - t0});
}

// ---- USB (usb_dwc2.zig + class drivers) -------------------------------------------

const usb = @import("../../usb_dwc2.zig");
const usb_hid = @import("../../usb_hid.zig");
const usb_net = @import("../../usb_net.zig");
const dwc2: usize = periph + 0x98_0000;

/// SET_POWER_STATE (tag 0x00028001): device 3 = the USB host controller,
/// on + wait. The Pi 3's firmware leaves it off.
fn usbPower() bool {
    mb = @splat(0);
    mb[0] = 8 * 4;
    mb[2] = 0x0002_8001;
    mb[3] = 8;
    mb[5] = 3;
    mb[6] = 3;
    if (!mboxCall(8)) return false;
    return mb[6] & 1 != 0;
}

pub fn init() void {
    const t0 = cpu.millis();
    const pwr = usbPower();
    usb_hid.register();
    usb_net.register();
    if (usb.init(dwc2)) {
        serial.print("usb: up in {d} ms (power {s}), {d} devices, {d} keyboards, {d} pointers\n", .{ cpu.millis() - t0, if (pwr) "on" else "?", usb.ndev, usb_hid.keyboards, usb_hid.pointers });
    }
}

pub fn pollInput() void {
    if (usb.present) usb_hid.poll();
}

pub fn pollPointer() ?usb_hid.Sample {
    return usb_hid.pollPointer();
}
