/* engine/widgets.c -- Child composition (env.render/renderIcon), navigate/back/close, and the route stack.
 * Part of the Berrry widget engine; see docs/architecture.md. */
#include "engine.h"

static int js_object_int_prop(JSContext *ctx, JSValueConst obj, const char *name, int def);
static void spec_abbrev(const char *spec, char *out, size_t out_len);
static void draw_placeholder_icon(Runner *r, int x, int y, int w, int h, const char *spec);
static int env_input_is_live(JSContext *ctx, JSValueConst env_obj);
static void push_pending_back(JSContext *ctx, JSValueConst env_obj);
static void route_frame_clear(RouteFrame *frame);
static void route_stack_push(RouteStack *stack, const char *spec, const char *widget_path, const char *state_path,
                             const char *params_json);
static int route_stack_pop(RouteStack *stack, RouteFrame *out);
static char *take_pending_navigation(JSContext *ctx, JSValueConst env_obj, char **params_json_out);
static int take_pending_back(JSContext *ctx, JSValueConst env_obj);
static void replace_env_state(JSContext *ctx, JSValueConst env_obj, const char *state_path,
                              const char *params_json, const char *spec);
static JSValue route_frame_to_js(JSContext *ctx, const char *spec, const char *params_json);
static char *js_object_params_json(JSContext *ctx, JSValueConst obj);
static void restore_route_stack_from_js(JSContext *ctx, Runner *r, const Options *opts,
                                        JSValueConst stack_obj, RouteStack *route_stack);
static int switch_route(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst env_obj,
                        const char *label, const char *next_spec, const char *next_widget_path,
                        const char *next_state_path, const char *next_params_json, char **active_specp,
                        char **active_widget_pathp, char **state_pathp);
static int switch_to_fallback(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst env_obj,
                              const Options *opts, char **state_pathp,
                              char **active_specp, char **active_widget_pathp,
                              RouteStack *route_stack, const char *requested_spec,
                              const char *reason, int push_current);

static int js_object_int_prop(JSContext *ctx, JSValueConst obj, const char *name, int def) {
    JSValue v = JS_GetPropertyStr(ctx, obj, name);
    if (JS_IsUndefined(v) || JS_IsNull(v)) {
        JS_FreeValue(ctx, v);
        return def;
    }
    double d = (double)def;
    JS_ToFloat64(ctx, &d, v);
    JS_FreeValue(ctx, v);
    return round_double(d);
}

static void spec_abbrev(const char *spec, char *out, size_t out_len) {
    if (!out || out_len == 0) {
        return;
    }
    out[0] = '\0';
    const char *end = spec ? strpbrk(spec, "@(") : NULL;
    if (!end) {
        end = spec ? spec + strlen(spec) : spec;
    }
    const char *start = spec ? spec : "";
    for (const char *p = start; p < end; p++) {
        if (*p == '.') {
            start = p + 1;
        }
    }

    size_t n = 0;
    for (const char *p = start; p && p < end && n + 1 < out_len; p++) {
        if ((*p >= 'A' && *p <= 'Z') || (*p >= 'a' && *p <= 'z') || (*p >= '0' && *p <= '9')) {
            char ch = *p;
            if (ch >= 'a' && ch <= 'z') {
                ch = (char)(ch - 32);
            }
            out[n++] = ch;
            if (n >= 2) {
                break;
            }
        }
    }
    if (n == 0 && out_len > 1) {
        out[n++] = '?';
    }
    out[n] = '\0';
}

static void draw_placeholder_icon(Runner *r, int x, int y, int w, int h, const char *spec) {
    if (w <= 0 || h <= 0) {
        return;
    }
    int old_gray = r->gray;
    int old_line_width = r->line_width;
    int old_font_size = r->font_size;
    double old_alpha = r->alpha;

    int radius = (w < h ? w : h) / 8;
    if (radius < 4) {
        radius = 4;
    }
    r->alpha = 1.0;
    r->line_width = 2;
    fill_round_rect(r, x, y, w, h, radius, 0xff);
    stroke_rect(r, x, y, w, h, 0x00);

    char label[8];
    spec_abbrev(spec, label, sizeof(label));
    r->font_size = w / 4;
    if (r->font_size < 14) r->font_size = 14;
    if (r->font_size > 30) r->font_size = 30;
    int tw = text_width(r, label);
    int th = text_height(r);
    draw_text(r, x + (w - tw) / 2, y + (h - th) / 2, label, 0x00);

    r->gray = old_gray;
    r->line_width = old_line_width;
    r->font_size = old_font_size;
    r->alpha = old_alpha;
}
/* Last onInput return's `handled`, or -1 when it returned a bare boolean and
 * said nothing about handling. Read straight after call_on_input; only
 * --trace-input consumes it today, and step 5's bubbling will. */
int g_last_on_input_handled = -1;
/* Did ANY onInput this frame claim the event -- the nav-stack widget's own, or
 * any child dispatched during its render? g_last_on_input_handled only reports
 * the most recent call, so a later child returning handled=0 would erase an
 * earlier claim. Back/Escape needs the accumulated answer, because an
 * unconverted host renders its children before anyone can veto the pop. */
int g_frame_claimed = 0;

/* Is there an input pulse worth handing to an embedded child? Mirrors what a
 * widget would look at: a resolved hitZone, a key/text, or a live touch or
 * swipe. Returns 0 during ordinary repaints so children aren't re-fed a stale
 * event every frame. */
static int env_input_is_live(JSContext *ctx, JSValueConst env_obj) {
    JSValue input = JS_GetPropertyStr(ctx, env_obj, "input");
    if (!JS_IsObject(input)) { JS_FreeValue(ctx, input); return 0; }
    int live = 0;
    static const char *str_keys[] = { "hit", "pressed", "key", "text" };
    for (size_t i = 0; i < sizeof(str_keys) / sizeof(str_keys[0]) && !live; i++) {
        JSValue v = JS_GetPropertyStr(ctx, input, str_keys[i]);
        if (JS_IsString(v)) {
            const char *s = JS_ToCString(ctx, v);
            if (s && *s) live = 1;
            if (s) JS_FreeCString(ctx, s);
        }
        JS_FreeValue(ctx, v);
    }
    static const char *obj_keys[] = { "touch", "swipe", "drag" };
    for (size_t i = 0; i < sizeof(obj_keys) / sizeof(obj_keys[0]) && !live; i++) {
        JSValue o = JS_GetPropertyStr(ctx, input, obj_keys[i]);
        if (JS_IsObject(o)) {
            JSValue a = JS_GetPropertyStr(ctx, o, "active");
            if (JS_ToBool(ctx, a)) live = 1;
            JS_FreeValue(ctx, a);
        }
        JS_FreeValue(ctx, o);
    }
    if (!live) {
        JSValue touch = JS_GetPropertyStr(ctx, input, "touch");
        if (JS_IsObject(touch)) {
            JSValue type = JS_GetPropertyStr(ctx, touch, "type");
            if (JS_IsString(type)) {
                const char *s = JS_ToCString(ctx, type);
                if (s && strcmp(s, "cancel") == 0) live = 1;
                if (s) JS_FreeCString(ctx, s);
            }
            JS_FreeValue(ctx, type);
        }
        JS_FreeValue(ctx, touch);
    }
    JS_FreeValue(ctx, input);
    return live;
}

