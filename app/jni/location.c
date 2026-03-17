#include "location.h"
#include <jni.h>
#include <android/log.h>
#include <stdlib.h>
#include <string.h>
#include <pthread.h>
#include <time.h>

#define TAG "VibeLocation"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

static JavaVM* g_vm = NULL;
static jobject g_activity = NULL;
static jobject g_location_manager = NULL;

/* Last known location (written from JNI callback or getLastKnownLocation) */
static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static LocationData g_location = {0};

void location_init(struct android_app* app) {
    if (!app || !app->activity) return;

    g_vm = app->activity->vm;
    JNIEnv* env;
    int attached = 0;

    if ((*g_vm)->GetEnv(g_vm, (void**)&env, JNI_VERSION_1_6) != JNI_OK) {
        (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);
        attached = 1;
    }

    jobject context = app->activity->clazz;
    g_activity = (*env)->NewGlobalRef(env, context);

    /* context.getSystemService("location") */
    jclass ctx_class = (*env)->GetObjectClass(env, context);
    jmethodID getSystemService = (*env)->GetMethodID(env, ctx_class, "getSystemService",
        "(Ljava/lang/String;)Ljava/lang/Object;");

    jstring svc_name = (*env)->NewStringUTF(env, "location");
    jobject lm = (*env)->CallObjectMethod(env, context, getSystemService, svc_name);
    (*env)->DeleteLocalRef(env, svc_name);

    if (lm) {
        g_location_manager = (*env)->NewGlobalRef(env, lm);
        (*env)->DeleteLocalRef(env, lm);
        LOGI("LocationManager acquired");
    } else {
        LOGE("Failed to get LocationManager");
    }

    (*env)->DeleteLocalRef(env, ctx_class);

    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionDescribe(env);
        (*env)->ExceptionClear(env);
    }

    if (attached) {
        (*g_vm)->DetachCurrentThread(g_vm);
    }

}

/* Extract lat/lon/accuracy from a Location object */
static void read_location_obj(JNIEnv* env, jobject loc) {
    if (!loc) return;

    jclass loc_class = (*env)->GetObjectClass(env, loc);
    jmethodID getLat = (*env)->GetMethodID(env, loc_class, "getLatitude", "()D");
    jmethodID getLon = (*env)->GetMethodID(env, loc_class, "getLongitude", "()D");
    jmethodID getAcc = (*env)->GetMethodID(env, loc_class, "getAccuracy", "()F");
    jmethodID getTime = (*env)->GetMethodID(env, loc_class, "getTime", "()J");

    double lat = (*env)->CallDoubleMethod(env, loc, getLat);
    double lon = (*env)->CallDoubleMethod(env, loc, getLon);
    float acc = (*env)->CallFloatMethod(env, loc, getAcc);
    long long ts = (long long)(*env)->CallLongMethod(env, loc, getTime);

    (*env)->DeleteLocalRef(env, loc_class);

    pthread_mutex_lock(&g_lock);
    g_location.lat = lat;
    g_location.lon = lon;
    g_location.accuracy = acc;
    g_location.timestamp = ts;
    g_location.valid = 1;
    pthread_mutex_unlock(&g_lock);

    LOGI("Location: %.6f, %.6f (acc=%.0fm)", lat, lon, acc);
}

static int g_perm_requested = 0;

void location_request(void) {
    if (!g_vm || !g_location_manager || !g_activity) return;

    JNIEnv* env;
    int attached = 0;

    if ((*g_vm)->GetEnv(g_vm, (void**)&env, JNI_VERSION_1_6) != JNI_OK) {
        (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);
        attached = 1;
    }

    /* Check permission; request on first denial */
    jclass ctx_class = (*env)->GetObjectClass(env, g_activity);
    jmethodID checkPerm = (*env)->GetMethodID(env, ctx_class, "checkSelfPermission",
        "(Ljava/lang/String;)I");
    jstring perm_name = (*env)->NewStringUTF(env, "android.permission.ACCESS_FINE_LOCATION");
    jint perm_result = (*env)->CallIntMethod(env, g_activity, checkPerm, perm_name);
    (*env)->DeleteLocalRef(env, perm_name);

    if (perm_result != 0) {
        if (!g_perm_requested) {
            g_perm_requested = 1;
            LOGI("Requesting location permission...");
            jmethodID reqPerms = (*env)->GetMethodID(env, ctx_class, "requestPermissions",
                "([Ljava/lang/String;I)V");
            jclass str_class = (*env)->FindClass(env, "java/lang/String");
            jobjectArray perms = (*env)->NewObjectArray(env, 2, str_class, NULL);
            (*env)->SetObjectArrayElement(env, perms, 0,
                (*env)->NewStringUTF(env, "android.permission.ACCESS_FINE_LOCATION"));
            (*env)->SetObjectArrayElement(env, perms, 1,
                (*env)->NewStringUTF(env, "android.permission.ACCESS_COARSE_LOCATION"));
            (*env)->CallVoidMethod(env, g_activity, reqPerms, perms, 1);
            if ((*env)->ExceptionCheck(env)) {
                (*env)->ExceptionDescribe(env);
                (*env)->ExceptionClear(env);
            }
            (*env)->DeleteLocalRef(env, perms);
            (*env)->DeleteLocalRef(env, str_class);
        }
        (*env)->DeleteLocalRef(env, ctx_class);
        if (attached) (*g_vm)->DetachCurrentThread(g_vm);
        return;  /* can't query location without permission */
    }
    (*env)->DeleteLocalRef(env, ctx_class);

    jclass lm_class = (*env)->GetObjectClass(env, g_location_manager);

    /* Try GPS first, then network */
    const char* providers[] = { "gps", "network", NULL };
    for (int i = 0; providers[i]; i++) {
        jstring prov = (*env)->NewStringUTF(env, providers[i]);

        /* getLastKnownLocation(provider) */
        jmethodID getLastLoc = (*env)->GetMethodID(env, lm_class, "getLastKnownLocation",
            "(Ljava/lang/String;)Landroid/location/Location;");
        jobject loc = (*env)->CallObjectMethod(env, g_location_manager, getLastLoc, prov);

        if ((*env)->ExceptionCheck(env)) {
            /* SecurityException if permission not granted */
            (*env)->ExceptionDescribe(env);
            (*env)->ExceptionClear(env);
            (*env)->DeleteLocalRef(env, prov);
            continue;
        }

        if (loc) {
            read_location_obj(env, loc);
            (*env)->DeleteLocalRef(env, loc);
            (*env)->DeleteLocalRef(env, prov);
            break;  /* got a location, done */
        }
        (*env)->DeleteLocalRef(env, prov);
    }

    (*env)->DeleteLocalRef(env, lm_class);

    if (attached) {
        (*g_vm)->DetachCurrentThread(g_vm);
    }
}

LocationData location_get(void) {
    LocationData loc;
    pthread_mutex_lock(&g_lock);
    loc = g_location;
    pthread_mutex_unlock(&g_lock);
    return loc;
}

void location_destroy(void) {
    if (!g_vm) return;

    JNIEnv* env;
    int attached = 0;

    if ((*g_vm)->GetEnv(g_vm, (void**)&env, JNI_VERSION_1_6) != JNI_OK) {
        (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);
        attached = 1;
    }

    if (g_location_manager) {
        (*env)->DeleteGlobalRef(env, g_location_manager);
        g_location_manager = NULL;
    }
    if (g_activity) {
        (*env)->DeleteGlobalRef(env, g_activity);
        g_activity = NULL;
    }

    if (attached) {
        (*g_vm)->DetachCurrentThread(g_vm);
    }
}
