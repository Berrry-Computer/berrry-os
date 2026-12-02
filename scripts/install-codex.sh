#!/data/data/com.vibe.os/files/usr/bin/bash
# Install the OpenAI Codex CLI on-device (Minimal Phone / bionic Android).
#
# Codex ships only a static aarch64-musl binary inside its npm platform
# package. It runs on Android but needs three fixups, all handled by the
# `codex` wrapper (agents/codex/codex) this script installs:
#   1. CODEX_HOME on ext4 (flock() is ENOSYS on the /sdcard FUSE mount).
#   2. a bionic-node loopback CONNECT proxy (musl has no DNS + no fwmark).
#   3. SSL_CERT_FILE pointed at the bootstrap CA bundle.
#
# Idempotent: re-run to upgrade. Pass a version as $1 (default: latest).
set -euo pipefail

PREFIX=/data/data/com.vibe.os/files/usr
REPO=/sdcard/berry-os
OPT="$PREFIX/opt/codex"
TRIPLE=aarch64-unknown-linux-musl

VER="${1:-}"
if [ -z "$VER" ]; then
  VER=$(npm view @openai/codex version)
fi
echo "Installing @openai/codex@$VER ($TRIPLE) ..."

TGZ="$TMPDIR/codex-$VER-arm64.tgz"
URL="https://registry.npmjs.org/@openai/codex/-/codex-$VER-linux-arm64.tgz"
echo "  downloading $URL"
curl -fsSL "$URL" -o "$TGZ"

WORK="$TMPDIR/codex-$VER-unpack"
rm -rf "$WORK"; mkdir -p "$WORK"
tar xzf "$TGZ" -C "$WORK"
SRC="$WORK/package/vendor/$TRIPLE"
[ -x "$SRC/bin/codex" ] || { echo "ERROR: binary not found in tarball" >&2; exit 1; }

echo "  installing vendor tree -> $OPT"
rm -rf "$OPT"; mkdir -p "$PREFIX/opt"
mv "$SRC" "$OPT"
chmod +x "$OPT/bin/codex" "$OPT/codex-path/rg" "$OPT/codex-resources/bwrap" 2>/dev/null || true

# The npm vendor tree includes a GNU/Linux aarch64 `rg` with interpreter
# /lib/ld-linux-aarch64.so.1. Android cannot exec it, and Codex prepends
# codex-path ahead of $PREFIX/bin for child shell commands. Keep the original
# for inspection, but make the PATH alias dispatch to the Android build.
if [ -x "$PREFIX/bin/rg" ] && [ -e "$OPT/codex-path/rg" ]; then
  if [ ! -e "$OPT/codex-path/rg.linux" ]; then
    mv "$OPT/codex-path/rg" "$OPT/codex-path/rg.linux"
  else
    rm -f "$OPT/codex-path/rg"
  fi
  cat >"$OPT/codex-path/rg" <<EOF
#!/data/data/com.vibe.os/files/usr/bin/bash
exec /data/data/com.vibe.os/files/usr/bin/rg "\$@"
EOF
  chmod +x "$OPT/codex-path/rg"
fi

echo "  installing wrapper + proxy"
install -m 0755 "$REPO/agents/codex/codex" "$PREFIX/bin/codex"
cp "$REPO/agents/codex/codex-proxy.js" "$OPT/codex-proxy.js"   # fallback copy

rm -rf "$WORK" "$TGZ"
echo
"$PREFIX/bin/codex" --version 2>/dev/null | grep -v WARNING || true
echo "Done. Authenticate with:  codex login --device-auth"
echo "  (or:  printenv OPENAI_API_KEY | codex login --with-api-key )"
