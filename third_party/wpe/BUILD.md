# WPE WebKit Build Notes

## Upstream Sources

| Component | Repo | Commit |
|-----------|------|--------|
| WPE Android Cerbero (build system) | https://github.com/Igalia/wpe-android-cerbero | `3ac6f70` |
| WPE Backend Android | https://github.com/Igalia/WPEBackend-android | `f9851e9` |
| WPE Android App (reference) | https://github.com/Igalia/wpe-android | `1abd1b042` |
| WPE WebKit (via cerbero recipe) | https://github.com/nicemobiledevices/nicemobiledevices.github.io | git commit `6da5abd` |

### Building from scratch (without build server)

```bash
# 1. Clone cerbero build system
git clone https://github.com/Igalia/wpe-android-cerbero.git cerbero
cd cerbero

# 2. Bootstrap (installs NDK, sets up cross-compilation)
./cerbero-uninstalled bootstrap

# 3. Build all WPE dependencies + WebKit
./cerbero-uninstalled build wpewebkit

# 4. Output in: build/dist/android_arm64/
#    - lib/*.so (shared libraries)
#    - include/ (headers)
#    - libexec/wpe-webkit-2.0/ (subprocess executables)

# 5. Clone and build the backend separately (for our CPU_READ fix)
cd ..
git clone https://github.com/Igalia/WPEBackend-android.git wpe-backend
cd wpe-backend
mkdir build && cd build
# Set up cross-compilation env from cerbero dist
export PKG_CONFIG_PATH=/path/to/cerbero/build/dist/android_arm64/lib/pkgconfig
cmake .. -DCMAKE_TOOLCHAIN_FILE=$NDK/build/cmake/android.toolchain.cmake \
  -DANDROID_ABI=arm64-v8a -DANDROID_PLATFORM=android-28
make -j$(nproc)
```

## Build Server (pre-built)
- Host: `fast-near-9tb-1` (SSH alias)
- Base dir: `/home/vg/webkit-android/`

## Quick Setup (download pre-built artifacts)

```bash
# From build server, populate third_party/wpe/ locally:

# 1. All shared libraries (~57 .so files, already patchelf'd)
rsync -az fast-near-9tb-1:/home/vg/webkit-android/cerbero/build/dist/android_arm64/lib/*.so \
  third_party/wpe/lib/arm64-v8a/

# 2. WPE WebKit headers
rsync -az fast-near-9tb-1:/home/vg/webkit-android/cerbero/build/dist/android_arm64/include/wpe-webkit-2.0/ \
  third_party/wpe/include/wpe-webkit-2.0/

# 3. WPE backend (custom-built with CPU_READ_OFTEN)
scp fast-near-9tb-1:/home/vg/webkit-android/wpe-backend/build/libWPEBackend-android.so \
  third_party/wpe/lib/arm64-v8a/
cp third_party/wpe/lib/arm64-v8a/libWPEBackend-android.so \
  third_party/wpe/lib/arm64-v8a/libWPEBackend-default.so

# 4. Subprocess executables (patchelf'd)
scp fast-near-9tb-1:/home/vg/webkit-android/cerbero/build/dist/android_arm64/libexec/wpe-webkit-2.0/WPEWebProcess \
  third_party/wpe/lib/arm64-v8a/libWPEWebProcess.so
scp fast-near-9tb-1:/home/vg/webkit-android/cerbero/build/dist/android_arm64/libexec/wpe-webkit-2.0/WPENetworkProcess \
  third_party/wpe/lib/arm64-v8a/libWPENetworkProcess.so

# 5. TLS support (patchelf'd)
scp fast-near-9tb-1:/tmp/libgioopenssl.so third_party/wpe/lib/arm64-v8a/
scp fast-near-9tb-1:/tmp/libssl.so third_party/wpe/lib/arm64-v8a/
scp fast-near-9tb-1:/tmp/libcrypto.so third_party/wpe/lib/arm64-v8a/

# 6. Reference source code (not needed to build, just for reference)
rsync -az fast-near-9tb-1:/home/vg/webkit-android/wpe-backend/ third_party/wpe/wpe-backend-src/
rsync -az fast-near-9tb-1:/home/vg/webkit-android/wpe-android-app/wpeview/src/main/cpp/ app/jni/wpe-ref/
```

## Patchelf Commands (for fresh builds)

Versioned sonames (`.so.1`, `.so.70`, etc.) don't work on Android. Rename with patchelf:

```bash
export PATH=$HOME/.local/bin:$PATH  # patchelf installed via pip

# Fix versioned sonames on all libs (example for libexpat)
patchelf --set-soname libexpat.so libexpat.so
patchelf --replace-needed libexpat.so.1 libexpat.so <every-lib-that-needs-it>

# ICU libs: rename to avoid APEX collision
for lib in libicuuc libicui18n libicudata; do
  mv ${lib}.so ${lib}_wpe.so
  patchelf --set-soname ${lib}_wpe.so ${lib}_wpe.so
  # Then replace-needed in all dependents
done

# Subprocess executables
patchelf --replace-needed libexpat.so.1 libexpat.so WPEWebProcess
patchelf --replace-needed libexpat.so.1 libexpat.so WPENetworkProcess

# TLS libs
patchelf --replace-needed libssl.so.1.1 libssl.so libgioopenssl.so
patchelf --replace-needed libcrypto.so.1.1 libcrypto.so libgioopenssl.so
patchelf --replace-needed libcrypto.so.1.1 libcrypto.so libssl.so
patchelf --set-soname libssl.so libssl.so
patchelf --set-soname libcrypto.so libcrypto.so
```

