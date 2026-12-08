#!/data/data/com.vibe.os/files/usr/bin/bash
# Install the official Claude Code linux-arm64-musl binary on-device
# (Minimal Phone / any aarch64 Android with the Berrry bootstrap).
#
# Claude Code >= 2.1.339 is Bun AOT machine code: there is no JS left for the
# agents/claude-node re-host. This runs the binary itself, through a musl
# loader we build from upstream musl 1.2.5 + agents/claude-musl/musl-ldso-exec.patch,
# with the agents/claude-musl/claude wrapper (proxy, TMPDIR, updater off).
# Nothing Anthropic-owned is redistributed: each user downloads the binary
# from the official release bucket, checked against its manifest sha256.
#
# Usage (on the phone, in Terminal or `vibe-data run --`):
#   bash scripts/install-claude-musl.sh [VERSION]       # default: latest
#   bash scripts/install-claude-musl.sh 2.1.337 --binary /sdcard/Download/claude
#   bash scripts/install-claude-musl.sh --loader /sdcard/Download/ld-musl-claude
#   bash scripts/install-claude-musl.sh 2.1.340 --default  # `claude` runs it too
#   bash scripts/install-claude-musl.sh --no-default        # `claude` = node again
# --default writes $PREFIX/opt/claude-musl/default once --version passes; the
# `claude` Terminal regenerates (hosts/android/jni/pty_android.c) then runs
# claude-musl. CLAUDE_NODE=1 claude forces the node re-host for one run.
# On a dev machine (NDK clang), build only the loader, then adb push it:
#   bash scripts/install-claude-musl.sh --build-loader build/claude-musl/ld-musl-claude
#
# Layout: $PREFIX/opt/claude-musl/{bin/claude = loader, versions/<v>/claude,
# current -> versions/<v>}, $PREFIX/bin/claude-musl -> the wrapper.
# Idempotent; installing another version keeps the old ones (rm them by hand).
# See docs/claude-musl-on-device.md.
set -euo pipefail

BASE=https://downloads.claude.ai/claude-code-releases
MUSL_VER=1.2.5
MUSL_SHA256=a9a118bbe84d8764da0ea0d28b3ab3fae8477fc7e4085d90102b8596fc7c75e4
MUSL_URL="https://musl.libc.org/releases/musl-$MUSL_VER.tar.gz"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PATCH="$REPO/agents/claude-musl/musl-ldso-exec.patch"

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

# build_loader OUT: musl's libc.so is its dynamic loader. Built freestanding
# for aarch64-linux-musl with whatever clang is at hand (bootstrap clang on the
# phone, NDK clang on a Mac); compiler-rt builtins from the Android target.
build_loader() {
  local out="$1" work cc libcc ar ranlib
  work="$(mktemp -d "${TMPDIR:-/tmp}/musl-build.XXXXXX")"
  if [ -n "${CC:-}" ]; then cc="$CC"
  elif [ "$(uname -s)" = Darwin ]; then   # Apple clang has no Android builtins: NDK
    cc="$(ls -d "${ANDROID_NDK_HOME:-$HOME/Library/Android/sdk/ndk/28.0.13004108}"/toolchains/llvm/prebuilt/*/bin/clang 2>/dev/null | tail -1)"
  else cc="$(command -v clang || true)"
  fi
  [ -n "$cc" ] || { echo "ERROR: no clang (set CC=)" >&2; return 1; }
  local bindir; bindir="$(dirname "$(command -v "$cc")")"
  ar="$bindir/llvm-ar";     [ -x "$ar" ] || ar=ar
  ranlib="$bindir/llvm-ranlib"; [ -x "$ranlib" ] || ranlib=ranlib
  libcc="$("$cc" --target=aarch64-linux-android28 -print-libgcc-file-name)"
  [ -f "$libcc" ] || { echo "ERROR: no compiler-rt builtins at $libcc" >&2; return 1; }

  echo "  fetching musl $MUSL_VER"
  curl -fsSL "$MUSL_URL" -o "$work/musl.tgz"
  [ "$(sha256_of "$work/musl.tgz")" = "$MUSL_SHA256" ] || { echo "ERROR: musl tarball sha256 mismatch" >&2; return 1; }
  tar xzf "$work/musl.tgz" -C "$work"
  local src="$work/musl-$MUSL_VER"
  if command -v patch >/dev/null 2>&1; then patch -s -p1 -d "$src" <"$PATCH"
  else (cd "$src" && git apply -p1 "$PATCH"); fi

  echo "  building the loader with $cc"
  (cd "$src" &&
   CC="$cc --target=aarch64-unknown-linux-musl -fuse-ld=lld" AR="$ar" RANLIB="$ranlib" LIBCC="$libcc" \
     ./configure --target=aarch64-linux-musl --disable-static >"$work/configure.log" 2>&1 &&
   make -j"$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 4)" lib/libc.so >"$work/make.log" 2>&1) || {
    echo "ERROR: musl build failed; logs in $work" >&2; return 1; }
  mkdir -p "$(dirname "$out")"
  install -m 0755 "$src/lib/libc.so" "$out"
  rm -rf "$work"
  echo "  loader: $out ($(wc -c <"$out") bytes)"
}

