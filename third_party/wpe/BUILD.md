# WPE WebKit Build Notes

## Build Server
- Host: `fast-near-9tb-1` (SSH alias)
- Base dir: `/home/vg/webkit-android/`

## Components & Paths

### WPE Backend (libWPEBackend-android.so)
- Source: `/home/vg/webkit-android/wpe-backend/`
- Build: `cd /home/vg/webkit-android/wpe-backend/build && make -j$(nproc)`
- Output: `build/libWPEBackend-android.so`
- Local copy: `third_party/wpe/lib/arm64-v8a/libWPEBackend-android.so` (also copied as `libWPEBackend-default.so`)
- Local source mirror: `third_party/wpe/wpe-backend-src/`
- Key mod: Added `AHARDWAREBUFFER_USAGE_CPU_READ_OFTEN` to buffer allocation (renderer-backend-egl.cpp:339) for pixel readback

### WPE WebKit (libWPEWebKit-2.0.so)
- Source: `/home/vg/webkit-android/cerbero/build/sources/android_arm64/wpewebkit-git/`
- Built via cerbero build system
- Output: `/home/vg/webkit-android/cerbero/build/dist/android_arm64/lib/libWPEWebKit-2.0.so`
- Headers: `/home/vg/webkit-android/cerbero/build/dist/android_arm64/include/wpe-webkit-2.0/`
- Local headers: `third_party/wpe/include/wpe-webkit-2.0/`

### Subprocess Executables
- Source: Built as part of WPE WebKit
- Output: `/home/vg/webkit-android/cerbero/build/dist/android_arm64/libexec/wpe-webkit-2.0/WPEWebProcess` and `WPENetworkProcess`
- Patchelf needed: `patchelf --replace-needed libexpat.so.1 libexpat.so <binary>` (patchelf at `~/.local/bin/patchelf`)
- Local: `third_party/wpe/lib/arm64-v8a/libWPEWebProcess.so` and `libWPENetworkProcess.so`

### TLS / SSL Support
- GIO module: `libgioopenssl.so` from `/home/vg/webkit-android/cerbero/build/dist/android_arm64/lib/gio/modules/`
- Dependencies: `libssl.so`, `libcrypto.so` from same dist dir
- Patchelf needed: replace `libssl.so.1.1` → `libssl.so`, `libcrypto.so.1.1` → `libcrypto.so`
- Runtime: `GIO_EXTRA_MODULES` env var must point to APK lib dir (set in webview_wpe.c before WebKit init)

### All WPE Dependencies (.so files)
- Dist dir: `/home/vg/webkit-android/cerbero/build/dist/android_arm64/lib/`
- Local: `third_party/wpe/lib/arm64-v8a/`
- ~57 .so files, renamed from versioned sonames (e.g., `libexpat.so.1` → `libexpat.so`) via patchelf
- ICU libs renamed to `libicu*_wpe.so` to avoid collision with system APEX

### WPE Android Reference App
- Source: `/home/vg/webkit-android/wpe-android-app/`
- Local copy: `app/jni/wpe-ref/`

## Architecture Notes
- Process provider: custom fork+exec in webview_wpe.c (replaces Java Service-based subprocess launching from wpe-android)
- libWPEBackend-default.so: copy of libWPEBackend-android.so (auto-loaded by libwpe without explicit init)
- Rendering pipeline: WebProcess GPU renders to AHardwareBuffer → IPC to UI process → CPU lock → Atkinson dithering → e-ink framebuffer
