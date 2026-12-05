/* engine/canvas.c -- The `ctx` drawing object: JS bindings over raster.c, clip/unclip, make_ctx().
 * Part of the Berrry widget engine; see docs/architecture.md. */
#include "engine.h"

static JSValue js_ctx_clear(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
static JSValue js_ctx_set_color(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
static JSValue js_ctx_set_alpha(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
static JSValue js_ctx_fill_rect(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
static JSValue js_ctx_fill_round_rect(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
static JSValue js_ctx_stroke_rect(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
static JSValue js_ctx_set_line_width(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
static JSValue js_ctx_set_antialias(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
static JSValue js_ctx_draw_line(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
static JSValue js_ctx_fill_circle(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
static JSValue js_ctx_draw_circle(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
static JSValue js_ctx_fill_polygon(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
static JSValue js_ctx_set_font(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
static JSValue js_ctx_measure_text(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
static JSValue js_ctx_fill_text(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
static JSValue js_ctx_fill_text_rotated(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
static JSValue js_ctx_clip(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
static JSValue js_ctx_unclip(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);

Runner *runner(JSContext *ctx) {
    return (Runner *)JS_GetContextOpaque(ctx);
}

JSValue js_print(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    for (int i = 0; i < argc; i++) {
        const char *s = JS_ToCString(ctx, argv[i]);
        if (s) {
            fputs(s, stdout);
            JS_FreeCString(ctx, s);
        }
        if (i + 1 < argc) {
            fputc(' ', stdout);
        }
    }
    fputc('\n', stdout);
    return JS_UNDEFINED;
}

static JSValue js_ctx_clear(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    uint32_t color = 0xffffffffu;
    if (argc > 0) {
        const char *s = JS_ToCString(ctx, argv[0]);
        color = color_parse(s);
        JS_FreeCString(ctx, s);
    }
    fill_rect(r, 0, 0, r->width, r->height, paper_color(r->paper, color));
    render_profile_finish(r, RENDER_OP_CLEAR, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_ctx_set_color(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    if (argc > 0) {
        const char *s = JS_ToCString(ctx, argv[0]);
        r->color = paper_color(r->paper, color_parse(s));
        JS_FreeCString(ctx, s);
    }
    render_profile_finish(r, RENDER_OP_SET_COLOR, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_ctx_set_alpha(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    if (argc > 0) {
        double alpha = 1.0;
        JS_ToFloat64(ctx, &alpha, argv[0]);
        r->alpha = clamp_double(alpha, 0.0, 1.0);
    }
    render_profile_finish(r, RENDER_OP_SET_ALPHA, profile_started);
    return JS_UNDEFINED;
}

JSValue js_new_uint8array(JSContext *ctx, const void *data, size_t len) {
    JSValue buf = JS_NewArrayBufferCopy(ctx, (const uint8_t *)(data ? data : ""), len);
    if (JS_IsException(buf)) {
        JS_FreeValue(ctx, JS_GetException(ctx));
        return JS_NULL;
    }
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue ctor = JS_GetPropertyStr(ctx, global, "Uint8Array");
    JS_FreeValue(ctx, global);
    JSValue arr = JS_CallConstructor(ctx, ctor, 1, (JSValueConst *)&buf);
    JS_FreeValue(ctx, ctor);
    JS_FreeValue(ctx, buf);
    if (JS_IsException(arr)) {
        JS_FreeValue(ctx, JS_GetException(ctx));
        return JS_NULL;
    }
    return arr;
}

int js_http_opts_binary(JSContext *ctx, int argc, JSValueConst *argv) {
    if (argc < 2 || !JS_IsObject(argv[1]) || JS_IsFunction(ctx, argv[1])) return 0;
    JSValue v = JS_GetPropertyStr(ctx, argv[1], "binary");
    int on = JS_IsBool(v) && JS_ToBool(ctx, v);
    JS_FreeValue(ctx, v);
    return on;
}

int js_int_arg(JSContext *ctx, JSValueConst *argv, int idx, int def) {
    int32_t v = def;
    JS_ToInt32(ctx, &v, argv[idx]);
    return (int)v;
}

static double num_arg(JSContext *ctx, JSValueConst *argv, int idx) {
    double v = 0.0;
    JS_ToFloat64(ctx, &v, argv[idx]);
    return v;
}

/* Arguments in widget-local coords -> absolute pixels through the ctx
 * transform. Under identity or a whole-pixel translation the args truncate
 * like an untransformed frame. */
static void rect_arg(JSContext *ctx, Runner *r, JSValueConst *argv, int *x, int *y, int *w, int *h) {
    ctx_tf_rect(r, num_arg(ctx, argv, 0), num_arg(ctx, argv, 1),
                num_arg(ctx, argv, 2), num_arg(ctx, argv, 3), x, y, w, h);
}

static int point_x(JSContext *ctx, Runner *r, JSValueConst *argv, int idx) {
    double v = num_arg(ctx, argv, idx);
    if (ctx_tf_identity(r)) return r->draw_offset_x + (int)r->tf.tx + ctx_trunc(v);
    return (int)floor(ctx_tf_x(r, v) + 0.5);
}

static int point_y(JSContext *ctx, Runner *r, JSValueConst *argv, int idx) {
    double v = num_arg(ctx, argv, idx);
    if (ctx_tf_identity(r)) return r->draw_offset_y + (int)r->tf.ty + ctx_trunc(v);
    return (int)floor(ctx_tf_y(r, v) + 0.5);
}

static int len_arg(JSContext *ctx, Runner *r, JSValueConst *argv, int idx) {
    double v = num_arg(ctx, argv, idx);
    if (ctx_tf_identity(r)) return ctx_trunc(v);
    return (int)floor(ctx_tf_len(r, v) + 0.5);
}

static JSValue js_ctx_fill_rect(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 4) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    int x, y, w, h;
    rect_arg(ctx, r, argv, &x, &y, &w, &h);
    fill_rect(r, x, y, w, h, r->color);
    render_profile_finish(r, RENDER_OP_FILL_RECT, profile_started);
    return JS_UNDEFINED;
}

/* ctx.clearRect: transparent pixels, whatever the alpha and color. On a host
 * whose window is not opaque they show what lies under it (Android's camera
 * preview, status().behind); elsewhere they read as black. */
static JSValue js_ctx_clear_rect(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 4) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    int x, y, w, h;
    rect_arg(ctx, r, argv, &x, &y, &w, &h);
    double alpha = r->alpha;
    r->alpha = 1.0;
    fill_rect(r, x, y, w, h, 0);
    r->alpha = alpha;
    return JS_UNDEFINED;
}

static JSValue js_ctx_fill_round_rect(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 5) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    int x, y, w, h;
    rect_arg(ctx, r, argv, &x, &y, &w, &h);
    fill_round_rect(r, x, y, w, h, len_arg(ctx, r, argv, 4), r->color);
    render_profile_finish(r, RENDER_OP_FILL_ROUND_RECT, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_ctx_stroke_rect(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 4) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    int x, y, w, h;
    rect_arg(ctx, r, argv, &x, &y, &w, &h);
    stroke_rect(r, x, y, w, h, r->color);
    render_profile_finish(r, RENDER_OP_STROKE_RECT, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_ctx_set_line_width(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    if (argc > 0) {
        r->line_width = js_int_arg(ctx, argv, 0, 1);
        if (r->line_width < 1) {
            r->line_width = 1;
        }
    }
    render_profile_finish(r, RENDER_OP_SET_LINE_WIDTH, profile_started);
    return JS_UNDEFINED;
}

/* ctx.setPaper(on): draw this widget's grays as paper/ink (the LCD default,
 * env.screen.paper) or as given (a Windows desktop, a game's own palette). */
static JSValue js_ctx_set_paper(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    Runner *r = runner(ctx);
    if (argc > 0) r->paper = JS_ToBool(ctx, argv[0]) && r->paper_default;
    return JS_UNDEFINED;
}

/* ctx.setAntialias(on): AA edges for this widget's polygons, lines and
 * circles until the frame ends (BERRRY_ANTIALIAS sets the default). */
static JSValue js_ctx_set_antialias(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc > 0) runner(ctx)->antialias = JS_ToBool(ctx, argv[0]);
    return JS_UNDEFINED;
}

static JSValue js_ctx_draw_line(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 4) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    double c[4] = {0, 0, 0, 0};
    for (int i = 0; i < 4; i++) JS_ToFloat64(ctx, &c[i], argv[i]);
    if (r->style.line_cap != CTX_CAP_BUTT || r->style.dash_n > 0) {
        /* Caps and dashes are the stroker's (canvas_ext.c). */
        double p[4] = { ctx_tf_x(r, c[0]), ctx_tf_y(r, c[1]), ctx_tf_x(r, c[2]), ctx_tf_y(r, c[3]) };
        stroke_polyline_abs(r, p, 2, 0, r->color);
    } else {
        draw_line_f(r, ctx_tf_x(r, c[0]), ctx_tf_y(r, c[1]),
                    ctx_tf_x(r, c[2]), ctx_tf_y(r, c[3]), r->color);
    }
    render_profile_finish(r, RENDER_OP_DRAW_LINE, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_ctx_fill_circle(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 3) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    fill_circle(r, point_x(ctx, r, argv, 0), point_y(ctx, r, argv, 1),
                len_arg(ctx, r, argv, 2), r->color);
    render_profile_finish(r, RENDER_OP_FILL_CIRCLE, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_ctx_draw_circle(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 3) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    draw_circle(r, point_x(ctx, r, argv, 0), point_y(ctx, r, argv, 1),
                len_arg(ctx, r, argv, 2), r->color);
    render_profile_finish(r, RENDER_OP_DRAW_CIRCLE, profile_started);
    return JS_UNDEFINED;
}

/* fillPolygon(points, scale, dx, dy) with a typed array: x * scale + dx,
 * y * scale + dy, read straight from the buffer. 2-byte elements are read as
 * Int16Array, 4 as Float32Array, 8 as Float64Array. The map fills thousands
 * of Int16 tile rings per paint; this skips a JS array and a property read
 * per vertex. A polygon whose bounds miss the surface (or clip) draws
 * nothing. */
static JSValue fill_polygon_typed(JSContext *ctx, int argc, JSValueConst *argv) {
    size_t offset = 0, len = 0, bpe = 0, size = 0;
    JSValue buf = JS_GetTypedArrayBuffer(ctx, argv[0], &offset, &len, &bpe);
    if (JS_IsException(buf)) {
        JS_FreeValue(ctx, JS_GetException(ctx));
        return JS_UNDEFINED;
    }
    uint8_t *base = JS_GetArrayBuffer(ctx, &size, buf);
    JS_FreeValue(ctx, buf);
    if (!base || offset > size || len > size - offset ||
        (bpe != 2 && bpe != 4 && bpe != 8)) {
        return JS_UNDEFINED;
    }
    int n = (int)(len / bpe / 2);
    if (n < 3) {
        return JS_UNDEFINED;
    }
    double scale = 1.0, dx = 0.0, dy = 0.0;
    if (argc > 1) JS_ToFloat64(ctx, &scale, argv[1]);
    if (argc > 2) JS_ToFloat64(ctx, &dx, argv[2]);
    if (argc > 3) JS_ToFloat64(ctx, &dy, argv[3]);
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    /* Fold the ctx transform in: x * sx' + dx' in one multiply-add. */
    double sx = scale * r->tf.sx, sy = scale * r->tf.sy;
    dx = ctx_tf_x(r, dx);
    dy = ctx_tf_y(r, dy);
    double *pts = (double *)malloc((size_t)n * 2 * sizeof(double));
    if (!pts) {
        render_profile_finish(r, RENDER_OP_FILL_POLYGON, profile_started);
        return JS_EXCEPTION;
    }
    const uint8_t *p = base + offset;
    double min_x = 1e300, min_y = 1e300, max_x = -1e300, max_y = -1e300;
    for (int i = 0; i < n * 2; i++) {
        double v;
        if (bpe == 2) { int16_t s; memcpy(&s, p + (size_t)i * 2, 2); v = s; }
        else if (bpe == 4) { float f; memcpy(&f, p + (size_t)i * 4, 4); v = f; }
        else { memcpy(&v, p + (size_t)i * 8, 8); }
        v = (i & 1) ? v * sy + dy : v * sx + dx;
        pts[i] = v;
        if (i & 1) { if (v < min_y) min_y = v; if (v > max_y) max_y = v; }
        else { if (v < min_x) min_x = v; if (v > max_x) max_x = v; }
    }
    double x0 = 0, y0 = 0, x1 = r->width, y1 = r->height;
    if (r->clip_enabled) {
        x0 = r->clip_x; y0 = r->clip_y;
        x1 = r->clip_x + r->clip_w; y1 = r->clip_y + r->clip_h;
    }
    if (max_x >= x0 && min_x <= x1 && max_y >= y0 && min_y <= y1) {
        fill_polygon_f(r, pts, n, r->color);
    }
    free(pts);
    render_profile_finish(r, RENDER_OP_FILL_POLYGON, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_ctx_fill_polygon(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) {
        return JS_UNDEFINED;
    }
    if (!JS_IsArray(ctx, argv[0])) {
        return JS_IsObject(argv[0]) ? fill_polygon_typed(ctx, argc, argv) : JS_UNDEFINED;
    }
    uint32_t len = 0;
    JSValue len_val = JS_GetPropertyStr(ctx, argv[0], "length");
    int32_t signed_len = 0;
    JS_ToInt32(ctx, &signed_len, len_val);
    JS_FreeValue(ctx, len_val);
    if (signed_len > 0) {
        len = (uint32_t)signed_len;
    }
    if (len < 6) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    int n = (int)(len / 2);
    /* Doubles, so both fills see sub-pixel vertices (see fill_polygon_f). */
    double *pts = (double *)malloc((size_t)n * 2 * sizeof(double));
    if (!pts) {
        render_profile_finish(r, RENDER_OP_FILL_POLYGON, profile_started);
        return JS_EXCEPTION;
    }
    for (uint32_t i = 0; i < (uint32_t)n * 2; i++) {
        JSValue v = JS_GetPropertyUint32(ctx, argv[0], i);
        double d = 0.0;
        JS_ToFloat64(ctx, &d, v);
        pts[i] = (i % 2 == 0) ? ctx_tf_x(r, d) : ctx_tf_y(r, d);
        JS_FreeValue(ctx, v);
    }
    fill_polygon_f(r, pts, n, r->color);
    free(pts);
    render_profile_finish(r, RENDER_OP_FILL_POLYGON, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_ctx_set_font(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    if (argc > 0) {
        r->font_size = js_int_arg(ctx, argv, 0, 18);
        if (r->font_size < 7) {
            r->font_size = 7;
        }
    }
    r->active_font = r->font.loaded ? &r->font : NULL;
    if (argc > 1 && JS_IsString(argv[1])) {
        const char *name = JS_ToCString(ctx, argv[1]);
        if (name) {
            if ((strcmp(name, "mono") == 0 || strcmp(name, "monospace") == 0) &&
                r->mono_font.loaded) {
                r->active_font = &r->mono_font;
            } else if (strcmp(name, "bold") == 0 && r->bold_font.loaded) {
                /* No bold face loaded: stay on the regular one, silently. */
                r->active_font = &r->bold_font;
            }
            JS_FreeCString(ctx, name);
        }
    }
    render_profile_finish(r, RENDER_OP_SET_FONT, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_ctx_measure_text(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    const char *s = "";
    if (argc > 0) {
        s = JS_ToCString(ctx, argv[0]);
    }
    JSValue obj = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, obj, "width", JS_NewInt32(ctx, text_width(r, s ? s : "")));
    JS_SetPropertyStr(ctx, obj, "height", JS_NewInt32(ctx, text_height(r)));
    JS_SetPropertyStr(ctx, obj, "ascent", JS_NewInt32(ctx, text_ascent(r)));
    JS_SetPropertyStr(ctx, obj, "descent", JS_NewInt32(ctx, text_height(r) - text_ascent(r)));
    if (argc > 0 && s) {
        JS_FreeCString(ctx, s);
    }
    render_profile_finish(r, RENDER_OP_MEASURE_TEXT, profile_started);
    return obj;
}

/* s cut down with a trailing ellipsis to fit max_w pixels: a malloc'd copy,
 * or NULL when s already fits (or max_w is not positive). The longest
 * prefix (cut on a codepoint, trailing spaces dropped) whose text + "..."
 * fits, found by bisection: every probe is a fresh string for the shaper, and
 * walking back one codepoint at a time shaped (and cached) one per character. */
static int fit_probe(Runner *r, const char *s, size_t k, char *buf, double max_w) {
    while (k > 0 && s[k - 1] == ' ') k--;
    memcpy(buf, s, k);
    memcpy(buf + k, "\xE2\x80\xA6", 4);
    return text_width(r, buf) <= max_w;
}

static char *fit_text(Runner *r, const char *s, double max_w) {
    if (!(max_w > 0) || text_width(r, s) <= max_w) {
        return NULL;
    }
    size_t n = strlen(s);
    char *buf = (char *)malloc(n + 4);
    size_t *cuts = (size_t *)malloc((n + 1) * sizeof(size_t));
    if (!buf || !cuts) {
        free(buf);
        free(cuts);
        return NULL;
    }
    /* Codepoint starts below n: the candidate cut points, shortest first. */
    long m = 0;
    for (size_t i = 0; i < n; i++) {
        if (((unsigned char)s[i] & 0xC0) != 0x80) cuts[m++] = i;
    }
    long lo = -1, hi = m;
    while (hi - lo > 1) {
        long mid = lo + (hi - lo) / 2;
        if (fit_probe(r, s, cuts[mid], buf, max_w)) lo = mid;
        else hi = mid;
    }
    if (lo < 0) {
        buf[0] = '\0';
    } else {
        fit_probe(r, s, cuts[lo], buf, max_w);
    }
    free(cuts);
    return buf;
}

/* Where the text cell's top-left sits relative to the anchor, from
 * setTextAlign / setTextBaseline (default left / top: the anchor is the
 * cell's top-left, as fillText always drew). */
static void text_offsets(Runner *r, const char *s, double *ox, double *oy) {
    int align = r->style.text_align, base = r->style.text_baseline;
    double w = align == CTX_ALIGN_LEFT ? 0 : text_width(r, s);
    *ox = align == CTX_ALIGN_CENTER ? -floor(w / 2) : align == CTX_ALIGN_RIGHT ? -w : 0;
    double h = base == CTX_BASE_TOP ? 0 : text_height(r);
    *oy = base == CTX_BASE_MIDDLE ? -floor(h / 2) : base == CTX_BASE_BOTTOM ? -h :
          base == CTX_BASE_ALPHABETIC ? -text_ascent(r) : 0;
}

/* fillText(text, x, y[, maxWidth]). */
static JSValue js_ctx_fill_text(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 3) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    const char *s = JS_ToCString(ctx, argv[0]);
    if (s) {
        double max_w = argc > 3 ? num_arg(ctx, argv, 3) * fabs(r->tf.sx) : 0;   /* local units */
        char *cut = fit_text(r, s, max_w);
        const char *t = cut ? cut : s;
        double ox, oy;
        text_offsets(r, t, &ox, &oy);
        draw_text(r, point_x(ctx, r, argv, 1) + (int)ox, point_y(ctx, r, argv, 2) + (int)oy, t, r->color);
        free(cut);
        JS_FreeCString(ctx, s);
    }
    render_profile_finish(r, RENDER_OP_FILL_TEXT, profile_started);
    return JS_UNDEFINED;
}

/* fillTextRotated(text, x, y, angle[, maxWidth]): angle in radians,
 * clockwise on screen, about the anchor (x, y), which align and baseline
 * place as for fillText. */
static JSValue js_ctx_fill_text_rotated(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 4) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    const char *s = JS_ToCString(ctx, argv[0]);
    double angle = num_arg(ctx, argv, 3);
    if (s && isfinite(angle)) {
        double max_w = argc > 4 ? num_arg(ctx, argv, 4) * fabs(r->tf.sx) : 0;
        char *cut = fit_text(r, s, max_w);
        const char *t = cut ? cut : s;
        double ox, oy;
        text_offsets(r, t, &ox, &oy);
        draw_text_rotated(r, ctx_tf_x(r, num_arg(ctx, argv, 1)), ctx_tf_y(r, num_arg(ctx, argv, 2)),
                          ox, oy, angle, t, r->color);
        free(cut);
    }
    if (s) {
        JS_FreeCString(ctx, s);
    }
    render_profile_finish(r, RENDER_OP_FILL_TEXT_ROTATED, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_ctx_clip(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 4) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    r->clip_enabled = 1;
    rect_arg(ctx, r, argv, &r->clip_x, &r->clip_y, &r->clip_w, &r->clip_h);
    render_profile_finish(r, RENDER_OP_CLIP, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_ctx_unclip(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    (void)argc;
    (void)argv;
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    r->clip_enabled = 0;
    render_profile_finish(r, RENDER_OP_UNCLIP, profile_started);
    return JS_UNDEFINED;
}

/* Canvas-2D-style transform state: save/restore push and pop the transform,
 * clip, color, alpha, line width, font and antialias. translate/scale compose
 * with the current transform; setTransform(a, b, c, d, e, f) replaces it and
 * only takes b = c = 0 (no rotation or skew: rects, circles and the clip stay
 * axis-aligned). Scale applies to geometry (coords, sizes, radii), not to
 * line width or font size. Each widget render starts at identity with an
 * empty stack, and a child (env.render) gets its own. */
static JSValue js_ctx_save(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    Runner *r = runner(ctx);
    if (r->ctx_save_depth >= CTX_SAVE_MAX) {
        return JS_ThrowRangeError(ctx, "ctx.save: more than %d unrestored saves", CTX_SAVE_MAX);
    }
    CtxSave *sv = &r->ctx_saves[r->ctx_save_depth++];
    sv->tf = r->tf;
    sv->style = r->style;
    sv->color = r->color;
    sv->alpha = r->alpha;
    sv->line_width = r->line_width;
    sv->font_size = r->font_size;
    sv->antialias = r->antialias;
    sv->active_font = r->active_font;
    sv->clip_enabled = r->clip_enabled;
    sv->clip_x = r->clip_x; sv->clip_y = r->clip_y;
    sv->clip_w = r->clip_w; sv->clip_h = r->clip_h;
    return JS_UNDEFINED;
}

/* Pops one save; a restore with nothing saved is a no-op, as in canvas. */
static JSValue js_ctx_restore(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    Runner *r = runner(ctx);
    if (r->ctx_save_depth <= r->ctx_save_base) {
        return JS_UNDEFINED;
    }
    CtxSave *sv = &r->ctx_saves[--r->ctx_save_depth];
    r->tf = sv->tf;
    r->style = sv->style;
    r->color = sv->color;
    r->alpha = sv->alpha;
    r->line_width = sv->line_width;
    r->font_size = sv->font_size;
    r->antialias = sv->antialias;
    r->active_font = sv->active_font;
    r->clip_enabled = sv->clip_enabled;
    r->clip_x = sv->clip_x; r->clip_y = sv->clip_y;
    r->clip_w = sv->clip_w; r->clip_h = sv->clip_h;
    return JS_UNDEFINED;
}

static JSValue js_ctx_translate(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 2) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    double x = num_arg(ctx, argv, 0), y = num_arg(ctx, argv, 1);
    if (!isfinite(x) || !isfinite(y)) {
        return JS_UNDEFINED;
    }
    r->tf.tx += x * r->tf.sx;
    r->tf.ty += y * r->tf.sy;
    return JS_UNDEFINED;
}

/* scale(s) or scale(sx, sy). */
static JSValue js_ctx_scale(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    double sx = num_arg(ctx, argv, 0), sy = argc > 1 ? num_arg(ctx, argv, 1) : sx;
    if (!isfinite(sx) || !isfinite(sy)) {
        return JS_UNDEFINED;
    }
    r->tf.sx *= sx;
    r->tf.sy *= sy;
    return JS_UNDEFINED;
}

static JSValue js_ctx_set_transform(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 6) {
        return JS_UNDEFINED;
    }
    double m[6];
    for (int i = 0; i < 6; i++) {
        m[i] = num_arg(ctx, argv, i);
        if (!isfinite(m[i])) return JS_UNDEFINED;
    }
    if (m[1] != 0.0 || m[2] != 0.0) {
        return JS_ThrowRangeError(ctx, "ctx.setTransform: rotation and skew are not supported (b and c must be 0)");
    }
    Runner *r = runner(ctx);
    r->tf.sx = m[0]; r->tf.sy = m[3];
    r->tf.tx = m[4]; r->tf.ty = m[5];
    return JS_UNDEFINED;
}

static JSValue js_ctx_reset_transform(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    ctx_tf_reset(runner(ctx));
    return JS_UNDEFINED;
}

/* {a, b, c, d, e, f} as in DOMMatrix; b and c are always 0. */
static JSValue js_ctx_get_transform(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    Runner *r = runner(ctx);
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "a", JS_NewFloat64(ctx, r->tf.sx));
    JS_SetPropertyStr(ctx, o, "b", JS_NewFloat64(ctx, 0));
    JS_SetPropertyStr(ctx, o, "c", JS_NewFloat64(ctx, 0));
    JS_SetPropertyStr(ctx, o, "d", JS_NewFloat64(ctx, r->tf.sy));
    JS_SetPropertyStr(ctx, o, "e", JS_NewFloat64(ctx, r->tf.tx));
    JS_SetPropertyStr(ctx, o, "f", JS_NewFloat64(ctx, r->tf.ty));
    return o;
}

JSValue make_ctx(JSContext *ctx) {
    JSValue obj = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, obj, "clear", JS_NewCFunction(ctx, js_ctx_clear, "clear", 1));
    JS_SetPropertyStr(ctx, obj, "setColor", JS_NewCFunction(ctx, js_ctx_set_color, "setColor", 1));
    JS_SetPropertyStr(ctx, obj, "setAlpha", JS_NewCFunction(ctx, js_ctx_set_alpha, "setAlpha", 1));
    JS_SetPropertyStr(ctx, obj, "fillRect", JS_NewCFunction(ctx, js_ctx_fill_rect, "fillRect", 4));
    JS_SetPropertyStr(ctx, obj, "clearRect", JS_NewCFunction(ctx, js_ctx_clear_rect, "clearRect", 4));
    JS_SetPropertyStr(ctx, obj, "fillRoundRect", JS_NewCFunction(ctx, js_ctx_fill_round_rect, "fillRoundRect", 5));
    JS_SetPropertyStr(ctx, obj, "strokeRect", JS_NewCFunction(ctx, js_ctx_stroke_rect, "strokeRect", 4));
    JS_SetPropertyStr(ctx, obj, "setLineWidth", JS_NewCFunction(ctx, js_ctx_set_line_width, "setLineWidth", 1));
    JS_SetPropertyStr(ctx, obj, "setAntialias", JS_NewCFunction(ctx, js_ctx_set_antialias, "setAntialias", 1));
    JS_SetPropertyStr(ctx, obj, "setPaper", JS_NewCFunction(ctx, js_ctx_set_paper, "setPaper", 1));
    JS_SetPropertyStr(ctx, obj, "drawLine", JS_NewCFunction(ctx, js_ctx_draw_line, "drawLine", 4));
    JS_SetPropertyStr(ctx, obj, "fillCircle", JS_NewCFunction(ctx, js_ctx_fill_circle, "fillCircle", 3));
    JS_SetPropertyStr(ctx, obj, "drawCircle", JS_NewCFunction(ctx, js_ctx_draw_circle, "drawCircle", 3));
    JS_SetPropertyStr(ctx, obj, "fillPolygon", JS_NewCFunction(ctx, js_ctx_fill_polygon, "fillPolygon", 4));
    JS_SetPropertyStr(ctx, obj, "setFont", JS_NewCFunction(ctx, js_ctx_set_font, "setFont", 1));
    JS_SetPropertyStr(ctx, obj, "measureText", JS_NewCFunction(ctx, js_ctx_measure_text, "measureText", 1));
    JS_SetPropertyStr(ctx, obj, "fillText", JS_NewCFunction(ctx, js_ctx_fill_text, "fillText", 3));
    JS_SetPropertyStr(ctx, obj, "fillTextRotated", JS_NewCFunction(ctx, js_ctx_fill_text_rotated, "fillTextRotated", 4));
    JS_SetPropertyStr(ctx, obj, "blitLuma", JS_NewCFunction(ctx, js_ctx_blit_luma, "blitLuma", 8));
    JS_SetPropertyStr(ctx, obj, "clip", JS_NewCFunction(ctx, js_ctx_clip, "clip", 4));
    JS_SetPropertyStr(ctx, obj, "unclip", JS_NewCFunction(ctx, js_ctx_unclip, "unclip", 0));
    JS_SetPropertyStr(ctx, obj, "save", JS_NewCFunction(ctx, js_ctx_save, "save", 0));
    JS_SetPropertyStr(ctx, obj, "restore", JS_NewCFunction(ctx, js_ctx_restore, "restore", 0));
    JS_SetPropertyStr(ctx, obj, "translate", JS_NewCFunction(ctx, js_ctx_translate, "translate", 2));
    JS_SetPropertyStr(ctx, obj, "scale", JS_NewCFunction(ctx, js_ctx_scale, "scale", 2));
    JS_SetPropertyStr(ctx, obj, "setTransform", JS_NewCFunction(ctx, js_ctx_set_transform, "setTransform", 6));
    JS_SetPropertyStr(ctx, obj, "resetTransform", JS_NewCFunction(ctx, js_ctx_reset_transform, "resetTransform", 0));
    JS_SetPropertyStr(ctx, obj, "getTransform", JS_NewCFunction(ctx, js_ctx_get_transform, "getTransform", 0));
    make_ctx_ext(ctx, obj);
    return obj;
}
