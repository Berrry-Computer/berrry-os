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
VIBE_PREFIX="/data/data/com.vibe.os/files/usr"

# Local debs from vibe-packages build (rebuilt with com.vibe.os prefix)
# (box-bootstrap-pkgs.sh exports VIBE_PACKAGES_DIR=~/work/vibe-packages on the box)
VIBE_PACKAGES_DIR="${VIBE_PACKAGES_DIR:-$PROJECT_DIR/vibe-packages}"
DEBS_DIR="$VIBE_PACKAGES_DIR/output"

cleanup() {
    echo "Cleaning up..."
    rm -rf "$BUILD_DIR/tmp"
}
trap cleanup EXIT

echo "=== Berrry OS Bootstrap Builder ==="
echo "Using locally-built debs from: $DEBS_DIR"
echo "Output: $OUTPUT"
echo ""

# Verify debs exist
if [ ! -d "$DEBS_DIR" ] || [ -z "$(ls "$DEBS_DIR"/*.deb 2>/dev/null)" ]; then
    echo "ERROR: No .deb files found in $DEBS_DIR"
    echo "Build packages first:"
    echo "  cd vibe-packages && ./scripts/run-docker.sh ./build-package.sh -a aarch64 bash coreutils nodejs ..."
    exit 1
fi

# Create working directories
rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR/tmp" "$BUILD_DIR/prefix"

