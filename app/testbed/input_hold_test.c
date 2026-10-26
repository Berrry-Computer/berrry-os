#include "input.h"

#include <android/input.h>
#include <android/keycodes.h>
#include <assert.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* input.c logs through liblog on Android. The host state-machine test does not
 * need the messages, only a link-compatible sink. */
int __android_log_print(int priority, const char* tag, const char* format, ...) {
    (void)priority;
    (void)tag;
    (void)format;
    return 0;
}

/* Since d2c0bc59 the classifier is policy in lib/_runtime.js touch(); input.c
 * only reports raw phases through input_set_gesture_kernel() and applies the
 * answer, and with no kernel installed it ignores touch. This is a C port of
 * touch() with the Android numbers (host_android.c android_gestures()), so
 * the test checks what C still owns: applying DOWN/MOVE/UP answers to
 * InputState (one hold per gesture, a batched MOVE+UP keeps the undelivered
 * hold, a soft key commits at UP). Keep it in step with _runtime.js. */
enum { DRAG_START = 10, DRAG_STEP = 0, TAP_SLOP = 25, KEY_SLOP = 25,
       SWIPE_MIN = 50, FLING_MS = 300, HOLD_MS = 500, HOLD_SLOP = 20 };

static struct {
    int down, drag, held, id, x0, y0, rx, ry;
    int64_t t0;
    char hit[64];
} G;
/* Added to the wall clock the kernel is handed: a test "waits" by raising it. */
static int64_t g_skew;

static int swipe_dir(int dx, int dy) {
    int adx = abs(dx), ady = abs(dy);
    if (adx < SWIPE_MIN && ady < SWIPE_MIN) return -1;
    if (adx >= ady) return dx < 0 ? 0 : 1;
    return dy < 0 ? 2 : 3;
}

static int stub_kernel(void* ctx, int phase, int x, int y, int64_t t_ms,
                       const char* hit) {
    (void)ctx;
    int64_t t = t_ms + g_skew;
    if (phase == 0) {
        G.down = 1; G.x0 = x; G.y0 = y; G.t0 = t;
        snprintf(G.hit, sizeof(G.hit), "%s", hit ? hit : "");
        G.drag = 0; G.held = 0; G.rx = x; G.ry = y;
        return ++G.id;
    }
    if (phase == 3) { G.down = 0; G.drag = 0; return 0; }
    if (!G.down) return 0;
    int dx = x - G.x0, dy = y - G.y0, adx = abs(dx), ady = abs(dy);
    int64_t dt = t - G.t0;
    int kbd = strncmp(G.hit, "kbd:", 4) == 0;
    int joy = strcmp(G.hit, "kbd:joy") == 0;
    if (phase == 1) {
        int bits = 0;
        if (!G.held && !kbd && dt >= HOLD_MS && adx < HOLD_SLOP && ady < HOLD_SLOP) {
            G.held = 1;
            bits |= 4;
        }
        if (!G.drag && (!kbd || joy) && (adx > DRAG_START || ady > DRAG_START)) {
            G.drag = 1; G.rx = G.x0; G.ry = G.y0;
            bits |= 2;
        }
        if (G.drag && (DRAG_STEP <= 0 || abs(x - G.rx) > DRAG_STEP ||
                       abs(y - G.ry) > DRAG_STEP)) {
            G.rx = x; G.ry = y;
            bits |= 1;
        }
        return bits;
    }
    G.down = 0; G.drag = 0;
    int dir = swipe_dir(dx, dy);
    if (dir >= 0 && dt < FLING_MS && !joy) return INPUT_GESTURE_SWIPE | (dir << 4);
    int kind = dt >= HOLD_MS ? INPUT_GESTURE_HOLD : INPUT_GESTURE_TAP;
    if (kbd && !joy && adx < KEY_SLOP && ady < KEY_SLOP) return kind;
    if (adx < TAP_SLOP && ady < TAP_SLOP) {
        if (G.held) return INPUT_GESTURE_RELEASE;
        return kind | INPUT_GESTURE_CHECK_TARGET;
    }
    return INPUT_GESTURE_DRAGEND;
}

static int is_hold(const InputState* input) {
    return input->touch.active && input->touch.type &&
           strcmp(input->touch.type, "hold") == 0;
}

