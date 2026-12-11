//! virgl (virtio-gpu 3D, VIRTIO_GPU_F_VIRGL) probe and self-test: QEMU
//! `-device virtio-vga-gl` (tools/baremetal/run-qemu.sh --gpu virtio-vga-gl)
//! hands Gallium command streams to virglrenderer on the host's GL.
//!
//! Only what tells whether a wine GPU stream backend on it can work:
//!   1. the capsets the host advertises (GET_CAPSET_INFO / GET_CAPSET):
//!      ids, versions, sizes, and from virgl caps v1 the GLSL level, render
//!      targets, primitive mask and whether B8G8R8A8 renders;
//!   2. a context, a 64x64 render target, CLEAR to a colour, one Gouraud
//!      triangle (TGSI text shaders, vertex buffer, blend / DSA /
//!      rasterizer state, viewport, DRAW_VBO), and TRANSFER_FROM_HOST_3D of
//!      the target into guest RAM: the corner pixel must be the clear
//!      colour and the centre the triangle's.
//! Serial lines start with `virgl:`. Nothing here touches the 2D panel.
const std = @import("std");
const arch = @import("arch.zig");
const serial = @import("serial.zig");
const vgpu = @import("virtio_gpu.zig");

const CMD_GET_CAPSET_INFO = 0x0108;
const CMD_GET_CAPSET = 0x0109;
const CMD_RESOURCE_ATTACH_BACKING = 0x0106;
const CMD_CTX_CREATE = 0x0200;
const CMD_CTX_ATTACH_RESOURCE = 0x0202;
const CMD_RESOURCE_CREATE_3D = 0x0204;
const CMD_TRANSFER_TO_HOST_3D = 0x0205;
const CMD_TRANSFER_FROM_HOST_3D = 0x0206;
const CMD_SUBMIT_3D = 0x0207;
const RESP_OK_NODATA = 0x1100;
const RESP_OK_CAPSET_INFO = 0x1102;
const RESP_OK_CAPSET = 0x1103;

const CTX = 1;
const RT_RES = 0x40;
const VB_RES = 0x41;
const DIM = 64;

const Hdr = extern struct { type: u32, flags: u32 = 0, fence_id: u64 = 0, ctx_id: u32 = 0, ring_idx: u8 = 0, pad: [3]u8 = .{ 0, 0, 0 } };
const CapsetInfoReq = extern struct { hdr: Hdr, index: u32, pad: u32 = 0 };
const CapsetInfo = extern struct { hdr: Hdr, id: u32, max_version: u32, max_size: u32, pad: u32 };
const CapsetReq = extern struct { hdr: Hdr, id: u32, version: u32 };
const CtxCreate = extern struct { hdr: Hdr, nlen: u32, context_init: u32 = 0, name: [64]u8 };
const Create3d = extern struct { hdr: Hdr, resource_id: u32, target: u32, format: u32, bind: u32, width: u32, height: u32, depth: u32, array_size: u32, last_level: u32, nr_samples: u32, flags: u32, pad: u32 = 0 };
const AttachBacking = extern struct { hdr: Hdr, resource_id: u32, nr_entries: u32, addr: u64, length: u32, pad: u32 = 0 };
const CtxResource = extern struct { hdr: Hdr, resource_id: u32, pad: u32 = 0 };
const Box = extern struct { x: u32, y: u32, z: u32, w: u32, h: u32, d: u32 };
const Transfer3d = extern struct { hdr: Hdr, box: Box, offset: u64, resource_id: u32, level: u32, stride: u32, layer_stride: u32 };

var resp: [4096]u8 align(8) = undefined;
var rt_px: [DIM * DIM]u32 align(16) = undefined;
var vb: [3 * 8]f32 align(16) = undefined; // x y z w, r g b a per vertex
var sub: [1024]u32 align(8) = undefined;
var sub_n: usize = 0;

fn cmd(req: anytype) u32 {
    const T = @TypeOf(req);
    return vgpu.rawCommand(std.mem.asBytes(&req)[0..@sizeOf(T)], resp[0..]);
}

fn rd(off: usize) u32 {
    return std.mem.readInt(u32, resp[off..][0..4], .little);
}

