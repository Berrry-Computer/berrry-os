#!/bin/sh
# Check (default) or refresh the vendored lwIP in
# engine/hosts/baremetal/vendor/lwip against the upstream release.
#
#   tools/baremetal/vendor-lwip.sh           fetch lwip-2.2.1.zip, verify its
#                                            sha256, diff every vendored file
#   tools/baremetal/vendor-lwip.sh --update  copy the same file set over from
#                                            the release (after a version bump)
#
# The release is signed by Simon Goldschmidt (RSA key
# 746BEB8E56372EB695EA02E71D6B61C1B84299F5); the sha256 below is of the
# zip whose detached signature (lwip-2.2.1.zip.sig) verified against that
# key on 2026-11-30. Only the files our build uses are vendored: the core,
# IPv4 (DHCP, ARP, ICMP, fragments), the Ethernet netif and the headers
# those include. Nothing in the tree is modified.
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
VER=2.2.1
SHA=7b622662dba2383d71f874f2e494b54ae948531559c17acbe75797966d646878
URL="https://download.savannah.nongnu.org/releases/lwip/lwip-$VER.zip"
DEST="$ROOT/engine/hosts/baremetal/vendor/lwip"
WORK="$ROOT/build/baremetal/dl"
mkdir -p "$WORK"
ZIP="$WORK/lwip-$VER.zip"
[ -f "$ZIP" ] || curl -fsSL "$URL" -o "$ZIP"
if command -v shasum >/dev/null 2>&1; then got=$(shasum -a 256 "$ZIP" | awk '{print $1}'); else got=$(sha256sum "$ZIP" | awk '{print $1}'); fi
[ "$got" = "$SHA" ] || { echo "lwip-$VER.zip: sha256 $got, want $SHA" >&2; exit 1; }
SRC="$WORK/lwip-$VER"
rm -rf "${SRC:?}"
unzip -q "$ZIP" -d "$WORK"
cd "$DEST"
bad=0
for f in $(find . -type f ! -name README.berrry | sed 's|^\./||' | sort); do
  if [ "${1:-}" = "--update" ]; then
    cp "$SRC/$f" "$f"
  elif ! cmp -s "$SRC/$f" "$f"; then
    echo "differs from upstream: $f"; bad=1
  fi
done
[ "$bad" = 0 ] && echo "lwip $VER: $(find . -type f ! -name README.berrry | wc -l | tr -d ' ') files match the release"
exit $bad
