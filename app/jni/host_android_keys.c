/* host_android_keys.c -- keys for the Android engine host.
 *
 * Hardware keys (AInputQueue) and the soft keyboard (jni_bridge_qjs.c, Java
 * UI thread) both land in one InputState through input.c's resolver, the
 * same one the JSC runtime uses: Alt layer, Sym/Ctrl latches, keycode names.
 * host_android.c drains it into one engine key dispatch per take. Kept apart
 * from host_android.c because input.h and engine/engine.h define the same
 * names differently (see host_android.h). */
#include <string.h>
#include <stdio.h>
#include "input.h"
#include "jni_bridge_qjs.h"
#include "host_android.h"

static InputState g_input;
static int g_needs_render;

void hak_attach(void) {
    jni_bridge_set_input(&g_input, &g_needs_render);
}

void hak_detach(void) {
    jni_bridge_set_input(NULL, NULL);
}

void hak_handle_key(int keycode, int scancode, int action, int meta) {
    jni_bridge_lock_input();
    input_handle_key(&g_input, keycode, scancode, action, meta);
    jni_bridge_unlock_input();
}

int hak_take_key(HakKey *out) {
    memset(out, 0, sizeof(*out));
    jni_bridge_lock_input();
    int has = (g_input.key && *g_input.key) || g_input.text_len > 0 || g_input.raw_text_len > 0;
    if (has) {
        if (g_input.key) snprintf(out->key, sizeof(out->key), "%s", g_input.key);
        snprintf(out->text, sizeof(out->text), "%s", g_input.text);
        /* rawText differs from text only when the IME sent DEL bytes or the
         * Alt layer rewrote a letter; "" means "same as text". */
        if (g_input.raw_text_len > 0 && strcmp(g_input.raw_text, g_input.text) != 0)
            snprintf(out->raw_text, sizeof(out->raw_text), "%s", g_input.raw_text);
        out->key_code = g_input.key_code;
        out->raw_key_code = g_input.raw_key_code ? g_input.raw_key_code : g_input.key_code;
        out->alt = g_input.alt;
        out->sym = g_input.sym;
        out->ctrl = g_input.ctrl;
        out->command = g_input.command;
    }
    out->alt_latched = g_input.alt_latched;
    out->sym_latched = g_input.sym_latched;
    out->ctrl_latched = g_input.ctrl_latched;
    out->command_latched = g_input.command_latched;
    input_reset_event(&g_input);
    jni_bridge_unlock_input();
    return has;
}

int hak_take_ime_pulse(void) {
    return jni_bridge_take_ime_pulse();
}

int hak_take_needs_render(void) {
    jni_bridge_lock_input();
    int v = g_needs_render;
    g_needs_render = 0;
    jni_bridge_unlock_input();
    return v;
}

void hak_screen_geometry(int out[12]) {
    JNIScreenGeometry g;
    memset(&g, 0, sizeof(g));
    jni_bridge_screen_geometry(&g);
    int v[12] = {
        g.safe_left, g.safe_top, g.safe_right, g.safe_bottom,
        g.cutout_left, g.cutout_top, g.cutout_right, g.cutout_bottom,
        g.radius_top_left, g.radius_top_right, g.radius_bottom_right, g.radius_bottom_left,
    };
    memcpy(out, v, sizeof(v));
}
