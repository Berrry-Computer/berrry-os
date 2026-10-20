/* engine/input.c -- Hit zones, gesture targets, keyboard focus, input event batches and dispatch (tap/hold/swipe/drag/key, bubbling, default Back).
 * Part of the Berrry widget engine; see docs/architecture.md. */
#include "engine.h"

static const char *widget_stack_top(Runner *r);
static const char *hit_zone_owner_at(Runner *r, int x, int y);
static const char *hit_zone_owner_for_id(Runner *r, const char *id);
static const char *hit_zone_at(Runner *r, int x, int y);
static int is_keyboard_hit_id(const char *hit);
static int event_is_key_only(const char *hit, int touch_active);
static void focus_update_from_touch(Runner *r, const char *hit, int touch_active, int x, int y,
                                    const GestureTarget *target);
static void focus_route_key(Runner *r, const char *hit, int touch_active);
static void runner_capture_pending_keyboard_input(Runner *r, const char *hit,
                                                  int touch_active, int touch_x, int touch_y,
                                                  const char *touch_type);
static void runner_capture_pending_keyboard_from_batch(Runner *r, const InputEventBatch *batch);
static void set_env_swipe_input(JSContext *ctx, JSValueConst env_obj, const char *dir,
                                int start_x, int start_y, int end_x, int end_y);
static void set_env_drag_input(JSContext *ctx, JSValueConst env_obj,
                               int start_x, int start_y, int x, int y,
                               int active, int ended, const char *pressed);
static void js_copy_prop(JSContext *ctx, JSValueConst dst, JSValueConst src, const char *name);
static JSValue js_copy_object_props(JSContext *ctx, JSValueConst src, const char **names);
static JSValue js_input_event_from_env(JSContext *ctx, JSValueConst env_obj,
                                       const char *kind);
static QueuedInputEvent *input_batch_append(InputEventBatch *batch, const char *kind);
static void input_event_set_target(QueuedInputEvent *ev, const GestureTarget *target);
static void set_env_input_from_event(JSContext *ctx, JSValueConst env_obj,
                                     const QueuedInputEvent *ev);
static JSValue js_input_events_array_from_batch(JSContext *ctx, JSValueConst env_obj,
                                                const InputEventBatch *batch);
static int dispatch_hit_seq_step(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                                 JSValueConst env_obj, const Options *opts, char **state_pathp,
                                 char **active_specp, char **active_widget_pathp,
                                 RouteStack *route_stack, const char *step_str, int step);
static int deliver_env_input(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                             JSValueConst env_obj, const Options *opts, char **state_pathp,
                             char **active_specp, char **active_widget_pathp,
                             RouteStack *route_stack, const char *kind);

void reset_hit_zones(Runner *r) {
    r->hit_zone_count = 0;
    r->hit_zone_dropped = 0;
    /* Zones and the ownership chain are rebuilt together each frame. Resetting
     * the depth here means a child that threw part-way through a render cannot
     * leak a stack entry into the next frame's owners. */
    r->widget_depth = 0;
}

/* Current composition-stack top: the widget any zone registered right now
 * belongs to. "" is the nav-stack widget drawing directly. */
/* Has this child already been handed the current event? Records it if not.
 * Returns 1 when the caller should dispatch. A full table degrades to "always
 * dispatch", i.e. today's behaviour, rather than silently dropping input. */
int child_should_consume(Runner *r, const char *owner) {
    for (int i = 0; i < r->consumed_count; i++) {
        if (strcmp(r->consumed[i].owner, owner) == 0) {
            if (r->consumed[i].seq == r->input_seq) return 0;
            r->consumed[i].seq = r->input_seq;
            return 1;
        }
    }
    if (r->consumed_count >= (int)(sizeof(r->consumed) / sizeof(r->consumed[0]))) return 1;
    snprintf(r->consumed[r->consumed_count].owner, OWNER_ID_LEN, "%s", owner);
    r->consumed[r->consumed_count].seq = r->input_seq;
    r->consumed_count++;
    return 1;
}

/* An instance identity that fits in OWNER_ID_LEN no matter how long the real
 * key is. state_key is spec|params-JSON, and params can be arbitrarily large --
 * app.pager is handed its entire pages array, several hundred bytes. Truncating
 * that to 128 chars broke ownership two ways: the stored owner never compared
 * equal to the full key (so an addressed tap reached NOBODY), and two instances
 * sharing a 127-char prefix became the same owner in the consume guard.
 * Keep a readable spec prefix for traces; the hash is what makes it unique. */
void owner_token(char *dst, size_t n, const char *full) {
    if (!full) full = "";
    unsigned long long h = 1469598103934665603ULL;  /* FNV-1a 64 */
    for (const unsigned char *p = (const unsigned char *)full; *p; p++) {
        h ^= (unsigned long long)*p;
        h *= 1099511628211ULL;
    }
    size_t plen = 0;
    while (full[plen] && full[plen] != '|' && plen < 48) plen++;
    snprintf(dst, n, "%.*s#%016llx", (int)plen, full, h);
}

static const char *widget_stack_top(Runner *r) {
    return r->widget_depth > 0 ? r->widget_stack[r->widget_depth - 1] : "";
}

/* Owner of the zone at a point, or NULL if none. Same backward scan as
 * hit_zone_at, so the two always agree on which zone wins. */
static const char *hit_zone_owner_at(Runner *r, int x, int y) {
    for (int i = r->hit_zone_count - 1; i >= 0; i--) {
        HitZone *z = &r->hit_zones[i];
        if (z->w <= 0 || z->h <= 0 || !z->id[0]) {
            continue;
        }
        if (x >= z->x && y >= z->y && x < z->x + z->w && y < z->y + z->h) {
            return z->owner;
        }
    }
    return NULL;
}

/* Owner of the first zone matching an id. Zone ids are not unique -- that is
 * the collision step 3 fixes -- so this reports the same zone the backward
 * scan would pick, and a trace showing two identical ids with different owners
 * is exactly the bug. */
static const char *hit_zone_owner_for_id(Runner *r, const char *id) {
    if (!id || !*id) return NULL;
    for (int i = r->hit_zone_count - 1; i >= 0; i--) {
        HitZone *z = &r->hit_zones[i];
        if (z->id[0] && strcmp(z->id, id) == 0) {
            return z->owner;
        }
    }
    return NULL;
}

static const char *hit_zone_at(Runner *r, int x, int y) {
    if (getenv("BERRRY_KINDLE_DUMP_ZONES")) {
        fprintf(stderr, "zones@(%d,%d) count=%d:", x, y, r->hit_zone_count);
        for (int i = 0; i < r->hit_zone_count; i++) {
            HitZone *z = &r->hit_zones[i];
            fprintf(stderr, " %s[%d,%d %dx%d]%s%s", z->id, z->x, z->y, z->w, z->h,
                    z->owner[0] ? "@" : "", z->owner);
        }
        fprintf(stderr, "\n");
    }
    for (int i = r->hit_zone_count - 1; i >= 0; i--) {
        HitZone *z = &r->hit_zones[i];
        if (z->w <= 0 || z->h <= 0 || !z->id[0]) {
            continue;
        }
        if (x >= z->x && y >= z->y && x < z->x + z->w && y < z->y + z->h) {
            return z->id;
        }
    }
    return NULL;
}

/* A press commits to the zone it landed on, at the moment it landed -- that is
 * the one instant we know the user's aim was correct, because they were
 * looking at the screen when they decided. If anything repainted while the
 * finger was down (a timer tick, arriving data, a nav push), the zone list has
 * moved on and the id under the start point is no longer what they aimed at.
 *
 * Comparing the down-time id against the up-time one covers all three ways
 * that goes wrong with a single test: the zone vanished, a different zone slid
 * under the start point, or a zone appeared under a press that began on bare
 * space. Any of them means "what you pressed is not what is under your finger
 * any more", and the answer is to cancel rather than to click something else.
 *
 * See docs/input-event-system.md, "Streams, not pulses". */
void gesture_target_at(Runner *r, int x, int y, GestureTarget *target) {
    if (!target) return;
    memset(target, 0, sizeof(*target));
    const char *hit = hit_zone_at(r, x, y);
    const char *owner = hit ? hit_zone_owner_at(r, x, y) : NULL;
    snprintf(target->hit, sizeof(target->hit), "%s", hit ? hit : "");
    snprintf(target->owner, sizeof(target->owner), "%s", owner ? owner : "");
    /* A positional gesture always addresses something: empty owner is the nav
     * top, both for its own zones and for bare space. */
    target->owner_valid = 1;
}

int touch_target_changed(const GestureTarget *pressed_at_down,
                                const GestureTarget *now) {
    if (!pressed_at_down || !now) return 0;
    if (strcmp(pressed_at_down->hit, now->hit) != 0) return 1;
    if (pressed_at_down->hit[0] &&
        strcmp(pressed_at_down->owner, now->owner) != 0) return 1;
    return 0;
}

