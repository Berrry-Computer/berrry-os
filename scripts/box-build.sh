#!/usr/bin/env bash
# box-build.sh — RETIRED. Use scripts/release.sh (with --box to build on the
# Ascii Box).
#
# This used to fork a box snapshot, run `make apk-release` and scp the APK to a
# self-hosted nginx CDN box. It could not produce a correct release:
#   - `git fetch --depth 1` made `git rev-list --count HEAD` = 1, so every APK
#     shipped versionCode 1 (a downgrade that no device would accept);
#   - it built origin/$REPO_BRANCH, not the commit you were releasing;
#   - it never passed MANIFEST_URL_BASE, so vibe-latest.json pointed at
#     https://example.invalid;
#   - it uploaded to the old CDN box instead of GitHub Releases, which is what
#     the shipped updater config and install-berrry.sh read.
#
# scripts/release.sh replaces it end to end: versionCode from the full local
# history, the APK built from your HEAD (on the long-lived build box via
# scripts/box-rebuild.sh when you pass --box, signed with the key that lives
# there), the manifest URL pointing at the GitHub release, and the payload
# published next to it. See docs/releases.md.
echo "scripts/box-build.sh is retired: it built versionCode 1 from origin/main" >&2
echo "with a manifest pointing at example.invalid. Use instead:" >&2
echo "  scripts/release.sh --box --dry-run   # build on the Ascii Box, publish nothing" >&2
echo "  scripts/release.sh --box             # build on the Ascii Box + publish" >&2
echo "See docs/releases.md." >&2
exit 2
