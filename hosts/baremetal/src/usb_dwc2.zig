//! USB host on the Synopsys DesignWare OTG core (DWC2): the Raspberry Pi
//! 3's only USB controller (behind the LAN9514 hub on a Pi 3B/3B+) and the
//! Pi 4's USB-C port; QEMU raspi3b/raspi4b model it (hw/usb/hcd-dwc2.c,
//! host mode, internal DMA only). Polled, no IRQ.
//!
//! What is here: core reset into host mode, the root port (power, reset,
//! speed), control transfers on channel 0, enumeration (address, device and
//! configuration descriptors, SET_CONFIGURATION), USB hubs (ports powered,
//! reset, children enumerated once at boot: no hot plug), and for class
//! drivers a non-blocking IN pipe (interrupt/bulk, one channel each) and a
//! blocking OUT. Class drivers: usb_hid.zig (boot keyboard, mouse, tablet
//! and touch screens by their report descriptor), usb_net.zig (CDC-ECM).
//!
//! Split transactions (a low/full-speed device behind a high-speed hub,
//! i.e. every keyboard on a real Pi 3B) are written from the DWC2 databook
//! but QEMU never exercises them: its hub is full speed.
const std = @import("std");
const mmio = @import("mmio.zig");
const arch = @import("arch.zig");
const serial = @import("serial.zig");

var base: usize = 0;

// Core registers
const GAHBCFG = 0x008;
const GUSBCFG = 0x00c;
const GRSTCTL = 0x010;
const GINTSTS = 0x014;
const GRXFSIZ = 0x024;
const GNPTXFSIZ = 0x028;
const GSNPSID = 0x040;
const GHWCFG2 = 0x048;
const HPTXFSIZ = 0x100;
const HCFG = 0x400;
const HFNUM = 0x408;
const HPRT = 0x440;
const PCGCCTL = 0xe00;
fn chReg(ch: u32, off: usize) usize {
    return 0x500 + @as(usize, ch) * 0x20 + off;
}
const HCCHAR = 0x00;
const HCSPLT = 0x04;
const HCINT = 0x08;
const HCINTMSK = 0x0c;
const HCTSIZ = 0x10;
const HCDMA = 0x14;

// HCINT
const XFERCOMPL: u32 = 1 << 0;
const CHHLTD: u32 = 1 << 1;
const AHBERR: u32 = 1 << 2;
const STALL: u32 = 1 << 3;
const NAK: u32 = 1 << 4;
const ACK: u32 = 1 << 5;
const NYET: u32 = 1 << 6;
const XACTERR: u32 = 1 << 7;
const BBLERR: u32 = 1 << 8;
const FRMOVRUN: u32 = 1 << 9;
const DTGLERR: u32 = 1 << 10;

// PIDs in HCTSIZ
pub const DATA0: u2 = 0;
pub const DATA1: u2 = 2;
const SETUP_PID: u2 = 3;

pub const Speed = enum(u2) { high = 0, full = 1, low = 2 };
pub const EpType = enum(u2) { control = 0, iso = 1, bulk = 2, interrupt = 3 };

pub inline fn rd(off: usize) u32 {
    return mmio.r32(base + off);
}
pub inline fn wr(off: usize, v: u32) void {
    mmio.w32(base + off, v);
}

fn delayMs(ms: u64) void {
    const t0 = arch.millis();
    while (arch.millis() - t0 < ms) asm volatile ("yield");
}

pub const Error = error{ Timeout, Stall, Nak, XactErr, Babble, NoDevice, NoChannel, TooMany, Short, BadDescriptor };

/// A device on the bus (address, speed, where its transaction translator is).
pub const Device = struct {
    addr: u7 = 0,
    speed: Speed = .full,
    mps0: u16 = 8,
    /// For split transactions: the nearest high-speed hub's address and
    /// the port under it (0 = none needed).
    tt_hub: u7 = 0,
    tt_port: u7 = 0,
    vid: u16 = 0,
    pid: u16 = 0,
    class: u8 = 0,
    config: [512]u8 align(64) = undefined,
    config_len: usize = 0,
};

