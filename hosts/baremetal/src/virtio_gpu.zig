//! virtio-gpu 2D display (virtio 1.0 "modern" PCI, 1af4:1050): QEMU
//! `-device virtio-vga` (which is also a VGA with VBE, so the loader still
//! boots in its VBE mode and the panel shows that until SET_SCANOUT) and
//! `-device virtio-gpu-pci`. No IRQ: the control queue is polled, every wait
//! is bounded, and a device that stops answering is dropped with one log
//! line instead of hanging the kernel.
//!
//! The panel becomes one guest-RAM resource (B8G8R8X8, the layout fb.zig's
//! fast path writes): `fb.addr` points at its backing, so fb.presentDiff and
//! the cursor write cached RAM instead of trapped VRAM, and fb.flush hands
//! the bounding rect of what changed to `flushRect`, which sends one
//! TRANSFER_TO_HOST_2D + RESOURCE_FLUSH pair per frame.
//!
//! /vibe/gpu.conf (mk-image.sh --gpu-size): `size=600x800` scans out a
//! resource of that size instead of the VBE size (QEMU resizes its window),
//! `cursor=sw` keeps fb.zig's software cursor, `off` keeps VBE. The pointer
//! is otherwise a 64x64 hardware cursor on the cursor queue (UPDATE_CURSOR
//! once, MOVE_CURSOR per move), so it never touches the panel resource.
//!
//! Any failure before SET_SCANOUT leaves fb.zig on the loader's VBE
//! framebuffer untouched (DOSBox-X, js-dos and real hardware never get here).
//! After the switch, a device that stops answering (a timeout, NEEDS_RESET,
//! 3 error responses in a row, a stuck cursor queue) is reset and fb.zig
//! goes back to the saved VBE mode with the software cursor; the host
//! (takeFallback) re-sizes the raster to it and redraws everything. With no
//! VBE mode at boot there is nothing to go back to: fb.ok goes false and
//! nothing is presented any more. `fail_after=N` in gpu.conf fakes that
//! death after N flushes, for testing.
const std = @import("std");
const arch = @import("arch.zig");
const serial = @import("serial.zig");
const pci = @import("pci.zig");
const heap = @import("heap.zig");
const fb = @import("fb.zig");
const vfs = @import("vfs.zig");

// ---- virtio 1.0 PCI transport -------------------------------------------------

/// VIRTIO_PCI_CAP_COMMON_CFG layout (virtio 1.0, 4.1.4.3). 64-bit queue
/// addresses as two 32-bit halves, which the spec allows.
const Common = extern struct {
    dfselect: u32,
    dfeature: u32,
    gfselect: u32,
    gfeature: u32,
    msix_config: u16,
    num_queues: u16,
    status: u8,
    config_generation: u8,
    q_select: u16,
    q_size: u16,
    q_msix: u16,
    q_enable: u16,
    q_notify_off: u16,
    q_desc_lo: u32,
    q_desc_hi: u32,
    q_avail_lo: u32,
    q_avail_hi: u32,
    q_used_lo: u32,
    q_used_hi: u32,
};

const S_ACK = 1;
const S_DRIVER = 2;
const S_DRIVER_OK = 4;
const S_FEATURES_OK = 8;
const S_NEEDS_RESET = 64;
const S_FAILED = 128;

const QSIZE = 16; // descriptors per queue; ctrlq uses 2 per command
const D_NEXT = 1;
const D_WRITE = 2;

const Desc = extern struct { addr: u64, len: u32, flags: u16, next: u16 };
const Avail = extern struct { flags: u16, idx: u16, ring: [QSIZE]u16, used_event: u16 };
const UsedElem = extern struct { id: u32, len: u32 };
const Used = extern struct { flags: u16, idx: u16, ring: [QSIZE]UsedElem, avail_event: u16 };

const Vq = struct {
    desc: [QSIZE]Desc align(16) = undefined,
    avail: Avail align(4) = undefined,
    used: Used align(4) = undefined,
    notify: *volatile u16 = undefined,
    next: u16 = 0, // our copy of avail.idx
};
var ctrlq: Vq = .{};
var cursorq: Vq = .{};

var common: *volatile Common = undefined;

inline fn barrier() void {
    asm volatile ("" ::: .{ .memory = true });
}

// ---- virtio-gpu protocol (virtio 1.0, 5.7.6) --------------------------------------

