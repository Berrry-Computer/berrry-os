#include "intent.h"
#include <jni.h>
#include <android/log.h>
#include <stdlib.h>
#include <string.h>

#define TAG "VibeIntent"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

static JavaVM* g_vm = NULL;
static jobject g_activity = NULL;
static jobject g_clipboard = NULL;

void intent_init(struct android_app* app) {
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

    /* Get ClipboardManager */
    jclass ctx_class = (*env)->GetObjectClass(env, context);
    jmethodID getSystemService = (*env)->GetMethodID(env, ctx_class, "getSystemService",
        "(Ljava/lang/String;)Ljava/lang/Object;");

    jstring svc_name = (*env)->NewStringUTF(env, "clipboard");
    jobject clipboard = (*env)->CallObjectMethod(env, context, getSystemService, svc_name);
    (*env)->DeleteLocalRef(env, svc_name);

    if (clipboard) {
        g_clipboard = (*env)->NewGlobalRef(env, clipboard);
        (*env)->DeleteLocalRef(env, clipboard);
        LOGI("ClipboardManager acquired");
    } else {
        LOGE("Failed to get ClipboardManager");
    }

    (*env)->DeleteLocalRef(env, ctx_class);

    if (attached) {
        (*g_vm)->DetachCurrentThread(g_vm);
    }
}

void intent_open_url(const char* url) {
    if (!g_vm || !g_activity || !url) return;

    JNIEnv* env;
    int attached = 0;

    if ((*g_vm)->GetEnv(g_vm, (void**)&env, JNI_VERSION_1_6) != JNI_OK) {
        (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);
        attached = 1;
    }

    LOGI("Opening URL: %s", url);

    /* Uri.parse(url) */
    jclass uri_class = (*env)->FindClass(env, "android/net/Uri");
    jmethodID uri_parse = (*env)->GetStaticMethodID(env, uri_class, "parse",
        "(Ljava/lang/String;)Landroid/net/Uri;");
    jstring jurl = (*env)->NewStringUTF(env, url);
    jobject uri = (*env)->CallStaticObjectMethod(env, uri_class, uri_parse, jurl);

    /* new Intent(ACTION_VIEW, uri) */
    jclass intent_class = (*env)->FindClass(env, "android/content/Intent");
    jmethodID intent_ctor = (*env)->GetMethodID(env, intent_class, "<init>",
        "(Ljava/lang/String;Landroid/net/Uri;)V");

    jstring action_view = (*env)->NewStringUTF(env, "android.intent.action.VIEW");
    jobject intent = (*env)->NewObject(env, intent_class, intent_ctor, action_view, uri);

    /* intent.addFlags(FLAG_ACTIVITY_NEW_TASK) */
    jmethodID addFlags = (*env)->GetMethodID(env, intent_class, "addFlags",
        "(I)Landroid/content/Intent;");
    (*env)->CallObjectMethod(env, intent, addFlags, 0x10000000); /* FLAG_ACTIVITY_NEW_TASK */

    /* context.startActivity(intent) */
    jclass ctx_class = (*env)->GetObjectClass(env, g_activity);
    jmethodID startActivity = (*env)->GetMethodID(env, ctx_class, "startActivity",
        "(Landroid/content/Intent;)V");
    (*env)->CallVoidMethod(env, g_activity, startActivity, intent);

    /* Cleanup */
    (*env)->DeleteLocalRef(env, ctx_class);
    (*env)->DeleteLocalRef(env, intent);
    (*env)->DeleteLocalRef(env, action_view);
    (*env)->DeleteLocalRef(env, uri);
    (*env)->DeleteLocalRef(env, jurl);
    (*env)->DeleteLocalRef(env, intent_class);
    (*env)->DeleteLocalRef(env, uri_class);

    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionDescribe(env);
        (*env)->ExceptionClear(env);
        LOGE("Exception opening URL");
    }

    if (attached) {
        (*g_vm)->DetachCurrentThread(g_vm);
    }
}

