#include "webview.h"
#include <jni.h>
#include <android/log.h>
#include <stdlib.h>
#include <string.h>

#define TAG "VibeWebView"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

/*
 * Thin JNI wrapper. The real browser is an Android WebView overlay managed by
 * WebViewBridge.java on the UI thread. Pixel APIs are retained as inert
 * compatibility shims for the old offscreen renderer and testbed stubs.
 */

static JavaVM* g_vm = NULL;
static struct android_app* g_app = NULL;
static jclass g_bridge_class = NULL;
static int g_inited = 0;
static uint32_t* g_pixels = NULL;

static JNIEnv* jni_attach(int* attached) {
    JNIEnv* env = NULL;
    *attached = 0;
    if (!g_vm) return NULL;
    if ((*g_vm)->GetEnv(g_vm, (void**)&env, JNI_VERSION_1_6) != JNI_OK) {
        if ((*g_vm)->AttachCurrentThread(g_vm, &env, NULL) != JNI_OK) return NULL;
        *attached = 1;
    }
    return env;
}

static void jni_detach(int attached) {
    if (attached && g_vm) (*g_vm)->DetachCurrentThread(g_vm);
}

static int ensure_method(JNIEnv* env, const char* name, const char* sig, jmethodID* out) {
    if (!g_bridge_class) return 0;
    *out = (*env)->GetStaticMethodID(env, g_bridge_class, name, sig);
    if (!*out || (*env)->ExceptionCheck(env)) {
        LOGE("WebViewBridge.%s%s missing", name, sig);
        if ((*env)->ExceptionCheck(env)) { (*env)->ExceptionDescribe(env); (*env)->ExceptionClear(env); }
        return 0;
    }
    return 1;
}

static void call_void0(const char* name, const char* sig) {
    if (!g_inited) return;
    int attached = 0;
    JNIEnv* env = jni_attach(&attached);
    if (!env) return;
    jmethodID m;
    if (ensure_method(env, name, sig, &m)) (*env)->CallStaticVoidMethod(env, g_bridge_class, m);
    if ((*env)->ExceptionCheck(env)) { (*env)->ExceptionDescribe(env); (*env)->ExceptionClear(env); }
    jni_detach(attached);
}

static jint call_int0(const char* name) {
    if (!g_inited) return 0;
    int attached = 0;
    JNIEnv* env = jni_attach(&attached);
    if (!env) return 0;
    jmethodID m;
    jint r = 0;
    if (ensure_method(env, name, "()I", &m)) r = (*env)->CallStaticIntMethod(env, g_bridge_class, m);
    if ((*env)->ExceptionCheck(env)) { (*env)->ExceptionDescribe(env); (*env)->ExceptionClear(env); }
    jni_detach(attached);
    return r;
}

static jboolean call_bool0(const char* name) {
    if (!g_inited) return 0;
    int attached = 0;
    JNIEnv* env = jni_attach(&attached);
    if (!env) return 0;
    jmethodID m;
    jboolean r = 0;
    if (ensure_method(env, name, "()Z", &m)) r = (*env)->CallStaticBooleanMethod(env, g_bridge_class, m);
    if ((*env)->ExceptionCheck(env)) { (*env)->ExceptionDescribe(env); (*env)->ExceptionClear(env); }
    jni_detach(attached);
    return r;
}

static void call_void_int(const char* name, jint arg) {
    if (!g_inited) return;
    int attached = 0;
    JNIEnv* env = jni_attach(&attached);
    if (!env) return;
    jmethodID m;
    if (ensure_method(env, name, "(I)V", &m)) (*env)->CallStaticVoidMethod(env, g_bridge_class, m, arg);
    if ((*env)->ExceptionCheck(env)) { (*env)->ExceptionDescribe(env); (*env)->ExceptionClear(env); }
    jni_detach(attached);
}

static jint call_int_int(const char* name, jint arg) {
    if (!g_inited) return 0;
    int attached = 0;
    JNIEnv* env = jni_attach(&attached);
    if (!env) return 0;
    jmethodID m;
    jint r = 0;
    if (ensure_method(env, name, "(I)I", &m)) r = (*env)->CallStaticIntMethod(env, g_bridge_class, m, arg);
    if ((*env)->ExceptionCheck(env)) { (*env)->ExceptionDescribe(env); (*env)->ExceptionClear(env); }
    jni_detach(attached);
    return r;
}

