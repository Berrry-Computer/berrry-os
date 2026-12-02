# On-Device Native Build

Compile C code directly on the Minimal Phone. No Mac, no NDK, no adb.

**Status:** Phase 1 (loader) done. Phase 2 (on-device compile) has incremental build script ready, needs clang in bootstrap. Phase 3 (APK build) has scripts ready, needs apksigner in bootstrap.

## Architecture

Two deployment modes: **hot .so reload** (fast, for dev) and **full APK build** (for releases).

```
                    clang (in app's $PREFIX/bin/)
                    runs inside app's built-in terminal
                           │
                    compiles *.c files
                           │
            ┌──────────────┴──────────────┐
            ▼                             ▼
   HOT .SO RELOAD (dev)          FULL APK BUILD (release)

   writes to app data dir:      template APK + new .so:
   $DATA_DIR/lib/               zip + apksigner + pm install
   libvibe_real.so

   restart app ──► loader       restart app ──► new APK
   dlopen()s from app dir       has .so baked in
```

Where `$DATA_DIR` = `/data/data/com.vibe.os/files` (the app's private data directory).

## Filesystem Constraints

Verified on device (`/proc/mounts`):

| Path | Filesystem | `noexec`? | `dlopen` works? |
|------|-----------|-----------|-----------------|
| `/sdcard/` (`/storage/emulated/0/`) | FUSE | **yes** | **no** |
| `/data/data/com.vibe.os/` | f2fs | **no** | **yes** (verified) |
| `/data/local/tmp/` | f2fs | **no** | no — SELinux blocks `app` domain from `shell_data_file` |

**Key insight:** `/sdcard/` is `noexec` (FUSE mount), so we can't `dlopen` from there.
But the app's own data dir on f2fs works fine. The app's built-in terminal runs as the
app's UID (`u0_a187`), so files it creates have the correct SELinux context for `dlopen`.

**Staging workaround for desktop dev:** The loader reads `.so` from sdcard
(`/sdcard/berry-os/vibe/lib/libvibe_real.so`) and copies it to the app's private dir
before calling `dlopen`. This lets `adb push` work for the desktop workflow.

## Hot .so Reload via Loader

Ship a tiny **loader** `.so` in the APK (never changes). It `dlopen()`s the real
code from the app's data directory at startup. Recompile on device (or push from
desktop), restart app, done.

```
APK (installed once via `make loader-install`)
  lib/arm64-v8a/
    libvibe_loader.so    ← loop owner + dlopen proxy, never changes
         │
         │ android_main()  (loader links native_app_glue)
         │   └─ copy from staging if newer
         │   └─ dlopen("$DATA_DIR/lib/libvibe_real.so")
         │   └─ dlsym("vibe_get_api")() ──► VibeAPI table
         │   └─ run the loop, calling api->startup/tick/render/...
         ▼
/data/data/com.vibe.os/files/lib/
    libvibe_real.so      ← compiled on device (or copied from staging)
```

### How it works with native_app_glue

The loader links `android_native_app_glue` and owns the thread and main loop. The
real .so (the shared QuickJS engine plus `hosts/android/jni/host_android.c`) exports
`vibe_get_api()`, a `VibeAPI` function table (startup/tick/render/handle_cmd/
handle_input/shutdown); the same library also exports `android_main` for the
plain (non-loader) APK. On a `.so` change the loader calls
`api->shutdown(app, preserve=1)`, swaps the library, and calls
`api->startup(app, reload=1)`.

### Loader implementation

See `hosts/android/jni/loader.c`. Key features:
- Copies from staging path (`/sdcard/berry-os/vibe/lib/libvibe_real.so`) if newer
- Creates `$DATA_DIR/lib/` directory if needed
- Loads from `$DATA_DIR/lib/libvibe_real.so`

### Desktop dev cycle

```bash
# One-time: install loader APK
make loader-install

# Iterate: rebuild .so, push to staging, restart
make ndk
adb push build/libs/arm64-v8a/libvibe.so /sdcard/berry-os/vibe/lib/libvibe_real.so
adb shell am force-stop com.vibe.os
adb shell am start -n com.vibe.os/com.vibe.os.VibeNativeActivity

# Or all-in-one:
make loader-run
```

