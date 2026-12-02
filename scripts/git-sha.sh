#!/bin/sh
# git-sha.sh [dir] -- the BERRRY_GIT_SHA a native build bakes in
# (engine/boot.c berrry_build_native, BCP hello.build.native): the checkout's
# 12-hex HEAD, plus "-dirty" when tracked files differ from it (untracked
# files do not count). "unknown" outside a checkout or without git.
cd "${1:-$(dirname "$0")/..}" 2>/dev/null || { echo unknown; exit 0; }
sha=$(git rev-parse --short=12 HEAD 2>/dev/null) || { echo unknown; exit 0; }
[ -n "$(git status --porcelain --untracked-files=no 2>/dev/null)" ] && sha="$sha-dirty"
echo "$sha"
