#!/usr/bin/env bash
# Open every app in the iOS runtime on the Mac host (tools/ios/app-sweep.m),
# one process per app, and collect a PNG, the log and a summary line for each.
# Needs build/ios-resources (scripts/build-ios.sh stages it).
# Usage: tools/ios/app-sweep.sh [out_dir] [spec...]
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
out=${1:-$root/build/ios-app-sweep}; shift || true
qjs=$root/tools/kindle/artifacts/quickjs-2026-06-04
bin=$root/build/ios-app-sweep-bin
mkdir -p "$out"
xcrun clang -fobjc-arc -fblocks -fwrapv -D_GNU_SOURCE -DCONFIG_VERSION='"2026-06-04"' \
  -I"$qjs" -I"$root/engine" -I"$root/app/jni" "$root/tools/ios/app-sweep.m" \
  "$root"/engine/{util,modules,raster,canvas,canvas_ext,terminal,input,env,fs,widgets,state,runtime,layers_env}.c \
  "$root"/engine/layers/{layer_model,layer_cpu,layer_gpu_none,layer_scene}.c \
  "$qjs"/{quickjs.c,libregexp.c,libunicode.c,cutils.c,dtoa.c} \
  -framework Foundation -o "$bin"

apps=$root/vibe/android/eink/minimal_phone/apps
if [ $# -eq 0 ]; then
  set -- $(cd "$apps" && find . -name index.js -path '*@full*' | sed -E 's#^\./##; s#/index\.js$##' |
    awk -F/ '{ n=$NF; sub(/\+.*/, "", n); sub(/__.*/, "", n); print "app." n "()" }' | sort -u)
fi
summary=$out/summary.txt; : > "$summary"
for spec in "$@"; do
  name=${spec%()}
  docs=$(mktemp -d "${TMPDIR:-/tmp}/berrry-sweep.XXXXXX"); mkdir -p "$docs/data" "$docs/state"
  rc=0
  timeout 20 "$bin" "$root/build/ios-resources" "$docs" "$spec" "$out/$name.pgm" \
    > "$out/$name.log" 2>&1 </dev/null || rc=$?
  [ -f "$out/$name.pgm" ] && magick "$out/$name.pgm" "$out/$name.png" && rm -f "$out/$name.pgm"
  route=$(grep -o 'SWEEP route=[^ ]*' "$out/$name.log" | tail -1 | cut -d= -f2)
  errs=$(grep -ciE 'error|exception|unavailable|not a function|undefined' "$out/$name.log" || true)
  printf '%-34s rc=%-3s route=%-34s errlines=%s\n' "$spec" "$rc" "${route:-?}" "$errs" | tee -a "$summary"
  rm -rf "$docs"
done
