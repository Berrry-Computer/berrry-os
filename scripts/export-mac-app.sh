#!/usr/bin/env bash
# One Berrry app as its own Mac app (docs/mac-berrry-os.md section 3, M3):
#
#   scripts/export-mac-app.sh 'app.orrery@full()' [--dev] [--name N]
#       [--bundle-id ID] [--version V] [--out DIR] [--open]
#
# The runtime is the Mac host binary scripts/build-mac.sh builds (the same
# code as Berrry.app); what makes it one app is Resources/berrry-app.json
# (hosts/mac/MacMain.m): the root screen, its name and window, data under
# ~/Library/Application Support/<bundle id>. Resources/widgets holds only the
# app's file closure (tools/export/app-closure.mjs --strict: lib/_stdlib.js,
# lib/_runtime.js, the app dir and what it requires; no services/), fonts/
# the faces it needs, AppIcon.icns its icon.js rendered by the engine.
#
# --dev (the default and the only flavor here): ad-hoc signed, runs on this
# Mac. Developer ID + notarization is scripts/release-mac.sh, which builds
# through scripts/build-app.sh (docs/standalone-apps.md); --appstore (sandbox,
# provisioning, .pkg) needs the owner's Apple accounts: see the doc, section 4.
#
# For scripts/build-app.sh (a release/apps/<id>.json manifest):
#   --runtime APP     copy this runtime instead of building build/mac/Berrry.app
#                     (a BERRRY_WINE=1 build, say)
#   --angle           bundle ANGLE even when the closure does not use env.layers.gl
#                     (the wine guest's GPU executor runs on it)
#   --include PATH    extra module-root file or dir for the closure (repeatable)
#   --app-json FILE   keys merged into Resources/berrry-app.json (capabilities,
#                     standalone, bridge: hosts/ios/Runtime.m load_bundled_app)
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$PWD

spec="" name="" bundle_id="" version="" out="build/export" open_app=0
runtime_app="" force_angle=0 app_json="" includes=()
while (( $# )); do
  case "$1" in
    --dev) ;;
    --devid|--appstore)
      echo "$1: not here yet. It needs a Developer ID Application certificate (devid) or an" >&2
      echo "App Store distribution cert + provisioning profile (appstore), APPLE_TEAM, and" >&2
      echo "notarytool credentials; see docs/mac-berrry-os.md section 4. Use --dev." >&2
      exit 2 ;;
    --name) name=$2; shift ;;
    --bundle-id) bundle_id=$2; shift ;;
    --version) version=$2; shift ;;
    --out) out=$2; shift ;;
    --open) open_app=1 ;;
    --runtime) runtime_app=$2; shift ;;
    --angle) force_angle=1 ;;
    --include) includes+=(--include "$2"); shift ;;
    --app-json) app_json=$2; shift ;;
    -*) echo "unknown flag $1" >&2; exit 2 ;;
    *) spec=$1 ;;
  esac
  shift
done
[[ -n $spec ]] || { echo "usage: $0 <spec> [--dev] [--name N] [--bundle-id ID] [--version V] [--out DIR] [--open]" >&2; exit 2; }

# 1. The runtime (rebuilt only when its sources changed, by build-mac.sh).
if [[ -z $runtime_app ]]; then
  bash scripts/build-mac.sh >&2
  runtime_app=build/mac/Berrry.app
fi
runtime=$runtime_app/Contents/MacOS/Berrry

