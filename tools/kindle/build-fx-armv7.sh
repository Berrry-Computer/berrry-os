#!/bin/sh
set -eu
set -f

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/tools/kindle/artifacts"
SRC_DIR="${FX_SRC_DIR:-$ARTIFACT_DIR/fx-src}"
OUT_DIR="$ARTIFACT_DIR/fx-armv7"
SRC_URL="${FX_SRC_URL:-https://github.com/vercel-labs/fx.git}"
SRC_REF="${FX_SRC_REF:-v0.4.5}"
EXPECTED_COMMIT="${FX_EXPECTED_COMMIT:-14f00f6be246789496f987317cc5af28b81aad16}"
TARGET="${FX_ZIG_TARGET:-arm-linux-musleabihf}"
ZIG_VERSION="${FX_ZIG_VERSION:-0.16.0}"
PATCH="$ROOT/tools/kindle/fx-armv7.patch"
ANDROID_OUT_DIR="$ARTIFACT_DIR/fx-android-arm64"
ANDROID_TARGET=aarch64-linux-musl
ANDROID_STD_PATCH="$ROOT/tools/kindle/fx-android-zig-std-proxy.patch"
ACTION="${1:-build}"

usage() {
  cat <<EOF
Usage: $0 [fetch|status|build|build-android]

Builds Vercel Fx v0.4.5 for Kindle-class ARMv7 Linux:
  target: $TARGET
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
      echo "aarch64-macos b23d70deaa879b5c2d486ed3316f7eaa53e84acf6fc9cc747de152450d401489"
      ;;
    Darwin:x86_64)
      echo "x86_64-macos 0387557ed1877bc6a2e1802c8391953baddba76081876301c522f52977b52ba7"
      ;;
    Linux:x86_64)
      echo "x86_64-linux 70e49664a74374b48b51e6f3fdfbf437f6395d42509050588bd49abe52ba3d00"
      ;;
    Linux:arm64|Linux:aarch64)
      echo "aarch64-linux ea4b09bfb22ec6f6c6ceac57ab63efb6b46e17ab08d21f69f3a48b38e1534f17"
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
  patched_zig_lib
  mkdir -p "$OUT_DIR"
  (cd "$SRC_DIR" && "$ZIG" build --zig-lib-dir "$android_lib" \
    -Dtarget="$TARGET" -Doptimize=ReleaseSafe)
  cp "$SRC_DIR/zig-out/bin/fx" "$OUT_DIR/fx.tmp"
  chmod 0755 "$OUT_DIR/fx.tmp"
  mv "$OUT_DIR/fx.tmp" "$OUT_DIR/fx"
  print_status
}

# Both targets build against a copy of the Zig std patched to tunnel through
# HTTPS_PROXY. Fx never calls http.Client.initDefaultProxies. Android has no
# resolv.conf or fwmark, and a Kindle without wifi can reach the network over
# USBNet through the dev machine (tools/kindle/usbnet-proxy.sh). Without the
# env var the patch does nothing.
patched_zig_lib() {
  need_tool patch
  zig_lib="$(dirname "$ZIG")/lib"
  android_lib="$ARTIFACT_DIR/zig-lib-android"
  rm -rf "$android_lib"
  cp -R "$zig_lib" "$android_lib"
  patch -s -p2 -d "$android_lib" < "$ANDROID_STD_PATCH"
}

build_fx_android() {
  ensure_zig
  ensure_source
  patched_zig_lib
  mkdir -p "$ANDROID_OUT_DIR"
  (cd "$SRC_DIR" && "$ZIG" build --zig-lib-dir "$android_lib" \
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
