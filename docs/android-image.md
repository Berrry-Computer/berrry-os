# Berrry OS Android image: Berrry as a system app and the launcher

Status: **design only** (December 2026). Nothing in this doc has been flashed
or installed. The Nexus 5X facts below were read over adb, read-only, on
serial `$N5X_SERIAL`.

```
TL;DR
 today       com.vibe.os = untrusted_app in /data/app, user picks it as Home,
             grants by dialog/Settings, updates need a tap, no e-ink control
 system app  /system/priv-app/Berrry + 3 XML files (privapp allowlist,
             default-permissions, sysconfig) = silent self-update
             (INSTALL_PACKAGES), WRITE_SECURE_SETTINGS, pre-granted SMS/phone/
             contacts/location/mic, Doze exemption, persistent process, only
             HOME on the image (no chooser, no duplicate-activity race).
             On the MP01 it is also the only way to call minimal_refresh.
 platform key  needed only for signature-level perms (STATUS_BAR_SERVICE,
             DEVICE_POWER, INJECT_EVENTS). Put those in a small helper APK;
             never change com.vibe.os's own key (it would wipe files/).
 ladder      0 adb grants (shell-access.md)   no unlock, 1 run, MP01 + N5X
             1 priv-app on N5X userdebug      adb remount, 1-2 runs
             2 Magisk module berrry-priv      any unlocked phone, 1-2 runs
             3 privilege helper com.vibe.os.sys, 2-3 runs (before 1/2 ship)
             4 LineageOS 15.1 bullhead image  4-6 runs, 120-150 GB, 16-32 GB RAM
             5 MP01: vendor priv-app slot (best) or unlock + Magisk; GSI loses
               MiniEink + the refresh lib (they live on /system)
 N5X         bullhead, 8.1 userdebug OPM1.171019.022.A1, non-Treble,
             1.8 GB RAM, /system 2.9 G (1.0 G free), privapp=enforce,
             unlocked (orange), Google account present -> device owner refused
 biggest risk  Berrry's uid also runs the PTY and the agents: priv-app
             powers go to every prompt-injected shell. Split them out.
 do first    step 0 + step 1 on the N5X, step 3 before anything ships
```

Related: `docs/eink-refresh-service.md` (why refresh control is blocked),
`docs/system-grants.md` (the three grant tiers), `docs/shell-access.md` (adb
grants, "tier 0" here), `docs/default-apps.md`, `docs/sms-default-app.md`,
`docs/phone-default-dialer.md`, `docs/security-modes.md`,
`docs/architecture.md` "Home button", `docs/releases.md`,
`docs/ascii-box-builds.md`.

## 1. What a system build unlocks

Today Berrry is `com.vibe.os` in `/data/app`, SELinux domain `untrusted_app`,
signed with the release keystore (`KEYSTORE_PATH` in the `Makefile`; the debug
keystore by default). On the N5X right now: `pkgFlags=[ HAS_CODE
ALLOW_CLEAR_USER_DATA ]`, 13 permissions granted, HOME resolves to
`com.android.internal.app.ResolverActivity` (no default set; the stock
`com.google.android.launcher` is the other HOME).

Three levels of "system":

```
level            where                          SELinux      gets
system app       /system/app                    untrusted_app* persistent, sysconfig, default-permissions
priv-app         /system/priv-app (+allowlist)  priv_app     + signature|privileged perms
platform-signed  any, signed with platform key  platform_app + signature-only perms
(* Android 8.1 puts non-priv system apps in untrusted_app; priv-apps in priv_app)
```

Mapping to real Berrry problems:

