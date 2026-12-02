#!/data/data/com.vibe.os/files/usr/bin/bash
# Hand an agent session to app.terminal@full() (and bring it up).
#
# Usage:
#   scripts/agent-handoff.sh codex <session-id> [prompt] [cwd]
#   scripts/agent-handoff.sh claude <session-id> [prompt] [cwd]
#   ACTION=new scripts/agent-handoff.sh claude <new-uuid> "prompt"
#   VIBE_DATA_ARGS=--adb scripts/agent-handoff.sh ...   # from a dev machine
#
# Over the control protocol (terminal.handoff, docs/control-protocol.md): the
# hand-off travels in memory, never through a file on shared storage.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
provider=${1:?provider required: codex or claude}
session_id=${2:?session id required}
prompt=${3:-}
cwd_arg=${4:-/storage/emulated/0/berry-os}
action=${ACTION:-resume}

payload=$(jq -cn \
  --arg provider "$provider" \
  --arg action "$action" \
  --arg sessionId "$session_id" \
  --arg prompt "$prompt" \
  --arg cwd "$cwd_arg" \
  '{method:"terminal.handoff", params:{provider:$provider, action:$action, sessionId:$sessionId, prompt:$prompt, cwd:$cwd}}')

# shellcheck disable=SC2086
exec node "$ROOT/scripts/vibe-data" ${VIBE_DATA_ARGS:-} --raw "$payload"
