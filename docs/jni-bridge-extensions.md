# JNI Bridge Extensions

Adds four primitives to the JS-visible JNI surface so widgets can drive
Android subsystems that today require native code: anything with listener
interfaces (Camera2, BluetoothGatt, SensorManager, MediaPlayer, NetworkCallback)
and anything that hands data back as `ByteBuffer` / `byte[]`.

Forcing function is the in-app camera. Same primitives unlock a long tail of
APIs that today can only be polled or are entirely inaccessible from JS.

## Current bridge, in one paragraph

`env.jni` (now `hosts/android/jni/jni_bridge_qjs.c` on QuickJS; this doc was written
against the deleted JavaScriptCore `jni_bridge.c` / `jsc_bridge.c`, and the
JSC-specific details below are historical)
exposes `findClass`, `newObject`, `call`, `callStatic`, `getField`,
`getStaticField`, `getService`, `release`, `getActivity`, `newArray`,
`setElement`, `getArrayLength`. Every call except `release` / `getActivity` /
`getArrayLength` is async: pass a callback, work happens on a detached pthread
that attaches a JNIEnv, the result is queued and drained from `jni_bridge_pump`
on the main loop. Object returns are tracked via integer handles
(`HANDLE_OBJECT`) backed by `NewGlobalRef`; JS should call `release`, but a
missed release no longer permanently leaks — see Handle lifecycle below.

## Handle lifecycle: release(), JS-GC net, and `using`

The handle table is 256 fixed slots (`jni_bridge.h`). Historically every
`findClass`/`callStatic`/`call`/`newObject` object result took a slot that JS
had to `env.jni.release()` by hand, and the deep async callback pyramids in
`lib/_android.js`, the `location` provider, and the media apps leak a slot on
any error branch that skips its release. Once the table filled,
`handle_alloc_global` returned -1 (`LOGE("Handle table full!")`) and *every*
subsequent alloc failed — which is how a routine SMS send broke: `sms
transmit()` (`findClass SmsManager` → `getDefault` → `sendTextMessage`) couldn't
allocate and the send rejected before the radio saw it.

Three layers now keep the table healthy (commits 297d5a7e, 3dc9a2c6):

```
1. explicit env.jni.release(h)   PRIMARY, eager, deterministic.
                                 Stays the norm — we are NOT dropping these.
2. JS-GC reclamation             SAFETY NET for missed releases.
3. origin canary log             names each leak the net caught.
```

**JS-GC net.** Transient handles are handed to JS wrapped in a `JniHandle`
JSClass instead of a bare int. Its `convertToType` returns the int, so every
existing `h < 0` / `JSValueToNumber` consumer is unchanged. When JS drops the
wrapper, JSC's GC finalizer (on a GC thread — must not call JNI) parks the slot
index on a lock-guarded ring; `jni_bridge_pump` drains it on the JS thread with a
real `JNIEnv`. When the table passes 3/4 full the pump forces a
`JSGarbageCollect` first. `release()` stays an eager fast-path and disarms the
wrapper (`JSObjectSetPrivate(o, NULL)`) so a later finalizer can't double-free a
reused slot. Handles JS caches by value — `getService`, `getActivity` (e.g. the
battery `_bmHandle`) — are delivered **pinned as plain ints**, never wrapped, so
nothing collects them out from under a cached number.

**Origin canary.** Because `release()` disarms the finalizer, any slot that
reaches the drain is a *genuine* missing-release leak. Each async alloc is
stamped (at the single `run_task` chokepoint) with `class.method`, and the drain
logs it:

```
VibeJNI: gc reclaimed leaked handle #42 from android/net/Uri.parse (missing release())
```

That line is the fix-list: the named call site skipped its release and should be
corrected at the source. (Handles allocated outside `run_task` — sync
`getActivity`, array ops — never leak via GC and harmlessly log `from ?`.) This
reads as a leak *only because* we keep calling `release()` everywhere; if the JS
were ever refactored to lean fully on GC, the log flips to noise — so don't.

