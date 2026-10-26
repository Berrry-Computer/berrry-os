#!/bin/bash
# bell.sh — emit terminal BEL → triggers phone vibration via Vibe terminal.
#
# Run inside a Vibe terminal tab so stdout reaches the PTY parsed by
# engine/terminal.c. From the Bash tool / pipe / redirected stdout the BEL goes
# nowhere — must be a real Vibe PTY.
#
# Usage:
#   bash scripts/bell.sh              # one bell
#   bash scripts/bell.sh 3            # three bells, 1s apart
#   bash scripts/bell.sh -- cmd args  # run cmd, bell when it exits
#   bash scripts/bell.sh 5 0.2        # five bells, 0.2s apart

set -e

if [ "${1:-}" = "--" ]; then
    shift
    "$@"
    rc=$?
    printf '\a'
    exit $rc
fi

count="${1:-1}"
delay="${2:-1}"

for i in $(seq 1 "$count"); do
    printf '\a'
    [ "$i" -lt "$count" ] && sleep "$delay"
done
