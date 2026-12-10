#ifndef JNI_BRIDGE_QJS_H
#define JNI_BRIDGE_QJS_H

/* env.jni.* on QuickJS (ported from the removed JavaScriptCore bridge, with
 * the same JS-visible behavior), plus jni_bridge_forget_js() for context
 * swaps. */

#include <jni.h>
#include "quickjs.h"
#include <android_native_app_glue.h>
#include "input.h"

#define JNI_BRIDGE_MAX_HANDLES 256

typedef struct {
    int safe_left;
    int safe_top;
    int safe_right;
    int safe_bottom;
    int cutout_left;
    int cutout_top;
    int cutout_right;
    int cutout_bottom;
    int radius_top_left;
    int radius_top_right;
    int radius_bottom_right;
    int radius_bottom_left;
} JNIScreenGeometry;

void jni_bridge_init(struct android_app* app);
/* Tears down workers, Java handles and everything else. If a JS context is
 * still registered, its JSValues are released first (jni_bridge_forget_js),
 * so call this before freeing that context. */
void jni_bridge_destroy(void);

/* Wire input state + render flag so IME callbacks can deliver text and
 * request a frame. Safe to call repeatedly (e.g. after hot reload). */
void jni_bridge_set_input(InputState* input, int* needs_render);
void jni_bridge_lock_input(void);
void jni_bridge_unlock_input(void);

/* Show/hide soft keyboard. Calls VibeNativeActivity.showSoftInput / hideSoftInput
 * on the UI thread. No-op if running under stock NativeActivity. */
void jni_bridge_show_keyboard(const char* mode);
void jni_bridge_hide_keyboard(void);
/* Re-arm showKeyboard when a deliberate canvas gesture commits. Repeated
 * render-time show requests stay latched so Android's Back dismissal is not
 * undone. */
void jni_bridge_rearm_keyboard(void);
/* 1 once after soft-keyboard input landed, so the main loop can dispatch it
 * through onInput() the way a hardware key event is dispatched. */
int jni_bridge_take_ime_pulse(void);
int jni_bridge_keyboard_inset(void);
/* 1 when the device has a physical QWERTY (Minimal Phone), 0 on a touch-only
 * phone where text entry needs the on-screen keyboard. */
int jni_bridge_has_hardware_keyboard(void);
/* Accessibility: 0 while no service (TalkBack, Switch Access, uiautomator) is
 * on, else a generation that changes each time one comes on. Publish the tap
 * targets (rects: x, y, w, h each, framebuffer px) to the Java view that
 * exposes them; JS thread, only when the list changed. */
int jni_bridge_a11y_generation(void);
void jni_bridge_a11y_publish(int fb_w, int fb_h, int n, const char* const* ids,
                             const char* const* labels, const int* rects);
/* Storage access for Dev mode's /sdcard home (host_android_boot.c):
 * 1 allowed, 0 not, -1 unknown (no VibeNativeActivity to ask). Any thread. */
int jni_bridge_storage_access(void);
/* Ask for it: the runtime prompt (API <= 29) or the All files access screen
 * (30+). The answer comes back through hab_storage_result. 1 = asked. */
int jni_bridge_request_storage(void);
/* This APK's versionName ("" until jni_bridge_init) and versionCode. */
const char* jni_bridge_app_version(long long* code);
void jni_bridge_screen_geometry(JNIScreenGeometry* out);

/* Dispatch completed async JNI results and proxy invocations on the JS
 * thread. Called from main loop. Returns how many want a repaint (every
 * callback that did not return false). Does not run the QuickJS job queue:
 * the host drains pending jobs (Promise reactions) afterwards. */
int jni_bridge_pump(void);

/* Register env.jni.* on `env` (not consumed). Called when the host builds a
 * widget env. A different ctx than the registered one is treated as a
 * context swap; call jni_bridge_forget_js() before freeing the old one. */
void jni_bridge_register(JSContext *ctx, JSValueConst env);

/* Release (JS_FreeValue) every JSValue the bridge holds against the
 * currently registered context -- pending/in-flight async callbacks, proxy
 * and content-observer callbacks -- drop queued proxy invocations, and
 * forget the context, WITHOUT tearing down Java-side handles or workers.
 * Call it right before JS_FreeContext (hot reload of _stdlib.js or a
 * widget); jni_bridge_register(newctx, env) works afterwards. Results that
 * were in flight are dropped when they land. No-op if nothing registered. */
void jni_bridge_forget_js(void);

/* ---- Sync C helpers (for the host bridge's wrappers) ---- */

/* Get a JNIEnv for the current thread. Sets *was_attached=1 if newly attached. */
JNIEnv* jni_bridge_get_env(int* was_attached);
void jni_bridge_release_env(int was_attached);
jobject jni_bridge_get_activity(void);

#endif
