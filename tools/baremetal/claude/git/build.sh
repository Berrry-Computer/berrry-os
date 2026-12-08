#!/bin/sh
# Bundle isomorphic-git (MIT, NOTICE.md) for the bare-metal `git` command
# (bin/git.js): build/baremetal-git/isomorphic-git.cjs, one CommonJS file
# with its dependencies (pako, sha.js, crc-32, ignore, diff3, ...).
# The version is pinned here and in package.json; the tarball's sha256 is
# checked, and package-lock.json pins every dependency's integrity.
#   sh tools/baremetal/claude/git/build.sh   -> prints the bundle's path
set -e
VERSION=1.45.3
SHA256=5c9f56f40c357376738f3ed348ddf43c9bf3386d2a7416be7fb80a542f94e7fa
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../../../.." && pwd)
OUT=$ROOT/build/baremetal-git
BUNDLE=$OUT/isomorphic-git.cjs
if [ -f "$BUNDLE" ] && [ "$BUNDLE" -nt "$HERE/package-lock.json" ] && [ "$BUNDLE" -nt "$HERE/entry.js" ]; then echo "$BUNDLE"; exit 0; fi
mkdir -p "$OUT/dl"
TGZ=$OUT/dl/isomorphic-git-$VERSION.tgz
if [ ! -f "$TGZ" ]; then
  curl -fsSL -o "$TGZ.part" "https://registry.npmjs.org/isomorphic-git/-/isomorphic-git-$VERSION.tgz"
  mv "$TGZ.part" "$TGZ"
fi
GOT=$(shasum -a 256 "$TGZ" | cut -d' ' -f1)
[ "$GOT" = "$SHA256" ] || { echo "isomorphic-git $VERSION: sha256 $GOT, want $SHA256" >&2; rm -f "$TGZ"; exit 1; }
cp "$HERE/package.json" "$HERE/package-lock.json" "$HERE/entry.js" "$OUT/"
( cd "$OUT" && npm ci --ignore-scripts --no-audit --no-fund --silent )
# The installed package must be the tarball checked above.
( cd "$OUT/dl" && rm -rf "${OUT:?}/dl/package" && tar -xzf "$TGZ" && diff -rq package "$OUT/node_modules/isomorphic-git" >/dev/null ) ||
  { echo "node_modules/isomorphic-git differs from the pinned tarball" >&2; exit 1; }
ESBUILD=$ROOT/tools/just-bash/build/just-bash-src/packages/just-bash/node_modules/.bin/esbuild
[ -x "$ESBUILD" ] || ESBUILD="npx -y esbuild@0.25.0"
$ESBUILD "$OUT/entry.js" --bundle --platform=node --format=cjs --target=es2020 \
  --outfile="$BUNDLE" --log-level=error
cp "$OUT/node_modules/isomorphic-git/LICENSE.md" "$OUT/isomorphic-git.LICENSE.md"
echo "$BUNDLE"
