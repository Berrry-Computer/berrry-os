# Standalone apps: one Berrry app as its own Mac and iOS app

Status: built 2026-12-14. Berrry Wine (`com.berrry.wine`) and Berrry Chess
(`com.berrry.chess`) build for the Mac and iOS from one JSON file each. The
Mac builds are Developer ID signed and pass Gatekeeper's local check. Not
done yet, because each needs the owner's account: notarization, the
TestFlight upload, and App Store Connect validation.

Any app under `os/apps/` can ship as an app of its own, with its own name,
bundle id, icon and data sandbox. Example: Berrry Wine released apart from
the full Berrry OS. It is the same runtime binary as the OS
(`hosts/ios/Runtime.m` on both platforms, with `engine/` underneath). The
widget tree is the only thing that changes:
- The OS bundles all of `os/`.
- A standalone app bundles only its file closure (`tools/export/app-closure.mjs`)
  and starts at its root spec instead of `home_launcher`.

## The manifest: `release/apps/<id>.json`

A new app needs only this one file:

```json
{
  "id": "wine",
  "name": "Berrry Wine",
  "bundleId": "com.berrry.wine",
  "root": "app.wine@full()",
  "version": "0.1.0",
  "include": [],
  "features": { "wine": true, "angle": true, "wineCatalog": "store" },
  "mac": { "category": "public.app-category.games", "window": { "w": 1024, "h": 768, "minW": 640, "minH": 480 } }
}
```

| key | default | meaning |
| --- | --- | --- |
| `id` | the file name | must match the file name |
| `name` | required | display name, Mac app name, window title |
| `productName` | `name` without spaces etc. | Xcode product / executable (`BerrryWine`) |
| `bundleId` | required | `com.berrry.<id>`; also the Mac data dir name |
| `root` | required | the spec the app opens into, with its `()` |
| `icon` | `root` | spec whose `icon.js` becomes the app icon (rendered at 1024) |
| `version` | `0.1.0` | `CFBundleShortVersionString`; the build number is always `git rev-list --count HEAD` |
| `include` | `[]` | extra `os/` paths the closure scan cannot see (data files, dynamically required modules), or `"all"` = the whole tree (the OS) |
| `standalone` | `include != "all"` | root has no Back, the capabilities below are off, no bridge |
| `features` | all false | `wine` (link the wasm2c guest), `angle` (bundle ANGLE on the Mac), `claudeHost`, `curlNative`, `linuxkit`, `bridge` (BCP socket stays on), `terminal` (default: on for `os`, off for a standalone app; see "Without the terminal"), `wineCatalog` (`"full"` default, or `"store"`: only redistributable programs, `docs/berrry-wine.md` "Store catalog"; `BERRRY_WINE_CATALOG=full` overrides it at build time) |
| `capabilities` | see below | `{key: bool}` overrides applied to `env.capabilities` |
| `mac` | `{}` | `category` (LSApplicationCategoryType), `window` (w, h, minW, minH) |
| `ios` | `{}` | `displayName`, `orientations`, `ipadToBottom` (on iPad the canvas runs under the home indicator, which hides itself; the app reads `env.screen.safeInsetBottom`) |
| `description` | `""` | one line, for listings |
| `_comment` | | ignored |

Unknown keys are an error. `node tools/export/app-manifest.mjs show <id>`
prints the manifest with its defaults filled in, and `list` prints the ids.
The repo has three: `wine`, `chess` and `os`. `chess` is the plain case: no
features, no includes, 9 lines.

A standalone app turns these capabilities off: `pty terminal localCommands
bgAgent deepLink openIn folderAccess linuxGuest appList`. An app that needs
one back adds it under `capabilities`.

## Commands

```bash
scripts/build-app.sh <id> mac                         # -> build/apps/<id>/mac/<Name>.app (ad-hoc signed)
scripts/build-app.sh <id> iphonesimulator CODE_SIGN_IDENTITY=-
scripts/build-app.sh <id> iphoneos -allowProvisioningUpdates   # dev-signed, APPLE_TEAM
scripts/release-mac.sh <id|os>                        # Developer ID, hardened runtime, [notarize], zip + dmg
scripts/release-ios-testflight.sh [--adhoc] <id|os>   # archive, scan, export .ipa, [validate + upload]
```