pub var devices: [16]Device = undefined;
pub var ndev: usize = 0;
var next_addr: u7 = 1;
pub var present = false;
var nchan: u32 = 8;
var chan_used: u32 = 1; // channel 0: control
pub var stats = struct { transfers: u32 = 0, naks: u32 = 0, errors: u32 = 0 }{};

/// The bus address the DWC2's DMA master sees for a kernel pointer: the
/// VideoCore's uncached alias of the low 1 GiB (QEMU's "dwc2" address
/// space maps it the same way).
fn busAddr(p: usize) u32 {
    return @intCast((arch.physAddr(p) & 0x3fff_ffff) | 0xc000_0000);
}

fn cacheClean(p: usize, n: usize) void {
    if (comptime arch.is_aarch64) arch.impl.cacheClean(p, n);
}
fn cacheInvalidate(p: usize, n: usize) void {
    if (comptime arch.is_aarch64) arch.impl.cacheInvalidate(p, n);
}

// ---- core bring-up --------------------------------------------------------------------

fn coreReset() bool {
    var t0 = arch.millis();
    while (rd(GRSTCTL) & (1 << 31) == 0) { // AHB idle
        if (arch.millis() - t0 > 100) return false;
    }
    wr(GRSTCTL, 1); // CSftRst
    t0 = arch.millis();
    while (rd(GRSTCTL) & 1 != 0) {
        if (arch.millis() - t0 > 100) return false;
    }
    delayMs(10);
    return true;
}

fn flushFifos() void {
    wr(GRSTCTL, (0x10 << 6) | (1 << 5)); // all TX FIFOs
    var t0 = arch.millis();
    while (rd(GRSTCTL) & (1 << 5) != 0 and arch.millis() - t0 < 10) {}
    wr(GRSTCTL, 1 << 4); // RX FIFO
    t0 = arch.millis();
    while (rd(GRSTCTL) & (1 << 4) != 0 and arch.millis() - t0 < 10) {}
}

/// HPRT with the write-1-to-clear bits (connect/enable/overcurrent change
/// and the enable bit itself) masked off, so a read-modify-write keeps them.
fn hprtBase() u32 {
    return rd(HPRT) & ~@as(u32, (1 << 1) | (1 << 2) | (1 << 3) | (1 << 5));
}

