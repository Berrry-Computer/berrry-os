/* engine/widgets.c -- Child composition (env.render/renderIcon), navigate/back/close, and the route stack.
 * Part of the Berrry widget engine; see docs/architecture.md. */
#include "engine.h"

static int js_object_int_prop(JSContext *ctx, JSValueConst obj, const char *name, int def);
static void spec_abbrev(const char *spec, char *out, size_t out_len);
static void draw_placeholder_icon(Runner *r, int x, int y, int w, int h, const char *spec);
static int env_input_is_live(JSContext *ctx, JSValueConst env_obj);
static void route_frame_clear(RouteFrame *frame);
static void route_stack_push(RouteStack *stack, const char *spec, const char *widget_path, const char *state_path,
                             const char *params_json);
static int route_stack_pop(RouteStack *stack, RouteFrame *out);
static void replace_env_state(JSContext *ctx, JSValueConst env_obj, const char *state_path,
                              const char *params_json, const char *spec);
static JSValue route_frame_to_js(JSContext *ctx, const char *spec, const char *params_json);
static char *js_object_params_json(JSContext *ctx, JSValueConst obj);
static void restore_route_stack_from_js(JSContext *ctx, Runner *r, const Options *opts,
                                        JSValueConst stack_obj, RouteStack *route_stack);
static int switch_route(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst env_obj,
                        const char *label, const char *next_spec, const char *next_widget_path,
                        const char *next_state_path, const char *next_params_json, char **active_specp,
                        char **active_widget_pathp, char **state_pathp, const char *leave_how);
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
    uint32_t old_color = r->color;
    int old_line_width = r->line_width;
    int old_font_size = r->font_size;
    double old_alpha = r->alpha;

    int radius = (w < h ? w : h) / 8;
    if (radius < 4) {
        radius = 4;
    }
    r->alpha = 1.0;
    r->line_width = 2;
    fill_round_rect(r, x, y, w, h, radius, 0xffffffffu);
    stroke_rect(r, x, y, w, h, 0xff000000u);

    char label[8];
    spec_abbrev(spec, label, sizeof(label));
    r->font_size = w / 4;
    if (r->font_size < 14) r->font_size = 14;
    if (r->font_size > 30) r->font_size = 30;
    int tw = text_width(r, label);
    int th = text_height(r);
    draw_text(r, x + (w - tw) / 2, y + (h - th) / 2, label, 0xff000000u);

    r->color = old_color;
    r->line_width = old_line_width;
    r->font_size = old_font_size;
    r->alpha = old_alpha;
}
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

/* ---- instance identity ----------------------------------------------------
 * The kernel (lib/_runtime.js (e)) decides when an instance lives and dies;
 * these are the ids the engine hands it. A route is "spec|params". A child's
 * state lives in its screen's child-state file, so a child is scoped under
 * the screen that drew it ("route>spec|params"); a runtime-only child (the
 * keyboard, persistent:false) has no saved state and is global ("rt>..."). */
static char *route_id_for(const char *spec, const char *params_json) {
    const char *p = params_json && *params_json ? params_json : "{}";
    const char *sp = spec ? spec : "";
    size_t n = strlen(sp) + strlen(p) + 2;
    char *out = (char *)malloc(n);
    if (out) snprintf(out, n, "%s|%s", sp, p);
    return out;
}

void set_route_id(JSContext *ctx, JSValueConst env_obj, const char *spec,
                  const char *params_json) {
    char *id = route_id_for(spec, params_json);
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "_routeId", JS_NewString(ctx, id ? id : ""));
    free(id);
}

/* A child's identity on the shared env while it runs: env.spec is its own spec
 * and env.instanceId its params (JSON; absent for a singleton), so per-instance
 * JS state keyed on them (lib/_stdlib.js _uiOwner: short keys, actions, the
 * ui cache scope) does not land on the parent's. */
static JSValue child_instance_value(JSContext *ctx, JSValueConst params) {
    if (!JS_IsObject(params)) return JS_UNDEFINED;
    JSPropertyEnum *props = NULL;
    uint32_t n = 0;
    if (JS_GetOwnPropertyNames(ctx, &props, &n, params, JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) < 0)
        return JS_UNDEFINED;
    for (uint32_t i = 0; i < n; i++) JS_FreeAtom(ctx, props[i].atom);
    js_free(ctx, props);
    if (!n) return JS_UNDEFINED;
    JSValue json = JS_JSONStringify(ctx, params, JS_UNDEFINED, JS_UNDEFINED);
    if (JS_IsException(json)) {
        JS_FreeValue(ctx, JS_GetException(ctx));
        return JS_UNDEFINED;
    }
    return json;
}

