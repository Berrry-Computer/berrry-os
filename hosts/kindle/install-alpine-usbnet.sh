#!/bin/sh
set -eu
set -f

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
. "$ROOT/hosts/kindle/pins.sh"
ARTIFACT_DIR="$ROOT/hosts/kindle/artifacts"
KNOWN_HOSTS="$ARTIFACT_DIR/kindle-usbnet-known-hosts"
USER="${KINDLE_USBNET_USER:-root}"
HOST="${KINDLE_USBNET_KINDLE_IP:-192.168.15.244}"

ALPINE_VERSION="${ALPINE_VERSION:-3.24.1}"
ALPINE_BRANCH="${ALPINE_BRANCH:-v3.24}"
ALPINE_ARCH="${ALPINE_ARCH:-armv7}"
TARBALL_NAME="alpine-minirootfs-$ALPINE_VERSION-$ALPINE_ARCH.tar.gz"
MINIROOTFS="${ALPINE_ROOTFS_TARBALL:-$ARTIFACT_DIR/$TARBALL_NAME}"
IMAGE_SIZE_MB="${ALPINE_IMAGE_SIZE_MB:-1536}"
PACKAGES="${ALPINE_PACKAGES:-nodejs npm ripgrep bash zsh git openssh-client ca-certificates curl jq fd tmux bubblewrap}"

ACTION="install"
DRY_RUN=0
SKIP_APK=0

usage() {
  cat <<EOF
Usage: $0 [options] [install|status|mount|unmount|grow|shell]

Installs Alpine $ALPINE_BRANCH $ALPINE_ARCH into:
  /mnt/us/extensions/berrry-os/alpine/alpine.img

Options:
  -n, --dry-run          Print host-side actions without SSH/SCP.
      --skip-apk         Create/extract/configure the rootfs but skip apk add.
      --image-size-mb N  Image size for first install or grow target.
                         Default: $IMAGE_SIZE_MB.
  -h, --help             Show this help.

Environment:
  ALPINE_ROOTFS_TARBALL  Override the local minirootfs path.
  ALPINE_PACKAGES        Override apk package list.
  KINDLE_USBNET_USER     SSH user. Default: root.
  KINDLE_USBNET_KINDLE_IP SSH host. Default: 192.168.15.244.

Run hosts/kindle/prepare-alpine-rootfs.sh first; this script does not download
the minirootfs.
EOF
}

die() {
  echo "install-alpine-usbnet: $*" >&2
  exit 1
}

is_uint() {
  case "$1" in
    ""|*[!0123456789]*)
      return 1
      ;;
    *)
      return 0
      ;;
  esac
}

validate_package_names() {
  for pkg in $PACKAGES; do
    case "$pkg" in
      ""|*[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.+-]*)
        die "invalid package name in ALPINE_PACKAGES: $pkg"
        ;;
    esac
  done
}

print_cmd() {
  printf '+'
  for arg in "$@"; do
    printf ' %s' "$arg"
  done
  printf '\n'
}

run_cmd() {
  if [ "$DRY_RUN" -eq 1 ]; then
    print_cmd "$@"
  else
    "$@"
  fi
}

verify_artifact() {
  [ -f "$MINIROOTFS" ] || die "missing $MINIROOTFS; run hosts/kindle/prepare-alpine-rootfs.sh"

  # The pinned tarball is checked against hosts/kindle/pins.txt. Any other
  # (ALPINE_VERSION/ALPINE_ARCH override) needs Alpine's .sha256 next to it.
  if [ "$TARBALL_NAME" = "alpine-minirootfs-$(pin_field alpine-minirootfs-armv7 2)-armv7.tar.gz" ]; then
    pin_verify "$TARBALL_NAME" "$MINIROOTFS" "$(pin_field alpine-minirootfs-armv7 3)" \
      || die "refusing $MINIROOTFS"
    return 0
  fi
  sha_file="$MINIROOTFS.sha256"
  [ -f "$sha_file" ] || die "no pin and no $sha_file for $MINIROOTFS; refusing it"

  dir="$(dirname -- "$MINIROOTFS")"
  base="$(basename -- "$MINIROOTFS")"
  (
    cd "$dir"
    if command -v sha256sum >/dev/null 2>&1; then
      sha256sum -c "$base.sha256"
    else
      shasum -a 256 -c "$base.sha256"
    fi
  )
}

configure_usbnet() {
  run_cmd "$ROOT/hosts/kindle/configure-usbnet-macos.sh"
}

