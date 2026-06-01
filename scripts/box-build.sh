#!/usr/bin/env bash
# Per-release Vibe build on an Ascii Box (https://box.ascii.dev/).
#
# Forks the base snapshot, ssh-runs `make apk-release`, copies the signed
# APK + manifest into the CDN box's nginx root (or your S3 bucket), and
# deletes the fork.
#
# Env vars:
#   BOX_API_KEY            (required)
#   BOX_SNAPSHOT_ID        (required, from .box-snapshot-id)
#   BOX_CDN_HOST           (required for cdn-host upload mode)
#   BOX_CDN_BOX_ID         (required for cdn-host upload mode; passed to scp)
#   KEYSTORE_REMOTE_PATH   (required, e.g. /run/secrets/vibe-release.keystore)
#   KEYSTORE_PASS          (required)
#   KEY_ALIAS              default: vibe-release
#   REPO_BRANCH            default: main
#   UPLOAD_MODE            'cdn-host' (default) or 'local' (just scp back to laptop)
#   LOCAL_OUT              if UPLOAD_MODE=local, where to drop the APK (default ./out)

set -euo pipefail

: "${BOX_API_KEY:?must set BOX_API_KEY}"
: "${BOX_SNAPSHOT_ID:?must set BOX_SNAPSHOT_ID (the vibe-base fork id)}"
: "${KEYSTORE_REMOTE_PATH:?must set KEYSTORE_REMOTE_PATH}"
: "${KEYSTORE_PASS:?must set KEYSTORE_PASS}"

KEY_ALIAS="${KEY_ALIAS:-vibe-release}"
REPO_BRANCH="${REPO_BRANCH:-main}"
UPLOAD_MODE="${UPLOAD_MODE:-cdn-host}"
LOCAL_OUT="${LOCAL_OUT:-./out}"

API="https://ascii.dev/api/box/v1"
AUTH=(-H "Authorization: Bearer $BOX_API_KEY")

log() { printf '\n=== %s ===\n' "$*"; }

cleanup() {
  if [ -n "${FORK_ID:-}" ]; then
    log "cleanup: delete fork $FORK_ID"
    curl -sS -X DELETE "$API/boxes/$FORK_ID" "${AUTH[@]}" || true
  fi
}
trap cleanup EXIT

log "fork snapshot $BOX_SNAPSHOT_ID"
FORK_ID=$(curl -sS -X POST "$API/boxes/$BOX_SNAPSHOT_ID/fork" "${AUTH[@]}" \
  -H 'Content-Type: application/json' \
  -d '{"name":"vibe-build-'"$(date +%s)"'","ttlSeconds":1800}' \
  | jq -r .id)
echo "fork id: $FORK_ID"

log "wait until fork ssh-ready"
for i in $(seq 1 60); do
  state=$(curl -sS "$API/boxes/$FORK_ID" "${AUTH[@]}" | jq -r .state)
  [ "$state" = "running" ] && break
  sleep 2
done
SSH_HOST=$(curl -sS "$API/boxes/$FORK_ID" "${AUTH[@]}" | jq -r .sshHost)
SSH="ssh -o StrictHostKeyChecking=accept-new ubuntu@$SSH_HOST"

log "build on fork"
$SSH bash <<EOF
set -euo pipefail
cd \$HOME/work/berry-os
git fetch --depth 1 origin "$REPO_BRANCH"
git checkout FETCH_HEAD
git submodule update --init --recursive --depth 1 || true

VERSION_CODE=\$(git rev-list --count HEAD)
VERSION_NAME=\$(git describe --tags --always --dirty)

export KEYSTORE_PATH="$KEYSTORE_REMOTE_PATH"
export KEYSTORE_PASS="$KEYSTORE_PASS"
export KEY_ALIAS="$KEY_ALIAS"

make apk-release \\
  SDK="\$ANDROID_HOME" \\
  NDK="\$ANDROID_HOME/ndk/28.0.13004108" \\
  VERSION_CODE="\$VERSION_CODE" \\
  VERSION_NAME="\$VERSION_NAME"

ls -la build/vibe-os-\$VERSION_CODE.apk build/vibe-latest.json
EOF

log "pull build outputs back"
mkdir -p "$LOCAL_OUT"
scp -o StrictHostKeyChecking=accept-new \
  "ubuntu@$SSH_HOST:work/berry-os/build/vibe-latest.json" \
  "ubuntu@$SSH_HOST:work/berry-os/build/vibe-os-*.apk" \
  "$LOCAL_OUT/"

case "$UPLOAD_MODE" in
  cdn-host)
    : "${BOX_CDN_HOST:?must set BOX_CDN_HOST for cdn-host upload mode}"
    : "${BOX_CDN_BOX_ID:?must set BOX_CDN_BOX_ID for cdn-host upload mode}"
    CDN_SSH_HOST=$(curl -sS "$API/boxes/$BOX_CDN_BOX_ID" "${AUTH[@]}" | jq -r .sshHost)
    log "upload to cdn box $BOX_CDN_BOX_ID ($CDN_SSH_HOST)"
    scp -o StrictHostKeyChecking=accept-new \
      "$LOCAL_OUT"/vibe-latest.json "$LOCAL_OUT"/vibe-os-*.apk \
      "ubuntu@$CDN_SSH_HOST:/var/www/box/"
    echo "release URL: https://$BOX_CDN_HOST/vibe-latest.json"
    ;;
  local)
    log "local mode: artifacts in $LOCAL_OUT"
    ;;
  *)
    echo "unknown UPLOAD_MODE: $UPLOAD_MODE" >&2
    exit 2
    ;;
esac

log "done"
