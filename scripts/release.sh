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
#                                            # (stops before any gh call)
#   scripts/release.sh --box                 # build on the Ascii Box, then publish
#   scripts/release.sh --skip-build          # publish an APK + manifest already
#                                            # in build/ (e.g. from an earlier
#                                            # --box --dry-run of the same HEAD)
#
# Signing:
#   KEYSTORE_PATH / KEYSTORE_PASS / KEY_ALIAS must point at the release key.
#   Android identifies an app by its signature: a release signed with a
#   different key than the one already on a device cannot upgrade it, only
#   replace it (which means uninstall — and uninstalling takes the entire
#   on-device userland with it). --debug-key exists for testing installs on a
#   fresh device and must never be used for a published release.
#
# Environment:
#   REPO         owner/name on GitHub. Default: derived from `git remote
#                get-url origin` (git@github.com:Owner/name.git or https).
#   ALLOW_DIRTY  set to 1 to publish from a tree with uncommitted tracked
#                changes. Without it a dirty tree is refused (a --dry-run
#                only warns), since the APK is built from the working copy
#                and the release would not match the tagged commit.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# owner/name from origin, so a renamed org/repo can't leave a stale slug here.
origin_slug() {
  local url; url="$(git remote get-url origin 2>/dev/null)" || return 1
  url="${url%.git}"
  case "$url" in
    git@github.com:*)       echo "${url#git@github.com:}" ;;
    ssh://git@github.com/*) echo "${url#ssh://git@github.com/}" ;;
    https://github.com/*)   echo "${url#https://github.com/}" ;;
    *) return 1 ;;
  esac
}
REPO="${REPO:-$(origin_slug || true)}"
[ -n "$REPO" ] || { echo "cannot derive REPO from origin; set REPO=Owner/name" >&2; exit 2; }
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
    -h|--help)    sed -n '2,38p' "$0"; exit 0 ;;
    *) echo "unknown flag: $arg" >&2; exit 2 ;;
  esac
done

log() { printf '\n=== %s ===\n' "$*"; }

VERSION_CODE="$(git rev-list --count HEAD)"
# release tags only (vNNNN): the bootstrap tag is not a version
VERSION_NAME="$(git describe --tags --match 'v[0-9]*' --always)"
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

HEAD_SHA="$(git rev-parse HEAD)"
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  if [ "${ALLOW_DIRTY:-0}" = 1 ]; then
    echo "WARNING: ALLOW_DIRTY=1 — tree is dirty; $VERSION_NAME will not describe what shipped." >&2
  elif [ "$DRY" = 1 ]; then
    echo "WARNING: tree is dirty (allowed for --dry-run only; a real release refuses)." >&2
  else
    echo "Refusing to release from a dirty tree: the APK is built from the working" >&2
    echo "copy, so $TAG would not match $HEAD_SHA. Commit or stash, or set ALLOW_DIRTY=1." >&2
    git status --short --untracked-files=no >&2
    exit 2
  fi
fi
# gh creates the tag on GitHub at --target, so the commit has to be there.
if [ "$DRY" != 1 ] && [ -z "$(git branch -r --contains "$HEAD_SHA" 2>/dev/null)" ]; then
  echo "HEAD $HEAD_SHA is not on any remote branch; push it first (the tag is created on GitHub)." >&2
  exit 2
fi

log "version $VERSION_CODE ($VERSION_NAME) -> tag $TAG at $HEAD_SHA on $REPO"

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
  REQUIRE_RELEASE_KEY="$([ "$DEBUG_KEY" = 1 ] && echo 0 || echo 1)" \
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
# Deliberately excludes vibe/data (except the updater config below) — that is
# where a device keeps user content, and an upgrade must not overwrite it.
log "assemble widget payload"

# Fonts are the one git-ignored input: vibe/fonts is filled by fetch-fonts.sh.
# Run it (it fails on a bad download) and then check the exact set we ship.
bash scripts/fetch-fonts.sh >/dev/null || { echo "scripts/fetch-fonts.sh failed — payload needs the fonts" >&2; exit 1; }
FONTS=(default.ttf Inter-Regular.ttf Inter-Bold.ttf Hack-Regular.ttf Hack-Bold.ttf
       NotoEmoji.ttf NotoSansSymbols.ttf NotoSansSymbols2-Regular.ttf NotoSansCJKsc-Regular.otf)
CJK_SHA=2c76254f6fc379fddfce0a7e84fb5385bb135d3e399294f6eeb6680d0365b74b
for f in "${FONTS[@]}"; do
  [ -s "vibe/fonts/$f" ] || { echo "missing vibe/fonts/$f after fetch-fonts.sh" >&2; exit 1; }
