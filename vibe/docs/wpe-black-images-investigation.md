# WPE Black Images Investigation

## Summary

Remote images (JPEG, some PNG) render as **black rectangles** in WPE WebKit on Android (Mali-G57 MC2, MediaTek MT6789). This affects both main page and iframe content. The root cause is a failed EGL context creation in the WebProcess, which breaks GPU texture upload for image compositing.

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

## Root Cause

The WebProcess logs show:
```
eglCreateContextImpl:934 error 3004 (EGL_BAD_ATTRIBUTE)
```

This error occurs in **both** fork+exec'd and Service-launched WebProcess — confirming it's a `libWPEWebKit-2.0.so` bug, not a process launch issue.

### What happens

1. WebProcess tries to create an EGL context for the `ThreadedCompositor`
2. Mali GPU rejects the context attributes with `EGL_BAD_ATTRIBUTE`
3. Without a valid GL context, texture upload fails
4. Decoded image pixel data cannot be uploaded as GPU textures
5. The compositor renders empty/black textures for `<img>` elements

### Why some things still render

- **Canvas 2D** (`fillRect`, `drawImage`): Uses CPU-side Cairo software rendering, bypasses GPU compositor
- **SVG data URIs**: Rendered as vector graphics by the layout engine, not as raster textures
- **PNG with transparency**: May use a different compositing path (alpha-blended layers vs opaque textures)
- **Text/borders**: Rendered by the layout engine's paint phase, not as GPU textures

### Why our GLContext.cpp patch didn't fix it

We patched line 488 to skip debug EGL attributes on Android:
```cpp
#if (!LOG_DISABLED || !RELEASE_LOG_DISABLED) && !OS(ANDROID)
```

However, analysis shows:
- `LOG_DISABLED = 1` in Release builds (from `!ASSERT_ENABLED`)
- `RELEASE_LOG_DISABLED = 0` on Android (from `!(... || OS(ANDROID))` in WTF/Assertions.h)
- So the `#if` evaluates to `(!1 || !0) && !1` = `(0 || 1) && 0` = **0**
- The debug block is already **compiled out** by the preprocessor
- Our `&& !OS(ANDROID)` guard is redundant — the block never executes

Wait — re-checking: `!LOG_DISABLED || !RELEASE_LOG_DISABLED` = `!1 || !0` = `0 || 1` = `1`. Then `1 && !OS(ANDROID)` = `1 && 0` = `0`. So our patch DOES prevent it... but the error still occurs.

**The EGL_BAD_ATTRIBUTE error comes from a DIFFERENT code path** — not the debug attributes block. There must be another `eglCreateContext` call in WebKit that passes unsupported attributes on Mali.

## What We Tried

### 1. Patching GLContext.cpp (no effect)
Skipped debug EGL attributes on Android. The error still occurs from a different code path.

### 2. Android Services for WebProcess (works, but doesn't fix images)
Switched WebProcess launch from `fork()+execv()` to Android Services (`bindService` with `android:process`). The Service process gets proper GPU access via Zygote (confirmed by EGL test). But the EGL_BAD_ATTRIBUTE error still occurs inside WebKit's own EGL code.

### 3. Test page analysis
Proved the bug is in GPU texture compositing for `<img>` elements, not in image loading, iframe isolation, or CSS injection.

## Next Steps

1. **Find the actual EGL attribute causing the error.** The error is at `eglCreateContextImpl:934` — need to check all `eglCreateContext` calls in the WebKit source, not just the debug block at line 488. Search for `EGL_CONTEXT_FLAGS_KHR`, `EGL_CONTEXT_OPENGL_DEBUG_BIT_KHR`, or any extension-specific attributes.

2. **Try building with `LOG_DISABLED=1` as a compile flag.** Even though it should default to 1 in Release, explicitly setting it ensures all debug EGL paths are eliminated.

3. **Instrument `eglCreateContext` via LD_PRELOAD.** Intercept the call to see exactly which attributes are being passed when the error occurs.

4. **Check GStreamer GL context.** GStreamer (used for media) also creates EGL contexts. The error might come from `libgstgl-1.0.so`, not from WebKit's `GLContext.cpp`.

5. **Try disabling hardware-accelerated image decoding.** If there's a WebKit setting to force software image decode + display, that would bypass the GPU texture upload entirely.

## Files

- `app/jni/webview_wpe.c` — WPE integration, process provider (now uses Services)
- `app/jni/vibe_subprocess.c` — JNI helper for subprocess Services
- `app/java/com/vibe/os/WPEProcessService.java` — Android Service for WebProcess
- `app/jni/wpe-ref/wpe-source/WebCore/platform/graphics/egl/GLContext.cpp` — EGL context creation (patched)
- `vibe/data/gl-test.html` — test page for image rendering
- `vibe/browser.css` — unused, not injected
