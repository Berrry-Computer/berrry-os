#!/bin/sh
# Apply hosts/kindle/quickjs-*.patch to an extracted QuickJS tree, once.
# Every build that compiles QuickJS calls this after extracting it, so a tree
# extracted before a patch existed gets it on the next build.
#
#   hosts/kindle/patch-quickjs.sh hosts/kindle/artifacts/quickjs-2026-06-04
set -eu
QJS_DIR="${1:?usage: $0 <quickjs dir>}"
HERE="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
for p in "$HERE"/quickjs-*.patch; do
  [ -f "$p" ] || continue
  stamp="$QJS_DIR/.applied-$(basename "$p" .patch)"
  [ -f "$stamp" ] && continue
  # Only flags toybox patch (the on-device one) has too: no -N / -f.
  # Without -f, Apple's and GNU's patch take a reverse dry run of a patch
  # that is NOT applied as "Unreversed patch detected! Ignore -R?": Apple's
  # answers yes and exits 0, so that message means "not applied".
  if out=$(patch -d "$QJS_DIR" -p1 -R --dry-run -s < "$p" 2>&1) &&
     ! printf '%s' "$out" | grep -q 'nreversed'; then
    : # already in the tree
  else
    patch -d "$QJS_DIR" -p1 -s < "$p"
  fi
  : > "$stamp"
done
