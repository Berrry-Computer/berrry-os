# Sourced by the bare-metal scripts: sets ZIG to a pinned Zig 0.17.0.
#
#   BAREMETAL_ZIG=/path/to/zig   use that binary (must report 0.17.0)
#   otherwise hosts/kindle/artifacts/zig-<platform>-0.17.0/zig, the same pin
#   and layout as hosts/kindle/build-fx-armv7.sh (looked up in this checkout,
#   then in the main checkout of a git worktree), else downloaded from
#   ziglang.org and checked against the sha256 below.
# Expects ROOT (the repo root).

BAREMETAL_ZIG_VERSION=0.17.0

bm_sha256() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{ print $1 }'
  else
    sha256sum "$1" | awk '{ print $1 }'
  fi
}

bm_zig_platform() {
  case "$(uname -s):$(uname -m)" in
    Darwin:arm64|Darwin:aarch64) echo "aarch64-macos b607e9b9234790a008116ae5bdb71c6243b84b9fb42a53a9e70fde41c06c536a" ;;
    Darwin:x86_64) echo "x86_64-macos 4f9a1c5269aa17ebda5e6d3c2b89d6cbf36f7d2b22a0306e9ab98f25f95529c6" ;;
    Linux:x86_64) echo "x86_64-linux 1cbe9df9f27e6b78d14ccbca43b6703a404ef79ef1c463de901d7f088d4e2026" ;;
    Linux:arm64|Linux:aarch64) echo "aarch64-linux 9e8d11661d4ae3bd57702a3832781e23ad151dde5798e16a5ccd503f65234ff8" ;;
    *) echo "no pinned Zig for $(uname -s) $(uname -m); set BAREMETAL_ZIG" >&2; return 1 ;;
  esac
}

bm_ensure_zig() {
  if [ -n "${BAREMETAL_ZIG:-}" ]; then
    ZIG="$BAREMETAL_ZIG"
  else
    info="$(bm_zig_platform)" || return 1
    platform="${info%% *}"
    want_sha="${info#* }"
    name="zig-$platform-$BAREMETAL_ZIG_VERSION"
    art="$ROOT/hosts/kindle/artifacts"
    ZIG="$art/$name/zig"
    if [ ! -x "$ZIG" ]; then
      # A git worktree: reuse the main checkout's already-verified download.
      common="$(git -C "$ROOT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
      if [ -n "$common" ] && [ -x "$(dirname "$common")/hosts/kindle/artifacts/$name/zig" ]; then
        ZIG="$(dirname "$common")/hosts/kindle/artifacts/$name/zig"
      fi
    fi
    if [ ! -x "$ZIG" ]; then
      mkdir -p "$art"
      curl -fL "https://ziglang.org/download/$BAREMETAL_ZIG_VERSION/$name.tar.xz" -o "$art/$name.tar.xz.tmp"
      got_sha="$(bm_sha256 "$art/$name.tar.xz.tmp")"
      if [ "$got_sha" != "$want_sha" ]; then
        echo "Zig checksum mismatch: $got_sha" >&2
        return 1
      fi
      mv "$art/$name.tar.xz.tmp" "$art/$name.tar.xz"
      tar -xJf "$art/$name.tar.xz" -C "$art"
      ZIG="$art/$name/zig"
    fi
  fi
  [ -x "$ZIG" ] || { echo "not executable: $ZIG" >&2; return 1; }
  got="$("$ZIG" version)"
  if [ "$got" != "$BAREMETAL_ZIG_VERSION" ]; then
    echo "Zig $BAREMETAL_ZIG_VERSION required; $ZIG reports $got" >&2
    return 1
  fi
}
