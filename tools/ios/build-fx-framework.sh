#!/bin/bash
# Embedded headless Fx framework for the app and BerrryFx test scheme.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
bash "$ROOT/tools/ios/fetch-fx-dependencies.sh"
FX_SDK="${1:-iphonesimulator}"
case "$FX_SDK" in
  iphonesimulator) FX_MODE=embedded-simulator ;;
  iphoneos) FX_MODE=embedded-ios ;;
  *) echo 'Expected iphonesimulator or iphoneos' >&2; exit 2 ;;
esac
bash "$ROOT/tools/ios/probe-fx-native.sh" "$FX_MODE"
FX_FRAMEWORK="$ROOT/build/ios-fx-products/Debug-$FX_SDK/FxEmbedded.framework"
mkdir -p "$FX_FRAMEWORK"
cp "$ROOT/build/ios-fx-native-probe/lib/libfx-embedded.dylib" "$FX_FRAMEWORK/FxEmbedded"
git -C "$ROOT/tools/kindle/artifacts/fx-src" show 14f00f6be246789496f987317cc5af28b81aad16:LICENSE > "$FX_FRAMEWORK/LICENSE.txt"
for symbol in berrry_fx_run berrry_fx_run_cancellable berrry_fx_cancel_ask berrry_fx_interrupt_probe berrry_fx_network_probe berrry_fx_connect_probe berrry_fx_unix_connect_probe; do
  nm -gU "$FX_FRAMEWORK/FxEmbedded" | grep -E "[[:space:]]_${symbol}$" >/dev/null
done
cat > "$FX_FRAMEWORK/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.berrry.fx-embedded</string>
<key>CFBundleExecutable</key><string>FxEmbedded</string>
<key>CFBundleName</key><string>FxEmbedded</string>
<key>CFBundlePackageType</key><string>FMWK</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>0.4.5</string>
<key>MinimumOSVersion</key><string>16.0</string>
</dict></plist>
PLIST
