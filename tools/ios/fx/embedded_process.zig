const std = @import("std");
const io_mod = @import("io.zig");

const Process = extern struct {
    id: u64,
    input_fd: c_int,
    output_fd: c_int,
    error_fd: c_int,
};
pub const API = extern struct {
    start: *const fn (c_int, [*]const [*:0]const u8, [*:null]const ?[*:0]const u8, [*:0]const u8, *Process) callconv(.c) c_int,
    cancel: *const fn (u64) callconv(.c) c_int,
    wait: *const fn (u64, *c_int) callconv(.c) c_int,
};
pub const PipelineStart = *const fn (c_int, [*]const c_int, [*]const [*]const [*:0]const u8, [*:null]const ?[*:0]const u8, [*:0]const u8, *Process) callconv(.c) c_int;
var pipeline_start: ?PipelineStart = null;
pub const PipelineCharge = *const fn (?*anyopaque, usize) callconv(.c) c_int;
pub const MeteredPipelineStart = *const fn (c_int, [*]const c_int, [*]const [*]const [*:0]const u8, [*:null]const ?[*:0]const u8, [*:0]const u8, PipelineCharge, ?*anyopaque, *Process) callconv(.c) c_int;
var metered_pipeline_start: ?MeteredPipelineStart = null;
var api: ?API = null;
var original: ?*const std.Io.VTable = null;
var wrapped: std.Io.VTable = undefined;

// Configure only between serialized Fx invocations, with no outstanding children.
pub fn configure(value: ?*const API) callconv(.c) void {
    api = if (value) |v| v.* else null;
}

pub fn configurePipeline(value: ?PipelineStart) callconv(.c) void {
    pipeline_start = value;
}

pub fn available() bool {
    return api != null and pipeline_start != null;
}

pub fn configureMeteredPipeline(value: ?MeteredPipelineStart) callconv(.c) void {
    metered_pipeline_start = value;
}
pub fn meteredAvailable() bool {
    return available() and metered_pipeline_start != null;
}

// Nonblocking: output workers own their streams until they finish. Reap later.
pub fn cancelChild(child: *const std.process.Child) void {
    const host = api orelse return;
    if (child.id) |id| {
        if (id > 0) _ = host.cancel(@intCast(id));
    }
}

pub fn wrap(io: std.Io) std.Io {
    if (api == null) return io;
    if (original != io.vtable) {
        original = io.vtable;
        wrapped = io.vtable.*;
        wrapped.processSpawn = spawn;
        wrapped.processSpawnPath = spawnPath;
        wrapped.childWait = wait;
        wrapped.childKill = kill;
        wrapped.processReplace = replace;
        wrapped.processReplacePath = replacePath;
    }
    return .{ .userdata = io.userdata, .vtable = &wrapped };
}

fn spawn(userdata: ?*anyopaque, options: std.process.SpawnOptions) std.process.SpawnError!std.process.Child {
    const host = api orelse return error.OperationUnsupported;
    // This first adapter covers std.process.run and explicit piped stdin.
    // Never silently substitute pipe behavior for inherit/file/closed streams.
    if ((options.stdin != .ignore and options.stdin != .pipe) or
        options.stdout != .pipe or options.stderr != .pipe or
        options.uid != null or options.gid != null or options.pgid != null or
        options.start_suspended or options.disable_aslr or
        options.request_resource_usage_statistics or options.progress_node.index != .none or
        options.expand_arg0 != .no_expand) return error.OperationUnsupported;
    if (options.argv.len == 0 or options.argv.len > 1024) return error.InvalidName;
    var arena = std.heap.ArenaAllocator.init(std.heap.c_allocator);
    defer arena.deinit();
    const alloc = arena.allocator();
    const argv = try alloc.alloc([*:0]const u8, options.argv.len);
    for (options.argv, 0..) |arg, i| {
        if (std.mem.findScalar(u8, arg, 0) != null) return error.InvalidName;
        argv[i] = try alloc.dupeZ(u8, arg);
    }
    const raw_io: std.Io = .{ .userdata = userdata, .vtable = original.? };
    const cwd = switch (options.cwd) {
        .inherit => std.process.currentPathAlloc(raw_io, alloc) catch return error.FileSystem,
        .path => |path| blk: {
            if (std.mem.findScalar(u8, path, 0) != null) return error.InvalidName;
            // Resolve relative paths using the caller's cwd, not the queued
            // command worker's cwd. realPath preserves symlink/.. semantics.
            break :blk std.Io.Dir.cwd().realPathFileAlloc(raw_io, path, alloc) catch |err| return cwdError(err);
        },
        .dir => |dir| blk: {
            // The host API takes a path snapshot; directory renames between
            // dispatch and execution are not descriptor-stable yet.
            var buffer: [std.Io.Dir.max_path_bytes]u8 = undefined;
            const size = dir.realPath(raw_io, &buffer) catch |err| return cwdError(err);
            break :blk try alloc.dupeZ(u8, buffer[0..size]);
        },
    };
    const envp: [*:null]const ?[*:0]const u8 = if (options.environ_map orelse io_mod.environMap()) |environment| blk: {
        const block = try environment.createPosixBlock(alloc, .{});
        break :blk block.slice.ptr;
    } else io_mod.rawEnvironment() orelse return error.OperationUnsupported;
    var process: Process = undefined;
    const result = host.start(@intCast(argv.len), argv.ptr, envp, cwd, &process);
    if (result != 0) return switch (result) {
        2 => error.FileNotFound,
        12 => error.OutOfMemory,
        13 => error.AccessDenied,
        20 => error.NotDir,
        22 => error.InvalidName,
        else => error.Unexpected,
    };
    return childFromProcess(host, process, options.stdin == .pipe);
}