/* env.hasFocus() -- does the keyboard point at ME right now? The nav top is the
 * implicit answer when nothing is focused, so a full-screen widget that never
 * heard of focus keeps behaving exactly as it always did. Widgets only ever ask
 * this to DRAW (a caret, a highlight); routing is the runtime's job, and a
 * widget that gets a key event may assume it was meant for it. */
JSValue js_env_has_focus(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)argc; (void)argv;
    Runner *r = runner(ctx);
    const char *me = widget_stack_top(r);
    if (!r->focus_owner[0]) return JS_NewBool(ctx, me[0] == '\0');
    (void)this_val;
    return JS_NewBool(ctx, strcmp(r->focus_owner, me) == 0);
}

JSValue js_env_hit_zone(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 5) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    const char *id = JS_ToCString(ctx, argv[4]);
    if (!id || !*id) {
        if (id) JS_FreeCString(ctx, id);
        render_profile_finish(r, RENDER_OP_HIT_ZONE, profile_started);
        return JS_UNDEFINED;
    }
    if (r->hit_zone_count >= MAX_HIT_ZONES) {
        r->hit_zone_dropped++;
        JS_FreeCString(ctx, id);
        render_profile_finish(r, RENDER_OP_HIT_ZONE, profile_started);
        return JS_UNDEFINED;
    }

    HitZone *z = &r->hit_zones[r->hit_zone_count++];
    z->x = r->draw_offset_x + js_int_arg(ctx, argv, 0, 0);
    z->y = r->draw_offset_y + js_int_arg(ctx, argv, 1, 0);
    z->w = js_int_arg(ctx, argv, 2, 0);
    z->h = js_int_arg(ctx, argv, 3, 0);
    snprintf(z->id, sizeof(z->id), "%s", id);
    snprintf(z->owner, sizeof(z->owner), "%s", widget_stack_top(r));
    JS_FreeCString(ctx, id);
    render_profile_finish(r, RENDER_OP_HIT_ZONE, profile_started);
    return JS_UNDEFINED;
}

static int is_keyboard_hit_id(const char *hit) {
    return hit && strncmp(hit, "kbd:", 4) == 0;
}

/* A key carries no position: either no hit id at all (hardware key) or a
 * "kbd:x" id belonging to the soft keyboard widget, which is not who the
 * character is for. Both are routed by focus, never by zone.
 *
 * touch_active is what separates a hardware key from a finger that landed on
 * empty space -- both arrive with no hit id, and only the second one should
 * blur. Reading the id alone made a tap on the terminal body look like a
 * keystroke, so focus survived a tap that was plainly meant to leave. */
static int event_is_key_only(const char *hit, int touch_active) {
    if (is_keyboard_hit_id(hit)) return 1;
    if (hit && *hit) return 0;
    return !touch_active;
}

/* A tap moves focus to whoever owns the zone under it -- including "nobody",
 * which blurs. Empty owner means a nav-top zone, and the nav top is the
 * implicit focus, so that blurs too. The soft keyboard never moves focus: its
 * zones are taps in the mechanism only, characters in intent. */
static void focus_update_from_touch(Runner *r, const char *hit, int touch_active, int x, int y,
                                    const GestureTarget *target) {
    if (event_is_key_only(hit, touch_active)) return;
    const char *owner = NULL;
    if (target && target->owner_valid) {
        owner = target->owner;
    } else {
        if (x || y) owner = hit_zone_owner_at(r, x, y);
        if (!owner) owner = hit_zone_owner_for_id(r, hit);
    }
    snprintf(r->focus_owner, sizeof(r->focus_owner), "%s", owner ? owner : "");
    r->focus_from_tap = r->focus_owner[0] ? 1 : 0;
}

/* Address a key to the focused owner. Reuses the addressed-delivery machinery
 * wholesale: current_hit_owner is the one thing js_env_render narrows on, so
 * focus is nothing more than a hit owner that outlives the touch that set it. */
static void focus_route_key(Runner *r, const char *hit, int touch_active) {
    r->focus_suppress_nav_top = 0;
    if (!event_is_key_only(hit, touch_active)) return;
    if (!r->focus_owner[0]) return;
    snprintf(r->current_hit_owner, sizeof(r->current_hit_owner), "%s", r->focus_owner);
    r->current_hit_owner_valid = 1;
    r->focus_suppress_nav_top = 1;
}

/* ESCAPE LEAVES THE FIELD BEFORE IT LEAVES THE SCREEN. When the USER put focus
 * somewhere -- tapped into an inline widget -- an unclaimed Back blurs instead
 * of popping: press it twice to leave. Without this, Escape in an inline text
 * field exits the terminal, which is the behaviour the terminal's own
 * inlineFocusRow/Escape special case existed to avoid.
 *
 * Focus a HOST seeded ({focus:true}) does not absorb anything. modal_host hands
 * its only child the keyboard the moment the modal opens; making Escape blur
 * that would cost the user a second press to close a modal they never focused
 * by hand. Returns 1 if focus absorbed the Back. */
int back_blurs_focus(Runner *r) {
    if (!r->focus_owner[0] || !r->focus_from_tap) return 0;
    r->focus_owner[0] = '\0';
    printf("focus_blur=1\n");
    fflush(stdout);
    return 1;
}

void runner_clear_pending_keyboard_input(Runner *r) {
    if (!r) return;
    r->pending_keyboard_input = 0;
    r->pending_keyboard_hit[0] = '\0';
    r->pending_keyboard_touch_active = 0;
    r->pending_keyboard_touch_x = 0;
    r->pending_keyboard_touch_y = 0;
    r->pending_keyboard_touch_type[0] = '\0';
}

static void runner_capture_pending_keyboard_input(Runner *r, const char *hit,
                                                  int touch_active, int touch_x, int touch_y,
                                                  const char *touch_type) {
    if (!r || !is_keyboard_hit_id(hit)) return;
    /* A native keyboard (UIKit) owns the keys: no overlay frame will consume
     * the capture, and the forced frame for it would repaint every key the app
     * ignored. */
    if (host_keyboard_inset() >= 0) return;
    r->pending_keyboard_input = 1;
    snprintf(r->pending_keyboard_hit, sizeof(r->pending_keyboard_hit), "%s", hit);
    r->pending_keyboard_touch_active = touch_active ? 1 : 0;
    r->pending_keyboard_touch_x = touch_x;
    r->pending_keyboard_touch_y = touch_y;
    snprintf(r->pending_keyboard_touch_type, sizeof(r->pending_keyboard_touch_type), "%s",
             touch_type && *touch_type ? touch_type : "tap");
}

static void runner_capture_pending_keyboard_from_batch(Runner *r, const InputEventBatch *batch) {
    if (!r || !batch) return;
    for (int i = 0; i < batch->count; i++) {
        const QueuedInputEvent *ev = &batch->items[i];
        if (is_keyboard_hit_id(ev->hit)) {
            runner_capture_pending_keyboard_input(r, ev->hit, ev->touch_active,
                                                  ev->touch_x, ev->touch_y,
                                                  ev->touch_type[0] ? ev->touch_type : ev->kind);
        }
    }
}

