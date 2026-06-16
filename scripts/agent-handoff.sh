#!/data/data/com.vibe.os/files/usr/bin/bash
# Write a one-shot agent handoff for app.terminal@full().
#
# Usage:
#   scripts/agent-handoff.sh codex <session-id> [prompt] [cwd]
#   scripts/agent-handoff.sh claude <session-id> [prompt] [cwd]

set -euo pipefail

VIBE_ROOT=${VIBE_ROOT:-/sdcard/berry-os/vibe}
OUT="$VIBE_ROOT/data/.agent-handoff.json"

provider=${1:?provider required: codex or claude}
session_id=${2:?session id required}
prompt=${3:-}
cwd_arg=${4:-/storage/emulated/0/berry-os}
action=${ACTION:-resume}

mkdir -p "$(dirname "$OUT")"

jq -n \
  --arg provider "$provider" \
  --arg action "$action" \
  --arg sessionId "$session_id" \
  --arg prompt "$prompt" \
  --arg cwd "$cwd_arg" \
  '{provider:$provider, action:$action, sessionId:$sessionId, prompt:$prompt, cwd:$cwd, ts:(now * 1000 | floor)}' \
  > "$OUT"

echo "$OUT"