/// Bring up the controller at `b` and enumerate everything on its port.
/// `class_cb` is called for every configured device (class drivers).
pub fn init(b: usize) bool {
    base = b;
    const id = rd(GSNPSID);
    if (id & 0xffff_f000 != 0x4f54_2000 and id & 0xffff_f000 != 0x4f54_3000 and id & 0xffff_f000 != 0x4f54_4000) {
        serial.print("usb: no DWC2 at {x} (id {x})\n", .{ b, id });
        return false;
    }
    wr(GAHBCFG, 0); // global IRQ off; we poll
    if (!coreReset()) {
        serial.print("usb: core reset timeout\n", .{});
        return false;
    }
    // Host mode, forced (the Pi 4's port is OTG).
    var u = rd(GUSBCFG);
    u &= ~@as(u32, 1 << 30);
    u |= 1 << 29;
    wr(GUSBCFG, u);
    delayMs(50);
    wr(PCGCCTL, 0);
    nchan = ((rd(GHWCFG2) >> 14) & 0xf) + 1;
    // FIFOs (words): RX 1024, non-periodic TX 1024, periodic TX 1024.
    wr(GRXFSIZ, 1024);
    wr(GNPTXFSIZ, (1024 << 16) | 1024);
    wr(HPTXFSIZ, (1024 << 16) | 2048);
    flushFifos();
    wr(GAHBCFG, 1 << 5); // DMA on, IRQ line off
    // Halt every channel the firmware might have left running.
    for (0..nchan) |c| {
        const ch: u32 = @intCast(c);
        wr(chReg(ch, HCINTMSK), 0x7ff);
        wr(chReg(ch, HCINT), 0xffff_ffff);
        if (rd(chReg(ch, HCCHAR)) & (1 << 31) != 0) wr(chReg(ch, HCCHAR), (rd(chReg(ch, HCCHAR)) & ~@as(u32, 1 << 31)) | (1 << 30));
    }
    // Root port: power, wait for a device, reset.
    wr(HPRT, hprtBase() | (1 << 12));
    var t0 = arch.millis();
    while (rd(HPRT) & 1 == 0) {
        if (arch.millis() - t0 > 600) {
            serial.print("usb: DWC2 {x} host mode, {d} channels, nothing on the port\n", .{ id, nchan });
            present = true;
            return true;
        }
    }
    delayMs(100); // debounce
    wr(HPRT, hprtBase() | (1 << 8));
    delayMs(60);
    wr(HPRT, hprtBase() & ~@as(u32, 1 << 8));
    t0 = arch.millis();
    while (rd(HPRT) & (1 << 2) == 0) {
        if (arch.millis() - t0 > 200) {
            serial.print("usb: root port never enabled (hprt {x})\n", .{rd(HPRT)});
            return false;
        }
    }
    wr(HPRT, rd(HPRT) & ~@as(u32, 1 << 2)); // ack the change bits (not PrtEna)
    delayMs(20);
    const speed: Speed = @enumFromInt(@as(u2, @truncate(rd(HPRT) >> 17)));
    present = true;
    serial.print("usb: DWC2 {x} host mode, {d} channels, root port: {s} speed device\n", .{ id, nchan, @tagName(speed) });
    _ = enumerate(speed, 0, 0, 0) catch |e| serial.print("usb: root device: {s}\n", .{@errorName(e)});
    return true;
}

// ---- transfers ------------------------------------------------------------------------

/// One endpoint as a channel sees it.
pub const Pipe = struct {
    dev: *Device,
    ep: u4,
    in: bool,
    typ: EpType,
    mps: u16,
    toggle: u2 = DATA0,
    ch: u32 = 0,
    interval_ms: u32 = 10,
    // async IN state
    busy: bool = false,
    req_len: u32 = 0,
    last_ms: u64 = 0,
    split_phase: u1 = 0,
};

fn needSplit(d: *const Device) bool {
    return d.speed != .high and d.tt_hub != 0;
}

fn program(p: *Pipe, buf_addr: usize, len: u32, pid: u2, complete_split: bool) void {
    const ch = p.ch;
    const d = p.dev;
    const pkts: u32 = if (len == 0) 1 else (len + p.mps - 1) / p.mps;
    wr(chReg(ch, HCINT), 0xffff_ffff);
    wr(chReg(ch, HCINTMSK), 0x7ff);
    if (needSplit(d)) {
        wr(chReg(ch, HCSPLT), (1 << 31) | (3 << 14) | (if (complete_split) @as(u32, 1 << 16) else 0) | (@as(u32, d.tt_hub) << 7) | d.tt_port);
    } else wr(chReg(ch, HCSPLT), 0);
    wr(chReg(ch, HCTSIZ), (len & 0x7ffff) | (@as(u32, @min(pkts, 0x3ff)) << 19) | (@as(u32, pid) << 29));
    wr(chReg(ch, HCDMA), busAddr(buf_addr));
    // Interrupt transfers go out in the next (odd/even) frame.
    const odd: u32 = if (p.typ == .interrupt and rd(HFNUM) & 1 == 0) 1 else 0;
    const c: u32 = @as(u32, p.mps & 0x7ff) |
        (@as(u32, p.ep) << 11) |
        (if (p.in) @as(u32, 1 << 15) else 0) |
        (if (d.speed == .low) @as(u32, 1 << 17) else 0) |
        (@as(u32, @intFromEnum(p.typ)) << 18) |
        (1 << 20) | // one transaction per frame
        (@as(u32, d.addr) << 22) |
        (odd << 29) |
        (1 << 31);
    wr(chReg(ch, HCCHAR), c);
}

