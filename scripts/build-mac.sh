#!/bin/bash
# Build Berrry OS for the Mac (docs/mac-berrry-os.md, M1): an AppKit shell
# (hosts/mac/) around the shared Apple runtime (hosts/ios/Runtime.m) and the
# engine (hosts/mac/build-engine.sh), as build/mac/Berrry.app. Plain clang, no
# Xcode project. arm64 only for now (universal is M4).
#
#   scripts/build-mac.sh            build
#   scripts/build-mac.sh --run      build, then open it (open -n)
#
# Dev layout (M1): the app runs the widgets straight from this checkout
# (os, hot reload on) and keeps its data and
# state in build/mac/home/. Both paths are written into Info.plist
# (BerrryWidgetRoot, BerrryDocuments); BERRRY_WIDGET_ROOT / BERRRY_DOCUMENTS
# override them at launch. Nothing goes to ~ or /Applications.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
ARCH=arm64
MIN_MACOS=14.0
QJS=hosts/kindle/artifacts/quickjs-2026-06-04
# BERRRY_MAC_OUT: another output dir (relative to the repo), so a flavor
# (BERRRY_WINE=1 for scripts/build-app.sh) does not replace the dev app.
OUT=${BERRRY_MAC_OUT:-build/mac}
APP="$OUT/Berrry.app"
run=0
[[ "${1:-}" == --run ]] && run=1

engine=$(BERRRY_MAC_MIN=$MIN_MACOS bash hosts/mac/build-engine.sh "$ARCH")

mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$OUT/home/data" "$OUT/home/state"
# Fonts: the same staged set as the iOS app (Inter, mono, symbols, emoji, CJK).
fonts="$APP/Contents/Resources/fonts"
if [[ ! -f "$fonts/fallback.conf" || tools/ios/prepare-font-resources.mjs -nt "$fonts/fallback.conf" ]]; then
  node tools/ios/prepare-font-resources.mjs "$fonts" >&2
fi

# The shell + the shared runtime. BERRRY_MAC selects the Mac branches in
# Runtime.m (identity, capabilities, the forkpty terminal, mouse thresholds).
CFLAGS=(-target "$ARCH-apple-macos$MIN_MACOS" -O2 -g -fobjc-arc -fblocks -fwrapv -D_GNU_SOURCE
  '-DCONFIG_VERSION="2026-06-04"' -DBERRRY_MAC=1
  -iquote "$QJS" -Iengine -Iengine/layers -Ihosts/android/jni -Wall -Wno-unused-function)
# App GL (env.layers.gl, M5): ANGLE from scripts/build-angle.sh, weak-linked so
# the same binary runs in an export that leaves the dylibs out (appGl false
# there). Without a built ANGLE the app has no GL at all (AppleHostStubs.m).
ANGLE="$ROOT/build/angle/current"
GL_SRC=() GL_LINK=()
if [[ "${BERRRY_ANGLE:-1}" != 0 && -f "$ANGLE/$ARCH/libGLESv2.dylib" && -f "$ANGLE/include/GLES3/gl3.h" ]]; then
  GL_SRC=(hosts/mac/LayerGLAngle.m engine/layers/gles/layer_app_gl.c)
  CFLAGS+=(-I"$ANGLE/include")
  GL_LINK=(-Wl,-weak_library,"$ANGLE/$ARCH/libEGL.dylib" -Wl,-weak_library,"$ANGLE/$ARCH/libGLESv2.dylib"
    -Wl,-rpath,@executable_path/../Frameworks)
else
  echo "build-mac: no ANGLE in build/angle (scripts/build-angle.sh): env.layers.gl off" >&2
