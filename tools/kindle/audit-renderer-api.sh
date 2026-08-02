#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
JS_ROOT="$ROOT/vibe/android/eink/minimal_phone"
RUNNER="$ROOT/tools/kindle/berrry-js-runner.c"

if ! command -v rg >/dev/null 2>&1; then
  echo "rg is required" >&2
  exit 2
fi

used="$(
  rg -o --no-filename 'ctx\.[A-Za-z_][A-Za-z0-9_]*' \
    "$JS_ROOT/apps" "$JS_ROOT/controls" "$JS_ROOT/widgets" "$JS_ROOT/dev" \
    -g '*.js' |
  sed 's/^ctx\.//' |
  sort -u
)"

implemented="$(
  sed -n '/static JSValue make_ctx/,/^}/p' "$RUNNER" |
  sed -n 's/.*JS_SetPropertyStr(ctx, obj, "\([^"]*\)".*/\1/p' |
  sort -u
)"

missing="$(
  {
    printf '%s\n' "$used" | sed 's/^/U /'
    printf '%s\n' "$implemented" | sed 's/^/I /'
  } |
  sort -k2,2 -k1,1 |
  awk '
    $1 == "U" { used[$2] = 1 }
    $1 == "I" { impl[$2] = 1 }
    END {
      for (m in used) if (!impl[m]) print m
    }' |
  sort
)"

echo "Used ctx methods:"
printf '%s\n' "$used" | sed 's/^/  /'
echo
echo "Implemented ctx methods:"
printf '%s\n' "$implemented" | sed 's/^/  /'
echo

if [ -n "$missing" ]; then
  echo "Missing Kindle ctx methods:"
  printf '%s\n' "$missing" | sed 's/^/  /'
  exit 1
fi

echo "Missing Kindle ctx methods: none"
