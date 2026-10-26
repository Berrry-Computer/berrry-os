#!/bin/bash
# Fetch the pinned OpenAI Codex source (Apache-2.0) into build/codex-src and
# apply the iOS embedding patch. Never vendored; build/ is git-ignored.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CODEX_SOURCE="$ROOT/build/codex-src"
CODEX_TAG=rust-v0.164.0
CODEX_REV=6aaac694803004a63c6f393d153c96d22521a6b9  # commit of tag rust-v0.164.0 (tag object fe3b2945)
PATCH="$ROOT/tools/ios/patches/codex-ios-embedded.patch"
mkdir -p "$ROOT/build"
if [[ ! -d "$CODEX_SOURCE/.git" ]]; then
  git clone --filter=blob:none --no-checkout https://github.com/openai/codex.git "$CODEX_SOURCE"
  git -C "$CODEX_SOURCE" checkout --detach "$CODEX_REV"
fi
if [[ "$(git -C "$CODEX_SOURCE" rev-parse HEAD)" != "$CODEX_REV" ]]; then
  echo "Codex checkout is not at $CODEX_TAG ($CODEX_REV); leaving it unchanged." >&2
  exit 1
fi
# Idempotent: apply once, verify on later runs.
if git -C "$CODEX_SOURCE" apply --check "$PATCH" 2>/dev/null; then
  git -C "$CODEX_SOURCE" apply "$PATCH"
elif ! git -C "$CODEX_SOURCE" apply --check --reverse "$PATCH" 2>/dev/null; then
  echo "Codex iOS patch neither applies nor is already applied; inspect $CODEX_SOURCE." >&2
  exit 1
fi
# mxc-sdk (Microsoft, MIT; a git dependency of codex-mxc-sandbox) does not
# compile for iOS at this rev: two call sites name a module gated to
# Windows/Linux/macOS. The Codex patch points [patch."https://github.com/microsoft/mxc"]
# at this patched copy (outside the codex-rs workspace on purpose).
MXC_REV=b21120168d70befe12356411423266bfef168446  # Cargo.toml rev of mxc-sdk in rust-v0.164.0
MXC_SOURCE="$ROOT/build/codex-ios-mxc"
MXC_PATCH="$ROOT/tools/ios/patches/mxc-sdk-ios.patch"
if [[ ! -d "$MXC_SOURCE/.git" ]]; then
  rm -rf "$MXC_SOURCE"
  git init -q "$MXC_SOURCE"
  git -C "$MXC_SOURCE" fetch -q --depth 1 https://github.com/microsoft/mxc.git "$MXC_REV"
  git -C "$MXC_SOURCE" checkout -q --detach FETCH_HEAD
fi
if [[ "$(git -C "$MXC_SOURCE" rev-parse HEAD)" != "$MXC_REV" ]]; then
  echo "mxc checkout is not at $MXC_REV; leaving it unchanged." >&2
  exit 1
fi
if git -C "$MXC_SOURCE" apply --check "$MXC_PATCH" 2>/dev/null; then
  git -C "$MXC_SOURCE" apply "$MXC_PATCH"
elif ! git -C "$MXC_SOURCE" apply --check --reverse "$MXC_PATCH" 2>/dev/null; then
  echo "mxc iOS patch neither applies nor is already applied; inspect $MXC_SOURCE." >&2
  exit 1
fi
