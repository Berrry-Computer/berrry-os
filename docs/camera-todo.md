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
- **Real capture** (was #2). New native primitives: `env.jni.writeBuffer`
  (JS Uint8Array → Java byte[]/ByteBuffer), `env.fs.writeBytes(path, u8)`
  (binary-safe fwrite, absolute-path aware, mkdir -p parent), and
  absolute-path + binary support in `env.fs.write`. `saveSnapshot` now builds
  NV21 (Y + neutral 128 chroma) in JS, hands it to `android.graphics.YuvImage`,
  `compressToJpeg`, reads the JPEG out via `readBuffer`, and `writeBytes` it to
  `/sdcard/DCIM/Camera/IMG_<ts>.jpg`. Verified on-device: valid 720×720
  grayscale JPEG (`ffd8ff` SOI), correct upright orientation, ~28 KB.
  (Saves the preview-resolution frame; a full-res JPEG ImageReader is still
  open as a future enhancement.)

## TODO

### 1. Lifecycle teardown on pause / screen-off  — DONE (needs on-device check)

Home, an app switch or screen-off used to leave the sensor held (the widget
isn't destroyed). Now `APP_CMD_PAUSE` in `hosts/android/jni/host_android.c` emits
`__bus 'app_pause'` and `APP_CMD_RESUME` emits `'app_resume'` (before its
repaint). `lib/_camera.js` subscribes once per context: on pause every
Camera2 session (photo and qrscan) that holds hardware (`_device`/`_session`/
`_bg`) runs its Back teardown, and `ensureOpen` is a no-op until resume; the
widget's next render re-opens, the same path as a re-navigation after Back.
A session still waiting on the permission dialog (which also pauses the
activity) is left alone. No other widget subscribes, so apps without a camera
see no change. The bus events are generic: a recorder or player can subscribe
the same way. Host harness step: `PAUSE/RESUME` in
`tools/android-host-harness/harness.c` (no camera there; verify the release
on MP01 with `dumpsys media.camera` after Home).

### 2. Full-res still capture  (enhancement — basic capture DONE, see Done)

Preview-resolution JPEG capture works (NV21 → YuvImage → writeBytes → DCIM).
The remaining enhancement is a proper full-sensor-resolution still:

- Add a second `ImageReader` with `JPEG` format at full sensor resolution.
- On capture, submit a still `CaptureRequest` to the JPEG surface.
- `readBuffer` the JPEG bytes, write via `env.fs.writeBytes` (already exists).
- Consider `waitForFocus`: delay the still until AF locks.
- Capture preserves real chroma at full res (current preview path is
  grayscale-only since we only read the Y plane).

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
DONE. basic capture (#2)   preview-res grayscale JPEG → DCIM, verified
DONE. pause teardown (#1) __bus app_pause/app_resume, lib/_camera.js
2. AF/AE push (#3)       the e-ink payoff, JS-only once CaptureCallback wired
3. full-res still (#2)   enhancement: JPEG ImageReader + AF wait
4. front lens (#4)       nice-to-have
5. polish (#5)
```

## See also

- `docs/jni-bridge-extensions.md` — the primitives this widget rides on,
  plus the binary-write future work that gates capture.
- `hosts/android/jni/jni_bridge_qjs.c` — bridge implementation.
- `engine/canvas.c`, `engine/fs.c` — `blitLuma`, `fs.write` (re-check the
  absolute-path gap noted against the old `jsc_bridge.c`).
