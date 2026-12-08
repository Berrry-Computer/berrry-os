#!/bin/bash
# Prebuilt WASI packages the app bundles instead of leaving to `pkg install`:
# every tools/ios/wasi-packages.json entry with "bundle": true and an
# "archive" (today: curl, the Wasmer WASIX build). Downloads the pinned
# tarball, checks its sha256 and the extracted module's wasm_sha256, and puts
# <name>.wasm into DEST plus the archive's extra files under DEST/<path>
# (curl: share/curl/ca-certificates.crt, the CA bundle CommandJob.m falls back
# to). Same checks as `pkg install` (CommandWasi.m).
#
#   bash tools/ios/fetch-bundled-wasi.sh build/ios-resources/wasi-bin
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DEST="${1:?usage: fetch-bundled-wasi.sh DEST}"
CACHE="$ROOT/build/wasi-downloads"
mkdir -p "$DEST" "$CACHE"

# name|url|sha256|wasm member|wasm sha256|dest=member,...
rows() {
  node - "$ROOT/tools/ios/wasi-packages.json" <<'JS'
const packages = JSON.parse(require('fs').readFileSync(process.argv[2], 'utf8')).packages;
for (const name of Object.keys(packages).sort()) {
  const p = packages[name];
  if (!p.bundle || !p.url || !p.archive) continue;
  const files = Object.entries(p.archive.files ?? {}).map(([to, from]) => `${to}=${from}`).join(',');
  console.log([name, p.url, p.sha256, p.archive.wasm, p.archive.wasm_sha256, files].join('|'));
}
JS
}

while IFS='|' read -r name url sha wasm wasm_sha files; do
  dir="$CACHE/$name"
  archive="$dir/$(basename "$url")"
  mkdir -p "$dir"
  if [[ ! -f "$archive" ]] || ! echo "$sha  $archive" | shasum -a 256 -c - >/dev/null 2>&1; then
    curl -fsSL "$url" -o "$archive.tmp"
    mv "$archive.tmp" "$archive"
  fi
  echo "$sha  $archive" | shasum -a 256 -c - >/dev/null || { echo "$name: sha256 mismatch for $archive" >&2; exit 1; }
  unpacked="$dir/unpacked"
  rm -rf "${unpacked:?}" && mkdir -p "$unpacked"
  tar -xzf "$archive" -C "$unpacked"
  echo "$wasm_sha  $unpacked/$wasm" | shasum -a 256 -c - >/dev/null || { echo "$name: sha256 mismatch for $wasm" >&2; exit 1; }
  cp "$unpacked/$wasm" "$DEST/$name.wasm"
  for pair in ${files//,/ }; do
    to="${pair%%=*}" from="${pair#*=}"
    case "$to" in /*|*..*) echo "$name: bad destination $to" >&2; exit 1 ;; esac
    mkdir -p "$DEST/$(dirname "$to")"
    cp "$unpacked/$from" "$DEST/$to"
  done
  echo "bundled $name ($(wc -c < "$DEST/$name.wasm" | tr -d ' ') bytes)"
done < <(rows)
