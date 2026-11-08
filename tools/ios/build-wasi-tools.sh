#!/bin/bash
# Build the pinned WASI (wasm32-wasip1) command-line tools for the iOS shell.
#
#   bash tools/ios/build-wasi-tools.sh            # every tool in tools/ios/wasi-packages.json
#   bash tools/ios/build-wasi-tools.sh rg jaq     # just these
#
# Each tool is a crates.io release built with `cargo install --locked`, so the
# published Cargo.lock pins every dependency. Output: build/wasi-tools/bin/<name>.wasm
# (bundled into the app as wasi-bin/ by scripts/build-ios.sh), plus
# build/wasi-tools/SHA256SUMS for the manifest. Needs a stable toolchain with
# `rustup target add wasm32-wasip1`.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
OUT="$ROOT/build/wasi-tools"
# Same pinned toolchain as tools/ios/build-codex-framework.sh.
TOOLCHAIN="${WASI_TOOLCHAIN:-1.95.0}"
mkdir -p "$OUT/bin" "$OUT/logs"
rustup target add wasm32-wasip1 --toolchain "$TOOLCHAIN" >/dev/null

# name|crate|version|binary inside the crate|extra cargo flags|patched crates
manifest_rows() {
  node - "$ROOT/tools/ios/wasi-packages.json" <<'JS'
const packages = JSON.parse(require('fs').readFileSync(process.argv[2], 'utf8')).packages;
for (const name of Object.keys(packages).sort()) {
  const b = packages[name].build;
  if (!b) continue;  // downloaded by `pkg install`, not built here
  const flags = [];
  if (b.no_default_features) flags.push('--no-default-features');
  if (b.features?.length) flags.push('--features', b.features.join(','));
  // Patched dependencies: crate@version@sha256@patch, same version as the lock.
  const patches = (b.patch_crates ?? []).map((c) => [c.crate, c.version, c.sha256, c.patch].join('@')).join(',');
  console.log([name, b.crate, b.version, b.bin ?? name, flags.join(' '), patches].join('|'));
}
JS
}

want=("$@")
status=0
# Fetch a crates.io release, check its hash, apply our patch, and print the
# --config that makes cargo use it instead of the registry copy.
patched_crate() {
  local crate=$1 version=$2 sha=$3 patch=$4
  local dir="$OUT/patched/$crate-$version" archive="$OUT/patched/$crate-$version.crate"
  mkdir -p "$OUT/patched"
  if [[ ! -f "$archive" ]]; then
    curl -fsSL "https://static.crates.io/crates/$crate/$crate-$version.crate" -o "$archive.tmp"
    mv "$archive.tmp" "$archive"
  fi
  echo "$sha  $archive" | shasum -a 256 -c - >/dev/null
  rm -rf "$dir" && tar -xzf "$archive" -C "$OUT/patched"
  patch -s -p1 -d "$dir" < "$ROOT/tools/ios/patches/$patch"
  printf -- '--config\npatch.crates-io.%s.path="%s"\n' "$crate" "$dir"
}

while IFS='|' read -r name crate version bin flags patches; do
  if ((${#want[@]})) && [[ " ${want[*]} " != *" $name "* ]]; then continue; fi
  echo "== $name ($crate $version)"
  config=()
  for spec in ${patches//,/ }; do
    IFS='@' read -r pcrate pversion psha ppatch <<<"$spec"
    while IFS= read -r arg; do config+=("$arg"); done < <(patched_crate "$pcrate" "$pversion" "$psha" "$ppatch")
  done
  # Separate roots keep one crate's install metadata from shadowing another.
  # No DWARF/name sections: ripgrep's own release profile keeps debug info,
  # which more than triples the module wasm3 has to read on every run.
  if CARGO_TARGET_DIR="$OUT/target" CARGO_PROFILE_RELEASE_DEBUG=0 CARGO_PROFILE_RELEASE_STRIP=true cargo "+$TOOLCHAIN" install --locked --force \
      --version "$version" "$crate" --bin "$bin" $flags ${config[@]+"${config[@]}"} --target wasm32-wasip1 \
      --root "$OUT/root-$name" >"$OUT/logs/$name.log" 2>&1; then
    cp "$OUT/root-$name/bin/$bin.wasm" "$OUT/bin/$name.wasm"
    ls -l "$OUT/bin/$name.wasm"
  else
    echo "   FAILED, see $OUT/logs/$name.log" >&2
    tail -5 "$OUT/logs/$name.log" >&2
    status=1
  fi
done < <(manifest_rows)
(cd "$OUT/bin" && shasum -a 256 *.wasm > ../SHA256SUMS)
cat "$OUT/SHA256SUMS"
exit $status
