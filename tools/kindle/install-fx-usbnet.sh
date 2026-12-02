#!/bin/sh
set -eu
set -f

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
. "$ROOT/tools/kindle/pins.sh"
ARTIFACT_DIR="$ROOT/tools/kindle/artifacts"
KNOWN_HOSTS="$ARTIFACT_DIR/kindle-usbnet-known-hosts"
USER="${KINDLE_USBNET_USER:-root}"
HOST="${KINDLE_USBNET_KINDLE_IP:-192.168.15.244}"
FX_BIN="${FX_ARMV7_BIN:-$ARTIFACT_DIR/fx-armv7/fx}"
REMOTE_ROOT="${BERRRY_OS_ROOT:-/mnt/us/extensions/berrry-os}"
REMOTE_CACHE="$REMOTE_ROOT/cache"
REMOTE_STAGE="$REMOTE_CACHE/fx-armv7"
WRAP="$REMOTE_ROOT/bin/berrry-alpine-shell"
MNT="${BERRRY_ALPINE_MNT:-/var/tmp/berrry-alpine-root}"
OUT="$ARTIFACT_DIR/kindle-fx-smoke.txt"
ACTION="${1:-install}"

usage() {
  cat <<EOF
Usage: $0 [install|smoke|doctor|login|status]

Installs the pinned ARMv7 Fx binary into the Kindle Alpine image:
  source: $FX_BIN
  target: $MNT/usr/local/bin/fx

Environment:
  FX_ARMV7_BIN             Override the local Fx binary path.
  KINDLE_USBNET_USER       SSH user. Default: root.
  KINDLE_USBNET_KINDLE_IP  SSH host. Default: 192.168.15.244.
  BERRRY_OS_ROOT           Kindle extension root. Default: $REMOTE_ROOT.
  BERRRY_ALPINE_MNT        Alpine mountpoint. Default: $MNT.
EOF
}

die() {
  echo "install-fx-usbnet: $*" >&2
  exit 1
}

ssh_base() {
  ssh -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$KNOWN_HOSTS" "$@"
}

scp_base() {
  scp -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$KNOWN_HOSTS" "$@"
}

require_binary() {
  [ -f "$FX_BIN" ] || die "missing $FX_BIN; run tools/kindle/build-fx-armv7.sh build"
  [ -s "$FX_BIN" ] || die "empty Fx binary: $FX_BIN"
}

configure_usbnet() {
  "$ROOT/tools/kindle/configure-usbnet-macos.sh" >/dev/null
}

remote_run() {
  # ssh joins its arguments into one remote command line: quote each one.
  ssh_base "$USER@$HOST" sh -s -- "$(shq "$ACTION")" "$(shq "$REMOTE_STAGE")" "$(shq "$WRAP")" "$(shq "$MNT")" <<'REMOTE_SH'
set -eu
set -f

ACTION="$1"
REMOTE_STAGE="$2"
WRAP="$3"
MNT="$4"
FX_DST="$MNT/usr/local/bin/fx"

die() {
  echo "remote fx installer: $*" >&2
  exit 1
}

mounted() {
  awk -v m="$1" '$2 == m { found = 1 } END { exit found ? 0 : 1 }' /proc/mounts
}

mount_alpine() {
  [ -f "$WRAP" ] || die "missing Alpine wrapper: $WRAP"
  sh "$WRAP" mount
  mounted "$MNT" || die "Alpine did not mount at $MNT"
}

fx_run() {
  chroot "$MNT" /usr/bin/env -i \
    HOME=/root USER=root LOGNAME=root TERM=xterm-256color \
    PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    BERRRY_OS=kindle-alpine FX_AUTO_UPGRADE=0 NO_COLOR=1 CLICOLOR=0 \
    "$@"
}

case "$ACTION" in
  install)
    [ -f "$REMOTE_STAGE" ] || die "missing staged Fx binary: $REMOTE_STAGE"
    mount_alpine
    mkdir -p "$MNT/usr/local/bin" "$MNT/root/.fx"
    chmod 0700 "$MNT/root/.fx"
    cp "$REMOTE_STAGE" "$FX_DST.tmp"
    chmod 0755 "$FX_DST.tmp"
    mv "$FX_DST.tmp" "$FX_DST"
    echo "installed=$FX_DST"
    fx_run /usr/local/bin/fx --version
    fx_run /usr/local/bin/fx --help >/tmp/berrry-fx-help.txt
    echo "help=ok"
    ;;
  smoke)
    mount_alpine
    [ -x "$FX_DST" ] || die "missing executable Fx install: $FX_DST"
    fx_run /usr/local/bin/fx --version
    fx_run /usr/local/bin/fx status
    ;;
  doctor)
    mount_alpine
    [ -x "$FX_DST" ] || die "missing executable Fx install: $FX_DST"
    fx_run /usr/local/bin/fx doctor
    ;;
  login)
    mount_alpine
    [ -x "$FX_DST" ] || die "missing executable Fx install: $FX_DST"
    fx_run /usr/local/bin/fx login
    ;;
  status)
    if [ -f "$WRAP" ]; then
      sh "$WRAP" status || true
    else
      echo "wrapper=missing"
    fi
    if [ -x "$FX_DST" ]; then
      ls -lh "$FX_DST" 2>/dev/null || ls -l "$FX_DST"
      fx_run /usr/local/bin/fx --version || true
      fx_run /usr/local/bin/fx status || true
    else
      echo "fx=missing"
    fi
    ;;
  *)
    die "unknown action: $ACTION"
    ;;
esac
REMOTE_SH
}

remote_run_logged() {
  status_file="$ARTIFACT_DIR/.kindle-fx-remote-status.$$"
  rm -f "$status_file"
  (
    remote_status=0
    remote_run || remote_status=$?
    printf '%s\n' "$remote_status" > "$status_file"
  ) 2>&1 | tee "$OUT"
  [ -f "$status_file" ] || die "remote status was not captured"
  remote_status="$(sed -n '1p' "$status_file")"
  rm -f "$status_file"
  case "$remote_status" in
    0) return 0 ;;
    ""|*[!0123456789]*) die "invalid remote status: $remote_status" ;;
    *) return "$remote_status" ;;
  esac
}

mkdir -p "$ARTIFACT_DIR"

case "$ACTION" in
  install)
    require_binary
    configure_usbnet
    ssh_base "$USER@$HOST" mkdir -p "$(shq "$REMOTE_CACHE")"
    scp_base "$FX_BIN" "$USER@$HOST:$REMOTE_STAGE"
    remote_run_logged
    ;;
  smoke|doctor|login|status)
    configure_usbnet
    remote_run_logged
    ;;
  -h|--help|help)
    usage
    ;;
  *)
    usage >&2
    die "unknown action: $ACTION"
    ;;
esac
