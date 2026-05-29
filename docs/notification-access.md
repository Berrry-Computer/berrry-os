# Notification Access

Reads every posted Android notification into Vibe's own e-ink UI — title, text,
app, timestamp, actions — and lets widgets dismiss or act on them. Companion to
`accessibility-automation.md`: where a11y *scrapes* the shade pixel-by-pixel, a
`NotificationListenerService` hands us **structured** notification data the system
already parsed. Use the listener for data; fall back to a11y only for apps that
suppress it.

Forcing function: an e-ink notification list that replaces the stock pull-down
shade — Vibe is the launcher, so it should own this surface.

## Grant

Special access (Tier 2, see `system-grants.md`). The service declares
`BIND_NOTIFICATION_LISTENER_SERVICE`; the user flips Vibe on under Settings >
Notification access. No dialog, no programmatic grant — fire the intent, poll to
detect.

```
request:  Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS
check:    Secure.ENABLED_NOTIFICATION_LISTENERS contains our component, or
          getInstance() != null once connected
```

**No build wrinkle.** Unlike the a11y service, a notification listener needs no
`res/xml` config — just the manifest `<service>`. So this surface is strictly
cheaper to land than a11y.

## Architecture

Same shape as a11y: a system-bound Java service is the engine; events ride
`createProxy` + `jni_bridge_pump`; queries/actions ride `callStaticSync`. Because
the service is bound by `system_server`, the process stays unfrozen and the pump
keeps delivering even while Vibe is backgrounded (see the "enabling fact" in
`accessibility-automation.md`).

```
VibeNotificationListenerService (Java)
   onNotificationPosted(sbn)   ─┐
   onNotificationRemoved(sbn)  ─┤ serialize sbn → JSON, push via JsProxyHandler
   onListenerConnected()        │
        │                       ▼
        │  static facade   jni_bridge_pump → env.notif.watch cb (JS thread)
        ▼
   activeJson()  cancel(key)  action(key, idx)  reply(key, text)
        ▲
        │ callStaticSync
   lib/_notif.js  →  env.notif.*
```

The `StatusBarNotification` → JSON serialization happens **in Java**: reading
`Notification.extras` (a `Bundle`) field-by-field from JS would be a JNI hop per
field across dozens of notifications. Java extracts the useful keys in one pass
and returns a JSON array.

## Notification model

```
{ key:   "0|com.whatsapp|1|null|10123",   // SBN key, stable id for cancel/act
  pkg:   "com.whatsapp",
  app:   "WhatsApp",                       // resolved label, optional
  when:  1748370000000,
  title: "Mom",                            // EXTRA_TITLE
  text:  "on my way?",                     // EXTRA_TEXT
  sub:   null,                             // EXTRA_SUB_TEXT
  big:   null,                             // EXTRA_BIG_TEXT (expanded body)
  ongoing:  false,                         // music players, downloads
  clearable: true,                         // can the user dismiss it
  group: "com.whatsapp.MESSAGE",           // groupKey; summaries collapse
  actions: [ { idx:0, label:"Reply", remoteInput:true },
             { idx:1, label:"Mark read", remoteInput:false } ] }
```

Icons are skipped in v1 — small/large icons are `Icon`/`Bitmap` objects, awkward
to push to e-ink and rarely worth it on a 1-bit display. If wanted later, render
the small icon to a luma buffer and `ctx.blitLuma` it (the camera path).

## JS surface (`env.notif`)

```
env.notif.available()        -> bool       listener enabled?
env.notif.requestEnable()    -> void       opens Notification-access settings
env.notif.list()             -> [notif]    sync snapshot of active notifications
env.notif.watch(cb)          -> void       cb(event, notif); event ∈ posted|removed
env.notif.unwatch()          -> void

env.notif.cancel(key)        -> bool       dismiss one
env.notif.cancelAll()        -> bool       dismiss all clearable
env.notif.action(key, idx)   -> bool       fire a non-text action (PendingIntent.send)
env.notif.reply(key, idx, s) -> bool       inline reply via RemoteInput
```

`list()` is a sync snapshot built from `getActiveNotifications()`; `watch` keeps
it live. A messaging-ish widget can show the unread list and, with the role from
`default-apps.md`, reply inline.

