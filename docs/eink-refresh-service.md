# Minimal Phone e-ink refresh service

Findings from investigating whether Berry can drive the panel refresh mode
(DEFAULT/SLOW/HYBRID/ULTRA) programmatically. **Short answer: no, not as an
unprivileged app** — the vendor gates it at SELinux. Recorded here so nobody
re-runs the probes.

## The vendor API (disassembled)

The device ships a shared library declared in
`/system/etc/permissions/com.minimalcompany.minimalrefreshservice.xml`
(`<library name="com.minimalcompany.minimalrefreshservice" .../>`). Berry's
manifest already `<uses-library>`s it, so the client class is on Berry's
classloader. The vendor UI is `/system/app/MiniEink` (pkg
`com.minimalcompany.quicksettings`).

Client class `com.minimalcompany.minimalrefreshservice.MinimalRefreshServiceManager`
(extracted with a hand-rolled DEX parser — no `baksmali`/`dexdump` on device):

```
<init>(android.content.Context)
void setSystemRefreshMode(int)          // global
int  getSystemRefreshMode()
int  getCurrentRefreshMode()
int  getSystemModeType()
void setAppSpecificMode(String pkg, int)  // per-app
int  getAppSpecificMode(String pkg)
void removeAppSpecificMode(String pkg)
void forceFullRefresh()                 // clear ghosting
void enableHybridMode(boolean)
boolean isVideoModeActive()
```

The `int` is a `com.minimalcompany.quicksettings.model.RefreshModeType` ordinal;
enum constants: `DEFAULT, SLOW, HYBRID, ULTRA` (SLOW = reading/quality, HYBRID =
auto-switch to Ultra on scroll/video, ULTRA = fastest). That enum lives in the
quicksettings APK, not the shared lib, so it is **not** on Berry's classpath.

The manager binds a system service registered as `minimal_refresh`
(`service list` shows it). The service `onTransact` does
`checkCallingPermission`/`getCallingUid`, but that code is in the shared JAR,
which is classloader-reachable yet **not file-readable from the app uid**, so it
could not be dumped.

## Why Berry is blocked

Live probes from a Berry dev widget (`env.jni`), unprivileged, targetSdk 28:

```
findClass MinimalRefreshServiceManager .... OK (uses-library works)
new (...)(activity) ....................... OK
getSystemRefreshMode() .................... =1 (a stale default, not live)
setSystemRefreshMode(0) ................... "MinimalRefreshService not available"
ServiceManager.getService("minimal_refresh") = null (err=null, real null binder)
Settings.{System,Secure,Global}.refresh_mode = unset (no mirror)
checkSelfPermission(WRITE_SECURE_SETTINGS) = -1 (denied)
su / root ................................. none on device
```

The decisive gate is **`ServiceManager.getService` returning null** — SELinux
denies `untrusted_app` the `find` permission on the vendor service context, one
layer *below* the Java permission check. So `onTransact` never runs; knowing its
permission is moot. There is also no settings-key mirror to write, so a
`WRITE_SECURE_SETTINGS` grant would not help either.

## What would work

- Berry installed as a **privileged/system app** (`/system/priv-app` or
  platform-signed) → system SELinux context → `getService` succeeds. Needs
  root/custom ROM to install.
- **Root** → amend SEPolicy, or `service call minimal_refresh ...` directly.
- The vendor **QuickSettings app** (manual). Berry can deep-link to it with
  `launchApp('com.minimalcompany.quicksettings')` (see `lib/_android.js`).

## Practical takeaway

An in-Berry refresh toggle is not buildable on a stock unrooted device. To *test*
how the modes behave, pair a Berry animation with the vendor QuickSettings
(flip the mode there, watch a known Berry animation refresh). For Berry's own
pixels, use `ctx.blitLuma` dithering (see `appIconLuma` in `lib/_android.js`).
