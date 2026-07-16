#!/usr/bin/env bash
# Back up Claude and Codex session history without copying auth tokens.
#
# Usage:
#   bash scripts/backup-agent-sessions.sh
#   bash scripts/backup-agent-sessions.sh --full
#   bash scripts/backup-agent-sessions.sh /path/to/backup-root
#
# Default mode is incremental. The first run creates a full baseline because
# there is no snapshot file yet; later runs include only changes. Keep the
# matching .snar file beside the archives if you want increments to stay small.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
FULL=0
OUT_ROOT="$PROJECT_DIR/_bak"
for arg in "$@"; do
  case "$arg" in
    --full)
      FULL=1
      ;;
    --help|-h)
      sed -n '1,12p' "$0"
      exit 0
      ;;
    *)
      OUT_ROOT="$arg"
      ;;
  esac
done

STAMP="$(date -u +%Y%m%d-%H%M%S-utc)"
BACKUP_DIR="$OUT_ROOT/agent-sessions-$STAMP"
ARCHIVE="$BACKUP_DIR/claude-codex-sessions.tar.gz"
MANIFEST="$BACKUP_DIR/manifest.txt"
PATH_LIST="$BACKUP_DIR/paths.txt"
SNAPSHOT="$OUT_ROOT/agent-sessions.snar"

CODEX_HOME_DEFAULT="/data/data/com.vibe.os/files/home/.codex"
CODEX_HOME_DIR="${CODEX_HOME:-$CODEX_HOME_DEFAULT}"

mkdir -p "$BACKUP_DIR"
: > "$PATH_LIST"

if [ "$FULL" = "1" ]; then
  rm -f "$SNAPSHOT"
fi

canonical_path() {
  local path="$1"
  if command -v realpath >/dev/null 2>&1; then
    realpath "$path" 2>/dev/null || printf '%s\n' "$path"
  else
    (cd "$(dirname "$path")" 2>/dev/null && printf '%s/%s\n' "$(pwd)" "$(basename "$path")") || printf '%s\n' "$path"
  fi
}

list_has_path() {
  local path="$1"
  grep -Fqx "$path" "$PATH_LIST"
}

add_path() {
  local path="$1"
  [ -e "$path" ] || return 0
  path="$(canonical_path "$path")"
  list_has_path "$path" || printf '%s\n' "$path" >> "$PATH_LIST"
}

add_claude_root() {
  local root="$1"
  [ -d "$root" ] || return 0

  add_path "$root/projects"
  add_path "$root/sessions"
  add_path "$root/history.jsonl"
  add_path "$root/session-env"
  add_path "$root/file-history"
  add_path "$root/tasks"
  add_path "$root/shell-snapshots"
}

add_codex_root() {
  local root="$1"
  [ -d "$root" ] || return 0

  add_path "$root/sessions"
  add_path "$root/history.jsonl"
  add_path "$root/shell_snapshots"

  for db in state_5 logs_2 goals_1 memories_1; do
    add_path "$root/$db.sqlite"
    add_path "$root/$db.sqlite-wal"
    add_path "$root/$db.sqlite-shm"
  done
}

add_claude_root "$PROJECT_DIR/.claude"
add_claude_root "$PROJECT_DIR/vibe/.claude"

if [ -n "${HOME:-}" ] && [ "$HOME" != "$PROJECT_DIR" ]; then
  add_claude_root "$HOME/.claude"
fi

add_codex_root "$CODEX_HOME_DIR"
add_codex_root "$PROJECT_DIR/.codex"

if [ ! -s "$PATH_LIST" ]; then
  echo "No Claude or Codex session paths found." >&2
  exit 1
fi

{
  echo "agent session backup"
  echo "created_utc=$STAMP"
  if [ "$FULL" = "1" ] || [ ! -e "$SNAPSHOT" ]; then
    echo "backup_mode=full-baseline"
  else
    echo "backup_mode=incremental"
  fi
  echo "project_dir=$PROJECT_DIR"
  echo "codex_home=$CODEX_HOME_DIR"
  echo "incremental_snapshot=$SNAPSHOT"
  echo
  echo "included_paths:"
  sed 's/^/  /' "$PATH_LIST"
  echo
  echo "excluded_by_design:"
  echo "  Claude credentials, settings, plugin cache, telemetry cache"
  echo "  Codex auth.json, config.toml, proxy logs, version/model cache, temp files"
} > "$MANIFEST"

TAR_STATUS=0
tar --listed-incremental="$SNAPSHOT" -czf "$ARCHIVE" -T "$PATH_LIST" || TAR_STATUS=$?
if [ "$TAR_STATUS" -gt 1 ]; then
  echo "tar failed with status $TAR_STATUS" >&2
  exit "$TAR_STATUS"
fi
if [ "$TAR_STATUS" = "1" ]; then
  {
    echo
    echo "warnings:"
    echo "  tar reported files changed while being read; this can happen with live agent SQLite/WAL files."
  } >> "$MANIFEST"
fi

sha256sum "$ARCHIVE" > "$ARCHIVE.sha256"

echo "Wrote: $ARCHIVE"
echo "Manifest: $MANIFEST"
echo "Checksum: $ARCHIVE.sha256"
echo "Incremental snapshot: $SNAPSHOT"
if [ "$TAR_STATUS" = "1" ]; then
  echo "Warning: live files changed while being read; see manifest."
fi
