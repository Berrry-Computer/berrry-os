#include "webview.h"
#include <jni.h>
#include <android/log.h>
#include <string.h>
#include <stdlib.h>

#define TAG "VibeWebView"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

/*
 * Thin JNI wrapper — all WebView work happens in WebViewBridge.java
 * on the UI thread. This file just calls static Java methods.
 */

static JavaVM* g_vm = NULL;
static struct android_app* g_app = NULL;
static jclass g_bridge_class = NULL;
static int g_inited = 0;

/* Pixel buffer — ABGR, converted from Java ARGB */
static uint32_t* g_pixels = NULL;
static int g_pixels_dirty = 0;

static JNIEnv* jni_attach(int* attached) {
    JNIEnv* env;
    *attached = 0;
    if ((*g_vm)->GetEnv(g_vm, (void**)&env, JNI_VERSION_1_6) != JNI_OK) {
        (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);
        *attached = 1;
    }
    return env;
}

static void jni_detach(int attached) {
    if (attached) (*g_vm)->DetachCurrentThread(g_vm);
}

/* Convert ARGB to ABGR with B&W threshold for e-ink */
static void convert_argb_to_abgr(const jint* src, uint32_t* dst, int count) {
    for (int i = 0; i < count; i++) {
        uint32_t argb = (uint32_t)src[i];
        uint8_t r = (argb >> 16) & 0xFF;
        uint8_t g = (argb >> 8) & 0xFF;
        uint8_t b = argb & 0xFF;
        /* Luminance threshold → pure B&W for e-ink */
        int lum = (r * 77 + g * 150 + b * 29) >> 8;
        dst[i] = lum > 128 ? 0xFFFFFFFF : 0xFF000000;
    }
}

/* ---- Public API ---- */

void webview_init(struct android_app* app) {
    if (!app || !app->activity) return;
    g_vm = app->activity->vm;
    g_app = app;
    if (!g_pixels)
        g_pixels = (uint32_t*)calloc(WEBVIEW_PX_W * WEBVIEW_PX_H, sizeof(uint32_t));
    LOGI("WebView module initialized (Java bridge)");
}

void webview_set_app(struct android_app* app) { g_app = app; }

void webview_ensure_started(void) {
    if (g_inited || !g_app) return;
    int attached;
    JNIEnv* env = jni_attach(&attached);

    /*
     * FindClass from an attached native thread uses the system classloader,
     * which doesn't see classes.dex. Use the Activity's classloader instead.
     */
    jobject activity = g_app->activity->clazz;
    jclass activity_class = (*env)->GetObjectClass(env, activity);
    jmethodID getClassLoader = (*env)->GetMethodID(env, activity_class,
        "getClassLoader", "()Ljava/lang/ClassLoader;");
    jobject classLoader = (*env)->CallObjectMethod(env, activity, getClassLoader);
    (*env)->DeleteLocalRef(env, activity_class);

    jclass cl_class = (*env)->FindClass(env, "java/lang/ClassLoader");
    jmethodID loadClass = (*env)->GetMethodID(env, cl_class, "loadClass",
        "(Ljava/lang/String;)Ljava/lang/Class;");
    (*env)->DeleteLocalRef(env, cl_class);

    jstring className = (*env)->NewStringUTF(env, "com.vibe.os.WebViewBridge");
    jclass local = (jclass)(*env)->CallObjectMethod(env, classLoader, loadClass, className);
    (*env)->DeleteLocalRef(env, className);
    (*env)->DeleteLocalRef(env, classLoader);

    if (!local || (*env)->ExceptionCheck(env)) {
        LOGE("WebViewBridge class not found");
        if ((*env)->ExceptionCheck(env)) { (*env)->ExceptionDescribe(env); (*env)->ExceptionClear(env); }
        jni_detach(attached);
        return;
    }
    g_bridge_class = (*env)->NewGlobalRef(env, local);
    (*env)->DeleteLocalRef(env, local);

    jmethodID init = (*env)->GetStaticMethodID(env, g_bridge_class, "init", "(Landroid/app/Activity;)V");
    (*env)->CallStaticVoidMethod(env, g_bridge_class, init, g_app->activity->clazz);
    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionDescribe(env); (*env)->ExceptionClear(env);
        LOGE("WebViewBridge.init() failed");
        jni_detach(attached);
        return;
    }

    g_inited = 1;
    LOGI("WebViewBridge initialized on UI thread");
    jni_detach(attached);
}

