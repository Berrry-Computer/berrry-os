/*
 * testbed_stubs.c — no-op implementations of the platform-bound modules that
 * jsc_bridge.c references but the offscreen testbed can't (and shouldn't) run.
 *
 * The standalone testbed is an EXECUTABLE, so every symbol jsc_bridge.c calls
 * must resolve at link time. In the real app these come from net.c / jni_bridge.c
 * / webview.c, all of which need a JavaVM or JNI — none
 * of which exist in a headless render. Stubbing them here keeps the link clean
 * and makes env.http / env.web.* / clipboard / keyboard silently inert.
 *
 * (terminal.c, image.c, kvcache.c, input.c, widget.c are compiled for real —
 * they're self-contained and harmless when not exercised.)
 */
#include <stddef.h>
#include <stdint.h>

#include <JavaScriptCore/JavaScript.h>

#include "jni_bridge.h"
#include "webview.h"

/* net.h is implemented for real in testbed_net.c (curl-backed), so env.http
 * works headless. Everything below stays a no-op (needs JVM). */

/* ---- jni_bridge.h (no JVM headless) ---- */
void jni_bridge_init(struct android_app* app) { (void)app; }
void jni_bridge_destroy(void) {}
void jni_bridge_set_input(InputState* input, int* needs_render) {
    (void)input; (void)needs_render;
}
void jni_bridge_show_keyboard(const char* mode) { (void)mode; }
void jni_bridge_hide_keyboard(void) {}
void jni_bridge_rearm_keyboard(void) {}
int  jni_bridge_keyboard_inset(void) { return 0; }
int  jni_bridge_has_hardware_keyboard(void) { return 1; }  /* testbed = Minimal Phone */
void jni_bridge_screen_geometry(JNIScreenGeometry* out) {
    if (out) *out = (JNIScreenGeometry){0};
}
int  jni_bridge_pump(void) { return 0; }
/* Headless: there's no JavaVM. But if the testbed installed a JS fake
 * (globalThis.__tbMakeJni, from --fakes), set env.jni = __tbMakeJni(env) so
 * provider/permission-backed widgets (calendar, contacts, ...) render against
 * fixtures. Called by the bridge each time it builds an env object. */
void jni_bridge_register(JSContextRef ctx, JSObjectRef env) {
    if (!ctx || !env) return;
    JSObjectRef global = JSContextGetGlobalObject(ctx);
    JSStringRef mk = JSStringCreateWithUTF8CString("__tbMakeJni");
    JSValueRef fnv = JSObjectGetProperty(ctx, global, mk, NULL);
    JSStringRelease(mk);
    if (!fnv || !JSValueIsObject(ctx, fnv)) return;
    JSObjectRef fn = JSValueToObject(ctx, fnv, NULL);
    if (!fn || !JSObjectIsFunction(ctx, fn)) return;
    JSValueRef args[1] = { env };
    JSValueRef res = JSObjectCallAsFunction(ctx, fn, NULL, 1, args, NULL);
    if (res && JSValueIsObject(ctx, res)) {
        JSStringRef jni = JSStringCreateWithUTF8CString("jni");
        JSObjectSetProperty(ctx, env, jni, res, kJSPropertyAttributeNone, NULL);
        JSStringRelease(jni);
    }
}
JNIEnv* jni_bridge_get_env(int* was_attached) {
    if (was_attached) *was_attached = 0;
    return NULL;
}
void jni_bridge_release_env(int was_attached) { (void)was_attached; }
jobject jni_bridge_get_activity(void) { return NULL; }

/* ---- webview.h (Android WebView not available headless) ---- */
void webview_init(struct android_app* app) { (void)app; }
void webview_destroy(void) {}
void webview_set_app(struct android_app* app) { (void)app; }
void webview_ensure_started(void) {}
void webview_set_view_height(int h) { (void)h; }
void webview_set_rect(int x, int y, int w, int h) {
    (void)x; (void)y; (void)w; (void)h;
}
void webview_show(void) {}
void webview_hide(void) {}
void webview_load(const char* url) { (void)url; }
int  webview_is_ready(void) { return 0; }
int  webview_is_loading(void) { return 0; }
void webview_scroll_to_page(int page) { (void)page; }
void webview_scroll_by(int dy) { (void)dy; }
int  webview_capture(void) { return 0; }
int  webview_get_page(void) { return 0; }
int  webview_get_total_pages(void) { return 0; }
int  webview_get_content_height(void) { return 0; }
const char* webview_get_title(void) { return ""; }
const char* webview_get_url(void) { return ""; }
void webview_go_back(void) {}
void webview_go_forward(void) {}
void webview_inject_js(const char* js) { (void)js; }
void webview_tap(int x, int y) { (void)x; (void)y; }
void webview_send_key(uint32_t keysym, int pressed, uint32_t modifiers) {
    (void)keysym; (void)pressed; (void)modifiers;
}
void webview_commit_text(const char* text) { (void)text; }
void webview_delete_surrounding(int offset, uint32_t n_chars) {
    (void)offset; (void)n_chars;
}
int  webview_tab_create(const char* url) { (void)url; return 0; }
void webview_tab_switch(int id) { (void)id; }
void webview_tab_close(int id) { (void)id; }
int  webview_tab_active(void) { return 0; }
int  webview_tab_count(void) { return 0; }
int  webview_tab_id_at(int index) { (void)index; return 0; }
const char* webview_tab_title_at(int index) { (void)index; return ""; }
const char* webview_tab_url_at(int index) { (void)index; return ""; }
int  webview_tab_loading_at(int index) { (void)index; return 0; }
void webview_set_chrome_rects(int tab_x, int tab_y, int tab_w, int tab_h,
                              int back_x, int back_y, int back_w, int back_h,
                              int fwd_x, int fwd_y, int fwd_w, int fwd_h) {
    (void)tab_x; (void)tab_y; (void)tab_w; (void)tab_h;
    (void)back_x; (void)back_y; (void)back_w; (void)back_h;
    (void)fwd_x; (void)fwd_y; (void)fwd_w; (void)fwd_h;
}
int  webview_consume_chrome_action(void) { return 0; }
int  webview_pump(void) { return 0; }
const uint32_t* webview_get_pixels(void) { return NULL; }
int  webview_pixels_dirty(void) { return 0; }
void webview_pixels_clear_dirty(void) {}
WebViewState* webview_get_state(void) { return NULL; }
void webview_set_state(WebViewState* state) { (void)state; }
