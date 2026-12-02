#include "input.h"
#include <string.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>
#include <android/input.h>
#include <android/keycodes.h>
#include <android/log.h>

#define TAG "VibeInput"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)


/* One app/input manager exists per process. Keep the PRESENT source outside
 * InputManager so adding it does not shift the hot-reload-stable VibeApp ABI. */
static InputPresentHitTest g_present_hit_test = NULL;
static void* g_present_hit_context = NULL;
static char g_resolved_hit[64];
static char g_resolved_owner[OWNER_ID_LEN];
static int g_gesture_from_present = 0;

static int64_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

/* Gesture thresholds and rules are not here: lib/_runtime.js touch() decides
 * (host_android.c configures this host's numbers). See input_set_gesture_kernel. */
static InputGestureKernel g_gesture_kernel = NULL;
static void* g_gesture_kernel_ctx = NULL;

void input_set_gesture_kernel(InputGestureKernel fn, void* context) {
    g_gesture_kernel = fn;
    g_gesture_kernel_ctx = context;
}

static int gesture_kernel(int phase, int x, int y, const char* hit) {
    if (!g_gesture_kernel) {
        static int warned = 0;
        if (!warned) { LOGI("touch: no gesture kernel (lib/_runtime.js) -- touch ignored"); warned = 1; }
        return 0;
    }
    return g_gesture_kernel(g_gesture_kernel_ctx, phase, x, y, now_ms(), hit);
}

static const char* const k_swipe_dirs[4] = { "left", "right", "up", "down" };

void input_reset_event(InputState* state) {
    state->key = NULL;
    state->key_code = 0;
    state->raw_key_code = 0;
    state->alt = 0;
    state->sym = 0;
    state->command = 0;
    state->ctrl = 0;
    state->text[0] = '\0';
    state->text_len = 0;
    state->raw_text[0] = '\0';
    state->raw_text_len = 0;
    state->event_text_start = 0;
    state->event_raw_text_start = 0;
    state->event_text_next_start = 0;
    state->event_raw_text_next_start = 0;
    state->touch.active = 0;
    state->touch.type = NULL;
    state->swipe.active = 0;
    state->swipe.dir = NULL;
    state->hit = NULL;
    state->hit_owner[0] = '\0';
    state->hit_owner_valid = 0;
    state->pressed = NULL;
    state->back_consumed = 0;
    state->drag.ended = 0;
    /* drag.active persists across frames — only reset on UP */
}

void input_clear_hit_zones(InputManager* mgr) {
    mgr->count = 0;
    /* Zones and the ownership chain are rebuilt together each frame, so a child
     * that threw mid-render cannot leak a stack entry into the next frame. */
    mgr->widget_depth = 0;
}

void input_push_widget(InputManager* mgr, const char* owner) {
    if (!mgr || mgr->widget_depth >= MAX_WIDGET_DEPTH) return;
    snprintf(mgr->widget_stack[mgr->widget_depth], OWNER_ID_LEN, "%s", owner ? owner : "");
    mgr->widget_depth++;
}

void input_pop_widget(InputManager* mgr) {
    if (mgr && mgr->widget_depth > 0) mgr->widget_depth--;
}

static const char* input_widget_stack_top(InputManager* mgr) {
    return (mgr && mgr->widget_depth > 0) ? mgr->widget_stack[mgr->widget_depth - 1] : "";
}

void input_add_hit_zone(InputManager* mgr, int x, int y, int w, int h, const char* id) {
    if (mgr->count >= MAX_HIT_ZONES) return;
    HitZone* z = &mgr->zones[mgr->count++];
    z->x = x; z->y = y; z->w = w; z->h = h;
    strncpy(z->id, id, 63);
    z->id[63] = '\0';
    snprintf(z->owner, sizeof(z->owner), "%s", input_widget_stack_top(mgr));
}

void input_set_present_hit_test(InputManager* mgr, InputPresentHitTest callback,
                                void* context) {
    (void)mgr;
    g_present_hit_test = callback;
    g_present_hit_context = context;
}

static int input_resolve_present(InputManager* mgr, int x, int y) {
    (void)mgr;
    if (!g_present_hit_test) return 0;
    g_resolved_hit[0] = '\0';
    g_resolved_owner[0] = '\0';
    return g_present_hit_test(g_present_hit_context, x, y,
                              g_resolved_hit, sizeof(g_resolved_hit),
                              g_resolved_owner, sizeof(g_resolved_owner));
}