**`using` (deferred, needs a JS engine update).** The ergonomic endgame is
TC39 Explicit Resource Management: give `JniHandle` a `[Symbol.dispose]` that
calls `release`, then `using h = env.jni.call(...)` frees deterministically at
scope exit — strictly better than GC timing, with the GC net still catching
anything unwrapped. **Was blocked by the engine** (re-check against QuickJS,
which Android runs now): the bundled `libjsc.so` was
`jsc-android` (WebKit ~2019, ICU 64) and ships none of the ERM identifiers
(`Symbol.dispose`, `asyncDispose`, `SuppressedError`) — `using` won't even parse.
A second blocker is API shape: `using`'s lexical disposal only fits
`async`/`await` code, so the callback pyramids would need promisifying first
(some helpers like `_content.js` already return Promises). Plan: revisit
against the QuickJS version Android now bundles — the `JniHandle` wrapper is
already the hook for `Symbol.dispose`.

## What the current bridge cannot do

These are the gaps that block the camera widget and many other Android APIs.

```
1. JS as a Java interface impl.
   Camera2, Bluetooth GATT, SensorManager, MediaPlayer, NetworkCallback all
   accept a Java interface (or abstract class) and call BACK into it. There
   is no primitive that lets JS register as one of those listeners.

2. Reading byte[] / ByteBuffer.
   Image.Plane.getBuffer() returns a direct ByteBuffer wrapping ION memory.
   Today JS gets back an opaque handle and has no way to read the bytes.
   Same for any API that returns raw audio frames, sensor readings, or
   network buffers.

3. Reading array elements.
   newArray / setElement exist; there is no getArrayElement. apps/media/
   gallery@full/ tries to call env.jni.getArrayElement(arr, idx, ...) — that
   function simply isn't registered, so the gallery silently fails to walk
   File[] from File.listFiles().

4. Per-frame work is unaffordable.
   Every call is async. A camera frame needs five chained calls
   (acquireLatestImage -> getPlanes -> getBuffer -> capacity -> close); at
   one main-loop tick per hop this is ~5 frames of latency, plus deep
   callback nesting. JNI is fast enough to do this synchronously; the bridge
   just doesn't expose a sync path.

5. Per-thread JNIEnv hidden.
   The async worker attaches a thread, runs one call, detaches. JS can't
   call from arbitrary threads, and there's no way for Java code on its own
   thread to push a value back without going through the global queue.

6. No exception object propagation.
   ExceptionOccurred is read, stringified, returned as a generic error
   string. JS can't catch by exception class.

7. Limited primitive coverage in args.
   SerArg has INT, LONG, FLOAT, DOUBLE, BOOL, STRING, HANDLE, NULL. byte,
   char, short are upcast through INT; this works for scalar args but means
   byte arrays must be built one element at a time through setElement.

8. Object array typing.
   newArray accepts a class name for object arrays, but typed return arrays
   (String[], byte[][], etc.) come back as opaque handles whose only access
   path is getArrayLength + an unimplemented getArrayElement.

9. Reflection cost on every call.
   Each call resolves the method ID through GetMethodID per invocation.
   Fine for control plane; noticeable in a tight loop. Not addressed here;
   future work could add a `bindMethod` primitive that caches a `jmethodID`.
```

The four new primitives below close (1) (2) (4) and a slice of (3). The rest
stay open and are documented as known limits at the end.

## New primitives

### `env.jni.createProxy(ifaceName, fn) -> handle`

Returns a Java handle to a `Proxy` object implementing `ifaceName`. Method
invocations are queued and dispatched to `fn` on the JS thread.

```
ifaceName  fully-qualified Java interface, slash form.
           e.g. 'android/media/ImageReader$OnImageAvailableListener'.
           For abstract classes (CameraDevice$StateCallback,
           CaptureCallback) we ship thin Java shim subclasses; see
           "Abstract-class shims" below.

fn(methodName, argsArray) -> any
           methodName: Java method name (string).
           argsArray:  parallel to the Java method's args.
                       primitives unboxed (Number / Boolean / String).
                       objects appear as handles.  JS must release()
                       handles it holds; args are auto-released after
                       fn returns.
           return value: ignored in v1; Java sees default for the
                       declared return type (null / 0 / false).
                       fire-and-forget callbacks only.  see Limits.

returns: handle to the Proxy. Pass it anywhere a Java method takes
         the interface type.  release() when the listener is no longer
         needed.
```

Invocation timing: the Java InvocationHandler returns IMMEDIATELY (without
waiting for JS) so it does not block the camera/Bluetooth/etc. thread. The JS
callback fires on the next `jni_bridge_pump` tick — typically <16 ms.

