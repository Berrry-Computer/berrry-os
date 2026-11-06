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
# Replace a framework file only when its bytes change: a new mtime makes Xcode
# copy and re-sign the framework into the app on every build.
update() { if cmp -s "$1" "$2"; then rm "$1"; else mv "$1" "$2"; fi; }
cp "$ROOT/build/ios-fx-native-probe/lib/libfx-embedded.dylib" "$FX_FRAMEWORK/.FxEmbedded"
update "$FX_FRAMEWORK/.FxEmbedded" "$FX_FRAMEWORK/FxEmbedded"
# Xcode re-signs the framework by inserting LC_CODE_SIGNATURE (16 bytes) after
# the load commands; with no header padding that write lands on __text and the
# first Fx call dies with SIGILL on hardware.
python3 - "$FX_FRAMEWORK/FxEmbedded" <<'PY'
import struct, sys
data = open(sys.argv[1], 'rb').read()
ncmds, sizeofcmds = struct.unpack_from('<II', data, 16)
end, first, off = 32 + sizeofcmds, len(data), 32
for _ in range(ncmds):
    cmd, size = struct.unpack_from('<II', data, off)
    if cmd == 0x19:  # LC_SEGMENT_64
        for i in range(struct.unpack_from('<I', data, off + 64)[0]):
            sect = off + 72 + i * 80
            start = struct.unpack_from('<I', data, sect + 48)[0]
            if start:  # zerofill sections have no file offset
                first = min(first, start)
    off += size
if first - end < 16:
    sys.exit(f'FxEmbedded has {first - end} bytes of header padding; codesign would corrupt __text')
PY
git -C "$ROOT/tools/kindle/artifacts/fx-src" show 1a070af32cdfaf8cd0da6de3dc7f053302828b17:LICENSE > "$FX_FRAMEWORK/.LICENSE.txt"
update "$FX_FRAMEWORK/.LICENSE.txt" "$FX_FRAMEWORK/LICENSE.txt"
for symbol in berrry_fx_run berrry_fx_run_cancellable berrry_fx_cancel_ask berrry_fx_interrupt_probe berrry_fx_network_probe berrry_fx_connect_probe berrry_fx_unix_connect_probe; do
  nm -gU "$FX_FRAMEWORK/FxEmbedded" | grep -E "[[:space:]]_${symbol}$" >/dev/null
done
cat > "$FX_FRAMEWORK/.Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.berrry.fx-embedded</string>
<key>CFBundleExecutable</key><string>FxEmbedded</string>
<key>CFBundleName</key><string>FxEmbedded</string>
<key>CFBundlePackageType</key><string>FMWK</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>0.0.14</string>
<key>MinimumOSVersion</key><string>16.0</string>
</dict></plist>
PLIST
update "$FX_FRAMEWORK/.Info.plist" "$FX_FRAMEWORK/Info.plist"
