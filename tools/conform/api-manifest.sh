#!/usr/bin/env bash
# tools/conform/api-manifest.sh -- tier 0 source of truth, docs/api/manifest.json
# (docs/web-conformance.md, "Tier 0: the API manifest").
#
#   tools/conform/api-manifest.sh            print the manifest
#   tools/conform/api-manifest.sh --update   write docs/api/manifest.json
#   tools/conform/api-manifest.sh --check    exit 1 if it differs from a fresh dump
#
# Runs dev/apidump@full on the Mac host runner at the three conformance
# geometries with the host's own capabilities, and adds the static scan's
# hook-only members (tools/conform/c-api-scan.mjs).
set -u
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
. "$ROOT/tools/conform/lib/common.sh"
MODE="${1:-print}"
DEST="$ROOT/docs/api/manifest.json"
W="$ROOT/build/conform/manifest"
mkdir -p "$W"
conform_build_runner || exit 1
BASE=()
while IFS= read -r a; do BASE+=("$a"); done < <(conform_runner_base)

RUNS=()
for g in 600x800@160 1084x2412@420 1236x1648@300; do
  w="${g%%x*}"; rest="${g#*x}"; h="${rest%@*}"; dpi="${g#*@}"
  log="$W/apidump-$g.log"
  rm -f "$W/state-$g.json"*
  TZ=UTC BERRRY_KINDLE_FONTS_DIR="$FONTS" "$RUNNER" "${BASE[@]}" --w "$w" --h "$h" --dpi "$dpi" \
    --state "$W/state-$g.json" --out-pgm "$W/apidump-$g.pgm" \
    "$JS_ROOT/dev/apidump@full/index.js" >"$log" 2>&1 || { echo "apidump failed at $g: $log" >&2; exit 1; }
  RUNS+=("$g=$log")
done
node "$ROOT/tools/conform/c-api-scan.mjs" >"$W/scan.json" || exit 1
node "$ROOT/tools/conform/lib/manifest.mjs" "$W/scan.json" "${RUNS[@]}" >"$W/manifest.json" || exit 1

case "$MODE" in
  --update) mkdir -p "$(dirname "$DEST")"; cp "$W/manifest.json" "$DEST"; echo "wrote $DEST" ;;
  --check)
    if cmp -s "$W/manifest.json" "$DEST"; then echo "manifest up to date"; else
      echo "docs/api/manifest.json is stale: run tools/conform/api-manifest.sh --update" >&2
      diff "$DEST" "$W/manifest.json" | head -40 >&2; exit 1; fi ;;
  *) cat "$W/manifest.json" ;;
esac