fn waitHalt(ch: u32, ms: u64) Error!u32 {
    const t0 = arch.millis();
    while (true) {
        const i = rd(chReg(ch, HCINT));
        if (i & CHHLTD != 0) return i;
        if (arch.millis() - t0 > ms) {
            // Halt it ourselves.
            wr(chReg(ch, HCCHAR), rd(chReg(ch, HCCHAR)) | (1 << 30) | (1 << 31));
            const t1 = arch.millis();
            while (rd(chReg(ch, HCINT)) & CHHLTD == 0 and arch.millis() - t1 < 10) {}
            return error.Timeout;
        }
    }
}

fn classify(i: u32) Error!void {
    if (i & STALL != 0) return error.Stall;
    if (i & BBLERR != 0) return error.Babble;
    // A bulk/control channel retries NAKs by itself and the NAK bit stays
    // latched (QEMU's hcd-dwc2 sets it on every retry): the transfer that
    // then completes is good.
    if (i & XFERCOMPL != 0) return;
    if (i & (XACTERR | AHBERR | FRMOVRUN | DTGLERR) != 0) return error.XactErr;
    if (i & NAK != 0) return error.Nak;
    if (i & XFERCOMPL == 0) return error.XactErr;
}

/// One stage (all its packets), retried on NAK until `timeout_ms`; with
/// split transactions each packet is a start split + complete split(s).
/// Returns the bytes moved.
fn stage(p: *Pipe, buf: []u8, pid_in: u2, timeout_ms: u64) Error!u32 {
    const len: u32 = @intCast(buf.len);
    var pid = pid_in;
    const t0 = arch.millis();
    if (p.in) cacheInvalidate(@intFromPtr(buf.ptr), buf.len) else cacheClean(@intFromPtr(buf.ptr), buf.len);
    var done: u32 = 0;
    while (true) {
        // Splits move one packet at a time; a direct transfer does it all.
        const chunk: u32 = if (needSplit(p.dev)) @min(len - done, p.mps) else len - done;
        program(p, @intFromPtr(buf.ptr) + done, chunk, pid, false);
        var i = try waitHalt(p.ch, 1000);
        if (needSplit(p.dev) and i & ACK != 0) {
            // Start split taken; poll the complete split.
            while (true) {
                program(p, @intFromPtr(buf.ptr) + done, chunk, pid, true);
                i = try waitHalt(p.ch, 1000);
                if (i & NYET == 0) break;
                if (arch.millis() - t0 > timeout_ms) return error.Timeout;
            }
        }
        stats.transfers += 1;
        classify(i) catch |e| {
            if (e == error.Nak) {
                stats.naks += 1;
                if (arch.millis() - t0 > timeout_ms) return error.Nak;
                continue;
            }
            stats.errors += 1;
            return e;
        };
        const tsiz = rd(chReg(p.ch, HCTSIZ));
        const left = tsiz & 0x7ffff;
        const moved: u32 = if (p.in) chunk - @min(left, chunk) else chunk;
        pid = @truncate(tsiz >> 29);
        done += moved;
        if (!needSplit(p.dev) or done >= len or (p.in and moved < p.mps)) break;
    }
    if (p.in) cacheInvalidate(@intFromPtr(buf.ptr), buf.len);
    p.toggle = pid;
    return done;
}

var setup_buf: [64]u8 align(64) = undefined;
var ctl_buf: [1024]u8 align(64) = undefined;

/// The empty data stage.
pub fn noData() []u8 {
    return ctl_buf[0..0];
}