const char* input_test_hit(InputManager* mgr, int x, int y) {
    if (input_resolve_present(mgr, x, y)) return g_resolved_hit;
    for (int i = mgr->count - 1; i >= 0; i--) {
        HitZone* z = &mgr->zones[i];
        if (x >= z->x && x < z->x + z->w && y >= z->y && y < z->y + z->h) {
            return z->id;
        }
    }
    return NULL;
}

const char* input_test_hit_owner(InputManager* mgr, int x, int y) {
    if (input_resolve_present(mgr, x, y)) return g_resolved_owner;
    for (int i = mgr->count - 1; i >= 0; i--) {
        HitZone* z = &mgr->zones[i];
        if (x >= z->x && x < z->x + z->w && y >= z->y && y < z->y + z->h) {
            return z->owner;
        }
    }
    return NULL;
}

static void input_lock_gesture_target(InputManager* mgr, int x, int y) {
    g_gesture_from_present = input_resolve_present(mgr, x, y);
    const char* hit = g_gesture_from_present ? g_resolved_hit
                                             : input_test_hit(mgr, x, y);
    const char* owner = g_gesture_from_present ? g_resolved_owner
                      : hit ? input_test_hit_owner(mgr, x, y) : NULL;
    snprintf(mgr->gesture_hit, sizeof(mgr->gesture_hit), "%s", hit ? hit : "");
    snprintf(mgr->gesture_owner, sizeof(mgr->gesture_owner), "%s", owner ? owner : "");
    /* A positional gesture always has a routing answer. Bare space and a zone
     * registered by the nav top both address the nav top (empty owner); they
     * must not fall back to broadcasting through every embedded child. */
    mgr->gesture_owner_valid = 1;
}

static void input_address_locked_gesture(InputState* state, InputManager* mgr,
                                         int soft_key_is_keystroke) {
    int soft_key = mgr->gesture_hit[0] &&
                   strncmp(mgr->gesture_hit, "kbd:", 4) == 0;
    state->hit_owner_valid = mgr->gesture_owner_valid &&
                             !(soft_key_is_keystroke && soft_key);
    snprintf(state->hit_owner, sizeof(state->hit_owner), "%s",
             state->hit_owner_valid ? mgr->gesture_owner : "");
}

static void input_set_locked_pressed(InputState* state, InputManager* mgr) {
    if (!mgr->gesture_hit[0]) {
        state->pressed = NULL;
        return;
    }
    snprintf(state->pressed_id, sizeof(state->pressed_id), "%s", mgr->gesture_hit);
    state->pressed = state->pressed_id;
}

/* A repaint while the finger is held may move a different zone -- including a
 * sibling with the SAME stdlib id -- under the DOWN coordinate. Compare both
 * identity fields. A changed target revokes the gesture and sends cancel to
 * the owner captured at DOWN; it never activates the replacement. */
static int input_gesture_target_changed(InputManager* mgr) {
    /* A retained layer is allowed to keep moving after DOWN. Its stream owner
     * was intentionally locked from the PRESENT frame the user touched; asking
     * whether the original coordinate still contains it would cancel almost
     * every real animated tap before UP. */
    if (g_gesture_from_present) return 0;
    const char* hit = input_test_hit(mgr, mgr->touch_start_x, mgr->touch_start_y);
    const char* owner = hit ? input_test_hit_owner(mgr, mgr->touch_start_x,
                                                   mgr->touch_start_y) : NULL;
    if (strcmp(mgr->gesture_hit, hit ? hit : "") != 0) return 1;
    if (mgr->gesture_hit[0] &&
        strcmp(mgr->gesture_owner, owner ? owner : "") != 0) return 1;
    return 0;
}

