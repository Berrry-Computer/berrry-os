# Camera — TODO / Roadmap

In-app Camera2 preview rendered to e-ink via the JNI bridge primitives
(`createProxy`, `callSync`, `readBuffer`, `ctx.blitLuma`). Widget lives at
`vibe/android/eink/minimal_phone/apps/media/camera@full/index.js`.

## Done

- Native bridge primitives shipped (`b2c70b41`): `createProxy`, `callSync`,
  `callStaticSync`, `readBuffer`, `ctx.blitLuma`, `JsProxyHandler` + abstract-
  class shims. Confirmed live on-device:
  `VibeJNI: JsProxyHandler native callbacks registered (max 64 proxies)`.
- Live preview end-to-end: Camera2 → ImageReader(YUV_420_888) → Y plane →
  90° CW rotate → `blitLuma(atkinson)` → e-ink. Geometry auto-detected from
  `img.getWidth/Height` (requested 600×800, device gave 720×720, stride 768).
- Open-sequence race / teardown segfault fixed (`98816330`): `callSync` for
  the per-frame `close()` and the destroy chain so a global ref isn't freed
  while an async worker is mid-call.
- **FIX 1 — teardown on Back** (JS, hot-reloadable). `app.camera@full()` is a
  singleton; nav-Back doesn't destroy singleton slots, so the old code left
  the `CameraDevice` open in the background until Android forcibly disabled it
  (`onError code=3` ~57 s later). Now Back calls `destroy(env)` before
  `env.back()`, and a `_started` guard + `ensureOpen()` at the top of render
  re-opens on re-navigation (slot survives nav, so init won't re-run).

## TODO

### 1. Lifecycle teardown on pause / screen-off  (native, app/jni/main.c)

Back is covered, but pressing Home, switching apps, or the screen turning off
does **not** release the camera — the widget isn't destroyed, so the sensor
stays held (blocks other camera apps, drains battery).

- Hook `APP_CMD_PAUSE` / `APP_CMD_LOST_FOCUS` in the native main loop.
- On pause, call `destroy` on the active camera widget (or a generic
  "active widget loses foreground" notification JS can subscribe to).
- On resume, the existing `ensureOpen()` in render re-opens.
- Open question: do we want a generic `onPause`/`onResume` widget hook, or a
  camera-specific path? Generic is more reusable (audio recorder, WPE, etc.
  have the same need).

### 2. Real capture  (native primitive + JS)

Current `saveSnapshot` is broken two ways and writes **nothing**:

- `env.fs.write` ignores absolute paths — it always prepends `DATA_DIR`
  (`jsc_bridge.c:889`), so `/sdcard/DCIM/x.pgm` → `…/vibe/data/sdcard/DCIM/x.pgm`,
  whose parent doesn't exist → `fopen` fails → returns false (unchecked; logs
  "saved" anyway).
- Even with a valid path, the PGM body is built with `String.fromCharCode`
  and written via `fputs`, which truncates at the first `0x00` luma byte and
  UTF-8-mangles bytes > 127.
- PGM wouldn't show in the gallery anyway (it scans jpg/png/bmp).

Proper path:

- Add a second `ImageReader` with `JPEG` format at full sensor resolution.
- On capture, submit a still `CaptureRequest` to the JPEG surface.
- `readBuffer` the JPEG bytes, write to `/sdcard/DCIM/Camera/IMG_<ts>.jpg`.
- Needs a binary-safe file write from JS — new primitive
  `env.fs.writeBytes(path, uint8array)` (or `env.jni.writeBuffer`), plus
  absolute-path support in `env.fs.write`. Listed as "writeBuffer (future
  work)" in `docs/jni-bridge-extensions.md`.
- Consider `waitForFocus`: delay the still until AF locks.

### 3. AF/AE-gated frame push  (JS)

Today the preview pulls on a flat `env.timer(100)` (~10 Hz) regardless of
focus. The design (`docs/jni-bridge-extensions.md`, and the earlier
camera-native discussion) calls for pushing to e-ink **only** when the frame
is worth showing:

```
push IFF  AF converged (FOCUSED_LOCKED || PASSIVE_FOCUSED)
      AND AE converged (CONVERGED)
      AND (scene changed  || stale > 3 s  || user tapped refresh)
```

- Attach a `CaptureCallback` proxy to `setRepeatingRequest` to read
  `CONTROL_AF_STATE` / `CONTROL_AE_STATE` from each `CaptureResult`.
- Cheap scene-change check: 16×16 block-sum hash of the Y plane, compare to
  the last pushed frame. Skip `blitLuma` (and the e-ink refresh) below
  threshold.
- Goal: a static scene does ~0 panel refreshes; movement / focus changes
  trigger one crisp update. This is the whole point of camera-on-e-ink.

### 4. Front lens / lens selection  (JS)

Camera id is hardcoded `"0"` (back lens). Add a flip control:

- Walk `CameraManager.getCameraIdList()` + `getCameraCharacteristics` →
  `LENS_FACING` to find front/back ids.
- Front preview should mirror horizontally (lean JS: flip the dst rect in
  `blitLuma`, or negative-stride handling).
- `switchLens()` = full teardown + reopen on the other id (reuse the Back
  teardown path).

### 5. Polish

- Recovery from `error` state: a visible "retry" affordance (Back already
  resets via teardown, but an in-place retry is nicer).
- Show AF/AE/exposure HUD readout once (3) lands.
- Zoom (`SCALER_CROP_REGION`) + tap-to-focus (`CONTROL_AF_REGIONS`).
- Replace the PGM capture button label/flow once real JPEG capture exists.

## Priority

```
1. capture (#2)          most-requested, needs native writeBytes
2. pause teardown (#1)   correctness/battery, native main.c hook
3. AF/AE push (#3)       the e-ink payoff, JS-only once CaptureCallback wired
4. front lens (#4)       nice-to-have
5. polish (#5)
```

## See also

- `docs/jni-bridge-extensions.md` — the primitives this widget rides on,
  plus the binary-write future work that gates capture.
- `app/jni/jni_bridge.c` — bridge implementation.
- `app/jni/jsc_bridge.c` — `blitLuma`, `fs.write` (note the absolute-path gap).
