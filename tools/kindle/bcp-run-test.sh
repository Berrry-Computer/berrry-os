#!/bin/sh
# terminal.run on the Kindle host (engine/hosts/kindle.c run_command, the
# shared engine/bcp.c side), through the Mac host runner in its interactive
# loop and the real client, scripts/vibe-data run:
#
#   exit       the command's exit code is vibe-data's; stdout and stderr split
#   argv       several words are quoted for the shell, one word is a command line
#   cwd        --cwd; stdin from --stdin
#   timeout    --timeout -> 124, the child killed
#   json       --json prints the result object
#   hello      hello lists terminal.run
#   switch     BERRRY_BCP_RUN=0 -> denied, vibe-data exits 125
#
# The Android host's own checks (Normal mode, TCP, busy, truncation, SIGKILL
# escalation) are in scripts/test-android-host.sh.
set -eu
cd "$(dirname "$0")/../.."
R=${BERRRY_RUNNER:-tools/kindle/artifacts/berrry-js-runner-host}
JS=vibe/android/eink/minimal_phone
T="${BERRRY_BCP_RUN_TEST_DIR:-${TMPDIR:-/tmp}/berrry-bcp-run-test}"
mkdir -p "$T"
SOCK="$T/bcp.sock"
rc=0
pid=

[ -x "$R" ] || sh tools/kindle/build-berrry-js-runner.sh host >/dev/null

start() {  # start <log> [env assignments...]: the runner, listening on $SOCK
  log=$1; shift
  rm -f "$SOCK"
  env "$@" BERRRY_BCP_SOCKET="$SOCK" "$R" --stdlib "$JS/lib/_stdlib.js" --module-root "$JS" \
    --font testbed/fonts/default.ttf --w 600 --h 800 --state "$T/state.json" --no-restore \
    --no-hot-reload --interactive --input none --duration-ms 60000 \
    --out-pgm "$T/out.pgm" "$JS/apps/time/clock@full/index.js" > "$T/$log" 2>&1 &
  pid=$!
  node -e 'const fs=require("fs");const t0=Date.now();(function w(){if(fs.existsSync(process.argv[1]))return;
if(Date.now()-t0>10000){console.error("no socket");process.exit(1)}setTimeout(w,50)})()' "$SOCK"
}

stop() {
  [ -n "$pid" ] && kill "$pid" 2>/dev/null || true
  [ -n "$pid" ] && wait "$pid" 2>/dev/null || true
  pid=
}
trap stop EXIT

vd() { BERRRY_BCP_SOCKET="$SOCK" node scripts/vibe-data "$@"; }

check() {  # check <label> <expected> <actual>
  if [ "$2" = "$3" ]; then
    printf 'ok    %-44s %s\n' "$1" "$3"
  else
    printf 'FAIL  %-44s got=%s want=%s\n' "$1" "$3" "$2"
    rc=1
  fi
}

start runner.log

set +e
out=$(vd run -- sh -c 'echo out; echo err >&2; exit 3' 2>"$T/err.txt"); code=$?
set -e
check "exit code" 3 "$code"
check "stdout" out "$out"
check "stderr" err "$(cat "$T/err.txt")"

check "one word is a command line" b "$(vd run 'echo a | tr a b')"
check "words are quoted" "two words|x" "$(vd run -- printf '%s|%s' 'two words' x)"
check "--cwd" /tmp "$(vd run --cwd /tmp -- pwd)"
check "--stdin" HI "$(printf hi | vd run --stdin -- tr a-z A-Z)"

set +e
vd run --quiet --timeout 0.3 -- sleep 5 >/dev/null 2>&1; code=$?
set -e
check "timeout -> 124" 124 "$code"

check "--json" "0 j" "$(vd run --json -- echo j | node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8"));
console.log(r.exit, r.stdout.trim())')"
check "hello lists terminal.run" yes "$(vd hello | grep -q '"terminal.run"' && echo yes || echo no)"
stop

start runner-off.log BERRRY_BCP_RUN=0
set +e
vd run -- echo no >"$T/off.out" 2>&1; code=$?
set -e
check "BERRRY_BCP_RUN=0 -> 125" 125 "$code"
check "  ... denied" yes "$(grep -q denied "$T/off.out" && echo yes || echo no)"
check "  ... not in hello" no "$(vd hello | grep -q '"terminal.run"' && echo yes || echo no)"
stop

[ $rc = 0 ] && echo "bcp-run-test: all ok" || echo "bcp-run-test: FAILED (logs in $T)"
exit $rc
