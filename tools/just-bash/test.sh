#!/bin/sh
# Run upstream just-bash's CI suites (test:unit, test:comparison, test:wasm,
# test:dist) on the patched tree that build.sh sets up. Logs go to
# build/test-<suite>.log; exits non-zero if any suite fails.
#
# The checkout needs two things a plain clone + install lacks:
# - python.wasm is a Git LFS object, so a clone without git-lfs has a pointer
#   file and every python3 test fails ("expected magic word 00 61 73 6d").
#   It is fetched from GitHub's LFS media URL and checked against the
#   pointer's sha256.
# - tar --xz / --zstd need native addons (node-liblzma, @mongodb-js/zstd);
#   pnpm skips their install scripts, so they are built here if missing.
set -e
HERE=$(cd "$(dirname "$0")" && pwd)
sh "$HERE/build.sh" > /dev/null
SRC=$HERE/build/just-bash-src
PKG=$SRC/packages/just-bash
PNPM="npx -y pnpm@9.15.0"

WASM=$PKG/vendor/cpython-emscripten/python.wasm
if head -c 40 "$WASM" | grep -q '^version https://git-lfs'; then
  OID=$(sed -n 's/^oid sha256://p' "$WASM")
  REV=$(git -C "$SRC" rev-parse HEAD)
  curl -sSfL -o "$WASM.tmp" \
    "https://media.githubusercontent.com/media/vercel-labs/just-bash/$REV/packages/just-bash/vendor/cpython-emscripten/python.wasm"
  [ "$(shasum -a 256 "$WASM.tmp" | cut -d' ' -f1)" = "$OID" ] || { echo "python.wasm: sha256 mismatch" >&2; rm -f "$WASM.tmp"; exit 1; }
  mv "$WASM.tmp" "$WASM"
fi

cd "$PKG"
node -e "require('node-liblzma')" 2>/dev/null || (cd node_modules/node-liblzma && npx -y node-gyp rebuild > /dev/null)
node -e "require('@mongodb-js/zstd')" 2>/dev/null || (cd node_modules/@mongodb-js/zstd && npx -y prebuild-install --runtime napi)

$PNPM build > "$HERE/build/test-build.log" 2>&1
status=0
for suite in unit comparison wasm dist; do
  if $PNPM "test:$suite" > "$HERE/build/test-$suite.log" 2>&1; then r=ok; else r=FAIL; status=1; fi
  echo "test:$suite $r $(grep -E '^ +Tests ' "$HERE/build/test-$suite.log" | tail -1)"
done
exit $status
