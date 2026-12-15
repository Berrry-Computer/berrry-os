#!/bin/bash
# One Berrry app as its own Mac or iOS app (docs/standalone-apps.md): its own
# name, bundle id, icon and data container, opening straight into the app.
#
#   scripts/build-app.sh <id> mac
#   scripts/build-app.sh <id> ios|iphoneos|iphonesimulator [extra xcodebuild args]
#
# <id> is release/apps/<id>.json (tools/export/app-manifest.mjs reads it).
# "os" is the whole OS: on the Mac its bundled-widgets build (release-mac.sh
# os); on iOS it is scripts/build-ios.sh itself.
#
# Mac: scripts/build-mac.sh builds the runtime (BERRRY_WINE=1 into
# build/mac-wine/ when the manifest has features.wine), then
# scripts/export-mac-app.sh stages the app's file closure, renders the icon,
# writes berrry-app.json and Info.plist, ad-hoc signs.
#   -> build/apps/<id>/mac/<Name>.app
#
# iOS: the closure staged into build/apps/<id>/ios/stage, an asset catalog
# whose AppIcon is the app's icon.js (1024 px, the engine's render), a
# project.yml cut down from hosts/ios/project.yml (tools/ios/standalone-project.rb:
# the app target only, no command tools, no share extension, no app group)
# (paths made absolute) and generated with xcodegen into build/apps/<id>/ios/. The shared
# project.yml is never edited.
#   -> build/apps/<id>/ios/dd/Build/Products/<config>-<sdk>/<ProductName>.app
# BERRRY_XCODE_ACTION (default build; release-ios-testflight.sh: archive) and
# BERRRY_XCODE_CONFIG (default Debug) pick the xcodebuild action and config.
#
# Prints the built product's path last on stdout.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
. tools/devices.sh
berrry_load_devices "$ROOT"
id="${1:?usage: $0 <id> mac|ios|iphoneos|iphonesimulator [xcodebuild args]}"
platform="${2:?usage: $0 <id> mac|ios|iphoneos|iphonesimulator [xcodebuild args]}"
shift 2
M() { node tools/export/app-manifest.mjs "$@"; }
M show "$id" > /dev/null   # validates; exits 2 with the reason
name=$(M get "$id" name)
bundle_id=$(M get "$id" bundleId)
version=$(M get "$id" version)
root=$(M get "$id" root)
icon_spec=$(M get "$id" icon)
include=$(M get "$id" include)
wine=$(M get "$id" features.wine)
angle=$(M get "$id" features.angle)
terminal=$(M get "$id" features.terminal)
OUT="build/apps/$id"
mkdir -p "$OUT"