const CMD_GET_DISPLAY_INFO = 0x0100;
const CMD_RESOURCE_CREATE_2D = 0x0101;
const CMD_SET_SCANOUT = 0x0103;
const CMD_RESOURCE_FLUSH = 0x0104;
const CMD_TRANSFER_TO_HOST_2D = 0x0105;
const CMD_RESOURCE_ATTACH_BACKING = 0x0106;
const CMD_UPDATE_CURSOR = 0x0300;
const CMD_MOVE_CURSOR = 0x0301;
const RESP_OK_NODATA = 0x1100;
const RESP_OK_DISPLAY_INFO = 0x1101;

const FMT_B8G8R8A8 = 1;
const FMT_B8G8R8X8 = 2;

const PANEL_RES = 1;
const CURSOR_RES = 2;
const CURSOR_DIM = 64;

const Hdr = extern struct { type: u32, flags: u32 = 0, fence_id: u64 = 0, ctx_id: u32 = 0, ring_idx: u8 = 0, pad: [3]u8 = .{ 0, 0, 0 } };
const Rect = extern struct { x: u32, y: u32, w: u32, h: u32 };
const DisplayOne = extern struct { r: Rect, enabled: u32, flags: u32 };
const DisplayInfo = extern struct { hdr: Hdr, pmodes: [16]DisplayOne };
const Create2d = extern struct { hdr: Hdr, resource_id: u32, format: u32, width: u32, height: u32 };
const AttachBacking = extern struct { hdr: Hdr, resource_id: u32, nr_entries: u32, addr: u64, length: u32, pad: u32 = 0 };
const SetScanout = extern struct { hdr: Hdr, r: Rect, scanout_id: u32, resource_id: u32 };
const Transfer2d = extern struct { hdr: Hdr, r: Rect, offset: u64, resource_id: u32, pad: u32 = 0 };
const Flush = extern struct { hdr: Hdr, r: Rect, resource_id: u32, pad: u32 = 0 };
const CursorPos = extern struct { scanout_id: u32, x: u32, y: u32, pad: u32 = 0 };
const UpdateCursor = extern struct { hdr: Hdr, pos: CursorPos, resource_id: u32, hot_x: u32, hot_y: u32, pad: u32 = 0 };

comptime {
    std.debug.assert(@sizeOf(Hdr) == 24);
    std.debug.assert(@sizeOf(DisplayInfo) == 408);
    std.debug.assert(@sizeOf(AttachBacking) == 48);
    std.debug.assert(@sizeOf(Transfer2d) == 56);
    std.debug.assert(@sizeOf(UpdateCursor) == 56);
}

// Command and response buffers, one per ctrlq slot (2 descriptors each).
const SLOTS = QSIZE / 2;
var reqs: [SLOTS][64]u8 align(8) = undefined;
var resps: [SLOTS][@sizeOf(DisplayInfo)]u8 align(8) = undefined;
var batch: u16 = 0;
var cursor_cmds: [QSIZE]UpdateCursor = undefined;
var cursor_img: [CURSOR_DIM * CURSOR_DIM]u32 align(16) = @splat(0);

pub var active = false;
/// VIRTIO_GPU_F_VIRGL negotiated; device_cfg: the virtio_gpu_config address
/// (num_capsets at +12).
pub var virgl = false;
pub var device_cfg: u32 = 0;
var broken = false;
var width: u32 = 0;
var height: u32 = 0;
var backing: [*]u8 = undefined;
pub var flushes: u32 = 0;
var vbe: ?fb.Mode = null; // the loader's mode, to fall back to
var fallback_pending = false;
var fail_after: u32 = 0;
var errors_in_row: u32 = 0;
// What the last failed kick saw: a timeout, else command -> response type.
var err_timeout = false;
var err_cmd: u32 = 0;
var err_resp: u32 = 0;

/// Queue one ctrlq command (request struct copied into its slot, response
/// of `resp_len` bytes). Sent by `kick`.
fn add(cmd: anytype, resp_len: u32) void {
    const T = @TypeOf(cmd);
    comptime std.debug.assert(@sizeOf(T) <= 64);
    const i = batch;
    batch += 1;
    @as(*align(1) T, @ptrCast(&reqs[i])).* = cmd;
    @memset(resps[i][0..24], 0);
    ctrlq.desc[2 * i] = .{ .addr = arch.physAddr(&reqs[i]), .len = @sizeOf(T), .flags = D_NEXT, .next = 2 * i + 1 };
    ctrlq.desc[2 * i + 1] = .{ .addr = arch.physAddr(&resps[i]), .len = resp_len, .flags = D_WRITE, .next = 0 };
    ctrlq.avail.ring[ctrlq.next % QSIZE] = 2 * i;
    ctrlq.next +%= 1;
}