JSValue js_env_render_icon(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 2 || !JS_IsObject(argv[1])) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    const char *spec = JS_ToCString(ctx, argv[0]);
    int x = js_object_int_prop(ctx, argv[1], "x", 0);
    int y = js_object_int_prop(ctx, argv[1], "y", 0);
    int w = js_object_int_prop(ctx, argv[1], "w", 64);
    int h = js_object_int_prop(ctx, argv[1], "h", 64);
    int rendered = 0;
    char *icon_path = find_icon_path_for_spec(r, spec ? spec : "");
    if (icon_path) {
        JSValue icon = load_commonjs(ctx, icon_path);
        if (!JS_IsException(icon) && JS_IsFunction(ctx, icon)) {
            JSValue ctx_obj = JS_GetPropertyStr(ctx, this_val, "_ctx");
            if (!JS_IsUndefined(ctx_obj)) {
                int old_clip_enabled = r->clip_enabled;
                int old_clip_x = r->clip_x;
                int old_clip_y = r->clip_y;
                int old_clip_w = r->clip_w;
                int old_clip_h = r->clip_h;
                int old_draw_offset_x = r->draw_offset_x;
                int old_draw_offset_y = r->draw_offset_y;

                int clip_x = x;
                int clip_y = y;
                int clip_w = w;
                int clip_h = h;
                if (old_clip_enabled) {
                    int x0 = clip_x > old_clip_x ? clip_x : old_clip_x;
                    int y0 = clip_y > old_clip_y ? clip_y : old_clip_y;
                    int x1 = clip_x + clip_w < old_clip_x + old_clip_w ? clip_x + clip_w : old_clip_x + old_clip_w;
                    int y1 = clip_y + clip_h < old_clip_y + old_clip_h ? clip_y + clip_h : old_clip_y + old_clip_h;
                    clip_x = x0;
                    clip_y = y0;
                    clip_w = x1 > x0 ? x1 - x0 : 0;
                    clip_h = y1 > y0 ? y1 - y0 : 0;
                }

                r->clip_enabled = 1;
                r->clip_x = clip_x;
                r->clip_y = clip_y;
                r->clip_w = clip_w;
                r->clip_h = clip_h;
                r->draw_offset_x = old_draw_offset_x + x;
                r->draw_offset_y = old_draw_offset_y + y;

                JSValue icon_env = JS_NewObject(ctx);
                JS_SetPropertyStr(ctx, icon_env, "w", JS_NewInt32(ctx, w));
                JS_SetPropertyStr(ctx, icon_env, "h", JS_NewInt32(ctx, h));
                JSValue args[2] = { ctx_obj, icon_env };
                JSValue ret = JS_Call(ctx, icon, JS_UNDEFINED, 2, args);
                if (JS_IsException(ret)) {
                    printf("icon_exception=%s\n", spec ? spec : "");
                    dump_exception(ctx);
                    JS_FreeValue(ctx, ret);
                } else {
                    rendered = 1;
                    JS_FreeValue(ctx, ret);
                }
                JS_FreeValue(ctx, icon_env);

                r->clip_enabled = old_clip_enabled;
                r->clip_x = old_clip_x;
                r->clip_y = old_clip_y;
                r->clip_w = old_clip_w;
                r->clip_h = old_clip_h;
                r->draw_offset_x = old_draw_offset_x;
                r->draw_offset_y = old_draw_offset_y;
            }
            JS_FreeValue(ctx, ctx_obj);
        } else if (JS_IsException(icon)) {
            printf("icon_load_exception=%s\n", spec ? spec : "");
            dump_exception(ctx);
        }
        JS_FreeValue(ctx, icon);
        free(icon_path);
    }
    if (!rendered) {
        draw_placeholder_icon(r, x, y, w, h, spec ? spec : "");
    }
    if (spec) {
        JS_FreeCString(ctx, spec);
    }
    return JS_UNDEFINED;
}

