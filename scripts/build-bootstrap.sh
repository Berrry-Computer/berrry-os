#!/bin/bash
# Build bootstrap-aarch64.tar.gz from Termux packages
# Contains bash, coreutils, git, node, npm for running Claude Code on-device
#
# Usage: ./scripts/build-bootstrap.sh
# Output: build/bootstrap-aarch64.tar.gz (~80MB)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
BUILD_DIR="$PROJECT_DIR/build/bootstrap"
OUTPUT="$PROJECT_DIR/build/bootstrap-aarch64.tar.gz"
TERMUX_PREFIX="/data/data/com.termux/files/usr"
VIBE_PREFIX="/data/data/com.vibe.os/files/usr"

# Termux package repo for aarch64
REPO="https://packages.termux.dev/apt/termux-main"
ARCH="aarch64"

# Packages to install (order matters for dependency resolution)
PACKAGES=(
    # Core shell
    bash
    readline
    ncurses
    libandroid-support
    termux-tools
    command-not-found

    # Coreutils
    coreutils
    findutils
    diffutils
    grep
    sed
    gawk
    less
    tar
    gzip

    # Crypto/TLS
    openssl
    ca-certificates
    libnghttp2
    libnghttp3

    # Networking
    curl
    wget

    # Git
    git
    openssh

    # Node.js (for Claude Code)
    nodejs

    # Misc
    nano
    procps
    psmisc
)

cleanup() {
    echo "Cleaning up..."
    rm -rf "$BUILD_DIR/tmp" "$BUILD_DIR/debs"
}
trap cleanup EXIT

echo "=== Vibe OS Bootstrap Builder ==="
echo "Output: $OUTPUT"
echo ""

# Create working directories
rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR/tmp" "$BUILD_DIR/debs" "$BUILD_DIR/prefix"

# --- Step 1: Download Packages file to resolve dependencies ---
echo "--- Step 1: Fetching package index ---"
PACKAGES_FILE="$BUILD_DIR/tmp/Packages"
curl -sfL "$REPO/dists/stable/main/binary-$ARCH/Packages.gz" -o "$PACKAGES_FILE.gz" || \
curl -sfL "$REPO/dists/stable/main/binary-$ARCH/Packages.xz" -o "$PACKAGES_FILE.xz" || \
curl -sfL "$REPO/dists/stable/main/binary-$ARCH/Packages" -o "$PACKAGES_FILE"

if [ -f "$PACKAGES_FILE.gz" ]; then
    gunzip "$PACKAGES_FILE.gz"
elif [ -f "$PACKAGES_FILE.xz" ]; then
    gunzip "$PACKAGES_FILE.gz"
fi

if [ ! -f "$PACKAGES_FILE" ]; then
    echo "ERROR: Could not download package index"
    exit 1
fi

echo "Package index downloaded ($(wc -l < "$PACKAGES_FILE") lines)"

# --- Step 2: Resolve package URLs ---
echo ""
echo "--- Step 2: Resolving packages ---"

get_pkg_field() {
    local pkg="$1" field="$2"
    awk -v pkg="$pkg" -v field="$field" '
        /^Package: / { current = $2 }
        current == pkg && $0 ~ "^" field ": " {
            sub("^" field ": ", "")
            print
        }
    ' "$PACKAGES_FILE" | head -1
}

get_pkg_deps() {
    local pkg="$1"
    get_pkg_field "$pkg" "Depends" | sed 's/([^)]*)//g; s/,/\n/g; s/|.*//g' | awk '{print $1}' | grep -v '^$'
}

# Resolve all dependencies (simple BFS, file-based set for bash 3 compat)
RESOLVED_FILE="$BUILD_DIR/tmp/resolved.txt"
touch "$RESOLVED_FILE"

is_resolved() { grep -qxF "$1" "$RESOLVED_FILE" 2>/dev/null; }
mark_resolved() { echo "$1" >> "$RESOLVED_FILE"; }

TO_RESOLVE=("${PACKAGES[@]}")
ALL_PACKAGES=()

