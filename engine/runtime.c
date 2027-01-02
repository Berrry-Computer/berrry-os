/* engine/runtime.c -- Screen metrics, keyboard overlay, frame rendering, job draining, JS context lifecycle, app load/reload, runner init.
 * Part of the Berrry widget engine; see docs/architecture.md. */
#include "engine.h"
#include "boot.h"
/* The env.jni fake used by --fakes, shared verbatim with the Android offscreen
 * testbed so one fixture file drives both engines. */
#include "fake_jni_prelude.h"

/* ---- host table (berrry_host.h) ---- */

static const BerrryHost g_no_host;
static const BerrryHost *g_process_host = &g_no_host;
/* A second, headless runner inside a host's process (the iOS vibe-testbed
 * command) runs on its own thread with its own table, leaving the process
 * host to the live runner. */
static __thread const BerrryHost *g_thread_host;
#define g_host (g_thread_host ? g_thread_host : g_process_host)

void berrry_engine_set_host(const BerrryHost *host) {
    g_process_host = host ? host : &g_no_host;
}

void berrry_engine_set_thread_host(const BerrryHost *host) {
    g_thread_host = host;
}

const BerrryHost *berrry_engine_host(void) {
    return g_host;
}

/* The frame in r->base is final: let the host put it on the panel. */
void berrry_present(Runner *r) {
    if (g_host->present) g_host->present(r);
}

static int infer_screen_dpi(Runner *r, const Options *opts, char *source, size_t source_len);
static void update_env_time(JSContext *ctx, Runner *r, JSValueConst env_obj);
static void print_render_profile_phase(Runner *r, int phase, const char *name,
                                       long long phase_us);
static int render_frame_contents(JSContext *ctx, Runner *r, JSValueConst mod, JSValueConst ctx_obj,
                        JSValueConst env_obj);
static int render_persist_frame(JSContext *ctx, Runner *r, JSValueConst mod, JSValueConst ctx_obj,
                                JSValueConst env_obj, const Options *opts);
static int install_fake_clock(JSContext *ctx);
static int install_fake_jni(JSContext *ctx, const char *path);
static void set_global_console(JSContext *ctx);

static int infer_screen_dpi(Runner *r, const Options *opts, char *source, size_t source_len) {
    if (opts->dpi_override > 0) {
        snprintf(source, source_len, "cli");
        return opts->dpi_override;
    }

    int env_dpi = parse_positive_int(getenv("BERRRY_KINDLE_DPI"));
    if (env_dpi > 0) {
        snprintf(source, source_len, "env");
        return env_dpi;
    }

    int min_px = r->width < r->height ? r->width : r->height;
    int max_px = r->width > r->height ? r->width : r->height;
    if ((min_px == 1236 && max_px == 1648) ||
        (min_px == 1072 && max_px == 1448) ||
        (min_px >= 1000 && max_px >= 1400)) {
        snprintf(source, source_len, "kindle-300");
        return 300;
    }
    if (min_px == 600 && max_px == 800) {
        snprintf(source, source_len, "kindle-167");
        return 167;
    }

    snprintf(source, source_len, "fallback");
    return 160;
}

void init_screen_metrics(Runner *r, const Options *opts) {
    int dpi = infer_screen_dpi(r, opts, r->dpi_source, sizeof(r->dpi_source));
    double scale = (double)dpi / 160.0;

    if (opts->scale_override > 0.0) {
        scale = opts->scale_override;
        snprintf(r->dpi_source, sizeof(r->dpi_source), "scale");
    }

    r->ui_scale = clamp_double(scale, 0.5, 4.0);
    if (opts->scale_override > 0.0) {
        dpi = (int)(r->ui_scale * 160.0 + 0.5);
    }
    r->screen_dpi = dpi > 0 ? dpi : 160;
    r->screen_w_mm = r->screen_dpi > 0 ? round_double((double)r->width * 25.4 / (double)r->screen_dpi) : 0;
    r->screen_h_mm = r->screen_dpi > 0 ? round_double((double)r->height * 25.4 / (double)r->screen_dpi) : 0;
    r->screen_corner_radius = parse_positive_int(getenv("BERRRY_SCREEN_CORNER_RADIUS"));
    const char *safe = getenv("BERRRY_SCREEN_SAFE_INSETS");
    if (safe) {
        int left = 0, top = 0, right = 0, bottom = 0;
        if (sscanf(safe, "%d,%d,%d,%d", &left, &top, &right, &bottom) == 4) {
            r->screen_safe_left = left > 0 ? left : 0;
            r->screen_safe_top = top > 0 ? top : 0;
            r->screen_safe_right = right > 0 ? right : 0;
            r->screen_safe_bottom = bottom > 0 ? bottom : 0;
        }
    }
    const char *cutout = getenv("BERRRY_SCREEN_CUTOUT");
    if (cutout) {
        int left = 0, top = 0, right = 0, bottom = 0;
        if (sscanf(cutout, "%d,%d,%d,%d", &left, &top, &right, &bottom) == 4 &&
                left >= 0 && top >= 0 && right > left && bottom > top) {
            r->screen_cutout_left = left;
            r->screen_cutout_top = top;
            r->screen_cutout_right = right;
            r->screen_cutout_bottom = bottom;
        }
    }
}

static void drop_date_ctor(Runner *r) {
    if (r->date_ctx) JS_FreeValue(r->date_ctx, r->date_ctor);
    r->date_ctx = NULL;
    r->date_ctor = JS_UNDEFINED;
}

static void update_env_time(JSContext *ctx, Runner *r, JSValueConst env_obj) {
    JSValue system = JS_GetPropertyStr(ctx, env_obj, "system");
    if (!JS_IsObject(system)) {
        JS_FreeValue(ctx, system);
        return;
    }
    if (r->date_ctx != ctx) {
        drop_date_ctor(r);
        JSValue global = JS_GetGlobalObject(ctx);
        JSValue date = JS_GetPropertyStr(ctx, global, "Date");
        JS_FreeValue(ctx, global);
        if (!JS_IsConstructor(ctx, date)) {
            JS_FreeValue(ctx, date);
            JS_FreeValue(ctx, system);
            return;
        }
        r->date_ctx = ctx;
        r->date_ctor = date;
    }
    JSValue now = JS_CallConstructor(ctx, r->date_ctor, 0, NULL);
    if (!JS_IsException(now)) {
        JS_SetPropertyStr(ctx, system, "time", now);
    } else {
        JS_FreeValue(ctx, JS_GetException(ctx));
    }
    JS_FreeValue(ctx, system);
}

/* A screen that registered no back zone this frame gets a floating Back key
 * from the stdlib (__berrryBackFallback in lib/_stdlib.js decides which
 * screens qualify and draws it), so a header-less game can always be left on
 * a host with no Back key. */
