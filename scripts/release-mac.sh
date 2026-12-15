#!/bin/bash
# A Mac release outside the App Store (docs/standalone-apps.md, "Mac:
# Developer ID"): build, sign with the Developer ID Application identity in
# the keychain, hardened runtime, notarize, staple, zip + DMG.
#
#   scripts/release-mac.sh <id|os>
#
# <id> is release/apps/<id>.json (scripts/build-app.sh <id> mac builds it);
# os is release/apps/os.json, the whole OS with its widgets bundled.
#
# Env:
#   BERRRY_NOTARY_PROFILE  a notarytool keychain profile (xcrun notarytool
#                          store-credentials). Unset: sign, verify, package,
#                          and say what the owner has to run once.
#   BERRRY_DEVID           the signing identity (default: the first
#                          "Developer ID Application" one in the keychain)
#   BERRRY_SKIP_BUILD=1    sign what build/apps/<id>/mac already holds
# Output: build/release/<Name>-<version>-mac.zip and .dmg (+ the signed .app
# under build/release/<id>-mac/).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
. tools/devices.sh
berrry_load_devices "$ROOT"
id="${1:?usage: $0 <id|os>}"
M() { node tools/export/app-manifest.mjs "$@"; }
name=$(M get "$id" name)
version=$(M get "$id" version)

# 1. Build (ad-hoc signed), then copy: the release is signed in its own dir.
if [[ "${BERRRY_SKIP_BUILD:-0}" == 1 ]]; then
  built=$(ls -d "build/apps/$id/mac/"*.app | head -1)
else
  built=$(bash scripts/build-app.sh "$id" mac | tail -1)
fi
[[ -d $built ]] || { echo "release-mac: no app at $built" >&2; exit 1; }
work="build/release/$id-mac"
rm -rf "$work" && mkdir -p "$work"
app="$work/$(basename "$built")"
ditto "$built" "$app"

# 2. Identity: names only; nothing secret is read or printed.
identity="${BERRRY_DEVID:-}"
if [[ -z $identity ]]; then
  identity=$(security find-identity -v -p codesigning | sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p' | head -1)
fi
[[ -n $identity ]] || {
  echo "release-mac: no \"Developer ID Application\" identity in the keychain." >&2
  echo "  Create one (developer.apple.com > Certificates > Developer ID Application, or" >&2
  echo "  Xcode > Settings > Accounts > Manage Certificates > + Developer ID Application)." >&2
  exit 1; }
echo "identity: $identity"

# 3. Entitlements for the hardened runtime. None of the code generates code
#    at run time: QuickJS interprets, the wine guest is wasm2c AOT C, ANGLE's
#    Metal backend compiles shaders through Metal. ANGLE's dylibs are signed
#    with the same team, so library validation stays on. Device access only
#    where the closure uses it (caps-scan's mac entitlements); the Mac host
#    has no camera/mic/location services yet, so today the list is empty.
ent="$work/hardened.entitlements"
cat > "$ent" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
</dict>
</plist>
EOF

# 4. Sign inside out: nested code first, then the app (no --deep).
sign() { codesign --force --timestamp --options runtime --sign "$identity" "$@"; }
if [[ -d $app/Contents/Frameworks ]]; then
  for lib in "$app"/Contents/Frameworks/*.dylib; do sign "$lib"; done
fi
sign --entitlements "$ent" "$app"
echo "== codesign --verify --deep --strict"
codesign --verify --deep --strict --verbose=2 "$app" 2>&1
codesign -dv --verbose=2 "$app" 2>&1 | grep -E '^(Identifier|Format|Authority|TeamIdentifier|Timestamp|Runtime Version|CodeDirectory)' || true

# 5. Notarize + staple, when the owner has stored a profile.
base="build/release/$(echo "$name" | tr ' ' '-')-$version-mac"
zip="$base.zip"
rm -f "$zip"
ditto -c -k --keepParent "$app" "$zip"
notarized=0
if [[ -n "${BERRRY_NOTARY_PROFILE:-}" ]]; then
  echo "== notarytool submit (profile $BERRRY_NOTARY_PROFILE)"
  xcrun notarytool submit "$zip" --keychain-profile "$BERRRY_NOTARY_PROFILE" --wait | tee "$work/notary.log"
  if grep -q 'status: Accepted' "$work/notary.log"; then
    xcrun stapler staple "$app"
    xcrun stapler validate "$app"
    rm -f "$zip" && ditto -c -k --keepParent "$app" "$zip"
    notarized=1
  else
    sub=$(sed -n 's/^ *id: //p' "$work/notary.log" | head -1)
    echo "release-mac: notarization not accepted; log: xcrun notarytool log $sub --keychain-profile $BERRRY_NOTARY_PROFILE" >&2
    exit 1
  fi
else
  team=$(echo "$identity" | sed -n 's/.*(\([A-Z0-9]*\))$/\1/p')
  echo
  echo "Not notarized: BERRRY_NOTARY_PROFILE is unset. Once, the owner runs:"
  echo "  xcrun notarytool store-credentials berrry-notary --apple-id <apple id> --team-id ${team:-<team>}"
  echo "(it asks for an app-specific password from appleid.apple.com; or use"
  echo " --key <AuthKey.p8> --key-id <id> --issuer <uuid> for an App Store Connect API key),"
  echo "then: BERRRY_NOTARY_PROFILE=berrry-notary $0 $id"
fi

# 6. DMG (the app + an /Applications link), signed; stapled when notarized.
dmg="$base.dmg"
stage="$work/dmg"
rm -rf "$stage" "$dmg" && mkdir -p "$stage"
ditto "$app" "$stage/$(basename "$app")"
ln -s /Applications "$stage/Applications"
hdiutil create -quiet -volname "$name" -srcfolder "$stage" -ov -format UDZO "$dmg"
rm -rf "$stage"
codesign --force --timestamp --sign "$identity" "$dmg"
if (( notarized )); then
  xcrun notarytool submit "$dmg" --keychain-profile "$BERRRY_NOTARY_PROFILE" --wait >/dev/null && xcrun stapler staple "$dmg" || true
fi

echo "== spctl (Gatekeeper)"
spctl -a -vv "$app" 2>&1 || true
echo
echo "app: $app ($(du -sh "$app" | cut -f1))"
echo "zip: $zip ($(du -h "$zip" | cut -f1))"
echo "dmg: $dmg ($(du -h "$dmg" | cut -f1))"
(( notarized )) && echo "notarized and stapled" || echo "signed (Developer ID, hardened runtime), NOT notarized"
