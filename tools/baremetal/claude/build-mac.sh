#!/bin/sh
# Build claude-qjs, the bare-metal Claude host (engine/claude_host) on the Mac:
# same C and JS as the kernel runs, POSIX backend.
#   sh tools/baremetal/claude/build-mac.sh            -> build/claude-qjs/claude-qjs
#   QJS=/path/to/quickjs-2026-06-04 sh .../build-mac.sh
# https:// comes from Zig std's tls.Client (engine/claude_host/posix_tls.zig +
# net_tls_posix.c, roots from the system keychain or SSL_CERT_FILE) when Zig
# 0.17 is there (hosts/kindle/artifacts/zig-aarch64-macos-0.17.0, or ZIG=);
# without it (or NO_TLS=1) the build is plain http only.
set -e
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
QJS=${QJS:-$ROOT/hosts/kindle/artifacts/quickjs-2026-06-04}
if [ ! -f "$QJS/quickjs.c" ]; then
  # a worktree shares the main checkout's fetched artifacts
  MAIN=$(cd "$ROOT" && git rev-parse --path-format=absolute --git-common-dir)/..
  QJS=$MAIN/hosts/kindle/artifacts/quickjs-2026-06-04
fi
[ -f "$QJS/quickjs.c" ] || { echo "QuickJS 2026-06-04 not found: run hosts/kindle/build-berrry-js-runner.sh once, or set QJS" >&2; exit 1; }
sh "$ROOT/hosts/kindle/patch-quickjs.sh" "$QJS"
OUT=$ROOT/build/claude-qjs
mkdir -p "$OUT"
H=$ROOT/engine/claude_host
ZIG=${ZIG:-$(dirname "$QJS")/zig-aarch64-macos-0.17.0/zig}
TLS=""
if [ -z "${NO_TLS:-}" ] && [ -x "$ZIG" ]; then
  "$ZIG" build-obj -O ReleaseFast -lc -fcompiler-rt -femit-bin="$OUT/posix_tls.o" "$H/posix_tls.zig"
  TLS="-DCLAUDE_POSIX_TLS $H/net_tls_posix.c $OUT/posix_tls.o"
else
  [ -n "${NO_TLS:-}" ] || echo "no Zig 0.17 at $ZIG: building without TLS (plain http only)" >&2
fi
# shellcheck disable=SC2086
clang -O2 -g -fwrapv -D_GNU_SOURCE -DCONFIG_VERSION='"2026-06-04"' -I"$QJS" -I"$H" -w \
  -o "$OUT/claude-qjs" \
  "$H/claude_host.c" "$H/claude_http.c" "$H/platform_posix.c" "$H/proc_posix.c" "$H/main_posix.c" \
  "$QJS/quickjs.c" "$QJS/libregexp.c" "$QJS/libunicode.c" "$QJS/cutils.c" "$QJS/dtoa.c" \
  $TLS -lm -lz -lpthread
rm -f "$OUT/posix_tls.o"
echo "$OUT/claude-qjs"