const char* keycode_to_string(int32_t keycode) {
    switch (keycode) {
        case AKEYCODE_A: return "a"; case AKEYCODE_B: return "b";
        case AKEYCODE_C: return "c"; case AKEYCODE_D: return "d";
        case AKEYCODE_E: return "e"; case AKEYCODE_F: return "f";
        case AKEYCODE_G: return "g"; case AKEYCODE_H: return "h";
        case AKEYCODE_I: return "i"; case AKEYCODE_J: return "j";
        case AKEYCODE_K: return "k"; case AKEYCODE_L: return "l";
        case AKEYCODE_M: return "m"; case AKEYCODE_N: return "n";
        case AKEYCODE_O: return "o"; case AKEYCODE_P: return "p";
        case AKEYCODE_Q: return "q"; case AKEYCODE_R: return "r";
        case AKEYCODE_S: return "s"; case AKEYCODE_T: return "t";
        case AKEYCODE_U: return "u"; case AKEYCODE_V: return "v";
        case AKEYCODE_W: return "w"; case AKEYCODE_X: return "x";
        case AKEYCODE_Y: return "y"; case AKEYCODE_Z: return "z";
        case AKEYCODE_0: return "0"; case AKEYCODE_1: return "1";
        case AKEYCODE_2: return "2"; case AKEYCODE_3: return "3";
        case AKEYCODE_4: return "4"; case AKEYCODE_5: return "5";
        case AKEYCODE_6: return "6"; case AKEYCODE_7: return "7";
        case AKEYCODE_8: return "8"; case AKEYCODE_9: return "9";
        case AKEYCODE_NUMPAD_0: return "0"; case AKEYCODE_NUMPAD_1: return "1";
        case AKEYCODE_NUMPAD_2: return "2"; case AKEYCODE_NUMPAD_3: return "3";
        case AKEYCODE_NUMPAD_4: return "4"; case AKEYCODE_NUMPAD_5: return "5";
        case AKEYCODE_NUMPAD_6: return "6"; case AKEYCODE_NUMPAD_7: return "7";
        case AKEYCODE_NUMPAD_8: return "8"; case AKEYCODE_NUMPAD_9: return "9";
        case AKEYCODE_SPACE: return " ";
        case AKEYCODE_ENTER: return "Enter";
        case AKEYCODE_DEL: return "Backspace";
        case AKEYCODE_TAB: return "Tab";
        case AKEYCODE_CUT: return "Cut";
        case AKEYCODE_COPY: return "Copy";
        case AKEYCODE_PASTE: return "Paste";
        /* No Android keycode exists for these; the keyboard accessory bar
         * (VibeNativeActivity.KEY_*) sends them through nativeOnImeKey. */
        case VIBE_KEYCODE_UNDO: return "Undo";
        case VIBE_KEYCODE_REDO: return "Redo";
        case VIBE_KEYCODE_SELECT_ALL: return "SelectAll";
        case VIBE_KEYCODE_BACK_TAB: return "BackTab";
        case AKEYCODE_ESCAPE: return "Escape";
        case AKEYCODE_DPAD_UP: return "ArrowUp";
        case AKEYCODE_DPAD_DOWN: return "ArrowDown";
        case AKEYCODE_DPAD_LEFT: return "ArrowLeft";
        case AKEYCODE_DPAD_RIGHT: return "ArrowRight";
        case AKEYCODE_PAGE_UP: return "PageUp";
        case AKEYCODE_PAGE_DOWN: return "PageDown";
        case AKEYCODE_BACK: return "Back";
        case AKEYCODE_VOLUME_UP: return "VolumeUp";
        case AKEYCODE_VOLUME_DOWN: return "VolumeDown";
        case AKEYCODE_PERIOD: return ".";
        case AKEYCODE_COMMA: return ",";
        case AKEYCODE_SEMICOLON: return ";";
        case AKEYCODE_APOSTROPHE: return "'";
        case AKEYCODE_SLASH: return "/";
        case AKEYCODE_MINUS: return "-";
        case AKEYCODE_EQUALS: return "=";
        case AKEYCODE_LEFT_BRACKET: return "[";
        case AKEYCODE_RIGHT_BRACKET: return "]";
        case AKEYCODE_BACKSLASH: return "\\";
        case AKEYCODE_AT: return "@";
        case AKEYCODE_PLUS: return "+";
        case AKEYCODE_STAR: return "*";
        case AKEYCODE_POUND: return "#";
        case AKEYCODE_SHIFT_LEFT: return "Shift";
        case AKEYCODE_SHIFT_RIGHT: return "Ctrl";
        case AKEYCODE_ALT_LEFT: return "Alt";
        case AKEYCODE_ALT_RIGHT: return "Alt";
        case AKEYCODE_SYM: return "Sym";
        case AKEYCODE_CTRL_LEFT: return "Ctrl";
        case AKEYCODE_CTRL_RIGHT: return "Ctrl";
        case AKEYCODE_FUNCTION: return "Fn";
        case AKEYCODE_FORWARD_DEL: return "Delete";
        case AKEYCODE_NUMPAD_MULTIPLY: return "*";
        case AKEYCODE_NUMPAD_DOT: return ".";
        case AKEYCODE_NUMPAD_SUBTRACT: return "-";
        case AKEYCODE_NUMPAD_ADD: return "+";
        case AKEYCODE_NUMPAD_ENTER: return "Enter";
        case 666: return "0";   /* EM key — Minimal Phone's dedicated 0 key */
        case 667: return ".";   /* MIC key — Minimal Phone's dedicated dot key */
        default: return NULL;
    }
}

