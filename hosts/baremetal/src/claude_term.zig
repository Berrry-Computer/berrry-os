//! Terminals for the bare-metal host (BerrryHost.term_*): no processes and
//! no PTY, so a terminal is an in-kernel line shell whose one real command
//! is `claude`. The engine reads a terminal's output from t->master_fd like
//! any PTY; here that fd is a libc.zig device over this file's output ring.
//!
//!   claude [args]   Claude Code (engine/claude_host on QuickJS) as a job on
//!                   its own 16 MiB fiber; its stdin is this terminal's
//!                   input, its stdout this terminal's screen. One at a time.
//!   help, clear
//!
//! The JS runtime and the bytecode come from the data partition (FAT32,
//! partition 2) on first launch: /claude/host/** (the staged JS layer,
//! tools/baremetal/claude/stage-host.sh) and /claude/cli.qbc (Claude Code's
//! bundle precompiled by claude-qjs --compile; never in the boot image).
//! tools/baremetal/claude/install.sh puts them there. HOME is
//! /vibe/data/claude-home, which persist.zig writes through to the disk, so
//! ~/.claude and the login survive a reboot. docs/baremetal-claude.md.
const std = @import("std");
const c = @import("engine_c");
const arch = @import("arch.zig");
const heap = @import("heap.zig");
const vfs = @import("vfs.zig");
const libc = @import("libc.zig");
const fat32 = @import("fat32.zig");
const fiber = @import("fiber.zig");
const serial = @import("serial.zig");
const platform = @import("claude_platform.zig");
const claude_net = @import("claude_net.zig");

const gpa = heap.allocator;

extern fn bm_claude_run(host_dir: [*:0]const u8, script: [*:0]const u8, cwd: [*:0]const u8, argc: c_int, argv: [*]const ?[*:0]const u8, envp: [*]const ?[*:0]const u8, timing: c_int) callconv(.c) c_int;
extern fn bm_claude_cancel() callconv(.c) void;

const HOST_DIR = "/claude/host";
const SCRIPT = "/claude/cli.qbc";
/// `sh ARGS`: just-bash on the same host, without Claude Code (stage-host.sh).
const SH_SCRIPT = HOST_DIR ++ "/sh-main.js";
const HOME = "/vibe/data/claude-home";
/// The project folder Claude starts in when there is one (mk-image.sh
/// --project: the widget tree, on the data partition); else HOME.
const PROJECT = "/vibe/data/berry-os";
const ENV_FILE = "/vibe/data/claude.env";
const AUTORUN = "/vibe/data/claude.autorun";
const PROMPT = "\x1b[1mberrry\x1b[0m$ ";
pub const job_stack = 16 << 20;

const Tty = struct {
    used: bool = false,
    term: ?*c.BerrryTerminal = null,
    fd: c_int = -1,
    fd_open: bool = false,
    dev: libc.Device = undefined,
    out: std.ArrayList(u8) = .empty,
    head: usize = 0,
    line: std.ArrayList(u8) = .empty,
    esc: u8 = 0, // 0 none, 1 after ESC, 2 in CSI, 3 in SS3
    job: bool = false,
};

const MAX = 8;
var ttys: [MAX]Tty = @splat(.{});

// ---- output ring, read by the engine through master_fd -------------------------------

fn put(t: *Tty, bytes: []const u8) void {
    if (!t.fd_open) return;
    if (t.head > 0 and t.head == t.out.items.len) {
        t.out.clearRetainingCapacity();
        t.head = 0;
    }
    t.out.appendSlice(gpa, bytes) catch {};
}

fn print(t: *Tty, comptime f: []const u8, args: anytype) void {
    var b: [512]u8 = undefined;
    put(t, std.fmt.bufPrint(&b, f, args) catch return);
}

fn devRead(ctx: *anyopaque, buf: []u8) isize {
    const t: *Tty = @ptrCast(@alignCast(ctx));
    const avail = t.out.items.len - t.head;
    if (avail == 0) return -1;
    const n = @min(avail, buf.len);
    @memcpy(buf[0..n], t.out.items[t.head..][0..n]);
    t.head += n;
    if (t.head == t.out.items.len) {
        t.out.clearRetainingCapacity();
        t.head = 0;
    }
    return @intCast(n);
}

fn devWrite(ctx: *anyopaque, buf: []const u8) isize {
    const t: *Tty = @ptrCast(@alignCast(ctx));
    input(t, buf);
    return @intCast(buf.len);
}

