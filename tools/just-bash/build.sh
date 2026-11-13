#!/bin/sh
# Build build/jb.cjs: just-bash (vercel-labs, Apache-2.0) at a pinned commit
# plus just-bash-host.patch (host hooks, `exec -a`, streaming output).
# Desktop test: CLAUDE_CODE_SHELL=$PWD/tools/just-bash/bin/bash claude ...
set -e
REV=7a2a7a57d46095bf6cc8195680a13f76f784681b
HERE=$(cd "$(dirname "$0")" && pwd)
SRC=$HERE/build/just-bash-src
if [ ! -d "$SRC" ]; then
  git clone -q https://github.com/vercel-labs/just-bash "$SRC"
  git -C "$SRC" checkout -q $REV
  (cd "$SRC/packages/just-bash" && npm install --silent)
fi
# (Re)apply the patch whenever it changed: reset tracked files, drop files
# an older patch added (node_modules is ignored, so it stays).
if ! cmp -s "$HERE/just-bash-host.patch" "$SRC/.applied.patch"; then
  git -C "$SRC" checkout -q -- .
  git -C "$SRC" clean -fdq
  git -C "$SRC" apply "$HERE/just-bash-host.patch"
  cp "$HERE/just-bash-host.patch" "$SRC/.applied.patch"
fi
cd "$SRC/packages/just-bash"
node_modules/.bin/esbuild src/index.ts --bundle --platform=node --format=cjs \
  --outfile="$HERE/build/jb.cjs" --external:sql.js --external:@mongodb-js/zstd \
  --external:node-liblzma --log-level=error
echo "built $HERE/build/jb.cjs"
