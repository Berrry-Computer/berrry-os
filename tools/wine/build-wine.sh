#!/bin/sh
# Build the berrry-wine guest: wine-assembly's .wasm, AOT-compiled to C by
# wasm2c and linked into a Berrry host as env.wine (docs/berrry-wine.md).
#
#   tools/wine/build-wine.sh                     # the pinned guest (wine-assembly.lock)
#   WINE_WASM=/path/to/x.compat.wasm tools/wine/build-wine.sh   # a local build instead
#
# The pinned guest is downloaded once into build/wine/cache/<sha256>.wasm and
# checked against the lock's sha256; a mismatch stops the build.
#
# Prints the object files to link (one per line) on stdout; everything else
# goes to stderr and build/wine/*.log. hosts/kindle/build-berrry-js-runner.sh
# calls it when BERRRY_WINE=1.
#
# Steps, each skipped when its output is newer than its inputs:
#   1. wabt 1.0.37 from source + tools/wine/patches/wabt-*.patch, SIMDe
#      v0.8.2 (wasm2c's SIMD lowering) -- both cloned under build/third_party/
#        wabt-atomic-wait.patch  memory.atomic.wait/notify call
#                                berrry_wasm_atomic_* (stock wasm2c aborts)
#        wabt-shared-simd.patch  v128 loads/stores, splats and lane ops on a
#                                shared memory (stock output does not compile)
#        wabt-memcheck-mask.patch  -DWASM_RT_MEMCHECK_MASK=1: every default32
#                                access is base[(addr + offset) & mask] inside
#                                a power-of-two reservation + 64-byte pad: no
#                                compare/branch/trap, no signal handler, no
#                                8 GiB guard region, so 32-bit hosts can use it
#                                (it turns on the mmap allocator there).
#                                -DWASM_RT_MEMCHECK_NONE=1: no check (a speed
#                                ceiling only, never a release mode)
#        wabt-stack-limit.patch  -DWASM_RT_STACK_LIMIT_CHECK=1: a native
#                                stack-pointer check against a per-instance
#                                limit (lowest 128 KB of the thread's stack
#                                traps) instead of wasm2c's per-call TLS depth
#                                counter; goes with
#                                -DWASM_RT_NONCONFORMING_UNCHECKED_STACK_EXHAUSTION=1
#   2. (gone: unshare-memory.py. The memory stays shared, one linear memory
#      for every guest thread.)
#   3. wasm2c -> build/wine/wa.c (~30 MB of C), cc -> wa.o
#   4. gen-bind.py wa.h -> wine_bind.c (QuickJS glue), + wine_env.c,
#      berrry_wasm_atomics.c (the futex table), wasm-rt
#
# Uses the no-tail-call build (wine-assembly.compat.wasm): wasm2c 1.0.37's
# tail-call lowering emits import fallbacks that do not compile.
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
TP="$ROOT/build/third_party"
OUT="$ROOT/build/wine"
WASM="${WINE_WASM:-}"
CC="${CC:-cc}"
OPT="${WINE_OPT:--O2}"
# Variants for the benchmark in docs/berrry-wine.md: WINE_CFLAGS reaches every
# object (e.g. -DWASM_RT_MEMCHECK_BOUNDS_CHECK=1, the only mode a 32-bit host
# such as the Kindle has), WINE_OBJ_DIR keeps their objects apart.
XFLAGS="${WINE_CFLAGS:-}"
OBJ="${WINE_OBJ_DIR:-$OUT}"
QJS_DIR="${QJS_DIR:-$(ls -d "$ROOT"/hosts/kindle/artifacts/quickjs-*/ 2>/dev/null | head -1)}"
mkdir -p "$TP" "$OUT" "$OBJ"

newer() { [ ! -f "$1" ] || [ -n "$(find "$2" -newer "$1" 2>/dev/null | head -1)" ]; }