while [ ${#TO_RESOLVE[@]} -gt 0 ]; do
    NEXT_RESOLVE=()
    for pkg in "${TO_RESOLVE[@]}"; do
        [ -z "$pkg" ] && continue
        is_resolved "$pkg" && continue
        mark_resolved "$pkg"
        ALL_PACKAGES+=("$pkg")

        # Get dependencies
        while IFS= read -r dep; do
            [ -z "$dep" ] && continue
            if ! is_resolved "$dep"; then
                NEXT_RESOLVE+=("$dep")
            fi
        done < <(get_pkg_deps "$pkg")
    done
    TO_RESOLVE=("${NEXT_RESOLVE[@]+"${NEXT_RESOLVE[@]}"}")
done

echo "Resolved ${#ALL_PACKAGES[@]} packages (including dependencies):"
printf "  %s\n" "${ALL_PACKAGES[@]}"

# --- Step 3: Download .deb files ---
echo ""
echo "--- Step 3: Downloading packages ---"

FAIL_COUNT=0
for pkg in "${ALL_PACKAGES[@]}"; do
    filename=$(get_pkg_field "$pkg" "Filename")
    if [ -z "$filename" ]; then
        echo "  WARN: No .deb found for '$pkg' — skipping"
        ((FAIL_COUNT++)) || true
        continue
    fi
    url="$REPO/$filename"
    deb_name=$(basename "$filename")

    if [ -f "$BUILD_DIR/debs/$deb_name" ]; then
        echo "  CACHED $pkg"
        continue
    fi

    echo -n "  GET $pkg... "
    if curl -sfL "$url" -o "$BUILD_DIR/debs/$deb_name"; then
        echo "$(du -h "$BUILD_DIR/debs/$deb_name" | cut -f1)"
    else
        echo "FAILED"
        ((FAIL_COUNT++)) || true
    fi
done

echo "Downloaded. Failures: $FAIL_COUNT"

# --- Step 4: Extract all .debs into prefix ---
echo ""
echo "--- Step 4: Extracting packages ---"

PREFIX="$BUILD_DIR/prefix"
for deb in "$BUILD_DIR/debs/"*.deb; do
    [ -f "$deb" ] || continue
    echo -n "  Extracting $(basename "$deb")... "
    # .deb is an ar archive containing data.tar.xz (or .gz)
    EXTRACT_DIR="$BUILD_DIR/tmp/extract"
    rm -rf "$EXTRACT_DIR"
    mkdir -p "$EXTRACT_DIR"
    # .deb is an ar archive; use tar which handles it on macOS
    tar xf "$deb" -C "$EXTRACT_DIR" 2>/dev/null || { echo "SKIP (not ar)"; continue; }
    # Find data archive
    DATA_TAR=$(ls "$EXTRACT_DIR"/data.tar.* 2>/dev/null | head -1)
    if [ -z "$DATA_TAR" ]; then
        echo "SKIP (no data)"
        continue
    fi
    tar xf "$DATA_TAR" -C "$PREFIX" 2>/dev/null || true
    echo "OK"
done

# --- Step 5: Rewrite Termux prefix paths ---
echo ""
echo "--- Step 5: Rewriting paths ($TERMUX_PREFIX → $VIBE_PREFIX) ---"

# Rewrite in text files (scripts, configs)
find "$PREFIX" -type f | while read -r f; do
    # Check if file contains the old prefix (binary-safe grep)
    if grep -qI "$TERMUX_PREFIX" "$f" 2>/dev/null; then
        sed -i '' "s|$TERMUX_PREFIX|$VIBE_PREFIX|g" "$f"
        echo "  TEXT $f"
    fi
done

# Rewrite in ELF binaries (RPATH, RUNPATH, interpreter)
# We use patchelf if available, otherwise sed on binaries
if command -v patchelf &>/dev/null; then
    echo "  Using patchelf for ELF binaries..."
    find "$PREFIX" -type f -perm +111 | while read -r f; do
        # Check if it's an ELF file
        if file "$f" | grep -q "ELF.*aarch64"; then
            # Try to fix RPATH
            RPATH=$(patchelf --print-rpath "$f" 2>/dev/null || true)
            if echo "$RPATH" | grep -q "$TERMUX_PREFIX"; then
                NEW_RPATH=$(echo "$RPATH" | sed "s|$TERMUX_PREFIX|$VIBE_PREFIX|g")
                patchelf --set-rpath "$NEW_RPATH" "$f" 2>/dev/null && echo "  ELF-RPATH $f" || true
            fi
            # Fix interpreter if set
            INTERP=$(patchelf --print-interpreter "$f" 2>/dev/null || true)
            if echo "$INTERP" | grep -q "$TERMUX_PREFIX"; then
                NEW_INTERP=$(echo "$INTERP" | sed "s|$TERMUX_PREFIX|$VIBE_PREFIX|g")
                patchelf --set-interpreter "$NEW_INTERP" "$f" 2>/dev/null && echo "  ELF-INTERP $f" || true
            fi
        fi
    done
else
    echo "  WARN: patchelf not found — skipping ELF binary path rewriting"
    echo "  Install: brew install patchelf"
    echo "  Binaries will be patched on-device at first boot instead"
fi

# --- Step 6: Create home directory and configs ---
echo ""
echo "--- Step 6: Setting up home directory ---"

HOME_DIR="$PREFIX/data/data/com.vibe.os/files/usr/home"
# The prefix is extracted with Termux layout: data/data/com.termux/files/usr/...
# After rewriting, the actual files are at $PREFIX/data/data/com.vibe.os/files/usr/
# But we want to flatten: tarball root = files that go under /data/data/com.vibe.os/files/usr/

# Find the actual usr dir inside the extracted tree
ACTUAL_USR=""
if [ -d "$PREFIX/data/data/com.termux/files/usr" ]; then
    ACTUAL_USR="$PREFIX/data/data/com.termux/files/usr"
elif [ -d "$PREFIX/data/data/com.vibe.os/files/usr" ]; then
    ACTUAL_USR="$PREFIX/data/data/com.vibe.os/files/usr"
elif [ -d "$PREFIX/data" ]; then
    # Try to find it
    ACTUAL_USR=$(find "$PREFIX" -type d -name "usr" -path "*/files/usr" | head -1)
fi

if [ -z "$ACTUAL_USR" ] || [ ! -d "$ACTUAL_USR" ]; then
    echo "ERROR: Could not find extracted usr directory"
    echo "Contents of $PREFIX:"
    ls -la "$PREFIX/"
    exit 1
fi

echo "Found prefix at: $ACTUAL_USR"

# Create home dir
mkdir -p "$ACTUAL_USR/home"

# Create .bashrc
cat > "$ACTUAL_USR/home/.bashrc" << 'BASHRC'
export PREFIX=/data/data/com.vibe.os/files/usr
export HOME=$PREFIX/home
export PATH=$PREFIX/bin:$PREFIX/sbin:$PATH
export TERM=xterm-256color
export LANG=en_US.UTF-8
export TMPDIR=$PREFIX/tmp
export LD_LIBRARY_PATH=$PREFIX/lib

# Claude Code
# export ANTHROPIC_API_KEY=sk-ant-...

# Aliases
alias ll='ls -la'
alias cls='clear'

# Prompt
PS1='\[\e[1m\]\w\[\e[0m\] \$ '

# Create tmp if missing
mkdir -p $PREFIX/tmp
BASHRC

# Create .profile that sources .bashrc
cat > "$ACTUAL_USR/home/.profile" << 'PROFILE'
[ -f ~/.bashrc ] && . ~/.bashrc
PROFILE

# Ensure tmp dir exists
mkdir -p "$ACTUAL_USR/tmp"

# --- Step 7: Flatten and package ---
echo ""
echo "--- Step 7: Packaging bootstrap tarball ---"

# We want the tarball to extract directly into /data/data/com.vibe.os/files/usr/
# So the tarball root should contain bin/, lib/, etc.
FLAT_DIR="$BUILD_DIR/flat"
rm -rf "$FLAT_DIR"
cp -a "$ACTUAL_USR" "$FLAT_DIR"

# Rewrite any remaining Termux paths in the flat tree
find "$FLAT_DIR" -type f | while read -r f; do
    if grep -qlI "$TERMUX_PREFIX" "$f" 2>/dev/null; then
        sed -i '' "s|$TERMUX_PREFIX|$VIBE_PREFIX|g" "$f"
    fi
done

# Strip debug info from ELF binaries to reduce size
echo "Stripping binaries..."
STRIP_TOOL=""
# Try to find aarch64 strip
for candidate in aarch64-linux-gnu-strip aarch64-linux-android-strip llvm-strip; do
    if command -v "$candidate" &>/dev/null; then
        STRIP_TOOL="$candidate"
        break
    fi
done
# Try NDK strip
NDK_STRIP="$HOME/Library/Android/sdk/ndk/28.0.13004108/toolchains/llvm/prebuilt/darwin-x86_64/bin/llvm-strip"
if [ -z "$STRIP_TOOL" ] && [ -x "$NDK_STRIP" ]; then
    STRIP_TOOL="$NDK_STRIP"
fi

if [ -n "$STRIP_TOOL" ]; then
    echo "  Using $STRIP_TOOL"
    find "$FLAT_DIR" -type f \( -name "*.so" -o -perm +111 \) | while read -r f; do
        "$STRIP_TOOL" "$f" 2>/dev/null || true
    done
else
    echo "  WARN: No aarch64 strip tool found — binaries not stripped"
fi

# Create tarball
cd "$FLAT_DIR"
tar czf "$OUTPUT" .
cd "$PROJECT_DIR"

# --- Done ---
echo ""
echo "=== Bootstrap build complete ==="
SIZE=$(du -h "$OUTPUT" | cut -f1)
echo "Output: $OUTPUT ($SIZE)"
echo ""
echo "To deploy via adb:"
echo "  adb push $OUTPUT /sdcard/vibe/bootstrap-aarch64.tar.gz"
echo "  # Then open terminal app — it will detect and extract"
echo ""
echo "Or host on GitHub release for WiFi download."
