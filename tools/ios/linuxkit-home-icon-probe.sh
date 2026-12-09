#!/bin/bash
# A home-screen launch of the GPL build, measured with no person at the iPad:
#
#   tools/ios/linuxkit-home-icon-probe.sh KEEPALIVE(0|1) TAG
#
# Kills a running Berrry (an icon tap would only resume it, and it reads
# probe-bg.env at launch), starts linuxkit-background-probe.sh --attach, then
# runs BerrryUITests/HomeIconLaunchTests: it taps the Berrry icon on
# SpringBoard, waits until the guest server (127.0.0.1:7070) answers and
# presses Home. The runner never launches or touches com.berrry.os, so the app
# is an ordinary user launch. Needs the linuxkit build-for-testing in
# build/ios-linuxkit (BERRRY_LINUXKIT=1 BERRRY_IOS_DERIVED_DATA=build/ios-linuxkit
# bash scripts/build-ios.sh iphoneos -allowProvisioningUpdates build-for-testing),
# the iPad on USB, unlocked, Auto-Lock off. Results: build/ios-probe/home-TAG.txt.
set -u
cd "$(dirname "$0")/../.."
. tools/devices.sh; berrry_load_devices "$PWD"; : "${IPAD_UDID:?set IPAD_UDID}"
KA=${1:?keepalive 0 or 1}; TAG=${2:?tag}; D=build/ios-probe
# A running Berrry would only be resumed by the icon tap and never reread
# probe-bg.env: kill it so the tap is a fresh launch.
for pid in $(xcrun devicectl device info processes --device "$IPAD_UDID" 2>/dev/null | awk '$2 ~ "Berrry[.]app/Berrry$" {print $1}'); do
  xcrun devicectl device process terminate --device "$IPAD_UDID" --pid "$pid" >/dev/null 2>&1 && echo "killed stale Berrry pid $pid"
done
mkdir -p $D; bash tools/ios/linuxkit-background-probe.sh --attach "$KA" $D/home-$TAG.txt 10,60,300 > $D/home-$TAG.run.log 2>&1 & P=$!
for i in $(seq 1 60); do grep -q ready $D/home-$TAG.run.log 2>/dev/null && break; sleep 1; done
rm -rf $D/homeicon-$TAG.xcresult
xcodebuild test-without-building -xctestrun build/ios-linuxkit/Build/Products/Berrry_iphoneos18.2-arm64.xctestrun \
  -destination "platform=iOS,id=$IPAD_UDID" -only-testing:BerrryUITests/HomeIconLaunchTests \
  -resultBundlePath $D/homeicon-$TAG.xcresult > $D/homeicon-$TAG.test.log 2>&1
echo "uitest rc=$?"; grep -E "HOMEICON|passed|failed|error:" $D/homeicon-$TAG.test.log | head -5
wait $P; echo "probe rc=$?"; cat $D/home-$TAG.txt
