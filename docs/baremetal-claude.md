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
| Load from FAT32 (75,083 KB: bytecode + 7.5 MB JS layer) | 16.4-18.3 s, 4.1-4.6 MB/s (PIO, `inw` per word); once per boot |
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

## Not done / limits

- Bash: no processes. Bash runs in-process on just-bash (`/claude/host/just-bash`); everything else that spawns gets ENOSYS. The only programs are just-bash's builtins plus the `bin/` commands (`node`, `git`) and its `curl`/`wget`.
- `node` shares Claude Code's process: one cwd, one set of builtins, no `worker_threads`, no native addons; a script that spins forever freezes Claude too.
- `git`: no merges (pull is fast-forward only), rebase, stash, submodules or ssh remotes; no editor (`commit -m` only).
- `curl -k` is accepted and ignored: the kernel's TLS always verifies (Mozilla roots).
- One `claude` at a time (a second terminal tab is refused).
- Disk reads are 4 MB/s; the ATA READ MULTIPLE + `rep insw` prototype measured 15.9 MB/s and would cut the 17 s load to about 5 s.
- `c to copy` (clipboard) does nothing.