void set_env_input_kind(JSContext *ctx, JSValueConst env_obj, const char *hit,
                               int touch_active, int touch_x, int touch_y,
                               const char *touch_type) {
    JSValue input = JS_GetPropertyStr(ctx, env_obj, "input");
    if (!JS_IsObject(input)) {
        JS_FreeValue(ctx, input);
        return;
    }

    JSValue touch = JS_GetPropertyStr(ctx, input, "touch");
    if (!JS_IsObject(touch)) {
        JS_FreeValue(ctx, touch);
        touch = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, input, "touch", JS_DupValue(ctx, touch));
    }
    JSValue swipe = JS_GetPropertyStr(ctx, input, "swipe");
    if (!JS_IsObject(swipe)) {
        JS_FreeValue(ctx, swipe);
        swipe = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, input, "swipe", JS_DupValue(ctx, swipe));
    }
    JSValue drag = JS_GetPropertyStr(ctx, input, "drag");
    if (!JS_IsObject(drag)) {
        JS_FreeValue(ctx, drag);
        drag = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, input, "drag", JS_DupValue(ctx, drag));
    }

    JS_SetPropertyStr(ctx, touch, "active", JS_NewBool(ctx, touch_active));
    JS_SetPropertyStr(ctx, touch, "down", JS_NewBool(ctx, 0));
    /* A cancel is a terminal touch event: the finger is no longer active, but
     * the type still has to reach JS or a widget cannot tell a revoked press
     * from an ordinary idle frame and will never clear its press state. */
    int cancel_kind = touch_type && strcmp(touch_type, "cancel") == 0;
    JS_SetPropertyStr(ctx, touch, "type",
                      (touch_active || cancel_kind)
                          ? JS_NewString(ctx, touch_type && *touch_type ? touch_type : "tap")
                          : JS_UNDEFINED);
    JS_SetPropertyStr(ctx, touch, "x", JS_NewInt32(ctx, touch_x));
    JS_SetPropertyStr(ctx, touch, "y", JS_NewInt32(ctx, touch_y));
    JS_SetPropertyStr(ctx, touch, "downX", JS_NewInt32(ctx, touch_x));
    JS_SetPropertyStr(ctx, touch, "downY", JS_NewInt32(ctx, touch_y));
    JS_SetPropertyStr(ctx, swipe, "active", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, swipe, "dir", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, drag, "startX", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, drag, "startY", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, drag, "x", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, drag, "y", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, drag, "active", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, drag, "ended", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "hit", hit && *hit ? JS_NewString(ctx, hit) : JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "pressed", touch_active && hit && *hit ? JS_NewString(ctx, hit) : JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "events", JS_UNDEFINED);

    int keyboard_hit = is_keyboard_hit_id(hit);
    if (keyboard_hit && (strcmp(hit, "kbd:escape") == 0 || strcmp(hit, "kbd:hide") == 0)) {
        JS_SetPropertyStr(ctx, (JSValue)env_obj, "_keyboardSuppressed", JS_NewBool(ctx, 1));
    } else if (touch_active && !keyboard_hit) {
        JS_SetPropertyStr(ctx, (JSValue)env_obj, "_keyboardSuppressed", JS_NewBool(ctx, 0));
    }

    const char *key = NULL;
    const char *text = NULL;
    int key_code = 0;
    if (hit && strncmp(hit, "kbd:", 4) == 0) {
        const char *k = hit + 4;
        if (strcmp(k, "space") == 0) {
            text = " ";
            key_code = 62;
        } else if (strcmp(k, "copy") == 0) {
            key = "Copy";
        } else if (strcmp(k, "cut") == 0) {
            key = "Cut";
        } else if (strcmp(k, "paste") == 0) {
            key = "Paste";
        } else if (strcmp(k, "undo") == 0) {
            key = "Undo";
        } else if (strcmp(k, "redo") == 0) {
            key = "Redo";
        } else if (strcmp(k, "selectup") == 0) {
            key = "SelectUp";
        } else if (strcmp(k, "selectdown") == 0) {
            key = "SelectDown";
        } else if (strcmp(k, "selectleft") == 0) {
            key = "SelectLeft";
        } else if (strcmp(k, "selectright") == 0) {
            key = "SelectRight";
        } else if (strcmp(k, "selecthome") == 0) {
            key = "SelectHome";
        } else if (strcmp(k, "selectend") == 0) {
            key = "SelectEnd";
        } else if (strcmp(k, "selectall") == 0) {
            key = "SelectAll";
        } else if (strcmp(k, "backspace") == 0) {
            key = "Backspace";
            key_code = 67;
        } else if (strcmp(k, "enter") == 0) {
            key = "Enter";
            key_code = 66;
        } else if (strcmp(k, "escape") == 0) {
            key = "Escape";
            key_code = 111;
        } else if (strcmp(k, "left") == 0) {
            key = "ArrowLeft";
            key_code = 21;
        } else if (strcmp(k, "right") == 0) {
            key = "ArrowRight";
            key_code = 22;
        } else if (strcmp(k, "up") == 0) {
            key = "ArrowUp";
            key_code = 19;
        } else if (strcmp(k, "down") == 0) {
            key = "ArrowDown";
            key_code = 20;
        } else if (strcmp(k, "tab") == 0) {
            key = "Tab";
            key_code = 61;
        } else if (strcmp(k, "backtab") == 0) {
            key = "BackTab";
        } else if (strcmp(k, "pageup") == 0 || strcmp(k, "pgup") == 0) {
            key = "PageUp";
            key_code = 92;
        } else if (strcmp(k, "pagedown") == 0 || strcmp(k, "pgdown") == 0 || strcmp(k, "pgdn") == 0) {
            key = "PageDown";
            key_code = 93;
        } else if (strcmp(k, "back") == 0) {
            key = "Back";
            key_code = 4;
        } else if (strcmp(k, "delete") == 0 || strcmp(k, "del") == 0) {
            key = "Delete";
            key_code = 112;
        } else if (strcmp(k, "home") == 0) {
            key = "Home";
            key_code = 122;
        } else if (strcmp(k, "end") == 0) {
            key = "End";
            key_code = 123;
        } else if (strcmp(k, "hide") == 0) {
            key = NULL;
            text = NULL;
        } else if (strcmp(k, "shift") == 0 || strcmp(k, "ctrl") == 0 ||
                   strcmp(k, "symbols") == 0 || strcmp(k, "abc") == 0 ||
                   strcmp(k, "joy") == 0) {
            key = NULL;
            text = NULL;
        } else if (strncmp(k, "ctrl-", 5) == 0 && k[5]) {
            key = "Control";
        } else if (*k) {
            // JS_NewString copies the text below. A composed character can be
            // much longer than one UTF-8 scalar (skin tone + ZWJ emoji, etc.).
            text = k;
            if (k[0] >= 'a' && k[0] <= 'z' && k[1] == '\0') {
                key_code = 29 + (k[0] - 'a');
            } else if (k[0] >= 'A' && k[0] <= 'Z' && k[1] == '\0') {
                key_code = 29 + (k[0] - 'A');
            }
        }
    }
    JS_SetPropertyStr(ctx, input, "key", key ? JS_NewString(ctx, key) : JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "text", text ? JS_NewString(ctx, text) : JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "rawText", text ? JS_NewString(ctx, text) : JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "keyCode", key_code ? JS_NewInt32(ctx, key_code) : JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "rawKeyCode", key_code ? JS_NewInt32(ctx, key_code) : JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "sym", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "alt", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "ctrl", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "command", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "altLatched", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "symLatched", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "ctrlLatched", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "commandLatched", JS_NewBool(ctx, 0));

    /* A software key is a key event for its recipient, not a tap in the
     * editor at the keyboard's screen coordinates. Keep hit/pressed so the
     * keyboard itself can update modifiers and feedback. */
    if (keyboard_hit) {
        JS_SetPropertyStr(ctx, touch, "active", JS_NewBool(ctx, 0));
        JS_SetPropertyStr(ctx, touch, "type", JS_UNDEFINED);
    }
    JS_FreeValue(ctx, touch);
    JS_FreeValue(ctx, swipe);
    JS_FreeValue(ctx, drag);
    JS_FreeValue(ctx, input);
}

void set_env_input(JSContext *ctx, JSValueConst env_obj, const char *hit,
                          int touch_active, int touch_x, int touch_y) {
    set_env_input_kind(ctx, env_obj, hit, touch_active, touch_x, touch_y, "tap");
}

static void set_env_swipe_input(JSContext *ctx, JSValueConst env_obj, const char *dir,
                                int start_x, int start_y, int end_x, int end_y) {
    set_env_input(ctx, env_obj, NULL, 1, end_x, end_y);

    JSValue input = JS_GetPropertyStr(ctx, env_obj, "input");
    if (!JS_IsObject(input)) {
        JS_FreeValue(ctx, input);
        return;
    }
    JSValue touch = JS_GetPropertyStr(ctx, input, "touch");
    if (JS_IsObject(touch)) {
        JS_SetPropertyStr(ctx, touch, "type", JS_NewString(ctx, "swipe"));
        JS_SetPropertyStr(ctx, touch, "startX", JS_NewInt32(ctx, start_x));
        JS_SetPropertyStr(ctx, touch, "startY", JS_NewInt32(ctx, start_y));
    }
    JSValue swipe = JS_GetPropertyStr(ctx, input, "swipe");
    if (!JS_IsObject(swipe)) {
        JS_FreeValue(ctx, swipe);
        swipe = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, input, "swipe", JS_DupValue(ctx, swipe));
    }
    JS_SetPropertyStr(ctx, swipe, "active", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, swipe, "dir", JS_NewString(ctx, dir ? dir : ""));
    JS_SetPropertyStr(ctx, swipe, "startX", JS_NewInt32(ctx, start_x));
    JS_SetPropertyStr(ctx, swipe, "startY", JS_NewInt32(ctx, start_y));
    JS_SetPropertyStr(ctx, swipe, "x", JS_NewInt32(ctx, end_x));
    JS_SetPropertyStr(ctx, swipe, "y", JS_NewInt32(ctx, end_y));
    JS_SetPropertyStr(ctx, swipe, "dx", JS_NewInt32(ctx, end_x - start_x));
    JS_SetPropertyStr(ctx, swipe, "dy", JS_NewInt32(ctx, end_y - start_y));
    if (dir && strcmp(dir, "down") == 0) {
        JSValue rendered = JS_GetPropertyStr(ctx, env_obj, "_keyboardRendered");
        if (JS_ToBool(ctx, rendered)) {
            JS_SetPropertyStr(ctx, (JSValue)env_obj, "_keyboardSuppressed", JS_NewBool(ctx, 1));
            JS_SetPropertyStr(ctx, (JSValue)env_obj, "keyboardVisible", JS_NewBool(ctx, 0));
        }
        JS_FreeValue(ctx, rendered);
    }
    JS_FreeValue(ctx, swipe);
    JS_FreeValue(ctx, touch);
    JS_FreeValue(ctx, input);
}