### On-device dev cycle

From the app's built-in terminal:

```bash
# Incremental build (~1-2s for single file change, ~5s full)
bash scripts/build-native.sh --restart

# Force full rebuild
bash scripts/build-native.sh --clean --restart
```

**Incremental builds:** Compiles only changed `.c` files to `.o` in `$DATA_DIR/obj/`,
then links. The source list (engine core, QuickJS, Android host) mirrors
`Android.mk`. If any `.h` changes, all files recompile (simple but correct).

No root needed. No APK re-signing. No `pm install`. Just recompile and restart.

## Build Configuration

### Makefile targets

| Target | Description |
|--------|-------------|
| `make loader-apk` | Build loader APK (libvibe_loader.so only; no libjsc/libc++ any more) |
| `make loader-install` | Build + install loader APK on device |
| `make loader-push-so` | Build libvibe.so with NDK, push to sdcard staging |
| `make loader-run` | Full workflow: install + push .so + push widgets + launch |
| `make loader-template` | Build template APK for on-device APK builds |

### Manifest

There is no hand-written loader manifest. `make loader-manifest` derives
`build/AndroidManifest-loader.xml` from `hosts/android/src/main/AndroidManifest.xml`,
changing only `android.app.lib_name` from `"vibe"` to `"vibe_loader"`, and
`loader-apk` bundles the same `classes.dex`. The loader APK therefore runs
`com.vibe.os.VibeNativeActivity` with the same permissions, services and
`windowSoftInputMode="adjustResize"` as the release build. (An older
hand-maintained copy with stock `android.app.NativeActivity` and
`hasCode="false"` drifted and lost the Java side; don't reintroduce it.)

### Android.mk

The loader is a separate module:
```makefile
include $(CLEAR_VARS)
LOCAL_MODULE := vibe_loader
LOCAL_SRC_FILES := loader.c
LOCAL_LDLIBS := -llog -ldl
include $(BUILD_SHARED_LIBRARY)
```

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

## What's Needed (for on-device compile)

### 1. Compiler: clang in app bootstrap

Add clang to the bootstrap packages (`build-bootstrap.sh`). The app's terminal sets
`PATH=$PREFIX/bin:/system/bin` where `$PREFIX=/data/data/com.vibe.os/files/usr`.

Clang runs natively on ARM64. No cross-compilation. The Termux clang package is
~100MB — significant but one-time.

### 2. Android Headers (vendored) — DONE

Vendored in `hosts/android/sysroot/usr/include/`:

```
android/asset_manager.h    android/log.h              android/native_window_jni.h
android/configuration.h    android/looper.h           android/rect.h
android/data_space.h       android/native_activity.h  jni.h
android/hardware_buffer.h  android/native_window.h    pty.h
android/input.h            android/keycodes.h
```

Also `android_native_app_glue.{c,h}` in `hosts/android/sysroot/native_app_glue/`.

### 3. System Libraries (already on device)

Link directly against `/system/lib64/` — safe for on-device builds since we target
the exact device:

```
/system/lib64/libandroid.so    ← NativeActivity, ANativeWindow
/system/lib64/liblog.so        ← __android_log_print
/system/lib64/libjnigraphics.so, libEGL.so, libGLESv3.so  ← bitmaps, GL worker
/system/lib64/libc.so          ← standard C
/system/lib64/libm.so          ← math
/system/lib64/libdl.so         ← dlopen
```

### 4. QuickJS — DONE

The JS engine is QuickJS, compiled from source with the rest of `engine/`. The
build script fetches the pinned tarball into `hosts/kindle/artifacts/quickjs-<ver>/`
on first run (the same one `make ndk` and the Kindle runner use). Nothing is
copied out of the installed APK any more; the old JavaScriptCore dependency
(`libjsc.so` + `libc++_shared.so`) is gone.

### 5. Build Script — DONE

`scripts/build-native.sh` — incremental compile (per-file `.o` + link) of the
`engine/*.c`, QuickJS and `hosts/android/jni` host sources + native_app_glue into
`libvibe_real.so`, linked with `-landroid -llog -ljnigraphics -lEGL -lGLESv3 -lm -ldl`.
Supports `--restart` (relaunches `com.vibe.os/com.vibe.os.VibeNativeActivity`) and `--clean`.

## Desktop Build Coexistence

The on-device build is completely separate from the Mac NDK build:

| | Desktop (Mac) | On-Device |
|--|---------------|-----------|
| **Toolchain** | NDK `ndk-build` | `clang` in app terminal |
| **Build file** | `Android.mk` + `Application.mk` | `scripts/build-native.sh` |
| **Headers** | NDK sysroot (automatic) | Vendored `hosts/android/sysroot/` |
| **Glue** | NDK `native_app_glue` module | Vendored source |
| **Output** | `build/libs/arm64-v8a/libvibe.so` | `$DATA_DIR/lib/libvibe_real.so` |
| **APK variant** | `make apk` (libvibe.so baked in) | `make loader-apk` (loader + staging) |

**No changes needed to existing desktop build.** Both share the same `.c` source files.
Only risk is drift: adding a new `.c` file requires updating both `Android.mk`
and `build-native.sh`.

## Implementation Status

### Phase 1: Loader — DONE

- [x] `hosts/android/jni/loader.c` — dlopen proxy with staging copy
- [x] `make loader-manifest` — loader manifest derived from the real one
- [x] `Android.mk` — loader build module added
- [x] `Makefile` — `loader-apk`, `loader-install`, `loader-push-so`, `loader-run` targets
- [x] Verified: loader APK installs, copies .so from staging, app runs normally

### Phase 2: On-device compile — IN PROGRESS

- [x] Vendor NDK headers into `hosts/android/sysroot/`
- [x] Vendor `native_app_glue` source
- [x] Vendor JSC headers into `hosts/android/sysroot/usr/include/JavaScriptCore/` (obsolete: Android now runs QuickJS)
- [x] Write `scripts/build-native.sh` (incremental, per-file .o + link)
- [x] `scripts/build-clang-packages.sh` — cross-compile clang via vibe-packages
- [ ] Build clang packages, add debs to `vibe-packages/output/`
- [ ] Rebuild bootstrap with clang
- [ ] Test: edit C code on device, run build script, restart app

### Phase 3: Full APK build — IN PROGRESS

- [x] `make loader-template` — creates template APK from loader build
- [x] Write `scripts/build-apk.sh` — repackage template + sign + install
- [ ] Add `apksigner` to bootstrap packages
- [ ] Test: `build-apk.sh` produces installable APK on device

## Summary

```
LAYER          WHERE                        HOT SWAP?    REBUILD?
─────          ─────                        ─────────    ────────
JS widgets     /sdcard/.../apps/            inotify      no
C native       /data/.../com.vibe.os/lib/   restart      clang ~5s
APK shell      installed APK                no           rare
```

Three layers, all editable on device. JS reloads instantly,
C reloads on app restart, APK only rebuilt for manifest/resource changes.

## Building Clang Packages

Clang is built on a fast x86 machine using the `vibe-packages/` build
system (Termux fork with `com.vibe.os` paths baked in via `properties.sh`). This
avoids hardcoded path issues in ELF binaries — RPATH, shebangs, wrapper scripts
all get the correct `/data/data/com.vibe.os/files/usr/` prefix at build time.

```bash
# On x86 build machine:
bash scripts/build-clang-packages.sh

# Then rebuild bootstrap:
bash scripts/build-bootstrap.sh
adb push build/bootstrap-aarch64.tar.gz /sdcard/berry-os/vibe/
```

Packages: `libffi`, `libxml2`, `liblzma`, `zstd`, `libllvm` (→ clang, lld,
llvm-tools, libcompiler-rt subpackages), `ndk-sysroot`.

## Open Questions

- **clang package size:** Termux clang + LLVM is ~100MB+. Can we ship a minimal
  clang-only package without full LLVM? Or download on first use?
