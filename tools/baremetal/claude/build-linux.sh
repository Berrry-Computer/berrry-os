#!/bin/sh
# Build the POSIX host with the pinned QuickJS sources and plain HTTP.
set -eu
ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/../../.." && pwd)
qjs=${QJS:-$ROOT/hosts/kindle/artifacts/quickjs-2026-06-04}
if [ -z "${QJS:-}" ] && [ ! -f "$qjs/quickjs.c" ]; then
    common=$(git -C "$ROOT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || common=
    [ -z "$common" ] || qjs=$common/../hosts/kindle/artifacts/quickjs-2026-06-04
fi
[ -f "$qjs/quickjs.c" ] || { echo 'Set QJS to the QuickJS 2026-06-04 source directory.' >&2; exit 1; }
sh "$ROOT/hosts/kindle/patch-quickjs.sh" "$qjs"
# shellcheck source=../zig.sh
. "$ROOT/tools/baremetal/zig.sh"
bm_ensure_zig

out=${CLAUDE_QJS:-$ROOT/build/claude-qjs/claude-qjs}
mkdir -p "$(dirname "$out")"
scratch=$(mktemp -d "$(dirname "$out")/.linux-build.XXXXXXXX")
trap 'rm -rf "$scratch"' EXIT
host=$ROOT/engine/claude_host
"$ZIG" build-obj -O ReleaseFast -lc -fPIC -fcompiler-rt \
    -femit-bin="$scratch/posix_std.o" "$host/posix_std.zig"
"${CC:-cc}" -O2 -g -fwrapv -D_GNU_SOURCE -DCLAUDE_POSIX_STD -DCONFIG_VERSION='"2026-06-04"' \
    -I"$qjs" -I"$host" -o "$scratch/claude-qjs" \
    "$host/claude_host.c" "$host/claude_http.c" "$host/platform_posix.c" \
    "$host/proc_posix.c" "$host/main_posix.c" "$qjs/quickjs.c" \
    "$qjs/libregexp.c" "$qjs/libunicode.c" "$qjs/cutils.c" "$qjs/dtoa.c" \
    "$scratch/posix_std.o" -lm -pthread
mv "$scratch/claude-qjs" "$out"
echo "$out"
