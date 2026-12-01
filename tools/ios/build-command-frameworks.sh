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
# Back out the virtual-path and concurrency patches (applied last, below) so
# the checks of the patches under them see their own lines.
CONCURRENT_PATCH="$ROOT/tools/ios/patches/ios-system-concurrent.patch"
VFS_PATCH="$ROOT/tools/ios/patches/ios-system-vfs.patch"
LAST_FILES="ios_system.m getopt.c getopt_long.c libc_replacement.c shell_cmds_ios/open.m text_cmds/ed/buf.c"
CONCURRENT_SAVED="$(mktemp -d)"
for file in $LAST_FILES; do
  mkdir -p "$CONCURRENT_SAVED/$(dirname "$file")"; cp -p "$SOURCE/$file" "$CONCURRENT_SAVED/$file"
done
COORDINATOR_PATCH="$ROOT/tools/ios/patches/ios-system-no-file-coordinator.patch"
if git -C "$SOURCE" apply --reverse --check "$COORDINATOR_PATCH" 2>/dev/null; then
  git -C "$SOURCE" apply --reverse "$COORDINATOR_PATCH"
fi
if git -C "$SOURCE" apply --reverse --check "$VFS_PATCH" 2>/dev/null; then
  git -C "$SOURCE" apply --reverse "$VFS_PATCH"
fi
if git -C "$SOURCE" apply --reverse --check "$CONCURRENT_PATCH" 2>/dev/null; then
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
# Virtual paths (tools/ios/vfs): chdir maps its argument, the session keeps
# real directories, and what commands see ($PWD, PATH hits, cd errors, the
# environment) goes out virtual. Foundation calls map their paths first.
git -C "$SOURCE" apply --check "$VFS_PATCH"
git -C "$SOURCE" apply "$VFS_PATCH"
# No NSFileCoordinator around file commands: it serialized every job's file
# commands on the shared process cwd, and a stuck one blocked the rest for good.
git -C "$SOURCE" apply --check "$COORDINATOR_PATCH"
git -C "$SOURCE" apply "$COORDINATOR_PATCH"
for file in $LAST_FILES; do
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
# The virtual-path libc shim, linked into every image below as one object:
# its hidden stand-ins capture each image's own libc path calls. chdir stays
# ios_system's (exported, session-aware, maps its argument), so no image gets
# the shim's chdir and the commands keep binding to ios_system's.
update "$ROOT/tools/ios/vfs/berrry_vfs_libc.h" "$SOURCE/berrry_vfs_libc.h"
VFS_DIR="$ROOT/build/ios-system-products/berrry-vfs-$SDK"
VFS_OBJ="$VFS_DIR/berrry_vfs_libc.o"
if [[ "$SDK" == iphoneos ]]; then VFS_TARGET=arm64-apple-ios14.0; else VFS_TARGET=arm64-apple-ios14.0-simulator; fi
mkdir -p "$VFS_DIR"
xcrun --sdk "$SDK" clang -target "$VFS_TARGET" -std=gnu11 -O2 -g -Wall -Wextra -Werror \
  -DBERRRY_VFS_NO_CHDIR -I "$ROOT/tools/ios/vfs" \
  -c "$ROOT/tools/ios/vfs/berrry_vfs_libc.c" -o "$VFS_OBJ.new"
# Xcode does not track an object passed in OTHER_LDFLAGS: a changed shim
# removes the linked binaries so every image relinks with it.
if ! cmp -s "$VFS_OBJ.new" "$VFS_OBJ"; then
  mv "$VFS_OBJ.new" "$VFS_OBJ"
  for target in ios_system files shell text awk; do
    rm -f "$ROOT/build/ios-system-products/Debug-$SDK/$target.framework/$target"
  done
else
  rm -f "$VFS_OBJ.new"
fi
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
  "OTHER_LDFLAGS=\$(inherited) \"$VFS_OBJ\"" \
  GCC_OPTIMIZATION_LEVEL="${BERRRY_COMMANDS_OPT:-2}" \
  SYMROOT="$ROOT/build/ios-system-products"
