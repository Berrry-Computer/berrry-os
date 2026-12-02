#!/bin/bash
# Refresh the pure-JS Node polyfills vendored for the iOS Claude host
# (hosts/ios/ClaudeHost/vendor/node_modules). Pinned versions; all MIT.
# See NOTICE.md. Only runtime files and licenses are copied.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TMP="$ROOT/build/claude-host-npm"
OUT="$ROOT/hosts/ios/ClaudeHost/vendor/node_modules"
rm -rf "$TMP"; mkdir -p "$TMP"
npm install --prefix "$TMP" --no-audit --no-fund --ignore-scripts \
  buffer@6.0.3 events@3.3.0 readable-stream@4.7.0 string_decoder@1.3.0 \
  web-streams-polyfill@4.1.0 >/dev/null
rm -rf "$OUT"; mkdir -p "$OUT"
copy() { # pkg files...
  local p="$1"; shift
  mkdir -p "$OUT/$p"
  cp "$TMP/node_modules/$p/package.json" "$OUT/$p/"
  for l in LICENSE LICENSE.md license; do
    [[ -f "$TMP/node_modules/$p/$l" ]] && cp "$TMP/node_modules/$p/$l" "$OUT/$p/"
  done
  for f in "$@"; do
    mkdir -p "$OUT/$p/$(dirname "$f")"
    cp -R "$TMP/node_modules/$p/$f" "$OUT/$p/$f"
  done
}
copy buffer index.js
copy base64-js index.js
copy ieee754 index.js
copy events events.js
copy readable-stream lib
copy string_decoder lib
copy safe-buffer index.js
copy web-streams-polyfill dist/ponyfill.js
find "$OUT" -name '*.d.ts' -delete
du -sh "$OUT"