JSValue js_env_render(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    if (argc < 1) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    const char *spec = JS_ToCString(ctx, argv[0]);
    int x = 0;
    int y = 0;
    int w = r->width;
    int h = r->height;
    int embedded = 0;
    int want_focus = 0;
    int persistent = 1;
    if (argc >= 2 && JS_IsObject(argv[1])) {
        x = js_object_int_prop(ctx, argv[1], "x", x);
        y = js_object_int_prop(ctx, argv[1], "y", y);
        w = js_object_int_prop(ctx, argv[1], "w", w);
        h = js_object_int_prop(ctx, argv[1], "h", h);
        JSValue e = JS_GetPropertyStr(ctx, argv[1], "embedded");
        embedded = JS_ToBool(ctx, e);
        JS_FreeValue(ctx, e);
        JSValue fo = JS_GetPropertyStr(ctx, argv[1], "focus");
        want_focus = JS_ToBool(ctx, fo);
        JS_FreeValue(ctx, fo);
        JSValue pv = JS_GetPropertyStr(ctx, argv[1], "persistent");
        if (!JS_IsUndefined(pv)) {
            persistent = JS_ToBool(ctx, pv);
        }
        JS_FreeValue(ctx, pv);
    }
    /* The keyboard is a runtime input device. Even if a caller forgets to
     * declare the scope, it can never acquire a durable child-state slot. */
    if (spec && strncmp(spec, "input.keyboard@", strlen("input.keyboard@")) == 0) {
        persistent = 0;
    }
    if (w <= 0 || h <= 0) {
        if (spec) JS_FreeCString(ctx, spec);
        return JS_UNDEFINED;
    }

    char *child_path = find_index_path_for_spec(r, spec ? spec : "");
    if (!child_path) {
        draw_placeholder_icon(r, r->draw_offset_x + x, r->draw_offset_y + y, w, h,
                              spec ? spec : "embedded widget");
        if (spec) JS_FreeCString(ctx, spec);
        return JS_UNDEFINED;
    }

    JSValue child = load_commonjs(ctx, child_path);
    free(child_path);
    if (JS_IsException(child)) {
        printf("render_child_load_exception=%s\n", spec ? spec : "");
        dump_exception(ctx);
        if (spec) JS_FreeCString(ctx, spec);
        return JS_ThrowInternalError(ctx, "embedded render load failed");
    }

    JSValue ctx_obj = JS_GetPropertyStr(ctx, this_val, "_ctx");
    if (JS_IsUndefined(ctx_obj)) {
        JS_FreeValue(ctx, child);
        if (spec) JS_FreeCString(ctx, spec);
        return JS_UNDEFINED;
    }

    JSValue params = JS_NewObject(ctx);
    if (argc >= 2 && JS_IsObject(argv[1])) {
        JSValue p = JS_GetPropertyStr(ctx, argv[1], "params");
        if (JS_IsObject(p)) {
            JS_FreeValue(ctx, params);
            params = JS_DupValue(ctx, p);
        }
        JS_FreeValue(ctx, p);
    }

    JSValue params_json = JS_JSONStringify(ctx, params, JS_UNDEFINED, JS_UNDEFINED);
    const char *params_s = NULL;
    if (!JS_IsException(params_json)) {
        params_s = JS_ToCString(ctx, params_json);
    } else {
        JSValue ex = JS_GetException(ctx);
        JS_FreeValue(ctx, ex);
    }
    char state_key[512];
    snprintf(state_key, sizeof(state_key), "%s|%s", spec ? spec : "widget", params_s ? params_s : "{}");
    if (params_s) JS_FreeCString(ctx, params_s);
    JS_FreeValue(ctx, params_json);

    const char *state_store_name = persistent ? "_embeddedState" : "_embeddedRuntimeState";
    const char *inited_store_name = persistent ? "_embeddedInited" : "_embeddedRuntimeInited";
    JSValue state_store = JS_GetPropertyStr(ctx, this_val, state_store_name);
    if (!JS_IsObject(state_store)) {
        JS_FreeValue(ctx, state_store);
        state_store = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, (JSValue)this_val, state_store_name, JS_DupValue(ctx, state_store));
    }
    JSValue inited_store = JS_GetPropertyStr(ctx, this_val, inited_store_name);
    if (!JS_IsObject(inited_store)) {
        JS_FreeValue(ctx, inited_store);
        inited_store = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, (JSValue)this_val, inited_store_name, JS_DupValue(ctx, inited_store));
    }

    JSValue child_state = JS_GetPropertyStr(ctx, state_store, state_key);
    if (!JS_IsObject(child_state)) {
        JS_FreeValue(ctx, child_state);
        child_state = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, state_store, state_key, JS_DupValue(ctx, child_state));
    }

    JSValue old_w = JS_GetPropertyStr(ctx, this_val, "w");
    JSValue old_h = JS_GetPropertyStr(ctx, this_val, "h");
    JSValue old_params = JS_GetPropertyStr(ctx, this_val, "params");
    JSValue old_state = JS_GetPropertyStr(ctx, this_val, "state");
    JSValue old_embedded = JS_GetPropertyStr(ctx, this_val, "embedded");

    JS_SetPropertyStr(ctx, (JSValue)this_val, "w", JS_NewInt32(ctx, w));
    JS_SetPropertyStr(ctx, (JSValue)this_val, "h", JS_NewInt32(ctx, h));
    JS_SetPropertyStr(ctx, (JSValue)this_val, "params", JS_DupValue(ctx, params));
    JS_SetPropertyStr(ctx, (JSValue)this_val, "state", JS_DupValue(ctx, child_state));
    JS_SetPropertyStr(ctx, (JSValue)this_val, "embedded", JS_NewBool(ctx, embedded));

    int old_clip_enabled = r->clip_enabled;
    int old_clip_x = r->clip_x;
    int old_clip_y = r->clip_y;
    int old_clip_w = r->clip_w;
    int old_clip_h = r->clip_h;
    int old_draw_offset_x = r->draw_offset_x;
    int old_draw_offset_y = r->draw_offset_y;

    int clip_x = old_draw_offset_x + x;
    int clip_y = old_draw_offset_y + y;
    int clip_w = w;
    int clip_h = h;
    if (old_clip_enabled) {
        int x0 = clip_x > old_clip_x ? clip_x : old_clip_x;
        int y0 = clip_y > old_clip_y ? clip_y : old_clip_y;
        int x1 = clip_x + clip_w < old_clip_x + old_clip_w ? clip_x + clip_w : old_clip_x + old_clip_w;
        int y1 = clip_y + clip_h < old_clip_y + old_clip_h ? clip_y + clip_h : old_clip_y + old_clip_h;
        clip_x = x0;
        clip_y = y0;
        clip_w = x1 > x0 ? x1 - x0 : 0;
        clip_h = y1 > y0 ? y1 - y0 : 0;
    }

    r->clip_enabled = 1;
    r->clip_x = clip_x;
    r->clip_y = clip_y;
    r->clip_w = clip_w;
    r->clip_h = clip_h;
    r->draw_offset_x = old_draw_offset_x + x;
    r->draw_offset_y = old_draw_offset_y + y;

    JSValue input_obj = JS_GetPropertyStr(ctx, this_val, "input");
    JSValue touch_obj = JS_IsObject(input_obj) ? JS_GetPropertyStr(ctx, input_obj, "touch") : JS_UNDEFINED;
    JSValue drag_obj = JS_IsObject(input_obj) ? JS_GetPropertyStr(ctx, input_obj, "drag") : JS_UNDEFINED;
    JSValue old_touch_x = JS_UNDEFINED;
    JSValue old_touch_y = JS_UNDEFINED;
    JSValue old_touch_down_x = JS_UNDEFINED;
    JSValue old_touch_down_y = JS_UNDEFINED;
    if (JS_IsObject(touch_obj)) {
        old_touch_x = JS_GetPropertyStr(ctx, touch_obj, "x");
        old_touch_y = JS_GetPropertyStr(ctx, touch_obj, "y");
        old_touch_down_x = JS_GetPropertyStr(ctx, touch_obj, "downX");
        old_touch_down_y = JS_GetPropertyStr(ctx, touch_obj, "downY");
        double tx = 0.0;
        double ty = 0.0;
        double tdx = 0.0;
        double tdy = 0.0;
        JS_ToFloat64(ctx, &tx, old_touch_x);
        JS_ToFloat64(ctx, &ty, old_touch_y);
        JS_ToFloat64(ctx, &tdx, old_touch_down_x);
        JS_ToFloat64(ctx, &tdy, old_touch_down_y);
        JS_SetPropertyStr(ctx, touch_obj, "x", JS_NewInt32(ctx, round_double(tx - r->draw_offset_x)));
        JS_SetPropertyStr(ctx, touch_obj, "y", JS_NewInt32(ctx, round_double(ty - r->draw_offset_y)));
        JS_SetPropertyStr(ctx, touch_obj, "downX", JS_NewInt32(ctx, round_double(tdx - r->draw_offset_x)));
        JS_SetPropertyStr(ctx, touch_obj, "downY", JS_NewInt32(ctx, round_double(tdy - r->draw_offset_y)));
    }
    JSValue old_drag_start_x = JS_UNDEFINED;
    JSValue old_drag_start_y = JS_UNDEFINED;
    JSValue old_drag_x = JS_UNDEFINED;
    JSValue old_drag_y = JS_UNDEFINED;
    if (JS_IsObject(drag_obj)) {
        old_drag_start_x = JS_GetPropertyStr(ctx, drag_obj, "startX");
        old_drag_start_y = JS_GetPropertyStr(ctx, drag_obj, "startY");
        old_drag_x = JS_GetPropertyStr(ctx, drag_obj, "x");
        old_drag_y = JS_GetPropertyStr(ctx, drag_obj, "y");
        double dsx = 0.0;
        double dsy = 0.0;
        double dx = 0.0;
        double dy = 0.0;
        JS_ToFloat64(ctx, &dsx, old_drag_start_x);
        JS_ToFloat64(ctx, &dsy, old_drag_start_y);
        JS_ToFloat64(ctx, &dx, old_drag_x);
        JS_ToFloat64(ctx, &dy, old_drag_y);
        JS_SetPropertyStr(ctx, drag_obj, "startX", JS_NewInt32(ctx, round_double(dsx - r->draw_offset_x)));
        JS_SetPropertyStr(ctx, drag_obj, "startY", JS_NewInt32(ctx, round_double(dsy - r->draw_offset_y)));
        JS_SetPropertyStr(ctx, drag_obj, "x", JS_NewInt32(ctx, round_double(dx - r->draw_offset_x)));
        JS_SetPropertyStr(ctx, drag_obj, "y", JS_NewInt32(ctx, round_double(dy - r->draw_offset_y)));
    }

    /* The child owns every zone registered until it returns. state_key is
     * spec|params, which is exactly the instance identity env.render() already
     * uses to key state -- so two instances of one spec with different params
     * are distinct owners, as they must be. Overflow past MAX_WIDGET_DEPTH
     * keeps rendering and inherits the deepest recorded owner rather than
     * corrupting the stack. */
    char owner_key[OWNER_ID_LEN];
    owner_token(owner_key, sizeof(owner_key), state_key);
    /* FOCUS SEED + LIVENESS (step 6). {focus:true} means "this child owns the
     * keyboard while it is up" -- modal_host's single child, which the user
     * never taps first because it appears already open. It only seeds: a later
     * tap is free to move focus elsewhere and does not get stomped on the next
     * frame. focus_seen is the liveness half; a focus whose owner stops
     * rendering is dropped after the frame. */
    if (want_focus && !r->focus_owner[0]) {
        snprintf(r->focus_owner, sizeof(r->focus_owner), "%s", owner_key);
        r->focus_from_tap = 0;
    }
    if (r->focus_owner[0] && strcmp(r->focus_owner, owner_key) == 0) r->focus_seen = 1;
    int pushed_owner = 0;
    if (r->widget_depth < MAX_WIDGET_DEPTH) {
        snprintf(r->widget_stack[r->widget_depth], OWNER_ID_LEN, "%s", owner_key);
        r->widget_depth++;
        pushed_owner = 1;
    }

    int rc = 0;
    JSValue did_init = JS_GetPropertyStr(ctx, inited_store, state_key);
    if (!JS_ToBool(ctx, did_init)) {
        if (call_optional(ctx, child, "init", this_val) != 0) {
            rc = -1;
        } else {
            JS_SetPropertyStr(ctx, inited_store, state_key, JS_NewBool(ctx, 1));
        }
    }
    JS_FreeValue(ctx, did_init);

    /* Dispatch the child's own onInput before drawing it. The top-level
     * onInput hook only ever fires for the nav-stack widget, so a child that
     * moved all its input handling into onInput -- app.ask@full and
     * app.pick@full, the canonical modal/inline children -- had no path to
     * receive anything: taps registered a hitZone and nothing consumed them.
     * Touch/drag coordinates were translated into the child's space above, so
     * this runs in the same frame of reference as its render. */
    /* ADDRESSED DELIVERY (step 3). A tap belongs to exactly one widget: the one
     * that registered the zone under the finger. Feeding it to every embedded
     * child and letting them filter by id string is why two children using the
     * same stdlib control both respond -- drawPageIndicator registers
     * "_page_next" in each, and a tap on one arrow pages both.
     *
     * Only location-addressed events are narrowed. Keys and swipes have no zone
     * to own them; those keep reaching every child until focus (step 6) and the
     * swipe rule give them a target of their own.
     *
     * --broadcast-input restores the old behaviour for a bisect. */
    int addressed_ok = 1;
    if (!r->broadcast_input && r->current_hit_owner_valid) {
        addressed_ok = strcmp(r->current_hit_owner, owner_key) == 0;
    }

    if (r->trace_input) {
        printf("input_gate owner=%s reached=1 rc=%d addressed=%d has_oninput=%d live=%d\n",
               state_key, rc, addressed_ok,
               module_has_on_input(ctx, child) ? 1 : 0,
               env_input_is_live(ctx, this_val) ? 1 : 0);
        fflush(stdout);
    }
    if (rc == 0 && addressed_ok && module_has_on_input(ctx, child) &&
        env_input_is_live(ctx, this_val) && child_should_consume(r, owner_key)) {
        JSValue events = js_input_events_array_from_env(ctx, this_val, "tap");
        int child_render_needed = 0;
        if (call_on_input(ctx, child, events, this_val, &child_render_needed) < 0) {
            rc = -1;
        }
        if (r->trace_input) {
            printf("input_trace target=child owner=%s repaint=%d handled=%s\n",
                   state_key, child_render_needed ? 1 : 0,
                   g_last_on_input_handled < 0 ? "?" : (g_last_on_input_handled ? "1" : "0"));
            fflush(stdout);
        }
        /* Only an explicit `handled: false` bubbles. A bare boolean says
         * nothing about handling (it means "repaint me"), so an unconverted
         * widget never starts a bubble it did not ask for. */
        if (g_last_on_input_handled == 0) r->pending_bubble = 1;
        else if (g_last_on_input_handled > 0) r->pending_bubble = 0;
        JS_FreeValue(ctx, events);
    }

    if (rc == 0 && call_render(ctx, child, ctx_obj, this_val) != 0) {
        rc = -1;
    }

    /* BUBBLING (step 5). This frame's child is an ancestor of whoever declined
     * below it, and the addressed gate deliberately skipped it -- it owns no
     * zone under the finger. Offer it the event now. Runs after call_render so
     * the whole subtree below has already had its say. */
    if (rc == 0 && r->pending_bubble && !addressed_ok &&
        module_has_on_input(ctx, child) && env_input_is_live(ctx, this_val) &&
        child_should_consume(r, owner_key)) {
        JSValue events = js_input_events_array_from_env(ctx, this_val, "tap");
        int bubbled_render = 0;
        if (call_on_input(ctx, child, events, this_val, &bubbled_render) < 0) rc = -1;
        if (r->trace_input) {
            printf("input_trace target=bubble owner=%s repaint=%d handled=%s\n",
                   state_key, bubbled_render ? 1 : 0,
                   g_last_on_input_handled < 0 ? "?" : (g_last_on_input_handled ? "1" : "0"));
            fflush(stdout);
        }
        if (g_last_on_input_handled > 0) r->pending_bubble = 0;
        JS_FreeValue(ctx, events);
    }

    if (pushed_owner && r->widget_depth > 0) {
        r->widget_depth--;
    }

    if (JS_IsObject(touch_obj)) {
        JS_SetPropertyStr(ctx, touch_obj, "x", old_touch_x);
        JS_SetPropertyStr(ctx, touch_obj, "y", old_touch_y);
        JS_SetPropertyStr(ctx, touch_obj, "downX", old_touch_down_x);
        JS_SetPropertyStr(ctx, touch_obj, "downY", old_touch_down_y);
    } else {
        JS_FreeValue(ctx, old_touch_x);
        JS_FreeValue(ctx, old_touch_y);
        JS_FreeValue(ctx, old_touch_down_x);
        JS_FreeValue(ctx, old_touch_down_y);
    }
    if (JS_IsObject(drag_obj)) {
        JS_SetPropertyStr(ctx, drag_obj, "startX", old_drag_start_x);
        JS_SetPropertyStr(ctx, drag_obj, "startY", old_drag_start_y);
        JS_SetPropertyStr(ctx, drag_obj, "x", old_drag_x);
        JS_SetPropertyStr(ctx, drag_obj, "y", old_drag_y);
    } else {
        JS_FreeValue(ctx, old_drag_start_x);
        JS_FreeValue(ctx, old_drag_start_y);
        JS_FreeValue(ctx, old_drag_x);
        JS_FreeValue(ctx, old_drag_y);
    }
    JS_FreeValue(ctx, drag_obj);
    JS_FreeValue(ctx, touch_obj);
    JS_FreeValue(ctx, input_obj);

    r->clip_enabled = old_clip_enabled;
    r->clip_x = old_clip_x;
    r->clip_y = old_clip_y;
    r->clip_w = old_clip_w;
    r->clip_h = old_clip_h;
    r->draw_offset_x = old_draw_offset_x;
    r->draw_offset_y = old_draw_offset_y;

    JS_SetPropertyStr(ctx, (JSValue)this_val, "w", old_w);
    JS_SetPropertyStr(ctx, (JSValue)this_val, "h", old_h);
    JS_SetPropertyStr(ctx, (JSValue)this_val, "params", old_params);
    JS_SetPropertyStr(ctx, (JSValue)this_val, "state", old_state);
    JS_SetPropertyStr(ctx, (JSValue)this_val, "embedded", old_embedded);

    JS_FreeValue(ctx, child_state);
    JS_FreeValue(ctx, state_store);
    JS_FreeValue(ctx, inited_store);
    JS_FreeValue(ctx, params);
    JS_FreeValue(ctx, ctx_obj);
    JS_FreeValue(ctx, child);
    if (spec) JS_FreeCString(ctx, spec);
    if (rc != 0) {
        return JS_ThrowInternalError(ctx, "embedded render failed");
    }
    return JS_UNDEFINED;
}