/* Alt-layer character map for Minimal Phone (aw9523b-key.kcm) */
static const char* alt_char_for_keycode(int32_t keycode) {
    switch (keycode) {
        case AKEYCODE_A: return "@"; case AKEYCODE_B: return "%";
        case AKEYCODE_C: return "9"; case AKEYCODE_D: return "5";
        case AKEYCODE_E: return "2"; case AKEYCODE_F: return "6";
        case AKEYCODE_G: return "="; case AKEYCODE_H: return ":";
        case AKEYCODE_I: return "!"; case AKEYCODE_J: return ";";
        case AKEYCODE_K: return "'"; case AKEYCODE_L: return "\"";
        case AKEYCODE_M: return ","; case AKEYCODE_N: return "?";
        case AKEYCODE_O: return "#"; case AKEYCODE_P: return "$";
        case AKEYCODE_Q: return "&"; case AKEYCODE_R: return "3";
        case AKEYCODE_S: return "4"; case AKEYCODE_T: return "_";
        case AKEYCODE_U: return "+"; case AKEYCODE_V: return "*";
        case AKEYCODE_W: return "1"; case AKEYCODE_X: return "8";
        case AKEYCODE_Y: return "-"; case AKEYCODE_Z: return "7";
        default: return NULL;
    }
}

/* Shifted-symbol layer — the Minimal Phone kernel synthesises Shift_LEFT +
 * symbol for several Alt+letter combos (e.g. Alt+N arrives as Shift_LEFT + / → "?").
 * Right-shift is repurposed as Ctrl, so this only fires on SHIFT_LEFT_ON. */
static const char* shift_char_for_keycode(int32_t keycode) {
    switch (keycode) {
        case AKEYCODE_SLASH:         return "?";
        case AKEYCODE_1:             return "!";
        case AKEYCODE_2:             return "@";
        case AKEYCODE_3:             return "#";
        case AKEYCODE_4:             return "$";
        case AKEYCODE_5:             return "%";
        case AKEYCODE_6:             return "^";
        case AKEYCODE_7:             return "&";
        case AKEYCODE_8:             return "*";
        case AKEYCODE_9:             return "(";
        case AKEYCODE_0:             return ")";
        case AKEYCODE_MINUS:         return "_";
        case AKEYCODE_EQUALS:        return "+";
        case AKEYCODE_LEFT_BRACKET:  return "{";
        case AKEYCODE_RIGHT_BRACKET: return "}";
        case AKEYCODE_BACKSLASH:     return "|";
        case AKEYCODE_SEMICOLON:     return ":";
        case AKEYCODE_APOSTROPHE:    return "\"";
        case AKEYCODE_COMMA:         return "<";
        case AKEYCODE_PERIOD:        return ">";
        case AKEYCODE_GRAVE:         return "~";
        default: return NULL;
    }
}

static int is_ctrl_key(int32_t keycode, int32_t scancode) {
    return keycode == AKEYCODE_SHIFT_RIGHT || scancode == 54;
}