static void set_env_drag_input(JSContext *ctx, JSValueConst env_obj,
                               int start_x, int start_y, int x, int y,
                               int active, int ended, const char *pressed) {
    JSValue input = JS_GetPropertyStr(ctx, env_obj, "input");
    if (!JS_IsObject(input)) {
        JS_FreeValue(ctx, input);
        return;
    }

    JSValue touch = JS_GetPropertyStr(ctx, input, "touch");
    if (!JS_IsObject(touch)) {
        JS_FreeValue(ctx, touch);
        touch = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, input, "touch", JS_DupValue(ctx, touch));
    }
    JSValue swipe = JS_GetPropertyStr(ctx, input, "swipe");
    if (!JS_IsObject(swipe)) {
        JS_FreeValue(ctx, swipe);
        swipe = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, input, "swipe", JS_DupValue(ctx, swipe));
    }
    JSValue drag = JS_GetPropertyStr(ctx, input, "drag");
    if (!JS_IsObject(drag)) {
        JS_FreeValue(ctx, drag);
        drag = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, input, "drag", JS_DupValue(ctx, drag));
    }

    JS_SetPropertyStr(ctx, touch, "active", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, touch, "down", JS_NewBool(ctx, active));
    JS_SetPropertyStr(ctx, touch, "type", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, touch, "x", JS_NewInt32(ctx, x));
    JS_SetPropertyStr(ctx, touch, "y", JS_NewInt32(ctx, y));
    JS_SetPropertyStr(ctx, touch, "downX", JS_NewInt32(ctx, start_x));
    JS_SetPropertyStr(ctx, touch, "downY", JS_NewInt32(ctx, start_y));
    JS_SetPropertyStr(ctx, swipe, "active", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, swipe, "dir", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, drag, "startX", JS_NewInt32(ctx, start_x));
    JS_SetPropertyStr(ctx, drag, "startY", JS_NewInt32(ctx, start_y));
    JS_SetPropertyStr(ctx, drag, "x", JS_NewInt32(ctx, x));
    JS_SetPropertyStr(ctx, drag, "y", JS_NewInt32(ctx, y));
    JS_SetPropertyStr(ctx, drag, "active", JS_NewBool(ctx, active));
    JS_SetPropertyStr(ctx, drag, "ended", JS_NewBool(ctx, ended));
    JS_SetPropertyStr(ctx, input, "hit", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "pressed", pressed && *pressed ? JS_NewString(ctx, pressed) : JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "events", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "key", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "text", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "rawText", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "keyCode", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "rawKeyCode", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "sym", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "alt", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "ctrl", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "command", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "altLatched", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "symLatched", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "ctrlLatched", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "commandLatched", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "_keyboardSuppressed", JS_NewBool(ctx, 0));

    JS_FreeValue(ctx, drag);
    JS_FreeValue(ctx, swipe);
    JS_FreeValue(ctx, touch);
    JS_FreeValue(ctx, input);
}

void set_env_press_feedback_input(JSContext *ctx, JSValueConst env_obj,
                                         int x, int y, const char *pressed) {
    JSValue input = JS_GetPropertyStr(ctx, env_obj, "input");
    if (!JS_IsObject(input)) {
        JS_FreeValue(ctx, input);
        return;
    }

    JSValue touch = JS_GetPropertyStr(ctx, input, "touch");
    if (!JS_IsObject(touch)) {
        JS_FreeValue(ctx, touch);
        touch = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, input, "touch", JS_DupValue(ctx, touch));
    }
    JSValue swipe = JS_GetPropertyStr(ctx, input, "swipe");
    if (!JS_IsObject(swipe)) {
        JS_FreeValue(ctx, swipe);
        swipe = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, input, "swipe", JS_DupValue(ctx, swipe));
    }
    JSValue drag = JS_GetPropertyStr(ctx, input, "drag");
    if (!JS_IsObject(drag)) {
        JS_FreeValue(ctx, drag);
        drag = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, input, "drag", JS_DupValue(ctx, drag));
    }

    JS_SetPropertyStr(ctx, touch, "active", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, touch, "down", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, touch, "type", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, touch, "x", JS_NewInt32(ctx, x));
    JS_SetPropertyStr(ctx, touch, "y", JS_NewInt32(ctx, y));
    JS_SetPropertyStr(ctx, touch, "downX", JS_NewInt32(ctx, x));
    JS_SetPropertyStr(ctx, touch, "downY", JS_NewInt32(ctx, y));
    JS_SetPropertyStr(ctx, swipe, "active", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, swipe, "dir", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, drag, "startX", JS_NewInt32(ctx, x));
    JS_SetPropertyStr(ctx, drag, "startY", JS_NewInt32(ctx, y));
    JS_SetPropertyStr(ctx, drag, "x", JS_NewInt32(ctx, x));
    JS_SetPropertyStr(ctx, drag, "y", JS_NewInt32(ctx, y));
    JS_SetPropertyStr(ctx, drag, "active", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, drag, "ended", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "hit", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "pressed", pressed && *pressed ? JS_NewString(ctx, pressed) : JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "events", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "key", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "text", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "rawText", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "keyCode", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "rawKeyCode", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "sym", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "alt", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "ctrl", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "command", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "altLatched", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "symLatched", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "ctrlLatched", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "commandLatched", JS_NewBool(ctx, 0));

    JS_FreeValue(ctx, drag);
    JS_FreeValue(ctx, swipe);
    JS_FreeValue(ctx, touch);
    JS_FreeValue(ctx, input);
}

static void js_copy_prop(JSContext *ctx, JSValueConst dst, JSValueConst src, const char *name) {
    JS_SetPropertyStr(ctx, (JSValue)dst, name, JS_GetPropertyStr(ctx, src, name));
}

static JSValue js_copy_object_props(JSContext *ctx, JSValueConst src, const char **names) {
    JSValue out = JS_NewObject(ctx);
    if (!JS_IsObject(src)) {
        return out;
    }
    for (int i = 0; names[i]; i++) {
        js_copy_prop(ctx, out, src, names[i]);
    }
    return out;
}

static JSValue js_input_event_from_env(JSContext *ctx, JSValueConst env_obj,
                                       const char *kind) {
    static const char *top_props[] = {
        "hit", "pressed", "key", "text", "rawText", "keyCode", "rawKeyCode",
        "sym", "alt", "ctrl", "command",
        "altLatched", "symLatched", "ctrlLatched", "commandLatched", NULL
    };
    static const char *touch_props[] = {
        "active", "down", "type", "x", "y", "downX", "downY", "startX", "startY", NULL
    };
    static const char *swipe_props[] = {
        "active", "dir", "startX", "startY", "x", "y", "dx", "dy", NULL
    };
    static const char *drag_props[] = {
        "startX", "startY", "x", "y", "active", "ended", NULL
    };

    JSValue ev = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, ev, "kind", JS_NewString(ctx, kind && *kind ? kind : "input"));

    JSValue input = JS_GetPropertyStr(ctx, env_obj, "input");
    if (!JS_IsObject(input)) {
        JS_FreeValue(ctx, input);
        return ev;
    }

    for (int i = 0; top_props[i]; i++) {
        js_copy_prop(ctx, ev, input, top_props[i]);
    }

    JSValue touch = JS_GetPropertyStr(ctx, input, "touch");
    JS_SetPropertyStr(ctx, ev, "touch", js_copy_object_props(ctx, touch, touch_props));
    JS_FreeValue(ctx, touch);

    JSValue swipe = JS_GetPropertyStr(ctx, input, "swipe");
    JS_SetPropertyStr(ctx, ev, "swipe", js_copy_object_props(ctx, swipe, swipe_props));
    JS_FreeValue(ctx, swipe);

    JSValue drag = JS_GetPropertyStr(ctx, input, "drag");
    JS_SetPropertyStr(ctx, ev, "drag", js_copy_object_props(ctx, drag, drag_props));
    JS_FreeValue(ctx, drag);

    JS_FreeValue(ctx, input);
    return ev;
}

JSValue js_input_events_array_from_env(JSContext *ctx, JSValueConst env_obj,
                                              const char *kind) {
    JSValue events = JS_NewArray(ctx);
    JS_SetPropertyUint32(ctx, events, 0, js_input_event_from_env(ctx, env_obj, kind));

    JSValue input = JS_GetPropertyStr(ctx, env_obj, "input");
    if (JS_IsObject(input)) {
        JS_SetPropertyStr(ctx, input, "events", JS_DupValue(ctx, events));
    }
    JS_FreeValue(ctx, input);
    return events;
}

void input_batch_reset(InputEventBatch *batch) {
    if (!batch) return;
    batch->count = 0;
    batch->dropped = 0;
}

