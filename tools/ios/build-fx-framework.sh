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
node - "$FX_FRAMEWORK/FxEmbedded" <<'JS'
const data = require('fs').readFileSync(process.argv[2]);
const ncmds = data.readUInt32LE(16), sizeofcmds = data.readUInt32LE(20);
let end = 32 + sizeofcmds, first = data.length, off = 32;
for (let n = 0; n < ncmds; n++) {
  const cmd = data.readUInt32LE(off), size = data.readUInt32LE(off + 4);
  if (cmd === 0x19) {  // LC_SEGMENT_64
    for (let i = 0; i < data.readUInt32LE(off + 64); i++) {
      const sect = off + 72 + i * 80;
      const start = data.readUInt32LE(sect + 48);
      if (start) first = Math.min(first, start);  // zerofill sections have no file offset
    }
  }
  off += size;
}
if (first - end < 16) {
  console.error(`FxEmbedded has ${first - end} bytes of header padding; codesign would corrupt __text`);
  process.exit(1);
}
JS
git -C "$ROOT/hosts/kindle/artifacts/fx-src" show 1da8221cafc4df7893d5afd78ede6b93f1413837:LICENSE > "$FX_FRAMEWORK/.LICENSE.txt"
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
<key>CFBundleShortVersionString</key><string>0.0.20</string>
<key>MinimumOSVersion</key><string>16.0</string>
</dict></plist>
PLIST
update "$FX_FRAMEWORK/.Info.plist" "$FX_FRAMEWORK/Info.plist"
# Copies for concurrent runs (CommandFx.m: one image per run, since Fx keeps
# its state in globals): FxEmbedded2..N, each its own framework and install
# name so dyld loads it as a separate image. Keep FX_SLOTS in step with
# CommandFx.m and the frameworks listed in hosts/ios/project.yml.
FX_SLOTS=4
for slot in $(seq 2 "$FX_SLOTS"); do
  name="FxEmbedded$slot"
  copy="$ROOT/build/ios-fx-products/Debug-$FX_SDK/$name.framework"
  mkdir -p "$copy"
  cp "$FX_FRAMEWORK/FxEmbedded" "$copy/.$name"
  install_name_tool -id "@rpath/$name.framework/$name" "$copy/.$name" 2>/dev/null
  update "$copy/.$name" "$copy/$name"
  cp "$FX_FRAMEWORK/LICENSE.txt" "$copy/.LICENSE.txt"
  update "$copy/.LICENSE.txt" "$copy/LICENSE.txt"
  sed -e "s/com.berrry.fx-embedded/com.berrry.fx-embedded$slot/" -e "s#<string>FxEmbedded</string>#<string>$name</string>#g" \
    "$FX_FRAMEWORK/Info.plist" > "$copy/.Info.plist"
  update "$copy/.Info.plist" "$copy/Info.plist"
done
