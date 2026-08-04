#!/usr/bin/env bash
# Build bootstrap-aarch64.tar.gz on an Ascii Box, pull it back to /sdcard.
# Parallel to box-rebuild.sh (which builds the APK). Drives a long-lived
# "packages base" box that was seeded by scripts/box-bootstrap-pkgs.sh.
#
# The actual build runs INSIDE a detached tmux session on the box so the
# phone losing network / closing the terminal doesn't kill it. Re-run with
# ATTACH=1 to live-tail; LOG=1 to print the saved log; STATUS=1 to check
# whether a build is still running.
#
# Env vars (with sensible defaults):
#   BOX_API_KEY        — required, set in ~/.box-env
#   BOX_PKGS_BASE_ID   — required, the bootstrap-pkgs base box id (bx_...)
#   BOX_SSH_KEY        — defaults to git's id_ed25519 on bionic home
#   TARBALL_DEST       — defaults to /sdcard/berry-os/vibe/bootstrap-aarch64.tar.gz
#   REPO_DIR           — defaults to /sdcard/berry-os
#   PACKAGES           — packages to (re)build before assembling. Default: just
#                        the additions on top of the snapshot's seed list.
#   FORCE_FULL         — set to 1 to rebuild everything in vibe-packages
#   ATTACH             — set to 1 to ssh -t into the running tmux session
#   STATUS             — set to 1 to print whether a build is running and exit
#   LOG                — set to 1 to print the last build log and exit
#   FORK               — set to 0 to run directly on BOX_PKGS_BASE_ID instead of
#                        forking. Default 1 (fork to keep base clean).

set -euo pipefail

for d in "$HOME" /data/data/com.vibe.os/files/home; do
  [ -f "$d/.box-env" ] && . "$d/.box-env"
  [ -f "$d/.box-scratch/box-ids" ] && . "$d/.box-scratch/box-ids"
done

: "${BOX_API_KEY:?must set BOX_API_KEY (or write ~/.box-env)}"
: "${BOX_PKGS_BASE_ID:?must set BOX_PKGS_BASE_ID (the vibe-packages base box id)}"
BOX_SSH_KEY="${BOX_SSH_KEY:-/data/data/com.vibe.os/files/home/.ssh/id_ed25519}"
TARBALL_DEST="${TARBALL_DEST:-/sdcard/berry-os/vibe/bootstrap-aarch64.tar.gz}"
REPO_DIR="${REPO_DIR:-/sdcard/berry-os}"
PACKAGES="${PACKAGES:-jq ripgrep tmux gh fd tree dnsutils netcat-openbsd rsync ugrep}"
FORCE_FULL="${FORCE_FULL:-0}"
ATTACH="${ATTACH:-0}"
STATUS="${STATUS:-0}"
LOG="${LOG:-0}"
FORK="${FORK:-1}"

API="https://ascii.dev/api/box/v1"
AUTH=(-H "Authorization: Bearer $BOX_API_KEY")
TMUX_SESSION="vibe-pkgs-build"
REMOTE_LOG="\$HOME/work/vibe-packages/last-build.log"
REMOTE_DONE="\$HOME/work/vibe-packages/last-build.done"

log() { printf '%s\n' "=== $* ==="; }

# 1. resolve which box to use (fork by default, or use base directly)
if [ "$FORK" = "1" ] && [ "$STATUS" != "1" ] && [ "$ATTACH" != "1" ] && [ "$LOG" != "1" ]; then
  log "forking $BOX_PKGS_BASE_ID"
  FORK_RESP=$(curl -sS -X POST "$API/boxes/$BOX_PKGS_BASE_ID/fork" \
    "${AUTH[@]}" -H "Content-Type: application/json" \
    -d "{\"name\":\"vibe-pkgs-build-$(date +%s)\",\"ttlSeconds\":null}")
  BOX_ID=$(printf '%s' "$FORK_RESP" | python3 -c \
    'import sys,json;print(json.load(sys.stdin).get("box",{}).get("id",""))')
  [ -n "$BOX_ID" ] || { echo "fork failed: $FORK_RESP"; exit 2; }
  echo "fork id: $BOX_ID"
  DELETE_AFTER=1
else
  BOX_ID="$BOX_PKGS_BASE_ID"
  DELETE_AFTER=0
fi

# 2. wait for state=idle|running and grab IP
log "waiting for $BOX_ID"
for i in $(seq 1 60); do
  INFO=$(curl -sS "$API/boxes/$BOX_ID" "${AUTH[@]}")
  STATE=$(printf '%s' "$INFO" | python3 -c \
    'import sys,json;print(json.load(sys.stdin).get("box",{}).get("state",""))')
  IP=$(printf '%s' "$INFO" | python3 -c \
    'import sys,json;print(json.load(sys.stdin).get("box",{}).get("ip",""))')
  case "$STATE" in
    idle|running) break ;;
    archived|archiving) echo "base box archived; disk is gone."; exit 2 ;;
  esac
  sleep 2
done
[ -n "$IP" ] || { echo "no IP for $BOX_ID (state=$STATE)"; exit 2; }
echo "state=$STATE  ip=$IP"

SSH="ssh -i $BOX_SSH_KEY -o StrictHostKeyChecking=accept-new \
     -o UserKnownHostsFile=$HOME/.ssh/known_hosts"
SCP="scp -i $BOX_SSH_KEY -o StrictHostKeyChecking=accept-new \
     -o UserKnownHostsFile=$HOME/.ssh/known_hosts -q"

