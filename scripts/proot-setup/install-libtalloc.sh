#!/data/data/com.vibe.os/files/usr/bin/bash
set -e
PREFIX=/data/data/com.vibe.os/files/usr
SRC=/sdcard/berry-os/proot-install
install -d "$PREFIX/lib"
cp "$SRC/lib/libtalloc.so.2.4.3" "$PREFIX/lib/"
ln -sf libtalloc.so.2.4.3 "$PREFIX/lib/libtalloc.so.2"
ln -sf libtalloc.so.2.4.3 "$PREFIX/lib/libtalloc.so"
echo "libtalloc installed"
$PREFIX/bin/proot --version | head -1