fn childFromProcess(host: API, process: Process, pipe_input: bool) std.process.SpawnError!std.process.Child {
    if (process.id == 0 or process.id > std.math.maxInt(i32)) {
        _ = host.cancel(process.id);
        var status: c_int = 0;
        _ = host.wait(process.id, &status);
        close_fd(process.input_fd);
        close_fd(process.output_fd);
        close_fd(process.error_fd);
        return error.SystemResources;
    }
    const input: ?std.Io.File = if (pipe_input) file(process.input_fd) else blk: {
        close_fd(process.input_fd);
        break :blk null;
    };
    return .{
        .id = @intCast(process.id),
        .thread_handle = {},
        .stdin = input,
        .stdout = file(process.output_fd),
        .stderr = file(process.error_fd),
        .request_resource_usage_statistics = false,
    };
}

// One host job owns every stage. Do not spawn serial top-level jobs and relay
// between them: a producer can fill its pipe before the consumer gets to run.
// All stages share this environment; per-stage environments require a richer
// host contract and must not be silently collapsed by foreground callers.
pub fn spawnPipeline(stages: []const []const []const u8, cwd: []const u8, environment: ?*const std.process.Environ.Map) std.process.SpawnError!std.process.Child {
    return spawnPipelineInternal(stages, cwd, environment, null, null);
}
pub fn spawnMeteredPipeline(stages: []const []const []const u8, cwd: []const u8, environment: ?*const std.process.Environ.Map, charge: PipelineCharge, context: ?*anyopaque) std.process.SpawnError!std.process.Child {
    if (!meteredAvailable()) return error.OperationUnsupported;
    return spawnPipelineInternal(stages, cwd, environment, charge, context);
}
fn spawnPipelineInternal(stages: []const []const []const u8, cwd: []const u8, environment: ?*const std.process.Environ.Map, charge: ?PipelineCharge, context: ?*anyopaque) std.process.SpawnError!std.process.Child {
    const host = api orelse return error.OperationUnsupported;
    const start = pipeline_start orelse return error.OperationUnsupported;
    if (stages.len < 1 or stages.len > 64 or std.mem.findScalar(u8, cwd, 0) != null) return error.InvalidName;
    var arena = std.heap.ArenaAllocator.init(std.heap.c_allocator);
    defer arena.deinit();
    const alloc = arena.allocator();
    const counts = try alloc.alloc(c_int, stages.len);
    const vectors = try alloc.alloc([*]const [*:0]const u8, stages.len);
    for (stages, 0..) |stage, i| {
        if (stage.len < 1 or stage.len > 1024) return error.InvalidName;
        const vector = try alloc.alloc([*:0]const u8, stage.len);
        for (stage, 0..) |arg, j| {
            if (std.mem.findScalar(u8, arg, 0) != null) return error.InvalidName;
            vector[j] = try alloc.dupeZ(u8, arg);
        }
        counts[i] = @intCast(stage.len);
        vectors[i] = vector.ptr;
    }
    const io = io_mod.getIo();
    const directory = std.Io.Dir.cwd().realPathFileAlloc(io, cwd, alloc) catch |err| return cwdError(err);
    const envp: [*:null]const ?[*:0]const u8 = if (environment orelse io_mod.environMap()) |map| blk: {
        const block = try map.createPosixBlock(alloc, .{});
        break :blk block.slice.ptr;
    } else io_mod.rawEnvironment() orelse return error.OperationUnsupported;
    var process: Process = undefined;
    const result = if (charge) |meter|
        metered_pipeline_start.?(@intCast(stages.len), counts.ptr, vectors.ptr, envp, directory, meter, context, &process)
    else
        start(@intCast(stages.len), counts.ptr, vectors.ptr, envp, directory, &process);
    if (result != 0) return switch (result) {
        2 => error.FileNotFound,
        12 => error.OutOfMemory,
        13 => error.AccessDenied,
        20 => error.NotDir,
        22 => error.InvalidName,
        else => error.Unexpected,
    };
    return childFromProcess(host, process, false);
}

