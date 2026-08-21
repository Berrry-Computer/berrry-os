#ifndef JNI_BRIDGE_H
#define JNI_BRIDGE_H

#include <jni.h>
#include <JavaScriptCore/JavaScript.h>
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
void jni_bridge_screen_geometry(JNIScreenGeometry* out);

/* Dispatch completed async JNI results. Called from main loop. Returns count. */
int jni_bridge_pump(void);

/* Register env.jni.* functions — called from build_env_object in jsc_bridge.c */
void jni_bridge_register(JSContextRef ctx, JSObjectRef env);

/* ---- Sync C helpers (for jsc_bridge.c wrappers) ---- */

/* Get a JNIEnv for the current thread. Sets *was_attached=1 if newly attached. */
JNIEnv* jni_bridge_get_env(int* was_attached);
void jni_bridge_release_env(int was_attached);
jobject jni_bridge_get_activity(void);

#endif
