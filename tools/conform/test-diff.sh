#!/usr/bin/env bash
# tools/conform/test-diff.sh -- the conformance tooling tested against itself:
#   1. run-c.sh twice on the same timeline: every output byte-identical
#      (determinism: virtual clock, seeded random, TZ=UTC)
#   2. diff.mjs of a run against itself passes
#   3. one perturbed copy per tier fails at exactly that tier (pixels only
#      reports unless --gate-pixels), and known-diffs.json can excuse a
#      tier but not after its `until` date
#   tools/conform/test-diff.sh [workdir]   (default build/conform/test-diff)
set -u
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
W="${1:-$ROOT/build/conform/test-diff}"
CASE="$ROOT/hosts/web/conform/cases/layertest.timeline.json"
NAME=layertest
DIFF="node $ROOT/tools/conform/diff.mjs"
pass=0 fail=0
ok()  { echo "ok   $*"; pass=$((pass+1)); }
bad() { echo "FAIL $*"; fail=$((fail+1)); }

[ -d "$W" ] && rm -rf "${W:?}"
mkdir -p "$W"
# The host's own caps: the web profile withholds env.layers (no layer engine
# on the web before W4), and the scene tier needs a run that has layers.
node -e 'const fs=require("fs");const t=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));t.caps="host";fs.writeFileSync(process.argv[2],JSON.stringify(t))' \
  "$CASE" "$W/$NAME.timeline.json"
CASE="$W/$NAME.timeline.json"
"$ROOT/tools/conform/run-c.sh" "$CASE" --out "$W/a" >"$W/run-a.txt" 2>&1 || { cat "$W/run-a.txt"; exit 1; }
"$ROOT/tools/conform/run-c.sh" "$CASE" --out "$W/b" >"$W/run-b.txt" 2>&1 || { cat "$W/run-b.txt"; exit 1; }

same=1
for f in api.json calls.jsonl zones.json scene.json state.json errors.json frame.png; do
  cmp -s "$W/a/$NAME/$f" "$W/b/$NAME/$f" || { same=0; echo "  differs: $f"; }
done
[ $same = 1 ] && ok "two runs byte-identical" || bad "two runs differ"

$DIFF "$W/a" "$W/b" --known /dev/null >"$W/self.txt" 2>&1 && ok "self diff passes" || { bad "self diff"; cat "$W/self.txt"; }

# perturb <tier> <node expression on the file text t, returning new text>
perturb() {
  local tier="$1" file="$2" expr="$3" d="$W/p-$1"
  rm -rf "${d:?}"; cp -R "$W/b" "$d"
  node -e "const fs=require('fs');const p=process.argv[1];let t=fs.readFileSync(p,'utf8');t=($expr);fs.writeFileSync(p,t)" "$d/$NAME/$file"
}
expect_fail_at() {
  local tier="$1"; shift
  local out="$W/diff-$tier.txt"
  $DIFF "$W/a" "$W/p-$tier" --known /dev/null "$@" >"$out" 2>&1
  local rc=$? first
  first="$(grep -m1 -oE '^(FAIL|REPORT) [^ ]+ T[0-9] [a-z]+' "$out" | awk '{print $1" "$4}')"
  echo "$first|$rc"
}

perturb api api.json "t.replace('\"ctx.fillText\": \"fn/3\",\n', '')"
r="$(expect_fail_at api)"; [ "$r" = "FAIL api|1" ] && ok "api perturbation fails at T0" || bad "api: got $r"

perturb calls calls.jsonl "t.replace(/(\"fn\":\"ctx.fillText\",\"a\":\[\"[^\"]*\",)(\d+)/, (m,a,n)=>a+(+n+1))"
r="$(expect_fail_at calls)"; [ "$r" = "FAIL calls|1" ] && ok "calls perturbation fails at T1" || bad "calls: got $r"

perturb zones zones.json "t.replace(/(\"id\":\"lt_step\",\"x\":)(\d+)/, (m,a,n)=>a+(+n+1))"
r="$(expect_fail_at zones)"; [ "$r" = "FAIL zones|1" ] && ok "zones perturbation fails at T2" || bad "zones: got $r"