void input_handle_key(InputState* state, int32_t keycode, int32_t scancode, int32_t action, int32_t meta) {
    /* The IME (Gboard, Minimal Keyboard) re-injects letters typed under
     * right-shift with left-shift meta, so AMETA_SHIFT_RIGHT_ON is gone and
     * the one-shot latch covered only the first chord: RS held + N, N sent
     * ^N then Shift+N. Track the key itself. No shift bit at all means it
     * cannot be down, which clears a held state whose UP got lost. */
    if (is_ctrl_key(keycode, scancode)) state->ctrl_held = action == AKEY_EVENT_ACTION_DOWN;
    if (action != AKEY_EVENT_ACTION_DOWN) return;
    if (!(meta & AMETA_SHIFT_ON)) state->ctrl_held = 0;

    LOGI("key down raw: keycode=%d scancode=%d meta=0x%x", keycode, scancode, meta);
    state->raw_key_code = scancode;

    if (scancode == 667 ||
        keycode == AKEYCODE_VOICE_ASSIST ||
        keycode == AKEYCODE_ASSIST ||
        keycode == AKEYCODE_SEARCH) {
        keycode = AKEYCODE_PERIOD;
    }

    int alt = (meta & AMETA_ALT_ON) != 0;
    /* Do not trust AMETA_SYM_ON as a terminal shortcut modifier. On the
     * Minimal Phone, Alt-layer key events can carry this legacy bit (e.g.
     * Alt+V), which made normal symbol typing look like SYM+V paste. Real SYM
     * support is handled by the KEYCODE_SYM/scancode-249 latch paths below. */
    int sym = 0;
    /* Right shift acts as Ctrl on the Minimal Phone keyboard */
    int ctrl_meta = (meta & AMETA_SHIFT_RIGHT_ON) != 0 || is_ctrl_key(keycode, scancode) ||
                    state->ctrl_held;
    state->alt = alt;
    state->sym = sym;
    state->command = 0;
    state->ctrl = ctrl_meta;

    if (keycode == AKEYCODE_ALT_LEFT || keycode == AKEYCODE_ALT_RIGHT) {
        state->key = "Alt";
        state->key_code = keycode;
        state->alt = 1;
        state->alt_latched = 1;
        LOGI("key: code=%d name=Alt latched=1 meta=0x%x", keycode, meta);
        return;
    }

    if (scancode == 249) {
        state->key = "Command";
        state->key_code = keycode;
        state->command = 1;
        state->command_latched = 1;
        LOGI("key: keycode=%d scancode=%d name=Command latched=1 meta=0x%x",
             keycode, scancode, meta);
        return;
    }

    if (keycode == AKEYCODE_SYM) {
        state->key = "Sym";
        state->key_code = keycode;
        state->sym = 1;
        state->sym_latched = 1;
        LOGI("key: code=%d name=Sym latched=1 meta=0x%x", keycode, meta);
        return;
    }

    if (is_ctrl_key(keycode, scancode)) {
        state->key = "Ctrl";
        state->key_code = AKEYCODE_SHIFT_RIGHT;
        state->ctrl = 1;
        state->ctrl_latched = 1;
        LOGI("key: code=%d name=Ctrl latched=1 meta=0x%x", keycode, meta);
        return;
    }

    if (keycode == AKEYCODE_SHIFT_LEFT) {
        if (state->alt_latched) state->alt = 1;
    }

    if (!state->alt && state->alt_latched &&
        keycode != AKEYCODE_SHIFT_LEFT && !is_ctrl_key(keycode, scancode)) {
        state->alt = 1;
    }
    if (!state->sym && state->sym_latched) {
        state->sym = 1;
    }
    if (state->command_latched) {
        state->command = 1;
    }
    if (!state->ctrl && state->ctrl_latched &&
        keycode != AKEYCODE_SHIFT_LEFT) {
        state->ctrl = 1;
    }

    int effective_alt = state->alt;
    int effective_sym = state->sym;

    const char* name = keycode_to_string(keycode);
    state->key = name;
    state->key_code = keycode;

    /* Resolve character. The kernel/keychars file on the Minimal Phone often
     * pre-resolves Alt+letter to a different keycode (Alt+W → AKEYCODE_1) or
     * synthesises Shift_LEFT + symbol (Alt+N → Shift_LEFT + /). So:
     *   1. if ALT held, try the alt-layer table (legacy / bare-letter path),
     *   2. else if Shift_LEFT held, try the shift-symbol table,
     *   3. fall back to `name` from keycode_to_string (OS-resolved char). */
    int shift = (meta & AMETA_SHIFT_ON) != 0;
    int meta_shift_left = (meta & AMETA_SHIFT_LEFT_ON) != 0;
    const char* ch = NULL;
    if (effective_alt) ch = alt_char_for_keycode(keycode);
    if (!ch && meta_shift_left) ch = shift_char_for_keycode(keycode);
    if (!ch) ch = name;

    LOGI("key: keycode=%d scancode=%d name=%s alt=%d sym=%d command=%d ctrl=%d shift=%d ch=%s meta=0x%x",
         keycode, scancode, name ? name : "(null)", effective_alt, effective_sym,
         state->command, state->ctrl, shift, ch ? ch : "(null)", meta);

    if (state->alt_latched &&
        keycode != AKEYCODE_SHIFT_LEFT && !is_ctrl_key(keycode, scancode)) {
        LOGI("key: consumed latched ALT for keycode=%d scancode=%d name=%s",
             keycode, scancode, name ? name : "(null)");
        state->alt_latched = 0;
    }
    if (state->sym_latched) {
        LOGI("key: consumed latched SYM for keycode=%d scancode=%d name=%s",
             keycode, scancode, name ? name : "(null)");
        state->sym_latched = 0;
    }
    if (state->command_latched) {
        LOGI("key: consumed latched COMMAND for keycode=%d scancode=%d name=%s",
             keycode, scancode, name ? name : "(null)");
        state->command_latched = 0;
    }
    if (state->ctrl_latched && keycode != AKEYCODE_SHIFT_LEFT && !is_ctrl_key(keycode, scancode)) {
        LOGI("key: consumed latched CTRL for keycode=%d scancode=%d name=%s",
             keycode, scancode, name ? name : "(null)");
        state->ctrl_latched = 0;
    }

    /* Append printable chars to per-frame text buffer.
     * Skip when Ctrl (right-shift) is held — those are control chords, not text. */
    if (!state->ctrl && ch && strlen(ch) == 1 && state->text_len < 1023) {
        char c = ch[0];
        /* Right-shift is reused as Ctrl, so only left-shift produces uppercase */
        int left_shift = (meta & AMETA_SHIFT_LEFT_ON) != 0;
        if (left_shift && c >= 'a' && c <= 'z') c = c - 'a' + 'A';
        state->text[state->text_len++] = c;
        state->text[state->text_len] = '\0';
        if (state->raw_text_len < 1023) {
            state->raw_text[state->raw_text_len++] = c;
            state->raw_text[state->raw_text_len] = '\0';
        }
    }
}

