#!/bin/bash
# Run from on-device Term shell. Patches the Debian rootfs's /root/.bashrc so the
# next `proot-distro login debian` auto-runs the apt+npm install once and then
# leaves an interactive shell. Idempotent.
PREFIX=/data/data/com.vibe.os/files/usr
ROOTFS=$PREFIX/var/lib/proot-distro/installed-rootfs/debian
cat > "$ROOTFS/root/auto-setup.sh" << 'SETUP'
#!/bin/bash
set -e
export DEBIAN_FRONTEND=noninteractive
if [ -f /root/.setup-done ]; then exit 0; fi
echo "=== AUTO SETUP RUNNING ==="
apt-get update
apt-get install -y nodejs npm curl ca-certificates
node --version
npm install -g @anthropic-ai/claude-code
claude --version || true
touch /root/.setup-done
echo "=== claude installed ==="
SETUP
chmod 755 "$ROOTFS/root/auto-setup.sh"
if ! grep -q auto-setup "$ROOTFS/root/.bashrc" 2>/dev/null; then
  cat >> "$ROOTFS/root/.bashrc" << 'BRC'

# auto-run installer once
[ -f /root/auto-setup.sh ] && [ ! -f /root/.setup-done ] && bash /root/auto-setup.sh

# drop into the project repo so `claude` picks up CLAUDE.md
if [ -d /sdcard/berry-os ] && [ "$PWD" = "/root" ]; then
    cd /sdcard/berry-os
fi
BRC
fi
echo "Bashrc patched. Now run: proot-distro login debian"