JSValue js_env_navigate(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    if (argc > 0) {
        const char *spec = JS_ToCString(ctx, argv[0]);
        if (spec) {
            printf("navigate=%s\n", spec);
            JS_SetPropertyStr(ctx, (JSValue)this_val, "lastNavigation", JS_NewString(ctx, spec));
            JS_FreeCString(ctx, spec);
        }
    }
    if (argc > 1) {
        JS_SetPropertyStr(ctx, (JSValue)this_val, "lastNavigationParams", JS_DupValue(ctx, argv[1]));
    }
    return JS_UNDEFINED;
}

/* lastBack COUNTS pops, it is not a flag. A widget that both recognises Back
 * and calls env.back() itself pops twice on Android (its own nav_pop, plus the
 * runtime's pop of the unclaimed event) -- as a bool the two collapsed into
 * one here, so the host runner reported a clean single pop for every
 * detect-and-pop widget and back-double-pop-audit.sh could never fail. */
static void push_pending_back(JSContext *ctx, JSValueConst env_obj) {
    JSValue cur = JS_GetPropertyStr(ctx, env_obj, "lastBack");
    int32_t n = 0;
    JS_ToInt32(ctx, &n, cur);
    JS_FreeValue(ctx, cur);
    if (n < 0) n = 0;
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "lastBack", JS_NewInt32(ctx, n + 1));
}