cleanup_fork() {
  if [ "$DELETE_AFTER" = "1" ] && [ -n "${BOX_ID:-}" ]; then
    log "deleting fork $BOX_ID"
    curl -sS -X DELETE "$API/boxes/$BOX_ID" "${AUTH[@]}" >/dev/null || true
  fi
}
trap cleanup_fork EXIT

# --- modes that don't start a new build ---
if [ "$STATUS" = "1" ]; then
  $SSH "user@$IP" "tmux has-session -t $TMUX_SESSION 2>/dev/null && echo RUNNING \
    || (test -f $REMOTE_DONE && echo \"DONE: \$(cat $REMOTE_DONE)\" || echo IDLE)"
  exit 0
fi
if [ "$ATTACH" = "1" ]; then
  log "attaching to tmux session $TMUX_SESSION (Ctrl-b d to detach)"
  exec $SSH -t "user@$IP" "tmux attach -t $TMUX_SESSION"
fi
if [ "$LOG" = "1" ]; then
  $SSH "user@$IP" "tail -200 $REMOTE_LOG 2>/dev/null || echo 'no log yet'"
  exit 0
fi

# 3. push latest berry-os HEAD (for scripts/build-bootstrap.sh) and a fresh
#    vibe-packages pull. Only HEAD-tracked files — keeps it small.
log "pushing HEAD source"
cd "$REPO_DIR"
git archive --format=tar HEAD | $SSH "user@$IP" \
  'mkdir -p ~/work/berry-os && cd ~/work/berry-os && tar x'

log "pulling latest termux-packages, re-applying com.vibe.os patch"
# Pull is best-effort — local sed makes the tree dirty. If git refuses,
# bail and let the user resolve. The patch is re-applied unconditionally
# (idempotent) so it survives any pull that touched scripts/properties.sh.
$SSH "user@$IP" bash <<'REMOTE'
set -e
cd ~/work/vibe-packages
git stash --keep-index -u 2>/dev/null || true
git pull --ff-only 2>&1 | tail -5 || echo "(pull skipped; using current tree)"
sed -i 's|^TERMUX_APP__PACKAGE_NAME=.*|TERMUX_APP__PACKAGE_NAME="com.vibe.os"|' \
  scripts/properties.sh
grep '^TERMUX_APP__PACKAGE_NAME=' scripts/properties.sh
REMOTE

# 4. refuse to start a second build if one is already running
EXISTING=$($SSH "user@$IP" "tmux has-session -t $TMUX_SESSION 2>/dev/null && echo yes || echo no")
if [ "$EXISTING" = "yes" ]; then
  echo "a build is already running in tmux session '$TMUX_SESSION' on $BOX_ID."
  echo "ATTACH=1 $0   # to watch"
  echo "STATUS=1 $0   # to peek"
  exit 3
fi

# 5. start the build inside detached tmux. Survives phone disconnect.
if [ "$FORCE_FULL" = "1" ]; then
  BUILD_PKGS=""  # build-package.sh with no args = everything dirty
  PKG_LABEL="full"
else
  BUILD_PKGS="$PACKAGES"
  PKG_LABEL="$PACKAGES"
fi

log "starting build in tmux session '$TMUX_SESSION' ($PKG_LABEL)"
$SSH "user@$IP" bash <<REMOTE
set -e
rm -f ~/work/vibe-packages/last-build.done
tmux new-session -d -s $TMUX_SESSION "bash -lc '
  set -e
  cd ~/work/vibe-packages
  echo \"[\$(date -Is)] build starting: $PKG_LABEL\" | tee last-build.log
  sudo ./scripts/run-docker.sh ./build-package.sh -a aarch64 $BUILD_PKGS 2>&1 \
    | tee -a last-build.log
  echo \"[\$(date -Is)] packaging tarball\" | tee -a last-build.log
  mkdir -p ~/work/berry-os/vibe-packages
  cp -a ~/work/vibe-packages/output ~/work/berry-os/vibe-packages/output
  cd ~/work/berry-os
  bash scripts/build-bootstrap.sh 2>&1 | tee -a ~/work/vibe-packages/last-build.log
  echo \"OK \$(date -Is)\" > ~/work/vibe-packages/last-build.done
'
REMOTE
echo "tmux session started on $BOX_ID."
echo "  ATTACH=1 $0    # live-tail (Ctrl-b d to detach)"
echo "  STATUS=1 $0    # check running/done"
echo "  LOG=1    $0    # last 200 lines"
echo
echo "phone can disconnect; build keeps running."

# 6. if invoked with WAIT=1, poll until done, then pull
if [ "${WAIT:-0}" = "1" ]; then
  log "polling for completion (WAIT=1)"
  while true; do
    DONE=$($SSH "user@$IP" "test -f ~/work/vibe-packages/last-build.done && echo yes || echo no")
    [ "$DONE" = "yes" ] && break
    sleep 30
  done
  log "build done, pulling tarball"
  mkdir -p "$(dirname "$TARBALL_DEST")"
  $SCP "user@$IP:work/berry-os/build/bootstrap-aarch64.tar.gz" "$TARBALL_DEST"
  ls -la "$TARBALL_DEST"
  sha256sum "$TARBALL_DEST" 2>/dev/null | head -c 80; echo
  DELETE_AFTER=1
else
  echo "to pull the tarball later (after STATUS=1 shows DONE):"
  echo "  $SCP user@$IP:work/berry-os/build/bootstrap-aarch64.tar.gz $TARBALL_DEST"
  # don't delete the fork — user is going to come back and grab the tarball
  DELETE_AFTER=0
fi
