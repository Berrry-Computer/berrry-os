#!/bin/bash
# Fetch the pinned OpenAI Codex source (Apache-2.0) into build/codex-src and
# apply the iOS embedding patch. Never vendored; build/ is git-ignored.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CODEX_SOURCE="$ROOT/build/codex-src"
CODEX_TAG=rust-v0.180.0
CODEX_REV=cc8ab2ea5654c15673ca3095fee461c88429a0c3  # commit of tag rust-v0.180.0 (tag object 3faccb32)
PATCH="$ROOT/tools/ios/patches/codex-ios-embedded.patch"
mkdir -p "$ROOT/build"
if [[ ! -d "$CODEX_SOURCE/.git" ]]; then
  git clone --filter=blob:none --no-checkout https://github.com/openai/codex.git "$CODEX_SOURCE"
  git -C "$CODEX_SOURCE" checkout --detach "$CODEX_REV"
fi
if [[ "$(git -C "$CODEX_SOURCE" rev-parse HEAD)" != "$CODEX_REV" ]]; then
  echo "Codex checkout is not at $CODEX_TAG ($CODEX_REV); leaving it unchanged." >&2
  echo "After a version bump, move $CODEX_SOURCE (and build/codex-ios-{mxc,crossterm}) aside." >&2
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
MXC_REV=d666552e8d88074f337ac522973341221f5f15cb  # Cargo.toml rev of mxc-sdk in rust-v0.180.0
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
# crossterm: Codex pins openai-oss-forks/crossterm at this rev; the patch keeps
# its process-wide event reader and raw-mode state per Codex run, since the
# app runs several Codex invocations in one process. The Codex patch points
# [patch.crates-io] crossterm at this copy.
CROSSTERM_REV=dba8a0c326f197ff20ad2653cbecd736eb8374d0  # [patch.crates-io] rev in rust-v0.180.0
CROSSTERM_SOURCE="$ROOT/build/codex-ios-crossterm"
CROSSTERM_PATCH="$ROOT/tools/ios/patches/crossterm-ios.patch"
if [[ ! -d "$CROSSTERM_SOURCE/.git" ]]; then
  rm -rf "$CROSSTERM_SOURCE"
  git init -q "$CROSSTERM_SOURCE"
  git -C "$CROSSTERM_SOURCE" fetch -q --depth 1 https://github.com/openai-oss-forks/crossterm.git "$CROSSTERM_REV"
  git -C "$CROSSTERM_SOURCE" checkout -q --detach FETCH_HEAD
fi
if [[ "$(git -C "$CROSSTERM_SOURCE" rev-parse HEAD)" != "$CROSSTERM_REV" ]]; then
  echo "crossterm checkout is not at $CROSSTERM_REV; leaving it unchanged." >&2
  exit 1
fi
if git -C "$CROSSTERM_SOURCE" apply --check "$CROSSTERM_PATCH" 2>/dev/null; then
  git -C "$CROSSTERM_SOURCE" apply "$CROSSTERM_PATCH"
elif ! git -C "$CROSSTERM_SOURCE" apply --check --reverse "$CROSSTERM_PATCH" 2>/dev/null; then
  echo "crossterm iOS patch neither applies nor is already applied; inspect $CROSSTERM_SOURCE." >&2
  exit 1
fi
