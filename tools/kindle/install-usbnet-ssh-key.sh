#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/tools/kindle/artifacts"
KNOWN_HOSTS="$ARTIFACT_DIR/kindle-usbnet-known-hosts"
USER="${KINDLE_USBNET_USER:-root}"
HOST="${KINDLE_USBNET_KINDLE_IP:-192.168.15.244}"
KEY="${1:-$HOME/.ssh/id_ed25519.pub}"
REMOTE_TMP="/tmp/berrry-usbnet-authorized-key.$$"
REMOTE_AUTH="/mnt/us/usbnetlite/etc/dropbear/authorized_keys"

if [ ! -r "$KEY" ]; then
  echo "Missing readable public key: $KEY"
  echo "Pass a public key path, or create one with:"
  echo "  ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519"
  exit 1
fi

mkdir -p "$ARTIFACT_DIR"
"$ROOT/tools/kindle/configure-usbnet-macos.sh" >/dev/null

scp \
  -o StrictHostKeyChecking=accept-new \
  -o UserKnownHostsFile="$KNOWN_HOSTS" \
  "$KEY" "$USER@$HOST:$REMOTE_TMP"

ssh \
  -o StrictHostKeyChecking=accept-new \
  -o UserKnownHostsFile="$KNOWN_HOSTS" \
  "$USER@$HOST" \
  "set -eu
mkdir -p /mnt/us/usbnetlite/etc/dropbear
touch '$REMOTE_AUTH'
while IFS= read -r key; do
  [ -n \"\$key\" ] || continue
  grep -qxF \"\$key\" '$REMOTE_AUTH' 2>/dev/null || printf '%s\n' \"\$key\" >> '$REMOTE_AUTH'
done < '$REMOTE_TMP'
chmod 0600 '$REMOTE_AUTH'
rm -f '$REMOTE_TMP'"

ssh \
  -o BatchMode=yes \
  -o StrictHostKeyChecking=accept-new \
  -o UserKnownHostsFile="$KNOWN_HOSTS" \
  "$USER@$HOST" true

echo "Installed SSH key for $USER@$HOST using $KEY"