# 2. The closure, staged into a scratch dir first.
tmp=$(mktemp -d "${TMPDIR:-/tmp}/berrry-export.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
node tools/export/app-closure.mjs "$spec" --strict --stage "$tmp/stage" ${includes[@]+"${includes[@]}"} >&2
closure="$tmp/stage/closure.json"
field() { node -e 'const c=require(process.argv[1]); const v=process.argv[2].split(".").reduce((o,k)=>o==null?o:o[k],c); process.stdout.write(v==null?"":String(v))' "$closure" "$1"; }
[[ -n $name ]] || name=$(field name)
[[ -n $bundle_id ]] || bundle_id=$(field bundleId)
[[ -n $version ]] || version=$(field version)
[[ -n $name ]] || { echo "no name for $spec: pass --name" >&2; exit 2; }
[[ -n $bundle_id ]] || bundle_id="com.berrry.app.$(echo "$name" | tr 'A-Z' 'a-z' | tr -cd 'a-z0-9')"
[[ -n $version ]] || version=1.0
category=$(field manifest.category); [[ -n $category ]] || category=public.app-category.entertainment
root=$(field spec); entry=$(field entry)
exe=$(echo "$name" | tr -cd 'A-Za-z0-9 ._-'); [[ -n $exe ]] || exe=App

# 3. Capabilities this flavor cannot give fail the export (exit 4); the scan
#    also says what the app bundles: ANGLE (libEGL + libGLESv2, weak-linked by
#    the runtime) only when the closure uses env.layers.gl. Without it the app
#    sees appGl false and draws its fallback.
node tools/export/caps-scan.mjs "$spec" --json --flavor diy > "$tmp/caps.json"
uses_gl=$(node -e 'process.stdout.write(require(process.argv[1]).flags.gl ? "1" : "")' "$tmp/caps.json")
(( force_angle )) && uses_gl=1

# 4. The bundle.
app="$out/$exe.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp "$runtime" "$app/Contents/MacOS/$exe"
if [[ -n $uses_gl ]]; then
  if [[ -f $runtime_app/Contents/Frameworks/libGLESv2.dylib ]]; then
    mkdir -p "$app/Contents/Frameworks"
    cp "$runtime_app"/Contents/Frameworks/lib{EGL,GLESv2}.dylib "$app/Contents/Frameworks/"
  else
    echo "export: $spec uses env.layers.gl but there is no ANGLE (scripts/build-angle.sh): appGl false" >&2
  fi
fi
cp -R "$tmp/stage/widgets" "$tmp/stage/fonts" "$app/Contents/Resources/"
[[ -d $tmp/stage/data ]] && cp -R "$tmp/stage/data" "$app/Contents/Resources/"
cp "$closure" "$app/Contents/Resources/closure.json"
tools/export/render-icon.sh "$root" --icns "$app/Contents/Resources/AppIcon.icns" >&2
node -e '
const c = require(process.argv[1]);
const w = (c.manifest && c.manifest.window) || {};
const out = { root: c.spec, entry: c.entry, standalone: true, name: process.argv[2],
              window: { w: w.w || 600, h: w.h || 800, minW: w.minW || 360, minH: w.minH || 480 } };
if (c.manifest && c.manifest.projects) out.projects = true;   // Berrry Agent: one window per project folder
if (process.argv[4]) Object.assign(out, JSON.parse(require("fs").readFileSync(process.argv[4], "utf8")));
require("fs").writeFileSync(process.argv[3], JSON.stringify(out, null, 2) + "\n");
' "$closure" "$name" "$app/Contents/Resources/berrry-app.json" "$app_json"

plist="$app/Contents/Info.plist"
cat > "$plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
  <key>NSSupportsAutomaticTermination</key><false/>
  <key>NSSupportsSuddenTermination</key><false/>
</dict>
</plist>
EOF
plutil -replace CFBundleExecutable -string "$exe" "$plist"
plutil -replace CFBundleIdentifier -string "$bundle_id" "$plist"
plutil -replace CFBundleName -string "$name" "$plist"
plutil -replace CFBundleDisplayName -string "$name" "$plist"
plutil -replace CFBundleShortVersionString -string "$version" "$plist"
plutil -replace CFBundleVersion -string "$(git rev-list --count HEAD 2>/dev/null || echo 1)" "$plist"
plutil -replace LSApplicationCategoryType -string "$category" "$plist"

# 5. Ad-hoc signature: this Mac only.
codesign --force --sign - "$app" >/dev/null
codesign --verify "$app"
size=$(du -sh "$app" | cut -f1)
echo "exported $app ($size, $bundle_id, root $root)"
if (( open_app )); then open -n "$app"; fi
