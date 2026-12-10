#!/bin/sh
set -eu
set -f

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/hosts/kindle/artifacts"
SRC_DIR="${FX_SRC_DIR:-$ARTIFACT_DIR/fx-src}"
OUT_DIR="$ARTIFACT_DIR/fx-armv7"
SRC_URL="${FX_SRC_URL:-https://github.com/vercel-labs/fx.git}"
SRC_REF="${FX_SRC_REF:-v0.0.20}"
EXPECTED_COMMIT="${FX_EXPECTED_COMMIT:-1da8221cafc4df7893d5afd78ede6b93f1413837}"
TARGET="${FX_ZIG_TARGET:-arm-linux-musleabihf}"
ZIG_VERSION="${FX_ZIG_VERSION:-0.17.1}"
PATCH="$ROOT/hosts/kindle/fx-armv7.patch"
ANDROID_OUT_DIR="$ARTIFACT_DIR/fx-android-arm64"
ANDROID_TARGET=aarch64-linux-musl
ANDROID_STD_PATCH="$ROOT/hosts/kindle/fx-android-zig-std-proxy.patch"
ARMV7_STD_PATCH="$ROOT/hosts/kindle/fx-armv7-zig-std-atomic64.patch"
ACTION="${1:-build}"

usage() {
  cat <<EOF
Usage: $0 [fetch|status|build|build-android]

Builds Vercel Fx $SRC_REF for Kindle-class ARMv7 Linux:
  target: $TARGET, against a Zig std copy with fx-android-zig-std-proxy.patch
          and fx-armv7-zig-std-atomic64.patch
  source: $SRC_DIR
  output: $OUT_DIR/fx

build-android builds the same source for the Android phones instead:
  target: $ANDROID_TARGET, against a copy of the Zig std patched to honor
          HTTPS_PROXY (fx-android-zig-std-proxy.patch; see docs/fx-on-device.md)
  output: $ANDROID_OUT_DIR/fx

Environment:
  FX_SRC_URL          Default: $SRC_URL
  FX_SRC_REF          Default: $SRC_REF
  FX_EXPECTED_COMMIT  Default: $EXPECTED_COMMIT
  FX_SRC_DIR          Default: $SRC_DIR
  FX_ZIG              Override the Zig executable.
  FX_ZIG_VERSION      Default: $ZIG_VERSION
  FX_ZIG_TARGET       Default: $TARGET
EOF
}

die() {
  echo "build-fx-armv7: $*" >&2
  exit 1
}

need_tool() {
  command -v "$1" >/dev/null 2>&1 || die "missing required tool: $1"
}

sha256_file() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{ print $1 }'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{ print $1 }'
  else
    die "missing shasum or sha256sum"
  fi
}

zig_platform() {
  os="$(uname -s)"
  arch="$(uname -m)"
  case "$os:$arch" in
    Darwin:arm64|Darwin:aarch64)
      echo "aarch64-macos 75f1bc7a1e9852f17ec9a0c1895f767c4ec56d46bc8a834920eece1d0359dd8d"
      ;;
    Darwin:x86_64)
      echo "x86_64-macos 9af07b20319fbd0c92ee46ad23e81d6a782b1aaea2cfb8dcbff35f1d2c7ddbb7"
      ;;
    Linux:x86_64)
      echo "x86_64-linux 3581863e3cbcfd0fce0efc682ce7e9e93da96668a977791d356a26d2a7e9b17a"
      ;;
    Linux:arm64|Linux:aarch64)
      echo "aarch64-linux a1546d5646eb184437918d6635ca6b762a0e889eac09cef720ee7a1ed3fe7795"
      ;;
    *)
      die "no pinned Zig download for $os $arch; set FX_ZIG"
      ;;
  esac
}

ensure_zig() {
  if [ -n "${FX_ZIG:-}" ]; then
    [ -x "$FX_ZIG" ] || die "FX_ZIG is not executable: $FX_ZIG"
    ZIG="$FX_ZIG"
  else
    platform_info="$(zig_platform)"
    platform="${platform_info%% *}"
    expected_sha="${platform_info#* }"
    zig_root="$ARTIFACT_DIR/zig-$platform-$ZIG_VERSION"
    ZIG="$zig_root/zig"
    if [ ! -x "$ZIG" ]; then
      need_tool curl
      need_tool tar
      archive="$ARTIFACT_DIR/zig-$platform-$ZIG_VERSION.tar.xz"
      url="https://ziglang.org/download/$ZIG_VERSION/zig-$platform-$ZIG_VERSION.tar.xz"
      mkdir -p "$ARTIFACT_DIR"
      curl -fL "$url" -o "$archive.tmp"
      actual_sha="$(sha256_file "$archive.tmp")"
      [ "$actual_sha" = "$expected_sha" ] || die "Zig checksum mismatch: $actual_sha"
      mv "$archive.tmp" "$archive"
      tar -xJf "$archive" -C "$ARTIFACT_DIR"
    fi
  fi
  actual_version="$($ZIG version)"
  [ "$actual_version" = "$ZIG_VERSION" ] || \
    die "Zig $ZIG_VERSION required; $ZIG reports $actual_version"
}

