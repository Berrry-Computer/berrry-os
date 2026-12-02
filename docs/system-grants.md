# System Grants & Onboarding

The single spine for every privileged capability Vibe needs from Android:
runtime permissions, special-access toggles, and default-app roles. All the
surface docs (`accessibility-automation.md`, `notification-access.md`,
`default-apps.md`) link here instead of re-specc'ing the grant dance.

The unifying problem: **none of the interesting capabilities can be silently
granted.** Each is either a user-facing dialog, a Settings toggle the user must
flip, or a system role chooser. So Vibe needs (1) a way to *check* current state,
(2) a way to *request* it, and (3) an onboarding surface that walks the user
through the ones that aren't yet held. On the Minimal Phone, where Vibe is the
OS, this is first-run setup.

## Three tiers

```
TIER 1  Runtime permissions       dialog, app can trigger
TIER 2  Special access            Settings toggle, app can only deep-link
TIER 3  Default-app roles         system chooser, app requests via RoleManager
```

### Tier 1 — runtime permissions

The "dangerous" permissions. Already declared in the manifest; granted via the
standard dialog. This is the only tier the app fully drives. Idiom is already in
`lib/_android.js` (`requestLocationPermission`, `requestCameraPermission`):

```js
// request
env.jni.newArray('java/lang/String', n, function(_, perms) {
  env.jni.setElement(perms, 0, 'android.permission.CAMERA', function() {
    env.jni.call(activity, 'requestPermissions', '([Ljava/lang/String;I)V',
      [perms, REQ_CODE], function() { env.jni.release(perms); });
  });
});

// check  (0 == PackageManager.PERMISSION_GRANTED)
env.jni.call(activity, 'checkSelfPermission', '(Ljava/lang/String;)I',
  ['android.permission.CAMERA'], function(_, r) { granted = (r === 0); });
```

Vibe's Tier-1 set (all declared in `AndroidManifest.xml`):

```
CAMERA, RECORD_AUDIO, ACCESS_FINE_LOCATION, ACCESS_COARSE_LOCATION,
READ_CONTACTS, READ_CALL_LOG, SEND_SMS, READ_SMS, RECEIVE_SMS, CALL_PHONE
Gap: POST_NOTIFICATIONS (runtime since API 33) — needed for Vibe to post its
     own notifications; not yet in the manifest.
```

Result delivery: Android calls `onRequestPermissionsResult` on the Activity.
There's no JS hook for it yet, so the v1 idiom (per the JNI bridge doc) is to
**poll `checkSelfPermission` after requesting**. A future `createProxy` shim on
`VibeNativeActivity` could route the callback in cleanly.

### Tier 2 — special access

No dialog. The app can only fire an Intent that drops the user on the relevant
Settings page; the user flips a toggle; the app **polls** to detect the change
(there is no result callback). Re-check on `APP_CMD_RESUME` (`host_android.c`) or each
render after firing the intent.

```
CAPABILITY              SETTINGS INTENT                              CHECK
Accessibility           ACTION_ACCESSIBILITY_SETTINGS                service != null /
                                                                     Secure.ENABLED_ACCESSIBILITY_SERVICES
Notification access     ACTION_NOTIFICATION_LISTENER_SETTINGS        Secure.ENABLED_NOTIFICATION_LISTENERS
                        (30+: ..._DETAIL_SETTINGS w/ component)      contains our pkg
All-files access        ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION Environment.isExternalStorageManager()
Battery exemption       ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS  PowerManager.isIgnoringBatteryOptimizations
Usage stats             ACTION_USAGE_ACCESS_SETTINGS                 AppOps OPSTR_GET_USAGE_STATS
Write system settings   ACTION_MANAGE_WRITE_SETTINGS                 Settings.System.canWrite
Draw over apps          ACTION_MANAGE_OVERLAY_PERMISSION             Settings.canDrawOverlays
```

Why battery exemption matters here: a11y and notification-listener services are
bound by `system_server`, which keeps the process unfrozen during a session. For
*non-bound* background work (a poller, a sync) Vibe wants the battery-optimization
exemption so the app-freezer doesn't suspend the JS loop. Request it once during
onboarding.

### Tier 3 — default-app roles

`RoleManager` (API 29+). Request shows a system chooser; check with `isRoleHeld`.
Min-sdk is 28, so guard with a version check and fall back to the legacy
intents on API 28.

```js
// API 29+
roleManager.createRequestRoleIntent(RoleManager.ROLE_SMS) -> startActivityForResult
roleManager.isRoleHeld(ROLE_SMS) -> bool
roleManager.isRoleAvailable(ROLE_SMS) -> bool   // some OEMs don't expose a role

// API 28 fallback
SMS:    Telephony.Sms.Intents ACTION_CHANGE_DEFAULT (+ EXTRA_PACKAGE_NAME),
        check Telephony.Sms.getDefaultSmsPackage(ctx) == our pkg
DIALER: TelecomManager.getDefaultDialerPackage / ACTION_CHANGE_DEFAULT_DIALER
HOME:   no role; ship a category.HOME intent-filter and let the user pick Vibe
        as launcher (Settings > Default apps > Home app)
```

