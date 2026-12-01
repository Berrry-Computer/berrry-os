#!/usr/bin/env bash
# One-time bootstrap for an Ascii Box that will build bootstrap-aarch64.tar.gz
# (the Vibe userland tarball). Parallel to box-bootstrap.sh (which is for APK
# builds). Run inside a fresh box (4 vCPU / 8 GB / 80 GB / Ubuntu / x86_64).
#
# After this script succeeds:
#   1. snapshot/fork the box -> save the id as your vibe-packages-base
#   2. update REPO_URL below if vibe-packages lives elsewhere
#   3. drive per-build forks from scripts/box-build-bootstrap.sh
#
# What it installs:
#   - docker (vibe-packages cross-compiles inside termux's docker image)
#   - vibe-packages clone + warm ccache (one cold full build, ~1-2 h on 4 vCPU)
#   - berry-os clone (for scripts/build-bootstrap.sh that assembles the tarball)

set -euo pipefail

# vibe-packages is NOT a separate repo — it's stock termux/termux-packages with
# one line changed in scripts/properties.sh:
#   TERMUX_APP__PACKAGE_NAME="com.vibe.os"   (was com.termux)
# so debs extract under /data/data/com.vibe.os/files/usr/. We clone upstream
# and apply the patch here. See docs/claude-code-on-device.md.
TERMUX_PACKAGES_URL="${TERMUX_PACKAGES_URL:-https://github.com/termux/termux-packages.git}"
TERMUX_PACKAGES_BRANCH="${TERMUX_PACKAGES_BRANCH:-master}"
VIBE_PKG_PREFIX="${VIBE_PKG_PREFIX:-com.vibe.os}"
REPO_URL="${REPO_URL:-https://github.com/Berrry-Computer/berrry-os.git}"
REPO_BRANCH="${REPO_BRANCH:-main}"
SKIP_SEED_BUILD="${SKIP_SEED_BUILD:-0}"

# Packages to seed the ccache with on first build. Override to extend.
# These are the ADDITIONS layered on top of bootstrap-aarch64.tar.gz from the
# existing build server. Don't put bash/coreutils/openssl/etc. here — they're
# already in the bootstrap and rebuilding them risks tripping the known
# termux-am/Gradle SDK-license bug for no win.
SEED_PACKAGES="${SEED_PACKAGES:-jq ripgrep tmux make gh fd tree dnsutils netcat-openbsd rsync android-tools}"

log() { printf '\n=== %s ===\n' "$*"; }

log "apt: base utils (+ docker.io if not already installed)"
sudo DEBIAN_FRONTEND=noninteractive apt-get update -y
APT_PKGS="git curl jq rsync ca-certificates tmux"
if ! command -v docker >/dev/null 2>&1; then
  APT_PKGS="$APT_PKGS docker.io"
fi
# shellcheck disable=SC2086
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y $APT_PKGS
sudo systemctl enable --now docker 2>/dev/null || true
sudo usermod -aG docker "$USER" 2>/dev/null || true
# usermod takes effect on next login. For this session, use sudo for docker.

log "clone termux-packages from $TERMUX_PACKAGES_URL -> ~/work/vibe-packages"
mkdir -p "$HOME/work"
cd "$HOME/work"
if [ ! -d vibe-packages ]; then
  git clone --depth 1 --branch "$TERMUX_PACKAGES_BRANCH" \
    "$TERMUX_PACKAGES_URL" vibe-packages
fi

log "patch scripts/properties.sh: TERMUX_APP__PACKAGE_NAME=$VIBE_PKG_PREFIX"
cd "$HOME/work/vibe-packages"
# Idempotent: sed only rewrites if value differs.
sed -i "s|^TERMUX_APP__PACKAGE_NAME=.*|TERMUX_APP__PACKAGE_NAME=\"$VIBE_PKG_PREFIX\"|" \
  scripts/properties.sh
grep '^TERMUX_APP__PACKAGE_NAME=' scripts/properties.sh

log "patch packages/tmux/build.sh: use release tarball + handle no-autogen"
# Upstream recipe fetches the github auto-archive (SHA can drift) and
# unconditionally runs ./autogen.sh, which the maintainer-uploaded release
# tarball does not ship. Switch to the release asset (stable SHA) and make
# the autogen call conditional + touch the pre-bootstrapped autotools files
# so make doesn't try to re-aclocal after our configure.ac patch.
TMUX_BS="$HOME/work/vibe-packages/packages/tmux/build.sh"
# The SHA is the release asset's for whatever version the recipe is at (a
# pinned SHA broke when upstream moved tmux to 3.8). Hash it here, once.
TMUX_VER="$(sed -n 's/^TERMUX_PKG_VERSION=//p' "$TMUX_BS" | tr -d '"' | head -1)"
TMUX_SHA="$(curl -fsSL "https://github.com/tmux/tmux/releases/download/$TMUX_VER/tmux-$TMUX_VER.tar.gz" | sha256sum | cut -d' ' -f1)"
[ -n "$TMUX_VER" ] && [ "$TMUX_SHA" != "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" ] \
  || { echo "could not fetch the tmux $TMUX_VER release tarball"; exit 2; }
