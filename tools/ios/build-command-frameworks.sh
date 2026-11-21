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
# Copy a file into the checkout only when its bytes change: a fresh mtime makes
# xcodebuild recompile everything that includes it (all of wasm3) every build.
update() { cmp -s "$1" "$2" || cp "$1" "$2"; }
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
# Back out the concurrency patch (applied last, below) so the checks of the
# patches under it see their own lines.
CONCURRENT_PATCH="$ROOT/tools/ios/patches/ios-system-concurrent.patch"
CONCURRENT_SAVED="$(mktemp -d)"
if git -C "$SOURCE" apply --reverse --check "$CONCURRENT_PATCH" 2>/dev/null; then
  for file in ios_system.m getopt.c getopt_long.c libc_replacement.c; do cp -p "$SOURCE/$file" "$CONCURRENT_SAVED/$file"; done
  git -C "$SOURCE" apply --reverse "$CONCURRENT_PATCH"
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
# ls: upstream made half of its option flags per thread; the rest (-a, -1,
# sort order, ...) leaked between ls runs of different jobs.
LS_PATCH="$ROOT/tools/ios/patches/ios-system-ls-threads.patch"
if ! git -C "$SOURCE" apply --reverse --check "$LS_PATCH" 2>/dev/null; then
  git -C "$SOURCE" apply --check "$LS_PATCH"
  git -C "$SOURCE" apply "$LS_PATCH"
fi
PRINTF_PATCH="$ROOT/tools/ios/patches/ios-system-printf.patch"
if ! git -C "$SOURCE" apply --reverse --check "$PRINTF_PATCH" 2>/dev/null; then
  git -C "$SOURCE" apply --check "$PRINTF_PATCH"
  git -C "$SOURCE" apply "$PRINTF_PATCH"
fi
update "$ROOT/tools/ios/runtime/berrry_scoped_environment.h" "$SOURCE/berrry_scoped_environment.h"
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
# cut (text_cmds ships the source; ios_system never built or registered it).
CUT_PATCH="$ROOT/tools/ios/patches/ios-system-cut.patch"
if ! git -C "$SOURCE" apply --reverse --check "$CUT_PATCH" 2>/dev/null; then
  git -C "$SOURCE" apply --check "$CUT_PATCH"
  git -C "$SOURCE" apply "$CUT_PATCH"
fi
# WASI tools: <name>.wasm resolves through the app's berrry_wasi_resolve hook.
WASI_PATCH="$ROOT/tools/ios/patches/ios-system-wasi-tools.patch"
if ! git -C "$SOURCE" apply --reverse --check "$WASI_PATCH" 2>/dev/null; then
  git -C "$SOURCE" apply --check "$WASI_PATCH"
  git -C "$SOURCE" apply "$WASI_PATCH"
fi
# Commands of different jobs run at once: a locked session table, per-thread
# sh session and getopt state, relay threads tagged with their job. It edits
# lines the argv patch added, so it was backed out above and goes back now;
# files whose bytes did not change get their old mtimes back.
git -C "$SOURCE" apply --check "$CONCURRENT_PATCH"
git -C "$SOURCE" apply "$CONCURRENT_PATCH"
for file in ios_system.m getopt.c getopt_long.c libc_replacement.c; do
  if [[ -f "$CONCURRENT_SAVED/$file" ]] && cmp -s "$CONCURRENT_SAVED/$file" "$SOURCE/$file"; then
    touch -r "$CONCURRENT_SAVED/$file" "$SOURCE/$file"
  fi
done
rm -rf "$CONCURRENT_SAVED"
update "$ROOT/tools/ios/runtime/berrry_getopt_tls.h" "$SOURCE/berrry_getopt_tls.h"
# WASI descriptors on iOS: no leaked preopens, readdir on its own dup, and
# the WASIX socket imports (berrry_wasix.c is #included by m3_api_wasi.c).
PREOPEN_PATCH="$ROOT/tools/ios/patches/wasm3-ios-fds.patch"
if ! git -C "$SOURCE/wasm3" apply --reverse --check "$PREOPEN_PATCH" 2>/dev/null; then
  git -C "$SOURCE/wasm3" apply --check "$PREOPEN_PATCH"
  git -C "$SOURCE/wasm3" apply "$PREOPEN_PATCH"
fi
update "$ROOT/tools/ios/runtime/berrry_wasix.c" "$SOURCE/wasm3/source/berrry_wasix.c"
# WASIX binaries are built for the threads ABI: 0xFE atomics (run
# single-threaded), and -pthread builds add an imported shared memory filled
# from passive data segments (memory.init / data.drop).
ATOMICS_PATCH="$ROOT/tools/ios/patches/wasm3-threads-abi.patch"
if ! git -C "$SOURCE/wasm3" apply --reverse --check "$ATOMICS_PATCH" 2>/dev/null; then
  git -C "$SOURCE/wasm3" apply --check "$ATOMICS_PATCH"
  git -C "$SOURCE/wasm3" apply "$ATOMICS_PATCH"
fi
update "$ROOT/tools/ios/runtime/berrry_wasm_atomics.h" "$SOURCE/wasm3/source/berrry_wasm_atomics.h"
# less/screen.c uses TARGET_OS_IPHONE without including TargetConditionals.h.
# Force the SDK header instead of disabling compiler diagnostics or changing
# the dependency checkout. Frameworks are signed when embedded in the app.
# Debug configuration (symbols, asserts) but optimized: at -O0 the wasm3
# interpreter runs WASI tools 3-4x slower (docs/ios-berrry-os.md has the
# table). BERRRY_COMMANDS_OPT=0 builds unoptimized for stepping through.
xcodebuild -project "$SOURCE/ios_system.xcodeproj" \
  -target ios_system -target files -target shell -target text -target awk \
  -configuration Debug -sdk "$SDK" ARCHS=arm64 CODE_SIGNING_ALLOWED=NO \
  'OTHER_CFLAGS=$(inherited) -include TargetConditionals.h -include $(SRCROOT)/berrry_getopt_tls.h' \
  GCC_OPTIMIZATION_LEVEL="${BERRRY_COMMANDS_OPT:-2}" \
  SYMROOT="$ROOT/build/ios-system-products"
