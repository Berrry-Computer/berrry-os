#!/bin/sh
# Fixed-work A/B of the Kindle wine runners (bounds checks vs mask,
# docs/berrry-wine.md "Kindle: bounds vs mask") on the Kindle itself, over
# USBNet (hosts/kindle/ssh-kindle-usbnet.sh). Claim the Kindle on
# messageboard.txt first and RELEASE it after.
#
#   tools/wine/kindle-bench.sh OUT ROUNDS SPEC APP...
#   tools/wine/kindle-bench.sh scratch/runs/x 3 20000:10:0:300 dxball marbles ski32
#
# Needs hosts/kindle/artifacts/berrry-js-runner-wine-{bounds,mask}
# (WINE_MEMCHECK=bounds|mask BERRRY_WINE_SUFFIX=-bounds|-mask BERRRY_WINE=1
# hosts/kindle/build-berrry-js-runner.sh kindle) and the apps staged in
# build/wine/data/wine/apps. Copies the runners to /var/tmp/berrry-wbench
# (/mnt/us is noexec), os/ and the data to /mnt/us/berrry-wbench, runs each
# app under both runners in alternating order per round (lib/_wine.js
# benchRun: batch clock, no audio, BERRRY_GPS=null), and deletes both
# directories at the end. One "[wine] bench result" JSON line per run goes
# to OUT/results.jsonl, tagged with cfg/app/round.
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
OUT="$1"; ROUNDS="$2"; SPEC="$3"; shift 3
SSH="$ROOT/hosts/kindle/ssh-kindle-usbnet.sh"
A="$ROOT/hosts/kindle/artifacts"
DATA="${WINE_DATA:-$ROOT/build/wine/data}"
RX=/var/tmp/berrry-wbench
RD=/mnt/us/berrry-wbench
mkdir -p "$OUT"
cleanup() { "$SSH" "rm -rf $RX $RD" || true; }
trap cleanup EXIT

"$SSH" "mkdir -p $RX $RD/data/wine/apps && df -k /var/tmp /mnt/us | tail -2 && free | head -2"
# tar over ssh (no scp/rsync needed on the Kindle side)
tar -C "$A" -cf - berrry-js-runner-wine-bounds berrry-js-runner-wine-mask | "$SSH" "tar -C $RX -xf - && chmod 755 $RX/*"
tar -C "$ROOT" -cf - os testbed/fonts/DroidSans.ttf | "$SSH" "tar -C $RD -xf -"
( cd "$DATA/wine" && tar -cf - fonts $(for a in "$@"; do printf 'apps/%s ' "$a"; done) ) | "$SSH" "tar -C $RD/data/wine -xf -"

r=1
while [ "$r" -le "$ROUNDS" ]; do
  for app in "$@"; do
    # alternate which build goes first
    if [ $((r % 2)) = 1 ]; then cfgs="bounds mask"; else cfgs="mask bounds"; fi
    for cfg in $cfgs; do
      log="$OUT/$app-$cfg-r$r.log"
      "$SSH" "rm -rf $RD/data/wine/apps/$app/saved $RD/os/data/wine/apps/$app/saved;
        cd $RD && WINE_T0_THREAD=0 BERRRY_GPS=null BERRRY_JS_MEMORY_MB=256 $RX/berrry-js-runner-wine-$cfg \
        --stdlib os/lib/_stdlib.js --module-root os --font testbed/fonts/DroidSans.ttf \
        --w 640 --h 480 --color --data-root $RD/data --out-pgm $RX/out.pgm --state $RX/st.json --no-restore \
        --params '{\"app\":\"$app\",\"bench\":\"$SPEC\"}' os/apps/tools/wine@full/index.js 2>&1" > "$log" || true
      res="$(grep -o '\[wine\] bench result .*' "$log" | sed 's/^\[wine\] bench result //')" || res=null
      [ -n "$res" ] || res=null
      printf '{"cfg":"%s","app":"%s","round":%d,"result":%s}\n' "$cfg" "$app" "$r" "$res" >> "$OUT/results.jsonl"
      echo "$app $cfg r$r $(printf '%s' "$res" | grep -o '"blocks":[0-9]*\|"user":[0-9.]*\|"mem":"[0-9a-f]*"\|"fatal":"[^"]*"' | tr '\n' ' ')"
    done
  done
  r=$((r + 1))
done
