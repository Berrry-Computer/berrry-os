# Kindle Alpine, Node, And Codex Plan

This tracks the real Linux userland behind the Kindle Berrry Terminal. The
initial repo-local implementation is host-driven over USBNet:

```sh
tools/kindle/prepare-alpine-rootfs.sh
tools/kindle/install-alpine-usbnet.sh --dry-run
tools/kindle/install-alpine-usbnet.sh
```

The installer uses the already-downloaded Alpine v3.24 armv7 minirootfs from
`tools/kindle/artifacts`, creates an ext4 image on Kindle storage only if it is
missing, mounts it through loopback under `/var/tmp`, extracts Alpine, configures
repositories, installs the baseline packages, and unmounts cleanly.

## Device Facts

Captured over USBNet from the jailbroken PW5 on firmware 5.19.2:

```text
arch              armv7l
kernel            4.9.77-lab126
hardware          MT8110 Bellatrix
cpu               2 x ARMv7 rev 4, NEON/VFPv4, hard-float capable
mem               485604 kB total, about 193 MB available during probe
screen            1236x1648, 8-bit grayscale framebuffer
physical screen   105x140 mm, inferred about 300 DPI
usb storage       /mnt/us, fuse.fsp, rw,nosuid,nodev,noexec,noatime
free /mnt/us      about 6.2 GB during probe
/var and /tmp     64 MB tmpfs
```

Useful kernel/userland support present on the device:

```text
filesystems       ext2, ext3, ext4, squashfs, vfat, fuse
loop device       losetup -f reports /dev/loop1
tools             losetup, mount, mkfs.ext4, mke2fs, dd, tar, gzip,
                  wget, curl, chroot, busybox
```

Do not unpack a Unix rootfs directly into `/mnt/us`. That mount is host-visible
Kindle storage and is `noexec` FUSE, so it is the right place to store an image
file, not the right filesystem for Unix permissions, symlinks, executables, and
package manager state.

## Alpine Choice

Use Alpine `v3.24` armv7 minirootfs as the initial userland:

```text
release           Alpine 3.24.1, released 2026-06-13
rootfs class      Mini root filesystem
architecture      armv7
rootfs path       alpine/v3.24/releases/armv7/alpine-minirootfs-3.24.1-armv7.tar.gz
repositories      v3.24/main and v3.24/community only
```

Initial package plan:

```text
nodejs npm ripgrep bash zsh git openssh-client ca-certificates curl jq fd tmux bubblewrap
optional later    build-base rust cargo sqlite sqlite-libs python3
```

## Layout

```text
/mnt/us/extensions/berrry-os/
  alpine/
    alpine.img                ext4 image stored on noexec USB storage
  cache/
    alpine-minirootfs-3.24.1-armv7.tar.gz
  bin/
    berrry-alpine-shell       shell wrapper used by Berrry Terminal
  reports/
    alpine-install.log
  state/

/var/tmp/
  berrry-alpine-root/         loop-mounted ext4 rootfs
```

The Berrry Terminal prefers this shell if it exists:

```text
/mnt/us/extensions/berrry-os/bin/berrry-alpine-shell
```

Otherwise it falls back to Kindle `/bin/sh`.

## Bootstrap Design

Host-driven first install is safer than a fully on-device installer. The
implemented flow is:

```sh
tools/kindle/prepare-alpine-rootfs.sh
tools/kindle/install-alpine-usbnet.sh --dry-run
tools/kindle/install-alpine-usbnet.sh
```

On Kindle, the installer performs the equivalent of:

```sh
ROOT=/mnt/us/extensions/berrry-os
IMG=$ROOT/alpine/alpine.img
MNT=/var/tmp/berrry-alpine-root

dd if=/dev/zero of="$IMG" bs=1M count=1536
mkfs.ext4 -F "$IMG"
mkdir -p "$MNT"
LOOP="$(losetup -f)"
losetup "$LOOP" "$IMG"
mount -t ext4 "$LOOP" "$MNT"
tar -xzf "$ROOT/cache/alpine-minirootfs-3.24.1-armv7.tar.gz" -C "$MNT"
cat > "$MNT/etc/apk/repositories" <<'EOF'
https://dl-cdn.alpinelinux.org/alpine/v3.24/main
https://dl-cdn.alpinelinux.org/alpine/v3.24/community
EOF
mount -t proc proc "$MNT/proc"
mount -t sysfs sysfs "$MNT/sys"
mount --bind /dev "$MNT/dev"
mount --bind /dev/pts "$MNT/dev/pts"
chroot "$MNT" /bin/sh -lc 'apk update && apk add nodejs npm ripgrep bash zsh git openssh-client ca-certificates curl jq fd tmux bubblewrap'
```