fn devClose(ctx: *anyopaque) void {
    const t: *Tty = @ptrCast(@alignCast(ctx));
    t.fd_open = false;
    t.fd = -1;
    t.term = null;
    if (t.job) {
        bm_claude_cancel();
        return; // freed when the job ends
    }
    release(t);
}

fn release(t: *Tty) void {
    t.out.deinit(gpa);
    t.line.deinit(gpa);
    t.* = .{};
}

fn ttyFor(term: ?*c.BerrryTerminal) ?*Tty {
    const tp = term orelse return null;
    for (&ttys) |*t| if (t.used and t.term == tp) return t;
    return null;
}

// ---- BerrryHost.term_* ------------------------------------------------------------

fn termStart(term: ?*c.BerrryTerminal, _: [*c]const u8) callconv(.c) c_int {
    const tp = term orelse return -1;
    var slot: ?*Tty = null;
    for (&ttys) |*t| if (!t.used) {
        slot = t;
        break;
    };
    const t = slot orelse return -1;
    t.* = .{ .used = true, .term = tp };
    t.dev = .{ .ctx = t, .read = devRead, .write = devWrite, .close = devClose };
    const fd = libc.openDevice(&t.dev);
    if (fd < 0) {
        t.* = .{};
        return -1;
    }
    t.fd = fd;
    t.fd_open = true;
    tp.master_fd = fd;
    tp.child_pid = 0;
    tp.alive = 1;
    put(t, "Berrry OS bare-metal terminal. Commands: claude [args], help, clear\r\n");
    autorun(t);
    if (!t.job) put(t, PROMPT);
    return 0;
}

fn termAlive(term: ?*c.BerrryTerminal) callconv(.c) c_int {
    return @intFromBool(ttyFor(term) != null);
}

fn termStop(term: ?*c.BerrryTerminal) callconv(.c) void {
    const t = ttyFor(term) orelse return;
    if (t.job) bm_claude_cancel();
}

fn termWrite(term: ?*c.BerrryTerminal, data: [*c]const u8, len: usize) callconv(.c) c_int {
    const t = ttyFor(term) orelse return 0;
    input(t, data[0..len]);
    return 1;
}

fn termResize(term: ?*c.BerrryTerminal, cols: c_int, rows: c_int) callconv(.c) void {
    const t = ttyFor(term) orelse return;
    if (t.job) platform.resized(cols, rows);
}

pub fn install(h: *c.BerrryHost) void {
    h.term_start = termStart;
    h.term_alive = termAlive;
    h.term_stop = termStop;
    h.term_write = termWrite;
    h.term_resize = termResize;
    platform.init();
}

// ---- the line shell -----------------------------------------------------------------

fn input(t: *Tty, bytes: []const u8) void {
    if (t.job) return platform.pushStdin(bytes);
    for (bytes) |b| {
        switch (t.esc) {
            1 => {
                t.esc = if (b == '[') 2 else if (b == 'O') 3 else 0;
                continue;
            },
            2 => {
                if (b >= 0x40 and b <= 0x7e) t.esc = 0;
                continue;
            },
            3 => {
                t.esc = 0;
                continue;
            },
            else => {},
        }
        switch (b) {
            0x1b => t.esc = 1,
            '\r', '\n' => {
                put(t, "\r\n");
                const line = gpa.dupe(u8, t.line.items) catch "";
                defer if (line.len > 0) gpa.free(line);
                t.line.clearRetainingCapacity();
                run(t, line);
                if (t.job) return; // the rest of the paste is the job's
                put(t, PROMPT);
            },
            0x7f, 0x08 => if (t.line.items.len > 0) {
                // drop one UTF-8 character
                var n = t.line.items.len - 1;
                while (n > 0 and (t.line.items[n] & 0xc0) == 0x80) n -= 1;
                t.line.shrinkRetainingCapacity(n);
                put(t, "\x08 \x08");
            },
            0x03 => {
                t.line.clearRetainingCapacity();
                put(t, "^C\r\n" ++ PROMPT);
            },
            0x15 => { // Ctrl-U
                t.line.clearRetainingCapacity();
                put(t, "\r\x1b[K" ++ PROMPT);
            },
            0x0c => {
                put(t, "\x1b[H\x1b[2J" ++ PROMPT);
                put(t, t.line.items);
            },
            else => if (b >= 0x20 or b == '\t') {
                t.line.append(gpa, b) catch {};
                put(t, &.{b});
            },
        }
    }
}

