/*
 * vibe_subprocess.c — JNI helper for WPE subprocess Services
 *
 * Loaded by WPEProcessService in a separate Android process.
 * Calls WebProcessMain/NetworkProcessMain from libWPEWebKit-2.0.so.
 * Matches upstream wpe-android's environment setup as closely as possible.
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

/* Helper: get a string from Java object method returning File, then .getAbsolutePath() */
static char* get_path_from_context(JNIEnv* env, jobject context, const char* method_name) {
    jclass cls = (*env)->GetObjectClass(env, context);
    jmethodID mid = (*env)->GetMethodID(env, cls, method_name, "()Ljava/io/File;");
    if (!mid) return NULL;
    jobject file = (*env)->CallObjectMethod(env, context, mid);
    if (!file) return NULL;
    jclass fileCls = (*env)->GetObjectClass(env, file);
    jmethodID getPath = (*env)->GetMethodID(env, fileCls, "getAbsolutePath", "()Ljava/lang/String;");
    jstring jpath = (*env)->CallObjectMethod(env, file, getPath);
    if (!jpath) return NULL;
    const char* path = (*env)->GetStringUTFChars(env, jpath, NULL);
    char* result = strdup(path);
    (*env)->ReleaseStringUTFChars(env, jpath, path);
    return result;
}

/* Helper: get nativeLibraryDir from ApplicationInfo */
static char* get_native_lib_dir(JNIEnv* env, jobject context) {
    jclass cls = (*env)->GetObjectClass(env, context);
    jmethodID getAppInfo = (*env)->GetMethodID(env, cls, "getApplicationInfo",
        "()Landroid/content/pm/ApplicationInfo;");
    if (!getAppInfo) return NULL;
    jobject appInfo = (*env)->CallObjectMethod(env, context, getAppInfo);
    if (!appInfo) return NULL;
    jclass aiCls = (*env)->GetObjectClass(env, appInfo);
    jfieldID fid = (*env)->GetFieldID(env, aiCls, "nativeLibraryDir", "Ljava/lang/String;");
    jstring jpath = (*env)->GetObjectField(env, appInfo, fid);
    if (!jpath) return NULL;
    const char* path = (*env)->GetStringUTFChars(env, jpath, NULL);
    char* result = strdup(path);
    (*env)->ReleaseStringUTFChars(env, jpath, path);
    return result;
}

/* Helper: get application context from Service */
static jobject get_app_context(JNIEnv* env, jobject service) {
    jclass cls = (*env)->GetObjectClass(env, service);
    jmethodID mid = (*env)->GetMethodID(env, cls, "getApplicationContext",
        "()Landroid/content/Context;");
    if (!mid) return NULL;
    return (*env)->CallObjectMethod(env, service, mid);
}

/* Set all environment variables to match WPE reference implementation */
static void setup_environment(JNIEnv* env, jobject context, const char* libDir) {
    char* filesDir = get_path_from_context(env, context, "getFilesDir");
    char* cacheDir = get_path_from_context(env, context, "getCacheDir");
    char* nativeLibDir = get_native_lib_dir(env, context);
    const char* ld = libDir ? libDir : (nativeLibDir ? nativeLibDir : "");

    LOGI("filesDir=%s cacheDir=%s nativeLibDir=%s", filesDir, cacheDir, nativeLibDir);

    /* Library paths */
    setenv("LD_LIBRARY_PATH", ld, 1);
    setenv("LIBRARY_PATH", ld, 1);

    /* Preload our EGL tracer into WPE subprocesses. */
    if (ld && ld[0]) {
        char preload_path[768];
        snprintf(preload_path, sizeof(preload_path), "%s/libvibe_egltrace.so", ld);
        setenv("LD_PRELOAD", preload_path, 1);
    }

    /* GIO modules — must point to native lib dir where libgioopenssl.so lives */
    setenv("GIO_EXTRA_MODULES", ld, 1);

    /* Font configuration */
    if (filesDir) {
        char buf[512];
        snprintf(buf, sizeof(buf), "%s/fontconfig", filesDir);
        setenv("FONTCONFIG_PATH", buf, 1);
    }

    /* GStreamer plugin paths */
    if (filesDir) {
        char buf[512];
        snprintf(buf, sizeof(buf), "%s/gstreamer-1.0", filesDir);
        setenv("GST_PLUGIN_PATH", buf, 1);
        setenv("GST_PLUGIN_SYSTEM_PATH", buf, 1);
    }

    /* Temp / cache directories */
    if (cacheDir) {
        setenv("TMP", cacheDir, 1);
        setenv("TEMP", cacheDir, 1);
        setenv("TMPDIR", cacheDir, 1);
        setenv("WPE_SHELL_MEDIA_DISK_CACHE_PATH", cacheDir, 1);
        setenv("XDG_CACHE_HOME", cacheDir, 1);
        setenv("XDG_RUNTIME_DIR", cacheDir, 1);

        char buf[512];
        snprintf(buf, sizeof(buf), "%s/registry.bin", cacheDir);
        setenv("GST_REGISTRY", buf, 1);
    }

    /* GStreamer registry settings */
    setenv("GST_REGISTRY_UPDATE", "no", 1);
    setenv("GST_REGISTRY_REUSE_PLUGIN_SCANNER", "no", 1);

    /* Home and XDG directories */
    if (filesDir) {
        setenv("HOME", filesDir, 1);
        setenv("XDG_DATA_DIRS", filesDir, 1);
        setenv("XDG_CONFIG_DIRS", filesDir, 1);
        setenv("XDG_CONFIG_HOME", filesDir, 1);
        setenv("XDG_DATA_HOME", filesDir, 1);

        char buf[512];
        snprintf(buf, sizeof(buf), "%s/injected-bundles", filesDir);
        setenv("WEBKIT_INJECTED_BUNDLE_PATH", buf, 1);
        setenv("WEBKIT_INSPECTOR_RESOURCES_PATH", buf, 1);
    }

    /* Disable GStreamer GL debug context - Mali GPU rejects debug EGL attributes */
    setenv("GST_DEBUG", "gldebug:0", 1);

    free(filesDir);
    free(cacheDir);
    free(nativeLibDir);
}

