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
# Every download is checked against the SHA256SUMS.txt that scripts/release.sh
# publishes with it (SHA256SUMS-bootstrap.txt for the bootstrap) before
# anything touches the phone; a mismatch or a missing sum stops the install.
#
# Usage:
#   sh install-berrry.sh [--with-bootstrap] [--tag vN] [--repo owner/name]
#
# Requires: adb (with the phone in USB debugging), curl, tar, and
# sha256sum or shasum.
set -eu

REPO="${REPO:-Berrry-Computer/berrry-os}"
BOOTSTRAP_TAG="${BOOTSTRAP_TAG:-bootstrap}"
TAG=""
WITH_BOOTSTRAP=0

while [ $# -gt 0 ]; do
  case "$1" in
    --with-bootstrap) WITH_BOOTSTRAP=1 ;;
    --tag)  TAG="$2"; shift ;;
    --repo) REPO="$2"; shift ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "unknown flag: $1" >&2; exit 2 ;;
  esac
  shift
done

for c in adb curl tar; do
  command -v "$c" >/dev/null 2>&1 || { echo "missing: $c" >&2; exit 2; }
done
if command -v sha256sum >/dev/null 2>&1; then
  sha256_of() { sha256sum "$1" | cut -d' ' -f1; }
elif command -v shasum >/dev/null 2>&1; then
  sha256_of() { shasum -a 256 "$1" | cut -d' ' -f1; }
else
  echo "missing: sha256sum or shasum" >&2; exit 2
fi

# verify FILE NAME SUMS: FILE's sha256 must equal the line for NAME in SUMS
# (sha256sum/shasum format: "<hex>  NAME", or "<hex> *NAME"). Fails closed.
verify() {
  _file="$1"; _name="$2"; _sums="$3"
  _want="$(awk -v n="$_name" '$2 == n || $2 == "*" n { print tolower($1); exit }' "$_sums")"
  if [ -z "$_want" ]; then
    echo "no checksum for $_name in $(basename "$_sums") — refusing to install it" >&2
    exit 1
  fi
  _got="$(sha256_of "$_file" | tr 'A-F' 'a-f')"
  if [ "$_got" != "$_want" ]; then
    echo "CHECKSUM MISMATCH for $_name" >&2
    echo "  expected $_want" >&2
    echo "  got      $_got" >&2
    echo "refusing to install it" >&2
    exit 1
  fi
  echo "    ok  $_name"
}

case "$(adb devices | sed -n '2p')" in
  "") echo "no device — plug the phone in and enable USB debugging" >&2; exit 2 ;;
  *unauthorized*) echo "device is unauthorized — accept the USB debugging prompt on the phone" >&2; exit 2 ;;
esac

TMP="$(mktemp -d)"
trap 'rm -rf "${TMP:?}"' EXIT

if [ -n "$TAG" ]; then
  API="https://api.github.com/repos/$REPO/releases/tags/$TAG"
else
  API="https://api.github.com/repos/$REPO/releases/latest"
fi
# Assets are only ever taken from this repo's own release downloads.
DL_PREFIX="https://github.com/$REPO/releases/download/"

echo "==> resolving release from $REPO"
if curl -fsSL "$API" > "$TMP/release.json" 2>/dev/null; then
  urls() {
    grep -o '"browser_download_url": *"[^"]*"' "$TMP/release.json" | cut -d'"' -f4 |
      while IFS= read -r u; do
        case "$u" in "$DL_PREFIX"*) printf '%s\n' "$u" ;; esac
      done
  }
  APK_URL="$(urls | grep -E '/vibe-os-[0-9]+\.apk$' | head -1)"
  PAYLOAD_URL="$(urls | grep -E '/berrry-payload-[0-9]+\.tar\.gz$' | head -1)"
  SUMS_URL="$(urls | grep -E '/SHA256SUMS\.txt$' | head -1)"
  [ -n "$APK_URL" ] || { echo "release has no APK asset" >&2; exit 2; }
  [ -n "$PAYLOAD_URL" ] || { echo "release has no widget payload asset" >&2; exit 2; }
  [ -n "$SUMS_URL" ] || { echo "release has no SHA256SUMS.txt — refusing to install unverified files" >&2; exit 1; }
  APK_NAME="$(basename "$APK_URL")"
  PAYLOAD_NAME="$(basename "$PAYLOAD_URL")"
  echo "==> downloading"
  curl -fsSL "$SUMS_URL"   -o "$TMP/SHA256SUMS.txt"
  curl -fL# "$APK_URL"     -o "$TMP/berrry.apk"
  curl -fL# "$PAYLOAD_URL" -o "$TMP/payload.tar.gz"