## Actions

```
cancel(key)      cancelNotification(key)             system dismisses it
action(key, idx) sbn.getNotification().actions[idx].actionIntent.send()
reply(key, idx)  build a RemoteInput Bundle, set on the action's intent, send().
                 This is how "reply from the notification" works without opening
                 the app. Java assembles the RemoteInput/Bundle; JS passes text.
```

`reply` is the one non-trivial bit: `RemoteInput.addResultsToIntent` needs a
`Bundle` keyed by the action's `RemoteInput.getResultKey()`. Done in Java, driven
by a string from JS.

## The Java service

```java
// app/java/com/vibe/os/VibeNotificationListenerService.java  (~180 lines)
public class VibeNotificationListenerService extends NotificationListenerService {
    private static volatile VibeNotificationListenerService sInstance;
    private JsProxyHandler watcher;

    @Override public void onListenerConnected() { sInstance = this; }
    @Override public void onListenerDisconnected() { sInstance = null; }
    @Override public void onNotificationPosted(StatusBarNotification sbn)  { dispatch("posted", sbn); }
    @Override public void onNotificationRemoved(StatusBarNotification sbn) { dispatch("removed", sbn); }

    // static facade (callStaticSync)
    public static boolean isAvailable()            { return sInstance != null; }
    public static String  activeJson()             { ... getActiveNotifications() → JSON ... }
    public static boolean cancel(String key)       { sInstance.cancelNotification(key); ... }
    public static boolean cancelAll()              { ... only clearable ... }
    public static boolean fireAction(String key, int idx)            { ... PendingIntent.send ... }
    public static boolean reply(String key, int idx, String text)   { ... RemoteInput ... }
    public static void    registerWatcher(long proxyId)             { ... }
    private void dispatch(String evt, StatusBarNotification sbn)     { /* serialize + watcher.dispatch */ }
}
```

```xml
<!-- AndroidManifest.xml -->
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
- Group summaries duplicate child content; collapse by groupKey when listing.
- Ongoing notifications (media, navigation) aren't clearable — surface them
  but don't offer dismiss.
- RemoteInput reply only exists if the app provides a reply action; otherwise
  fall back to opening the app (a11y automation) or the default-SMS path.
- Icons skipped in v1 (e-ink + Bitmap/Icon marshalling cost).
- Snapshot can be large on a busy phone; cap and sort by `when` desc in Java.
- Event return values are fire-and-forget (createProxy v1); fine — events are
  "list changed", and every query/action uses callStaticSync with a real return.
```

## Implementation plan

```
1. Java: VibeNotificationListenerService — serialize, cancel, action, reply,
   watcher registration.                                     ~180 lines
2. Manifest: <service> + (POST_NOTIFICATIONS for our own posts — see
   system-grants).                                             ~9 lines
3. JS: lib/_notif.js — env.notif.* wrappers over callStaticSync + createProxy. ~150 lines
4. JS: apps/system/notifications@full — e-ink notification list,
   tap to expand / dismiss / reply.                          ~260 lines

Estimated diff:
  app/java/com/vibe/os/         +180
  AndroidManifest.xml            +9
  vibe/.../lib/_notif.js         +150
  vibe/.../apps/system/notif     +260
                                 ~600 lines

No res/ change — cheaper than the a11y service.
```

## Open questions

```
Q1. Grant gating: should env.notif be available to all widgets or gated to
    trusted paths like env.a11y? Notifications can contain OTP codes and private
    text — lean toward the same trusted-path gate as a11y (see a11y doc Q1).
Q2. Dedup model: collapse group summaries in Java (cleaner JS) or expose raw and
    let JS group (more flexible)? Proposal: expose raw + a groupKey, group in JS.
Q3. Persist a notification history to disk (env.fs) so the list survives the
    process dying, or always live-only from getActiveNotifications? Live-only v1.
```

## See also

- `docs/accessibility-automation.md` — the sibling surface; shares the bound-
  service + pump architecture, and is the fallback when listener data is absent.
- `docs/system-grants.md` — Tier-2 notification-access grant flow.
- `app/java/com/vibe/os/JsProxyHandler.java` — event delivery path.
