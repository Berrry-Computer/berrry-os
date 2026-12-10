/*
 * glue_guard.h -- one engine per process, whatever Android does.
 *
 * The host keeps the engine in process-wide globals (host_android.c), so a
 * second VibeNativeActivity in the same process must never reach startup():
 * it would overwrite them under the running JS thread (two JS threads, a
 * black screen, or a SIGSEGV). HomeActivity keeps the Home button from making
 * one; this is the backstop for any other way in.
 *
 * Used by both android_main loops (loader.c and host_android.c's direct
 * build); each .so gets its own copy of the static state, and only the one
 * that owns the loop uses it. A .so swap does not go through here: the loader
 * keeps its slot across it.
 *
 * glue_guard_enter: 1 = this activity owns the engine; go on. 0 = it was a
 * duplicate and its destroy has arrived: return from android_main. A
 * duplicate is handed to VibeNativeActivity.yieldToLiveInstance, which makes
 * it a dormant trampoline to the live instance (it does not finish: a
 * finished activity that was the home task's only one makes the system start
 * Home again at once, a loop seen on MP01). Until its destroy it keeps
 * serving the glue looper with no handlers: the UI thread, shared with the
 * live activity, blocks on every lifecycle step until the glue thread answers.
 *
 * An older instance that is already on its way out (finishing, or being
 * recreated) is waited for instead: its android_main exits, then this one
 * takes over as a normal cold start.
 */
#ifndef GLUE_GUARD_H
#define GLUE_GUARD_H

#include <android_native_app_glue.h>
#include <android/log.h>
#include <jni.h>
#include <pthread.h>

static pthread_mutex_t gg_mutex = PTHREAD_MUTEX_INITIALIZER;
static struct android_app *gg_live;

static inline JNIEnv *gg_env(JavaVM *vm, int *attached) {
    JNIEnv *env = NULL;
    *attached = 0;
    if (!vm) return NULL;
    if ((*vm)->GetEnv(vm, (void **)&env, JNI_VERSION_1_6) == JNI_OK) return env;
    if ((*vm)->AttachCurrentThread(vm, &env, NULL) != JNI_OK) return NULL;
    *attached = 1;
    return env;
}

/* Is `old` going away by itself? Called with gg_mutex held, so its activity
 * (and the clazz global ref) outlives the call: its onDestroy cannot return
 * before its android_main has called glue_guard_leave. */
static inline int gg_leaving(struct android_app *old, struct android_app *app) {
    int attached, r = 0;
    JavaVM *vm = app->activity->vm;
    JNIEnv *env = gg_env(vm, &attached);
    if (!env) return 0;
    jobject o = old->activity->clazz;
    jclass c = (*env)->GetObjectClass(env, o);
    jmethodID fin = c ? (*env)->GetMethodID(env, c, "isFinishing", "()Z") : NULL;
    jmethodID chg = c ? (*env)->GetMethodID(env, c, "isChangingConfigurations", "()Z") : NULL;
    if (fin && (*env)->CallBooleanMethod(env, o, fin)) r = 1;
    if (!r && chg && (*env)->CallBooleanMethod(env, o, chg)) r = 1;
    if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
    if (c) (*env)->DeleteLocalRef(env, c);
    if (attached) (*vm)->DetachCurrentThread(vm);
    return r;
}

/* VibeNativeActivity.yieldToLiveInstance on this duplicate; a bare finish
 * only if that method is missing (another APK's Java). */
static inline void gg_yield(struct android_app *app) {
    int attached, done = 0;
    JavaVM *vm = app->activity->vm;
    JNIEnv *env = gg_env(vm, &attached);
    if (env) {
        jobject o = app->activity->clazz;
        jclass c = (*env)->GetObjectClass(env, o);
        jmethodID m = c ? (*env)->GetMethodID(env, c, "yieldToLiveInstance", "()V") : NULL;
        if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
        if (m) {
            (*env)->CallVoidMethod(env, o, m);
            done = !(*env)->ExceptionCheck(env);
            if (!done) (*env)->ExceptionClear(env);
        }
        if (c) (*env)->DeleteLocalRef(env, c);
        if (attached) (*vm)->DetachCurrentThread(vm);
    }
    if (!done) ANativeActivity_finish(app->activity);
}

static inline int glue_guard_enter(struct android_app *app, const char *tag) {
    int yielded = 0, waiting = 0;
    for (;;) {
        pthread_mutex_lock(&gg_mutex);
        if (!gg_live && !yielded) {
            gg_live = app;
            pthread_mutex_unlock(&gg_mutex);
            if (waiting) __android_log_print(ANDROID_LOG_INFO, tag, "glue guard: previous activity gone, starting");
            return 1;
        }
        if (gg_live && !yielded) {
            if (gg_leaving(gg_live, app)) {
                if (!waiting)
                    __android_log_print(ANDROID_LOG_INFO, tag,
                        "glue guard: previous activity %p is leaving; waiting for it", (void *)gg_live);
                waiting = 1;
            } else {
                __android_log_print(ANDROID_LOG_ERROR, tag,
                    "glue guard: SECOND activity %p in this process while %p is live; "
                    "it forwards to the live one and gets no engine", (void *)app, (void *)gg_live);
                gg_yield(app);
                yielded = 1;
            }
        }
        pthread_mutex_unlock(&gg_mutex);
        app->onAppCmd = NULL;
        app->onInputEvent = NULL;
        int events;
        struct android_poll_source *source;
        if (ALooper_pollOnce(yielded ? -1 : 100, NULL, &events, (void **)&source) >= 0 && source)
            source->process(app, source);
        if (app->destroyRequested) {
            if (yielded) __android_log_print(ANDROID_LOG_INFO, tag, "glue guard: duplicate activity destroyed");
            return 0;
        }
    }
}

static inline void glue_guard_leave(struct android_app *app) {
    pthread_mutex_lock(&gg_mutex);
    if (gg_live == app) gg_live = NULL;
    pthread_mutex_unlock(&gg_mutex);
}

#endif
