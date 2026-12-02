#!/bin/sh
set -eu

# Render one widget with the host build of the Kindle runner and convert the
# result to PNG. Defaults to PW5 geometry (1236x1648 @300dpi) so layout can be
# reviewed on a Mac without touching the device.
#
#   hosts/kindle/render-app-host.sh app.notes@full
#   hosts/kindle/render-app-host.sh app.notes@full --hit note_1
#   BERRRY_RENDER_W=600 BERRRY_RENDER_H=800 hosts/kindle/render-app-host.sh app.clock@full

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/hosts/kindle/artifacts"
# BERRRY_RUNNER: another host build, e.g. berrry-js-runner-host-wine.
RUNNER="${BERRRY_RUNNER:-$ARTIFACT_DIR/berrry-js-runner-host}"
JS_ROOT="$ROOT/vibe/android/eink/minimal_phone"
OUT_DIR="${BERRRY_RENDER_DIR:-$ARTIFACT_DIR/app-review}"
W="${BERRRY_RENDER_W:-1236}"
H="${BERRRY_RENDER_H:-1648}"

[ $# -ge 1 ] || { echo "usage: $0 <widget-spec-or-path> [--fixture name|dir] [runner flags...]" >&2; exit 2; }
SPEC="$1"
shift

# --fixture points VIBE_DATA at canned data. Most data-driven apps ship no data
# in the repo, so a plain render only ever exercises their empty state and the
# interesting paths go unreviewed. Takes a name under hosts/kindle/fixtures/ or
# any directory path.
DATA_ROOT=""
# --params is passed straight through to the runner; named here only so it can
# sit before the fixture flag in either order.
if [ "${1:-}" = "--fixture" ] && [ $# -ge 2 ]; then
  DATA_ROOT="$2"
  [ -d "$DATA_ROOT" ] || DATA_ROOT="$ROOT/hosts/kindle/fixtures/$2"
  [ -d "$DATA_ROOT" ] || { echo "no such fixture: $2" >&2; exit 2; }
  shift 2
fi

# Point the runner at the same symbol fallback fonts the device extension
# ships. Without this the host review renders '?' for every symbol glyph while
# the device renders them fine -- which invites "fixing" text that was never
# broken. Reviewing what the device actually shows is the whole point.
export BERRRY_KINDLE_FONTS_DIR="${BERRRY_KINDLE_FONTS_DIR:-$ROOT/testbed/fonts}"

[ -x "$RUNNER" ] || "$ROOT/hosts/kindle/build-berrry-js-runner.sh" host >/dev/null

# Accept a spec (app.notes@full) as well as a path; the runner only takes paths.
resolve_spec() {
  bare="${1%%(*}"
  case "$bare" in
    app.*) top=apps; rest="${bare#app.}" ;;
    *.*)   top=""; rest="$bare" ;;
    *)     return 1 ;;
  esac
  if [ -n "$top" ]; then
    # apps: everything after "app." is the directory name (dots become _)
    dir="$(printf '%s' "$rest" | tr '.' '_')"
    found="$(find "$JS_ROOT/$top" -type d -name "$dir*" -maxdepth 3 2>/dev/null | head -1)"
    # dev tools (dev/keydebug@full, dev/manual@full, ...) are also app.* specs
    [ -n "$found" ] || found="$(find "$JS_ROOT/dev" -type d -name "$dir*" -maxdepth 2 2>/dev/null | head -1)"
  else
    # widgets/controls: first component is the category directory
    dir="$(printf '%s' "${rest#*.}" | tr '.' '_')"
    found="$(find "$JS_ROOT/widgets" "$JS_ROOT/controls" "$JS_ROOT/dev" \
      -type d -name "$dir*" -maxdepth 3 2>/dev/null | head -1)"
  fi
  [ -n "$found" ] && [ -f "$found/index.js" ] || return 1
  printf '%s\n' "$found/index.js"
}

WIDGET="$SPEC"
case "$SPEC" in
  */*) ;;
  *) WIDGET="$(resolve_spec "$SPEC")" || { echo "cannot resolve spec: $SPEC" >&2; exit 2; } ;;
esac

NAME="$(printf '%s' "$SPEC" | tr -c 'A-Za-z0-9._@+-' '_')"
mkdir -p "$OUT_DIR/state"
PGM="$OUT_DIR/$NAME.pgm"
PNG="$OUT_DIR/$NAME.png"
LOG="$OUT_DIR/$NAME.log"

# Drop any route left by a previous render. When a route is restored the runner
# resolves state through state_path_for_spec() (a spec-derived filename) instead
# of the --state path, so a seeded state is silently ignored and you review the
# widget's empty screen while believing you seeded it. Each review render is
# meant to stand alone anyway.
rm -f "$OUT_DIR/state/$NAME.routes.json"

[ -n "$DATA_ROOT" ] && set -- --data-root "$DATA_ROOT" "$@"

"$RUNNER" \
  --stdlib "$JS_ROOT/lib/_stdlib.js" \
  --module-root "$JS_ROOT" \
  --font "$ROOT/testbed/fonts/Inter-Regular.ttf" \
  --w "$W" --h "$H" \
  --out-pgm "$PGM" \
  --state "$OUT_DIR/state/$NAME.json" \
  --no-restore \
  "$@" \
  "$WIDGET" > "$LOG" 2>&1 || { tail -n 40 "$LOG" >&2; exit 1; }

if command -v sips >/dev/null 2>&1; then
  sips -s format png "$PGM" --out "$PNG" >/dev/null 2>&1 || true
elif command -v magick >/dev/null 2>&1; then
  magick "$PGM" "$PNG"
fi

grep -E '^(render ok|hit_zones|screen_dpi|js error|widget error)' "$LOG" || true

# A widget that throws still prints "render ok", because the exception happens
# inside the JS call and the frame completes. Surface it loudly instead --
# reading "render ok" as a pass has hidden real crashes during this review.
if grep -q 'JS exception' "$LOG"; then
  echo "!! JS EXCEPTION (widget threw; the render above is NOT a pass):"
  grep -A 5 'JS exception' "$LOG" | head -12
fi

echo "png=$PNG"
echo "log=$LOG"