On iOS, `os` means the shared `hosts/ios/project.yml` through
`scripts/build-ios.sh`. A new env switch picks the configuration and action
there: `BERRRY_IOS_CONFIG` (default Debug) and `BERRRY_IOS_ACTION` (default
build). On the Mac, `os` means the whole OS running from widgets bundled
inside the app rather than from a checkout, with its data in
`~/Library/Application Support/com.berrry.os`.

### What build-app.sh does

**Mac**

1. `scripts/build-mac.sh` builds the runtime.
   - With `features.wine`, it builds with `BERRRY_WINE=1` into
     `build/mac-wine/` (`BERRRY_MAC_OUT`).
   - Otherwise it uses the default `build/mac/`. That output is unchanged.
2. `scripts/export-mac-app.sh <root> --runtime <that app> ...` does the
   rest. It existed before this change and gained four flags: `--runtime`,
   `--angle`, `--include` and `--app-json`. It:
   - stages the closure into `Contents/Resources/widgets`, with its fonts;
   - renders the icon from `icon.js`;
   - writes `berrry-app.json` and `Info.plist`;
   - copies ANGLE when the app needs it;
   - signs ad hoc.

**iOS**

The shared project is never edited. Instead:

1. The closure is staged into `build/apps/<id>/ios/stage` (`--strict`, so an
   unresolved `require` fails the build).
2. An asset catalog is made: the OS's catalog, but its `AppIcon-1024.png` is
   `icon.js` rendered at 1024 px with a 10% inset, flattened onto white.
   App Store Connect refuses an icon that has an alpha channel.
3. `tools/ios/standalone-project.rb` makes a copy of `hosts/ios/project.yml`.
   The copy:
   - keeps only the app target, with every relative path made absolute;
   - sets the manifest's bundle id and product name;
   - has `BERRRY_CLAUDE_HOST=0`, `BERRRY_LINUXKIT=0`, and
     `BERRRY_CURL_NATIVE` taken from the manifest;
   - without `features.terminal`: `BERRRY_TERMINAL=0`, and drops the
     `Command*` sources, `TerminalSession`, `ClaudeHost/`, `engine/claude_host/`,
     the vfs (`tools/ios/vfs/`), the `vibe-testbed` command
     (`hosts/kindle/kindle.c`) and the `ios_system` dependency;
   - drops the command tools, WASI binaries, Claude host payload, share
     extension, entitlements and app group;
   - keeps an Info.plist with only the keys the app needs: display name,
     version, launch colour, `ITSAppUsesNonExemptEncryption=NO`, and purpose
     strings that name the app.
4. `xcodegen` generates the project into `build/apps/<id>/ios/`.
5. `xcodebuild` builds it. `BERRRY_XCODE_CONFIG` and `BERRRY_XCODE_ACTION`
   pick the configuration and the action.

**At run time**

`hosts/ios/Runtime.m` (`load_bundled_app`) reads `berrry-app.json` from the
bundle, on iOS and on the Mac. Its fields:

- `entry`: the root widget, replacing `home_launcher`.
- `standalone: true`:
  - never runs from a checkout, and never cold-starts the OS's `iOS-repo`
    copy;
  - starts no BCP bridge unless `bridge` is true;
  - publishes `env.system.standalone`, `env.system.appName` and
    `env.system.appRoot`.
- `capabilities`: overrides for `env.capabilities`.

In `_stdlib.js`, `atStandaloneRoot(env)` is true on the app's own root.
There, `drawHeader` draws no Back button and the floating Back key is not
added. Back at the root goes nowhere.

### What a standalone app drops

Compared with the full OS:
- the launcher, the terminal and the PTY;
- the agents and the Claude host;
- the command frameworks (git, rg, gh, codex, fx);
- the WASI tools and the share extension;
- the `berrry://` scheme and Open In;
- the app group and the BCP bridge;
- every widget outside the closure.

State and data live in the app's own container. On the Mac that is
`~/Library/Application Support/<bundleId>/` (`data/`, `state/`,
`private/`). On iOS it is the app's sandbox, as before. Two standalone apps
never share state with each other or with the OS.

### Without the terminal (`BERRRY_TERMINAL=0`)

`features.terminal` is off by default for a standalone app (wine, chess).
Such a build compiles the terminal out rather than leaving it unreached:

- `hosts/ios/Runtime.h` defaults `BERRRY_TERMINAL` to 1; the standalone
  project (`tools/ios/standalone-project.rb`) and `scripts/build-mac.sh`
  (`BERRRY_TERMINAL=0`, output `build/mac-noterm` / `build/mac-wine-noterm`)
  set 0.