JSValue js_env_back(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)argc;
    (void)argv;
    printf("back=1\n");
    push_pending_back(ctx, this_val);
    return JS_UNDEFINED;
}

/* Was this event a request to go back? Escape, the Android/hardware Back key,
 * or a tap on the header's back zone. The three are one gesture as far as the
 * nav stack is concerned. */
int is_back_event(JSContext *ctx, JSValueConst env_obj) {
    JSValue input = JS_GetPropertyStr(ctx, env_obj, "input");
    if (!JS_IsObject(input)) { JS_FreeValue(ctx, input); return 0; }
    int back = 0;
    JSValue k = JS_GetPropertyStr(ctx, input, "key");
    if (JS_IsString(k)) {
        const char *ks = JS_ToCString(ctx, k);
        if (ks && (strcmp(ks, "Escape") == 0 || strcmp(ks, "Back") == 0)) back = 1;
        if (ks) JS_FreeCString(ctx, ks);
    }
    JS_FreeValue(ctx, k);
    if (!back) {
        JSValue h = JS_GetPropertyStr(ctx, input, "hit");
        if (JS_IsString(h)) {
            const char *hs = JS_ToCString(ctx, h);
            if (hs && (strcmp(hs, "back_btn") == 0 || strcmp(hs, "_nav_back") == 0)) back = 1;
            if (hs) JS_FreeCString(ctx, hs);
        }
        JS_FreeValue(ctx, h);
    }
    JS_FreeValue(ctx, input);
    return back;
}

JSValue js_env_close(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    if (argc < 1) {
        return JS_UNDEFINED;
    }
    const char *spec = JS_ToCString(ctx, argv[0]);
    if (!spec) {
        return JS_UNDEFINED;
    }

    JSValue params = JS_NewObject(ctx);
    if (argc >= 2 && JS_IsObject(argv[1])) {
        JS_FreeValue(ctx, params);
        params = JS_DupValue(ctx, argv[1]);
    }

    JSValue params_json = JS_JSONStringify(ctx, params, JS_UNDEFINED, JS_UNDEFINED);
    const char *params_s = NULL;
    if (!JS_IsException(params_json)) {
        params_s = JS_ToCString(ctx, params_json);
    } else {
        JSValue ex = JS_GetException(ctx);
        JS_FreeValue(ctx, ex);
    }

    char state_key[512];
    snprintf(state_key, sizeof(state_key), "%s|%s", spec, params_s ? params_s : "{}");
    JSAtom atom = JS_NewAtom(ctx, state_key);

    JSValue state_store = JS_GetPropertyStr(ctx, this_val, "_embeddedState");
    if (JS_IsObject(state_store)) {
        JS_DeleteProperty(ctx, state_store, atom, 0);
    }
    JS_FreeValue(ctx, state_store);

    JSValue runtime_state_store = JS_GetPropertyStr(ctx, this_val, "_embeddedRuntimeState");
    if (JS_IsObject(runtime_state_store)) {
        JS_DeleteProperty(ctx, runtime_state_store, atom, 0);
    }
    JS_FreeValue(ctx, runtime_state_store);

    JSValue inited_store = JS_GetPropertyStr(ctx, this_val, "_embeddedInited");
    if (JS_IsObject(inited_store)) {
        JS_DeleteProperty(ctx, inited_store, atom, 0);
    }
    JS_FreeValue(ctx, inited_store);

    JSValue runtime_inited_store = JS_GetPropertyStr(ctx, this_val, "_embeddedRuntimeInited");
    if (JS_IsObject(runtime_inited_store)) {
        JS_DeleteProperty(ctx, runtime_inited_store, atom, 0);
    }
    JS_FreeValue(ctx, runtime_inited_store);

    JS_FreeAtom(ctx, atom);
    if (params_s) JS_FreeCString(ctx, params_s);
    JS_FreeValue(ctx, params_json);
    JS_FreeValue(ctx, params);
    JS_FreeCString(ctx, spec);
    return JS_UNDEFINED;
}