static char *child_instance_id(JSContext *ctx, JSValueConst env_obj, const char *state_key,
                               int persistent) {
    char *route = persistent ? js_object_string_prop(ctx, env_obj, "_routeId") : NULL;
    const char *scope = persistent ? (route ? route : "") : "rt";
    size_t n = strlen(scope) + strlen(state_key) + 2;
    char *out = (char *)malloc(n);
    if (out) snprintf(out, n, "%s>%s", scope, state_key);
    free(route);
    return out;
}

static int params_json_has_params(const char *params_json) {
    return params_json && *params_json && strcmp(params_json, "{}") != 0 &&
           strcmp(params_json, "null") != 0;
}

/* The engine has ONE env.timer slot: the visible screen's. A screen the kernel
 * keeps alive while it is covered (or popped) parks its interval here and
 * gets it back when it is shown again without a fresh init -- what Android's
 * per-widget timers do. Keyed by route id. */
#define MAX_PARKED_TIMERS 32
static struct { char *id; int ms; } parked_timers[MAX_PARKED_TIMERS];
static int parked_timer_next;

static void parked_timer_drop(const char *id) {
    for (int i = 0; i < MAX_PARKED_TIMERS; i++) {
        if (parked_timers[i].id && id && strcmp(parked_timers[i].id, id) == 0) {
            free(parked_timers[i].id);
            parked_timers[i].id = NULL;
            parked_timers[i].ms = 0;
        }
    }
}

static void parked_timer_put(const char *id, int ms) {
    if (!id) return;
    parked_timer_drop(id);
    if (ms <= 0) return;
    int slot = -1;
    for (int i = 0; i < MAX_PARKED_TIMERS && slot < 0; i++) if (!parked_timers[i].id) slot = i;
    if (slot < 0) {
        slot = parked_timer_next;
        parked_timer_next = (parked_timer_next + 1) % MAX_PARKED_TIMERS;
        free(parked_timers[slot].id);
    }
    parked_timers[slot].id = xstrdup(id);
    parked_timers[slot].ms = ms;
}

static int parked_timer_take(const char *id) {
    for (int i = 0; i < MAX_PARKED_TIMERS; i++) {
        if (parked_timers[i].id && id && strcmp(parked_timers[i].id, id) == 0) {
            int ms = parked_timers[i].ms;
            free(parked_timers[i].id);
            parked_timers[i].id = NULL;
            parked_timers[i].ms = 0;
            return ms;
        }
    }
    return 0;
}

