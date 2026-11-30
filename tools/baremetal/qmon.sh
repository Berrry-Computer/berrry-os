#!/bin/sh
# Send commands to the QEMU monitor of a --bg run-qemu.sh session.
#   tools/baremetal/qmon.sh 'sendkey a' 'mouse_move 10 0' 'screendump /tmp/x.png -f png'
# Each argument is one monitor command; they are sent in order.
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
SOCK="${QEMU_SOCK:-/tmp/berrry-qemu-$(id -u).sock}"
for c in "$@"; do
  printf '%s\n' "$c" | nc -U -w 1 "$SOCK" | tr -d '\r' | grep -v '^QEMU\|^(qemu)' || true
done
