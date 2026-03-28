# WPE Black Images Investigation

## Summary

Remote images (JPEG, some PNG) render as black rectangles in WPE WebKit on Android (Mali-G57 MC2, MediaTek MT6789). Initial debugging focused on EGL context creation failures in the WebProcess, but the later source-level tracing showed the visible reCAPTCHA black tiles were not caused by the main EGL/display setup, final compositor blending, or GPU-to-GPU texture copy alone.

The current best explanation is:

1. Source images decode correctly.
2. Large image draws on the accelerated Skia path are buggy on this device/GPU stack.
3. Forcing those large `drawNativeImage()` calls through a temporary raster `SkSurface` before drawing onto the accelerated canvas makes most reCAPTCHA tiles visible again.
4. The remaining black pieces are on smaller image/content paths that still bypass that raster workaround.

## Test Results (2026-03-27)

Test page: `vibe/data/gl-test.html` served via HTTP to WPE browser.

| Test | Description | Result |
|------|------------|--------|
| 1 | Remote JPEG on main page (`picsum.photos`) | **BLACK** |
| 2 | Remote JPEG in iframe | **BLACK** |
| 3 | Google logo PNG on main page | Renders OK |
| 4 | Google logo PNG in iframe | Renders OK |
| 5 | Canvas `drawImage()` of remote JPEG in iframe | Renders OK |
| 6 | CSS `background-image` in iframe | BLACK |
| 7 | Canvas fills (main + iframe) | Renders OK |
| 8 | SVG data URI | Renders OK |
| 9 | Google reCAPTCHA image tiles | BLACK |

### Key Observations

- **Not an iframe-specific bug.** Remote JPEG is black on the main page too (test 1).
- **Not a network/loading issue.** The same image URL works when drawn via `canvas.drawImage()` (test 5), proving the image data is fetched and decoded correctly.
- **PNG vs JPEG matters.** Google logo (PNG with transparency) renders fine. JPEG images render black. Likely related to how the compositor handles opaque vs alpha-blended textures.
- **Canvas 2D fills work.** Simple `fillRect()` calls render correctly in both main page and iframes, because they use CPU-side 2D canvas, not the GPU compositor.
- **`browser.css` is unused.** Despite containing `iframe, canvas { display: none }`, it is never injected — no code references it.

## Current Root Cause Model

The original WebProcess logs showed:
```
eglCreateContextImpl:934 error 3004 (EGL_BAD_ATTRIBUTE)
```

This error occurs in both fork+exec'd and Service-launched WebProcess, confirming it is inside `libWPEWebKit-2.0.so` / its graphics stack, not in our process-launch code.

However, the later instrumentation narrowed the visible image failure much further:

1. The main WebCore EGL context path succeeds.
2. The ANGLE/WebGL path was broken too, but disabling it did not fix the black image tiles.
3. `TextureMapper` does draw the relevant layer textures.
4. For the broken tiles, pixels are already black by the time they reach `BitmapTexture::updateContents(...)`.
5. For GL-backed coordinated tiles, `copyFromExternalTexture(...)` and `swapTexture(...)` both preserve whatever pixels they receive.
6. Large `GraphicsContextSkia::drawNativeImage(...)` calls have valid source image pixels, but the direct accelerated path produces bad final content on this Mali stack.
7. Routing those large image draws through a temporary raster `SkSurface` makes most reCAPTCHA tiles visible.

### What is now ruled out

- Not `adb screencap`
- Not iframe isolation
- Not CSS injection
- Not final compositor blending
- Not `copyFromExternalTexture(...)`
- Not `swapTexture(...)`
- Not image decode itself
- Not the source `NativeImage` pixels for the large reCAPTCHA draws
- Not just ANGLE/WebGL

### Why some things still render

- Canvas 2D fills and some non-image content are unaffected.
- Many smaller UI textures render normally.
- After the raster fallback patch, most reCAPTCHA image tiles render normally.
- The remaining failures are narrower: the top-right preview tile and a few small placeholder-like elements.

## What We Tried

### 1. EGL / WebProcess tracing

