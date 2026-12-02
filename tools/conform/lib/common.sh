# tools/conform/lib/common.sh -- shared by run-c.sh and api-manifest.sh.
# Sourced; expects ROOT set to the repo root.
JS_ROOT="$ROOT/vibe/android/eink/minimal_phone"
RUNNER="${BERRRY_RUNNER:-$ROOT/hosts/kindle/artifacts/berrry-js-runner-host}"
FONTS="$ROOT/testbed/fonts"

# Rebuild the host runner when any engine source is newer than it (or when
# the embedded conformance JS is stale).
conform_build_runner() {
  node "$ROOT/tools/conform/gen-conform-header.mjs" --check >/dev/null 2>&1 ||
    node "$ROOT/tools/conform/gen-conform-header.mjs" >/dev/null
  if [ -x "$RUNNER" ] && [ -z "$(find "$ROOT/engine" -maxdepth 3 \( -name '*.c' -o -name '*.h' \) \
        -not -path '*/wine/*' -not -path '*/tests/*' -newer "$RUNNER" 2>/dev/null | head -1)" ]; then
    return 0
  fi
  echo "conform: building host runner" >&2
  sh "$ROOT/hosts/kindle/build-berrry-js-runner.sh" host >/dev/null || {
    echo "conform: runner build failed" >&2; return 1; }
}

# The runner's fixed arguments for a conformance run.
conform_runner_base() {
  printf '%s\n' --stdlib "$JS_ROOT/lib/_stdlib.js" --module-root "$JS_ROOT" \
    --font "$FONTS/Inter-Regular.ttf" --no-restore --no-frame-report
}
