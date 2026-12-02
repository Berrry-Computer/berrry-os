#!/bin/bash
# audit-back.sh: every full-screen app must draw its own way out.
#
# Renders each os/apps/**/<name>@full*/index.js once through vibe-testbed and
# lists the apps whose frame needed the runtime's fallback Back key
# (lib/_stdlib.js logs `back fallback: <spec>` once), i.e. apps that
# registered no Back of their own. The fallback keeps them usable;
# this list is what still needs a real header or Back button.
#
#   bash tools/audit-back.sh                 # 600x800
#   bash tools/audit-back.sh --w 1084 --h 2412
#
# Exit 0 when every app has its own Back, 1 when any needed the fallback,
# 2 when a render failed. Apps that opt out (module.exports.backFallback =
# false) are not listed. Modal children (modalChild: true) are widgets that
# agents and apps show in app.modal_host or inline in the terminal, which
# draw the way out: they are counted as "modal" and do not fail the run
# (opened directly they still get the fallback key).
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${TMPDIR:-/tmp}/audit-back.$$"
mkdir -p "$OUT"
fallback=0 modal=0 failed=0 total=0
while IFS= read -r f; do
    total=$((total + 1))
    log="$OUT/$total.log"
    if ! "$ROOT/scripts/vibe-testbed" "$f" --out "$OUT/$total.png" "$@" >"$log" 2>&1; then
        echo "FAIL     ${f#"$ROOT"/}"
        failed=$((failed + 1))
    elif grep -q 'modalChild: true' "$f"; then
        modal=$((modal + 1))
    elif grep -q '^back fallback: ' "$log"; then
        echo "fallback ${f#"$ROOT"/}"
        fallback=$((fallback + 1))
    fi
done < <(find "$ROOT/os/apps" -path '*@full*' -name index.js -maxdepth 5 | sort)
echo "apps=$total fallback=$fallback modal=$modal failed=$failed"
rm -rf "${OUT:?}"
[ "$failed" -gt 0 ] && exit 2
[ "$fallback" -gt 0 ] && exit 1
exit 0