static void render_back_fallback(JSContext *ctx, Runner *r, JSValueConst mod,
                                 JSValueConst ctx_obj, JSValueConst env_obj) {
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue fn = JS_GetPropertyStr(ctx, global, "__berrryBackFallback");
    JS_FreeValue(ctx, global);
    if (!JS_IsFunction(ctx, fn)) {
        JS_FreeValue(ctx, fn);
        return;
    }
    int has_back = 0;
    for (int i = 0; i < r->hit_zone_count && !has_back; i++) {
        const char *id = r->hit_zones[i].id;
        has_back = strcmp(id, "back_btn") == 0 || strcmp(id, "_nav_back") == 0;
    }
    JSValue args[4] = { JS_DupValue(ctx, ctx_obj), JS_DupValue(ctx, env_obj),
                        JS_NewBool(ctx, has_back), JS_DupValue(ctx, mod) };
    JSValue ret = JS_Call(ctx, fn, JS_UNDEFINED, 4, args);
    if (JS_IsException(ret)) {
        JSValue exc = JS_GetException(ctx);
        const char *msg = JS_ToCString(ctx, exc);
        fprintf(stderr, "back fallback: %s\n", msg ? msg : "?");
        if (msg) JS_FreeCString(ctx, msg);
        JS_FreeValue(ctx, exc);
    }
    JS_FreeValue(ctx, ret);
    for (int i = 0; i < 4; i++) JS_FreeValue(ctx, args[i]);
    JS_FreeValue(ctx, fn);
}

int render_keyboard_overlay(JSContext *ctx, Runner *r, JSValueConst env_obj) {
    r->kbd_overlay_valid = 0;
    /* A host with a native keyboard draws none here; it gets a request instead. */
    if (host_keyboard_inset() >= 0) {
        const BerrryHost *host = berrry_engine_host();
        JSValue visible = JS_GetPropertyStr(ctx, env_obj, "keyboardVisible");
        JSValue mode = JS_GetPropertyStr(ctx, env_obj, "keyboardMode");
        const char *name = JS_ToCString(ctx, mode);
        if (host->keyboard_request) host->keyboard_request(JS_ToBool(ctx, visible), name);
        if (name) JS_FreeCString(ctx, name);
        JS_FreeValue(ctx, visible); JS_FreeValue(ctx, mode);
        JS_SetPropertyStr(ctx, (JSValue)env_obj, "_keyboardRendered", JS_NewBool(ctx, 0));
        return 0;
    }
    JSValue visible = JS_GetPropertyStr(ctx, env_obj, "keyboardVisible");
    int should_show = JS_ToBool(ctx, visible);
    JS_FreeValue(ctx, visible);
    if (!should_show) {
        runner_clear_pending_keyboard_input(r);
        JS_SetPropertyStr(ctx, (JSValue)env_obj, "_keyboardRendered", JS_NewBool(ctx, 0));
        return 0;
    }

    JSValue render_fn = JS_GetPropertyStr(ctx, env_obj, "render");
    if (!JS_IsFunction(ctx, render_fn)) {
        JS_FreeValue(ctx, render_fn);
        runner_clear_pending_keyboard_input(r);
        JS_SetPropertyStr(ctx, (JSValue)env_obj, "_keyboardRendered", JS_NewBool(ctx, 0));
        return 0;
    }

    double scale = r->ui_scale > 0.0 ? r->ui_scale : 1.0;
    int pad = clamp_int(round_double(14.0 * scale), 10, 48);
    int keyboard_h = round_double((double)r->height * 0.32);
    int min_h = round_double(132.0 * scale);
    int max_h = round_double((double)r->height * 0.42);
    keyboard_h = clamp_int(keyboard_h, min_h, max_h);
    if (keyboard_h > r->height - pad * 2) {
        keyboard_h = r->height - pad * 2;
    }
    int keyboard_w = r->width - pad * 2;
    if (keyboard_w <= 0 || keyboard_h <= 0) {
        JS_FreeValue(ctx, render_fn);
        runner_clear_pending_keyboard_input(r);
        JS_SetPropertyStr(ctx, (JSValue)env_obj, "_keyboardRendered", JS_NewBool(ctx, 0));
        return 0;
    }

    JSValue mode_v = JS_GetPropertyStr(ctx, env_obj, "keyboardMode");
    const char *mode = NULL;
    if (!JS_IsUndefined(mode_v) && !JS_IsNull(mode_v)) {
        mode = JS_ToCString(ctx, mode_v);
    }

    JSValue params = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, params, "mode", JS_NewString(ctx, mode && *mode ? mode : "text"));
    JSValue opts = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, opts, "x", JS_NewInt32(ctx, pad));
    JS_SetPropertyStr(ctx, opts, "y", JS_NewInt32(ctx, r->height - keyboard_h - pad));
    JS_SetPropertyStr(ctx, opts, "w", JS_NewInt32(ctx, keyboard_w));
    JS_SetPropertyStr(ctx, opts, "h", JS_NewInt32(ctx, keyboard_h));
    JS_SetPropertyStr(ctx, opts, "embedded", JS_NewBool(ctx, 1));
    /* Keyboard modifiers and visual state exist only for this runtime. They
     * must never enter the durable embedded-widget state sidecar. */
    JS_SetPropertyStr(ctx, opts, "persistent", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, opts, "params", params);

    int had_pending_keyboard = r->pending_keyboard_input;
    if (had_pending_keyboard) {
        set_env_input_kind(ctx, env_obj, r->pending_keyboard_hit,
                           r->pending_keyboard_touch_active,
                           r->pending_keyboard_touch_x,
                           r->pending_keyboard_touch_y,
                           r->pending_keyboard_touch_type[0] ? r->pending_keyboard_touch_type : "tap");
    }

    JSValue spec = JS_NewString(ctx, "input.keyboard@medium()");
    JSValue args[2] = { spec, opts };
    /* The keyboard is the input DEVICE, not a reader of input: it needs its own
     * kbd: tap to latch shift, switch layer and draw press feedback, while the
     * character the tap produced goes to the focused widget. Focus narrowing
     * would address that tap away from it, so it is lifted for this one child --
     * the runtime rendered it, and the runtime knows what it is.
     *
     * render_fn is env.render, so the keyboard goes through the SAME child
     * dispatch as every other embedded widget (js_env_render): with the owner
     * gate lifted and env.input live, its onInput(events, env) is called once
     * per event batch (the kernel's consume guard) before its render, and the render
     * is draw-only. The keyboard emits no key of its own -- set_env_input_kind
     * already turned the kbd:x hit into key/text for the focused widget -- so
     * a bare boolean from its onInput neither claims nor bubbles anything. */
    kernel_overlay(ctx, 1);
    JSValue ret = JS_Call(ctx, render_fn, env_obj, 2, args);
    kernel_overlay(ctx, 0);
    if (had_pending_keyboard) {
        set_env_input(ctx, env_obj, NULL, 0, 0, 0);
        runner_clear_pending_keyboard_input(r);
    }
    JS_FreeValue(ctx, spec);
    JS_FreeValue(ctx, opts);
    JS_FreeValue(ctx, render_fn);
    if (mode) JS_FreeCString(ctx, mode);
    JS_FreeValue(ctx, mode_v);

    if (JS_IsException(ret)) {
        dump_exception(ctx);
        JS_FreeValue(ctx, ret);
        JS_SetPropertyStr(ctx, (JSValue)env_obj, "_keyboardRendered", JS_NewBool(ctx, 0));
        return -1;
    }
    JS_FreeValue(ctx, ret);
    r->kbd_overlay[0] = pad;
    r->kbd_overlay[1] = r->height - keyboard_h - pad;
    r->kbd_overlay[2] = keyboard_w;
    r->kbd_overlay[3] = keyboard_h;
    r->kbd_overlay_valid = 1;
    layers_lift_base_rect(r, pad, r->height - keyboard_h - pad, keyboard_w, keyboard_h);
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "_keyboardRendered", JS_NewBool(ctx, 1));
    return 0;
}

