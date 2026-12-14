#!/bin/bash
# Set up an iPad (or iPhone) for Berrry development in one go:
#   1. build the app (BERRRY_WINE=1 by default) and the native tests for <udid>
#   2. run Lg2CommandTests/testProvisionWorkdirRepo: makes ~/.ssh/id_ed25519
#      inside the app on first run, then clones the repo into Documents/berry-os
#   3. if the clone is refused, add the device's public key as a GitHub deploy
#      key (read-only unless --rw) and run the test again
#   4. relaunch the app: widgets now load from the checkout (hot reload), and
#      the terminal and agents start in Documents/berry-os
# Safe to re-run: an existing key and checkout are kept; --pull also updates
# a clean checkout. The private key never leaves the device.
#
#   scripts/ios-setup-device.sh <udid> [--rw] [--pull]
#
# Needs: Xcode signing for the device, gh logged in with admin on the repo.
# NEVER point it at a device you were not asked to set up.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
UDID="${1:?usage: $0 <udid> [--rw] [--pull]}"; shift
RW=0; PULL=0
for a in "$@"; do
  case "$a" in
    --rw) RW=1 ;;
    --pull) PULL=1 ;;
    *) echo "unknown option $a" >&2; exit 2 ;;
  esac
done
REPO_SLUG="${BERRRY_WORKDIR_SLUG:-Berrry-Computer/berrry-os}"
REPO_URL="git@github.com:$REPO_SLUG.git"
LOG="build/ios-setup-$UDID.log"
mkdir -p build

# The app build stages the frameworks, widgets and resources the tests link.
echo "== build app for $UDID"
BERRRY_WINE="${BERRRY_WINE:-1}" bash scripts/build-ios.sh iphoneos -allowProvisioningUpdates \
  -destination "id=$UDID" > "$LOG" 2>&1 || { tail -20 "$LOG"; exit 1; }
# The test run rebuilds Berrry.app as its host: it must link the same wine
# guest, or the installed app silently loses the Windows tile.
wine_args=()
if [[ "${BERRRY_WINE:-1}" == 1 ]]; then
  wine_args=("BERRRY_WINE_LDFLAGS=-force_load $(bash tools/wine/build-wine-ios.sh iphoneos | tail -1)")
fi

# Same signing rule as build-ios.sh: without BERRRY_APP_GROUP=1 the targets
# sign with no entitlements file (the team profile has no app group).
group_args=()
[[ "${BERRRY_APP_GROUP:-0}" == 1 ]] || group_args=("CODE_SIGN_ENTITLEMENTS=")

provision() {
  local out="build/ios-setup-$UDID-provision.log"
  rm -rf "build/ios-setup-$UDID.xcresult"
  local test_env=(TEST_RUNNER_BERRRY_WORKDIR_REPO="$REPO_URL")
  ((PULL)) && test_env+=(TEST_RUNNER_BERRRY_WORKDIR_PULL=1)
  set +e
  env "${test_env[@]}" \
    xcodebuild test -project hosts/ios/Berrry.xcodeproj -scheme BerrryNative -configuration Debug \
      -sdk iphoneos -derivedDataPath build/ios -destination "id=$UDID" -allowProvisioningUpdates \
      ${wine_args[@]+"${wine_args[@]}"} ${group_args[@]+"${group_args[@]}"} CURRENT_PROJECT_VERSION="$(git rev-list --count HEAD)" \
      -only-testing:BerrryNativeTests/Lg2CommandTests/testProvisionWorkdirRepo \
      -resultBundlePath "build/ios-setup-$UDID.xcresult" > "$out" 2>&1
  local status=$?
  set -e
  cat "$out" >> "$LOG"
  return $status
}

echo "== provision workdir (key + clone)"
if provision; then
  echo "checkout ready"
else
  # The test fails with the public key in its message until GitHub knows it.
  PUB="$(grep -oE 'ssh-ed25519 [A-Za-z0-9+/=]+' "build/ios-setup-$UDID-provision.log" | head -1 || true)"
  [ -n "$PUB" ] || { echo "provisioning failed without a key in the log:"; tail -30 "build/ios-setup-$UDID-provision.log"; exit 1; }
  NAME="$(xcrun devicectl device info details --device "$UDID" 2>/dev/null | sed -n 's/^ *• name: //p' | head -1)"
  TITLE="${NAME:-$UDID} berrry-os"
  if gh repo deploy-key list -R "$REPO_SLUG" | grep -qF "${PUB#ssh-ed25519 }"; then
    echo "key already a deploy key; the clone failed for another reason:"
    tail -30 "build/ios-setup-$UDID-provision.log"; exit 1
  fi
  echo "== add deploy key \"$TITLE\" ($( ((RW)) && echo read-write || echo read-only))"
  keyfile="$(mktemp)"; printf '%s %s\n' "$PUB" "$TITLE" > "$keyfile"
  if ((RW)); then gh repo deploy-key add "$keyfile" -R "$REPO_SLUG" -t "$TITLE" -w
  else gh repo deploy-key add "$keyfile" -R "$REPO_SLUG" -t "$TITLE"; fi
  rm -f "${keyfile:?}"
  echo "== provision again (clone)"
  provision || { tail -30 "build/ios-setup-$UDID-provision.log"; exit 1; }
  echo "checkout ready"
fi

# devicectl names devices by CoreDevice id; it accepts the UDID too.
echo "== relaunch"
xcrun devicectl device process launch --terminate-existing --device "$UDID" com.berrry.os 2>&1 | tail -1