/// A control transfer on channel 0: SETUP, optional DATA (IN when bit 7 of
/// `req_type` is set), STATUS. Returns the data bytes moved; IN data is in
/// `data` (at most `data.len`).
pub fn control(d: *Device, req_type: u8, req: u8, value: u16, index: u16, data: []u8) Error!usize {
    if (data.len > ctl_buf.len) return error.TooMany;
    const in = req_type & 0x80 != 0;
    var p = Pipe{ .dev = d, .ep = 0, .in = false, .typ = .control, .mps = d.mps0, .ch = 0 };
    setup_buf[0] = req_type;
    setup_buf[1] = req;
    std.mem.writeInt(u16, setup_buf[2..4], value, .little);
    std.mem.writeInt(u16, setup_buf[4..6], index, .little);
    std.mem.writeInt(u16, setup_buf[6..8], @intCast(data.len), .little);
    _ = try stage(&p, setup_buf[0..8], SETUP_PID, 500);
    var n: usize = 0;
    if (data.len > 0) {
        p.in = in;
        if (!in) @memcpy(ctl_buf[0..data.len], data);
        n = try stage(&p, ctl_buf[0..data.len], DATA1, 1000);
        if (in) @memcpy(data[0..n], ctl_buf[0..n]);
    }
    // Status: the opposite direction, zero length, DATA1.
    p.in = !(in and data.len > 0);
    _ = try stage(&p, ctl_buf[0..0], DATA1, 500);
    return n;
}

pub fn getDescriptor(d: *Device, typ: u8, idx: u8, lang: u16, buf: []u8) Error!usize {
    return control(d, 0x80, 6, (@as(u16, typ) << 8) | idx, lang, buf);
}

/// Claim a free channel for a class driver's pipe.
pub fn openPipe(d: *Device, ep_desc: []const u8) Error!Pipe {
    var ch: u32 = 1;
    while (ch < nchan and chan_used & (@as(u32, 1) << @intCast(ch)) != 0) ch += 1;
    if (ch >= nchan) return error.NoChannel;
    chan_used |= @as(u32, 1) << @intCast(ch);
    const attr = ep_desc[3] & 3;
    var interval: u32 = ep_desc[6];
    if (d.speed == .high and attr == 3) interval = (@as(u32, 1) << @intCast(@min(interval, 16) -| 1)) / 8;
    return .{
        .dev = d,
        .ep = @truncate(ep_desc[2] & 0xf),
        .in = ep_desc[2] & 0x80 != 0,
        .typ = @enumFromInt(@as(u2, @truncate(attr))),
        .mps = std.mem.readInt(u16, ep_desc[4..6], .little) & 0x7ff,
        .ch = ch,
        .interval_ms = @max(interval, 1),
    };
}

/// Blocking OUT (bulk): the whole buffer, a zero-length packet appended
/// when it ends on a packet boundary (`zlp`).
pub fn bulkOut(p: *Pipe, buf: []u8, zlp: bool) Error!void {
    _ = try stage(p, buf, p.toggle, 200);
    if (zlp and buf.len > 0 and buf.len % p.mps == 0) _ = try stage(p, buf[0..0], p.toggle, 200);
}

/// Non-blocking IN: starts a transfer into `buf` when the pipe is idle (and
/// its interval has passed), returns the length once one completed, null
/// while waiting or after a NAK. Split pipes fall back to `stage` (blocking,
/// one packet).
pub fn pollIn(p: *Pipe, buf: []u8) ?usize {
    const now = arch.millis();
    if (needSplit(p.dev)) {
        if (now - p.last_ms < p.interval_ms) return null;
        p.last_ms = now;
        const n = stage(p, buf[0..@min(buf.len, p.mps)], p.toggle, 0) catch return null;
        return n;
    }
    if (!p.busy) {
        if (p.typ == .interrupt and now - p.last_ms < p.interval_ms) return null;
        p.last_ms = now;
        cacheInvalidate(@intFromPtr(buf.ptr), buf.len);
        p.req_len = @intCast(buf.len);
        program(p, @intFromPtr(buf.ptr), p.req_len, p.toggle, false);
        p.busy = true;
    }
    const i = rd(chReg(p.ch, HCINT));
    if (i & CHHLTD == 0) {
        // A bulk IN waits as long as the device NAKs (the core retries);
        // only an interrupt IN that never halts is wedged.
        if (p.typ != .bulk and now - p.last_ms > 1000) {
            // Wedged: halt and start over.
            wr(chReg(p.ch, HCCHAR), rd(chReg(p.ch, HCCHAR)) | (1 << 30) | (1 << 31));
            p.busy = false;
        }
        return null;
    }
    p.busy = false;
    classify(i) catch |e| {
        if (e == error.Nak) {
            stats.naks += 1;
        } else stats.errors += 1;
        return null;
    };
    stats.transfers += 1;
    const tsiz = rd(chReg(p.ch, HCTSIZ));
    p.toggle = @truncate(tsiz >> 29);
    cacheInvalidate(@intFromPtr(buf.ptr), buf.len);
    return p.req_len - @min(tsiz & 0x7ffff, p.req_len);
}

