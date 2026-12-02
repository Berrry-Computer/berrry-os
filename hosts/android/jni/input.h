#ifndef INPUT_H
#define INPUT_H

#include <stdint.h>
#include <stddef.h>

/* Must hold a FULL widget id (make_widget_id caps at 256), never a prefix of
 * one. Ownership is decided by strcmp against that id. */
#define OWNER_ID_LEN 256

typedef struct {
    const char* key;
    int key_code;
    int raw_key_code;
    int alt;  // 1 if ALT modifier was held
    int sym;  // 1 if SYM modifier was held
    int command; // 1 if the raw command key modified this event
    int ctrl; // 1 if right-shift (treated as Ctrl) modified this event
    int alt_latched; // 1 if ALT was pressed and should modify the next non-shift key
    int sym_latched; // 1 if SYM was pressed and should modify the next key
    int command_latched; // 1 if raw command key (printed SYM) was pressed
    int ctrl_latched; // 1 if right-shift (Ctrl) was pressed and should modify the next key
    int ctrl_held; // 1 between right-shift DOWN and UP

    struct {
        int x, y;
        const char* type;
        int active;
        int down;       /* 1 while finger is held on screen */
        int down_x, down_y;  /* screen-absolute position of initial DOWN */
        /* Increments on every DOWN. down_x/down_y do NOT identify a gesture --
         * two taps in the same spot share them -- so anything asking "is this
         * still the finger I already handled?" must compare this instead. */
        int gesture_id;
    } touch;

    struct {
        const char* dir;
        int active;
    } swipe;

    struct {
        int start_x, start_y;   /* where the drag started */
        int x, y;               /* current drag position */
        int prev_x, prev_y;     /* preceding hardware sample (may be historical) */
        int64_t time_ms;        /* event-time clock, not render arrival time */
        int64_t prev_time_ms;
        int active;             /* currently dragging */
        int ended;              /* drag just ended this frame */
    } drag;

    char text[1024];
    int text_len;
    char raw_text[1024];
    int raw_text_len;
    /* onInput() sees only the text that arrived since the previous dispatch.
     * `text` accumulates for the whole render pulse (the legacy render-time
     * env.input.text contract), but a burst of keys before a render used to
     * hand the second dispatch "he" instead of "e". *_start is the suffix
     * offset used while building event objects for the current dispatch and
     * the render-time children that follow it; *_next_start is where the next
     * dispatch begins, advanced after each dispatch, not during it, so the
     * children rendered in this pulse still see the same suffix. */
    int event_text_start;
    int event_raw_text_start;
    int event_text_next_start;
    int event_raw_text_next_start;

    const char* hit;
    const char* pressed;       // hit zone under finger on DOWN
    char pressed_id[64];       // storage for pressed zone id
    /* Owner of the zone `hit` resolved to, captured from ABSOLUTE coordinates
     * at resolution time. js_env_render cannot recompute it: by the time a
     * child runs, touch coords have been translated into that child's space,
     * and ids cannot answer it because two children sharing a stdlib control
     * register the same id -- which is the collision itself. */
    char hit_owner[OWNER_ID_LEN];
    int hit_owner_valid;
    /* Set once the nav stack has popped for this pulse. Guards any later
     * dispatch in the same render-loop pulse from applying default Back twice. */
    int back_consumed;
} InputState;

/* Deepest env.render() nesting a zone's owner path records. Matches
 * MAX_WIDGET_DEPTH in engine/engine.h -- the two runtimes must
 * agree or hosts behave differently per platform. */
#define MAX_WIDGET_DEPTH 8
typedef struct {
    int x, y, w, h;
    char id[64];
    /* Which widget instance registered this zone -- the composition-stack top
     * when env.hitZone() was called, or "" for the nav-stack widget itself.
     * Recorded but not yet dispatched on. See docs/input-event-system.md. */
    char owner[OWNER_ID_LEN];
} HitZone;

#define MAX_HIT_ZONES 128

typedef int (*InputPresentHitTest)(void* context, int x, int y,
                                   char* hit, size_t hit_size,
                                   char* owner, size_t owner_size);

typedef struct {
    HitZone zones[MAX_HIT_ZONES];
    int count;
    int touch_start_x, touch_start_y;
    int64_t touch_start_time;
    /* Gesture target chosen once at DOWN from the frame the user could see.
     * Repaints may replace the zone list before MOVE/UP/CANCEL; those events
     * still belong to this owner, never whatever moved under the coordinate. */
    char gesture_hit[64];
    char gesture_owner[OWNER_ID_LEN];
    int gesture_owner_valid;
    /* Survives input_reset_event(), which clears only the current frame's
     * pulse. Without this gesture-lifetime latch, every stationary MOVE after
     * 500ms re-emits hold and UP emits it once more. */
    int gesture_hold_emitted;
    /* Live composition chain, pushed/popped around each env.render() child.
     * Empty means the nav-stack widget is drawing directly. */
    char widget_stack[MAX_WIDGET_DEPTH][OWNER_ID_LEN];
    int widget_depth;
} InputManager;

void input_reset_event(InputState* state);
void input_clear_hit_zones(InputManager* mgr);
void input_add_hit_zone(InputManager* mgr, int x, int y, int w, int h, const char* id);
const char* input_test_hit(InputManager* mgr, int x, int y);
/* Owner of the zone a point resolves to, or NULL. Same backward scan as
 * input_test_hit, so the two always agree on which zone wins. */
const char* input_test_hit_owner(InputManager* mgr, int x, int y);
void input_set_present_hit_test(InputManager* mgr, InputPresentHitTest callback,
                                void* context);

/* The gesture classifier is policy and lives in lib/_runtime.js (touch()).
 * The input layer reports raw phases through this hook and applies the
 * answer; host_android.c installs it when the JS context comes up.
 *   phase 0 DOWN (hit = zone at DOWN) -> gestureId
 *   phase 1 MOVE -> bits: 1 drag report, 2 drag started, 4 hold
 *   phase 2 UP   -> INPUT_GESTURE_* | dir << 4 | INPUT_GESTURE_CHECK_TARGET
 *   phase 3 CANCEL */
typedef int (*InputGestureKernel)(void* context, int phase, int x, int y,
                                  int64_t t_ms, const char* hit);
void input_set_gesture_kernel(InputGestureKernel fn, void* context);
enum {
    INPUT_GESTURE_NONE = 0, INPUT_GESTURE_TAP = 1, INPUT_GESTURE_HOLD = 2,
    INPUT_GESTURE_DRAGEND = 3, INPUT_GESTURE_SWIPE = 4, INPUT_GESTURE_RELEASE = 5,
    INPUT_GESTURE_CHECK_TARGET = 256
};
void input_push_widget(InputManager* mgr, const char* owner);
void input_pop_widget(InputManager* mgr);
void input_handle_key(InputState* state, int32_t keycode, int32_t scancode, int32_t action, int32_t meta);
void input_handle_touch(InputState* state, InputManager* mgr, int32_t action, float x, float y);
/* Private keycodes above Android's range for keys Android has no code for. */
#define VIBE_KEYCODE_UNDO       0x10001
#define VIBE_KEYCODE_REDO       0x10002
#define VIBE_KEYCODE_SELECT_ALL 0x10003
#define VIBE_KEYCODE_BACK_TAB   0x10004

const char* keycode_to_string(int32_t keycode);

#endif
