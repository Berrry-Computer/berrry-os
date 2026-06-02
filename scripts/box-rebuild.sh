#!/usr/bin/env bash
# Fast incremental rebuild on a long-running Ascii Box.
#
# Pushes the current HEAD source tree, runs `make apk`, pulls the APK to
# /sdcard/Download. Assumes you've already bootstrapped the toolchain on the
# box once (see scripts/box-bootstrap.sh + docs/ascii-box-builds.md) and that
# you have NOT /stop'd the box (archive eats the disk content — keep it
# running between builds).
#
# Env vars (with sensible defaults):
#   BOX_API_KEY        — required, set in ~/.box-env
#   BOX_BUILD_ID       — required, the long-lived build box id (bx_...)
#   BOX_SSH_KEY        — defaults to git's id_ed25519 on bionic home
#   APK_DEST           — defaults to /sdcard/Download/vibe-os.apk
#   REPO_DIR           — defaults to /sdcard/berry-os
#   WPE_LIB_DIR        — defaults to $REPO_DIR/third_party/wpe/lib/arm64-v8a
#   PUSH_WPE           — set to 1 to (re)push WPE libs this run; default 0

set -euo pipefail

# Resolve config. On-device $HOME is /sdcard/berry-os but the real bionic
# home is at /data/data/com.vibe.os/files/home — env file + box-ids live
# there.
for d in "$HOME" /data/data/com.vibe.os/files/home; do
  [ -f "$d/.box-env" ] && . "$d/.box-env"
  [ -f "$d/.box-scratch/box-ids" ] && . "$d/.box-scratch/box-ids"
done

: "${BOX_API_KEY:?must set BOX_API_KEY (or write ~/.box-env)}"
: "${BOX_BUILD_ID:?must set BOX_BUILD_ID (or write ~/.box-scratch/box-ids)}"
BOX_SSH_KEY="${BOX_SSH_KEY:-/data/data/com.vibe.os/files/home/.ssh/id_ed25519}"
APK_DEST="${APK_DEST:-/sdcard/Download/vibe-os.apk}"
REPO_DIR="${REPO_DIR:-/sdcard/berry-os}"
WPE_LIB_DIR="${WPE_LIB_DIR:-$REPO_DIR/third_party/wpe/lib/arm64-v8a}"
PUSH_WPE="${PUSH_WPE:-0}"

API="https://ascii.dev/api/box/v1"
AUTH=(-H "Authorization: Bearer $BOX_API_KEY")

log() { printf '%s\n' "=== $* ==="; }

# 1. resolve current IP (changes across stop/resume)
log "looking up $BOX_BUILD_ID"
INFO=$(curl -sS "$API/boxes/$BOX_BUILD_ID" "${AUTH[@]}")
STATE=$(printf '%s' "$INFO" | python3 -c \
  'import sys,json;print(json.load(sys.stdin).get("box",{}).get("state",""))')
IP=$(printf '%s' "$INFO" | python3 -c \
  'import sys,json;print(json.load(sys.stdin).get("box",{}).get("ip",""))')
echo "state=$STATE  ip=$IP"

case "$STATE" in
  idle|running) ;;
  archived|archiving)
    echo "box is $STATE — disk contents are gone (Ascii bug)."
    echo "to keep boxes alive: pass ttlSeconds:0 on create, or run a"
    echo "keepalive curl GET against /boxes/\$BOX_ID every ~30 min."
    echo "for now: create a fresh box, re-bootstrap, update BOX_BUILD_ID."
    exit 2 ;;
  *) echo "unexpected state $STATE; aborting"; exit 2 ;;
esac

SSH="ssh -i $BOX_SSH_KEY -o StrictHostKeyChecking=accept-new \
     -o UserKnownHostsFile=$HOME/.ssh/known_hosts"
SCP="scp -i $BOX_SSH_KEY -o StrictHostKeyChecking=accept-new \
     -o UserKnownHostsFile=$HOME/.ssh/known_hosts -q"

# 2. push HEAD source (git archive = tracked files only, ~20 MB)
log "pushing HEAD source"
cd "$REPO_DIR"
git archive --format=tar HEAD | $SSH "user@$IP" \
  'mkdir -p ~/work/berry-os && cd ~/work/berry-os && tar x'

# 3. optionally re-push WPE libs (only if PUSH_WPE=1)
if [ "$PUSH_WPE" = "1" ]; then
  log "pushing WPE libs"
  if [ ! -d "$WPE_LIB_DIR" ]; then
    echo "WPE dir not found at $WPE_LIB_DIR"; exit 2
  fi
  cd "$WPE_LIB_DIR"
  tar c . | $SSH "user@$IP" \
    'mkdir -p ~/work/berry-os/third_party/wpe/lib/arm64-v8a \
     && cd $_ && tar x'
fi

# 4. build
log "make apk on box"
$SSH "user@$IP" '
  set -e
  cd ~/work/berry-os
  export ANDROID_HOME=~/android-sdk
  make SDK=$ANDROID_HOME NDK=$ANDROID_HOME/ndk/28.0.13004108 apk \
    2>&1 | tail -25
  echo
  ls -la build/vibe-os.apk
'

# 5. pull APK to phone
log "pulling APK -> $APK_DEST"
mkdir -p "$(dirname "$APK_DEST")"
$SCP "user@$IP:work/berry-os/build/vibe-os.apk" "$APK_DEST"
ls -la "$APK_DEST"
sha256sum "$APK_DEST" 2>/dev/null | head -c 80; echo

log "done. install with:"
echo "  am start -a android.intent.action.VIEW \\"
echo "    -t application/vnd.android.package-archive \\"
echo "    -d file://$APK_DEST"