void parked_timers_clear(void) {
    for (int i = 0; i < MAX_PARKED_TIMERS; i++) {
        free(parked_timers[i].id);
        parked_timers[i].id = NULL;
        parked_timers[i].ms = 0;
    }
    parked_timer_next = 0;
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

                /* The icon rect goes through the caller's transform and draw
                 * offset like any ctx rect (ctx_tf_rect): r->clip_* is
                 * absolute, and the icon itself draws under a reset transform
                 * (ctx_scope_enter), so it gets the mapped origin and size.
                 * Without this an embedded child's icon was clipped to its
                 * local position, and translate/scale moved nothing. */
                int ax, ay, aw, ah;
                ctx_tf_rect(r, x, y, w, h, &ax, &ay, &aw, &ah);
                int clip_x = ax;
                int clip_y = ay;
                int clip_w = aw;
                int clip_h = ah;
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
                r->draw_offset_x = ax;
                r->draw_offset_y = ay;

                CtxScope ctx_scope;
                ctx_scope_enter(r, &ctx_scope);
                JSValue icon_env = JS_NewObject(ctx);
                JS_SetPropertyStr(ctx, icon_env, "w", JS_NewInt32(ctx, aw));
                JS_SetPropertyStr(ctx, icon_env, "h", JS_NewInt32(ctx, ah));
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
                ctx_scope_leave(r, &ctx_scope);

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
    int retained = 0;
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
        /* retained: the child may reconcile its own layout() tree into
         * layers over the parent (uiTreeMode in _stdlib.js); else it paints. */
        JSValue rt = JS_GetPropertyStr(ctx, argv[1], "retained");
        retained = JS_ToBool(ctx, rt);
        JS_FreeValue(ctx, rt);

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

    r->child_renders++;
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
    JSValue state_store = JS_GetPropertyStr(ctx, this_val, state_store_name);
    if (!JS_IsObject(state_store)) {
        JS_FreeValue(ctx, state_store);
        state_store = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, (JSValue)this_val, state_store_name, JS_DupValue(ctx, state_store));
    }
    /* Whether this child is new (init first) is the kernel's registry, not a
     * per-screen "inited" object: it also keeps the child alive across a
     * cover and a return (lib/_runtime.js instance()). */
    char *inst_id = child_instance_id(ctx, this_val, state_key, persistent);

    JSValue child_state = JS_GetPropertyStr(ctx, state_store, state_key);
    if (!JS_IsObject(child_state)) {
        JS_FreeValue(ctx, child_state);
        /* Its own file when the host keeps one per instance; {} otherwise. */
        child_state = persistent ? load_instance_state(ctx, state_key) : JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, state_store, state_key, JS_DupValue(ctx, child_state));
    }

    JSValue old_w = JS_GetPropertyStr(ctx, this_val, "w");
    JSValue old_h = JS_GetPropertyStr(ctx, this_val, "h");
    JSValue old_params = JS_GetPropertyStr(ctx, this_val, "params");
    JSValue old_state = JS_GetPropertyStr(ctx, this_val, "state");
    JSValue old_embedded = JS_GetPropertyStr(ctx, this_val, "embedded");
    JSValue old_retained = JS_GetPropertyStr(ctx, this_val, "retained");
    JSValue old_layer_parent = JS_GetPropertyStr(ctx, this_val, "layerParent");
    JSValue old_spec = JS_GetPropertyStr(ctx, this_val, "spec");
    JSValue old_instance = JS_GetPropertyStr(ctx, this_val, "instanceId");
    /* parent: a layer key of the caller's, parentX/Y the caller-local top-left
     * of that layer's rect. A retained child hangs its root cards under it
     * (env.layerParent: key, owner, and x/y = that top-left on screen, which
     * is the child's origin in the parent's space), so they ride its matrix
     * and clip. The owner is the caller's: the child is not on the stack yet. */
    JSValue new_layer_parent = JS_UNDEFINED;
    int origin_x = 0, origin_y = 0;
    if (retained && argc >= 2 && JS_IsObject(argv[1])) {
        JSValue lp = JS_GetPropertyStr(ctx, argv[1], "parent");
        if (JS_IsString(lp)) {
            new_layer_parent = JS_NewObject(ctx);
            JS_SetPropertyStr(ctx, new_layer_parent, "key", lp);
            JS_SetPropertyStr(ctx, new_layer_parent, "owner", JS_NewString(ctx,
                r->widget_depth > 0 ? r->widget_stack[r->widget_depth - 1] : ""));
            /* parentX/Y are caller-local; the child's layer space is that
             * layer's, measured from its top-left (draw-offset space). */
            origin_x = r->draw_offset_x + js_object_int_prop(ctx, argv[1], "parentX", 0);
            origin_y = r->draw_offset_y + js_object_int_prop(ctx, argv[1], "parentY", 0);
        } else JS_FreeValue(ctx, lp);
    }

    JS_SetPropertyStr(ctx, (JSValue)this_val, "w", JS_NewInt32(ctx, w));
    JS_SetPropertyStr(ctx, (JSValue)this_val, "h", JS_NewInt32(ctx, h));
    JS_SetPropertyStr(ctx, (JSValue)this_val, "params", JS_DupValue(ctx, params));
    JS_SetPropertyStr(ctx, (JSValue)this_val, "state", JS_DupValue(ctx, child_state));
    JS_SetPropertyStr(ctx, (JSValue)this_val, "embedded", JS_NewBool(ctx, embedded));
    JS_SetPropertyStr(ctx, (JSValue)this_val, "retained", JS_NewBool(ctx, retained));
    JS_SetPropertyStr(ctx, (JSValue)this_val, "layerParent", new_layer_parent);
    JS_SetPropertyStr(ctx, (JSValue)this_val, "spec", JS_NewString(ctx, spec ? spec : ""));
    JS_SetPropertyStr(ctx, (JSValue)this_val, "instanceId", child_instance_value(ctx, params));

    int old_clip_enabled = r->clip_enabled;
    int old_clip_x = r->clip_x;
    int old_clip_y = r->clip_y;
    int old_clip_w = r->clip_w;
    int old_clip_h = r->clip_h;
    int old_draw_offset_x = r->draw_offset_x;
    int old_draw_offset_y = r->draw_offset_y;
    int old_antialias = r->antialias;   /* a child's ctx.setAntialias stays its own */
    int old_paper = r->paper;           /* and its ctx.setPaper */
    r->paper = r->paper_default;
    CtxScope ctx_scope;                 /* and so do its ctx transform and saves */
    ctx_scope_enter(r, &ctx_scope);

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
    int old_layer_origin_x = r->layer_origin_x, old_layer_origin_y = r->layer_origin_y;
    r->layer_origin_x = origin_x;
    r->layer_origin_y = origin_y;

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
    int pushed_owner = 0;
    if (r->widget_depth < MAX_WIDGET_DEPTH) {
        snprintf(r->widget_stack[r->widget_depth], OWNER_ID_LEN, "%s", owner_key);
        r->widget_depth++;
        pushed_owner = 1;
    }

    int rc = 0;
    if (kernel_instance(ctx, inst_id ? inst_id : state_key, 0)) {
        if (call_optional(ctx, child, "init", this_val) != 0) {
            rc = -1;
        } else {
            kernel_inst_inited(ctx, inst_id ? inst_id : state_key);
        }
    }
    free(inst_id);

    /* Dispatch the child's own onInput before drawing it. The top-level
     * onInput hook only ever fires for the nav-stack widget, so a child that
     * moved all its input handling into onInput -- app.ask@full and
     * app.pick@full, the canonical modal/inline children -- had no path to
     * receive anything: taps registered a hitZone and nothing consumed them.
     * Touch/drag coordinates were translated into the child's space above, so
     * this runs in the same frame of reference as its render. */
    /* ADDRESSED DELIVERY, FOCUS, BUBBLING -- decided by the kernel
     * (lib/_runtime.js enter/leave/result). enter() also seeds focus for
     * {focus:true} and records that the focus holder is alive this frame, so it
     * runs for every child, whether or not there is input. Touch/drag
     * coordinates were translated into the child's space above, so the child's
     * onInput runs in the same frame of reference as its render. */
    int can_dispatch = rc == 0 && module_has_on_input(ctx, child) &&
                       env_input_is_live(ctx, this_val);
    int gate = kernel_enter(ctx, owner_key, want_focus, can_dispatch);
    int addressed_ok = (gate & 2) != 0;

    if (r->trace_input) {
        printf("input_gate owner=%s reached=1 rc=%d addressed=%d has_oninput=%d live=%d\n",
               state_key, rc, addressed_ok,
               module_has_on_input(ctx, child) ? 1 : 0,
               env_input_is_live(ctx, this_val) ? 1 : 0);
        fflush(stdout);
    }
    if (gate & 1) {
        JSValue events = js_input_events_array_from_env(ctx, this_val, "tap");
        int child_render_needed = 0;
        if (call_on_input(ctx, child, events, this_val, &child_render_needed,
                          KERNEL_ROLE_CHILD) < 0) {
            rc = -1;
        }
        if (r->trace_input) {
            int handled = kernel_last_handled(ctx);
            printf("input_trace target=child owner=%s repaint=%d handled=%s\n",
                   state_key, child_render_needed ? 1 : 0,
                   handled < 0 ? "?" : (handled ? "1" : "0"));
            fflush(stdout);
        }
        JS_FreeValue(ctx, events);
    }

    if (rc == 0 && call_render(ctx, child, ctx_obj, this_val) != 0) {
        rc = -1;
    }

    /* BUBBLING. This child is an ancestor of whoever declined below it; the
     * kernel offers it the event now that the whole subtree has had its say.
     * The chain is the C call stack: each enclosing env.render frame asks. */
    if (kernel_leave(ctx, owner_key, rc == 0 && can_dispatch)) {
        JSValue events = js_input_events_array_from_env(ctx, this_val, "tap");
        int bubbled_render = 0;
        if (call_on_input(ctx, child, events, this_val, &bubbled_render,
                          KERNEL_ROLE_BUBBLE) < 0) rc = -1;
        if (r->trace_input) {
            int handled = kernel_last_handled(ctx);
            printf("input_trace target=bubble owner=%s repaint=%d handled=%s\n",
                   state_key, bubbled_render ? 1 : 0,
                   handled < 0 ? "?" : (handled ? "1" : "0"));
            fflush(stdout);
        }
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
    r->layer_origin_x = old_layer_origin_x;
    r->layer_origin_y = old_layer_origin_y;
    r->draw_offset_x = old_draw_offset_x;
    r->draw_offset_y = old_draw_offset_y;
    r->antialias = old_antialias;
    r->paper = old_paper;
    ctx_scope_leave(r, &ctx_scope);

    JS_SetPropertyStr(ctx, (JSValue)this_val, "w", old_w);
    JS_SetPropertyStr(ctx, (JSValue)this_val, "h", old_h);
    JS_SetPropertyStr(ctx, (JSValue)this_val, "params", old_params);
    JS_SetPropertyStr(ctx, (JSValue)this_val, "state", old_state);
    JS_SetPropertyStr(ctx, (JSValue)this_val, "embedded", old_embedded);
    JS_SetPropertyStr(ctx, (JSValue)this_val, "retained", old_retained);
    JS_SetPropertyStr(ctx, (JSValue)this_val, "layerParent", old_layer_parent);
    JS_SetPropertyStr(ctx, (JSValue)this_val, "spec", old_spec);
    JS_SetPropertyStr(ctx, (JSValue)this_val, "instanceId", old_instance);

    JS_FreeValue(ctx, child_state);
    JS_FreeValue(ctx, state_store);
    JS_FreeValue(ctx, params);
    JS_FreeValue(ctx, ctx_obj);
    JS_FreeValue(ctx, child);
    if (spec) JS_FreeCString(ctx, spec);
    if (rc != 0) {
        return JS_ThrowInternalError(ctx, "embedded render failed");
    }
    return JS_UNDEFINED;
}

