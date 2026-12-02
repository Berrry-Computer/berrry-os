#!/usr/bin/env bash
# Fast incremental rebuild on a long-running Ascii Box.
#
# Pushes committed HEAD, runs `make apk`, pulls the APK to
# /sdcard/Download. Assumes you've already bootstrapped the toolchain on the
# box once (see scripts/box-bootstrap.sh + docs/ascii-box-builds.md). A
# stopped box is resumed for the build and stopped again (BOX_KEEP_RUNNING).
#
# Env vars (with sensible defaults):
#   BOX_API_KEY        — required, set in ~/.box-env
#   BOX_BUILD_ID       — required, the long-lived build box id (bx_...)
#   BOX_SSH_KEY        — defaults to git's id_ed25519 on bionic home
#   APK_DEST           — defaults to /sdcard/Download/vibe-os.apk
#   REPO_DIR           — defaults to /sdcard/berry-os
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
#   REQUIRE_RELEASE_KEY — 1 = fail instead of falling back to the box's debug
#                        keystore (release.sh sets it unless --debug-key)
#   SOURCE_REF         — git ref to build. default HEAD
#   INCLUDE_WORKTREE_DIFF — set to 1 to apply local tracked changes on top
#                        of SOURCE_REF before rsyncing to the box
#   BOX_TARGET         — make target: apk (default) or loader-apk (the
#                        hot-.so loader; lands at APK_DEST, default
#                        /sdcard/Download/vibe-os-loader.apk; its
#                        libvibe.so is staged at SO_DEST, default
#                        REPO_DIR/vibe/lib/libvibe_real.so)
#   BOX_KEEP_RUNNING   — 1 = leave the box up after the build. Default: a
#                        stopped box is resumed for the build (1 h TTL as a
#                        backstop) and stopped again when it ends. A stop keeps
#                        the disk >= 14 days; the toolchain is also frozen in
#                        the saved snapshot berrry-apk-build (no expiry).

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
BOX_TARGET="${BOX_TARGET:-apk}"
case "$BOX_TARGET" in
  apk) APK_FILE=vibe-os.apk ;;
  loader-apk) APK_FILE=vibe-os-loader.apk ;;
  *) echo "BOX_TARGET must be apk or loader-apk" >&2; exit 2 ;;
esac
APK_DEST="${APK_DEST:-/sdcard/Download/$APK_FILE}"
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
BOX_FIELD="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)/box-field.mjs"  # .box.<field> of an API reply
AUTH=(-H "Authorization: Bearer $BOX_API_KEY")

log() { printf '%s\n' "=== $* ==="; }

# 1. resolve current IP (changes across stop/resume). A stopped box shows as
#    archived with its disk in a snapshot: resume it, stop it again at the end.
box_info() { INFO=$(curl -sS "$API/boxes/$BOX_BUILD_ID" "${AUTH[@]}"); \
  STATE=$(printf '%s' "$INFO" | node "$BOX_FIELD" state); \
  IP=$(printf '%s' "$INFO" | node "$BOX_FIELD" ip); }
log "looking up $BOX_BUILD_ID"
box_info
echo "state=$STATE  ip=$IP"
RESUMED=0
case "$STATE" in
  idle|running) ;;
  archived|archiving|stopped)
    if [ "$(printf '%s' "$INFO" | node "$BOX_FIELD" snapshotAvailable)" != True ]; then
      echo "box is $STATE with no snapshot (data expired?)."
      echo "restore: create a box from saved snapshot berrry-apk-build"
      echo "  (boat new --from berrry-apk-build), then update BOX_BUILD_ID."
      exit 2
    fi
    log "resuming $BOX_BUILD_ID from its snapshot"
    curl -sS -X POST "$API/boxes/$BOX_BUILD_ID/resume" "${AUTH[@]}" \
      -H "Content-Type: application/json" -d '{"ttlSeconds":3600}' >/dev/null
    RESUMED=1
    for _ in $(seq 1 100); do
      sleep 3; box_info
      case "$STATE" in idle|running) [ "$IP" != None ] && [ -n "$IP" ] && break ;; esac
    done
    echo "state=$STATE  ip=$IP"
    case "$STATE" in idle|running) ;; *) echo "resume failed"; exit 2 ;; esac ;;
  *) echo "unexpected state $STATE; aborting"; exit 2 ;;
