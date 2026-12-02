#!/bin/sh
# Generic on-device probe runner.
#
#   kindle-probe.sh <widget-rel-path> <zone-id> [params-json] [hold-frames]
#
# Two things this does that hardcoded scripts got wrong three times:
#   - TAP COORDS come from a zone dump of the widget itself, not from a
#     layout guessed off another fixture.
#   - STATE PATH is whatever the runner reports, because a restored route
#     redirects state to a spec-derived filename and silently strands
#     anything written to --state.
#
# Contacts jitter by a pixel: the kernel drops ABS values that repeat, so a
# static held contact vanishes after its first packet.
#
# STATUS: zone discovery and state-path detection WORK. Byte emission does
# NOT -- busybox printf here does not turn \xNN into binary, so down()/move()/
# up() write nothing usable and no gesture forms. The known-good path is to
# generate the packets on the host (little-endian <iiHHi> input_event records,
# e.g. Buffer.writeInt32LE/writeUInt16LE in node)
# and scp them, which is what hosts/kindle/kindle-cancel-test.sh does and why
# that test passes 3/3. Finish this by having the harness ask the host for
# packets at the discovered coordinates rather than building them in shell.
cd /mnt/us/bt || exit 1
W="$1"; ZONE="$2"; PARAMS="${3:-}"; HOLD="${4:-0}"

# 16-byte little-endian input_event: 8 zero bytes, type(2), code(2), value(4)
emit() { # type code value
  printf '\x00\x00\x00\x00\x00\x00\x00\x00'
  printf "\x$(printf %02x $(($1 & 255)))\x$(printf %02x $(($1 >> 8 & 255)))"
  printf "\x$(printf %02x $(($2 & 255)))\x$(printf %02x $(($2 >> 8 & 255)))"
  printf "\x$(printf %02x $(($3 & 255)))\x$(printf %02x $(($3 >> 8 & 255)))"
  printf "\x$(printf %02x $(($3 >> 16 & 255)))\x$(printf %02x $(($3 >> 24 & 255)))"
}
down() { { emit 3 47 0; emit 3 57 1; emit 3 53 "$1"; emit 3 54 "$2"; emit 3 58 50; emit 0 0 0; } > /dev/input/event1; }
move() { { emit 3 53 "$1"; emit 3 54 "$2"; emit 3 58 51; emit 0 0 0; } > /dev/input/event1; }
up()   { { emit 3 47 0; emit 3 57 -1; emit 0 0 0; } > /dev/input/event1; }

# 1. where is the zone? render once and dump.
rm -f probe.log probe.json probe.children.json probe.routes.json
# --tap 1,1 is a throwaway: the zone dump only fires when hit_zone_at is
# called, and a plain render never calls it.
BERRRY_KINDLE_DUMP_ZONES=1 ./berrry-js-runner "$W" --stdlib lib/_stdlib.js --module-root . \
  --state probe.json ${PARAMS:+--params "$PARAMS"} --tap 1,1 > probe.log 2>&1
RECT=$(grep -o "$ZONE\[[0-9]*,[0-9]* [0-9]*x[0-9]*\]" probe.log | head -1)
[ -n "$RECT" ] || { echo "zone '$ZONE' not found; zones were:"; grep -o 'zones@.*' probe.log | head -1; exit 2; }
XY=$(echo "$RECT" | sed 's/.*\[\([0-9]*\),\([0-9]*\) \([0-9]*\)x\([0-9]*\)\]/\1 \2 \3 \4/')
set -- $XY
CX=$(( $1 + $3 / 2 )); CY=$(( $2 + $4 / 2 ))
echo "zone $ZONE at ($CX,$CY)"

# 2. run interactively and tap it
rm -f probe.log probe.json probe.children.json probe.routes.json app-*.json
(nohup ./berrry-js-runner "$W" --stdlib lib/_stdlib.js --module-root . --state probe.json \
   ${PARAMS:+--params "$PARAMS"} --interactive --duration-ms 12000 > probe.log 2>&1 &)
sleep 3
before=$(grep -c frame_timing probe.log)
down "$CX" "$CY"
i=0
while [ "$i" -lt "$HOLD" ]; do
  move $((CX + i % 2)) $((CY + i % 2))
  now=$(grep -c frame_timing probe.log)
  [ "$now" -gt "$before" ] && break
  usleep 50000 2>/dev/null || sleep 1
  i=$((i + 1))
done
[ "$HOLD" -eq 0 ] && { usleep 60000 2>/dev/null; move $((CX + 1)) $((CY + 1)); usleep 60000 2>/dev/null; }
up
sleep 8

# 3. report from whichever state file the run actually used
echo "--- log"; grep -o 'interactive_\(tap\|hold\|cancel\)[^ ]*\( [a-z]*=[a-z:_]*\)*' probe.log | tail -2
echo "--- state"
for f in probe.json probe.children.json app-*.json; do
  [ -s "$f" ] && { printf '%s: ' "$f"; tr -d ' \n' < "$f"; echo; }
done