elif command -v gh >/dev/null 2>&1; then
  # Private repo (or rate-limited): the API is invisible to plain curl, but an
  # authenticated gh can still fetch the assets.
  echo "    public API said no; retrying with gh"
  mkdir "$TMP/gh"
  gh release download ${TAG:+"$TAG"} --repo "$REPO" --dir "$TMP/gh" \
     --pattern 'vibe-os-*.apk' --pattern 'berrry-payload-*.tar.gz' \
     --pattern 'SHA256SUMS.txt' --clobber
  [ -f "$TMP/gh/SHA256SUMS.txt" ] || { echo "release has no SHA256SUMS.txt — refusing to install unverified files" >&2; exit 1; }
  set -- "$TMP"/gh/vibe-os-*.apk;           [ -f "$1" ] || { echo "release has no APK asset" >&2; exit 2; }
  APK_NAME="$(basename "$1")";              mv "$1" "$TMP/berrry.apk"
  set -- "$TMP"/gh/berrry-payload-*.tar.gz; [ -f "$1" ] || { echo "release has no widget payload asset" >&2; exit 2; }
  PAYLOAD_NAME="$(basename "$1")";          mv "$1" "$TMP/payload.tar.gz"
  mv "$TMP/gh/SHA256SUMS.txt" "$TMP/SHA256SUMS.txt"
else
  echo "could not read the release list. If the repo is private, install the" >&2
  echo "GitHub CLI (gh) and run 'gh auth login', then re-run this script." >&2
  exit 2
fi

echo "==> verifying checksums"
verify "$TMP/berrry.apk"     "$APK_NAME"     "$TMP/SHA256SUMS.txt"
verify "$TMP/payload.tar.gz" "$PAYLOAD_NAME" "$TMP/SHA256SUMS.txt"

# The payload holds the vibe/, os/ and agents/ trees: refuse absolute paths and '..' before
# unpacking anything.
tar tzf "$TMP/payload.tar.gz" > "$TMP/payload.list"
if grep -Eqv '^(vibe|os|agents)(/|$)' "$TMP/payload.list" || grep -Eq '(^|/)\.\.(/|$)' "$TMP/payload.list"; then
  echo "widget payload has entries outside vibe/, os/, agents/ — refusing to unpack it" >&2
  exit 1
fi

if [ "$WITH_BOOTSTRAP" = 1 ]; then
  # Fetched (and verified) before the phone is touched, so a bad download
  # leaves the device as it was.
  BOOT_BASE="https://github.com/$REPO/releases/download/$BOOTSTRAP_TAG"
  echo "==> downloading bootstrap userland (~600 MB)"
  if ! { curl -fsSL "$BOOT_BASE/SHA256SUMS-bootstrap.txt" -o "$TMP/SHA256SUMS-bootstrap.txt" &&
         curl -fL# "$BOOT_BASE/bootstrap-aarch64.tar.gz" -o "$TMP/bootstrap-aarch64.tar.gz"; }; then
    command -v gh >/dev/null 2>&1 || { echo "bootstrap download failed" >&2; exit 2; }
    gh release download "$BOOTSTRAP_TAG" --repo "$REPO" --dir "$TMP" \
       --pattern 'bootstrap-aarch64.tar.gz' --pattern 'SHA256SUMS-bootstrap.txt' --clobber
  fi
  [ -f "$TMP/SHA256SUMS-bootstrap.txt" ] || { echo "bootstrap has no SHA256SUMS-bootstrap.txt — refusing to stage it" >&2; exit 1; }
  verify "$TMP/bootstrap-aarch64.tar.gz" bootstrap-aarch64.tar.gz "$TMP/SHA256SUMS-bootstrap.txt"
fi

echo "==> installing APK"
# -r keeps app data. It fails if the phone has a build signed with another key;
# do NOT uninstall to get around that — /data/data/com.vibe.os/files holds the
# whole on-device userland (shell, agents, ssh keys) and it goes with it.
adb install -r "$TMP/berrry.apk"

echo "==> installing widgets to /sdcard/berry-os (os/, agents/, vibe/)"
tar xzf "$TMP/payload.tar.gz" -C "$TMP"
adb shell mkdir -p /sdcard/berry-os/vibe/state /sdcard/berry-os/vibe/data
for d in vibe os agents; do [ -d "$TMP/$d" ] && adb push "$TMP/$d" /sdcard/berry-os; done

if [ "$WITH_BOOTSTRAP" = 1 ]; then
  echo "==> staging bootstrap on the phone"
  adb push "$TMP/bootstrap-aarch64.tar.gz" /sdcard/berry-os/vibe/
  echo "    finish in the app: Terminal -> Install from SD card"
fi

echo "==> launching"
adb shell am start -n com.vibe.os/com.vibe.os.VibeNativeActivity >/dev/null

echo
echo "done. Berrry OS is running."
echo "Edit any file under /sdcard/berry-os/os/ and"
echo "the screen updates on save — no rebuild, no restart."
