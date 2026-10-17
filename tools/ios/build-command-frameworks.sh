#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
SDK="${1:-iphonesimulator}"
case "$SDK" in
  iphoneos|iphonesimulator) ;;
  *) echo 'Usage: build-command-frameworks.sh [iphoneos|iphonesimulator]' >&2; exit 2 ;;
esac
REV=c948fb6a3213d74a33b7ad713c494bf75c37a39c
WASM_REV=0e791b31dd4335cc8928bec6a74a9c39edcdefad
SOURCE="$ROOT/build/ios-system"
mkdir -p build
if [[ ! -d "$SOURCE/.git" ]]; then
  git clone https://github.com/holzschu/ios_system.git "$SOURCE"
  git -C "$SOURCE" checkout --detach "$REV"
fi
if [[ "$(git -C "$SOURCE" rev-parse HEAD)" != "$REV" ]]; then
  echo "Unexpected ios_system revision in $SOURCE; refusing to overwrite it." >&2
  exit 1
fi
git -C "$SOURCE" -c submodule.wasm3.url=https://github.com/holzschu/wasm3.git \
  submodule update --init --depth 1 wasm3
[[ "$(git -C "$SOURCE/wasm3" rev-parse HEAD)" == "$WASM_REV" ]]
PATCH="$ROOT/tools/ios/patches/ios-system-wasm-start.patch"
if ! git -C "$SOURCE" apply --reverse --check "$PATCH" 2>/dev/null; then
  # Accept an already applied patch, but never silently build incompatible source.
  git -C "$SOURCE" apply --check "$PATCH"
  git -C "$SOURCE" apply "$PATCH"
fi
WASM_PATCH="$ROOT/tools/ios/patches/wasm3-cancellation.patch"
ARGV_PATCH="$ROOT/tools/ios/patches/ios-system-argv.patch"
if ! git -C "$SOURCE" apply --reverse --check "$ARGV_PATCH" 2>/dev/null; then
  git -C "$SOURCE" apply --check "$ARGV_PATCH"
  git -C "$SOURCE" apply "$ARGV_PATCH"
fi
if ! git -C "$SOURCE/wasm3" apply --reverse --check "$WASM_PATCH" 2>/dev/null; then
  git -C "$SOURCE/wasm3" apply --check "$WASM_PATCH"
  git -C "$SOURCE/wasm3" apply "$WASM_PATCH"
fi
FTS_PATCH="$ROOT/tools/ios/patches/ios-system-fts-cwd.patch"
if ! git -C "$SOURCE" apply --reverse --check "$FTS_PATCH" 2>/dev/null; then
  git -C "$SOURCE" apply --check "$FTS_PATCH"
  git -C "$SOURCE" apply "$FTS_PATCH"
fi
PRINTF_PATCH="$ROOT/tools/ios/patches/ios-system-printf.patch"
if ! git -C "$SOURCE" apply --reverse --check "$PRINTF_PATCH" 2>/dev/null; then
  git -C "$SOURCE" apply --check "$PRINTF_PATCH"
  git -C "$SOURCE" apply "$PRINTF_PATCH"
fi
cp "$ROOT/tools/ios/runtime/berrry_scoped_environment.h" "$SOURCE/"
AWK_PATCH="$ROOT/tools/ios/patches/ios-system-awk.patch"
if ! git -C "$SOURCE" apply --reverse --check "$AWK_PATCH" 2>/dev/null; then
  git -C "$SOURCE" apply --check "$AWK_PATCH"
  git -C "$SOURCE" apply "$AWK_PATCH"
fi
PWD_PATCH="$ROOT/tools/ios/patches/ios-system-pwd.patch"
if ! git -C "$SOURCE" apply --reverse --check "$PWD_PATCH" 2>/dev/null; then
  git -C "$SOURCE" apply --check "$PWD_PATCH"
  git -C "$SOURCE" apply "$PWD_PATCH"
fi
# less/screen.c uses TARGET_OS_IPHONE without including TargetConditionals.h.
# Force the SDK header instead of disabling compiler diagnostics or changing
# the dependency checkout. Frameworks are signed when embedded in the app.
xcodebuild -project "$SOURCE/ios_system.xcodeproj" \
  -target ios_system -target files -target shell -target text -target awk \
  -configuration Debug -sdk "$SDK" ARCHS=arm64 CODE_SIGNING_ALLOWED=NO \
  'OTHER_CFLAGS=$(inherited) -include TargetConditionals.h' \
  SYMROOT="$ROOT/build/ios-system-products"
