#!/bin/sh
# claude-qjs (Claude Code 2.1.337 on the QuickJS host, engine/claude_host) on
# the Kindle PW5, next to the node 24 install: build, push, run, bench.
# docs/kindle-claude-code.md, "claude-qjs on the Kindle".
#
#   sh hosts/kindle/claude-qjs-kindle.sh build        armv7 binary + .qbc (split, strip 2, --rom) + host JS
#   sh hosts/kindle/claude-qjs-kindle.sh push         -> /opt/claude-qjs in the Alpine chroot
#   sh hosts/kindle/claude-qjs-kindle.sh push-node302 2.1.302 bundle -> /opt/claude-node-2.1.302 (bench only)
#   sh hosts/kindle/claude-qjs-kindle.sh run [args]   claude-qjs in the chroot (ssh -tt; HOME=/root)
#   sh hosts/kindle/claude-qjs-kindle.sh bench [kindle-bench.py args]
#                                                     qjs vs node337 (+ node302 if pushed), Berrry
#                                                     stopped and running; Berrry is started at the end
#   sh hosts/kindle/claude-qjs-kindle.sh qemu         armv7 smoke test in qemu-system-arm (no Kindle)
#   sh hosts/kindle/claude-qjs-kindle.sh status
#
# Install dir: /opt/claude-qjs inside the chroot, not /mnt/us/claude-qjs:
# /mnt/us is noexec FUSE (the binary cannot run there) and a .qbc mapped from
# it would page through fsp; the chroot image is ext4 (exec, clean page
# cache the kernel can drop). The node install (/opt/claude-node,
# /usr/local/bin/claude) is never touched; neither is /root/.claude.
# https:// works (Zig std TLS, cacert.pem next to the binary; through the
# Mac's hosts/kindle/usbnet-proxy.sh when HTTPS_PROXY is set). Processes are
# real (engine/claude_host/proc_posix.c, posix_spawn); the Bash tool needs bash
# or zsh in the chroot (CLAUDE_QJS_NO_SPAWN=1 brings back just-bash).
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
MAIN=$(cd "$ROOT" && git rev-parse --path-format=absolute --git-common-dir)/..
ART=$ROOT/hosts/kindle/artifacts
[ -d "$ART/claude-code" ] || ART=$MAIN/hosts/kindle/artifacts
B=$ROOT/build/claude-qjs-kindle
KH=$ROOT/hosts/kindle
USER=${KINDLE_USBNET_USER:-root}
HOST=${KINDLE_USBNET_KINDLE_IP:-192.168.15.244}
MAC_IP=${KINDLE_MAC_USBNET_IP:-192.168.15.201}
REMOTE_ROOT=${BERRRY_OS_ROOT:-/mnt/us/extensions/berrry-os}
WRAP=$REMOTE_ROOT/bin/berrry-alpine-shell
MNT=${BERRRY_ALPINE_MNT:-/var/tmp/berrry-alpine-root}
DST=/opt/claude-qjs
DST302=/opt/claude-node-2.1.302
ACTION=${1:-help}
[ $# -gt 0 ] && shift

ssh_k() {
  ssh -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$ART/kindle-usbnet-known-hosts" \
    -o ConnectTimeout=5 -o ConnectionAttempts=1 -o ServerAliveInterval=5 -o ServerAliveCountMax=3 "$@"
}

build() {
  sh "$KH/build-claude-qjs.sh"
  sh "$ROOT/tools/baremetal/claude/build-split.sh" --strip 2 --rom "$B/split"
  rm -f "$B/split/cli.cold.js"   # the fallback when cli.cold.qbc is missing: not shipped
  rm -rf "$B/host"
  sh "$ROOT/tools/baremetal/claude/stage-host.sh" "$B/host" >/dev/null
  # NAME = the path the host loads it under on the device
  "$ROOT/build/claude-qjs/claude-qjs" --compile-module "$B/host/just-bash/jb.cjs" "$DST/host/just-bash/jb.cjs" \
    "$B/host/just-bash/jb.cjs.qbc" --strip 2
  cp "$KH/claude-bench-remote.sh" "$B/"
  du -sh "$B/claude-qjs" "$B/split" "$B/host"
}

need_built() {
  for f in claude-qjs claude-measure cacert.pem split/cli.qbc split/cli.cold.qbc split/cli.bunfs.json host/js/bootstrap.js; do
    [ -e "$B/$f" ] || { echo "missing $B/$f: run '$0 build'" >&2; exit 1; }
  done
  cp "$KH/claude-bench-remote.sh" "$B/"
}

mount_alpine() { ssh_k "$USER@$HOST" "sh $WRAP mount >/dev/null && awk '\$2==\"$MNT\"{f=1}END{exit !f}' /proc/mounts"; }

push() {
  need_built
  mount_alpine || { echo "Alpine chroot did not mount" >&2; exit 1; }
  ssh_k "$USER@$HOST" "df -k $MNT | tail -1; free 2>/dev/null | head -2"
  # a new name, then rename: a .qbc mapped by a running claude-qjs is never rewritten (SIGBUS)
  ssh_k "$USER@$HOST" "rm -rf $MNT$DST.new && mkdir -p $MNT$DST.new"
  echo "pushing $(du -sh "$B/split" | cut -f1) bytecode + $(du -sh "$B/host" | cut -f1) host JS over usbnet"
  COPYFILE_DISABLE=1 tar -C "$B" -cf - claude-qjs claude-measure claude-bench-remote.sh cacert.pem host -C "$B/split" cli.qbc cli.cold.qbc cli.bunfs.json \
    | ssh_k "$USER@$HOST" "cd $MNT$DST.new && tar -xf -"
  ssh_k "$USER@$HOST" "rm -rf $MNT$DST.old; [ -d $MNT$DST ] && mv $MNT$DST $MNT$DST.old; mv $MNT$DST.new $MNT$DST && rm -rf $MNT$DST.old
    chmod 0755 $MNT$DST/claude-qjs $MNT$DST/claude-measure
    cat > $MNT/usr/local/bin/claude-qjs <<'EOF'
#!/bin/sh
# claude-qjs: Claude Code 2.1.337 on the QuickJS host (hosts/kindle/claude-qjs-kindle.sh).
# Processes are real (bash or zsh needed); 'claude' is still the node install.
# https:// verifies against \$D/cacert.pem (SSL_CERT_FILE overrides).
D=$DST
export CLAUDE_QBC_MMAP=\${CLAUDE_QBC_MMAP:-1}
exec \$D/claude-qjs --host-dir \$D/host --cli \$D/cli.qbc -- \"\$@\"
EOF
    chmod 0755 $MNT/usr/local/bin/claude-qjs
    chroot $MNT /bin/sh -c 'HOME=/tmp /usr/local/bin/claude-qjs --version'"
}

push_node302() {
  elf=$ART/claude-code/claude-2.1.302.elf
  [ -f "$elf" ] || { echo "missing $elf" >&2; exit 1; }
  st=$ROOT/build/claude-node-2.1.302
  if [ ! -d "$st/bundle" ]; then
    rm -rf "$st" && node "$ROOT/scripts/unpack-claude.js" "$elf" "$st" >/dev/null
  fi
  mount_alpine
  ssh_k "$USER@$HOST" "rm -rf $MNT$DST302 && mkdir -p $MNT$DST302"
  COPYFILE_DISABLE=1 tar -C "$st" -cf - bundle | ssh_k "$USER@$HOST" "cd $MNT$DST302 && tar -xf -"
  COPYFILE_DISABLE=1 tar -C "$ROOT/agents/claude-node" -cf - launch.cjs bun-shim.js bun-ant.js vendor | ssh_k "$USER@$HOST" "cd $MNT$DST302 && tar -xf -"
  # first run rewrites the bundle for this directory (launch.cjs stamp)
  ssh_k "$USER@$HOST" "chroot $MNT /bin/sh -c 'HOME=/tmp CLAUDE_NODE_DIR=$DST302 node -r $DST302/bun-shim.js $DST302/launch.cjs --version'"
}

status() {
  mount_alpine
  ssh_k "$USER@$HOST" "ls -la $MNT$DST $MNT$DST302 2>&1 | head -20; df -k $MNT | tail -1; grep -E 'MemTotal|MemFree|MemAvailable|SwapTotal|SwapFree' /proc/meminfo
    ps | grep -E 'berrry-js-runner|claude|node' | grep -v grep || true"
}

run() {
  mount_alpine
  # HOME=/root: the user's own login (never read or written by this script)
  ssh_k -tt "$USER@$HOST" "chroot $MNT /usr/bin/env HOME=/root TERM=\${TERM:-xterm-256color} PATH=/usr/local/bin:/usr/bin:/bin /usr/local/bin/claude-qjs $*"
}

bench() {
  mount_alpine
  python3 -I "$ROOT/tools/claude-bench/kindle-bench.py" --root "$ROOT" --host "$USER@$HOST" --mnt "$MNT" \
    --mac-ip "$MAC_IP" --known-hosts "$ART/kindle-usbnet-known-hosts" "$@"
}

# armv7 smoke test without a Kindle: Alpine's armv7 netboot kernel + its
# initramfs with this build appended, in qemu-system-arm -M virt (-cpu max:
# ARMv8 AArch32 like the PW5's Cortex-A53, which -mcpu=cortex_a53 code needs;
# cortex-a15 dies on SIGILL), -m 512, TCG; the mock on the Mac at 10.0.2.2 (slirp). Non-interactive runs only:
# --version, -p ping, -p Bash turn, mcp list (cold .qbc). The files sit in
# the initramfs (RAM), so a mapped .qbc counts as shmem there, not RssFile.
qemu() {
  need_built
  Q=$ROOT/build/kindle-qemu
  mkdir -p "$Q/dl"
  for f in vmlinuz-lts initramfs-lts; do
    [ -s "$Q/dl/$f" ] || curl -sfL -o "$Q/dl/$f" "https://dl-cdn.alpinelinux.org/alpine/v3.24/releases/armv7/netboot/$f"
  done
  rm -rf "$Q/ov" && mkdir -p "$Q/ov$DST" "$Q/ov/tmp"
  cp -R "$B/claude-qjs" "$B/claude-measure" "$B/claude-bench-remote.sh" "$B/host" "$B/split/cli.qbc" "$B/split/cli.cold.qbc" "$B/split/cli.bunfs.json" "$Q/ov$DST/"
  RUNS=${QEMU_RUNS:-3}
  cat > "$Q/ov/init" <<EOF
#!/bin/sh
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
/bin/busybox --install -s
mount -t proc proc /proc; mount -t sysfs sys /sys; mount -t devtmpfs dev /dev 2>/dev/null
mkdir -p /dev/pts && mount -t devpts devpts /dev/pts
for m in virtio virtio_ring virtio_mmio virtio_pci failover net_failover virtio_net; do modprobe \$m 2>/dev/null; done
ip link set lo up; ip link set eth0 up; ip addr add 10.0.2.15/24 dev eth0; ip route add default via 10.0.2.2
echo "== uname \$(uname -a)"; grep -E 'MemTotal|MemAvailable' /proc/meminfo
export CKB_DIR=/tmp/ckb CKB_BASE_URL=http://10.0.2.2:\${PORT:-18794}
R=$DST/claude-bench-remote.sh
i=0; while [ \$i -lt $RUNS ]; do
  sh \$R version qjs version-\$i
  sh \$R p qjs ping-\$i BENCHPING
  sh \$R p qjs bash-\$i BENCHBASH
  i=\$((i+1))
done
sh \$R mcp qjs mcp-0
echo "== qemu done"
poweroff -f
EOF
  chmod 0755 "$Q/ov/init"
  (cd "$Q/ov" && find . | cpio -o -H newc 2>/dev/null | gzip -1) > "$Q/ov.cpio.gz"
  cat "$Q/dl/initramfs-lts" "$Q/ov.cpio.gz" > "$Q/initrd.gz"
  rm -rf "$Q/ov" "$Q/ov.cpio.gz"
  PORT=18794 EVENTS="$Q/events.jsonl" BIND=127.0.0.1 node "$ROOT/tools/claude-bench/mock-api.mjs" 2>"$Q/mock.log" &
  mock=$!
  trap 'kill $mock 2>/dev/null' EXIT INT TERM
  echo "qemu-system-arm -M virt -cpu max -smp 2 -m ${QEMU_MEM:-512} (log $Q/qemu.log)"
  qemu-system-arm -M virt -cpu max -smp 2 -m "${QEMU_MEM:-512}" -nographic -no-reboot \
    -kernel "$Q/dl/vmlinuz-lts" -initrd "$Q/initrd.gz" -append "console=ttyAMA0 rdinit=/init quiet" \
    -netdev user,id=n0 -device virtio-net-device,netdev=n0 < /dev/null > "$Q/qemu.log" 2>&1 || true
  kill $mock 2>/dev/null || true
  rm -f "$Q/initrd.gz"
  python3 -I "$ROOT/tools/claude-bench/kindle-bench.py" --summarize-qemu "$Q/qemu.log"
}

case $ACTION in
  build) build ;;
  push) push ;;
  push-node302) push_node302 ;;
  run) run "$@" ;;
  bench) bench "$@" ;;
  qemu) qemu ;;
  status) status ;;
  *) sed -n '2,22p' "$0"; [ "$ACTION" = help ] || exit 2 ;;
esac
