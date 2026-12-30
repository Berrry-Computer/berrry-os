#!/bin/sh
set -eu
. "$(dirname -- "$0")/env.sh"
fn=${1:?usage: one.sh FN [TAG]}
fn=${fn#f}
case "$fn" in ''|*[!0-9]*) echo 'FN must be a function number.' >&2; exit 2 ;; esac
tag=${2:-on}
aot_name "$tag"
out=$AOT_OUT/one/$fn.$tag
umask 077
mkdir -p "$AOT_OUT/one"
printf '%s\n' "$fn" > "$out.hot"

start=$(date +%s)
if /usr/bin/time "$AOT_TIME_FLAG" env RAISE_SUMM_CACHE="$AOT_SUMM_CACHE" \
    "$AOT_TIMEOUT" --foreground 900 node --max-old-space-size=7000 "$AOT_W/raise.mjs" "$AOT_BIN" \
    --map "$AOT_PRIVATE/claude.map" --builtins "$AOT_PRIVATE/builtins-claude.json" \
    --fnames "$AOT_PRIVATE/r12/fnames.json" --reach --reach-hot "$out.hot" --reach-max 1 \
    --no-records --budget 120 --progress --sites "$out.sites" --stats --out "$out.js" > "$out.log" 2>&1
then
    printf 'f%s %s %ss\n' "$fn" "$tag" "$(( $(date +%s) - start ))"
    awk -v fn="$fn" '$1 == fn {print $2}' "$out.sites" | sort | uniq -c
else
    status=$?
    echo "f$fn $tag failed ($status). See $out.log" >&2
    exit "$status"
fi
