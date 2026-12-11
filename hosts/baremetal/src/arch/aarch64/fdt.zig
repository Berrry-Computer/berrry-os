//! Just enough of a flattened device tree reader: the RAM banks of the
//! /memory node(s). QEMU virt and the Pi firmware hand one over in x0.
const std = @import("std");

pub const MAGIC: u32 = 0xd00dfeed;

fn be32(p: [*]const u8) u32 {
    return std.mem.readInt(u32, p[0..4], .big);
}

pub fn valid(addr: usize) bool {
    if (addr == 0 or addr % 4 != 0) return false;
    return be32(@ptrFromInt(addr)) == MAGIC;
}

pub fn totalSize(addr: usize) usize {
    return be32(@as([*]const u8, @ptrFromInt(addr)) + 4);
}

pub const Bank = struct { base: u64, size: u64 };

/// The first RAM bank (`reg` of the first node whose name starts with
/// "memory"), with the root's #address-cells / #size-cells.
pub fn memory(addr: usize) ?Bank {
    const h: [*]const u8 = @ptrFromInt(addr);
    const struct_off = be32(h + 8);
    const strings_off = be32(h + 12);
    var p: usize = struct_off;
    var depth: i32 = 0;
    var addr_cells: u32 = 2;
    var size_cells: u32 = 1;
    var in_memory = false;
    const strs = h + strings_off;
    while (true) {
        const tok = be32(h + p);
        p += 4;
        switch (tok) {
            1 => { // BEGIN_NODE
                const name: [*:0]const u8 = @ptrCast(h + p);
                const n = std.mem.len(name);
                p = std.mem.alignForward(usize, p + n + 1, 4);
                depth += 1;
                in_memory = depth == 2 and std.mem.startsWith(u8, name[0..n], "memory");
            },
            2 => { // END_NODE
                depth -= 1;
                in_memory = false;
            },
            3 => { // PROP
                const len = be32(h + p);
                const nameoff = be32(h + p + 4);
                const val = h + p + 8;
                p = std.mem.alignForward(usize, p + 8 + len, 4);
                const pname = std.mem.span(@as([*:0]const u8, @ptrCast(strs + nameoff)));
                if (depth == 1 and std.mem.eql(u8, pname, "#address-cells")) addr_cells = be32(val);
                if (depth == 1 and std.mem.eql(u8, pname, "#size-cells")) size_cells = be32(val);
                if (in_memory and std.mem.eql(u8, pname, "reg") and len >= (addr_cells + size_cells) * 4) {
                    var base: u64 = 0;
                    var size: u64 = 0;
                    var i: u32 = 0;
                    while (i < addr_cells) : (i += 1) base = (base << 32) | be32(val + i * 4);
                    while (i < addr_cells + size_cells) : (i += 1) size = (size << 32) | be32(val + i * 4);
                    if (size != 0) return .{ .base = base, .size = size };
                }
            },
            4 => {}, // NOP
            else => return null, // END or garbage
        }
    }
}
