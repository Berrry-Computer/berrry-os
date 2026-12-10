# Running Claude Code On-Device

Release check (2026-10-16): the official `claude-code-releases/latest` endpoint
reports **2.1.302**. The ignored local `agents/claude-node/bundle/` has been
refreshed from that release; `node -r ./agents/claude-node/bun-shim.js
./agents/claude-node/launch.cjs --version` reports 2.1.302, and `--help` succeeds.
This is a host launch check, not device or model-call validation. No Android
device was connected for deployment.


Claude Code ships native binaries only for `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `linux-x64-musl`, `linux-arm64-musl`, `win32-x64`, `win32-arm64`. Node on Android (bionic libc) reports `process.platform === 'android'` and the npm postinstall refuses; the npm tarball no longer ships `cli.js` anyway (just an `install.cjs` that downloads the native binary).

The current approach is **node + JS bun-shim**: unpack the JS bundle (`cli.js`) out of the official `linux-arm64` ELF, run it under the device's bionic **Node** (`$PREFIX/bin/node`), and load a small pure-JS polyfill for the `Bun.*` API surface `cli.js` touches. This is what `claude` resolves to on-device.

Why this and not the raw ELF under glibc (the older path, kept below): bionic Node gets Android's per-UID `SO_MARK`/fwmark socket tagging for free, so **network works**. The glibc-loader path runs the binary but every `connect()` is dropped by the kernel's ip rules. See `tools/bun-shim-experiment/README.md` for the full reasoning (the binary issues raw `svc #0` syscalls, so an `LD_PRELOAD` fwmark shim can't intercept them).

> **The proot/Debian fallback was removed in June 2026.** The Debian rootfs, `proot`, and `proot-distro` were deleted from devices (~2.6 GB freed) and the path is no longer supported. The "proot fallback" section below is kept as historical reference only — do not reinstall. Tooling gaps are fixed by adding packages to the vibe-packages bootstrap build instead.

## node + JS bun-shim (current)

The pieces live in `agents/claude-node/`:

| File | Role |
|---|---|
| `bundle/` | 2.1.28x+: ESM, code-split bundle (~2400 modules, 43 MB) extracted from Bun's standalone module table. Gitignored. |
| `cli.js` | <= 2.1.2xx: single CJS bundle (the `// @bun @bytecode @bun-cjs` wrapper). Used only when `bundle/` is absent. Gitignored. |
| `launch.cjs` | Node entrypoint. ESM: on first run rewrites `/$bunfs/root/` imports to the real dir and `import.meta.require` to a node require (text loader for `.md`/`.txt`, a proxy for require-inside-import-cycle), stamps `bundle/.rooted`, then `import()`s `cli.mjs`. CJS: strips the wrapper and `new Function()`s the body. Both: stub the `.node` addons and blank `CLAUDE_CODE_EXECPATH` (see below). |
| `bun-shim.js` | Pure-JS `Bun.*` polyfill (+ an Android `/storage` lstat patch for Node ≥25's module resolution). Loaded with `node -r`. |
| `bun-ant.js` | `Bun.ant.*` (Anthropic's bun-internal natives): a JS `CellSegmenter`, which the 2.1.28x ink renderer refuses to start without, plus `sliceAnsi` and a YAML subset for skill/agent frontmatter. |

### How `claude()` is wired

The shell policy is tracked in the repo, so a `git pull` changes it with no
native build:

- `agents/claude-node/claude` is the wrapper: `claude-musl` when opted in
  (`docs/claude-musl-on-device.md`), else `node -r bun-shim.js launch.cjs`. It
  passes `--messaging-socket-path $PREFIX/tmp/claude-rt/cc-<pid>-<n>.sock`
  when there is no subcommand (Claude refuses its default socket dir because
  `/data/data` is owned by system, and `CLAUDE_CODE_TMPDIR`/`XDG_RUNTIME_DIR`
  do not move it) and removes the socket on exit. It also moves an unpacked
  bundle left in `vibe/claude-node` by the December layout move, once.
- `agents/shell/bashrc.sh` is the shell setup (env, prompt, `claude()`, the
  codex proxy warm-start, `GIT_SSH_COMMAND`).

Native (`pty_android.c`, on every shell start) keeps only the bootstrap:
`$PREFIX/bin/claude` and `$PREFIX/bin/codex` as stubs that exec the tracked
wrappers (the claude stub runs the plain node re-host if the wrapper is
missing), the open-url launchers, `BERRRY_AGENTS` (the agents dir it
resolves), a `~/.profile`/`~/.bashrc` when missing, and one line marked
`# berrry-rc` appended to an existing `~/.bashrc` that sources
`$BERRRY_AGENTS/shell/bashrc.sh`. Appended after the old content, so its
`claude()` replaces a stale one.

### Updating to a new version

1. Download the latest `linux-arm64` ELF (URL pattern from `https://claude.ai/install.sh`; verify the sha256 against the per-version `manifest.json`):

   ```bash
   BASE=https://downloads.claude.ai/claude-code-releases
   VER=$(curl -fsSL "$BASE/latest")
   curl -fsSL "$BASE/$VER/linux-arm64/claude" -o "$TMPDIR/claude-$VER"
   curl -fsSL "$BASE/$VER/manifest.json" | jq -r '.platforms["linux-arm64"].checksum'
   sha256sum "$TMPDIR/claude-$VER"
   ```

2. Unpack straight into `agents/claude-node/` (the default output). The script reads Bun's standalone module table and writes `bundle/`; for an old single-file build it falls back to finding `cli.js` by byte-pattern:

   ```bash
   node scripts/unpack-claude.js "$TMPDIR/claude-$VER"
   ```

   The bundle keeps its `/$bunfs/root/` paths, so it can be unpacked on a Mac and `adb push`ed; `launch.cjs` roots it on the first run (a few seconds on `/sdcard`). It needs node >= 22.

   **2.1.337 is the last release with JS in it.** From 2.1.339 (Bun 1.4.6, all four Linux builds) Claude Code is built with Bun's ahead-of-time compiler (`bun compile` = `bun build --compile --aot`): the program is machine code in the `.bun` section (plus a `.bun_aot` section), `Offsets.flags` has `HAS_COMPILED_PROGRAM` (`1 << 14`, `0x417f` against `0x3fff` before), and the 155 module records keep only names and the `.zst` text assets: `contents` and `bytecode` are 0 bytes. No source and no bytecode are left, so there is nothing to unpack; `unpack-claude.js` says so and exits 2. Pin `CLAUDE_CODE_VERSION=2.1.337` (or older). For 2.1.339 and later, run the official `linux-arm64-musl` binary itself instead: `docs/claude-musl-on-device.md` (`scripts/install-claude-musl.sh`, `claude-musl`). To check a release without downloading it all: `curl -r -300000 .../<ver>/linux-arm64/claude` and read the u32 at 4 bytes before the `\n---- Bun! ----\n` trailer.

3. Add `Bun.*` polyfills to `bun-shim.js` / `bun-ant.js` only if a new release trips on one. To list what a bundle calls: `rg -oh 'Bun\.[a-zA-Z_.]+' agents/claude-node/bundle | sort | uniq -c`. Known unimplemented and so far unreached: `Bun.serve`, `Bun.connect`, `Bun.file`, `Bun.SQL`, `Bun.WebView`, `Bun.Image`.

`CLAUDE_CODE_EXECPATH`: the Bash tool's shell snapshot defines `grep`/`find` functions that re-exec `$CLAUDE_CODE_EXECPATH` as the embedded ugrep/bfs. Under node that path is `node`, so every bare `grep`/`find` failed. `launch.cjs` patches the bundle to export `$VIBE_CC_EXECPATH` (unset = empty) instead, and the functions fall back to the real `grep`/`find`. 2.1.337 sets it through a helper (`function X(){let e={};return e[K]=process.execPath,e}`, `K="CLAUDE_CODE_EXECPATH"`); `launch.cjs` matches that too (`EXECPATH_FN_RE`, shared with `tools/ios/flatten-claude-bundle.mjs`): checked on MP01 2026-12-09, a Bash-tool `grep -r`/`find` under node 2.1.337 runs the real grep/find with `CLAUDE_CODE_EXECPATH` empty. Since December 2026 the phone's default `claude` is the musl binary (`docs/claude-musl-on-device.md`); this node path is the fallback (`CLAUDE_NODE=1`).

### Verifying a new version actually runs

`--version` short-circuits before most of the runtime, so it proves almost nothing. Smoke-test the full Bun-API + network path:

```sh
claude mcp list                 # makes live network calls to MCP servers
claude -p "reply with: PONG"    # real API inference round-trip
```

If both return real output, the bundle + shim + bionic-node networking are all healthy on that version. (A harmless `Cannot open directory .../etc/tls/certs` warning prints either way; it falls back fine.)

### Pitfalls (mostly historical, now solved)

1. **Extraction loses the `Bun` global** — `cli.js` uses `Bun.serve`, `Bun.file`, etc. Solved by `bun-shim.js` (load via `node -r`).
2. **Bun parser bug on aarch64** — running the bundle through bundled bun 1.3.10 trips a parser bug; `eval()`/`new Function()` under bun fail. Sidestepped by running under Node, with `launch.cjs` building the body via `new Function()` (Node handles 16MB fine; bun's CJS loader is picky about the wrapper shape).
3. **fuse no-exec-mmap** — only matters for the raw-ELF path: `/sdcard/...` refuses `mmap PROT_EXEC`, so the ELF had to live on `/data/data`. The node path runs plain JS, so the unpacked bundle can sit anywhere.
4. **DNS (glibc path only)** — glibc reads `/etc/resolv.conf`, absent on Android. Not an issue under bionic Node.

### Older alternative: raw ELF under glibc loader

The `linux-arm64` ELF also runs directly under our bundled glibc 2.36 linker + `bun-shim.so` path translator (the old `run-claude-new.sh` launcher, removed in December 2026, is in git history; it needs `bun-runtime-vibe.tar.xz` installed via the terminal's "Install bun" button). Process launches, TUI renders, `--version`/`--help` work — but **network calls fail** (the `SO_MARK` issue above), so this path is only useful for offline checks. Prefer the node path.

---

## proot fallback (heavier, original workaround)

## What's already in place

`vibe-packages/` is a plain checkout of [termux/termux-packages](https://github.com/termux/termux-packages) (stock `master`) with a **single one-line local edit** in `scripts/properties.sh`:

```diff
-TERMUX_APP__PACKAGE_NAME="com.termux"
+TERMUX_APP__PACKAGE_NAME="com.vibe.os"
```

That is the *entire* customization — there is no separate Strawberry-Computer fork repo. To recreate the checkout from scratch:

```bash
git clone https://github.com/termux/termux-packages.git vibe-packages
cd vibe-packages
sed -i 's/^TERMUX_APP__PACKAGE_NAME="com.termux"/TERMUX_APP__PACKAGE_NAME="com.vibe.os"/' scripts/properties.sh
```

`vibe-packages/` is gitignored by berrry-os (it's a large upstream tree, not vendored). The same checkout lives on the build server (`$BUILD_HOST:~/vibe-packages/`, any x86_64 Linux machine with Docker) and is the only place where `./scripts/run-docker.sh ./build-package.sh -a aarch64 <pkg>` will produce debs that extract to `/data/data/com.vibe.os/files/usr/`.

The on-device userland under `/data/data/com.vibe.os/files/usr/` is a Termux bootstrap relocated to the `com.vibe.os` prefix. It doesn't ship `proot` by default — the steps below add it plus a Debian rootfs.

## One-time setup

### 1. Build packages on the build server

SSH to the build server and trigger Docker builds in the `build` tmux session:

```bash
ssh $BUILD_HOST
tmux attach -t build
cd ~/vibe-packages
./scripts/run-docker.sh ./build-package.sh -a aarch64 proot
./scripts/run-docker.sh ./build-package.sh -a aarch64 file
./scripts/run-docker.sh ./build-package.sh -a aarch64 unzip
```

Outputs land in `~/vibe-packages/output/`. `proot-distro` and `termux-tools` cannot be built end-to-end (the Android SDK in the Docker image fails on platform-33 license install when reaching the `termux-am` Java/Gradle dep), so install `proot-distro` from upstream tarball directly — see step 3.

`libtalloc` is a runtime dep of proot and is already in `~/vibe-packages/output/`.

### 2. Pull debs and extract

From a dev machine:

```bash
mkdir -p build/proot-extras && cd build/proot-extras
scp $BUILD_HOST:vibe-packages/output/proot_*_aarch64.deb .
scp $BUILD_HOST:vibe-packages/output/libtalloc_*_aarch64.deb .
scp $BUILD_HOST:vibe-packages/output/file_*_aarch64.deb .
scp $BUILD_HOST:vibe-packages/output/unzip_*_aarch64.deb .
for d in *.deb; do tar xf "$d" -C "${d%.deb}-extract"; (cd "${d%.deb}-extract" && tar xf data.tar.xz); done
```

Each deb expands a tree under `data/data/com.vibe.os/files/usr/...` matching the on-device prefix.

### 3. Get proot-distro source

```bash
curl -sL https://github.com/termux/proot-distro/archive/refs/tags/v4.38.0.tar.gz | tar xz
```

Its `install.sh` is just `sed`-replace into `$TERMUX_PREFIX/bin/proot-distro`; no compilation.

### 4. Push everything to device

```bash
adb shell mkdir -p /sdcard/berry-os/proot-install/{bin,lib,libexec/proot,share/misc,proot-distro}
adb push proot_*-extract/data/data/com.vibe.os/files/usr/bin/proot           /sdcard/berry-os/proot-install/bin/
adb push proot_*-extract/data/data/com.vibe.os/files/usr/bin/termux-chroot   /sdcard/berry-os/proot-install/bin/
adb push proot_*-extract/data/data/com.vibe.os/files/usr/libexec/proot/loader   /sdcard/berry-os/proot-install/libexec/proot/
adb push proot_*-extract/data/data/com.vibe.os/files/usr/libexec/proot/loader32 /sdcard/berry-os/proot-install/libexec/proot/
adb push libtalloc_*-extract/data/data/com.vibe.os/files/usr/lib/libtalloc.so.2.4.3 /sdcard/berry-os/proot-install/lib/
adb push file_*-extract/data/data/com.vibe.os/files/usr/bin/file              /sdcard/berry-os/proot-install/bin/
adb push file_*-extract/data/data/com.vibe.os/files/usr/lib/libmagic.so       /sdcard/berry-os/proot-install/lib/
adb push file_*-extract/data/data/com.vibe.os/files/usr/share/misc/magic.mgc  /sdcard/berry-os/proot-install/share/misc/
adb push unzip_*-extract/data/data/com.vibe.os/files/usr/bin/unzip            /sdcard/berry-os/proot-install/bin/
adb push proot-distro-4.38.0                                                  /sdcard/berry-os/proot-install/proot-distro/
```

`/sdcard/berry-os/` is the same path the term widget uses as `cwd`, so files placed there are reachable from inside Term.

### 5. Install on device

The on-device install scripts live in `build/proot-extras/install-*.sh` (see this repo). They `cp` from `/sdcard/berry-os/proot-install/` into `/data/data/com.vibe.os/files/usr/`.

In Term:

```bash
sh /sdcard/berry-os/install-proot.sh    # copies proot binary + loaders, runs proot-distro install.sh with TERMUX_APP_PACKAGE=com.vibe.os
sh /sdcard/berry-os/install-libs.sh     # libtalloc.so.2 + symlinks
sh /sdcard/berry-os/install-file.sh     # file + libmagic + magic.mgc
sh /sdcard/berry-os/install-unzip.sh    # unzip/funzip/zipgrep
```

### 6. Replace `debian.sh` plugin to skip locale dpkg-reconfigure

The upstream `debian.sh` runs `dpkg-reconfigure locales` via `run_proot_cmd` after extracting the rootfs. Inside the proot environment on this device that step exits non-zero; `proot-distro` then traps EXIT and `rm -rf`'s the freshly extracted rootfs.

Override:

```bash
cat > /sdcard/berry-os/debian-fixed.sh << 'EOF'
DISTRO_NAME="Debian (trixie)"
DISTRO_COMMENT="Stable release."
TARBALL_URL['aarch64']="https://easycli.sh/proot-distro/debian-trixie-aarch64-pd-v4.37.0.tar.xz"
TARBALL_SHA256['aarch64']="9bd3b19ff7cd300c7c7bf33124b726eb199f4bab9a3b1472f34749c6d12c9195"
distro_setup() { return 0; }
EOF
# in Term:
cp /sdcard/berry-os/debian-fixed.sh /data/data/com.vibe.os/files/usr/etc/proot-distro/debian.sh
```

### 7. Install Debian rootfs

```bash
proot-distro install debian
```

Downloads and extracts the trixie aarch64 rootfs (~33 MB compressed → ~150 MB extracted) into `$PREFIX/var/lib/proot-distro/installed-rootfs/debian/`.

### 8. Bootstrap Node + Claude Code inside Debian

The first apt install can be killed when the Vibe app is force-stopped (which kills all its child processes including the proot session). Workaround: write an auto-setup script into the rootfs's `.bashrc` so any `proot-distro login` resumes the install until done.

`build/proot-extras/init-debian-bashrc.sh` writes `/root/auto-setup.sh` and patches `/root/.bashrc` to source it once. Run from Term:

```bash
sh /sdcard/berry-os/init-bashrc.sh
proot-distro login debian        # auto-setup runs: apt update, apt install nodejs npm curl, npm i -g @anthropic-ai/claude-code
```

After it finishes you'll see `=== claude installed ===` and the Claude Code version.

## Daily use

```bash
# in Term:
proot-distro login debian
claude                           # working dir defaults to /root inside debian
```

`/sdcard/berry-os/` is bind-mounted inside the Debian rootfs at the same path, so `cd /sdcard/berry-os && claude` operates on the live repo and triggers hot reload.

To use a non-root user inside Debian (cosmetic; the proot itself is already sandboxed to the app uid):

```bash
proot-distro login debian
adduser vg
apt install -y sudo && usermod -aG sudo vg
exit
proot-distro login debian --user vg
```

## What got installed

| Layer | Component | Source |
|---|---|---|
| Termux userland (host bionic) | `proot 5.1.107-70`, `libtalloc 2.4.3`, `file 5.47` + `libmagic`, `unzip 6.0`, `proot-distro 4.38.0` | `vibe-packages` build server + upstream tarball |
| Debian rootfs (proot'd glibc) | `nodejs 20.x`, `npm`, `curl`, `ca-certificates` | Debian trixie apt |
| Inside Debian | `@anthropic-ai/claude-code 2.1.x` | npm global |

## Known issues

- **proot-distro `install` traps EXIT and removes the rootfs on any non-zero return from `distro_setup()`**. The locale dpkg-reconfigure fails inside our proot setup, hence the `debian.sh` override above. If we ever want locales to work we'd need to fix the underlying `run_proot_cmd` failure (likely `seccomp`/`/proc` related).
- **The Vibe app being force-stopped kills the entire proot session including any background apt install**. The auto-setup-on-bashrc trick handles this for the first install; for any other long-running command, run it under `nohup`/`screen`/`tmux` inside Debian.
- **`adb shell input text` drops repeated characters and spaces**. Use `input text 'word1%sword2'` (URL-style space) or send each token with sleeps between calls.
- **`termux-am` and `proot-distro` packages can't be built end-to-end in the Docker image** — the bundled Android SDK fails on platform-33 license installation when reaching `termux-am`'s Gradle build. We sidestep this by installing `proot-distro` from its upstream tarball (which is pure shell and needs no compilation). If we ever need `termux-am` itself, the Docker image needs the SDK fixed.