// ---- enumeration ----------------------------------------------------------------------

pub const ClassHook = *const fn (d: *Device, iface: []const u8, cfg: []const u8) bool;
/// Class drivers, tried in order on every interface of every device.
pub var class_hooks: [4]?ClassHook = @splat(null);

fn speedName(s: Speed) []const u8 {
    return @tagName(s);
}

/// Address, read and configure the device now at address 0, then hand its
/// interfaces to the class drivers (and recurse into hubs).
fn enumerate(speed: Speed, tt_hub: u7, tt_port: u7, depth: u32) Error!*Device {
    if (ndev == devices.len) return error.TooMany;
    if (depth > 4) return error.TooMany;
    const d = &devices[ndev];
    d.* = .{ .speed = speed, .tt_hub = tt_hub, .tt_port = tt_port, .mps0 = if (speed == .high) 64 else 8 };
    var desc: [18]u8 = undefined;
    // First 8 bytes: bMaxPacketSize0.
    _ = getDescriptor(d, 1, 0, 0, desc[0..8]) catch |e| {
        serial.print("usb: device descriptor (addr 0): {s}\n", .{@errorName(e)});
        return e;
    };
    d.mps0 = if (desc[7] == 0) 8 else desc[7];
    const addr = next_addr;
    _ = try control(d, 0x00, 5, addr, 0, noData()); // SET_ADDRESS
    next_addr += 1;
    delayMs(10);
    d.addr = addr;
    _ = try getDescriptor(d, 1, 0, 0, &desc);
    d.vid = std.mem.readInt(u16, desc[8..10], .little);
    d.pid = std.mem.readInt(u16, desc[10..12], .little);
    d.class = desc[4];
    ndev += 1;
    const ncfg = desc[17];
    // Configuration: the first one, unless a class driver prefers another
    // (usb_net looks for CDC-ECM among them).
    var cfg_idx: u8 = 0;
    var head: [9]u8 = undefined;
    var ci: u8 = 0;
    while (ci < ncfg) : (ci += 1) {
        _ = getDescriptor(d, 2, ci, 0, &head) catch break;
        const total = @min(std.mem.readInt(u16, head[2..4], .little), d.config.len);
        _ = getDescriptor(d, 2, ci, 0, d.config[0..total]) catch break;
        if (hasClass(d.config[0..total], 2, 6)) { // CDC Ethernet (ECM)
            cfg_idx = ci;
            break;
        }
    }
    _ = try getDescriptor(d, 2, cfg_idx, 0, &head);
    d.config_len = @min(std.mem.readInt(u16, head[2..4], .little), d.config.len);
    _ = try getDescriptor(d, 2, cfg_idx, 0, d.config[0..d.config_len]);
    const cfg = d.config[0..d.config_len];
    _ = try control(d, 0x00, 9, cfg[5], 0, noData()); // SET_CONFIGURATION
    serial.print("usb: addr {d}: {x:0>4}:{x:0>4} class {x} {s} speed, config {d}/{d}\n", .{ d.addr, d.vid, d.pid, d.class, speedName(speed), cfg[5], ncfg });
    // Interfaces.
    var off: usize = 0;
    var hub = d.class == 9;
    while (off + 2 <= cfg.len and cfg[off] >= 2) : (off += cfg[off]) {
        if (cfg[off + 1] != 4 or off + 9 > cfg.len) continue;
        const iface = cfg[off..];
        if (iface[3] != 0) continue; // alternate settings: the class driver picks
        serial.print("usb: addr {d} iface {d}: class {x}/{x}/{x}\n", .{ d.addr, iface[2], iface[5], iface[6], iface[7] });
        if (iface[5] == 9) hub = true;
        for (class_hooks) |h| {
            if (h) |f| {
                if (f(d, iface, cfg)) break;
            }
        }
    }
    if (hub) hubInit(d, depth) catch |e| serial.print("usb: hub {d}: {s}\n", .{ d.addr, @errorName(e) });
    return d;
}

