#!/bin/bash
# The iOS boot guard + rescue policy (app/ios/RescueHost.m) on the Mac against
# the shared engine (docs/security-modes.md, "iOS"). Builds the engine archive
# (app/mac/build-engine.sh, incremental) and tools/ios/rescue-host-test.m.
#   bash tools/ios/test-rescue-host.sh
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
qjs="$root/tools/kindle/artifacts/quickjs-2026-06-04"
engine=$(bash "$root/app/mac/build-engine.sh" arm64)
out="$root/build/ios-rescue-host-test"
mkdir -p "$out"
xcrun clang -fobjc-arc -fblocks -fwrapv -D_GNU_SOURCE -DCONFIG_VERSION='"2026-06-04"' \
  -target arm64-apple-macos14 -iquote "$qjs" -I"$root/engine" -I"$root/app/jni" -Wall \
  "$root/tools/ios/rescue-host-test.m" "$root/app/ios/RescueHost.m" "$root/app/mac/AppleHostStubs.m" "$engine" \
  -framework Foundation -o "$out/rescue-host-test"
work=$(mktemp -d "${TMPDIR:-/tmp}/rescue-host.XXXXXX")
"$out/rescue-host-test" "$work/w"
rm -rf "${work:?}"