The shell wrapper is idempotent and supports:

```sh
berrry-alpine-shell status
berrry-alpine-shell mount
berrry-alpine-shell unmount
berrry-alpine-shell grow 2048
berrry-alpine-shell shell
```

Implemented hardening:

```text
- Clean unmount order for workspace, devpts, dev, sys, proc, rootfs, then loop detach.
- Image creation is explicit and non-overwriting.
- Free-space check requires image size plus 512 MB.
- Install log is recorded under reports/alpine-install.log.
- Default image size is 1.5 GB and configurable with ALPINE_IMAGE_SIZE_MB.
- `--skip-apk`, `status`, `mount`, `unmount`, `shell`, and `--dry-run` paths exist.
- Mounting prefers `mount -o loop`; this Kindle's `losetup -f` reports
  `/dev/loop1` even though the usable node is `/dev/loop/1`.
- The runner accepts the wrapper when it is readable, not executable, because
  `access(X_OK)` can reject scripts stored on `/mnt/us` even when
  `/bin/sh wrapper` is valid.
- The image can be grown later while unmounted:
  `tools/kindle/install-alpine-usbnet.sh --image-size-mb 2048 grow` extends the
  image, runs `e2fsck -fy`, then `resize2fs`.
```

## Operational Caveats

`/mnt/us` is rw but noexec FUSE. The Alpine image and workspace are stored
there, but binaries cannot run directly from that filesystem. Berrry's Kindle
runner launches the wrapper through `/bin/sh` for this reason, and Alpine
executables run from the loop-mounted ext4 image.

`/var` and `/tmp` are tiny 64 MB tmpfs filesystems. Use `/var/tmp` only as a
mountpoint, not for package caches or toolchains.

The Kindle PW5 is ARMv7 with less than 512 MB RAM. Node.js, npm, ripgrep, git,
SSH, curl, jq, fd, and tmux are reasonable baseline tools. Codex native builds,
Rust toolchains, and other heavy compilation should be cross-built off-device
and copied into the image.

Package installation depends on Kindle-side network and DNS. The installer
copies `/etc/resolv.conf` into Alpine and falls back to public resolvers if the
file is empty, but USBNet alone does not provide internet unless the Kindle has
Wi-Fi or the host is routing/NATing traffic.

## Claude And Node Tooling

Claude Code on Android currently uses a Node + JS shim because Android/bionic
networking breaks raw GNU/Linux binaries. Kindle is normal Linux, so Alpine
Node should not need the Android `fwmark` proxy path. It still needs:

```text
- a writable HOME inside the ext4 image
- ca-certificates installed
- DNS copied or generated in /etc/resolv.conf
- enough memory; the PW5 has under 512 MB RAM, so agent TUIs may be slow
```

Start with simple checks:

```sh
node --version
npm --version
rg --version
curl -I https://api.openai.com/
```

Then port the existing Claude launcher into Alpine only if the current upstream
artifact still has a usable JS bundle or a Linux armv7 path. If not, prefer a
remote tmux/SSH workflow for Claude and keep Kindle as the terminal UI.

## Codex Native Feasibility

The Minimal Phone Codex installer is not usable as-is on Kindle: it installs
the npm vendor tree for `aarch64-unknown-linux-musl`, while this Kindle is
ARMv7 (`armv7l`). The bundled binary cannot execute on this CPU.

Current official OpenAI docs say the Codex CLI is open source in
`openai/codex`; the IDE extension and Codex cloud are not open source. The
current `openai/codex` repo has a Rust workspace under `codex-rs`, and the CLI
crate is `codex-cli` with a `codex` binary.

Native Kindle path:

```sh
tools/kindle/build-codex-armv7.sh fetch
tools/kindle/build-codex-armv7.sh build
```

Current host build status:

```text
source            upstream openai/codex at bb5054f
target            armv7-unknown-linux-musleabihf
output            tools/kindle/artifacts/codex-armv7/codex
binary            ELF 32-bit ARM EABI5, statically linked, stripped
exported size     about 220 MB
host build time   cached final export is seconds; clean build is large
kindle install    /usr/local/bin/codex inside Alpine
kindle smoke      version/help pass; doctor runs; auth missing
code mode host    not built; Berrry launcher disables Code Mode on Kindle
kindle model      defaults to gpt-5.5; override with BERRRY_CODEX_MODEL
```

