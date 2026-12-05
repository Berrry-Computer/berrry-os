/* camera_android.c -- env.camera on an LCD Android host: the iOS contract
 * (lib/_camera.js native, apps/media/camera@full/_native_camera.js) over
 * CameraOverlay.java, a Camera2 color preview in a window above the native
 * surface. host_android.c installs it only off e-ink (or with
 * debug.vibe.native_camera 1) and keeps weak no-ops of both entry points,
 * so the Mac harness links without it.
 *
 * Like iOS, the camera is a per-frame service: a frame in which no widget
 * touched env.camera stops it (camera_android_frame_end), so leaving or
 * covering the screen releases the sensor; the widget starts it again when
 * it sees "idle".
 *
 * Threads: the env.camera methods run on the JS thread and only post to
 * Java. CameraOverlay calls nativeChanged() from its camera thread on every
 * status change; that asks the JS thread for a repaint, and the widget reads
 * status() when it draws. */
#include <jni.h>
#include <android/log.h>
#include <stdlib.h>
#include <string.h>

#include "quickjs.h"
#include "host_android.h"

#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, "VibeOS", __VA_ARGS__)

static jclass g_cls;
static int g_failed;
static int g_active, g_touched;   /* JS thread: started; touched this frame */

static void JNICALL native_changed(JNIEnv *env, jclass cls) {
    (void)env; (void)cls;
    android_request_repaint();
}

static void clear_exception(JNIEnv *env) {
    if ((*env)->ExceptionCheck(env)) { (*env)->ExceptionDescribe(env); (*env)->ExceptionClear(env); }
}

/* JS thread, once: load CameraOverlay through the activity's class loader
 * (an APK without it keeps the luma path), bind nativeChanged, init. */
static int ensure_class(JNIEnv *env) {
    if (g_cls) return 1;
    if (g_failed) return 0;
    jobject activity = jni_bridge_get_activity();
    if (!activity) return 0;
    g_failed = 1;
    jclass act_cls = (*env)->GetObjectClass(env, activity);
    jmethodID get_loader = (*env)->GetMethodID(env, act_cls, "getClassLoader", "()Ljava/lang/ClassLoader;");
    jobject loader = get_loader ? (*env)->CallObjectMethod(env, activity, get_loader) : NULL;
    (*env)->DeleteLocalRef(env, act_cls);
    clear_exception(env);
    if (!loader) return 0;
    jclass loader_cls = (*env)->FindClass(env, "java/lang/ClassLoader");
    jmethodID load = (*env)->GetMethodID(env, loader_cls, "loadClass", "(Ljava/lang/String;)Ljava/lang/Class;");
    jstring name = (*env)->NewStringUTF(env, "com.vibe.os.CameraOverlay");
    jclass local = (jclass)(*env)->CallObjectMethod(env, loader, load, name);
    (*env)->DeleteLocalRef(env, name);
    (*env)->DeleteLocalRef(env, loader_cls);
    (*env)->DeleteLocalRef(env, loader);
    if (!local || (*env)->ExceptionCheck(env)) {
        (*env)->ExceptionClear(env);
        LOGI("camera: no CameraOverlay in this APK, luma path");
        return 0;
    }
    JNINativeMethod natives[] = {{"nativeChanged", "()V", (void *)native_changed}};
    if ((*env)->RegisterNatives(env, local, natives, 1) != 0) {
        clear_exception(env);
        (*env)->DeleteLocalRef(env, local);
        return 0;
    }
    jmethodID init = (*env)->GetStaticMethodID(env, local, "init", "(Landroid/app/Activity;)V");
    if (init) (*env)->CallStaticVoidMethod(env, local, init, activity);
    if (!init || (*env)->ExceptionCheck(env)) {
        clear_exception(env);
        (*env)->DeleteLocalRef(env, local);
        return 0;
    }
    g_cls = (*env)->NewGlobalRef(env, local);
    (*env)->DeleteLocalRef(env, local);
    g_failed = 0;
    return 1;
}

/* One static call; `sig` picks the return. Returns a local jstring for
 * Ljava/lang/String; returns, NULL otherwise. */
static jobject call(const char *name, const char *sig, int argc, const jvalue *args) {
    if (!strcmp(name, "stop")) g_active = 0;
    else if (strcmp(name, "directory")) {
        g_touched = 1;
        if (!strcmp(name, "start") || !strcmp(name, "setRect")) g_active = 1;
    }
    int attached = 0;
    JNIEnv *env = jni_bridge_get_env(&attached);
    if (!env || !ensure_class(env)) { jni_bridge_release_env(attached); return NULL; }
    jobject out = NULL;
    jmethodID m = (*env)->GetStaticMethodID(env, g_cls, name, sig);
    if (m) {
        const char *ret = strchr(sig, ')') + 1;
        if (*ret == 'V') (*env)->CallStaticVoidMethodA(env, g_cls, m, args);
        else out = (*env)->CallStaticObjectMethodA(env, g_cls, m, args);
    }
    clear_exception(env);
    (void)argc;
    /* A string result is copied out by the caller before release. */
    if (out) {
        const char *s = (*env)->GetStringUTFChars(env, (jstring)out, NULL);
        char *dup = s ? strdup(s) : NULL;
        if (s) (*env)->ReleaseStringUTFChars(env, (jstring)out, s);
        (*env)->DeleteLocalRef(env, out);
        out = (jobject)dup;
    }
    jni_bridge_release_env(attached);
    return out;
}

