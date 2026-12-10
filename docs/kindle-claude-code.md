# Claude Code On The Kindle

Claude Code runs on the jailbroken PW5, inside the Alpine armv7 chroot that
backs the Berrry OS Terminal.

```sh
hosts/kindle/install-claude-code-usbnet.sh install
hosts/kindle/control-berrry-os-usbnet.sh restart claude   # launch it on the device
```

There is a Claude profile for the Terminal, alongside the existing Codex one:
KUAL menu entry "Claude Code Terminal", `berrry-os.sh claude`, or
`control-berrry-os-usbnet.sh restart claude`. It sets
`BERRRY_TERMINAL_PROFILE=claude`, which makes `app.terminal@full` launch
`bin/berrry-claude-shell` -> `berrry-alpine-shell claude` -> `claude` in the
chroot, with `cwd=/workspace`. Plain `claude` also works from the normal
Terminal shell, since `/usr/local/bin` is on its PATH.

## Why this shape

Anthropic ships no armv7 build, and the npm tarball no longer bundles `cli.js`.
The Android port solved the same problem (see
[`claude-code-on-device.md`](claude-code-on-device.md)) by unpacking the JS
bundle out of the official **linux-arm64** ELF and running it under stock Node
with a pure-JS `Bun.*` shim. The extracted bundle is plain JavaScript, so the
aarch64/armv7 mismatch is irrelevant — only the Node underneath has to be
native.

Codex needed a full armv7 rebuild because it ships a static Rust binary. Claude
Code does not, which makes it the easier of the two to host here.

```text
official binary   linux-arm64 ELF, 272 MB, Bun-compiled
extracted         cli.js, ~22 MB of JS  (scripts/unpack-claude.js)
runtime           Alpine v3.24 chroot, node v24.18.1 armv7l, npm 11.12.1
shim              agents/claude-node/bun-shim.js, loaded with node -r
vendored          agents/claude-node/vendor/ws
install dir       /opt/claude-node inside the chroot
wrapper           /usr/local/bin/claude  (already on the Terminal's PATH)
```

The wrapper is one line of indirection:

```sh
exec node -r "$CLAUDE_NODE_DIR/bun-shim.js" "$CLAUDE_NODE_DIR/launch.cjs" "$@"
```

## Measured on device

```text
claude --version      2.1.221 (Claude Code)
startup               9.7 s wall, 7.7 s user, 0.9 s sys
peak RSS              163 MB
device RAM            485 MB total, ~96 MB free before launch
alpine image free     924 MB
```

Startup dominates: ~10 s to parse and run 22 MB of JS on a 2-core ARMv7. Peak
RSS is the number to watch — 163 MB for `--version` alone on a 485 MB device
means a long interactive session with a large context is the plausible OOM
risk, not the launch itself.

## Auth

Not handled by the installer, on purpose. Run `claude` in the on-device
Terminal and use `/login`; it prints a URL to open on another machine and takes
the code back. Credentials land in `/root/.claude/` inside the chroot — real
ext4, so `0600` works there (unlike `/mnt/us`, which is noexec FUSE).

`install-claude-code-usbnet.sh status` reports whether credentials exist.

## Gotchas hit while bringing this up

- `bun-shim.js` requires `vendor/ws`; without it the preload dies with
  `Cannot find module`. The installer pushes the vendor tree.
- Without a TTY the CLI falls back to `--print` and errors with "Input must be
  provided either through stdin or as a prompt argument". That is a healthy
  startup, not a failure — it needs the Terminal's PTY.
- `HOME` must be `/root`. An ssh session into the Kindle has `HOME=/mnt/us`,
  which is the noexec FUSE mount and cannot hold `0600` credentials. The
  Terminal's `berrry-alpine-shell` already sets `HOME=/root`.
- Busybox `timeout` uses `timeout SECS PROG`, not `-t SECS`, and Alpine here
  has no `script`, so PTY-based experiments need `setsid` or the real Terminal.

## Updating

The release is pinned, version and sha256, in `hosts/kindle/pins.txt`
(`claude-code-linux-arm64`); the installer refuses a download or a cached ELF
whose hash differs. To move up: `install-claude-code-usbnet.sh version` shows
the pin and the latest release; take the new ELF's sha256 from that release's
`manifest.json` (`platforms.linux-arm64.checksum`), update the pin line, and
re-run the installer. A one-off test of another release:
`CLAUDE_CODE_VERSION=x.y.z CLAUDE_CODE_SHA256=<hex>`. If a new release trips a
`ReferenceError` on some `Bun.*` call, add the polyfill to
`agents/claude-node/bun-shim.js` — that file is shared with the Android port.

