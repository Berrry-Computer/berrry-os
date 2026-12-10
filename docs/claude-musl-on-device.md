# Claude Code as the native musl binary on Android

Status (2026-12-09): **verified on MP01** (Minimal Phone, Android, loader APK
1783), 2.1.337 and 2.1.341 (latest), and the default `claude` there. First
written (2026-12-08) from Linux arm64 containers; the phone run found one
thing the containers could not: tmux's `LD_PRELOAD` (below). Checks and phone
numbers: "On the phone".

## Why

From 2.1.339 the official Claude Code binaries are built with Bun's
ahead-of-time compiler: machine code, no JS and no bytecode left (see
`docs/claude-code-on-device.md`, "2.1.337 is the last release with JS in it").
The `agents/claude-node` re-host (unpack the JS, run it on bionic node with a
`Bun.*` shim) therefore stops at 2.1.337. The other way is to run the official
`linux-arm64-musl` build itself, as Codex runs.

## What the binary needs

`linux-arm64-musl/claude` (2.1.337: 398,553,000 bytes; 2.1.340: 313,422,120) is
**not static**: `PT_INTERP /lib/ld-musl-aarch64.so.1`, `NEEDED
libc.musl-aarch64.so.1`, nothing else. Android has no `/lib` and an app cannot
create one, so the kernel cannot exec it directly. Start it through a musl
loader instead: `ld-musl-aarch64.so.1 ./claude --version` works (checked on
2.1.302, 2.1.337, 2.1.340).

