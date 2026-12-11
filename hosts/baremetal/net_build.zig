//! Networking part of the bare-metal build (called from build.zig):
//! lwIP 2.2.1 (vendor/lwip, NO_SYS=1) as its own static library,
//! its headers translated for the Zig side (module "lwip_c", used by
//! src/net.zig and src/http.zig), and src/http_js.c (the env.http JS
//! glue) added to the engine library, which has the QuickJS includes.
const std = @import("std");

const lwip_sources = [_][]const u8{
    "core/init.c",       "core/def.c",        "core/dns.c",        "core/inet_chksum.c",
    "core/ip.c",         "core/mem.c",        "core/memp.c",       "core/netif.c",
    "core/pbuf.c",       "core/raw.c",        "core/stats.c",      "core/sys.c",
    "core/tcp.c",        "core/tcp_in.c",     "core/tcp_out.c",    "core/timeouts.c",
    "core/udp.c",        "core/ipv4/dhcp.c",  "core/ipv4/etharp.c", "core/ipv4/icmp.c",
    "core/ipv4/ip4.c",   "core/ipv4/ip4_addr.c", "core/ipv4/ip4_frag.c", "netif/ethernet.c",
};

pub fn add(
    b: *std.Build,
    target: std.Build.ResolvedTarget,
    optimize: std.builtin.OptimizeMode,
    kmod: *std.Build.Module,
    cmod: *std.Build.Module,
    musl_inc: []const std.Build.LazyPath,
    c_flags: []const []const u8,
) void {
    const lwip_inc = b.path("vendor/lwip/src/include");
    const port_inc = b.path("src/lwip");

    const lmod = b.createModule(.{
        .target = target,
        .optimize = .small,
        .single_threaded = true,
        .stack_protector = false,
        .unwind_tables = .none,
        .sanitize_c = .off,
        // x86_64: the higher-half kernel code model, no red zone (build.zig).
        .code_model = if (target.result.cpu.arch == .x86_64) .kernel else .default,
        .red_zone = if (target.result.cpu.arch == .x86_64) false else null,
    });
    for (musl_inc) |d| lmod.addSystemIncludePath(d);
    lmod.addIncludePath(port_inc);
    lmod.addIncludePath(lwip_inc);
    lmod.addCSourceFiles(.{
        .root = b.path("vendor/lwip/src"),
        .files = &lwip_sources,
        .flags = &.{ "-ffreestanding", "-fno-stack-protector", "-fwrapv", "-Wno-everything" },
    });
    const lib = b.addLibrary(.{ .name = "lwip", .linkage = .static, .root_module = lmod });
    kmod.linkLibrary(lib);

    const tc = b.addTranslateC(.{
        .root_source_file = b.path("src/lwip/lwip_zig.h"),
        .target = target,
        .optimize = optimize,
        .link_libc = false,
    });
    for (musl_inc) |d| tc.addSystemIncludePath(d);
    tc.addIncludePath(port_inc);
    tc.addIncludePath(lwip_inc);
    kmod.addImport("lwip_c", tc.createModule());

    cmod.addCSourceFiles(.{ .root = b.path("src"), .files = &.{"http_js.c"}, .flags = c_flags });
}
