/*
 * loader.c — Thin dlopen loader for on-device hot .so reload.
 *
 * This is the only native code in the APK when using the loader build.
 * It dlopen()s the real libvibe_real.so from the app's data directory
 * and proxies ANativeActivity_onCreate to it.
 *
 * The real .so is compiled on-device and includes native_app_glue,
 * so it exports its own ANativeActivity_onCreate (from the glue)
 * which then calls android_main() as normal.
 *
 * Bootstrap flow for desktop dev:
 *   adb push libvibe.so /sdcard/berry-os/vibe/lib/libvibe_real.so
 *   -> loader copies it to app's private dir -> dlopen
 *
 * On-device flow:
 *   build-native.sh writes directly to /data/data/com.vibe.os/files/lib/
 *   -> dlopen (no copy needed)
 */

#include <dlfcn.h>
#include <stdio.h>
#include <sys/stat.h>
#include <android/native_activity.h>
#include <android/log.h>

#define TAG "VibeLoader"
#define SO_DEST "/data/data/com.vibe.os/files/lib/libvibe_real.so"
#define SO_STAGING "/sdcard/berry-os/vibe/lib/libvibe_real.so"

typedef void (*OnCreateFunc)(ANativeActivity*, void*, size_t);

/* Copy file from src to dst. Returns 0 on success. */
static int copy_file(const char* src, const char* dst) {
    FILE* in = fopen(src, "rb");
    if (!in) return -1;

    /* Ensure parent dir exists */
    mkdir("/data/data/com.vibe.os/files", 0755);
    mkdir("/data/data/com.vibe.os/files/lib", 0755);

    FILE* out = fopen(dst, "wb");
    if (!out) { fclose(in); return -1; }

    char buf[65536];
    size_t n;
    while ((n = fread(buf, 1, sizeof(buf), in)) > 0) {
        if (fwrite(buf, 1, n, out) != n) {
            fclose(in); fclose(out);
            return -1;
        }
    }
    fclose(in);
    fclose(out);
    return 0;
}

/* Check if src is newer than dst */
static int is_newer(const char* src, const char* dst) {
    struct stat src_st, dst_st;
    if (stat(src, &src_st) != 0) return 0;  /* src doesn't exist */
    if (stat(dst, &dst_st) != 0) return 1;  /* dst doesn't exist, src does */
    return src_st.st_mtime > dst_st.st_mtime;
}

void ANativeActivity_onCreate(ANativeActivity* activity,
                              void* savedState, size_t savedStateSize) {
    /* Pre-load libjsc.so with RTLD_GLOBAL so the real .so can resolve JSC symbols */
    void* jsc = dlopen("libjsc.so", RTLD_NOW | RTLD_GLOBAL);
    if (!jsc) {
        __android_log_print(ANDROID_LOG_WARN, TAG,
            "libjsc.so pre-load: %s", dlerror());
    }

    /* If staging .so exists and is newer, copy to app's private dir */
    if (is_newer(SO_STAGING, SO_DEST)) {
        __android_log_print(ANDROID_LOG_INFO, TAG,
            "Copying from staging: %s", SO_STAGING);
        if (copy_file(SO_STAGING, SO_DEST) == 0) {
            __android_log_print(ANDROID_LOG_INFO, TAG, "Copy succeeded");
        } else {
            __android_log_print(ANDROID_LOG_ERROR, TAG, "Copy failed");
        }
    }

    /* Load from app's private dir */
    __android_log_print(ANDROID_LOG_INFO, TAG, "Loading %s", SO_DEST);
    void* handle = dlopen(SO_DEST, RTLD_NOW);
    if (!handle) {
        __android_log_print(ANDROID_LOG_ERROR, TAG,
            "dlopen failed: %s", dlerror());
        return;
    }

    OnCreateFunc fn = (OnCreateFunc)dlsym(handle, "ANativeActivity_onCreate");
    if (fn) {
        __android_log_print(ANDROID_LOG_INFO, TAG, "Loaded, calling onCreate");
        fn(activity, savedState, savedStateSize);
    } else {
        __android_log_print(ANDROID_LOG_ERROR, TAG,
            "dlsym ANativeActivity_onCreate failed: %s", dlerror());
    }
}
