#!/bin/sh
# Prepare Claude Code for the iOS Claude host (hosts/ios/ClaudeHost) on the
# Mac, and print the command that uploads it to the iPad. The same cli.js is
# the input of the bare-metal bytecode (docs/baremetal-claude.md).
#
# 2.1.28x+ ships as a Bun standalone ESM code-split bundle (~2500 modules).
# System JavaScriptCore has no public ESM loader, so this:
#   1. downloads the official linux-arm64 release (the same JS every platform runs),
#   2. unpacks its module table with scripts/unpack-claude.js,
#   3. flattens it into ONE pure-ASCII CommonJS script with esbuild
#      (tools/ios/flatten-claude-bundle.mjs), assets embedded as a /$bunfs VFS.
#
# Output: build/claude-ios/<version>/cli.js (git-ignored, user-local).
# Claude Code is not redistributable: never commit this file or add it to the
# app bundle. It goes to the app's Documents/claude/cli.js on the device.
#
# Usage:
#   sh tools/ios/prepare-claude-ios.sh            # the pin (CLAUDE_CODE_PIN below)
#   CLAUDE_CODE_VERSION=2.1.310 sh tools/ios/prepare-claude-ios.sh
#   sh tools/ios/prepare-claude-ios.sh --upload   # also run ios-deploy
#
# Environment:
#   CLAUDE_CODE_VERSION   another release than the pin; `latest` = what /latest
#                         reports (2.1.339+ are Bun AOT builds with no JS:
#                         unpack-claude.js refuses them)
#   CLAUDE_IOS_OUT        output dir (default: build/claude-ios)
#   ESBUILD_DIR           esbuild install prefix (default: ~/.cache/berrry/esbuild)
#   IOS_DEVICE_ID         ios-deploy --id (default: $IPAD_UDID, tools/devices.env)
#   KEEP_RAW=1            keep the downloaded ELF and unpacked bundle
set -eu

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
RELEASES="https://downloads.claude.ai/claude-code-releases"
# The last release with JS in it: from 2.1.339 the binaries are Bun
# --compile --aot machine code (docs/claude-code-on-device.md).
CLAUDE_CODE_PIN=2.1.337
ESBUILD_VERSION=0.25.11
ESBUILD_DIR=${ESBUILD_DIR:-$HOME/.cache/berrry/esbuild}
OUT=${CLAUDE_IOS_OUT:-$ROOT/build/claude-ios}
. "$ROOT/tools/devices.sh"
berrry_load_devices "$ROOT"
DEVICE=${IOS_DEVICE_ID:-${IPAD_UDID:-}}
UPLOAD=0
[ "${1:-}" = "--upload" ] && UPLOAD=1

die() { echo "prepare-claude-ios: $*" >&2; exit 1; }
command -v node >/dev/null || die "node is required"
node -e 'require("zlib").zstdDecompressSync || process.exit(1)' 2>/dev/null \
  || die "node with zlib.zstdDecompressSync (22.15+) is required"

version=${CLAUDE_CODE_VERSION:-$CLAUDE_CODE_PIN}
if [ "$version" = latest ]; then
  version=$(curl -fsSL "$RELEASES/latest") || die "could not reach $RELEASES/latest"
fi
case "$version" in *[!0-9.]*|"") die "unexpected version '$version'";; esac
dir="$OUT/$version"
cli="$dir/cli.js"
mkdir -p "$dir"

if [ -f "$cli" ] && head -c 200 "$cli" | grep -q "berrry-claude-ios-flat 2 version=$version"; then
  echo "up to date: $cli"
elif [ -f "$cli" ] && head -c 200 "$cli" | grep -q "berrry-claude-ios-flat 1 version=$version"; then
  # Format 1 (no wrapper): add the wrapper the host memory-maps, no download.
  node "$ROOT/tools/ios/flatten-claude-bundle.mjs" --rewrap "$cli" "$cli"
else
  # esbuild, pinned, in a user cache (a Mac build tool; nothing of it ships).
  if [ ! -f "$ESBUILD_DIR/node_modules/esbuild/package.json" ] ||
     ! grep -q "\"version\": \"$ESBUILD_VERSION\"" "$ESBUILD_DIR/node_modules/esbuild/package.json"; then
    echo "installing esbuild $ESBUILD_VERSION into $ESBUILD_DIR"
    mkdir -p "$ESBUILD_DIR"
    npm install --no-save --no-audit --no-fund --prefix "$ESBUILD_DIR" "esbuild@$ESBUILD_VERSION" >/dev/null
  fi

  elf="$dir/claude-linux-arm64"
  if [ ! -f "$elf" ]; then
    echo "downloading Claude Code $version (linux-arm64)"
    curl -fL --progress-bar "$RELEASES/$version/linux-arm64/claude" -o "$elf.tmp"
    want=$(curl -fsSL "$RELEASES/$version/manifest.json" 2>/dev/null |
      node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const m=JSON.parse(s);process.stdout.write(((m.platforms||{})["linux-arm64"]||{}).checksum||"")}catch(e){}})' || true)
    if [ -n "$want" ]; then
      got=$(shasum -a 256 "$elf.tmp" | cut -d' ' -f1)
      [ "$got" = "$want" ] || { rm -f "$elf.tmp"; die "sha256 mismatch: $got != $want"; }
      echo "sha256 ok"
    else
      echo "warning: no manifest checksum, not verified" >&2
    fi
    mv "$elf.tmp" "$elf"
  fi

  raw="$dir/raw"
  rm -rf "$raw"
  node "$ROOT/scripts/unpack-claude.js" "$elf" "$raw" >/dev/null
  [ -f "$raw/bundle/cli" ] || die "unpacked release has no bundle/cli (old single-file layout? copy $raw/cli.js instead)"
  node "$ROOT/tools/ios/flatten-claude-bundle.mjs" "$ESBUILD_DIR" "$raw/bundle" "$cli"
  if [ "${KEEP_RAW:-0}" != 1 ]; then rm -rf "$raw" "$elf"; fi
fi

ls -lh "$cli" | awk '{print "cli.js " $5}'
cmd="ios-deploy --id ${DEVICE:-\$IPAD_UDID} --no-wifi --bundle_id com.berrry.os --upload \"$cli\" --to Documents/claude/cli.js"
if [ "$UPLOAD" = 1 ]; then
  command -v ios-deploy >/dev/null || die "ios-deploy not found (brew install ios-deploy)"
  [ -n "$DEVICE" ] || die "no device: set IPAD_UDID in tools/devices.env or IOS_DEVICE_ID"
  sh -c "$cmd"
else
  echo "upload to the iPad (USB, app installed, device unlocked):"
  echo "  $cmd"
fi
