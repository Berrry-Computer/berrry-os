# Accessibility Automation

Lets Vibe widgets read and drive *other* Android apps — tap buttons, fill
fields, scroll lists, read the screen, pull the notification shade — through an
`AccessibilityService`. The service is the one Android surface that can observe
and act on any foreground app without that app's cooperation, which is exactly
what an OS-replacement launcher wants: "open WhatsApp, message Mom" or "read the
unread notifications and show them in my own e-ink UI."

Forcing function is a generic "automate a flow in app X" tool. The same plumbing
also gives us a screen reader, a notification reader, and a scriptable macro
runner — all from JS widgets.

Out of scope: the browser role, IME replacement, and
DevicePolicy/lockscreen ownership.

## What this builds on

The JNI bridge extensions already landed (`docs/jni-bridge-extensions.md`):

```
env.jni.createProxy(iface, fn)        — JS as a Java listener (async, pumped)
env.jni.callSync / callStaticSync     — sync JNI, returns a value inline
env.jni.call / callStatic             — async JNI
env.jni.getActivity / getService      — handles
jni_bridge_pump()                     — drains Java→JS callback queue each tick
```

So almost no new C is required. Events ride `createProxy`; queries/actions ride
`callStaticSync` against the service. The work is a Java `AccessibilityService`
plus a JS wrapper lib (`_a11y.js`).

## The enabling fact: Vibe keeps running while another app is foreground

Automating app X means X is foreground and Vibe is *not*. Two properties of the
current runtime make live, in-the-loop automation possible anyway:

```
1. The native loop never stops on background.
   The loop (loader.c / host_android.c android_main) calls the host's
   tick every iteration. Only render is gated on a window; tick is not.
   The tick (host_android.c) calls jni_bridge_pump() unconditionally, so
   Java→JS callbacks and JS timers keep firing with no window present.

2. An enabled AccessibilityService is bound by system_server.
   That binding pins the whole process at a non-cached oom_adj, so the
   Android app-freezer (12+) does not freeze our JS thread while a session
   is active. (Verify on the Minimal Phone — see Open Questions Q5.)
```

Net effect: JS can launch a target app, subscribe to accessibility events, and
run a snapshot → decide → act loop in real time while backgrounded. No headless
mode, no separate scripting VM — the same JS engine that draws the home screen drives
the automation.

## Architecture

```
        ┌─────────────────────────── com.vibe.os process ──────────────────────────┐
        │                                                                           │
        │   JS widget (apps/tools/automate@full)                                    │
        │        │  env.a11y.*  (lib/_a11y.js)                                       │
        │        ▼                                                                   │
        │   env / jni_bridge_qjs     ──callStaticSync──►  VibeAccessibilityService   │
        │        ▲                                          (singleton, getInstance) │
        │        │  createProxy cb                              │                    │
        │        │                                              │ AccessibilityNode  │
        │   jni_bridge_pump ◄── nativeOnProxyInvoke ◄───────────┘ Info tree, actions │
        │   (host tick, every loop)        events                gesture dispatch     │
        └───────────────────────────────────────────────────────────────────────────┘
                                                   │ binds
                                                   ▼
                                            system_server  ──events/actions──►  foreground app X
```

- **VibeAccessibilityService** (Java) is the persistent engine. It receives
  `onAccessibilityEvent`, walks `AccessibilityNodeInfo` trees, performs node
  actions, dispatches gestures, and runs global actions. It exposes a small
  **static facade** so the bridge can reach the live singleton without holding a
  handle (`VibeAccessibilityService.snapshotJson(...)`, `performNodeAction(...)`,
  etc).
- **Events → JS** go through one `JsProxyHandler` the service holds, dispatched
  on the pump. We send *lightweight* events (type + package), not node payloads;
  JS pulls a snapshot when it wants one (same "we poll" pattern the camera uses).
- **JS → service** is synchronous `callStaticSync` for queries and actions, so a
  widget reads a value back inline instead of nesting callbacks.

## New JS surface (`env.a11y`)

Thin wrappers in `lib/_a11y.js` over `callStaticSync` + `createProxy`. No new C
beyond optionally registering an `a11y` convenience namespace (can be pure JS).

