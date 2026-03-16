# On-Device Native Build

Compile C code directly on the Minimal Phone. No Mac, no NDK, no adb.

## Architecture

Two deployment modes: **hot .so reload** (fast, for dev) and **full APK build** (for releases).

```
                    Termux clang (native ARM64)
                           │
                    compiles *.c files
                           │
            ┌──────────────┴──────────────┐
            ▼                             ▼
   HOT .SO RELOAD (dev)          FULL APK BUILD (release)

   writes to sdcard:             template APK + new .so:
   /sdcard/berry-os/vibe/lib/    zip + apksigner + pm install
   libvibe_real.so

   restart app ──► loader        restart app ──► new APK
   dlopen()s from sdcard         has .so baked in
```

## Hot .so Reload via Loader

Ship a tiny **loader** `.so` in the APK (never changes). It `dlopen()`s the real
code from sdcard at startup. Recompile on device, restart app, done.

```
APK (installed once, never rebuilt for C changes)
  lib/arm64-v8a/
    libvibe_loader.so    ← ~20 lines, never changes
    libjsc.so            ← JavaScriptCore (unchanged)
    libc++_shared.so     ← C++ stdlib for JSC (unchanged)
         │
         │ ANativeActivity_onCreate()
         │   └─ dlopen("/sdcard/berry-os/vibe/lib/libvibe_real.so")
         │   └─ dlsym("ANativeActivity_onCreate_real")
         │   └─ call it
         ▼
/sdcard/berry-os/vibe/lib/
    libvibe_real.so      ← compiled on device, hot-swappable
```

### Loader Code

```c
// app/jni/loader.c — the only .so in the APK
#include <dlfcn.h>
#include <android/native_activity.h>
#include <android/log.h>

#define TAG "VibeLoader"
#define SO_PATH "/sdcard/berry-os/vibe/lib/libvibe_real.so"

typedef void (*OnCreateFunc)(ANativeActivity*, void*, size_t);

void ANativeActivity_onCreate(ANativeActivity* activity,
                              void* savedState, size_t savedStateSize) {
    void* handle = dlopen(SO_PATH, RTLD_NOW);
    if (!handle) {
        __android_log_print(ANDROID_LOG_ERROR, TAG,
            "dlopen failed: %s", dlerror());
        return;
    }
    OnCreateFunc fn = (OnCreateFunc)dlsym(handle,
        "ANativeActivity_onCreate_real");
    if (fn) {
        fn(activity, savedState, savedStateSize);
    } else {
        __android_log_print(ANDROID_LOG_ERROR, TAG,
            "dlsym failed: %s", dlerror());
    }
}
```

### Change in main.c

Rename the entry point so the loader can find it:

```c
// Before:
void ANativeActivity_onCreate(ANativeActivity* activity, ...)

// After:
void ANativeActivity_onCreate_real(ANativeActivity* activity, ...)
```

### Dev Cycle

```bash
# 1. Compile (~5 seconds)
bash scripts/build-native.sh

# 2. Restart app (picks up new .so via dlopen)
am force-stop com.vibe.os
am start -n com.vibe.os/android.app.NativeActivity
```

No root needed. No APK re-signing. No `pm install`. Just write to sdcard and restart.

## Full APK Build (Releases)

For distributable APKs or when the loader approach isn't suitable.

```
scripts/build-apk.sh
  │
  ├─ clang *.c ──► libvibe.so
  │
  ├─ cp template.apk new.apk
  ├─ zip new.apk lib/arm64-v8a/libvibe.so
  ├─ zipalign new.apk
  ├─ apksigner sign --ks debug.keystore new.apk
  │
  └─ pm install -r new.apk
```

Uses a **template APK** — the manifest, resources, and other libs rarely change,
so we keep a pre-built APK and just swap the `.so` inside it.

## What's Needed

### 1. Compiler: Termux clang

```bash
pkg install clang
```

Already runs natively on ARM64. No cross-compilation.

### 2. Android Headers (vendored)

The C code uses Android APIs. Vendor the ~10 headers we actually need:

```
app/sysroot/usr/include/
  android/
    native_window.h
    native_activity.h
    native_window_jni.h
    input.h
    looper.h
    log.h
    configuration.h
    asset_manager.h
    rect.h
  jni.h
```

~50KB total. Stable across API levels. Already public API.

### 3. System Libraries (already on device)

Link directly against `/system/lib64/` — no stubs needed:

```
/system/lib64/libandroid.so    ← NativeActivity, ANativeWindow
/system/lib64/liblog.so        ← __android_log_print
/system/lib64/libc.so          ← standard C
/system/lib64/libm.so          ← math
/system/lib64/libdl.so         ← dlopen (for loader)
```

### 4. JavaScriptCore

Header already in repo at `app/jni/jsc/`. Library either:
- Copied to `/sdcard/berry-os/vibe/lib/libjsc.so` for linking
- Or linked against the installed copy in `/data/app/.../lib/arm64/`

### 5. Build Script

```bash
#!/bin/bash
# scripts/build-native.sh — compile on device

JNI="$(dirname $0)/../app/jni"
SYSROOT="$(dirname $0)/../app/sysroot"
OUT="/sdcard/berry-os/vibe/lib"
mkdir -p "$OUT"

SOURCES="$JNI/main.c $JNI/fb.c $JNI/font.c $JNI/input.c \
  $JNI/jsc_bridge.c $JNI/hotreload.c $JNI/net.c $JNI/haptics.c \
  $JNI/radio.c $JNI/intent.c $JNI/terminal.c $JNI/state.c $JNI/widget.c"

clang \
  -target aarch64-linux-android34 \
  -fPIC -shared -O2 \
  -I"$JNI" -I"$JNI/jsc" \
  -isystem "$SYSROOT/usr/include" \
  $SOURCES \
  -o "$OUT/libvibe_real.so" \
  -L/system/lib64 -landroid -llog -lm -lc \
  -L"$OUT" -ljsc
```

## Implementation Steps

### Phase 1: Loader (enables hot .so reload)

1. Write `app/jni/loader.c` (the tiny dlopen loader)
2. Rename `ANativeActivity_onCreate` → `ANativeActivity_onCreate_real` in `main.c`
3. Build loader with NDK on desktop, bake into APK (one-time)
4. Verify: compile `libvibe_real.so` on desktop, push to sdcard, restart app

### Phase 2: On-device compile

5. `pkg install clang` in Termux
6. Vendor NDK headers into `app/sysroot/`
7. Write `scripts/build-native.sh`
8. Copy `libjsc.so` to `/sdcard/berry-os/vibe/lib/`
9. Test: edit C code on device, run build script, restart app

### Phase 3: Full APK build (optional)

10. Create template APK (strip libvibe.so, keep everything else)
11. Install `apksigner` / find signing tools
12. Write `scripts/build-apk.sh`

## Summary

```
LAYER          WHERE              HOT SWAP?    REBUILD?
─────          ─────              ─────────    ────────
JS widgets     /sdcard/.../apps/  inotify ✅   no
C native       /sdcard/.../lib/   restart ✅   clang ~5s
APK shell      installed APK      no           rare
```

Three layers, all editable on device. JS reloads instantly,
C reloads on app restart, APK only rebuilt for manifest/resource changes.
