//! berrry-wine part of the bare-metal build (called from build.zig with
//! -Dwine=true): the wasm2c-compiled Windows guest (build/wine/wa_0.c ..
//! wa_<N-1>.c, ~38 MB of C in -Dwine-split=N files, the WINE_SPLIT that
//! generated them; 1 = one wa.c; docs/wine-split-build.md), its generated QuickJS binding (build/wine/wine_bind.c), the glue in
//! engine/wine/ and wasm2c's runtime, as one static library at ReleaseFast.
//!
//! The generated C comes from `WINE_GEN_ONLY=1 tools/wine/build-wine.sh`
//! (tools/baremetal/mk-image.sh --wine runs it). Memory checks are explicit
//! bounds checks, as on every 32-bit host (the Kindle), and no mmap: a 32-bit kernel has
//! no room for wasm2c's 8 GiB guard region, and there is no paging anyway.
//! docs/berrry-wine.md "Targets".
const std = @import("std");

pub fn add(
    b: *std.Build,
    target: std.Build.ResolvedTarget,
    kmod: *std.Build.Module,
    musl_inc: []const std.Build.LazyPath,
    qjs_dir: []const u8,
) void {
    const wine_dir = b.option([]const u8, "wine-dir", "generated guest dir (wa.c, wa.h, wine_bind.c)") orelse "../../build/wine";
    const wabt_dir = b.option([]const u8, "wabt-dir", "wabt checkout (wasm2c runtime)") orelse "../../build/third_party/wabt";
    const simde_dir = b.option([]const u8, "simde-dir", "SIMDe checkout") orelse "../../build/third_party/simde";
    const split = b.option(u32, "wine-split", "WINE_SPLIT the guest C was generated with (wa_0.c .. wa_<N-1>.c; 1 = wa.c)") orelse 8;
    const w2c = b.pathJoin(&.{ wabt_dir, "wasm2c" });

    const wmod = b.createModule(.{
        .target = target,
        // The interpreter is the hot path: -O2-class code, no UBSan traps.
        .optimize = .ReleaseFast,
        .single_threaded = true,
        .stack_protector = false,
        .unwind_tables = .none,
        .sanitize_c = .off,
        .omit_frame_pointer = false,
    });
    for (musl_inc) |d| wmod.addSystemIncludePath(d);
    for ([_][]const u8{ w2c, simde_dir, "../../engine/wine", wine_dir, qjs_dir, "../../engine" }) |d| wmod.addIncludePath(b.path(d));
    const flags = [_][]const u8{
        "-D_GNU_SOURCE",
        "-fwrapv",
        "-ffreestanding",
        "-fno-stack-protector",
        // Thread locals as plain globals in .wtls, which fiber.zig swaps
        // per guest thread (threads.zig: pthreads on fibers).
        "-D__thread=__attribute__((section(\".wtls\")))",
        "-D_Thread_local=__attribute__((section(\".wtls\")))",
        "-Dpthread_create=berrry_wine_pthread_create",
        "-Dpthread_join=berrry_wine_pthread_join",
        "-DWASM_RT_MEMCHECK_BOUNDS_CHECK=1",
        // No mmap on bare metal: on a 64-bit target wasm2c would otherwise
        // reserve the linear memory with mmap + mprotect; calloc it instead.
        "-DWASM_RT_USE_MMAP=0",
        "-Wno-implicit-function-declaration",
        "-Wno-everything",
    };
    wmod.addCSourceFiles(.{ .root = b.path(wine_dir), .files = &.{"wine_bind.c"}, .flags = &flags });
    // The guest itself, with the futex table its atomic wait/notify calls
    // land in declared first (engine/wine/berrry_wasm_atomics.h;
    // tools/wine/patches/wabt-atomic-wait.patch), as build-wine.sh does with
    // -include. The path is relative to this directory: zig opens -include files
    // from the build root (its cache check), not through the include path.
    const guest: []const []const u8 = if (split == 1) &.{"wa.c"} else blk: {
        const names = b.allocator.alloc([]const u8, split) catch @panic("OOM");
        for (names, 0..) |*n, i| n.* = b.fmt("wa_{d}.c", .{i});
        break :blk names;
    };
    const guest_flags = std.mem.concat(b.allocator, []const u8, &.{ &flags, &.{ "-include", "../../engine/wine/berrry_wasm_atomics.h" } }) catch @panic("OOM");
    wmod.addCSourceFiles(.{ .root = b.path(wine_dir), .files = guest, .flags = guest_flags });
    wmod.addCSourceFiles(.{ .root = b.path("../../engine/wine"), .files = &.{
        "wine_env.c",           "wine_threads.c",     "wine_audio.c",       "wine_fs.c",
        "berrry_wasm_atomics.c", "gps/gps_service.c", "gps/gps_exec.c",     "gps/gps_gles.c",
        "gps/gps_ir_glsl.c",    "gps/gps_soft.c",
    }, .flags = &flags });
    wmod.addCSourceFiles(.{ .root = b.path(w2c), .files = &.{ "wasm-rt-impl.c", "wasm-rt-mem-impl.c" }, .flags = &flags });
    const lib = b.addLibrary(.{ .name = "berrry-wine", .linkage = .static, .root_module = wmod });
    kmod.linkLibrary(lib);
}
