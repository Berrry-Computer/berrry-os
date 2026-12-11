#!/bin/bash
# Build (public Bun canary, native), raise and run corpus programs; compare with their .out.
#
#   tools/bun-aot/corpus-check.sh [-b] [-m node,qjs,cq] [P ...]     default: every ladder rung and program
#
#   -b   rebuild even when the binary is newer than the source
#   -m   hosts to run on (node, qjs = qjs --std, cq = claude-qjs via runprog.sh); default node,qjs,cq
# A program with a P.args file (shell words) gets those arguments; it runs in its own directory (fixtures next to it).
# Programs that need require (P.js uses require / process.argv / imports a Node builtin) are n/a on plain qjs.
# The whole image is run: the program's own functions raised, every Bun JS builtin and Node-compat module
# function it carries mapped to the host (runtime/bunhost.js + node's / claude-qjs's Node layer); the
# summary counts both ("host B+M") and the raised functions reachable from the entry ("reach ok/all").
# Env: BUNAOT_BUILD (default <repo>/build/bun-aot: bun/, builtins.json, out/), RAISED (default $TMPDIR/bunaot-raised),
#      RAISE_ARGS (extra raise.mjs flags), VERB=1 (first lines of a failing run).
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
COMMON=$(cd "$(git -C "$ROOT" rev-parse --path-format=absolute --git-common-dir)/.." && pwd)
B=${BUNAOT_BUILD:-$COMMON/build/bun-aot}
R=${RAISED:-${TMPDIR:-/tmp}/bunaot-raised}; mkdir -p "$R"
build=0 modes=node,qjs,cq
while [ $# -gt 0 ]; do case $1 in -b) build=1; shift ;; -m) modes=$2; shift 2 ;; *) break ;; esac; done
[ $# -eq 0 ] && set -- $(cd "$HERE/corpus" && ls ladder/*.js speed/*.js programs/*.js | sed 's#.*/##; s#\.js$##')
# generated programs (corpus/gen-P.mjs writes corpus/<dir>/P.js; git-ignored)
for g in "$HERE"/corpus/gen-*.mjs; do p=$(basename "$g" .mjs); p=${p#gen-}; ls "$HERE"/corpus/*/"$p".js >/dev/null 2>&1 || node "$g"; done
rc=0
for P in "$@"; do
  src=$(ls "$HERE"/corpus/*/"$P".js 2>/dev/null | head -1)
  [ -z "$src" ] && { echo "$P: no source"; rc=1; continue; }
  dir=$(dirname "$src"); exp=$(cat "${src%.js}.out" 2>/dev/null)
  args=(); [ -f "${src%.js}.args" ] && eval "args=($(cat "${src%.js}.args"))"   # shell words: quotes group
  if [ $build = 1 ] || [ ! -f "$B/out/$P" ] || [ "$src" -nt "$B/out/$P" ]; then
    (cd "$B" && BUN_JSC_aotMapFilePath=out/$P.map bun/bun-darwin-aarch64/bun build --compile --aot "$src" --outfile "out/$P" >/dev/null 2>"out/$P.build.log") \
      || { echo "$P BUILD FAIL"; tail -3 "$B/out/$P.build.log"; rc=1; continue; }
  fi
  st=$(node "$HERE/raise.mjs" "$B/out/$P" --builtins "$B/builtins.json" --out "$R/$P.raised.js" --stats $RAISE_ARGS 2>&1 >/dev/null | tail -1)
  line="$P"
  for m in ${modes//,/ }; do
    if [ $m = qjs ] && grep -q 'require(\|process\.argv\|from "[a-z]' "$src"; then line="$line $m=n/a"; continue; fi
    got=$(cd "$dir" && timeout 20 "$HERE/runprog.sh" $m "$R/$P.raised.js" "${args[@]}" 2>&1)
    if [ "$got" = "$exp" ]; then line="$line $m=ok"; else line="$line $m=FAIL"; rc=1; [ -n "$VERB" ] && line="$line [$(echo "$got" | head -3 | tr '\n' '|')]"; fi
  done
  fb=$(echo "$st" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);const k=Object.keys(j.fallbacks||{});const hb=j.hostBuiltins||0,hm=j.hostModules||0;console.log(`image ${j.functions+hb+hm} fns: raised ${j.raised}/${j.functions}, host ${hb}+${hm}, reach ${j.reachOk}/${j.reach} | fallbacks ${k.length?k.length+" kinds: "+k.slice(0,4).join(","):"-"}`)}catch(e){console.log("raise: "+s.slice(0,80))}})')
  echo "$line  $fb"
done
exit $rc
