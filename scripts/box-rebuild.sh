#!/usr/bin/env bash
# Fast incremental rebuild on a long-running Ascii Box.
#
# Pushes committed HEAD, runs `make apk`, pulls the APK to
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
#   JSC_LIB            — defaults to $REPO_DIR/vibe/lib/libjsc.so fallback
#   KEYSTORE           — local path to a *.keystore. If set, gets pushed +
#                        used to sign. Defaults to .box-state/release.keystore
#                        under REPO_DIR if present.
#   REMOTE_KEYSTORE    — keystore path ON THE BOX, used when no local KEYSTORE
#                        exists. Default $HOME/work/berry-os/release.keystore,
#                        which is where the key that signs real installs lives.
#   KEYSTORE_PASS      — keystore + key password. default "android" (matches
#                        both that key and the Makefile's generated one).
#   KEY_ALIAS          — default "androiddebugkey"
#   VERSION_CODE       — default git rev-list count of HEAD (monotonic, safe
#                        against INSTALL_FAILED_VERSION_DOWNGRADE)
#   VERSION_NAME       — default git describe
#   SOURCE_REF         — git ref to build. default HEAD
#   INCLUDE_WORKTREE_DIFF — set to 1 to apply local tracked changes on top
#                        of SOURCE_REF before rsyncing to the box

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
SOURCE_REF="${SOURCE_REF:-HEAD}"
INCLUDE_WORKTREE_DIFF="${INCLUDE_WORKTREE_DIFF:-0}"

DEFAULT_KEYSTORE="$REPO_DIR/.box-state/release.keystore"
KEYSTORE="${KEYSTORE:-}"
if [ -z "$KEYSTORE" ] && [ -f "$DEFAULT_KEYSTORE" ]; then
  KEYSTORE="$DEFAULT_KEYSTORE"
fi
# Where that key sits on the box when it was never copied out (the usual case).
REMOTE_KEYSTORE="${REMOTE_KEYSTORE:-\$HOME/work/berry-os/release.keystore}"
KEYSTORE_PASS="${KEYSTORE_PASS:-android}"
KEY_ALIAS="${KEY_ALIAS:-androiddebugkey}"
VERSION_CODE="${VERSION_CODE:-$(cd "$REPO_DIR" && git rev-list --count "$SOURCE_REF")}"
VERSION_NAME="${VERSION_NAME:-$(cd "$REPO_DIR" && git describe --tags --always "$SOURCE_REF" 2>/dev/null || git rev-parse --short "$SOURCE_REF")}"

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
# --append-verify is for resuming huge binary transfers over a
# flaky phone link. It must NOT be used for the source tree: it skips any file
# whose destination is >= the source size, so a file that SHRANK (e.g. dc0e619
# cut Android.mk from ~60 to 32 lines) is silently left stale on the box and you
# build old sources. Use a plain delta rsync for source, --append-verify only
# for big prebuilt libs.
RSYNC=(rsync -az --partial --append-verify --info=progress2 -e "$SSH")
RSYNC_SRC=(rsync -az --partial --checksum --info=progress2 -e "$SSH")

# 2. push a clean export of SOURCE_REF. The export directory keeps transfers
# resumable via rsync without allowing unrelated working-tree edits into APKs.
log "rsync source ref $SOURCE_REF"
cd "$REPO_DIR"
SRC_TMP="${TMPDIR:-/data/data/com.vibe.os/files/usr/tmp}/box-rebuild-src.$$"
rm -rf "$SRC_TMP"
mkdir -p "$SRC_TMP"
trap 'rm -rf "$SRC_TMP"' EXIT
git archive --format=tar "$SOURCE_REF" | tar -C "$SRC_TMP" -xf -
if [ "$INCLUDE_WORKTREE_DIFF" = "1" ]; then
  log "applying local tracked diff on top of $SOURCE_REF"
  git diff --binary "$SOURCE_REF" | (cd "$SRC_TMP" && git apply --whitespace=nowarn --unsafe-paths -)
fi
"${RSYNC_SRC[@]}" --delete "$SRC_TMP"/ "user@$IP:work/berry-os/"

# Ensure JSC prebuilts exist. They are intentionally not tracked in git archive
# builds, so recover them from the box sysroot or the local runtime copy.
log "checking JSC prebuilts"
$SSH "user@$IP" '
  set -e
  cd ~/work/berry-os
  if [ ! -f third_party/jsc/include/JavaScriptCore/JavaScript.h ] &&
     [ -d app/sysroot/usr/include/JavaScriptCore ]; then
    mkdir -p third_party/jsc/include
    cp -a app/sysroot/usr/include/JavaScriptCore third_party/jsc/include/
  fi
'
JSC_LIB="${JSC_LIB:-$REPO_DIR/vibe/lib/libjsc.so}"
if ! $SSH "user@$IP" 'test -f ~/work/berry-os/third_party/jsc/lib/arm64-v8a/libjsc.so'; then
  if [ ! -f "$JSC_LIB" ]; then
    echo "missing JSC lib on box and local fallback not found: $JSC_LIB"
    echo "run scripts/setup-jsc.sh on the box or set JSC_LIB"
    exit 2
  fi
  log "rsync JSC lib"
  $SSH "user@$IP" 'mkdir -p ~/work/berry-os/third_party/jsc/lib/arm64-v8a'
  "${RSYNC[@]}" "$JSC_LIB" "user@$IP:work/berry-os/third_party/jsc/lib/arm64-v8a/libjsc.so"
fi

# 3. push keystore if we have one (so the APK signature matches the
#    currently-installed Vibe and updates don't trigger an uninstall)
if [ -n "$KEYSTORE" ] && [ -f "$KEYSTORE" ]; then
  log "rsync keystore"
  "${RSYNC[@]}" "$KEYSTORE" "user@$IP:work/berry-os/release.keystore"
  SIGN_VARS="KEYSTORE_PATH=\$HOME/work/berry-os/release.keystore \
KEYSTORE_PASS=$KEYSTORE_PASS \
KEY_ALIAS=$KEY_ALIAS \
KEY_PASS=$KEYSTORE_PASS"
elif $SSH "user@$IP" "test -f $REMOTE_KEYSTORE"; then
  # The signing key has always lived on the box and nowhere else. Use it in
  # place rather than silently falling back to the box's generated debug
  # keystore, which produces a different cert and an uninstallable upgrade.
  log "using box-local keystore $REMOTE_KEYSTORE"
  SIGN_VARS="KEYSTORE_PATH=$REMOTE_KEYSTORE \
KEYSTORE_PASS=$KEYSTORE_PASS \
KEY_ALIAS=$KEY_ALIAS \
KEY_PASS=$KEYSTORE_PASS"
else
  log "no keystore — will use debug keystore on box (sig won't match existing install)"
  SIGN_VARS=""
fi

# 4. build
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
log "rsync APK -> $APK_DEST"
mkdir -p "$(dirname "$APK_DEST")"
"${RSYNC_SRC[@]}" "user@$IP:work/berry-os/build/vibe-os.apk" "$APK_DEST"
ls -la "$APK_DEST"
sha256sum "$APK_DEST" 2>/dev/null | head -c 80; echo

log "done. install:"
echo "  open Google Files app -> Downloads -> tap vibe-os.apk"
echo "  (am start ACTION_VIEW with file:// is blocked on Android Q+;"
echo "   pm install can't read /sdcard fuse from non-shell UID)"