fn cwdError(err: anyerror) std.process.SpawnError {
    return switch (err) {
        error.OutOfMemory => error.OutOfMemory,
        error.FileNotFound => error.FileNotFound,
        error.AccessDenied => error.AccessDenied,
        error.NotDir => error.NotDir,
        else => error.FileSystem,
    };
}

fn close_fd(fd: c_int) void {
    _ = std.c.close(fd);
}
fn file(fd: c_int) std.Io.File {
    return .{ .handle = fd, .flags = .{ .nonblocking = false } };
}
fn closeStreams(child: *std.process.Child) void {
    if (child.stdin) |f| close_fd(f.handle);
    if (child.stdout) |f| close_fd(f.handle);
    if (child.stderr) |f| close_fd(f.handle);
    child.stdin = null;
    child.stdout = null;
    child.stderr = null;
}
fn wait(_: ?*anyopaque, child: *std.process.Child) std.process.Child.WaitError!std.process.Child.Term {
    const host = api orelse return error.Unexpected;
    const id = child.id orelse return error.Unexpected;
    if (id <= 0) return error.Unexpected;
    var status: c_int = 0;
    if (host.wait(@intCast(id), &status) != 0) return error.Unexpected;
    closeStreams(child);
    child.id = null;
    return .{ .exited = @intCast(@mod(status, 256)) };
}
fn kill(_: ?*anyopaque, child: *std.process.Child) void {
    const host = api orelse return;
    if (child.id) |id| {
        if (id > 0) {
            _ = host.cancel(@intCast(id));
            closeStreams(child);
            var status: c_int = 0;
            _ = host.wait(@intCast(id), &status);
        }
    }
    child.id = null;
}
fn spawnPath(_: ?*anyopaque, _: std.Io.Dir, _: std.process.SpawnOptions) std.process.SpawnError!std.process.Child {
    return error.OperationUnsupported;
}
fn replace(_: ?*anyopaque, _: std.process.ReplaceOptions) std.process.ReplaceError {
    return error.OperationUnsupported;
}
fn replacePath(_: ?*anyopaque, _: std.Io.Dir, _: std.process.ReplaceOptions) std.process.ReplaceError {
    return error.OperationUnsupported;
}

// Diagnostic entry used by the iOS test bundle to exercise the same std.process
// calls used by Fx. Not a replacement agent or a registered user command.
pub fn probe(argc: c_int, argv: [*]const [*:0]const u8, envp: io_mod.RawEnviron, cwd: [*:0]const u8, output: c_int, errors: c_int, cancel_child: c_int) callconv(.c) c_int {
    if (argc < 1 or argc > 1024 or api == null) return 2;
    io_mod.clearBorrowedState();
    defer io_mod.clearBorrowedState();
    io_mod.setRawEnviron(envp);
    var threaded = std.Io.Threaded.init(std.heap.c_allocator, .{});
    defer threaded.deinit();
    io_mod.setIo(threaded.io());
    const io = io_mod.getIo();
    var arena = std.heap.ArenaAllocator.init(std.heap.c_allocator);
    defer arena.deinit();
    const alloc = arena.allocator();
    const args = alloc.alloc([]const u8, @intCast(argc)) catch return 1;
    for (args, 0..) |*arg, i| arg.* = std.mem.span(argv[i]);
    if (cancel_child == 1) {
        var child = std.process.spawn(io, .{ .argv = args, .cwd = .{ .path = std.mem.span(cwd) }, .stdin = .pipe, .stdout = .pipe, .stderr = .pipe }) catch return 1;
        child.kill(io);
        return if (child.id == null) 0 else 1;
    }
    // Diagnostic mode 2 exercises the directory-handle variant of spawn.
    const directory: ?std.Io.Dir = if (cancel_child == 2)
        std.Io.Dir.cwd().openDir(io, std.mem.span(cwd), .{}) catch return 1
    else
        null;
    defer if (directory) |dir| dir.close(io);
    const result = std.process.run(alloc, io, .{ .argv = args, .cwd = if (directory) |dir| .{ .dir = dir } else .{ .path = std.mem.span(cwd) }, .stdout_limit = .limited(1024 * 1024), .stderr_limit = .limited(1024 * 1024) }) catch return 1;
    file(output).writeStreamingAll(io, result.stdout) catch return 1;
    file(errors).writeStreamingAll(io, result.stderr) catch return 1;
    return switch (result.term) {
        .exited => |status| status,
        else => 1,
    };
}