/// Wait (bounded: 1 s, or 50M polls when the PIT is not ticking) until at
/// most `pending` of the published buffers are still with the device.
fn waitUsed(q: *Vq, pending: u16) bool {
    const used_idx: *volatile u16 = &q.used.idx;
    const t0 = arch.millis();
    var n: u32 = 0;
    while (q.next -% used_idx.* > pending) : (n += 1) {
        asm volatile ("pause");
        if (n & 1023 == 0 and (arch.millis() - t0 > 1000 or n > 50_000_000)) return false;
    }
    barrier();
    return true;
}

/// Publish the queued ctrlq commands, notify, wait for all of them, check
/// every response type. False on a timeout or an error response.
fn kick() bool {
    const n = batch;
    batch = 0;
    if (n == 0) return true;
    barrier();
    @as(*volatile u16, &ctrlq.avail.idx).* = ctrlq.next;
    barrier();
    ctrlq.notify.* = 0;
    err_timeout = !waitUsed(&ctrlq, 0);
    if (err_timeout) return false;
    for (0..n) |i| {
        const t = std.mem.readInt(u32, resps[i][0..4], .little);
        if (t != RESP_OK_NODATA and t != RESP_OK_DISPLAY_INFO) {
            err_cmd = std.mem.readInt(u32, reqs[i][0..4], .little);
            err_resp = t;
            return false;
        }
    }
    return true;
}

/// One control queue command outside the 2D batch, with caller buffers of
/// any size (virgl.zig: CTX_CREATE, GET_CAPSET, SUBMIT_3D). The response
/// type, or 0 on a timeout / a dead device.
pub fn rawCommand(req: []const u8, resp: []u8) u32 {
    if (!active or broken or batch != 0 or resp.len < 24) return 0;
    @memset(resp[0..24], 0);
    ctrlq.desc[0] = .{ .addr = arch.physAddr(req.ptr), .len = @intCast(req.len), .flags = D_NEXT, .next = 1 };
    ctrlq.desc[1] = .{ .addr = arch.physAddr(resp.ptr), .len = @intCast(resp.len), .flags = D_WRITE, .next = 0 };
    ctrlq.avail.ring[ctrlq.next % QSIZE] = 0;
    ctrlq.next +%= 1;
    barrier();
    @as(*volatile u16, &ctrlq.avail.idx).* = ctrlq.next;
    barrier();
    ctrlq.notify.* = 0;
    if (!waitUsed(&ctrlq, 0)) return 0;
    return std.mem.readInt(u32, resp[0..4], .little);
}

/// Cursor queue: one readable descriptor per command, no response; wait only
/// when the ring is full.
fn cursorCmd(cmd: UpdateCursor) void {
    if (!waitUsed(&cursorq, QSIZE - 1)) return fallBack("cursor queue stuck");
    const i = cursorq.next % QSIZE;
    cursor_cmds[i] = cmd;
    cursorq.desc[i] = .{ .addr = arch.physAddr(&cursor_cmds[i]), .len = @sizeOf(UpdateCursor), .flags = 0, .next = 0 };
    cursorq.avail.ring[i] = i;
    cursorq.next +%= 1;
    barrier();
    @as(*volatile u16, &cursorq.avail.idx).* = cursorq.next;
    barrier();
    cursorq.notify.* = 1;
}

const Caps = struct { common: u32 = 0, notify: u32 = 0, notify_mult: u32 = 0, device: u32 = 0 };

/// Walk the vendor capabilities (id 0x09) for the common, notify and device
/// config structures; each is (BAR, offset) -> an address, since we are
/// identity mapped.
fn findCaps(d: *const pci.Device) ?Caps {
    if (d.read32(0x04) & (1 << 20) == 0) return null; // status: no capability list
    var caps: Caps = .{};
    var off: u8 = @truncate(d.read32(0x34) & 0xfc);
    var guard: u32 = 0;
    while (off != 0 and guard < 48) : (guard += 1) {
        const w0 = d.read32(off);
        if (w0 & 0xff == 0x09) {
            const bar: u8 = @truncate(d.read32(off + 4));
            const at = d.read32(off + 8);
            if (bar < 6) {
                const raw = d.bars[bar];
                const is64 = raw & 1 == 0 and (raw >> 1) & 3 == 2;
                const base = d.memBar(bar);
                if (base != null and !(is64 and (bar == 5 or d.bars[bar + 1] != 0))) {
                    const a = base.? + at;
                    switch (@as(u8, @truncate(w0 >> 24))) {
                        1 => if (caps.common == 0) {
                            caps.common = a;
                        },
                        2 => if (caps.notify == 0) {
                            caps.notify = a;
                            caps.notify_mult = d.read32(off + 16);
                        },
                        4 => if (caps.device == 0) {
                            caps.device = a;
                        },
                        else => {},
                    }
                }
            }
        }
        off = @truncate((w0 >> 8) & 0xfc);
    }
    if (caps.common == 0 or caps.notify == 0) return null;
    return caps;
}

