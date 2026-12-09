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