static jboolean call_bool_int(const char* name, jint arg) {
    if (!g_inited) return 0;
    int attached = 0;
    JNIEnv* env = jni_attach(&attached);
    if (!env) return 0;
    jmethodID m;
    jboolean r = 0;
    if (ensure_method(env, name, "(I)Z", &m)) r = (*env)->CallStaticBooleanMethod(env, g_bridge_class, m, arg);
    if ((*env)->ExceptionCheck(env)) { (*env)->ExceptionDescribe(env); (*env)->ExceptionClear(env); }
    jni_detach(attached);
    return r;
}

void webview_init(struct android_app* app) {
    if (!app || !app->activity) return;
    g_vm = app->activity->vm;
    g_app = app;
    if (!g_pixels) g_pixels = (uint32_t*)calloc(WEBVIEW_PX_W * WEBVIEW_PX_H, sizeof(uint32_t));
    LOGI("WebView module initialized (Android overlay)");
}

void webview_set_app(struct android_app* app) { g_app = app; }

void webview_ensure_started(void) {
    if (g_inited || !g_app || !g_app->activity) return;
    int attached = 0;
    JNIEnv* env = jni_attach(&attached);
    if (!env) return;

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

    jmethodID init;
    if (!ensure_method(env, "init", "(Landroid/app/Activity;)V", &init)) {
        jni_detach(attached);
        return;
    }
    (*env)->CallStaticVoidMethod(env, g_bridge_class, init, activity);
    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionDescribe(env); (*env)->ExceptionClear(env);
        LOGE("WebViewBridge.init() failed");
        jni_detach(attached);
        return;
    }

    g_inited = 1;
    LOGI("WebViewBridge initialized");
    jni_detach(attached);
}

void webview_destroy(void) {
    if (!g_inited || !g_bridge_class) return;
    call_void0("destroy", "()V");
    int attached = 0;
    JNIEnv* env = jni_attach(&attached);
    if (env && g_bridge_class) (*env)->DeleteGlobalRef(env, g_bridge_class);
    g_bridge_class = NULL;
    g_inited = 0;
    jni_detach(attached);
}

void webview_set_view_height(int h) {
    if (!g_inited) return;
    int attached = 0; JNIEnv* env = jni_attach(&attached);
    if (!env) return;
    jmethodID m;
    if (ensure_method(env, "setViewHeight", "(I)V", &m)) (*env)->CallStaticVoidMethod(env, g_bridge_class, m, h);
    jni_detach(attached);
}

void webview_set_rect(int x, int y, int w, int h) {
    webview_ensure_started();
    if (!g_inited) return;
    int attached = 0; JNIEnv* env = jni_attach(&attached);
    if (!env) return;
    jmethodID m;
    if (ensure_method(env, "setRect", "(IIII)V", &m)) (*env)->CallStaticVoidMethod(env, g_bridge_class, m, x, y, w, h);
    jni_detach(attached);
}

void webview_show(void) {
    webview_ensure_started();
    call_void0("show", "()V");
}

void webview_hide(void) {
    if (g_inited) call_void0("hide", "()V");
}

void webview_load(const char* url) {
    if (!url) return;
    webview_ensure_started();
    if (!g_inited) return;
    int attached = 0; JNIEnv* env = jni_attach(&attached);
    if (!env) return;
    jmethodID m;
    if (ensure_method(env, "loadUrl", "(Ljava/lang/String;)V", &m)) {
        jstring jurl = (*env)->NewStringUTF(env, url);
        (*env)->CallStaticVoidMethod(env, g_bridge_class, m, jurl);
        (*env)->DeleteLocalRef(env, jurl);
    }
    jni_detach(attached);
}

int webview_is_ready(void) { return call_bool0("isReady"); }
int webview_is_loading(void) { return call_bool0("isLoading"); }

void webview_scroll_to_page(int page) {
    if (!g_inited) return;
    int attached = 0; JNIEnv* env = jni_attach(&attached);
    if (!env) return;
    jmethodID m;
    if (ensure_method(env, "scrollToPage", "(I)V", &m)) (*env)->CallStaticVoidMethod(env, g_bridge_class, m, page);
    jni_detach(attached);
}

void webview_scroll_by(int dy) {
    if (!g_inited) return;
    int attached = 0; JNIEnv* env = jni_attach(&attached);
    if (!env) return;
    jmethodID m;
    if (ensure_method(env, "scrollByLimited", "(I)V", &m)) (*env)->CallStaticVoidMethod(env, g_bridge_class, m, dy);
    jni_detach(attached);
}

int webview_capture(void) { return 0; }
int webview_get_page(void) { return call_int0("getPage"); }
int webview_get_total_pages(void) { return call_int0("getTotalPages"); }
int webview_get_content_height(void) { return call_int0("getContentHeight"); }

