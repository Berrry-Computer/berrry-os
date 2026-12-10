#!/bin/sh
# claude-qjs (engine/claude_host, POSIX platform) for the Kindle PW5: static
# armv7 musl, hard float, the same target flags as the Kindle runner
# (build-berrry-js-runner.sh kindle) and the same patched QuickJS
# (patch-quickjs.sh, incl. quickjs-zzz-rom-atoms.patch).
#
#   sh hosts/kindle/build-claude-qjs.sh            -> build/claude-qjs-kindle/claude-qjs
#                                                     (+ claude-measure, the bench runner)
#
# Crypto and zlib come from Zig std (engine/claude_host/posix_std.zig,
# -DCLAUDE_POSIX_STD): a static musl build has no CommonCrypto and no libz.
# So does https:// (-DCLAUDE_POSIX_TLS: posix_tls.zig, std.crypto.tls.Client,
# + net_tls_posix.c, the HTTPS_PROXY CONNECT tunnel); the Mozilla roots
# (hosts/baremetal/vendor/cacert/cacert.pem) are copied next to the binary,
# where it looks for them when SSL_CERT_FILE is not set.
# That object needs Zig 0.17 (the bare-metal toolchain,
# hosts/kindle/artifacts/zig-aarch64-macos-0.17.0, or ZIG=...); the whole
# binary is linked with it. The .qbc files are compiled on the Mac by the Mac
# claude-qjs (64-bit): bytecode is pointer-size independent, see
# docs/kindle-claude-code.md "claude-qjs on the Kindle".
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
MAIN=$(cd "$ROOT" && git rev-parse --path-format=absolute --git-common-dir)/..
ART=$ROOT/hosts/kindle/artifacts
[ -d "$ART/quickjs-2026-06-04" ] || ART=$MAIN/hosts/kindle/artifacts
QJS=${QJS:-$ART/quickjs-2026-06-04}
ZIG=${ZIG:-$ART/zig-aarch64-macos-0.17.0/zig}
[ -f "$QJS/quickjs.c" ] || { echo "no QuickJS at $QJS: run build-berrry-js-runner.sh once" >&2; exit 1; }
[ -x "$ZIG" ] || { echo "no Zig 0.17 at $ZIG (set ZIG=)" >&2; exit 1; }
sh "$ROOT/hosts/kindle/patch-quickjs.sh" "$QJS"
OUT=${OUT:-$ROOT/build/claude-qjs-kindle}
mkdir -p "$OUT"
H=$ROOT/engine/claude_host
TARGET="-target arm-linux-musleabihf -mcpu=cortex_a53 -mfloat-abi=hard"
# -mcpu for the zig object: zig's own CPU name syntax
"$ZIG" build-obj -target arm-linux-musleabihf -mcpu=cortex_a53 -O ReleaseSmall -lc \
  -femit-bin="$OUT/posix_std.o" "$H/posix_std.zig"
"$ZIG" cc $TARGET -static -O2 -fwrapv -D_GNU_SOURCE -DCLAUDE_POSIX_STD \
  -DCONFIG_VERSION='"2026-06-04"' -I"$QJS" -I"$H" -w -Wl,--gc-sections -s \
  -o "$OUT/claude-qjs" \
  -DCLAUDE_POSIX_TLS "$H/net_tls_posix.c" \
  "$H/claude_host.c" "$H/claude_http.c" "$H/platform_posix.c" "$H/proc_posix.c" "$H/main_posix.c" \
  "$QJS/quickjs.c" "$QJS/libregexp.c" "$QJS/libunicode.c" "$QJS/cutils.c" "$QJS/dtoa.c" \
  "$OUT/posix_std.o" -lm -lpthread
rm -f "$OUT/posix_std.o"
cp "$ROOT/hosts/baremetal/vendor/cacert/cacert.pem" "$OUT/cacert.pem"
# the bench's runner: fork + wait4, peak RSS and CPU of the child
"$ZIG" cc $TARGET -static -Os -s -o "$OUT/claude-measure" "$ROOT/hosts/kindle/claude-measure.c"
file "$OUT/claude-qjs" 2>/dev/null || true
ls -l "$OUT/claude-qjs"
