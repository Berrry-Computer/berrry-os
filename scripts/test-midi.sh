#!/usr/bin/env bash
# env.midi (engine/midi.c, TinySoundFont) on the host (macOS or Linux):
# builds engine/tests/midi_test.c against midi.c and QuickJS and runs
# engine/tests/midi_test.js -- load, notes + drums render (RMS, no NaN),
# accumulate semantics, reset/gain/sysex, parseFile times across a tempo
# change and RIFF RMID -- plus the default level and a 16-voice timing.
#
#   bash scripts/test-midi.sh                  # fetches TimGM6mb.sf2 once
#   MIDI_SF2=/path/to/gm.sf2 bash scripts/test-midi.sh
#
# The soundfont is a test input only (build/midi-test/, git-ignored); the
# one berrry-wine ships is chosen and fetched by the wine scripts.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
QJS_VERSION="2026-06-04"
QJS="$ROOT/hosts/kindle/artifacts/quickjs-$QJS_VERSION"
[ -d "$QJS" ] || sh "$ROOT/hosts/kindle/build-berrry-js-runner.sh" host >/dev/null
DIR="$ROOT/build/midi-test"
mkdir -p "$DIR"
SF2="${MIDI_SF2:-$DIR/TimGM6mb.sf2}"
if [ ! -s "$SF2" ]; then
    curl -sfL --retry 3 -o "$SF2.part" \
        https://github.com/craffel/pretty-midi/raw/main/pretty_midi/TimGM6mb.sf2
    mv "$SF2.part" "$SF2"
fi

BIN="$DIR/midi_test"
OBJ="$DIR/obj-qjs"
mkdir -p "$OBJ"
for f in quickjs libregexp libunicode cutils dtoa; do
    [ -f "$OBJ/$f.o" ] || ${CC:-cc} -O2 -w -fwrapv -D_GNU_SOURCE -DCONFIG_VERSION="\"$QJS_VERSION\"" \
        -I"$QJS" -c "$QJS/$f.c" -o "$OBJ/$f.o"
done
${CC:-cc} -std=gnu11 -O2 -Wall -fwrapv -D_GNU_SOURCE -I"$QJS" -I"$ROOT/engine" -I"$ROOT/engine/layers" \
    -I"$ROOT/hosts/android/jni" -I"$ROOT/engine/vendor/harfbuzz/src" -o "$BIN" \
    "$ROOT/engine/tests/midi_test.c" "$ROOT/engine/midi.c" "$OBJ"/*.o -lm
"$BIN" "$ROOT/engine/tests/midi_test.js" "$SF2"