#define CAM_ARGS JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv
#define CAM_UNUSED (void)ctx; (void)this_val; (void)argc; (void)argv

static int arg_int(JSContext *ctx, int argc, JSValueConst *argv, int i) {
    double d = 0;
    if (i < argc) JS_ToFloat64(ctx, &d, argv[i]);
    return (int)d;
}

static JSValue cam_start(CAM_ARGS) { CAM_UNUSED; call("start", "()V", 0, NULL); return JS_UNDEFINED; }
static JSValue cam_stop(CAM_ARGS) { CAM_UNUSED; call("stop", "()V", 0, NULL); return JS_UNDEFINED; }
static JSValue cam_flip(CAM_ARGS) { CAM_UNUSED; call("flip", "()V", 0, NULL); return JS_UNDEFINED; }

static JSValue cam_status(CAM_ARGS) {
    CAM_UNUSED;
    char *json = (char *)call("status", "()Ljava/lang/String;", 0, NULL);
    if (!json) return JS_NewObject(ctx);
    JSValue v = JS_ParseJSON(ctx, json, strlen(json), "camera.status");
    free(json);
    return v;
}

static JSValue cam_directory(CAM_ARGS) {
    CAM_UNUSED;
    char *dir = (char *)call("directory", "()Ljava/lang/String;", 0, NULL);
    JSValue v = JS_NewString(ctx, dir ? dir : "/sdcard/DCIM/Camera");
    free(dir);
    return v;
}

static JSValue cam_set_rect(CAM_ARGS) {
    (void)this_val;
    jvalue a[4];
    for (int i = 0; i < 4; i++) a[i].i = arg_int(ctx, argc, argv, i);
    call("setRect", "(IIII)V", 4, a);
    return JS_UNDEFINED;
}

static JSValue cam_capture(CAM_ARGS) {
    (void)this_val;
    jvalue a[1];
    a[0].z = argc > 0 && JS_ToBool(ctx, argv[0]) > 0;
    call("capture", "(Z)V", 1, a);
    return JS_UNDEFINED;
}

static JSValue cam_flash(CAM_ARGS) {
    (void)this_val;
    jvalue a[1];
    a[0].z = argc > 0 && JS_ToBool(ctx, argv[0]) > 0;
    call("setFlash", "(Z)V", 1, a);
    return JS_UNDEFINED;
}

static JSValue cam_exposure(CAM_ARGS) {
    (void)this_val;
    double ev = 0;
    if (argc > 0) JS_ToFloat64(ctx, &ev, argv[0]);
    jvalue a[1];
    a[0].f = (float)ev;
    call("setExposure", "(F)V", 1, a);
    return JS_UNDEFINED;
}

static JSValue cam_focus(CAM_ARGS) {
    (void)this_val;
    jvalue a[2];
    a[0].i = arg_int(ctx, argc, argv, 0);
    a[1].i = arg_int(ctx, argc, argv, 1);
    call("focus", "(II)V", 2, a);
    return JS_UNDEFINED;
}

/* JS thread, every context start: env.camera when the APK has the class. */
int camera_android_install(JSContext *ctx, JSValue env) {
    int attached = 0;
    JNIEnv *jenv = jni_bridge_get_env(&attached);
    int ok = jenv && ensure_class(jenv);
    jni_bridge_release_env(attached);
    if (!ok) return 0;
    static const struct { const char *name; JSCFunction *fn; int len; } fns[] = {
        {"start", cam_start, 0}, {"stop", cam_stop, 0}, {"status", cam_status, 0},
        {"setRect", cam_set_rect, 4}, {"capture", cam_capture, 1}, {"flip", cam_flip, 0},
        {"flash", cam_flash, 1}, {"exposure", cam_exposure, 1}, {"focus", cam_focus, 2},
        {"directory", cam_directory, 0},
    };
    JSValue cam = JS_NewObject(ctx);
    for (size_t i = 0; i < sizeof(fns) / sizeof(fns[0]); i++)
        JS_SetPropertyStr(ctx, cam, fns[i].name, JS_NewCFunction(ctx, fns[i].fn, fns[i].name, fns[i].len));
    JS_SetPropertyStr(ctx, env, "camera", cam);
    return 1;
}

/* JS thread: a context reload. */
void camera_android_stop(void) {
    if (g_cls) call("stop", "()V", 0, NULL);
}

/* JS thread, after each JS frame. */
void camera_android_frame_end(void) {
    if (g_active && !g_touched) call("stop", "()V", 0, NULL);
    g_touched = 0;
}
