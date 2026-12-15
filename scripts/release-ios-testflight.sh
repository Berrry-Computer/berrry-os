#!/bin/bash
# An iOS build for internal TestFlight (docs/standalone-apps.md, "iOS:
# TestFlight"): archive (Release), a static scan, export for App Store
# Connect, validate, upload.
#
#   scripts/release-ios-testflight.sh [--adhoc] <id|os>
#
# <id> is release/apps/<id>.json (com.berrry.wine, ...); os is the full OS
# (hosts/ios/project.yml through scripts/build-ios.sh, com.berrry.os).
#
# App Store Connect API key, from the environment (never printed):
#   BERRRY_ASC_KEY_PATH   the AuthKey_<id>.p8 file
#   BERRRY_ASC_KEY_ID     its key id
#   BERRRY_ASC_ISSUER_ID  the issuer id (App Store Connect > Users and Access >
#                         Integrations)
# All three set: archive with them (cloud signing), validate the .ipa with
# altool, upload. Any unset: export the .ipa under build/release/ only and
# print what the owner has to do once.
#
# --adhoc: export with method release-testing (ad hoc) instead, for devices
# registered on the team; never uploads.
#
# Build number = git commit count; version = the manifest's "version".
# BERRRY_APP_GROUP=1 keeps the os flavor's app-group entitlement (off by
# default, as in build-ios.sh).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
. tools/devices.sh
berrry_load_devices "$ROOT"
adhoc=0
if [[ ${1:-} == --adhoc ]]; then adhoc=1; shift; fi
id="${1:?usage: $0 [--adhoc] <id|os>}"
M() { node tools/export/app-manifest.mjs "$@"; }
M show "$id" > /dev/null
name=$(M get "$id" name)
bundle_id=$(M get "$id" bundleId)
version=$(M get "$id" version)
product=$(M get "$id" productName)
[[ $id == os ]] && product=Berrry
build=$(git rev-list --count HEAD)
team="${APPLE_TEAM:-}"
out="build/release/$id-ios"
mkdir -p "$out"
archive="$out/$product.xcarchive"
echo "$name ($bundle_id) $version ($build), team ${team:-<from the project>}"

# 1. Credentials: checked for presence only.
auth=()
have_key=0
if [[ -n "${BERRRY_ASC_KEY_PATH:-}" && -n "${BERRRY_ASC_KEY_ID:-}" && -n "${BERRRY_ASC_ISSUER_ID:-}" ]]; then
  [[ -f $BERRRY_ASC_KEY_PATH ]] || { echo "release-ios: BERRRY_ASC_KEY_PATH is not a file" >&2; exit 1; }
  auth=(-authenticationKeyPath "$BERRRY_ASC_KEY_PATH" -authenticationKeyID "$BERRRY_ASC_KEY_ID"
        -authenticationKeyIssuerID "$BERRRY_ASC_ISSUER_ID")
  have_key=1
  echo "App Store Connect API key: set"
else
  echo "App Store Connect API key: not set (export only, no upload)"
fi

# 2. Archive (Release, device).
rm -rf "$archive"
BERRRY_XCODE_CONFIG=Release BERRRY_XCODE_ACTION=archive \
  bash scripts/build-app.sh "$id" iphoneos -archivePath "$ROOT/$archive" -allowProvisioningUpdates \
  ${auth[@]+"${auth[@]}"} > "$out/archive.log" 2>&1 || {
    echo "release-ios: archive failed; the end of $out/archive.log:" >&2
    grep -E 'error:|requires a provisioning|No Accounts|No profiles|Signing' "$out/archive.log" | sort -u | tail -15 >&2
    exit 1; }
app="$archive/Products/Applications/$product.app"
[[ -d $app ]] || { echo "release-ios: no app in $archive" >&2; exit 1; }
# ITSAppUsesNonExemptEncryption=NO comes from the project (never edit a
# signed bundle here).
plutil -extract ITSAppUsesNonExemptEncryption raw "$app/Info.plist" > /dev/null 2>&1 \
  || echo "warning: Info.plist has no ITSAppUsesNonExemptEncryption" >&2
echo "archive: $archive (app $(du -sh "$app" | cut -f1))"

# 3. Static pass: undefined symbols App Review's scanner tends to flag, per
#    Mach-O in the app (main binary + embedded frameworks).
scan="$out/static-scan.txt"
{
  echo "# $name $version ($build): nm -u, symbols review may flag"
  # exec/fork family and process control: not allowed for third-party apps;
  # dlopen: fine for bundled code, flagged when it loads a non-bundled path;
  # the rest are private or sandbox-escaping entry points.
  pat='^_(fork|vfork|execv|execve|execvp|execl|execle|execlp|posix_spawn|posix_spawnp|system|popen|ptrace|task_for_pid|dlopen|dlsym|syscall|csops|sandbox_init|sandbox_check|_NSGetExecutablePath)$'
  find "$app" -type f -perm -u+x | while read -r f; do
    file "$f" | grep -q 'Mach-O' || continue
    hits=$(nm -u "$f" 2>/dev/null | sed 's/^ *//' | grep -E "$pat" | sort -u | tr '\n' ' ' || true)
    echo "${f#$app/}: ${hits:-none}"
  done
  echo
  echo "# private frameworks / absolute system paths named in the binaries"
  find "$app" -type f -perm -u+x | while read -r f; do
    file "$f" | grep -q 'Mach-O' || continue
    strings -a "$f" | grep -E '/System/Library/PrivateFrameworks/|^/usr/lib/[a-z]+\.dylib|/bin/sh$' | sort -u | sed "s|^|${f#$app/}: |" | head -20 || true
  done
} > "$scan"
echo "static scan: $scan"
sed -n '2,40p' "$scan" | grep -v ': none$' | head -20 || true

