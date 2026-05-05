#!/data/data/com.vibe.os/files/usr/bin/bash
set -e
PREFIX=/data/data/com.vibe.os/files/usr
SRC=/sdcard/berry-os/proot-install

# proot binary + loaders
install -d -m 700 "$PREFIX/bin" "$PREFIX/libexec/proot"
cp "$SRC/bin/proot" "$PREFIX/bin/proot"
cp "$SRC/bin/termux-chroot" "$PREFIX/bin/termux-chroot"
cp "$SRC/libexec/proot/loader" "$PREFIX/libexec/proot/loader"
cp "$SRC/libexec/proot/loader32" "$PREFIX/libexec/proot/loader32"
chmod 755 "$PREFIX/bin/proot" "$PREFIX/bin/termux-chroot"
chmod 755 "$PREFIX/libexec/proot/loader" "$PREFIX/libexec/proot/loader32"

# proot-distro
cd "$SRC/proot-distro/proot-distro-4.38.0"
export TERMUX_APP_PACKAGE=com.vibe.os
export TERMUX_PREFIX="$PREFIX"
export TERMUX_ANDROID_HOME="$PREFIX/home"
bash ./install.sh

echo "DONE: proot $($PREFIX/bin/proot --version 2>&1 | head -1)"
echo "proot-distro: $($PREFIX/bin/proot-distro --version 2>&1 | head -1)"