void input_handle_touch(InputState* state, InputManager* mgr, int32_t action, float x, float y) {
    int ix = (int)x;
    int iy = (int)y;

    switch (action) {
        case AMOTION_EVENT_ACTION_DOWN: {
            mgr->touch_start_x = ix;
            mgr->touch_start_y = iy;
            mgr->touch_start_time = now_ms();
            mgr->gesture_hold_emitted = 0;
            state->touch.down = 1;
            state->touch.down_x = ix;
            state->touch.down_y = iy;
            input_lock_gesture_target(mgr, ix, iy);
            input_set_locked_pressed(state, mgr);
            input_address_locked_gesture(state, mgr, 0);
            state->touch.gesture_id = gesture_kernel(0, ix, iy, mgr->gesture_hit);
            LOGI("touch DOWN: x=%d y=%d zone=%s owner=%s gesture=%d", ix, iy,
                 mgr->gesture_hit[0] ? mgr->gesture_hit : "(none)",
                 mgr->gesture_owner[0] ? mgr->gesture_owner : "(top)",
                 state->touch.gesture_id);
            break;
        }

        case AMOTION_EVENT_ACTION_UP: {
            state->touch.down = 0;
            int r = gesture_kernel(2, ix, iy, NULL);
            int code = r & 15;
            const char* start_hit = mgr->gesture_hit[0] ? mgr->gesture_hit : NULL;

            if (code == INPUT_GESTURE_SWIPE) {
                state->swipe.active = 1;
                state->swipe.dir = k_swipe_dirs[(r >> 4) & 3];
                input_address_locked_gesture(state, mgr, 0);
                input_set_locked_pressed(state, mgr);
                /* consume any in-flight drag silently */
                state->drag.active = 0;
            } else if (code == INPUT_GESTURE_TAP || code == INPUT_GESTURE_HOLD) {
                state->touch.x = ix;
                state->touch.y = iy;
                if ((r & INPUT_GESTURE_CHECK_TARGET) && input_gesture_target_changed(mgr)) {
                    state->touch.active = 0;
                    state->touch.type = "cancel";
                    state->hit = NULL;
                    state->pressed = NULL;
                    input_address_locked_gesture(state, mgr, 0);
                } else {
                    state->touch.active = 1;
                    state->touch.type = code == INPUT_GESTURE_HOLD ? "hold" : "tap";
                    state->hit = start_hit;
                    input_set_locked_pressed(state, mgr);
                    /* A soft-key tap is a keystroke addressed by focus, not by
                     * the keyboard widget's zone. Its DOWN feedback was still
                     * routed to the keyboard through the locked owner. */
                    input_address_locked_gesture(state, mgr, 1);
                }
                state->drag.active = 0;
            } else if (code == INPUT_GESTURE_RELEASE) {
                /* The semantic hold was already delivered on MOVE. UP is only
                 * the physical release. If MOVE and UP were batched before a
                 * render, however, touch.active is still the undelivered hold
                 * pulse: preserve it for that render. */
                state->touch.x = ix;
                state->touch.y = iy;
                int hold_pending = state->touch.active && state->touch.type &&
                                   strcmp(state->touch.type, "hold") == 0;
                if (!hold_pending) {
                    state->touch.active = 0;
                    state->touch.type = NULL;
                    state->hit = NULL;
                    state->pressed = NULL;
                    input_address_locked_gesture(state, mgr, 0);
                }
                state->drag.active = 0;
            } else if (code == INPUT_GESTURE_DRAGEND) {
                state->drag.start_x = mgr->touch_start_x;
                state->drag.start_y = mgr->touch_start_y;
                state->drag.x = ix;
                state->drag.y = iy;
                state->drag.active = 0;
                state->drag.ended = 1;
                input_set_locked_pressed(state, mgr);
                input_address_locked_gesture(state, mgr, 0);
            } else {
                state->drag.active = 0;
            }
            LOGI("touch UP: dx=%d dy=%d dur=%lldms -> %s%s%s hit=%s",
                 ix - mgr->touch_start_x, iy - mgr->touch_start_y,
                 (long long)(now_ms() - mgr->touch_start_time),
                 code == INPUT_GESTURE_SWIPE ? "swipe" :
                 code == INPUT_GESTURE_DRAGEND ? "drag_end" :
                 code == INPUT_GESTURE_RELEASE ? "release" :
                 state->touch.type ? state->touch.type : "none",
                 code == INPUT_GESTURE_SWIPE ? " " : "",
                 code == INPUT_GESTURE_SWIPE ? state->swipe.dir : "",
                 state->hit ? state->hit : "(none)");
            break;
        }

        case AMOTION_EVENT_ACTION_MOVE: {
            input_set_locked_pressed(state, mgr);
            input_address_locked_gesture(state, mgr, 0);
            int bits = gesture_kernel(1, ix, iy, NULL);

            /* A hold is reported while the finger is still down. The latch is
             * gesture state, not frame state: input_reset_event() deliberately
             * clears touch.active after each render. */
            if (bits & 4) {
                state->touch.x = mgr->touch_start_x;
                state->touch.y = mgr->touch_start_y;
                state->touch.active = 1;
                state->touch.type = "hold";
                mgr->gesture_hold_emitted = 1;
            }
            if (bits & 2) {
                state->drag.active = 1;
                state->drag.start_x = mgr->touch_start_x;
                state->drag.start_y = mgr->touch_start_y;
                LOGI("touch MOVE: drag started dx=%d dy=%d",
                     ix - mgr->touch_start_x, iy - mgr->touch_start_y);
            }
            if (state->drag.active && (bits & 1)) {
                state->drag.x = ix;
                state->drag.y = iy;
            }
            break;
        }

        case AMOTION_EVENT_ACTION_CANCEL: {
            (void)gesture_kernel(3, ix, iy, NULL);
            state->touch.down = 0;
            state->touch.x = ix;
            state->touch.y = iy;
            state->touch.active = 0;
            state->touch.type = "cancel";
            state->hit = NULL;
            state->pressed = NULL;
            state->drag.active = 0;
            state->drag.ended = 0;
            input_address_locked_gesture(state, mgr, 0);
            LOGI("touch CANCEL: x=%d y=%d owner=%s", ix, iy,
                 mgr->gesture_owner[0] ? mgr->gesture_owner : "(top)");
            break;
        }
    }
}