fn setupQueue(q: *Vq, index: u16, notify_base: u32, mult: u32) bool {
    common.q_select = index;
    barrier();
    const max = common.q_size;
    if (max < QSIZE) return false;
    common.q_size = QSIZE;
    common.q_msix = 0xffff; // no MSI-X vector: we poll
    q.* = .{};
    q.avail = std.mem.zeroes(Avail);
    q.avail.flags = 1; // VIRTQ_AVAIL_F_NO_INTERRUPT
    q.used = std.mem.zeroes(Used);
    common.q_desc_lo = @truncate(arch.physAddr(&q.desc));
    common.q_desc_hi = 0;
    common.q_avail_lo = @truncate(arch.physAddr(&q.avail));
    common.q_avail_hi = 0;
    common.q_used_lo = @truncate(arch.physAddr(&q.used));
    common.q_used_hi = 0;
    q.notify = @ptrFromInt(notify_base + @as(u32, common.q_notify_off) * mult);
    barrier();
    common.q_enable = 1;
    return true;
}

fn fail(why: []const u8) void {
    serial.print("gpu: virtio-gpu init failed ({s}", .{why});
    if (err_timeout) serial.print(": no answer", .{}) else if (err_resp != 0) serial.print(": command {x} -> {x}", .{ err_cmd, err_resp });
    serial.print("); vbe\n", .{});
    common.status = S_FAILED;
    common.status = 0; // reset: virtio-vga goes back to showing VGA/VBE
}

/// `size=WxH`, `cursor=sw`, `off`, `fail_after=N` from /vibe/gpu.conf.
const Conf = struct { w: u32 = 0, h: u32 = 0, hw_cursor: bool = true, off: bool = false, fail_after: u32 = 0 };
fn loadConf() Conf {
    var cf: Conf = .{};
    const n = vfs.lookup("/vibe/gpu.conf") orelse return cf;
    var it = std.mem.tokenizeAny(u8, n.data, "\r\n");
    while (it.next()) |line0| {
        const line = std.mem.trim(u8, line0, " \t");
        if (std.mem.eql(u8, line, "off")) cf.off = true;
        if (std.mem.eql(u8, line, "cursor=sw")) cf.hw_cursor = false;
        if (std.mem.startsWith(u8, line, "fail_after=")) cf.fail_after = std.fmt.parseInt(u32, line[11..], 10) catch 0;
        if (std.mem.startsWith(u8, line, "size=")) {
            var p = std.mem.tokenizeScalar(u8, line[5..], 'x');
            cf.w = std.fmt.parseInt(u32, p.next() orelse "0", 10) catch 0;
            cf.h = std.fmt.parseInt(u32, p.next() orelse "0", 10) catch 0;
            if (cf.w < 64 or cf.h < 64 or cf.w > 4096 or cf.h > 4096) {
                cf.w = 0;
                cf.h = 0;
            }
        }
    }
    return cf;
}