/* Run QuickJS's pending-job queue to empty. Nothing else in this process does,
 * and QuickJS never drains it on its own -- so before this existed, a Promise
 * in a widget simply never settled here. Every provider under providers/
 * is Promise-based (_content.js wraps each env.jni.content call in one), which
 * meant a widget could hold a resolved fixture and still render its empty
 * state forever, with no error to show for it. Called after every render, so
 * a callback that lands has its state change painted by the next frame. */
void drain_jobs(JSContext *ctx) {
    berrry_check_off_main("jobs");
    JSRuntime *rt = JS_GetRuntime(ctx);
    JSContext *jctx = NULL;
    for (int i = 0; i < 4096; i++) {
        int n = JS_ExecutePendingJob(rt, &jctx);
        if (n == 0) return;
        if (n < 0) { dump_exception(jctx ? jctx : ctx); return; }
    }
}

static const char *const render_profile_op_names[RENDER_OP_COUNT] = {
    "clear", "setColor", "setAlpha", "fillRect", "fillRoundRect", "strokeRect",
    "setLineWidth", "drawLine", "fillCircle", "drawCircle", "fillPolygon", "setFont",
    "measureText", "fillText", "fillTextRotated", "blitLuma", "clip", "unclip",
    "hitZone", "showKeyboard", "hideKeyboard", "path", "drawImage"
};

static void print_render_profile_phase(Runner *r, int phase, const char *name,
                                       long long phase_us) {
    long long calls_us = 0;
    unsigned int calls = 0;
    for (int op = 0; op < RENDER_OP_COUNT; op++) {
        calls_us += r->profile_us[phase][op];
        calls += r->profile_calls[phase][op];
    }
    long long other_us = phase_us > calls_us ? phase_us - calls_us : 0;
    printf("render_profile_calls phase=%s total_us=%lld calls_us=%lld other_us=%lld calls=%u",
           name, phase_us, calls_us, other_us, calls);
    for (int op = 0; op < RENDER_OP_COUNT; op++) {
        if (r->profile_calls[phase][op] == 0) continue;
        printf(" %s=%u/%lld", render_profile_op_names[op],
               r->profile_calls[phase][op], r->profile_us[phase][op]);
    }
    printf("\n");
}

/* THEME.bg (stdlib) as this panel draws it: through the paper palette on a
 * paper LCD, as given on e-ink. White when there is no THEME. ABGR. */
static uint32_t screen_background(JSContext *ctx, Runner *r) {
    uint32_t c = 0xffffffffu;
    JSValue g = JS_GetGlobalObject(ctx);
    JSValue theme = JS_GetPropertyStr(ctx, g, "THEME");
    if (JS_IsObject(theme)) {
        JSValue bg = JS_GetPropertyStr(ctx, theme, "bg");
        const char *s = JS_IsString(bg) ? JS_ToCString(ctx, bg) : NULL;
        if (s) {
            c = color_parse(s) | 0xff000000u;
            JS_FreeCString(ctx, s);
        }
        JS_FreeValue(ctx, bg);
    }
    JS_FreeValue(ctx, theme);
    JS_FreeValue(ctx, g);
    return paper_color(r->paper_default, c);
}