# 1. toolchain
# The stamp names the patch set: a tree built with fewer patches is rebuilt.
PATCHES="wabt-atomic-wait wabt-shared-simd wabt-memcheck-mask wabt-stack-limit"
if [ ! -x "$TP/wabt/out/wasm2c" ] || [ "$(cat "$TP/wabt/.berrry-patches" 2>/dev/null)" != "$PATCHES" ]; then
  echo "[wine] building wabt 1.0.37 (patched wasm2c)" >&2
  [ -d "$TP/wabt" ] || git clone --quiet --branch 1.0.37 --depth 1 https://github.com/WebAssembly/wabt "$TP/wabt" >&2
  git -C "$TP/wabt" submodule update --init --depth 1 >&2
  for p in $PATCHES; do
    # Skipped when already applied (an older tree with only the first one);
    # one that neither applies nor is applied stops the build.
    if git -C "$TP/wabt" apply --check "$ROOT/tools/wine/patches/$p.patch" 2>/dev/null; then
      git -C "$TP/wabt" apply "$ROOT/tools/wine/patches/$p.patch"
    elif ! git -C "$TP/wabt" apply --reverse --check "$ROOT/tools/wine/patches/$p.patch" 2>/dev/null; then
      echo "[wine] $p.patch does not apply to $TP/wabt (delete the tree to start over)" >&2; exit 1
    fi
  done
  # wasm2c embeds its runtime templates from src/prebuilt/; the SIMD one and
  # the main declarations changed, so regenerate them (ninja does not track
  # the templates).
  cmake -D out="$TP/wabt/src/prebuilt/wasm2c_simd_source_declarations.cc" \
    -D in="$TP/wabt/src/template/wasm2c_simd.declarations.c" \
    -D symbol=s_simd_source_declarations -P "$TP/wabt/scripts/gen-wasm2c-templates.cmake" >&2
  cmake -D out="$TP/wabt/src/prebuilt/wasm2c_source_declarations.cc" \
    -D in="$TP/wabt/src/template/wasm2c.declarations.c" \
    -D symbol=s_source_declarations -P "$TP/wabt/scripts/gen-wasm2c-templates.cmake" >&2
  # wasm2c runs on this machine: never the target CC an iOS/Android caller
  # passes for the guest objects (cmake caches it, so a first build that
  # inherited it stays broken).
  rm -rf "${TP:?}/wabt/out"
  env -u CC -u CXX -u CFLAGS -u CXXFLAGS -u SDKROOT \
  cmake -S "$TP/wabt" -B "$TP/wabt/out" -G Ninja -DCMAKE_BUILD_TYPE=Release \
    -DBUILD_TESTS=OFF -DBUILD_LIBWASM=OFF >"$OUT/wabt-cmake.log" 2>&1
  ninja -C "$TP/wabt/out" wasm2c wasm-objdump wat2wasm >"$OUT/wabt-build.log" 2>&1
  echo "$PATCHES" > "$TP/wabt/.berrry-patches"
  # Regenerate, but let the cmp below keep wa.c when the new wasm2c writes
  # the same bytes (the usual case): its mtime stays, so no host recompiles.
  rm -f "$OUT/wa.c.sha256"
fi
[ -d "$TP/simde" ] || git clone --quiet --branch v0.8.2 --depth 1 https://github.com/simd-everywhere/simde "$TP/simde" >&2
[ -n "$QJS_DIR" ] && [ -f "$QJS_DIR/quickjs.h" ] || { echo "[wine] no QuickJS tree; run hosts/kindle/build-berrry-js-runner.sh host once" >&2; exit 1; }
sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1
}
if [ -z "$WASM" ]; then
  . "$ROOT/tools/wine/wine-assembly.lock"
  WASM="$OUT/cache/$WINE_WASM_SHA256.wasm"
  # A file:// pin is a guest built from source (no deployed site has it
  # yet): build it when this checkout has not.
  case "$WINE_WASM_URL" in
    file://*) [ -f "$WASM" ] || [ -f "${WINE_WASM_URL#file://}" ] || bash "$ROOT/tools/wine/build-guest-wasm.sh" >/dev/null ;;
  esac
  if [ ! -f "$WASM" ]; then
    echo "[wine] fetching guest v$WINE_SITE_VERSION: $WINE_WASM_URL" >&2
    mkdir -p "$OUT/cache"
    curl -fsSL --retry 3 -o "$WASM.part" "$WINE_WASM_URL" || { rm -f "$WASM.part"; echo "[wine] download failed; set WINE_WASM to a local .compat.wasm" >&2; exit 1; }
    got="$(sha256 "$WASM.part")"
    [ "$got" = "$WINE_WASM_SHA256" ] || { rm -f "$WASM.part"; echo "[wine] sha256 mismatch for $WINE_WASM_URL: got $got, lock says $WINE_WASM_SHA256" >&2; exit 1; }
    mv "$WASM.part" "$WASM"
  fi
fi
[ -f "$WASM" ] || { echo "[wine] no $WASM" >&2; exit 1; }
# The GPU stream executor (engine/wine/gps/) is compiled against the wire
# format of the guest it runs, and lib/_wine.js writes guest regions whose
# bases the guest's compiler allocates: a re-pin must regenerate both
# gps_layout.h and os/lib/_wine_regions.js.
( . "$ROOT/tools/wine/wine-assembly.lock"
  grep -q "GPS_LAYOUT_WASM_SHA256 \"$WINE_WASM_SHA256\"" "$ROOT/engine/wine/gps/gps_layout.h" &&
  grep -q "$WINE_WASM_SHA256" "$ROOT/os/lib/_wine_regions.js" ) ||
  { echo "[wine] gps_layout.h / os/lib/_wine_regions.js are stale for the pinned guest: node tools/wine/gen-gps-header.js" >&2; exit 1; }