- `Runtime.m` then leaves every `term_*` hook and `run_command` NULL, so
  `env.termStart` answers false (ENOSYS, `engine/terminal.c`), and forces
  `pty`, `terminal` and `localCommands` false in `env.capabilities`; no
  `berrry-app.json` override can turn them back on.
- iOS: `NativeServices.m` has no `terminal.*` operations, `Main.m`
  registers no commands and writes no gitconfig, `VirtualPaths.m` keeps
  paths real (no vfs, so no `dlsym`), and `BerrryUserHome` moves there from
  `CommandJob.m`. `ios_system.framework` is not linked or embedded, and
  `tools/ios/build-command-frameworks.sh` does not run.
- Mac: `hosts/pty_posix.c`, `MacAgents.m` and `engine/posix_run.h` are not
  compiled; `hosts/mac/AppleHostStubs.m` has weak stubs for the agent
  entry points the window code calls.

The full OS (`scripts/build-ios.sh`, the default `scripts/build-mac.sh`,
`build-app.sh os`) keeps `BERRRY_TERMINAL=1` and is unchanged.

`tools/ios/static-scan.sh <App.app>` is the scan the release script runs
(`nm -u` of every Mach-O for fork/vfork/exec*/posix_spawn/system/popen/
dlopen/dlsym/`_NSGetExecutablePath`, plus private-framework and `/bin/sh`
strings).

