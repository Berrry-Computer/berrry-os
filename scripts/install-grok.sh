#!/data/data/com.vibe.os/files/usr/bin/bash
# Run inside Berrry Terminal. Installs Grok Build for Linux arm64.
#   install-grok.sh                          the tested, pinned release
#   install-grok.sh --unverified [VERSION]   another release (default: xAI's
#                                            current stable), not hash-checked
# xAI publishes no checksums for these binaries (its own install.sh checks
# none), so only versions with a sha256 pinned below are verified. The
# download is never executed before it matches.
set -euo pipefail
PREFIX=/data/data/com.vibe.os/files/usr
repo=$(cd "$(dirname "$0")/.." && pwd)
opt="$PREFIX/opt/grok"
base=https://x.ai/cli

# Tested release. To move the pin: download it, check it on a device, then
# update both lines with the new version and `sha256sum` of the file.
PINNED_VERSION=1.0.116
PINNED_SHA256=a6ca2d0d93579b4f035037e791e0c2079929a4c905ce61a6fe037ce82636f07c

unverified=0
if [[ ${1:-} == --unverified ]]; then unverified=1; shift; fi
case "$(uname -m)" in
  arm64|aarch64) ;;
  *) echo 'Grok requires Android arm64' >&2; exit 1 ;;
esac
[[ -x "$PREFIX/bin/node" ]] || { echo 'Berrry Android Node runtime required' >&2; exit 1; }
command -v sha256sum >/dev/null || { echo 'sha256sum required' >&2; exit 1; }

if (( unverified )); then
  version=${1:-$(curl -fsSL "$base/stable")}
else
  version=${1:-$PINNED_VERSION}
  if [[ $version != "$PINNED_VERSION" ]]; then
    echo "Grok $version has no pinned checksum (pinned: $PINNED_VERSION)." >&2
    echo "Run with --unverified $version to install it without verification." >&2
    exit 1
  fi
fi
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo 'Invalid Grok version' >&2; exit 1; }

mkdir -p "$opt"
tmp=$(mktemp "$opt/grok.XXXXXX")
trap 'rm -f "$tmp"' EXIT
echo "Downloading Grok Build $version for Linux arm64"
curl -fSL "$base/grok-$version-linux-aarch64" -o "$tmp"
got=$(sha256sum "$tmp" | cut -d' ' -f1)
if (( unverified )); then
  echo "WARNING: not verified. sha256 $got" >&2
elif [[ $got != "$PINNED_SHA256" ]]; then
  echo "Checksum mismatch for Grok $version: got $got, want $PINNED_SHA256" >&2
  exit 1
fi
chmod 755 "$tmp"
GROK_HOME=/data/data/com.vibe.os/files/home/.grok "$tmp" --version
install -m 644 "$repo/agents/codex/codex-proxy.js" "$opt/codex-proxy.js"
mv -f "$tmp" "$opt/grok"
install -m 755 "$repo/agents/grok/grok" "$PREFIX/bin/grok"
echo 'Choose Settings > Sign in to Grok, then tap Open and approve the matching code. Select Grok in Settings > Agent.'