case "$platform" in
mac)
  # The runtime: one binary per flavor, shared by every app of that flavor.
  # Without features.terminal: BERRRY_TERMINAL=0 (no forkpty, no agents),
  # in its own output dir so the dev app (build/mac) is never replaced.
  runtime_out=build/mac
  if [[ $wine == true ]]; then runtime_out=build/mac-wine; fi
  if [[ $terminal != true ]]; then runtime_out=$runtime_out-noterm; fi
  BERRRY_WINE=$([[ $wine == true ]] && echo 1 || echo 0) BERRRY_MAC_OUT=$runtime_out \
  BERRRY_TERMINAL=$([[ $terminal == true ]] && echo 1 || echo 0) \
    bash scripts/build-mac.sh >&2
  runtime_app=$runtime_out/Berrry.app
  M app-json "$id" "$OUT/berrry-app.extra.json"
  mkdir -p "$OUT/mac"
  if [[ $include == all ]]; then
    # The whole OS with its widgets in the bundle (not run from a checkout):
    # the runtime app, renamed, with Resources/widgets + berrry-app.json.
    entry=$(M entry "$id")
    app="$OUT/mac/$name.app"
    rm -rf "$app"
    cp -R "$runtime_app" "$app"
    rsync -a --delete --exclude='data/wine/' --include='*/' --include='*.js' --include='link-params' --exclude='*' \
      os/ "$app/Contents/Resources/widgets/"
    mkdir -p "$app/Contents/Resources/legal"
    cp LICENSE NOTICE.md "$app/Contents/Resources/legal/"
    node -e '
      const fs = require("fs");
      const out = Object.assign({ entry: process.argv[1], root: process.argv[2] }, JSON.parse(fs.readFileSync(process.argv[3], "utf8")));
      fs.writeFileSync(process.argv[4], JSON.stringify(out, null, 2) + "\n");' \
      "$entry" "$root" "$OUT/berrry-app.extra.json" "$app/Contents/Resources/berrry-app.json"
    # The OS has no icon.js: the iOS app icon, on the macOS grid size set.
    iconset="$OUT/mac/AppIcon.iconset"; rm -rf "$iconset"; mkdir -p "$iconset"
    for s in 16 32 128 256 512; do
      sips -z $s $s hosts/ios/Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png --out "$iconset/icon_${s}x${s}.png" >/dev/null
      sips -z $((s * 2)) $((s * 2)) hosts/ios/Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png --out "$iconset/icon_${s}x${s}@2x.png" >/dev/null
    done
    iconutil -c icns "$iconset" -o "$app/Contents/Resources/AppIcon.icns"
    plist="$app/Contents/Info.plist"
    plutil -remove BerrryWidgetRoot "$plist"
    plutil -remove BerrryDocuments "$plist"
    plutil -replace CFBundleIdentifier -string "$bundle_id" "$plist"
    plutil -replace CFBundleName -string "$name" "$plist"
    plutil -replace CFBundleDisplayName -string "$name" "$plist"
    plutil -replace CFBundleIconFile -string AppIcon "$plist"
    plutil -replace CFBundleShortVersionString -string "$version" "$plist"
    category=$(M get "$id" mac.category)
    [[ -n $category ]] && plutil -replace LSApplicationCategoryType -string "$category" "$plist"
    codesign --force --sign - "$app" >/dev/null
    echo "built $app ($(du -sh "$app" | cut -f1), $bundle_id, root $root)" >&2
  else
    includes=()
    while IFS= read -r p; do [[ -n $p ]] && includes+=(--include "$p"); done < <(node -e 'for (const p of JSON.parse(process.argv[1] || "[]")) console.log(p)' "$include")
    flags=()
    [[ $angle == true ]] && flags+=(--angle)
    bash scripts/export-mac-app.sh "$root" --runtime "$runtime_app" --name "$name" --bundle-id "$bundle_id" \
      --version "$version" --out "$OUT/mac" --app-json "$OUT/berrry-app.extra.json" \
      ${includes[@]+"${includes[@]}"} ${flags[@]+"${flags[@]}"} >&2
    category=$(M get "$id" mac.category)
    exe=$(echo "$name" | tr -cd 'A-Za-z0-9 ._-')
    app="$OUT/mac/$exe.app"
    if [[ -n $category ]]; then
      plutil -replace LSApplicationCategoryType -string "$category" "$app/Contents/Info.plist"
      codesign --force --sign - "$app" >/dev/null
    fi
  fi
  echo "$app"
  ;;

