#!/bin/sh
set -eu
set -f

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/hosts/kindle/artifacts"
SRC_DIR="${CODEX_SRC_DIR:-$ARTIFACT_DIR/codex-src}"
OUT_DIR="$ARTIFACT_DIR/codex-armv7"
SUPPORT_LIB_DIR="$ARTIFACT_DIR/codex-armv7-support/lib"
SRC_URL="${CODEX_SRC_URL:-https://github.com/openai/codex.git}"
SRC_REF="${CODEX_SRC_REF:-rust-v0.164.0}"
RUST_TOOLCHAIN="${CODEX_RUST_TOOLCHAIN:-1.95.0}"
TARGET="${CODEX_RUST_TARGET:-armv7-unknown-linux-musleabihf}"
LINKER="$ROOT/hosts/kindle/zigcc-armv7-musleabihf.sh"
AR="$ROOT/hosts/kindle/zigar.sh"
RANLIB="$ROOT/hosts/kindle/zigranlib.sh"
PATCH="$ROOT/hosts/kindle/codex-armv7-build.patch"
LINUX_SANDBOX_PATCH="$ROOT/hosts/kindle/codex-armv7-linux-sandbox.patch"
PAGABLE_VERSION="0.4.1"
PAGABLE_PATCH="$ROOT/hosts/kindle/pagable-armv7-size.patch"
PAGABLE_DIR="$SRC_DIR/codex-rs/.codex-armv7/pagable-$PAGABLE_VERSION"
ACTION="${1:-build}"

usage() {
  cat <<EOF
Usage: $0 [fetch|status|build]

Builds the upstream OpenAI Codex CLI for Kindle-class ARMv7 Linux:
  target: $TARGET
  source: $SRC_DIR
  output: $OUT_DIR/codex

Environment:
  CODEX_SRC_URL          Default: $SRC_URL
  CODEX_SRC_REF          Default: $SRC_REF
  CODEX_SRC_DIR          Default: $SRC_DIR
  CODEX_RUST_TOOLCHAIN   Default: $RUST_TOOLCHAIN
  CODEX_RUST_TARGET      Default: $TARGET
  CODEX_SKIP_BWRAP_BUILD Default: 1
  CODEX_RELEASE_LTO      Default: false
  CODEX_RELEASE_CODEGEN_UNITS
                           Default: 16
  CODEX_STRIP            Default: 1
EOF
}

die() {
  echo "build-codex-armv7: $*" >&2
  exit 1
}

need_tool() {
  command -v "$1" >/dev/null 2>&1 || die "missing required tool: $1"
}

find_pagable_source() {
  cargo_home="${CARGO_HOME:-$HOME/.cargo}"
  [ -d "$cargo_home/registry/src" ] || return 1
  find "$cargo_home/registry/src" -path "*/pagable-$PAGABLE_VERSION" -type d -print -quit
}

ensure_openssl_patch() {
  core_manifest="$SRC_DIR/codex-rs/core/Cargo.toml"
  if grep -F '[target.armv7-unknown-linux-musleabihf.dependencies]' "$core_manifest" >/dev/null 2>&1; then
    return 0
  fi
  if [ -f "$PATCH" ] && git -C "$SRC_DIR" apply --check "$PATCH" >/dev/null 2>&1; then
    git -C "$SRC_DIR" apply "$PATCH"
    return 0
  fi
  tmp="$core_manifest.tmp.$$"
  awk '
    { print }
    $0 == "[target.aarch64-unknown-linux-musl.dependencies]" { in_aarch64_musl = 1; next }
    in_aarch64_musl && $0 ~ /^openssl-sys = / {
      print ""
      print "# Build OpenSSL from source for Kindle ARMv7 musl builds."
      print "[target.armv7-unknown-linux-musleabihf.dependencies]"
      print "openssl-sys = { workspace = true, features = [\"vendored\"] }"
      in_aarch64_musl = 0
    }
  ' "$core_manifest" > "$tmp"
  mv "$tmp" "$core_manifest"
}

ensure_pagable_patch() {
  if [ "$TARGET" != "armv7-unknown-linux-musleabihf" ]; then
    return 0
  fi
  need_tool find
  need_tool patch

  if [ ! -f "$PAGABLE_DIR/Cargo.toml" ]; then
    src="$(find_pagable_source || true)"
    if [ -z "$src" ]; then
      (cd "$SRC_DIR/codex-rs" && cargo +"$RUST_TOOLCHAIN" fetch --target "$TARGET")
      src="$(find_pagable_source || true)"
    fi
    [ -n "$src" ] || die "could not locate pagable-$PAGABLE_VERSION in Cargo registry"
    mkdir -p "$(dirname "$PAGABLE_DIR")"
    rm -rf "$PAGABLE_DIR.tmp"
    cp -R "$src" "$PAGABLE_DIR.tmp"
    mv "$PAGABLE_DIR.tmp" "$PAGABLE_DIR"
  fi

  if ! grep -F 'target_arch = "arm"' "$PAGABLE_DIR/src/pagable_arc.rs" >/dev/null 2>&1; then
    [ -f "$PAGABLE_PATCH" ] || die "missing pagable patch: $PAGABLE_PATCH"
    (cd "$PAGABLE_DIR" && patch -p0 < "$PAGABLE_PATCH")
  fi

  manifest="$SRC_DIR/codex-rs/Cargo.toml"
  if ! grep -F 'pagable = { path = ".codex-armv7/pagable-0.4.1" }' "$manifest" >/dev/null 2>&1; then
    tmp="$manifest.tmp.$$"
    awk '
      { print }
      $0 == "[patch.crates-io]" {
        print "pagable = { path = \".codex-armv7/pagable-0.4.1\" }"
        print ""
      }
    ' "$manifest" > "$tmp"
    mv "$tmp" "$manifest"
  fi
}