DEB_COUNT=$(ls "$DEBS_DIR"/*.deb 2>/dev/null | wc -l | tr -d ' ')
echo "Found $DEB_COUNT .deb files"

# --- Step 1: Extract all .debs into prefix ---
echo ""
echo "--- Step 1: Extracting packages ---"

PREFIX="$BUILD_DIR/prefix"
# Pick the .deb extractor that exists on the host. BSD tar (macOS) reads ar
# archives directly, so `tar xf foo.deb` works. GNU tar (Linux) does not, so
# we need ar(1) — or, even better, dpkg-deb -x which does both steps at once.
if command -v dpkg-deb >/dev/null 2>&1; then
    EXTRACTOR=dpkg-deb
elif command -v ar >/dev/null 2>&1; then
    EXTRACTOR=ar
elif tar --version 2>&1 | grep -qi bsdtar; then
    EXTRACTOR=bsdtar
else
    echo "ERROR: need dpkg-deb, ar, or bsdtar to extract .debs"; exit 1
fi
echo "Using extractor: $EXTRACTOR"

for deb in "$DEBS_DIR"/*.deb; do
    [ -f "$deb" ] || continue
    echo -n "  Extracting $(basename "$deb")... "
    case "$EXTRACTOR" in
        dpkg-deb)
            dpkg-deb -x "$deb" "$PREFIX" 2>/dev/null && echo "OK" || echo "SKIP (bad deb)"
            ;;
        ar|bsdtar)
            EXTRACT_DIR="$BUILD_DIR/tmp/extract"
            rm -rf "$EXTRACT_DIR"
            mkdir -p "$EXTRACT_DIR"
            if [ "$EXTRACTOR" = "ar" ]; then
                (cd "$EXTRACT_DIR" && ar x "$deb") 2>/dev/null \
                    || { echo "SKIP (not ar)"; continue; }
            else
                tar xf "$deb" -C "$EXTRACT_DIR" 2>/dev/null \
                    || { echo "SKIP (not ar)"; continue; }
            fi
            DATA_TAR=$(ls "$EXTRACT_DIR"/data.tar.* 2>/dev/null | head -1)
            if [ -z "$DATA_TAR" ]; then
                echo "SKIP (no data)"; continue
            fi
            tar xf "$DATA_TAR" -C "$PREFIX" 2>/dev/null || true
            echo "OK"
            ;;
    esac
done

# --- Step 2: Set up home directory and configs ---
echo ""
echo "--- Step 2: Setting up home directory ---"

# Debs built with com.vibe.os prefix extract to data/data/com.vibe.os/files/usr/
ACTUAL_USR=""
if [ -d "$PREFIX/data/data/com.vibe.os/files/usr" ]; then
    ACTUAL_USR="$PREFIX/data/data/com.vibe.os/files/usr"
elif [ -d "$PREFIX/data" ]; then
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
export PATH=$PREFIX/bin:$PREFIX/sbin:$PATH
export TERM=xterm-256color
export LANG=en_US.UTF-8
export TMPDIR=$PREFIX/tmp
export CLAUDE_CODE_TMPDIR=$PREFIX/tmp
export LD_LIBRARY_PATH=$PREFIX/lib
export OPENSSL_CONF=$PREFIX/etc/tls/openssl.cnf

if [[ $- == *i* ]]; then
  # Safety net: if a previous TUI left the tty without echo, restore it so a
  # fresh interactive shell always has working keypress echo.
  [ -t 0 ] && stty sane echo 2>/dev/null
  _vibe_prompt() {
    local d="${PWD/#$HOME/~}"
    printf '\033[0;32m%s\033[0m \033[0;97m%s\033[0m ' "$d" "$"
  }
  PROMPT_COMMAND=_vibe_prompt
  PS1=
fi

alias ll='ls -la'
alias cls='clear'

# SSH key shared from app-private ext4 so ssh does not reject FUSE /sdcard perms.
if [ -f "$PREFIX/home/.ssh/id_ed25519" ]; then
  export GIT_SSH_COMMAND="ssh -i $PREFIX/home/.ssh/id_ed25519 -o IdentitiesOnly=yes -o UserKnownHostsFile=$PREFIX/home/.ssh/known_hosts"
fi

# Claude Code via bionic node + JS Bun-API polyfill. The generated upstream
# cli.js bundle is staged on-device under agents/claude-node and intentionally
# ignored by git.
CLAUDE_NODE_DIR=/sdcard/berry-os/agents/claude-node
claude() {
  node -r "$CLAUDE_NODE_DIR/bun-shim.js" "$CLAUDE_NODE_DIR/launch.cjs" "$@"
  status=$?
  [ -t 0 ] && stty sane echo 2>/dev/null
  [ -t 1 ] && printf '\r\n'
  return "$status"
}

# Codex CLI loopback proxy warm start. Probe in a subshell so a successful
# /dev/tcp connect never leaves readline with a borrowed fd.
CODEX_PROXY_PORT=${CODEX_PROXY_PORT:-8891}
if [ -f /sdcard/berry-os/agents/codex/codex-proxy.js ] && \
   ! ( exec 3<>/dev/tcp/127.0.0.1/$CODEX_PROXY_PORT ) 2>/dev/null; then
  mkdir -p /data/data/com.vibe.os/files/home/.codex
  CODEX_PROXY_PORT=$CODEX_PROXY_PORT setsid "$PREFIX/bin/node" \
    /sdcard/berry-os/agents/codex/codex-proxy.js \
    >/data/data/com.vibe.os/files/home/.codex/proxy.log 2>&1 </dev/null &
  disown 2>/dev/null || true
fi

# Create tmp if missing
mkdir -p $PREFIX/tmp
BASHRC

# Create .profile that sources .bashrc
cat > "$ACTUAL_USR/home/.profile" << 'PROFILE'
[ -f /sdcard/berry-os/.bashrc ] && . /sdcard/berry-os/.bashrc
[ -f ~/.bashrc ] && . ~/.bashrc
PROFILE

# Browser launch helpers for CLI tools that expect desktop-style open commands.
cat > "$ACTUAL_USR/bin/open" << 'OPEN'
#!/system/bin/sh
url="$1"
if [ -z "$url" ]; then
  echo "usage: $0 <url>" >&2
  exit 1
fi
printf '\033]9;9;open-url=%s\a' "$url"
OPEN
chmod 755 "$ACTUAL_USR/bin/open"

cp "$ACTUAL_USR/bin/open" "$ACTUAL_USR/bin/xdg-open"
cp "$ACTUAL_USR/bin/open" "$ACTUAL_USR/bin/termux-open-url"
chmod 755 "$ACTUAL_USR/bin/xdg-open" "$ACTUAL_USR/bin/termux-open-url"

# Ensure tmp dir exists
mkdir -p "$ACTUAL_USR/tmp"

# Replace /etc/profile to avoid Termux login script errors
mkdir -p "$ACTUAL_USR/etc"
cat > "$ACTUAL_USR/etc/profile" << 'ETCPROFILE'
# Berrry OS system profile
# Source user profile
if [ -f "$HOME/.profile" ]; then
    . "$HOME/.profile"
fi
ETCPROFILE

# Glibc-linked binaries (bun, claude) running through our ld.so need a
# resolv.conf. Android doesn't ship one and hides DNS from props on 10+;
# fall back to public resolvers. bun-shim translates /etc/ to $PREFIX/etc/.
cat > "$ACTUAL_USR/etc/resolv.conf" << 'RESOLV'
nameserver 8.8.8.8
nameserver 1.1.1.1
nameserver 8.8.4.4
RESOLV

# Prefer IPv4 — Android mobile data + many home networks have no IPv6 path,
# and Bun's fetch doesn't do Happy Eyeballs the way curl/node do.
cat > "$ACTUAL_USR/etc/gai.conf" << 'GAI'
precedence ::ffff:0:0/96  100
GAI

# nsswitch tells glibc to use files (/etc/hosts) then DNS.
cat > "$ACTUAL_USR/etc/nsswitch.conf" << 'NSS'
hosts: files dns
NSS

# Alternatives shims. Termux packages call update-alternatives in their
# postinst to register short names (nc -> netcat-openbsd, etc). dpkg-deb -x
# skips postinsts, so we recreate the commonly-needed ones here as plain
# symlinks. Add a row when a new package needs one — keep the LHS minimal,
# the RHS is the actual binary name in PREFIX/bin/.
ALTERNATIVES="
nc      netcat-openbsd
ncat    netcat-openbsd
netcat  netcat-openbsd
"
echo "$ALTERNATIVES" | while read -r short long; do
    [ -z "$short" ] && continue
    if [ -e "$ACTUAL_USR/bin/$long" ] && [ ! -e "$ACTUAL_USR/bin/$short" ]; then
        ln -sf "$long" "$ACTUAL_USR/bin/$short"
        echo "  $short -> $long"
    fi
done

# --- Step 3: Flatten and package ---
echo ""
echo "--- Step 3: Packaging bootstrap tarball ---"

# Tarball root = bin/, lib/, etc. (goes under /data/data/com.vibe.os/files/usr/)
FLAT_DIR="$BUILD_DIR/flat"
rm -rf "$FLAT_DIR"
cp -a "$ACTUAL_USR" "$FLAT_DIR"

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
    # -perm +111 is BSD; GNU find wants -perm /111 (any of the three exec bits).
    # Detect once and pick the right flag.
    if find /dev/null -perm /111 >/dev/null 2>&1; then PERM_FLAG="-perm /111"
    else PERM_FLAG="-perm +111"; fi
    find "$FLAT_DIR" -type f \( -name "*.so" -o $PERM_FLAG \) | while read -r f; do
        # Skip LLVM/clang binaries — stripping can corrupt compiler resource dirs
        case "$(basename "$f")" in
            clang*|llvm*|lld*|lldb*|libLLVM*|libclang*|libLTO*|libMLIR*|libPolly*)
                continue ;;
        esac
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
echo "  adb push $OUTPUT /sdcard/berry-os/vibe/bootstrap-aarch64.tar.gz"
echo "  # Then open terminal app — it will detect and extract"
echo ""
echo "Or host on GitHub release for WiFi download."