fn hasClass(cfg: []const u8, class: u8, sub: u8) bool {
    var off: usize = 0;
    while (off + 2 <= cfg.len and cfg[off] >= 2) : (off += cfg[off]) {
        if (cfg[off + 1] == 4 and off + 9 <= cfg.len and cfg[off + 5] == class and cfg[off + 6] == sub) return true;
    }
    return false;
}

/// Next endpoint descriptor after `iface` (same interface), or null.
pub fn endpoint(iface: []const u8, want_in: bool, typ: EpType) ?[]const u8 {
    var off: usize = iface[0];
    while (off + 7 <= iface.len and iface[off] >= 2) : (off += iface[off]) {
        if (iface[off + 1] == 4) return null; // the next interface
        if (iface[off + 1] == 5 and (iface[off + 2] & 0x80 != 0) == want_in and iface[off + 3] & 3 == @intFromEnum(typ)) return iface[off..][0..7];
    }
    return null;
}

// ---- hubs -----------------------------------------------------------------------------

fn hubInit(h: *Device, depth: u32) Error!void {
    var hd: [16]u8 = undefined;
    _ = try control(h, 0xa0, 6, 0x29 << 8, 0, hd[0..9]); // hub descriptor
    const nports = hd[2];
    const pwr_ms = @as(u64, hd[5]) * 2;
    serial.print("usb: hub at addr {d}: {d} ports\n", .{ h.addr, nports });
    var port: u8 = 1;
    while (port <= nports) : (port += 1) {
        _ = control(h, 0x23, 3, 8, port, noData()) catch {}; // SET_FEATURE PORT_POWER
    }
    delayMs(@max(pwr_ms, 20) + 100);
    port = 1;
    while (port <= nports) : (port += 1) {
        var st: [4]u8 = undefined;
        _ = control(h, 0xa3, 0, 0, port, &st) catch continue; // GET_STATUS
        if (st[0] & 1 == 0) continue; // nothing connected
        _ = control(h, 0x23, 1, 16, port, noData()) catch {}; // CLEAR C_PORT_CONNECTION
        _ = control(h, 0x23, 3, 4, port, noData()) catch continue; // SET_FEATURE PORT_RESET
        const t0 = arch.millis();
        while (arch.millis() - t0 < 500) {
            delayMs(10);
            _ = control(h, 0xa3, 0, 0, port, &st) catch break;
            if (st[0] & (1 << 4) == 0 and st[0] & 2 != 0) break; // reset done, enabled
        }
        _ = control(h, 0x23, 1, 20, port, noData()) catch {}; // CLEAR C_PORT_RESET
        if (st[0] & 2 == 0) {
            serial.print("usb: hub {d} port {d}: not enabled after reset\n", .{ h.addr, port });
            continue;
        }
        delayMs(10);
        const ps = std.mem.readInt(u16, st[0..2], .little);
        const speed: Speed = if (ps & (1 << 9) != 0) .low else if (ps & (1 << 10) != 0) .high else .full;
        // A low/full-speed device under a high-speed hub talks through that
        // hub's transaction translator; deeper, the TT is inherited.
        var tt_hub = h.tt_hub;
        var tt_port = h.tt_port;
        if (h.speed == .high and speed != .high) {
            tt_hub = h.addr;
            tt_port = @intCast(port);
        }
        _ = enumerate(speed, tt_hub, tt_port, depth + 1) catch |e| {
            serial.print("usb: hub {d} port {d}: {s}\n", .{ h.addr, port, @errorName(e) });
            continue;
        };
    }
}
