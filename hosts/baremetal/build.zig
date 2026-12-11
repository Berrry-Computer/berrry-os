//! Berrry OS bare-metal kernel. Zig 0.17.0 (pinned by tools/baremetal/zig.sh).
//!
//!   zig build                 i386 kernel with the engine (zig-out/bin/berrry.elf)
//!   zig build -Ddemo=true     driver bring-up screen only, no C linked
//!   zig build -Darch=x86_64   x86_64 kernel, Limine protocol (BIOS or UEFI)
//!   zig build -Darch=aarch64  aarch64 kernel for QEMU virt (-kernel ELF);
//!     -Dboard=raspi4|raspi3   ... for a Raspberry Pi: also kernel8.img
//!
//! The CPU layer lives in src/arch/{x86,aarch64}/ (src/arch.zig picks it).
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
    "state.c",         "runtime.c",            "bridge_net.c",  "bcp.c", "boot.c", "services.c",
    "trace.c",         "layers_env.c",         "midi.c",        "layers/layer_model.c",
    "layers/layer_cpu.c", "layers/layer_gpu_none.c", "layers/layer_scene.c",
};
const qjs_sources = [_][]const u8{ "quickjs.c", "libregexp.c", "libunicode.c", "cutils.c", "dtoa.c" };

/// Zig's bundled musl headers (lib/libc/include/...); [0] is per arch.
fn muslInc(arch: Arch) [3][]const u8 {
    return .{
        switch (arch) {
            .x86 => "libc/include/x86-linux-musl",
            .x86_64 => "libc/include/x86_64-linux-musl",
            .aarch64 => "libc/include/aarch64-linux-musl",
        },
        "libc/include/generic-musl",
        "libc/include/any-linux-any",
    };
}

pub const Arch = enum { x86, x86_64, aarch64 };
pub const Board = enum { pc, virt, raspi3, raspi4 };

fn zigLib(sub: []const u8) std.Build.LazyPath {
    return .{ .relative = .{ .base = .zig_lib, .sub_path = sub } };
}