/* env.navigate / env.back are requests to the kernel (lib/_runtime.js
 * navRequest); handle_pending_navigation() applies what navNext() allows, in
 * the order they were made. Every request counts: a widget that recognises
 * Back AND calls env.back() asks for two pops, and the double-pop audit
 * (back-double-pop-audit.sh) can only fail if that stays visible. */
JSValue js_env_navigate(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) {
        return JS_UNDEFINED;
    }
    const char *spec = JS_ToCString(ctx, argv[0]);
    if (!spec) {
        return JS_UNDEFINED;
    }
    printf("navigate=%s\n", spec);
    char *params = NULL;
    if (argc > 1 && !JS_IsUndefined(argv[1]) && !JS_IsNull(argv[1])) {
        params = json_stringify_or_empty(ctx, argv[1]);
    }
    kernel_nav_request(ctx, "push", spec, params ? params : "{}");
    free(params);
    JS_FreeCString(ctx, spec);
    return JS_UNDEFINED;
}

JSValue js_env_back(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    (void)argc;
    (void)argv;
    printf("back=1\n");
    kernel_nav_request(ctx, "pop", NULL, NULL);
    return JS_UNDEFINED;
}

/* A child's destroy(), run with the env it was rendered with (its params and
 * state), the way env.render() runs its init and render. */
