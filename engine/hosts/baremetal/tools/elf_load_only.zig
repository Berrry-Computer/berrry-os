//! Host tool run by build.zig: copy an ELF32 kernel keeping only what a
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
    if (data.len < 52 or !std.mem.eql(u8, data[0..4], "\x7fELF") or data[4] != 1 or data[5] != 1) return error.NotElf32Le;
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
