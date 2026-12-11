#!/bin/bash
# ANGLE (OpenGL ES 3 over Metal) from source, for the Mac host's app GL layers
# (env.layers.gl; docs/mac-berrry-os.md, M5). Pinned to the ANGLE revision
# Chromium 156.0.8078.129 uses (its DEPS angle_revision). Current Chromium
# builds (Electron 4x, CEF 15x) link ANGLE statically, so there is no prebuilt
# libEGL/libGLESv2 pair of this revision to take.
#
#   scripts/build-angle.sh            sync (first run: ~3-5 GB, a few minutes) + build both arches
#   scripts/build-angle.sh arm64      one arch
#
# Metal backend only (no Vulkan, SwiftShader, desktop GL, tests). Output:
#
#   build/angle/<rev12>/{arm64,x86_64,universal}/{libEGL,libGLESv2}.dylib
#   build/angle/<rev12>/include/  LICENSE  VERSION      build/angle/current -> <rev12>
#
# install names @rpath/lib*.dylib, ad-hoc signed. Idempotent: an arch whose
# dylibs exist is skipped. Source + depot_tools live in build/angle-src/.
# NOTICE.md lists ANGLE.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ANGLE_REV=71dd013cb359b0e2847e4ae21f3a31248ced7085   # chromium 156.0.8078.129 DEPS
REV12=${ANGLE_REV:0:12}
SRC="$ROOT/build/angle-src"
OUT="$ROOT/build/angle/$REV12"
ARCHES=("$@"); (( ${#ARCHES[@]} )) || ARCHES=(arm64 x86_64)

need=()
for a in "${ARCHES[@]}"; do [[ -f "$OUT/$a/libGLESv2.dylib" ]] || need+=("$a"); done
if (( ${#need[@]} )); then
  mkdir -p "$SRC"
  [[ -d "$SRC/depot_tools" ]] || git clone -q --depth 1 https://chromium.googlesource.com/chromium/tools/depot_tools.git "$SRC/depot_tools"
  export PATH="$SRC/depot_tools:$PATH" DEPOT_TOOLS_METRICS=0
  if [[ ! -d "$SRC/angle/.git" ]]; then
    git init -q "$SRC/angle"
    git -C "$SRC/angle" remote add origin https://chromium.googlesource.com/angle/angle
  fi
  if [[ "$(git -C "$SRC/angle" rev-parse HEAD 2>/dev/null)" != "$ANGLE_REV" ]]; then
    git -C "$SRC/angle" fetch -q --depth 1 origin "$ANGLE_REV"
    git -C "$SRC/angle" checkout -q FETCH_HEAD
    rm -f "$SRC/angle/.synced"
  fi
  cd "$SRC/angle"
  if [[ ! -f .synced ]]; then
    [[ -f .gclient ]] || python3 scripts/bootstrap.py
    gclient sync --no-history --shallow -j 8
    touch .synced
  fi
  for a in "${need[@]}"; do
    cpu=$a; [[ $a == x86_64 ]] && cpu=x64
    dir="out/berrry-$a"
    gn gen "$dir" --args="is_debug=false is_component_build=false target_cpu=\"$cpu\"
      symbol_level=0 strip_debug_info=true
      angle_enable_metal=true angle_enable_vulkan=false angle_enable_swiftshader=false
      angle_enable_gl=false angle_enable_null=false angle_enable_wgpu=false
      angle_build_tests=false angle_has_frame_capture=false angle_enable_trace=false
      mac_deployment_target=\"14.0\""
    ninja -C "$dir" libEGL libGLESv2
    mkdir -p "$OUT/$a"
    for lib in libEGL libGLESv2; do
      cp "$dir/$lib.dylib" "$OUT/$a/$lib.dylib"
      chmod u+w "$OUT/$a/$lib.dylib"
      install_name_tool -id "@rpath/$lib.dylib" "$OUT/$a/$lib.dylib" 2>/dev/null
      strip -x "$OUT/$a/$lib.dylib" 2>/dev/null || true
      codesign --force --sign - "$OUT/$a/$lib.dylib" >/dev/null 2>&1
    done
  done
  rm -rf "$OUT/include"; cp -R "$SRC/angle/include" "$OUT/include"
  cp "$SRC/angle/LICENSE" "$OUT/LICENSE"
  printf 'angle %s (chromium 156.0.8078.129)\n' "$ANGLE_REV" > "$OUT/VERSION"
fi
if [[ -f "$OUT/arm64/libGLESv2.dylib" && -f "$OUT/x86_64/libGLESv2.dylib" ]]; then
  mkdir -p "$OUT/universal"
  for lib in libEGL libGLESv2; do
    if [[ ! -f "$OUT/universal/$lib.dylib" || "$OUT/arm64/$lib.dylib" -nt "$OUT/universal/$lib.dylib" ]]; then
      lipo -create "$OUT/arm64/$lib.dylib" "$OUT/x86_64/$lib.dylib" -output "$OUT/universal/$lib.dylib"
      codesign --force --sign - "$OUT/universal/$lib.dylib" >/dev/null 2>&1
    fi
  done
fi
ln -sfn "$REV12" "$ROOT/build/angle/current"
echo "$OUT"
