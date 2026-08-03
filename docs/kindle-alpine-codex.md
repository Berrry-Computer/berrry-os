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
nodejs npm ripgrep bash git openssh-client ca-certificates curl jq fd tmux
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
chroot "$MNT" /bin/sh -lc 'apk update && apk add nodejs npm ripgrep bash git openssh-client ca-certificates curl jq fd tmux'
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
git clone https://github.com/openai/codex.git
cd codex/codex-rs
rustup target add armv7-unknown-linux-musleabihf
cargo build --release --target armv7-unknown-linux-musleabihf -p codex-cli
```

Expected blockers:

```text
- Official release archives currently list Linux x86_64 and arm64, not armv7.
- OpenAI's documented build requirements are macOS/Ubuntu/Debian/WSL with
  4 GB minimum RAM; this Kindle has about 486 MB total RAM, so build on host.
- Cross-linking may need an ARMv7 musl toolchain or Zig cc configuration.
- Codex child-tool aliases need ARMv7 versions of rg/zsh/bwrap, or wrappers
  to Alpine packages.
- Bubblewrap/sandbox support may be limited by Kindle kernel config; expect
  to run with a conservative/no-sandbox config first.
- The TUI will be constrained by E-Ink refresh and the current Berrry terminal
  parser; `codex exec` may be more practical than full interactive TUI.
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

Next:
1. Try Codex cross-build on host; copy a single ARMv7 binary into Alpine.
2. If native Codex fails, wire SSH/tmux remote Codex as the supported workflow.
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