ios|iphoneos|iphonesimulator)
  sdk=$platform; [[ $sdk == ios ]] && sdk=iphoneos
  if [[ $id == os ]]; then
    # The OS is the shared project as it is.
    BERRRY_WINE=$([[ $wine == true ]] && echo 1 || echo 0) \
    BERRRY_IOS_CONFIG="${BERRRY_XCODE_CONFIG:-Debug}" BERRRY_IOS_ACTION="${BERRRY_XCODE_ACTION:-build}" \
      bash scripts/build-ios.sh "$sdk" "$@" >&2
    echo "build/ios/Build/Products/${BERRRY_XCODE_CONFIG:-Debug}-$sdk/Berrry.app"
    exit 0
  fi
  [[ $include == all ]] && { echo "build-app: include \"all\" is the os manifest only on iOS" >&2; exit 2; }
  IOS="$OUT/ios"
  mkdir -p "$IOS"
  abs_ios="$ROOT/$IOS"
  product=$(M get "$id" productName)
  # 1. Engine dependency, and with the terminal the one framework the runtime
  #    links (ios_system); without it (BERRRY_TERMINAL=0) none.
  if [[ ! -f hosts/kindle/artifacts/quickjs-2026-06-04/quickjs.c ]]; then
    bash hosts/kindle/build-berrry-js-runner.sh host >&2
  fi
  sh hosts/kindle/patch-quickjs.sh hosts/kindle/artifacts/quickjs-2026-06-04 >&2
  if [[ $terminal == true ]]; then bash tools/ios/build-command-frameworks.sh "$sdk" >&2; fi
  # 2. The app's file closure and fonts (as the Mac exporter stages them).
  includes=()
  while IFS= read -r p; do [[ -n $p ]] && includes+=(--include "$p"); done < <(node -e 'for (const p of JSON.parse(process.argv[1] || "[]")) console.log(p)' "$include")
  rm -rf "$IOS/stage"
  node tools/export/app-closure.mjs "$root" --strict --stage "$IOS/stage" ${includes[@]+"${includes[@]}"} > "$IOS/closure.txt"
  mkdir -p "$IOS/stage/legal" && cp LICENSE NOTICE.md "$IOS/stage/legal/"
  entry=$(node -e 'process.stdout.write(require(process.argv[1]).entry)' "$ROOT/$IOS/stage/closure.json")
  M app-json "$id" "$IOS/berrry-app.extra.json"
  node -e '
    const fs = require("fs");
    const out = Object.assign({ entry: process.argv[1], root: process.argv[2] }, JSON.parse(fs.readFileSync(process.argv[3], "utf8")));
    fs.writeFileSync(process.argv[4], JSON.stringify(out, null, 2) + "\n");' \
    "$entry" "$root" "$IOS/berrry-app.extra.json" "$IOS/berrry-app.json"
  # 3. Asset catalog: the OS's (launch colour) with AppIcon = icon.js at 1024,
  #    flattened (App Store Connect refuses an icon with an alpha channel).
  rm -rf "$IOS/Assets.xcassets"
  cp -R hosts/ios/Assets.xcassets "$IOS/Assets.xcassets"
  rm -rf "$IOS/Assets.xcassets/LaunchLogo.imageset"
  rm -rf "$IOS/icon" && mkdir -p "$IOS/icon"
  icon_png=$(node tools/export/icon.mjs png "$icon_spec" 1024 --out "$IOS/icon" --inset 0.1 | tail -1)
  magick "$icon_png" -background white -alpha remove -alpha off \
    "PNG24:$IOS/Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png"
  # 4. The project.
  M ios-params "$id" "$abs_ios" "$IOS/params.json"
  ruby tools/ios/standalone-project.rb hosts/ios/project.yml "$IOS/project.yml" "$IOS/params.json" 2>/dev/null
  xcodegen generate --spec "$IOS/project.yml" --project "$IOS" >&2
  # 5. Optional pieces, as build-ios.sh links them.
  extra=()
  if [[ $wine == true ]]; then
    wine_lib="$(bash tools/wine/build-wine-ios.sh "$sdk" | tail -1)"
    extra+=("BERRRY_WINE_LDFLAGS=-force_load $wine_lib")
  fi
  if [[ $(M get "$id" features.curlNative) == true ]]; then
    bash tools/ios/build-curl-native-framework.sh "$sdk" >&2
  fi
  arch_args=()
  [[ $sdk == iphonesimulator ]] && arch_args=(ARCHS=arm64)
  action="${BERRRY_XCODE_ACTION:-build}"
  config="${BERRRY_XCODE_CONFIG:-Debug}"
  xcodebuild -project "$IOS/$product.xcodeproj" -scheme "$product" -configuration "$config" \
    -sdk "$sdk" -derivedDataPath "$IOS/dd" ${arch_args[@]+"${arch_args[@]}"} \
    ${extra[@]+"${extra[@]}"} CODE_SIGN_ENTITLEMENTS= \
    CURRENT_PROJECT_VERSION="$(git rev-list --count HEAD 2>/dev/null || echo 1)" "$@" "$action" >&2
  echo "$IOS/dd/Build/Products/$config-$sdk/$product.app"
  ;;
*) echo "build-app: platform is mac, ios, iphoneos or iphonesimulator, not $platform" >&2; exit 2 ;;
esac
