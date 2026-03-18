#include "radio.h"
#include <jni.h>
#include <android/log.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define TAG "VibeRadio"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

static JavaVM* g_vm = NULL;
static jobject g_player = NULL;      /* global ref to MediaPlayer */
static int g_playing = 0;
static float g_volume = 1.0f;
static pthread_mutex_t g_mutex = PTHREAD_MUTEX_INITIALIZER;
static int g_inflight = 0;  /* number of play_thread's still running */

void radio_init(struct android_app* app) {
    if (!app || !app->activity) return;
    g_vm = app->activity->vm;
    LOGI("Radio initialized");
}

/* Worker thread: create MediaPlayer, setDataSource(url), prepare, start */
static void play_thread_done(void) {
    pthread_mutex_lock(&g_mutex);
    g_inflight--;
    pthread_mutex_unlock(&g_mutex);
}

static void* play_thread(void* arg) {
    char* url = (char*)arg;

    if (!g_vm) {
        LOGE("JVM not available");
        free(url);
        play_thread_done();
        return NULL;
    }

    JNIEnv* env;
    (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);

    /* Stop existing player if any */
    pthread_mutex_lock(&g_mutex);
    if (g_player) {
        jclass cls = (*env)->GetObjectClass(env, g_player);
        jmethodID stop = (*env)->GetMethodID(env, cls, "stop", "()V");
        jmethodID release = (*env)->GetMethodID(env, cls, "release", "()V");
        (*env)->CallVoidMethod(env, g_player, stop);
        if ((*env)->ExceptionCheck(env)) { (*env)->ExceptionClear(env); }
        (*env)->CallVoidMethod(env, g_player, release);
        if ((*env)->ExceptionCheck(env)) { (*env)->ExceptionClear(env); }
        (*env)->DeleteLocalRef(env, cls);
        (*env)->DeleteGlobalRef(env, g_player);
        g_player = NULL;
        g_playing = 0;
    }
    pthread_mutex_unlock(&g_mutex);

    /* MediaPlayer mp = new MediaPlayer() */
    jclass mp_class = (*env)->FindClass(env, "android/media/MediaPlayer");
    jmethodID mp_ctor = (*env)->GetMethodID(env, mp_class, "<init>", "()V");
    jobject mp = (*env)->NewObject(env, mp_class, mp_ctor);

    if ((*env)->ExceptionCheck(env) || !mp) {
        (*env)->ExceptionDescribe(env);
        (*env)->ExceptionClear(env);
        LOGE("Failed to create MediaPlayer");
        (*env)->DeleteLocalRef(env, mp_class);
        (*g_vm)->DetachCurrentThread(g_vm);
        free(url);
        play_thread_done();
        return NULL;
    }

    /* mp.setDataSource(url) */
    jmethodID setDS = (*env)->GetMethodID(env, mp_class, "setDataSource",
        "(Ljava/lang/String;)V");
    jstring jurl = (*env)->NewStringUTF(env, url);
    (*env)->CallVoidMethod(env, mp, setDS, jurl);
    (*env)->DeleteLocalRef(env, jurl);

    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionDescribe(env);
        (*env)->ExceptionClear(env);
        LOGE("setDataSource failed for: %s", url);
        jmethodID release = (*env)->GetMethodID(env, mp_class, "release", "()V");
        (*env)->CallVoidMethod(env, mp, release);
        (*env)->DeleteLocalRef(env, mp);
        (*env)->DeleteLocalRef(env, mp_class);
        (*g_vm)->DetachCurrentThread(g_vm);
        free(url);
        play_thread_done();
        return NULL;
    }

    /* Set audio stream type to STREAM_MUSIC (3) */
    jmethodID setAST = (*env)->GetMethodID(env, mp_class, "setAudioStreamType", "(I)V");
    (*env)->CallVoidMethod(env, mp, setAST, 3);
    if ((*env)->ExceptionCheck(env)) { (*env)->ExceptionClear(env); }

    /* mp.prepare() — blocking, that's why we're on a thread */
    jmethodID prepare = (*env)->GetMethodID(env, mp_class, "prepare", "()V");
    LOGI("Preparing stream: %s", url);
    (*env)->CallVoidMethod(env, mp, prepare);

    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionDescribe(env);
        (*env)->ExceptionClear(env);
        LOGE("prepare() failed for: %s", url);
        jmethodID release = (*env)->GetMethodID(env, mp_class, "release", "()V");
        (*env)->CallVoidMethod(env, mp, release);
        (*env)->DeleteLocalRef(env, mp);
        (*env)->DeleteLocalRef(env, mp_class);
        (*g_vm)->DetachCurrentThread(g_vm);
        free(url);
        play_thread_done();
        return NULL;
    }

    /* mp.start() */
    jmethodID start = (*env)->GetMethodID(env, mp_class, "start", "()V");
    (*env)->CallVoidMethod(env, mp, start);

    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionDescribe(env);
        (*env)->ExceptionClear(env);
        LOGE("start() failed");
    } else {
        /* Apply current volume */
        jmethodID setVol = (*env)->GetMethodID(env, mp_class, "setVolume", "(FF)V");
        (*env)->CallVoidMethod(env, mp, setVol, (jfloat)g_volume, (jfloat)g_volume);
        if ((*env)->ExceptionCheck(env)) { (*env)->ExceptionClear(env); }

        LOGI("Playing: %s", url);
        pthread_mutex_lock(&g_mutex);
        g_player = (*env)->NewGlobalRef(env, mp);
        g_playing = 1;
        pthread_mutex_unlock(&g_mutex);
    }

    (*env)->DeleteLocalRef(env, mp);
    (*env)->DeleteLocalRef(env, mp_class);
    (*g_vm)->DetachCurrentThread(g_vm);
    free(url);
    play_thread_done();
    return NULL;
}