// ---- Gallium command stream (virgl_protocol.h) ----------------------------------
const CCMD_CREATE_OBJECT = 1;
const CCMD_BIND_OBJECT = 2;
const CCMD_SET_VIEWPORT_STATE = 4;
const CCMD_SET_FRAMEBUFFER_STATE = 5;
const CCMD_SET_VERTEX_BUFFERS = 6;
const CCMD_CLEAR = 7;
const CCMD_DRAW_VBO = 8;
const CCMD_BIND_SHADER = 31;
const OBJ_BLEND = 1;
const OBJ_RASTERIZER = 2;
const OBJ_DSA = 3;
const OBJ_SHADER = 4;
const OBJ_VERTEX_ELEMENTS = 5;
const OBJ_SURFACE = 8;
const FMT_B8G8R8A8 = 1;
const FMT_R32G32B32A32_FLOAT = 31;
const FMT_R8_UNORM = 64;

fn begin(c: u32, obj: u32, len: u32) void {
    sub[sub_n] = (len << 16) | (obj << 8) | c;
    sub_n += 1;
}
fn put(v: u32) void {
    sub[sub_n] = v;
    sub_n += 1;
}
fn putf(v: f32) void {
    put(@bitCast(v));
}
fn shader(handle: u32, kind: u32, text: []const u8) void {
    const n = text.len + 1; // with the NUL
    const words: u32 = @intCast((n + 3) / 4);
    begin(CCMD_CREATE_OBJECT, OBJ_SHADER, 5 + words);
    put(handle);
    put(kind);
    put(@intCast(n)); // offlen: the whole text in this command
    put(300); // num_tokens: room for the parsed program
    put(0); // no stream output
    const bytes = std.mem.sliceAsBytes(sub[sub_n .. sub_n + words]);
    @memset(bytes, 0);
    @memcpy(bytes[0..text.len], text);
    sub_n += words;
    begin(CCMD_BIND_SHADER, 0, 2);
    put(handle);
    put(kind);
}

fn submit() bool {
    const Sub = extern struct { hdr: Hdr, size: u32, pad: u32 = 0 };
    var buf: [@sizeOf(Sub) + @sizeOf(@TypeOf(sub))]u8 align(8) = undefined;
    const h: Sub = .{ .hdr = .{ .type = CMD_SUBMIT_3D, .ctx_id = CTX }, .size = @intCast(sub_n * 4) };
    @memcpy(buf[0..@sizeOf(Sub)], std.mem.asBytes(&h));
    @memcpy(buf[@sizeOf(Sub)..][0 .. sub_n * 4], std.mem.sliceAsBytes(sub[0..sub_n]));
    const t = vgpu.rawCommand(buf[0 .. @sizeOf(Sub) + sub_n * 4], resp[0..]);
    sub_n = 0;
    return t == RESP_OK_NODATA;
}

fn probeCapsets() void {
    const n = @as(*volatile u32, @ptrFromInt(vgpu.device_cfg + 12)).*;
    serial.print("virgl: {d} capsets\n", .{n});
    var i: u32 = 0;
    while (i < n and i < 8) : (i += 1) {
        if (cmd(CapsetInfoReq{ .hdr = .{ .type = CMD_GET_CAPSET_INFO }, .index = i }) != RESP_OK_CAPSET_INFO) {
            serial.print("virgl: GET_CAPSET_INFO {d} failed\n", .{i});
            continue;
        }
        const id = rd(24);
        const ver = rd(28);
        const size = rd(32);
        const name: []const u8 = switch (id) {
            1 => "virgl",
            2 => "virgl2",
            3 => "gfxstream-vulkan",
            4 => "venus",
            5 => "cross-domain",
            6 => "drm",
            else => "?",
        };
        serial.print("virgl: capset {d}: id {d} ({s}) max_version {d} size {d}\n", .{ i, id, name, ver, size });
        if ((id != 1 and id != 2) or size + 24 > resp.len) continue;
        if (cmd(CapsetReq{ .hdr = .{ .type = CMD_GET_CAPSET }, .id = id, .version = ver }) != RESP_OK_CAPSET) {
            serial.print("virgl:   GET_CAPSET failed\n", .{});
            continue;
        }
        // virgl_caps_v1 after the 24-byte header: max_version, four 64-bit
        // x 8 format masks (sampler, render, depthstencil, vertexbuffer),
        // bset, glsl_level, max_texture_array_layers, max_streamout_buffers,
        // max_dual_source_render_targets, max_render_targets, max_samples,
        // prim_mask, max_tbo_size, max_uniform_blocks, max_viewports.
        const c = 24;
        const render_mask0 = rd(c + 4 + 64);
        serial.print("virgl:   caps v{d}: glsl {d}, render targets {d}, samples {d}, prim_mask 0x{x}, uniform blocks {d}, viewports {d}, B8G8R8A8 renders {}, bset 0x{x}\n", .{
            rd(c), rd(c + 264), rd(c + 280), rd(c + 284), rd(c + 288), rd(c + 296), rd(c + 300), render_mask0 & (1 << FMT_B8G8R8A8) != 0, rd(c + 260),
        });
    }
}

