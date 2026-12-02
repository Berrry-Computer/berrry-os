#!/bin/sh
# Give a USB-tethered Kindle internet through this dev machine when its wifi
# is down. Runs the repo's CONNECT proxy (agents/codex/codex-proxy.js) bound to
# the Mac's USBNet address only, so nothing else on the LAN can use it. The
# Kindle needs no DNS: the proxy resolves names.
#
#   hosts/kindle/usbnet-proxy.sh            # foreground; Ctrl-C to stop
#
# On the Kindle (inside the Alpine chroot), point the agents at it:
#   export HTTPS_PROXY=http://192.168.15.201:8891 HTTP_PROXY=$HTTPS_PROXY ALL_PROXY=$HTTPS_PROXY
# claude, codex and fx (built with fx-android-zig-std-proxy.patch) honor it.
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
HOST="${KINDLE_PROXY_HOST:-192.168.15.201}"
PORT="${KINDLE_PROXY_PORT:-8891}"
exec env CODEX_PROXY_ALLOW_USBNET=1 CODEX_PROXY_HOST="$HOST" CODEX_PROXY_PORT="$PORT" node "$ROOT/agents/codex/codex-proxy.js"
