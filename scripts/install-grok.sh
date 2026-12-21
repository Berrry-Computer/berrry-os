#!/data/data/com.vibe.os/files/usr/bin/bash
# Run inside Berrry Terminal. Optional argument pins a Grok Build release.
set -euo pipefail
PREFIX=/data/data/com.vibe.os/files/usr
repo=$(cd "$(dirname "$0")/.." && pwd)
opt="$PREFIX/opt/grok"
case "$(uname -m)" in
  arm64|aarch64) ;;
  *) echo 'Grok requires Android arm64' >&2; exit 1 ;;
esac
[[ -x "$PREFIX/bin/node" ]] || { echo 'Berrry Android Node runtime required' >&2; exit 1; }
base=https://x.ai/cli
version=${1:-$(curl -fsSL "$base/stable")}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo 'Invalid Grok version' >&2; exit 1; }
mkdir -p "$opt"
tmp=$(mktemp "$opt/grok.XXXXXX")
trap 'rm -f "$tmp"' EXIT
echo "Downloading Grok Build $version for Linux arm64"
curl -fSL "$base/grok-$version-linux-aarch64" -o "$tmp"
chmod 755 "$tmp"
GROK_HOME=/data/data/com.vibe.os/files/home/.grok "$tmp" --version
install -m 644 "$repo/agents/codex/codex-proxy.js" "$opt/codex-proxy.js"
install -m 644 "$repo/agents/grok/usage.py" "$opt/usage.py"
mv -f "$tmp" "$opt/grok"
install -m 755 "$repo/agents/grok/grok" "$PREFIX/bin/grok"
echo 'Choose Settings > Sign in to Grok, then tap Open and approve the matching code. Select Grok in Settings > Agent.'