fn selfTest() bool {
    var cc: CtxCreate = .{ .hdr = .{ .type = CMD_CTX_CREATE, .ctx_id = CTX }, .nlen = 6, .name = @splat(0) };
    @memcpy(cc.name[0..6], "berrry");
    if (cmd(cc) != RESP_OK_NODATA) return why("CTX_CREATE");
    // Render target: 2D, B8G8R8A8, bind RENDER_TARGET | SAMPLER_VIEW.
    if (cmd(Create3d{ .hdr = .{ .type = CMD_RESOURCE_CREATE_3D }, .resource_id = RT_RES, .target = 2, .format = FMT_B8G8R8A8, .bind = 2 | 8, .width = DIM, .height = DIM, .depth = 1, .array_size = 1, .last_level = 0, .nr_samples = 0, .flags = 0 }) != RESP_OK_NODATA)
        return why("RESOURCE_CREATE_3D (target)");
    if (cmd(AttachBacking{ .hdr = .{ .type = CMD_RESOURCE_ATTACH_BACKING }, .resource_id = RT_RES, .nr_entries = 1, .addr = arch.physAddr(&rt_px), .length = @sizeOf(@TypeOf(rt_px)) }) != RESP_OK_NODATA)
        return why("ATTACH_BACKING (target)");
    if (cmd(CtxResource{ .hdr = .{ .type = CMD_CTX_ATTACH_RESOURCE, .ctx_id = CTX }, .resource_id = RT_RES }) != RESP_OK_NODATA) return why("CTX_ATTACH_RESOURCE (target)");
    // Vertex buffer: PIPE_BUFFER, bind VERTEX_BUFFER.
    if (cmd(Create3d{ .hdr = .{ .type = CMD_RESOURCE_CREATE_3D }, .resource_id = VB_RES, .target = 0, .format = FMT_R8_UNORM, .bind = 16, .width = @sizeOf(@TypeOf(vb)), .height = 1, .depth = 1, .array_size = 1, .last_level = 0, .nr_samples = 0, .flags = 0 }) != RESP_OK_NODATA)
        return why("RESOURCE_CREATE_3D (vertices)");
    if (cmd(AttachBacking{ .hdr = .{ .type = CMD_RESOURCE_ATTACH_BACKING }, .resource_id = VB_RES, .nr_entries = 1, .addr = arch.physAddr(&vb), .length = @sizeOf(@TypeOf(vb)) }) != RESP_OK_NODATA)
        return why("ATTACH_BACKING (vertices)");
    if (cmd(CtxResource{ .hdr = .{ .type = CMD_CTX_ATTACH_RESOURCE, .ctx_id = CTX }, .resource_id = VB_RES }) != RESP_OK_NODATA) return why("CTX_ATTACH_RESOURCE (vertices)");
    // A green triangle over the middle (clip space), in guest RAM -> host.
    vb = .{
        -0.8, -0.8, 0, 1, 0, 1, 0, 1,
        0.8,  -0.8, 0, 1, 0, 1, 0, 1,
        0,    0.8,  0, 1, 0, 1, 0, 1,
    };
    if (cmd(Transfer3d{ .hdr = .{ .type = CMD_TRANSFER_TO_HOST_3D, .ctx_id = CTX }, .box = .{ .x = 0, .y = 0, .z = 0, .w = @sizeOf(@TypeOf(vb)), .h = 1, .d = 1 }, .offset = 0, .resource_id = VB_RES, .level = 0, .stride = 0, .layer_stride = 0 }) != RESP_OK_NODATA)
        return why("TRANSFER_TO_HOST_3D (vertices)");

    sub_n = 0;
    // surface 1 on the target, framebuffer = it
    begin(CCMD_CREATE_OBJECT, OBJ_SURFACE, 5);
    put(1);
    put(RT_RES);
    put(FMT_B8G8R8A8);
    put(0);
    put(0);
    begin(CCMD_SET_FRAMEBUFFER_STATE, 0, 3);
    put(1);
    put(0);
    put(1);
    // clear to blue (r g b a floats, depth f64, stencil)
    begin(CCMD_CLEAR, 0, 8);
    put(4); // PIPE_CLEAR_COLOR0
    putf(0);
    putf(0);
    putf(1);
    putf(1);
    put(0);
    put(0);
    put(0);
    // states: no blend (colormask rgba), no depth, fill, no cull
    begin(CCMD_CREATE_OBJECT, OBJ_BLEND, 11);
    put(2);
    put(0);
    put(0);
    put(0xf << 27);
    for (0..7) |_| put(0);
    begin(CCMD_BIND_OBJECT, OBJ_BLEND, 1);
    put(2);
    begin(CCMD_CREATE_OBJECT, OBJ_DSA, 5);
    put(3);
    put(0);
    put(0);
    put(0);
    put(0);
    begin(CCMD_BIND_OBJECT, OBJ_DSA, 1);
    put(3);
    begin(CCMD_CREATE_OBJECT, OBJ_RASTERIZER, 9);
    put(4);
    put((1 << 1) | (1 << 29)); // depth_clip, half_pixel_center
    putf(1);
    put(0);
    put(0);
    putf(1);
    putf(0);
    putf(0);
    putf(0);
    begin(CCMD_BIND_OBJECT, OBJ_RASTERIZER, 1);
    put(4);
    // vertex elements: position (float4 at 0), colour (float4 at 16)
    begin(CCMD_CREATE_OBJECT, OBJ_VERTEX_ELEMENTS, 9);
    put(5);
    put(0);
    put(0);
    put(0);
    put(FMT_R32G32B32A32_FLOAT);
    put(16);
    put(0);
    put(0);
    put(FMT_R32G32B32A32_FLOAT);
    begin(CCMD_BIND_OBJECT, OBJ_VERTEX_ELEMENTS, 1);
    put(5);
    begin(CCMD_SET_VERTEX_BUFFERS, 0, 3);
    put(32);
    put(0);
    put(VB_RES);
    shader(6, 0, "VERT\nDCL IN[0]\nDCL IN[1]\nDCL OUT[0], POSITION\nDCL OUT[1], GENERIC[0]\n  0: MOV OUT[0], IN[0]\n  1: MOV OUT[1], IN[1]\n  2: END\n");
    shader(7, 1, "FRAG\nDCL IN[0], GENERIC[0], LINEAR\nDCL OUT[0], COLOR\n  0: MOV OUT[0], IN[0]\n  1: END\n");
    // viewport: the whole target
    begin(CCMD_SET_VIEWPORT_STATE, 0, 7);
    put(0);
    putf(DIM / 2);
    putf(DIM / 2);
    putf(0.5);
    putf(DIM / 2);
    putf(DIM / 2);
    putf(0.5);
    // DRAW_VBO: start 0, count 3, TRIANGLES, not indexed, 1 instance
    begin(CCMD_DRAW_VBO, 0, 12);
    put(0);
    put(3);
    put(4);
    put(0);
    put(1);
    put(0);
    put(0);
    put(0);
    put(0);
    put(0);
    put(2);
    put(0);
    if (!submit()) return why("SUBMIT_3D");
    @memset(&rt_px, 0);
    if (cmd(Transfer3d{ .hdr = .{ .type = CMD_TRANSFER_FROM_HOST_3D, .ctx_id = CTX }, .box = .{ .x = 0, .y = 0, .z = 0, .w = DIM, .h = DIM, .d = 1 }, .offset = 0, .resource_id = RT_RES, .level = 0, .stride = DIM * 4, .layer_stride = 0 }) != RESP_OK_NODATA)
        return why("TRANSFER_FROM_HOST_3D");
    const corner = rt_px[1 * DIM + 1];
    const centre = rt_px[(DIM / 2) * DIM + DIM / 2];
    // B8G8R8A8 in memory: 0xAARRGGBB as a little-endian u32
    const ok = corner & 0xffffff == 0x0000ff and centre & 0xffffff == 0x00ff00;
    serial.print("virgl: self-test {s}: clear -> corner 0x{x:0>8} (want blue 0x..0000ff), triangle -> centre 0x{x:0>8} (want green 0x..00ff00)\n", .{ if (ok) "PASS" else "FAIL", corner, centre });
    return ok;
}

fn why(what: []const u8) bool {
    serial.print("virgl: self-test FAIL at {s} (response 0x{x})\n", .{ what, rd(0) });
    return false;
}

/// After virtio_gpu.init: nothing unless VIRGL was negotiated.
pub fn probe() void {
    if (!vgpu.active or !vgpu.virgl) {
        if (vgpu.active) serial.print("virgl: not offered (plain virtio-gpu)\n", .{});
        return;
    }
    probeCapsets();
    _ = selfTest();
}