### 2.1.337 (pin since 2026-12-08)

The pin moved 2.1.302 -> 2.1.337, the last release with JS: from 2.1.339 the
ELFs are Bun AOT machine code and `scripts/unpack-claude.js` refuses them, so
there is nothing newer to move to on this path. The unpacked bundle grows
55 -> 87 MB (4486 files). Not yet run on the Kindle (en12 absent on
2026-12-08: no Kindle on USBNet); watch the RAM there first, the device has
485 MB and `--version` alone took 163 MB on 2.1.221.

Same runtime on the Mac (node 24.21 + `bun-shim.js` + `launch.cjs`, the
`tools/claude-bench` mock, 3 runs, best/median, ms and MB; load average
65-205, so compare CPU):

```text
                          2.1.302      2.1.337
--version wall (fast path)  83/105       88/92
--version peak RSS            51           52
to prompt (tui)          5195/6252    9427/10387
  CPU to prompt          2130/2250    3350/3490
prompt round trip        1152/2336    4013/4303
  CPU                     670/730     1050/1210
session CPU total        4873/5303    6756/6916
session peak RSS          464/477      480/488
```

`agents/claude-node/launch.cjs` now rewrites the 2.1.337 form of the
`CLAUDE_CODE_EXECPATH` export (`function X(){let e={};return e[K]=process.execPath,e}`
plus the snapshot branch that bakes `process.execPath` into the shell
function), so Bash-tool `grep`/`find` fall through to the real commands
again (it used to print `ugrep: bad option: -G`).
The 2.1.337 Bash tool's `AsyncDisposableStack` is native in node 24 (the
Kindle's Alpine node is v24.18.1), so the polyfill iOS and bare metal need
does not apply here.

On the PW5 (2026-12-09, installed with `install-claude-code-usbnet.sh install`,
online through `hosts/kindle/usbnet-proxy.sh`):

- `claude --version` prints 2.1.337.
- Memory: Berrry's runner (~120 MB) plus a 2.1.337 `-p` session does not fit.
  With both running, free memory fell to 9 MB and the kernel OOM-killed
  `berrry-js-runner`; with Berrry stopped, the session alone left 13 MB free.
  The earlier "~488 MB session RSS" Mac number was the warning. Use Claude
  with Berrry closed, or stay on 2.1.302 on the Kindle.
- Auth: with an expired access token, 2.1.337 `-p` says "Not logged in"
  (`[Bootstrap] Skipped: no usable OAuth`) and never tries the refresh token.
  The same file with `expiresAt` moved forward works: the access token is
  refused (revoked), the refresh runs and the prompt is answered. So the
  credentials can be read and refreshing works; only the expired-at-startup
  path skips it. An interactive `claude` + `/login` gets a fresh token.


## claude-qjs on the Kindle (2026-12-09)

Goal: Claude Code 2.1.337 on our QuickJS host (`engine/claude_host`,
docs/baremetal-claude.md) instead of node 24, so it fits next to Berrry's
runner. Same bundle, compiled on the Mac to bytecode with everything that
cut memory there: hot/cold split, `--strip 2`, ROM atoms, run in place
from a mapped file (`CLAUDE_QBC_MMAP=1`).

```sh
sh hosts/kindle/claude-qjs-kindle.sh build    # armv7 binary + .qbc + host JS -> build/claude-qjs-kindle/
sh hosts/kindle/claude-qjs-kindle.sh qemu     # armv7 smoke test, no Kindle needed
sh hosts/kindle/claude-qjs-kindle.sh push     # -> /opt/claude-qjs in the Alpine chroot (+ /usr/local/bin/claude-qjs)
sh hosts/kindle/claude-qjs-kindle.sh push-node302   # optional: 2.1.302 on node, for the comparison
sh hosts/kindle/claude-qjs-kindle.sh bench    # qjs vs node337 (vs node302), Berrry stopped and running
```

What it is:

