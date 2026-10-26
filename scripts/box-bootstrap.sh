#!/usr/bin/env bash
# One-time bootstrap for an Ascii Box (https://box.ascii.dev/) to build the
# Vibe APK. Run inside a fresh box (4 vCPU / 8 GB / 80 GB / Ubuntu / x86_64).
#
# After this script succeeds, keep the box running and point BOX_BUILD_ID at
# it: scripts/box-rebuild.sh and `scripts/release.sh --box` build there.
#
# Versions pinned to match the local desktop build (see Makefile, top).

set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/Berrry-Computer/berrry-os.git}"
REPO_BRANCH="${REPO_BRANCH:-main}"
# If REPO_URL is unreachable / private, bootstrap skips the clone + smoke
# build. Push the repo up after bootstrap with:
#   rsync -az --exclude=build --exclude=.git \
#     /path/to/berry-os/ user@$BOX_IP:work/berry-os/
SKIP_CLONE="${SKIP_CLONE:-auto}"

ANDROID_HOME="$HOME/android-sdk"
NDK_VERSION="28.0.13004108"
BUILD_TOOLS_VERSION="35.0.1"
PLATFORM_VERSION="android-34"
CMDLINE_TOOLS_VERSION="13114758"  # latest stable as of writing

log() { printf '\n=== %s ===\n' "$*"; }

log "apt: jdk, base utils"
sudo DEBIAN_FRONTEND=noninteractive apt-get update -y
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y \
  openjdk-21-jdk-headless unzip zip curl wget jq git make file ca-certificates

log "android cmdline-tools"
mkdir -p "$ANDROID_HOME/cmdline-tools"
cd "$ANDROID_HOME/cmdline-tools"
if [ ! -d latest ]; then
  curl -fsSL -o cmdline-tools.zip \
    "https://dl.google.com/android/repository/commandlinetools-linux-${CMDLINE_TOOLS_VERSION}_latest.zip"
  unzip -q cmdline-tools.zip
  mv cmdline-tools latest
  rm cmdline-tools.zip
fi

export PATH="$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"
export ANDROID_HOME
export ANDROID_SDK_ROOT="$ANDROID_HOME"

log "sdk packages: accept licenses (~30s)"
# `yes |` under `set -euo pipefail` dies on SIGPIPE — disable pipefail for
# this one pipeline and discard yes's non-zero exit.
set +o pipefail
yes 2>/dev/null | sdkmanager --licenses >/tmp/sdkmanager-licenses.log 2>&1 || true
set -o pipefail
tail -3 /tmp/sdkmanager-licenses.log || true

log "sdk packages: platform-tools (~30s)"
sdkmanager --install "platform-tools" 2>&1 | tail -5
log "sdk packages: platform ${PLATFORM_VERSION} (~30s)"
sdkmanager --install "platforms;${PLATFORM_VERSION}" 2>&1 | tail -5
log "sdk packages: build-tools ${BUILD_TOOLS_VERSION} (~1m)"
sdkmanager --install "build-tools;${BUILD_TOOLS_VERSION}" 2>&1 | tail -5
log "sdk packages: NDK ${NDK_VERSION} (~3-4m, biggest download)"
sdkmanager --install "ndk;${NDK_VERSION}" 2>&1 | tail -5

log "verify NDK landed at expected path"
test -x "$ANDROID_HOME/ndk/${NDK_VERSION}/ndk-build"

log "persist env for future ssh sessions"
cat >> "$HOME/.bashrc" <<EOF

# --- vibe build env (added by box-bootstrap.sh) ---
export ANDROID_HOME="$ANDROID_HOME"
export ANDROID_SDK_ROOT="\$ANDROID_HOME"
export PATH="\$ANDROID_HOME/cmdline-tools/latest/bin:\$ANDROID_HOME/platform-tools:\$PATH"
# --- end vibe build env ---
EOF

log "clone repo (best effort)"
mkdir -p "$HOME/work"
cd "$HOME/work"
CLONED=0
if [ "$SKIP_CLONE" != "1" ] && [ ! -d berry-os ]; then
  if git clone --depth 1 --branch "$REPO_BRANCH" "$REPO_URL" berry-os 2>/dev/null; then
    CLONED=1
  else
    echo "clone failed (private repo or wrong URL?) — skipping."
    echo "Push the repo up after bootstrap with:"
    echo "  rsync -az --exclude=build --exclude=.git \\"
    echo "    /path/to/berry-os/ user@$(hostname -I | awk '{print $1}'):work/berry-os/"
  fi
elif [ -d berry-os ]; then
  CLONED=1
fi

if [ "$CLONED" = "1" ]; then
  cd berry-os
  log "smoke build (make ndk)"
  make SDK="$ANDROID_HOME" NDK="$ANDROID_HOME/ndk/${NDK_VERSION}" ndk
  log "clean smoke artifacts to keep snapshot small"
  rm -rf build/obj build/libs build/java build/classes.dex build/apk build/apk_contents
else
  log "skipping smoke build (no repo cloned)"
fi

log "bootstrap complete"
df -h /
echo
echo "Toolchain ready at:"
echo "  ANDROID_HOME = $ANDROID_HOME"
echo "  NDK          = $ANDROID_HOME/ndk/${NDK_VERSION}"
echo "  build-tools  = ${BUILD_TOOLS_VERSION}"
echo "  platform     = ${PLATFORM_VERSION}"
echo
echo "Next steps:"
echo "  1. rsync the repo up (if clone was skipped)"
echo "  2. snapshot/fork this box as your vibe-base"
echo "  3. stop the original to save quota"
