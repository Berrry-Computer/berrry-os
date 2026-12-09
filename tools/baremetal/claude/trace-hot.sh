#!/bin/sh
# Trace which __esm chunks of the Claude Code bundle a set of sessions runs on
# claude-qjs, and write their union as the hot list for build-split.sh.
#   sh tools/baremetal/claude/trace-hot.sh [--cli cli.js] [--out LIST] [--work DIR] [--runs N]
# Builds a --trace bundle (flatten-claude-bundle.mjs: every __esm init records
# its name in globalThis.__esmProf), runs tools/claude-bench/sessions.py with
# CLAUDE_HOST_PROFILE (mock API, fake key, fresh HOME per scenario: --version,
# -p, start to the prompt, prompt round trip, Bash, Read + Edit, slash
# commands, --resume) and unions the profiles' `esm` lists (written at the
# prompt and at exit). Default LIST: tools/baremetal/claude/hot-<version>.txt.
# WORK must be outside a git checkout (else the trust dialog shows); default
# $TMPDIR/claude-trace-hot.
set -e
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
MAIN=$(cd "$ROOT" && git rev-parse --path-format=absolute --git-common-dir)/..
CLI= LIST= WORK=${TMPDIR:-/tmp}/claude-trace-hot RUNS=1
while [ $# -gt 0 ]; do
  case $1 in
    --cli) CLI=$2; shift 2 ;;
    --out) LIST=$2; shift 2 ;;
    --work) WORK=$2; shift 2 ;;
    --runs) RUNS=$2; shift 2 ;;
    *) echo "unknown $1" >&2; exit 2 ;;
  esac
done
[ -n "$CLI" ] || CLI=$(ls -t "$ROOT"/build/claude-ios/*/cli.js "$MAIN"/build/claude-ios/*/cli.js 2>/dev/null | head -1)
VERSION=$(head -c 200 "$CLI" | sed -n 's/.*version=\([^ ]*\).*/\1/p' | head -1)
LIST=${LIST:-$ROOT/tools/baremetal/claude/hot-$VERSION.txt}
QJS=$ROOT/build/claude-qjs/claude-qjs
[ -x "$QJS" ] || sh "$ROOT/tools/baremetal/claude/build-mac.sh" >/dev/null
T=$ROOT/build/claude-qjs/trace
mkdir -p "$T" "$WORK"
NODE="node --max-old-space-size=8192"
if [ ! "$T/cli.qbc" -nt "$CLI" ]; then
  $NODE "$ROOT/tools/ios/flatten-claude-bundle.mjs" --post --trace --no-hoist "$CLI" "$T/cli.js"
  $NODE "$ROOT/tools/baremetal/claude/split-bundle.mjs" "$T/cli.js" "$T/cli.chunks"
  "$QJS" --compile "$T/cli.chunks" "$T/cli.qbc" --strip 1 2>&1 | tail -1
  rm -f "$T/cli.js" "$T/cli.chunks"
fi
sh "$ROOT/tools/baremetal/claude/stage-host.sh" "$T/host" >/dev/null
rm -rf "$WORK/prof"
python3 -I "$ROOT/tools/claude-bench/sessions.py" --work "$WORK" --qjs "$QJS" --host-dir "$T/host" \
  --config "trace=$T/cli.qbc" --profile --runs "$RUNS"
node -e '
const fs = require("fs"), dir = process.argv[1], out = process.argv[2];
const hot = new Set(), per = {};
for (const f of fs.readdirSync(dir).sort()) {
  const j = JSON.parse(fs.readFileSync(dir + "/" + f, "utf8"));
  const names = (j.esm || []).map((e) => e[0]).filter((n) => /^chunk-/.test(n));
  names.forEach((n) => hot.add(n));
  per[f] = names.length;
}
fs.writeFileSync(out, [...hot].sort().join("\n") + "\n");
console.log(JSON.stringify(per));
console.log(hot.size + " hot chunks -> " + out);
' "$WORK/prof" "$LIST"
