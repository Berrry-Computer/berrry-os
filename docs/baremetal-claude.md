# Claude Code on bare-metal Berrry OS

Claude Code (the interactive CLI) runs on the bare-metal x86 kernel
(`hosts/baremetal`, i586, QuickJS, lwIP + NE2000, TLS 1.3 from
`std.crypto.tls`) inside the framebuffer terminal widget (`app.terminal@full`).
There is no Node, no Bun, no processes and no PTY: the same JS layer the iOS
host uses (`hosts/ios/ClaudeHost/js`, the Bun shim) runs on a portable C `__host`
(`engine/claude_host`), and the kernel fills that host's `ClaudePlatform`
table.

```
terminal@full  --term_write-->  claude_term.zig  --stdin queue-->  claude fiber (16 MiB)
   ^                              line shell                          claude_host.c (QuickJS rt)
   |  read(master_fd)             `claude` job                        claude_http.c (HTTP/1.1, SSE)
   +-- output ring (libc device fd) <--write_out--  claude_platform.zig  --net_*--> claude_net.zig
                                                                                   lwIP TCP / tls.Conn
```

## Files

| File | Role |
| --- | --- |
| `engine/claude_host/` | The portable host: `__host` bindings, event loop, HTTP/1.1 client with streaming bodies, bytecode loader (`.qbc`). Same code as `claude-qjs` on the Mac. |
| `src/claude_glue.c` | Builds the `ClaudePlatform` table from the Zig exports; `bm_claude_run()`. |
| `src/claude_platform.zig` | The platform: clocks (RTC + PIT, TSC fraction), entropy (`randomSecure`), stdio to the terminal, `wait` (futex on the Claude fiber), `poll_interrupt` (yield to the main loop every 20 ms of JS), digests/HMAC/AES/PBKDF2 (`std.crypto`), zlib/gzip/raw deflate (`std.compress.flate`). |
| `src/claude_net.zig` | TCP streams on the lwIP raw API; TLS through `tls.zig`'s `Conn` (the first write, the whole request, starts the handshake fiber). Events are queued and handed to the host only from the Claude fiber. |
| `src/claude_term.zig` | `BerrryHost.term_*`: the line shell (`claude [args]`, `help`, `clear`), the output ring behind `master_fd`, ONLCR, the `claude` job, loading from the data partition. |
| `src/libc_extra.zig` | `getuid`, `readlink`, `symlink`, `utimensat` for the host. |
| `src/libc.zig` | `openDevice`: an fd backed by callbacks (the terminal's master side). `fcntl(F_DUPFD)`/`dup`: a dup of a writable file appends (no shared file description). |
| `src/fat32.zig` | `readFile`: a whole file, consecutive clusters read as one run. |
| `claude_build.zig` | Adds the host and glue to the engine library. |
| `tools/baremetal/claude/install.sh` | Puts the runtime and the bytecode on the image's data partition; test setups. |

Capabilities: the host now reports `pty`, `terminal` and `localCommands`, so
`terminal@full` opens a `berrry-local` shell (this line shell) instead of the
bootstrap screen.

## Install and run

The bundle is not redistributable and never goes into the repo, the boot
ramfs or a Limine module. You build the bytecode from your own Claude Code on
the Mac (S1 tools) and copy it onto the data partition:

```sh
sh tools/ios/prepare-claude-ios.sh            # the pin, 2.1.337 -> build/claude-ios/2.1.337/cli.js (flattened)
node tools/baremetal/claude/split-bundle.mjs build/claude-ios/2.1.337/cli.js build/claude-qjs/cli.chunks
sh tools/baremetal/claude/build-mac.sh
build/claude-qjs/claude-qjs --compile build/claude-qjs/cli.chunks build/claude-qjs/cli.qbc --strip 1
sh tools/baremetal/mk-image.sh --boot 'app.terminal@full()'
sh tools/baremetal/claude/install.sh --qbc build/claude-qjs/cli.qbc
sh tools/baremetal/run-qemu.sh --no-build --mem 2048
# in the terminal:  claude
```

The version is pinned in `prepare-claude-ios.sh` (`CLAUDE_CODE_PIN`,
2.1.337): from 2.1.339 the releases are Bun `--compile --aot` machine code
with no JS left to re-host (`scripts/unpack-claude.js` refuses them), so
2.1.337 is the last version this path can run. `split-bundle.mjs` reads both
flat formats: format 1 (no wrapper, the 2.1.310 builds) and format 2 (line 2
opens the CommonJS wrapper, what `flatten-claude-bundle.mjs` writes now). For
format 2 it blanks the wrapper with spaces and splits the same top-level
statements; on 2.1.310 the format-1 output is byte-identical to before and the
format-2 output differs only in the last statement (the entry call through
`__ccDeferEntry`, which nothing sets here).

The data partition is kept across `mk-image.sh` runs (`--fresh-data` wipes
it). It is 512 MiB (`--data-mb N`); an image from before, 128 MiB, is grown
in place on the next build, login included (`fat32-grow.py`). `install.sh` stages the JS layer with `stage-host.sh` (includes
`just-bash/` when the main checkout has built it; `--no-just-bash` leaves it
out). `HOME` is `/vibe/data/claude-home`, which `persist.zig` writes through
to the disk, so `~/.claude`, `~/.claude.json` and the login survive reboots.

`/vibe/data/claude.env` (on the partition: `::/data/claude.env`) adds `K=V`
lines to Claude's environment; `BM_CLAUDE_SERIAL=1` copies its stdout to COM1,
`BM_CLAUDE_TIMING=1` prints the host's load timings. `/vibe/data/claude.autorun`
is a command line the terminal runs when it opens.

Test setups (never real credentials):

```sh
install.sh --mock http://10.0.2.2:18790 --autorun claude   # mock Messages API, key sk-ant-bench-not-a-real-key
install.sh --fake-key --autorun 'claude -p hi'             # real api.anthropic.com, expect "Invalid API key"
install.sh --clean-test                                    # back to a first run
```

QEMU: `run-qemu.sh --mem 2048` (new flag; default stays 512). Peak heap was
392 MiB, so 512 MiB does not fit; use 1024 or more. Use `QEMU_SOCK=...` when
another QEMU is up: the default monitor socket path is per user, and a second
`run-qemu.sh --bg` replaces the first one's.

## Project folder, shell commands, curl, node, git

`mk-image.sh` copies the widget tree into `::/data/berry-os/os` (same
exclusions as the ramfs; on by default, `--no-project` skips it). An
existing `::/data/berry-os` is kept on rebuilds, since Claude's edits live
there; `--refresh-project` replaces it. `claude_term.zig` starts Claude with
cwd `/vibe/data/berry-os` when that directory exists, else `HOME`
(`/vibe/data/claude-home`, unchanged).

The line shell also has `sh -c 'CMDS'` (`bash` is the same): just-bash run
the way the Bash tool runs it, without loading Claude Code
(`tools/baremetal/claude/sh-main.js`, staged into `::/claude/host`). It
prints `[sh: exit N, T ms]`. As `claude.autorun` it is the self-test:

```sh
# ::/data/claude.autorun (one line)
sh -c 'pwd; ls os/apps | head -3; node -e "console.log(process.version)"; curl -sI https://example.com | head -1; GIT_TIMING=1 git clone --depth 1 https://github.com/octocat/Hello-World /vibe/data/hw'
```

Command registry (`tools/just-bash/jb-shell.js`, shared with iOS): the
node shim passes `extra.commandDirs` = `<host>/bin` plus `$BERRRY_JB_COMMANDS`
(colon-separated) when they exist; each `<name>.js` there becomes a just-bash
command. A module exports `async (argv, io) => exitCode`, with `io = {name,
cwd, env, stdin (Buffer), stdout, stderr (.write), signal, fetch, exec}`;
it is required on first use. iOS has no `bin/` and no env var, so nothing
changes there. `install.sh --host-only` replaces `::/claude/host` (JS layer,
`bin/`, `git/`) and keeps `cli.qbc`.

- **curl/wget**: just-bash's own, turned on by `BERRRY_JB_CURL=1` (the
  terminal sets it): its fetch goes through the shim's `fetch`, so the
  kernel's HTTP/1.1 + TLS 1.3. `-k`/`--insecure` are dropped by a wrapper;
  `-o /dev/null` works (just-bash's fs refused it).
- **node** (`tools/baremetal/claude/bin/node.js`): `node FILE [ARGS]`,
  `node -e`, `node -p`, `node -` (stdin), `node --version`. In-process on
  the same QuickJS shim: each run gets its own `process` (argv, env, exit,
  exitCode, stdout/stderr/stdin wired to the command, `exit`/`beforeExit`),
  console, timers and module cache; it ends on `process.exit()` or when no
  timer, fetch, http request or builtin callback is pending. An uncaught
  error or unhandled rejection exits that run with 1, not Claude.
- **git** (`tools/baremetal/claude/bin/git.js`, isomorphic-git 1.45.3,
  bundled by `tools/baremetal/claude/git/build.sh`, pinned by sha256 and
  `package-lock.json`, NOTICE.md): init, clone [--depth N] [-b BR], status
  [-s], add, rm, commit [-a] -m, log [--oneline] [-n], diff [--cached],
  branch, checkout, fetch, pull (fast-forward only), push, remote, config,
  rev-parse. HTTPS auth: `$GIT_TOKEN`/`$GH_TOKEN`/`$GITHUB_TOKEN` or `git
  config berrry.token`. init/clone set `core.filemode false` and
  `core.symlinks false` (FAT32).

**Bash tool output was empty (fixed).** Claude Code gives the shell an
fd on its output file and closes its own copy; the node shim's
`toStdioFd` writes the child's output through `H.dup(fd)`, which is
`fcntl(F_DUPFD)`. The kernel's `fcntl` returned 0 for every command, so
the "dup" was fd 0 and every byte of Bash output went nowhere (Claude:
"(No output)"). `libc.zig` now implements `F_DUPFD`/`F_DUPFD_CLOEXEC` and
`dup`. Verified in QEMU (2026-12-08): one Bash call running `ls os/apps |
head -3; curl -sI https://example.com | head -1; node -e ...; git -C
/vibe/data/hw log --oneline -1` returned all four outputs to Claude
(tool call 57 s guest under host load average ~40; whole turn 3m 9s).
The node `bin/` command also keeps the run alive until a spawned child
closes.

Measured in QEMU (TCG, loaded host): `node -e` 16 ms (88 ms under heavy
load); `curl -sI https://example.com` 1,141 ms incl. TLS handshake;
`git clone --depth 1` of octocat/Hello-World 11.9 s (isomorphic-git
bundle parse 565 ms); `sh` cold start ~3.2-6 s (jb.cjs bytecode
157-271 ms). `git push` is untested (no token configured).

## Logging in (`/login`)

There is no loopback listener on bare metal, so the browser cannot hand the
OAuth code back. Claude Code notices and falls back to its manual flow:

1. `claude` (first run: pick a theme, Enter) or `/login` in a session.
2. Choose 1 (Claude subscription) or 2 (Console account).
3. It prints `The browser can't return the sign-in to Claude Code
   automatically...` with a `https://claude.com/cai/oauth/authorize?...` URL
   and `Paste code here >`.
4. Open that URL on another device. Reading it off the screen is error-prone
   (about 450 characters); put `BM_CLAUDE_SERIAL=1` in `::/data/claude.env`
   first and copy it from the serial log (`build/baremetal/serial.log` with
   `run-qemu.sh --bg`, or the terminal running QEMU in the foreground).
5. Sign in. The page shows a code: type it at `Paste code here >` (keyboard,
   or `qmon.sh 'sendkey ...'` in QEMU) and press Enter.
6. The credentials land in `/vibe/data/claude-home/.claude/.credentials.json`
   (plain file: there is no keychain) and persist to the data partition. The
   disk image then holds a live token: do not share it.

## Measured (QEMU 2026-12-01, M1 Mac, TCG i386, `-m 2048`)

Times are guest ms (PIT, which loses ticks under TCG; this Mac was also
loaded and slept between runs, so wall time ran up to 10x longer than guest
time in later runs). Claude Code 2.1.310, bytecode 69,214,796 B (`--strip 1`).

| | |
| --- | --- |
| Bytecode compiled on 64-bit macOS, loaded on 32-bit i386 QuickJS (NaN boxing) | works unchanged |
| Load from FAT32 (80,447 KB: bytecode + JS layer), once per boot | was 16.4-18.3 s (PIO, `inw` per word); now i386: PIO 9.8 s (8.2 MB/s), IDE bus-master DMA 1.5 s (52 MB/s), AHCI 1.2 s (66 MB/s); x86_64: PIO 9.8 s, IDE DMA 1.4 s (58 MB/s), AHCI 1.5 s (54 MB/s). QEMU TCG on a loaded Mac, December 2026; baremetal-berrry-os.md "Disk" |
| Bytecode read + run, 5 chunks | 2.10-2.43 s to "top level done" |
| `claude --version` | `2.1.310 (Claude Code)`, 2.1 s after load, exit 0 |
| TUI, launch to the `❯` prompt | 5.9-6.2 s after load; 21.6-23.1 s with the load |
| Boot to `❯` (autorun) | 22.1-28.3 s |
| Prompt round trip on the mock (Enter to end of the SSE stream) | 6.5 s: 4.3 s to connect (request build, 52 KB body), 2.2 s stream (18 words, 150 ms apart) |
| HTTPS api.anthropic.com | TLS 1.3 CHACHA20-POLY1305, handshake 110-372 ms, `Invalid API key · Fix external API key` with the fake key |
| First run without credentials | theme picker -> login method -> paste-code URL (above) |
| Heap | 142 MiB before (engine + cached files), 268-306 MiB at `❯`, 392 MiB peak, 165 MiB after exit (the runtime is freed: `ClaudeHostConfig.free_runtime`) |
| Claude fiber stack | 58-77 KB used of 16 MiB (QuickJS limit 12 MiB) |
| TLS fiber stack | 189-218 KB of 384 KB |

Also seen: an interactive session downloaded 10,042,620 B over HTTPS from
downloads.claude.ai (not identified; the auto-updater is off).

## 2.1.310 vs 2.1.337 in QEMU (2026-12-08)

Same image (`mk-image.sh --boot 'app.terminal@full()'`), `install.sh --qbc
--mock`, `run-qemu.sh --headless --mem 2048`, the `tools/claude-bench` mock
on the host, 3 boots per version, median (range). Per boot: autorun `claude
--version`, then `claude` to the prompt, `benchping` (mock answers
BENCH_PONG), `benchbash` (mock asks for Bash `ls | wc -l`; output `1` in all
6 runs), Ctrl-C twice. The Mac was contended: another agent's QEMU
(`gps-bench.sh qemu-null-4`) ran through every boot, load average 148-173.
Guest times (PIT) are the cleaner signal; the turn rows are host wall time.

```text
                                   2.1.310                2.1.337
cli.qbc (--strip 1)              69,214,921 B           98,038,592 B
loaded from FAT32 (qbc + JS)     80,435 KB              108,583 KB
  load time (guest)              10.7 s (10.2-11.0)     13.2 s (12.9-14.0)
--version: top level done        7.8 s (7.7-7.9)        10.5 s (9.1-10.9)
--version: exit after            9.4 s (9.3-9.5)        12.9 s (11.2-13.1)
  RSS at top level / heap peak   314 / 331 MiB          392 / 409 MiB
launch to the prompt (guest)     23.6 s (23.3-24.2)     23.9 s (20.7-25.7)
prompt turn (wall)               70.3 s (65.3-73.0)     38.0 s (36.5-45.8)
Bash turn (wall)                 154.7 s (128.4-160.9)  104.4 s (89.4-122.7)
  tool_use -> tool_result (mock) 118.5 s (99.5-125.1)   84.8 s (70.8-98.3)
session heap peak                379 MiB                461 MiB
```

The turn rows are 10-20x the guest-side times of the 2026-12-01 table
(6.5 s round trip) because of the contention; 2.1.337's shorter turns are
within that noise, not a speedup to rely on. What holds: 2.1.337 costs
+28.8 MB of bytecode, +2.5 s of load, +3.5 s to `--version` and +78-82 MiB
of heap, and fits in `--mem 2048` with 1.5 GiB to spare. Logs, serial and
screenshots per run were kept outside the repo (bench scratch dir).

## Where the memory goes (2.1.337, Mac, 2026-12-09)

Goal: what to cut so `claude` fits on the Kindle (474 MB, armv7) next to
the Berrry UI. M1 Mac, `claude-qjs` at -O2, QuickJS 2026-06-04 + the
`hosts/kindle/quickjs-*.patch` set, the `tools/claude-bench` mock (fake key,
fresh HOME per run, work dir outside the repo). 3 interleaved runs per
config, median; load average 4-15 (other agents' QEMU and builds).

How: `CLAUDE_QJS_MEMSTATS=1` (stderr) or `=PATH` (appended) makes
`claude-qjs` write one JSON line of `JS_ComputeMemoryUsage` (after a
`JS_RunGC`; `malloc_pre_gc` is the heap before it) plus RSS, peak RSS and
CPU time at "cli.js top level done" and on every `SIGUSR1`, plus
`rss_anon` / `rss_file` (`ClaudePlatform.mem_split`: macOS phys_footprint /
external, Linux RssAnon / RssFile) and `qbc_mapped` (bytes of a `--rom`
.qbc mapped with `CLAUDE_QBC_MMAP=1`, else 0); also at "bytecode_loaded"
and "exit".
`bench.py --memstats` sends the signal at the prompt, after the round trip
and after the Bash turn; `--qbc NAME=PATH` adds a config per bytecode file.
`tools/claude-bench/quickjs-exec-stats.patch` (not applied by
`patch-quickjs.sh`; build with `-DCONFIG_EXEC_STATS`) marks each function
bytecode when `JS_CallInternal` first enters it and adds `bc_funcs_run` /
`bc_code_run` to the line.

Heap breakdown, 2.1.337, `--strip 1` (what ships), MiB:

```text
                              top level   prompt  round trip  Bash turn
heap (malloc_size)                195.7    219.7       222.6      231.9
  bytecode (js_func_code_size)     30.7     29.1        29.1       30.4
  pc2line (line tables)            14.5     14.0        14.0       14.6
  function headers, vardefs,
    cpool, closure vars            56.2     54.3        54.2       56.0
  atoms                            30.2     29.8        29.8       31.5
  strings                           4.0      6.0         6.2        6.4
  objects                           7.2     13.6        14.0       14.8
  properties                        8.3     13.8        14.2       15.1
  shapes                            3.6      4.7         4.8        4.9
  other (malloc slack, var refs,
    array storage, maps, ...)      41.0     54.3        56.2       58.0
QuickJS's own count (used_size)   154.8    167.6       169.0      176.6
functions (bytecode)              263.7k   261.1k     261.1k     269.6k
atoms                             430.2k   428.7k     428.7k     448.6k
objects                           117.3k   223.5k     230.0k     243.2k
functions entered so far           0.0%     6.7%        9.0%       9.9%
bytecode bytes entered             0.1%     6.6%       10.0%      11.9%
RSS (Mac, overstated: below)      270.0    299.5       306.4      328.9
```

2.1.310 at the prompt for comparison (`--strip 1`): heap 172.7 (bytecode
21.6, pc2line 9.9, headers 38.6, atoms 27.5, strings 4.4, objects 12.0,
properties 11.7, shapes 4.0, other 42.8), 192.6k functions, 342k atoms.
The Bash turn adds 8.5k functions on 2.1.337 (just-bash's `jb.cjs.qbc` is
loaded on first use).

Strip levels (`claude-qjs --compile ... --strip N`: 0 keeps source, 1 =
`JS_STRIP_SOURCE`, 2 = `JS_STRIP_DEBUG`, no line tables or local names; all
three already existed). `--version` rows: 5 runs; session rows: 3 runs.

```text
                              --strip 0     --strip 1     --strip 2
2.1.337 cli.qbc             209,107,580    98,038,886    79,686,864 B
--version CPU                    563           489           437 ms
--version peak RSS               489           268           232 MiB
CPU to the prompt                990           700           760 ms (ps, 10 ms steps)
heap at the prompt             328.4         219.7         193.4 MiB
  QuickJS used_size            265.9         167.6         145.9 MiB
  function headers             152.5          54.3          46.4 MiB
  pc2line                       14.0          14.0           0.1 MiB
session CPU                     2449          1923          1863 ms
session peak RSS (Mac)           574           329           286 MiB
round trip + Bash turn (7)       3/3           3/3           3/3
stack trace                 at f (file:line:col)  same     "at O2" names only

2.1.310 cli.qbc                   -     69,215,131    56,968,174 B
heap at the prompt                -          172.7         154.6 MiB
session peak RSS (Mac)            -            279           247 MiB
```

`--strip 2` saves 26 MiB of heap at the prompt on 2.1.337 (pc2line 14 MiB,
the debug part of 263k function headers 8 MiB, allocator slack) and 18 MB
of file, at no CPU cost; Claude works the same. What you lose: stack traces
keep function names only (`ERROR cannot convert bigint to number` showed
`- at O2 - at eMo - at q8 ...` instead of `cli.chunks:377:1526`). The
names are minified but most are greppable in the flat bundle, which is
enough to find a host bug (it found the one below). `--strip 0` keeps a
copy of the source per nested function: +98 MiB of headers, never worth it.

Mac RSS overstates. `vmmap -summary` at top level (`--version` held
open with `CLAUDE_HOST_DEFER_ENTRY=stdin`): physical footprint 190 MiB
against RSS 262-274 MiB and `malloc_size` 196 MiB. The difference is 59.7
MiB of `MALLOC_LARGE_REUSABLE` (the freed per-chunk bytecode read buffers,
madvised but still counted in RSS) plus shared-cache pages. Use
`malloc_size` (or QuickJS's `used_size`, which also leaves out the
allocator's rounding) for Kindle projections. Also not live memory:
`binary_object_size` (98 MB) is a running total of `JS_ReadObject` input
bytes, never decremented.

Estimates for the two other ideas (not implemented here):

- Bytecode used in place from an mmapped `.qbc` (`JS_READ_OBJ_ROM_DATA`):
  29.1 MiB at the prompt, 30.4 MiB after a Bash turn, leaves the malloc
  heap (the bytecode is the tail of each `JSFunctionBytecode` allocation,
  and ROM data leaves it out). The line tables are copied even then (+14
  MiB unless `--strip 2`, or a QuickJS change). With `--strip 2`: heap at
  the prompt ~164 MiB. Caveats from the reader: it keeps the buffer only
  while every atom index in the file equals the runtime's atom id
  (`is_rom_data` falls back to copying otherwise), so the file must be
  written against the exact atom table the runtime has when it reads it.
  And it walks every function's bytecode to take atom references, so all
  ~30 MiB of pages are touched once at load. Those pages are clean and
  file-backed: the kernel can drop them, but RSS shows them until it does.
- Cold code: by the end of a session (prompt, round trip, Bash turn) 90.1%
  of the functions (242.8k of 269.6k) and 88.1% of the bytecode bytes
  (28.1 of 31.9 MB) were never entered; 2.1.310: 88.9% / 87.1%. At the
  prompt only 6.7% have run, and at top level 104 functions (esbuild's lazy
  module init). Not materializing never-run functions (read them from the
  mapped file on first call) bounds the saving at ~0.88 x (bytecode 30.4 +
  headers 56.0 + pc2line 14.6) = ~89 MiB at `--strip 1`, ~70 MiB at
  `--strip 2`. Atoms used only by cold code would come on top (share
  unknown).

Other findings:

- Atoms are as big as the bytecode: 430k atoms, 30 MiB, and `--strip 2`
  removes only 1.1k of them (the local names it drops are short minified
  names that other code uses too). `split-bundle.mjs` turns the bundle's
  146,863 top-level names into globals so that chunks can be separate
  scripts. Each one is an atom plus a global-object property.
- Function headers (54 MiB, ~218 B per function) outweigh the bytecode (29
  MiB, ~117 B per function). That makes the cold-code idea worth more than
  the mmap one.
- Host bug found on the way, fixed in `hosts/ios/ClaudeHost/js/node.js`:
  `Stats#isFile/isDirectory/isSymbolicLink/...` did `this.mode &
  S_IFMT`, which throws `cannot convert bigint to number` on the stats
  `lstatSync(p, {bigint: true})` returns. 2.1.337's TUI hit it before the
  prompt whenever the working directory was inside a git repository with a
  `.claude/settings.local.json` (the folder-trust check walks the path with
  bigint lstat). It now uses `Number(this.mode)`.

## DOSBox-X (2026-12-01, `run-dosbox.sh --mem 2048`)

Image: `mk-image.sh --boot 'app.terminal@full()' --rtc-local --fbdump
'15 20'`, `install.sh --entropy-seed --autorun claude`. Wall clock, host
under load:

- 4 of 8 starts exit 139 within 2 s (before Limine); rerun.
- persist restores 962 files in 13-14 s; first frame ~19 s.
- `cli.qbc` (75,089 KB) loads from FAT32 in 35-38 s (~2 MB/s, int13).
- `cli.js top level done` ~14 s after run (t=14.0 s host clock).
- Without a seed: `Error: entropy source not ready` at `randomUUID`
  (boot jitter credited 11 bits). Fixed by `install.sh --entropy-seed`.
- With the seed, before the fix: `RangeError: "offset" is outside of
  buffer bounds` in `Buffer.from(ab)` on the first stdin chunk, exit 1.
  Cause: DOSBox-X's x87 gets NaN compares wrong (`undefined < 0` is
  true; selftest `nan:111110111`, QEMU `000000000`), so buffer@6's bounds
  check threw.
- Fixed for JS relational operators by the bare-metal QuickJS build
  (`-Dx87_nan_safe`, see baremetal-berrry-os.md, DOSBox-X): selftest
  `nan:000000000` under DOSBox-X.

After the fix (2026-12-01, same image plus `--fbdump '120 40'
--inputtest` typing `hi` + Enter at 240 s, mock on 10.0.2.2:18792):

| | |
| --- | --- |
| `cli.qbc` + JS layer from FAT32 | 79,808 KB in 38.5 s |
| Bytecode read + run, 5 chunks | 38 s to "top level done" (chunk 0: read 21.2 s, run 5.3 s) |
| Launch to `❯` | 124.3 s (boot+142 s), heap 313 MiB |
| just-bash on first shell | `jb.cjs.qbc` in 566 ms |
| Prompt round trip (Enter to end of stream) | 60.7 s: 53 s to connect (request build), 7.4 s stream; the mock got 1 POST, retry=0, and the reply rendered |
| Heap peak | 391 MiB |

Meanwhile Claude downloaded 10,127,398 B from downloads.claude.ai over
TLS 1.3 (141.7 s).

Starting DOSBox-X from this shell (no GL context) crashed in
`OUTPUT_OPENGL_Select` -> `glGetString` 7 of 7 times (exit 139). With
`SDL_VIDEODRIVER=dummy sh run-dosbox.sh ...` it starts with no window
(use `--fbdump` to see the screen); 1 of 2 of those starts still crashed
in `RENDER_EndUpdate` during boot.

## Fixed after the first runs (bm-claude2)

- **17 s freeze after the TUI came up.** The first time Claude spawns a
  shell, node.js requires just-bash (`jb.cjs`, 6,763,643 B, one minified
  line) and QuickJS parsed it in 16,943 ms on the Claude fiber. The parser
  has no interrupt hook, so `poll_interrupt` never ran and the whole kernel
  (frames, keys, net) stopped. EIP samples: ~70% in `get_line_col_cached`
  and `resolve_labels` (line/column lookup scans back to the previous
  newline: quadratic on one line). `install.sh` now precompiles it
  (`claude-qjs --compile-module`, `--strip 1`, 4.8 MB) to
  `just-bash/jb.cjs.qbc`, and `H.compile` loads that when its header's
  length + FNV-1a match the source (else it parses, as before). Load 16,943
  -> 96 ms; longest frame gap after launch 17.2 -> 2.0 s; launch to `❯`
  22.7 -> 10.5 s guest. Gaps of 1.6-2.0 s remain (GC, not looked at).
- **`❯`, box drawing and blocks drew as `?`/`-`/`#`.** `mk-image.sh`
  copied DroidSansMono as `Hack-Regular.ttf` and shipped no fallback faces;
  `terminal.c` also replaced U+2500-259F with ASCII on every host. The
  ramfs now has the real Hack-Regular plus NotoSansSymbols and
  NotoSansSymbols2 subset to the TUI ranges (pyftsubset; ramfs 7.0 ->
  7.4 MB), and `terminal.c` keeps a box/block code point when the mono
  font chain has it.
- **"Two requests per prompt"** is not a bug: one POST per prompt
  (`retry=0`). The earlier double was the SDK's retry after a 946 s stall
  while the Mac slept.

## Bytecode in place (2026-12-09)

Goal: keep Claude Code's opcodes out of the QuickJS heap, in clean
file-backed pages the kernel can drop and re-read (the Kindle PW5 has
474 MB and no swap, so anonymous memory is the only kind that counts
against the OOM killer).

QuickJS has `JS_READ_OBJ_ROM_DATA` (use the caller's buffer, don't copy),
but it falls back to copying as soon as one atom of the file has a
different index in the runtime, which is always the case once the context
exists. quickjs-ng dropped the flag as broken (v0.4.1, "Remove broken
JS_READ_OBJ_ROM_DATA flag", PR #216); Bellard's mquickjs relocates bytecode
before it goes into ROM, a different engine.

Options checked:

- **Atom indirection at run time** (file-local atom numbers, mapped through
  a per-module table at each atom opcode): an extra load on every
  `get_field`/`put_field`/... in the interpreter and ~40 opcode sites to
  change. Not built: the next option costs nothing at run time.
- **Relocate in place in a `MAP_PRIVATE` mapping**: every page with an atom
  operand is written, so it turns anonymous. Measured on 2.1.337 (`--strip
  1`): 15,016 of the 4 KB pages hold an atom operand = 58.7 MB dirtied,
  more than the 47 MB of bytecode + pc2line it would save. Rejected.
- **Matching atom numbers (chosen)**: `hosts/kindle/quickjs-zzz-rom-atoms.patch`.
  `claude-qjs --compile cli.chunks cli-rom.qbc --strip 1 --rom` compiles
  every chunk, keeps them all alive, writes the compiler's atom table once
  (`JS_WriteRomAtoms`, 22,113,768 B for 2.1.337, 430k atoms) and then the
  chunks with `JS_WRITE_OBJ_ROM_ATOMS`: atoms as the compiler's own
  indexes, no per-chunk table. At startup `claude_host_run` installs that
  table right after `JS_NewRuntime`, before the context makes any atom of
  its own (`JS_LoadRomAtoms`, each index checked), so every index in the
  file means the same string in the runtime. With `CLAUDE_QBC_MMAP=1` the
  host maps the file (`ClaudePlatform.map_file`, POSIX only; NULL on bare
  metal) and reads the chunks with `JS_READ_OBJ_ROM_DATA`: opcodes and
  pc2line stay in the map. Without the variable the same file is read and
  copied as before. The interpreter is unchanged. A ROM-atoms chunk is
  refused unless its table (by FNV hash) is loaded, and every atom index in
  it is range-checked. Old `.qbc` files load exactly as before;
  `--compile` without `--rom` writes byte-identical output with the patch.
  The map is never unmapped (functions point into it for the life of the
  runtime).

What stays in the heap in ROM mode: function headers, vardefs, closure
vars, constant pools, atoms (the table makes them all at startup instead of
per chunk; ~4.5k more stay alive to the end, 0.45 MB). `--rom` file:
95,362,169 B vs 98,038,542 B (atoms written once).

Measured on the Mac (M1, 2.1.337, `--strip 1`, `tools/claude-bench`, mock
API; 5 interleaved runs, best/median; load average 4.6-7.7 at start,
7.2-7.7 at end). `js heap` = `JS_ComputeMemoryUsage` malloc_size at exit
(no GC first), footprint/file = `vmmap --summary` after the Bash turn.
Since then both come from `CLAUDE_QJS_MEMSTATS` (`bench.py --memstats`:
`js_heap_mb` after a GC, `anon_mb`, `file_mb` at the Bash turn); one run
after the merge: qjs-qbc 232 / 240 / 1 MiB, qjs-rom 234 / 254 / 1,
qjs-rom-mmap 182 / 199 / 92.

```text
                                qjs-qbc     qjs-rom      qjs-rom-mmap
                                (default)   (copy)       (CLAUDE_QBC_MMAP=1)
--version: eval to top level    407/540     475/519      378/399 ms
  of which atom table install   -           145-169      137-144 ms
  heap at top level             205.2       205.2        150.7 MB
    bytecode / pc2line          32.2 / 15.2 32.2 / 15.2  0.18 / 0.11 MB
  peak RSS                      265/267     227/235      244/247 MB
session (TUI, ping, Bash turn)
  launch to prompt              646/745     732/812      626/685 ms
  ping round trip               175/180     163/171      173/181 ms
  Bash turn                     411/476     394/438      452/468 ms
  session CPU                   1472/1593   1478/1656    1420/1511 ms
  js heap at exit               234/234     245/245      186/186 MiB
  footprint (anon dirty)        235/243     258/261      203/206 MiB
  footprint peak                246/250     258/261      226/229 MiB
  mapped file resident / dirty  -           -            91 / 0 MiB
  peak RSS (anon + file)        317/327     302/307      338/339 MiB
```

The heap drop is 48-51 MiB: bytecode 30.4 + pc2line 14.5 MiB at the end
of the session, plus ~26k fewer malloc blocks. `qjs-rom` (copy) ends 11 MiB
higher than `qjs-qbc` only in uncollected objects/props/strings at exit
(GC timing: same atoms, bytecode and functions); its peak RSS is lower
because the per-chunk read buffer (up to 24.4 MB for chunk 5) and the
per-chunk atom tables are gone. No interpreter cost: CPU and turn times are
within the run-to-run spread. Correctness, each config: TUI to the prompt,
`/help`, Read + Edit (mock `BENCHREAD`/`BENCHEDIT`, file changed), Bash
tool, `-p`, `--continue -p`, `--resume <id> -p`, exit 0.

On Linux (the Kindle) the same split shows as `RssAnon` (heap, what the
OOM killer weighs) and `RssFile` (the map: clean page cache, dropped under
pressure and read back from flash on the next touch). Loading scans every
opcode once (to take atom references), so the whole file is resident right
after load; the 22 MB atom table part is never read again and most of
Claude Code's functions never run, so those pages are the first to go.
Expected on the PW5: about 45 MiB less anonymous memory at the prompt
(bytecode and pc2line bytes are the same on 32-bit) and no 24 MB read
buffer at load. Not run on the device yet: the Kindle runs Claude Code on
node today, this is for claude-qjs there. The patch builds into the armv7
Kindle runner (`ARTIFACT_DIR=... build-berrry-js-runner.sh kindle`, static
ELF 32-bit ARM) and into an x86 (i386 musl) compile of quickjs.c and
claude_host.c.

Use: `claude-qjs --compile cli.chunks cli-rom.qbc --strip 1 --rom`, then
`CLAUDE_QBC_MMAP=1 claude-qjs --cli cli-rom.qbc ...`; bench with
`tools/claude-bench/run.sh ... --configs qjs-qbc,qjs-rom-mmap --memstats`.
Risks: the reader trusts nothing it can range-check, but a ROM-atoms file
needs the exact table it was written with (hash-checked); truncating or
rewriting a mapped `.qbc` while claude runs is undefined (SIGBUS), so
install a new one under a new name and rename it over.

## Hot/cold split (2026-12-09)

Goal: keep the bytecode of modules a session never runs out of the heap.
The iOS split (`flatten-claude-bundle.mjs --split`, docs/ios-berrry-os.md)
already cuts the flat bundle at Bun's `__esm` chunks: a chunk whose init
did not run in a traced session goes to `cli.cold.js` (init body as
`__ccB_X=function(){...}`, its functions as `f=function f(){...}`; a cold
function any hot code names stays hot), and the hot file keeps a stub per
cold init that loads the cold file on its first call. claude-qjs reuses
that pass unchanged and compiles both halves to bytecode.

Trace (`tools/baremetal/claude/trace-hot.sh`): a `--trace` bundle records
every `__esm` init; `tools/claude-bench/sessions.py` runs it against the
mock with `CLAUDE_HOST_PROFILE` and the union becomes
`tools/baremetal/claude/hot-2.1.337.txt` (chunk names only). Chunks that
ran, of 4,215:

```text
--version                22     resume, then --resume <id>   2,313 / 2,341
-p BENCHPING          2,076     Read + Edit                  2,322
start to the prompt   2,306     /help /status /model /config
prompt round trip     2,313       /context /cost /memory
Bash tool             2,313       /permissions /agents /mcp  2,385
union                 2,537 (60%); never run: 1,678 chunks
```

Never run: 1,678 init bodies + 13,462 functions = 22.08 MB of source,
23.8 MB of bytecode at `--strip 1` (18.7 MB at `--strip 2`). 2,141
functions owned by cold chunks stay hot because hot code names them
(2.1.310 had 1). The hot `cli.qbc` is 67.4 MB instead of 98.0 MB.

Build: `sh tools/baremetal/claude/build-split.sh [--strip N] [--rom]
[OUT]` (default `build/claude-qjs/split`) writes `cli.qbc` (hot),
`cli.cold.qbc`, `cli.bunfs.json` (the `/$bunfs` assets, already a side
file on iOS) and keeps `cli.cold.js` as the fallback. Install the three
side by side; `claude-qjs --cli OUT/cli.qbc`. `bootstrap.js`
`__ccLoadCold` runs `<cli>.cold.qbc` through `H.compileFile` (as global
scripts, like the hot file) when it exists; without it, it evaluates
`cli.cold.js` as before (1,223 ms to parse on the Mac vs 92-139 ms for the
bytecode). QuickJS does not preload the cold file after the prompt (iOS
does): `CLAUDE_HOST_COLD_PRELOAD=N` (> 0) loads it N ms after the first
`❯`. `--rom` compiles the hot half with ROM atoms ("Bytecode in place");
the cold half stays a plain `.qbc` that is copied into the heap when it
loads (a ROM file needs the one atom table the runtime installed at
start). The plain `cli.qbc` path is unchanged.

Correctness (`sessions.py`, both `split` and `--strip 2 --rom` +
`CLAUDE_QBC_MMAP=1`): `--version`, `-p`, start to `❯`, prompt round trip,
Bash `ls | wc -l`, Read + Edit (file changed), the ten slash commands
above then a round trip, `--resume <id>` + round trip: all pass with no
cold init. `claude mcp list` (not traced) runs 18 cold inits: the cold
file loads in 92-98 ms and the command prints its answer.

Measured (Mac M1, `tools/claude-bench/bench.py --memstats`, mock API, 5
interleaved runs, median; load average 2.3 at start, 1.7 at end). Heap =
`JS_ComputeMemoryUsage` after a GC, anon = macOS footprint, file = mapped
`.qbc` resident; prompt = SIGUSR1 snapshot 2 s after `❯`.

```text
                          strip 1                    strip 2 + --rom, CLAUDE_QBC_MMAP=1
                          unsplit  bunfs  split      unsplit   split
bytes read at start (MB)  98.0     98.0   74.5       78.0      59.6
  hot .qbc + bunfs.json   98.0     90.9+7.1 67.4+7.1 78.0      52.5+7.1
--version CPU (ms)        397      386    307        341       252
--version peak RSS (MB)   261      255    195        221       166
heap at top level (MiB)   195.7    187.9  148.8      135.1     103.4
CPU to the prompt (ms)    730      750    630        640       570
heap at the prompt (MiB)  220      221    181        162       139
anon at the prompt (MiB)  220      220    184        165       136
file at the prompt (MiB)  1        1      1          76        51
round trip CPU (ms)       160      160    150        150       150
Bash turn CPU (ms)        600      590    580        580       570
anon after Bash (MiB)     252      250    212        211       180
session peak RSS (MiB)    345      349    303        330       292
session CPU (ms)          2255     2266   2037       2083      1913
```

The split takes 39 MiB of heap off the prompt at `--strip 1` and 23 MiB
on top of strip 2 + ROM/mmap (the bytecode there is already in the file
map, so what the split removes is function headers, constants, atoms and
the 25 MB of mapped file); all three together are 220 -> 136 MiB anon at
the prompt, 730 -> 570 ms CPU to it. The bunfs side file alone saves
nothing at the prompt: Claude Code reads a `/$bunfs` text asset during
startup, so `cli.bunfs.json` (7.1 MB) is read and parsed every run.

Risks: a session that reaches any cold init (`claude mcp list`, a provider
or feature the trace did not run) loads all 23.8 MB at once, so its heap
goes back to the unsplit figure (the file is one group, not per chunk).
The hot list is per release (chunk names); a list from another version
splits wrong but stays correct (more cold loads). A cold function becomes
`f=function f(){}`, so code that reassigns `f` from inside it would
differ (none found on iOS since 2.1.310).

## Startup baseline: 2.1.337 on the Mac (2026-12-11)

These runs compare the production bytecode, the same bundle from source,
and node, on one machine, with one driver and one host build.
`tools/claude-bench/bench.py`: the mock API, a fake key, a throwaway
HOME and TMPDIR per run under `build/claude-qjs-bench/`, 5 interleaved
runs, best/median. `load` = `--version` or `--help`; `session` = an
interactive `claude` under a pty, measured until the first `❯`, then the
ping round trip and the Bash turn. Configs:

```text
prod-mmap  the Kindle install (build/claude-qjs-kindle/split): hot cli.qbc + cli.cold.qbc
           + cli.bunfs.json, --strip 2, ROM atoms, CLAUDE_QBC_MMAP=1
prod       the same files, read into the heap (no mmap)
qjs-qbc    unsplit cli.qbc, --strip 1 (the bare-metal install)
qjs-src    cli.chunks: the bundle from source, as 7 global scripts (split-bundle.mjs)
node       node 24.21 + agents/claude-node (launch.cjs, bun-shim.js) over the unpacked bundle/
```

The Mac was heavily loaded: other agents were running QEMU, zig and
node, and the load average was 9 at the start, 46-82 during the runs and
117 at the end, on 8 cores. Wall times are 1.5-3x CPU. The CPU columns
are inflated as well: prod-mmap's CPU to the prompt was 570 ms in the quiet
run above (Hot/cold split), and here it is 1,530. Compare the configs
with each other, not with earlier tables.

```text
best / median               prod-mmap      prod         qjs-qbc       qjs-src         node
--version wall (ms)         1450/1467      547/1054     1431/1694     11624/12324     110/164 *
--version CPU (ms)          610/637        486/621      852/975       7406/7865       84/90 *
--version peak RSS (MiB)    166/169        155/173      271/272       390/406         52/52 *
--help wall (ms)            1900/2892      1353/2792    1585/3066     14121/19868     2276/2827
--help CPU (ms)             1039/1081      990/1052     1091/1103     8467/8658       1134/1261
--help peak RSS (MiB)       239/249        211/252      279/284       424/437         194/233
  bundle parse/read (ms)    704/819        208/370      1088/1246     11318/12048     -
  top-level run (ms)        130/182        92/188       211/268       130/170         -
TUI: top level done (ms)    599/1057       -            1192/1884     9134/18269      -
TUI: first output (ms)      -              -            -             -               3734/5042
TUI: to the prompt (ms)     1871/3548      -            2089/3825     10171/20702     5026/7354
  CPU to the prompt (ms)    1530/1910      -            1770/2150     7880/9870       4080/4210
ping round trip (ms)        632/1267       -            590/860       514/1005        915/2664
Bash turn (ms)              538/1414       -            815/1065      961/1267        678/1720
session CPU (ms)            3957/4378      -            4956/5570     11363/13894     7715/8232
session peak RSS (MiB)      268/287        -            258/309       382/450         417/468
JS heap at the prompt (MiB) -              -            221           359             -
```

`*` launch.cjs answers `--version` without loading the bundle. `--help`
is node's real startup cost.

Where the time goes (qjs, `--timing`; `bench.py` now sums the per-chunk
lines):

- From source, parsing is the whole cost: about 11.3 s wall (7.4 s CPU)
  to compile 78 MB in 7 scripts. The top level then runs in 130 ms.
  Bytecode removes nearly all of it: reading 98 MB of `--strip 1`
  bytecode takes ~1.1 s, and the hot 52.5 MB of `--strip 2` takes
  0.2-0.7 s. The source config also costs +140 MiB of heap at the prompt
  (359 vs 221 MiB), because it keeps the source and line tables.
- prod before the bundle: loading the ROM atom table (12 MB, 430k atoms)
  takes 290-350 ms. It is the `compiled` line, after the bootstrap.
- prod's bytecode read: the mapped config (prod-mmap) reads more slowly
  and costs more CPU than reading into the heap (prod). With ROM data,
  `JS_ReadObject` walks every function's bytecode in the map to take its
  atom references, so each first touch is a page fault. That is the price
  of the 51 MiB of file-backed instead of anonymous memory that the
  Kindle needs.
- After the top level, the entry takes ~1.3 s wall (~0.9 s CPU) to reach
  the first `❯` on every qjs config: settings, git probes, and Ink's
  first render. It is the largest piece of prod's startup and the next
  thing to look at (`CLAUDE_HOST_PROFILE`).
- `--help` is not in the hot trace (`hot-2.1.337.txt`). It loads
  `cli.cold.qbc` (18.7 MB, ~400 ms, +53 MiB), so prod's `--help` lands at
  the unsplit figure.

The flat `cli.js` does not run on claude-qjs, either wrapped in a
function or as one global script. QuickJS keeps a function's locals,
and also a global script's top-level bindings (closure variables of the
script function), behind 16-bit indexes (`JS_MAX_LOCAL_VARS` 65,534),
and 2.1.337 has 146,863 top-level names. The two forms fail with "too
many local variables" and "too many closure variables". An ES module
keeps its bindings as locals, so it hits the same limit. `cli.chunks` is
the global-script form: chunks of fewer than 60,000 names that share one
global scope. `H.compileFile(path, true)` (a `flatten --program` file)
now evaluates the file as a global script in claude-qjs, as it does in
the JSC host. Before this change it returned the program wrapped in a
function that nobody called.

Repeat: stage the inputs as in "Install and run". Then:

```sh
python3 -I tools/claude-bench/bench.py --work build/claude-qjs-bench/run \
  --cli-js build/claude-ios/2.1.337/cli.js --cli-qbc build/claude-qjs-bench/cli-s1.qbc \
  --cli-chunks build/claude-qjs/2.1.337/cli.chunks --host-dir build/claude-qjs-bench/host \
  --jsc /usr/bin/false --qjs build/claude-qjs/claude-qjs --node-dir build/claude-qjs-bench/node \
  --qbc prod-mmap=build/claude-qjs-kindle/split/cli.qbc --qbc prod=build/claude-qjs-kindle/split/cli.qbc \
  --configs prod-mmap,prod,qjs-qbc,qjs-src,node --session-configs prod-mmap,qjs-qbc,qjs-src,node \
  [--load-cmd=--help --phases load]
```

`--node-dir` holds copies of `launch.cjs`, `bun-shim.js`, `bun-ant.js` and
`vendor/` next to a copy of the unpacked `bundle/`
(`build/claude-ios/2.1.337/raw/bundle`). It must be a copy because
launch.cjs rewrites the bundle in place on its first run. Note that
`build/claude-qjs/cli.chunks` and `cli.qbc` are still 2.1.310; the
2.1.337 chunks are in `build/claude-qjs/2.1.337/`.

## aarch64 (QEMU virt under hvf, 2026-12-11)

The same `cli.qbc` (98,038,913 B, compiled on the Mac) runs unchanged on
the aarch64 kernel. The data partition is a virtio-blk disk
(`virtio_blk.zig`, "aarch64 / Raspberry Pi" in docs/baremetal-berrry-os.md):

```sh
sh tools/baremetal/mk-image.sh --arch aarch64 --boot 'app.terminal@full()' --rtc-none
sh tools/baremetal/claude/install.sh --arch aarch64 --qbc build/claude-qjs/cli.qbc --fake-key
sh tools/baremetal/run-qemu-aarch64.sh --no-build --net user --mem 2048
```

| | aarch64 virt, hvf | i386 TCG (above) |
| --- | --- | --- |
| `/state` + `/data` at boot (480 files) | 2.0 s | 16.6 s (509 files) |
| Load `cli.qbc` + JS layer (108,595 KB) | 3.9-4.3 s, 25-28 MB/s | 16.4-18.3 s, 4.1-4.6 MB/s |
| Bytecode read + run, 7 chunks, to "top level done" | 1.5-1.6 s (2.4 s on a host at load ~60) | 2.1-2.4 s |
| `claude --version` | `2.1.337 (Claude Code)`, exit 0 2.3 s after load | 2.1 s |
| `claude --help` | full usage, exit 0 after 2.5 s | |
| TUI, launch to `❯` (files cached) | 3.3 s | 5.9-6.2 s |
| Boot to `❯` (cold) | about 10.5 s (3.0 s to job start + 4.3 s load + 3.3 s) | 22.1-28.3 s |
| HTTPS api.anthropic.com | TLS 1.3 AES_128_GCM, connect 52-71 ms, handshake 58-68 ms; `Invalid API key` with the fake key | 110-372 ms |
| Heap | 216 MiB before, 442 MiB at `❯`, 440 MiB peak for `--version` (64-bit JSValues: about 1.1x i386) | 392 MiB peak |
| Claude fiber stack / TLS fiber stack | 75-76 KB / 193 KB | 58-77 KB / 189-218 KB |

The clock came from SNTP (`--rtc-none`: no RTC, epoch 0 at boot; "Network
time" in docs/baremetal-berrry-os.md), so the certificate dates checked.
First screen without credentials: the workspace trust prompt, then the
`❯` input; with the fake key a prompt answers `Invalid API key · Fix
external API key`.

## Not done / limits

- Bash: no processes on bare metal (the POSIX hosts, Mac and Kindle, have real ones: `engine/claude_host/proc_posix.c`, docs/kindle-claude-code.md). Bash runs in-process on just-bash (`/claude/host/just-bash`); everything else that spawns gets ENOSYS. The only programs are just-bash's builtins plus the `bin/` commands (`node`, `git`) and its `curl`/`wget`.
- `node` shares Claude Code's process: one cwd, one set of builtins, no `worker_threads`, no native addons; a script that spins forever freezes Claude too.
- `git`: no merges (pull is fast-forward only), rebase, stash, submodules or ssh remotes; no editor (`commit -m` only).
- `curl -k` is accepted and ignored: the kernel's TLS always verifies (Mozilla roots).
- One `claude` at a time (a second terminal tab is refused).
- Disk reads: done. IDE bus-master DMA and AHCI load the 80 MB in 1.2-1.5 s (was 16-18 s over PIO).
- `c to copy` (clipboard) does nothing.