pub fn build(b: *std.Build) void {
    const arch = b.option(Arch, "arch", "x86 (i386, default), x86_64 or aarch64") orelse .x86;
    const board = b.option(Board, "board", "aarch64: virt (default), raspi4 or raspi3") orelse (if (arch == .aarch64) Board.virt else Board.pc);
    const musl_inc = muslInc(arch);
    const cpu_name = b.option([]const u8, "cpu", "pentium (default, i586), pentiumpro (i686: CMOV) or pentium4 (SSE2: QEMU only)") orelse "pentium";
    const target = if (arch == .x86_64) b.resolveTargetQuery(.{
        .cpu_arch = .x86_64,
        .os_tag = .freestanding,
        .abi = .none,
        // Baseline x86-64: SSE2 doubles (no x87 control-word games). AVX
        // and friends stay off: the ISR stubs save state with FXSAVE.
        .cpu_model = .{ .explicit = &std.Target.x86.cpu.x86_64 },
    }) else if (arch == .aarch64) b.resolveTargetQuery(.{
        .cpu_arch = .aarch64,
        .os_tag = .freestanding,
        .abi = .none,
        // ARMv8.0-A with FP/NEON: the Pi 3's Cortex-A53, the Pi 4's
        // Cortex-A72, and anything QEMU (TCG -cpu cortex-a72, hvf -cpu host).
        .cpu_model = .{ .explicit = &std.Target.aarch64.cpu.cortex_a53 },
    }) else b.resolveTargetQuery(.{
        .cpu_arch = .x86,
        .os_tag = .freestanding,
        .abi = .none,
        // i586 + x87, no CMOV/MMX/SSE. DOSBox-X's cores do not run CMOV
        // (normal/full: "Unhandled opcode 34d"; dynamic: mis-executes it,
        // the kernel looped in its first formatted print), and LLVM emits
        // it all over for i686. -Dcpu=pentiumpro for an i686 build.
        // -Dcpu=pentium4: doubles in SSE2 instead of x87 (QEMU TCG runs x87 as
        // 80-bit softfloat). DOSBox-X has no SSE2: QEMU images only.
        .cpu_model = .{ .explicit = if (std.mem.eql(u8, cpu_name, "pentiumpro")) &std.Target.x86.cpu.pentiumpro else if (std.mem.eql(u8, cpu_name, "pentium4")) &std.Target.x86.cpu.pentium4 else &std.Target.x86.cpu.pentium },
    });
    const optimize = b.option(std.builtin.Optimize, "optimize", "Zig code optimize mode") orelse .safe;
    const demo = b.option(bool, "demo", "Driver bring-up screen without the engine") orelse false;
    // -Dwine=true: link the wasm2c Windows guest (env.wine, wine_build.zig).
    const wine = b.option(bool, "wine", "Link the berrry-wine guest (env.wine)") orelse false;
    const x87_nan_safe = b.option(bool, "x87_nan_safe", "QuickJS relational ops test for NaN before an x87 compare (DOSBox-X)") orelse true;
    const qjs_dir = b.option([]const u8, "quickjs", "QuickJS source dir") orelse
        "../../hosts/kindle/artifacts/quickjs-2026-06-04";

    const opts = b.addOptions();
    opts.addOption(bool, "demo", demo);
    opts.addOption(bool, "wine", wine and !demo and arch != .x86_64);
    opts.addOption(Board, "board", board);

    const inc_dirs = [_][]const u8{ "../../engine", "../../engine/layers", qjs_dir, "../../hosts/android/jni", "../../engine/vendor/harfbuzz/src" };

    // engine.h (BerrryHost, Runner, Options) for the Zig side. @cImport is
    // gone in 0.17: the build translates the header into module "engine_c".
    const tc = b.addTranslateC(.{
        .root_source_file = b.path("../../engine/engine.h"),
        .target = target,
        .optimize = optimize,
        .link_libc = false,
    });
    for (musl_inc) |d| tc.addSystemIncludePath(zigLib(d));
    for (inc_dirs) |d| tc.addIncludePath(b.path(d));
    tc.defineCMacro("_GNU_SOURCE", "1");
    tc.defineCMacro("__thread", "");
    tc.defineCMacro("_Thread_local", "");

    const kmod = b.createModule(.{
        .root_source_file = b.path("src/main.zig"),
        .target = target,
        .optimize = optimize,
        .single_threaded = true,
        .strip = false,
        .stack_protector = false,
        .unwind_tables = .none, // 0.17 emits .eh_frame by default (~120 KB); we walk ebp
        .red_zone = false,
        .omit_frame_pointer = false, // panic stack traces
        // x86_64 runs in Limine's higher half (-2 GiB): the kernel code model.
        .code_model = if (arch == .x86_64) .kernel else .default,
    });
    kmod.addOptions("build_options", opts);
    kmod.addImport("engine_c", tc.createModule());
    // The Mozilla roots for HTTPS (src/tls.zig), pinned by
    // tools/baremetal/vendor-cacert.sh.
    kmod.addAnonymousImport("cacert.pem", .{ .root_source_file = b.path("vendor/cacert/cacert.pem") });
    // aarch64: the widget tree is linked in (arch/aarch64/common.zig);
    // mk-image.sh --arch aarch64 builds it first and passes -Droot_tar.
    if (arch == .aarch64) {
        const root_tar = b.option([]const u8, "root_tar", "aarch64: the ramfs tar to link into the kernel");
        kmod.addAnonymousImport("root.tar", .{ .root_source_file = if (root_tar) |p| .{ .cwd_relative = p } else b.addWriteFiles().add("empty.tar", "") });
    }

    const kernel = b.addExecutable(.{ .name = "berrry.elf", .root_module = kmod });
    kernel.setLinkerScript(b.path(switch (board) {
        .pc => if (arch == .x86_64) "linker-x86_64.ld" else "linker.ld",
        .virt => "linker-aarch64-virt.ld",
        .raspi3, .raspi4 => "linker-aarch64-pi.ld",
    }));
    kernel.entry = .{ .symbol_name = "_start" };

    if (!demo) {
        // C at ReleaseSmall in its own library: the Zig code keeps its safety
        // checks, the C gets no UBSan traps (QuickJS relies on -fwrapv etc).
        const cmod = b.createModule(.{
            .target = target,
            .optimize = .small,
            .single_threaded = true,
            .stack_protector = false,
        .unwind_tables = .none, // 0.17 emits .eh_frame by default (~120 KB); we walk ebp
            .sanitize_c = .off,
            .code_model = if (arch == .x86_64) .kernel else .default,
            // x86_64: interrupts land on the current stack (no red zone).
            .red_zone = if (arch == .x86_64) false else null,
        });
        for (musl_inc) |d| cmod.addSystemIncludePath(zigLib(d));
        for (inc_dirs) |d| cmod.addIncludePath(b.path(d));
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
            // size_t on i386.
            "-Wno-implicit-function-declaration",
            "-Wno-everything",
        };
        cmod.addCSourceFiles(.{ .root = b.path("../../engine"), .files = &engine_sources, .flags = &common });
        // DOSBox-X's x87 flags an unordered fucom as "greater": ordered
        // compares with NaN come out true. -Dx87_nan_safe (default on) builds
        // QuickJS's relational operators with a NaN bit test first
        // (hosts/kindle/quickjs-x87-nan-safe.patch).
        const qjs_flags: []const []const u8 = if (x87_nan_safe) &(common ++ [_][]const u8{"-DCONFIG_X87_NAN_SAFE"}) else &common;
        cmod.addCSourceFiles(.{ .root = b.path(qjs_dir), .files = &qjs_sources, .flags = qjs_flags });
        // env.audio (src/player_js.c) with minimp3 (vendor/minimp3/, CC0).
        cmod.addIncludePath(b.path("vendor/minimp3"));
        cmod.addCSourceFiles(.{ .root = b.path("src"), .files = &.{"player_js.c"}, .flags = &common });
        // The variadic libc entry points of the 64-bit kernels (fmt.zig).
        if (arch != .x86) cmod.addCSourceFiles(.{ .root = b.path("src"), .files = &.{"libc_va.c"}, .flags = &common });
        var musl_paths: [musl_inc.len]std.Build.LazyPath = undefined;
        for (musl_inc, 0..) |d, i| musl_paths[i] = zigLib(d);
        @import("net_build.zig").add(b, target, optimize, kmod, cmod, &musl_paths, &common);
        @import("claude_build.zig").add(b, cmod, &common);
        if (wine and arch != .x86_64) @import("wine_build.zig").add(b, target, kmod, &musl_paths, qjs_dir);
        const clib = b.addLibrary(.{ .name = "berrry-engine", .linkage = .static, .root_module = cmod });
        kmod.linkLibrary(clib);
    }

    b.installArtifact(kernel);

    // A Raspberry Pi boots a flat image (kernel8.img) the firmware copies to
    // 0x80000 and jumps into.
    if (board == .raspi3 or board == .raspi4) {
        const img = b.addObjCopy(kernel.getEmittedBin(), .{ .format = .binary });
        b.getInstallStep().dependOn(&b.addInstallBinFile(img.getOutput(), "kernel8.img").step);
    }
    if (arch == .aarch64) return;

    // berrry-boot.elf: the same kernel with only the loaded segments (no
    // section table, symbols or DWARF) for the disk image; berrry.elf keeps
    // everything for symbolizing panic addresses.
    const strip_tool = b.addExecutable(.{ .name = "elf_load_only", .root_module = b.createModule(.{
        .root_source_file = b.path("tools/elf_load_only.zig"),
        .target = b.graph.host,
        .optimize = .ReleaseSafe,
    }) });
    const strip_run = b.addRunArtifact(strip_tool);
    strip_run.addArtifactArg(kernel);
    const boot_elf = strip_run.addOutputFileArg("berrry-boot.elf");
    b.getInstallStep().dependOn(&b.addInstallBinFile(boot_elf, "berrry-boot.elf").step);
}