remove_known_patch() {
  if git -C "$SRC_DIR" apply --reverse --check "$PATCH" >/dev/null 2>&1; then
    git -C "$SRC_DIR" apply --reverse "$PATCH"
  fi
}

ensure_source() {
  need_tool git
  [ -f "$PATCH" ] || die "missing Fx ARMv7 patch: $PATCH"
  mkdir -p "$ARTIFACT_DIR"

  if [ -d "$SRC_DIR/.git" ]; then
    remove_known_patch
    if ! git -C "$SRC_DIR" diff --quiet || ! git -C "$SRC_DIR" diff --cached --quiet; then
      die "Fx source has changes other than the known ARMv7 patch: $SRC_DIR"
    fi
  else
    git clone --filter=blob:none --no-checkout "$SRC_URL" "$SRC_DIR"
  fi

  git -C "$SRC_DIR" fetch --depth=1 origin "$SRC_REF"
  fetched="$(git -C "$SRC_DIR" rev-parse FETCH_HEAD)"
  [ "$fetched" = "$EXPECTED_COMMIT" ] || \
    die "ref $SRC_REF resolved to $fetched, expected $EXPECTED_COMMIT"
  git -C "$SRC_DIR" checkout --detach FETCH_HEAD
  git -C "$SRC_DIR" apply --check "$PATCH"
  git -C "$SRC_DIR" apply "$PATCH"
}

print_status() {
  if [ -d "$SRC_DIR/.git" ]; then
    echo "source=$SRC_DIR"
    echo "commit=$(git -C "$SRC_DIR" rev-parse HEAD)"
    if git -C "$SRC_DIR" apply --reverse --check "$PATCH" >/dev/null 2>&1; then
      echo "armv7_patch=applied"
    else
      echo "armv7_patch=not-applied"
    fi
  else
    echo "source=missing"
  fi
  echo "ref=$SRC_REF"
  echo "target=$TARGET"
  echo "zig=$ZIG_VERSION"
  if [ -f "$OUT_DIR/fx" ]; then
    ls -lh "$OUT_DIR/fx" 2>/dev/null || ls -l "$OUT_DIR/fx"
    file "$OUT_DIR/fx" 2>/dev/null || true
    echo "sha256=$(sha256_file "$OUT_DIR/fx")"
  else
    echo "binary=missing"
  fi
}

build_fx() {
  ensure_zig
  ensure_source
  patched_zig_lib "$ARMV7_STD_PATCH"
  mkdir -p "$OUT_DIR"
  (cd "$SRC_DIR" && ZIG_LIB_DIR="$android_lib" "$ZIG" build \
    -Dtarget="$TARGET" -Doptimize=ReleaseSafe)
  cp "$SRC_DIR/zig-out/bin/fx" "$OUT_DIR/fx.tmp"
  chmod 0755 "$OUT_DIR/fx.tmp"
  mv "$OUT_DIR/fx.tmp" "$OUT_DIR/fx"
  print_status
}

# Both targets build against a copy of the Zig std patched to tunnel through
# HTTPS_PROXY. Fx never calls http.Client.initDefaultProxies. Android has no
# resolv.conf or fwmark, and a Kindle without wifi can reach the network over
# USBNet through the dev machine (hosts/kindle/usbnet-proxy.sh). Without the
# env var the patch does nothing. An optional argument names one more std
# patch: the ARMv7 build adds fx-armv7-zig-std-atomic64.patch (lock-backed
# std.atomic.Value for 64-bit values on 32-bit ARM).
patched_zig_lib() {
  need_tool patch
  zig_lib="$(dirname "$ZIG")/lib"
  android_lib="$ARTIFACT_DIR/zig-lib-android"
  rm -rf "$android_lib"
  cp -R "$zig_lib" "$android_lib"
  patch -s -p2 -d "$android_lib" < "$ANDROID_STD_PATCH"
  if [ -n "${1:-}" ]; then
    patch -s -p2 -d "$android_lib" < "$1"
  fi
}

build_fx_android() {
  ensure_zig
  ensure_source
  patched_zig_lib
  mkdir -p "$ANDROID_OUT_DIR"
  (cd "$SRC_DIR" && ZIG_LIB_DIR="$android_lib" "$ZIG" build \
    -Dtarget="$ANDROID_TARGET" -Doptimize=ReleaseSafe)
  cp "$SRC_DIR/zig-out/bin/fx" "$ANDROID_OUT_DIR/fx.tmp"
  chmod 0755 "$ANDROID_OUT_DIR/fx.tmp"
  mv "$ANDROID_OUT_DIR/fx.tmp" "$ANDROID_OUT_DIR/fx"
  file "$ANDROID_OUT_DIR/fx" 2>/dev/null || true
  echo "sha256=$(sha256_file "$ANDROID_OUT_DIR/fx")"
}

case "$ACTION" in
  fetch)
    ensure_source
    print_status
    ;;
  status)
    print_status
    ;;
  build)
    build_fx
    ;;
  build-android)
    build_fx_android
    ;;
  -h|--help|help)
    usage
    ;;
  *)
    usage >&2
    die "unknown action: $ACTION"
    ;;
esac