ensure_linux_sandbox_patch() {
  if [ "$TARGET" != "armv7-unknown-linux-musleabihf" ]; then
    return 0
  fi
  sandbox_file="$SRC_DIR/codex-rs/linux-sandbox/src/seccomp.rs"
  if grep -F 'fn syscall_nr' "$sandbox_file" >/dev/null 2>&1; then
    return 0
  fi
  [ -f "$LINUX_SANDBOX_PATCH" ] || die "missing Codex linux-sandbox patch: $LINUX_SANDBOX_PATCH"
  (cd "$SRC_DIR/codex-rs" && patch -p0 < "$LINUX_SANDBOX_PATCH")
}

ensure_support_libs() {
  if [ "$TARGET" != "armv7-unknown-linux-musleabihf" ]; then
    return 0
  fi

  mkdir -p "$SUPPORT_LIB_DIR"
  if [ ! -f "$SUPPORT_LIB_DIR/libatomic.a" ]; then
    "$AR" crs "$SUPPORT_LIB_DIR/libatomic.a"
  fi
}

append_rustflag() {
  flag="$1"
  case " ${RUSTFLAGS:-} " in
    *" $flag "*) ;;
    *) export RUSTFLAGS="${RUSTFLAGS:+$RUSTFLAGS }$flag" ;;
  esac
}

ensure_source() {
  mkdir -p "$ARTIFACT_DIR"
  if [ -d "$SRC_DIR/.git" ]; then
    git -C "$SRC_DIR" fetch --depth=1 origin "$SRC_REF"
  else
    git clone --depth=1 --filter=blob:none "$SRC_URL" "$SRC_DIR"
    git -C "$SRC_DIR" fetch --depth=1 origin "$SRC_REF"
  fi
  git -C "$SRC_DIR" checkout --detach FETCH_HEAD
  ensure_openssl_patch
  ensure_linux_sandbox_patch
  ensure_pagable_patch
}

print_status() {
  if [ -d "$SRC_DIR/.git" ]; then
    echo "source=$SRC_DIR"
    echo "commit=$(git -C "$SRC_DIR" rev-parse --short HEAD)"
  else
    echo "source=missing"
  fi
  echo "target=$TARGET"
  echo "toolchain=$RUST_TOOLCHAIN"
  if [ -d "$SUPPORT_LIB_DIR" ]; then
    echo "support_lib_dir=$SUPPORT_LIB_DIR"
  fi
  if [ -f "$OUT_DIR/codex" ]; then
    ls -lh "$OUT_DIR/codex" 2>/dev/null || ls -l "$OUT_DIR/codex"
    file "$OUT_DIR/codex" 2>/dev/null || true
  else
    echo "binary=missing"
  fi
}

build_codex() {
  need_tool git
  need_tool rustup
  need_tool cargo
  need_tool zig

  ensure_source
  rustup target add --toolchain "$RUST_TOOLCHAIN" "$TARGET"
  ensure_support_libs

  mkdir -p "$OUT_DIR"
  cd "$SRC_DIR/codex-rs"

  export CODEX_SKIP_BWRAP_BUILD="${CODEX_SKIP_BWRAP_BUILD:-1}"
  export CARGO_TARGET_ARMV7_UNKNOWN_LINUX_MUSLEABIHF_LINKER="$LINKER"
  export CC_armv7_unknown_linux_musleabihf="$LINKER"
  export AR_armv7_unknown_linux_musleabihf="$AR"
  export RANLIB_armv7_unknown_linux_musleabihf="$RANLIB"
  export TARGET_RANLIB="$RANLIB"
  export CARGO_PROFILE_RELEASE_LTO="${CODEX_RELEASE_LTO:-false}"
  export CARGO_PROFILE_RELEASE_CODEGEN_UNITS="${CODEX_RELEASE_CODEGEN_UNITS:-16}"
  export CARGO_PROFILE_RELEASE_DEBUG="${CODEX_RELEASE_DEBUG:-0}"
  if [ "$TARGET" = "armv7-unknown-linux-musleabihf" ]; then
    append_rustflag "-L native=$SUPPORT_LIB_DIR"
  fi

  cargo +"$RUST_TOOLCHAIN" build \
    --release \
    --target "$TARGET" \
    -p codex-cli \
    --bin codex

  cp "$SRC_DIR/codex-rs/target/$TARGET/release/codex" "$OUT_DIR/codex"
  if [ "${CODEX_STRIP:-1}" != "0" ]; then
    tmp="$OUT_DIR/codex.stripped.$$"
    zig objcopy --strip-all "$OUT_DIR/codex" "$tmp"
    mv "$tmp" "$OUT_DIR/codex"
  fi
  file "$OUT_DIR/codex" 2>/dev/null || true
  ls -lh "$OUT_DIR/codex" 2>/dev/null || ls -l "$OUT_DIR/codex"
}

case "$ACTION" in
  fetch)
    need_tool git
    ensure_source
    print_status
    ;;
  status)
    print_status
    ;;
  build)
    build_codex
    ;;
  -h|--help|help)
    usage
    ;;
  *)
    usage >&2
    die "unknown action: $ACTION"
    ;;
esac
