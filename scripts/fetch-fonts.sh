#!/bin/bash
# fetch-fonts.sh — download the fonts Berrry OS renders with into vibe/fonts/.
#
# vibe/fonts/ is gitignored (binaries deploy out-of-band), so this script is the
# tracked source-of-truth for WHERE each font came from and how to reproduce the
# deployed set. Run it on a fresh device/checkout to populate vibe/fonts/.
#
# Fonts are loaded by app/jni/font.c (and engine/raster.c on Kindle/iOS):
#   - Inter-Regular.ttf  primary UI/text font (tracked in testbed/fonts/)
#   - Inter-Bold.ttf     ctx.setFont(size, 'bold')
#   - default.ttf        fallback UI font when Inter is absent
#   - Hack-*.ttf         monospace (terminal / mono contexts)
#   - NotoSansSymbols    symbol fallback (arrows, stars, math, dingbats, …)
#   - NotoEmoji.ttf      monochrome (glyf-outline) emoji fallback — U+1F300+
#
# Emoji note: we deliberately use the MONOCHROME Noto Emoji (glyf outlines), not
# the system NotoColorEmoji.ttf. stb_truetype can't read CBDT color bitmaps, and
# the framebuffer text path is single-color — a black outline mask is what e-ink
# wants. See app/jni/font.c fallback chain.
#
# Usage: bash scripts/fetch-fonts.sh
#
# License: all fonts below are OFL 1.1 / MIT — redistributable. Sources:

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
FONTS_DIR="$(dirname "$SCRIPT_DIR")/vibe/fonts"
mkdir -p "$FONTS_DIR"

# name<TAB>url  — verified byte-exact against the deployed copies unless noted.
fetch() {
    local name="$1" url="$2"
    local out="$FONTS_DIR/$name"
    echo "-> $name"
    curl -fsSL -o "$out" "$url"
    # sanity: reject anything that isn't an sfnt (00 01 00 00 / 'true' / 'OTTO')
    local magic; magic=$(od -An -tx1 -N4 "$out" | tr -d ' ')
    case "$magic" in
        00010000|74727565|4f54544f) ;;
        *) echo "   ERROR: $name is not a valid font (magic=$magic)"; rm -f "$out"; exit 1 ;;
    esac
}

# Noto Emoji — monochrome, glyf outlines. Google Fonts (OFL 1.1).
# Verified byte-exact with the deployed NotoEmoji.ttf.
fetch NotoEmoji.ttf \
  "https://github.com/google/fonts/raw/main/ofl/notoemoji/NotoEmoji%5Bwght%5D.ttf"

# Hack — monospace. source-foundry/Hack (MIT + Bitstream Vera).
# Verified byte-exact with the deployed Hack-*.ttf.
fetch Hack-Regular.ttf \
  "https://github.com/source-foundry/Hack/raw/master/build/ttf/Hack-Regular.ttf"
fetch Hack-Bold.ttf \
  "https://github.com/source-foundry/Hack/raw/master/build/ttf/Hack-Bold.ttf"

# Noto Sans Symbols — symbol fallback. Google Fonts (OFL 1.1).
# NOTE: the deployed NotoSansSymbols.ttf (708968 B) predates the current variable
# font (372684 B) at this URL — glyph coverage is a superset, so we keep the
# deployed copy if present rather than overwriting it.
if [ ! -f "$FONTS_DIR/NotoSansSymbols.ttf" ]; then
  fetch NotoSansSymbols.ttf \
    "https://github.com/google/fonts/raw/main/ofl/notosanssymbols/NotoSansSymbols%5Bwght%5D.ttf"
else
  echo "-> NotoSansSymbols.ttf (keeping deployed copy; see note above)"
fi

# Symbols 2 carries the marks Symbols 1 lacks (check, star, dingbats). The
# Kindle runner's fallback chain needs it; without it those drew as '?'.
# Deliberately outside the guard above -- it is a different font, and gating it
# on Symbols 1 being absent would skip it on every machine that already has one.
fetch NotoSansSymbols2-Regular.ttf \
  "https://github.com/google/fonts/raw/main/ofl/notosanssymbols2/NotoSansSymbols2-Regular.ttf"

# default.ttf — primary UI font. This is Droid Sans Mono v1.00 build 113
# (Apache-2.0), identified from its name table; it is byte-identical to the
# tracked testbed/fonts/DroidSansMono.ttf, which is why we copy from there
# rather than fetch. Upstream: https://github.com/google/fonts
if [ ! -f "$FONTS_DIR/default.ttf" ]; then
  SRC="$(dirname "$SCRIPT_DIR")/testbed/fonts/DroidSansMono.ttf"
  if [ -f "$SRC" ]; then
    echo "-> default.ttf (copying tracked DroidSansMono.ttf)"
    cp "$SRC" "$FONTS_DIR/default.ttf"
  else
    echo "   ERROR: $SRC missing; cannot provision default.ttf"; exit 1
  fi
fi

# Inter 4.0 — the UI face, regular + bold (SIL OFL 1.1). Tracked in
# testbed/fonts/ (unchanged static TTFs from extras/ttf/ in
# https://github.com/rsms/inter/releases/download/v4.0/Inter-4.0.zip), so copy
# rather than fetch. Always refreshed: the tracked copy is the source of truth.
for f in Inter-Regular.ttf Inter-Bold.ttf; do
  SRC="$(dirname "$SCRIPT_DIR")/testbed/fonts/$f"
  if [ -f "$SRC" ]; then
    echo "-> $f (copying tracked testbed/fonts/$f)"
    cp "$SRC" "$FONTS_DIR/$f"
  else
    echo "   ERROR: $SRC missing; cannot provision $f"; exit 1
  fi
done

echo "Done. Fonts in $FONTS_DIR"

# Noto Sans CJK SC 2.004 — unchanged CFF outlines, SIL OFL 1.1.
# Pinned upstream revision; iOS staging validates SHA-256.
fetch NotoSansCJKsc-Regular.otf \
  "https://raw.githubusercontent.com/notofonts/noto-cjk/f8d157532fbfaeda587e826d4cd5b21a49186f7c/Sans/OTF/SimplifiedChinese/NotoSansCJKsc-Regular.otf"