sed -i \
  -e "s|^TERMUX_PKG_SRCURL=.*|TERMUX_PKG_SRCURL=https://github.com/tmux/tmux/releases/download/\${TERMUX_PKG_VERSION}/tmux-\${TERMUX_PKG_VERSION}.tar.gz|" \
  -e "s|^TERMUX_PKG_SHA256=.*|TERMUX_PKG_SHA256=$TMUX_SHA|" \
  "$TMUX_BS"
# node is preinstalled on Ascii Boxes (docs/ascii-box-builds.md).
node - "$TMUX_BS" <<'JS'
const fs = require("fs");
const p = process.argv[2];
const s = fs.readFileSync(p, "utf8");
const old = "\t./autogen.sh";
const nu = "\tif [ -x ./autogen.sh ]; then\n" +
  "\t\t./autogen.sh\n" +
  "\telse\n" +
  "\t\t# release tarball already ships bootstrapped autotools files;\n" +
  "\t\t# our configure.ac.patch left them stale-looking, push mtime\n" +
  "\t\t# forward so make does not try to rerun aclocal/automake.\n" +
  "\t\ttouch aclocal.m4 configure Makefile.in 2>/dev/null || true\n" +
  "\tfi";
if (s.includes(old)) {
  const i = s.indexOf(old);  // first occurrence only, like str.replace(.., 1)
  fs.writeFileSync(p, s.slice(0, i) + nu + s.slice(i + old.length));
  console.log("patched tmux build.sh autogen guard");
} else {
  console.log("tmux build.sh autogen guard already applied, skipping");
}
JS
grep -E '^(TERMUX_PKG_SRCURL|TERMUX_PKG_SHA256)=' "$TMUX_BS"

log "clone berry-os (for scripts/build-bootstrap.sh)"
cd "$HOME/work"
if [ ! -d berry-os ]; then
  git clone --depth 1 --branch "$REPO_BRANCH" "$REPO_URL" berry-os 2>/dev/null \
    || echo "berry-os clone failed (private?). Push it up before per-build runs."
fi

log "pull termux build docker image (~2 GB)"
cd "$HOME/work/vibe-packages"
# run-docker.sh pulls the image on first use; do it now so it's in the snapshot.
./scripts/run-docker.sh true 2>&1 | tail -5 || {
  echo "docker image pull failed — check ./scripts/run-docker.sh"
  exit 2
}

if [ "$SKIP_SEED_BUILD" = "1" ]; then
  log "SKIP_SEED_BUILD=1 — leaving ccache cold (snapshot will be smaller but"
  log "first per-build fork pays the ~1-2 h cold-build cost instead)"
else
  log "seed build: $SEED_PACKAGES"
  cd "$HOME/work/vibe-packages"
  # Per-package loop — one failure (e.g. a transitive termux-am Gradle dep
  # tripping on the SDK platform-33 license bug) shouldn't kill the batch.
  # Each package gets its own log line so progress is visible in real time.
  FAILED=""
  for pkg in $SEED_PACKAGES; do
    log "building $pkg"
    if ./scripts/run-docker.sh ./build-package.sh -a aarch64 "$pkg" 2>&1 \
        | tail -20; then
      echo "  $pkg OK"
    else
      echo "  $pkg FAILED — continuing"
      FAILED="$FAILED $pkg"
    fi
  done
  log "seed build complete; output:"
  # head closes the pipe early: under pipefail that SIGPIPE (141) ended the run.
  ls -la output/ | head -30 || true
  if [ -n "$FAILED" ]; then
    log "FAILED packages:$FAILED"
  fi
fi

log "persist env for future ssh sessions"
cat >> "$HOME/.bashrc" <<'EOF'

# --- vibe-packages build env (added by box-bootstrap-pkgs.sh) ---
export VIBE_PACKAGES_DIR="$HOME/work/vibe-packages"
export BERRY_OS_DIR="$HOME/work/berry-os"
# --- end vibe-packages build env ---
EOF

log "bootstrap complete"
df -h /
echo
echo "Toolchain ready at:"
echo "  vibe-packages = $HOME/work/vibe-packages"
echo "  berry-os      = $HOME/work/berry-os"
echo "  docker image  = (pulled, in snapshot)"
echo
echo "Next steps:"
echo "  1. snapshot/fork this box; save fork id as BOX_PKGS_BASE_ID"
echo "  2. stop the original (or DELETE it; bootstrap is ~30 min cold reseed)"
echo "  3. from phone/laptop: scripts/box-build-bootstrap.sh"
