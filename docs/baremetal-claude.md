# Claude Code on bare-metal Berrry OS

Claude Code (the interactive CLI) runs on the bare-metal x86 kernel
(`engine/hosts/baremetal`, i586, QuickJS, lwIP + NE2000, TLS 1.3 from
`std.crypto.tls`) inside the framebuffer terminal widget (`app.terminal@full`).
There is no Node, no Bun, no processes and no PTY: the same JS layer the iOS
host uses (`app/ios/ClaudeHost/js`, the Bun shim) runs on a portable C `__host`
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
| `src/libc.zig` | `openDevice`: an fd backed by callbacks (the terminal's master side). |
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
sh tools/ios/prepare-claude-ios.sh            # your Claude Code -> build/claude-ios/<v>/cli.js (flattened)
node tools/baremetal/claude/split-bundle.mjs build/claude-ios/<v>/cli.js build/claude-qjs/cli.chunks
sh tools/baremetal/claude/build-mac.sh
build/claude-qjs/claude-qjs --compile build/claude-qjs/cli.chunks build/claude-qjs/cli.qbc --strip 1
sh tools/baremetal/mk-image.sh --boot 'app.terminal@full()'
sh tools/baremetal/claude/install.sh --qbc build/claude-qjs/cli.qbc
sh tools/baremetal/run-qemu.sh --no-build --mem 2048
# in the terminal:  claude
```

The data partition is kept across `mk-image.sh` runs (`--fresh-data` wipes
it). `install.sh` stages the JS layer with `stage-host.sh` (includes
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
- With the seed: `RangeError: "offset" is outside of buffer bounds` in
  `Buffer.from(ab)` on the first stdin chunk, exit 1, ~21 s after run.
  Cause: DOSBox-X's x87 gets NaN compares wrong (`undefined < 0` is
  true; the kernel selftest prints `nan:111110111`, QEMU `000000000`),
  so buffer@6's bounds check throws. Same on the `normal` core. Not
  worked around: every NaN compare in 73 MB of JS is suspect, so the
  fix belongs in DOSBox-X's FPU (or a soft-float QuickJS build).
- So no `❯` and no mock round trip under DOSBox-X yet. The NE2000 +
  slirp path itself works (DHCP, env.http in the launcher).

## Not done / limits

- Bash: no processes. Bash runs in-process on just-bash when `/claude/host/just-bash` is installed; everything else that spawns gets ENOSYS. Not exercised in these runs.
- One `claude` at a time (a second terminal tab is refused).
- The terminal font has no `❯`, block or box-drawing glyphs: they show as `?`, `#` and `-`.
- Disk reads are 4 MB/s; the ATA READ MULTIPLE + `rep insw` prototype measured 15.9 MB/s and would cut the 17 s load to about 5 s.
- `c to copy` (clipboard) does nothing.