# 4. Export options.
method=app-store-connect; destination=export
(( adhoc )) && method=release-testing
opts="$out/ExportOptions.plist"
cat > "$opts" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key><string>$method</string>
  <key>destination</key><string>$destination</string>
  <key>signingStyle</key><string>automatic</string>
  ${team:+<key>teamID</key><string>$team</string>}
  <key>manageAppVersionAndBuildNumber</key><false/>
  <key>uploadSymbols</key><true/>
</dict>
</plist>
EOF

# 5. Export the .ipa (always: it is what validation reads, and the only
#    output when there is no key).
ipa_dir="$out/export-$method"
rm -rf "$ipa_dir"
if ! xcodebuild -exportArchive -archivePath "$archive" -exportOptionsPlist "$opts" -exportPath "$ipa_dir" \
     -allowProvisioningUpdates ${auth[@]+"${auth[@]}"} > "$out/export.log" 2>&1; then
  echo "release-ios: export ($method) failed; from $out/export.log:" >&2
  grep -E 'error|No profiles|No signing certificate|Cloud signing|requires' "$out/export.log" | sort -u | tail -12 >&2
  exported=0
else
  exported=1
  ipa=$(ls "$ipa_dir"/*.ipa | head -1)
  final="build/release/$(echo "$name" | tr ' ' '-')-$version-$build-ios$( (( adhoc )) && echo -adhoc).ipa"
  cp "$ipa" "$final"
  echo "ipa: $final ($(du -h "$final" | cut -f1))"
fi

# 6. Validate and upload (key only, not ad hoc).
if (( have_key && exported && !adhoc )); then
  keydir="$out/keys"; rm -rf "$keydir"; mkdir -p "$keydir"
  # altool finds keys by name (AuthKey_<id>.p8) in API_PRIVATE_KEYS_DIR.
  ln -s "$(cd "$(dirname "$BERRRY_ASC_KEY_PATH")" && pwd)/$(basename "$BERRRY_ASC_KEY_PATH")" "$keydir/AuthKey_$BERRRY_ASC_KEY_ID.p8"
  echo "== altool --validate-app"
  if API_PRIVATE_KEYS_DIR="$keydir" xcrun altool --validate-app -f "$final" -t ios \
       --apiKey "$BERRRY_ASC_KEY_ID" --apiIssuer "$BERRRY_ASC_ISSUER_ID" > "$out/validate.log" 2>&1; then
    echo "validation: passed"
  else
    echo "validation: FAILED (record these in docs/standalone-apps.md, \"Store readiness\"):"
    grep -E 'ERROR|error|ITMS-' "$out/validate.log" | sort -u | head -30
  fi
  rm -rf "$keydir"
  echo "== upload"
  /usr/libexec/PlistBuddy -c "Set :destination upload" "$opts"
  if xcodebuild -exportArchive -archivePath "$archive" -exportOptionsPlist "$opts" -exportPath "$out/upload" \
       -allowProvisioningUpdates "${auth[@]}" > "$out/upload.log" 2>&1; then
    echo "uploaded: $name $version ($build). It shows in TestFlight after processing (5-30 min);"
    echo "internal testers get it once the build is added to their group."
  else
    echo "release-ios: upload failed; from $out/upload.log:" >&2
    grep -E 'error|ITMS-|No suitable application records' "$out/upload.log" | sort -u | tail -15 >&2
    exit 1
  fi
elif (( !adhoc )); then
  cat <<EOF

Not uploaded. The owner does this once (docs/standalone-apps.md, "Owner actions"):
  1. App Store Connect > Users and Access > Integrations > App Store Connect API >
     Team Keys > +: role App Manager. Download AuthKey_<id>.p8 (one download only),
     keep it outside the repo; note the key id and the issuer id.
  2. Apps > + > New App, once per bundle id (the API cannot create app records):
     com.berrry.os (Berrry), com.berrry.wine (Berrry Wine), and any other
     release/apps/<id>.json you ship. Register the bundle id first under
     developer.apple.com > Identifiers if it is not offered.
  3. TestFlight > Internal Testing > + group, add testers (App Store Connect users).
Then:
  BERRRY_ASC_KEY_PATH=/path/AuthKey_<id>.p8 BERRRY_ASC_KEY_ID=<id> BERRRY_ASC_ISSUER_ID=<uuid> \\
    $0 $id
EOF
fi
(( exported )) || exit 1
