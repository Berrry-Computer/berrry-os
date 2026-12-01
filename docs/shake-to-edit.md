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
| Sensor | `lib/_shake.js` | `SensorManager.registerListener` with a `SensorEventListener` built by `env.jni.createProxy` (an interface, so `java.lang.reflect.Proxy` covers it, no shim class) |
| Detector | `lib/_shake.js` | magnitude of `values[0..2]` minus gravity; N spikes over a threshold within a window = shake |
| Service | `services/shake/index.js` | headless, owns the listener, decides what to edit, writes the handoff |
| Launch | existing | same handoff `app.claude` writes (`_launchSession`), consumed by `app.terminal` |

## Reading the sensor

`onSensorChanged(SensorEvent)` arrives through the proxy queue as
`fn('onSensorChanged', [eventHandle])`. Reading `event.values` costs JNI round
trips, so:

- one `callStatic('java/util/Arrays', 'toString', '([F)Ljava/lang/String;')`
  per event after the first `getField(event, 'values', '[F')`; Android reuses
  one `SensorEvent` (and its `values` array) per sensor queue, so the array
  handle is fetched once and pinned
- every event handle is `release()`d in the callback, or the handle table fills
- `SENSOR_DELAY_UI` (~16 Hz): enough for a shake, few enough round trips

Detection: `g = sqrt(x²+y²+z²) / 9.81`. A spike is `g > 2.2`; a shake is 3
spikes within 800 ms. After a shake, 3 s cooldown. Numbers are tuned on the
MP01 and kept as constants at the top of `lib/_shake.js`.

## What gets edited

The nav top is read from the route session the engine already persists,
`vibe/state/<root spec>.routes.json` (`active.spec`, written on every nav
change). The spec maps back to a directory by globbing the widget tree for
`<name>@<size>*` under `apps/` (`app.` prefix stripped, `.` -> `_` for
multi-word names, e.g. `app.home.launcher@full...` -> `home_launcher@full...`),
then `widgets/`, `controls/`, `dev/`.

Skip list: when the top is `app.terminal@full`, `app.claude@full` or
`app.modal_host@full` or `app.shakeedit@full`, a shake does nothing (you are already editing, or the
answer would be the host, not the app).

A shake never starts a session by itself: the service pushes
`app.shakeedit@full()` with params `{spec, dir}`, a confirm screen with an
optional "what to change?" field, Cancel and Edit. Only Edit writes the
handoff (the typed text goes into the prompt), pops itself and opens the
terminal. Cancel or Back drops it.

Handoff written to `vibe/data/.agent-handoff.json`:

```json
{ "provider": "<default>", "action": "new", "sessionId": "<uuid for claude>",
  "prompt": "Edit the Berrry app app.foo@full() in <dir>. Ask me what to change.",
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
- **Battery:** the accelerometer stays registered while the app runs.
  Unregister when the screen is off if this shows up in battery stats.

## Not done / later

- A setting to turn it off (Settings toggle -> `env.state.enabled`).
- Screen off: while a wake lock holds the CPU (agent keepalive) events keep
  coming, so a shake in a pocket could fire. Gate on screen state.
- A Kindle/iOS equivalent (iOS has `motionEnded`, would need a host hook).
