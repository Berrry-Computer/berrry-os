#!/data/data/com.vibe.os/files/usr/bin/bash
# Install the Linux/arm64 Bun-compiled claude binary at $PREFIX/opt/claude so
# the bashrc claude() function can run it under our bundled glibc 2.36 ld.so.
#
# Prereqs:
#   - bun-runtime-vibe.tar.xz installed (provides ld.so + bun-shim)
#   - /sdcard/berry-os/vibe/claude-elf staged (adb push or wget from the URL
#     pattern below)
#
# Run inside the terminal app's bash shell:
#   bash /sdcard/berry-os/vibe/setup-claude-elf.sh
#
# Or to fetch + install in one go:
#   VERSION=$(curl -fsSL https://downloads.claude.ai/claude-code-releases/latest)
#   curl -fsSL "https://downloads.claude.ai/claude-code-releases/$VERSION/linux-arm64/claude" \
#     -o /sdcard/berry-os/vibe/claude-elf
#   bash /sdcard/berry-os/vibe/setup-claude-elf.sh

set -e
PREFIX=/data/data/com.vibe.os/files/usr
SRC=${1:-/sdcard/berry-os/vibe/claude-elf}
DST=$PREFIX/opt/claude

if [ ! -f "$SRC" ]; then
  echo "ERROR: source binary not found at $SRC"
  echo "Download with:"
  echo "  VERSION=\$(curl -fsSL https://downloads.claude.ai/claude-code-releases/latest)"
  echo "  curl -fsSL \"https://downloads.claude.ai/claude-code-releases/\$VERSION/linux-arm64/claude\" -o $SRC"
  exit 1
fi

mkdir -p "$PREFIX/opt"
echo "=== Copying $SRC -> $DST ==="
cp "$SRC" "$DST"
chmod +x "$DST"
SIZE=$(wc -c < "$DST")
echo "=== Copied $SIZE bytes ==="

LD_SO=$PREFIX/glibc/lib/ld-linux-aarch64.so.1
GLIBC_LIB=$PREFIX/glibc/lib
SHIM=$PREFIX/lib/bun-shim.so

if [ ! -x "$LD_SO" ]; then
  echo "ERROR: $LD_SO missing — install bun-runtime first (use 'Install bun' in terminal app)"
  exit 1
fi

echo "=== Smoke test: claude --version ==="
LD_PRELOAD=$SHIM "$LD_SO" --library-path "$GLIBC_LIB" "$DST" --version
echo "=== OK ==="
