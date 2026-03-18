#!/bin/bash
# Download and extract JavaScriptCore from jsc-android npm package
# This provides libjsc.so and headers for the JSC C API

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
JSC_DIR="$PROJECT_DIR/third_party/jsc"

if [ -f "$JSC_DIR/lib/arm64-v8a/libjsc.so" ]; then
    echo "JSC already downloaded at $JSC_DIR"
    exit 0
fi

mkdir -p "$JSC_DIR"
cd "$JSC_DIR"

echo "Downloading jsc-android..."
npm pack jsc-android 2>/dev/null || {
    echo "npm not found or jsc-android not available"
    echo "Manual setup: place libjsc.so in $JSC_DIR/lib/arm64-v8a/"
    echo "Place JSC headers in $JSC_DIR/include/JavaScriptCore/"
    exit 1
}

TAR=$(ls jsc-android-*.tgz 2>/dev/null | head -1)
if [ -z "$TAR" ]; then
    echo "Failed to download jsc-android"
    exit 1
fi

tar xzf "$TAR"
rm -f "$TAR"

# jsc-android contains dist/include and dist/android-jsc/
mkdir -p lib/arm64-v8a include
if [ -d package/dist ]; then
    cp -r package/dist/include/* include/ 2>/dev/null || true
    cp package/dist/android-jsc-intl/jni/arm64-v8a/libjsc.so lib/arm64-v8a/ 2>/dev/null || \
    cp package/dist/android-jsc/jni/arm64-v8a/libjsc.so lib/arm64-v8a/ 2>/dev/null || true
fi

if [ -f lib/arm64-v8a/libjsc.so ]; then
    echo "JSC setup complete!"
    echo "  Library: $JSC_DIR/lib/arm64-v8a/libjsc.so"
    echo "  Headers: $JSC_DIR/include/"
else
    echo "WARNING: libjsc.so not found in expected location"
    echo "You may need to manually extract it from the npm package"
    ls -R package/dist/ 2>/dev/null || true
fi

rm -rf package
