#!/bin/bash
# Build the candidate for optional DashProbeTests, not the shipped app.
set -euo pipefail
export LC_ALL=C
command -v autoreconf >/dev/null
command -v automake >/dev/null
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SDK="${1:-iphonesimulator}"
case "$SDK" in
  iphoneos) TARGET=arm64-apple-ios16.0 ;;
  iphonesimulator) TARGET=arm64-apple-ios16.0-simulator ;;
  *) echo 'Usage: probe-dash-native.sh [iphoneos|iphonesimulator]' >&2; exit 2 ;;
esac
REV=3da49bb7ac15458ea4f554b589dde5197816f6ba
SOURCE="$ROOT/build/ios-dash"
FRAMEWORKS="$ROOT/build/ios-system-products/Debug-$SDK"
mkdir -p "$ROOT/build"
if [[ ! -d "$SOURCE/.git" ]]; then
  git clone https://github.com/holzschu/dash_iOS.git "$SOURCE"
fi
git -C "$SOURCE" cat-file -e "$REV^{commit}"
[[ -d "$FRAMEWORKS/ios_system.framework" ]] || {
  echo "Build command frameworks for $SDK first." >&2; exit 1;
}
WORK="$(mktemp -d "$ROOT/build/ios-dash-probe.XXXXXX")"
git -C "$SOURCE" archive "$REV" | tar -x -C "$WORK"
# Prevent git apply from discovering the enclosing Berrry checkout and
# silently skipping paths outside this subdirectory's repository prefix.
git -C "$WORK" init --quiet
git -C "$WORK" apply "$ROOT/tools/ios/patches/dash-ios-directory.patch"
git -C "$WORK" apply "$ROOT/tools/ios/patches/dash-ios-signals.patch"
git -C "$WORK" apply "$ROOT/tools/ios/patches/dash-ios-environment.patch"
git -C "$WORK" apply "$ROOT/tools/ios/patches/dash-ios-cancellation.patch"
git -C "$WORK" apply "$ROOT/tools/ios/patches/dash-ios-substitution.patch"
git -C "$WORK" apply "$ROOT/tools/ios/patches/dash-ios-substitution-read.patch"
git -C "$WORK" apply "$ROOT/tools/ios/patches/dash-ios-heredoc.patch"
git -C "$WORK" apply "$ROOT/tools/ios/patches/dash-ios-registry.patch"
git -C "$WORK" apply "$ROOT/tools/ios/patches/dash-ios-redirection-cleanup.patch"
git -C "$WORK" apply "$ROOT/tools/ios/patches/dash-ios-child-environment.patch"
git -C "$WORK" apply "$ROOT/tools/ios/patches/dash-ios-substitution-variables.patch"
git -C "$WORK" apply "$ROOT/tools/ios/patches/dash-ios-substitution-directory.patch"
git -C "$WORK" apply "$ROOT/tools/ios/patches/dash-ios-substitution-exit.patch"
git -C "$WORK" apply "$ROOT/tools/ios/patches/dash-ios-substitution-parameters.patch"
git -C "$WORK" apply "$ROOT/tools/ios/patches/dash-ios-substitution-aliases.patch"
git -C "$WORK" apply "$ROOT/tools/ios/patches/dash-ios-substitution-functions.patch"
git -C "$WORK" apply "$ROOT/tools/ios/patches/dash-ios-subshell.patch"
cp "$ROOT/tools/ios/dash/berrry_dash_directory.h" "$WORK/"
IOS_SDK="$(xcrun --sdk "$SDK" --show-sdk-path)"
HOST_SDK="$(xcrun --sdk macosx --show-sdk-path)"
FLAGS="-target $TARGET -isysroot $IOS_SDK -DJOBS=0 -Dstat64=stat -Dlstat64=lstat -Dfstat64=fstat -DUSE_GLIBC_STDIO=1 -DFLUSHERR=1 -I$WORK -include TargetConditionals.h"
cd "$WORK"
autoreconf --install --force
./configure CC=clang CXX=clang++ \
  CC_FOR_BUILD="clang -isysroot $HOST_SDK -DJOBS=0" \
  CFLAGS="$FLAGS" CPPFLAGS="$FLAGS" CXXFLAGS="$FLAGS" \
  LDFLAGS="-target $TARGET -isysroot $IOS_SDK -dynamiclib -Wl,-install_name,@rpath/dash.framework/dash -F$FRAMEWORKS -framework ios_system" \
  --build=aarch64-apple-darwin --host=aarch64-apple-darwin \
  cross_compiling=yes --without-libedit
make -j4
# The iOS cd builtin must bind to the session-aware adapter, never libc chdir.
if nm -u src/dash | grep -Eq '(^|[[:space:]])_chdir$'; then
  echo 'Unsafe process-wide chdir remains in dash.' >&2; exit 1;
fi
nm -u src/dash | grep -Eq '(^|[[:space:]])_ios_fchdir$'
if nm -u src/redir.o | grep -Eq '(^|[[:space:]])_(forkshell|fork|vfork)$'; then
  echo 'Here-document redirection still requires a child process.' >&2; exit 1;
fi
if nm -u src/dash | grep -Eq '(^|[[:space:]])_(signal|sigaction|raise)$'; then
  echo 'Unsafe host signal operation remains in dash.' >&2; exit 1;
fi
xcrun vtool -show-build src/dash
FRAMEWORK="$ROOT/build/ios-dash-products/Debug-$SDK/dash.framework"
mkdir -p "$FRAMEWORK"
cp src/dash "$FRAMEWORK/dash"
cp COPYING "$FRAMEWORK/dash-LICENSE.txt"
# Same bytes plistlib.dump wrote: XML plist, keys sorted.
cat > "$FRAMEWORK/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleExecutable</key>
	<string>dash</string>
	<key>CFBundleIdentifier</key>
	<string>com.berrry.dashprobe</string>
	<key>CFBundleName</key>
	<string>dash</string>
	<key>CFBundlePackageType</key>
	<string>FMWK</string>
	<key>CFBundleShortVersionString</key>
	<string>0.1</string>
	<key>CFBundleVersion</key>
	<string>1</string>
	<key>MinimumOSVersion</key>
	<string>16.0</string>
</dict>
</plist>
PLIST
echo "Probe artifact: $WORK/src/dash"