const char* webview_get_title(void) {
    static char buf[256] = "";
    if (!g_inited) return buf;
    int attached = 0; JNIEnv* env = jni_attach(&attached);
    if (!env) return buf;
    jmethodID m;
    if (ensure_method(env, "getTitle", "()Ljava/lang/String;", &m)) {
        jstring js = (*env)->CallStaticObjectMethod(env, g_bridge_class, m);
        if (js) {
            const char* s = (*env)->GetStringUTFChars(env, js, NULL);
            if (s) { strncpy(buf, s, sizeof(buf) - 1); buf[sizeof(buf) - 1] = '\0'; }
            (*env)->ReleaseStringUTFChars(env, js, s);
            (*env)->DeleteLocalRef(env, js);
        }
    }
    jni_detach(attached);
    return buf;
}

const char* webview_get_url(void) {
    static char buf[1024] = "";
    if (!g_inited) return buf;
    int attached = 0; JNIEnv* env = jni_attach(&attached);
    if (!env) return buf;
    jmethodID m;
    if (ensure_method(env, "getUrl", "()Ljava/lang/String;", &m)) {
        jstring js = (*env)->CallStaticObjectMethod(env, g_bridge_class, m);
        if (js) {
            const char* s = (*env)->GetStringUTFChars(env, js, NULL);
            if (s) { strncpy(buf, s, sizeof(buf) - 1); buf[sizeof(buf) - 1] = '\0'; }
            (*env)->ReleaseStringUTFChars(env, js, s);
            (*env)->DeleteLocalRef(env, js);
        }
    }
    jni_detach(attached);
    return buf;
}

void webview_go_back(void) { call_void0("goBack", "()V"); }
void webview_go_forward(void) { call_void0("goForward", "()V"); }

void webview_inject_js(const char* js) {
    if (!js || !g_inited) return;
    int attached = 0; JNIEnv* env = jni_attach(&attached);
    if (!env) return;
    jmethodID m;
    if (ensure_method(env, "injectJs", "(Ljava/lang/String;)V", &m)) {
        jstring jjs = (*env)->NewStringUTF(env, js);
        (*env)->CallStaticVoidMethod(env, g_bridge_class, m, jjs);
        (*env)->DeleteLocalRef(env, jjs);
    }
    jni_detach(attached);
}

void webview_tap(int x, int y) {
    if (!g_inited) return;
    int attached = 0; JNIEnv* env = jni_attach(&attached);
    if (!env) return;
    jmethodID m;
    if (ensure_method(env, "tap", "(II)V", &m)) (*env)->CallStaticVoidMethod(env, g_bridge_class, m, x, y);
    jni_detach(attached);
}

void webview_send_key(uint32_t keysym, int pressed, uint32_t modifiers) {
    if (!g_inited) return;
    int attached = 0; JNIEnv* env = jni_attach(&attached);
    if (!env) return;
    jmethodID m;
    if (ensure_method(env, "sendKey", "(III)V", &m)) (*env)->CallStaticVoidMethod(env, g_bridge_class, m, (jint)keysym, pressed, (jint)modifiers);
    jni_detach(attached);
}

void webview_commit_text(const char* text) {
    if (!text || !g_inited) return;
    int attached = 0; JNIEnv* env = jni_attach(&attached);
    if (!env) return;
    jmethodID m;
    if (ensure_method(env, "commitText", "(Ljava/lang/String;)V", &m)) {
        jstring jt = (*env)->NewStringUTF(env, text);
        (*env)->CallStaticVoidMethod(env, g_bridge_class, m, jt);
        (*env)->DeleteLocalRef(env, jt);
    }
    jni_detach(attached);
}

void webview_delete_surrounding(int offset, uint32_t n_chars) {
    (void)offset;
    if (!g_inited) return;
    int attached = 0; JNIEnv* env = jni_attach(&attached);
    if (!env) return;
    jmethodID m;
    if (ensure_method(env, "deleteSurrounding", "(I)V", &m)) (*env)->CallStaticVoidMethod(env, g_bridge_class, m, (jint)n_chars);
    jni_detach(attached);
}

int webview_tab_create(const char* url) {
    webview_ensure_started();
    if (!g_inited) return 0;
    int attached = 0; JNIEnv* env = jni_attach(&attached);
    if (!env) return 0;
    jmethodID m;
    jint id = 0;
    if (ensure_method(env, "createTab", "(Ljava/lang/String;)I", &m)) {
        jstring jurl = (*env)->NewStringUTF(env, url ? url : "");
        id = (*env)->CallStaticIntMethod(env, g_bridge_class, m, jurl);
        (*env)->DeleteLocalRef(env, jurl);
    }
    if ((*env)->ExceptionCheck(env)) { (*env)->ExceptionDescribe(env); (*env)->ExceptionClear(env); }
    jni_detach(attached);
    return id;
}

