#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/tools/kindle/artifacts"
BUNDLE_ROOT="$ARTIFACT_DIR/berrry-os-extension"
EXT="$BUNDLE_ROOT/extensions/berrry-os"

"$ROOT/tools/kindle/build-berrry-js-runner.sh" >/dev/null
BOOKLET_JAR="$("$ROOT/tools/kindle/build-berrry-booklet.sh")"

case "$EXT" in
  "$ARTIFACT_DIR"/berrry-os-extension/extensions/berrry-os)
    rm -rf "$EXT"
    ;;
  *)
    echo "refusing to clean unexpected extension path: $EXT" >&2
    exit 1
    ;;
esac

mkdir -p \
  "$EXT/alpine" \
  "$EXT/bin" \
  "$EXT/cache" \
  "$EXT/lib" \
  "$EXT/fonts" \
  "$EXT/data" \
  "$EXT/reports" \
  "$EXT/state"

cp "$ROOT/tools/kindle/berrry-os-menu.json" "$EXT/menu.json"
cp "$ROOT/tools/kindle/berrry-alpine-shell" "$EXT/bin/berrry-alpine-shell"
cp "$ROOT/tools/kindle/berrry-codex-shell" "$EXT/bin/berrry-codex-shell"
cp "$ROOT/tools/kindle/berrry-claude-shell" "$EXT/bin/berrry-claude-shell"
cp "$ROOT/tools/kindle/berrry-os-kual.sh" "$EXT/bin/berrry-os.sh"
cp "$ROOT/tools/kindle/berrry-os-control.sh" "$EXT/bin/berrry-os-control.sh"
cp "$BOOKLET_JAR" "$EXT/bin/BerrryBooklet.jar"
cp "$ARTIFACT_DIR/berrry-js-runner" "$EXT/bin/berrry-js-runner"
cp "$ROOT/testbed/fonts/DroidSansMono.ttf" "$EXT/fonts/mono.ttf"

SRC_ROOT="$ROOT/vibe/android/eink/minimal_phone"
for rel in $(cd "$SRC_ROOT" && find apps controls dev widgets lib data -name '*.js' -type f | sort); do
  mkdir -p "$EXT/$(dirname "$rel")"
  cp "$SRC_ROOT/$rel" "$EXT/$rel"
done

if [ -d "$ROOT/vibe/data" ]; then
  cp -R "$ROOT/vibe/data/." "$EXT/data/"
fi

chmod 0755 \
  "$EXT/bin/berrry-alpine-shell" \
  "$EXT/bin/berrry-codex-shell" \
  "$EXT/bin/berrry-claude-shell" \
  "$EXT/bin/berrry-os.sh" \
  "$EXT/bin/berrry-os-control.sh" \
  "$EXT/bin/berrry-js-runner"
rm -f \
  "$EXT/reports/berrry-os-last.txt" \
  "$EXT/reports/berrry-os-report.txt" \
  "$EXT/reports/berrry-os-last.pgm" \
  "$EXT/state/home.json" \
  "$EXT/state/notes.json" \
  "$EXT/state/clock-app.json" \
  "$EXT/state/stopwatch.json" \
  "$EXT/state/files.json" \
  "$EXT/state/terminal.json" \
  "$EXT/state/terminal-codex.json" \
  "$EXT/state/clock.json" \
  "$EXT/state/date.json"

{
  echo "Berrry OS Kindle extension"
  date -u
  git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || echo unknown
} > "$EXT/VERSION"

echo "$EXT"