esac
STOP_BOX=0
[ "$RESUMED" = 1 ] && [ "${BOX_KEEP_RUNNING:-0}" != 1 ] && STOP_BOX=1
on_exit() {
  [ -n "${SRC_TMP:-}" ] && rm -rf "$SRC_TMP"
  if [ "$STOP_BOX" = 1 ]; then
    log "stopping $BOX_BUILD_ID (disk kept in its snapshot)"
    curl -sS -X POST "$API/boxes/$BOX_BUILD_ID/stop" "${AUTH[@]}" >/dev/null || true
  fi
}
trap on_exit EXIT
# rsync/scp "host:path" needs an IPv6 address in brackets (new boxes are v6).
RHOST="$IP"; case "$IP" in *:*) RHOST="[$IP]" ;; esac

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
git archive --format=tar "$SOURCE_REF" | tar -C "$SRC_TMP" -xf -
if [ "$INCLUDE_WORKTREE_DIFF" = "1" ]; then
  log "applying local tracked diff on top of $SOURCE_REF"
  git diff --binary "$SOURCE_REF" | (cd "$SRC_TMP" && git apply --whitespace=nowarn --unsafe-paths -)
fi
# --delete would also wipe untracked files the build needs on the box: the
# QuickJS tarball `make ndk` fetches into hosts/kindle/artifacts/ and the
# box-local signing key. Excluded paths are left alone by --delete.
"${RSYNC_SRC[@]}" --delete \
  --exclude=/hosts/kindle/artifacts/ --exclude=/release.keystore \
  "$SRC_TMP"/ "user@$RHOST:work/berry-os/"

# Ship the pinned QuickJS tarball if we have it, so the box build does not
# depend on reaching bellard.org (make ndk falls back to curl otherwise).
for t in "$REPO_DIR"/hosts/kindle/artifacts/quickjs-*.tar.xz; do
  [ -f "$t" ] || continue
  log "rsync $(basename "$t")"
  $SSH "user@$IP" 'mkdir -p ~/work/berry-os/hosts/kindle/artifacts'
  "${RSYNC_SRC[@]}" "$t" "user@$RHOST:work/berry-os/hosts/kindle/artifacts/"
done

# 3. push keystore if we have one (so the APK signature matches the
#    currently-installed Vibe and updates don't trigger an uninstall)
if [ -n "$KEYSTORE" ] && [ -f "$KEYSTORE" ]; then
  log "rsync keystore"
  "${RSYNC[@]}" "$KEYSTORE" "user@$RHOST:work/berry-os/release.keystore"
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
elif [ "${REQUIRE_RELEASE_KEY:-0}" = 1 ]; then
  # release.sh sets this: a published APK signed with a throwaway key can
  # never be upgraded by a properly signed one.
  echo "no release keystore (local $KEYSTORE or box $REMOTE_KEYSTORE); refusing to sign a release with the debug key" >&2
  exit 2
else
  log "no keystore — will use debug keystore on box (sig won't match existing install)"
  SIGN_VARS=""
fi

# 4. build
log "make $BOX_TARGET on box (versionCode=$VERSION_CODE, versionName=$VERSION_NAME)"
$SSH "user@$IP" "
  set -e
  cd ~/work/berry-os
  export ANDROID_HOME=\$HOME/android-sdk
  make SDK=\$ANDROID_HOME NDK=\$ANDROID_HOME/ndk/28.0.13004108 \
    $SIGN_VARS \
    VERSION_CODE=$VERSION_CODE \
    VERSION_NAME=$VERSION_NAME \
    $BOX_TARGET 2>&1 | tail -25
  echo
  ls -la build/$APK_FILE
"

# 5. pull APK to phone
log "rsync APK -> $APK_DEST"
mkdir -p "$(dirname "$APK_DEST")"
"${RSYNC_SRC[@]}" "user@$RHOST:work/berry-os/build/$APK_FILE" "$APK_DEST"
ls -la "$APK_DEST"
sha256sum "$APK_DEST" 2>/dev/null | head -c 80; echo

# The loader APK is only the stub: it dlopens the real engine from
# vibe/lib/libvibe_real.so, copied at process start when the staged file is
# newer. Stage the .so built alongside it, or the loader runs an old one.
if [ "$BOX_TARGET" = loader-apk ]; then
  SO_DEST="${SO_DEST:-$REPO_DIR/vibe/lib/libvibe_real.so}"
  log "rsync libvibe.so -> $SO_DEST"
  "${RSYNC_SRC[@]}" "user@$RHOST:work/berry-os/build/libs/arm64-v8a/libvibe.so" "$SO_DEST.new"
  mv "$SO_DEST.new" "$SO_DEST" && touch "$SO_DEST"
  ls -la "$SO_DEST"
fi

log "done. install:"
echo "  open Google Files app -> Downloads -> tap $APK_FILE"
echo "  (am start ACTION_VIEW with file:// is blocked on Android Q+;"
echo "   pm install can't read /sdcard fuse from non-shell UID)"
