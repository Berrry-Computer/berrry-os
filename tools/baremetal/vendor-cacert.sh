#!/bin/sh
# Check (default) or refresh the Mozilla root CA bundle the bare-x86 kernel
# embeds for HTTPS (engine/hosts/baremetal/vendor/cacert/cacert.pem, loaded
# by src/tls.zig).
#
#   tools/baremetal/vendor-cacert.sh           sha256 of the vendored file
#                                              against the pin below
#   tools/baremetal/vendor-cacert.sh --update  fetch the dated bundle from
#                                              curl.se, check it against the
#                                              pin, copy it in
#
# The bundle is curl's extraction of Mozilla's certdata.txt (MPL-2.0 data,
# https://curl.se/docs/caextract.html). To move to a newer one, set DATE and
# SHA to the new dated file (curl.se publishes cacert-DATE.pem.sha256 next
# to it), run --update, rebuild, and update the NOTICE.md row.
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
DATE=2026-11-05
SHA=427c064216761a1e72a8b30f0d954d08cb6e4435a82091fb865afd20c8497285
URL="https://curl.se/ca/cacert-$DATE.pem"
DEST="$ROOT/engine/hosts/baremetal/vendor/cacert/cacert.pem"
sha() { if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}'; else sha256sum "$1" | awk '{print $1}'; fi; }
if [ "${1:-}" = "--update" ]; then
  WORK="$ROOT/build/baremetal/dl"
  mkdir -p "$WORK"
  curl -fsSL "$URL" -o "$WORK/cacert-$DATE.pem"
  got=$(sha "$WORK/cacert-$DATE.pem")
  [ "$got" = "$SHA" ] || { echo "cacert-$DATE.pem: sha256 $got, want $SHA" >&2; exit 1; }
  mkdir -p "$(dirname "$DEST")"
  cp "$WORK/cacert-$DATE.pem" "$DEST"
fi
got=$(sha "$DEST")
[ "$got" = "$SHA" ] || { echo "$DEST: sha256 $got, want $SHA (cacert-$DATE.pem)" >&2; exit 1; }
echo "cacert $DATE: $(grep -c 'BEGIN CERTIFICATE' "$DEST") roots, sha256 matches"
