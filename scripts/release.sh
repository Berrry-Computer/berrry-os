#!/usr/bin/env bash
# release.sh — cut a GitHub release: signed APK + widget payload + manifest.
#
# A phone needs three things, and an APK alone is only the first:
#   1. the APK            native core (C + QuickJS)
#   2. the widget payload /sdcard/berry-os/vibe — every app is a JS file there
#   3. the bootstrap      $PREFIX userland (bash, git, node) for Terminal/agents
#
# This publishes 1 and 2 on every release. The bootstrap is ~600 MB and changes
# rarely, so it lives under its own permanent tag and is refreshed with
# --bootstrap only when it actually changed.
#
# Usage:
#   scripts/release.sh                       # build + publish a release
#   scripts/release.sh --draft               # publish as a draft first
#   scripts/release.sh --bootstrap           # also refresh the bootstrap tag
#   scripts/release.sh --dry-run             # build artifacts, publish nothing
#   scripts/release.sh --box                 # build on the Ascii Box, then publish
#   scripts/release.sh --skip-build          # publish artifacts already in build/
#                                            # (e.g. produced by box-build.sh,
#                                            #  which signs with the keystore
#                                            #  kept on the build box)
#
# Signing:
#   KEYSTORE_PATH / KEYSTORE_PASS / KEY_ALIAS must point at the release key.
#   Android identifies an app by its signature: a release signed with a
#   different key than the one already on a device cannot upgrade it, only
#   replace it (which means uninstall — and uninstalling takes the entire
#   on-device userland with it). --debug-key exists for testing installs on a
#   fresh device and must never be used for a published release.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

REPO="${REPO:-Strawberry-Computer/berrry-os}"
BOOTSTRAP_TAG="${BOOTSTRAP_TAG:-bootstrap}"
BOOTSTRAP_SRC="${BOOTSTRAP_SRC:-build/bootstrap-aarch64.tar.gz}"

DRAFT=0; DRY=0; WITH_BOOTSTRAP=0; DEBUG_KEY=0; SKIP_BUILD=0; BOX=0
for arg in "$@"; do
  case "$arg" in
    --draft)      DRAFT=1 ;;
    --dry-run)    DRY=1 ;;
    --bootstrap)  WITH_BOOTSTRAP=1 ;;
    --debug-key)  DEBUG_KEY=1 ;;
    --skip-build) SKIP_BUILD=1 ;;
    --box)        BOX=1 ;;
    -h|--help)    sed -n '2,30p' "$0"; exit 0 ;;
    *) echo "unknown flag: $arg" >&2; exit 2 ;;
  esac
done

log() { printf '\n=== %s ===\n' "$*"; }

VERSION_CODE="$(git rev-list --count HEAD)"
VERSION_NAME="$(git describe --tags --always)"
TAG="v$VERSION_CODE"
APK="vibe-os-$VERSION_CODE.apk"
PAYLOAD="berrry-payload-$VERSION_CODE.tar.gz"
URL_BASE="https://github.com/$REPO/releases/download/$TAG"

if [ "$SKIP_BUILD" = 1 ] || [ "$BOX" = 1 ]; then
  :  # signing happens on the build box, with the key that lives there
elif [ "$DEBUG_KEY" = 1 ]; then
  echo "WARNING: signing with the local debug key — testing only, never publish." >&2
elif [ -z "${KEYSTORE_PATH:-}" ]; then
  echo "KEYSTORE_PATH is not set. Export the release keystore:" >&2
  echo "  export KEYSTORE_PATH=... KEYSTORE_PASS=... KEY_ALIAS=vibe-release" >&2
  echo "or pass --debug-key to build an unpublishable test APK." >&2
  exit 2
fi

if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "WARNING: tree is dirty; $VERSION_NAME will not describe what shipped." >&2
fi

log "version $VERSION_CODE ($VERSION_NAME) -> tag $TAG"

# --- 1. APK + updater manifest -------------------------------------------
if [ "$BOX" = 1 ]; then
  # Build where the toolchain and the signing key already live. box-rebuild.sh
  # rsyncs a clean export of HEAD to a long-running box, builds there, and
  # pulls the APK back. It defaults to on-device paths, so point it at this
  # checkout and this machine's ssh key.
  # Same config files box-rebuild.sh reads, so a machine set up for box builds
  # needs nothing extra here.
  for d in "$HOME" /data/data/com.vibe.os/files/home; do
    [ -f "$d/.box-env" ] && . "$d/.box-env"
    [ -f "$d/.box-scratch/box-ids" ] && . "$d/.box-scratch/box-ids"
  done
  : "${BOX_API_KEY:?set BOX_API_KEY (or write ~/.box-env)}"
  : "${BOX_BUILD_ID:?set BOX_BUILD_ID (or write ~/.box-scratch/box-ids)}"
  log "build on Ascii Box $BOX_BUILD_ID"
  REPO_DIR="$ROOT" \
  APK_DEST="$ROOT/build/$APK" \
  BOX_SSH_KEY="${BOX_SSH_KEY:-$HOME/.ssh/id_ed25519}" \
  VERSION_CODE="$VERSION_CODE" \
  VERSION_NAME="$VERSION_NAME" \
    bash scripts/box-rebuild.sh

  # box-rebuild runs plain `make apk`, so write the updater manifest here.
  SHA="$(shasum -a 256 "build/$APK" | cut -d' ' -f1)"
  printf '{\n  "versionCode": %s,\n  "versionName": "%s",\n  "url": "%s/%s",\n  "sha256": "%s",\n  "minSupportedVersionCode": 1,\n  "rolloutPercent": 100\n}\n' \
    "$VERSION_CODE" "$VERSION_NAME" "$URL_BASE" "$APK" "$SHA" > build/vibe-latest.json
  cat build/vibe-latest.json
