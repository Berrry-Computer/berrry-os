#!/bin/sh
# Device side of the Claude Code bench (hosts/kindle/claude-qjs-kindle.sh
# bench / qemu): one run of one config, under claude-measure, with a fresh
# HOME against the mock API. Runs inside the Kindle's Alpine chroot (or the
# qemu armv7 VM). Never touches /root/.claude: HOME is $CKB_DIR/homes/<tag>.
#
#   claude-bench-remote.sh MODE CONFIG TAG [PROMPT]
#     MODE    version | p (claude -p PROMPT) | tui (interactive, needs a tty)
#             | mcp (claude mcp list: makes claude-qjs load cli.cold.qbc)
#     CONFIG  qjs | node337 | node302
#   -> $CKB_DIR/out/TAG.json (claude-measure: wall, CPU, peak RSS, exit),
#      TAG.pid while it runs, TAG.out / TAG.err (not in tui mode),
#      TAG.mem.jsonl (qjs: CLAUDE_QJS_MEMSTATS, SIGUSR1 adds a line)
#
# env: CKB_DIR (/tmp/ckb), CKB_BASE_URL (http://192.168.15.201:18793),
#      CKB_QJS_DIR (/opt/claude-qjs), CKB_NODE337_DIR (/opt/claude-node),
#      CKB_NODE302_DIR (/opt/claude-node-2.1.302), CKB_QJS_EXTRA (env words)
set -eu
MODE=$1 CONFIG=$2 TAG=$3 PROMPT=${4:-}
D=${CKB_DIR:-/tmp/ckb}
BASE=${CKB_BASE_URL:-http://192.168.15.201:18793}
QJS_DIR=${CKB_QJS_DIR:-/opt/claude-qjs}
KEY=sk-ant-bench-not-a-real-key
mkdir -p "$D/out" "$D/proj" "$D/homes"
for n in 0 1 2 3 4 5 6; do : > "$D/proj/file$n.txt"; done
H=$D/homes/$TAG
rm -rf "$H"
mkdir -p "$H/.claude"
cat > "$H/.claude.json" <<EOF
{"hasCompletedOnboarding":true,"theme":"dark","numStartups":5,"autoUpdates":false,
 "lastReleaseNotesSeen":"99.0.0","hasSeenTasksHint":true,"hasSeenAutoDefaultNudge":true,
 "projects":{"$D/proj":{"hasTrustDialogAccepted":true,"hasCompletedProjectOnboarding":true,"allowedTools":[]}},
 "customApiKeyResponses":{"approved":["$(printf %s "$KEY" | tail -c 20)"],"rejected":[]}}
EOF
echo '{"permissions":{"allow":["Bash"],"defaultMode":"default"}}' > "$H/.claude/settings.json"
rm -f "$D/out/$TAG.json" "$D/out/$TAG.pid" "$D/out/$TAG.mem.jsonl"

case $CONFIG in
  qjs)
    set -- "$QJS_DIR/claude-qjs" --host-dir "$QJS_DIR/host" --cli "$QJS_DIR/cli.qbc" --
    : > "$D/out/$TAG.mem.jsonl"
    X="CLAUDE_QBC_MMAP=1 CLAUDE_QJS_MEMSTATS=$D/out/$TAG.mem.jsonl ${CKB_QJS_EXTRA:-}" ;;
  node337|node302)
    if [ "$CONFIG" = node337 ]; then N=${CKB_NODE337_DIR:-/opt/claude-node}; else N=${CKB_NODE302_DIR:-/opt/claude-node-2.1.302}; fi
    [ -f "$N/launch.cjs" ] || { echo "no $N/launch.cjs" >&2; exit 3; }
    set -- node -r "$N/bun-shim.js" "$N/launch.cjs"
    X="CLAUDE_NODE_DIR=$N" ;;
  *) echo "unknown config $CONFIG" >&2; exit 2 ;;
esac
case $MODE in
  version) set -- "$@" --version ;;
  p) set -- "$@" -p "$PROMPT" ;;
  mcp) set -- "$@" mcp list ;;
  tui) ;;
  *) echo "unknown mode $MODE" >&2; exit 2 ;;
esac

cd "$D/proj"
# shellcheck disable=SC2086 # X is a list of NAME=VALUE words
set -- env -i HOME="$H" PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin TERM=xterm-256color \
  LANG=C.UTF-8 USER=bench SHELL=/bin/sh ANTHROPIC_BASE_URL="$BASE" ANTHROPIC_API_KEY=$KEY \
  DISABLE_AUTOUPDATER=1 DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1 \
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 $X "$@"
M=$(dirname "$0")/claude-measure
[ -x "$M" ] || M=$QJS_DIR/claude-measure
if [ "$MODE" = tui ]; then
  exec "$M" "$D/out/$TAG.json" "$D/out/$TAG.pid" -- "$@"
fi
rc=0
"$M" "$D/out/$TAG.json" "$D/out/$TAG.pid" -- "$@" > "$D/out/$TAG.out" 2> "$D/out/$TAG.err" < /dev/null || rc=$?
echo "== $TAG rc=$rc"
echo "-- out"; tail -c 600 "$D/out/$TAG.out"
echo "-- err"; tail -c 600 "$D/out/$TAG.err"
echo "-- measure"; cat "$D/out/$TAG.json"
if [ -s "$D/out/$TAG.mem.jsonl" ]; then echo "-- mem"; cat "$D/out/$TAG.mem.jsonl"; fi
echo "== end $TAG"