# Which guest wa.c came from: a switch to another (older) file must rebuild
# even though its mtime is not newer. The stamp, not wa.c, carries the "when":
# an identical regeneration leaves wa.c's mtime alone.
WASM_SHA="$(sha256 "$WASM")"
[ "$(cat "$OUT/wa.c.sha256" 2>/dev/null)" = "$WASM_SHA" ] || rm -f "$OUT/wa.c.sha256"

W2C="$TP/wabt/wasm2c"
INC="-I$W2C -I$TP/simde -I$ROOT/engine/wine -I$OUT -I$QJS_DIR"

# 2-3. guest
if [ ! -f "$OUT/wa.c" ] || newer "$OUT/wa.c.sha256" "$WASM"; then
  echo "[wine] wasm2c" >&2
  # Into a temp dir, then rename: a concurrent target build never reads a
  # half-written wa.c/wa.h. A file wasm2c rewrote byte for byte is dropped
  # instead, so its mtime (and every object built from it) stays valid.
  rm -rf "$OUT/w2c.tmp"; mkdir -p "$OUT/w2c.tmp"
  "$TP/wabt/out/wasm2c" --enable-threads "$WASM" -o "$OUT/w2c.tmp/wa.c" -n wa >"$OUT/w2c.log" 2>&1
  for f in wa.h wa.c; do
    if cmp -s "$OUT/w2c.tmp/$f" "$OUT/$f"; then rm -f "$OUT/w2c.tmp/$f"; else mv "$OUT/w2c.tmp/$f" "$OUT/$f"; fi
  done
  echo "$WASM_SHA" > "$OUT/wa.c.sha256"
fi
if [ "${WINE_GEN_ONLY:-0}" != "1" ] && newer "$OBJ/wa.o" "$OUT/wa.c"; then
  echo "[wine] cc $OPT $XFLAGS wa.c (~40 s at -O2)" >&2
  $CC $OPT $XFLAGS -c "$OUT/wa.c" $INC -include "$ROOT/engine/wine/berrry_wasm_atomics.h" \
    -o "$OBJ/wa.o" >"$OBJ/cc-wa.log" 2>&1
fi

# 4. glue
if newer "$OUT/wine_bind.c" "$OUT/wa.h" || newer "$OUT/wine_bind.c" "$ROOT/tools/wine/gen-bind.py"; then
  python3 -I "$ROOT/tools/wine/gen-bind.py" "$OUT/wa.h" "$OUT/wine_bind.c" >&2
fi
# WINE_GEN_ONLY=1: stop at the generated C (build/wine/wa.c, wine_bind.c) for
# a build system that compiles it itself (hosts/android/jni/Android.mk, the iOS lib).
if [ "${WINE_GEN_ONLY:-0}" = "1" ]; then
  printf '%s\n' "$OUT/wa.c" "$OUT/wine_bind.c"
  exit 0
fi
GPS="$ROOT/engine/wine/gps"
for src in "$OUT/wine_bind.c" "$ROOT/engine/wine/wine_env.c" "$ROOT/engine/wine/wine_threads.c" "$ROOT/engine/wine/wine_audio.c" "$ROOT/engine/wine/wine_fs.c" "$ROOT/engine/wine/berrry_wasm_atomics.c" "$W2C/wasm-rt-impl.c" "$W2C/wasm-rt-mem-impl.c" \
           "$GPS/gps_service.c" "$GPS/gps_exec.c" "$GPS/gps_gles.c" "$GPS/gps_ir_glsl.c" "$GPS/gps_soft.c"; do
  obj="$OBJ/$(basename "$src" .c).o"
  # wa.h too: wine_env.c allocates sizeof(w2c_wa), which changes with the wasm.
  stale=0
  for dep in "$src" "$ROOT/engine/wine/wine_bind.h" "$OUT/wa.h" "$ROOT/engine/berrry_host.h" "$ROOT/engine/midi.h" "$GPS"/*.h; do
    newer "$obj" "$dep" && stale=1
  done
  if [ $stale = 1 ]; then
    $CC -O2 $XFLAGS -c "$src" $INC -o "$obj" >"$OBJ/cc-$(basename "$src" .c).log" 2>&1 ||
      { cat "$OBJ/cc-$(basename "$src" .c).log" >&2; exit 1; }
  fi
  printf '%s\n' "$obj"
done
printf '%s\n' "$OBJ/wa.o"