static void route_frame_clear(RouteFrame *frame) {
    if (!frame) {
        return;
    }
    free(frame->spec);
    free(frame->widget_path);
    free(frame->state_path);
    free(frame->params_json);
    memset(frame, 0, sizeof(*frame));
}

void route_stack_free(RouteStack *stack) {
    if (!stack) {
        return;
    }
    for (int i = 0; i < stack->count; i++) {
        route_frame_clear(&stack->frames[i]);
    }
    stack->count = 0;
}

static void route_stack_push(RouteStack *stack, const char *spec, const char *widget_path, const char *state_path,
                             const char *params_json) {
    if (!stack || !spec || !widget_path || !state_path) {
        return;
    }
    if (stack->count >= MAX_ROUTE_STACK) {
        route_frame_clear(&stack->frames[0]);
        memmove(&stack->frames[0], &stack->frames[1], sizeof(RouteFrame) * (MAX_ROUTE_STACK - 1));
        memset(&stack->frames[MAX_ROUTE_STACK - 1], 0, sizeof(RouteFrame));
        stack->count = MAX_ROUTE_STACK - 1;
    }
    RouteFrame *frame = &stack->frames[stack->count++];
    frame->spec = xstrdup(spec);
    frame->widget_path = xstrdup(widget_path);
    frame->state_path = xstrdup(state_path);
    frame->params_json = xstrdup(params_json && *params_json ? params_json : "{}");
}

static int route_stack_pop(RouteStack *stack, RouteFrame *out) {
    if (!stack || !out || stack->count <= 0) {
        return 0;
    }
    stack->count--;
    *out = stack->frames[stack->count];
    memset(&stack->frames[stack->count], 0, sizeof(RouteFrame));
    return 1;
}

static char *take_pending_navigation(JSContext *ctx, JSValueConst env_obj, char **params_json_out) {
    if (params_json_out) {
        *params_json_out = xstrdup("{}");
    }
    JSValue nav = JS_GetPropertyStr(ctx, env_obj, "lastNavigation");
    if (JS_IsUndefined(nav) || JS_IsNull(nav)) {
        JS_FreeValue(ctx, nav);
        return NULL;
    }
    const char *s = JS_ToCString(ctx, nav);
    char *out = s && *s ? xstrdup(s) : NULL;
    if (s) {
        JS_FreeCString(ctx, s);
    }
    JS_FreeValue(ctx, nav);
    if (params_json_out) {
        JSValue params = JS_GetPropertyStr(ctx, env_obj, "lastNavigationParams");
        if (!JS_IsUndefined(params) && !JS_IsNull(params)) {
            free(*params_json_out);
            *params_json_out = json_stringify_or_empty(ctx, params);
        }
        JS_FreeValue(ctx, params);
    }
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "lastNavigation", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "lastNavigationParams", JS_UNDEFINED);
    return out;
}

/* Returns HOW MANY pops are pending, not whether any is. See
 * push_pending_back: two pops in one frame is the double-pop bug, and the
 * count is the only place it is visible. */
static int take_pending_back(JSContext *ctx, JSValueConst env_obj) {
    JSValue back = JS_GetPropertyStr(ctx, env_obj, "lastBack");
    int32_t pending = 0;
    JS_ToInt32(ctx, &pending, back);
    JS_FreeValue(ctx, back);
    if (pending < 0) pending = 0;
    if (pending) {
        JS_SetPropertyStr(ctx, (JSValue)env_obj, "lastBack", JS_NewInt32(ctx, 0));
    }
    return pending;
}

static void replace_env_state(JSContext *ctx, JSValueConst env_obj, const char *state_path,
                              const char *params_json, const char *spec) {
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "spec", JS_NewString(ctx, spec && *spec ? spec : ""));
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "state", load_state(ctx, state_path));
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "_embeddedState", load_child_state(ctx, state_path));
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "_embeddedInited", JS_NewObject(ctx));
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "params", parse_json_object_or_empty(ctx, params_json));
}

static JSValue route_frame_to_js(JSContext *ctx, const char *spec, const char *params_json) {
    JSValue obj = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, obj, "spec", JS_NewString(ctx, spec && *spec ? spec : ""));
    JS_SetPropertyStr(ctx, obj, "params", parse_json_object_or_empty(ctx, params_json));
    return obj;
}

char *js_object_string_prop(JSContext *ctx, JSValueConst obj, const char *name) {
    JSValue v = JS_GetPropertyStr(ctx, obj, name);
    const char *s = JS_ToCString(ctx, v);
    char *out = s && *s ? xstrdup(s) : NULL;
    if (s) {
        JS_FreeCString(ctx, s);
    }
    JS_FreeValue(ctx, v);
    return out;
}

static char *js_object_params_json(JSContext *ctx, JSValueConst obj) {
    JSValue params = JS_GetPropertyStr(ctx, obj, "params");
    char *out = JS_IsObject(params) ? json_stringify_or_empty(ctx, params) : xstrdup("{}");
    JS_FreeValue(ctx, params);
    return out;
}

int save_route_session(JSContext *ctx, JSValueConst env_obj, const Options *opts,
                              const char *active_spec, const RouteStack *route_stack) {
    if (!opts || !opts->state_path || !*opts->state_path || !active_spec || !*active_spec) {
        return 0;
    }

    char *path = route_session_path_for_state(opts->state_path);
    if (!path) {
        return 0;
    }

    char *active_params = env_params_json(ctx, env_obj);
    JSValue root = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, root, "version", JS_NewInt32(ctx, 1));
    JS_SetPropertyStr(ctx, root, "active", route_frame_to_js(ctx, active_spec, active_params));
    free(active_params);

    JSValue stack = JS_NewArray(ctx);
    uint32_t count = 0;
    if (route_stack) {
        for (int i = 0; i < route_stack->count; i++) {
            const RouteFrame *frame = &route_stack->frames[i];
            if (!frame->spec || !*frame->spec) {
                continue;
            }
            JS_SetPropertyUint32(ctx, stack, count++,
                                 route_frame_to_js(ctx, frame->spec, frame->params_json));
        }
    }
    JS_SetPropertyStr(ctx, root, "stack", stack);

    int rc = save_json_value(ctx, root, path, "route session");
    JS_FreeValue(ctx, root);
    free(path);
    return rc;
}

