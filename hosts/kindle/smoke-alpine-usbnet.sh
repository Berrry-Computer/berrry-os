#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/hosts/kindle/artifacts"
OUT="$ARTIFACT_DIR/kindle-alpine-smoke.txt"
REPORT="$ARTIFACT_DIR/berrry-os-last.txt"
KNOWN_HOSTS="$ARTIFACT_DIR/kindle-usbnet-known-hosts"
USER="${KINDLE_USBNET_USER:-root}"
HOST="${KINDLE_USBNET_KINDLE_IP:-192.168.15.244}"
WRAP="/mnt/us/extensions/berrry-os/bin/berrry-alpine-shell"
MNT="/var/tmp/berrry-alpine-root"

mkdir -p "$ARTIFACT_DIR"

fail() {
  echo "[alpine-smoke] FAIL: $*" >&2
  [ -f "$OUT" ] && tail -n 120 "$OUT" >&2 || true
  [ -f "$REPORT" ] && tail -n 80 "$REPORT" >&2 || true
  exit 1
}

ssh_kindle() {
  ssh \
    -o StrictHostKeyChecking=accept-new \
    -o UserKnownHostsFile="$KNOWN_HOSTS" \
    "$USER@$HOST" \
    "$@"
}

expect_out() {
  needle="$1"
  if ! grep -F "$needle" "$OUT" >/dev/null 2>&1; then
    fail "missing '$needle' in $OUT"
  fi
}

expect_report() {
  needle="$1"
  if ! grep -F "$needle" "$REPORT" >/dev/null 2>&1; then
    fail "missing '$needle' in $REPORT"
  fi
}

"$ROOT/hosts/kindle/configure-usbnet-macos.sh" >/dev/null
"$ROOT/hosts/kindle/control-berrry-os-usbnet.sh" stop >/dev/null 2>&1 || true
"$ROOT/hosts/kindle/install-berrry-os-usbnet.sh" --install-only >/dev/null

ssh_kindle "
set -eu
trap 'sh $WRAP unmount >/dev/null 2>&1 || true' EXIT INT TERM
sh $WRAP unmount
sh $WRAP status
sh $WRAP mount
chroot $MNT /bin/sh -lc '
  printf workspace_cwd=; cd /workspace && pwd
  test -f /workspace/menu.json
  test -d /workspace/apps
  test -d /kindle/documents
  printf alpine_release=; cat /etc/alpine-release
  printf arch=; uname -m
  printf node=; node --version
  printf npm=; npm --version
  printf rg=; rg --version | sed -n 1p
  printf git=; git --version
  printf curl=; curl --version | sed -n 1p
  printf jq=; jq --version
  printf fd=; fd --version
  printf tmux=; tmux -V
'
sh $WRAP unmount
sh $WRAP status
" > "$OUT"

expect_out "alpine_release=3.24.1"
expect_out "workspace=/mnt/us/extensions/berrry-os -> /workspace"
expect_out "kindle_storage=/mnt/us -> /kindle"
expect_out "workspace_cwd=/workspace"
expect_out "arch=armv7l"
expect_out "node=v24.18.1"
expect_out "npm=11.12.1"
expect_out "rg=ripgrep 15.1.0"
expect_out "git=git version 2.54.0"
expect_out "jq=jq-1.8.1"
expect_out "fd=fd 10.2.0"
expect_out "tmux=tmux "
expect_out "rootfs=not-mounted"

"$ROOT/hosts/kindle/control-berrry-os-usbnet.sh" restart terminal >/dev/null
expect_report "term_start id=0 ok=1"
expect_report "shell=/mnt/us/extensions/berrry-os/bin/berrry-alpine-shell"

ssh_kindle "
ps w | grep -F '/bin/bash -l' | grep -v grep >/dev/null
mount | grep -F ' $MNT ' >/dev/null
" || fail "live Terminal did not enter Alpine bash"

echo "[alpine-smoke] PASS Alpine chroot tools and live Terminal launch"
