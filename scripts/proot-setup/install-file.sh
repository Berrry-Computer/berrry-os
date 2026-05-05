#!/data/data/com.vibe.os/files/usr/bin/bash
set -e
PREFIX=/data/data/com.vibe.os/files/usr
SRC=/sdcard/berry-os/proot-install
install -d "$PREFIX/bin" "$PREFIX/lib" "$PREFIX/share/misc"
cp "$SRC/bin/file" "$PREFIX/bin/file"
chmod 755 "$PREFIX/bin/file"
cp "$SRC/lib/libmagic.so" "$PREFIX/lib/"
ln -sf libmagic.so "$PREFIX/lib/libmagic.so.1"
cp "$SRC/share/misc/magic.mgc" "$PREFIX/share/misc/"
echo "file installed:"
"$PREFIX/bin/file" --version 2>&1 | head -2
