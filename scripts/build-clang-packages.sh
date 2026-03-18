#!/bin/bash
# build-clang-packages.sh — Build clang + deps using vibe-packages (Termux fork)
#
# Run on a fast x86 machine to cross-compile for aarch64.
# Uses the vibe-packages build system which bakes in com.vibe.os paths.
#
# Prerequisites:
#   - Docker (for the Termux build environment)
#   - vibe-packages/ directory at repo root
#
# Usage:
#   bash scripts/build-clang-packages.sh          # build all clang packages
#   bash scripts/build-clang-packages.sh --deps    # build only dependencies
#   bash scripts/build-clang-packages.sh --skip-deps  # skip deps, build only llvm
#
# Output: .deb files in vibe-packages/output/
# Then run: bash scripts/build-bootstrap.sh   to rebuild bootstrap tarball

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
VIBE_PACKAGES="$PROJECT_DIR/vibe-packages"

BUILD_DEPS=1
BUILD_LLVM=1
for arg in "$@"; do
    case "$arg" in
        --deps)      BUILD_LLVM=0 ;;
        --skip-deps) BUILD_DEPS=0 ;;
    esac
done

if [ ! -d "$VIBE_PACKAGES/packages" ]; then
    echo "ERROR: vibe-packages not found at $VIBE_PACKAGES"
    exit 1
fi

cd "$VIBE_PACKAGES"

# Helper: build a package for aarch64
build_pkg() {
    local pkg="$1"
    echo ""
    echo "========================================="
    echo "Building: $pkg"
    echo "========================================="
    if [ -f "output/${pkg}"_*_aarch64.deb ] || [ -f "output/${pkg}"_*_all.deb ]; then
        echo "  Already built, skipping (delete from output/ to rebuild)"
        return 0
    fi
    ./build-package.sh -a aarch64 "$pkg"
}

# --- Dependencies (order matters) ---
if [ "$BUILD_DEPS" = "1" ]; then
    echo "=== Building clang dependencies ==="

    # libffi — clang runtime dep
    build_pkg libffi

    # libxml2 — clang runtime dep
    build_pkg libxml2

    # liblzma — zstd dep
    build_pkg liblzma

    # zstd — libllvm dep
    build_pkg zstd

    # ndk-sysroot — Android headers + CRT objects for linking
    build_pkg ndk-sysroot

    echo ""
    echo "=== Dependencies built ==="
fi

# --- LLVM / Clang (the big one) ---
if [ "$BUILD_LLVM" = "1" ]; then
    echo ""
    echo "=== Building LLVM/Clang (this takes a while) ==="
    echo "Subpackages: clang, lld, llvm-tools, libcompiler-rt, libpolly"
    echo ""

    # libllvm builds everything: clang, lld, llvm, compiler-rt, etc.
    # Subpackages are defined in .subpackage.sh files
    build_pkg libllvm

    echo ""
    echo "=== LLVM/Clang built ==="
fi

# --- Summary ---
echo ""
echo "========================================="
echo "Build complete. New packages in output/:"
echo "========================================="
ls -lh output/ | grep -E '(libllvm|clang|lld|llvm|libcompiler-rt|libffi|libxml2|zstd|liblzma|ndk-sysroot|libpolly)' || echo "(none found)"
echo ""
echo "Next steps:"
echo "  1. bash scripts/build-bootstrap.sh   # rebuild bootstrap tarball"
echo "  2. adb push build/bootstrap-aarch64.tar.gz /sdcard/berry-os/vibe/"
echo "  3. On device: extract bootstrap, then: clang --version"