static int render_frame_contents(JSContext *ctx, Runner *r, JSValueConst mod, JSValueConst ctx_obj,
                        JSValueConst env_obj) {
    long long frame_started_us = r->profile_render ? monotonic_us() : 0;
    long long phase_started_us = frame_started_us;
    long long setup_us = 0;
    long long app_us = 0;
    long long keyboard_us = 0;
    long long jobs_us = 0;
    if (r->profile_render) {
        memset(r->profile_us, 0, sizeof(r->profile_us));
        memset(r->profile_calls, 0, sizeof(r->profile_calls));
        r->profile_phase = -1;
    }
    update_env_time(ctx, r, env_obj);
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "keyboardVisible", JS_NewBool(ctx, 0));
    set_system_keyboard_inset(ctx, env_obj, host_keyboard_inset());
    reset_hit_zones(r);
    r->antialias = r->antialias_default;
    r->paper = r->paper_default = runner_paper(r);
    ctx_tf_reset(r);
    ctx_style_reset(r);
    r->ctx_save_depth = r->ctx_save_base = 0;
    {
        JSValue v = kernel_call(ctx, "frameBegin", 0, NULL);
        JS_FreeValue(ctx, v);
    }
    if (r->profile_render) {
        setup_us = monotonic_us() - phase_started_us;
        r->profile_phase = RENDER_PHASE_APP;
        phase_started_us = monotonic_us();
    }
    if (call_render(ctx, mod, ctx_obj, env_obj) != 0) {
        return -1;
    }
    /* A key the nav top stepped aside for (a focused child held it) and the
     * child declined: the nav top gets it now, after the whole tree had its
     * say (lib/_runtime.js topBubble()). Repaint again only if it asks. */
    if (kernel_int(ctx, "topBubble", 0, NULL) && module_has_on_input(ctx, mod)) {
        JSValue events = js_input_events_array_from_env(ctx, env_obj, "key");
        int again = 0;
        int brc = call_on_input(ctx, mod, events, env_obj, &again, KERNEL_ROLE_TOP_BUBBLE);
        JS_FreeValue(ctx, events);
        if (r->trace_input) {
            int handled = kernel_last_handled(ctx);
            printf("input_trace target=nav_top_bubble repaint=%d handled=%s\n", again ? 1 : 0,
                   handled < 0 ? "?" : (handled ? "1" : "0"));
            fflush(stdout);
        }
        if (brc < 0) return -1;
        if (again) {
            reset_hit_zones(r);
            JSValue v = kernel_call(ctx, "frameBegin", 0, NULL);
            JS_FreeValue(ctx, v);
            if (call_render(ctx, mod, ctx_obj, env_obj) != 0) {
                return -1;
            }
        }
    }
    render_back_fallback(ctx, r, mod, ctx_obj, env_obj);
    if (r->profile_render) {
        app_us = monotonic_us() - phase_started_us;
        r->profile_phase = -1;
    }
    /* Focus expires with the widget that held it. Nothing blurs an inline
     * widget whose row scrolled off, a tab that was switched away from, or an
     * instance a hot reload dropped -- so the runtime does it, by noticing that
     * the owner did not render this frame. */
    if (kernel_int(ctx, "frameEnd", 0, NULL) && r->trace_input) {
        printf("focus_expired=1\n");
        fflush(stdout);
    }
    /* The status bar's icons follow the screen top: the kernel answers from
     * the nav top's `surface` or THEME.bg, the host hears only changes. */
    {
        const BerrryHost *host = berrry_engine_host();
        if (host->status_bar) {
            JSValueConst a[1] = { mod };
            int light = kernel_int(ctx, "statusBar", 1, a) ? 1 : 0;
            if (r->status_bar_sent != light + 1) {
                r->status_bar_sent = light + 1;
                host->status_bar(light);
            }
        }
    }
    /* The screen background: THEME.bg as the paper palette draws it. What
     * shows where no pixel is drawn (the GL clear, a swipe's uncovered strip,
     * the window before the first frame) is this, never a raw white. */
    {
        uint32_t bg = screen_background(ctx, r);
        const BerrryHost *host = berrry_engine_host();
        int changed = bg != r->background_sent;
        if (changed) {
            r->background_sent = bg;
            if (host->background) host->background(bg);
        }
        if (r->layers && (changed || r->background_layers != r->layers)) {
            r->background_layers = r->layers;
            layer_engine_set_background(r->layers, bg);
        }
    }
    if (r->profile_render) {
        r->profile_phase = RENDER_PHASE_KEYBOARD;
        phase_started_us = monotonic_us();
    }
    /* The overlay keyboard is the engine's, not the widget's: its calls stay
     * out of the conformance trace (BERRRY_TRACE_CALLS). */
    berrry_trace_suspend(1);
    int rc = render_keyboard_overlay(ctx, r, env_obj);
    berrry_trace_suspend(0);
    if (r->profile_render) {
        keyboard_us = monotonic_us() - phase_started_us;
        r->profile_phase = -1;
    }
    /* --dump-zones: the zone list is the only record of who claimed what, and
     * asserting addressed delivery from the outside means knowing the rect and
     * the owner before aiming a tap at it. Printed per frame so a repaint that
     * moves a zone is visible too. */
    if (rc == 0 && r->dump_zones) {
        /* Focus rides along with the zone dump because it is the same question
         * from the other side -- who gets addressed -- and it is otherwise
         * invisible from outside the process now that no JS state holds it. */
        char focus_owner[OWNER_ID_LEN];
        char focus_src[16];
        kernel_str(ctx, "focusOwner", focus_owner, sizeof(focus_owner));
        kernel_str(ctx, "focusSource", focus_src, sizeof(focus_src));
        printf("zones=%d dropped=%d focus=%s%s%s\n", r->hit_zone_count, r->hit_zone_dropped,
               focus_owner[0] ? focus_owner : "(none)",
               focus_owner[0] ? " src=" : "", focus_owner[0] ? focus_src : "");
        for (int i = 0; i < r->hit_zone_count; i++) {
            HitZone *z = &r->hit_zones[i];
            printf("zone id=%s rect=%d,%d,%d,%d owner=%s\n",
                   z->id, z->x, z->y, z->w, z->h, z->owner[0] ? z->owner : "(top)");
        }
        /* A retained tree's targets are layers (hit testing tries them first). */
        static LayerHit hits[256];
        int nh = layer_engine_hit_layers(r->layers, hits, 256);
        for (int i = 0; i < nh; i++)
            printf("zone id=%s rect=%d,%d,%d,%d owner=%s layer=1\n", hits[i].hit, hits[i].x, hits[i].y,
                   hits[i].w, hits[i].h, hits[i].owner[0] ? hits[i].owner : "(top)");
        fflush(stdout);
    }
    if (r->profile_render) phase_started_us = monotonic_us();
    drain_jobs(ctx);
    if (r->profile_render) {
        jobs_us = monotonic_us() - phase_started_us;
        long long total_us = monotonic_us() - frame_started_us;
        long long runtime_us = total_us - setup_us - app_us - keyboard_us - jobs_us;
        if (runtime_us < 0) runtime_us = 0;
        printf("render_profile total_us=%lld setup_us=%lld app_us=%lld keyboard_us=%lld jobs_us=%lld runtime_us=%lld\n",
               total_us, setup_us, app_us, keyboard_us, jobs_us, runtime_us);
        print_render_profile_phase(r, RENDER_PHASE_APP, "app", app_us);
        print_render_profile_phase(r, RENDER_PHASE_KEYBOARD, "keyboard", keyboard_us);
        fflush(stdout);
    }
    return rc;
}

/* Persist + present the frame that is ALREADY in the framebuffer: PGM report,
 * state, route session, e-ink refresh. Split out of the render+persist pair
 * because the legacy (render-time input) dispatch path draws its frame first
 * -- to let render() queue navigation -- and then used to call the pair, which
 * rendered a SECOND time with env.input still live. Every widget that reads
 * env.input.hit in render() (handleBack, drawButton hit checks, unmanaged
 * pageList) therefore fired twice per tap on the Kindle and once on Android.
 * Reproduced with a counting probe on the PW5: render=2 hit=btn, render=3
 * hit=btn. Persisting the frame that was drawn is the Android behaviour. */
int render_frame(JSContext *ctx, Runner *r, JSValueConst mod, JSValueConst ctx_obj,
                        JSValueConst env_obj) {
    const BerrryHost *host = berrry_engine_host();
    if (host->frame_begin) host->frame_begin(r);
    berrry_trace_frame_begin(r);
    /* A due env.timeout is spent by this frame; render may arm another. */
    if (r->timer_once && monotonic_ms() >= r->timer_due_ms - 4) {
        r->timer_ms = 0;
        r->timer_once = 0;
    }
    /* Retained layers: put the layer-free base back, open a liveness
     * generation; after JS, sweep undeclared layers and composite. */
    layers_frame_begin(r);
    int result = render_frame_contents(ctx, r, mod, ctx_obj, env_obj);
    layers_frame_end(r);
    berrry_trace_frame_end(ctx, r);
    if (host->frame_end) host->frame_end(r);
    /* A render may have changed env.state (Android marks dirty after every
     * init/render/onInput the same way); when it is written is the kernel's
     * call (lib/_runtime.js (f)). */
    kernel_state_dirty(ctx, ROUTE_STATE_ID);
    return result;
}

/* Write the route's state if the kernel's save debounce says so: at once for
 * a one-shot run (saveDebounceMs 0, the state file is the result), after
 * saveDebounceMs of quiet for an interactive session. */
int persist_state_if_due(JSContext *ctx, JSValueConst env_obj, const Options *opts,
                         const char *state_path, const char *active_spec,
                         const RouteStack *route_stack) {
    if (!kernel_state_due(ctx, ROUTE_STATE_ID)) {
        return 0;
    }
    if (save_state(ctx, env_obj, state_path) != 0) {
        return -1;
    }
    if (save_route_session(ctx, env_obj, opts, active_spec, route_stack) != 0) {
        return -1;
    }
    return 1;
}

