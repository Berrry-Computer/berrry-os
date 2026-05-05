#!/data/data/com.vibe.os/files/usr/bin/bash
set -e
PREFIX=/data/data/com.vibe.os/files/usr
SRC=/sdcard/berry-os/proot-install
cp "$SRC/bin/unzip" "$SRC/bin/funzip" "$SRC/bin/zipgrep" "$PREFIX/bin/"
chmod 755 "$PREFIX/bin/unzip" "$PREFIX/bin/funzip" "$PREFIX/bin/zipgrep"
echo "unzip installed:"
"$PREFIX/bin/unzip" -v 2>&1 | head -1