// Exercises the pipeline adapter without substituting a mock agent for Fx.
pub fn pipelineProbe(count: c_int, counts: [*]const c_int, vectors: [*]const [*]const [*:0]const u8, envp: io_mod.RawEnviron, cwd: [*:0]const u8, output: c_int, errors: c_int, cancel_child: c_int) callconv(.c) c_int {
    if (count < 1 or count > 64 or api == null or pipeline_start == null) return 2;
    io_mod.clearBorrowedState();
    defer io_mod.clearBorrowedState();
    io_mod.setRawEnviron(envp);
    var threaded = std.Io.Threaded.init(std.heap.c_allocator, .{});
    defer threaded.deinit();
    io_mod.setIo(threaded.io());
    const io = io_mod.getIo();
    var arena = std.heap.ArenaAllocator.init(std.heap.c_allocator);
    defer arena.deinit();
    const alloc = arena.allocator();
    const stages = alloc.alloc([]const []const u8, @intCast(count)) catch return 1;
    for (stages, 0..) |*stage, i| {
        if (counts[i] < 1 or counts[i] > 1024) return 2;
        const args = alloc.alloc([]const u8, @intCast(counts[i])) catch return 1;
        for (args, 0..) |*arg, j| arg.* = std.mem.span(vectors[i][j]);
        stage.* = args;
    }
    var child = spawnPipeline(stages, std.mem.span(cwd), null) catch return 1;
    defer child.kill(io);
    if (cancel_child != 0) {
        child.kill(io);
        return if (child.id == null) 0 else 1;
    }
    var buffers: std.Io.File.MultiReader.Buffer(2) = undefined;
    var reader: std.Io.File.MultiReader = undefined;
    reader.init(alloc, io, buffers.toStreams(), &.{ child.stdout.?, child.stderr.? });
    defer reader.deinit();
    while (reader.fill(4096, .{ .duration = .{ .raw = .fromSeconds(10), .clock = .awake } })) |_| {
        if (reader.reader(0).buffered().len > 2 * 1024 * 1024 or reader.reader(1).buffered().len > 1024 * 1024) return 1;
    } else |err| switch (err) {
        error.EndOfStream => {},
        else => return 1,
    }
    reader.checkAnyError() catch return 1;
    const term = child.wait(io) catch return 1;
    file(output).writeStreamingAll(io, reader.reader(0).buffered()) catch return 1;
    file(errors).writeStreamingAll(io, reader.reader(1).buffered()) catch return 1;
    return switch (term) {
        .exited => |status| status,
        else => 1,
    };
}