done
got="$( { sha256sum vibe/fonts/NotoSansCJKsc-Regular.otf 2>/dev/null || shasum -a 256 vibe/fonts/NotoSansCJKsc-Regular.otf; } | cut -d' ' -f1)"
[ "$got" = "$CJK_SHA" ] || { echo "NotoSansCJKsc-Regular.otf sha256 $got != pinned $CJK_SHA" >&2; exit 1; }

STAGE="$(mktemp -d)"; trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/vibe/fonts/licenses" "$STAGE/vibe/data/services"
# Stage the committed tree, not the working copy: the platform dir accumulates
# runtime data the host runner and the on-device app write (data/cache,
# data/notes, .agent-handoff.json, ...), and agents/claude-node holds Claude
# Code itself (cli.js, bundle/), which is not ours to redistribute. All of
# that is gitignored, so a git export of HEAD leaves it out and the payload
# describes exactly what $VERSION_NAME says.
#   os                every widget, lib and service
#   agents/claude-node  our Bun shim + launcher + vendored ws (no cli.js)
#   agents/codex        codex wrapper + loopback proxy (no binary)
#   agents/fx           fx wrapper (no fx-aarch64)
#   vibe/browser.css  WebView stylesheet
git archive --format=tar HEAD \
  os agents/claude-node agents/codex agents/fx vibe/browser.css \
  | tar x -C "$STAGE"
# Copy one committed file out of HEAD. A --dry-run of a dirty tree may use a
# file that is not committed yet (with a warning); a real release may not.
from_head() {
  if git cat-file -e "HEAD:$1" 2>/dev/null; then
    git show "HEAD:$1" > "$2"
  elif [ "$DRY" = 1 ] && [ -f "$1" ]; then
    echo "WARNING: $1 is not committed at HEAD; dry run uses the working copy" >&2
    cp "$1" "$2"
  else
    echo "$1 is not committed at HEAD" >&2; exit 1
  fi
}
from_head LICENSE   "$STAGE/vibe/LICENSE"
from_head NOTICE.md "$STAGE/vibe/NOTICE.md"
for f in "${FONTS[@]}"; do cp "vibe/fonts/$f" "$STAGE/vibe/fonts/"; done
# Font licenses: Apache-2.0 (default.ttf = Droid Sans Mono), OFL-1.1 (Inter,
# Noto Emoji, Noto Sans Symbols 1/2), Noto CJK's OFL, Hack's MIT + Bitstream
# Vera, plus the per-face copyright notice.
for f in tools/ios/font-licenses/{Fonts-NOTICE.txt,Apache-2.0.txt,OFL-1.1.txt,NotoCJK-LICENSE.txt,Hack-LICENSE.md} \
         testbed/fonts/Inter-LICENSE.txt; do
  from_head "$f" "$STAGE/vibe/fonts/licenses/$(basename "$f")"
done

# Point the on-device updater service at this repo's releases. The manifest
# name is stable, so latest/download always resolves to the newest one.
# services/updater/index.js reads it data-relative: env.fs.read('services/updater.json').
cat > "$STAGE/vibe/data/services/updater.json" <<JSON
{
  "manifestUrl": "https://github.com/$REPO/releases/latest/download/vibe-latest.json"
}
JSON

# Belt and braces: nothing that is not ours to ship, and no binaries
# outside fonts/ (codex/fx binaries are fetched on-device, never shipped).
# No Windows content either: programs, DLLs and fonts for app.wine come from
# the berrry.wine site at run time (docs/berrry-wine.md, "Windows content").
bad="$(cd "$STAGE" && find vibe os agents \( -name 'cli.js*' -o -path 'agents/claude-node/bundle' \
        -o -name 'fx-aarch64' -o -name '*.so' -o -name '*.apk' \
        -o -iname '*.exe' -o -iname '*.dll' -o -iname '*.fon' -o -iname '*.cpl' -o -iname '*.scr' \
        -o -path '*/data/wine/*' \) -print)"
while IFS= read -r f; do
  case "$(head -c 4 "$STAGE/$f" | od -An -tx1 | tr -d ' ')" in
    7f454c46) bad="$bad $f" ;;   # ELF
    4d5a*) bad="$bad $f" ;;      # MZ: a DOS/Windows executable or .FON
  esac
done < <(cd "$STAGE" && find vibe os agents -type f ! -path 'vibe/fonts/*')
[ -z "$bad" ] || { echo "payload contains files it must not ship: $bad" >&2; exit 1; }