void intent_set_clipboard(const char* text) {
    if (!g_vm || !g_clipboard || !text) return;

    JNIEnv* env;
    int attached = 0;

    if ((*g_vm)->GetEnv(g_vm, (void**)&env, JNI_VERSION_1_6) != JNI_OK) {
        (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);
        attached = 1;
    }

    LOGI("Setting clipboard: %.50s...", text);

    /* ClipData.newPlainText("", text) */
    jclass clipdata_class = (*env)->FindClass(env, "android/content/ClipData");
    jmethodID newPlainText = (*env)->GetStaticMethodID(env, clipdata_class, "newPlainText",
        "(Ljava/lang/CharSequence;Ljava/lang/CharSequence;)Landroid/content/ClipData;");
    jstring label = (*env)->NewStringUTF(env, "");
    jstring jtext = (*env)->NewStringUTF(env, text);
    jobject clip = (*env)->CallStaticObjectMethod(env, clipdata_class, newPlainText, label, jtext);

    /* clipboardManager.setPrimaryClip(clip) */
    jclass cm_class = (*env)->GetObjectClass(env, g_clipboard);
    jmethodID setPrimaryClip = (*env)->GetMethodID(env, cm_class, "setPrimaryClip",
        "(Landroid/content/ClipData;)V");
    (*env)->CallVoidMethod(env, g_clipboard, setPrimaryClip, clip);

    (*env)->DeleteLocalRef(env, cm_class);
    (*env)->DeleteLocalRef(env, clip);
    (*env)->DeleteLocalRef(env, jtext);
    (*env)->DeleteLocalRef(env, label);
    (*env)->DeleteLocalRef(env, clipdata_class);

    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionDescribe(env);
        (*env)->ExceptionClear(env);
    }

    if (attached) {
        (*g_vm)->DetachCurrentThread(g_vm);
    }
}

char* intent_get_clipboard(void) {
    if (!g_vm || !g_clipboard) return NULL;

    JNIEnv* env;
    int attached = 0;

    if ((*g_vm)->GetEnv(g_vm, (void**)&env, JNI_VERSION_1_6) != JNI_OK) {
        (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);
        attached = 1;
    }

    char* result = NULL;

    /* clipboardManager.getPrimaryClip() */
    jclass cm_class = (*env)->GetObjectClass(env, g_clipboard);
    jmethodID getPrimaryClip = (*env)->GetMethodID(env, cm_class, "getPrimaryClip",
        "()Landroid/content/ClipData;");
    jobject clip = (*env)->CallObjectMethod(env, g_clipboard, getPrimaryClip);

    if (clip) {
        /* clip.getItemAt(0) */
        jclass clipdata_class = (*env)->GetObjectClass(env, clip);
        jmethodID getItemAt = (*env)->GetMethodID(env, clipdata_class, "getItemAt",
            "(I)Landroid/content/ClipData$Item;");
        jobject item = (*env)->CallObjectMethod(env, clip, getItemAt, 0);

        if (item) {
            /* item.getText() */
            jclass item_class = (*env)->GetObjectClass(env, item);
            jmethodID getText = (*env)->GetMethodID(env, item_class, "getText",
                "()Ljava/lang/CharSequence;");
            jobject cs = (*env)->CallObjectMethod(env, item, getText);

            if (cs) {
                /* CharSequence.toString() */
                jclass cs_class = (*env)->GetObjectClass(env, cs);
                jmethodID toString = (*env)->GetMethodID(env, cs_class, "toString",
                    "()Ljava/lang/String;");
                jstring jstr = (jstring)(*env)->CallObjectMethod(env, cs, toString);

                if (jstr) {
                    const char* cstr = (*env)->GetStringUTFChars(env, jstr, NULL);
                    result = strdup(cstr);
                    (*env)->ReleaseStringUTFChars(env, jstr, cstr);
                    (*env)->DeleteLocalRef(env, jstr);
                }
                (*env)->DeleteLocalRef(env, cs_class);
                (*env)->DeleteLocalRef(env, cs);
            }
            (*env)->DeleteLocalRef(env, item_class);
            (*env)->DeleteLocalRef(env, item);
        }
        (*env)->DeleteLocalRef(env, clipdata_class);
        (*env)->DeleteLocalRef(env, clip);
    }

    (*env)->DeleteLocalRef(env, cm_class);

    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionDescribe(env);
        (*env)->ExceptionClear(env);
    }

    if (attached) {
        (*g_vm)->DetachCurrentThread(g_vm);
    }

    return result;
}

void intent_destroy(void) {
    if (!g_vm) return;

    JNIEnv* env;
    int attached = 0;

    if ((*g_vm)->GetEnv(g_vm, (void**)&env, JNI_VERSION_1_6) != JNI_OK) {
        (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);
        attached = 1;
    }

    if (g_clipboard) {
        (*env)->DeleteGlobalRef(env, g_clipboard);
        g_clipboard = NULL;
    }
    if (g_activity) {
        (*env)->DeleteGlobalRef(env, g_activity);
        g_activity = NULL;
    }

    if (attached) {
        (*g_vm)->DetachCurrentThread(g_vm);
    }
}
