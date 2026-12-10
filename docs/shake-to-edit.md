# Shake to edit

Shake the phone in any app and an agent session opens on that app's source.

```
 shake --> accelerometer --> service.shake --> .agent-handoff.json --> app.terminal
   ~      (JNI proxy,        (spike detect,     {provider, action:      runs claude/codex
           SensorEvent)       cooldown)          'new', prompt, cwd}     with the prompt
```

## Pieces

| Piece | Where | Notes |
| --- | --- | --- |
| Sensor + detector | `env.motion.shake` (host) | Android: `hosts/android/jni/shake_android.c`, an NDK sensor queue drained every 200 ms by its own thread (`berrry.shake`), spike math in C; one `__bus` `"shake"` per shake, nothing per sample, off while the app is paused |
| Fallback | `lib/_shake.js` | an older `.so` without `env.motion`: `SensorManager.registerListener` with a `SensorEventListener` built by `env.jni.createProxy`, detector in JS |
| Service | `services/shake/index.js` | headless, owns the listener, decides what to edit, writes the handoff |
| Launch | existing | same handoff `app.claude` writes (`_launchSession`), consumed by `app.terminal` |

## Reading the sensor

Android currently uses the JNI sensor listener with `lib/_shake_detector.js`,
disabling the native sample-count detector when JNI is available. Raising the
native magnitude threshold missed intentional shakes while still allowing
multiple samples from a footstep to count. The new detector removes estimated
gravity (400 ms low-pass), requires four impulses of at least 1g of motion,
and checks that each successive impulse points in the opposite direction
(dot product <= -0.5), 60–280 ms apart. Cooldown remains 3 seconds.
This restores per-sample JNI overhead until the directional detector is ported
to the host. Validate synthetic traces with `node scripts/test-shake.js`;
physical walking/shaking still needs device testing. Terminal supports
shake-to-edit like other apps; agent and edit screens ignore shakes.

The native-only path below remains for hosts without JNI:

`lib/_shake.js` calls `env.motion.shake({g, count, windowMs, cooldownMs})`
when the host has it (`BerrryHost.shake_config`) and listens on `__bus`
`"shake"`; `env.motion.shake(null)` turns it off. The JS listener below was
the cost of an idle A142 after the repaint fix: two JNI callbacks and a JS
thread wakeup per sample, ~34 a second. iOS could map the same API to its
shake event; the Kindle has no `env.motion`.

The fallback (a `.so` without `env.motion`):
`onSensorChanged(SensorEvent)` arrives through the proxy queue as
`fn('onSensorChanged', [eventHandle])`. Reading `event.values` costs JNI round
trips, so:

- one `callStatic('java/util/Arrays', 'toString', '([F)Ljava/lang/String;')`
  per event after the first `getField(event, 'values', '[F')`; Android reuses
  one `SensorEvent` (and its `values` array) per sensor queue, so the array
  handle is fetched once and pinned
- every event handle is `release()`d in the callback, or the handle table fills
- `SENSOR_DELAY_UI` (~16 Hz): enough for a shake, few enough round trips
- every sensor callback returns `false`, so the pump that delivers it does
  not repaint the app on screen (it did: two renders per sample)

Detection: `g = sqrt(x²+y²+z²) / 9.81`. A spike is a reading at `g >= 3.0`;
a shake is 5 such readings within 800 ms. After a shake, 3 s cooldown.
The threshold and count were raised from 2.2g / 3 readings to reduce accidental
triggers. These are sample counts, not distinct changes of direction.
Numbers are kept as constants at the top of `lib/_shake.js`, which hands them to
the native detector (it times spikes by sensor timestamp, so a late drain
still counts the window right).

The sampling period and batching an app asks for are hints: Android runs the
accelerometer at the fastest rate any client asked for and delivers every
event to every connection. On the A142 a system client holds it at 50 Hz with
no batching, so a looper callback woke the thread ~52 times a second; a 200 ms
drain is 5. The same applied to `VibeNativeActivity`'s
`OrientationEventListener` (main thread, ~52/s): it now runs only while the
camera's photo session asks for it (`setOrientationTracking`).

## What gets edited

The nav top is read from the route session the engine already persists,
`vibe/state/<root spec>.routes.json` (`active.spec`, written on every nav
change). The spec maps back to a directory by globbing the widget tree for
`<name>@<size>*` under `apps/` (`app.` prefix stripped, `.` -> `_` for
multi-word names, e.g. `app.home.launcher@full...` -> `home_launcher@full...`),
then `widgets/`, `controls/`, `dev/`.