ssh_base() {
  ssh \
    -o StrictHostKeyChecking=accept-new \
    -o UserKnownHostsFile="$KNOWN_HOSTS" \
    "$@"
}

scp_base() {
  scp \
    -o StrictHostKeyChecking=accept-new \
    -o UserKnownHostsFile="$KNOWN_HOSTS" \
    "$@"
}

run_remote_script() {
  action="$1"
  if [ "$DRY_RUN" -eq 1 ]; then
    print_cmd ssh "$USER@$HOST" sh -s -- "$action" "$IMAGE_SIZE_MB" "$SKIP_APK" "$TARBALL_NAME" "$ALPINE_BRANCH" $PACKAGES
    return 0
  fi

  ssh_base "$USER@$HOST" sh -s -- "$action" "$IMAGE_SIZE_MB" "$SKIP_APK" "$TARBALL_NAME" "$ALPINE_BRANCH" $PACKAGES <<'REMOTE_SH'
set -eu
set -f

[ "$#" -ge 5 ] || {
  echo "missing remote installer arguments" >&2
  exit 2
}

ACTION="$1"
IMAGE_SIZE_MB="$2"
SKIP_APK="$3"
TARBALL_NAME="$4"
ALPINE_BRANCH="$5"
shift 5
PACKAGES="$*"

ROOT="${BERRRY_OS_ROOT:-/mnt/us/extensions/berrry-os}"
ALPINE_DIR="$ROOT/alpine"
CACHE_DIR="$ROOT/cache"
REPORT_DIR="$ROOT/reports"
IMG="$ALPINE_DIR/alpine.img"
MNT="${BERRRY_ALPINE_MNT:-/var/tmp/berrry-alpine-root}"
WORKSPACE_SRC="${BERRRY_ALPINE_WORKSPACE:-$ROOT}"
KINDLE_STORAGE_SRC="${BERRRY_ALPINE_KINDLE_STORAGE:-/mnt/us}"
LOG="$REPORT_DIR/alpine-install.log"
MARKER="$MNT/.berrry-alpine-rootfs-extracted"
REPO_BASE="${ALPINE_REPO_BASE:-https://dl-cdn.alpinelinux.org/alpine}"
CLEANUP_MOUNT=0

die() {
  echo "remote alpine installer: $*" >&2
  exit 1
}

is_uint() {
  case "$1" in
    ""|*[!0123456789]*) return 1 ;;
    *) return 0 ;;
  esac
}

need_tool() {
  command -v "$1" >/dev/null 2>&1 || die "missing required tool: $1"
}

is_mounted() {
  awk -v m="$1" '$2 == m { found = 1 } END { exit found ? 0 : 1 }' /proc/mounts
}

mount_source() {
  awk -v m="$1" '$2 == m { print $1; exit }' /proc/mounts
}

source_is_mounted() {
  awk -v s="$1" '$1 == s { found = 1 } END { exit found ? 0 : 1 }' /proc/mounts
}

loop_for_image() {
  losetup -a 2>/dev/null | awk -v img="$IMG" 'index($0, img) { sub(/:.*/, "", $1); print $1; exit }'
}

free_loop_device() {
  loop="$(losetup -f)"
  if [ -e "$loop" ]; then
    echo "$loop"
    return 0
  fi

  base="$(basename "$loop")"
  case "$base" in
    loop[0123456789]*)
      alt="/dev/loop/${base#loop}"
      if [ -e "$alt" ]; then
        echo "$alt"
        return 0
      fi
      ;;
  esac

  echo "$loop"
}

bind_mount() {
  src="$1"
  dst="$2"
  if is_mounted "$dst"; then
    return 0
  fi
  [ -e "$src" ] || die "missing bind source: $src"
  mkdir -p "$dst"
  mount --bind "$src" "$dst" 2>/dev/null || mount -o bind "$src" "$dst"
}

unmount_one() {
  mp="$1"
  if is_mounted "$mp"; then
    umount "$mp" || die "failed to unmount $mp"
  fi
}

unmount_all() {
  root_src=""
  if is_mounted "$MNT"; then
    root_src="$(mount_source "$MNT")"
  fi

  unmount_one "$MNT/kindle"
  unmount_one "$MNT/workspace"
  unmount_one "$MNT/dev/pts"
  unmount_one "$MNT/dev"
  unmount_one "$MNT/sys"
  unmount_one "$MNT/proc"
  unmount_one "$MNT"

  if [ -n "$root_src" ]; then
    case "$root_src" in
      /dev/loop*)
        losetup -d "$root_src" >/dev/null 2>&1 || true
        ;;
    esac
  fi

  loop="$(loop_for_image)"
  if [ -n "$loop" ] && ! source_is_mounted "$loop"; then
    losetup -d "$loop" >/dev/null 2>&1 || true
  fi
}

