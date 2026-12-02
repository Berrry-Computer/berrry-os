#!/bin/sh
set -eu
set -f

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
. "$ROOT/tools/kindle/pins.sh"
ARTIFACT_DIR="$ROOT/tools/kindle/artifacts"
KNOWN_HOSTS="$ARTIFACT_DIR/kindle-usbnet-known-hosts"
USER="${KINDLE_USBNET_USER:-root}"
HOST="${KINDLE_USBNET_KINDLE_IP:-192.168.15.244}"
CODEX_BIN="${CODEX_ARMV7_BIN:-$ARTIFACT_DIR/codex-armv7/codex}"
REMOTE_ROOT="${BERRRY_OS_ROOT:-/mnt/us/extensions/berrry-os}"
REMOTE_CACHE="$REMOTE_ROOT/cache"
REMOTE_STAGE="$REMOTE_CACHE/codex-armv7"
WRAP="$REMOTE_ROOT/bin/berrry-alpine-shell"
MNT="${BERRRY_ALPINE_MNT:-/var/tmp/berrry-alpine-root}"
OUT="$ARTIFACT_DIR/kindle-codex-smoke.txt"
ACTION="${1:-install}"

usage() {
  cat <<EOF
Usage: $0 [install|smoke|doctor|login-status|login-device|status]

Installs the host-built ARMv7 Codex binary into the Kindle Alpine image:
  source: $CODEX_BIN
  target: $MNT/usr/local/bin/codex

Environment:
  CODEX_ARMV7_BIN          Override local Codex binary path.
  KINDLE_USBNET_USER       SSH user. Default: root.
  KINDLE_USBNET_KINDLE_IP  SSH host. Default: 192.168.15.244.
  BERRRY_OS_ROOT           Kindle extension root. Default: $REMOTE_ROOT.
  BERRRY_ALPINE_MNT        Alpine mountpoint. Default: $MNT.
EOF
}

die() {
  echo "install-codex-usbnet: $*" >&2
  exit 1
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

require_binary() {
  [ -f "$CODEX_BIN" ] || die "missing $CODEX_BIN; run tools/kindle/build-codex-armv7.sh build"
  [ -s "$CODEX_BIN" ] || die "empty Codex binary: $CODEX_BIN"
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
CODEX_DST="$MNT/usr/local/bin/codex"
CODEX_HOST_DST="$MNT/usr/local/bin/codex-code-mode-host"

die() {
  echo "remote codex installer: $*" >&2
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

codex_env='HOME=/root XDG_CONFIG_HOME=/root/.config XDG_CACHE_HOME=/root/.cache'

case "$ACTION" in
  install)
    [ -f "$REMOTE_STAGE" ] || die "missing staged Codex binary: $REMOTE_STAGE"
    mount_alpine
    mkdir -p "$MNT/usr/local/bin" "$MNT/root/.config" "$MNT/root/.cache" "$MNT/root/.codex"
    cp "$REMOTE_STAGE" "$CODEX_DST.tmp"
    chmod 0755 "$CODEX_DST.tmp"
    mv "$CODEX_DST.tmp" "$CODEX_DST"
    echo "installed=$CODEX_DST"
    if [ -x "$CODEX_HOST_DST" ]; then
      echo "code_mode_host=$CODEX_HOST_DST"
    else
      echo "code_mode_host=missing; Berrry launcher disables Code Mode on Kindle"
    fi
    echo "codex_model_default=gpt-5.5 via berrry-alpine-shell"
    echo "codex_sandbox_default=danger-full-access via berrry-alpine-shell"
    chroot "$MNT" /bin/sh -lc "$codex_env /usr/local/bin/codex --version"
    chroot "$MNT" /bin/sh -lc "$codex_env /usr/local/bin/codex exec --help >/tmp/berrry-codex-exec-help.txt"
    echo "exec_help=ok"
    ;;
  smoke)
    mount_alpine
    [ -x "$CODEX_DST" ] || die "missing executable Codex install: $CODEX_DST"
    chroot "$MNT" /bin/sh -lc "$codex_env /usr/local/bin/codex --version"
    chroot "$MNT" /bin/sh -lc "$codex_env /usr/local/bin/codex exec --help | sed -n '1,20p'"
    ;;
  doctor)
    mount_alpine
    [ -x "$CODEX_DST" ] || die "missing executable Codex install: $CODEX_DST"
    chroot "$MNT" /bin/sh -lc "$codex_env /usr/local/bin/codex doctor"
    ;;
  login-status)
    mount_alpine
    [ -x "$CODEX_DST" ] || die "missing executable Codex install: $CODEX_DST"
    chroot "$MNT" /bin/sh -lc "$codex_env /usr/local/bin/codex login status"
    ;;
  login-device)
    mount_alpine
    [ -x "$CODEX_DST" ] || die "missing executable Codex install: $CODEX_DST"
    chroot "$MNT" /bin/sh -lc "$codex_env /usr/local/bin/codex login --device-auth"
    ;;
  status)
    if [ -f "$WRAP" ]; then
      sh "$WRAP" status || true
    else
      echo "wrapper=missing"
    fi
    if [ -x "$CODEX_DST" ]; then
      ls -lh "$CODEX_DST" 2>/dev/null || ls -l "$CODEX_DST"
      if [ -x "$CODEX_HOST_DST" ]; then
        ls -lh "$CODEX_HOST_DST" 2>/dev/null || ls -l "$CODEX_HOST_DST"
      else
        echo "codex_code_mode_host=missing"
        echo "code_mode=disabled-by-berrry-alpine-shell"
      fi
      echo "codex_model_default=gpt-5.5"
      echo "codex_sandbox_default=danger-full-access"
      chroot "$MNT" /bin/sh -lc "$codex_env /usr/local/bin/codex --version" || true
    else
      echo "codex=missing"
    fi
    ;;
  *)
    die "unknown action: $ACTION"
    ;;
esac
REMOTE_SH
}

mkdir -p "$ARTIFACT_DIR"

case "$ACTION" in
  install)
    require_binary
    configure_usbnet
    ssh_base "$USER@$HOST" mkdir -p "$(shq "$REMOTE_CACHE")"
    scp_base "$CODEX_BIN" "$USER@$HOST:$REMOTE_STAGE"
    remote_run | tee "$OUT"
    ;;
  smoke|doctor|login-status|login-device|status)
    configure_usbnet
    remote_run | tee "$OUT"
    ;;
  -h|--help|help)
    usage
    ;;
  *)
    usage >&2
    die "unknown action: $ACTION"
    ;;
esac