Every pumped callback (async result or proxy invocation) repaints the
foreground app, unless it returns `false`: a listener that fires on its own
(a sensor, a location fix that changed nothing on screen) returns `false`, or
an idle screen renders once per event (`lib/_shake.js` at ~16 Hz cost ~30
full renders a second on the A142's home screen).

### `env.jni.callSync(handle, name, sig, args) -> value`

Synchronous variant of `env.jni.call`. Same arg conventions; blocks the JS
thread until JNI returns. Necessary for per-frame work; callers must restrict
its use to non-blocking JNI methods.

```
Allowed: getters, queries (Image.getPlanes, ByteBuffer.capacity,
         ImageReader.acquireLatestImage, Object.getClass, etc.)
Forbid:  anything that touches network/disk/CameraDevice.prepare/
         MediaPlayer.prepare, anything documented as "may block".
         If you call one of these, the UI freezes for that long.
```

Return shape matches `env.jni.call`: void/bool/int/double/string unboxed;
objects as handles.

Static variant: `env.jni.callStaticSync(className, name, sig, args)`.

### `env.jni.readBuffer(handle, uint8array) -> bytesRead`

Copies bytes from a Java `ByteBuffer` or `byte[]` into a JS `Uint8Array`.

```
handle: handle to java.nio.ByteBuffer (direct or heap) OR byte[].
uint8array: any Uint8Array (typically Uint8Array.from a reused
            backing buffer; allocate once, reuse).
returns: number of bytes copied = min(remaining, ua.length).

For direct ByteBuffer: GetDirectBufferAddress + memcpy
                       (no Java side copy).
For heap ByteBuffer:   array() then GetByteArrayRegion.
For byte[]:            GetByteArrayRegion.
```

Snapshot semantics: the JS side gets a copy; the Java buffer is free to be
recycled by the caller immediately after `readBuffer` returns. This matches
how ImageReader expects the consumer to call `image.close()` straight after
draining the planes.

### `ctx.blitLuma(uint8array, srcW, srcH, dstX, dstY, dstW, dstH, opts)`

Fast pixel push from a luma byte array to the widget's framebuffer slot.

```
uint8array: srcW * srcH bytes, row-major, 8-bit grayscale.
src/dst:    nearest-neighbor scaled.
opts:       { dither: 'none' | 'atkinson' }  optional, default 'none'.
            'atkinson' applies an Atkinson dither pass before writing;
            crisper on e-ink at ~2x cost.

writes pixels as ABGR (b=g=r=luma) into fb honoring the widget's
draw_offset_x/y and the active clip rect.

returns: nothing.  ~5 ms for 600x800 nearest-neighbor, ~10 ms
with dither.
```

Lives on `ctx` (not `env`) because it's a rasterization primitive that
respects the same offsets/clipping as `fillRect`, `image`, etc.

## Threading model

```
                JS thread (JSC)                 worker threads
                ----------------                ----------------
 env.jni.call ───async────────► detached pthread (existing path)
                                  attaches JNIEnv, runs JNI,
                                  push_result → pump → cb
 env.jni.callSync ──sync──────► attaches JNIEnv on current thread,
                                  runs JNI, returns inline.
                                  No pump roundtrip.

 env.jni.createProxy(...)
   returns proxy handle
        │
        │ Java side later:
        ▼
 com.vibe.os.JsProxyHandler
   .invoke(method, args[])    ─── enqueue {handle, name, args}
                                  return default for return type
                                  IMMEDIATELY (no block)
                                            │
                                            ▼
                                  eventfd write → ALooper wakes
                                            │
 main loop pump drains queue ◄─────────────┘
        │
        │ marshal args, call JS fn
        ▼
 fn(method, args)  (on JS thread, single-threaded JSC, safe)
```

Proxy queue is mpsc, bounded (e.g. 256 entries). If full, oldest is dropped
with a log line (camera frames arriving faster than JS drains). Lifecycle
callbacks are rare and never drop.

Hot-reload: when the JS context is torn down, `jni_bridge_forget_js()` walks
the proxy registry and
clears the JS callback ref. Pending proxy invocations after that point
become no-ops. Java-side handles are not deleted; widgets that re-open after
reload get fresh proxies.

## Abstract-class shims

`java.lang.reflect.Proxy` only implements interfaces, not abstract classes.
A handful of Android callbacks are abstract classes. We ship one-line Java
subclasses that forward into our `JsProxyHandler`:

```java
// hosts/android/java/com/vibe/os/shims/JsCameraStateCallback.java
public class JsCameraStateCallback extends CameraDevice.StateCallback {
    private final JsProxyHandler h;
    public JsCameraStateCallback(JsProxyHandler h) { this.h = h; }
    @Override public void onOpened(CameraDevice c)       { h.dispatch("onOpened",       c); }
    @Override public void onDisconnected(CameraDevice c) { h.dispatch("onDisconnected", c); }
    @Override public void onError(CameraDevice c, int e) { h.dispatch("onError",        c, e); }
}
```

When JS requests `env.jni.createProxy('android/hardware/camera2/CameraDevice$StateCallback', fn)`,
native code recognizes the abstract-class case and instantiates `JsCameraStateCallback`
instead of `Proxy.newProxyInstance`. The class is registered in a small
lookup table; new shims = ~5 lines each.

Initial shim set: `CameraDevice$StateCallback`, `CameraCaptureSession$StateCallback`,
`CameraCaptureSession$CaptureCallback`, `BluetoothGattCallback`.

## Permissions

Runtime grant uses the existing pattern already in `lib/_android.js`
(`requestLocationPermission`). Camera + audio additions:

```js
function requestCameraPermission(env, cb) {
  // newArray("java/lang/String", 1) -> setElement
  // activity.requestPermissions(perms, requestCode)
  // result observed by polling activity.checkSelfPermission later
}
```

Result delivery: Android's `onRequestPermissionsResult` is a callback on the
Activity. Now that `createProxy` exists we can route it cleanly — add a thin
shim on `VibeNativeActivity` that forwards the callback into JsProxyHandler.
Until then, polling `checkSelfPermission` after request is the v1 idiom.

## Camera example (end state)

```js
// Pseudocode-ish; full version lands in apps/media/camera@full/.

var _luma = new Uint8Array(0);  // resized once per preview-size change
var _reader, _device, _session;

function open(env, onReady) {
  env.jni.getService('camera', function(_, cm) {
    var ids = env.jni.callStaticSync(/* ... */);  // pick back lens

    // ImageReader.newInstance(w, h, YUV_420_888=35, maxImages=2)
    env.jni.callStatic('android/media/ImageReader', 'newInstance',
      '(IIII)Landroid/media/ImageReader;', [W, H, 35, 2], function(_, reader) {
        _reader = reader;
        var availCb = env.jni.createProxy(
          'android/media/ImageReader$OnImageAvailableListener',
          function() { /* no-op; we poll */ });
        env.jni.call(_reader, 'setOnImageAvailableListener',
          /* sig */ '...', [availCb, null], function() {});

        var stateCb = env.jni.createProxy(
          'android/hardware/camera2/CameraDevice$StateCallback',
          function(m, args) {
            if (m === 'onOpened') { _device = args[0]; configureSession(); }
          });
        env.jni.call(cm, 'openCamera', '...', [camId, stateCb, null], noop);
      });
  });
}

function grabFrame(env, ctx, x, y, w, h) {
  var img = env.jni.callSync(_reader, 'acquireLatestImage',
                             '()Landroid/media/Image;', []);
  if (!img) return false;
  var planes = env.jni.callSync(img, 'getPlanes',
                                '()[Landroid/media/Image$Plane;', []);
  var yPlane = env.jni.callSync(planes, 'get',
                                '(I)Landroid/media/Image$Plane;', [0]);
  var buf = env.jni.callSync(yPlane, 'getBuffer',
                             '()Ljava/nio/ByteBuffer;', []);
  if (_luma.length < W * H) _luma = new Uint8Array(W * H);
  env.jni.readBuffer(buf, _luma);
  ctx.blitLuma(_luma, W, H, x, y, w, h, { dither: 'atkinson' });
  env.jni.call(img, 'close', '()V', [], function(){
    env.jni.release(img);
    env.jni.release(planes);
    env.jni.release(yPlane);
    env.jni.release(buf);
  });
  return true;
}
```

The "should we render?" rule lives in JS:

```js
render(ctx, env) {
  var s = env.state;
  var changed = grabFrame(env, ctx, x, y, w, h);  // false if no new img
  if (!changed) return;
  // AF/AE state via env.jni getters from the last CaptureResult.
  // Skip e-ink push if not focused/converged.
}
```

## Known limits left open

These do not block camera and aren't worth fixing in this round.

```
- Proxy method return values: callers see default (null/0/false).
  Breaks Comparator, Iterator, predicates, "shouldOverride*" hooks.
  Future: proxySync variant that blocks the Java thread on a futex
  until JS responds.  Adds complexity; not needed yet.

- callSync from a JNI method that blocks freezes the UI thread.
  Convention only, not enforced.  We could add a 50 ms watchdog
  that logs slow calls.

- (resolved) writeBuffer mirrors readBuffer: JS Uint8Array →
  Java byte[]/ByteBuffer.  Added for camera capture (NV21 → YuvImage).

- (resolved) getArrayElement landed alongside readBuffer; the
  gallery widget's File[] walk is unblocked.

- exception propagation is still a generic string.  JS can't tell
  SecurityException from IllegalStateException.

- No bindMethod for jmethodID caching.  Per-frame call chain
  resolves IDs every time; ~50 us overhead, negligible at our
  push rate.

- Createproxy is GC-tied to its JS callback.  If JS drops the
  reference without calling release, the Java proxy still pins
  the JS function via the registry.  Documented; not fixed.
```

## Implementation plan

```
1. C: handle table addition for proxies (registry of JS callbacks
   keyed by long id, GC-protected JSObjectRef).
2. Java: com.vibe.os.JsProxyHandler implements InvocationHandler.
   nativeOnProxyInvoke(long id, String method, Object[] args).
3. C: nativeOnProxyInvoke -> enqueue + eventfd notify.
   pump drain marshals Java args -> JSValueRef, calls JS fn.
4. Java: shim classes for the 4 abstract callbacks listed above.
5. C: js_jni_createProxy.  detects iface vs shim via lookup table.
6. C: js_jni_callSync / js_jni_callStaticSync.  reuse the existing
   call_worker logic, drop the pthread + queue, return inline.
7. C: js_jni_readBuffer.  GetDirectBufferAddress / GetByteArrayRegion.
8. C: js_ctx_blitLuma + optional atkinson_dither in renderer.c.
9. C: js_jni_getArrayElement (free win; fixes gallery).
10. JS: rewrite apps/media/camera@full/ using the above.

Estimated diff:
  hosts/android/jni/jni_bridge.c       +400
  hosts/android/jni/renderer.c          +80
  hosts/android/jni/jsc_bridge.c        +20
  hosts/android/java/com/vibe/os/        +180 (handler + 4 shims)
  vibe/.../apps/media/camera   +350 (rewrite)
                                ~1030 lines
```

## Open questions

Listed for the design review pass; mark answers inline before
implementation starts.

```
Q1. Proxy queue overflow policy: drop oldest, drop newest, or block?
    Default proposal: drop newest, log warning.  Camera frames are
    fungible; lifecycle events should never queue more than 1-2 deep.

Q2. callSync exception model: throw a JS Error, or return {error}?
    Existing callbacks pass error as first arg (node style).  Sync
    variant has no callback, so throwing is cleaner.  Wraps the Java
    exception class + message into the Error.

Q3. blitLuma dither: ship Atkinson v1, add 'floyd' / 'ordered' later
    on user request?  Atkinson is the right default for e-ink: low
    error diffusion radius, no large worm artifacts.

Q4. Should ImageReader use YUV_420_888 (format 35) or PRIVATE
    (format 34)?  PRIVATE is GPU-only; we need CPU access for the
    luma plane.  Stick with YUV_420_888.

Q5. Front camera mirror: native (in blitLuma via negative srcW
    handling) or JS (flip the dst rect)?  Native is faster, JS is
    cleaner.  Lean JS for v1.
```

## See also

- `hosts/android/jni/jni_bridge_qjs.c` — current implementation (QuickJS port of the
  old `jni_bridge.c`).
- `os/lib/_android.js` — existing usage
  patterns we'd preserve.
- `docs/native-vs-js-split.md` — the layering this doc extends.
