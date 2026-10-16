#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
# Download/build the existing, pinned engine dependency if absent.
if [[ ! -f tools/kindle/artifacts/quickjs-2026-06-04/quickjs.c ]]; then
  bash tools/kindle/build-berrry-js-runner.sh host
fi
mkdir -p build/ios-resources/widgets build/ios-resources/fonts
# Bundle source only. Never copy personal data, caches, credentials or state.
rsync -a --delete --include='*/' --include='*.js' --exclude='*' \
  vibe/android/eink/minimal_phone/ build/ios-resources/widgets/
cp testbed/fonts/default.ttf build/ios-resources/fonts/default.ttf
xcodegen generate --spec app/ios/project.yml
sdk="${1:-iphonesimulator}"
shift || true
xcodebuild -project app/ios/Berrry.xcodeproj -scheme Berrry -configuration Debug \
  -sdk "$sdk" -derivedDataPath build/ios "$@" build