image_size_mb() {
  [ -f "$IMG" ] || die "missing Alpine image: $IMG"
  bytes="$(ls -ln "$IMG" | awk '{ print $5; exit }')"
  case "$bytes" in
    ""|*[!0123456789]*) die "could not read image size for $IMG" ;;
  esac
  awk -v b="$bytes" 'BEGIN { printf "%d", int((b + 1048575) / 1048576) }'
}

cleanup() {
  if [ "$CLEANUP_MOUNT" -eq 1 ]; then
    unmount_all >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT INT TERM

mount_root() {
  [ -f "$IMG" ] || die "missing Alpine image: $IMG"
  mkdir -p "$MNT"

  if is_mounted "$MNT"; then
    return 0
  fi

  if mount -o loop -t ext4 "$IMG" "$MNT"; then
    return 0
  fi

  loop="$(loop_for_image)"
  attached=0
  if [ -z "$loop" ]; then
    loop="$(free_loop_device)"
    losetup "$loop" "$IMG"
    attached=1
  fi

  if ! mount -t ext4 "$loop" "$MNT"; then
    if [ "$attached" -eq 1 ]; then
      losetup -d "$loop" >/dev/null 2>&1 || true
    fi
    die "failed to mount $IMG on $MNT"
  fi
}

mount_runtime() {
  mount_root
  mkdir -p "$MNT/proc" "$MNT/sys" "$MNT/dev" "$MNT/dev/pts" "$MNT/workspace" "$MNT/kindle"

  if ! is_mounted "$MNT/proc"; then
    mount -t proc proc "$MNT/proc"
  fi
  if ! is_mounted "$MNT/sys"; then
    mount -t sysfs sysfs "$MNT/sys"
  fi
  bind_mount /dev "$MNT/dev"
  if [ -d /dev/pts ]; then
    bind_mount /dev/pts "$MNT/dev/pts"
  elif ! is_mounted "$MNT/dev/pts"; then
    mount -t devpts devpts "$MNT/dev/pts"
  fi
  bind_mount "$WORKSPACE_SRC" "$MNT/workspace"
  bind_mount "$KINDLE_STORAGE_SRC" "$MNT/kindle"
}

check_remote_basics() {
  case "$(uname -m)" in
    armv7l|armv7*) ;;
    *) die "expected ARMv7 Kindle, got $(uname -m)" ;;
  esac

  need_tool awk
  need_tool dd
  need_tool tar
  need_tool gzip
  need_tool losetup
  need_tool mount
  need_tool umount
  need_tool chroot
  if ! command -v mkfs.ext4 >/dev/null 2>&1 && ! command -v mke2fs >/dev/null 2>&1; then
    die "missing mkfs.ext4/mke2fs"
  fi
}

create_image_if_missing() {
  is_uint "$IMAGE_SIZE_MB" || die "invalid image size: $IMAGE_SIZE_MB"
  mkdir -p "$ALPINE_DIR" "$CACHE_DIR" "$REPORT_DIR"

  if [ -f "$IMG" ]; then
    echo "image exists; leaving it untouched: $IMG"
    return 0
  fi

  avail_kb="$(df -k /mnt/us | awk 'NR == 2 { print $4 }')"
  case "$avail_kb" in
    ""|*[!0123456789]*) die "could not read free space on /mnt/us" ;;
  esac
  required_kb=$(( (IMAGE_SIZE_MB + 512) * 1024 ))
  if [ "$avail_kb" -lt "$required_kb" ]; then
    die "need at least $(( IMAGE_SIZE_MB + 512 )) MB free on /mnt/us; df reports $(( avail_kb / 1024 )) MB"
  fi

  echo "creating $IMAGE_SIZE_MB MB ext4 image at $IMG"
  dd if=/dev/zero of="$IMG" bs=1048576 count="$IMAGE_SIZE_MB"
  if command -v mkfs.ext4 >/dev/null 2>&1; then
    mkfs.ext4 -F "$IMG"
  else
    mke2fs -t ext4 -F "$IMG"
  fi
}

