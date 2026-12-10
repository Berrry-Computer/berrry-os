# Claude Code as the native musl binary on Android

Status (2026-12-08): **not yet run on a phone.** Neither MP01 nor the A142 was
attached when this was written, and an Android emulator was not an option, so
everything below was checked in Linux arm64 containers (Docker on an M-series
Mac), with the Android conditions reproduced where possible: no `/lib/ld-musl*`,
no DNS in the Claude process, the phone's `$PREFIX` layout. The on-device steps
and the device benchmark are listed under "To do on the phone".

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
its dynamic loader). The bootstrap clang builds it on the phone; on a Mac
`--build-loader` uses NDK 28 clang (22 s). Two NDK builds were byte-identical.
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

## Numbers

Container numbers, not phone numbers: Linux arm64 VM under Docker Desktop on
an M-series Mac, node 25.9.0 for the re-host, 3 runs, median, page cache warm,
re-host bundle already rooted. Measured with `tools/android/bench-claude.sh`
(the device script, run in a replica of the phone's `$PREFIX`). `-p` used an
invalid API key, so it is start-up + one HTTPS round trip to a 401, not a
model turn. Peak RSS: GNU time `%M` for `--version`/`-p`, `VmHWM` polled every
20 ms for the TUI.

| | re-host 2.1.337 (node) | musl 2.1.337 | musl 2.1.340 |
|---|---|---|---|
| `--version` | 149 ms, 51.9 MB | 23 ms, 32.6 MB | 17 ms, 37.5 MB |
| time to first TUI frame | 5448 ms, 339 MB | 542 ms, 205 MB | 223 ms, 126 MB |
| `-p` to a 401 | 7341 ms, 412 MB | 2066 ms, 251 MB | 1510 ms, 150 MB |
| on disk | bundle 91.7 MB + node 126 MB (shared) | 389 MB + loader 0.9 MB | 306 MB + loader 0.9 MB |

A second harness (Python, `wait4` `ru_maxrss`) gave the same picture: re-host
2.1.302 TUI 2826 ms / 287 MB, `-p` 4679 ms / 311 MB; 2.1.337 re-host TUI
4414 ms / 375 MB; musl 2.1.340 TUI 362 ms / 121 MB.

## To do on the phone

1. `bash scripts/install-claude-musl.sh 2.1.337`, then `bash scripts/install-claude-musl.sh` (latest), in Terminal
   or `node scripts/vibe-data --dev mp01 run --timeout 600 -- bash scripts/install-claude-musl.sh`.
   Watch for: the on-device clang build of the loader (`configure.log`/`make.log`
   are kept on failure), Android's app seccomp filter killing the loader or Bun
   (SIGSYS; the old glibc-loader path ran Bun's TUI under it, which is a good
   sign), `flock` ENOSYS on `/sdcard` (codex needed `CODEX_HOME` on ext4; set
   `CLAUDE_CONFIG_DIR` to `/data/data/com.vibe.os/files/home/.claude` if so).
2. `claude-musl --version`, `--help`, `-p "say hi"` (real auth), then the TUI.
3. In the TUI, a Bash-tool `grep -r foo .` and `find . -name x`: proves the
   loader patch on Android.
4. `bash tools/android/bench-claude.sh 3` and replace the table above with the
   phone's numbers (re-host 2.1.302/2.1.337 vs musl 2.1.337/latest; `-p` is
   then a real turn).
