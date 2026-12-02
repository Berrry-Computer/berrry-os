#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/hosts/kindle/artifacts"
OUT="$ARTIFACT_DIR/kindle-alpine-prereqs.txt"

mkdir -p "$ARTIFACT_DIR"
"$ROOT/hosts/kindle/configure-usbnet-macos.sh" >/dev/null

"$ROOT/hosts/kindle/ssh-kindle-usbnet.sh" '
printf "== system ==\n"
printf "arch="; uname -m
printf "kernel="; uname -r
printf "\n== cpu ==\n"
sed -n "1,80p" /proc/cpuinfo
printf "\n== memory ==\n"
sed -n "1,12p" /proc/meminfo
printf "\n== filesystems ==\n"
cat /proc/filesystems
printf "\n== tools ==\n"
for x in losetup mount mkfs.ext4 mke2fs dd tar gzip wget curl chroot busybox; do
  printf "%s=" "$x"
  command -v "$x" || true
done
printf "\n== loop ==\n"
losetup -f 2>/dev/null || true
printf "\n== mounts ==\n"
mount | sed -n "1,30p"
printf "\n== space ==\n"
df -h /mnt/us /var/tmp /tmp 2>/dev/null || true
' | tee "$OUT"

echo "Wrote $OUT"