```text
binary     build/claude-qjs-kindle/claude-qjs, 1.2 MB, static ELF 32-bit ARM,
           musl, hard float, -mcpu=cortex_a53 (the runner's flags), Zig 0.17
           (hosts/kindle/build-claude-qjs.sh); QuickJS 2026-06-04 + our patches
crypto     Zig std via engine/claude_host/posix_std.zig (-DCLAUDE_POSIX_STD):
           sha1/256/384/512, md5, hmac, AES-ECB, PBKDF2, zlib/gzip/raw deflate;
           the Mac build keeps CommonCrypto + libz. getrandom() for entropy.
bytecode   cli.qbc 52.5 MB (hot, ROM atoms, mapped) + cli.cold.qbc 18.7 MB
           (loaded on the first cold init) + cli.bunfs.json 7.1 MB, strip 2;
           compiled on the Mac (64-bit), loaded as-is on armv7
host JS    12 MB (tools/baremetal/claude/stage-host.sh; just-bash's jb.cjs.qbc
           compiled with the device path)
install    /opt/claude-qjs in the chroot, next to /opt/claude-node; the node
           install, /usr/local/bin/claude and /root/.claude are not touched
```

Why the chroot and not `/mnt/us/claude-qjs`: `/mnt/us` is noexec FUSE (the
binary cannot run from it, Berrry's own runner is copied to `/var/tmp`
first), and a `.qbc` mapped through fsp would page through the FUSE daemon.
The chroot image is ext4 on a loop device, so the mapped bytecode is clean
page cache the kernel can drop and read back. `/var/tmp` would not do
either: it is RAM.

**64-bit bytecode on 32-bit: works.** The `.qbc` files written by the Mac
`claude-qjs` (arm64) load on armv7 with the ROM atom table (430k atoms,
`JS_LoadRomAtoms` checks each index and the table hash) and run in place
from the map; the cold file and just-bash's `jb.cjs.qbc` load too. Measured
in qemu, below.

### armv7 in qemu (no Kindle)

`claude-qjs-kindle.sh qemu`: Alpine 3.24's armv7 netboot kernel (6.18) and
initramfs with the build appended, `qemu-system-arm -M virt -cpu max -smp 2
-m 512` (TCG on the M1; `-cpu max` is ARMv8 AArch32 like the PW5's
Cortex-A53, the `cortex_a53` build dies with SIGILL on `-cpu cortex-a15`),
mock API on the Mac through slirp. Non-interactive runs (no pty in that VM),
3 runs, median; `hosts/kindle/claude-measure` gives wall, CPU and peak RSS
(VmHWM). The files sit in the initramfs, so the 52 MB map is shmem there
and counts in peak RSS; anon is what to compare with the Kindle.

```text
claude-qjs 2.1.337, armv7 TCG       --version   -p BENCHPING   -p BENCHBASH   mcp list
ok                                  3/3         3/3            3/3            1/1
wall = CPU (ms, emulated)           5,801       12,842         17,770         11,144
peak RSS incl. 52 MB map (MiB)      133.4       154.3          181.4          182.4
JS heap at top level (MiB)          78.2        78.2           78.2           78.2
JS heap / anon at exit (MiB)        78.2/81.8   95.8/101.4     101.9/108.7    119.9/130.0
```

- The Bash turn runs `ls | wc -l` in just-bash and answers `7` (the seven
  files of the bench project).
- `mcp list` is not in the hot trace: it loads `cli.cold.qbc` (+18 MiB heap)
  and prints "No MCP servers configured".
- 32-bit halves the pointers: the heap at top level is 78.2 MiB on armv7
  against 103.4 MiB for the same files on the Mac (arm64).
- Emulated time says nothing about the Kindle's speed.

### Mac driver test (same files, Mac binary)

`kindle-bench.py --local` runs the bench driver, the device script and
claude-measure on the Mac against a fake root: it checks the flow (pty,
prompt detection, turns, Ctrl-C, pid file, memstats); one run each, M1,
`/proc` is absent, so no per-phase CPU there.

```text
                         claude-qjs (split, strip 2, ROM, mmap)   node 24 + 2.1.337
--version wall / CPU     444 / 430 ms                              1,622 / 894 ms
-p ping wall / CPU       852 / 796 ms                              2,534 / 2,591 ms
TUI: first output        612 ms                                    1,010 ms
TUI: to the prompt       730 ms                                    1,571 ms
ping round trip          176 ms                                    424 ms
Bash turn                208 ms                                    271 ms
session peak RSS         225 MiB (JS heap 139 MiB at the prompt,   573 MiB
                         142-144 after the Bash turn; 51 MiB
                         of the RSS is the mapped file)
session CPU              1,881 ms                                  3,932 ms
```

### On the PW5