void webview_destroy(void) {
    if (!g_inited || !g_bridge_class) return;
    int attached;
    JNIEnv* env = jni_attach(&attached);
    jmethodID m = (*env)->GetStaticMethodID(env, g_bridge_class, "destroy", "()V");
    (*env)->CallStaticVoidMethod(env, g_bridge_class, m);
    (*env)->DeleteGlobalRef(env, g_bridge_class);
    g_bridge_class = NULL;
    g_inited = 0;
    jni_detach(attached);
    LOGI("WebView destroyed");
}

void webview_set_view_height(int h) {
    if (!g_inited) return;
    int attached; JNIEnv* env = jni_attach(&attached);
    jmethodID m = (*env)->GetStaticMethodID(env, g_bridge_class, "setViewHeight", "(I)V");
    (*env)->CallStaticVoidMethod(env, g_bridge_class, m, h);
    jni_detach(attached);
}

void webview_load(const char* url) {
    if (!url || !g_inited) return;
    int attached;
    JNIEnv* env = jni_attach(&attached);
    jmethodID m = (*env)->GetStaticMethodID(env, g_bridge_class, "loadUrl", "(Ljava/lang/String;)V");
    jstring jurl = (*env)->NewStringUTF(env, url);
    (*env)->CallStaticVoidMethod(env, g_bridge_class, m, jurl);
    (*env)->DeleteLocalRef(env, jurl);
    jni_detach(attached);
}

int webview_is_ready(void) {
    if (!g_inited) return 0;
    int attached; JNIEnv* env = jni_attach(&attached);
    jmethodID m = (*env)->GetStaticMethodID(env, g_bridge_class, "isReady", "()Z");
    jboolean r = (*env)->CallStaticBooleanMethod(env, g_bridge_class, m);
    jni_detach(attached); return r;
}

int webview_is_loading(void) {
    if (!g_inited) return 0;
    int attached; JNIEnv* env = jni_attach(&attached);
    jmethodID m = (*env)->GetStaticMethodID(env, g_bridge_class, "isLoading", "()Z");
    jboolean r = (*env)->CallStaticBooleanMethod(env, g_bridge_class, m);
    jni_detach(attached); return r;
}

void webview_scroll_to_page(int page) {
    if (!g_inited) return;
    int attached; JNIEnv* env = jni_attach(&attached);
    jmethodID m = (*env)->GetStaticMethodID(env, g_bridge_class, "scrollToPage", "(I)V");
    (*env)->CallStaticVoidMethod(env, g_bridge_class, m, page);
    jni_detach(attached);
}

int webview_capture(void) {
    if (!g_inited) return 0;
    int attached; JNIEnv* env = jni_attach(&attached);
    jmethodID m = (*env)->GetStaticMethodID(env, g_bridge_class, "capture", "()V");
    (*env)->CallStaticVoidMethod(env, g_bridge_class, m);
    jni_detach(attached); return 0;
}

int webview_get_page(void) {
    if (!g_inited) return 0;
    int attached; JNIEnv* env = jni_attach(&attached);
    jmethodID m = (*env)->GetStaticMethodID(env, g_bridge_class, "getPage", "()I");
    jint r = (*env)->CallStaticIntMethod(env, g_bridge_class, m);
    jni_detach(attached); return r;
}

int webview_get_total_pages(void) {
    if (!g_inited) return 0;
    int attached; JNIEnv* env = jni_attach(&attached);
    jmethodID m = (*env)->GetStaticMethodID(env, g_bridge_class, "getTotalPages", "()I");
    jint r = (*env)->CallStaticIntMethod(env, g_bridge_class, m);
    jni_detach(attached); return r;
}

int webview_get_content_height(void) { return 0; }

const char* webview_get_title(void) {
    static char buf[256] = "";
    if (!g_inited) return buf;
    int attached; JNIEnv* env = jni_attach(&attached);
    jmethodID m = (*env)->GetStaticMethodID(env, g_bridge_class, "getTitle", "()Ljava/lang/String;");
    jstring js = (*env)->CallStaticObjectMethod(env, g_bridge_class, m);
    if (js) {
        const char* s = (*env)->GetStringUTFChars(env, js, NULL);
        if (s) { strncpy(buf, s, sizeof(buf)-1); buf[sizeof(buf)-1] = '\0'; }
        (*env)->ReleaseStringUTFChars(env, js, s);
        (*env)->DeleteLocalRef(env, js);
    }
    jni_detach(attached); return buf;
}