/// Find and bring up a virtio-gpu; on success fb.zig draws into its backing.
/// Logs exactly one `gpu:` line on the outcome. Call once, after the heap
/// and ramfs are up and before the engine opens the display.
pub fn init() void {
    pci.scanOnce();
    const d = pci.find(0x1af4, 0x1050) orelse {
        serial.print("gpu: none ({s})\n", .{if (fb.ok) "vbe" else "no framebuffer"});
        return;
    };
    const cf = loadConf();
    if (cf.off) {
        serial.print("gpu: virtio-gpu off (/vibe/gpu.conf); vbe\n", .{});
        return;
    }
    const caps = findCaps(d) orelse {
        serial.print("gpu: virtio-gpu without usable modern capabilities; vbe\n", .{});
        return;
    };
    d.enable();
    common = @ptrFromInt(caps.common);

    // Reset, ACK, DRIVER, features (VERSION_1 only), FEATURES_OK.
    common.status = 0;
    var n: u32 = 0;
    while (common.status != 0 and n < 1_000_000) : (n += 1) {}
    common.status = S_ACK;
    common.status = S_ACK | S_DRIVER;
    common.dfselect = 1;
    barrier();
    if (common.dfeature & 1 == 0) return fail("no VIRTIO_F_VERSION_1");
    // VIRTIO_GPU_F_VIRGL (bit 0) when offered (QEMU -device virtio-vga-gl):
    // nothing in the 2D path changes; virgl.zig uses the 3D commands.
    common.dfselect = 0;
    barrier();
    const want_virgl = common.dfeature & 1 != 0;
    common.gfselect = 0;
    common.gfeature = if (want_virgl) 1 else 0;
    common.gfselect = 1;
    common.gfeature = 1; // VIRTIO_F_VERSION_1 (bit 32)
    common.status = S_ACK | S_DRIVER | S_FEATURES_OK;
    barrier();
    if (common.status & S_FEATURES_OK == 0) return fail("features refused");
    virgl = want_virgl;
    device_cfg = caps.device;
    common.msix_config = 0xffff;
    if (common.num_queues < 2) return fail("fewer than 2 queues");
    if (!setupQueue(&ctrlq, 0, caps.notify, caps.notify_mult)) return fail("control queue too small");
    if (!setupQueue(&cursorq, 1, caps.notify, caps.notify_mult)) return fail("cursor queue too small");
    common.status = S_ACK | S_DRIVER | S_FEATURES_OK | S_DRIVER_OK;

    add(Hdr{ .type = CMD_GET_DISPLAY_INFO }, @sizeOf(DisplayInfo));
    if (!kick()) return fail("GET_DISPLAY_INFO");
    const info: *align(1) const DisplayInfo = @ptrCast(&resps[0]);
    const pm = info.pmodes[0];

    // Size: gpu.conf, else what the loader set (VBE), else the display's.
    width = cf.w;
    height = cf.h;
    if (width == 0 and fb.ok) {
        width = fb.width;
        height = fb.height;
    }
    if (width == 0 and pm.enabled != 0 and pm.r.w > 0) {
        width = pm.r.w;
        height = pm.r.h;
    }
    if (width == 0) {
        width = 1024;
        height = 768;
    }
    const bytes = width * height * 4;
    backing = heap.allocPinned(bytes) orelse return fail("no memory for the backing");
    // White, like the raster before the first frame.
    @memset(backing[0..bytes], 0xff);

    add(Create2d{ .hdr = .{ .type = CMD_RESOURCE_CREATE_2D }, .resource_id = PANEL_RES, .format = FMT_B8G8R8X8, .width = width, .height = height }, 24);
    add(AttachBacking{ .hdr = .{ .type = CMD_RESOURCE_ATTACH_BACKING }, .resource_id = PANEL_RES, .nr_entries = 1, .addr = arch.physAddr(backing), .length = bytes }, 24);
    add(SetScanout{ .hdr = .{ .type = CMD_SET_SCANOUT }, .r = .{ .x = 0, .y = 0, .w = width, .h = height }, .scanout_id = 0, .resource_id = PANEL_RES }, 24);
    add(Transfer2d{ .hdr = .{ .type = CMD_TRANSFER_TO_HOST_2D }, .r = .{ .x = 0, .y = 0, .w = width, .h = height }, .offset = 0, .resource_id = PANEL_RES }, 24);
    add(Flush{ .hdr = .{ .type = CMD_RESOURCE_FLUSH }, .r = .{ .x = 0, .y = 0, .w = width, .h = height }, .resource_id = PANEL_RES }, 24);
    if (!kick()) {
        heap.free(backing);
        return fail("panel resource");
    }

    if (fb.ok) vbe = fb.mode;
    fail_after = cf.fail_after;
    fb.setup(@intFromPtr(backing), width * 4, width, height, 32, 16, 8, 0);
    fb.flush_hook = flushRect;
    active = true;
    const hw = cf.hw_cursor and initCursor();
    serial.print("gpu: virtio-gpu {d}x{d} scanout 0 (display {d}x{d}, {d} queues, {s} cursor)\n", .{ width, height, pm.r.w, pm.r.h, common.num_queues, if (hw) "hardware" else "software" });
}

