#!/usr/bin/env bash
# One-time bootstrap for an Ascii Box (https://box.ascii.dev/) to build the
# Vibe APK. Run inside a fresh box (4 vCPU / 8 GB / 80 GB / Ubuntu / x86_64).
#
# After this script succeeds, fork the box ("box fork --name vibe-base") and
# use that snapshot id from scripts/box-build.sh for every release.
#
# Versions pinned to match the local desktop build (see Makefile, top).

set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/vgrichina/berry-os.git}"
REPO_BRANCH="${REPO_BRANCH:-main}"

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

log "sdk packages: platform-tools, build-tools, platform, ndk"
yes | sdkmanager --licenses >/dev/null
sdkmanager --install \
  "platform-tools" \
  "platforms;${PLATFORM_VERSION}" \
  "build-tools;${BUILD_TOOLS_VERSION}" \
  "ndk;${NDK_VERSION}"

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

log "clone repo"
mkdir -p "$HOME/work"
cd "$HOME/work"
if [ ! -d berry-os ]; then
  git clone --depth 1 --branch "$REPO_BRANCH" "$REPO_URL" berry-os
fi
cd berry-os

log "smoke build"
# The desktop Makefile points at ~/Library/Android/sdk by default. Override.
make SDK="$ANDROID_HOME" NDK="$ANDROID_HOME/ndk/${NDK_VERSION}" ndk

log "clean smoke artifacts to keep snapshot small"
rm -rf build/obj build/libs build/java build/classes.dex build/apk build/apk_contents

log "bootstrap complete"
df -h /
echo
echo "Next: fork this box and save the snapshot id."
echo '  curl -sS -X POST "https://ascii.dev/api/box/v1/boxes/$BOX_ID/fork" \'
echo '    -H "Authorization: Bearer $BOX_API_KEY" -d "{\"name\":\"vibe-base\"}"'
