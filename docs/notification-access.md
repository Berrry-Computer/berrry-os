# Notification Access

Reads every posted Android notification into Berrry's own e-ink UI (title,
text, app, time, actions) and lets the user open, dismiss or reply to them.
This is the surface that replaces the stock pull-down shade: Berrry is the
launcher, so it should own where events land. It is also the first thing an
agent can watch and act on (`docs/ai-phone-gaps.md`, build order step 1).

Companion to `accessibility-automation.md`: a11y scrapes the screen, a
`NotificationListenerService` hands over **structured** data the system already
parsed. Use the listener for data, a11y only for apps that suppress it.

Status: built November 2026 (steps 1-5 of the plan below; the agent
provider, step 6, waits on R1). Code: `hosts/android/java/com/vibe/os/VibeNotificationListenerService.java`,
`lib/_notif.js`, `services/notif/`, `apps/system/notifications@full/`, the
strip in the home launcher. Needs an APK with the service; an older APK shows
"Needs Android" in the app and no strip.

## Review changes (November 2026)

The first draft predated the layer-4 rule and leaned on the unbuilt a11y design.
What changed and why:

```
was                                  now
env.notif.* namespace                lib/_notif.js (env, ...) functions, like
                                     _calls.js; widgets never touch env.jni
JS watcher handed to Java            Java keeps rev + activeJson(); one
(registerWatcher(long proxyId)),     Runnable proxy pings "changed", JS pulls.
per-event JSON over the proxy        Proxy cb has no active widget, so it only
                                     writes cacheShared + emits on __bus
every widget calls watch()           one headless service.notif owns the
                                     listener; widgets read cacheShared
no way to open a notification        open(key) fires contentIntent
icons skipped                        app icon via existing appIconLuma(pkg)
"same gate as a11y" (a11y unbuilt)   no per-widget gate (all widget code is
                                     repo code); the real exposure is the
                                     agent bridge, gated there (below)
POST_NOTIFICATIONS in manifest       dropped: API 33 permission, we target 28
"process stays unfrozen" (claimed)   to verify on MP01 + A142, see Risks
reply(key, idx) vs reply(key,idx,s)  one signature: reply(env, key, idx, text)
available() mixed grant + bind       granted() vs connected(), requestRebind
Berrry's own notifications listed    own package filtered (AgentRunnerService
                                     keepalive is not news)
```

## Grant

Special access (Tier 2, `system-grants.md`). The user flips Berrry on under
Settings > Notification access. No dialog, no programmatic grant.

```
request:   Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS
granted:   Secure "enabled_notification_listeners" contains our component
           (true even before the system binds us)
connected: sInstance != null (onListenerConnected ran)
granted && !connected after a process restart:
           NotificationListenerService.requestRebind(component)  (API 24)
```

No `res/xml` needed, just the manifest `<service>`, so this lands cheaper than
the a11y service.

## Architecture

Same shape as the shipped in-call path (`VibeInCallService` + `lib/_calls.js`):
a system-bound Java service keeps the truth and a revision counter; JS reads a
JSON snapshot with `callStaticSync`. The one addition is a push ping, so the
list updates without polling, using the same `createProxy` listener mechanism
`lib/_shake.js` ships.

```
VibeNotificationListenerService (Java, system-bound)
  onNotificationPosted/Removed -> sRev++, ping listener
  static: rev() activeJson() cancel() cancelAll() open() action() reply()
          granted() connected() setListener(Runnable)
        |  ping (Runnable proxy, no payload)
        v
service.notif (headless, JS thread)
  on ping or tick: if rev changed -> activeJson() -> cacheShared('notif')
                   + 'notif_rev', __bus.emit('notif_changed')
        |
        v
lib/_notif.js  <- app.notifications@full, home status strip,
                  data/providers/notif (vibe-data, agents)
```

Why pull instead of pushing each event's JSON:

- The proxy callback runs with no widget active, so `env.cache`/`env.state`
  no-op there and timers land on the wrong widget. Writing `cacheShared` and
  emitting on `__bus` is all it may do.