int persist_frame_to_state_report(JSContext *ctx, Runner *r, JSValueConst env_obj,
                                         const Options *opts, const char *state_path,
                                         int write_report, const char *active_spec,
                                         const RouteStack *route_stack, long long t0,
                                         long long t_render) {
    if (write_report && write_pgm(r, opts->out_pgm_path) != 0) {
        return -1;
    }
    if (write_report && write_ppm(r, opts->out_ppm_path) != 0) {
        return -1;
    }
    if (write_report && write_png(r, opts->out_png_path) != 0) {
        return -1;
    }
    long long t_pgm = monotonic_ms();
    /* One-shot probes write every frame (their state file is the result);
     * an interactive session writes after the kernel's debounce, plus at
     * every lifecycle boundary (switch_route, reload, exit). */
    if (persist_state_if_due(ctx, env_obj, opts, state_path, active_spec, route_stack) < 0) {
        return -1;
    }
    long long t_state = monotonic_ms();
    berrry_present(r);
    long long t_refresh = monotonic_ms();
    printf("frame_timing render_ms=%lld pgm_ms=%lld state_ms=%lld refresh_ms=%lld total_ms=%lld report=%d\n",
           t_render - t0, t_pgm - t_render, t_state - t_pgm, t_refresh - t_state,
           t_refresh - t0, write_report ? 1 : 0);
    fflush(stdout);
    return 0;
}

int render_persist_frame_to_state_report(JSContext *ctx, Runner *r, JSValueConst mod, JSValueConst ctx_obj,
                                                JSValueConst env_obj, const Options *opts, const char *state_path,
                                                int write_report, const char *active_spec,
                                                const RouteStack *route_stack) {
    long long t0 = monotonic_ms();
    if (render_frame(ctx, r, mod, ctx_obj, env_obj) != 0) {
        return -1;
    }
    return persist_frame_to_state_report(ctx, r, env_obj, opts, state_path, write_report,
                                         active_spec, route_stack, t0, monotonic_ms());
}

int render_persist_frame_to_state(JSContext *ctx, Runner *r, JSValueConst mod, JSValueConst ctx_obj,
                                         JSValueConst env_obj, const Options *opts, const char *state_path,
                                         const char *active_spec, const RouteStack *route_stack) {
    return render_persist_frame_to_state_report(ctx, r, mod, ctx_obj, env_obj, opts, state_path, 1,
                                                active_spec, route_stack);
}

static int render_persist_frame(JSContext *ctx, Runner *r, JSValueConst mod, JSValueConst ctx_obj,
                                JSValueConst env_obj, const Options *opts) {
    return render_persist_frame_to_state(ctx, r, mod, ctx_obj, env_obj, opts, opts->state_path,
                                         NULL, NULL);
}

static __thread int g_host_locks_held;
void berrry_host_lock(pthread_mutex_t *m) { pthread_mutex_lock(m); g_host_locks_held++; }
void berrry_host_unlock(pthread_mutex_t *m) { g_host_locks_held--; pthread_mutex_unlock(m); }

static void off_main_report(const char *what, const char *where) {
    static int warned, strict = -1;
    if (strict < 0) {
        const char *v = getenv("BERRRY_ASSERT_OFF_MAIN");
        strict = v && v[0] == '1';
    }
    if (!warned++ || strict) fprintf(stderr, "berrry: %s (%s)\n", what, where);
    if (strict) abort();
}

void berrry_check_off_main(const char *where) {
    const char *what = g_host->on_main_thread && g_host->on_main_thread()
                     ? "JS on the main thread"
                     : berrry_layers_held() ? "JS under the layers lock"
                     : g_host_locks_held ? "JS under a host lock" : NULL;
    if (what) off_main_report(what, where);
}

void berrry_check_terminal_off_main(const char *where) {
    if (g_host->on_main_thread && g_host->on_main_thread())
        off_main_report("terminal work on the main thread", where);
}

static int host_js_interrupt(JSRuntime *rt, void *opaque) {
    (void)rt; (void)opaque;
    berrry_check_off_main("running script");
    return g_host->js_interrupt ? g_host->js_interrupt() : 0;
}

int create_js_context(Runner *r, JSRuntime **rtp, JSContext **ctxp) {
    JSRuntime *rt = JS_NewRuntime();
    if (!rt) {
        fprintf(stderr, "JS_NewRuntime failed\n");
        return -1;
    }
    size_t mem_limit = g_host->js_memory_limit;
    /* Host review of a heavy widget (dev/mapcompare) needs Android's heap. */
    int env_mem_mb = parse_positive_int(getenv("BERRRY_JS_MEMORY_MB"));
    if (env_mem_mb > 0) mem_limit = (size_t)env_mem_mb * 1024 * 1024;
    JS_SetMemoryLimit(rt, mem_limit ? mem_limit : (size_t)16 * 1024 * 1024);
    JS_SetMaxStackSize(rt, 1024 * 1024);
    JS_SetInterruptHandler(rt, host_js_interrupt, NULL);
    JSContext *ctx = JS_NewContext(rt);
    if (!ctx) {
        JS_FreeRuntime(rt);
        fprintf(stderr, "JS_NewContext failed\n");
        return -1;
    }
    JS_SetContextOpaque(ctx, r);
    set_global_console(ctx);
    berrry_bcp_install_globals(ctx);   /* __bcpSend, __bcpLegacyFiles (engine/bcp.c) */
    *rtp = rt;
    *ctxp = ctx;
    return 0;
}

void free_js_context(Runner *r, JSRuntime **rtp, JSContext **ctxp,
                            JSValue *modp, JSValue *ctx_objp, JSValue *env_objp) {
    JSContext *ctx = ctxp ? *ctxp : NULL;
    if (ctx) {
        if (modp) {
            JS_FreeValue(ctx, *modp);
            *modp = JS_UNDEFINED;
        }
        if (ctx_objp) {
            JS_FreeValue(ctx, *ctx_objp);
            *ctx_objp = JS_UNDEFINED;
        }
        if (env_objp) {
            JS_FreeValue(ctx, *env_objp);
            *env_objp = JS_UNDEFINED;
        }
        free_modules(ctx, r);
        if (r && r->date_ctx == ctx) drop_date_ctor(r);
        JS_FreeContext(ctx);
        *ctxp = NULL;
    }
    if (rtp && *rtp) {
        JS_FreeRuntime(*rtp);
        *rtp = NULL;
    }
    free_path_cache(r);
}

// Pin the clock when BERRRY_KINDLE_FAKE_TIME=<epoch-ms> is set.
//
// Replay comparisons are otherwise not reproducible: a widget that stores
// elapsed wall time in state (minesweeper's s.time, and every other game with a
// clock) writes a different number whenever two runs straddle a second
// boundary. That is what made the same replay command look like it returned
// different answers depending on how it was invoked -- nothing to do with
// shells or loops, just a 1Hz field ticking underneath. Freezing Date makes the
// whole state diffable, which is the only reason the replay tool exists.
//
// Date is replaced wholesale (not just Date.now) because env.system.time is
// built from `new Date()` and widgets use both. Static members pass through the
// proxy, so Date.parse/Date.UTC keep working.
static int install_fake_clock(JSContext *ctx) {
    const char *ms = getenv("BERRRY_KINDLE_FAKE_TIME");
    if (!ms || !*ms) return 0;
    char src[512];
    snprintf(src, sizeof(src),
             "(function(){var T=%s,R=Date;"
             "var F=new Proxy(R,{"
             "construct:function(t,a){return a.length?Reflect.construct(t,a)"
             ":Reflect.construct(t,[T]);},"
             "apply:function(){return new R(T).toString();}});"
             "F.now=function(){return T;};"
             "globalThis.Date=F;})();",
             ms);
    JSValue v = JS_Eval(ctx, src, strlen(src), "<fake-clock>", JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(v)) {
        JS_FreeValue(ctx, v);
        fprintf(stderr, "fake clock install failed\n");
        return -1;
    }
    JS_FreeValue(ctx, v);
    return 0;
}

