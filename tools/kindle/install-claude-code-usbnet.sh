#!/bin/sh
set -eu
set -f

# Install Claude Code into the Kindle Alpine image.
#
# Claude Code ships no armv7 build, and its npm tarball no longer bundles
# cli.js. Same approach as the Android port (docs/claude-code-on-device.md):
# unpack the JS bundle out of the official linux-arm64 ELF and run it under
# Alpine's armv7 node with a pure-JS Bun.* shim. The bundle is plain JS, so
# the aarch64/armv7 mismatch does not matter.

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/tools/kindle/artifacts"
KNOWN_HOSTS="$ARTIFACT_DIR/kindle-usbnet-known-hosts"
USER="${KINDLE_USBNET_USER:-root}"
HOST="${KINDLE_USBNET_KINDLE_IP:-192.168.15.244}"
REMOTE_ROOT="${BERRRY_OS_ROOT:-/mnt/us/extensions/berrry-os}"
WRAP="$REMOTE_ROOT/bin/berrry-alpine-shell"
MNT="${BERRRY_ALPINE_MNT:-/var/tmp/berrry-alpine-root}"
DST="${CLAUDE_NODE_DIR:-/opt/claude-node}"
STAGE="$ARTIFACT_DIR/claude-code"
SHIM="$ROOT/vibe/claude-node/bun-shim.js"
VENDOR="$ROOT/vibe/claude-node/vendor"
RELEASES="https://downloads.claude.ai/claude-code-releases"
ACTION="${1:-install}"

usage() {
  cat <<EOF
Usage: $0 [install|fetch|status|version]

  fetch    Download the linux-arm64 release and unpack cli.js locally only.
  install  fetch (if needed) + push into the Alpine image + install the
           /usr/local/bin/claude wrapper + run --version on device.
  status   Report what is installed on the device.
  version  Print the latest published Claude Code version.

Environment:
  CLAUDE_CODE_VERSION      Pin a release. Default: whatever /latest reports.
  CLAUDE_NODE_DIR          Install dir inside the chroot. Default: $DST.
  KINDLE_USBNET_USER       SSH user. Default: root.
  KINDLE_USBNET_KINDLE_IP  SSH host. Default: 192.168.15.244.
  BERRRY_OS_ROOT           Kindle extension root. Default: $REMOTE_ROOT.
  BERRRY_ALPINE_MNT        Alpine mountpoint. Default: $MNT.

Auth is not handled here: run 'claude' in the on-device Terminal and use
/login, which prints a URL to open on another machine.
EOF
}

die() {
  echo "install-claude-code-usbnet: $*" >&2
  exit 1
}

ssh_base() {
  ssh \
    -o StrictHostKeyChecking=accept-new \
    -o UserKnownHostsFile="$KNOWN_HOSTS" \
    -o ConnectTimeout="${KINDLE_USBNET_CONNECT_TIMEOUT:-5}" \
    "$@"
}

latest_version() {
  curl -fsSL "$RELEASES/latest" || die "could not reach $RELEASES/latest"
}

fetch() {
  version="${CLAUDE_CODE_VERSION:-$(latest_version)}"
  mkdir -p "$STAGE"
  elf="$STAGE/claude-$version.elf"
  if [ ! -s "$elf" ]; then
    echo "downloading claude $version (linux-arm64)"
    curl -fsSL "$RELEASES/$version/linux-arm64/claude" -o "$elf.tmp" \
      || die "download failed for version $version"
    mv "$elf.tmp" "$elf"
  fi
  # unpack-claude.js has a bun shebang but is plain CJS; node runs it fine.
  command -v node >/dev/null 2>&1 || die "node is required on the host to unpack cli.js"
  node "$ROOT/scripts/unpack-claude.js" "$elf" "$STAGE/out" >/dev/null \
    || die "could not unpack the JS bundle from $elf"
  [ -s "$STAGE/out/cli.js" ] || die "unpack produced no cli.js"
  echo "version=$version"
  echo "cli=$STAGE/out/cli.js"
}

remote_sh() {
  ssh_base "$USER@$HOST" sh -s -- "$1" "$WRAP" "$MNT" "$DST" <<'REMOTE_SH'
set -eu
ACTION="$1"
WRAP="$2"
MNT="$3"
DST="$4"

die() { echo "remote claude installer: $*" >&2; exit 1; }
mounted() { awk -v m="$1" '$2 == m { found = 1 } END { exit found ? 0 : 1 }' /proc/mounts; }

mount_alpine() {
  [ -f "$WRAP" ] || die "missing Alpine wrapper: $WRAP"
  sh "$WRAP" mount
  mounted "$MNT" || die "Alpine did not mount at $MNT"
}

claude_env='HOME=/root PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'

case "$ACTION" in
  prepare)
    mount_alpine
    mkdir -p "$MNT$DST" "$MNT/usr/local/bin" "$MNT/root"
    echo "ready=$MNT$DST"
    ;;
  finish)
    cat > "$MNT/usr/local/bin/claude" <<EOF
#!/bin/sh
# Claude Code: JS bundle unpacked from the official linux-arm64 binary, run
# under Alpine's armv7 node with a pure-JS Bun.* shim.
CLAUDE_NODE_DIR=\${CLAUDE_NODE_DIR:-$DST}
exec node -r "\$CLAUDE_NODE_DIR/bun-shim.js" "\$CLAUDE_NODE_DIR/launch.cjs" "\$@"
EOF
    chmod 0755 "$MNT/usr/local/bin/claude"
    chroot "$MNT" /bin/sh -lc "$claude_env node --version" | sed 's/^/node=/'
    chroot "$MNT" /bin/sh -lc "$claude_env claude --version" | sed 's/^/claude=/'
    ;;
  status)
    mounted "$MNT" || { echo "alpine=unmounted"; exit 0; }
    echo "alpine=mounted"
    [ -s "$MNT$DST/cli.js" ] && echo "cli=$(wc -c < "$MNT$DST/cli.js") bytes" || echo "cli=missing"
    [ -x "$MNT/usr/local/bin/claude" ] && echo "wrapper=present" || echo "wrapper=missing"
    [ -s "$MNT/root/.claude/.credentials.json" ] && echo "auth=credentials present" || echo "auth=not logged in"
    chroot "$MNT" /bin/sh -lc "$claude_env claude --version" 2>/dev/null | sed 's/^/claude=/' || true
    ;;
  *)
    die "unknown remote action: $ACTION"
    ;;
esac
REMOTE_SH
}

case "$ACTION" in
  version)
    latest_version
    ;;
  fetch)
    fetch
    ;;
  status)
    remote_sh status
    ;;
  install)
    [ -f "$SHIM" ] || die "missing bun shim: $SHIM"
    fetch
    remote_sh prepare
    echo "pushing cli.js (this is ~22MB over usbnet)"
    ssh_base "$USER@$HOST" "cat > $MNT$DST/cli.js" < "$STAGE/out/cli.js"
    ssh_base "$USER@$HOST" "cat > $MNT$DST/launch.cjs" < "$STAGE/out/launch.cjs"
    ssh_base "$USER@$HOST" "cat > $MNT$DST/bun-shim.js" < "$SHIM"
    if [ -d "$VENDOR" ]; then
      tar -C "$ROOT/vibe/claude-node" -cf - vendor \
        | ssh_base "$USER@$HOST" "cd $MNT$DST && tar -xf -"
    fi
    remote_sh finish
    echo "next: open the Terminal app on the Kindle, run 'claude', then /login"
    ;;
  -h|--help|help)
    usage
    ;;
  *)
    usage
    exit 2
    ;;
esac
