# Running Claude Code On-Device

Claude Code ships native binaries only for `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `linux-x64-musl`, `linux-arm64-musl`, `win32-x64`, `win32-arm64`. Node on Android (bionic libc) reports `process.platform === 'android'` and the postinstall refuses.

The supported approach is **no-proot**: run the official `linux-arm64` ELF binary directly under our bundled glibc 2.36 dynamic linker + bun-shim path translator. The same stack that runs our `bun` wrapper also runs `claude`.

> **The proot/Debian fallback was removed in June 2026.** The Debian rootfs, `proot`, and `proot-distro` were deleted from devices (~2.6 GB freed) and the path is no longer supported. The "proot fallback" section below is kept as historical reference only — do not reinstall. Tooling gaps are fixed by adding packages to the vibe-packages bootstrap build instead.

## No-proot setup

### Prerequisites

`bun-runtime-vibe.tar.xz` must already be installed (it provides `$PREFIX/glibc/lib/ld-linux-aarch64.so.1` and `$PREFIX/lib/bun-shim.so`). Use the terminal app's "Install bun" header button to install it from `/sdcard/berry-os/vibe/bun-runtime-vibe.tar.xz`.

### 1. Download the Linux/arm64 claude binary

Anthropic publishes ELF builds at `https://downloads.claude.ai/claude-code-releases/`. The URL pattern (from `https://claude.ai/install.sh`):

```bash
VERSION=$(curl -fsSL https://downloads.claude.ai/claude-code-releases/latest)
curl -fsSL "https://downloads.claude.ai/claude-code-releases/$VERSION/linux-arm64/claude" -o /tmp/claude
adb push /tmp/claude /sdcard/berry-os/vibe/claude-elf
```

### 2. Copy to a non-fuse filesystem and run

`/sdcard` is fuse-mounted and refuses `mmap PROT_EXEC` — the binary must live on `/data/data`. Run `scripts/setup-claude-elf.sh` on-device (push it once via `adb push` or include it in the bootstrap) to copy `claude-elf → $PREFIX/opt/claude` and smoke-test:

```sh
bash /sdcard/berry-os/vibe/setup-claude-elf.sh
# === Copied 232437384 bytes ===
# === Running claude --version ===
# 2.1.141 (Claude Code)
```

### 3. How `claude()` is wired

The `.bashrc` in our bootstrap (see `scripts/build-bootstrap.sh`) defines:

```sh
claude() {
  LD_PRELOAD="$PREFIX/lib/bun-shim.so" \
    "$PREFIX/glibc/lib/ld-linux-aarch64.so.1" \
    --library-path "$PREFIX/glibc/lib" \
    "$PREFIX/opt/claude" "$@"
}
```

The terminal app's `terminal.c` sets `HOME=/sdcard/berry-os` (not `$PREFIX/home`), so on-device the function lives in `/sdcard/berry-os/.bashrc` (sourced via `.profile` per terminal.c's `--rcfile` arg).

### Why this works

The Linux/arm64 `claude` is a Bun standalone executable — Bun's runtime is statically linked except for glibc. Our bun-shim was already built to host bun on Android; it also hosts claude. No code changes needed in `claude` itself, no extraction, no Bun-API polyfills.

### Status

- `claude --version`, `claude --help`, `claude` interactive UI all work — process launches, parses prompt, renders TUI.
- **Network calls fail (ConnectionRefused / FailedToOpenSocket).** Bionic-linked tools (curl, `$PREFIX/bin/node` fetch) on the same device reach `https://api.anthropic.com` fine, so it's not a permission issue. Bun/claude going through our bundled glibc do not. Root cause is Android's per-UID network routing: bionic libc sets `SO_MARK` (fwmark) on every socket so the kernel's ip rules permit traffic; glibc doesn't, so connect() gets dropped. Bun's raw `Bun.connect()` reproduces this independently of claude.

### Pitfalls we hit (and avoided)

1. **Mach-O extraction** — initial attempt extracted cli.js from the macOS Mach-O binary. The Linux ELF has different bytes; even with the right binary, extracting source loses the `Bun` global (claude uses Bun.serve, Bun.file, etc.).
2. **Bun parser bug** — running the 14MB extracted cli.js through our bundled bun 1.3.10 trips a parser bug on aarch64 (works on local 1.3.13). `new Function()` and `eval()` both fail.
3. **node fallback** — running cli.js under node makes `--version` work (short-circuits) but breaks on first `Bun.*` call.
4. **fuse no-exec-mmap** — `/sdcard/.../claude-elf` "failed to map segment from shared object". Move to `/data/data/.../opt/claude`.
5. **DNS** — glibc reads `/etc/resolv.conf`, which doesn't exist on Android. Workaround: write `$PREFIX/etc/resolv.conf` with public nameservers (8.8.8.8, 1.1.1.1). bun-shim translates `/etc/` to `$PREFIX/etc/`.

### Open: fixing SO_MARK

To actually use claude over the network without proot, the bun-shim needs to intercept `socket()` (or `connect()`) and apply the right fwmark. Options:

- Find the current netId via `/proc/net/route` or netlink and set `SO_MARK` via `setsockopt`.
- Wrap `socket()` to dlopen bionic's `libc.so` and forward — but that means mixing bionic and glibc malloc/fd-table state, which is fragile.
- Bridge through a bionic-linked helper daemon (Termux's `termux-x11` does this for X11 sockets — the pattern is "talk to a bionic-side companion over AF_UNIX").

Until then, network-dependent claude commands need the proot fallback below.

The right answer (for everything except network) is "don't extract, run the ELF directly under our existing glibc-runner."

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

`vibe-packages/` is gitignored by berrry-os (it's a large upstream tree, not vendored). The same checkout lives on the build server (`fast-near-9tb-1:~/vibe-packages/`) and is the only place where `./scripts/run-docker.sh ./build-package.sh -a aarch64 <pkg>` will produce debs that extract to `/data/data/com.vibe.os/files/usr/`.

The on-device userland under `/data/data/com.vibe.os/files/usr/` is a Termux bootstrap relocated to the `com.vibe.os` prefix. It doesn't ship `proot` by default — the steps below add it plus a Debian rootfs.

## One-time setup

### 1. Build packages on `fast-near-9tb-1`

SSH to the build server and trigger Docker builds in the `build` tmux session:

```bash
ssh fast-near-9tb-1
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
scp fast-near-9tb-1:vibe-packages/output/proot_*_aarch64.deb .
scp fast-near-9tb-1:vibe-packages/output/libtalloc_*_aarch64.deb .
scp fast-near-9tb-1:vibe-packages/output/file_*_aarch64.deb .
scp fast-near-9tb-1:vibe-packages/output/unzip_*_aarch64.deb .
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
