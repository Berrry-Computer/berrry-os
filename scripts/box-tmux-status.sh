#!/usr/bin/env bash
# Probe the active Ascii Box tmux state and publish it for the home dashboard.
#
# Output:
#   vibe/data/agent-track/box-tmux.json
#
# Run once for a snapshot, or loop from a terminal:
#   while true; do bash scripts/box-tmux-status.sh; sleep 30; done

set -u

REPO_DIR="${REPO_DIR:-/sdcard/berry-os}"
OUT="${OUT:-$REPO_DIR/vibe/data/agent-track/box-tmux.json}"
BOX_SSH_KEY="${BOX_SSH_KEY:-/data/data/com.vibe.os/files/home/.ssh/id_ed25519}"
API="https://ascii.dev/api/box/v1"

for d in "$REPO_DIR/.box-state" "$HOME" /data/data/com.vibe.os/files/home; do
  [ -f "$d/box.env" ] && . "$d/box.env"
  [ -f "$d/active.env" ] && . "$d/active.env"
  [ -f "$d/.box-env" ] && . "$d/.box-env"
  [ -f "$d/.box-scratch/box-ids" ] && . "$d/.box-scratch/box-ids"
done

write_json() {
  mkdir -p "$(dirname "$OUT")"
  python3 -c 'import json,os,sys,time
payload=json.loads(sys.argv[1])
payload["ts"]=int(time.time()*1000)
tmp=os.environ["OUT"]+".tmp"
with open(tmp,"w") as f: json.dump(payload,f,separators=(",",":"))
os.replace(tmp,os.environ["OUT"])' "$1"
}

fail() {
  msg=$(printf '%s' "$1" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))')
  write_json "{\"ok\":false,\"error\":$msg}"
  printf '%s\n' "$1" >&2
  exit 1
}

[ -n "${BOX_API_KEY:-}" ] || fail "BOX_API_KEY missing"
[ -n "${BOX_BUILD_ID:-}" ] || fail "BOX_BUILD_ID missing"
[ -f "$BOX_SSH_KEY" ] || fail "ssh key missing: $BOX_SSH_KEY"

INFO=$(curl -sS "$API/boxes/$BOX_BUILD_ID" -H "Authorization: Bearer $BOX_API_KEY") \
  || fail "box api lookup failed"

BOX_STATE=$(printf '%s' "$INFO" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("box",{}).get("state",""))') \
  || fail "box api response parse failed"
BOX_IP=$(printf '%s' "$INFO" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("box",{}).get("ip",""))') \
  || fail "box api response parse failed"
BOX_NAME=$(printf '%s' "$INFO" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("box",{}).get("name",""))') \
  || fail "box api response parse failed"

[ -n "$BOX_IP" ] || fail "box has no IP (state=$BOX_STATE)"

