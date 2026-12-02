# bun-shim-experiment — run Claude Code under Node.js on Android

Run the official `claude` CLI (a Bun-compiled standalone ELF) natively on the
Minimal Phone by unpacking its embedded `cli.js`, executing it under bionic
**Node.js**, and providing a small JS shim for the `Bun.*` API surface
`cli.js` touches.

## Why not run `claude` directly?

The official Linux/arm64 binary is a Bun standalone executable. Two problems
on Android:

1. **Glibc.** Bun is glibc-linked; Android ships bionic. We previously
   solved this with a glibc loader + LD_PRELOAD path-translation shim
   (`bun-shim.so`).
2. **Network.** Android enforces per-UID routing via `SO_MARK` / fwmark.
   Bionic's `connect()` auto-tags every socket by talking to `fwmarkd`;
   glibc skips that step, so the kernel drops every SYN. We tried to fix
   this from the LD_PRELOAD shim (see `/tmp/shim-fwmark.patch`), but
   `readelf -s` on the binary shows **0 libc socket/connect imports** and
   **1964 inline `svc #0`** instructions — Zig issues raw syscalls directly.
   LD_PRELOAD fundamentally cannot intercept those.

Running the JS under bionic-linked Node sidesteps both: Node uses bionic
libc, so sockets get fwmark'd for free, and there's no glibc to ship.

## Pieces

| File                          | Role |
|-------------------------------|------|
| `version.txt`                 | Pinned upstream version (`2.1.141`). |
| `claude-elf`                  | Original linux-arm64 ELF (gitignored, ~224MB). |
| `claude-unpacked/cli.js`      | 14MB JS bundle extracted from the ELF (gitignored). |
| `claude-unpacked/launch.cjs`  | Node entrypoint: strips bun wrapper, stubs the missing `.node` addons, runs `cli.js`. |
| `bun-shim.js`                 | Pure-JS `Bun.*` polyfill. Loaded with `node -r ./bun-shim.js`. |
| `vendor/ws/`                  | Real `ws@8.18.2` (vendored, no npm install needed). |

## Re-extracting `cli.js` from a fresh ELF

```sh
# Download latest linux-arm64 claude into ./claude-elf, then:
node -e '
  const fs = require("fs");
  const src = fs.readFileSync("./claude-elf");
  // cli.js is sandwiched between the bun marker and the trailer; one stable
  // way: search for "// @bun @bytecode @bun-cjs" + matching closing })
  const start = src.indexOf("// @bun @bytecode @bun-cjs");
  // ...(see prior session notes for exact extraction loop)
'
```

In practice this directory already has the extracted artifacts; redo only
when bumping `version.txt`.

## Run locally (Mac / Linux)

```sh
node -r ./bun-shim.js claude-unpacked/launch.cjs --version
node -r ./bun-shim.js claude-unpacked/launch.cjs   # full TUI
```

## Run on the phone

The on-device layout (under `/sdcard/berry-os/vibe/`):

```
claude-node/
  bun-shim.js
  launch.cjs
  cli.js
  vendor/ws/
run-claude-tui.sh    -> exec $PREFIX/bin/node -r .../bun-shim.js .../launch.cjs
```

Push (from a dev machine):

```sh
adb push bun-shim.js                        /sdcard/berry-os/agents/claude-node/
adb push claude-unpacked/cli.js             /sdcard/berry-os/agents/claude-node/
adb push claude-unpacked/launch.cjs         /sdcard/berry-os/agents/claude-node/
adb push vendor/ws                          /sdcard/berry-os/agents/claude-node/vendor/
```

Then in the on-device terminal:

```sh
sh /sdcard/berry-os/vibe/run-claude-tui.sh
```

Network works because bionic Node tags sockets via fwmarkd automatically.

## What the shim covers

`bun-shim.js` polyfills the subset of `Bun.*` that `cli.js` actually invokes
during startup + interactive use:

- `Bun.version`, `Bun.stringWidth`, `Bun.stripANSI`, `Bun.wrapAnsi`
- `Bun.spawn`, `Bun.spawnSync`, `Bun.which`, `Bun.listen`
- `Bun.hash`, `Bun.Transpiler`, `Bun.YAML` (stub), `Bun.JSONL`,
  `Bun.semver`, `Bun.Terminal`, `Bun.stdin`, `Bun.gc`
- `Bun.embeddedFiles` — set to `[{name:'cli.js', size:0}]` so claude's
  `WH()` check thinks it's a native install (otherwise it nags about
  switching from npm).

Plus a virtual-module registry hooked into `Module._resolveFilename` /
`_load` so `require('ws')` and `require('undici')` resolve without an
`npm install`. `ws` is the real vendored package; `undici` is a thin
wrapper around `globalThis.fetch`.

## Verified on device

- Fresh launch from a clean `$HOME` (theme picker → login-method picker
  → OAuth URL display → manual paste of the callback code → credentials
  written to `$HOME/.claude/.credentials.json` → live Opus 4.7 / Claude Max
  session with tool use working).
- Default Claude subscription login uses
  `MANUAL_REDIRECT_URL=https://platform.claude.com/oauth/code/callback`,
  so no local-loopback HTTP server is needed. `Bun.listen` is only used
  by the egress-gateway / custom-OAuth paths.

## Known gaps / stretch goals

- `Bun.YAML` throws if claude ever reaches it (haven't seen it called yet).
- MCP over websockets — should work with real `ws` vendored; not yet
  exercised end-to-end.
- `Bun.listen` returns the requested port verbatim. claude's egress-gateway
  asks for `port: 0` (OS-assigned), so the returned port is wrong. Node's
  `server.listen(0)` makes the real port available only after the
  `listening` event fires async, and we have no clean way to surface it
  synchronously without `worker_threads` + `Atomics.wait`. Default Max
  login doesn't hit this; custom OAuth / egress-gateway does.
- Long-term, move `/sdcard/berry-os/agents/claude-node/` to
  `$PREFIX/opt/claude-node/` (off FUSE) and expose a `claude` bashrc
  function similar to the one in `scripts/build-bootstrap.sh`.

## The abandoned LD_PRELOAD path

`/tmp/shim-fwmark.patch` and `/tmp/apply-shim-patch.py` add socket /
connect interceptors + an SCM_RIGHTS fwmarkd client to
`bun-on-termux/src/shim.c`. The compiled `.so` (md5
`48ff0df375adefcbd24aa6c9dfd1c8f5`) is functionally correct but useless
against bun's raw-syscall sockets. Kept for reference; do not pursue.