static void call_child_destroy(JSContext *ctx, JSValueConst env_obj, const char *spec,
                               JSValueConst params, JSValueConst child_state) {
    Runner *r = runner(ctx);
    char *path = find_index_path_for_spec(r, spec);
    if (!path) {
        return;
    }
    JSValue child = load_commonjs(ctx, path);
    free(path);
    if (JS_IsException(child)) {
        dump_exception(ctx);
        return;
    }
    JSValue old_params = JS_GetPropertyStr(ctx, env_obj, "params");
    JSValue old_state = JS_GetPropertyStr(ctx, env_obj, "state");
    JSValue old_embedded = JS_GetPropertyStr(ctx, env_obj, "embedded");
    JSValue old_spec = JS_GetPropertyStr(ctx, env_obj, "spec");
    JSValue old_instance = JS_GetPropertyStr(ctx, env_obj, "instanceId");
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "spec", JS_NewString(ctx, spec));
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "instanceId", child_instance_value(ctx, params));
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "params", JS_DupValue(ctx, params));
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "state",
                      JS_IsObject(child_state) ? JS_DupValue(ctx, child_state) : JS_NewObject(ctx));
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "embedded", JS_NewBool(ctx, 1));
    if (call_optional(ctx, child, "destroy", env_obj) != 0) {
        printf("close_destroy_failed=%s\n", spec);
    }
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "params", old_params);
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "state", old_state);
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "embedded", old_embedded);
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "spec", old_spec);
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "instanceId", old_instance);
    JS_FreeValue(ctx, child);
}

/* env.close(spec, params): the instance ends -- destroy() if the kernel says
 * it is alive (lib/_runtime.js close()), then its saved state goes. Both the
 * persistent and the runtime-only store are cleared; a spec lives in one. */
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

    static const char *stores[2] = { "_embeddedState", "_embeddedRuntimeState" };
    for (int persistent = 1; persistent >= 0; persistent--) {
        const char *store_name = stores[persistent ? 0 : 1];
        char *inst_id = child_instance_id(ctx, this_val, state_key, persistent);
        JSValue store = JS_GetPropertyStr(ctx, this_val, store_name);
        if (inst_id && kernel_close(ctx, inst_id)) {
            JSValue child_state = JS_IsObject(store) ? JS_GetProperty(ctx, store, atom) : JS_UNDEFINED;
            call_child_destroy(ctx, this_val, spec, params, child_state);
            JS_FreeValue(ctx, child_state);
        }
        if (inst_id) kernel_inst_gone(ctx, inst_id, 0);
        if (JS_IsObject(store)) {
            JS_DeleteProperty(ctx, store, atom, 0);
        }
        JS_FreeValue(ctx, store);
        free(inst_id);
    }
    /* env.close() deletes the instance's persisted state, not just its
     * in-memory copy (a per-instance file under BerrryHost.state_file). */
    forget_instance_state(state_key);
    /* The screen's child-state file lost an entry: it must be written. */
    kernel_state_dirty(ctx, ROUTE_STATE_ID);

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