## Components & Build Paths

### WPE Backend (libWPEBackend-android.so)
- Source: `/home/vg/webkit-android/wpe-backend/`
- Build: `cd /home/vg/webkit-android/wpe-backend/build && make -j$(nproc)`
- Output: `build/libWPEBackend-android.so`
- **Key mod:** Added `AHARDWAREBUFFER_USAGE_CPU_READ_OFTEN` to buffer allocation (renderer-backend-egl.cpp:339) for CPU pixel readback on Mali GPU

### WPE WebKit (libWPEWebKit-2.0.so)
- Source: `/home/vg/webkit-android/cerbero/build/sources/android_arm64/wpewebkit-git/`
- Build dir: `.../wpewebkit-git/b/`
- Output libs: `/home/vg/webkit-android/cerbero/build/dist/android_arm64/lib/`
- Output headers: `/home/vg/webkit-android/cerbero/build/dist/android_arm64/include/wpe-webkit-2.0/`

#### Patching and Rebuilding

**Do NOT use `cerbero buildone`** — it runs fetch+extract which resets the source tree, overwriting patches. Use ninja directly instead:

```bash
# 1. Copy patched source file from local reference (app/jni/wpe-ref/wpe-source/)
scp app/jni/wpe-ref/wpe-source/WebCore/platform/graphics/egl/GLContext.cpp \
  fast-near-9tb-1:/home/vg/webkit-android/cerbero/build/sources/android_arm64/wpewebkit-git/Source/WebCore/platform/graphics/egl/GLContext.cpp

# 2. Reconfigure (only needed if build.ninja is missing, e.g. after cerbero extract)
ssh fast-near-9tb-1 'cd /home/vg/webkit-android/cerbero/build/sources/android_arm64/wpewebkit-git && cmake -B b -G Ninja'

# 3. Build with ninja (incremental, only recompiles changed files)
ssh fast-near-9tb-1 'cd /home/vg/webkit-android/cerbero/build/sources/android_arm64/wpewebkit-git/b && ninja -j16 lib/libWPEWebKit-2.0.so'

# 4. Strip on server BEFORE downloading (2.6GB → ~116MB)
ssh fast-near-9tb-1 '/home/vg/webkit-android/cerbero/build/android-ndk-27/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-strip /home/vg/webkit-android/cerbero/build/sources/android_arm64/wpewebkit-git/b/lib/libWPEWebKit-2.0.so'

# 5. Patchelf versioned soname deps (Android doesn't support .so.N)
ssh fast-near-9tb-1 'export PATH=$HOME/.local/bin:$PATH && cd /home/vg/webkit-android/cerbero/build/sources/android_arm64/wpewebkit-git/b/lib && \
  patchelf --replace-needed libexpat.so.1 libexpat.so libWPEWebKit-2.0.so && \
  patchelf --replace-needed libicudata.so.70 libicudata_wpe.so libWPEWebKit-2.0.so && \
  patchelf --replace-needed libicui18n.so.70 libicui18n_wpe.so libWPEWebKit-2.0.so && \
  patchelf --replace-needed libicuuc.so.70 libicuuc_wpe.so libWPEWebKit-2.0.so'

# 6. Download to local
scp fast-near-9tb-1:/home/vg/webkit-android/cerbero/build/sources/android_arm64/wpewebkit-git/b/lib/libWPEWebKit-2.0.so \
  third_party/wpe/lib/arm64-v8a/libWPEWebKit-2.0.so

# 7. Build APK and deploy
make run
```

**Gotchas:**
- If cerbero's extract step ran, build dir perms may be 0200 — fix with `chmod -R u+rwX .../wpewebkit-git/b/`
- macOS rsync 2.6.9 is incompatible with server rsync 3.2.7 — use `scp` instead
- Always strip on the server, not locally (avoids transferring 2.6GB)
- Local reference source kept in `app/jni/wpe-ref/wpe-source/` for diffing

### Subprocess Executables (WPEWebProcess, WPENetworkProcess)
- Built as part of WPE WebKit
- Output: `/home/vg/webkit-android/cerbero/build/dist/android_arm64/libexec/wpe-webkit-2.0/`
- Must be renamed to `lib*.so` for Android APK packaging
- Must be patchelf'd to remove versioned soname deps

### TLS / SSL Support
- GIO module: `libgioopenssl.so` from `dist/lib/gio/modules/`
- Deps: `libssl.so`, `libcrypto.so` from `dist/lib/`
- Runtime: `GIO_EXTRA_MODULES` env var points to APK lib dir (set in webview_wpe.c)

## Architecture Notes

- **Process provider:** Custom fork+exec in webview_wpe.c replaces Java Service-based subprocess launching from wpe-android. Registers `wpe_process_provider_interface` with libwpe.
- **Backend auto-load:** `libWPEBackend-default.so` is a copy of `libWPEBackend-android.so`. libwpe auto-loads it without explicit `wpe_loader_init()`.
- **Rendering pipeline:** WebProcess GPU → AHardwareBuffer → IPC to UI process → `AHardwareBuffer_lock` (CPU read) → Atkinson dithering → e-ink framebuffer
- **Loader:** `loader.c` pre-loads WPE backend .so with `android_dlopen_ext` in the correct linker namespace before WebKit init
