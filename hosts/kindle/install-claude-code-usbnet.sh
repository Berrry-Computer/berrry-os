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
ARTIFACT_DIR="$ROOT/hosts/kindle/artifacts"
KNOWN_HOSTS="$ARTIFACT_DIR/kindle-usbnet-known-hosts"
USER="${KINDLE_USBNET_USER:-root}"
HOST="${KINDLE_USBNET_KINDLE_IP:-192.168.15.244}"
REMOTE_ROOT="${BERRRY_OS_ROOT:-/mnt/us/extensions/berrry-os}"
WRAP="$REMOTE_ROOT/bin/berrry-alpine-shell"
MNT="${BERRRY_ALPINE_MNT:-/var/tmp/berrry-alpine-root}"
DST="${CLAUDE_NODE_DIR:-/opt/claude-node}"
STAGE="$ARTIFACT_DIR/claude-code"
NODE_DIR="$ROOT/agents/claude-node"
SHIM="$NODE_DIR/bun-shim.js"
VENDOR="$ROOT/agents/claude-node/vendor"
RELEASES="https://downloads.claude.ai/claude-code-releases"
ACTION="${1:-install}"
. "$ROOT/hosts/kindle/pins.sh"
PIN_NAME=claude-code-linux-arm64

usage() {
  cat <<EOF
Usage: $0 [install|fetch|status|version]

  fetch    Download the linux-arm64 release and unpack it locally only.
  install  fetch (if needed) + push into the Alpine image + install the
           /usr/local/bin/claude wrapper + run --version on device.
  status   Report what is installed on the device.
  version  Print the pinned version and the latest published one.

The release is pinned (version + sha256) in hosts/kindle/pins.txt; a download
whose sha256 differs is refused.

Environment:
  CLAUDE_CODE_VERSION      Use another release than the pin. Needs
                           CLAUDE_CODE_SHA256 (its linux-arm64 ELF sha256,
                           from that release's manifest.json) as well.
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
  pinned="$(pin_field "$PIN_NAME" 2)"
  version="${CLAUDE_CODE_VERSION:-$pinned}"
  [ -n "$version" ] || die "no pinned version for $PIN_NAME in $PINS_FILE"
  if [ "$version" = "$pinned" ] && [ -z "${CLAUDE_CODE_SHA256:-}" ]; then
    want="$(pin_field "$PIN_NAME" 3)"
  else
    want="${CLAUDE_CODE_SHA256:-}"
    [ -n "$want" ] || die "CLAUDE_CODE_VERSION=$version is not the pin ($pinned): set CLAUDE_CODE_SHA256 too"
  fi
  case "$version" in *[!0-9A-Za-z.-]*|"") die "bad version: $version" ;; esac
  mkdir -p "$STAGE"
  elf="$STAGE/claude-$version.elf"
  if [ ! -s "$elf" ]; then
    echo "downloading claude $version (linux-arm64)"
    curl -fsSL "$RELEASES/$version/linux-arm64/claude" -o "$elf.tmp" \
      || die "download failed for version $version"
    pin_verify "claude $version" "$elf.tmp" "$want" || { rm -f "$elf.tmp"; die "refusing claude $version"; }
    mv "$elf.tmp" "$elf"
  fi
  # A cached ELF is checked too: the cache is just a directory.
  pin_verify "claude $version" "$elf" "$want" || die "refusing cached $elf"
  # unpack-claude.js has a bun shebang but is plain CJS; node runs it fine.
  command -v node >/dev/null 2>&1 || die "node is required on the host to unpack cli.js"
  rm -rf "$STAGE/out"
  node "$ROOT/scripts/unpack-claude.js" "$elf" "$STAGE/out" >/dev/null \
    || die "could not unpack the JS bundle from $elf"
  [ -s "$STAGE/out/bundle/cli" ] || [ -s "$STAGE/out/cli.js" ] || die "unpack produced no bundle"
  echo "version=$version"
  echo "out=$STAGE/out"
}

remote_sh() {
  # ssh joins its arguments into one remote command line: quote each one.
  ssh_base "$USER@$HOST" sh -s -- "$(shq "$1")" "$(shq "$WRAP")" "$(shq "$MNT")" "$(shq "$DST")" <<'REMOTE_SH'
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
# Online via hosts/kindle/usbnet-proxy.sh: node fetch honors HTTPS_PROXY only
# with NODE_USE_ENV_PROXY=1 (node >= 24), which must be set before startup.
[ -n "\$HTTPS_PROXY\$https_proxy" ] && export NODE_USE_ENV_PROXY=1
exec node -r "\$CLAUDE_NODE_DIR/bun-shim.js" "\$CLAUDE_NODE_DIR/launch.cjs" "\$@"
EOF
    chmod 0755 "$MNT/usr/local/bin/claude"
    chroot "$MNT" /bin/sh -lc "$claude_env node --version" | sed 's/^/node=/'
    chroot "$MNT" /bin/sh -lc "$claude_env claude --version" | sed 's/^/claude=/'
    ;;
  status)
    mounted "$MNT" || { echo "alpine=unmounted"; exit 0; }
    echo "alpine=mounted"
    if [ -s "$MNT$DST/bundle/cli" ]; then echo "bundle=$(ls "$MNT$DST/bundle" | wc -l) files"
    elif [ -s "$MNT$DST/cli.js" ]; then echo "cli=$(wc -c < "$MNT$DST/cli.js") bytes"
    else echo "cli=missing"; fi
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
    echo "pinned=$(pin_field "$PIN_NAME" 2)"
    echo "latest=$(latest_version)"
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
    # launch.cjs and the shims come from the repo, the bundle from the ELF.
    # 2.1.28x+ is a code-split bundle/ (2.1.302 55MB, 2.1.337 87MB); older
    # releases a single cli.js.
    # The remote shell re-parses these lines, so the paths go in quoted.
    case "$MNT$DST" in /?*/?*) ;; *) die "refusing install dir '$MNT$DST'" ;; esac
    RDST="$(shq "$MNT$DST")"
    ssh_base "$USER@$HOST" "rm -rf -- $RDST/bundle $RDST/cli.js"
    if [ -d "$STAGE/out/bundle" ]; then
      echo "pushing bundle/ ($(du -sh "$STAGE/out/bundle" | cut -f1) over usbnet)"
      tar -C "$STAGE/out" -cf - bundle | ssh_base "$USER@$HOST" "cd $RDST && tar -xf -"
    else
      echo "pushing cli.js (~22MB over usbnet)"
      ssh_base "$USER@$HOST" "cat > $RDST/cli.js" < "$STAGE/out/cli.js"
    fi
    for f in launch.cjs bun-shim.js bun-ant.js; do
      ssh_base "$USER@$HOST" "cat > $RDST/$f" < "$NODE_DIR/$f"
    done
    if [ -d "$VENDOR" ]; then
      tar -C "$ROOT/agents/claude-node" -cf - vendor \
        | ssh_base "$USER@$HOST" "cd $RDST && tar -xf -"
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