Measured 2026-12-09 at 16:53-17:20 on the PW5: kernel 4.9.77-lab126,
28 days up, node v24.18.1 in the chroot. Both `push` and `push-node302`
went through, about 35 s each over USBNet (75 MB of bytecode plus 12 MB of
host JS), and both ran `--version` in the chroot. The planned `bench --runs 3`
got through one stopped run of qjs and node 2.1.337, plus node 2.1.302's
`--version` and `-p`. Then, during node 2.1.302's first interactive ping
turn, the Kindle dropped off USBNet: the mock had already answered the
request, the ssh pty closed, and afterwards `en12` showed `inactive` with
the RNDIS gadget still enumerated. It answered no ping or ssh for the next
30+ min. Swap was already full before that turn (SwapFree 1.1 MB of 128 MB,
MemAvailable 223 MB with Berrry stopped). So a hang or thrash on the
device is as likely as the device going to sleep. The driver could not
start Berrry again (rc=255): **Berrry is stopped on the Kindle** until
someone wakes it and runs `control-berrry-os-usbnet.sh start`. I recorded
no OOM kill (dmesg had none before or during the run; after the drop it
could not be read).

Single runs (wall ms; memory in MiB from /proc; MemAvailable is system-wide):

| | qjs, Berrry stopped | node 2.1.337, stopped | node 2.1.302, stopped | qjs, Berrry running |
|---|---|---|---|---|
| `--version` | 11,345 | 2,906 (fast path, no bundle) | 1,689 | 10,551 |
| `-p` BENCHPING | 16,260, peak 151 | 84,276, peak 169 | 47,719, peak 145 | 21,193, peak 113 |
| first output / prompt | 9,860 / 11,356 | 44,400 / 66,669 | Kindle dropped | 14,799 / 17,400 |
| ping turn (CPU) | 3,833 (4,930) | 27,404 (33,230) | Kindle dropped | 6,398 (5,990) |
| Bash turn, `ls \| wc -l` | 4,957 | 17,042 | - | 10,245 |
| at the prompt: VmRSS / RssAnon / RssFile | 157 / 106 / 51 | 155 / 134 / 22 | - | 114 / 107 / 7 |
| after Bash: VmRSS / RssAnon (JS heap) | 163 / 112 (106) | 189 / 171 | - | 117 / 112 (106) |
| session peak RSS (VmHWM) | 163 | 206 | - | 119 |
| session CPU | 31.3 s | 131.5 s | - | 38.0 s |
| MemAvailable at prompt / after Bash | 117 / 111 | 87 / 51 | - | 27 / 22 |
| OOM kills | 0 | 0 | none in dmesg; device lost | 0 |

The qjs "Berrry running" column comes from a one-run smoke test just
before the full bench (`--configs qjs --berrry running`). Its driver
restarted Berrry once because of a `ps` name bug, since fixed (`ps` cuts
the name to `berrry-js-runne`). Berrry was running for all three phases.

What the numbers say:
- To the prompt claude-qjs is 5.9x faster than node 2.1.337 (11.4 s vs 66.7 s),
  and its turns are 4-7x faster.
- Session CPU is 4.2x lower (31 s vs 132 s).
- Anonymous memory is the number that matters on a 474 MB device with no
  free swap. After the Bash turn qjs holds 112 MiB of RssAnon and node 171.
- qjs's RssFile (51 MiB) is the mmap'ed bytecode. The kernel can drop and
  re-read those pages, and it does under pressure: with Berrry running
  they fell to 7 MiB and VmRSS to 117, at the cost of a slower run
  (prompt in 17.4 s).
- Node 2.1.337's RssAnon grew 37 MiB over two turns. qjs's grew 6.
- `--version` is the one place node wins: launch.cjs answers it without
  loading the bundle. qjs evaluates the hot top level (78 MiB heap) before
  printing.
- With Berrry running, qjs left 22-27 MB available and nothing was killed.
  The node rows with Berrry running were not reached. On 2026-12-08, with
  Berrry running, node 2.1.337 got the runner OOM-killed.

The commands below repeat the run. The driver now survives a dropped pty.
Wake the Kindle first; `free` should show swap not exhausted. A reboot
clears it.

```sh
sh hosts/kindle/claude-qjs-kindle.sh push
sh hosts/kindle/claude-qjs-kindle.sh push-node302     # optional
sh hosts/kindle/claude-qjs-kindle.sh bench --runs 3   # ~1 h; Berrry is started again at the end
```

