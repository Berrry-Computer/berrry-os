#include "haptics.h"
#include <jni.h>
#include <android/log.h>
#include <stdlib.h>

#define TAG "VibeHaptics"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

static JavaVM* g_vm = NULL;
static jobject g_vibrator = NULL;

void haptics_init(struct android_app* app) {
    if (!app || !app->activity) return;

    g_vm = app->activity->vm;
    JNIEnv* env;
    int attached = 0;

    if ((*g_vm)->GetEnv(g_vm, (void**)&env, JNI_VERSION_1_6) != JNI_OK) {
        (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);
        attached = 1;
    }

    /* context.getSystemService("vibrator") */
    jobject context = app->activity->clazz;
    jclass ctx_class = (*env)->GetObjectClass(env, context);
    jmethodID getSystemService = (*env)->GetMethodID(env, ctx_class, "getSystemService",
        "(Ljava/lang/String;)Ljava/lang/Object;");

    jstring svc_name = (*env)->NewStringUTF(env, "vibrator");
    jobject vibrator = (*env)->CallObjectMethod(env, context, getSystemService, svc_name);
    (*env)->DeleteLocalRef(env, svc_name);

    if (vibrator) {
        g_vibrator = (*env)->NewGlobalRef(env, vibrator);
        (*env)->DeleteLocalRef(env, vibrator);
        LOGI("Vibrator service acquired");
    } else {
        LOGE("Failed to get Vibrator service");
    }

    (*env)->DeleteLocalRef(env, ctx_class);

    if (attached) {
        (*g_vm)->DetachCurrentThread(g_vm);
    }
}

void haptics_vibrate(int ms) {
    if (!g_vm || !g_vibrator || ms <= 0) return;

    JNIEnv* env;
    int attached = 0;

    if ((*g_vm)->GetEnv(g_vm, (void**)&env, JNI_VERSION_1_6) != JNI_OK) {
        (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);
        attached = 1;
    }

    /* Use VibrationEffect.createOneShot(ms, DEFAULT_AMPLITUDE) on API 26+ */
    jclass ve_class = (*env)->FindClass(env, "android/os/VibrationEffect");
    if (ve_class) {
        jmethodID createOneShot = (*env)->GetStaticMethodID(env, ve_class, "createOneShot",
            "(JI)Landroid/os/VibrationEffect;");
        /* DEFAULT_AMPLITUDE = -1 */
        jobject effect = (*env)->CallStaticObjectMethod(env, ve_class, createOneShot, (jlong)ms, -1);

        jclass vib_class = (*env)->GetObjectClass(env, g_vibrator);
        jmethodID vibrate = (*env)->GetMethodID(env, vib_class, "vibrate",
            "(Landroid/os/VibrationEffect;)V");
        (*env)->CallVoidMethod(env, g_vibrator, vibrate, effect);

        (*env)->DeleteLocalRef(env, effect);
        (*env)->DeleteLocalRef(env, vib_class);
        (*env)->DeleteLocalRef(env, ve_class);
    }

    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionDescribe(env);
        (*env)->ExceptionClear(env);
    }

    if (attached) {
        (*g_vm)->DetachCurrentThread(g_vm);
    }
}

void haptics_pattern(const int* pattern, int count) {
    if (!g_vm || !g_vibrator || !pattern || count <= 0) return;

    JNIEnv* env;
    int attached = 0;

    if ((*g_vm)->GetEnv(g_vm, (void**)&env, JNI_VERSION_1_6) != JNI_OK) {
        (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);
        attached = 1;
    }

    /* Build long[] timings array */
    jlongArray timings = (*env)->NewLongArray(env, count);
    jlong* buf = (*env)->GetLongArrayElements(env, timings, NULL);
    for (int i = 0; i < count; i++) {
        buf[i] = (jlong)pattern[i];
    }
    (*env)->ReleaseLongArrayElements(env, timings, buf, 0);

    /* VibrationEffect.createWaveform(timings, -1) — no repeat */
    jclass ve_class = (*env)->FindClass(env, "android/os/VibrationEffect");
    if (ve_class) {
        jmethodID createWaveform = (*env)->GetStaticMethodID(env, ve_class, "createWaveform",
            "([JI)Landroid/os/VibrationEffect;");
        jobject effect = (*env)->CallStaticObjectMethod(env, ve_class, createWaveform, timings, -1);

        jclass vib_class = (*env)->GetObjectClass(env, g_vibrator);
        jmethodID vibrate = (*env)->GetMethodID(env, vib_class, "vibrate",
            "(Landroid/os/VibrationEffect;)V");
        (*env)->CallVoidMethod(env, g_vibrator, vibrate, effect);

        (*env)->DeleteLocalRef(env, effect);
        (*env)->DeleteLocalRef(env, vib_class);
        (*env)->DeleteLocalRef(env, ve_class);
    }

    (*env)->DeleteLocalRef(env, timings);

    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionDescribe(env);
        (*env)->ExceptionClear(env);
    }

    if (attached) {
        (*g_vm)->DetachCurrentThread(g_vm);
    }
}

void haptics_destroy(void) {
    if (!g_vm || !g_vibrator) return;

    JNIEnv* env;
    int attached = 0;

    if ((*g_vm)->GetEnv(g_vm, (void**)&env, JNI_VERSION_1_6) != JNI_OK) {
        (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);
        attached = 1;
    }

    (*env)->DeleteGlobalRef(env, g_vibrator);
    g_vibrator = NULL;

    if (attached) {
        (*g_vm)->DetachCurrentThread(g_vm);
    }
}