VER="" BIN_SRC="" LOADER_SRC="" MAKE_DEFAULT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --build-loader) build_loader "${2:?--build-loader OUT}"; exit $? ;;
    --binary) BIN_SRC="${2:?}"; shift ;;
    --loader) LOADER_SRC="${2:?}"; shift ;;
    --default) MAKE_DEFAULT=1 ;;
    --no-default) rm -f /data/data/com.vibe.os/files/usr/opt/claude-musl/default
                  echo "claude = node re-host again (claude-musl still installed)"; exit 0 ;;
    -h|--help) sed -n '2,29p' "$0"; exit 0 ;;
    -*) echo "unknown flag: $1" >&2; exit 2 ;;
    *) VER="$1" ;;
  esac
  shift
done

PREFIX=/data/data/com.vibe.os/files/usr
[ -d "$PREFIX" ] || { echo "ERROR: run this on the phone ($PREFIX missing); on a Mac use --build-loader" >&2; exit 2; }
OPT="$PREFIX/opt/claude-musl"
export TMPDIR="${TMPDIR:-$PREFIX/tmp}"; mkdir -p "$TMPDIR" "$OPT/bin" "$OPT/versions"

[ -n "$VER" ] || VER="$(curl -fsSL "$BASE/latest")"
echo "Installing Claude Code $VER (linux-arm64-musl) -> $OPT"

DEST="$OPT/versions/$VER"
mkdir -p "$DEST"
WANT="$(curl -fsSL "$BASE/$VER/manifest.json" | jq -r '.platforms["linux-arm64-musl"].checksum')"
[ -n "$WANT" ] && [ "$WANT" != null ] || { echo "ERROR: no linux-arm64-musl build in the $VER manifest" >&2; exit 1; }
if [ -f "$DEST/claude" ] && [ "$(sha256_of "$DEST/claude")" = "$WANT" ]; then
  echo "  binary already installed"
else
  if [ -n "$BIN_SRC" ]; then cp "$BIN_SRC" "$DEST/claude.part"
  else
    echo "  downloading $BASE/$VER/linux-arm64-musl/claude"
    curl -fL# "$BASE/$VER/linux-arm64-musl/claude" -o "$DEST/claude.part"
  fi
  GOT="$(sha256_of "$DEST/claude.part")"
  [ "$GOT" = "$WANT" ] || { rm -f "$DEST/claude.part"; echo "ERROR: sha256 $GOT != manifest $WANT" >&2; exit 1; }
  chmod 0755 "$DEST/claude.part"; mv "$DEST/claude.part" "$DEST/claude"
fi

if [ -n "$LOADER_SRC" ]; then
  install -m 0755 "$LOADER_SRC" "$OPT/bin/claude"
elif [ ! -x "$OPT/bin/claude" ]; then
  build_loader "$OPT/bin/claude"
fi

ln -sfn "versions/$VER" "$OPT/current"
cp "$REPO/agents/codex/codex-proxy.js" "$OPT/codex-proxy.js"   # fallback copy
cat >"$PREFIX/bin/claude-musl" <<EOF
#!$PREFIX/bin/bash
exec $PREFIX/bin/bash $REPO/agents/claude-musl/claude "\$@"
EOF
chmod 0755 "$PREFIX/bin/claude-musl"

echo
"$PREFIX/bin/claude-musl" --version
if [ -n "$MAKE_DEFAULT" ]; then
  : >"$OPT/default"
  echo "Done: claude and claude-musl both run it (undo: --no-default)."
else
  echo "Done: run  claude-musl  (auth and settings are shared with  claude ; --default makes claude run it)."
fi