```
env.a11y.available()              -> bool    service enabled by the user?
env.a11y.requestEnable()          -> void    opens Settings > Accessibility
env.a11y.activeWindow()           -> {pkg, className, title}

env.a11y.watch(filter, cb)        -> void    subscribe to events
        filter = { packages:[...], events:[...], debounceMs }
        cb(eventType, pkg)        fired on the JS thread via the pump
env.a11y.unwatch()                -> void

env.a11y.snapshot(opts)           -> tree    sync serialized node tree
        opts = { root, matcher, maxDepth, maxNodes }   all optional
env.a11y.find(matcher)            -> node[]  convenience over snapshot

env.a11y.click(nodeRef)           -> bool
env.a11y.longClick(nodeRef)       -> bool
env.a11y.setText(nodeRef, str)    -> bool
env.a11y.scroll(nodeRef, dir)     -> bool    dir: 'forward'|'backward'
env.a11y.action(nodeRef, name, a) -> bool    generic AccessibilityAction
env.a11y.focus(nodeRef)           -> bool

env.a11y.gesture(path, ms)        -> bool    dispatchGesture; coords in 600x800
        path = [[x,y],[x,y],...]             1 pt = tap, N pts = swipe/drag
env.a11y.global(name)             -> bool    'back'|'home'|'recents'
                                             |'notifications'|'quickSettings'
env.a11y.launch(pkgOrIntent)      -> bool    start the target app
```

### Node snapshot model

The per-node walk is unaffordable from JS (each `AccessibilityNodeInfo` getter is
a JNI hop, trees are hundreds of nodes — the same arithmetic that killed per-hop
camera frames). So Java does the whole walk in **one** `callStaticSync` and
returns a compact JSON tree:

```
{ gen: 42,
  pkg: "com.whatsapp",
  root: {
    i: 0, cls: "android.widget.FrameLayout", id: null,
    text: null, desc: null, bounds: [0,0,600,800],
    clickable:false, editable:false, scrollable:false, checked:false,
    children: [ { i:1, ... }, { i:2, ... } ]
  } }
```

- `i` is the node's index within this snapshot. A **nodeRef** is `{gen, i}`.
- Java retains the live `AccessibilityNodeInfo[]` for the latest `gen` so an
  action can resolve `{gen,i}` to a real node, perform, then recycle. Taking a
  new snapshot recycles the previous gen's array.
- Acting on a **stale gen** (tree changed under you) returns `false`; the
  wrapper re-snapshots and the matcher re-finds. Optionally we keep a matcher on
  the nodeRef (`{gen, i, by:{id, text, cls}}`) so `_a11y.js` can transparently
  re-find on a miss.
- `opts.matcher` / `opts.root` / `maxDepth` / `maxNodes` keep snapshots small —
  serialize only the subtree or matching nodes, cap depth, bail past a node
  budget. A full chat screen should stay well under a few KB of JSON.

`find(matcher)` matchers: `{ text, textContains, id (viewIdResourceName),
desc, cls, clickable, editable }`, ANDed. Returns nodeRefs.

## The Java service

```java
// hosts/android/java/com/vibe/os/VibeAccessibilityService.java  (~250 lines)
public class VibeAccessibilityService extends AccessibilityService {
    private static volatile VibeAccessibilityService sInstance;
    private JsProxyHandler watcher;        // set from JS via static register
    private Filter filter;
    private AccessibilityNodeInfo[] gen;   // latest snapshot's live nodes
    private int genId;

    @Override public void onServiceConnected() {
        sInstance = this;
        // Most config can be set at runtime instead of res/xml:
        AccessibilityServiceInfo info = new AccessibilityServiceInfo();
        info.eventTypes = AccessibilityEvent.TYPES_ALL_MASK;
        info.feedbackType = AccessibilityServiceInfo.FEEDBACK_GENERIC;
        info.flags = FLAG_RETRIEVE_INTERACTIVE_WINDOWS | FLAG_REPORT_VIEW_IDS;
        info.notificationTimeout = 100;
        // canPerformGestures comes from res/xml (not settable here)
        setServiceInfo(info);
    }
    @Override public void onAccessibilityEvent(AccessibilityEvent e) { /* filter + dispatch */ }
    @Override public void onInterrupt() {}
    @Override public void onDestroy() { sInstance = null; super.onDestroy(); }

    // ---- static facade reached from the bridge via callStaticSync ----
    public static boolean isAvailable()                         { return sInstance != null; }
    public static String  snapshotJson(String optsJson)         { ... walk + serialize ... }
    public static boolean performNodeAction(int gen,int i,int action,String argJson) { ... }
    public static boolean performGlobalAction(int action)       { ... }
    public static boolean dispatchPath(String pathJson,int ms)  { ... GestureDescription ... }
    public static boolean launch(String pkg)                    { ... PackageManager intent ... }
    public static void    registerWatcher(long proxyId, String filterJson) { ... }
}
```