KNOWN_HOSTS="${KNOWN_HOSTS:-$(dirname "$BOX_SSH_KEY")/known_hosts}"
SSH=(ssh -i "$BOX_SSH_KEY" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$KNOWN_HOSTS")

REMOTE=$("${SSH[@]}" "user@$BOX_IP" '
  printf "SESSIONS\n"
  tmux list-sessions -F "#{session_name}	#{session_windows}	#{session_created}" 2>/dev/null || true
  printf "WINDOWS\n"
  tmux list-windows -a -F "#{session_name}	#{window_index}	#{window_name}	#{window_active}	#{pane_current_path}	#{pane_current_command}" 2>/dev/null || true
  printf "CAPTURES\n"
  tmux list-windows -a -F "#{session_name}:#{window_index}" 2>/dev/null | while IFS= read -r target; do
    [ -n "$target" ] || continue
    cap=$(tmux capture-pane -p -t "$target" -S -45 2>/dev/null | tail -45 | base64 -w0 2>/dev/null || true)
    printf "%s	%s\n" "$target" "$cap"
  done
' 2>&1) || fail "ssh/tmux probe failed: $REMOTE"

export BOX_BUILD_ID BOX_IP BOX_STATE BOX_NAME REMOTE OUT
python3 -c 'import base64,json,os,re,time
remote=os.environ.get("REMOTE","")
mode=None
sessions=[]
windows=[]
captures={}

def classify(text, command):
    low = text.lower()
    if "auth expired" in low or "invalid '\''refresh_token'\''" in low or "token_expired" in low:
        return ("auth", "auth expired")
    if "selected model is at capacity" in low or "rate limit" in low or "limit to reset" in low:
        return ("blocked", "model/limit")
    if "working (" in low or "esc to interrupt" in low or "◦ working" in low:
        return ("working", "working")
    if "pasted-wedge" in low or "staged-wedge" in low:
        return ("watch", "unwedge loop")
    if "[tg-ping" in low or "[orch-ping" in low:
        if "idle ->" in low:
            return ("watch", "pinging idle")
        return ("watch", "watching")
    if "worked for" in low or "completed and pushed" in low or "landed+pushed" in low:
        return ("done", "done")
    if command == "node":
        return ("working", "agent")
    if command == "bash":
        return ("idle", "shell")
    return ("idle", command or "idle")

def clean_line(raw):
    return re.sub(r"\s+", " ", raw).strip()

def useful_detail(text, state, status):
    lines=[clean_line(x) for x in text.splitlines()]
    lines=[x for x in lines if x]
    noise=(
        "gpt-", "tab to queue message", "ctrl + t to view transcript",
        "context left", "›", "└", "• ran", "• explored",
        "[substrate-dispatch-core]:", "working (", "esc to interrupt",
    )
    priority=[
        "auth expired", "invalid '\''refresh_token'\''", "token_expired",
        "selected model is at capacity", "rate limit", "limit to reset",
        "completed and pushed", "landed+pushed", "build green",
        "focused results:", "metrics unchanged", "retroarch",
        "idle ->", "alert:", "pasted-wedge", "staged-wedge",
    ]
    for raw in reversed(lines):
        low=raw.lower()
        if any(p in low for p in priority):
            return raw[:160]
    for raw in reversed(lines):
        low=raw.lower()
        if any(low.startswith(n) or n in low for n in noise):
            continue
        if len(raw) < 6:
            continue
        return raw[:160]
    return status

for line in remote.splitlines():
    if line=="SESSIONS":
        mode="sessions"; continue
    if line=="WINDOWS":
        mode="windows"; continue
    if line=="CAPTURES":
        mode="captures"; continue
    if not line.strip():
        continue
    parts=line.split("\t")
    if mode=="sessions" and len(parts)>=3:
        sessions.append({
            "name": parts[0],
            "windows": int(parts[1]) if parts[1].isdigit() else 0,
            "created": int(parts[2]) if parts[2].isdigit() else 0,
        })
    elif mode=="windows" and len(parts)>=6:
        windows.append({
            "session": parts[0],
            "index": int(parts[1]) if parts[1].isdigit() else 0,
            "name": parts[2],
            "active": parts[3] == "1",
            "path": parts[4],
            "command": parts[5],
        })
    elif mode=="captures" and len(parts)>=2:
        try:
            captures[parts[0]]=base64.b64decode(parts[1]).decode("utf-8","replace")
        except Exception:
            captures[parts[0]]=""
for w in windows:
    text=captures.get("%s:%s" % (w["session"], w["index"]), "")
    state,label=classify(text, w.get("command",""))
    last=""
    for raw in reversed(text.splitlines()):
        s=re.sub(r"\s+", " ", raw).strip()
        if s:
            last=s
            break
    w["state"]=state
    w["status"]=label
    w["last"]=last[:160]
    w["detail"]=useful_detail(text,state,label)
payload={
    "ok": True,
    "ts": int(time.time()*1000),
    "box": {
        "id": os.environ.get("BOX_BUILD_ID",""),
        "ip": os.environ.get("BOX_IP",""),
        "state": os.environ.get("BOX_STATE",""),
        "name": os.environ.get("BOX_NAME",""),
    },
    "sessions": sessions,
    "windows": windows,
}
tmp=os.environ["OUT"]+".tmp"
os.makedirs(os.path.dirname(os.environ["OUT"]), exist_ok=True)
with open(tmp,"w") as f:
    json.dump(payload,f,separators=(",",":"))
os.replace(tmp,os.environ["OUT"])
print("%s sessions, %s windows -> %s" % (len(sessions), len(windows), os.environ["OUT"]))'
