#!/bin/bash
# The GitHub CLI (gh, Go) as GhEmbedded.framework for the iOS app: `gh` runs as
# an in-process ios_system command (hosts/ios/CommandGh.m). gh's source (pinned
# in fetch-gh.sh) plus tools/ios/gh-embedded/main.go is built with
# -buildmode=c-archive, then linked into a dylib together with
# tools/ios/gh-embedded/gh-embedded.c (entry point, terminal ioctls, exit) and
# tools/ios/vfs/berrry_vfs_libc.c (virtual paths in and out). The Go runtime
# starts when the app first dlopens the framework (the first `gh`).
# Optional: without the framework `gh` is not registered.
# Usage: build-gh-framework.sh [iphonesimulator|iphoneos]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
bash "$ROOT/tools/ios/fetch-gh.sh"
SDK="${1:-iphonesimulator}"
case "$SDK" in
  iphonesimulator) CLANG_TARGET=arm64-apple-ios16.0-simulator ;;
  iphoneos) CLANG_TARGET=arm64-apple-ios16.0 ;;
  *) echo 'Expected iphonesimulator or iphoneos' >&2; exit 2 ;;
esac
SOURCE="$ROOT/build/gh-src"
GH_VERSION="$(cat "$SOURCE/.berrry-version")"
GO_DIR="$(ls -d "$ROOT"/build/go-1.* | sort -V | tail -1)"
EMBED="$ROOT/tools/ios/gh-embedded"
VFS="$ROOT/tools/ios/vfs"
WORK="$ROOT/build/gh-work/$SDK"
FRAMEWORK="$ROOT/build/ios-gh-products/Debug-$SDK/GhEmbedded.framework"
INPUTS="$( { echo "$SDK $GO_DIR"; cat "$0" "$ROOT/tools/ios/fetch-gh.sh" \
  "$ROOT/tools/ios/patches/gh-ios-embedded.patch" "$EMBED/main.go" "$EMBED/gh-embedded.c" \
  "$VFS/berrry_vfs_libc.c" "$VFS/berrry_vfs_libc.h" "$VFS/berrry_vfs.c" "$VFS/berrry_vfs.h"; \
  git -C "$SOURCE" rev-parse HEAD; git -C "$SOURCE" diff HEAD; } | shasum -a 256)"
STAMP="$(dirname "$FRAMEWORK")/.berrry-inputs"
if [[ -f "$FRAMEWORK/GhEmbedded" && "$(cat "$STAMP" 2>/dev/null)" == "$INPUTS" ]]; then
  echo "GhEmbedded is up to date"
  exit 0
fi
rm -f "$STAMP"
mkdir -p "$WORK" "$SOURCE/cmd/gh-ios"
cp "$EMBED/main.go" "$SOURCE/cmd/gh-ios/main.go"
SDK_PATH="$(xcrun --sdk "$SDK" --show-sdk-path)"
CLANG="$(xcrun --sdk "$SDK" -f clang)"
export GOROOT="$GO_DIR" PATH="$GO_DIR/bin:$PATH" GOTOOLCHAIN=local GOFLAGS=-mod=mod \
  GOMODCACHE="$ROOT/build/gh-gomodcache" GOCACHE="$ROOT/build/gh-gocache" GOPATH="$ROOT/build/gh-gopath" \
  GOOS=ios GOARCH=arm64 CGO_ENABLED=1 CC="$CLANG" \
  CGO_CFLAGS="-isysroot $SDK_PATH -target $CLANG_TARGET -O2" CGO_LDFLAGS="-isysroot $SDK_PATH -target $CLANG_TARGET"
(
  cd "$SOURCE"
  # -checklinkname=0: main.go reaches runtime._cgo_setenv (see there).
  go build -buildmode=c-archive -trimpath -o "$WORK/libgh.a" \
    -ldflags "-s -w -checklinkname=0 -X github.com/cli/cli/v2/internal/build.Version=v$GH_VERSION -X github.com/cli/cli/v2/internal/build.Date=$(cat .berrry-date)" \
    ./cmd/gh-ios
)
"$CLANG" -isysroot "$SDK_PATH" -target "$CLANG_TARGET" -O2 -fvisibility=hidden -Wall -Werror -I "$VFS" \
  -c "$EMBED/gh-embedded.c" -o "$WORK/gh-embedded.o"
"$CLANG" -isysroot "$SDK_PATH" -target "$CLANG_TARGET" -O2 -fvisibility=hidden -Wall -Werror -I "$VFS" \
  -c "$VFS/berrry_vfs_libc.c" -o "$WORK/berrry-vfs-libc.o"
DYLIB="$WORK/GhEmbedded"
"$CLANG" -isysroot "$SDK_PATH" -target "$CLANG_TARGET" -dynamiclib -o "$DYLIB" \
  -Wl,-force_load,"$WORK/libgh.a" "$WORK/gh-embedded.o" "$WORK/berrry-vfs-libc.o" \
  -framework CoreFoundation -framework Security -lresolv \
  -install_name @rpath/GhEmbedded.framework/GhEmbedded -Wl,-headerpad,0x4000 \
  -Wl,-exported_symbol,_berrry_gh_run
# The shim's libc stand-ins must be bound inside the dylib, not imported.
for symbol in ioctl exit open stat lstat getcwd mkdir rename unlink; do
  if nm -u "$DYLIB" | grep -Fqx "_$symbol"; then
    echo "gh still imports $symbol: the shim did not take over" >&2; exit 1
  fi
done
rm -rf "${FRAMEWORK:?}"
mkdir -p "$FRAMEWORK"
cp "$DYLIB" "$FRAMEWORK/GhEmbedded"
strip -x "$FRAMEWORK/GhEmbedded"
nm -gU "$FRAMEWORK/GhEmbedded" | grep -E "[[:space:]]_berrry_gh_run$" >/dev/null \
  || { echo "GhEmbedded is missing berrry_gh_run" >&2; exit 1; }
cp "$SOURCE/LICENSE" "$FRAMEWORK/LICENSE.txt"
cat > "$FRAMEWORK/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.berrry.gh-embedded</string>
<key>CFBundleExecutable</key><string>GhEmbedded</string>
<key>CFBundleName</key><string>GhEmbedded</string>
<key>CFBundlePackageType</key><string>FMWK</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>$GH_VERSION</string>
<key>MinimumOSVersion</key><string>16.0</string>
</dict></plist>
PLIST
ls -l "$FRAMEWORK/GhEmbedded"
printf '%s\n' "$INPUTS" > "$STAMP"