void webview_tab_switch(int id) {
    webview_ensure_started();
    call_void_int("switchTab", id);
}

void webview_tab_close(int id) {
    webview_ensure_started();
    call_void_int("closeTab", id);
}

int webview_tab_active(void) {
    webview_ensure_started();
    return call_int0("getActiveTabId");
}

int webview_tab_count(void) {
    webview_ensure_started();
    return call_int0("getTabCount");
}

int webview_tab_id_at(int index) {
    webview_ensure_started();
    return call_int_int("getTabIdAt", index);
}

const char* webview_tab_title_at(int index) {
    static char bufs[8][256];
    static int slot = 0;
    char* buf = bufs[slot++ & 7];
    buf[0] = '\0';
    webview_ensure_started();
    if (!g_inited) return buf;
    int attached = 0; JNIEnv* env = jni_attach(&attached);
    if (!env) return buf;
    jmethodID m;
    if (ensure_method(env, "getTabTitleAt", "(I)Ljava/lang/String;", &m)) {
        jstring js = (*env)->CallStaticObjectMethod(env, g_bridge_class, m, (jint)index);
        if (js) {
            const char* s = (*env)->GetStringUTFChars(env, js, NULL);
            if (s) { strncpy(buf, s, 255); buf[255] = '\0'; }
            (*env)->ReleaseStringUTFChars(env, js, s);
            (*env)->DeleteLocalRef(env, js);
        }
    }
    if ((*env)->ExceptionCheck(env)) { (*env)->ExceptionDescribe(env); (*env)->ExceptionClear(env); }
    jni_detach(attached);
    return buf;
}

const char* webview_tab_url_at(int index) {
    static char bufs[8][1024];
    static int slot = 0;
    char* buf = bufs[slot++ & 7];
    buf[0] = '\0';
    webview_ensure_started();
    if (!g_inited) return buf;
    int attached = 0; JNIEnv* env = jni_attach(&attached);
    if (!env) return buf;
    jmethodID m;
    if (ensure_method(env, "getTabUrlAt", "(I)Ljava/lang/String;", &m)) {
        jstring js = (*env)->CallStaticObjectMethod(env, g_bridge_class, m, (jint)index);
        if (js) {
            const char* s = (*env)->GetStringUTFChars(env, js, NULL);
            if (s) { strncpy(buf, s, 1023); buf[1023] = '\0'; }
            (*env)->ReleaseStringUTFChars(env, js, s);
            (*env)->DeleteLocalRef(env, js);
        }
    }
    if ((*env)->ExceptionCheck(env)) { (*env)->ExceptionDescribe(env); (*env)->ExceptionClear(env); }
    jni_detach(attached);
    return buf;
}

int webview_tab_loading_at(int index) {
    webview_ensure_started();
    return call_bool_int("isTabLoadingAt", index);
}

void webview_set_chrome_rects(int tab_x, int tab_y, int tab_w, int tab_h,
                              int back_x, int back_y, int back_w, int back_h,
                              int fwd_x, int fwd_y, int fwd_w, int fwd_h) {
    webview_ensure_started();
    if (!g_inited) return;
    int attached = 0; JNIEnv* env = jni_attach(&attached);
    if (!env) return;
    jmethodID m;
    if (ensure_method(env, "setChromeRects", "(IIIIIIIIIIII)V", &m)) {
        (*env)->CallStaticVoidMethod(env, g_bridge_class, m,
            tab_x, tab_y, tab_w, tab_h,
            back_x, back_y, back_w, back_h,
            fwd_x, fwd_y, fwd_w, fwd_h);
    }
    if ((*env)->ExceptionCheck(env)) { (*env)->ExceptionDescribe(env); (*env)->ExceptionClear(env); }
    jni_detach(attached);
}

int webview_consume_chrome_action(void) {
    webview_ensure_started();
    return call_int0("consumeChromeAction");
}

int webview_pump(void) { return 0; }
const uint32_t* webview_get_pixels(void) { return g_pixels; }
int webview_pixels_dirty(void) { return 0; }
void webview_pixels_clear_dirty(void) {}
WebViewState* webview_get_state(void) { return NULL; }
void webview_set_state(WebViewState* state) { (void)state; }
