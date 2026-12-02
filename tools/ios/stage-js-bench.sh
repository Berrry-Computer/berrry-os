#!/bin/bash
# Stage the JS engine benchmark fixtures (real Berrry widget sources + workloads.js)
# into build/ios-jsbench-fixtures/. Used by the iOS JSBench project and the Mac CLI.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
W="$ROOT/vibe/android/eink/minimal_phone"
OUT="${1:-$ROOT/build/ios-jsbench-fixtures}"
mkdir -p "$OUT"
cp "$ROOT/hosts/ios/JSBench/workloads.js"                            "$OUT/workloads.js"
cp "$W/lib/_stdlib.js"                                              "$OUT/_stdlib.js"
cp "$W/lib/_android.js"                                             "$OUT/_android.js"
cp "$W/lib/_jobs.js"                                                "$OUT/_jobs.js"
cp "$W/lib/_agents.js"                                              "$OUT/_agents.js"
cp "$W/apps/system/terminal@full/_inline_widgets.js"               "$OUT/_inline_widgets.js"
cp "$W/data/providers/calendar/index.js"                            "$OUT/calendar_provider.js"
cp "$W/apps/system/terminal@full/index.js"                          "$OUT/terminal.js"
cp "$W/apps/system/home_launcher@full+scroll__columns~int/index.js" "$OUT/home_launcher.js"
cp "$W/apps/productivity/calendar@full/index.js"                    "$OUT/calendar_app.js"
echo "$OUT"
# QuickJS sources for the iOS JSBench project: same pinned tree the app compiles
# (hosts/kindle/artifacts is not in git; a worktree sets QUICKJS_DIR).
Q="$ROOT/hosts/kindle/artifacts/quickjs-2026-06-04"
[[ -f "$Q/quickjs.c" ]] || Q="${QUICKJS_DIR:?set QUICKJS_DIR to the quickjs-2026-06-04 tree}"
ln -sfn "$Q" "$ROOT/build/jsbench-quickjs"
