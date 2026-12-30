#!/bin/sh
set -eu
. "$(dirname -- "$0")/env.sh"
name=${1:?usage: try.sh NAME [MAX]}
cap=${2:-}
aot_name "$name"
case "$cap" in *[!0-9]*) echo 'MAX must be a function count.' >&2; exit 2 ;; esac
passes=${RAISE_MAX_PASSES:-}
if [ -n "$cap" ]; then
    passes=${RAISE_MAX_PASSES-1}
fi
umask 077
mkdir -p "$AOT_OUT"
scratch=$(mktemp -d "$AOT_OUT/.raise.XXXXXXXX")
trap 'rm -rf "$scratch"' EXIT
mkdir "$scratch/home" "$scratch/tmp"
out=$AOT_OUT/$name
start=$(date +%s)
if /usr/bin/time "$AOT_TIME_FLAG" env -i PATH="$PATH" HOME="$scratch/home" USER="$(id -un)" \
    TMPDIR="$scratch/tmp" RAISE_SUMM_CACHE="$AOT_SUMM_CACHE" RAISE_KG=1 BUDGET="${BUDGET:-1800}" \
    RAISE_RTLIB="${RAISE_RTLIB:-1}" R26_REACH_MAX="$cap" RAISE_MAX_PASSES="$passes" \
    "$AOT_TIMEOUT" --foreground 2700 node --max-old-space-size=9000 "$AOT_PRIVATE/r26/candidate.mjs" \
    "$AOT_W/raise.mjs" "$AOT_BIN" "$AOT_PRIVATE/claude.map" "$AOT_PRIVATE/builtins-claude.json" \
    "$AOT_PRIVATE/r12/fnames.json" "$AOT_PRIVATE/r24/hot-extended.txt" "$out.chunks" \
    "$out.sites" "$AOT_W/runtime/bunhost.js" > "$out.log" 2>&1
then
    echo "raise $(( $(date +%s) - start ))s"
else
    status=$?
    echo "Raise failed ($status). See $out.log" >&2
    exit "$status"
fi
awk '$2 == "-" {clean++} !seen[$1]++ {total++}
     END {if (total) printf "clean %d/%d (%.2f%%)\n", clean, total, 100 * clean / total}' "$out.sites"

status=0
TMO=${TMO:-900} sh "$AOT_W/box/run.sh" "$name" --help > "$out.runs" 2>&1 || status=$?
cat "$out.runs"
[ "$status" = 0 ] || exit "$status"
node "$AOT_W/fbsites.mjs" "$AOT_BIN" "$out.sites" "$AOT_PRIVATE/r21/qt/help" \
    --out "$out.table.tsv" > "$out.full"
node "$AOT_W/fbsites.mjs" "$AOT_BIN" "$out.sites" "$AOT_PRIVATE/r21/qt/help" \
    --out "$out.both.tsv" --ran "$out.kprof" > "$out.both"
echo "try $(( $(date +%s) - start ))s"
