# Berrry OS on iPad / iPhone

The initial native iOS port is an app, with a UIKit surface displaying the
same grayscale framebuffer and widget JavaScript as the Kindle host. It
requires iOS 16 or later. It does not replace iPadOS or provide a local shell.

## Architecture

`app/ios/Runtime.m` embeds `tools/kindle/berrry-js-runner.c` with
`BERRRY_EMBEDDED` (no command-line main) and `BERRRY_IOS` (no PTY or subprocess
HTTP). Initialization is shared with the CLI host. The renderer, module loader,
widget contract, input dispatch, route stack, persistence, fonts, and Berrry
keyboard are compiled from the existing engine, not duplicated in a third host.
`Main.m` owns UIKit presentation, safe-area layout, physical keyboard events,
and touch translation. QuickJS and all callbacks stay on the main thread.
`NSURLSession` supplies asynchronous HTTP, replacing curl subprocesses.

Capabilities enable core widgets and network, and disable Android providers,
telephony, local terminal/agents, camera, audio, GPS, browser, and maps.
The launcher filters on capabilities for every host that supplies them.

This first version uses a portrait canvas in UIKit points and scales that
canvas if the view size changes. It uses the Berrry on-screen keyboard. Native
IME composition, full resolution reflow on resize, hot reload, clipboard
integration, and additional native providers remain future work.

## Build

Requires Xcode with iOS platform support and `xcodegen` on PATH. The build
script reuses the pinned QuickJS 2026-06-04 dependency from the Kindle build.

```sh
bash scripts/build-ios.sh iphonesimulator CODE_SIGN_IDENTITY=- ARCHS=arm64
xcrun simctl install booted build/ios/Build/Products/Debug-iphonesimulator/Berrry.app
xcrun simctl launch booted com.berrry.os
```

For hardware, sign in through Xcode Settings > Accounts, trust the Mac on the
iPad, enable Developer Mode when prompted, then build with automatic signing:

```sh
bash scripts/build-ios.sh iphoneos -allowProvisioningUpdates
open app/ios/Berrry.xcodeproj
```

Choose the connected iPad in Xcode and Run. For a different signing team, pass
`DEVELOPMENT_TEAM=YOUR_TEAM_ID` to the build script or select the team in Xcode.
The generated project and Info.plist are ignored; edit `project.yml` instead.
Signing and installing do not require uninstalling an existing app.

## Data and resources

The canvas renders at the attached screen's pixel scale (2x on the iPad Air),
with matching engine density, touch coordinates, and accessibility bounds.
iOS leaves the unsupported retained-layer API absent so widgets draw static
fallbacks, including the filled active-page dot and pager arrows.

The build copies widget JavaScript and the existing default font into the app
bundle. It does not bundle `vibe/data` or existing user state. Writable data
lives in `Documents/data`, saved widget state and routes in `Documents/state`.
File sharing exposes Documents through Finder / Files. App updates preserve it.

The engine persists changes during rendering and at background/termination
boundaries. No development endpoint or remote-control listener is exposed.

## Validation

```sh
xcodebuild -project app/ios/Berrry.xcodeproj -scheme Berrry \
  -destination 'platform=iOS Simulator,name=iPad (10th generation)' \
  -derivedDataPath build/ios CODE_SIGN_IDENTITY=- test
bash tools/kindle/build-berrry-js-runner.sh host
bash tools/lint-render-input.sh
python3 tools/ios/test-http.py
```

The UI smoke test navigates from the dashboard to the app grid, checks that
unsupported phone functionality is hidden, opens Notes, types through the
Berrry keyboard, navigates back, and relaunches to check saved navigation.
Debug UI tests use a UUID directory under Documents/TestRuns to isolate state
without resetting the app. The same directory survives the relaunch check. Screenshots are attached to the Xcode test result.

The native smoke test compiles the actual iOS adapter for macOS and checks
POST, headers, body, JSON and invalid-URL errors against a local fixture. It
also verifies hardware/overlay typing, cursor position, cancelled touches,
and note writes in a temporary Documents directory.
This complements the simulator UI tests; it does not substitute for testing
network access on the physical iPad.
The native test also checks the 2x framebuffer and samples actual pager pixels
to verify that only the selected dot is filled after changing pages.

## Physical iPad bring-up (2026-10-15)

The iPad Air 5 on iPadOS 16.5.1 is paired, Developer Mode is enabled, and
Apple Development signing works. USB installation succeeded with:

```sh
ios-deploy --id 00008103-0009313214D0801E \
  --bundle build/ios-device/Build/Products/Debug-iphoneos/Berrry.app --no-wifi
```

The host tool is `ios-deploy` 1.12.2 (`brew install ios-deploy`). If its launch
path cannot locate Symbols, populate the matching DeviceSupport directory:

```sh
ios-deploy --id 00008103-0009313214D0801E --no-wifi \
  --symbols "$HOME/Library/Developer/Xcode/iOS DeviceSupport/16.5.1 (20F75)/Symbols"
ios-deploy --id 00008103-0009313214D0801E --no-wifi --noinstall --justlaunch \
  --bundle build/ios-device/Build/Products/Debug-iphoneos/Berrry.app
ios-deploy --id 00008103-0009313214D0801E --no-wifi \
  --bundle_id com.berrry.os --get_pid
```

Launch succeeded and the independent process check returned PID 513 after
the launcher exited. Home state files were also confirmed in Documents/state.
Always specify the iPad UDID: Xcode's GUI had selected the attached iPhone,
producing a misleading locked-device dialog. A temporary xctrace launch ends
with its recording and should not be used to leave the app running.