/// The 64x64 cursor resource from fb.zig's arrow bitmap (ARGB: black outline,
/// white fill, transparent elsewhere), then UPDATE_CURSOR; fb.drawCursor
/// then only moves it.
fn initCursor() bool {
    for (fb.cursor_bits, 0..) |row, y| {
        for (row, 0..) |ch, x| {
            cursor_img[y * CURSOR_DIM + x] = switch (ch) {
                'X' => 0xff00_0000,
                '.' => 0xffff_ffff,
                else => 0,
            };
        }
    }
    const r: Rect = .{ .x = 0, .y = 0, .w = CURSOR_DIM, .h = CURSOR_DIM };
    add(Create2d{ .hdr = .{ .type = CMD_RESOURCE_CREATE_2D }, .resource_id = CURSOR_RES, .format = FMT_B8G8R8A8, .width = CURSOR_DIM, .height = CURSOR_DIM }, 24);
    add(AttachBacking{ .hdr = .{ .type = CMD_RESOURCE_ATTACH_BACKING }, .resource_id = CURSOR_RES, .nr_entries = 1, .addr = arch.physAddr(&cursor_img), .length = @sizeOf(@TypeOf(cursor_img)) }, 24);
    add(Transfer2d{ .hdr = .{ .type = CMD_TRANSFER_TO_HOST_2D }, .r = r, .offset = 0, .resource_id = CURSOR_RES }, 24);
    if (!kick()) return false;
    cursorCmd(.{ .hdr = .{ .type = CMD_UPDATE_CURSOR }, .pos = .{ .scanout_id = 0, .x = width / 2, .y = height / 2 }, .resource_id = CURSOR_RES, .hot_x = 0, .hot_y = 0 });
    if (broken) return false;
    fb.cursor_hook = moveCursor;
    return true;
}

fn moveCursor(x: i32, y: i32) void {
    if (broken) return;
    cursorCmd(.{ .hdr = .{ .type = CMD_MOVE_CURSOR }, .pos = .{ .scanout_id = 0, .x = @intCast(@max(x, 0)), .y = @intCast(@max(y, 0)) }, .resource_id = CURSOR_RES, .hot_x = 0, .hot_y = 0 });
}

/// fb.flush's hook: copy rect (x, y, w, h) of the backing to the host
/// resource and show it. One TRANSFER + FLUSH, sent together.
fn flushRect(x: u32, y: u32, w: u32, h: u32) void {
    if (broken or w == 0 or h == 0) return;
    const r: Rect = .{ .x = x, .y = y, .w = w, .h = h };
    add(Transfer2d{ .hdr = .{ .type = CMD_TRANSFER_TO_HOST_2D }, .r = r, .offset = @as(u64, y) * width * 4 + x * 4, .resource_id = PANEL_RES }, 24);
    add(Flush{ .hdr = .{ .type = CMD_RESOURCE_FLUSH }, .r = r, .resource_id = PANEL_RES }, 24);
    if (!kick()) {
        errors_in_row += 1;
        if (err_timeout) return fallBack("no answer on the control queue");
        if (errors_in_row >= 3) return fallBack("3 error responses in a row");
        return;
    }
    errors_in_row = 0;
    flushes += 1;
    if (common.status & (S_NEEDS_RESET | S_FAILED) != 0) return fallBack("device status NEEDS_RESET");
    if (fail_after > 0 and flushes >= fail_after) return fallBack("simulated death (gpu.conf fail_after)");
}

/// The device died after the switch: reset it (virtio-vga shows VGA again),
/// put fb.zig back on the saved VBE mode with the software cursor, and let
/// the host re-size and redraw (takeFallback). One serial line.
fn fallBack(why: []const u8) void {
    if (!active) return;
    active = false;
    broken = true;
    common.status = 0;
    fb.flush_hook = null;
    fb.cursor_hook = null;
    fb.flush(); // drop the damage meant for the device
    if (vbe) |m| {
        fb.setup(m.addr, m.pitch, m.width, m.height, m.bpp, m.rpos, m.gpos, m.bpos);
        serial.print("gpu: virtio-gpu {s} after {d} flushes; back to vbe {d}x{d}\n", .{ why, flushes, m.width, m.height });
    } else {
        fb.ok = false;
        serial.print("gpu: virtio-gpu {s} after {d} flushes; no vbe mode to go back to, display off\n", .{ why, flushes });
    }
    fallback_pending = true;
}

/// Once after a fallback: the panel changed under the host (fb.width/height
/// and fb.ok are the new truth).
pub fn takeFallback() bool {
    const was = fallback_pending;
    fallback_pending = false;
    return was;
}
