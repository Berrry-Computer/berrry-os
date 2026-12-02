#!/bin/sh
set -eu
set -f

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/hosts/kindle/artifacts"
FX_BIN="$ARTIFACT_DIR/fx-armv7/fx"
TEMPLATE="$ROOT/hosts/kindle/fx-usbms-push-list.txt"
MANIFEST="$ARTIFACT_DIR/kindle-push-list.txt"
PUSH_APP="$ARTIFACT_DIR/BerrryKindlePush.app"

die() {
  echo "prepare-fx-usbms: $*" >&2
  exit 1
}

if [ ! -s "$FX_BIN" ]; then
  "$ROOT/hosts/kindle/build-fx-armv7.sh" build
fi

EXT="$("$ROOT/hosts/kindle/build-berrry-os-extension.sh")"
[ -s "$EXT/cache/fx-armv7" ] || die "extension bundle is missing cache/fx-armv7"

"$ROOT/hosts/kindle/build-berrry-kindle-push.sh" >/dev/null
cp "$TEMPLATE" "$MANIFEST"

while IFS= read -r line; do
  case "$line" in
    ""|\#*) continue ;;
  esac
  src="${line%% -> *}"
  [ "$src" != "$line" ] || die "invalid manifest line: $line"
  [ -s "$ROOT/$src" ] || die "missing staged source: $src"
done < "$MANIFEST"

echo "Prepared the Fx USB-storage deployment:"
echo "  app=$PUSH_APP"
echo "  manifest=$MANIFEST"
echo "  extension=$EXT"
echo
echo "Next:"
echo "  1. Put the Kindle in USB storage mode and reconnect it."
echo "  2. Run: open '$PUSH_APP'"
echo "  3. Confirm kindle-push-log.txt reports 9 successful copies."
echo "  4. Eject/unplug, reopen KUAL, then launch Berrry OS > Apps > Fx Terminal."
