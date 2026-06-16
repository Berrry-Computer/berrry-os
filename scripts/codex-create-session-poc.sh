#!/data/data/com.vibe.os/files/usr/bin/bash
# Proof of concept: create a real Codex session headlessly, discover its
# generated thread id from JSONL, and print the resume command.
#
# This intentionally does not write Codex's sqlite DB. Codex creates the
# thread/transcript through its own supported `exec` path; we parse the
# `thread.started` JSONL event and only use sqlite as a fallback.

set -euo pipefail

PREFIX=/data/data/com.vibe.os/files/usr
CODEX_HOME=${CODEX_HOME:-/data/data/com.vibe.os/files/home/.codex}
STATE_DB="$CODEX_HOME/state_5.sqlite"
CWD_ARG=${1:-/storage/emulated/0/berry-os}
PROMPT=${2:-"Initialize this session for later interactive resume. Do not modify files. Reply only: ready."}

SQLITE=${SQLITE:-sqlite3}
CODEX=${CODEX:-codex}
OUT_DIR=${TMPDIR:-/data/data/com.vibe.os/files/usr/tmp}
OUT_JSONL="$OUT_DIR/codex-create-session-poc.jsonl"

if ! command -v "$CODEX" >/dev/null 2>&1; then
  echo "ERROR: codex not found in PATH" >&2
  exit 1
fi

if ! command -v "$SQLITE" >/dev/null 2>&1; then
  echo "ERROR: sqlite3 not found in PATH" >&2
  exit 1
fi

if [ ! -f "$STATE_DB" ]; then
  echo "ERROR: Codex state DB not found: $STATE_DB" >&2
  exit 1
fi

sql_quote() {
  # SQLite string literal quote: ' -> ''
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/''/g")"
}

CWD_SQL=$(sql_quote "$CWD_ARG")

before_created=$("$SQLITE" "$STATE_DB" \
  "select coalesce(max(created_at), 0) from threads where cwd = $CWD_SQL;")

before_id=$("$SQLITE" "$STATE_DB" \
  "select coalesce(id, '') from threads where cwd = $CWD_SQL order by created_at desc, updated_at desc limit 1;")

echo "creating Codex session in: $CWD_ARG" >&2
echo "before: created_at=$before_created id=${before_id:-none}" >&2

# Do not pass --ephemeral: we need Codex to persist the thread and rollout file.
# --json emits the generated thread id as the first thread.started event.
mkdir -p "$OUT_DIR"
"$CODEX" exec --json --cd "$CWD_ARG" "$PROMPT" >"$OUT_JSONL" </dev/null

id=$(awk '
  /"type":"thread.started"/ {
    if (match($0, /"thread_id":"[^"]+"/)) {
      s = substr($0, RSTART, RLENGTH)
      sub(/^"thread_id":"/, "", s)
      sub(/"$/, "", s)
      print s
      exit
    }
  }
' "$OUT_JSONL")

row=
if [ -n "$id" ]; then
  ID_SQL=$(sql_quote "$id")
  row=$("$SQLITE" -separator $'\t' "$STATE_DB" "
    select id, created_at, updated_at, title, rollout_path
    from threads
    where id = $ID_SQL
    limit 1;
  ")
fi

if [ -z "$row" ]; then
  echo "warning: thread.started id missing from JSONL or DB; falling back to newest thread row" >&2
  row=$("$SQLITE" -separator $'\t' "$STATE_DB" "
    select id, created_at, updated_at, title, rollout_path
    from threads
    where cwd = $CWD_SQL
      and created_at >= $before_created
      and id != '$(printf '%s' "$before_id" | sed "s/'/''/g")'
    order by created_at desc, updated_at desc
    limit 1;
  ")
fi

if [ -z "$row" ]; then
  row=$("$SQLITE" -separator $'\t' "$STATE_DB" "
    select id, created_at, updated_at, title, rollout_path
    from threads
    where cwd = $CWD_SQL
    order by created_at desc, updated_at desc
    limit 1;
  ")
fi

if [ -z "$row" ]; then
  echo "ERROR: no Codex thread found after exec" >&2
  exit 1
fi

IFS=$'\t' read -r id created_at updated_at title rollout_path <<EOF
$row
EOF

if [ -z "$id" ]; then
  echo "ERROR: Codex thread row had no id" >&2
  exit 1
fi

echo "created id: $id"
echo "created_at: $created_at"
echo "updated_at: $updated_at"
echo "title: $title"
echo "rollout: $rollout_path"
echo
echo "resume:"
echo "  codex resume $id"
echo
echo "resume with prompt:"
echo "  codex resume $id \"continue\""
echo
echo "json events:"
echo "  $OUT_JSONL"