const char* webview_get_url(void) {
    static char buf[1024] = "";
    if (!g_inited) return buf;
    int attached; JNIEnv* env = jni_attach(&attached);
    jmethodID m = (*env)->GetStaticMethodID(env, g_bridge_class, "getUrl", "()Ljava/lang/String;");
    jstring js = (*env)->CallStaticObjectMethod(env, g_bridge_class, m);
    if (js) {
        const char* s = (*env)->GetStringUTFChars(env, js, NULL);
        if (s) { strncpy(buf, s, sizeof(buf)-1); buf[sizeof(buf)-1] = '\0'; }
        (*env)->ReleaseStringUTFChars(env, js, s);
        (*env)->DeleteLocalRef(env, js);
    }
    jni_detach(attached); return buf;
}

void webview_go_back(void) {
    if (!g_inited) return;
    int attached; JNIEnv* env = jni_attach(&attached);
    jmethodID m = (*env)->GetStaticMethodID(env, g_bridge_class, "goBack", "()V");
    (*env)->CallStaticVoidMethod(env, g_bridge_class, m);
    jni_detach(attached);
}

void webview_go_forward(void) {
    if (!g_inited) return;
    int attached; JNIEnv* env = jni_attach(&attached);
    jmethodID m = (*env)->GetStaticMethodID(env, g_bridge_class, "goForward", "()V");
    (*env)->CallStaticVoidMethod(env, g_bridge_class, m);
    jni_detach(attached);
}

void webview_inject_js(const char* js) {
    if (!js || !g_inited) return;
    int attached; JNIEnv* env = jni_attach(&attached);
    jmethodID m = (*env)->GetStaticMethodID(env, g_bridge_class, "injectJs", "(Ljava/lang/String;)V");
    jstring jjs = (*env)->NewStringUTF(env, js);
    (*env)->CallStaticVoidMethod(env, g_bridge_class, m, jjs);
    (*env)->DeleteLocalRef(env, jjs);
    jni_detach(attached);
}

void webview_tap(int x, int y) {
    if (!g_inited) return;
    int attached; JNIEnv* env = jni_attach(&attached);
    jmethodID m = (*env)->GetStaticMethodID(env, g_bridge_class, "tap", "(II)V");
    (*env)->CallStaticVoidMethod(env, g_bridge_class, m, x, y);
    jni_detach(attached);
}

int webview_pump(void) {
    if (!g_inited || !g_pixels) return 0;
    int attached;
    JNIEnv* env = jni_attach(&attached);

    jmethodID dirty = (*env)->GetStaticMethodID(env, g_bridge_class, "isPixelsDirty", "()Z");
    jboolean is_dirty = (*env)->CallStaticBooleanMethod(env, g_bridge_class, dirty);

    if (is_dirty) {
        jmethodID getpx = (*env)->GetStaticMethodID(env, g_bridge_class, "getPixels", "()[I");
        jintArray arr = (*env)->CallStaticObjectMethod(env, g_bridge_class, getpx);
        if (arr) {
            jint* src = (*env)->GetIntArrayElements(env, arr, NULL);
            if (src) {
                convert_argb_to_abgr(src, g_pixels, WEBVIEW_PX_W * WEBVIEW_PX_H);
                g_pixels_dirty = 1;
                (*env)->ReleaseIntArrayElements(env, arr, src, JNI_ABORT);
            }
            (*env)->DeleteLocalRef(env, arr);
        }
        jmethodID clr = (*env)->GetStaticMethodID(env, g_bridge_class, "clearPixelsDirty", "()V");
        (*env)->CallStaticVoidMethod(env, g_bridge_class, clr);
    }

    jni_detach(attached);
    return is_dirty ? 1 : 0;
}

const uint32_t* webview_get_pixels(void) { return g_pixels; }
int webview_pixels_dirty(void) { return g_pixels_dirty; }
void webview_pixels_clear_dirty(void) { g_pixels_dirty = 0; }
WebViewState* webview_get_state(void) { return NULL; }
void webview_set_state(WebViewState* state) { (void)state; }
