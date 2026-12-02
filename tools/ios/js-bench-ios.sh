#!/bin/bash
# Run the JS engine benchmark (hosts/ios/JSBench) on an iOS device or simulator.
#   tools/ios/js-bench-ios.sh device "$IPAD_UDID"
#   tools/ios/js-bench-ios.sh sim    "$IOS_SIM_UDID"
# The id defaults to $IPAD_UDID / $IOS_SIM_UDID from tools/devices.env, which
# also supplies APPLE_TEAM for device signing.
# Runs three QuickJS optimization levels: Debug (-O0, what scripts/build-ios.sh ships),
# Release (-Os), Release with GCC_OPTIMIZATION_LEVEL=2. Each engine runs in its own
# test process (one -only-testing per xcodebuild) so footprint numbers are isolated.
# Results: build/jsbench-ios/<kind>-<cfg>-<engine>.log (grep JSBENCH).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
. "$ROOT/tools/devices.sh"
berrry_load_devices "$ROOT"
kind="${1:?device|sim}"
if [[ "$kind" == device ]]; then id="${2:-${IPAD_UDID:-}}"; else id="${2:-${IOS_SIM_UDID:-}}"; fi
[[ -n "$id" ]] || { echo "usage: js-bench-ios.sh device|sim <id> (or set IPAD_UDID / IOS_SIM_UDID in tools/devices.env)" >&2; exit 2; }
cd "$ROOT"
bash tools/ios/stage-js-bench.sh >/dev/null
xcodegen generate --spec hosts/ios/JSBench/project.yml >/dev/null
if [[ "$kind" == device ]]; then sdk=iphoneos; else sdk=iphonesimulator; fi
OUT="$ROOT/build/jsbench-ios"
mkdir -p "$OUT"
for variant in "Debug:" "Release:" "Release:GCC_OPTIMIZATION_LEVEL=2"; do
  cfg="${variant%%:*}"
  extra="${variant#*:}"
  tag="$cfg${extra:+-O2}"
  dd="$ROOT/build/jsbench-dd-$kind-$tag"
  xcodebuild build-for-testing -project hosts/ios/JSBench/JSBench.xcodeproj -scheme JSBench \
    -configuration "$cfg" -sdk "$sdk" -destination "id=$id" -derivedDataPath "$dd" \
    -allowProvisioningUpdates ${extra:+"$extra"} > "$OUT/$kind-$tag-build.log" 2>&1 \
    || { echo "build failed: $OUT/$kind-$tag-build.log"; exit 1; }
  for t in testJSC testQuickJS; do
    rm -rf "$OUT/$kind-$tag-$t.xcresult"
    xcodebuild test-without-building -project hosts/ios/JSBench/JSBench.xcodeproj -scheme JSBench \
      -configuration "$cfg" -sdk "$sdk" -destination "id=$id" -derivedDataPath "$dd" \
      -only-testing:JSEngineBenchTests/JSEngineBenchTests/$t \
      -resultBundlePath "$OUT/$kind-$tag-$t.xcresult" > "$OUT/$kind-$tag-$t.log" 2>&1 || true
    grep -h "^JSBENCH" "$OUT/$kind-$tag-$t.log" | sort -u || echo "no JSBENCH lines in $OUT/$kind-$tag-$t.log"
  done
done