fi
# Wine (BERRRY_WINE=1, docs/berrry-wine.md): the wasm2c guest as a static
# library (tools/wine/build-wine-mac.sh), force-loaded so its strong
# berrry_wine_install replaces Runtime.m's weak no-op. Its GPU stream executor
# runs on ANGLE's GL worker (LayerGLAngle.m) when ANGLE is built, else on the
# CPU (gps_soft.c; -framework OpenGL only resolves gps_gles.c's symbols).
# MacPCM.m is the native PCM sink for its mixer (BERRRY_MUTE=1 keeps it shut).
WINE_SRC=() WINE_LINK=()
if [[ "${BERRRY_WINE:-0}" == 1 ]]; then
  glinc=()
  if (( ${#GL_SRC[@]} )); then glinc=("$ANGLE/include"); fi
  wine_lib=$(bash tools/wine/build-wine-mac.sh "$ARCH" ${glinc[@]+"${glinc[@]}"})
  WINE_SRC=(hosts/mac/MacPCM.m)
  WINE_LINK=(-Wl,-force_load,"$wine_lib" -framework AVFoundation)
  if (( ! ${#GL_SRC[@]} )); then WINE_LINK+=(-framework OpenGL); fi
fi
# BERRRY_TERMINAL=0 (scripts/build-app.sh, a manifest without
# features.terminal): no forkpty terminal, terminal.run or login-shell/agent
# support (MacAgents.m, hosts/pty_posix.c), so the binary has no fork/exec;
# AppleHostStubs.m answers for MacAgents.h. Default 1: the full OS.
TERM_SRC=(hosts/mac/MacAgents.m hosts/pty_posix.c)
if [[ "${BERRRY_TERMINAL:-1}" == 0 ]]; then
  TERM_SRC=()
  CFLAGS+=(-DBERRRY_TERMINAL=0)
fi
xcrun clang "${CFLAGS[@]}" \
  hosts/mac/MacMain.m hosts/mac/BerrryMacView.m hosts/mac/MacServices.m hosts/mac/MacDriver.m hosts/mac/AppleHostStubs.m \
  hosts/ios/Runtime.m hosts/ios/RescueHost.m hosts/ios/LayerPresenter.m ${TERM_SRC[@]+"${TERM_SRC[@]}"} ${GL_SRC[@]+"${GL_SRC[@]}"} \
  ${WINE_SRC[@]+"${WINE_SRC[@]}"} "$engine" \
  -framework AppKit -framework QuartzCore -framework CoreVideo -framework IOKit -framework IOSurface -framework Foundation -lsqlite3 \
  ${GL_LINK[@]+"${GL_LINK[@]}"} ${WINE_LINK[@]+"${WINE_LINK[@]}"} -o "$APP/Contents/MacOS/Berrry"
rm -rf "$APP/Contents/Frameworks"
if (( ${#GL_SRC[@]} )); then
  mkdir -p "$APP/Contents/Frameworks"
  cp "$ANGLE/$ARCH/libEGL.dylib" "$ANGLE/$ARCH/libGLESv2.dylib" "$APP/Contents/Frameworks/"
fi

plist="$APP/Contents/Info.plist"
cat > "$plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleExecutable</key><string>Berrry</string>
  <key>CFBundleIdentifier</key><string>com.berrry.os.mac.dev</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>Berrry</string>
  <key>CFBundleDisplayName</key><string>Berrry</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.productivity</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
  <key>NSSupportsAutomaticTermination</key><false/>
  <key>NSSupportsSuddenTermination</key><false/>
</dict>
</plist>
EOF
plutil -replace CFBundleVersion -string "$(git rev-list --count HEAD 2>/dev/null || echo 1)" "$plist"
plutil -replace CFBundleShortVersionString -string "$(git describe --tags --always 2>/dev/null | sed 's/^v//' | grep -E '^[0-9.]+$' || echo 0.1)" "$plist"
plutil -replace BerrryWidgetRoot -string "$ROOT/os" "$plist"
plutil -replace BerrryDocuments -string "$ROOT/$OUT/home" "$plist"

# Ad-hoc signature: runs on this Mac only (Developer ID is M4).
codesign --force --sign - "$APP" >/dev/null 2>&1
echo "built $APP"
if (( run )); then open -n "$APP"; fi
