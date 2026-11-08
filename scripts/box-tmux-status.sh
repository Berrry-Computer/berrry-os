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
BOX_FIELD="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)/box-field.mjs"  # .box.<field> of an API reply

for d in "$REPO_DIR/.box-state" "$HOME" /data/data/com.vibe.os/files/home; do
  [ -f "$d/box.env" ] && . "$d/box.env"
  [ -f "$d/active.env" ] && . "$d/active.env"
  [ -f "$d/.box-env" ] && . "$d/.box-env"
  [ -f "$d/.box-scratch/box-ids" ] && . "$d/.box-scratch/box-ids"
done

write_json() {
  mkdir -p "$(dirname "$OUT")"
  node -e 'const fs=require("fs");
const payload=JSON.parse(process.argv[1]);
payload.ts=Date.now();
if (process.env.OUT === undefined) throw new Error("OUT not set");
const tmp=process.env.OUT+".tmp";
fs.writeFileSync(tmp, JSON.stringify(payload).replace(/[\u007f-\uffff]/g,(c)=>"\\u"+c.charCodeAt(0).toString(16).padStart(4,"0")));
fs.renameSync(tmp, process.env.OUT)' "$1"
}

fail() {
  msg=$(printf '%s' "$1" | node -e 'console.log(JSON.stringify(require("fs").readFileSync(0,"utf8")).replace(/[\u007f-\uffff]/g,(c)=>"\\u"+c.charCodeAt(0).toString(16).padStart(4,"0")))')
  write_json "{\"ok\":false,\"error\":$msg}"
  printf '%s\n' "$1" >&2
  exit 1
}

[ -n "${BOX_API_KEY:-}" ] || fail "BOX_API_KEY missing"
[ -n "${BOX_BUILD_ID:-}" ] || fail "BOX_BUILD_ID missing"
[ -f "$BOX_SSH_KEY" ] || fail "ssh key missing: $BOX_SSH_KEY"

INFO=$(curl -sS "$API/boxes/$BOX_BUILD_ID" -H "Authorization: Bearer $BOX_API_KEY") \
  || fail "box api lookup failed"

BOX_STATE=$(printf '%s' "$INFO" | node "$BOX_FIELD" state) \
  || fail "box api response parse failed"
BOX_IP=$(printf '%s' "$INFO" | node "$BOX_FIELD" ip) \
  || fail "box api response parse failed"
BOX_NAME=$(printf '%s' "$INFO" | node "$BOX_FIELD" name) \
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
node -e 'const fs=require("fs"), path=require("path");
const remote=process.env.REMOTE||"";
// Python str.splitlines(): every line-break char, no trailing empty line.
const splitlines=(t)=>{ const a=t.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/); if (a.length && a[a.length-1]==="") a.pop(); return a; };
const cut=(t,n)=>Array.from(t).slice(0,n).join("");
const isdigit=(t)=>/^[0-9]+$/.test(t);
const ascii=(j)=>j.replace(/[\u007f-\uffff]/g,(c)=>"\\u"+c.charCodeAt(0).toString(16).padStart(4,"0"));
let mode=null;
const sessions=[], windows=[], captures={};

function classify(text, command) {
  const low=text.toLowerCase();
  if (low.includes("auth expired") || low.includes("invalid \x27refresh_token\x27") || low.includes("token_expired"))
    return ["auth", "auth expired"];
  if (low.includes("selected model is at capacity") || low.includes("rate limit") || low.includes("limit to reset"))
    return ["blocked", "model/limit"];
  if (low.includes("working (") || low.includes("esc to interrupt") || low.includes("◦ working"))
    return ["working", "working"];
  if (low.includes("pasted-wedge") || low.includes("staged-wedge"))
    return ["watch", "unwedge loop"];
  if (low.includes("[tg-ping") || low.includes("[orch-ping")) {
    if (low.includes("idle ->")) return ["watch", "pinging idle"];
    return ["watch", "watching"];
  }
  if (low.includes("worked for") || low.includes("completed and pushed") || low.includes("landed+pushed"))
    return ["done", "done"];
  if (command === "node") return ["working", "agent"];
  if (command === "bash") return ["idle", "shell"];
  return ["idle", command || "idle"];
}