static QueuedInputEvent *input_batch_append(InputEventBatch *batch, const char *kind) {
    if (!batch) return NULL;
    if (batch->count >= INPUT_EVENT_BATCH_MAX) {
        batch->dropped++;
        return NULL;
    }
    QueuedInputEvent *ev = &batch->items[batch->count++];
    memset(ev, 0, sizeof(*ev));
    snprintf(ev->kind, sizeof(ev->kind), "%s", kind && *kind ? kind : "input");
    return ev;
}

static void input_event_set_target(QueuedInputEvent *ev, const GestureTarget *target) {
    if (!ev || !target || !target->owner_valid) return;
    snprintf(ev->owner, sizeof(ev->owner), "%s", target->owner);
    ev->owner_valid = 1;
}

void input_batch_push_hit(InputEventBatch *batch, const char *hit,
                                 int touch_active, int x, int y, const char *touch_type,
                                 int trace_id, long long trace_start_ms, const char *trace_hit,
                                 const GestureTarget *target) {
    QueuedInputEvent *ev = input_batch_append(batch, touch_type && *touch_type ? touch_type : "tap");
    if (!ev) return;
    if (hit && *hit) snprintf(ev->hit, sizeof(ev->hit), "%s", hit);
    if (hit && *hit && touch_active) snprintf(ev->pressed, sizeof(ev->pressed), "%s", hit);
    snprintf(ev->touch_type, sizeof(ev->touch_type), "%s",
             touch_type && *touch_type ? touch_type : "tap");
    ev->touch_active = touch_active;
    ev->touch_x = x;
    ev->touch_y = y;
    ev->start_x = x;
    ev->start_y = y;
    ev->end_x = x;
    ev->end_y = y;
    ev->trace_id = trace_id;
    ev->trace_start_ms = trace_start_ms;
    if (trace_hit && *trace_hit) snprintf(ev->trace_hit, sizeof(ev->trace_hit), "%s", trace_hit);
    input_event_set_target(ev, target);
}

/* A press that is being revoked rather than committed. Carries the position it
 * started at (so a widget can tell which of several presses died) but no hit
 * and no pressed id -- there is nothing to activate. See touch_target_changed. */
void input_batch_push_cancel(InputEventBatch *batch, int x, int y,
                                    const GestureTarget *target) {
    QueuedInputEvent *ev = input_batch_append(batch, "cancel");
    if (!ev) return;
    snprintf(ev->touch_type, sizeof(ev->touch_type), "cancel");
    ev->touch_active = 0;
    ev->touch_x = x;
    ev->touch_y = y;
    ev->start_x = x;
    ev->start_y = y;
    ev->end_x = x;
    ev->end_y = y;
    input_event_set_target(ev, target);
}

void input_batch_push_swipe(InputEventBatch *batch, const char *dir,
                                   int start_x, int start_y, int end_x, int end_y,
                                   const GestureTarget *target) {
    QueuedInputEvent *ev = input_batch_append(batch, "swipe");
    if (!ev) return;
    snprintf(ev->swipe_dir, sizeof(ev->swipe_dir), "%s", dir && *dir ? dir : "");
    ev->touch_active = 1;
    ev->touch_x = end_x;
    ev->touch_y = end_y;
    ev->start_x = start_x;
    ev->start_y = start_y;
    ev->end_x = end_x;
    ev->end_y = end_y;
    input_event_set_target(ev, target);
}

void input_batch_push_drag(InputEventBatch *batch, int start_x, int start_y,
                                  int x, int y, int active, int ended,
                                  const char *pressed, const GestureTarget *target) {
    QueuedInputEvent *ev = input_batch_append(batch, ended ? "dragend" : "drag");
    if (!ev) return;
    if (pressed && *pressed) snprintf(ev->pressed, sizeof(ev->pressed), "%s", pressed);
    ev->touch_x = x;
    ev->touch_y = y;
    ev->start_x = start_x;
    ev->start_y = start_y;
    ev->end_x = x;
    ev->end_y = y;
    ev->drag_active = active;
    ev->drag_ended = ended;
    input_event_set_target(ev, target);
}

static void set_env_input_from_event(JSContext *ctx, JSValueConst env_obj,
                                     const QueuedInputEvent *ev) {
    if (!ev) {
        set_env_input(ctx, env_obj, NULL, 0, 0, 0);
        return;
    }
    if (strcmp(ev->kind, "swipe") == 0) {
        set_env_swipe_input(ctx, env_obj, ev->swipe_dir,
                            ev->start_x, ev->start_y, ev->end_x, ev->end_y);
    } else if (strcmp(ev->kind, "drag") == 0 || strcmp(ev->kind, "dragend") == 0) {
        set_env_drag_input(ctx, env_obj, ev->start_x, ev->start_y, ev->end_x, ev->end_y,
                           ev->drag_active, ev->drag_ended,
                           ev->pressed[0] ? ev->pressed : NULL);
    } else {
        set_env_input_kind(ctx, env_obj, ev->hit[0] ? ev->hit : NULL,
                           ev->touch_active, ev->touch_x, ev->touch_y,
                           ev->touch_type[0] ? ev->touch_type : ev->kind);
    }
}

static JSValue js_input_events_array_from_batch(JSContext *ctx, JSValueConst env_obj,
                                                const InputEventBatch *batch) {
    JSValue events = JS_NewArray(ctx);
    if (!batch) {
        return events;
    }
    for (int i = 0; i < batch->count; i++) {
        set_env_input_from_event(ctx, env_obj, &batch->items[i]);
        JS_SetPropertyUint32(ctx, events, (uint32_t)i,
                             js_input_event_from_env(ctx, env_obj, batch->items[i].kind));
    }

    JSValue input = JS_GetPropertyStr(ctx, env_obj, "input");
    if (JS_IsObject(input)) {
        JS_SetPropertyStr(ctx, input, "events", JS_DupValue(ctx, events));
    }
    JS_FreeValue(ctx, input);
    return events;
}

int render_feedback_frame(JSContext *ctx, Runner *r, JSValueConst mod, JSValueConst ctx_obj,
                                 JSValueConst env_obj, int report_timing,
                                 long long *render_ms_out, long long *refresh_ms_out) {
    long long t0 = monotonic_ms();
    if (render_frame(ctx, r, mod, ctx_obj, env_obj) != 0) {
        return -1;
    }
    long long t_render = monotonic_ms();
    berrry_present(r);
    long long t_refresh = monotonic_ms();
    if (render_ms_out) *render_ms_out = t_render - t0;
    if (refresh_ms_out) *refresh_ms_out = t_refresh - t_render;
    if (report_timing) {
        printf("frame_timing render_ms=%lld pgm_ms=0 state_ms=0 refresh_ms=%lld total_ms=%lld report=0 feedback=1\n",
               t_render - t0, t_refresh - t_render, t_refresh - t0);
        fflush(stdout);
    }
    return 0;
}

int dispatch_synthetic_press(JSContext *ctx, Runner *r, JSValueConst mod,
                                    JSValueConst ctx_obj, JSValueConst env_obj,
                                    int x, int y) {
    GestureTarget target;
    memset(&target, 0, sizeof(target));
    set_env_input(ctx, env_obj, NULL, 0, 0, 0);
    if (render_frame(ctx, r, mod, ctx_obj, env_obj) != 0) {
        return -1;
    }
    gesture_target_at(r, x, y, &target);
    begin_input_dispatch(r, target.hit[0] ? target.hit : NULL, &target, "press");
    set_env_press_feedback_input(ctx, env_obj, x, y,
                                 target.hit[0] ? target.hit : NULL);
    printf("input_press=%d,%d hit=%s\n", x, y,
           target.hit[0] ? target.hit : "(none)");
    return 0;
}

void begin_input_dispatch(Runner *r, const char *hit,
                                 const GestureTarget *target, const char *kind) {
    r->input_seq++;
    r->pending_bubble = 0;
    g_frame_claimed = 0;
    r->current_hit_owner_valid = 0;
    r->current_hit_owner[0] = '\0';
    r->focus_suppress_nav_top = 0;
    if ((!is_keyboard_hit_id(hit) ||
         (kind && (strcmp(kind, "cancel") == 0 || strcmp(kind, "press") == 0))) &&
        target && target->owner_valid) {
        snprintf(r->current_hit_owner, sizeof(r->current_hit_owner), "%s", target->owner);
        r->current_hit_owner_valid = 1;
    }
}