static void restore_route_stack_from_js(JSContext *ctx, Runner *r, const Options *opts,
                                        JSValueConst stack_obj, RouteStack *route_stack) {
    if (!route_stack || !JS_IsObject(stack_obj)) {
        return;
    }
    JSValue len_v = JS_GetPropertyStr(ctx, stack_obj, "length");
    int32_t len = 0;
    JS_ToInt32(ctx, &len, len_v);
    JS_FreeValue(ctx, len_v);
    if (len < 0) {
        len = 0;
    }
    if (len > MAX_ROUTE_STACK) {
        len = MAX_ROUTE_STACK;
    }

    route_stack_free(route_stack);
    for (int32_t i = 0; i < len; i++) {
        JSValue item = JS_GetPropertyUint32(ctx, stack_obj, (uint32_t)i);
        if (!JS_IsObject(item)) {
            JS_FreeValue(ctx, item);
            continue;
        }
        char *spec = js_object_string_prop(ctx, item, "spec");
        char *params = js_object_params_json(ctx, item);
        char *widget_path = spec ? find_index_path_for_spec(r, spec) : NULL;
        char *state_path = spec ? state_path_for_spec(opts->state_path, spec) : NULL;
        if (spec && widget_path && state_path) {
            route_stack_push(route_stack, spec, widget_path, state_path, params);
        } else if (spec) {
            printf("route_restore_stack_missing=%s\n", spec);
        }
        free(spec);
        free(params);
        free(widget_path);
        free(state_path);
        JS_FreeValue(ctx, item);
    }
}

int restore_route_session(JSContext *ctx, Runner *r, const Options *opts, JSValue *modp,
                                 JSValueConst env_obj, char **active_specp,
                                 char **active_widget_pathp, char **state_pathp,
                                 RouteStack *route_stack) {
    if (!opts || !opts->state_path || !*opts->state_path) {
        return 0;
    }
    // --no-restore: load exactly the --state file given, ignoring any route
    // left beside it. Restoring a route swaps state_path to a spec-derived
    // name, so an explicitly seeded state was being silently discarded and the
    // widget rendered its empty screen instead. That is right for an
    // interactive session resuming itself and wrong for a one-shot render.
    if (opts->no_restore) {
        return 0;
    }
    char *path = route_session_path_for_state(opts->state_path);
    if (!path || !file_exists(path)) {
        free(path);
        return 0;
    }

    JSValue root = load_state(ctx, path);
    JSValue active = JS_GetPropertyStr(ctx, root, "active");
    if (!JS_IsObject(active)) {
        JS_FreeValue(ctx, active);
        JS_FreeValue(ctx, root);
        free(path);
        return 0;
    }

    char *spec = js_object_string_prop(ctx, active, "spec");
    char *params = js_object_params_json(ctx, active);
    char *widget_path = spec ? find_index_path_for_spec(r, spec) : NULL;
    char *state_path = spec ? state_path_for_spec(opts->state_path, spec) : NULL;
    if (!spec || !widget_path || !state_path) {
        if (spec) {
            printf("route_restore_missing=%s\n", spec);
        }
        free(spec);
        free(params);
        free(widget_path);
        free(state_path);
        JS_FreeValue(ctx, active);
        JS_FreeValue(ctx, root);
        free(path);
        return 0;
    }

    JSValue next_mod = load_commonjs(ctx, widget_path);
    if (JS_IsException(next_mod)) {
        printf("route_restore_load_failed=%s\n", spec);
        dump_exception(ctx);
        free(spec);
        free(params);
        free(widget_path);
        free(state_path);
        JS_FreeValue(ctx, active);
        JS_FreeValue(ctx, root);
        free(path);
        return 0;
    }

    JSValue stack_obj = JS_GetPropertyStr(ctx, root, "stack");
    restore_route_stack_from_js(ctx, r, opts, stack_obj, route_stack);
    JS_FreeValue(ctx, stack_obj);

    JS_FreeValue(ctx, *modp);
    *modp = next_mod;
    replace_env_state(ctx, env_obj, state_path, params, spec);
    free(*active_specp);
    free(*active_widget_pathp);
    free(*state_pathp);
    *active_specp = xstrdup(spec);
    *active_widget_pathp = xstrdup(widget_path);
    *state_pathp = xstrdup(state_path);
    printf("route_restore=%s stack=%d\n", spec, route_stack ? route_stack->count : 0);

    free(spec);
    free(params);
    free(widget_path);
    free(state_path);
    JS_FreeValue(ctx, active);
    JS_FreeValue(ctx, root);
    free(path);
    return 1;
}

static int switch_route(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst env_obj,
                        const char *label, const char *next_spec, const char *next_widget_path,
                        const char *next_state_path, const char *next_params_json, char **active_specp,
                        char **active_widget_pathp, char **state_pathp) {
    printf("%s_path=%s state=%s\n", label, next_widget_path, next_state_path);
    /* A screen change blurs. The liveness check would catch this a frame later
     * anyway, but "a frame later" is long enough for a key to be addressed to a
     * widget that is no longer on screen, and dropped. */
    r->focus_owner[0] = '\0';

    JSValue next_mod = load_commonjs(ctx, next_widget_path);
    if (JS_IsException(next_mod)) {
        dump_exception(ctx);
        return -1;
    }

    if (save_state(ctx, env_obj, *state_pathp) != 0) {
        JS_FreeValue(ctx, next_mod);
        return -1;
    }
    if (call_optional(ctx, *modp, "destroy", env_obj) != 0) {
        printf("%s_destroy_failed=%s\n", label, *active_specp ? *active_specp : "");
    }

    JSValue old_state = JS_GetPropertyStr(ctx, env_obj, "state");
    JSValue old_params = JS_GetPropertyStr(ctx, env_obj, "params");
    JSValue old_embedded_state = JS_GetPropertyStr(ctx, env_obj, "_embeddedState");
    JSValue old_embedded_inited = JS_GetPropertyStr(ctx, env_obj, "_embeddedInited");
    replace_env_state(ctx, env_obj, next_state_path, next_params_json, next_spec);
    set_env_input(ctx, env_obj, NULL, 0, 0, 0);
    if (call_optional(ctx, next_mod, "init", env_obj) != 0) {
        JS_SetPropertyStr(ctx, (JSValue)env_obj, "state", old_state);
        JS_SetPropertyStr(ctx, (JSValue)env_obj, "params", old_params);
        JS_SetPropertyStr(ctx, (JSValue)env_obj, "_embeddedState", old_embedded_state);
        JS_SetPropertyStr(ctx, (JSValue)env_obj, "_embeddedInited", old_embedded_inited);
        JS_FreeValue(ctx, next_mod);
        return -1;
    }
    JS_FreeValue(ctx, old_state);
    JS_FreeValue(ctx, old_params);
    JS_FreeValue(ctx, old_embedded_state);
    JS_FreeValue(ctx, old_embedded_inited);
    JS_FreeValue(ctx, *modp);
    *modp = next_mod;

    free(*active_specp);
    free(*active_widget_pathp);
    free(*state_pathp);
    *active_specp = xstrdup(next_spec);
    *active_widget_pathp = xstrdup(next_widget_path);
    *state_pathp = xstrdup(next_state_path);
    return 1;
}