Skip list: when the top is `app.claude@full` or
`app.modal_host@full` or `app.shakeedit@full`, a shake does nothing (you are already editing, or the
answer would be the host, not the app).

A shake never starts a session by itself: the service pushes
`app.shakeedit@full()` with params `{spec, dir}`.

1. **Describe.** A preview of the app above a request sheet. Enter text in
   "What would you like to change?", then Edit; annotation is optional.
   Cancel or Back closes the request. Annotate opens the marking tools,
   preserving the text request.
2. **Annotate (optional).** The app, frozen full size (rendered once `embedded:true` into the
   frame and kept with `getImageData`: there is no screenshot API, and a
   `layout()` app would otherwise paint into layers the copy never sees; the
   picture is the app's body, without its own header). Tools in the bottom
   bar: Box (drag, or tap for a square), Pen (free drawing), Text (tap, type
   a note). Every mark is numbered; a new mark or a tap on one opens its
   comment card (Delete mark / Save note). The toolbar's Back and Done both
   save any open comment and return to the request with text and marks intact.
   The hardware Back key closes an open comment first, then returns to the
   request. Only Cancel on the request sheet abandons the flow (or Back there).
3. **Review.** The marked app on top, a sheet below: app card (icon,
   launcher label), each mark with its comment (tap a row to edit it), the text
   request, Cancel / Annotate / Edit.

Edit draws the marked screen once more at full size, writes it as a
grayscale PNG to `vibe/data/shake/<time>.png` (JS encoder, stored deflate)
and writes the handoff. Every edit includes the PNG path and dimensions,
even with no annotations, and asks the agent to look at it first. If saving
fails, the prompt says so explicitly. Any marks are listed by number with
their position and comment.

Each submission also saves `vibe/data/shake/<time>.json` with the same basename
as the PNG. This versioned context file contains the app name/spec/source,
active screen parameters, the original navigation session (`stack` ordered
from oldest to newest, plus `active`), viewport dimensions, screenshot path,
request text, and annotations. The service captures navigation before pushing
the editor. Direct editor launches without that capture report `navigation: null`.
The screenshot is an embedded app render, identified as such in the context.
The prompt links the context file and asks the agent to read it; a write
failure is reported without preventing the session from opening.

Handoff written to `vibe/data/.agent-handoff.json`:

When supplied, the user's message starts the session prompt, preserving its
line breaks. A blank line separates it from the app display name, spec and source directory,
followed by screenshot and annotation details.

```json
{ "provider": "<default>", "action": "new", "sessionId": "<uuid for claude>",
  "prompt": "Make the heading easier to read.\n\nEdit Foo (app: app.foo@full(); source: <dir>/). Screenshot: <png> (600x800, with numbered marks); look at it first. I marked the screen: 1 box x14 y40 572x104: merge into one line.",
  "cwd": "/storage/emulated/0/berry-os", "ts": 0 }
```

then `env.back()` + `env.navigate('app.terminal@full()')` from app.shakeedit. Provider comes from
`lib/_agents.js` `defaultProvider(env)`, same as the agent app.

## Rules this has to respect

- **Timers:** a proxy callback runs as whichever widget is active, so the
  callback never calls `env.timer`/`env.timeout`; it only updates module state
  and, on a shake, writes the handoff and navigates.
- **Hosts:** Kindle and iOS have no `env.jni`. `available(env)` is
  `hasJni(env)`; without it the service does nothing. No `#ifdef`, no C.
- **Hot reload:** the listener is unregistered in `destroy`; a reload builds a
  fresh one (the old proxy is released with its wrapper).
- **Handles:** pinned ids live in `cacheShared` (`_shakeLive`, `_shakeDying`)
  and `start()` reaps what a previous context left. The release callback dies
  with a hot-reloaded context; before this every reload leaked four handles
  until the JNI table filled and `createProxy` failed.
- **Battery:** the accelerometer stays registered while the app runs.
  Unregister when the screen is off if this shows up in battery stats.

## Not done / later

- A setting to turn it off (Settings toggle -> `env.state.enabled`).
- Screen off: while a wake lock holds the CPU (agent keepalive) events keep
  coming, so a shake in a pocket could fire. Gate on screen state.
- A Kindle/iOS equivalent (iOS has `motionEnded`, would need a host hook).
