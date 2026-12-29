#!/bin/sh
# Claude Code on JavaScriptCore vs QuickJS, same Mac, real workload.
#   sh tools/claude-bench/run.sh [WORKDIR] [bench.py args...]
# Builds both hosts into WORKDIR/bin (the build scripts' flags, JSC harness at
# -O2), stages the shared JS layer (tools/baremetal/claude/stage-host.sh),
# compiles cli.qbc and jb.cjs.qbc with that claude-qjs, then runs bench.py
# against the local mock (mock-api.mjs, fake key, temp HOME per run).
# Inputs from your own Claude Code (never committed):
#   CLI_JS     flat cli.js (default: newest build/claude-ios/*/cli.js)
#   CLI_CHUNKS the same bundle split (default: build/claude-qjs/cli.chunks;
#              node tools/baremetal/claude/split-bundle.mjs CLI_JS OUT)
# docs/ios-berrry-os.md, "Claude Code on JSC vs QuickJS".
set -e
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
W=${1:-$ROOT/build/claude-bench}
[ $# -gt 0 ] && shift
CLI_JS=${CLI_JS:-$(ls -t "$ROOT"/build/claude-ios/*/cli.js | head -1)}
CLI_CHUNKS=${CLI_CHUNKS:-$ROOT/build/claude-qjs/cli.chunks}
QJS=${QJS:-$ROOT/hosts/kindle/artifacts/quickjs-2026-06-04}
H=$ROOT/engine/claude_host
mkdir -p "$W/bin"
sh "$ROOT/hosts/kindle/patch-quickjs.sh" "$QJS"
clang -O2 -g -fwrapv -D_GNU_SOURCE -DCONFIG_VERSION='"2026-06-04"' -I"$QJS" -I"$H" -w -o "$W/bin/claude-qjs" \
  "$H/claude_host.c" "$H/claude_http.c" "$H/platform_posix.c" "$H/proc_posix.c" "$H/main_posix.c" \
  "$QJS/quickjs.c" "$QJS/libregexp.c" "$QJS/libunicode.c" "$QJS/cutils.c" "$QJS/dtoa.c" -lm -lz -lpthread
clang -fobjc-arc -O2 -g -w -DBERRRY_CLAUDE_HOST=1 -I "$ROOT/hosts/ios/ClaudeHost" -I "$ROOT/hosts/ios" \
  "$ROOT/tools/ios/claude-host-mac.m" "$ROOT/hosts/ios/ClaudeHost/ClaudeHost.m" \
  "$ROOT/hosts/ios/VirtualPaths.m" "$ROOT/hosts/ios/ChangeJournal.m" "$ROOT/tools/ios/vfs/berrry_vfs.c" \
  -x c -DBERRRY_VFS_PREFIX "$ROOT/tools/ios/vfs/berrry_vfs_libc.c" \
  -framework Foundation -framework JavaScriptCore -framework Security -lz -lcompression -o "$W/bin/claude-host-jsc"
# JSC only JITs with com.apple.security.cs.allow-jit (hardened runtime); an
# ad-hoc unsigned build silently runs at interpreter speed (verified: a 3e7
# loop takes the same ~2 s with and without JSC_useJIT=false). jsc-nojit sets
# JSC_useJIT=false on this same binary.
codesign -f -s - -o runtime --entitlements "$ROOT/hosts/ios/JSBench/mac-jit.entitlements" "$W/bin/claude-host-jsc"
sh "$ROOT/tools/baremetal/claude/stage-host.sh" "$W/host" >/dev/null
if [ -f "$W/host/just-bash/jb.cjs" ]; then
  "$W/bin/claude-qjs" --compile-module "$W/host/just-bash/jb.cjs" "$W/host/just-bash/jb.cjs" "$W/host/just-bash/jb.cjs.qbc" --strip 1
fi
[ "$W/cli.qbc" -nt "$CLI_CHUNKS" ] || "$W/bin/claude-qjs" --compile "$CLI_CHUNKS" "$W/cli.qbc" --strip 1
# for --configs qjs-rom,qjs-rom-mmap (bytecode run in place from a mapped file)
[ "$W/cli-rom.qbc" -nt "$CLI_CHUNKS" ] || "$W/bin/claude-qjs" --compile "$CLI_CHUNKS" "$W/cli-rom.qbc" --strip 1 --rom
python3 -I "$ROOT/tools/claude-bench/bench.py" --work "$W/run" --cli-js "$CLI_JS" --cli-qbc "$W/cli.qbc" --cli-qbc-rom "$W/cli-rom.qbc" \
  --cli-chunks "$CLI_CHUNKS" --host-dir "$W/host" --jsc "$W/bin/claude-host-jsc" --qjs "$W/bin/claude-qjs" "$@"
