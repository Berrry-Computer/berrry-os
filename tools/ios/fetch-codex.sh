#!/bin/bash
# Fetch the pinned OpenAI Codex source (Apache-2.0) into build/codex-src and
# apply the iOS embedding patch. Never vendored; build/ is git-ignored.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CODEX_SOURCE="$ROOT/build/codex-src"
CODEX_TAG=rust-v0.163.0
CODEX_REV=83086188ae0614bd882818ff1aa23f3194962012  # commit of tag rust-v0.163.0 (tag object 129b8ec7)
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
