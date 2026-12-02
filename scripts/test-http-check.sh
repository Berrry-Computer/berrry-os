#!/usr/bin/env bash
# engine/http_check.h (the env.http url/method/header check every host runs)
# against engine/tests/http_check_test.c, on the host (macOS or Linux).
#
#   bash scripts/test-http-check.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${TMPDIR:-/tmp}/http_check_test"
${CC:-cc} -std=c11 -O2 -Wall -Wextra -Werror -I "$ROOT/engine" -o "$OUT" \
    "$ROOT/engine/tests/http_check_test.c"
"$OUT"
