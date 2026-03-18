#!/bin/bash
# build-apk.sh — Build installable APK on-device
#
# Takes the template APK (loader + JSC + libc++), replaces libvibe_real.so inside,
# signs with debug keystore, and installs.
#
# Prerequisites:
#   - Template APK at /sdcard/berry-os/vibe/template.apk (from: make loader-template)
#   - clang in PATH (from bootstrap)
#   - apksigner in PATH (from bootstrap, uses dalvikvm)
#
# Usage:
#   bash scripts/build-apk.sh              # build + install
#   bash scripts/build-apk.sh --launch     # build + install + launch
#   bash scripts/build-apk.sh --so-only    # skip compile, just repackage existing .so

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"

DATA_DIR="/data/data/com.vibe.os/files"
PREFIX="$DATA_DIR/usr"
LIB_DIR="$DATA_DIR/lib"
WORK_DIR="$DATA_DIR/tmp/apk-build"
TEMPLATE="/sdcard/berry-os/vibe/template.apk"
KEYSTORE="$DATA_DIR/debug.keystore"

LAUNCH=0
SO_ONLY=0
for arg in "$@"; do
    case "$arg" in
        --launch|-l) LAUNCH=1 ;;
        --so-only)   SO_ONLY=1 ;;
    esac
done

# --- Verify prerequisites ---
if [ ! -f "$TEMPLATE" ]; then
    echo "ERROR: Template APK not found at $TEMPLATE"
    echo "On desktop: make loader-template && adb push build/vibe-os-template.apk /sdcard/berry-os/vibe/template.apk"
    exit 1
fi

if ! command -v apksigner &>/dev/null; then
    echo "ERROR: apksigner not found in PATH"
    echo "Add apksigner to bootstrap packages"
    exit 1
fi

# --- Step 1: Compile .so (unless --so-only) ---
if [ "$SO_ONLY" = "0" ]; then
    echo "=== Step 1: Compiling native code ==="
    bash "$SCRIPT_DIR/build-native.sh"
fi

if [ ! -f "$LIB_DIR/libvibe_real.so" ]; then
    echo "ERROR: libvibe_real.so not found at $LIB_DIR/libvibe_real.so"
    exit 1
fi

# --- Step 2: Create debug keystore if needed ---
if [ ! -f "$KEYSTORE" ]; then
    echo "=== Generating debug keystore ==="
    keytool -genkey -v \
        -keystore "$KEYSTORE" \
        -storepass android \
        -alias androiddebugkey \
        -keypass android \
        -keyalg RSA -keysize 2048 -validity 10000 \
        -dname "CN=Debug,O=Debug,C=US"
fi

# --- Step 3: Repackage APK ---
echo "=== Step 2: Repackaging APK ==="
rm -rf "$WORK_DIR"
mkdir -p "$WORK_DIR"

# Copy template
cp "$TEMPLATE" "$WORK_DIR/app.apk"

# Add libvibe_real.so into the APK's lib/arm64-v8a/
# The loader APK already has libvibe_loader.so + libjsc.so + libc++_shared.so
# We add the real .so which the loader will extract and dlopen at runtime
mkdir -p "$WORK_DIR/lib/arm64-v8a"
cp "$LIB_DIR/libvibe_real.so" "$WORK_DIR/lib/arm64-v8a/"

cd "$WORK_DIR"
# Update the APK zip with the new .so
zip -u app.apk lib/arm64-v8a/libvibe_real.so

# --- Step 4: Sign ---
echo "=== Step 3: Signing APK ==="
# apksigner overwrites in place or outputs to a new file
apksigner sign \
    --ks "$KEYSTORE" \
    --ks-pass pass:android \
    --ks-key-alias androiddebugkey \
    --key-pass pass:android \
    --out "$WORK_DIR/signed.apk" \
    "$WORK_DIR/app.apk"

# --- Step 5: Install ---
echo "=== Step 4: Installing ==="
pm install -r "$WORK_DIR/signed.apk"

echo ""
echo "=== APK installed successfully ==="
ls -lh "$WORK_DIR/signed.apk"

# Cleanup
rm -rf "$WORK_DIR"

# Launch if requested
if [ "$LAUNCH" = "1" ]; then
    echo "Launching..."
    am start -n com.vibe.os/android.app.NativeActivity
fi