static int switch_to_fallback(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst env_obj,
                              const Options *opts, char **state_pathp,
                              char **active_specp, char **active_widget_pathp,
                              RouteStack *route_stack, const char *requested_spec,
                              const char *reason, int push_current) {
    const char *fallback_spec_name = "app.kindle.unsupported@full()";
    if (requested_spec && strcmp(requested_spec, fallback_spec_name) == 0) {
        return -1;
    }

    char *fallback_path = find_index_path_for_spec(r, fallback_spec_name);
    if (!fallback_path) {
        printf("fallback_missing=%s requested=%s reason=%s\n",
               fallback_spec_name, requested_spec ? requested_spec : "", reason ? reason : "");
        return -1;
    }

    char *fallback_state = state_path_for_spec(opts->state_path, fallback_spec_name);
    char *fallback_params = fallback_params_json(ctx, requested_spec, reason);
    char *prev_spec = xstrdup(*active_specp);
    char *prev_widget_path = xstrdup(*active_widget_pathp);
    char *prev_state_path = xstrdup(*state_pathp);
    char *prev_params = env_params_json(ctx, env_obj);

    int rc = switch_route(ctx, r, modp, env_obj, "fallback", fallback_spec_name,
                          fallback_path, fallback_state, fallback_params,
                          active_specp, active_widget_pathp, state_pathp);
    if (rc > 0 && push_current) {
        route_stack_push(route_stack, prev_spec, prev_widget_path, prev_state_path, prev_params);
    }

    free(prev_spec);
    free(prev_widget_path);
    free(prev_state_path);
    free(prev_params);
    free(fallback_path);
    free(fallback_state);
    free(fallback_params);
    return rc;
}

int handle_pending_navigation(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                                     JSValueConst env_obj, const Options *opts, char **state_pathp,
                                     char **active_specp, char **active_widget_pathp,
                                     RouteStack *route_stack) {
    int pending_back = take_pending_back(ctx, env_obj);
    if (pending_back > 0) {
        int rc = 0;
        /* One switch_route per pending pop. A detect-and-pop widget queues two,
         * and each is reported -- at the nav root that reads as back_empty=1
         * twice, which is what the double-pop audit counts. */
        for (int i = 0; i < pending_back; i++) {
            RouteFrame prev;
            memset(&prev, 0, sizeof(prev));
            if (!route_stack_pop(route_stack, &prev)) {
                printf("back_empty=1\n");
                continue;
            }
            rc = switch_route(ctx, r, modp, env_obj, "back", prev.spec, prev.widget_path,
                              prev.state_path, prev.params_json,
                              active_specp, active_widget_pathp, state_pathp);
            route_frame_clear(&prev);
        }
        if (rc > 0 && save_route_session(ctx, env_obj, opts,
                                         active_specp ? *active_specp : NULL,
                                         route_stack) != 0) {
            return -1;
        }
        return rc;
    }

    char *params_json = NULL;
    char *spec = take_pending_navigation(ctx, env_obj, &params_json);
    if (!spec) {
        free(params_json);
        return 0;
    }

    char *widget_path = find_index_path_for_spec(r, spec);
    if (!widget_path) {
        printf("navigate_missing=%s\n", spec);
        int rc = switch_to_fallback(ctx, r, modp, env_obj, opts, state_pathp,
                                    active_specp, active_widget_pathp, route_stack,
                                    spec, "route is not staged on this device", 1);
        if (rc > 0 && save_route_session(ctx, env_obj, opts,
                                         active_specp ? *active_specp : NULL,
                                         route_stack) != 0) {
            rc = -1;
        }
        free(spec);
        free(params_json);
        return rc;
    }

    char *next_state_path = state_path_for_spec(opts->state_path, spec);
    char *prev_spec = xstrdup(*active_specp);
    char *prev_widget_path = xstrdup(*active_widget_pathp);
    char *prev_state_path = xstrdup(*state_pathp);
    char *prev_params = env_params_json(ctx, env_obj);

    int rc = switch_route(ctx, r, modp, env_obj, "navigate", spec, widget_path,
                          next_state_path, params_json,
                          active_specp, active_widget_pathp, state_pathp);
    if (rc > 0) {
        route_stack_push(route_stack, prev_spec, prev_widget_path, prev_state_path, prev_params);
        if (render_frame(ctx, r, *modp, ctx_obj, env_obj) != 0) {
            printf("navigate_render_failed=%s\n", spec);
            rc = switch_to_fallback(ctx, r, modp, env_obj, opts, state_pathp,
                                    active_specp, active_widget_pathp, route_stack,
                                    spec, "route failed to render on this device", 0);
        }
    } else {
        printf("navigate_failed=%s\n", spec);
        rc = switch_to_fallback(ctx, r, modp, env_obj, opts, state_pathp,
                                active_specp, active_widget_pathp, route_stack,
                                spec, "route failed to initialize on this device", 1);
    }

    free(prev_spec);
    free(prev_widget_path);
    free(prev_state_path);
    free(prev_params);
    free(widget_path);
    free(next_state_path);
    free(spec);
    free(params_json);
    if (rc > 0 && save_route_session(ctx, env_obj, opts,
                                     active_specp ? *active_specp : NULL,
                                     route_stack) != 0) {
        return -1;
    }
    return rc;
}

/* Keep the Back default in one place. A widget may claim Escape to stay on its
 * screen; otherwise user focus consumes the first press, then the nav stack
 * consumes it. `saw_back` is needed by the real-finger batch path because
 * env.input contains only that batch's final event. */
int apply_default_back(JSContext *ctx, Runner *r, JSValue *modp,
                              JSValueConst ctx_obj, JSValueConst env_obj,
                              const Options *opts, char **state_pathp,
                              char **active_specp, char **active_widget_pathp,
                              RouteStack *route_stack, int saw_back) {
    if ((saw_back || is_back_event(ctx, env_obj)) && !g_frame_claimed) {
        if (!back_blurs_focus(r)) {
            push_pending_back(ctx, env_obj);
        }
    }
    return handle_pending_navigation(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                     active_specp, active_widget_pathp, route_stack);
}
