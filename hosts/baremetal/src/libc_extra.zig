//! libc calls only the Claude host (engine/claude_host) references, kept
//! out of libc.zig: one user (uid/gid 0), no symlinks on the ramfs, and
//! utimensat that sets the ramfs mtime.
const std = @import("std");
const vfs = @import("vfs.zig");
const libc = @import("libc.zig");
const E = libc.E;

export fn getuid() c_uint {
    return 0;
}
export fn getgid() c_uint {
    return 0;
}
export fn geteuid() c_uint {
    return 0;
}

/// Nothing on the ramfs is a link: EINVAL for a path that exists.
export fn readlink(path: [*:0]const u8, _: [*]u8, _: usize) isize {
    if (vfs.lookup(std.mem.span(path)) == null) return libc.fail(E.NOENT);
    return libc.fail(E.INVAL);
}

export fn symlink(_: [*:0]const u8, _: [*:0]const u8) c_int {
    return libc.fail(E.PERM);
}

const Timespec = libc.Timespec;
comptime {
    libc.time64Export(&__utimensat_time64, "utimensat");
    libc.time64Export(&__utimes_time64, "utimes");
}
const Timeval = if (@import("builtin").cpu.arch == .x86) extern struct { sec: i64 align(4), usec: i64 align(4) } else extern struct { sec: i64, usec: i64 };

/// musl's time64 utimes (engine/fs.c's conform stamps): the mtime only.
export fn __utimes_time64(path: [*:0]const u8, tv: ?*const [2]Timeval) c_int {
    const n = vfs.lookup(std.mem.span(path)) orelse return libc.fail(E.NOENT);
    n.mtime = if (tv) |t| t[1].sec else @divFloor(libc.realtimeMs(), 1000);
    return 0;
}
const UTIME_NOW: c_long = 0x3fffffff;
const UTIME_OMIT: c_long = 0x3ffffffe;

/// musl's time64 utimensat: only the mtime (times[1]) is kept.
export fn __utimensat_time64(_: c_int, path: [*:0]const u8, times: ?*const [2]Timespec, _: c_int) c_int {
    const n = vfs.lookup(std.mem.span(path)) orelse return libc.fail(E.NOENT);
    if (times) |t| {
        if (t[1].nsec == UTIME_OMIT) return 0;
        n.mtime = if (t[1].nsec == UTIME_NOW) @divFloor(libc.realtimeMs(), 1000) else t[1].sec;
    } else n.mtime = @divFloor(libc.realtimeMs(), 1000);
    return 0;
}