perturb scene scene.json "t.replace(/(\"key\":\"lt:a\"[^}]*?\"x\":)([\d.]+)/, (m,a,n)=>a+(+n+3))"
r="$(expect_fail_at scene)"; [ "$r" = "FAIL scene|1" ] && ok "scene perturbation fails at T3" || bad "scene: got $r"

perturb state state.json "t.replace(/\"taps\": (\d+)/, (m,n)=>'\"taps\": '+(+n+1))"
r="$(expect_fail_at state)"; [ "$r" = "FAIL state|1" ] && ok "state perturbation fails at T4" || bad "state: got $r"

perturb errors errors.json "JSON.stringify(['TypeError: x is undefined'])"
r="$(expect_fail_at errors)"; [ "$r" = "FAIL errors|1" ] && ok "errors perturbation fails at T5" || bad "errors: got $r"

rm -rf "${W:?}/p-pixels"; cp -R "$W/b" "$W/p-pixels"
magick "$W/p-pixels/$NAME/frame.png" -fill black -draw 'rectangle 0,300 599,500' "$W/p-pixels/$NAME/frame.png"
r="$(expect_fail_at pixels)"; [ "$r" = "REPORT pixels|0" ] && ok "pixels perturbation reports at T6, exit 0" || bad "pixels: got $r"
r="$(expect_fail_at pixels --gate-pixels)"; [ "$r" = "FAIL pixels|1" ] && ok "pixels perturbation fails at T6 with --gate-pixels" || bad "pixels gate: got $r"

# A small change stays under the tolerance: one 6x6 gray dot.
rm -rf "${W:?}/p-pixels"; cp -R "$W/b" "$W/p-pixels"
magick "$W/p-pixels/$NAME/frame.png" -fill '#808080' -draw 'rectangle 300,700 305,705' "$W/p-pixels/$NAME/frame.png"
$DIFF "$W/a" "$W/p-pixels" --known /dev/null --gate-pixels >"$W/diff-pixels-small.txt" 2>&1 &&
  ok "sub-tolerance pixel change passes" || bad "sub-tolerance pixel change failed"

# A timeline's "expect" gates T4 even when both sides agree.
mkdir -p "$W/cases-expect"
node -e 'const fs=require("fs");const t=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));t.expect={state:{state:{taps:+process.argv[3]}}};fs.writeFileSync(process.argv[2],JSON.stringify(t))' \
  "$CASE" "$W/cases-expect/$NAME.timeline.json" "$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).state.taps)' "$W/a/$NAME/state.json")"
$DIFF "$W/a" "$W/b" --known /dev/null --cases "$W/cases-expect" >"$W/diff-expect-ok.txt" 2>&1 &&
  ok "met expect passes" || { bad "met expect failed"; cat "$W/diff-expect-ok.txt"; }
node -e 'const fs=require("fs");const p=process.argv[1];const t=JSON.parse(fs.readFileSync(p,"utf8"));t.expect.state.state.taps+=1;fs.writeFileSync(p,JSON.stringify(t))' \
  "$W/cases-expect/$NAME.timeline.json"
$DIFF "$W/a" "$W/b" --known /dev/null --cases "$W/cases-expect" >"$W/diff-expect-bad.txt" 2>&1
r="$?|$(grep -m1 -oE '^FAIL [^ ]+ T[0-9] [a-z]+: expect' "$W/diff-expect-bad.txt" | awk '{print $4}' | tr -d :)"
[ "$r" = "1|state" ] && ok "missed expect fails at T4 with A == B" || bad "missed expect: got $r"

echo "[{\"case\":\"layer*\",\"tier\":\"calls\",\"why\":\"test\",\"until\":\"2999-01-01\"}]" >"$W/known-ok.json"
$DIFF "$W/a" "$W/p-calls" --known "$W/known-ok.json" >"$W/diff-known.txt" 2>&1 &&
  grep -q '^KNOWN layertest T1 calls' "$W/diff-known.txt" && ok "known diff excuses its tier" || bad "known diff"
echo "[{\"case\":\"layer*\",\"tier\":\"calls\",\"why\":\"test\",\"until\":\"2000-01-01\"}]" >"$W/known-old.json"
$DIFF "$W/a" "$W/a" --known "$W/known-old.json" >"$W/diff-expired.txt" 2>&1 &&
  bad "expired known diff passed" || ok "expired known diff fails the run"

echo "$pass passed, $fail failed"
[ $fail = 0 ]