elif [ "$SKIP_BUILD" = 1 ]; then
  log "using prebuilt build/$APK"
  for f in "build/$APK" build/vibe-latest.json; do
    [ -f "$f" ] || { echo "missing $f — build it first, or drop --skip-build" >&2; exit 2; }
  done
else
log "build APK"
MAKE_ARGS=(apk-release
  VERSION_CODE="$VERSION_CODE"
  VERSION_NAME="$VERSION_NAME"
  MANIFEST_URL_BASE="$URL_BASE")
if [ "$DEBUG_KEY" != 1 ]; then
  MAKE_ARGS+=(KEYSTORE_PATH="$KEYSTORE_PATH"
              KEYSTORE_PASS="${KEYSTORE_PASS:?set KEYSTORE_PASS}"
              KEY_ALIAS="${KEY_ALIAS:-vibe-release}")
fi
make "${MAKE_ARGS[@]}"
fi

# --- 2. Widget payload ----------------------------------------------------
# Mirrors `make push`: everything the app reads from /sdcard/berry-os/vibe.
# Deliberately excludes vibe/data — that is where a device keeps user content,
# and an upgrade must not overwrite it.
log "assemble widget payload"
bash scripts/fetch-fonts.sh >/dev/null

STAGE="$(mktemp -d)"; trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/vibe/fonts" "$STAGE/vibe/data/services"
# Stage the committed tree, not the working copy: the platform dir accumulates
# runtime data the host runner and the on-device app write (data/cache,
# data/notes, .agent-handoff.json, ...). Those are gitignored, so a git export
# leaves them out, and the payload then describes exactly what $VERSION_NAME says.
git archive --format=tar HEAD vibe/android | tar x -C "$STAGE"
cp vibe/fonts/* "$STAGE/vibe/fonts/" 2>/dev/null || true
cp vibe/*.css "$STAGE/vibe/" 2>/dev/null || true
if [ -d vibe/claude-node ]; then
  mkdir -p "$STAGE/vibe/claude-node"
  # Our hosting shims only. cli.js is Claude Code itself and is not ours to
  # redistribute — see NOTICE.md.
  for f in launch.cjs bun-shim.js; do
    [ -f "vibe/claude-node/$f" ] && cp "vibe/claude-node/$f" "$STAGE/vibe/claude-node/"
  done
fi

# Point the on-device updater service at this repo's releases. The manifest
# name is stable, so latest/download always resolves to the newest one.
cat > "$STAGE/vibe/data/services/updater.json" <<JSON
{
  "manifestUrl": "https://github.com/$REPO/releases/latest/download/vibe-latest.json"
}
JSON

tar czf "build/$PAYLOAD" -C "$STAGE" vibe
echo "payload: build/$PAYLOAD ($(du -h "build/$PAYLOAD" | cut -f1))"

(cd build && shasum -a 256 "$APK" "$PAYLOAD" > "SHA256SUMS-$VERSION_CODE.txt")

if [ "$DRY" = 1 ]; then
  log "dry run — artifacts in build/, nothing published"
  ls -la "build/$APK" "build/$PAYLOAD" build/vibe-latest.json
  exit 0
fi

# --- 3. Publish -----------------------------------------------------------
log "publish $TAG to $REPO"
NOTES="$(cat <<MD
Berrry OS $VERSION_NAME (versionCode $VERSION_CODE).

**Install on a Minimal Phone** (needs \`adb\`, nothing else):

\`\`\`sh
curl -fsSL https://github.com/$REPO/releases/latest/download/install-berrry.sh | sh
\`\`\`

Or by hand: install \`$APK\`, then unpack \`$PAYLOAD\` into \`/sdcard/berry-os/\`.
The APK is the native core; the payload is every app, and the phone shows an
empty launcher without it.

For the Terminal and on-device coding agents you also need the \$PREFIX
userland, published once under the \`$BOOTSTRAP_TAG\` tag:
\`install-berrry.sh --with-bootstrap\`, then Terminal -> Install from SD card.
MD
)"

GH_ARGS=(release create "$TAG" --repo "$REPO" --title "Berrry OS $VERSION_NAME" --notes "$NOTES")
[ "$DRAFT" = 1 ] && GH_ARGS+=(--draft)
gh "${GH_ARGS[@]}" \
  "build/$APK" \
  "build/$PAYLOAD" \
  "build/vibe-latest.json" \
  "build/SHA256SUMS-$VERSION_CODE.txt" \
  "scripts/install-berrry.sh"

# --- 4. Bootstrap (separate, permanent tag) -------------------------------
if [ "$WITH_BOOTSTRAP" = 1 ]; then
  [ -f "$BOOTSTRAP_SRC" ] || { echo "no $BOOTSTRAP_SRC — build it with scripts/build-bootstrap.sh" >&2; exit 2; }
  log "refresh $BOOTSTRAP_TAG ($(du -h "$BOOTSTRAP_SRC" | cut -f1))"
  gh release view "$BOOTSTRAP_TAG" --repo "$REPO" >/dev/null 2>&1 \
    || gh release create "$BOOTSTRAP_TAG" --repo "$REPO" --title "Bootstrap userland" \
         --notes "The \$PREFIX userland (bash, git, node, clang, ripgrep...) extracted to /data/data/com.vibe.os/files/usr. Large and slow-moving, so it is versioned separately from the app."
  gh release upload "$BOOTSTRAP_TAG" --repo "$REPO" --clobber "$BOOTSTRAP_SRC"
fi

log "done: https://github.com/$REPO/releases/tag/$TAG"