| Problem | Fix | Where |
|---|---|---|
| No `/lib/ld-musl-aarch64.so.1` | Run the binary through a musl loader we build (musl 1.2.5, 934,400 bytes) | `scripts/install-claude-musl.sh` |
| Under a loader, `/proc/self/exe` (Bun's `process.execPath`) is the loader. Claude re-executes itself as a multi-call binary: the Grep tool runs `execPath` with argv0 `rg`; the Bash tool's shell snapshot wraps `grep`/`find` in functions that run `$CLAUDE_CODE_EXECPATH` with argv0 `ugrep`/`bfs`. A stock musl loader then reads `-G` as the program name: `ugrep: cannot load -G: No such file or directory`, so every `grep`/`find` in the Bash tool fails. | 12-line musl patch: when `MUSL_LDSO_EXEC=<program>` is set, the loader runs `<program>` with the argv it got (argv0 kept, no loader options parsed). The wrapper sets it, so every re-exec lands in Claude again as `rg`/`ugrep`/`bfs`/`claude`. | `agents/claude-musl/musl-ldso-exec.patch` |
| musl has no `/etc/resolv.conf` on Android and does not fwmark-tag sockets | `HTTPS_PROXY` to the bionic-node loopback CONNECT proxy codex already uses (`agents/codex/codex-proxy.js`, port 8891). Bun's fetch honors it; checked: every request (api.anthropic.com, downloads.claude.ai, the log intake) arrives as `CONNECT host:443`. Without DNS and without the proxy, `-p` hangs (killed at 40 s); with it, it answers. | `agents/claude-musl/claude` |
| CA store | None needed: Bun carries its own roots (TLS to api.anthropic.com works with no `/etc/ssl`). `SSL_CERT_FILE` is set to the bootstrap bundle anyway. | wrapper |
| `/tmp` | `TMPDIR=$PREFIX/tmp` | wrapper |
| Native auto-updater (writes `~/.local/...`) | `DISABLE_AUTOUPDATER=1`; versions are pinned by the install script | wrapper |
| The bootstrap's tmux sets `LD_PRELOAD=$PREFIX/lib/libtermux-exec-ld-preload.so` (bionic) in every pane; the musl loader honours it and exits 127 (`Error relocating ...: __strlen_chk: symbol not found`). Found on the phone only. | `unset LD_PRELOAD` before the loader. `LD_LIBRARY_PATH` stays (Terminal sets it, it is harmless to musl). | wrapper |

Only `HTTPS_PROXY` is set, not `HTTP_PROXY`/`ALL_PROXY` as the codex wrapper
does: the variables reach the Bash tool's commands, and curl would send plain
`http://` URLs to a proxy that refuses them. `https://` to a port other than
443 from a Bash-tool command still fails (the proxy tunnels 443 only); unset
`HTTPS_PROXY` in that command.

The binary is never modified. Not tried: `patchelf --set-interpreter` (would
modify it), proot (removed in June 2026).

### The loader patch

`ldso/dynlink.c`, the branch where the loader runs as a command:

```c
char *exec_prog = libc.secure ? 0 : getenv("MUSL_LDSO_EXEC");
if (exec_prog && *exec_prog) {
    replace_argv0 = argv[0];   /* the program sees the argv0 it was run with */
    argv[0] = exec_prog;       /* ... but this file is what gets loaded */
} else { /* stock option parsing */ }
```

Ignored for setuid / `AT_SECURE`. The variable is inherited by everything
Claude starts; it only matters to a process that runs this loader, and only
Claude's own re-execs do. Without it the loader is stock musl
(`--argv0`, `--library-path`, ...).

The loader is built from the upstream tarball (sha256
`a9a118bb...c75e4`, checked), freestanding for `aarch64-linux-musl` with the
compiler-rt builtins of the Android target: `make lib/libc.so` (musl's libc is
its dynamic loader). The bootstrap clang (21) builds it on the phone (MP01:
about 4 min, 922,392 bytes; the loader needs no EGL or other Android
headers); on a Mac `--build-loader` uses NDK 28 clang (22 s, 934,400 bytes).
Two NDK builds were byte-identical.
It is installed as `$PREFIX/opt/claude-musl/bin/claude`, so
`process.execPath` ends in `/claude`.

## Install and run

```bash
bash scripts/install-claude-musl.sh            # latest; checks the manifest sha256
bash scripts/install-claude-musl.sh 2.1.337    # another version, kept side by side
claude-musl --version
claude-musl -p "say hi"
claude-musl                                    # TUI
CLAUDE_MUSL_VERSION=2.1.337 claude-musl ...     # run an installed non-current version
```

Layout: `$PREFIX/opt/claude-musl/{bin/claude (loader), versions/<v>/claude,
current -> versions/<v>, codex-proxy.js}`, and `$PREFIX/bin/claude-musl`, a
two-line launcher for `agents/claude-musl/claude`. The binary must sit on
`/data` (`/sdcard` refuses `mmap PROT_EXEC`). The phone downloads 300-400 MB;
to save that, download on the Mac and pass `--binary FILE`; with no clang on
the phone, `bash scripts/install-claude-musl.sh --build-loader out/ld` on the
Mac, `adb push` it, and pass `--loader FILE`.

Terminal regenerates `$PREFIX/bin/claude` on every shell start
(`pty_android_exec_shell` in `hosts/android/jni/pty_android.c`), so a file
written there is lost at the next tab. That stub execs the tracked
`agents/claude-node/claude`, which runs `claude-musl` when `$PREFIX/opt/claude-musl/default` exists, and the node
re-host otherwise:

```bash
bash scripts/install-claude-musl.sh 2.1.340 --default   # marker written after --version passes
bash scripts/install-claude-musl.sh --no-default        # claude = node again
CLAUDE_NODE=1 claude                                     # node for one run
```

If `claude-musl` exits 127 (not installed) the same `claude` call falls
through to node, so Terminal never loses Claude. Needs the native build that
has this change (`make loader-push-so`); an older `.so` keeps writing the
node-only `claude`.

Auth and settings are shared with the node `claude`: same `HOME`, same
`~/.claude/.credentials.json` and `~/.claude.json`. Nothing is copied.

## On the phone

MP01 (Minimal Phone, 8 cores, Android, Berrry loader APK 1783, Dev mode),
2026-12-09. All runs in a scratch `HOME`/`CLAUDE_CONFIG_DIR` with a fake key;
the user's login was not touched.

| Check | Result |
|---|---|
| Install | `install-claude-musl.sh 2.1.337` downloaded on the phone (~3 min for 399 MB) and built the loader with the bootstrap clang; 2.1.341 (latest) installed with `--binary` from an `adb push` (USB: 5 s). Both pass the manifest sha256. |
| `--version` | 2.1.337, 2.1.341 |
| `-p` with `ANTHROPIC_API_KEY=sk-fake` | `Invalid API key` from the real API, through the codex proxy (with `CLAUDE_MUSL_NO_PROXY=1` it hangs until killed at 30 s, as in the container) |
| TUI in tmux | starts, first frame ~1 s, `/exit` returns 0. Through the default `claude` (Terminal stub -> `agents/claude-node/claude` -> `claude-musl`) the wrapper's `--messaging-socket-path` is taken: `[uds-messaging] Listening: $PREFIX/tmp/claude-rt/cc-*.sock`, no "Cross-session messaging is off". |
| Bash tool `grep -r` / `find -name` | work in `-p` and in the TUI (mock API, below). `CLAUDE_CODE_EXECPATH` is the loader and the output has ugrep's `sub/a.txt:` form, so the embedded ugrep/bfs ran through `MUSL_LDSO_EXEC`. |
| `flock` on `/sdcard` | ENOSYS (`flock(1)`: "Function not implemented"), as for codex, but Claude does not need it: `-p` and the TUI with `CLAUDE_CONFIG_DIR` on `/sdcard` run with no lock errors in `--debug-file`. The real config stays at `~/.claude` = `/sdcard/berry-os/.claude`. |
| SELinux / seccomp | no SIGSYS. Denials from `claude`: `read`/`getattr` `/proc/version` (Claude logs "Failed to read /proc/version for WSL detection" and goes on), `/proc/sys/kernel/overflowuid`, one `ioctl` on a unix socket. All harmless. |
| tmux | the bootstrap's tmux exports `LD_PRELOAD=libtermux-exec-ld-preload.so` into its panes and the loader died on it (exit 127). Fixed in the wrapper (`unset LD_PRELOAD`); a Terminal tab never had it. |

Benchmark: `tools/android/bench-claude.sh 3` with `VARIANTS` for the four
builds, against `tools/claude-bench/mock-api.mjs` running on the Mac behind
`adb reverse tcp:18791` (`ANTHROPIC_BASE_URL=http://127.0.0.1:18791`, fake key;
`-p BENCHPING` = start-up + one streamed mock turn). Median of 3, after one
warm-up `--version`; node bundles already rooted. Peak RSS is `VmHWM` polled
every 20 ms (no GNU `time` on the phone), which misses peaks under ~20 ms, so
no RSS is given for musl `--version`.

| | node 2.1.283 (was default) | node 2.1.337 | musl 2.1.337 | musl 2.1.341 (default now) |
|---|---|---|---|---|
| `--version` | 468 ms, 46.6 MB | 472 ms, 47.9 MB | 87 ms | 89 ms |
| first TUI frame | 12214 ms, 262 MB | 18111 ms, 351 MB | 1735 ms, 248 MB | 695 ms, 152 MB |
| `-p` to the mock | 13685 ms, 267 MB | 21992 ms, 345 MB | 2261 ms, 231 MB | 1149 ms, 144 MB |
| on disk | bundle 65.8 MB (`/sdcard`) + node 45.3 MB | bundle 127 MB + node | 389.6 MB + loader 0.9 MB (`/data`) | 310.4 MB + loader 0.9 MB |

musl 2.1.341 reaches the first TUI frame 17x sooner than the node re-host it
replaces, with 58% of its memory. The node re-host stays as the fallback
(`CLAUDE_NODE=1 claude`, or `install-claude-musl.sh --no-default`).

### Container numbers (2026-12-08)

Linux arm64 VM under Docker Desktop on an M-series Mac, node 25.9.0 for the
re-host, 3 runs, median, page cache warm, re-host bundle already rooted. `-p`
used an invalid API key (start-up + one HTTPS round trip to a 401). Peak RSS:
GNU time `%M` for `--version`/`-p`, `VmHWM` polled every 20 ms for the TUI.

| | re-host 2.1.337 (node) | musl 2.1.337 | musl 2.1.340 |
|---|---|---|---|
| `--version` | 149 ms, 51.9 MB | 23 ms, 32.6 MB | 17 ms, 37.5 MB |
| time to first TUI frame | 5448 ms, 339 MB | 542 ms, 205 MB | 223 ms, 126 MB |
| `-p` to a 401 | 7341 ms, 412 MB | 2066 ms, 251 MB | 1510 ms, 150 MB |
| on disk | bundle 91.7 MB + node 126 MB (shared) | 389 MB + loader 0.9 MB | 306 MB + loader 0.9 MB |

A second harness (Python, `wait4` `ru_maxrss`) gave the same picture: re-host
2.1.302 TUI 2826 ms / 287 MB, `-p` 4679 ms / 311 MB; 2.1.337 re-host TUI
4414 ms / 375 MB; musl 2.1.340 TUI 362 ms / 121 MB.

## Still open

- A real model turn on the phone: its login had expired, so only the fake-key
  401 and the mock were run. Run `/login` in `claude` once.
- The Grep tool (embedded `rg`, the same re-exec path as ugrep) was not driven
  through the mock; only the Bash tool's `grep`/`find`.
- The A142 (LCD, touch-only) is untested.