/* The web half of --fakes. This runner has no webview.c at all, so without it
 * browser@full dies on
 * `env.web.consumeChromeAction` before its first frame. The tab model is real
 * (create/switch/close/list) rather than a stub returning [] because the tab
 * OVERVIEW is one of the two sub-views whose Back had to start claiming -- a
 * fake with no tabs in it cannot tell whether that Back works. */
static const char *FAKE_WEB_PRELUDE =
"globalThis.__tbMakeWeb = function(env){\n"
"  var S = globalThis.__tbWebState || (globalThis.__tbWebState = {\n"
"    tabs: [], next: 1, active: 0, url: '', title: '', shown: false });\n"
"  function find(id){ for (var i=0;i<S.tabs.length;i++) if (S.tabs[i].id===id) return i; return -1; }\n"
"  var noop = function(){};\n"
"  return {\n"
"    load: function(u){ S.url = String(u||''); S.title = S.url;\n"
"      var i = find(S.active); if (i>=0) { S.tabs[i].url = S.url; S.tabs[i].title = S.title; } },\n"
"    show: function(){ S.shown = true; }, hide: function(){ S.shown = false; },\n"
"    ready: function(){ return true; }, loading: function(){ return false; },\n"
"    url: function(){ return S.url; }, title: function(){ return S.title; },\n"
"    setRect: noop, setViewHeight: noop, setChromeRects: noop,\n"
"    scrollBy: noop, scrollToPage: noop, sendKey: noop, commitText: noop,\n"
"    deleteSurrounding: noop, injectJs: noop, tap: noop,\n"
"    back: noop, forward: noop,\n"
"    consumeChromeAction: function(){ var a = S.chrome|0; S.chrome = 0; return a; },\n"
"    tabs: {\n"
"      create: function(u){ var t = { id: S.next++, url: String(u||''), title: '', loading: false };\n"
"        S.tabs.push(t); S.active = t.id; return t.id; },\n"
"      'switch': function(id){ if (find(id) >= 0) S.active = id; },\n"
"      close: function(id){ var i = find(id); if (i < 0) return;\n"
"        S.tabs.splice(i,1); if (S.active === id) S.active = S.tabs.length ? S.tabs[0].id : 0; },\n"
"      active: function(){ return S.active; },\n"
"      count: function(){ return S.tabs.length; },\n"
"      list: function(){ return S.tabs.map(function(t){\n"
"        return { id: t.id, url: t.url, title: t.title, loading: t.loading }; }); }\n"
"    }\n"
"  };\n"
"};\n";

/* --fakes: evaluate the fixture (valid JSON, so it embeds as a JS expression)
 * and the shared prelude, leaving globalThis.__tbMakeJni behind. Nothing is
 * installed on env yet -- make_env calls the factory per env build, exactly as
 * the testbed's jni_bridge_register() does. */
static int install_fake_jni(JSContext *ctx, const char *path) {
    size_t len = 0;
    char *json = read_file(path, &len);
    if (!json) {
        fprintf(stderr, "warn: cannot read --fakes %s\n", path);
        return -1;
    }
    size_t need = len + 64;
    char *setter = (char *)malloc(need);
    if (!setter) { free(json); return -1; }
    snprintf(setter, need, "globalThis.__tbFakes = %s;", json);
    JSValue v = JS_Eval(ctx, setter, strlen(setter), "<fakes>", JS_EVAL_TYPE_GLOBAL);
    int rc = 0;
    if (JS_IsException(v)) {
        fprintf(stderr, "warn: --fakes JSON failed to eval\n");
        rc = -1;
    }
    JS_FreeValue(ctx, v);
    free(setter);
    free(json);
    if (rc != 0) return rc;
    v = JS_Eval(ctx, FAKE_JNI_PRELUDE, strlen(FAKE_JNI_PRELUDE),
                "<fake-jni>", JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(v)) {
        fprintf(stderr, "warn: fake-jni prelude failed to eval\n");
        rc = -1;
    }
    JS_FreeValue(ctx, v);
    v = JS_Eval(ctx, FAKE_WEB_PRELUDE, strlen(FAKE_WEB_PRELUDE),
                "<fake-web>", JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(v)) {
        fprintf(stderr, "warn: fake-web prelude failed to eval\n");
        rc = -1;
    }
    JS_FreeValue(ctx, v);
    return rc;
}

/* The built-in rescue screen (engine/boot.h): its kernel snapshot and the
 * widget itself come from strings compiled into the binary, so a broken or
 * deleted code tree cannot take them down. */
static int rescue_eval(JSContext *ctx, const char *src, const char *name) {
    JSValue v = JS_Eval(ctx, src, strlen(src), name, JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(v)) {
        dump_exception(ctx);
        return -1;
    }
    JS_FreeValue(ctx, v);
    return 0;
}

static JSValue rescue_module(JSContext *ctx) {
    static const char pre[] = "(function(){var module={exports:{}};var exports=module.exports;\n";
    static const char post[] = "\nreturn module.exports;})()";
    size_t n = strlen(pre) + strlen(berrry_rescue_js) + strlen(post);
    char *src = malloc(n + 1);
    if (!src) return JS_EXCEPTION;
    snprintf(src, n + 1, "%s%s%s", pre, berrry_rescue_js, post);
    JSValue mod = JS_Eval(ctx, src, n, "<rescue>", JS_EVAL_TYPE_GLOBAL);
    free(src);
    return mod;
}

