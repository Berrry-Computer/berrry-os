#!/bin/bash
# BENCHMARK ONLY: copy the native curl_ios.framework (+ openssl, libssh2) from
# tools/ios/build-curl-native-framework.sh into an already built Debug-iphoneos
# Berrry.app and re-sign it, for CurlBenchmarkTests. Nothing ships it by
# default; a plain rebuild of the app drops it again.
#
#   xcodebuild build-for-testing ... -derivedDataPath build/ios
#   bash tools/ios/embed-curl-native.sh            # signs with the identity Xcode used
#   xcodebuild test-without-building -xctestrun ... \
#     -only-testing:BerrryNativeTests/CurlBenchmarkTests  (TEST_RUNNER_BERRRY_CURL_BENCH=1)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
APP="${BERRRY_APP:-$ROOT/build/ios/Build/Products/Debug-iphoneos/Berrry.app}"
XCENT="${BERRRY_XCENT:-$ROOT/build/ios/Build/Intermediates.noindex/Berrry.build/Debug-iphoneos/Berrry.build/Berrry.app.xcent}"
SRC="$ROOT/build/curl-native-products"
[[ -d "$APP" && -f "$XCENT" ]] || { echo "no built app at $APP (or $XCENT)" >&2; exit 1; }
# The identity Xcode signed the app with: its leaf certificate's SHA-1 (the
# name alone can match several keychain certificates).
leaf_sha1() {
  local dir; dir="$(mktemp -d)"
  (cd "$dir" && codesign -d --extract-certificates "$APP" >/dev/null 2>&1 && shasum -a 1 codesign0 | cut -d' ' -f1 | tr a-f A-F)
  rm -rf "${dir:?}"
}
IDENTITY="${BERRRY_SIGN_IDENTITY:-$(leaf_sha1)}"
[[ -n "$IDENTITY" ]] || { echo "cannot tell the app's signing identity; set BERRRY_SIGN_IDENTITY" >&2; exit 1; }
for name in curl_ios openssl libssh2; do
  [[ -d "$SRC/$name.framework" ]] || { echo "missing $SRC/$name.framework" >&2; exit 1; }
  rm -rf "${APP:?}/Frameworks/$name.framework"
  cp -R "$SRC/$name.framework" "$APP/Frameworks/"
  codesign --force --sign "$IDENTITY" --timestamp=none "$APP/Frameworks/$name.framework"
done
codesign --force --sign "$IDENTITY" --entitlements "$XCENT" --timestamp=none --generate-entitlement-der "$APP"
codesign --verify "$APP" && echo "embedded native curl into $APP"