int dispatch_hit_input_kind(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                                   JSValueConst env_obj, const Options *opts, char **state_pathp,
                                   char **active_specp, char **active_widget_pathp,
                              RouteStack *route_stack, const char *hit, int touch_active,
                              int touch_x, int touch_y, const GestureTarget *target,
                              const char *touch_type,
                              int render_cleanup) {
    int key_trace = is_keyboard_hit_id(hit);
    int trace_id = 0;
    long long trace_start_ms = 0;
    if (key_trace) {
        if (r->key_trace_active_id <= 0) {
            r->key_trace_active_id = ++r->key_trace_next_id;
            r->key_trace_active_start_ms = monotonic_ms();
        }
        trace_id = r->key_trace_active_id;
        trace_start_ms = r->key_trace_active_start_ms;
        snprintf(r->key_trace_active_hit, sizeof(r->key_trace_active_hit), "%s", hit);
        printf("key_trace id=%d phase=dispatch hit=%s type=%s dt=%lld\n",
               trace_id, hit,
               touch_type && *touch_type ? touch_type : "tap",
               monotonic_ms() - trace_start_ms);
        fflush(stdout);
    }

    /* Resolve the owner from where the finger actually is. Falls back to an id
     * lookup for injected --hit, which carries no coordinates. */
    begin_input_dispatch(r, hit, target, touch_type);
    /* A KEYSTROKE IS NEVER ADDRESSED BY POSITION, however it was produced.
     * Only location-addressed events get narrowed to one owner; keys have no
     * zone that owns them, which is the whole reason focus (step 6) has to
     * exist. On this panel the on-screen keyboard is itself a widget, so a
     * typed character arrives as a tap on a "kbd:x" zone owned by
     * input.keyboard -- and narrowing on that zone addresses the letter to the
     * KEYBOARD, not to whatever the user is typing into. It cut every embedded
     * child off from the keyboard: with an inline ask@full focused, its text
     * field could not receive a single character (verified in the host runner:
     * addressed=0, draft stayed empty). A hardware key has no hit id at all and
     * was never affected, which is why this hid. */
    if (!r->current_hit_owner_valid && hit && *hit && !is_keyboard_hit_id(hit)) {
        const char *owner = NULL;
        if (touch_x || touch_y) owner = hit_zone_owner_at(r, touch_x, touch_y);
        if (!owner) owner = hit_zone_owner_for_id(r, hit);
        if (owner) {
            snprintf(r->current_hit_owner, sizeof(r->current_hit_owner), "%s", owner);
            r->current_hit_owner_valid = 1;
        }
    }
    /* FOCUS (step 6). A touch decides where the keyboard points from now on; a
     * key follows wherever it points. Both in that order, so a tap that lands
     * on a text field also delivers to it. */
    if (!touch_type || strcmp(touch_type, "cancel") != 0) {
        focus_update_from_touch(r, hit, touch_active, touch_x, touch_y, target);
    }
    focus_route_key(r, hit, touch_active);

    runner_capture_pending_keyboard_input(r, hit && *hit ? hit : NULL,
                                          touch_active, touch_x, touch_y, touch_type);
    set_env_input_kind(ctx, env_obj, hit && *hit ? hit : NULL, touch_active, touch_x, touch_y,
                       touch_type);
    /* A key addressed to a focused child does not stop at the nav top on the
     * way down. The nav top runs BEFORE its children (it is what renders them),
     * so leaving it in the path would let the terminal swallow every character
     * meant for the inline widget the user is typing into -- which is exactly
     * what its inlineFocusRow bookkeeping existed to prevent, one widget at a
     * time. It still gets the event by bubbling if the child declines. */
    if (module_has_on_input(ctx, *modp) && !r->focus_suppress_nav_top) {
        JSValue events = js_input_events_array_from_env(ctx, env_obj,
                                                        touch_type && *touch_type ? touch_type : "tap");
        int render_needed = 0;
        long long input_start = monotonic_ms();
        int input_rc = call_on_input(ctx, *modp, events, env_obj, &render_needed);
        JS_FreeValue(ctx, events);
        if (input_rc < 0) {
            return -1;
        }
        if (key_trace) {
            printf("key_trace id=%d phase=on_input render=%d call_ms=%lld dt=%lld\n",
                   trace_id, render_needed ? 1 : 0,
                   monotonic_ms() - input_start,
                   monotonic_ms() - trace_start_ms);
            fflush(stdout);
        } else {
            printf("on_input render=%d\n", render_needed ? 1 : 0);
            fflush(stdout);
        }
        if (opts && opts->trace_input) {
            /* zone_owner is who REGISTERED the zone; target is who was
             * DELIVERED to. They disagree whenever the zone belongs to an
             * embedded child, because delivery is nav-top-only -- which is the
             * whole of step 3 visible in one line. */
            const char *owner = hit_zone_owner_for_id(r, hit);
            printf("input_trace target=nav_top kind=%s hit=%s zone_owner=%s repaint=%d handled=%s\n",
                   touch_type && *touch_type ? touch_type : "tap",
                   hit && *hit ? hit : "(none)",
                   owner && *owner ? owner : "(self)", render_needed ? 1 : 0,
                   g_last_on_input_handled < 0 ? "?" : (g_last_on_input_handled ? "1" : "0"));
            fflush(stdout);
        }
        int nav_rc = apply_default_back(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                        active_specp, active_widget_pathp, route_stack, 0);
        if (nav_rc < 0) {
            return -1;
        }
        if (nav_rc > 0) {
            render_needed = 1;
        }
        /* A kbd: tap the app did not repaint for must still reach the keyboard
         * overlay. It is dispatched only from a frame (js_env_render under
         * render_keyboard_overlay), and the next tap overwrites the pending
         * capture -- so without a frame here a Shift/Ctrl/123 tap on an app
         * that ignores the key never latches. */
        if (!render_needed && r->pending_keyboard_input) {
            render_needed = 1;
        }
        if (key_trace) {
            r->key_trace_active_id = 0;
            r->key_trace_active_start_ms = 0;
            r->key_trace_active_hit[0] = '\0';
        }
        if (!render_needed) {
            set_env_input(ctx, env_obj, NULL, 0, 0, 0);
            return 0;
        }
        if (!render_cleanup) {
            r->pending_render = 1;
            return 0;
        }
        long long cleanup_start = monotonic_ms();
        if (render_persist_frame_to_state_report(ctx, r, *modp, ctx_obj, env_obj, opts, *state_pathp,
                                                 opts->report_each_frame,
                                                 active_specp ? *active_specp : NULL, route_stack) != 0) {
            return -1;
        }
        set_env_input(ctx, env_obj, NULL, 0, 0, 0);
        if (key_trace) {
            printf("key_trace id=%d phase=on_input_frame frame_ms=%lld dt=%lld\n",
                   trace_id, monotonic_ms() - cleanup_start,
                   monotonic_ms() - trace_start_ms);
            fflush(stdout);
        }
        return 0;
    }
    /* Resolve default Back before the frame so the screen being left is never
     * painted for one extra e-ink refresh. */
    if (is_back_event(ctx, env_obj) &&
        apply_default_back(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                           active_specp, active_widget_pathp, route_stack, 0) < 0) {
        return -1;
    }
    /* Legacy widgets (no onInput) consume env.input inside render(), so this is
     * the ONE render that may see the live event -- exactly as on Android. The
     * frame is then persisted as drawn; it is re-rendered only when render()
     * queued a navigation, and then for the new screen with input cleared. */
    long long render_start = monotonic_ms();
    if (render_frame(ctx, r, *modp, ctx_obj, env_obj) != 0) {
        return -1;
    }
    long long render_end = monotonic_ms();
    if (key_trace) {
        printf("key_trace id=%d phase=dispatch_render render_ms=%lld dt=%lld\n",
               trace_id, render_end - render_start,
               monotonic_ms() - trace_start_ms);
        fflush(stdout);
    }
    int navigated = handle_pending_navigation(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                              active_specp, active_widget_pathp, route_stack);
    if (navigated < 0) {
        return -1;
    }
    /* The event has been delivered; nothing rendered from here on may see it. */
    set_env_input(ctx, env_obj, NULL, 0, 0, 0);
    if (navigated > 0) {
        render_start = monotonic_ms();
        if (render_frame(ctx, r, *modp, ctx_obj, env_obj) != 0) {
            return -1;
        }
        render_end = monotonic_ms();
    }
    if (key_trace) {
        r->key_trace_active_id = 0;
        r->key_trace_active_start_ms = 0;
        r->key_trace_active_hit[0] = '\0';
    }
    if (!render_cleanup) {
        r->pending_render = 1;
        return 0;
    }
    long long cleanup_start = monotonic_ms();
    if (persist_frame_to_state_report(ctx, r, env_obj, opts, *state_pathp,
                                      opts->report_each_frame,
                                      active_specp ? *active_specp : NULL, route_stack,
                                      render_start, render_end) != 0) {
        return -1;
    }
    if (key_trace) {
        printf("key_trace id=%d phase=cleanup frame_ms=%lld dt=%lld\n",
               trace_id, monotonic_ms() - cleanup_start,
               monotonic_ms() - trace_start_ms);
        fflush(stdout);
    }
    return 0;
}