static void replace_env_state(JSContext *ctx, JSValueConst env_obj, const char *state_path,
                              const char *params_json, const char *spec) {
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "spec", JS_NewString(ctx, spec && *spec ? spec : ""));
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "state", load_state(ctx, state_path));
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "_embeddedState", load_child_state(ctx, state_path));
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "params", parse_json_object_or_empty(ctx, params_json));
    set_route_id(ctx, env_obj, spec, params_json);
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
    if (!opts || !opts->state_path || !*opts->state_path || !active_spec || !*active_spec ||
        opts->no_route_save || opts->rescue) {   /* rescue never touches the route session */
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
        char *state_path = spec ? state_path_for_route(opts->state_path, spec, params) : NULL;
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
    char *state_path = spec ? state_path_for_route(opts->state_path, spec, params) : NULL;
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

/* Show another screen. What happens to the one leaving -- destroyed, or kept
 * alive in the kernel's registry so a return does not run init again -- and
 * whether the one arriving needs init are lib/_runtime.js decisions
 * (screenLeave, instance); loading, saving and calling are ours.
 *   leave_how  "cover"    the next screen is pushed over the current one
 *              "pop"      the current screen was popped
 *              "replace"  the current screen is swapped for a fallback */
static int switch_route(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst env_obj,
                        const char *label, const char *next_spec, const char *next_widget_path,
                        const char *next_state_path, const char *next_params_json, char **active_specp,
                        char **active_widget_pathp, char **state_pathp, const char *leave_how) {
    printf("%s_path=%s state=%s\n", label, next_widget_path, next_state_path);
    /* A screen change blurs (lib/_runtime.js navigated()). The liveness check
     * would catch it a frame later, but that is long enough for a key to be
     * addressed to a widget that is no longer on screen, and dropped. */
    {
        JSValue v = kernel_call(ctx, "navigated", 0, NULL);
        JS_FreeValue(ctx, v);
    }

    JSValue next_mod = load_commonjs(ctx, next_widget_path);
    if (JS_IsException(next_mod)) {
        dump_exception(ctx);
        return -1;
    }

    /* (f) a switched-away screen is written first if it changed. */
    if (kernel_state_flush(ctx, ROUTE_STATE_ID) && save_state(ctx, env_obj, *state_pathp) != 0) {
        JS_FreeValue(ctx, next_mod);
        return -1;
    }
    char *cur_id = js_object_string_prop(ctx, env_obj, "_routeId");
    char *cur_params = env_params_json(ctx, env_obj);
    char *next_id = route_id_for(next_spec, next_params_json);
    int old_timer = r->timer_ms;
    r->nav_gen++;
    if (kernel_screen_leave(ctx, cur_id ? cur_id : "", leave_how,
                            params_json_has_params(cur_params))) {
        if (call_optional(ctx, *modp, "destroy", env_obj) != 0) {
            printf("%s_destroy_failed=%s\n", label, *active_specp ? *active_specp : "");
        }
        if (cur_id) {
            kernel_inst_gone(ctx, cur_id, 1);
            parked_timer_drop(cur_id);
        }
    } else if (cur_id) {
        /* A pending timeout is not parked: the screen renders on its way
         * back and can ask again. */
        parked_timer_put(cur_id, r->timer_once ? 0 : r->timer_ms);
    }
    free(cur_params);

    JSValue old_state = JS_GetPropertyStr(ctx, env_obj, "state");
    JSValue old_params = JS_GetPropertyStr(ctx, env_obj, "params");
    JSValue old_embedded_state = JS_GetPropertyStr(ctx, env_obj, "_embeddedState");
    JSValue old_route_id = JS_GetPropertyStr(ctx, env_obj, "_routeId");
    replace_env_state(ctx, env_obj, next_state_path, next_params_json, next_spec);
    set_env_input(ctx, env_obj, NULL, 0, 0, 0);
    /* The visible screen owns the one timer; an alive screen gets its parked
     * interval back, a new one sets its own in init. */
    r->timer_ms = 0;
    r->timer_once = 0;
    if (kernel_instance(ctx, next_id ? next_id : "", 0)) {
        if (call_optional(ctx, next_mod, "init", env_obj) != 0) {
            if (next_id) kernel_inst_gone(ctx, next_id, 1);
            if (cur_id) parked_timer_drop(cur_id);
            r->timer_ms = old_timer;
            JS_SetPropertyStr(ctx, (JSValue)env_obj, "state", old_state);
            JS_SetPropertyStr(ctx, (JSValue)env_obj, "params", old_params);
            JS_SetPropertyStr(ctx, (JSValue)env_obj, "_embeddedState", old_embedded_state);
            JS_SetPropertyStr(ctx, (JSValue)env_obj, "_routeId", old_route_id);
            JS_FreeValue(ctx, next_mod);
            free(cur_id);
            free(next_id);
            return -1;
        }
        if (next_id) kernel_inst_inited(ctx, next_id);
    } else {
        r->timer_ms = parked_timer_take(next_id);
        printf("%s_resume=%s timer_ms=%d\n", label, next_spec, r->timer_ms);
    }
    kernel_state_dirty(ctx, ROUTE_STATE_ID);
    JS_FreeValue(ctx, old_state);
    JS_FreeValue(ctx, old_params);
    JS_FreeValue(ctx, old_embedded_state);
    JS_FreeValue(ctx, old_route_id);
    JS_FreeValue(ctx, *modp);
    *modp = next_mod;
    free(cur_id);
    free(next_id);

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

    /* push_current: the fallback covers the screen we are on (it stays on the
     * stack); otherwise it replaces a screen that failed to render. */
    int rc = switch_route(ctx, r, modp, env_obj, "fallback", fallback_spec_name,
                          fallback_path, fallback_state, fallback_params,
                          active_specp, active_widget_pathp, state_pathp,
                          push_current ? "cover" : "replace");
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

/* One pop the kernel allowed. */
static int apply_route_pop(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst env_obj,
                           char **state_pathp, char **active_specp, char **active_widget_pathp,
                           RouteStack *route_stack) {
    RouteFrame prev;
    memset(&prev, 0, sizeof(prev));
    if (!route_stack_pop(route_stack, &prev)) {
        /* The kernel was told the depth; this only happens if the stack and
         * the depth disagree. Report it the way a root pop always was. */
        printf("back_empty=1\n");
        return 0;
    }
    int rc = switch_route(ctx, r, modp, env_obj, "back", prev.spec, prev.widget_path,
                          prev.state_path, prev.params_json,
                          active_specp, active_widget_pathp, state_pathp, "pop");
    route_frame_clear(&prev);
    return rc;
}

int unwind_route_to_root(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst env_obj,
                         char **state_pathp, char **active_specp, char **active_widget_pathp,
                         RouteStack *route_stack) {
    JSValue cleared = kernel_call(ctx, "navClear", 0, NULL);
    JS_FreeValue(ctx, cleared);
    if (!route_stack || route_stack->count <= 0) {
        return 0;
    }
    /* The screens between the root and the top are dropped without being
     * shown again. Popped, a parameterized one would be destroyed; its module
     * is not loaded, so it is only forgotten (no destroy() call). */
    while (route_stack->count > 1) {
        RouteFrame mid;
        memset(&mid, 0, sizeof(mid));
        if (!route_stack_pop(route_stack, &mid)) break;
        char *id = route_id_for(mid.spec, mid.params_json);
        if (id && kernel_screen_leave(ctx, id, "pop", params_json_has_params(mid.params_json))) {
            kernel_inst_gone(ctx, id, 1);
            parked_timer_drop(id);
        }
        free(id);
        route_frame_clear(&mid);
    }
    int rc = apply_route_pop(ctx, r, modp, env_obj, state_pathp, active_specp,
                             active_widget_pathp, route_stack);
    printf("route_unwind=%s\n", active_specp && *active_specp ? *active_specp : "");
    fflush(stdout);
    return rc;
}

/* One push the kernel allowed. */
static int apply_route_push(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                            JSValueConst env_obj, const Options *opts, char **state_pathp,
                            char **active_specp, char **active_widget_pathp,
                            RouteStack *route_stack, const char *spec, const char *params_json) {
    char *widget_path = find_index_path_for_spec(r, spec);
    if (!widget_path) {
        printf("navigate_missing=%s\n", spec);
        return switch_to_fallback(ctx, r, modp, env_obj, opts, state_pathp,
                                  active_specp, active_widget_pathp, route_stack,
                                  spec, "route is not staged on this device", 1);
    }

    char *next_state_path = state_path_for_route(opts->state_path, spec, params_json);
    char *prev_spec = xstrdup(*active_specp);
    char *prev_widget_path = xstrdup(*active_widget_pathp);
    char *prev_state_path = xstrdup(*state_pathp);
    char *prev_params = env_params_json(ctx, env_obj);

    int rc = switch_route(ctx, r, modp, env_obj, "navigate", spec, widget_path,
                          next_state_path, params_json && *params_json ? params_json : "{}",
                          active_specp, active_widget_pathp, state_pathp, "cover");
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
    return rc;
}

/* Drain the kernel's navigation queue (lib/_runtime.js navNext): each request
 * in the order it was made, each one checked against the depth the stack has
 * at that moment. Returns >0 if the screen changed, 0 if not, -1 on error. */
int handle_pending_navigation(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                                     JSValueConst env_obj, const Options *opts, char **state_pathp,
                                     char **active_specp, char **active_widget_pathp,
                                     RouteStack *route_stack) {
    int rc = 0;
    int changed = 0;
    for (;;) {
        int depth = (route_stack ? route_stack->count : 0) + 1;
        JSValue arg = JS_NewInt32(ctx, depth);
        JSValue req = kernel_call(ctx, "navNext", 1, &arg);
        JS_FreeValue(ctx, arg);
        if (!JS_IsObject(req)) {
            JS_FreeValue(ctx, req);
            break;
        }
        char *op = js_object_string_prop(ctx, req, "op");
        char *spec = js_object_string_prop(ctx, req, "spec");
        char *params = js_object_string_prop(ctx, req, "params");
        char *why = js_object_string_prop(ctx, req, "why");
        JSValue okv = JS_GetPropertyStr(ctx, req, "ok");
        int ok = JS_ToBool(ctx, okv);
        JS_FreeValue(ctx, okv);
        int slide = 0;
        JSValue slv = JS_GetPropertyStr(ctx, req, "slide");
        if (JS_IsNumber(slv)) JS_ToInt32(ctx, &slide, slv);
        JS_FreeValue(ctx, slv);
        JS_FreeValue(ctx, req);
        /* The screen on display now becomes the outgoing half of a page
         * slide; the route change below renders the incoming one. */
        int sliding = ok && slide && !changed && layers_nav_transition(r, slide);

        int step = 0;
        if (op && strcmp(op, "pop") == 0) {
            if (!ok) {
                /* Back at the root: a no-op, reported per request, which is
                 * what the double-pop audit counts. */
                printf("back_empty=1\n");
            } else {
                step = apply_route_pop(ctx, r, modp, env_obj, state_pathp, active_specp,
                                       active_widget_pathp, route_stack);
            }
        } else if (!ok) {
            printf("navigate_refused=%s why=%s depth=%d\n", spec ? spec : "",
                   why ? why : "", depth);
        } else {
            step = apply_route_push(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                    active_specp, active_widget_pathp, route_stack,
                                    spec, params);
        }
        /* The slide waits for the incoming screen's first presented frame.
         * A push has rendered it (apply_route_push), a pop has not: draw and
         * present it now, before the route session write and the follow-up
         * render that used to come first (~30-60 ms on the Nexus 5X). */
        if (sliding && step > 0) {
            int frame_rc = 0;
            if (op && strcmp(op, "pop") == 0)
                frame_rc = render_frame(ctx, r, *modp, ctx_obj, env_obj);
            if (frame_rc == 0) berrry_present(r);
        }
        free(op);
        free(spec);
        free(params);
        free(why);
        if (step < 0) {
            rc = -1;
            break;
        }
        if (step > 0) {
            changed = 1;
            rc = step;
        }
    }
    fflush(stdout);
    if (changed && rc > 0 && save_route_session(ctx, env_obj, opts,
                                                active_specp ? *active_specp : NULL,
                                                route_stack) != 0) {
        return -1;
    }
    return rc;
}

/* Back/Escape by default. Whether this dispatch holds an unclaimed Back, and
 * whether user focus absorbs it instead, is the kernel's decision
 * (lib/_runtime.js back()); the pop it asks for is one more nav request.
 * Returns the kernel's answer: 0 nothing, 1 pop queued, 2 focus blurred. */
int apply_back_decision(JSContext *ctx, JSValueConst env_obj) {
    (void)env_obj;
    int decision = kernel_back(ctx);
    if (decision == 2) {
        printf("focus_blur=1\n");
        fflush(stdout);
    } else if (decision == 1) {
        kernel_nav_request(ctx, "pop", NULL, NULL);
    }
    return decision;
}

int apply_default_back(JSContext *ctx, Runner *r, JSValue *modp,
                              JSValueConst ctx_obj, JSValueConst env_obj,
                              const Options *opts, char **state_pathp,
                              char **active_specp, char **active_widget_pathp,
                              RouteStack *route_stack) {
    apply_back_decision(ctx, env_obj);
    return handle_pending_navigation(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                     active_specp, active_widget_pathp, route_stack);
}