int load_js_app(JSContext *ctx, Runner *r, const Options *opts,
                       JSValue *modp, JSValue *ctx_objp, JSValue *env_objp,
                       char **active_state_pathp, char **active_specp,
                       char **active_widget_pathp, RouteStack *route_stack) {
    JSValue mod = JS_UNDEFINED;
    JSValue ctx_obj = JS_UNDEFINED;
    JSValue env_obj = JS_UNDEFINED;
    char *active_state_path = NULL;
    char *active_spec = NULL;
    char *active_widget_path = NULL;

    if (route_stack) {
        route_stack_free(route_stack);
    }
    if (r->date_ctx == ctx) drop_date_ctor(r);   /* the fake clock may swap Date */
    if (install_fake_clock(ctx) != 0) {
        goto fail;
    }
    /* BERRRY_CONFORM / BERRRY_TRACE_CALLS (engine/trace.c). */
    if (berrry_conform_install(ctx) != 0) {
        goto fail;
    }
    if (opts->fakes_path) {
        install_fake_jni(ctx, opts->fakes_path);  /* warn-only: a bad fixture
                                                   * should read as "the widget
                                                   * threw", not as a runner
                                                   * that refuses to start */
    }
    {
        JSValue global = JS_GetGlobalObject(ctx);
        if (opts->vibe_root && *opts->vibe_root)
            JS_SetPropertyStr(ctx, global, "__berrryVibeRoot", JS_NewString(ctx, opts->vibe_root));
        if (opts->vibe_home && *opts->vibe_home)
            JS_SetPropertyStr(ctx, global, "__berrryHome", JS_NewString(ctx, opts->vibe_home));
        /* The code tree (<home>/os; older checkouts os):
         * the stdlib's VIBE_CODE. */
        char *code_root = infer_module_root(opts);
        if (code_root && *code_root)
            JS_SetPropertyStr(ctx, global, "__berrryCodeRoot", JS_NewString(ctx, code_root));
        free(code_root);
        JS_FreeValue(ctx, global);
    }
    if (opts->rescue) {
        /* No stdlib: rescue draws with ctx alone. */
        if (rescue_eval(ctx, berrry_rescue_kernel_js, "<rescue-kernel>") != 0) {
            goto fail;
        }
    } else {
        if (eval_file(ctx, opts->stdlib_path, opts->stdlib_path != NULL) != 0) {
            goto fail;
        }
        if (apply_stdlib_scale(ctx, r) != 0) {
            goto fail;
        }
        /* The input kernel (lib/_runtime.js) loads right after the stdlib; input
         * cannot be dispatched without it. */
        if (kernel_load(ctx, opts) != 0) {
            goto fail;
        }
    }
    kernel_configure_gestures(ctx, r, opts);
    ink_tune_load(ctx, r);
    /* A one-shot run's state file is its result: write at every save point.
     * An interactive session (Kindle --interactive, iOS) debounces like
     * Android, the kernel's default (lib/_runtime.js saveDebounceMs). */
    if (!opts->interactive) {
        JSValue sc = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, sc, "saveDebounceMs", JS_NewInt32(ctx, 0));
        JSValue sv = kernel_call(ctx, "configure", 1, &sc);
        JS_FreeValue(ctx, sv);
        JS_FreeValue(ctx, sc);
    }
    if (opts->broadcast_input) {
        JSValue cfg = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, cfg, "broadcast", JS_NewBool(ctx, 1));
        JSValue v = kernel_call(ctx, "configure", 1, &cfg);
        JS_FreeValue(ctx, v);
        JS_FreeValue(ctx, cfg);
    }

    mod = opts->rescue ? rescue_module(ctx) : load_commonjs(ctx, opts->widget_path);
    if (JS_IsException(mod)) {
        dump_exception(ctx);
        goto fail;
    }
    ctx_obj = make_ctx(ctx);
    env_obj = make_env(ctx, r, opts);
    JS_SetPropertyStr(ctx, env_obj, "_ctx", JS_DupValue(ctx, ctx_obj));
    layers_bind_ctx(ctx, env_obj, ctx_obj);
    berrry_trace_wrap(ctx, ctx_obj, env_obj);
    if (opts->rescue) {
        berrry_rescue_install(ctx, env_obj, opts->rescue_info);
        active_state_path = xstrdup("");
        active_widget_path = xstrdup("<rescue>");
        active_spec = xstrdup("app.rescue@full");
        printf("route=%s (built-in)\n", active_spec);
        parked_timers_clear();
    } else {
    active_state_path = xstrdup(opts->state_path ? opts->state_path : "");
    active_widget_path = realpath_or_dup(opts->widget_path);
    active_spec = spec_for_widget_path(r, opts->widget_path);
    printf("route=%s\n", active_spec);

    parked_timers_clear();
    restore_route_session(ctx, r, opts, &mod, env_obj, &active_spec,
                          &active_widget_path, &active_state_path, route_stack);
    }
    JS_SetPropertyStr(ctx, env_obj, "spec", JS_NewString(ctx, active_spec ? active_spec : ""));
    {
        /* The first screen is new to this (fresh) kernel: register it so a
         * later cover/return does not init it again. */
        char *params = env_params_json(ctx, env_obj);
        set_route_id(ctx, env_obj, active_spec, params);
        free(params);
        char *id = js_object_string_prop(ctx, env_obj, "_routeId");
        (void)kernel_instance(ctx, id ? id : "", 0);
        if (call_optional(ctx, mod, "init", env_obj) != 0) {
            free(id);
            goto fail;
        }
        kernel_inst_inited(ctx, id ? id : "");
        free(id);
        kernel_state_dirty(ctx, ROUTE_STATE_ID);
    }

    *modp = mod;
    *ctx_objp = ctx_obj;
    *env_objp = env_obj;
    free(*active_state_pathp);
    free(*active_specp);
    free(*active_widget_pathp);
    *active_state_pathp = active_state_path;
    *active_specp = active_spec;
    *active_widget_pathp = active_widget_path;
    return 0;

fail:
    JS_FreeValue(ctx, mod);
    JS_FreeValue(ctx, ctx_obj);
    JS_FreeValue(ctx, env_obj);
    free(active_state_path);
    free(active_spec);
    free(active_widget_path);
    if (route_stack) {
        route_stack_free(route_stack);
    }
    return -1;
}

/* Hot reload change detection: newest mtime, total size and count of the
 * .js files under the module root (plus the stdlib when it lives outside).
 * Hosts poll it (iOS, Kindle without inotify) or check it after a watch
 * event. */
int js_tree_stamp_equal(JsTreeStamp a, JsTreeStamp b) {
    return a.newest_mtime_ns == b.newest_mtime_ns &&
           a.size_sum == b.size_sum &&
           a.file_count == b.file_count;
}

static void js_tree_stamp_add_file(JsTreeStamp *stamp, const struct stat *st) {
    if (!stamp || !st) return;
    long long mtime_ns = stat_mtime_ns(st);
    if (mtime_ns > stamp->newest_mtime_ns) {
        stamp->newest_mtime_ns = mtime_ns;
    }
    stamp->size_sum += (unsigned long long)st->st_size;
    stamp->file_count++;
}

int is_js_path(const char *path) {
    return path && ends_with(path, ".js");
}

int path_is_inside_dir(const char *path, const char *dir) {
    if (!path || !dir || !*dir) return 0;
    char *real_dir = realpath_or_dup(dir);
    char *real_path = realpath_or_dup(path);
    size_t dir_len = strlen(real_dir);
    int inside = strcmp(real_path, real_dir) == 0 ||
                 (strncmp(real_path, real_dir, dir_len) == 0 && real_path[dir_len] == '/');
    free(real_dir);
    free(real_path);
    return inside;
}

static void js_tree_stamp_visit(const char *path, JsTreeStamp *stamp, int depth) {
    if (!path || !*path || !stamp || depth > 48) return;
    struct stat st;
    if (stat(path, &st) != 0) {
        return;
    }
    if (S_ISREG(st.st_mode)) {
        if (is_js_path(path)) {
            js_tree_stamp_add_file(stamp, &st);
        }
        return;
    }
    if (!S_ISDIR(st.st_mode)) {
        return;
    }

    DIR *d = opendir(path);
    if (!d) {
        return;
    }
    struct dirent *ent;
    while ((ent = readdir(d)) != NULL) {
        if (ent->d_name[0] == '.') {
            continue;
        }
        char *child = join_path(path, ent->d_name);
        js_tree_stamp_visit(child, stamp, depth + 1);
        free(child);
    }
    closedir(d);
}

