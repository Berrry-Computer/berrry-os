/* host_android.h -- the seam between the two halves of the Android host of
 * the shared engine (ENGINE=quickjs; docs/architecture.md, step 6).
 *
 * host_android.c includes engine/engine.h; hosts/android/jni/input.h (the keycode
 * resolver and the IME's InputState) defines HitZone, OWNER_ID_LEN and
 * friends differently, so the two cannot share a translation unit.
 * host_android_keys.c owns the InputState and talks to jni_bridge_qjs.c; this
 * header is everything host_android.c needs from that side, in plain types.
 * The jni_bridge_* prototypes repeat jni_bridge_qjs.h verbatim (the keys TU
 * includes both, so a drift is a compile error there). */
#ifndef HOST_ANDROID_H
#define HOST_ANDROID_H

#include <jni.h>
#include "quickjs.h"

struct android_app;

/* One key or IME commit, as env.input will describe it. */
typedef struct {
    char key[48];        /* "" = none (an IME commit carries only text) */
    char text[1024];
    char raw_text[1024];
    int key_code, raw_key_code;
    int alt, sym, ctrl, command;
    int alt_latched, sym_latched, ctrl_latched, command_latched;
} HakKey;

/* host_android.c, any thread: new work for the JS thread (a JNI or network
 * result, a proxy call, an IME key, a layer repaint) ends its idle sleep. */
void android_wake_js(void);
/* host_android.c, any thread: the screen should be drawn again (a native
 * service's status changed: camera_android.c). */
void android_request_repaint(void);

/* camera_android.c (weak no-ops in host_android.c for the Mac harness) */
int camera_android_install(JSContext *ctx, JSValue env);
void camera_android_stop(void);
void camera_android_frame_end(void);

/* host_android_keys.c */
void hak_attach(void);                 /* hand the InputState to the IME bridge */
void hak_detach(void);
/* A hardware key from the AInputQueue (main thread). */
void hak_handle_key(int keycode, int scancode, int action, int meta);
/* Take what arrived since the last take (hardware key or IME). 1 = something
 * to dispatch. Modifier latches persist; everything else resets. */
int hak_take_key(HakKey *out);
/* The IME wrote into the InputState on the UI thread since the last call. */
int hak_take_ime_pulse(void);
/* Something (IME, inset, geometry) asked for a frame since the last call. */
int hak_take_needs_render(void);
/* safe l,t,r,b, cutout l,t,r,b, corner radii tl,tr,br,bl. */
void hak_screen_geometry(int out[12]);

/* jni_bridge_qjs.c (same prototypes as jni_bridge_qjs.h) */
void jni_bridge_init(struct android_app* app);
void jni_bridge_destroy(void);
void jni_bridge_show_keyboard(const char* mode);
void jni_bridge_status_bar(int light);
void jni_bridge_background(uint32_t abgr);
void jni_bridge_hide_keyboard(void);
void jni_bridge_rearm_keyboard(void);
int jni_bridge_keyboard_inset(void);
int jni_bridge_has_hardware_keyboard(void);
/* Accessibility: 0 while no service (TalkBack, Switch Access, uiautomator) is
 * on, else a generation that changes each time one comes on. Publish the tap
 * targets (rects: x, y, w, h each, framebuffer px) to the Java view that
 * exposes them; JS thread, only when the list changed. */
int jni_bridge_a11y_generation(void);
void jni_bridge_a11y_publish(int fb_w, int fb_h, int n, const char* const* ids,
                             const char* const* labels, const int* rects);
const char* jni_bridge_app_version(long long* code);
int jni_bridge_pump(void);
void jni_bridge_register(JSContext *ctx, JSValueConst env);
void jni_bridge_forget_js(void);
JNIEnv* jni_bridge_get_env(int* was_attached);
void jni_bridge_release_env(int was_attached);
jobject jni_bridge_get_activity(void);

#endif