# No macOS xattrs/AppleDouble in the archive (GNU tar warns on every entry).
TAR_OPTS=()
tar --no-xattrs --no-mac-metadata -cf /dev/null -C "$STAGE" vibe/LICENSE 2>/dev/null \
  && TAR_OPTS=(--no-xattrs --no-mac-metadata)
COPYFILE_DISABLE=1 tar ${TAR_OPTS[@]+"${TAR_OPTS[@]}"} -czf "build/$PAYLOAD" -C "$STAGE" vibe os agents
echo "payload: build/$PAYLOAD ($(du -h "build/$PAYLOAD" | cut -f1))"

# SHA256SUMS.txt (a stable name, so releases/latest/download/SHA256SUMS.txt
# works) covers everything a user downloads; install-berrry.sh refuses any
# file it has no matching sum for.
cp scripts/install-berrry.sh build/install-berrry.sh
(cd build && shasum -a 256 "$APK" "$PAYLOAD" install-berrry.sh > SHA256SUMS.txt)

if [ "$DRY" = 1 ]; then
  log "dry run — artifacts in build/, nothing published"
  ls -la "build/$APK" "build/$PAYLOAD" build/vibe-latest.json build/SHA256SUMS.txt build/install-berrry.sh
  echo "would run: gh release create $TAG --repo $REPO --target $HEAD_SHA ..."
  exit 0
fi

# --- 3. Publish -----------------------------------------------------------
log "publish $TAG to $REPO"
NOTES="$(cat <<MD
Berrry OS $VERSION_NAME (versionCode $VERSION_CODE).

**Install on a Minimal Phone** (needs \`adb\`, nothing else). Download, check,
then run; the installer verifies the APK and payload against the same
\`SHA256SUMS.txt\` and stops on any mismatch:

\`\`\`sh
curl -fsSLO https://github.com/$REPO/releases/download/$TAG/install-berrry.sh
curl -fsSLO https://github.com/$REPO/releases/download/$TAG/SHA256SUMS.txt
grep ' install-berrry.sh\$' SHA256SUMS.txt | shasum -a 256 -c -
sh install-berrry.sh --tag $TAG
\`\`\`

Or by hand: install \`$APK\`, then unpack \`$PAYLOAD\` into \`/sdcard/berry-os/\`.
The APK is the native core; the payload is every app, and the phone shows an
empty launcher without it.

For the Terminal and on-device coding agents you also need the \$PREFIX
userland, published once under the \`$BOOTSTRAP_TAG\` tag:
\`install-berrry.sh --with-bootstrap\`, then Terminal -> Install from SD card.
MD
)"

GH_ARGS=(release create "$TAG" --repo "$REPO" --target "$HEAD_SHA" --title "Berrry OS $VERSION_CODE" --notes "$NOTES")
[ "$DRAFT" = 1 ] && GH_ARGS+=(--draft)
gh "${GH_ARGS[@]}" \
  "build/$APK" \
  "build/$PAYLOAD" \
  "build/vibe-latest.json" \
  "build/SHA256SUMS.txt" \
  "build/install-berrry.sh"

# --- 4. Bootstrap (separate, permanent tag) -------------------------------
if [ "$WITH_BOOTSTRAP" = 1 ]; then
  [ -f "$BOOTSTRAP_SRC" ] || { echo "no $BOOTSTRAP_SRC — build it with scripts/build-bootstrap.sh" >&2; exit 2; }
  log "refresh $BOOTSTRAP_TAG ($(du -h "$BOOTSTRAP_SRC" | cut -f1))"
  gh release view "$BOOTSTRAP_TAG" --repo "$REPO" >/dev/null 2>&1 \
    || gh release create "$BOOTSTRAP_TAG" --repo "$REPO" --title "Bootstrap userland" \
         --notes "The \$PREFIX userland (bash, git, node, clang, ripgrep...) extracted to /data/data/com.vibe.os/files/usr. Large and slow-moving, so it is versioned separately from the app."
  # Its own sums file: install-berrry.sh --with-bootstrap refuses a tarball
  # without one.
  (cd "$(dirname "$BOOTSTRAP_SRC")" && shasum -a 256 "$(basename "$BOOTSTRAP_SRC")") \
    | sed 's#  .*#  bootstrap-aarch64.tar.gz#' > build/SHA256SUMS-bootstrap.txt
  gh release upload "$BOOTSTRAP_TAG" --repo "$REPO" --clobber "$BOOTSTRAP_SRC" build/SHA256SUMS-bootstrap.txt
fi

log "done: https://github.com/$REPO/releases/tag/$TAG"