| Problem today | Fix in an image | Needs |
| --- | --- | --- |
| E-ink refresh: `ServiceManager.getService("minimal_refresh")` returns null for `untrusted_app` (`docs/eink-refresh-service.md`) | Berrry outside `untrusted_app`. Which domain the vendor sepolicy allows `find` for (`priv_app`? `platform_app`? `system_app`?) is unknown until we read the MP01 `vendor_service_contexts` / `*.cil`. | MP01 only (the N5X has no e-ink). Priv-app at minimum, maybe the vendor's platform key. Root (`service call minimal_refresh`) is the fallback. |
| Home ownership: a second `VibeNativeActivity` on Home (fixed by the `HomeActivity` trampoline, `b267879b`); the chooser at first boot | Remove the other HOME apps from the image (`LOCAL_OVERRIDES_PACKAGES := Launcher3 Trebuchet`). The only HOME activity wins with no chooser. On Android 10+ add `config_defaultRoleHolders` = `android.app.role.HOME: com.vibe.os`. Keep `HomeActivity`: the duplicate-task race is about task placement, not about who holds the role. | system app (or none: `cmd package set-home-activity com.vibe.os/.HomeActivity` works from adb today, API 24+) |
| `WRITE_SECURE_SETTINGS` (animation scales 0 on e-ink, stay-awake, default SMS/dialer on 8.1, enabling our own notification listener / a11y service) | allowlist entry | priv-app (`signature\|privileged\|development`: `pm grant` from adb also works today) |
| Silent install/update of itself (`os/services/updater/index.js` fires `ACTION_VIEW` and waits for a tap) | `PackageInstaller` session commit, no UI. A /data update of a priv-app keeps priv status as long as it is signed with the same key as the /system copy. | priv-app (`INSTALL_PACKAGES` is `signature\|privileged`) |
| Dangerous perms by dialog (SMS, phone, call log, contacts, calendar, location, mic, camera, storage) | `/system/etc/default-permissions/default-permissions-berrry.xml`. `DefaultPermissionGrantPolicy` reads `etc/default-permissions` on /system and /vendor and only honours packages that are on the system image (`getSystemPackageLPr` -> `pkg.isSystemApp()`), [source (oreo-mr1)](https://android.googlesource.com/platform/frameworks/base/+/refs/heads/oreo-mr1-release/services/core/java/com/android/server/pm/DefaultPermissionGrantPolicy.java). Grants are not fixed: the user can still revoke. | system app (priv not required) |
| Privileged perms in general | `/system/etc/permissions/privapp-permissions-berrry.xml`. N5X has `ro.control_privapp_permissions=enforce`. On 8.1 a missing entry means "not granted"; **on Android 9+ a missing entry stops the device from booting** ([AOSP allowlist doc](https://source.android.com/docs/core/permissions/perms-allowlist)). The XML must sit on the same partition as the APK (/system, /product, /vendor; /system_ext on 11+). | priv-app |
| Doze / background kills of agents and services (`docs/background-jobs.md`, `AgentRunnerService`) | `/system/etc/sysconfig/berrry.xml`: `<allow-in-power-save package="com.vibe.os"/>`, `<allow-in-data-usage-save .../>`; `android:persistent="true"` on the application (honoured only for system apps: never LMK-killed, restarted on crash). Today: `dumpsys deviceidle whitelist +com.vibe.os` from adb. | system app |
| Status bar / lock screen (`DISABLE_KEYGUARD` only today) | `StatusBarManager.disable()` (hide expand, notification icons, recents button): `STATUS_BAR` is `signature\|privileged`. Replacing SystemUI's status bar (`STATUS_BAR_SERVICE`), `CONTROL_KEYGUARD`, `DEVICE_POWER` (sleep/wake), `INJECT_EVENTS` are **signature** (platform key). | priv-app / platform |
| Telephony roles (`docs/sms-default-app.md`, `docs/phone-default-dialer.md`) | 8.1: `Settings.Secure sms_default_application` / `dialer_default_application` with WRITE_SECURE_SETTINGS, or the default-permissions file plus the image making Berrry the only SMS/dialer. 10+: `config_defaultRoleHolders` overlay. `MODIFY_PHONE_STATE` and `READ_PRIVILEGED_PHONE_STATE` are `signature\|privileged`. | priv-app |
| Storage view lost after an APK update (MP01, `MANAGE_EXTERNAL_STORAGE` appop) | `MANAGE_APP_OPS_MODES` is `signature\|installer\|verifier`: a platform-signed helper can reset the appop itself. Not an issue on 8.1 (legacy storage). | platform |
| `REBOOT`, `RECOVERY` (OTA install), `CHANGE_COMPONENT_ENABLED_STATE` (hide stock apps), `CAPTURE_AUDIO_OUTPUT` (call recording) | allowlist entries | priv-app |

Rule of thumb: everything except the e-ink service on a vendor-locked phone,
status-bar replacement, input injection and power keys works as **priv-app
with Berrry's own key**. That matters because:

**Never change com.vibe.os's signing key.** A /system copy signed with the
platform key and a /data copy signed with the release key do not match: at
boot PMS discards the /data copy in favour of the system one, and a key change
on an installed app is otherwise only possible by uninstalling, which takes
the userland in `/data/data/com.vibe.os/files` (bootstrap `$PREFIX`,
claude-node, ssh keys, `CODEX_HOME`) with it. Ship
Berrry `PRESIGNED` with its current release key. Signature-only powers go to a
separate helper (section 6).

Key hygiene follows: once a key can update a priv-app, a leaked key ships
privileged code. Before step 1 ships to anyone, Berrry's release key must not
be the debug keystore. APK Signature Scheme v3 key rotation (API 28+) lets
existing installs move to a new key; on 8.1 (API 27) only a fresh install can.

## 2. Base options

Effort in agent runs (one run = one focused agent session, 1-3 h); wall time
includes builds and the user flashing.

| Option | What it is | Effort | Maintenance | Reach | Notes |
| --- | --- | --- | --- | --- | --- |
| 0. adb grants (`docs/shell-access.md`) | `pm grant`, `appops`, `deviceidle`, `set-home-activity`, `cmd role` | 1 run | none | every Android, no unlock | No priv perms, no silent install, no e-ink. Survives reboots and updates, not a factory reset. |
| 1. Device owner (`dpm set-device-owner`) | Berrry gets a `DeviceAdminReceiver` | 1-2 runs | low | any phone, **only with zero accounts** (fresh or reset) | Gives: `setPermissionGrantState`/`setPermissionPolicy(AUTO_GRANT)` (pre-grant dangerous perms), silent `PackageInstaller`, `addPersistentPreferredActivity` (HOME), `setStatusBarDisabled`, `setKeyguardDisabled`, `setApplicationHidden`, `reboot`. Not: `WRITE_SECURE_SETTINGS` beyond the `setSecureSetting` allowlist, e-ink service (still `untrusted_app`). Removable only by factory reset unless `android:testOnly`. Refused on the N5X today (a Google account is signed in); [AOSP testing setup](https://source.android.com/docs/devices/admin/testing-setup). |
| 2. Push to /system on a userdebug/eng build | `adb root; adb disable-verity; adb remount; adb push` | 1-2 runs | per device | dev phones only (N5X is userdebug) | Zero build infra. Reflash restores stock. The fastest real test of priv-app behaviour. |
| 3. Magisk module | systemless overlay: `system/priv-app/Berrry/`, `system/etc/permissions/`, `system/etc/default-permissions/`, `system/etc/sysconfig/` | 1-2 runs | low (Magisk is GPLv3, we ship only the module) | any unlocked phone Magisk supports (Android 6+; v26 dropped 5.x, [Magisk](https://en.wikipedia.org/wiki/Magisk_(software))) | The same 4 files as a ROM, so it is also the ROM's dry run. Root on the phone is a cost in itself (section 6). User flashes a patched `boot.img`. |
| 4. Privapp XML overlay only | add just the XML, keep Berrry in /data | - | - | - | Does not work: the allowlist only applies to packages scanned from the priv-app dir of the same partition. |
| 5. LineageOS | device tree + vendor blobs, Berrry as `PRODUCT_PACKAGES` | 4-6 runs, then ~1 run per monthly merge | medium | ~one device tree per phone | bullhead: official 14.1 and 15.1 only, retired 2020 ([wiki](https://wiki.lineageos.org/devices/bullhead/), [9to5google](https://9to5google.com/2020/03/02/nexus-5x-6p-pixel-c-plus-more-all-lose-official-lineageos-support)); unofficial 17.1 builds exist with mixed boot reports ([XDA](https://forum.xda-developers.com/t/rom-unofficial-lineageos-17-1-blod-patched-2021-08-09.4049993/post-82881471)). |
| 6. AOSP | Google's tree, bullhead last supported on oreo-mr1 | 4-6 runs | high (no security merges for bullhead since 2018) | Pixels + Nexus only | Lineage 15.1 is the same 8.1 with ~2 years more patches; no reason to pick raw AOSP for bullhead. |
| 7. GSI (Treble) | one `system.img` over the phone's own vendor | 3-5 runs once, then per GSI release | low-medium | every Treble phone launched with 9+ whose bootloader unlocks | N5X: **no** (`ro.treble.enabled=false`). MP01: plausible (MT6789, Android 14) but loses vendor bits on /system, see section 4. Google GSIs are "not intended for general use" ([release notes](https://developer.android.com/about/versions/15/gsi-release-notes)); TrebleDroid-based A15 builds still appear ([Fairphone forum](https://forum.fairphone.com/t/android-15-with-gapps-for-fairphone-fp3-treble-gsi/113392)). |
| 8. /e/OS, GrapheneOS, CalyxOS forks | base on a privacy fork | as 5 + their policies | medium | /e/ lists bullhead as legacy/beta ([doc](https://doc.e.foundation/devices/bullhead)); GrapheneOS is current Pixels only | Useful as references for degoogled defaults, not as a base: Berrry *is* the shell, their launcher/apps would all be removed. |

## 3. First target: Nexus 5X (bullhead)

### What the phone is (read over adb, 2026-12-10)

```
ro.build.fingerprint   google/bullhead/bullhead:8.1.0/OPM1.171019.022.A1/4609966:userdebug/dev-keys
ro.build.version.sdk   27   security_patch 2018-03-05   ro.debuggable 1
ro.boot.flash.locked 0   verifiedbootstate orange   ro.boot.veritymode enforcing
ro.treble.enabled false  ro.build.ab_update (unset: non-A/B, recovery OTAs)
ro.control_privapp_permissions enforce
SoC MSM8992 (Snapdragon 808), arm64-v8a + armeabi-v7a, bootloader BHZ31b, baseband M8994F-2.6.40.4.04
RAM 1,858,340 kB (MemFree 33 MB with GMS running), zram 509 MB
SELinux Enforcing, crypto block (dm-2), /system/xbin/su present (userdebug)
```

Partitions (`/proc/partitions`, `df`):

```
boot      mmcblk0p37   32 MB         recovery  mmcblk0p38   32 MB
system    mmcblk0p41  3.0 GB  (1.8 G used, 1.0 G free)
vendor    mmcblk0p39  248 MB  (184 M used)
userdata  mmcblk0p45 25.4 GB  (6.0 G used)
cache     mmcblk0p40   96 MB         persist   mmcblk0p24   32 MB
modem     mmcblk0p1    86 MB         misc      mmcblk0p23   16 MB
```

`/system/priv-app`: 71 entries (`/system/app`: 64), GMS-heavy (`PrebuiltGmsCore`, `Phonesky`,
`GoogleServicesFramework`, `SetupWizard`, `Velvet`, `GoogleDialer`, ...) plus
AOSP (`SystemUI`, `TeleService`, `Telecom`, `SettingsProvider`,
`ManagedProvisioning`). `/system/app` has `GoogleHome`
(`com.google.android.launcher`) and `BullheadLayout`. `/system/etc/permissions`
has `privapp-permissions-{platform,google,bullhead}.xml`;
`/system/etc/default-permissions` does not exist (we add it);
`/system/etc/sysconfig` has `bullhead_common.xml`, `framework-sysconfig.xml`,
`google.xml`, `google_build.xml`. Berrry installed: `versionCode=1
minSdk=27 targetSdk=28`, `dev-d82bd68bf`, APK 3.1 MB (`build/vibe-os.apk`).
The N5X has no e-ink, so it validates launcher, perms, install, persistence,
Doze, OTA; not refresh control.

Known hardware hazard: the 5X bootloop-of-death (failing big-core cluster). The
unofficial 17.1 thread above ships "BLOD patched" builds (big cores off).

### Branch choice

```
base                Android  patches to  verdict
stock userdebug     8.1      2018-03     step 1 test bed (adb remount)
AOSP oreo-mr1       8.1      2018-12     no: Lineage 15.1 is strictly newer
LineageOS 15.1      8.1      ~2020-02    full image target (official tree, blobs script)
unofficial 17.1     10       2021-08     only if we need API 29 roles on the 5X; boot reports mixed
```

Vendor blobs: Google's bullhead driver package for the last build
(`lge-bullhead-opm7.181205.001-*.tgz`, referenced by the
[firmware-qcom-nexus5x recipe](https://layers.openembedded.org/layerindex/recipe/412585))
or `extract-files.sh` against a running stock phone. Proprietary license.

### Build host

```
                  Lineage 15.1 (8.1)                 notes
host OS           Ubuntu 16.04/18.04 in Docker       8.1 wants OpenJDK 8, Python 2; macOS 14 is out
disk              ~120-150 GB (src ~50-60 GB with    AOSP's old figure: 100 GB checkout + 150 GB build;
                  --depth=1, out/ ~60 GB, ccache 25) today's page says 400 GB for current releases
RAM               16 GB minimum, 32 GB comfortable   old AOSP doc: 16 GB RAM+swap for a VM
first build       ~2-4 h on 8-16 cores               ccache rebuild 20-40 min
repo sync         ~1 h at 1 Gbit                     
```

Sources: [AOSP requirements](https://source.android.com/setup/requirements),
[older-versions setup](https://source.android.com/docs/setup/start/older-versions).
Today's Box (`docs/ascii-box-builds.md`: 4 vCPU, 8 GB, 80 GB) is too small;
see section 5.

### How Berrry plugs in

New tree `vendor/berrry/` (in its own repo, pulled by a local manifest):

```
vendor/berrry/
  berrry.mk                          PRODUCT_PACKAGES += Berrry berrry-perms
  Berrry/Android.mk                  prebuilt priv-app
  Berrry/vibe-os.apk                 from `make apk-system` (below)
  etc/privapp-permissions-berrry.xml -> system/etc/permissions/
  etc/default-permissions-berrry.xml -> system/etc/default-permissions/
  etc/sysconfig-berrry.xml           -> system/etc/sysconfig/
  overlay/frameworks/base/core/res/res/values/config.xml   (10+ only: role holders)
device/lge/bullhead/lineage.mk:  $(call inherit-product, vendor/berrry/berrry.mk)
```

`Berrry/Android.mk` (8.1 has no `android_app_import`; that is Android.bp from
10):

```make
LOCAL_PATH := $(call my-dir)
include $(CLEAR_VARS)
LOCAL_MODULE := Berrry
LOCAL_MODULE_CLASS := APPS
LOCAL_MODULE_SUFFIX := $(COMMON_ANDROID_PACKAGE_SUFFIX)
LOCAL_SRC_FILES := vibe-os.apk
LOCAL_CERTIFICATE := PRESIGNED          # keep Berrry's own key (section 1)
LOCAL_PRIVILEGED_MODULE := true         # /system/priv-app/Berrry/
LOCAL_DEX_PREOPT := false               # updates replace the code; skip odex
LOCAL_OVERRIDES_PACKAGES := Launcher3 Launcher3QuickStep Trebuchet
include $(BUILD_PREBUILT)
```

Native code: /system is read-only, so PMS cannot extract `libvibe.so`. Build a
system flavor of the APK with `android:extractNativeLibs="false"` and the `.so`
stored uncompressed and page-aligned (`zipalign -p`, M+), a new `make
apk-system` next to `make apk` (~20 lines in the `Makefile`). The loader flow
still works for development: it copies the staged `.so` into the data dir.

`privapp-permissions-berrry.xml`, generated, not hand-written: `aapt2 dump
permissions build/vibe-os.apk`, keep the ones whose protection level contains
`privileged` (from `framework-res.apk`), write XML. A new
`tools/android/gen-privapp-xml.sh` (~40 lines); a hand-kept list is how the
loader manifest drifted (24 missing permissions, CLAUDE.md). Missing entries
bootloop Android 9+, so CI checks the XML against the APK.

```xml
<permissions>
  <privapp-permissions package="com.vibe.os">
    <permission name="android.permission.INSTALL_PACKAGES"/>
    <permission name="android.permission.DELETE_PACKAGES"/>
    <permission name="android.permission.WRITE_SECURE_SETTINGS"/>
    <permission name="android.permission.STATUS_BAR"/>
    <permission name="android.permission.MODIFY_PHONE_STATE"/>
    <permission name="android.permission.READ_PRIVILEGED_PHONE_STATE"/>
    <permission name="android.permission.CHANGE_COMPONENT_ENABLED_STATE"/>
    <permission name="android.permission.REBOOT"/>
    <permission name="android.permission.RECOVERY"/>
  </privapp-permissions>
</permissions>
```

(Each also needs a `<uses-permission>` in `hosts/android/src/main/AndroidManifest.xml`;
on a normal install they are simply not granted, so one manifest serves both.)

`default-permissions-berrry.xml`:

```xml
<exceptions>
  <exception package="com.vibe.os">
    <permission name="android.permission.READ_SMS" fixed="false"/>
    <permission name="android.permission.SEND_SMS" fixed="false"/>
    <permission name="android.permission.RECEIVE_SMS" fixed="false"/>
    <permission name="android.permission.CALL_PHONE" fixed="false"/>
    <permission name="android.permission.READ_CALL_LOG" fixed="false"/>
    <permission name="android.permission.READ_CONTACTS" fixed="false"/>
    <permission name="android.permission.READ_CALENDAR" fixed="false"/>
    <permission name="android.permission.ACCESS_FINE_LOCATION" fixed="false"/>
    <permission name="android.permission.RECORD_AUDIO" fixed="false"/>
    <permission name="android.permission.CAMERA" fixed="false"/>
    <permission name="android.permission.READ_EXTERNAL_STORAGE" fixed="false"/>
    <permission name="android.permission.WRITE_EXTERNAL_STORAGE" fixed="false"/>
  </exception>
</exceptions>
```

`sysconfig-berrry.xml`:

```xml
<config>
  <allow-in-power-save package="com.vibe.os"/>
  <allow-in-data-usage-save package="com.vibe.os"/>
</config>
```

What to remove and what to keep (first image):

```
remove   Trebuchet/Launcher3 (Berrry is HOME), stock Dialer/Messaging only once
         app.phone / app.sms cover incall + MMS (docs/phone-default-dialer.md)
keep     SystemUI (keyguard, notification shade, volume, power menu, recents);
         hide parts with StatusBarManager.disable() instead
keep     Settings (the escape hatch Rescue deep-links to), PackageInstaller,
         Telecom/TeleService, a WebView provider (Berrry's browser)
no GMS   section 6
```

The image also frees RAM that matters on a 1.8 GB phone: GMS + Phonesky +
Velvet are the bulk of today's 33 MB `MemFree`.

## 4. Where it goes next

### Minimal Phone (MP01)

The brief says Android 9; the repo says otherwise: `docs/minimal-phone-hw.md`
and `docs/sym-key-investigation.md` record MediaTek MT6789, Android 14 (SDK
34), build `mp1V1254`, kernel 5.10, user/release-keys. Re-check with `getprop`
when the MP01 is attached. MP01 was not attached for this doc.

Constraints:

- MT6789 needs mtkclient's V6 loader; community unlocks on other MT6789 phones
  use `mtkclient seccfg unlock` (wipes data) and still need a patched `lk` for
  fastboot ([mtkclient](https://github.com/bkerler/mtkclient)). Nothing
  Minimal-specific is published; the postmarketOS page lists MP01 as not
  booting.
- The things that make it a Minimal Phone live on **/system**: `MiniEink`
  (`/system/app`), the `com.minimalcompany.minimalrefreshservice` library XML
  (`/system/etc/permissions`), the custom `DisplayManager` methods
  (`setKeyboardBrightness`, `setColourBrightness`: a framework change). A GSI
  replaces /system and loses all three. The panel driver and keyboard are in
  the kernel/vendor (`panel_z10_eink_vdo`, `aw9523b-key`), so a GSI would
  probably draw and type, without refresh modes or keyboard backlight.
- Another MT6789 device's TrustKernel TEE refused KeyMint under a GSI reporting
  a different Android version, so /data never mounted
  ([TrebleDroid wiki](https://github-wiki-see.page/m/TrebleDroid/treble_experimentations/wiki/UMIDIGI-G7-Tab-Pro)).
  Whether the MP01 shares that TEE is unknown.

Order of preference:

1. **Ask Minimal.** Concrete asks, smallest first: (a) a sepolicy line letting
   a named package (or `priv_app`) `find` the `minimal_refresh` service, plus
   the Java permission the service checks; (b) a `/product/priv-app` slot +
   their `privapp-permissions` entry for `com.vibe.os` signed with *our* key
   (`PRESIGNED`); (c) an official bootloader unlock. (a) alone fixes the one
   thing nothing else can.
2. **Unlock + Magisk module** (step 2 below). Systemless, keeps their /system,
   so MiniEink and the refresh lib stay; Berrry becomes `priv_app`. Whether
   `priv_app` may find `minimal_refresh` is a 10-minute check once rooted
   (`sesearch` on the vendor policy, or just try `getService`). If it may not,
   the module also ships a sepolicy rule (`magiskpolicy --live` / module
   `sepolicy.rule`).
3. **GSI** only if Minimal stops shipping updates and we can re-host their
   refresh lib (license permitting): highest effort, worst result.

Android 14 also helps without a ROM: `cmd role add-role-holder` for HOME/SMS/
DIALER from adb (`docs/shell-access.md`), and `PackageInstaller.SessionParams.
setRequireUserAction(USER_ACTION_NOT_REQUIRED)` (API 31+) lets a normal app
update itself silently **if it was the installer of the current version**
(first install from Berrry's own updater, not from adb). That covers the
self-update item on the MP01 with no image at all; worth 1 run on its own.

### Treble phones and one GSI

A "Berrry GSI" is AOSP `gsi_arm64` + `vendor/berrry` + no Launcher3: one
`system.img` that boots on unlockable Treble phones launched with Android 9+.
It is worth it only once Berrry targets phones that are not Minimal Phones
(cheap unlockable Androids as Berrry devices). Per-device quirks still land in
`hosts/android` capability probes (`android_panel_is_eink`, keyboard). For the
devices we have, Magisk module + vendor cooperation reaches more phones for
less.

## 5. Build and distribution pipeline

```
 Mac / phone                           build host (Linux, Docker, 16-32 GB, 300 GB)
  make apk-system  ---- vibe-os.apk ---> vendor/berrry/Berrry/   (PRESIGNED)
  scripts/release.sh                     repo sync (ccache, --depth=1)
                                         brunch bullhead  -> target_files.zip
                                         sign_target_files_apks -k our keys
                                         ota_from_target_files -> full OTA (~400-600 MB)
                                         img_from_target_files -> fastboot zip
                                         |
                    GitHub release / bucket  <- ota.zip + manifest.json (sha256, build, incremental)
                                         |
 phone: services/updater polls manifest
   Berrry APK only  -> PackageInstaller (INSTALL_PACKAGES), silent
   OS OTA           -> RecoverySystem.installPackage (RECOVERY + REBOOT)
```

- **Where builds run.** Box today is 4 vCPU / 8 GB / 80 GB
  (`docs/ascii-box-builds.md`): fine for `make apk`, the Magisk module zip
  (seconds) and the "image remix" below, too small for a ROM. Options: a
  larger Box size if one exists (the scripts/box-*.sh fork model fits: a
  synced+built base snapshot, fork per build, warm ccache), or a rented Linux
  VM (16 vCPU / 64 GB / 300 GB SSD) started per build. Same driver shape as
  `scripts/box-build-bootstrap.sh`: build inside detached tmux, poll, pull
  artifacts.
- **Image remix (no source build).** For the N5X: take the Lineage 15.1
  `system.img`, `simg2img`, mount ext4, add the 4 files, repack, re-sign
  verity metadata with our key or flash with verity off. Fits the current Box,
  ~1 run, good for step 1 on non-userdebug phones. Not maintainable past one
  device.
- **OTA.** bullhead is non-A/B (no `ro.build.ab_update`): full OTAs install
  through recovery. A 400-600 MB package does not fit the 96 MB /cache;
  `uncrypt` block-maps it on /data (standard on 8.x). Berrry APK updates stay
  separate from OS OTAs and much more frequent.
- **Keys.** `development/tools/make_key` for `releasekey`, `platform`,
  `shared`, `media` (+ `networkstack` on 10+); kept offline, used only by the
  signing step, never in the repo. The Berrry APK key is separate and already
  exists. An OTA signed with test-keys is the #1 thing not to ship: anyone
  with AOSP's public test keys could sign an update.
- **NOTICE.md.** A distributed image adds: AOSP/Lineage (Apache-2.0, with
  NOTICE aggregation the build already produces as `NOTICE.html.gz`), the
  Linux kernel (GPLv2: we must offer the exact kernel source), vendor blobs
  (proprietary, LGE/Qualcomm/Google terms; list them with their license, as
  Lineage does), and no GMS. Magisk is not redistributed; the module is ours.
  A new "Distributed in OS images" section in `NOTICE.md`, added with the
  first image, per the NOTICE rule in CLAUDE.md.

## 6. Risks

- **Bricking.** N5X: unlocked, `fastboot flash` restores Google's factory
  image any time; risks are BLOD (hardware) and a bootloop from a bad allowlist
  on 9+ images (not on 8.1). MP01: MediaTek unlock via BROM exploits can hard-
  brick; keep a full `mtkclient` dump of every partition before anything else.
  Rescue (`engine/rescue/`) covers a broken code tree, not a broken image.
- **Launcher recovery.** As the only HOME and `persistent`, a crashing Berrry
  has no fallback launcher. Rescue is compiled in and opens after 3 unhealthy
  starts; additionally keep Settings reachable from Rescue and keep a hidden
  fallback HOME (Launcher3 disabled via `CHANGE_COMPONENT_ENABLED_STATE`,
  re-enabled by Rescue) rather than deleting it on the first image.
- **Privilege amplification (the big one).** Berrry's uid runs the widget JS,
  the PTY, Claude Code / Codex / Fx, and BCP `terminal.run`. As priv-app,
  `INSTALL_PACKAGES` and `WRITE_SECURE_SETTINGS` belong to every shell in the
  terminal and to any prompt-injected agent. Normal mode (`docs/security-modes.md`)
  protects the code tree from other apps; it does nothing about the agent.
  Design: a separate package **`com.vibe.os.sys`** (~300 lines Java, no PTY, no
  JS) is the priv-app; `com.vibe.os` stays a normal system app (persistent,
  sysconfig, default-permissions, HOME) and binds the helper through a
  `signature`-level permission (same release key). The helper exposes verbs,
  not powers: `installSelfUpdate(path)` (only `com.vibe.os`, only our
  signature, only a sha256 listed in a signed manifest), `setRefreshMode(n)`,
  `setRoleHolders()`, `setSecure(key)` for a fixed key list, `reboot()`. It
  asks the user (a system dialog it draws) for anything else. In Normal mode
  the agent-facing surface (BCP methods) gets no new verbs by default. Same
  split for the device-owner variant (the admin receiver lives in the helper).
- **Root as a feature.** Magisk on a daily phone means any app the user grants
  root owns the phone. Berrry itself must not use `su`; the module only
  places files. The N5X's userdebug `/system/xbin/su` answers the adb shell
  only.
- **No Play services.** Berrry does not use GMS (no `com.google.android.gms`
  in `os/` or `hosts/android/java`). Losses: network location (`providers/
  location` falls back to GPS only, slow indoors; microG's
  UnifiedNlp is an option, Apache-2.0), push for third-party apps, Play Store
  (Aurora/F-Droid instead). The 8.1 WebView provider is old; Lineage's
  prebuilt Chromium WebView must be updated with the image or the browser app
  is a security hole.
- **Security patch level.** Any 8.1 image is years behind (Lineage 15.1 ends
  ~2020). Fine for a dev/test device, not a daily-driver product. The product
  target is the MP01 (Android 14, vendor-patched).
- **Licenses.** Distributing bullhead blobs is the norm for ROM projects but is
  under the vendor's terms, not ours; redistributing Minimal's refresh library
  in a GSI almost certainly needs their permission.

## 7. Recommended plan

| Step | What | Device | Agent effort | User action |
| --- | --- | --- | --- | --- |
| 0 | `tools/android/provision.sh` (adb): `pm grant` runtime perms + `WRITE_SECURE_SETTINGS` (add `<uses-permission>`), `cmd package set-home-activity com.vibe.os/.HomeActivity`, `dumpsys deviceidle whitelist +com.vibe.os`, `appops set ... RUN_ANY_IN_BACKGROUND allow`, `cmd role add-role-holder` on 10+. Read back and print a table. Overlaps `docs/shell-access.md` "Persistent" tier: one script for both. | N5X, MP01, A142 | 1 run (~1 h) | none beyond adb |
| 1 | `make apk-system` (uncompressed `.so`), `tools/android/gen-privapp-xml.sh`, the 3 XML files under `hosts/android/system/`, `tools/android/install-privapp.sh` (userdebug: `adb root; adb disable-verity; reboot; adb remount; push; reboot`). Verify: `dumpsys package com.vibe.os` shows `PRIVILEGED`, perms granted at boot, no chooser, silent self-update of a newer versionCode, survives Doze (`dumpsys deviceidle force-idle`). | N5X | 1-2 runs (2-4 h) | OK the remount reboots |
| 2 | Same files as a Magisk module `tools/android/magisk/berrry-priv/` (`module.prop`, `system/...`, optional `sepolicy.rule`), zipped by a make target. | N5X (after Magisk), later MP01 | 1-2 runs | flash Magisk-patched boot.img |
| 3 | Privilege split: `com.vibe.os.sys` helper APK (Makefile target, signature permission, verbs above); move silent install and `WRITE_SECURE_SETTINGS` into it; `os/services/updater` calls it when present, falls back to `ACTION_VIEW`. Must land before 1/2 go beyond dev phones. | all | 2-3 runs (4-8 h) | none |
| 4 | MP01: dump vendor sepolicy for `minimal_refresh` (needs root or Minimal's help), write the vendor ask, try `setRequireUserAction` self-update (no root). | MP01 | 1 run research + 1 run self-update | send the ask |
| 5 | LineageOS 15.1 bullhead image: Docker build host, `vendor/berrry`, `brunch`, our keys, fastboot zip + full OTA, OTA path in the updater, NOTICE.md section. | N5X | 4-6 runs; ~15-25 h wall (sync + builds) | flash |
| 6 | Only if non-Minimal phones become a target: Berrry GSI. | Treble phones | 3-5 runs | flash |

Smallest first step: **0 then 1 on the N5X**, about 2-3 agent runs total, no
build host, no flashing, fully reversible with Google's factory image. It
answers the questions the full image depends on (does Berrry behave as a
persistent priv-app HOME, does silent self-update keep `files/`, what does the
allowlist need) before anyone syncs 60 GB of source.
