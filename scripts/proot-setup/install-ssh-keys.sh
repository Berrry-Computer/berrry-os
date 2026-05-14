#!/data/data/com.vibe.os/files/usr/bin/bash
# Sync the SSH key between proot-distro Debian rootfs and the vibe userland
# home so both inside-proot and outside-proot shells can use the same key.
# Picks whichever side has a key as the source; runs from on-device Term.
set -e
PREFIX=/data/data/com.vibe.os/files/usr
PROOT_SSH="$PREFIX/var/lib/proot-distro/installed-rootfs/debian/root/.ssh"
HOME_SSH="$PREFIX/home/.ssh"

if [ -f "$PROOT_SSH/id_ed25519" ] && [ ! -f "$HOME_SSH/id_ed25519" ]; then
    SRC="$PROOT_SSH"; DST="$HOME_SSH"
elif [ -f "$HOME_SSH/id_ed25519" ] && [ ! -f "$PROOT_SSH/id_ed25519" ]; then
    SRC="$HOME_SSH"; DST="$PROOT_SSH"
elif [ -f "$PROOT_SSH/id_ed25519" ] && [ -f "$HOME_SSH/id_ed25519" ]; then
    echo "both sides already have keys — nothing to do"
    exit 0
else
    echo "no key in either $PROOT_SSH or $HOME_SSH"
    echo "generate one first with: proot-distro login debian -- sh /sdcard/berry-os/gen-key.sh"
    exit 1
fi

echo "copying $SRC -> $DST"
mkdir -p "$DST"
cp -r "$SRC/." "$DST/"
chmod 700 "$DST"
find "$DST" -type f -exec chmod 600 {} \;
[ -f "$DST/known_hosts" ] && chmod 644 "$DST/known_hosts"
[ -f "$DST/id_ed25519.pub" ] && chmod 644 "$DST/id_ed25519.pub"
[ -f "$DST/config" ] && chmod 644 "$DST/config"
ls -la "$DST"
echo "DONE"