The helper keeps upstream source, Cargo target directories, support libraries,
and the exported binary under ignored `tools/kindle/artifacts`. Do not commit
those generated files.

Install and smoke on the connected Kindle:

```sh
tools/kindle/install-codex-usbnet.sh install
tools/kindle/install-codex-usbnet.sh smoke
tools/kindle/install-codex-usbnet.sh doctor
tools/kindle/install-codex-usbnet.sh login-status
tools/kindle/install-codex-usbnet.sh login-device
```

Verified on-device:

```text
/usr/local/bin/codex         220.1 MB inside Alpine
codex --version              codex-cli 0.0.0
codex exec --help            ok
curl https://api.openai.com  HTTPS reachable from Alpine
codex doctor                 runs as linux-arm; auth is the only hard fail
Codex Terminal target        launches in Berrry Terminal and shows auth UI
```

Launch Codex inside the Berrry Terminal:

```sh
tools/kindle/install-berrry-os-usbnet.sh --install-only
tools/kindle/control-berrry-os-usbnet.sh restart codex
```

The `codex` target uses `BERRRY_TERMINAL_PROFILE=codex`, starts
`/mnt/us/extensions/berrry-os/bin/berrry-codex-shell`, mounts the Alpine image,
and execs `/usr/local/bin/codex` from `/workspace`.

Verified 2026-08-03:

```text
runner target       codex
terminal state      /mnt/us/extensions/berrry-os/state/terminal-codex.json
chroot command      /usr/local/bin/codex
screen              Codex sign-in UI visible in Berrry Terminal
model default       gpt-5.5
code mode           disabled with -c features.code_mode=false
sandbox             danger-full-access; Kindle user namespaces are unavailable
```

If the Kindle screen says Code Mode is unavailable because
`/usr/local/bin/codex-code-mode-host` is missing, that is expected for the
current ARMv7 package. The host build currently exports only the main `codex`
binary. The bundled model metadata marks `gpt-5.6-sol` as `code_mode_only`, so
the Kindle launcher defaults to `gpt-5.5` unless `BERRRY_CODEX_MODEL` is set.
`berrry-alpine-shell codex` starts Codex with:

```text
-c model=gpt-5.5
-c features.code_mode=false
-c features.code_mode_host=false
-c features.code_mode_only=false
```

This keeps regular Codex direct tools usable and avoids advertising Code Mode
until a real ARMv7 `codex-code-mode-host` exists. If you intentionally install
that host later, set `BERRRY_CODEX_MODEL` to a Code Mode model and remove the
feature overrides.

The Kindle kernel tested here does not allow the user namespaces required by
Codex's Linux sandbox, even after Alpine `bubblewrap` is installed. The launcher
therefore also passes:

```text
-c approval_policy="never"
-c sandbox_mode="danger-full-access"
```

That is intentionally unsandboxed inside the Alpine chroot. Treat it as a
device-local development convenience, not as a secure multi-user isolation
boundary.

Build helper fixes now handled:

```text
- Official release archives currently list Linux x86_64 and arm64, not armv7.
- OpenAI's documented build requirements are macOS/Ubuntu/Debian/WSL with
  4 GB minimum RAM; this Kindle has about 486 MB total RAM, so build on host.
- The Zig wrapper must translate Rust target strings such as
  `armv7-unknown-linux-musleabihf` into Zig target strings such as
  `arm-linux-musleabihf`; `cc-rs` forwards Rust triples to C build scripts.
- Upstream only enables vendored OpenSSL for x86_64/aarch64 musl today, so the
  Kindle build helper applies `tools/kindle/codex-armv7-build.patch` to enable
  vendored OpenSSL for `armv7-unknown-linux-musleabihf`.
- `pagable` 0.4.1 has a 32-bit size assertion that rejects ARMv7's valid
  layout; the helper vendors and patches that crate under the ignored upstream
  checkout.
- Codex linux-sandbox syscall typing assumes 64-bit syscall constants; the
  helper patches the sandbox crate so ARMv7 compiles and reports unsupported
  network seccomp instead of compiling invalid seccomp rules.
- Vendored OpenSSL needs GNU-format archives and ranlib output, so the helper
  uses repo-local Zig `ar`/`ranlib` wrappers.
- Rust wants `-latomic` for this static ARMv7 target. The helper creates a
  repo-local ignored support archive so the final link can satisfy that search.
- Zig's cc driver adds musl startup objects even when Rust passes self-contained
  CRT objects; the wrapper strips Rust CRT startup objects and lets Zig supply
  the musl CRT.
- Release LTO made late Codex crates and final linking take tens of minutes.
  The helper defaults to `CODEX_RELEASE_LTO=false`,
  `CODEX_RELEASE_CODEGEN_UNITS=16`, and strips the exported binary. Set
  `CODEX_RELEASE_LTO=thin CODEX_RELEASE_CODEGEN_UNITS=4 CODEX_STRIP=0` only
  for a slower production/debug build.
```