grow_image() {
  [ -f "$IMG" ] || die "missing Alpine image: $IMG"
  is_uint "$IMAGE_SIZE_MB" || die "invalid grow target: $IMAGE_SIZE_MB"

  if is_mounted "$MNT"; then
    die "Alpine is mounted at $MNT; stop Berrry Terminal and unmount before growing"
  fi

  loop="$(loop_for_image)"
  if [ -n "$loop" ]; then
    if source_is_mounted "$loop"; then
      die "Alpine loop device is still mounted: $loop"
    fi
    losetup -d "$loop" >/dev/null 2>&1 || die "failed to detach stale loop device $loop"
  fi

  current_mb="$(image_size_mb)"
  if [ "$IMAGE_SIZE_MB" -le "$current_mb" ]; then
    echo "image already ${current_mb} MB; grow target ${IMAGE_SIZE_MB} MB needs no change"
    status_report
    return 0
  fi

  need_tool resize2fs
  if ! command -v e2fsck >/dev/null 2>&1; then
    die "missing required tool: e2fsck"
  fi

  avail_kb="$(df -k /mnt/us | awk 'NR == 2 { print $4 }')"
  case "$avail_kb" in
    ""|*[!0123456789]*) die "could not read free space on /mnt/us" ;;
  esac
  delta_mb=$(( IMAGE_SIZE_MB - current_mb ))
  required_kb=$(( (delta_mb + 64) * 1024 ))
  if [ "$avail_kb" -lt "$required_kb" ]; then
    die "need about $(( delta_mb + 64 )) MB free on /mnt/us; df reports $(( avail_kb / 1024 )) MB"
  fi

  echo "growing $IMG from ${current_mb} MB to ${IMAGE_SIZE_MB} MB"
  if command -v truncate >/dev/null 2>&1; then
    truncate -s "${IMAGE_SIZE_MB}M" "$IMG"
  else
    dd if=/dev/zero of="$IMG" bs=1048576 seek="$IMAGE_SIZE_MB" count=0
  fi
  e2fsck -fy "$IMG"
  resize2fs "$IMG"
  status_report
}

extract_rootfs_if_needed() {
  tarball="$CACHE_DIR/$TARBALL_NAME"
  [ -f "$tarball" ] || die "missing rootfs tarball on Kindle: $tarball"

  if [ -f "$MARKER" ]; then
    echo "rootfs marker exists; skipping extraction"
    return 0
  fi

  echo "extracting $tarball into $MNT"
  tar -xzf "$tarball" -C "$MNT"
  touch "$MARKER"
}

setup_alpine_config() {
  mkdir -p "$MNT/etc/apk" "$MNT/etc"
  cat > "$MNT/etc/apk/repositories" <<EOF
$REPO_BASE/$ALPINE_BRANCH/main
$REPO_BASE/$ALPINE_BRANCH/community
EOF

  if [ -s /etc/resolv.conf ]; then
    cp /etc/resolv.conf "$MNT/etc/resolv.conf" || true
  fi
  if [ ! -s "$MNT/etc/resolv.conf" ]; then
    {
      echo "nameserver 1.1.1.1"
      echo "nameserver 8.8.8.8"
    } > "$MNT/etc/resolv.conf"
  fi

  mkdir -p "$MNT/root" "$MNT/workspace" "$MNT/kindle"
}

install_packages() {
  if [ "$SKIP_APK" = "1" ]; then
    echo "skipping apk package install"
    return 0
  fi
  if [ -z "$PACKAGES" ]; then
    echo "no packages requested"
    return 0
  fi

  echo "apk update"
  chroot "$MNT" /sbin/apk update
  set -- $PACKAGES
  echo "apk add $*"
  chroot "$MNT" /sbin/apk add "$@"
  chroot "$MNT" /usr/sbin/update-ca-certificates >/dev/null 2>&1 || true
}

status_report() {
  echo "Berrry Alpine status"
  echo "root=$ROOT"
  echo "image=$IMG"
  echo "mount=$MNT"
  echo "workspace=$WORKSPACE_SRC -> /workspace"
  echo "kindle_storage=$KINDLE_STORAGE_SRC -> /kindle"
  if [ -f "$IMG" ]; then
    ls -lh "$IMG" 2>/dev/null || ls -l "$IMG"
  else
    echo "image=missing"
  fi
  if is_mounted "$MNT"; then
    echo "rootfs=mounted source=$(mount_source "$MNT")"
    if [ -x "$MNT/bin/sh" ]; then
      chroot "$MNT" /bin/sh -lc 'printf "alpine_release="; cat /etc/alpine-release 2>/dev/null || true; command -v node npm rg bash zsh git ssh curl jq fd tmux bwrap 2>/dev/null || true'
    fi
  else
    echo "rootfs=not-mounted"
  fi
}