const cleanLine=(raw)=>raw.replace(/\s+/g, " ").trim();

function usefulDetail(text, state, status) {
  const lines=splitlines(text).map(cleanLine).filter(Boolean);
  const noise=[
    "gpt-", "tab to queue message", "ctrl + t to view transcript",
    "context left", "›", "└", "• ran", "• explored",
    "[substrate-dispatch-core]:", "working (", "esc to interrupt",
  ];
  const priority=[
    "auth expired", "invalid \x27refresh_token\x27", "token_expired",
    "selected model is at capacity", "rate limit", "limit to reset",
    "completed and pushed", "landed+pushed", "build green",
    "focused results:", "metrics unchanged", "retroarch",
    "idle ->", "alert:", "pasted-wedge", "staged-wedge",
  ];
  for (const raw of [...lines].reverse()) {
    const low=raw.toLowerCase();
    if (priority.some((p)=>low.includes(p))) return cut(raw, 160);
  }
  for (const raw of [...lines].reverse()) {
    const low=raw.toLowerCase();
    if (noise.some((n)=>low.startsWith(n) || low.includes(n))) continue;
    if (Array.from(raw).length < 6) continue;
    return cut(raw, 160);
  }
  return status;
}

for (const line of splitlines(remote)) {
  if (line==="SESSIONS") { mode="sessions"; continue; }
  if (line==="WINDOWS") { mode="windows"; continue; }
  if (line==="CAPTURES") { mode="captures"; continue; }
  if (!line.trim()) continue;
  const parts=line.split("\t");
  if (mode==="sessions" && parts.length>=3) {
    sessions.push({
      name: parts[0],
      windows: isdigit(parts[1]) ? parseInt(parts[1],10) : 0,
      created: isdigit(parts[2]) ? parseInt(parts[2],10) : 0,
    });
  } else if (mode==="windows" && parts.length>=6) {
    windows.push({
      session: parts[0],
      index: isdigit(parts[1]) ? parseInt(parts[1],10) : 0,
      name: parts[2],
      active: parts[3]==="1",
      path: parts[4],
      command: parts[5],
    });
  } else if (mode==="captures" && parts.length>=2) {
    try { captures[parts[0]]=Buffer.from(parts[1],"base64").toString("utf8"); }
    catch { captures[parts[0]]=""; }
  }
}
for (const w of windows) {
  const text=Object.hasOwn(captures, w.session+":"+w.index) ? captures[w.session+":"+w.index] : "";
  const [state,label]=classify(text, w.command||"");
  let last="";
  for (const raw of splitlines(text).reverse()) {
    const s=raw.replace(/\s+/g, " ").trim();
    if (s) { last=s; break; }
  }
  w.state=state;
  w.status=label;
  w.last=cut(last,160);
  w.detail=usefulDetail(text,state,label);
}
const payload={
  ok: true,
  ts: Date.now(),
  box: {
    id: process.env.BOX_BUILD_ID||"",
    ip: process.env.BOX_IP||"",
    state: process.env.BOX_STATE||"",
    name: process.env.BOX_NAME||"",
  },
  sessions,
  windows,
};
if (process.env.OUT === undefined) throw new Error("OUT not set");
const OUT=process.env.OUT, tmp=OUT+".tmp";
fs.mkdirSync(path.dirname(OUT), {recursive: true});
fs.writeFileSync(tmp, ascii(JSON.stringify(payload)));
fs.renameSync(tmp, OUT);
console.log(`${sessions.length} sessions, ${windows.length} windows -> ${OUT}`);'
