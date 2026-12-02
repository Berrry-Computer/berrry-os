#!/data/data/com.vibe.os/files/usr/bin/bash
# Install Vercel Fx on-device (Minimal Phone / bionic Android).
#
# Fx publishes no Android build, and its upstream linux binary cannot reach the
# network here (no resolv.conf, no fwmark, no proxy support). Build it on a dev
# machine and push it, then run this on the phone:
#
#   hosts/kindle/build-fx-armv7.sh build-android          # dev machine
#   adb push hosts/kindle/artifacts/fx-android-arm64/fx \
#     /sdcard/berry-os/agents/fx/fx-aarch64                 # dev machine
#   bash scripts/install-fx.sh                            # on the phone
#
# Idempotent: re-run after pushing a new binary. Optional $1 = binary path.
set -euo pipefail

PREFIX=/data/data/com.vibe.os/files/usr
REPO=/sdcard/berry-os
OPT="$PREFIX/opt/fx"
SRC="${1:-$REPO/agents/fx/fx-aarch64}"

[ -s "$SRC" ] || { echo "ERROR: no Fx binary at $SRC (see header of $0)" >&2; exit 1; }

echo "  installing $SRC -> $OPT/bin/fx"
mkdir -p "$OPT/bin"
cp "$SRC" "$OPT/bin/fx.tmp"
chmod 0755 "$OPT/bin/fx.tmp"
mv "$OPT/bin/fx.tmp" "$OPT/bin/fx"

echo "  installing wrapper + proxy"
install -m 0755 "$REPO/agents/fx/fx" "$PREFIX/bin/fx"
cp "$REPO/agents/codex/codex-proxy.js" "$OPT/codex-proxy.js"   # fallback copy

echo
"$PREFIX/bin/fx" --version || true
echo "Done. Authenticate with:  fx login"