int dispatch_hit_input(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                              JSValueConst env_obj, const Options *opts, char **state_pathp,
                              char **active_specp, char **active_widget_pathp,
                              RouteStack *route_stack, const char *hit, int touch_active,
                              int touch_x, int touch_y) {
    return dispatch_hit_input_kind(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                   active_specp, active_widget_pathp, route_stack, hit,
                                   touch_active, touch_x, touch_y, NULL, "tap", 1);
}

/* One step of a --hit-seq. A bare id is dispatched as an id-only hit, exactly
 * as before. A step written "x,y" is a POSITIONAL tap: the zone under the point
 * is resolved from the current frame and delivered with a live touch.
 *
 * Both are needed in one sequence, because some state can only be reached by a
 * real touch and then exercised by a key -- terminal inline focus is set from
 * env.input.touch, so "tap the field, then type" is untestable with id-only
 * steps. Steps split on ';' when the string contains one, so an "x,y" step is
 * unambiguous; a sequence with no ';' keeps splitting on ',' as it always did.
 */
static int dispatch_hit_seq_step(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                                 JSValueConst env_obj, const Options *opts, char **state_pathp,
                                 char **active_specp, char **active_widget_pathp,
                                 RouteStack *route_stack, const char *step_str, int step) {
    int px = 0, py = 0;
    if (parse_tap_arg(step_str, &px, &py) == 0) {
        set_env_input(ctx, env_obj, NULL, 0, 0, 0);
        if (render_frame(ctx, r, *modp, ctx_obj, env_obj) != 0) {
            return -1;
        }
        GestureTarget target;
        gesture_target_at(r, px, py, &target);
        printf("input_hit_seq_step=%d tap=%d,%d hit=%s\n", step, px, py,
               target.hit[0] ? target.hit : "(none)");
        return dispatch_hit_input_kind(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                       active_specp, active_widget_pathp, route_stack,
                                       target.hit[0] ? target.hit : NULL, 1, px, py,
                                       &target, "tap", 1);
    }
    printf("input_hit_seq_step=%d hit=%s\n", step, step_str);
    return dispatch_hit_input(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                              active_specp, active_widget_pathp, route_stack,
                              step_str, 0, 0, 0);
}

int dispatch_hit_sequence(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                                 JSValueConst env_obj, const Options *opts, char **state_pathp,
                                 char **active_specp, char **active_widget_pathp,
                                 RouteStack *route_stack, const char *seq) {
    char *copy = xstrdup(seq ? seq : "");
    int step = 0;
    char sep = strchr(copy, ';') ? ';' : ',';
    char *cursor = copy;
    while (cursor && *cursor) {
        char *split = strchr(cursor, sep);
        if (split) {
            *split = '\0';
        }
        if (*cursor) {
            step++;
            if (dispatch_hit_seq_step(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                      active_specp, active_widget_pathp, route_stack,
                                      cursor, step) != 0) {
                free(copy);
                return -1;
            }
        }
        cursor = split ? split + 1 : NULL;
    }
    free(copy);
    printf("input_hit_seq_count=%d\n", step);
    return 0;
}

int dispatch_input_batch(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                                JSValueConst env_obj, const Options *opts, char **state_pathp,
                                char **active_specp, char **active_widget_pathp,
                                RouteStack *route_stack, InputEventBatch *batch,
                                int render_cleanup) {
    if (!batch || batch->count <= 0) {
        return 0;
    }
    if (!module_has_on_input(ctx, *modp)) {
        input_batch_reset(batch);
        return 0;
    }

    /* Per-frame claim/consume state, reset here for the same reason the single-event
     * path resets it: a claim left over from an earlier frame would silently
     * veto this frame's Back. */
    r->input_seq++;
    r->pending_bubble = 0;
    g_frame_claimed = 0;

    /* Was any event in this batch a Back? Read from the batch, not from
     * env.input afterwards: env.input holds only the LAST event the handler
     * applied, so a Back followed by anything else in the same batch would
     * read as "not a Back". Key-produced Backs (soft keyboard Escape) are
     * caught by is_back_event on env_obj below. */
    int saw_back = 0;
    for (int i = 0; i < batch->count; i++) {
        const char *h = batch->items[i].hit;
        if (h && (strcmp(h, "back_btn") == 0 || strcmp(h, "_nav_back") == 0)) {
            saw_back = 1;
            break;
        }
    }

    int trace_id = 0;
    long long trace_start_ms = 0;
    const char *trace_hit = NULL;
    for (int i = 0; i < batch->count; i++) {
        if (batch->items[i].trace_id > 0) {
            trace_id = batch->items[i].trace_id;
            trace_start_ms = batch->items[i].trace_start_ms;
            trace_hit = batch->items[i].trace_hit;
            r->key_trace_active_id = trace_id;
            r->key_trace_active_start_ms = trace_start_ms;
            snprintf(r->key_trace_active_hit, sizeof(r->key_trace_active_hit), "%s",
                     trace_hit && *trace_hit ? trace_hit : batch->items[i].hit);
            break;
        }
    }

    /* Address the real-finger batch to the owner captured at DOWN. The final
     * event controls the render-time pulse, so the final positional event's
     * locked owner is the one embedded delivery narrows on. A keyboard tap is
     * a keystroke in intent and follows focus instead of its keyboard zone. */
    r->current_hit_owner_valid = 0;
    r->current_hit_owner[0] = '\0';
    r->focus_suppress_nav_top = 0;
    int batch_positional = 0;
    for (int i = 0; i < batch->count; i++) {
        const QueuedInputEvent *ev = &batch->items[i];
        if (is_keyboard_hit_id(ev->hit)) {
            focus_route_key(r, ev->hit, ev->touch_active);
            continue;
        }
        if (!ev->owner_valid && event_is_key_only(ev->hit, ev->touch_active)) continue;
        batch_positional = 1;
        GestureTarget target;
        memset(&target, 0, sizeof(target));
        snprintf(target.hit, sizeof(target.hit), "%s", ev->hit);
        snprintf(target.owner, sizeof(target.owner), "%s", ev->owner);
        target.owner_valid = ev->owner_valid;
        if (target.owner_valid) {
            snprintf(r->current_hit_owner, sizeof(r->current_hit_owner), "%s", target.owner);
            r->current_hit_owner_valid = 1;
        }
        if (strcmp(ev->kind, "tap") == 0 || strcmp(ev->kind, "hold") == 0) {
            focus_update_from_touch(r, ev->hit, ev->touch_active,
                                    ev->touch_x, ev->touch_y, &target);
        }
    }
    if (!batch_positional) focus_route_key(r, NULL, 0);

    runner_capture_pending_keyboard_from_batch(r, batch);
    JSValue events = js_input_events_array_from_batch(ctx, env_obj, batch);
    int render_needed = 0;
    long long input_start = monotonic_ms();
    int input_rc = 0;
    if (r->focus_suppress_nav_top) {
        /* Focused child owns these keys; the nav top only sees them if the
         * child declines. The child is dispatched during the render below. */
        render_needed = 1;
    } else {
        input_rc = call_on_input(ctx, *modp, events, env_obj, &render_needed);
    }
    JS_FreeValue(ctx, events);
    if (input_rc < 0) {
        input_batch_reset(batch);
        return -1;
    }

    if (trace_id > 0) {
        printf("key_trace id=%d phase=on_input_batch count=%d render=%d call_ms=%lld dt=%lld\n",
               trace_id, batch->count, render_needed ? 1 : 0,
               monotonic_ms() - input_start, monotonic_ms() - trace_start_ms);
    } else {
        printf("on_input_batch count=%d render=%d dropped=%d call_ms=%lld\n",
               batch->count, render_needed ? 1 : 0, batch->dropped,
               monotonic_ms() - input_start);
    }
    fflush(stdout);

    int nav_rc = apply_default_back(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                    active_specp, active_widget_pathp, route_stack, saw_back);
    if (nav_rc < 0) {
        input_batch_reset(batch);
        return -1;
    }
    if (nav_rc > 0) {
        render_needed = 1;
    }
    /* Same as dispatch_hit_input_kind: a batch carrying a kbd: tap needs a
     * frame for the keyboard overlay to latch it, whatever the app said. */
    if (!render_needed && r->pending_keyboard_input) {
        render_needed = 1;
    }

    r->key_trace_active_id = 0;
    r->key_trace_active_start_ms = 0;
    r->key_trace_active_hit[0] = '\0';
    int had_dropped = batch->dropped;
    input_batch_reset(batch);
    if (had_dropped > 0) {
        printf("on_input_batch_dropped=%d\n", had_dropped);
        fflush(stdout);
    }

    if (!render_needed) {
        set_env_input(ctx, env_obj, NULL, 0, 0, 0);
        return 0;
    }
    if (!render_cleanup) {
        r->pending_render = 1;
        return 0;
    }

    long long frame_start = monotonic_ms();
    if (render_persist_frame_to_state_report(ctx, r, *modp, ctx_obj, env_obj, opts, *state_pathp,
                                             opts->report_each_frame,
                                             active_specp ? *active_specp : NULL, route_stack) != 0) {
        return -1;
    }
    set_env_input(ctx, env_obj, NULL, 0, 0, 0);
    if (trace_id > 0) {
        printf("key_trace id=%d phase=on_input_batch_frame frame_ms=%lld dt=%lld\n",
               trace_id, monotonic_ms() - frame_start, monotonic_ms() - trace_start_ms);
        fflush(stdout);
    }
    return 0;
}