install_impl() {
  echo "Berrry Alpine installer"
  date
  echo "image=$IMG"
  echo "mount=$MNT"
  echo "packages=$PACKAGES"
  echo

  check_remote_basics
  create_image_if_missing
  mount_root
  CLEANUP_MOUNT=1
  extract_rootfs_if_needed
  setup_alpine_config
  mount_runtime
  install_packages
  status_report
  unmount_all
  CLEANUP_MOUNT=0
  echo "install complete"
}

case "$ACTION" in
  install)
    mkdir -p "$REPORT_DIR"
    install_impl > "$LOG" 2>&1
    ;;
  status)
    status_report
    ;;
  mount)
    mount_runtime
    status_report
    ;;
  unmount)
    unmount_all
    status_report
    ;;
  grow)
    check_remote_basics
    grow_image
    ;;
  *)
    die "unknown remote action: $ACTION"
    ;;
esac
REMOTE_SH
}

show_remote_install_log() {
  if [ "$DRY_RUN" -eq 1 ]; then
    print_cmd ssh "$USER@$HOST" "cat /mnt/us/extensions/berrry-os/reports/alpine-install.log"
    return 0
  fi
  ssh_base "$USER@$HOST" 'cat /mnt/us/extensions/berrry-os/reports/alpine-install.log 2>/dev/null || true'
}

run_shell() {
  if [ "$DRY_RUN" -eq 1 ]; then
    print_cmd ssh -tt "$USER@$HOST" "sh /mnt/us/extensions/berrry-os/bin/berrry-alpine-shell"
    return 0
  fi
  exec ssh \
    -tt \
    -o StrictHostKeyChecking=accept-new \
    -o UserKnownHostsFile="$KNOWN_HOSTS" \
    "$USER@$HOST" \
    'sh /mnt/us/extensions/berrry-os/bin/berrry-alpine-shell'
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    install|status|mount|unmount|grow|shell)
      ACTION="$1"
      ;;
    -n|--dry-run)
      DRY_RUN=1
      ;;
    --skip-apk)
      SKIP_APK=1
      ;;
    --image-size-mb)
      shift
      [ "$#" -gt 0 ] || die "--image-size-mb requires a value"
      IMAGE_SIZE_MB="$1"
      ;;
    -h|--help|help)
      usage
      exit 0
      ;;
    *)
      usage >&2
      die "unknown argument: $1"
      ;;
  esac
  shift
done

is_uint "$IMAGE_SIZE_MB" || die "invalid image size: $IMAGE_SIZE_MB"
validate_package_names

case "$ACTION" in
  install)
    verify_artifact
    if [ "$DRY_RUN" -eq 1 ]; then
      EXT="$ARTIFACT_DIR/berrry-os-extension/extensions/berrry-os"
      print_cmd "$ROOT/hosts/kindle/build-berrry-os-extension.sh"
    else
      EXT="$("$ROOT/hosts/kindle/build-berrry-os-extension.sh")"
    fi
    configure_usbnet
    run_cmd ssh \
      -o StrictHostKeyChecking=accept-new \
      -o UserKnownHostsFile="$KNOWN_HOSTS" \
      "$USER@$HOST" \
      "mkdir -p /mnt/us/extensions /mnt/us/extensions/berrry-os/cache"
    run_cmd scp \
      -o StrictHostKeyChecking=accept-new \
      -o UserKnownHostsFile="$KNOWN_HOSTS" \
      -r "$EXT" "$USER@$HOST:/mnt/us/extensions/"
    run_cmd scp \
      -o StrictHostKeyChecking=accept-new \
      -o UserKnownHostsFile="$KNOWN_HOSTS" \
      "$MINIROOTFS" "$USER@$HOST:/mnt/us/extensions/berrry-os/cache/$TARBALL_NAME"
    remote_status=0
    run_remote_script install || remote_status=$?
    show_remote_install_log
    exit "$remote_status"
    ;;
  status|mount|unmount|grow)
    configure_usbnet
    run_remote_script "$ACTION"
    ;;
  shell)
    configure_usbnet
    run_shell
    ;;
  *)
    die "unknown action: $ACTION"
    ;;
esac