`setText` uses `ACTION_SET_TEXT` with a `Bundle`
(`ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE`). `gesture` builds a
`GestureDescription` (a single point → tap; a polyline → swipe/drag) and calls
`dispatchGesture` with a completion callback that routes back through the watcher
proxy so JS can await it if needed.

## Manifest, config, and the one build wrinkle

```xml
<!-- AndroidManifest.xml -->
<service
    android:name="com.vibe.os.VibeAccessibilityService"
    android:permission="android.permission.BIND_ACCESSIBILITY_SERVICE"
    android:exported="true">
  <intent-filter>
    <action android:name="android.accessibilityservice.AccessibilityService" />
  </intent-filter>
  <meta-data android:name="android.accessibilityservice"
             android:resource="@xml/accessibility_config" />
</service>
```

```xml
<!-- hosts/android/src/main/res/xml/accessibility_config.xml (new) -->
<accessibility-service xmlns:android="http://schemas.android.com/apk/res/android"
    android:accessibilityEventTypes="typeAllMask"
    android:accessibilityFeedbackType="feedbackGeneric"
    android:accessibilityFlags="flagRetrieveInteractiveWindows|flagReportViewIds"
    android:canRetrieveWindowContent="true"
    android:canPerformGestures="true"
    android:notificationTimeout="100" />
```

**Build wrinkle.** `make apk` today runs `aapt2 link --manifest …` with **no
resource table** (Makefile:46, comment: "minimal - just manifest"). The
`@xml/accessibility_config` reference forces a real resource:

```
1. aapt2 compile hosts/android/src/main/res/xml/accessibility_config.xml \
        -o $(OUT)/apk/compiled/
2. aapt2 link ... -R $(OUT)/apk/compiled/*.flat ...   (adds resources.arsc)
```

`canPerformGestures` and the meta-data pointer *must* live in the xml — they are
not settable via `setServiceInfo`. Everything else can be set at runtime in
`onServiceConnected`, so the xml stays minimal. This is the only piece that
touches the build; the rest is Java + JS.

## User enablement

Accessibility is a Tier-2 special-access grant — it cannot be granted
programmatically; the user toggles it once in Settings. The request/check/poll
flow and the onboarding checklist are specified once in `docs/system-grants.md`;
this surface plugs in as the `accessibility` kind (`env.grants.request('accessibility')`
→ `Settings.ACTION_ACCESSIBILITY_SETTINGS`, detected by `available()` /
`Secure.ENABLED_ACCESSIBILITY_SERVICES`). On the Minimal Phone where Vibe is the
OS this is a one-time setup step.

## Execution models

**Live driving (primary).** Vibe backgrounds itself by launching X; the JS loop
keeps running (see "enabling fact"). Snapshot → decide → act, reacting to events:

```js
env.a11y.launch('com.whatsapp');
env.a11y.watch({ packages:['com.whatsapp'], events:['windowContentChanged'],
                 debounceMs:150 }, function(type, pkg) {
  var hit = env.a11y.find({ text:'Mom' })[0];
  if (hit && state.step === 'pick-chat') { env.a11y.click(hit); state.step='compose'; return; }
  if (state.step === 'compose') {
    var box = env.a11y.find({ editable:true })[0];
    env.a11y.setText(box, 'on my way');
    env.a11y.click(env.a11y.find({ id:'com.whatsapp:id/send' })[0]);
    state.step='done'; env.a11y.unwatch();
  }
});
```

**Recipe execution (future, optional).** For reliability when the process *is*
throttled, hand the service a declarative step list it runs autonomously,
reporting progress via the watcher. Moves the loop into Java; more code, less
JS-native. Deferred — only build it if Q5 shows the freezer bites.

## Examples beyond messaging

```
Screen reader / probe   env.a11y.snapshot() → render the tree to e-ink; tap a
                        node row to perform its first action. Dev tool:
                        dev/a11y_probe@full.

Notification reader     env.a11y.global('notifications') to open the shade, then
                        snapshot the system-ui window; or pair with a
                        NotificationListenerService for structured data. Show
                        unread items in Vibe's own list UI.

Macro runner            record a sequence of {matcher, action} from the probe,
                        replay it. The "automate this app" tool.
```

## Security: gating untrusted JS

Accessibility is the most powerful and most abused Android permission — it can
read everything on screen (including passwords) and tap anything. Vibe runs JS
widgets, some of which may be untrusted. **Do not inject `env.a11y` into every
widget.**

