#!/bin/bash
# Dump the terminal's screen text from the device: see scripts/term-dump.sh.
exec "$(cd "$(dirname "$0")/../.." && pwd)/scripts/term-dump.sh" "$@"
