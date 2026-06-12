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
#   KEYSTORE           — local path to a *.keystore. If set, gets pushed +
#                        used to sign. Defaults to .box-state/release.keystore
#                        under REPO_DIR if present.
#   KEYSTORE_PASS      — keystore + key password. default "android" (matches
#                        the Makefile's auto-generated debug keystore).
#   KEY_ALIAS          — default "androiddebugkey"
#   VERSION_CODE       — default git rev-list count of HEAD (monotonic, safe
#                        against INSTALL_FAILED_VERSION_DOWNGRADE)
#   VERSION_NAME       — default git describe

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

DEFAULT_KEYSTORE="$REPO_DIR/.box-state/release.keystore"
KEYSTORE="${KEYSTORE:-}"
if [ -z "$KEYSTORE" ] && [ -f "$DEFAULT_KEYSTORE" ]; then
  KEYSTORE="$DEFAULT_KEYSTORE"
fi
KEYSTORE_PASS="${KEYSTORE_PASS:-android}"
KEY_ALIAS="${KEY_ALIAS:-androiddebugkey}"
VERSION_CODE="${VERSION_CODE:-$(cd "$REPO_DIR" && git rev-list --count HEAD)}"
VERSION_NAME="${VERSION_NAME:-$(cd "$REPO_DIR" && git describe --tags --always 2>/dev/null || echo dev)}"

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
    echo "to keep boxes alive: pass ttlSeconds:null on create"
    echo "(0 is invalid; null disables auto-stop — verified 2026-06-01)."
    echo "for now: create a fresh box, re-bootstrap, update BOX_BUILD_ID."
    exit 2 ;;
  *) echo "unexpected state $STATE; aborting"; exit 2 ;;
esac

# known_hosts must live on a writable fs. $HOME is /sdcard (fuse) on-device and
# can't create the file ("Failed to add the host..."), so anchor it next to the
# ssh key (bionic home), falling back to $HOME elsewhere.
KNOWN_HOSTS="${KNOWN_HOSTS:-$(dirname "$BOX_SSH_KEY")/known_hosts}"
mkdir -p "$(dirname "$KNOWN_HOSTS")" 2>/dev/null || KNOWN_HOSTS="$HOME/.ssh/known_hosts"

SSH="ssh -i $BOX_SSH_KEY -o StrictHostKeyChecking=accept-new \
     -o UserKnownHostsFile=$KNOWN_HOSTS"
SCP="scp -i $BOX_SSH_KEY -o StrictHostKeyChecking=accept-new \
     -o UserKnownHostsFile=$KNOWN_HOSTS -q"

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

# 4. push keystore if we have one (so the APK signature matches the
#    currently-installed Vibe and updates don't trigger an uninstall)
if [ -n "$KEYSTORE" ] && [ -f "$KEYSTORE" ]; then
  log "pushing keystore"
  $SCP "$KEYSTORE" "user@$IP:work/berry-os/release.keystore"
  SIGN_VARS="KEYSTORE_PATH=\$HOME/work/berry-os/release.keystore \
KEYSTORE_PASS=$KEYSTORE_PASS \
KEY_ALIAS=$KEY_ALIAS \
KEY_PASS=$KEYSTORE_PASS"
else
  log "no keystore — will use debug keystore on box (sig won't match existing install)"
  SIGN_VARS=""
fi

# 5. build
log "make apk on box (versionCode=$VERSION_CODE, versionName=$VERSION_NAME)"
$SSH "user@$IP" "
  set -e
  cd ~/work/berry-os
  export ANDROID_HOME=\$HOME/android-sdk
  make SDK=\$ANDROID_HOME NDK=\$ANDROID_HOME/ndk/28.0.13004108 \
    $SIGN_VARS \
    VERSION_CODE=$VERSION_CODE \
    VERSION_NAME=$VERSION_NAME \
    apk 2>&1 | tail -25
  echo
  ls -la build/vibe-os.apk
"

# 5. pull APK to phone
log "pulling APK -> $APK_DEST"
mkdir -p "$(dirname "$APK_DEST")"
$SCP "user@$IP:work/berry-os/build/vibe-os.apk" "$APK_DEST"
ls -la "$APK_DEST"
sha256sum "$APK_DEST" 2>/dev/null | head -c 80; echo

log "done. install:"
echo "  open Google Files app -> Downloads -> tap vibe-os.apk"
echo "  (am start ACTION_VIEW with file:// is blocked on Android Q+;"
echo "   pm install can't read /sdcard fuse from non-shell UID)"