// Invokes the real admission planner and direct executor, including its output
// projector, byte budget, cancellation, timeout, and result formatting.
pub fn foregroundProbe(command: [*:0]const u8, cwd: [*:0]const u8, envp: io_mod.RawEnviron, output: c_int, errors: c_int, timeout_ms: c_int, cancel_mode: c_int) callconv(.c) c_int {
    if (!available()) return 2;
    io_mod.clearBorrowedState();
    defer io_mod.clearBorrowedState();
    io_mod.setRawEnviron(envp);
    var threaded = std.Io.Threaded.init(std.heap.c_allocator, .{});
    defer threaded.deinit();
    io_mod.setIo(threaded.io());
    const io = io_mod.getIo();
    var arena = std.heap.ArenaAllocator.init(std.heap.c_allocator);
    defer arena.deinit();
    const alloc = arena.allocator();
    var admission = @import("../shell_command/command_effect.zig").plan(alloc, std.mem.span(command), std.mem.span(cwd), false, .none, @import("builtin").os.tag) catch return 1;
    defer admission.deinit(alloc);
    if (admission != .direct_read_only) {
        file(errors).writeStreamingAll(io, "ApprovalRequired") catch {};
        return 2;
    }
    var cancelled = std.atomic.Value(bool).init(cancel_mode == 1);
    const canceller: ?std.Thread = if (cancel_mode == 2) std.Thread.spawn(.{}, struct {
        fn run(flag: *std.atomic.Value(bool)) void {
            io_mod.sleep(100 * std.time.ns_per_ms);
            flag.store(true, .release);
        }
    }.run, .{&cancelled}) catch return 1 else null;
    defer if (canceller) |thread| thread.join();
    const result = @import("../permissions/direct_command.zig").executeDirectReadOnly(.{
        .backend = .none,
        .workspace_root = std.mem.span(cwd),
        .max_command_output_bytes = 65536,
        .cancel_flag = &cancelled,
        .timeout_ms = if (timeout_ms > 0) @intCast(timeout_ms) else null,
    }, alloc, admission.direct_read_only) catch |err| {
        file(errors).writeStreamingAll(io, @errorName(err)) catch {};
        return 1;
    };
    file(output).writeStreamingAll(io, result.output) catch return 1;
    return 0;
}

fn networkTask(io: std.Io, fd: c_int, writing: bool, started: *std.atomic.Value(bool)) anyerror!usize {
    started.store(true, .seq_cst);
    if (writing) return io.vtable.netWrite(io.userdata, fd, "fx-network", &.{""}, 0);
    var buffer: [1024]u8 = undefined;
    var vectors = [_][]u8{&buffer};
    return io.vtable.netRead(io.userdata, fd, &vectors);
}

// Exercise real Zig network vtable operations, including Future cancellation.
pub fn networkProbe(fd: c_int, mode: c_int) callconv(.c) c_int {
    if (fd < 3 or mode < 0 or mode > 3) return -1;
    io_mod.clearBorrowedState();
    defer io_mod.clearBorrowedState();
    var threaded = std.Io.Threaded.init(std.heap.c_allocator, .{});
    defer threaded.deinit();
    const io = threaded.io();
    io_mod.setIo(io);
    var started = std.atomic.Value(bool).init(false);
    var task = io.concurrent(networkTask, .{ io, fd, mode == 1 or mode == 3, &started }) catch return -2;
    if (mode >= 2) {
        while (!started.load(.seq_cst)) io.sleep(.fromMilliseconds(1), .awake) catch {};
        io.sleep(.fromMilliseconds(50), .awake) catch {};
    }
    const count = (if (mode >= 2) task.cancel(io) else task.await(io)) catch |err| return switch (err) {
        error.Canceled => -130,
        error.Timeout => -110,
        error.SocketUnconnected, error.ConnectionResetByPeer => -32,
        else => -1,
    };
    return @intCast(count);
}

pub fn connectProbe(port: u16, expired: bool) callconv(.c) c_int {
    io_mod.clearBorrowedState();
    defer io_mod.clearBorrowedState();
    var threaded = std.Io.Threaded.init(std.heap.c_allocator, .{});
    defer threaded.deinit();
    const io = threaded.io();
    io_mod.setIo(io);
    const address: std.Io.net.IpAddress = .{ .ip4 = .loopback(port) };
    const stream = address.connect(io, .{ .mode = .stream, .timeout = .{
        .duration = .{ .raw = .fromMilliseconds(if (expired) 0 else 1000), .clock = .awake },
    } }) catch |err| return switch (err) {
        error.Timeout => -110,
        error.Canceled => -130,
        error.ConnectionRefused => -61,
        else => -1,
    };
    defer stream.close(io);
    return 0;
}

pub fn unixConnectProbe(path: [*:0]const u8) callconv(.c) c_int {
    io_mod.clearBorrowedState();
    defer io_mod.clearBorrowedState();
    var threaded = std.Io.Threaded.init(std.heap.c_allocator, .{});
    defer threaded.deinit();
    const io = threaded.io();
    io_mod.setIo(io);
    const address = std.Io.net.UnixAddress.init(std.mem.span(path)) catch return -1;
    const stream = address.connect(io) catch |err| return switch (err) {
        error.Canceled => -130,
        error.FileNotFound => -2,
        error.NotDir => -20,
        else => -1,
    };
    defer stream.close(io);
    return 0;
}
