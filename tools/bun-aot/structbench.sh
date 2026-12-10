#!/bin/sh
# Structured vs switch raise on the passing corpus: correctness (node + qjs), size, speed.
#
#   sh tools/bun-aot/structbench.sh [BUILD_DIR] [check|bench|all]
#
# BUILD_DIR (default build/bun-aot) holds out/<prog> (AOT binary + .map) and builtins.json; outputs go
# to BUILD_DIR/struct/. Variants:
#   sw   --no-structure            the old `for(;;) switch(pc)` form
#   stl  --let --no-alias          structured control flow only
#   st   (default)                 structured + `var` locals + Math.f hoisted into locals
#   ssa  --ssa                     st + one variable per value web
# Speed = median of 5 batches per variant (structbench.js), console.log stubbed.
T=$(cd "$(dirname "$0")" && pwd)
B=${1:-$T/../../build/bun-aot}
WHAT=${2:-all}
cd "$B" || exit 2
mkdir -p struct
PROGS=${PROGS:-"01-hello 02-arith-loop 03-closure 04-object 07-string s1-intloop s2-closure s3-nested"}
ENGINES=${ENGINES:-"qjs node"}
flags() { case $1 in sw) echo --no-structure;; stl) echo --let --no-alias;; st) echo;; ssa) echo --ssa;; esac; }
fail=0
for P in $PROGS; do
  d=ladder; case $P in s*) d=speed;; esac
  src=$T/corpus/$d/$P.js
  for v in sw stl st ssa; do
    node "$T/raise.mjs" out/$P --builtins builtins.json --out struct/$P.$v.js --stats $(flags $v) 2>struct/$P.$v.stats
  done
  if [ "$WHAT" != bench ]; then
    exp=$(cat "$T/corpus/$d/$P.out"); r=""
    for v in sw stl st ssa; do
      [ "$(node struct/$P.$v.js 2>&1)" = "$exp" ] && n=ok || { n=FAIL; fail=1; }
      [ "$(qjs --std struct/$P.$v.js 2>&1)" = "$exp" ] && q=ok || { q=FAIL; fail=1; }
      r="$r $v=$n/$q/$(wc -c < struct/$P.$v.js | tr -d ' ')B"
    done
    echo "$P (node/qjs/bytes)$r $(grep -o '"structured":[0-9]*' struct/$P.st.stats) $(grep -o '"functions":[0-9]*' struct/$P.st.stats)"
  fi
  if [ "$WHAT" != check ]; then
    for v in sw stl st ssa; do
      node "$T/raise.mjs" out/$P --builtins builtins.json --lib --out struct/$P.$v.lib.js $(flags $v) 2>/dev/null
    done
    for eng in $ENGINES; do
      run() { if [ $eng = node ]; then node "$T/structbench.js" "$@"; else qjs --std "$T/structbench.js" "$@"; fi; }
      echo "$P $eng orig $(run orig "$src")"
      for v in sw stl st ssa; do echo "$P $eng $v $(run lib struct/$P.$v.lib.js)"; done
    done
  fi
done
exit $fail