Roles Vibe wants: `ROLE_HOME` (launcher), `ROLE_SMS`, `ROLE_DIALER`. Explicitly
**not** `ROLE_BROWSER` and not `ROLE_ASSISTANT` for now. The
role contracts (the Java components Android requires before it will even offer
the role) live in `default-apps.md`.

## Unified state model

One helper lib so widgets don't hand-roll any of the above. Proposal:
`lib/_grants.js` exposing `env.grants`.

```
env.grants.check(kind)        -> 'granted' | 'denied' | 'unknown'   (sync)
env.grants.request(kind, cb)  -> fires dialog / settings intent / role chooser
env.grants.requestAll(cb)     -> walks the missing ones in order
env.grants.list()             -> [{kind, tier, status, label}]      for onboarding UI

kind ∈ { camera, mic, location, contacts, callLog, sms, phone, postNotif,    // T1
         accessibility, notifAccess, allFiles, battery, usage, writeSettings, // T2
         roleHome, roleSms, roleDialer }                                      // T3
```

`check` is sync (`callSync`-backed) so a render pass can branch on it cheaply.
`request` is fire-and-forget; the result is observed by re-checking on resume —
the caller polls `check` rather than awaiting a callback.

## Onboarding surface

A setup app — `apps/system/setup@full` — renders the grant checklist: each row is
a capability, its status (✓ / ✗ / —), and a tap target that calls
`env.grants.request(kind)`. Because nothing can be force-granted, this is a
guided list, not an automatic flow. Re-render on resume to reflect toggles the
user flipped in Settings.

```
   Vibe setup                          [ASCII sketch]
   ─────────────────────────────────
   ✓  Storage              granted
   ✓  Contacts             granted
   ✗  Notifications        TAP TO ENABLE   → ACTION_NOTIFICATION_LISTENER_SETTINGS
   ✗  Automation (a11y)    TAP TO ENABLE   → ACTION_ACCESSIBILITY_SETTINGS
   —  Default SMS app      TAP TO SET      → RoleManager ROLE_SMS
   ✗  Battery exemption    TAP TO ALLOW    → IGNORE_BATTERY_OPTIMIZATIONS
   ─────────────────────────────────
```

## Manifest gaps to close

```
+ <uses-permission android:name="android.permission.POST_NOTIFICATIONS"/>  (T1, 33+)
+ <uses-permission android:name="android.permission.RECEIVE_BOOT_COMPLETED"/>  (start on boot)
+ <uses-permission android:name="android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS"/>
  (role + special-access services are declared in their own surface docs)
```

## Known limits / gotchas

```
- No result callback for Tier-2 toggles. Detection = poll on resume. A user who
  backs out without toggling looks identical to one who never opened Settings.
- isRoleAvailable can be false on OEM builds that hard-wire their own SMS/dialer.
  Fall back to the legacy ACTION_CHANGE_DEFAULT path or show "not supported".
- POST_NOTIFICATIONS is runtime only on 33+. Below that, posting is implicit.
- onRequestPermissionsResult isn't bridged to JS yet (poll checkSelfPermission).
  Wiring it via createProxy on VibeNativeActivity is a small future cleanup.
- "Permanently denied" (deny-twice) Tier-1 perms can't be re-prompted; the
  request silently no-ops. Detect by checking state is still denied after a
  request and route the user to app-details Settings instead.
```

## Implementation plan

```
1. JS: lib/_grants.js — check/request/list over the three tiers, version
   guards for RoleManager vs legacy.                         ~220 lines
2. JS: apps/system/setup@full — onboarding checklist.        ~200 lines
3. Manifest: add POST_NOTIFICATIONS, RECEIVE_BOOT_COMPLETED,
   REQUEST_IGNORE_BATTERY_OPTIMIZATIONS.                       ~3 lines
4. (optional) Java + createProxy shim on VibeNativeActivity to route
   onRequestPermissionsResult / onActivityResult to JS.       ~40 lines

Estimated diff:
  vibe/.../lib/_grants.js        +220
  vibe/.../apps/system/setup     +200
  AndroidManifest.xml             +3
  hosts/android/java (optional)            +40
                                 ~460 lines
```

## See also

- `docs/accessibility-automation.md` — Tier-2 a11y grant, consumes this.
- `docs/notification-access.md` — Tier-2 notification access.
- `docs/default-apps.md` — Tier-3 SMS/dialer role contracts.
- `lib/_android.js` — existing runtime-permission idioms.
- `hosts/android/jni/host_android.c` — APP_CMD_RESUME, the re-check trigger.