- Patched `GLContext.cpp`, `PlatformDisplayLibWPE.cpp`, `GLDisplay.cpp`, and related startup paths.
- Confirmed the main WebCore EGL context creation succeeds with minimal ES2 attrs.
- Confirmed the bad `EGL_BAD_ATTRIBUTE` path was elsewhere.

### 2. ANGLE / WebGL tracing

- Instrumented ANGLE and GPU-process WebGL paths.
- Identified a separate ANGLE context path with problematic attrs.
- Disabling WebGL removed that error path but did **not** fix the black image tiles.

### 3. TextureMapper / coordinated backing store tracing

- Confirmed the captcha layers reach `TextureMapper` and are drawn.
- Confirmed the affected tiles use the accelerated coordinated path (`backedByOpenGL=1`).
- Confirmed `copyFromExternalTexture(...)` preserves good pixels when that path is used.
- Confirmed full-tile `swapTexture(...)` also preserves the incoming pixels it receives.

### 4. Producer-side accelerated tile tracing

- Sampled at `CoordinatedAcceleratedTileBuffer::completePainting()`.
- Observed the bad pixels already exist by the end of accelerated tile painting.

### 5. Skia image-draw tracing

- Sampled `GraphicsContextSkia::drawNativeImage(...)`.
- Confirmed the large `300x300` reCAPTCHA source images contain valid non-black pixels.
- Tried reading the accelerated canvas before/after `drawImageRect(...)`, but `SkCanvas::readPixels(...)` fails on this accelerated surface on Android.

### 6. Raster fallback for large image draws

- Forced suspicious large `drawNativeImage()` calls through a temporary raster `SkSurface`, then drew that raster snapshot onto the accelerated canvas.
- Result: most reCAPTCHA grid tiles became visible in the live framebuffer.
- Remaining issues: top-right preview tile and some smaller bottom elements still render black/empty.

## Next Steps

1. **Broaden the raster fallback from “large image draws” to the remaining small-image paths.**
   The logs show many smaller accelerated tiles such as `113x52`, `81x20`, `22x22`, `20x20`, `28x28`, `400x68`, and `400x256`. The visible remaining black pieces are likely coming from:
   - smaller `GraphicsContextSkia::drawNativeImage(...)` calls that do not match the current heuristic, or
   - another adjacent small contents-buffer path.

2. **Patch `GraphicsContextSkia::drawNativeImage(...)` policy, not just the current debug heuristic.**
   The most practical next patch is to expand the Android raster workaround from:
   - only “large suspicious draws”
   to either:
   - all `drawNativeImage()` calls on Android, or
   - all non-texture-backed `drawNativeImage()` calls on Android.

3. **If needed, extend the same workaround to `drawImageBuffer()` / small layer buffers.**
   The top-right preview tile and bottom placeholders may not share the exact same draw shape as the main `300x300` image tiles. If broadening `drawNativeImage()` is not enough, the next candidate is the small `ImageBuffer`/contents-buffer path.

4. **Keep the source-level Android logging.**
   It is now clear which layers of the stack are healthy and which are not; this logging is valuable until the remaining small-image cases are fixed.

## Files

- `app/jni/webview_wpe.c` — WPE integration, process provider (now uses Services)
- `app/jni/vibe_subprocess.c` — JNI helper for subprocess Services
- `app/java/com/vibe/os/WPEProcessService.java` — Android Service for WebProcess
- `app/jni/wpe-ref/wpe-source/WebCore/platform/graphics/skia/GraphicsContextSkia.cpp` — current raster fallback workaround for large image draws
- `app/jni/wpe-ref/wpe-source/WebCore/platform/graphics/texmap/BitmapTexture.cpp` — upload/copy instrumentation
- `app/jni/wpe-ref/wpe-source/WebCore/platform/graphics/texmap/coordinated/CoordinatedTileBuffer.cpp` — accelerated producer sampling
- `app/jni/wpe-ref/wpe-source/WebCore/platform/graphics/texmap/coordinated/CoordinatedBackingStoreTile.cpp` — swap/copy path classification
- `vibe/data/gl-test.html` — test page for image rendering
- `vibe/browser.css` — unused, not injected
