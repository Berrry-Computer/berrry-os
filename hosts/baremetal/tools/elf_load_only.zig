//! Host tool run by build.zig: copy an ELF32 or ELF64 kernel keeping only what a
//! loader reads (ELF header, program headers, PT_LOAD contents) and drop
//! the section table, symbols and DWARF. `zig objcopy --strip-debug` reports
//! "unimplemented" for this i386 ELF in 0.17, and std.crypto.tls's DWARF
//! alone is ~45 MB. Usage: elf_load_only IN OUT
const std = @import("std");

pub fn main(init: std.process.Init) !void {
    const gpa = init.gpa;
    const io = init.io;
    const args = try init.minimal.args.toSlice(init.arena.allocator());
    if (args.len != 3) return error.Usage;
    const cwd = std.Io.Dir.cwd();
    const data = try cwd.readFileAlloc(io, args[1], gpa, .limited(1 << 30));
    defer gpa.free(data);
    if (data.len < 64 or !std.mem.eql(u8, data[0..4], "\x7fELF") or data[5] != 1) return error.NotElfLe;
    if (data[4] == 2) return elf64(gpa, io, cwd, data, args[2]);
    if (data[4] != 1) return error.NotElf32Le;
    const rd16 = struct {
        fn f(d: []const u8, o: usize) u16 {
            return std.mem.readInt(u16, d[o..][0..2], .little);
        }
    }.f;
    const rd32 = struct {
        fn f(d: []const u8, o: usize) u32 {
            return std.mem.readInt(u32, d[o..][0..4], .little);
        }
    }.f;
    const phoff = rd32(data, 28);
    const phentsize = rd16(data, 42);
    const phnum = rd16(data, 44);
    var end: usize = phoff + @as(usize, phentsize) * phnum;
    for (0..phnum) |i| {
        const ph = phoff + i * phentsize;
        if (rd32(data, ph) != 1) continue; // PT_LOAD
        end = @max(end, rd32(data, ph + 4) + rd32(data, ph + 16));
    }
    const out = try gpa.dupe(u8, data[0..end]);
    defer gpa.free(out);
    std.mem.writeInt(u32, out[32..36], 0, .little); // e_shoff
    std.mem.writeInt(u16, out[46..48], 0, .little); // e_shentsize
    std.mem.writeInt(u16, out[48..50], 0, .little); // e_shnum
    std.mem.writeInt(u16, out[50..52], 0, .little); // e_shstrndx
    try cwd.writeFile(io, .{ .sub_path = args[2], .data = out });
}

/// The same for ELF64 (the x86_64 kernel): e_phoff/e_shoff are 8 bytes,
/// program headers 56.
fn elf64(gpa: std.mem.Allocator, io: std.Io, cwd: std.Io.Dir, data: []const u8, out_path: []const u8) !void {
    const rd = struct {
        fn f(comptime T: type, d: []const u8, o: usize) T {
            return std.mem.readInt(T, d[o..][0..@sizeOf(T)], .little);
        }
    }.f;
    const phoff: usize = @intCast(rd(u64, data, 32));
    const phentsize = rd(u16, data, 54);
    const phnum = rd(u16, data, 56);
    var end: usize = phoff + @as(usize, phentsize) * phnum;
    for (0..phnum) |i| {
        const ph = phoff + i * phentsize;
        if (rd(u32, data, ph) != 1) continue; // PT_LOAD
        end = @max(end, @as(usize, @intCast(rd(u64, data, ph + 8) + rd(u64, data, ph + 32))));
    }
    const out = try gpa.dupe(u8, data[0..end]);
    defer gpa.free(out);
    std.mem.writeInt(u64, out[40..48], 0, .little); // e_shoff
    std.mem.writeInt(u16, out[58..60], 0, .little); // e_shentsize
    std.mem.writeInt(u16, out[60..62], 0, .little); // e_shnum
    std.mem.writeInt(u16, out[62..64], 0, .little); // e_shstrndx
    try cwd.writeFile(io, .{ .sub_path = out_path, .data = out });
}