- A burst (a group chat, 20 posts) collapses into one snapshot: the callback
  compares `rev()` with the last one it read and skips if unchanged.
- `rev` gives every reader a cheap "did anything change" check, as `jobs_rev`
  does in `lib/_jobs.js`.

The service keeps the proxy handle alive with `env.jni.pin()` (a dropped
wrapper is GC'd and the listener goes silent) and releases it in `destroy`.

Serialization stays **in Java**: reading `Notification.extras` field by field
from JS is a JNI hop per field. Java extracts the keys in one pass, caps the
list (newest 100 by `when`) and returns one JSON string.

## Notification model

```
{ key:   "0|com.whatsapp|1|null|10123",   // SBN key: id for cancel/open/act
  pkg:   "com.whatsapp",
  app:   "WhatsApp",                       // PackageManager label, in Java
  when:  1748370000000,
  title: "Mom", text: "on my way?",        // EXTRA_TITLE / EXTRA_TEXT
  sub:   null, big: null,                  // EXTRA_SUB_TEXT / EXTRA_BIG_TEXT
  lines: null,                             // EXTRA_TEXT_LINES (inbox style)
  ongoing: false, clearable: true,
  group: "com.whatsapp.MESSAGE",           // groupKey
  summary: false,                          // FLAG_GROUP_SUMMARY
  canOpen: true,                           // contentIntent != null
  actions: [ { idx:0, label:"Reply", remoteInput:true },
             { idx:1, label:"Mark read", remoteInput:false } ] }
```

Grouping happens in JS (old Q2, settled): hide a `summary` whose group has
children in the list, show it when it stands alone.

Icons: `appIconLuma(env, pkg, size, cb)` in `lib/_android.js` already
rasterizes launcher icons for the app drawer; reuse it per `pkg`, cached. The
notification's own small icon (an `Icon` object) stays out of v1.

## JS surface (`lib/_notif.js`)

```
available(env)            -> bool  this host + APK has the service
granted(env)              -> bool  user flipped the toggle
connected(env)            -> bool  system bound us (list is live)
requestEnable(env)                 open Notification-access settings
list(env)                 -> [notif]  from cacheShared, newest first, own pkg
                                     filtered, summaries collapsed
rev(env)                  -> int   bumps on every change
count(env)                -> int   clearable, non-ongoing (the badge)

open(env, key)            -> bool  contentIntent.send(); honours autoCancel
cancel(env, key)          -> bool
cancelAll(env)            -> bool  clearable only
action(env, key, idx)     -> bool  non-text action (PendingIntent.send)
reply(env, key, idx, text)-> bool  RemoteInput reply, assembled in Java
```

No capability key of its own: the lib probes the Java class (as `_calls.js`
does) and reports unavailable without `env.jni` or with an APK older than the
service; the app then calls `drawUnavailable`. The home tile gets
`requires: ['androidJni']`, which iOS and Kindle report false.

Testbed: the app and the strip read only `cacheShared('notif')`, so
`vibe-testbed 'app.notifications@full()' --cache-shared fixture.json` renders
every view (list, open via `--hit n:<key>`, reply, first run with
`connected: false`).

`open()` launching another app is a background-activity start on Android 10+;
it is allowed because the user tapped inside Berrry's visible window.

## Surfaces

```
app.notifications@full   the shade: paged list (pageList), tap to expand,
                         Open / Dismiss / action buttons, Reply field
                         (drawTextField). Header action: Clear all.
home status strip        one line "3 new: Mom, Calendar, +1" next to the
                         jobs line; tap -> app.notifications@full
vibe-data notif list|open|cancel|reply   for agents (gated, below)
```

## Agent bridge gate

Notifications carry OTP codes and private messages. Widget code is all repo
code, so a per-widget path gate buys nothing. The exposure is the agent bridge,
and `bridge_net` serves it over clear HTTP on Wi-Fi.

- The `notif` provider answers the file bridge (on-device agents, adb).
- It refuses requests arriving through `bridge_net` unless a setting turns it
  on. If the bridge can't yet tell the transport, the provider stays out of the
  `claude_bridge` map until it can.
- `text`/`big` from packages on a deny list (banks, 2FA apps) are redacted for
  agents, never in the user's own shade.

Android 15 already redacts OTP content to ordinary listeners; plan for `text`
being masked on the A142 and not on older builds.

## The Java service

```java
// hosts/android/java/com/vibe/os/VibeNotificationListenerService.java  (~200 lines)
public class VibeNotificationListenerService extends NotificationListenerService {
    private static volatile VibeNotificationListenerService sInstance;
    private static volatile Runnable sListener;     // JS proxy, from setListener
    private static volatile int sRev;

    @Override public void onListenerConnected()    { sInstance = this; bump(); }
    @Override public void onListenerDisconnected() { sInstance = null; bump(); }
    @Override public void onNotificationPosted(StatusBarNotification s)  { bump(); }
    @Override public void onNotificationRemoved(StatusBarNotification s) { bump(); }
    private static void bump() { sRev++; Runnable r = sListener; if (r != null) r.run(); }

    public static int     rev()                      { return sRev; }
    public static boolean granted(Context c)         { /* Secure setting */ }
    public static boolean connected()                { return sInstance != null; }
    public static String  activeJson()               { /* cap 100, newest first */ }
    public static boolean open(String key)           { /* contentIntent.send() */ }
    public static boolean cancel(String key)         { /* cancelNotification */ }
    public static boolean cancelAll()                { /* clearable only */ }
    public static boolean action(String key, int idx)              { ... }
    public static boolean reply(String key, int idx, String text)  { /* RemoteInput */ }
    public static void    setListener(Runnable r)    { sListener = r; }
}
```

`run()` on a `createProxy` handle only enqueues; `jni_bridge_pump` calls the JS
function on the JS thread (<16 ms later), so `bump()` from the service's thread
is safe.

```xml
<service
    android:name="com.vibe.os.VibeNotificationListenerService"
    android:permission="android.permission.BIND_NOTIFICATION_LISTENER_SERVICE"
    android:exported="true">
  <intent-filter>
    <action android:name="android.service.notification.NotificationListenerService" />
  </intent-filter>
</service>
```

## Known limits

```
- Needs the special-access toggle; can't be granted programmatically.
- Ongoing notifications (media, navigation) aren't clearable: show, no Dismiss.
- Reply exists only if the app ships a RemoteInput action; otherwise Open.
- Live-only (old Q3, settled): the list is getActiveNotifications(), no
  history file. A dismissed notification is gone, as in the stock shade.
- Small notification icons skipped; app icons only.
```

## Risks to check on device

```
R1 Delivery while backgrounded: does the JS thread keep pumping when another
   app is foreground and the screen is off? The listener binding and the HOME
   role both raise process priority, but nobody has measured the pump.
   Test: post from adb (cmd notification post) with Maps foreground, return,
   check notif_rev moved without a reopen.
R2 Rebind after process death: does the system rebind on its own, or do we
   need requestRebind from init?
R3 OTP redaction on A142 (Android 15) vs MP01.
```

## Implementation plan

```
1. Java service + manifest <service>             ~210 lines
2. lib/_notif.js + capability key                ~140
3. services/notif (ping -> snapshot -> cache)     ~60
4. apps/system/notifications@full + icon.js      ~280
5. home status strip + tile                       ~30
6. data/providers/notif + bridge gate             ~60
                                                 ~780 lines
Ship 1-5 first; 6 after R1 holds.
```

## Open questions

```
Q1. Agent deny list: hand-picked packages, or anything a 2FA heuristic
    flags? Start hand-picked.
Q2. Wake the e-ink panel on a new notification, or only update the strip
    the next time it's drawn? Start with the strip (no wake), add per-app
    wake for messages later.
```

## See also

- `lib/_calls.js` + `VibeInCallService.java`: the snapshot + rev pattern copied here.
- `lib/_shake.js`: the `createProxy` listener and its no-active-widget rule.
- `lib/_jobs.js`: the cacheShared + rev + `__bus` registry shape.
- `docs/accessibility-automation.md`: the fallback when listener data is absent.
- `docs/system-grants.md`: the Tier-2 grant flow.