fn autorun(t: *Tty) void {
    const n = vfs.lookup(AUTORUN) orelse return;
    const line = std.mem.trim(u8, n.bytes(), " \t\r\n");
    if (line.len == 0) return;
    const copy = gpa.dupe(u8, line) catch return;
    defer gpa.free(copy);
    put(t, PROMPT);
    put(t, copy);
    put(t, "\r\n");
    run(t, copy);
}

/// Split a command line: spaces separate, '...' and "..." quote.
fn splitArgs(line: []const u8, out: *std.ArrayList([:0]u8)) !void {
    var cur: std.ArrayList(u8) = .empty;
    defer cur.deinit(gpa);
    var q: u8 = 0;
    var have = false;
    for (line) |ch| {
        if (q != 0) {
            if (ch == q) q = 0 else try cur.append(gpa, ch);
        } else if (ch == '\'' or ch == '"') {
            q = ch;
            have = true;
        } else if (ch == ' ' or ch == '\t') {
            if (have or cur.items.len > 0) try out.append(gpa, try gpa.dupeSentinel(u8, cur.items, 0));
            cur.clearRetainingCapacity();
            have = false;
        } else try cur.append(gpa, ch);
    }
    if (have or cur.items.len > 0) try out.append(gpa, try gpa.dupeSentinel(u8, cur.items, 0));
}

fn run(t: *Tty, line: []const u8) void {
    var args: std.ArrayList([:0]u8) = .empty;
    splitArgs(line, &args) catch {};
    defer {
        for (args.items) |a| gpa.free(a);
        args.deinit(gpa);
    }
    if (args.items.len == 0) return;
    const cmd = args.items[0];
    if (std.mem.eql(u8, cmd, "help")) {
        put(t, "claude [args]   Claude Code (claude --help for its flags)\r\n" ++
            "sh -c 'CMDS'    run CMDS in just-bash (Claude's Bash tool shell)\r\n" ++
            "clear           clear the screen\r\n" ++
            "No other programs: there is no shell, so Claude Code's Bash tool\r\n" ++
            "runs just-bash (in-process) when it is installed, else refuses.\r\n");
    } else if (std.mem.eql(u8, cmd, "clear")) {
        put(t, "\x1b[H\x1b[2J");
    } else if (std.mem.eql(u8, cmd, "claude")) {
        startJob(t, args.items[1..], false);
    } else if (std.mem.eql(u8, cmd, "sh") or std.mem.eql(u8, cmd, "bash")) {
        startJob(t, args.items[1..], true);
    } else {
        print(t, "{s}: command not found (try help)\r\n", .{cmd});
    }
}

// ---- the claude job ----------------------------------------------------------------

const Job = struct {
    tty: *Tty,
    argv: std.ArrayList(?[*:0]const u8) = .empty,
    envp: std.ArrayList(?[*:0]const u8) = .empty,
    owned: std.ArrayList([:0]u8) = .empty,
    timing: bool = false,
    fib: ?*fiber.Fiber = null,
    status: c_int = 0,
    t0: u64 = 0,
    prompt_seen: bool = false,
    /// `sh`: the host runs SH_SCRIPT (no Claude Code bytecode).
    shell: bool = false,

    fn own(j: *Job, s: []const u8) ![*:0]const u8 {
        const z = try gpa.dupeSentinel(u8, s, 0);
        try j.owned.append(gpa, z);
        return z.ptr;
    }

    fn deinit(j: *Job) void {
        for (j.owned.items) |s| gpa.free(s);
        j.owned.deinit(gpa);
        j.argv.deinit(gpa);
        j.envp.deinit(gpa);
    }
};

var job: ?*Job = null;
pub var stats: struct { load_ms: u64 = 0, load_bytes: usize = 0, runs: u32 = 0 } = .{};