`bench` (tools/claude-bench/kindle-bench.py) runs the mock on the Mac at
192.168.15.201:18793 and, per config and run: `--version`, `-p BENCHPING`,
and an interactive session under `ssh -tt` (first output, time to the
prompt, BENCHPING round trip, BENCHBASH Bash turn), each one under
`claude-measure` inside the chroot with a fresh HOME in `/tmp/ckb`. At the
prompt and after each turn it reads `/proc/<pid>/status` (VmRSS, RssAnon,
RssFile, VmHWM, VmSwap: the PW5 has zram), CPU from `/proc/<pid>/stat`,
MemAvailable, and for claude-qjs a `CLAUDE_QJS_MEMSTATS` snapshot
(SIGUSR1). Node 2.1.337 and 2.1.302 get the same measures. All of it twice:
Berrry stopped (`control-berrry-os-usbnet.sh stop`) and running; an OOM
kill shows as a new dmesg line and is recorded, a killed runner is started
again, and Berrry is started at the end whatever happened. Results:
`build/claude-qjs-kindle/bench-<date>/{results.json,summary.txt,logs/}`.

### What works, what does not

- Works on armv7 (qemu): `--version`, `-p` turns against the mock, the Bash
  tool on real processes (below; just-bash with `CLAUDE_QJS_NO_SPAWN=1`),
  cold chunks on demand (`mcp list`). On the Mac, same
  files: the TUI, round trip and Bash turn above, and (docs/baremetal-claude.md,
  "Hot/cold split") Read/Edit, ten slash commands, `--resume`.
- Real processes (2026-12-09): `child_process` spawn/exec/execFile and
  spawnSync/execSync run programs with posix_spawn
  (`engine/claude_host/proc_posix.c`; pipes in the host's poll loop, exit
  code + signal, kill, `process.kill(-pgid)`, cwd/env, detached = setsid,
  timeout/killSignal/maxBuffer, extra stdio fds as socketpairs). No pty:
  the Bash tool spawns `bash -c` with stdio `[pipe, file, file]`. The
  Bash tool needs bash or zsh on PATH (Claude Code refuses `sh`); check
  the Kindle chroot has it (`apk add bash`). `CLAUDE_QJS_NO_SPAWN=1`
  brings back just-bash; bare metal keeps it (no proc hooks there). Hooks, stdio MCP servers and `!` escapes
  go through the same spawn, not tested yet; the Grep tool also wants
  `Bun.ant.withThreadWorkingDirectory`, which the shim does not have.
  Unit test: `claude-qjs --host-dir DIR --node
  tools/claude-bench/child-process-test.js` (21 cases; Mac 0.5 s, armv7
  qemu 5.3 s). Measured (mock API, `-p` turns, Bash tool time = mock's tool_use sent ->
  tool_result received):

  ```text
  Mac M1, real /bin/bash      git status 147-233 ms, echo hi | wc -c 133-161,
                              seq 1 220000 (1.4 MB, persisted) 618-622,
                              exit 3 -> "Exit code 3" 140-157, timeout 2s ->
                              "Exit code 143 ... timed out", sleep killed;
                              TUI: prompt 1,460, Bash turns 322-463 ms
  Mac, BENCHBASH -p wall      procs 1,532-1,592 ms, just-bash 2,116-2,199;
                              JS heap at exit 209.9 vs 229.5 MiB
  armv7 qemu (TCG), Alpine    ls | wc -l, busybox, git status, exit 3, 1.4 MB,
  bash 5.3 + git 2.54         3 s timeout all correct; Bash tool 2.6-6.8 s
                              emulated; BENCHBASH heap/peak RSS at exit
                              123.1 / 195.8 MiB vs 129.5 / 213.3 just-bash
  ```

  The PW5 run (Bash turn vs just-bash's 4,957 ms Berrry stopped / 10,245
  running) is still to do: the Kindle was off USBNet for this change.
- No TLS: the POSIX backend speaks plain http only (`net_connect` refuses
  `https`; TLS is the bare-metal stack's). So claude-qjs on the Kindle talks
  to the mock, not to api.anthropic.com; a real session needs TLS in the
  POSIX platform (or an http-to-https forwarder on the Mac). Plain `claude`
  (node) stays the way to log in and work.
- With `CLAUDE_QJS_NO_SPAWN=1` (just-bash): one process, one cwd, `node`
  inside the Bash tool shares Claude's heap.

Risks:

- The PW5 kernel is 4.9 (qemu ran 6.18): `getrandom` needs 3.17+, fine;
  anything else kernel-specific shows only on the device.
- A session that reaches a cold chunk loads the whole 18.7 MB cold file
  (+18 MiB heap in qemu): `claude mcp list` does.
- The hot list is per release and per path through the app; a flow the
  trace missed still works, just with the cold load.
- Rewriting a mapped `.qbc` under a running claude-qjs is SIGBUS: `push`
  unpacks into `/opt/claude-qjs.new` and renames it over.
- The chroot image needs ~90 MB more (`push` prints `df` first).
