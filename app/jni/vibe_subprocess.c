/*
 * vibe_subprocess.c — JNI helper for WPE subprocess Services
 *
 * Loaded by WPEProcessService in a separate Android process.
 * Calls WebProcessMain/NetworkProcessMain from libWPEWebKit-2.0.so.
 * Same approach as upstream wpe-android's EntryPoint.cpp.
 */

#include <jni.h>
#include <android/log.h>
#include <dlfcn.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <inttypes.h>

#define TAG "VibeSubprocess"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

JNIEXPORT void JNICALL
Java_com_vibe_os_WPEProcessService_nativeMain(JNIEnv* env, jclass clazz,
                                               jlong pid, jint type, jint fd,
                                               jstring jlibDir) {
    const char* type_name = (type == 0) ? "WebProcess" : "NetworkProcess";

    /* Set environment variables */
    if (jlibDir) {
        const char* libDir = (*env)->GetStringUTFChars(env, jlibDir, NULL);
        if (libDir) {
            setenv("LD_LIBRARY_PATH", libDir, 1);
            setenv("GIO_EXTRA_MODULES", libDir, 1);
            LOGI("Set LD_LIBRARY_PATH=%s", libDir);
            (*env)->ReleaseStringUTFChars(env, jlibDir, libDir);
        }
    }

    /* Disable GStreamer GL debug context - Mali GPU rejects debug EGL attributes */
    setenv("GST_DEBUG", "gldebug:0", 1);

    /* Ensure libWPEWebKit-2.0.so is loaded (it provides the entry points) */
    void* webkit_handle = dlopen("libWPEWebKit-2.0.so", RTLD_NOW | RTLD_GLOBAL);
    if (!webkit_handle) {
        LOGE("dlopen(libWPEWebKit-2.0.so) failed: %s", dlerror());
        return;
    }
    LOGI("libWPEWebKit-2.0.so loaded in Service process");

    /* Also load the backend */
    void* backend_handle = dlopen("libWPEBackend-default.so", RTLD_NOW | RTLD_GLOBAL);
    if (backend_handle) {
        LOGI("libWPEBackend-default.so loaded");
    }

    /* Find entry point (same mangled symbols as upstream) */
    const char* entry_sym = (type == 0)
        ? "_ZN6WebKit14WebProcessMainEiPPc"
        : "_ZN6WebKit18NetworkProcessMainEiPPc";

    typedef int (*ProcessMain)(int, char**);
    ProcessMain entry = (ProcessMain)dlsym(RTLD_DEFAULT, entry_sym);
    if (!entry) {
        entry = (ProcessMain)dlsym(webkit_handle, entry_sym);
    }
    if (!entry) {
        LOGE("Cannot find %s: %s", entry_sym, dlerror());
        dlclose(webkit_handle);
        return;
    }

    LOGI("Found %s at %p", entry_sym, entry);

    /* Build argv: processName, processId, socketFd */
    char pid_str[32], fd_str[32];
    snprintf(pid_str, sizeof(pid_str), "%" PRIu64, (uint64_t)pid);
    snprintf(fd_str, sizeof(fd_str), "%d", fd);

    char* argv[4];
    argv[0] = (char*)type_name;
    argv[1] = pid_str;
    argv[2] = fd_str;
    argv[3] = NULL;

    LOGI("Calling %s(3, {%s, %s, %s})", entry_sym, argv[0], argv[1], argv[2]);

    /* This blocks until the subprocess exits */
    int ret = entry(3, argv);

    LOGI("%s returned %d", type_name, ret);
    dlclose(webkit_handle);
}