fn startJob(t: *Tty, args: []const [:0]u8, shell: bool) void {
    if (job != null) return put(t, "claude: already running in another terminal\r\n");
    if (!fat32.mounted) return put(t, "claude: no data partition (FAT32 partition 2)\r\n");
    const j = gpa.create(Job) catch return put(t, "claude: out of memory\r\n");
    j.* = .{ .tty = t, .t0 = arch.millis(), .shell = shell };
    buildArgs(j, args) catch {
        j.deinit();
        gpa.destroy(j);
        return put(t, "claude: out of memory\r\n");
    };
    const term = t.term.?;
    if (term.cols > 0 and term.rows > 0) {
        platform.cols = term.cols;
        platform.rows = term.rows;
    }
    const self: *const anyopaque = j;
    j.fib = fiber.spawn(job_stack, jobMain, self) orelse {
        j.deinit();
        gpa.destroy(j);
        return put(t, "claude: out of memory (16 MiB fiber stack)\r\n");
    };
    t.job = true;
    job = j;
    sink_tty = t;
    platform.sink = sinkWrite;
    stats.runs += 1;
    serial.print("claude-term: job start ({d}x{d}) at boot+{d} ms, heap free {d} MiB\n", .{ platform.cols, platform.rows, arch.micros() / 1000, heapFreeMiB() });
}

fn heapFreeMiB() usize {
    const s = heap.stats();
    return (s.total - s.live) >> 20;
}

fn buildArgs(j: *Job, args: []const [:0]u8) !void {
    try j.argv.append(gpa, try j.own(if (j.shell) "sh" else "claude"));
    for (args) |a| try j.argv.append(gpa, try j.own(a));
    try j.argv.append(gpa, null);
    const defaults = [_][]const u8{
        "HOME=" ++ HOME,
        "USER=berrry",
        "SHELL=/bin/bash",
        "TERM=xterm-256color",
        "COLORTERM=truecolor",
        "LANG=en_US.UTF-8",
        "TMPDIR=/tmp",
        "PATH=/usr/bin:/bin",
        "DISABLE_AUTOUPDATER=1",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
        "DISABLE_TELEMETRY=1",
        "DISABLE_ERROR_REPORTING=1",
        // The official plugin marketplace is ~30 MB in 1,163 files: on first
        // login it filled the 128 MB data partition (cli.qbc is 69 MB).
        "CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL=1",
        // just-bash's own curl/wget on the host's fetch (jb-shell.js): there
        // is no curl binary to spawn here.
        "BERRRY_JB_CURL=1",
    };
    for (defaults) |d| try j.envp.append(gpa, try j.own(d));
    platform.mirror_serial = false;
    // claude.env: K=V lines appended (later wins in the host's env object);
    // BM_CLAUDE_SERIAL=1 copies stdout to COM1, BM_CLAUDE_TIMING=1 reports.
    if (vfs.lookup(ENV_FILE)) |n| {
        var it = std.mem.tokenizeAny(u8, n.bytes(), "\r\n");
        while (it.next()) |raw| {
            const l = std.mem.trim(u8, raw, " \t");
            if (l.len == 0 or l[0] == '#' or std.mem.indexOfScalar(u8, l, '=') == null) continue;
            if (std.mem.eql(u8, l, "BM_CLAUDE_SERIAL=1")) platform.mirror_serial = true;
            if (std.mem.eql(u8, l, "BM_CLAUDE_TIMING=1")) j.timing = true;
            try j.envp.append(gpa, try j.own(l));
        }
    }
    try j.envp.append(gpa, null);
}

var sink_tty: ?*Tty = null;

var last_out: u8 = 0;

fn sinkWrite(bytes: []const u8) void {
    const t = sink_tty orelse return;
    // ONLCR, which a tty keeps on even in Node's raw mode: \n -> \r\n
    var start: usize = 0;
    for (bytes, 0..) |b, i| {
        if (b != '\n') continue;
        const prev: u8 = if (i > 0) bytes[i - 1] else last_out;
        if (prev == '\r') continue;
        put(t, bytes[start..i]);
        put(t, "\r\n");
        start = i + 1;
    }
    put(t, bytes[start..]);
    if (bytes.len > 0) last_out = bytes[bytes.len - 1];
    if (job) |j| if (!j.prompt_seen and std.mem.indexOf(u8, bytes, "\xe2\x9d\xaf") != null) {
        j.prompt_seen = true;
        serial.print("claude-term: prompt (U+276F) {d} ms after launch (boot+{d} ms), heap live {d} MiB\n", .{ arch.micros() / 1000 - j.t0, arch.micros() / 1000, heap.stats().live >> 20 });
    };
}

/// /claude/host/** into the ramfs, once.
fn loadHostDir(_: void, path: []const u8, _: *const fat32.Entry, bytes: ?[]const u8) void {
    if (bytes) |b| {
        const n = vfs.create(path) catch return;
        vfs.writeAt(n, 0, b) catch return;
        stats.load_bytes += b.len;
    } else _ = vfs.mkdirP(path) catch return;
}

