#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/tools/kindle/artifacts"
BUNDLE_ROOT="$ARTIFACT_DIR/berrry-os-extension"
EXT="$BUNDLE_ROOT/extensions/berrry-os"

"$ROOT/tools/kindle/build-berrry-js-runner.sh" >/dev/null

mkdir -p \
  "$EXT/bin" \
  "$EXT/lib" \
  "$EXT/apps/system/home_launcher@full+scroll__columns~int" \
  "$EXT/apps/time/clock@full" \
  "$EXT/apps/time/stopwatch@full" \
  "$EXT/widgets/display/clock@small__format~str" \
  "$EXT/widgets/display/date@small__format~str" \
  "$EXT/reports" \
  "$EXT/state"

cp "$ROOT/tools/kindle/berrry-os-menu.json" "$EXT/menu.json"
cp "$ROOT/tools/kindle/berrry-os-kual.sh" "$EXT/bin/berrry-os.sh"
cp "$ARTIFACT_DIR/berrry-js-runner" "$EXT/bin/berrry-js-runner"
cp "$ROOT/vibe/android/eink/minimal_phone/lib/_stdlib.js" "$EXT/lib/_stdlib.js"
cp "$ROOT/vibe/android/eink/minimal_phone/lib/_android.js" "$EXT/lib/_android.js"
cp "$ROOT/vibe/android/eink/minimal_phone/apps/system/home_launcher@full+scroll__columns~int/index.js" "$EXT/apps/system/home_launcher@full+scroll__columns~int/index.js"
cp "$ROOT/vibe/android/eink/minimal_phone/apps/time/clock@full/index.js" "$EXT/apps/time/clock@full/index.js"
cp "$ROOT/vibe/android/eink/minimal_phone/apps/time/stopwatch@full/index.js" "$EXT/apps/time/stopwatch@full/index.js"
cp "$ROOT/vibe/android/eink/minimal_phone/widgets/display/clock@small__format~str/index.js" "$EXT/widgets/display/clock@small__format~str/index.js"
cp "$ROOT/vibe/android/eink/minimal_phone/widgets/display/date@small__format~str/index.js" "$EXT/widgets/display/date@small__format~str/index.js"

SRC_ROOT="$ROOT/vibe/android/eink/minimal_phone"
for rel in $(cd "$SRC_ROOT" && find apps controls dev -name icon.js -type f | sort); do
  mkdir -p "$EXT/$(dirname "$rel")"
  cp "$SRC_ROOT/$rel" "$EXT/$rel"
done

chmod 0755 "$EXT/bin/berrry-os.sh" "$EXT/bin/berrry-js-runner"
rm -f \
  "$EXT/reports/berrry-os-last.txt" \
  "$EXT/reports/berrry-os-report.txt" \
  "$EXT/reports/berrry-os-last.pgm" \
  "$EXT/state/home.json" \
  "$EXT/state/clock-app.json" \
  "$EXT/state/stopwatch.json" \
  "$EXT/state/clock.json" \
  "$EXT/state/date.json"

{
  echo "Berrry OS Kindle extension"
  date -u
  git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || echo unknown
} > "$EXT/VERSION"

echo "$EXT"