Remaining blockers:

```text
- Complete auth with `install-codex-usbnet.sh login-device` or another
  supported Codex auth method, then run a tiny prompt.
- Build and install `codex-code-mode-host` only if Kindle-native Code Mode is
  still worth pursuing. It depends on the V8-backed code mode runtime, so this
  is a separate ARMv7 port, not just another small helper binary.
- The helper deliberately sets `CODEX_SKIP_BWRAP_BUILD=1`; use Alpine
  `bubblewrap`/`zsh`/`ripgrep` packages instead of bundled Codex helper
  binaries. Existing images created before this package list changed need:
  `apk add bubblewrap zsh`.
- Bubblewrap is installed for tool parity, but the tested Kindle kernel blocks
  the user namespace sandbox path. The Berrry launcher currently runs Codex
  with `sandbox_mode="danger-full-access"` instead.
- The TUI is visible, but it is still constrained by E-Ink refresh and the
  reduced Kindle terminal parser; validate real prompt/edit flows after auth.
```

Fallback path:

```text
Run Codex on a remote Linux box or Minimal Phone, keep the session in tmux, and
connect from Kindle Berrry Terminal over SSH. This is likely the first usable
daily workflow while native ARMv7 build issues are being worked through.
```

## Implementation Status

```text
Done:
1. Add Alpine installer scripts under tools/kindle and extension bin/.
2. Add non-destructive status/mount/unmount commands for loop/chroot state.
3. Create and mount alpine/alpine.img, then extract and configure Alpine.
4. Add repositories and install nodejs/npm/ripgrep/baseline tools.
5. Make Terminal enter berrry-alpine-shell through a noexec-safe /bin/sh handoff.
6. Add USBNet smoke for installed tools and live Terminal Alpine launch.
7. Stop idle Terminal repainting by polling PTY fds natively and rendering only
   when shell output, touch input, or an explicit JS timer needs it.
8. Add a non-destructive Alpine image grow action for future package/toolchain
   expansion without rebuilding the rootfs.
9. Cross-build upstream Codex CLI for static ARMv7 musl on host and export a
   stripped `tools/kindle/artifacts/codex-armv7/codex` binary.
10. Install the Codex binary into Alpine over USBNet and verify
    `codex --version`, `codex exec --help`, HTTPS reachability, and
    `codex doctor`.
11. Add a Berrry Terminal `codex` launch target, noexec-safe Codex shell
    wrapper, and enough Kindle terminal escape/UTF-8 handling for the Codex
    sign-in TUI to render.

Next:
1. Complete Codex auth on Kindle, then run a tiny no-sandbox prompt.
2. Build or package a Kindle-compatible sandbox helper, or run Codex with a
   conservative no-sandbox profile until that is real.
3. If native Codex fails runtime smoke, wire SSH/tmux remote Codex as the
   supported workflow.
```

## Sources

- Alpine downloads: https://alpinelinux.org/downloads/
- Alpine release metadata: https://alpinelinux.org/releases.json
- Alpine `apk` user handbook: https://docs.alpinelinux.org/user-handbook/0.1a/Working/apk.html
- Alpine nodejs package: https://pkgs.alpinelinux.org/package/v3.24/main/armv7/nodejs
- Alpine npm package: https://pkgs.alpinelinux.org/package/v3.24/community/armv7/npm
- Alpine ripgrep package: https://pkgs.alpinelinux.org/package/v3.24/community/armv7/ripgrep
- OpenAI Codex open-source docs: https://learn.chatgpt.com/docs/open-source
- OpenAI Codex repository: https://github.com/openai/codex
- Codex build docs: https://github.com/openai/codex/blob/main/docs/install.md