/* Process whatever is currently set on env.input and leave the framebuffer up
 * to date. A module exporting onInput never sees a render-time input pulse on
 * device, so the swipe/drag dispatchers must route through onInput too --
 * otherwise a converted widget silently ignores every synthetic gesture. */
static int deliver_env_input(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                             JSValueConst env_obj, const Options *opts, char **state_pathp,
                             char **active_specp, char **active_widget_pathp,
                             RouteStack *route_stack, const char *kind) {
    /* Embedded gesture owners receive input during render, even when the nav
     * top would not repaint. Do not let parent page gestures consume it first. */
    int child_addressed = r->current_hit_owner_valid && r->current_hit_owner[0];
    if (module_has_on_input(ctx, *modp) && !child_addressed) {
        JSValue events = js_input_events_array_from_env(ctx, env_obj, kind);
        int render_needed = 0;
        int rc = call_on_input(ctx, *modp, events, env_obj, &render_needed);
        JS_FreeValue(ctx, events);
        if (rc < 0) {
            return -1;
        }
        printf("on_input render=%d\n", render_needed ? 1 : 0);
        if (opts && opts->trace_input) {
            /* zone_owner is who REGISTERED the zone; target is who was
             * DELIVERED to. Today they disagree whenever the zone belongs to an
             * embedded child, because delivery is nav-top-only -- which is the
             * whole of step 3 in one line of output. */
            JSValue input = JS_GetPropertyStr(ctx, env_obj, "input");
            const char *hit_s = NULL;
            JSValue hit_v = JS_UNDEFINED;
            if (JS_IsObject(input)) {
                hit_v = JS_GetPropertyStr(ctx, input, "hit");
                if (JS_IsString(hit_v)) hit_s = JS_ToCString(ctx, hit_v);
            }
            const char *owner = hit_zone_owner_for_id(r, hit_s);
            printf("input_trace target=nav_top kind=%s hit=%s zone_owner=%s repaint=%d handled=%s\n",
                   kind ? kind : "?", hit_s && *hit_s ? hit_s : "(none)",
                   owner && *owner ? owner : "(self)", render_needed ? 1 : 0,
                   g_last_on_input_handled < 0 ? "?" : (g_last_on_input_handled ? "1" : "0"));
            if (hit_s) JS_FreeCString(ctx, hit_s);
            JS_FreeValue(ctx, hit_v);
            JS_FreeValue(ctx, input);
        }
        fflush(stdout);
        int nav_rc = handle_pending_navigation(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                               active_specp, active_widget_pathp, route_stack);
        if (nav_rc < 0) {
            return -1;
        }
        if (nav_rc > 0) {
            render_needed = 1;
        }
        if (!render_needed) {
            set_env_input(ctx, env_obj, NULL, 0, 0, 0);
            return 0;
        }
        int frame_rc = render_frame(ctx, r, *modp, ctx_obj, env_obj);
        set_env_input(ctx, env_obj, NULL, 0, 0, 0);
        return frame_rc;
    }

    if (render_frame(ctx, r, *modp, ctx_obj, env_obj) != 0) {
        set_env_input(ctx, env_obj, NULL, 0, 0, 0);
        return -1;
    }
    if (child_addressed && r->pending_bubble && module_has_on_input(ctx, *modp)) {
        r->pending_bubble = 0;
        JSValue events = js_input_events_array_from_env(ctx, env_obj, kind);
        int render_needed = 0;
        int rc = call_on_input(ctx, *modp, events, env_obj, &render_needed);
        JS_FreeValue(ctx, events);
        if (rc < 0 || (render_needed && render_frame(ctx, r, *modp, ctx_obj, env_obj) != 0)) return -1;
    }
    int nav_rc = handle_pending_navigation(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                           active_specp, active_widget_pathp, route_stack);
    set_env_input(ctx, env_obj, NULL, 0, 0, 0);
    return nav_rc < 0 ? -1 : 0;
}

int dispatch_touch_drag(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                               JSValueConst env_obj, const Options *opts, char **state_pathp,
                               char **active_specp, char **active_widget_pathp,
                               RouteStack *route_stack, int start_x, int start_y,
                               int x, int y, int ended, int *drag_count,
                               const GestureTarget *target) {
    const char *pressed = target && target->hit[0] ? target->hit : NULL;
    if (ended && drag_count) {
        (*drag_count)++;
    }
    printf("interactive_drag_%s start=%d,%d end=%d,%d dx=%d dy=%d pressed=%s\n",
           ended ? "end" : "active",
           start_x, start_y, x, y, x - start_x, y - start_y,
           pressed ? pressed : "(none)");
    fflush(stdout);

    begin_input_dispatch(r, NULL, target, ended ? "dragend" : "drag");
    set_env_drag_input(ctx, env_obj, start_x, start_y, x, y, !ended, ended, pressed);
    return deliver_env_input(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                             active_specp, active_widget_pathp, route_stack, "drag");
}

int dispatch_synthetic_drag(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                                   JSValueConst env_obj, const Options *opts, char **state_pathp,
                                   char **active_specp, char **active_widget_pathp,
                                   RouteStack *route_stack, int start_x, int start_y,
                                   int end_x, int end_y) {
    int count = 0;
    GestureTarget target;
    gesture_target_at(r, start_x, start_y, &target);
    if (dispatch_touch_drag(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                            active_specp, active_widget_pathp, route_stack,
                            start_x, start_y, end_x, end_y, 0, NULL, &target) != 0) {
        return -1;
    }
    if (dispatch_touch_drag(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                            active_specp, active_widget_pathp, route_stack,
                            start_x, start_y, end_x, end_y, 1, &count, &target) != 0) {
        return -1;
    }
    set_env_input(ctx, env_obj, NULL, 0, 0, 0);
    if (render_persist_frame_to_state_report(ctx, r, *modp, ctx_obj, env_obj, opts, *state_pathp,
                                             opts->report_each_frame,
                                             active_specp ? *active_specp : NULL, route_stack) != 0) {
        return -1;
    }
    printf("input_drag=%d,%d:%d,%d\n", start_x, start_y, end_x, end_y);
    return 0;
}

int dispatch_touch_swipe(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                                JSValueConst env_obj, const Options *opts, char **state_pathp,
                                char **active_specp, char **active_widget_pathp,
                                RouteStack *route_stack, const char *dir,
                                int start_x, int start_y, int end_x, int end_y,
                                int *swipe_count, const GestureTarget *target) {
    (*swipe_count)++;
    printf("interactive_swipe=%s start=%d,%d end=%d,%d dx=%d dy=%d\n",
           dir, start_x, start_y, end_x, end_y, end_x - start_x, end_y - start_y);
    fflush(stdout);

    begin_input_dispatch(r, NULL, target, "swipe");
    set_env_swipe_input(ctx, env_obj, dir, start_x, start_y, end_x, end_y);
    if (deliver_env_input(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                          active_specp, active_widget_pathp, route_stack, "swipe") != 0) {
        return -1;
    }
    set_env_input(ctx, env_obj, NULL, 0, 0, 0);
    if (render_persist_frame_to_state_report(ctx, r, *modp, ctx_obj, env_obj, opts, *state_pathp,
                                             opts->report_each_frame,
                                             active_specp ? *active_specp : NULL, route_stack) != 0) {
        return -1;
    }
    return 0;
}

int dispatch_synthetic_swipe(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                                    JSValueConst env_obj, const Options *opts, char **state_pathp,
                                    char **active_specp, char **active_widget_pathp,
                                    RouteStack *route_stack, const char *dir) {
    int margin_x = r->width / 4;
    int margin_y = r->height / 4;
    int cx = r->width / 2;
    int cy = r->height / 2;
    int sx = cx, sy = cy, ex = cx, ey = cy;
    if (strcmp(dir, "left") == 0) {
        sx = r->width - margin_x;
        ex = margin_x;
    } else if (strcmp(dir, "right") == 0) {
        sx = margin_x;
        ex = r->width - margin_x;
    } else if (strcmp(dir, "up") == 0) {
        sy = r->height - margin_y;
        ey = margin_y;
    } else if (strcmp(dir, "down") == 0) {
        sy = margin_y;
        ey = r->height - margin_y;
    } else {
        fprintf(stderr, "invalid swipe dir: %s\n", dir);
        return -1;
    }
    int count = 0;
    GestureTarget target;
    gesture_target_at(r, sx, sy, &target);
    return dispatch_touch_swipe(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                active_specp, active_widget_pathp, route_stack,
                                dir, sx, sy, ex, ey, &count, &target);
}
