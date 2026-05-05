#!/data/data/com.vibe.os/files/usr/bin/bash
# Copy the vibe userland's ~/.ssh into the Debian rootfs so git/ssh inside
# proot-distro can use the same keys. Run from on-device Term shell.
set -e
PREFIX=/data/data/com.vibe.os/files/usr
SRC="$PREFIX/home/.ssh"
ROOTFS="$PREFIX/var/lib/proot-distro/installed-rootfs/debian"
DST="$ROOTFS/root/.ssh"

if [ ! -d "$SRC" ]; then
    echo "no $SRC — nothing to copy"
    exit 1
fi
if [ ! -d "$ROOTFS" ]; then
    echo "no debian rootfs at $ROOTFS"
    exit 1
fi

mkdir -p "$DST"
cp -r "$SRC/." "$DST/"
chmod 700 "$DST"
find "$DST" -type f -exec chmod 600 {} \;
[ -f "$DST/known_hosts" ] && chmod 644 "$DST/known_hosts"
[ -f "$DST/config" ] && chmod 644 "$DST/config"
ls -la "$DST"
echo "DONE"
