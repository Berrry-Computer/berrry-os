#!/usr/bin/env bash
# Conformance test for engine/bidi.c (UAX #9) on the host (macOS or Linux):
# runs Unicode's BidiTest.txt and BidiCharacterTest.txt, for the Unicode
# version engine/bidi_tables.h was generated from, through
# engine/tests/bidi_test.c, and checks that tools/gen-bidi-tables.py still
# produces the checked-in header from the same data.
#
#   bash scripts/test-bidi.sh            # fetches the UCD files once
#   UCD_DIR=/path/to/ucd bash scripts/test-bidi.sh
#
# The data files are cached outside the repo (default $TMPDIR/berrry-ucd-<v>).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VER="$(sed -n 's/^#define BIDI_UNICODE_VERSION "\(.*\)"/\1/p' "$ROOT/engine/bidi_tables.h")"
UCD_DIR="${UCD_DIR:-${TMPDIR:-/tmp}/berrry-ucd-$VER}"
mkdir -p "$UCD_DIR"
for f in extracted/DerivedBidiClass.txt BidiBrackets.txt UnicodeData.txt BidiTest.txt BidiCharacterTest.txt; do
    [ -s "$UCD_DIR/${f##*/}" ] && continue
    curl -sfL --retry 3 -o "$UCD_DIR/${f##*/}.part" "https://www.unicode.org/Public/$VER/ucd/$f"
    mv "$UCD_DIR/${f##*/}.part" "$UCD_DIR/${f##*/}"
done

OUT="${TMPDIR:-/tmp}/bidi_test"
python3 -I "$ROOT/tools/gen-bidi-tables.py" "$UCD_DIR" > "$OUT.tables.h"
cmp -s "$OUT.tables.h" "$ROOT/engine/bidi_tables.h" ||
    { echo "engine/bidi_tables.h is stale: regenerate it with tools/gen-bidi-tables.py" >&2; exit 1; }

${CC:-cc} -std=c11 -O2 -Wall -Wextra -Werror -I "$ROOT/engine" -o "$OUT" \
    "$ROOT/engine/tests/bidi_test.c" "$ROOT/engine/bidi.c"
"$OUT" "$UCD_DIR/BidiTest.txt" "$UCD_DIR/BidiCharacterTest.txt"