/* Try to call GStreamer.init(context) if the class is available */
static void init_gstreamer(JNIEnv* env, jobject context) {
    jclass gstClass = (*env)->FindClass(env, "org/freedesktop/gstreamer/GStreamer");
    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionClear(env);
        LOGI("GStreamer Java class not found, skipping GStreamer.init()");
        return;
    }
    if (!gstClass) {
        LOGI("GStreamer Java class not available");
        return;
    }

    jmethodID initMethod = (*env)->GetStaticMethodID(env, gstClass, "init",
        "(Landroid/content/Context;)V");
    if (!initMethod || (*env)->ExceptionCheck(env)) {
        (*env)->ExceptionClear(env);
        LOGI("GStreamer.init() method not found");
        return;
    }

    (*env)->CallStaticVoidMethod(env, gstClass, initMethod, context);
    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionClear(env);
        LOGE("GStreamer.init() threw exception");
    } else {
        LOGI("GStreamer.init() succeeded");
    }
}

static void preload_egl_tracer(const char* libDir) {
    if (!libDir || !libDir[0]) {
        LOGI("No libDir available for EGL tracer preload");
        return;
    }

    char trace_path[768];
    snprintf(trace_path, sizeof(trace_path), "%s/libvibe_egltrace.so", libDir);

    void* trace_handle = dlopen(trace_path, RTLD_NOW | RTLD_GLOBAL);
    if (!trace_handle) {
        LOGE("dlopen(%s) failed: %s", trace_path, dlerror());
        return;
    }

    LOGI("EGL tracer loaded from %s", trace_path);
}

JNIEXPORT void JNICALL
Java_com_vibe_os_WPEProcessService_nativeMain(JNIEnv* env, jclass clazz,
                                               jlong pid, jint type, jint fd,
                                               jstring jlibDir) {
    const char* type_name = (type == 0) ? "WebProcess" : "NetworkProcess";

    /* Get libDir string */
    const char* libDir = NULL;
    if (jlibDir) {
        libDir = (*env)->GetStringUTFChars(env, jlibDir, NULL);
    }

    /* Get application context for path resolution */
    /* WPEProcessService is a Service, get its context via the class loader */
    jobject context = NULL;
    {
        /* Get the application context via ActivityThread.currentApplication() */
        jclass atClass = (*env)->FindClass(env, "android/app/ActivityThread");
        if (atClass && !(*env)->ExceptionCheck(env)) {
            jmethodID currentApp = (*env)->GetStaticMethodID(env, atClass,
                "currentApplication", "()Landroid/app/Application;");
            if (currentApp && !(*env)->ExceptionCheck(env)) {
                context = (*env)->CallStaticObjectMethod(env, atClass, currentApp);
                if ((*env)->ExceptionCheck(env)) {
                    (*env)->ExceptionClear(env);
                    context = NULL;
                }
            }
        }
        if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
    }

    /* Set up all environment variables (matching WPE reference) */
    if (context) {
        setup_environment(env, context, libDir);
        LOGI("Environment configured (WPE reference match)");
    } else {
        /* Fallback: minimal env setup */
        LOGI("No context available, using minimal env setup");
        if (libDir) {
            setenv("LD_LIBRARY_PATH", libDir, 1);
            setenv("GIO_EXTRA_MODULES", libDir, 1);
            {
                char preload_path[768];
                snprintf(preload_path, sizeof(preload_path), "%s/libvibe_egltrace.so", libDir);
                setenv("LD_PRELOAD", preload_path, 1);
            }
        }
        setenv("GST_DEBUG", "gldebug:0", 1);
    }

    if (jlibDir && libDir) {
        (*env)->ReleaseStringUTFChars(env, jlibDir, libDir);
    }

    /* Initialize GStreamer JNI (if available) */
    if (context) {
        init_gstreamer(env, context);
    }

    LOGI("LD_PRELOAD=%s", getenv("LD_PRELOAD") ?: "(null)");
    preload_egl_tracer(libDir);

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
