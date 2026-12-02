#!/usr/bin/env bash
# tools/conform/run-c.sh -- run conformance timelines on the C engine (the
# oracle) through the Mac host runner. docs/web-conformance.md is the design;
# hosts/web/conform/README.md pins the timeline and out-dir formats.
#
#   tools/conform/run-c.sh <case.timeline.json|dir>... [--out DIR]
#     default DIR: build/conform/out/c
#
# Per case (name = file name without .timeline.json) it writes
#   DIR/<case>/api.json      dev/apidump@full at the case's geometry + caps
#   DIR/<case>/calls.jsonl   every ctx/env call (BERRRY_TRACE_CALLS)
#   DIR/<case>/zones.json    hit zones + focus per frame (BERRRY_DUMP_ZONES)
#   DIR/<case>/scene.json    layer scene per frame (BERRRY_DUMP_SCENE)
#   DIR/<case>/state.json    env.state, children, cacheShared, route, files
#   DIR/<case>/errors.json   JS exceptions from the log (tier 5)
#   DIR/<case>/frame.png     the last frame; frames/eNNN.png with "frames":"each"
#   DIR/<case>/log.txt       runner stdout + stderr
#   DIR/<case>/work/         raw streams and the sandboxed state files
# Exit status: 1 if any case's runner failed.
set -u
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
. "$ROOT/tools/conform/lib/common.sh"

OUT="$ROOT/build/conform/out/c"
CASES=()
while [ $# -gt 0 ]; do
  case "$1" in
    --out) OUT="$2"; shift 2 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) CASES+=("$1"); shift ;;
  esac
done
[ ${#CASES[@]} -gt 0 ] || CASES=("$ROOT/hosts/web/conform/cases")

FILES=()
for c in "${CASES[@]}"; do
  if [ -d "$c" ]; then
    while IFS= read -r f; do FILES+=("$f"); done < <(find "$c" -maxdepth 1 -name '*.timeline.json' | sort)
  else
    FILES+=("$c")
  fi
done
[ ${#FILES[@]} -gt 0 ] || { echo "run-c: no timelines" >&2; exit 2; }

conform_build_runner || exit 1
mkdir -p "$OUT"
BASE=()
while IFS= read -r a; do BASE+=("$a"); done < <(conform_runner_base)

fail=0
for f in "${FILES[@]}"; do
  name="$(node "$ROOT/tools/conform/lib/timeline.mjs" name "$f")"
  dir="$OUT/$name"
  work="$dir/work"
  # A case dir is regenerated whole: no stale frame or stream survives.
  [ -d "$dir" ] && rm -rf "${dir:?}"
  mkdir -p "$work" "$dir/frames"

  ENVS=() ARGS=()
  while IFS= read -r -d '' tag && IFS= read -r -d '' val; do
    if [ "$tag" = ENV ]; then ENVS+=("$val"); else ARGS+=("$val"); fi
  done < <(node "$ROOT/tools/conform/lib/timeline.mjs" args "$f" "$work")
  [ ${#ARGS[@]} -gt 0 ] || { echo "run-c: $name: bad timeline" >&2; fail=1; continue; }
  widget="${ARGS[${#ARGS[@]}-1]}"
  unset 'ARGS[${#ARGS[@]}-1]'

  # Tier 0 for this case: the API at the case's geometry and caps profile.
  GEOM=() i=0
  while [ $i -lt ${#ARGS[@]} ]; do
    case "${ARGS[$i]}" in
      --w|--h|--dpi|--scale|--caps) GEOM+=("${ARGS[$i]}" "${ARGS[$((i+1))]}"); i=$((i+2)) ;;
      *) i=$((i+1)) ;;
    esac
  done
  env "${ENVS[@]}" "$RUNNER" "${BASE[@]}" "${GEOM[@]}" --state "$work/apidump-state.json" \
    --out-pgm "$work/apidump.pgm" "$JS_ROOT/dev/apidump@full/index.js" >"$work/apidump.log" 2>&1

  env "${ENVS[@]}" \
    BERRRY_TRACE_CALLS="$dir/calls.jsonl" \
    BERRRY_DUMP_ZONES="$work/zones.jsonl" \
    BERRRY_DUMP_SCENE="$work/scene.jsonl" \
    BERRRY_TRACE_FILES="$work/files.jsonl" \
    BERRRY_TIMELINE_STATE="$work/timeline-state.json" \
    "$RUNNER" "${BASE[@]}" "${ARGS[@]}" --out-png "$dir/frame.png" "$widget" >"$dir/log.txt" 2>&1
  rc=$?
  rmdir "$dir/frames" 2>/dev/null
  node "$ROOT/tools/conform/lib/collect.mjs" "$dir"
  if [ $rc -ne 0 ]; then
    echo "FAIL $name (runner exit $rc, see $dir/log.txt)"
    fail=1
  else
    echo "ok   $name  $(wc -l <"$dir/calls.jsonl" | tr -d ' ') calls  $(grep -o 'frames=[0-9]*' "$dir/log.txt" | tail -1)"
  fi
done
exit $fail
