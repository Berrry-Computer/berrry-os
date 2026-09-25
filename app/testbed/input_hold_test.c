#include "input.h"

#include <android/input.h>
#include <android/keycodes.h>
#include <assert.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>

/* input.c logs through liblog on Android. The host state-machine test does not
 * need the messages, only a link-compatible sink. */
int __android_log_print(int priority, const char* tag, const char* format, ...) {
    (void)priority;
    (void)tag;
    (void)format;
    return 0;
}

static int is_hold(const InputState* input) {
    return input->touch.active && input->touch.type &&
           strcmp(input->touch.type, "hold") == 0;
}

static void begin_long_press(InputState* input, InputManager* mgr,
                             const char* zone) {
    memset(input, 0, sizeof(*input));
    memset(mgr, 0, sizeof(*mgr));
    input_add_hit_zone(mgr, 0, 0, 100, 100, zone);
    input_handle_touch(input, mgr, AMOTION_EVENT_ACTION_DOWN, 50, 50);
    /* Deterministically exceed the threshold without sleeping. */
    mgr->touch_start_time = 0;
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
