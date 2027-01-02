/* engine/env.c -- The `env` object: timers, keyboard, clipboard, http (host), fake providers, make_env().
 * Part of the Berrry widget engine; see docs/architecture.md. */
#include "engine.h"
#include "http_check.h"
#include "boot.h"

static JSValue js_env_timer(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
static JSValue js_env_cancel_timers(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
static int keyboard_overlay_inset(Runner *r);
static JSValue js_env_show_keyboard(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
static JSValue js_env_hide_keyboard(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
static JSValue js_env_false(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
static JSValue js_env_keepalive(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
static JSValue js_env_motion_shake(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
static JSValue js_env_clipboard_set(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
static JSValue js_env_clipboard_get(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
static void install_fake_env_prop(JSContext *ctx, JSValue env,
                                  const char *factory, const char *prop);

static JSValue js_env_timer(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    Runner *r = runner(ctx);
    if (argc > 0) {
        r->timer_ms = js_int_arg(ctx, argv, 0, 0);
        if (r->timer_ms < 0) {
            r->timer_ms = 0;
        }
        r->timer_once = 0;
    }
    return JS_UNDEFINED;
}

/* One-shot: the host fires it like a timer, and the frame it fires drops it
 * (render_frame) unless that frame asks again. */
static JSValue js_env_timeout(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    Runner *r = runner(ctx);
    js_env_timer(ctx, this_val, argc, argv);
    if (argc > 0 && r->timer_ms > 0) {
        r->timer_once = 1;
        r->timer_due_ms = monotonic_ms() + r->timer_ms;
    }
    return JS_UNDEFINED;
}

static JSValue js_env_cancel_timers(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    (void)argc;
    (void)argv;
    runner(ctx)->timer_ms = 0;
    runner(ctx)->timer_once = 0;
    return JS_UNDEFINED;
}
/* env.touches() -> [{id, x, y, x0, y0}], widget-local: every finger down
 * now (see BerrryHost.touches). */
static JSValue js_env_touches(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    const BerrryHost *host = berrry_engine_host();
    Runner *r = runner(ctx);
    BerrryTouch t[10];
    int n = host->touches ? host->touches(t, 10) : 0;
    if (n < 0) n = 0;
    if (n > 10) n = 10;
    JSValue arr = JS_NewArray(ctx);
    for (int i = 0; i < n; i++) {
        JSValue o = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, o, "id", JS_NewInt32(ctx, t[i].id));
        JS_SetPropertyStr(ctx, o, "x", JS_NewInt32(ctx, t[i].x - r->draw_offset_x));
        JS_SetPropertyStr(ctx, o, "y", JS_NewInt32(ctx, t[i].y - r->draw_offset_y));
        JS_SetPropertyStr(ctx, o, "x0", JS_NewInt32(ctx, t[i].x0 - r->draw_offset_x));
        JS_SetPropertyStr(ctx, o, "y0", JS_NewInt32(ctx, t[i].y0 - r->draw_offset_y));
        JS_SetPropertyUint32(ctx, arr, (uint32_t)i, o);
    }
    return arr;
}

/* Height of the host's native keyboard, or -1 when there is none and the
 * engine draws its own overlay keyboard. */
int host_keyboard_inset(void) {
    const BerrryHost *host = berrry_engine_host();
    return host->keyboard_inset ? host->keyboard_inset() : -1;
}

static int keyboard_overlay_inset(Runner *r) {
    int native_inset = host_keyboard_inset();
    if (native_inset >= 0) return native_inset;
    double scale = r->ui_scale > 0.0 ? r->ui_scale : 1.0;
    int pad = clamp_int(round_double(14.0 * scale), 10, 48);
    int keyboard_h = round_double((double)r->height * 0.32);
    int min_h = round_double(132.0 * scale);
    int max_h = round_double((double)r->height * 0.42);
    keyboard_h = clamp_int(keyboard_h, min_h, max_h);
    if (keyboard_h > r->height - pad * 2) {
        keyboard_h = r->height - pad * 2;
    }
    return keyboard_h > 0 ? keyboard_h + pad : 0;
}

void set_system_keyboard_inset(JSContext *ctx, JSValueConst env_obj, int inset) {
    JSValue system = JS_GetPropertyStr(ctx, env_obj, "system");
    if (!JS_IsObject(system)) {
        JS_FreeValue(ctx, system);
        return;
    }
    JS_SetPropertyStr(ctx, system, "keyboardInset", JS_NewInt32(ctx, inset > 0 ? inset : 0));
    JS_FreeValue(ctx, system);
}

static JSValue js_env_show_keyboard(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    JSValue suppressed = JS_GetPropertyStr(ctx, this_val, "_keyboardSuppressed");
    int is_suppressed = JS_ToBool(ctx, suppressed);
    JS_FreeValue(ctx, suppressed);
    if (is_suppressed) {
        render_profile_finish(r, RENDER_OP_SHOW_KEYBOARD, profile_started);
        return JS_UNDEFINED;
    }
    const char *mode = argc > 0 ? JS_ToCString(ctx, argv[0]) : NULL;
    JS_SetPropertyStr(ctx, (JSValue)this_val, "keyboardVisible", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, (JSValue)this_val, "keyboardMode", JS_NewString(ctx, mode && *mode ? mode : "text"));
    set_system_keyboard_inset(ctx, this_val, keyboard_overlay_inset(r));
    if (mode) {
        JS_FreeCString(ctx, mode);
    }
    render_profile_finish(r, RENDER_OP_SHOW_KEYBOARD, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_env_hide_keyboard(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)argc;
    (void)argv;
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    JS_SetPropertyStr(ctx, (JSValue)this_val, "keyboardVisible", JS_NewBool(ctx, 0));
    set_system_keyboard_inset(ctx, this_val, 0);
    render_profile_finish(r, RENDER_OP_HIDE_KEYBOARD, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_env_false(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    (void)argc;
    (void)argv;
    return JS_NewBool(ctx, 0);
}

/* ---- clipboard (file-backed; no system clipboard on Kindle) ---- */

static JSValue js_env_clipboard_set(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    Runner *r = runner(ctx);
    if (!r || !r->clipboard_path || argc < 1) {
        return JS_NewBool(ctx, 0);
    }
    const char *text = JS_ToCString(ctx, argv[0]);
    if (!text) {
        return JS_NewBool(ctx, 0);
    }
    int ok = write_file_atomic(r->clipboard_path, text, strlen(text), 0) == 0;
    JS_FreeCString(ctx, text);
    return JS_NewBool(ctx, ok);
}

static JSValue js_env_clipboard_get(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    (void)argc;
    (void)argv;
    Runner *r = runner(ctx);
    if (!r || !r->clipboard_path) {
        return JS_NULL;
    }
    size_t len = 0;
    char *data = read_file(r->clipboard_path, &len);
    if (!data) {
        return JS_NULL;
    }
    JSValue out = JS_NewStringLen(ctx, data, len);
    free(data);
    return out;
}

/* Call globalThis.<factory>(env) and hang the result off env.<prop>, if the
 * factory is there at all. Does nothing when --fakes was not passed. */
static void install_fake_env_prop(JSContext *ctx, JSValue env,
                                  const char *factory, const char *prop) {
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue mk = JS_GetPropertyStr(ctx, global, factory);
    if (JS_IsFunction(ctx, mk)) {
        JSValue arg = JS_DupValue(ctx, env);
        JSValue made = JS_Call(ctx, mk, JS_UNDEFINED, 1, &arg);
        JS_FreeValue(ctx, arg);
        if (JS_IsException(made)) {
            dump_exception(ctx);
            JS_FreeValue(ctx, made);
        } else if (JS_IsObject(made)) {
            JS_SetPropertyStr(ctx, env, prop, made);
        } else {
            JS_FreeValue(ctx, made);
        }
    }
    JS_FreeValue(ctx, mk);
    JS_FreeValue(ctx, global);
}

void berrry_set_version(JSContext *ctx, JSValue system, const char *name, long long code) {
    if ((!name || !*name) && code <= 0) return;
    JSValue v = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, v, "name", JS_NewString(ctx, name ? name : ""));
    JS_SetPropertyStr(ctx, v, "code", JS_NewInt64(ctx, code > 0 ? code : 0));
    JS_SetPropertyStr(ctx, system, "version", v);
}

void update_env_geometry(JSContext *ctx, Runner *r, JSValue env) {
    JS_SetPropertyStr(ctx, env, "w", JS_NewInt32(ctx, r->width));
    JS_SetPropertyStr(ctx, env, "h", JS_NewInt32(ctx, r->height));
    JS_SetPropertyStr(ctx, env, "scale", JS_NewFloat64(ctx, r->ui_scale));

    JSValue screen = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, screen, "w", JS_NewInt32(ctx, r->width));
    JS_SetPropertyStr(ctx, screen, "h", JS_NewInt32(ctx, r->height));
    JS_SetPropertyStr(ctx, screen, "dpi", JS_NewInt32(ctx, r->screen_dpi));
    JS_SetPropertyStr(ctx, screen, "scale", JS_NewFloat64(ctx, r->ui_scale));
    JS_SetPropertyStr(ctx, screen, "physicalWidthMm", JS_NewInt32(ctx, r->screen_w_mm));
    JS_SetPropertyStr(ctx, screen, "physicalHeightMm", JS_NewInt32(ctx, r->screen_h_mm));
    JS_SetPropertyStr(ctx, screen, "dpiSource", JS_NewString(ctx, r->dpi_source));
    JS_SetPropertyStr(ctx, screen, "safeInsetLeft", JS_NewInt32(ctx, r->screen_safe_left));
    JS_SetPropertyStr(ctx, screen, "safeInsetTop", JS_NewInt32(ctx, r->screen_safe_top));
    JS_SetPropertyStr(ctx, screen, "safeInsetRight", JS_NewInt32(ctx, r->screen_safe_right));
    JS_SetPropertyStr(ctx, screen, "safeInsetBottom", JS_NewInt32(ctx, r->screen_safe_bottom));
    JS_SetPropertyStr(ctx, screen, "cutoutLeft", JS_NewInt32(ctx, r->screen_cutout_left));
    JS_SetPropertyStr(ctx, screen, "cutoutTop", JS_NewInt32(ctx, r->screen_cutout_top));
    JS_SetPropertyStr(ctx, screen, "cutoutRight", JS_NewInt32(ctx, r->screen_cutout_right));
    JS_SetPropertyStr(ctx, screen, "cutoutBottom", JS_NewInt32(ctx, r->screen_cutout_bottom));
    JS_SetPropertyStr(ctx, screen, "cornerRadius", JS_NewInt32(ctx, r->screen_corner_radius));
    JS_SetPropertyStr(ctx, screen, "cornerRadiusTopLeft", JS_NewInt32(ctx, r->screen_corner_radius));
    JS_SetPropertyStr(ctx, screen, "cornerRadiusTopRight", JS_NewInt32(ctx, r->screen_corner_radius));
    JS_SetPropertyStr(ctx, screen, "cornerRadiusBottomRight", JS_NewInt32(ctx, r->screen_corner_radius));
    JS_SetPropertyStr(ctx, screen, "cornerRadiusBottomLeft", JS_NewInt32(ctx, r->screen_corner_radius));
    JS_SetPropertyStr(ctx, screen, "roundedCorners", JS_NewBool(ctx, r->screen_corner_radius > 0));
    /* The panel itself (host table), not the BERRRY_LAYER_CADENCE override:
     * forcing VSYNC on an e-ink phone to A/B animations must not also switch
     * its layouts to LCD mode. AUTO hosts keep the old 600x800 guess. */
    {
        JS_SetPropertyStr(ctx, screen, "eink", JS_NewBool(ctx, runner_panel_eink(r)));
        JS_SetPropertyStr(ctx, screen, "paper", JS_NewBool(ctx, runner_paper(r)));
    }
    JS_SetPropertyStr(ctx, env, "screen", screen);

    JSValue metrics = JS_NewObject(ctx);
    double px_per_mm_x = r->screen_w_mm > 0 ? (double)r->width / (double)r->screen_w_mm : (double)r->screen_dpi / 25.4;
    double px_per_mm_y = r->screen_h_mm > 0 ? (double)r->height / (double)r->screen_h_mm : (double)r->screen_dpi / 25.4;
    double px_per_mm = (px_per_mm_x + px_per_mm_y) * 0.5;
    JS_SetPropertyStr(ctx, metrics, "pxPerMm", JS_NewFloat64(ctx, px_per_mm));
    JS_SetPropertyStr(ctx, metrics, "pxPerMmX", JS_NewFloat64(ctx, px_per_mm_x));
    JS_SetPropertyStr(ctx, metrics, "pxPerMmY", JS_NewFloat64(ctx, px_per_mm_y));
    JS_SetPropertyStr(ctx, metrics, "minTouchPx", JS_NewInt32(ctx, round_double(px_per_mm * 7.0)));
    JS_SetPropertyStr(ctx, metrics, "comfortableTouchPx", JS_NewInt32(ctx, round_double(px_per_mm * 9.0)));
    JS_SetPropertyStr(ctx, metrics, "hairlinePx", JS_NewInt32(ctx, r->screen_dpi >= 250 ? 2 : 1));
    JS_SetPropertyStr(ctx, metrics, "densityScale", JS_NewFloat64(ctx, r->ui_scale));
    JS_SetPropertyStr(ctx, metrics, "fontScale", JS_NewFloat64(ctx, r->ui_scale));
    JS_SetPropertyStr(ctx, env, "metrics", metrics);

}

/* env.http(url, [opts], [cb]): the request is the host's (a curl child on
 * Kindle, net.c on Android, NSURLSession on iOS); without cb it is still sent
 * (fire-and-forget). With no host hook, env.http does nothing. */
/* One JS value as (ptr, len) for http_check.h; NULL when it can't be made a
 * string. The caller frees with JS_FreeCString. */
static const char *http_str(JSContext *ctx, JSValueConst v, size_t *len) {
    *len = 0;
    const char *s = JS_ToCStringLen(ctx, len, v);
    if (!s) JS_FreeValue(ctx, JS_GetException(ctx));
    return s;
}

const char *berrry_http_check_js(JSContext *ctx, int argc, JSValueConst *argv) {
    if (argc < 1) return "no url";
    size_t n = 0;
    const char *s = http_str(ctx, argv[0], &n);
    const char *why = s ? berrry_http_check_url(s, n) : "url is not a string";
    if (s) JS_FreeCString(ctx, s);
    if (why || argc < 2 || !JS_IsObject(argv[1]) || JS_IsFunction(ctx, argv[1])) return why;

    JSValue m = JS_GetPropertyStr(ctx, argv[1], "method");
    if (!JS_IsUndefined(m) && !JS_IsNull(m)) {
        s = http_str(ctx, m, &n);
        /* An empty method is every host's "GET". */
        why = !s ? "method is not a string" : n ? berrry_http_check_method(s, n) : NULL;
        if (s) JS_FreeCString(ctx, s);
    }
    JS_FreeValue(ctx, m);
    if (why) return why;

    JSValue h = JS_GetPropertyStr(ctx, argv[1], "headers");
    if (JS_IsObject(h)) {
        JSPropertyEnum *props = NULL;
        uint32_t count = 0;
        if (JS_GetOwnPropertyNames(ctx, &props, &count, h, JS_GPN_STRING_MASK) == 0) {
            for (uint32_t i = 0; i < count; i++) {
                if (!why) {
                    JSValue k = JS_AtomToString(ctx, props[i].atom);
                    JSValue v = JS_GetProperty(ctx, h, props[i].atom);
                    size_t kl = 0, vl = 0;
                    const char *ks = http_str(ctx, k, &kl);
                    const char *vs = http_str(ctx, v, &vl);
                    why = (ks && vs) ? berrry_http_check_header(ks, kl, vs, vl) : "bad header";
                    if (vs) JS_FreeCString(ctx, vs);
                    if (ks) JS_FreeCString(ctx, ks);
                    JS_FreeValue(ctx, v);
                    JS_FreeValue(ctx, k);
                }
                JS_FreeAtom(ctx, props[i].atom);
            }
            js_free(ctx, props);
        }
    }
    JS_FreeValue(ctx, h);
    return why;
}

static JSValue js_env_http(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    const BerrryHost *host = berrry_engine_host();
    if (!host->http) return JS_UNDEFINED;
    /* Every host's env.http comes through here (Kindle curl, Android net.c,
     * iOS NSURLSession, bare-metal http.zig), so this is the one gate: no
     * host builds a request from a url/method/header that fails it. */
    const char *why = berrry_http_check_js(ctx, argc, argv);
    if (why) {
        fprintf(stderr, "env.http refused: %s\n", why);
        return JS_ThrowTypeError(ctx, "env.http: %s", why);
    }
    return host->http(ctx, argc, argv);
}

JSValue make_env(JSContext *ctx, Runner *r, const Options *opts) {
    const BerrryHost *host = berrry_engine_host();
    int caps_no_layers = 0;
    JSValue env = JS_NewObject(ctx);
    update_env_geometry(ctx, r, env);

    JSValue params = JS_NewObject(ctx);
    if (opts->param_format) {
        JS_SetPropertyStr(ctx, params, "format", JS_NewString(ctx, opts->param_format));
    }
    /* --params '{"k":"v"}': params-driven widgets (ask, pick, venue detail) are
     * otherwise unreachable off-device -- they render only their empty default
     * because nothing supplies the params a caller would pass. */
    if (opts->params_json && *opts->params_json) {
        JSValue parsed = JS_ParseJSON(ctx, opts->params_json, strlen(opts->params_json), "<params>");
        if (JS_IsException(parsed)) {
            JSValue ex = JS_GetException(ctx);
            const char *msg = JS_ToCString(ctx, ex);
            fprintf(stderr, "bad --params JSON: %s\n", msg ? msg : "?");
            if (msg) JS_FreeCString(ctx, msg);
            JS_FreeValue(ctx, ex);
            JS_FreeValue(ctx, parsed);
        } else if (JS_IsObject(parsed)) {
            JSPropertyEnum *tab = NULL;
            uint32_t n = 0;
            if (JS_GetOwnPropertyNames(ctx, &tab, &n, parsed, JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) == 0) {
                for (uint32_t i = 0; i < n; i++) {
                    JSValue v = JS_GetProperty(ctx, parsed, tab[i].atom);
                    const char *k = JS_AtomToCString(ctx, tab[i].atom);
                    if (k) {
                        JS_SetPropertyStr(ctx, params, k, JS_DupValue(ctx, v));
                        JS_FreeCString(ctx, k);
                    }
                    JS_FreeValue(ctx, v);
                    JS_FreeAtom(ctx, tab[i].atom);
                }
                js_free(ctx, tab);
            }
            JS_FreeValue(ctx, parsed);
        } else {
            JS_FreeValue(ctx, parsed);
        }
    }
    JS_SetPropertyStr(ctx, env, "params", params);
    JS_SetPropertyStr(ctx, env, "state", load_state(ctx, opts->state_path));

    JSValue touch = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, touch, "active", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, touch, "down", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, touch, "x", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, touch, "y", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, touch, "downX", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, touch, "downY", JS_NewInt32(ctx, 0));
    JSValue input = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, input, "touch", touch);
    JS_SetPropertyStr(ctx, input, "hit", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "pressed", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "key", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "text", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "rawText", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "keyCode", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "rawKeyCode", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "sym", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "alt", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "ctrl", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "command", JS_NewBool(ctx, 0));
    JSValue swipe = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, swipe, "active", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, swipe, "dir", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "swipe", swipe);
    JSValue drag = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, drag, "startX", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, drag, "startY", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, drag, "x", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, drag, "y", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, drag, "active", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, drag, "ended", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "drag", drag);
    JS_SetPropertyStr(ctx, env, "input", input);

    JSValue system = JS_NewObject(ctx);
    JSValue now = JS_Eval(ctx, "new Date()", strlen("new Date()"), "<date>", JS_EVAL_TYPE_GLOBAL);
    JS_SetPropertyStr(ctx, system, "time", now);
    JS_SetPropertyStr(ctx, system, "battery", JS_NewInt32(ctx, host->battery_percent ? host->battery_percent() : -1));
    /* BERRRY_CONFORM_PLATFORM: a conformance run's env.system.platform, so
     * the oracle and the web host branch alike (docs/web-conformance.md). */
    const char *conform_platform = getenv("BERRRY_CONFORM_PLATFORM");
    JS_SetPropertyStr(ctx, system, "platform",
                      JS_NewString(ctx, conform_platform && *conform_platform ? conform_platform
                                        : host->name ? host->name : "unknown"));
    const char *terminal_profile = getenv("BERRRY_TERMINAL_PROFILE");
    if (terminal_profile && *terminal_profile) {
        JS_SetPropertyStr(ctx, system, "terminalProfile", JS_NewString(ctx, terminal_profile));
    }
    berrry_mode_install(ctx, env, system);   /* env.system.devMode (engine/boot.h) */
    /* env.system.build: {native, js, mode, platform}, as in BCP hello */
    JS_SetPropertyStr(ctx, system, "build", berrry_build_info(ctx, r->module_root));
    JS_SetPropertyStr(ctx, env, "system", system);

    JSValue caps = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, caps, "kindle", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "android", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "androidJni", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "contentProvider", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "contactsProvider", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "calendarProvider", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "localContentDb", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "fsRead", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, caps, "fsWrite", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, caps, "timers", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, caps, "childRender", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, caps, "routeStack", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, caps, "touch", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, caps, "hardwareKeyboard", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "overlayKeyboard", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, caps, "framebuffer", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "eink", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "audio", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "audioCapture", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "bluetoothAudio", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "camera", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "flashlight", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "gps", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "telephony", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "sms", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "emailAccount", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "network", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "webview", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "browser", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "maps", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "wifiControl", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "bluetoothControl", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "pty", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "terminal", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "opengl", JS_NewBool(ctx, 0));
    /* env.layers exists (BerrryHost.env_layers). Derived from the host table,
     * not guessed: Android leaves capabilities unset and always has them. */
    JS_SetPropertyStr(ctx, caps, "layers", JS_NewBool(ctx, berrry_engine_host()->env_layers ? 1 : 0));
    /* env.layers.track moves a pinched view off the JS thread
     * (BerrryHost.layers_view_track). Android, unset, has it on its GL worker. */
    JS_SetPropertyStr(ctx, caps, "viewTrack",
                      JS_NewBool(ctx, berrry_engine_host()->env_layers && host->layers_view_track ? 1 : 0));
    /* env.layers.gl really executes (BerrryHost.app_gl_ready): a GL context
     * came up. Android, unset, always has it through its GLES worker. */
    JS_SetPropertyStr(ctx, caps, "appGl",
                      JS_NewBool(ctx, host->app_gl_ready && host->app_gl_ready(r) ? 1 : 0));
    JS_SetPropertyStr(ctx, caps, "haptics", JS_NewBool(ctx, 0));
    /* env.midi (midi.c): built into the engine, so every host has it. */
    JS_SetPropertyStr(ctx, caps, "midiSynth", JS_NewBool(ctx, 1));
    /* Handing off to other apps: a host sets these true when it can. */
    JS_SetPropertyStr(ctx, caps, "share", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "openUrl", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "appLaunch", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "appList", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "deepLink", JS_NewBool(ctx, 0));
    /* What keeps running with the app in the background (docs/background-jobs.md). */
    JS_SetPropertyStr(ctx, caps, "bgAgent", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "bgDownload", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "bgTimer", JS_NewBool(ctx, 0));
    /* The host flips what it actually has (identity, display, network, pty). */
    if (host->describe) host->describe(ctx, r, system, caps);
    /* --caps: one capability profile on every host of a conformance run
     * (docs/web-conformance.md), so apps branch the same way. */
    if (opts->caps_path && *opts->caps_path) {
        size_t clen = 0;
        char *cjson = read_file(opts->caps_path, &clen);
        JSValue forced = cjson ? JS_ParseJSON(ctx, cjson, clen, opts->caps_path) : JS_UNDEFINED;
        free(cjson);
        if (JS_IsObject(forced)) {
            JS_FreeValue(ctx, caps);
            caps = forced;
            /* An honest profile: "layers": false withholds env.layers too, so
             * the oracle takes the same immediate-mode path as a host
             * without a layer engine (the web host before W4). */
            JSValue lv = JS_GetPropertyStr(ctx, caps, "layers");
            if (JS_IsBool(lv) && !JS_ToBool(ctx, lv)) caps_no_layers = 1;
            JS_FreeValue(ctx, lv);
        } else {
            if (JS_IsException(forced)) { JSValue ex = JS_GetException(ctx); JS_FreeValue(ctx, ex); }
            JS_FreeValue(ctx, forced);
            fprintf(stderr, "warn: --caps %s: not a JSON object, host caps kept\n", opts->caps_path);
        }
    }
    if (host->omit_capabilities) {
        /* Absent = the Android reference runtime (docs/porting.md). */
        JS_FreeValue(ctx, caps);
    } else {
        JS_SetPropertyStr(ctx, env, "capabilities", caps);
    }

    JS_SetPropertyStr(ctx, env, "_cache", JS_NewObject(ctx));
    JS_SetPropertyStr(ctx, env, "_cacheShared",
                      load_seed_object(ctx, opts->cache_shared_json, "--cache-shared"));
    JS_SetPropertyStr(ctx, env, "_scratch", JS_NewObject(ctx));
    JS_SetPropertyStr(ctx, env, "_embeddedState", load_child_state(ctx, opts->state_path));
    JS_SetPropertyStr(ctx, env, "_embeddedRuntimeState", JS_NewObject(ctx));
    JS_SetPropertyStr(ctx, env, "keyboardVisible", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, env, "keyboardMode", JS_NewString(ctx, "text"));
    JS_SetPropertyStr(ctx, env, "_keyboardSuppressed", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, env, "_keyboardRendered", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, env, "cache",
                      JS_NewCFunctionMagic(ctx, js_env_store, "cache", 2, JS_CFUNC_generic_magic, 0));
    JS_SetPropertyStr(ctx, env, "cacheShared",
                      JS_NewCFunctionMagic(ctx, js_env_store, "cacheShared", 2, JS_CFUNC_generic_magic, 1));
    JS_SetPropertyStr(ctx, env, "scratch",
                      JS_NewCFunctionMagic(ctx, js_env_store, "scratch", 2, JS_CFUNC_generic_magic, 2));

    JSValue fs = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, fs, "read", JS_NewCFunction(ctx, js_env_fs_read, "read", 1));
    JS_SetPropertyStr(ctx, fs, "readAbs", JS_NewCFunction(ctx, js_env_fs_read, "readAbs", 1));
    JS_SetPropertyStr(ctx, fs, "readHead", JS_NewCFunction(ctx, js_env_fs_read_head, "readHead", 2));
    JS_SetPropertyStr(ctx, fs, "readTail", JS_NewCFunction(ctx, js_env_fs_read_tail, "readTail", 2));
    JS_SetPropertyStr(ctx, fs, "stat", JS_NewCFunction(ctx, js_env_fs_stat, "stat", 1));
    JS_SetPropertyStr(ctx, fs, "readDir", JS_NewCFunction(ctx, js_env_fs_read_dir, "readDir", 1));
    JS_SetPropertyStr(ctx, fs, "readDirStat", JS_NewCFunction(ctx, js_env_fs_read_dir_stat, "readDirStat", 1));
    JS_SetPropertyStr(ctx, fs, "write", JS_NewCFunction(ctx, js_env_fs_write, "write", 2));
    JS_SetPropertyStr(ctx, fs, "writeBytes", JS_NewCFunction(ctx, js_env_fs_write_bytes, "writeBytes", 2));
    JS_SetPropertyStr(ctx, fs, "readBytes", JS_NewCFunction(ctx, js_env_fs_read_bytes, "readBytes", 3));
    JS_SetPropertyStr(ctx, fs, "unlink", JS_NewCFunction(ctx, js_env_fs_unlink, "unlink", 1));
    JS_SetPropertyStr(ctx, env, "fs", fs);

    JSValue clipboard = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, clipboard, "set", JS_NewCFunction(ctx, js_env_clipboard_set, "set", 1));
    JS_SetPropertyStr(ctx, clipboard, "get", JS_NewCFunction(ctx, js_env_clipboard_get, "get", 0));
    JS_SetPropertyStr(ctx, env, "clipboard", clipboard);

    JS_SetPropertyStr(ctx, env, "http", JS_NewCFunction(ctx, js_env_http, "http", 3));
    JS_SetPropertyStr(ctx, env, "image", JS_NewCFunction(ctx, js_env_image, "image", 6));
    JS_SetPropertyStr(ctx, env, "imageInfo", JS_NewCFunction(ctx, js_env_image_info, "imageInfo", 1));
    JS_SetPropertyStr(ctx, env, "imageLuma", JS_NewCFunction(ctx, js_env_image_luma, "imageLuma", 1));
    JS_SetPropertyStr(ctx, env, "inkTune", JS_NewCFunction(ctx, js_env_ink_tune, "inkTune", 1));
    JS_SetPropertyStr(ctx, env, "imagePixels", JS_NewCFunction(ctx, js_env_image_pixels, "imagePixels", 2));
    JS_SetPropertyStr(ctx, env, "captureScreen", JS_NewCFunction(ctx, js_env_capture_screen, "captureScreen", 0));

    JS_SetPropertyStr(ctx, env, "timer", JS_NewCFunction(ctx, js_env_timer, "timer", 1));
    JS_SetPropertyStr(ctx, env, "timeout", JS_NewCFunction(ctx, js_env_timeout, "timeout", 1));
    JS_SetPropertyStr(ctx, env, "cancelTimers", JS_NewCFunction(ctx, js_env_cancel_timers, "cancelTimers", 0));
    JS_SetPropertyStr(ctx, env, "showKeyboard", JS_NewCFunction(ctx, js_env_show_keyboard, "showKeyboard", 1));
    JS_SetPropertyStr(ctx, env, "hideKeyboard", JS_NewCFunction(ctx, js_env_hide_keyboard, "hideKeyboard", 0));
    JS_SetPropertyStr(ctx, env, "fileExists", JS_NewCFunction(ctx, js_env_file_exists, "fileExists", 1));
    JS_SetPropertyStr(ctx, env, "hitZone", JS_NewCFunction(ctx, js_env_hit_zone, "hitZone", 5));
    JS_SetPropertyStr(ctx, env, "hasFocus", JS_NewCFunction(ctx, js_env_has_focus, "hasFocus", 0));
    if (berrry_engine_host()->touches)
        JS_SetPropertyStr(ctx, env, "touches", JS_NewCFunction(ctx, js_env_touches, "touches", 0));
    JS_SetPropertyStr(ctx, env, "back", JS_NewCFunction(ctx, js_env_back, "back", 0));
    JS_SetPropertyStr(ctx, env, "navigate", JS_NewCFunction(ctx, js_env_navigate, "navigate", 2));
    JS_SetPropertyStr(ctx, env, "close", JS_NewCFunction(ctx, js_env_close, "close", 2));
    JS_SetPropertyStr(ctx, env, "render", JS_NewCFunction(ctx, js_env_render, "render", 2));
    JS_SetPropertyStr(ctx, env, "renderIcon", JS_NewCFunction(ctx, js_env_render_icon, "renderIcon", 2));
    JS_SetPropertyStr(ctx, env, "termStart", JS_NewCFunction(ctx, js_env_term_start, "termStart", 2));
    if (host->term_execute) {
        JS_SetPropertyStr(ctx, env, "termExecute", JS_NewCFunction(ctx, js_env_term_execute, "termExecute", 2));
    }
    JS_SetPropertyStr(ctx, env, "termWrite", JS_NewCFunction(ctx, js_env_term_write, "termWrite", 2));
    JS_SetPropertyStr(ctx, env, "termPaste", JS_NewCFunction(ctx, js_env_term_paste, "termPaste", 2));
    JS_SetPropertyStr(ctx, env, "termKey", JS_NewCFunction(ctx, js_env_term_key, "termKey", 2));
    JS_SetPropertyStr(ctx, env, "termCtrl", JS_NewCFunction(ctx, js_env_term_ctrl, "termCtrl", 2));
    JS_SetPropertyStr(ctx, env, "termGetLines", JS_NewCFunction(ctx, js_env_term_get_lines, "termGetLines", 1));
    JS_SetPropertyStr(ctx, env, "termConsumeOpenUrl", JS_NewCFunction(ctx, js_env_term_consume_open_url, "termConsumeOpenUrl", 1));
    JS_SetPropertyStr(ctx, env, "termConsumeBell", JS_NewCFunction(ctx, js_env_term_consume_bell, "termConsumeBell", 1));
    JS_SetPropertyStr(ctx, env, "termConsumeNotify", JS_NewCFunction(ctx, js_env_term_consume_notify, "termConsumeNotify", 1));
    JS_SetPropertyStr(ctx, env, "termResize", JS_NewCFunction(ctx, js_env_term_resize, "termResize", 3));
    JS_SetPropertyStr(ctx, env, "termAlive", JS_NewCFunction(ctx, js_env_term_alive, "termAlive", 1));
    JS_SetPropertyStr(ctx, env, "termKill", JS_NewCFunction(ctx, js_env_term_kill, "termKill", 1));
    JS_SetPropertyStr(ctx, env, "termScroll", JS_NewCFunction(ctx, js_env_term_scroll, "termScroll", 2));
    JS_SetPropertyStr(ctx, env, "log", JS_NewCFunction(ctx, js_print, "log", 1));

    // Retained layers (layers_env.c). A host without them leaves env.layers
    // absent so widgets draw their static fallback.
    if (host->env_layers && !caps_no_layers) install_env_layers(ctx, r, env);
    // env.layer: cached page rasters, on every host (plain drawing underneath).
    install_env_layer(ctx, r, env);
    // env.midi: the General MIDI synth (midi.c), on every host.
    install_env_midi(ctx, env);

    /* env.jni / env.web exist only under --fakes. Left undefined otherwise, on
     * purpose: a widget that reaches for a content provider on a host that has
     * none should fail loudly rather than read an empty table and render an
     * "everything is fine, you have no contacts" screen. */
    install_fake_env_prop(ctx, env, "__tbMakeJni", "jni");
    install_fake_env_prop(ctx, env, "__tbMakeWeb", "web");
    install_fake_env_prop(ctx, env, "__tbMakeLocation", "location");
    /* The fixture stands in for the providers, so advertise them: hasJni()
     * checks capabilities, and without this every provider app renders its
     * "Needs Android" screen under --fakes. */
    JSValue fake_jni = JS_GetPropertyStr(ctx, env, "jni");
    if (JS_IsObject(fake_jni)) {
        static const char *const keys[] = {
            "androidJni", "contentProvider", "contactsProvider", "calendarProvider",
            "sms", "telephony", NULL
        };
        JSValue c = JS_GetPropertyStr(ctx, env, "capabilities");
        if (JS_IsObject(c)) {
            for (int i = 0; keys[i]; i++) JS_SetPropertyStr(ctx, c, keys[i], JS_NewBool(ctx, 1));
        }
        JS_FreeValue(ctx, c);
    }
    JS_FreeValue(ctx, fake_jni);
    if (host->keepalive)
        JS_SetPropertyStr(ctx, env, "keepalive", JS_NewCFunction(ctx, js_env_keepalive, "keepalive", 3));
    if (host->shake_config) {
        JSValue motion = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, motion, "shake", JS_NewCFunction(ctx, js_env_motion_shake, "shake", 1));
        JS_SetPropertyStr(ctx, env, "motion", motion);
    }
    if (host->install_env) host->install_env(ctx, env);
    return env;
}

/* env.keepalive(foreground, wake, status): only on a host with the hook. */
static JSValue js_env_keepalive(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    const BerrryHost *host = berrry_engine_host();
    if (!host->keepalive) return JS_UNDEFINED;
    int fg = argc > 0 && JS_ToBool(ctx, argv[0]);
    int wake = argc > 1 && JS_ToBool(ctx, argv[1]);
    const char *status = argc > 2 && JS_IsString(argv[2]) ? JS_ToCString(ctx, argv[2]) : NULL;
    host->keepalive(fg, wake, status ? status : "");
    if (status) JS_FreeCString(ctx, status);
    return JS_UNDEFINED;
}

static double motion_opt(JSContext *ctx, JSValueConst cfg, const char *key, double dflt) {
    JSValue v = JS_GetPropertyStr(ctx, cfg, key);
    double d = dflt;
    if (JS_IsNumber(v)) JS_ToFloat64(ctx, &d, v);
    JS_FreeValue(ctx, v);
    return d;
}

/* env.motion.shake({g, count, windowMs, cooldownMs}) -> bool (a sensor is
 * there); env.motion.shake(null) turns it off. Each shake is __bus "shake". */
static JSValue js_env_motion_shake(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    const BerrryHost *host = berrry_engine_host();
    if (!host->shake_config) return JS_FALSE;
    if (argc < 1 || !JS_IsObject(argv[0])) return JS_NewBool(ctx, host->shake_config(0, 0, 0, 0, 0));
    JSValueConst c = argv[0];
    return JS_NewBool(ctx, host->shake_config(1, motion_opt(ctx, c, "g", 2.2), (int)motion_opt(ctx, c, "count", 3),
                                              (int)motion_opt(ctx, c, "windowMs", 800),
                                              (int)motion_opt(ctx, c, "cooldownMs", 3000)));
}