JsTreeStamp js_tree_stamp_for(const Options *opts, const Runner *r) {
    JsTreeStamp stamp;
    memset(&stamp, 0, sizeof(stamp));
    const char *root = r && r->module_root ? r->module_root : NULL;
    if (root && *root) {
        js_tree_stamp_visit(root, &stamp, 0);
    }
    if (opts && opts->stdlib_path && *opts->stdlib_path &&
        (!root || !path_is_inside_dir(opts->stdlib_path, root))) {
        js_tree_stamp_visit(opts->stdlib_path, &stamp, 0);
    }
    return stamp;
}

int reload_js_app(JSRuntime **rtp, JSContext **ctxp, Runner *r,
                         JSValue *modp, JSValue *ctx_objp, JSValue *env_objp,
                         const Options *opts, char **active_state_pathp,
                         char **active_specp, char **active_widget_pathp,
                         RouteStack *route_stack) {
    JSContext *old_ctx = ctxp ? *ctxp : NULL;
    if (old_ctx && env_objp && !JS_IsUndefined(*env_objp)) {
        set_env_input(old_ctx, *env_objp, NULL, 0, 0, 0);
        if (save_state(old_ctx, *env_objp, *active_state_pathp) != 0) {
            return -1;
        }
        if (save_route_session(old_ctx, *env_objp, opts,
                               active_specp ? *active_specp : NULL, route_stack) != 0) {
            return -1;
        }
        if (modp && !JS_IsUndefined(*modp)) {
            (void)call_optional(old_ctx, *modp, "destroy", *env_objp);
        }
    }
    /* Services hold values of the old context: stop them (destroy + save)
     * and start them again in the new one. */
    int services = old_ctx && services_configured();
    if (services) services_stop(old_ctx, 1);

    free_js_context(r, rtp, ctxp, modp, ctx_objp, env_objp);
    /* The layers belonged to the old context's widgets (and its typed-array
     * views pointed into the engine): start the new one empty. */
    layers_reset(r);
    r->timer_ms = 0;
    r->pending_render = 0;
    runner_clear_pending_keyboard_input(r);
    if (create_js_context(r, rtp, ctxp) != 0) {
        return -1;
    }
    if (load_js_app(*ctxp, r, opts, modp, ctx_objp, env_objp,
                    active_state_pathp, active_specp, active_widget_pathp,
                    route_stack) != 0) {
        return -1;
    }
    if (services) services_restart(*ctxp, *env_objp);
    return 0;
}

/* performance.now(): ms since the first JS context of this process, as a
 * double with sub-microsecond resolution, CLOCK_MONOTONIC. Real time even
 * under the testbed's virtual clock (monotonic_us follows that one): it is
 * for measuring. Only installed when QuickJS has no `performance` itself. */
static struct timespec g_perf_origin;
static JSValue js_performance_now(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return JS_NewFloat64(ctx, (double)(ts.tv_sec - g_perf_origin.tv_sec) * 1000.0 +
                              (double)(ts.tv_nsec - g_perf_origin.tv_nsec) / 1e6);
}
static void set_global_performance(JSContext *ctx, JSValue global) {
    JSValue existing = JS_GetPropertyStr(ctx, global, "performance");
    int have = !JS_IsUndefined(existing);
    JS_FreeValue(ctx, existing);
    if (have) return;
    if (!g_perf_origin.tv_sec && !g_perf_origin.tv_nsec) clock_gettime(CLOCK_MONOTONIC, &g_perf_origin);
    JSValue perf = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, perf, "now", JS_NewCFunction(ctx, js_performance_now, "now", 0));
    JS_SetPropertyStr(ctx, global, "performance", perf);
}

static void set_global_console(JSContext *ctx) {
    JSValue global = JS_GetGlobalObject(ctx);
    set_global_performance(ctx, global);
    JS_SetPropertyStr(ctx, global, "print", JS_NewCFunction(ctx, js_print, "print", 1));
    JSValue console = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, console, "log", JS_NewCFunction(ctx, js_print, "log", 1));
    JS_SetPropertyStr(ctx, console, "error", JS_NewCFunction(ctx, js_print, "error", 1));
    JS_SetPropertyStr(ctx, global, "console", console);
    JS_FreeValue(ctx, global);
}

int initialize_runner(Runner *r, const Options *opts) {
    berrry_trace_init();
    if (open_framebuffer(r, opts->fallback_w, opts->fallback_h) != 0) {
        return -1;
    }
    r->module_root = infer_module_root(opts);
    r->data_root = opts->data_root_path ? xstrdup(opts->data_root_path) : NULL;
    r->refresh_mode = opts->refresh_mode;
    r->trace_input = opts->trace_input;
    r->dump_zones = opts->dump_zones;
    r->full_refresh_every = opts->full_refresh_every;
    r->full_refresh_first = opts->full_refresh_first;
    r->epdc_kind = 0;     /* BERRRY_EPDC_UNKNOWN: the Kindle host probes it lazily */
    r->epdc_marker = 0;
    r->refresh_async = opts->interactive ? 1 : 0;
    r->refresh_pid = -1;
    r->refresh_started_ms = 0;
    { const char *rd = getenv("BERRRY_KINDLE_REPORT_DIRTY"); r->report_dirty = rd ? atoi(rd) : 0; }
    { const char *rp = getenv("BERRRY_KINDLE_PROFILE_RENDER"); r->profile_render = rp ? atoi(rp) : 0; }
    { const char *aa = getenv("BERRRY_ANTIALIAS"); r->antialias = r->antialias_default = aa ? atoi(aa) : 0; }
    r->profile_phase = -1;
    dirty_init(r);
    mark_dirty_all(r);
    r->hot_reload_enabled = opts->hot_reload;
    r->hot_reload_interval_ms = opts->hot_reload_interval_ms;
    r->hot_reload_inotify_fd = -1;
    r->hot_reload_watch_count = 0;
    r->http_active = 0;
    memset(r->http_reqs, 0, sizeof(r->http_reqs));
    for (int i = 0; i < MAX_HTTP_REQS; i++) {
        r->http_reqs[i].fd = -1;
        r->http_reqs[i].pid = -1;
        r->http_reqs[i].callback = JS_UNDEFINED;
    }
    if (opts->state_path && *opts->state_path) {
        char *state_dir = dirname_dup(opts->state_path);
        r->clipboard_path = join_path(state_dir, "clipboard.txt");
        free(state_dir);
    } else if (r->module_root && *r->module_root) {
        char *state_dir = join_path(r->module_root, "state");
        r->clipboard_path = join_path(state_dir, "clipboard.txt");
        free(state_dir);
    } else {
        r->clipboard_path = xstrdup("/tmp/berrry-clipboard.txt");
    }
    r->hot_reload_dirty = 0;
    r->hot_reload_rearm = 0;
    r->hot_reload_dirty_at_ms = 0;
    init_screen_metrics(r, opts);
    init_ttf_fonts(r, opts);

    return 0;
}
