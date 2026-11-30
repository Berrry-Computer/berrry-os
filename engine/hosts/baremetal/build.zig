//! Berrry OS bare-metal kernel: i386 freestanding, multiboot1.
//!
//!   zig build                 kernel with the engine (zig-out/bin/berrry.elf)
//!   zig build -Ddemo=true     driver bring-up screen only, no C linked
//!
//! Everything new is Zig (src/): entry, drivers, allocator, libc, ramfs and
//! the BerrryHost. The only C is the shared engine (engine/*.c) and QuickJS,
//! compiled here against the musl *headers* that ship with Zig (declarations
//! only: every libc function they declare that the engine calls is
//! implemented in src/libc.zig).
const std = @import("std");

const engine_sources = [_][]const u8{
    "util.c",          "modules.c",            "raster.c",      "shape.c",
    "bidi.c",          "canvas.c",             "canvas_ext.c",  "terminal.c",
    "input.c",         "env.c",                "fs.c",          "widgets.c",
    "state.c",         "runtime.c",            "bridge_net.c",  "services.c",
    "trace.c",         "layers_env.c",         "midi.c",        "layers/layer_model.c",
    "layers/layer_cpu.c", "layers/layer_gpu_none.c", "layers/layer_scene.c",
};
const qjs_sources = [_][]const u8{ "quickjs.c", "libregexp.c", "libunicode.c", "cutils.c", "dtoa.c" };

pub fn build(b: *std.Build) void {
    const target = b.resolveTargetQuery(.{
        .cpu_arch = .x86,
        .os_tag = .freestanding,
        .abi = .none,
        // i686 without MMX/SSE: x87 floats only, so DOSBox-X's CPU cores run it.
        .cpu_model = .{ .explicit = &std.Target.x86.cpu.pentiumpro },
    });
    const optimize = b.option(std.builtin.OptimizeMode, "optimize", "Zig code optimize mode") orelse .ReleaseSafe;
    const demo = b.option(bool, "demo", "Driver bring-up screen without the engine") orelse false;
    const qjs_dir = b.option([]const u8, "quickjs", "QuickJS source dir") orelse
        "../../../tools/kindle/artifacts/quickjs-2026-06-04";

    const opts = b.addOptions();
    opts.addOption(bool, "demo", demo);

    const kernel = b.addExecutable(.{
        .name = "berrry.elf",
        .root_source_file = b.path("src/main.zig"),
        .target = target,
        .optimize = optimize,
        .single_threaded = true,
        .strip = false,
    });
    kernel.root_module.addOptions("build_options", opts);
    kernel.root_module.stack_protector = false;
    kernel.root_module.red_zone = false;
    kernel.root_module.omit_frame_pointer = false; // panic stack traces
    kernel.setLinkerScript(b.path("linker.ld"));
    kernel.entry = .{ .symbol_name = "_start" };

    // Zig's own lib dir (for its bundled musl headers): next to the real zig
    // binary, <prefix>/lib/zig or <prefix>/lib.
    const zig_lib = b.option([]const u8, "zig-lib", "Zig lib dir (has libc/include)") orelse blk: {
        const exe = std.fs.realpathAlloc(b.allocator, b.graph.zig_exe) catch break :blk "";
        const prefix = std.fs.path.dirname(std.fs.path.dirname(exe) orelse "") orelse "";
        for ([_][]const u8{ "lib/zig", "lib" }) |sub| {
            const cand = b.pathJoin(&.{ prefix, sub });
            const probe = b.pathJoin(&.{ cand, "libc/include/generic-musl" });
            std.fs.accessAbsolute(probe, .{}) catch continue;
            break :blk cand;
        }
        break :blk "";
    };
    const musl_inc = [_][]const u8{
        b.pathJoin(&.{ zig_lib, "libc/include/x86-linux-musl" }),
        b.pathJoin(&.{ zig_lib, "libc/include/generic-musl" }),
        b.pathJoin(&.{ zig_lib, "libc/include/any-linux-any" }),
    };
    const inc_dirs = [_][]const u8{ "../..", "../../layers", qjs_dir, "../../../app/jni", "../../vendor/harfbuzz/src" };

    // The Zig side @cImports engine.h (BerrryHost, Runner, Options) and libc
    // headers for struct layouts, so it sees the same include paths.
    for (musl_inc) |d| kernel.root_module.addSystemIncludePath(.{ .cwd_relative = d });
    for (inc_dirs) |d| kernel.root_module.addIncludePath(b.path(d));
    kernel.root_module.addCMacro("_GNU_SOURCE", "1");
    kernel.root_module.addCMacro("__thread", "");
    kernel.root_module.addCMacro("_Thread_local", "");

    if (!demo) {
        // C at ReleaseSmall in its own library: the Zig code keeps its safety
        // checks, the C gets no UBSan traps (QuickJS relies on -fwrapv etc).
        const clib = b.addStaticLibrary(.{
            .name = "berrry-engine",
            .target = target,
            .optimize = .ReleaseSmall,
            .single_threaded = true,
        });
        clib.root_module.stack_protector = false;
        for (musl_inc) |d| clib.root_module.addSystemIncludePath(.{ .cwd_relative = d });
        for (inc_dirs) |d| clib.root_module.addIncludePath(b.path(d));
        const common = [_][]const u8{
            "-D_GNU_SOURCE",
            "-fwrapv",
            "-ffreestanding",
            "-fno-stack-protector",
            // One thread, no TLS segment set up: thread-locals are globals.
            "-D__thread=",
            "-D_Thread_local=",
            "-DBERRRY_VERSION_NAME=\"baremetal\"",
            "-DBERRRY_VERSION_CODE=0",
            "-DCONFIG_VERSION=\"2026-06-04\"",
            // quickjs.c calls malloc_usable_size without its header on
            // non-glibc; the implicit int-returning declaration is ABI-equal to
            // size_t on i386. (`-include malloc.h` would be cleaner, but Zig's
            // build-lib reads the separate "malloc.h" token as a source file.)
            "-Wno-implicit-function-declaration",
            "-Wno-everything",
        };
        clib.addCSourceFiles(.{ .root = b.path("../.."), .files = &engine_sources, .flags = &common });
        clib.addCSourceFiles(.{ .root = b.path(qjs_dir), .files = &qjs_sources, .flags = &common });
        kernel.linkLibrary(clib);
    }

    b.installArtifact(kernel);
}
