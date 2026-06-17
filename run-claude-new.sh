#!/data/data/com.vibe.os/files/usr/bin/bash
# Launches the staged Claude Code 2.1.165 via glibc loader + bun-shim.
# Does NOT touch the installed claude (still 2.1.128 / claude-node bun-shim path).
PREFIX=/data/data/com.vibe.os/files/usr
BIN=$PREFIX/tmp/claude-new/claude
exec "$PREFIX/glibc/lib/ld-linux-aarch64.so.1" \
  --library-path "$PREFIX/glibc/lib" \
  --preload "$PREFIX/lib/bun-shim.so" \
  "$BIN" "$@"