fn load(t: *Tty, shell: bool) bool {
    if ((shell or vfs.lookup(SCRIPT) != null) and vfs.lookup(HOST_DIR ++ "/js/bootstrap.js") != null) return true;
    const t0 = arch.micros();
    put(t, "loading Claude Code from the data partition...\r\n");
    yieldMs(5); // let the screen show it: the disk reads below do not yield
    _ = vfs.mkdirP(HOST_DIR) catch {};
    // (`sh` may have loaded the JS layer already)
    if (vfs.lookup(HOST_DIR ++ "/js/bootstrap.js") == null) fat32.walk(HOST_DIR, {}, loadHostDir) catch |e| {
        print(t, "claude: reading {s}: {s}\r\n", .{ HOST_DIR, @errorName(e) });
        return false;
    };
    if (vfs.lookup(HOST_DIR ++ "/js/bootstrap.js") == null) {
        put(t, "claude: not installed (no /claude/host on the data partition).\r\n" ++
            "Run tools/baremetal/claude/install.sh on the dev machine.\r\n");
        return false;
    }
    if (shell) return true;
    const r = fat32.readFile(SCRIPT) catch |e| {
        print(t, "claude: reading {s}: {s} (install.sh puts it there)\r\n", .{ SCRIPT, @errorName(e) });
        return false;
    };
    const n = vfs.create(SCRIPT) catch {
        gpa.free(r.buf);
        return false;
    };
    // adopt the buffer: a 69 MB file is not copied again
    n.buf = r.buf;
    n.len = r.size;
    stats.load_bytes += r.size;
    stats.load_ms = (arch.micros() - t0) / 1000;
    serial.print("claude-term: loaded {d} KB from FAT32 in {d} ms\n", .{ stats.load_bytes / 1024, stats.load_ms });
    print(t, "loaded {d} MB in {d} ms\r\n", .{ stats.load_bytes >> 20, stats.load_ms });
    return true;
}

fn yieldMs(ms: u64) void {
    fiber.sleep(null, .{ .duration = .{ .raw = .{ .nanoseconds = @as(i96, ms) * std.time.ns_per_ms }, .clock = .awake } }) catch {};
}

fn jobMain(arg: *const anyopaque) void {
    // fiber.spawn hands start a pointer to its copy of ctx
    const j: *Job = @ptrCast(@alignCast(@constCast(@as(*const *const anyopaque, @ptrCast(@alignCast(arg))).*)));
    const t = j.tty;
    if (!load(t, j.shell)) {
        j.status = 127;
        return;
    }
    _ = vfs.mkdirP(HOME) catch {};
    _ = vfs.mkdirP("/tmp") catch {};
    platform.reset();
    const t0 = arch.micros();
    serial.print("claude-term: run, heap live {d} MiB free {d} MiB\n", .{ heap.stats().live >> 20, heapFreeMiB() });
    const cwd: [*:0]const u8 = if (vfs.lookup(PROJECT) != null) PROJECT else HOME;
    j.status = bm_claude_run(HOST_DIR, if (j.shell) SH_SCRIPT else SCRIPT, cwd, @intCast(j.argv.items.len - 1), j.argv.items.ptr, j.envp.items.ptr, @intFromBool(j.timing));
    serial.print("claude-term: exit {d} after {d} ms, heap live {d} MiB peak {d} MiB, yields {d}, net opened {d} rx {d} B tx {d} B, fiber stack peak {d} KB\n", .{
        j.status,                    (arch.micros() - t0) / 1000, heap.stats().live >> 20, heap.stats().peak >> 20,
        platform.stats.yields,       claude_net.stats.opened,     claude_net.stats.rx_bytes, claude_net.stats.tx_bytes,
        fiber.stackUsed(j.fib.?) / 1024,
    });
}

/// Main loop: reap a finished job, give the terminal back its prompt.
pub fn poll() void {
    const j = job orelse return;
    const f = j.fib orelse return;
    if (!fiber.finished(f)) return;
    fiber.reap(f);
    const t = j.tty;
    t.job = false;
    sink_tty = null;
    job = null;
    if (t.fd_open) {
        if (j.status != 0) print(t, "\r\n[claude exited with status {d}]\r\n", .{j.status});
        put(t, "\x1b[0m\x1b[?25h" ++ PROMPT);
    } else release(t);
    j.deinit();
    gpa.destroy(j);
}
