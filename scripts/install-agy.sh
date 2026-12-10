#!/data/data/com.vibe.os/files/usr/bin/bash
# Install Google's Antigravity CLI (`agy`) on-device (Android arm64 only).
#
# Antigravity publishes a bionic android_arm64 build, so the official installer
# (https://antigravity.google/cli/install.sh) works unmodified: it picks the
# android build from `uname -o`, checks the sha512 from the release manifest and
# copies the binary to --dir. Two Berrry specifics:
#   1. --dir $PREFIX/bin, so it sits next to claude/codex/fx on PATH.
#   2. HOME is the ext4 home while installing/updating: agy's update lock under
#      $HOME/.gemini needs flock(), which is ENOSYS on the /sdcard FUSE mount
#      (same reason as the agy() function in agents/shell/bashrc.sh).
#
# Idempotent: if agy is already installed it just runs `agy update`.
# Never touches login state; sign in yourself afterwards by running `agy`.
# Run it in the phone's terminal, or from the Mac (Dev mode, app in front):
#   node scripts/vibe-data --dev a142 run --timeout 300 -- 'bash scripts/install-agy.sh'
set -euo pipefail

PREFIX=/data/data/com.vibe.os/files/usr
EXT4_HOME=/data/data/com.vibe.os/files/home
URL=https://antigravity.google/cli/install.sh

case "$(uname -m)" in
  aarch64|arm64) ;;
  *) echo "ERROR: agy has no build for $(uname -m) (64-bit only)" >&2; exit 1 ;;
esac

export HOME="$EXT4_HOME"
mkdir -p "$HOME"

if [ -x "$PREFIX/bin/agy" ]; then
  echo "  agy already installed: $("$PREFIX/bin/agy" --version 2>&1 | head -1)"
else
  INST="${TMPDIR:-$PREFIX/tmp}/agy-install.sh"
  echo "  downloading $URL"
  curl -fsSL "$URL" -o "$INST"
  bash "$INST" --dir "$PREFIX/bin"
  rm -f "$INST"
fi

echo "  agy update"
"$PREFIX/bin/agy" update
echo
"$PREFIX/bin/agy" --version
echo "Done. Sign in by running:  agy"