static void begin_long_press(InputState* input, InputManager* mgr,
                             const char* zone) {
    memset(input, 0, sizeof(*input));
    memset(mgr, 0, sizeof(*mgr));
    input_set_gesture_kernel(stub_kernel, NULL);
    g_skew = 0;
    input_add_hit_zone(mgr, 0, 0, 100, 100, zone);
    input_handle_touch(input, mgr, AMOTION_EVENT_ACTION_DOWN, 50, 50);
    /* Deterministically exceed the hold threshold without sleeping. */
    g_skew = 1000;
}

static void test_move_and_up_emit_one_hold(void) {
    InputState input;
    InputManager mgr;
    int holds = 0;

    begin_long_press(&input, &mgr, "ordinary");
    input_handle_touch(&input, &mgr, AMOTION_EVENT_ACTION_MOVE, 50, 50);
    holds += is_hold(&input);

    input_reset_event(&input);
    input_handle_touch(&input, &mgr, AMOTION_EVENT_ACTION_MOVE, 51, 50);
    holds += is_hold(&input);

    input_reset_event(&input);
    input_handle_touch(&input, &mgr, AMOTION_EVENT_ACTION_MOVE, 50, 51);
    holds += is_hold(&input);

    input_reset_event(&input);
    input_handle_touch(&input, &mgr, AMOTION_EVENT_ACTION_UP, 50, 50);
    holds += is_hold(&input);

    assert(holds == 1);
    assert(input.touch.down == 0);
    assert(input.touch.active == 0);
    assert(input.touch.type == NULL);
}

static void test_up_only_still_emits_hold(void) {
    InputState input;
    InputManager mgr;

    begin_long_press(&input, &mgr, "ordinary");
    input_reset_event(&input);
    input_handle_touch(&input, &mgr, AMOTION_EVENT_ACTION_UP, 50, 50);

    assert(is_hold(&input));
    assert(input.hit && strcmp(input.hit, "ordinary") == 0);
}

static void test_batched_move_and_up_preserve_pending_hold(void) {
    InputState input;
    InputManager mgr;

    begin_long_press(&input, &mgr, "ordinary");
    input_reset_event(&input);
    input_handle_touch(&input, &mgr, AMOTION_EVENT_ACTION_MOVE, 50, 50);
    assert(is_hold(&input));

    /* No render/reset between these two native events. */
    input_handle_touch(&input, &mgr, AMOTION_EVENT_ACTION_UP, 50, 50);
    assert(is_hold(&input));
    assert(input.touch.down == 0);
}

static void test_soft_key_commits_once_at_up(void) {
    InputState input;
    InputManager mgr;
    int holds = 0;

    begin_long_press(&input, &mgr, "kbd:z");
    input_handle_touch(&input, &mgr, AMOTION_EVENT_ACTION_MOVE, 50, 50);
    holds += is_hold(&input);
    input_reset_event(&input);
    input_handle_touch(&input, &mgr, AMOTION_EVENT_ACTION_MOVE, 51, 50);
    holds += is_hold(&input);
    input_reset_event(&input);
    input_handle_touch(&input, &mgr, AMOTION_EVENT_ACTION_UP, 50, 50);
    holds += is_hold(&input);

    assert(holds == 1);
    assert(input.hit && strcmp(input.hit, "kbd:z") == 0);
}

static void test_alt_layer_does_not_fake_sym_modifier(void) {
    InputState input;

    memset(&input, 0, sizeof(input));
    input_handle_key(&input, AKEYCODE_ALT_LEFT, 0, AKEY_EVENT_ACTION_DOWN, 0);
    assert(input.alt_latched == 1);

    input_reset_event(&input);
    input.alt_latched = 1;
    input_handle_key(&input, AKEYCODE_V, 47, AKEY_EVENT_ACTION_DOWN, AMETA_SYM_ON);

    assert(input.alt == 1);
    assert(input.sym == 0);
    assert(input.command == 0);
    assert(input.ctrl == 0);
    assert(input.key_code == AKEYCODE_V);
    assert(strcmp(input.text, "*") == 0);
}

int main(void) {
    test_move_and_up_emit_one_hold();
    test_up_only_still_emits_hold();
    test_batched_move_and_up_preserve_pending_hold();
    test_soft_key_commits_once_at_up();
    test_alt_layer_does_not_fake_sym_modifier();
    puts("input hold: exactly-once contract holds");
    return 0;
}
