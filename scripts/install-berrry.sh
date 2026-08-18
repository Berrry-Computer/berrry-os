#!/bin/sh
# install-berrry.sh — put Berrry OS on a Minimal Phone from a GitHub release.
#
# Installs the APK (native core) and the widget payload (every app, as JS files
# under /sdcard/berry-os/vibe). Without the payload the launcher comes up empty,
# so both are always installed together.
#
# The $PREFIX userland that Terminal and the on-device agents need is ~600 MB
# and optional; pass --with-bootstrap to fetch and stage it, then finish in the
# app under Terminal -> Install from SD card.
#
# Usage:
#   sh install-berrry.sh [--with-bootstrap] [--tag vN] [--repo owner/name]
#
# Requires: adb (with the phone in USB debugging), curl, tar.
set -eu

REPO="${REPO:-Strawberry-Computer/berrry-os}"
BOOTSTRAP_TAG="${BOOTSTRAP_TAG:-bootstrap}"
TAG=""
WITH_BOOTSTRAP=0

while [ $# -gt 0 ]; do
  case "$1" in
    --with-bootstrap) WITH_BOOTSTRAP=1 ;;
    --tag)  TAG="$2"; shift ;;
    --repo) REPO="$2"; shift ;;
    -h|--help) sed -n '2,18p' "$0"; exit 0 ;;
    *) echo "unknown flag: $1" >&2; exit 2 ;;
  esac
  shift
done

for c in adb curl tar; do
  command -v "$c" >/dev/null 2>&1 || { echo "missing: $c" >&2; exit 2; }
done

case "$(adb devices | sed -n '2p')" in
  "") echo "no device — plug the phone in and enable USB debugging" >&2; exit 2 ;;
  *unauthorized*) echo "device is unauthorized — accept the USB debugging prompt on the phone" >&2; exit 2 ;;
esac

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

if [ -n "$TAG" ]; then
  API="https://api.github.com/repos/$REPO/releases/tags/$TAG"
else
  API="https://api.github.com/repos/$REPO/releases/latest"
fi

echo "==> resolving release from $REPO"
if curl -fsSL "$API" > "$TMP/release.json" 2>/dev/null; then
  urls() { grep -o '"browser_download_url": *"[^"]*"' "$TMP/release.json" | cut -d'"' -f4; }
  APK_URL="$(urls | grep -E '/vibe-os-[0-9]+\.apk$' | head -1)"
  PAYLOAD_URL="$(urls | grep -E '/berrry-payload-[0-9]+\.tar\.gz$' | head -1)"
  [ -n "$APK_URL" ] || { echo "release has no APK asset" >&2; exit 2; }
  [ -n "$PAYLOAD_URL" ] || { echo "release has no widget payload asset" >&2; exit 2; }
  echo "==> downloading"
  curl -fL# "$APK_URL"     -o "$TMP/berrry.apk"
  curl -fL# "$PAYLOAD_URL" -o "$TMP/payload.tar.gz"
elif command -v gh >/dev/null 2>&1; then
  # Private repo (or rate-limited): the API is invisible to plain curl, but an
  # authenticated gh can still fetch the assets.
  echo "    public API said no; retrying with gh"
  gh release download ${TAG:+"$TAG"} --repo "$REPO" --dir "$TMP" \
     --pattern 'vibe-os-*.apk' --pattern 'berrry-payload-*.tar.gz' --clobber
  mv "$TMP"/vibe-os-*.apk "$TMP/berrry.apk"
  mv "$TMP"/berrry-payload-*.tar.gz "$TMP/payload.tar.gz"
else
  echo "could not read the release list. If the repo is private, install the" >&2
  echo "GitHub CLI (gh) and run 'gh auth login', then re-run this script." >&2
  exit 2
fi

echo "==> installing APK"
# -r keeps app data. It fails if the phone has a build signed with another key;
# do NOT uninstall to get around that — /data/data/com.vibe.os/files holds the
# whole on-device userland (shell, agents, ssh keys) and it goes with it.
adb install -r "$TMP/berrry.apk"

echo "==> installing widgets to /sdcard/berry-os/vibe"
tar xzf "$TMP/payload.tar.gz" -C "$TMP"
adb shell mkdir -p /sdcard/berry-os/vibe/state /sdcard/berry-os/vibe/data
adb push "$TMP/vibe" /sdcard/berry-os

if [ "$WITH_BOOTSTRAP" = 1 ]; then
  BOOT_URL="https://github.com/$REPO/releases/download/$BOOTSTRAP_TAG/bootstrap-aarch64.tar.gz"
  echo "==> downloading bootstrap userland (~600 MB)"
  curl -fL# "$BOOT_URL" -o "$TMP/bootstrap-aarch64.tar.gz" || \
    gh release download "$BOOTSTRAP_TAG" --repo "$REPO" --dir "$TMP" \
       --pattern 'bootstrap-aarch64.tar.gz' --clobber
  echo "==> staging bootstrap on the phone"
  adb push "$TMP/bootstrap-aarch64.tar.gz" /sdcard/berry-os/vibe/
  echo "    finish in the app: Terminal -> Install from SD card"
fi

echo "==> launching"
adb shell am start -n com.vibe.os/com.vibe.os.VibeNativeActivity >/dev/null

echo
echo "done. Berrry OS is running."
echo "Edit any file under /sdcard/berry-os/vibe/android/eink/minimal_phone/ and"
echo "the screen updates on save — no rebuild, no restart."