void radio_play(const char* url) {
    if (!url || !g_vm) return;
    char* url_copy = strdup(url);

    pthread_mutex_lock(&g_mutex);
    g_inflight++;
    pthread_mutex_unlock(&g_mutex);

    pthread_t thread;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    pthread_create(&thread, &attr, play_thread, url_copy);
    pthread_attr_destroy(&attr);
}

void radio_stop(void) {
    if (!g_vm || !g_player) {
        g_playing = 0;
        return;
    }

    JNIEnv* env;
    (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);

    pthread_mutex_lock(&g_mutex);
    if (g_player) {
        jclass cls = (*env)->GetObjectClass(env, g_player);
        jmethodID stop = (*env)->GetMethodID(env, cls, "stop", "()V");
        jmethodID release = (*env)->GetMethodID(env, cls, "release", "()V");
        (*env)->CallVoidMethod(env, g_player, stop);
        if ((*env)->ExceptionCheck(env)) { (*env)->ExceptionClear(env); }
        (*env)->CallVoidMethod(env, g_player, release);
        if ((*env)->ExceptionCheck(env)) { (*env)->ExceptionClear(env); }
        (*env)->DeleteLocalRef(env, cls);
        (*env)->DeleteGlobalRef(env, g_player);
        g_player = NULL;
        g_playing = 0;
        LOGI("Stopped");
    }
    pthread_mutex_unlock(&g_mutex);

    (*g_vm)->DetachCurrentThread(g_vm);
}

int radio_is_playing(void) {
    return g_playing;
}

void radio_set_volume(float vol) {
    if (vol < 0.0f) vol = 0.0f;
    if (vol > 1.0f) vol = 1.0f;
    g_volume = vol;

    pthread_mutex_lock(&g_mutex);
    if (g_player && g_vm) {
        JNIEnv* env;
        (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);
        jclass cls = (*env)->GetObjectClass(env, g_player);
        jmethodID setVol = (*env)->GetMethodID(env, cls, "setVolume", "(FF)V");
        (*env)->CallVoidMethod(env, g_player, setVol, (jfloat)vol, (jfloat)vol);
        if ((*env)->ExceptionCheck(env)) { (*env)->ExceptionClear(env); }
        (*env)->DeleteLocalRef(env, cls);
        (*g_vm)->DetachCurrentThread(g_vm);
    }
    pthread_mutex_unlock(&g_mutex);
}

float radio_get_volume(void) {
    return g_volume;
}

void radio_destroy(void) {
    radio_stop();

    /* Wait for in-flight play_thread to finish (up to 5s) */
    for (int i = 0; i < 50; i++) {
        pthread_mutex_lock(&g_mutex);
        int n = g_inflight;
        pthread_mutex_unlock(&g_mutex);
        if (n <= 0) break;
        LOGI("Waiting for %d in-flight radio thread(s)...", n);
        usleep(100000); /* 100ms */
    }
}