Proposal: gate the namespace by widget path. Only widgets under a trusted prefix
(e.g. `apps/system/`, `apps/tools/`, `dev/`) get `env.a11y`; everything else sees
it `undefined`. The engine already knows each widget's spec/path, so the gate
is a prefix check at namespace-injection time. A future per-widget capability
manifest could replace the hard-coded prefix. Flagged for the review pass (Q1).

## Known limits

```
- FLAG_SECURE / SurfaceView content is invisible to a11y. Banking, DRM, and
  some keyboards return empty nodes. No workaround from this surface.
- WebView a11y is opt-in by the host app; many report nothing. Do not rely on
  a11y over someone else's WebView for web content.
- Non-editable custom views have no SET_TEXT node. Fall back to gesture taps
  by coordinate + key events. Coordinate gestures are fixed to 600x800 here,
  so they are stable on this device but not portable.
- Event return values are fire-and-forget (createProxy v1 limit). Fine: events
  signal "look again", and all queries/actions use callStaticSync which DOES
  return a value. Only an awaited dispatchGesture result needs the proxy
  round-trip.
- gen staleness: actions can race a changing tree. Mitigated by re-find on
  miss; not eliminated. Treat false returns as "retry after snapshot".
- Process freeze (Q5): if the bound-service exemption does not hold on the
  Minimal Phone's OS build, live driving stalls when backgrounded and we fall
  back to the recipe model.
```

## Implementation plan

```
1. Java: VibeAccessibilityService — event filter + dispatch, JSON tree
   serializer, node-action / global-action / gesture / launch facade,
   singleton + registerWatcher.                          ~250 lines
2. res/xml/accessibility_config.xml + manifest <service>.  ~25 lines
3. Makefile: add aapt2 compile of res/, pass -R to link.   ~6 lines
4. C (optional): register an `a11y` namespace that forwards to the static
   facade; or skip and call callStaticSync directly from JS.  0–40 lines
5. JS: lib/_a11y.js — env.a11y.* wrappers, matcher find, nodeRef re-find,
   watch/unwatch over createProxy.                        ~200 lines
6. JS: dev/a11y_probe@full — tree viewer + tap-to-act.     ~180 lines
7. JS: apps/tools/automate@full — record/replay macro demo. ~200 lines

Estimated diff:
  hosts/android/java/com/vibe/os/         +250
  hosts/android/src/main/res/xml/          +25
  AndroidManifest.xml            +12
  Makefile                        +6
  hosts/android/jni/jni_bridge_qjs.c      0–40
  vibe/.../lib/_a11y.js          +200
  vibe/.../dev + apps/tools      +380
                                 ~900 lines
```

## Open questions

```
Q1. Capability gating: hard-coded path prefix (apps/system, apps/tools, dev)
    for v1, or a per-widget manifest field? Proposal: prefix now, manifest
    later. This is the security boundary — settle it before shipping.

Q2. Snapshot transport: JSON string parsed in JS, or a flat typed buffer via
    readBuffer? JSON is simpler and screens are small; start there, optimize
    only if a giant list view shows up slow.

Q3. nodeRef robustness: pure {gen,i}, or always carry a {by:{id,text,cls}}
    matcher for transparent re-find? Proposal: carry the matcher — costs a few
    bytes, buys resilience against the racy tree.

Q4. Event payload: lightweight {type,pkg} + poll (proposed), or ship changed
    node info inline? Poll keeps the queue (bounded 256) from flooding on
    windowContentChanged storms. Stay with poll.

Q5. Does a bound AccessibilityService exempt our process from the app-freezer
    on the Minimal Phone build? If yes, live driving is the whole story. If no,
    build the recipe runner (Model 2). Must measure on-device.

Q6. Gesture vs node actions as the default for taps? Node ACTION_CLICK is
    semantic and resize-proof; gesture is a literal pixel tap. Prefer node
    actions, fall back to gesture only when no clickable node exists.
```

## See also

- `docs/system-grants.md` — the Tier-2 enablement flow this surface plugs into.
- `docs/jni-bridge-extensions.md` — createProxy / callSync / pump this rides on.
- `docs/native-vs-js-split.md` — the layering this extends.
- `hosts/android/jni/host_android.c` (+ `loader.c`) — tick / jni_bridge_pump loop (the
  "keeps running backgrounded" property).
- `hosts/android/java/com/vibe/os/JsProxyHandler.java` — Java→JS callback path used for
  event delivery.
