#!/bin/sh
# Apply tools/kindle/quickjs-*.patch to an extracted QuickJS tree, once.
# Every build that compiles QuickJS calls this after extracting it, so a tree
# extracted before a patch existed gets it on the next build.
#
#   tools/kindle/patch-quickjs.sh tools/kindle/artifacts/quickjs-2026-06-04
set -eu
QJS_DIR="${1:?usage: $0 <quickjs dir>}"
HERE="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
for p in "$HERE"/quickjs-*.patch; do
  [ -f "$p" ] || continue
  stamp="$QJS_DIR/.applied-$(basename "$p" .patch)"
  [ -f "$stamp" ] && continue
  if patch -d "$QJS_DIR" -p1 -R --dry-run -s -f < "$p" >/dev/null 2>&1; then
    : # already in the tree
  else
    patch -d "$QJS_DIR" -p1 -N -s < "$p"
  fi
  : > "$stamp"
done