| Berrry Wine, 2026-12-14 | before | after (`BERRRY_TERMINAL=0`) |
| --- | --- | --- |
| iOS Release, main binary imports | `__NSGetExecutablePath _dlopen _dlsym _execv _execvp _fork` | `_dlsym` (compiler-rt's `@available` check, `os_version_check.c`; in every iOS app) |
| iOS Release, other Mach-Os | `ios_system`: `_dlsym` | none (no Frameworks/) |
| iOS strings | `/bin/sh`, `/usr/bin/sh` | none |
| iOS main binary, stripped | 12,121,168 B (archive, signed) | 11,756,064 B (unsigned) |
| iOS .app | 17.3 MB (archive, incl. 240 KB `ios_system`) | 16.6 MB (stripped binary, unsigned) |
| Mac main binary imports | `_execve _fork _forkpty _posix_spawn`, string `/bin/sh` | none |
| Mac main binary | 11,517,008 B | 11,474,256 B (app still 21 MB, most of it ANGLE + wine) |

The remaining `dlopen`/`dlsym`/`_NSGetExecutablePath` on the Mac are in
ANGLE's `libEGL`/`libGLESv2` (bundled code, allowed). The iOS Debug
simulator build also shows `_dlsym` from Xcode's previews stub
(`libPreviewsJITStubExecutor.a`), Debug only.

### Sizes (2026-12-14, arm64)

| | Mac .app | Mac zip / dmg | iOS .app (Release archive) |
| --- | --- | --- | --- |
| Berrry OS, full | 61 MB (with wine + ANGLE) | 30 / 34 MB | 486 MB |
| Berrry Wine | 21 MB | 8.3 / 10 MB | 17 MB |
| Berrry Chess | 7.4 MB | | |

On the Mac, the default `scripts/build-mac.sh` app is 45 MB (no wine, run
from the checkout). In Berrry Wine, the Windows programs, fonts and
soundfont are not in the app. They are fetched from berrry.wine into
`data/wine/` the first time a program is opened, as in the OS
(`docs/berrry-wine.md`, "Windows content").

## Mac: Developer ID

`scripts/release-mac.sh <id|os>` runs these steps:

1. Builds the app, or with `BERRRY_SKIP_BUILD=1` uses the one already built,
   and copies it to `build/release/<id>-mac/`.
2. Signs the dylibs, then the app, with `--options runtime --timestamp` and
   the first "Developer ID Application" identity in the keychain
   (`BERRRY_DEVID` overrides).
3. Uses an empty entitlements file:
   - Nothing generates code at run time: QuickJS interprets, wine is wasm2c
     AOT C, and ANGLE compiles shaders through Metal. So no JIT or
     unsigned-memory entitlement is needed.
   - The ANGLE dylibs are signed by the same team, so library validation
     stays on.
   - The Mac host has no camera, microphone or location services yet.
4. Runs `codesign --verify --deep --strict` and `spctl -a -vv`.
5. Notarizes only if `BERRRY_NOTARY_PROFILE` is set:
   `xcrun notarytool submit --wait` on the zip, then `stapler staple` and
   `validate`, then re-zips. The DMG is submitted and stapled too.
6. If `BERRRY_NOTARY_PROFILE` is not set, prints the one
   `notarytool store-credentials` command the owner has to run and stops
   after packaging.
7. Writes `build/release/<Name>-<version>-mac.zip` and `.dmg`. The DMG holds
   the app and an Applications link, and is signed.

Verified on 2026-12-14:
- Berrry Wine: `valid on disk`, `satisfies its Designated Requirement`,
  `flags=0x10000(runtime)`, `spctl`: `accepted, source=Developer ID`.
- The signed copy launches, opens straight into the Win98 desktop, and
  downloads and runs Minesweeper (ANGLE Metal, `app GL up: OpenGL ES 3.0`).
- `release-mac.sh os`: the same checks pass, and the signed app opens the
  launcher from its bundled widgets.

Gatekeeper's `accepted` here is local: the app is not quarantined yet. A
downloaded copy needs the notarization ticket.

## iOS: TestFlight

`scripts/release-ios-testflight.sh <id|os>` runs these steps:

1. Archive: `BERRRY_XCODE_CONFIG=Release BERRRY_XCODE_ACTION=archive
   build-app.sh <id> iphoneos -archivePath ... -allowProvisioningUpdates`,
   plus the API key arguments when the key is set.
2. Static pass: `nm -u` on every Mach-O in the app, for the exec/fork
   family, `posix_spawn`, `system`, `popen`, `ptrace`, `dlopen`/`dlsym`,
   `syscall`, `csops` and `_NSGetExecutablePath`, plus `strings` for
   PrivateFrameworks and absolute system paths. The result goes to
   `build/release/<id>-ios/static-scan.txt`.
3. `ExportOptions.plist`: method `app-store-connect` (`--adhoc`:
   `release-testing`), automatic signing, team from `APPLE_TEAM`, the
   build's version and build number kept as they are.
4. `xcodebuild -exportArchive` to an `.ipa`. This step always runs, and its
   output is `build/release/<Name>-<version>-<build>-ios.ipa`.
5. With the key set:
   - `xcrun altool --validate-app` (the key is found through a temporary
     `API_PRIVATE_KEYS_DIR` symlink);
   - then the export again with `destination upload`;
   - the logs go to `build/release/<id>-ios/{validate,upload}.log`.
6. Without the key, prints the owner's steps.

The API key comes from three environment variables. Their values are never
printed.
- `BERRRY_ASC_KEY_PATH`: the `.p8` file
- `BERRRY_ASC_KEY_ID`
- `BERRRY_ASC_ISSUER_ID`

Build number and encryption: `CURRENT_PROJECT_VERSION` is the commit count,
so a new upload needs a new commit. `ITSAppUsesNonExemptEncryption` is
`NO` in both projects (see the caveat under Store readiness).

## Owner actions (one time)

The repo cannot do these:

1. **Notarization profile**:
   `xcrun notarytool store-credentials berrry-notary --apple-id <apple id> --team-id 9532C74ZP2`.
   - It asks for an app-specific password (appleid.apple.com).
   - Or use `--key AuthKey_<id>.p8 --key-id <id> --issuer <uuid>`.
   - Then run `BERRRY_NOTARY_PROFILE=berrry-notary scripts/release-mac.sh wine`.
2. **App Store Connect API key**:
   - Users and Access > Integrations > App Store Connect API > Team Keys > +.
   - Download the `.p8` once and keep it outside the repo.
   - Role: App Manager is enough to upload. But the export on this Mac
     failed with `Team "..." does not have permission to create "iOS App
     Store" provisioning profiles` and `No signing certificate "iOS
     Distribution" found`. The Xcode account signed in here cannot make
     distribution profiles or certificates.
   - Two ways to fix that:
     - give the key the **Admin** role, which cloud-managed distribution
       signing needs; or
     - have the Account Holder or an Admin create an Apple Distribution
       certificate in Xcode (Settings > Accounts > Manage Certificates) on
       this Mac once.
3. **App records**:
   - Apps > + > New App, once per bundle id: `com.berrry.os` and
     `com.berrry.wine` (and `com.berrry.chess` if it ships).
   - The API cannot create app records.
   - Register a bundle id under developer.apple.com > Identifiers first if
     the form does not offer it. `-allowProvisioningUpdates` registered
     `com.berrry.wine` for development signing on 2026-12-14.
4. **Internal testers**: TestFlight > Internal Testing > a group with the
   testers, who must be App Store Connect users. Builds reach internal
   testers without review.
5. **App group**: leave it off. `BERRRY_APP_GROUP=1` (os only) needs
   `group.com.berrry.os` registered once in Xcode.

## Store readiness

App Store Connect validation (`altool --validate-app`) has not run yet: it
needs the API key (owner action 2). When it runs, record every error here,
with its ITMS code and the fix.

| flavor | validation | errors |
| --- | --- | --- |
| wine | not run (no key) | export stopped: `No signing certificate "iOS Distribution" found`, `Team ... does not have permission to create "iOS App Store" provisioning profiles` (same for `--adhoc`: "iOS Ad Hoc") |
| os | not run (no key) | same, plus `No profiles for 'com.berrry.os.share'` (the share extension needs its own profile) |

Static pass, 2026-12-14, Release archives (`static-scan.txt`):

| flavor | symbols that would likely be flagged |
| --- | --- |
| wine | before `BERRRY_TERMINAL=0`: main binary `_fork _execv _execvp _dlopen _dlsym __NSGetExecutablePath`; strings `/bin/sh`, `/usr/bin/sh`; `ios_system`: `_dlsym`. After (Release build, not yet archived): `_dlsym` only (compiler-rt) |
| os | main binary: the same as wine; `shell`: `_fork _vfork`; `curl_ios`: `_execl _fork`; `GhEmbedded`: `_execve _fork`; `CodexEmbedded`, `RipgrepEmbedded`: `_fork`; `openssl`: `_dlopen`; `_dlsym` in 15 frameworks; `#!/bin/sh` strings in lg2, Codex, Fx, Ripgrep |

How to read the table:

- **fork/exec in wine.** They came from the `vibe-testbed` command
  (`hosts/kindle/kindle.c` built as a library: fork, execv, execvp,
  `/bin/sh`) and the command/vfs code, compiled into every flavor. A
  standalone app now builds with `BERRRY_TERMINAL=0` and compiles none of
  it ("Without the terminal" above).
- **dlopen/dlsym.** Allowed for bundled code. `ios_system` uses `dlsym` to
  find its commands in embedded frameworks, which is fine in the OS
  flavor; a standalone app no longer links it.
- **The OS flavor.** It also embeds the command frameworks (git, rg, gh,
  codex, fx), WASI tools run by wasm3, and the Claude host, and it uses a
  silent-audio keepalive unless `BERRRY_STORE=1`. It is a DIY dev-mode
  build. Internal TestFlight is not reviewed, so it can ship there. Do not
  expect external TestFlight or the Store to accept it as it is.
- **Encryption.** `ITSAppUsesNonExemptEncryption=NO` is right for the
  standalone apps, which use only the system's TLS (NSURLSession). The OS
  flavor also links OpenSSL and libssh2 (native curl, ssh). That still
  counts as standard encryption, but the owner may have to answer the
  export-compliance question (a France declaration, a US self-classification
  report) instead of this blanket NO before any external release.

## Open problems

- **Purpose strings are generic.** They name the app but are written for
  any app, because the runtime links Contacts, EventKit, Photos,
  AVFoundation and CoreLocation whatever the closure uses, and App Store
  Connect refuses a binary that references one of them without its string
  (ITMS-90683). A manifest `permissions` list would have to compile out
  the providers it leaves off: `ContactsProvider`, `CalendarProvider`,
  `PhotosProvider`, `LocationProvider`, `CameraController`, `AudioCapture`
  and their `NativeServices.m` operations (about 12 call sites) behind
  defines, the same pattern as `BERRRY_TERMINAL`, plus the Info.plist keys
  and `-framework` links in `standalone-project.rb`. Estimate: 1 agent run,
  ~200 changed lines; not done.
- **No universal Mac binary** (arm64 only). M4 in `docs/mac-berrry-os.md`
  wants `x86_64` too.
- **Back at the root.** Apps that draw a Back key through the retained
  `ui` header, rather than `drawHeader`, still show it at a standalone root.
  The key does nothing there.
- **iPhone install of the dev-signed Berrry Wine** (2026-12-14):
  `devicectl` stopped with `kAMDMobileImageMounterDeviceLocked: The device
  is locked`. The phone needs unlocking, then a retry with
  `xcrun devicectl device install app --device <iPhone> build/apps/wine/ios/dd/Build/Products/Debug-iphoneos/BerrryWine.app`.
