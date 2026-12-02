//! Claude Code part of the bare-metal build (called from build.zig): the
//! portable Claude host (engine/claude_host: the `__host` binding and
//! HTTP/1.1 over the platform's byte streams) and src/claude_glue.c (the
//! ClaudePlatform table over claude_platform.zig) go into the engine
//! library, which has the QuickJS includes. docs/baremetal-claude.md.
const std = @import("std");

pub fn add(b: *std.Build, cmod: *std.Build.Module, c_flags: []const []const u8) void {
    cmod.addIncludePath(b.path("../../engine/claude_host"));
    cmod.addCSourceFiles(.{ .root = b.path("../../engine/claude_host"), .files = &.{ "claude_host.c", "claude_http.c" }, .flags = c_flags });
    cmod.addCSourceFiles(.{ .root = b.path("src"), .files = &.{"claude_glue.c"}, .flags = c_flags });
}
