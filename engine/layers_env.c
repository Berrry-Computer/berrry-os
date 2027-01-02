/* engine/layers_env.c -- env.layers for the QuickJS engine: the retained-layer
 * engine Android runs (engine/layers/, the same C files), bound to QuickJS,
 * drawn with the engine's own raster and fonts, and driven by its frame loop.
 *
 *   surface   layer_surface.h over raster.c: card textures (round rects,
 *             chevrons, labels) and env.layers.paint() textures, by
 *             retargeting the Runner's raster at the texture for the call
 *   bindings  the env.layers API Android first shipped,
 *             same names, arguments, defaults and coordinate rules
 *   frames    render_frame() brackets every JS frame (layers_frame_begin/
 *             end); hosts call berrry_layers_wait_ms/berrry_layers_frame for
 *             frames C composes without JS (an animation tick, an INK settle)
 *   present   software compositor into base (Kindle), or the host's own
 *             compositor through BerrryHost.layers_present (iOS Core
 *             Animation), with the software path as the per-frame fallback
 *
 * Mechanism only: what to declare, when to animate and what a hit means are
 * the widgets' (lib/_stdlib.js). See docs/architecture.md, step 5. */
#include "engine.h"
#include <pthread.h>

/* The layer engine rasterizes labels through an opaque FontRenderer. */
struct FontRenderer {
    Runner *r;
    float size;
};

/* One engine per process, like the Runner it draws for. */
static Runner *g_layers_runner;
/* Inside render_frame(): an engine created mid-frame joins this generation. */
static int g_layers_in_frame;
/* Perf instrumentation: a host that sets berrry_layers_perf_clock gets the
 * software compositor's time summed into berrry_layers_perf_us. */
long long (*berrry_layers_perf_clock)(void);
long long berrry_layers_perf_us;
#define PERF_T0() long long perf_t0_ = berrry_layers_perf_clock ? berrry_layers_perf_clock() : 0
#define PERF_T1() do { if (berrry_layers_perf_clock) berrry_layers_perf_us += berrry_layers_perf_clock() - perf_t0_; } while (0)

/* Threaded hosts (iOS: JS on its own thread, the layer clock and Core
 * Animation on main; docs/threading.md). One recursive lock guards the engine
 * pointer and the model between the JS thread and berrry_layers_host_frame(),
 * held per env.layers call and per frame step, never across a JS render; the
 * display thread only try-locks it, so main never waits on the JS thread. The JS thread never calls
 * the host presenter: it marks the scene and main presents it. Every other
 * host is single-threaded here and the lock is a no-op. */
static int g_layers_threaded, g_layers_locked;
static pthread_mutex_t g_layers_mutex;
static pthread_once_t g_layers_mutex_once = PTHREAD_ONCE_INIT;
/* Under g_layers_mutex: the JS thread asks main to present the scene, or to
 * take the host's layers down; main asks the JS thread for a software frame
 * (a scene the presenter cannot express). */
static int g_scene_pending, g_takedown_pending, g_software_pending;

static void layers_mutex_init(void) {
    pthread_mutexattr_t attr;
    pthread_mutexattr_init(&attr);
    pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_RECURSIVE);
    pthread_mutex_init(&g_layers_mutex, &attr);
    pthread_mutexattr_destroy(&attr);
}

/* Holds by this thread, locking or not: the main/glue side waits on this
 * lock (pause, window teardown, present), so JS must never run under it
 * (berrry_check_off_main reports it). */
static __thread int g_layers_held;

static void layers_lock(void) {
    if (g_layers_locked) pthread_mutex_lock(&g_layers_mutex);
    g_layers_held++;
}

static void layers_unlock(void) {
    g_layers_held--;
    if (g_layers_locked) pthread_mutex_unlock(&g_layers_mutex);
}

int berrry_layers_held(void) { return g_layers_held > 0; }

/* The engine's own lock (e->mutex), which Android's GL thread takes for each
 * frame: every env.layers call holds it for that call only, never across a
 * JS render or a JS callback, so the frame clock waits at most one call. The
 * depth keeps it taken once per thread: request_gpu_swipe_capture waits on a
 * condition with it, which must release it fully. */
static __thread int g_app_depth;

static void app_enter(LayerEngine *e) {
    if (e && g_app_depth++ == 0) layer_engine_app_lock(e);
}

static void app_leave(LayerEngine *e) {
    if (e && --g_app_depth == 0) layer_engine_app_unlock(e);
}

void berrry_layers_set_locking(int on) {
    pthread_once(&g_layers_mutex_once, layers_mutex_init);
    g_layers_locked = on != 0;
}

void berrry_layers_set_threaded(int on) {
    berrry_layers_set_locking(on);
    g_layers_threaded = on != 0;
}

void berrry_layers_lock(void) { layers_lock(); }
void berrry_layers_unlock(void) { layers_unlock(); }

/* Every hand-off to BerrryHost.layers_present goes through here. */
static int host_present(Runner *r, const LayerSceneItem *items, int n) {
    if (!g_layers_threaded) return berrry_engine_host()->layers_present(r, items, n);
    if (items) {
        g_scene_pending = 1;
    } else {
        g_scene_pending = 0;
        g_takedown_pending = 1;
    }
    return 1;
}

static void layers_sync_fb(Runner *r) {
    r->layer_fb.pixels = r->base;
    r->layer_fb.w = r->width;
    r->layer_fb.h = r->height;
}

static LayerEngine *layers_get(Runner *r) {
    if (!r) return NULL;
    if (r->layers) {
        layers_sync_fb(r);
        return r->layers;
    }
    if (!r->base || r->width <= 0 || r->height <= 0) return NULL;
    if (!r->layer_font) {
        r->layer_font = (struct FontRenderer *)calloc(1, sizeof(*r->layer_font));
        if (!r->layer_font) return NULL;
        r->layer_font->r = r;
        r->layer_font->size = 18.0f;
    }
    g_layers_runner = r;
    layers_sync_fb(r);
    r->layers = layer_engine_create(&r->layer_fb, r->layer_font);
    if (!r->layers) return NULL;
    /* The host knows its panel; the env vars mirror Android's debug.vibe.*
     * properties for A/B runs. */
    layer_engine_set_cadence(r->layers, berrry_layers_cadence(r));
    /* Until the first frame publishes THEME.bg (render_frame_contents), the
     * GL clear is the panel's blank page: paper on an LCD, white on e-ink.
     * The engine's own default is white, which flashed on every cold start. */
    layer_engine_set_background(r->layers, paper_color(runner_paper(r), 0xffffffffu));
    const char *ev = getenv("BERRRY_LAYER_DAMAGE");
    if (ev && !strcmp(ev, "0")) layer_engine_set_damage_tracking(r->layers, 0);
    ev = getenv("BERRRY_LAYER_FAST");
    if (ev && !strcmp(ev, "0")) layer_engine_set_cpu_fast_path(r->layers, 0);
    ev = getenv("BERRRY_LAYER_VERIFY");
    if (ev && !strcmp(ev, "1")) layer_engine_set_cpu_verify(r->layers, 1);
    r->layers_ink_ms = 100;
    ev = getenv("BERRRY_INK_FRAME_MS");
    if (ev && *ev) r->layers_ink_ms = atoi(ev) < 0 ? 0 : atoi(ev);
    layer_engine_set_ink_frame_ms(r->layers, r->layers_ink_ms);
    if (g_layers_in_frame) layer_engine_begin_render(r->layers);
    return r->layers;
}

/* The cadence a layer engine on this runner runs at, without creating one:
 * the host's panel (BerrryHost.layer_cadence), overridden by
 * BERRRY_LAYER_CADENCE=ink|vsync. A host that leaves it AUTO falls back to
 * the old size guess (INK on 600x800). */
int berrry_layers_cadence(Runner *r) {
    int cadence = berrry_engine_host()->layer_cadence;
    const char *ev = getenv("BERRRY_LAYER_CADENCE");
    if (ev && !strcmp(ev, "ink")) cadence = LAYER_CADENCE_INK;
    else if (ev && !strcmp(ev, "vsync")) cadence = LAYER_CADENCE_VSYNC;
    if (cadence != LAYER_CADENCE_INK && cadence != LAYER_CADENCE_VSYNC)
        cadence = r && r->width == 600 && r->height == 800 ? LAYER_CADENCE_INK : LAYER_CADENCE_VSYNC;
    return cadence;
}

/* Who declares: the widget whose render is on the C stack (the nav top is
 * ""), the same token its hit zones carry, so a layer's hit routes to it. */
/* Widget-local -> layer space. Top level that is the screen (the draw offset);
 * a retained child hung under its host's layer (env.render {parent}) declares
 * in that layer's space, whose origin is r->layer_origin on screen. */
#define LAYER_OX(r) ((r)->draw_offset_x - (r)->layer_origin_x)
#define LAYER_OY(r) ((r)->draw_offset_y - (r)->layer_origin_y)

static const char *layer_owner(Runner *r) {
    return r->widget_depth > 0 ? r->widget_stack[r->widget_depth - 1] : "";
}

/* ---- surface (layer_surface.h) ---------------------------------------- */

typedef struct {
    uint32_t *base;
    int width, height;
    int clip_enabled, clip_x, clip_y, clip_w, clip_h;
    double alpha;
    int straight;
} RasterTarget;

static void target_push(Runner *r, FrameBuffer *fb, RasterTarget *t) {
    t->base = r->base; t->width = r->width; t->height = r->height;
    t->clip_enabled = r->clip_enabled;
    t->clip_x = r->clip_x; t->clip_y = r->clip_y;
    t->clip_w = r->clip_w; t->clip_h = r->clip_h;
    t->alpha = r->alpha;
    r->base = fb->pixels; r->width = fb->w; r->height = fb->h;
    r->clip_enabled = fb->clip_active;
    r->clip_x = fb->clip_x; r->clip_y = fb->clip_y;
    r->clip_w = fb->clip_w; r->clip_h = fb->clip_h;
    r->alpha = 1.0;
    /* Textures are straight alpha; the screen is opaque. */
    t->straight = raster_straight_alpha(fb->pixels != r->layer_fb.pixels || !fb->pixels);
}

static void target_pop(Runner *r, const RasterTarget *t) {
    r->base = t->base; r->width = t->width; r->height = t->height;
    r->clip_enabled = t->clip_enabled;
    r->clip_x = t->clip_x; r->clip_y = t->clip_y;
    r->clip_w = t->clip_w; r->clip_h = t->clip_h;
    r->alpha = t->alpha;
    raster_straight_alpha(t->straight);
}

void fb_fill_round_rect(FrameBuffer *fb, int x, int y, int w, int h, int radius, uint32_t color) {
    Runner *r = g_layers_runner;
    if (!r || !fb || !fb->pixels) return;
    RasterTarget t;
    target_push(r, fb, &t);
    fill_round_rect(r, x, y, w, h, radius, color);
    target_pop(r, &t);
}

void fb_fill_polygon(FrameBuffer *fb, const int *pts, int npts, uint32_t color) {
    Runner *r = g_layers_runner;
    if (!r || !fb || !fb->pixels || npts < 3) return;
    int *copy = (int *)malloc((size_t)npts * 2 * sizeof(int));
    if (!copy) return;
    memcpy(copy, pts, (size_t)npts * 2 * sizeof(int));
    RasterTarget t;
    target_push(r, fb, &t);
    fill_polygon(r, copy, npts, color);
    target_pop(r, &t);
    free(copy);
}

void fb_fill_circle(FrameBuffer *fb, int cx, int cy, int radius, uint32_t color) {
    Runner *r = g_layers_runner;
    if (!r || !fb || !fb->pixels) return;
    RasterTarget t;
    target_push(r, fb, &t);
    fill_circle(r, cx, cy, radius, color);
    target_pop(r, &t);
}

void font_set_size(FontRenderer *fr, float size) {
    if (fr && size > 0) fr->size = size;
}

float font_get_size(FontRenderer *fr) {
    return fr ? fr->size : 0.0f;
}

TextMetrics font_measure_text(FontRenderer *fr, const char *text) {
    TextMetrics m = {0, 0};
    if (!fr || !fr->r || !text) return m;
    Runner *r = fr->r;
    int saved_size = r->font_size;
    TtfFont *saved_font = r->active_font;
    r->font_size = (int)(fr->size + 0.5f);
    r->active_font = r->font.loaded ? &r->font : NULL;
    m.w = text_width(r, text);
    m.h = text_height(r);
    r->font_size = saved_size;
    r->active_font = saved_font;
    return m;
}

void font_render_text(FontRenderer *fr, FrameBuffer *fb, const char *text,
                      int x, int y, uint32_t color, float alpha) {
    if (!fr || !fr->r || !fb || !fb->pixels || !text) return;
    Runner *r = fr->r;
    int saved_size = r->font_size;
    TtfFont *saved_font = r->active_font;
    RasterTarget t;
    target_push(r, fb, &t);
    r->font_size = (int)(fr->size + 0.5f);
    r->active_font = r->font.loaded ? &r->font : NULL;
    r->alpha = alpha;
    draw_text(r, x, y, text, color);
    target_pop(r, &t);
    r->font_size = saved_size;
    r->active_font = saved_font;
}

/* ---- argument helpers ----------------------------------------------------- */

static double obj_num(JSContext *ctx, JSValueConst o, const char *name,
                      double fallback, int *present) {
    JSValue v = JS_GetPropertyStr(ctx, o, name);
    int has = JS_IsNumber(v);
    double d = fallback;
    if (has && JS_ToFloat64(ctx, &d, v) != 0) d = fallback;
    JS_FreeValue(ctx, v);
    if (present) *present = has;
    return d;
}

static char *dup_cstring(JSContext *ctx, JSValueConst v) {
    if (JS_IsUndefined(v) || JS_IsNull(v)) return NULL;
    const char *s = JS_ToCString(ctx, v);
    if (!s) {
        JSValue ex = JS_GetException(ctx);
        JS_FreeValue(ctx, ex);
        return NULL;
    }
    char *out = strdup(s);
    JS_FreeCString(ctx, s);
    return out;
}

static char *obj_str(JSContext *ctx, JSValueConst o, const char *name) {
    JSValue v = JS_GetPropertyStr(ctx, o, name);
    char *s = dup_cstring(ctx, v);
    JS_FreeValue(ctx, v);
    return s;
}

/* Android's object_color: a number is a packed 0xAABBGGRR, a string is a CSS
 * color (reduced to gray on a gray host, like ctx.setColor). */
static uint32_t obj_color(JSContext *ctx, JSValueConst o, const char *name, const char *fallback) {
    JSValue v = JS_GetPropertyStr(ctx, o, name);
    uint32_t c;
    if (JS_IsNumber(v)) {
        double d = 0;
        JS_ToFloat64(ctx, &d, v);
        c = (uint32_t)(int64_t)d;
    } else if (JS_IsString(v)) {
        const char *s = JS_ToCString(ctx, v);
        c = paper_color(runner(ctx)->paper, color_parse(s ? s : fallback));
        /* '#RRGGBBAA' and 'transparent' carry alpha, which color_parse drops:
         * a card fill of '#00000000' is meant to be clear, not black. */
        unsigned int a;
        if (s && (!strcmp(s, "transparent") || !strcmp(s, "none"))) c = 0;
        else if (s && s[0] == '#' && strlen(s) == 9 && sscanf(s + 7, "%02x", &a) == 1)
            c = (c & 0x00FFFFFFu) | ((uint32_t)a << 24);
        if (s) JS_FreeCString(ctx, s);
    } else {
        c = paper_color(runner(ctx)->paper, color_parse(fallback));
    }
    JS_FreeValue(ctx, v);
    return c;
}

static double arg_num(JSContext *ctx, int argc, JSValueConst *argv, int i, double fallback) {
    if (i >= argc || !JS_IsNumber(argv[i])) return fallback;
    double d = fallback;
    if (JS_ToFloat64(ctx, &d, argv[i]) != 0) return fallback;
    return d;
}

static char *arg_str(JSContext *ctx, int argc, JSValueConst *argv, int i) {
    if (i >= argc) return NULL;
    return dup_cstring(ctx, argv[i]);
}

static JSValue shared_array(JSContext *ctx, void *bytes, size_t len, JSTypedArrayEnum type) {
    /* No free hook: the memory is the layer engine's, and every view dies with
     * the JS context before the engine is reset (reload_js_app). */
    JSValue ab = JS_NewArrayBuffer(ctx, (uint8_t *)bytes, len, NULL, NULL, 0);
    if (JS_IsException(ab)) return ab;
    /* All three args: the constructor reads offset and length unchecked. */
    JSValue targs[3] = { ab, JS_UNDEFINED, JS_UNDEFINED };
    JSValue ta = JS_NewTypedArray(ctx, 3, (JSValueConst *)targs, type);
    JS_FreeValue(ctx, ab);
    return ta;
}

static int typed_bytes(JSContext *ctx, JSValueConst v, uint8_t **bytes, size_t *len) {
    size_t offset = 0, byte_len = 0, bpe = 0, size = 0;
    JSValue buf = JS_GetTypedArrayBuffer(ctx, v, &offset, &byte_len, &bpe);
    if (JS_IsException(buf)) {
        JSValue ex = JS_GetException(ctx);
        JS_FreeValue(ctx, ex);
        return 0;
    }
    uint8_t *base = JS_GetArrayBuffer(ctx, &size, buf);
    JS_FreeValue(ctx, buf);
    if (!base || offset > size || byte_len > size - offset) return 0;
    *bytes = base + offset;
    *len = byte_len;
    return 1;
}

static void set_num(JSContext *ctx, JSValue o, const char *name, double v) {
    JS_SetPropertyStr(ctx, o, name, JS_NewFloat64(ctx, v));
}

static void set_int(JSContext *ctx, JSValue o, const char *name, int v) {
    JS_SetPropertyStr(ctx, o, name, JS_NewInt32(ctx, v));
}

static int clamp_dir(double d) {
    int v = (int)d;
    return v < -1 ? -1 : v > 1 ? 1 : v;
}

#define LAYERS_FN(name) static JSValue name(JSContext *ctx, JSValueConst this_val, \
                                            int argc, JSValueConst *argv)
#define LAYERS_ENGINE() Runner *r = runner(ctx); LayerEngine *e = layers_get(r); \
                        (void)this_val

/* ---- env.layer: cached page rasters ------------------------------------
 * env.layer(key, {x, y, w, h}, version, fn, opts) runs fn() to draw its rect
 * like any other drawing, and keeps the pixels and hit zones it produced.
 * The next call with the same version and geometry copies them back instead
 * of calling fn. opts.prefetch draws it off screen (the rect's pixels are put
 * back, its zones dropped) so a page swipe can show it without a JS render
 * (swipeReveal(dir, key)). fn that rendered a child widget is never replayed
 * on screen: the child repaints on a clock the parent can't see. No version
 * means always drawn; the pixels are still kept for a swipe. */

#define MAX_PAGE_LAYERS 6
#define PAGE_LAYER_BUDGET ((size_t)96 << 20)
#define PAGE_OWNER_LEN 256

typedef struct {
    char owner[PAGE_OWNER_LEN];
    char key[64];
    uint32_t version;
    int has_version;
    int x, y, w, h;
    uint32_t *pixels;
    HitZone *zones;
    int zone_count;
    int has_children;
    int zones_kept;          /* drawn on screen: zones holds its hit zones */
    unsigned long long used;
} PageLayer;

/* Per Runner, not per process: a second runner in the same process (the iOS
 * vibe-testbed command, on its own thread) must neither see nor flush the
 * live runner's pages. */
struct PageStore {
    PageLayer pages[MAX_PAGE_LAYERS];
    unsigned long long clock;
};

static struct PageStore *page_store(Runner *r) {
    if (r && !r->page_store) r->page_store = (struct PageStore *)calloc(1, sizeof(struct PageStore));
    return r ? r->page_store : NULL;
}

static void page_free(PageLayer *p) {
    free(p->pixels);
    free(p->zones);
    memset(p, 0, sizeof(*p));
}

static size_t page_bytes(const PageLayer *p) {
    return p->pixels ? (size_t)p->w * p->h * sizeof(uint32_t) : 0;
}

/* Who owns a page: the widget instance (spec + params hash) and, for a child,
 * its place in the composition chain. */
static void page_owner(JSContext *ctx, Runner *r, JSValueConst env, char *out, size_t n) {
    char *spec = JS_IsObject(env) ? js_object_string_prop(ctx, env, "spec") : NULL;
    char *inst = JS_IsObject(env) ? js_object_string_prop(ctx, env, "instanceId") : NULL;
    snprintf(out, n, "%s#%s#%s", spec ? spec : "", inst ? inst : "", layer_owner(r));
    free(spec);
    free(inst);
}

static PageLayer *page_find(Runner *r, const char *owner, const char *key) {
    struct PageStore *ps = r ? r->page_store : NULL;
    if (!ps) return NULL;
    for (int i = 0; i < MAX_PAGE_LAYERS; i++) {
        PageLayer *p = &ps->pages[i];
        if (p->pixels && !strcmp(p->owner, owner) && !strcmp(p->key, key)) return p;
    }
    return NULL;
}

/* A slot for (owner, key) holding w x h pixels, evicting the least recently
 * used pages past the slot count or the byte budget. */
static PageLayer *page_slot(Runner *r, const char *owner, const char *key, int w, int h) {
    struct PageStore *ps = page_store(r);
    if (!ps) return NULL;
    PageLayer *p = page_find(r, owner, key);
    size_t want = (size_t)w * h * sizeof(uint32_t);
    for (;;) {
        size_t total = 0;
        PageLayer *free_slot = NULL, *oldest = NULL;
        for (int i = 0; i < MAX_PAGE_LAYERS; i++) {
            PageLayer *q = &ps->pages[i];
            if (!q->pixels) { if (!free_slot) free_slot = q; continue; }
            if (q == p) continue;
            total += page_bytes(q);
            if (!oldest || q->used < oldest->used) oldest = q;
        }
        if ((p || free_slot) && total + want <= PAGE_LAYER_BUDGET) {
            if (!p) p = free_slot;
            break;
        }
        if (!oldest) return NULL;
        page_free(oldest);
    }
    if (!p->pixels || p->w != w || p->h != h) {
        free(p->pixels);
        p->pixels = (uint32_t *)malloc(want);
        if (!p->pixels) { page_free(p); return NULL; }
    }
    snprintf(p->owner, sizeof(p->owner), "%s", owner);
    snprintf(p->key, sizeof(p->key), "%s", key);
    p->w = w;
    p->h = h;
    return p;
}

static void page_layers_flush(Runner *r) {
    struct PageStore *ps = r ? r->page_store : NULL;
    if (!ps) return;
    for (int i = 0; i < MAX_PAGE_LAYERS; i++) page_free(&ps->pages[i]);
}

static void copy_rect_out(const Runner *r, uint32_t *dst, int x, int y, int w, int h) {
    for (int row = 0; row < h; row++)
        memcpy(dst + (size_t)row * w, r->base + (size_t)(y + row) * r->width + x,
               (size_t)w * sizeof(uint32_t));
}

static void copy_rect_in(Runner *r, const uint32_t *src, int x, int y, int w, int h) {
    for (int row = 0; row < h; row++)
        memcpy(r->base + (size_t)(y + row) * r->width + x, src + (size_t)row * w,
               (size_t)w * sizeof(uint32_t));
}

static uint32_t version_hash(JSContext *ctx, JSValueConst v, int *has) {
    *has = !(JS_IsUndefined(v) || JS_IsNull(v));
    if (!*has) return 0;
    JSValue json = JS_JSONStringify(ctx, v, JS_UNDEFINED, JS_UNDEFINED);
    const char *s = JS_IsException(json) ? NULL : JS_ToCString(ctx, json);
    if (JS_IsException(json)) JS_FreeValue(ctx, JS_GetException(ctx));
    uint32_t h = 2166136261u;
    for (const char *c = s ? s : ""; *c; c++) h = (h ^ (uint8_t)*c) * 16777619u;
    if (s) JS_FreeCString(ctx, s);
    JS_FreeValue(ctx, json);
    /* The stdlib's THEME.gen joins every version: setTheme() bumps it, so a
     * cached page drawn in the old colors redraws instead of replaying. */
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue theme = JS_GetPropertyStr(ctx, global, "THEME");
    int32_t gen = 0;
    if (JS_IsObject(theme)) {
        JSValue g = JS_GetPropertyStr(ctx, theme, "gen");
        JS_ToInt32(ctx, &gen, g);
        JS_FreeValue(ctx, g);
    }
    JS_FreeValue(ctx, theme);
    JS_FreeValue(ctx, global);
    return (h ^ (uint32_t)gen) * 16777619u;
}

/* fn() with the clip narrowed to the page and the ctx state it may change
 * put back afterwards, so the caller's drawing continues as before. */
static JSValue page_draw(JSContext *ctx, Runner *r, JSValueConst fn, int x, int y, int w, int h) {
    int clip_enabled = r->clip_enabled, cx = r->clip_x, cy = r->clip_y, cw = r->clip_w, ch = r->clip_h;
    uint32_t color = r->color;
    double alpha = r->alpha;
    int line_width = r->line_width, font_size = r->font_size, antialias = r->antialias;
    TtfFont *font = r->active_font;
    CtxTransform tf = r->tf;
    int save_depth = r->ctx_save_depth, save_base = r->ctx_save_base;
    int x0 = x, y0 = y, x1 = x + w, y1 = y + h;
    if (clip_enabled) {
        if (cx > x0) x0 = cx;
        if (cy > y0) y0 = cy;
        if (cx + cw < x1) x1 = cx + cw;
        if (cy + ch < y1) y1 = cy + ch;
    }
    r->clip_enabled = 1;
    r->clip_x = x0; r->clip_y = y0;
    r->clip_w = x1 > x0 ? x1 - x0 : 0; r->clip_h = y1 > y0 ? y1 - y0 : 0;
    berrry_check_off_main("layers callback");
    JSValue ret = JS_Call(ctx, fn, JS_UNDEFINED, 0, NULL);
    r->clip_enabled = clip_enabled;
    r->clip_x = cx; r->clip_y = cy; r->clip_w = cw; r->clip_h = ch;
    r->color = color;
    r->alpha = alpha;
    r->line_width = line_width;
    r->font_size = font_size;
    r->antialias = antialias;
    r->active_font = font;
    r->tf = tf;
    r->ctx_save_depth = save_depth; r->ctx_save_base = save_base;
    return ret;
}

static void page_keep_zones(Runner *r, PageLayer *p, int from) {
    free(p->zones);
    p->zones = NULL;
    p->zone_count = 0;
    int n = r->hit_zone_count - from;
    if (n <= 0) return;
    p->zones = (HitZone *)malloc((size_t)n * sizeof(HitZone));
    if (!p->zones) return;
    memcpy(p->zones, &r->hit_zones[from], (size_t)n * sizeof(HitZone));
    p->zone_count = n;
}

/* env.layer(key, rect, version, fn, opts) -> true when fn ran. */
/* Settling right now? Then ask for a render once it has landed. */
static int settling_locked(LayerEngine *e) {
    layers_lock();
    app_enter(e);
    int settling = layer_engine_settling(e);
    if (settling) layer_engine_render_when_idle(e);
    app_leave(e);
    layers_unlock();
    return settling;
}

static JSValue js_env_layer(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    Runner *r = runner(ctx);
    if (argc < 4 || !JS_IsFunction(ctx, argv[3])) return JS_NewBool(ctx, 0);
    int prefetch = 0;
    if (argc >= 5 && JS_IsObject(argv[4])) {
        JSValue pv = JS_GetPropertyStr(ctx, argv[4], "prefetch");
        prefetch = JS_ToBool(ctx, pv);
        JS_FreeValue(ctx, pv);
    }
    int x = 0, y = 0, w = r->width, h = r->height;
    if (JS_IsObject(argv[1])) {
        x = (int)obj_num(ctx, argv[1], "x", 0, NULL);
        y = (int)obj_num(ctx, argv[1], "y", 0, NULL);
        w = (int)obj_num(ctx, argv[1], "w", w, NULL);
        h = (int)obj_num(ctx, argv[1], "h", h, NULL);
    }
    x += r->draw_offset_x;
    y += r->draw_offset_y;
    /* Off the raster or degenerate: nothing to keep, just draw. */
    if (!r->base || x < 0 || y < 0 || w <= 0 || h <= 0 ||
        x + w > r->width || y + h > r->height) {
        if (prefetch) return JS_NewBool(ctx, 0);
        berrry_check_off_main("layers callback");
        JSValue ret = JS_Call(ctx, argv[3], JS_UNDEFINED, 0, NULL);
        if (JS_IsException(ret)) return ret;
        JS_FreeValue(ctx, ret);
        return JS_NewBool(ctx, 1);
    }
    const char *key = JS_ToCString(ctx, argv[0]);
    if (!key) return JS_EXCEPTION;
    char owner[PAGE_OWNER_LEN];
    page_owner(ctx, r, this_val, owner, sizeof(owner));
    int has_version = 0;
    uint32_t version = version_hash(ctx, argv[2], &has_version);
    PageLayer *p = page_find(r, owner, key);
    int fresh = p && has_version && p->has_version && p->version == version &&
                p->w == w && p->h == h;

    if (prefetch) {
        JSValue result = JS_NewBool(ctx, 0);
        if (fresh) {
            p->used = ++r->page_store->clock;
        } else if (r->layers && settling_locked(r->layers)) {
            /* Not on a gesture's frames: draw it once the page has landed
             * (settling_locked asked for that render). */
        } else {
            uint32_t *under = (uint32_t *)malloc((size_t)w * h * sizeof(uint32_t));
            p = under ? page_slot(r, owner, key, w, h) : NULL;
            if (p) {
                copy_rect_out(r, under, x, y, w, h);
                int zones = r->hit_zone_count;
                JSValue ret = page_draw(ctx, r, argv[3], x, y, w, h);
                copy_rect_out(r, p->pixels, x, y, w, h);
                copy_rect_in(r, under, x, y, w, h);
                r->hit_zone_count = zones;
                /* Zones are taken again by the on-screen draw. */
                free(p->zones);
                p->zones = NULL;
                p->zone_count = 0;
                p->zones_kept = 0;
                p->x = x; p->y = y;
                p->version = version;
                p->has_version = has_version;
                p->has_children = 0;
                p->used = ++r->page_store->clock;
                if (JS_IsException(ret)) { free(under); JS_FreeCString(ctx, key); return ret; }
                JS_FreeValue(ctx, ret);
                result = JS_NewBool(ctx, 1);
            }
            free(under);
        }
        JS_FreeCString(ctx, key);
        return result;
    }

    /* Replayed only if the last draw was on screen (a prefetch keeps no
     * zones) at the same place, and no child widget drew into it. */
    if (fresh && p->zones_kept && !p->has_children && p->x == x && p->y == y) {
        copy_rect_in(r, p->pixels, x, y, w, h);
        for (int i = 0; i < p->zone_count && r->hit_zone_count < MAX_HIT_ZONES; i++)
            r->hit_zones[r->hit_zone_count++] = p->zones[i];
        p->used = ++r->page_store->clock;
        JS_FreeCString(ctx, key);
        return JS_NewBool(ctx, 0);
    }

    int zones = r->hit_zone_count;
    unsigned children = r->child_renders;
    JSValue ret = page_draw(ctx, r, argv[3], x, y, w, h);
    if (JS_IsException(ret)) { JS_FreeCString(ctx, key); return ret; }
    JS_FreeValue(ctx, ret);
    p = page_slot(r, owner, key, w, h);
    if (p) {
        copy_rect_out(r, p->pixels, x, y, w, h);
        page_keep_zones(r, p, zones);
        p->zones_kept = 1;
        p->x = x; p->y = y;
        p->version = version;
        p->has_version = has_version;
        p->has_children = r->child_renders != children;
        p->used = ++r->page_store->clock;
    }
    JS_FreeCString(ctx, key);
    return JS_NewBool(ctx, 1);
}

void install_env_layer(JSContext *ctx, Runner *r, JSValue env) {
    /* A new context is new code: no page drawn by the old one is valid. */
    page_layers_flush(r);
    JS_SetPropertyStr(ctx, env, "layer", JS_NewCFunction(ctx, js_env_layer, "layer", 5));
}

/* ---- bindings: the Android env.layers API ------------------------------- */

/* buffer(): views over C-owned memory. JS writes PATCH as u32/f32, bumps
 * control[0], then commit(). */
LAYERS_FN(js_layers_buffer) {
    (void)argc; (void)argv;
    LAYERS_ENGINE();
    if (!e) return JS_NULL;
    size_t patch_words = 0, present_floats = 0, control_words = 0;
    uint32_t *patch = layer_engine_patch_words(e, &patch_words);
    float *present = layer_engine_present_fields(e, &present_floats);
    uint32_t *control = layer_engine_shared_control(e, &control_words);
    JSValue out = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, out, "patches",
        shared_array(ctx, patch, patch_words * sizeof(uint32_t), JS_TYPED_ARRAY_UINT32));
    JS_SetPropertyStr(ctx, out, "present",
        shared_array(ctx, present, present_floats * sizeof(float), JS_TYPED_ARRAY_FLOAT32));
    JS_SetPropertyStr(ctx, out, "control",
        shared_array(ctx, control, control_words * sizeof(uint32_t), JS_TYPED_ARRAY_UINT32));
    set_int(ctx, out, "capacity", (int)LAYER_MAX_LAYERS);
    set_int(ctx, out, "fieldCount", (int)LAYER_FIELD_COUNT);
    set_int(ctx, out, "patchCapacity", (int)LAYER_PATCH_CAPACITY);
    static const char *names[LAYER_FIELD_COUNT] = {
        "posX","posY","boundsW","boundsH","anchorX","anchorY",
        "mat0","mat1","mat2","mat3","mat4","mat5","mat6","mat7",
        "mat8","mat9","mat10","mat11","mat12","mat13","mat14","mat15",
        "opacity","texId"
    };
    JSValue fields = JS_NewObject(ctx);
    for (int i = 0; i < (int)LAYER_FIELD_COUNT; i++) set_int(ctx, fields, names[i], i);
    JS_SetPropertyStr(ctx, out, "fields", fields);
    return out;
}

LAYERS_FN(js_layers_slot) {
    LAYERS_ENGINE();
    if (!e || argc < 1) return JS_NewInt32(ctx, -1);
    char *key = arg_str(ctx, argc, argv, 0);
    int slot = key ? layer_engine_slot(e, layer_owner(r), key) : -1;
    free(key);
    return JS_NewInt32(ctx, slot);
}

LAYERS_FN(js_layers_commit) {
    LAYERS_ENGINE();
    if (!e) return JS_NewInt32(ctx, 0);
    size_t n = 0;
    uint32_t *control = layer_engine_shared_control(e, &n);
    uint32_t head = argc > 0 && JS_IsNumber(argv[0])
                  ? (uint32_t)arg_num(ctx, argc, argv, 0, 0) : control[0];
    control[0] = head;
    return JS_NewInt32(ctx, layer_engine_commit(e, head, monotonic_ms()));
}

LAYERS_FN(js_layers_configure) {
    LAYERS_ENGINE();
    if (!e || argc < 2 || !JS_IsObject(argv[1])) return JS_NewBool(ctx, 0);
    char *key = arg_str(ctx, argc, argv, 0);
    JSValueConst o = argv[1];
    char *parent = obj_str(ctx, o, "parent");
    char *parent_owner = obj_str(ctx, o, "parentOwner");
    LayerNodeConfig c;
    memset(&c, 0, sizeof(c));
    c.parent_key = parent;
    c.parent_owner = parent_owner;
    c.anchor_x = (float)obj_num(ctx, o, "anchorX", .5, NULL);
    c.anchor_y = (float)obj_num(ctx, o, "anchorY", .5, NULL);
    JSValue mv = JS_GetPropertyStr(ctx, o, "matrix");
    if (JS_IsObject(mv)) {
        c.has_matrix = 1;
        for (uint32_t i = 0; i < 16; i++) {
            JSValue x = JS_GetPropertyUint32(ctx, mv, i);
            double d = 0;
            JS_ToFloat64(ctx, &d, x);
            c.matrix[i] = (float)d;
            JS_FreeValue(ctx, x);
        }
    }
    JS_FreeValue(ctx, mv);
    JSValue cv = JS_GetPropertyStr(ctx, o, "clip");
    if (JS_IsObject(cv)) {
        c.clip_enabled = 1;
        c.clip_x = (float)obj_num(ctx, cv, "x", 0, NULL);
        c.clip_y = (float)obj_num(ctx, cv, "y", 0, NULL);
        c.clip_w = (float)obj_num(ctx, cv, "w", 0, NULL);
        c.clip_h = (float)obj_num(ctx, cv, "h", 0, NULL);
    }
    JS_FreeValue(ctx, cv);
    int ok = key ? layer_engine_configure_node(e, layer_owner(r), key, &c) : 0;
    free(parent);
    free(parent_owner);
    free(key);
    return JS_NewBool(ctx, ok);
}

LAYERS_FN(js_layers_texture) {
    LAYERS_ENGINE();
    if (!e || argc < 3) return JS_NewInt32(ctx, 0);
    int w = (int)arg_num(ctx, argc, argv, 0, 0), h = (int)arg_num(ctx, argc, argv, 1, 0);
    uint8_t *bytes = NULL;
    size_t len = 0;
    if (!typed_bytes(ctx, argv[2], &bytes, &len)) return JS_NewInt32(ctx, 0);
    return JS_NewInt32(ctx, layer_engine_texture_rgba(e, w, h, bytes, len));
}

LAYERS_FN(js_layers_use_texture) {
    LAYERS_ENGINE();
    if (!e || argc < 2) return JS_NewBool(ctx, 0);
    char *key = arg_str(ctx, argc, argv, 0);
    int id = (int)arg_num(ctx, argc, argv, 1, 0);
    int ok = key ? layer_engine_set_texture(e, layer_owner(r), key, id) : 0;
    free(key);
    return JS_NewBool(ctx, ok);
}

/* freeTexture(id): free a texture() / paint() id. true when the id was live.
 * The id dies at once (paint(..., id), useTexture, upload return 0/false for
 * it) and a later texture may reuse its slot under a different id. A card
 * still bound to it keeps showing it until rebound; the pixels and the GL
 * texture go when the last card lets go. GL-surface textures are refused. */
LAYERS_FN(js_layers_free_texture) {
    LAYERS_ENGINE();
    if (!e || argc < 1) return JS_NewBool(ctx, 0);
    return JS_NewBool(ctx, layer_engine_free_texture(e, (int)arg_num(ctx, argc, argv, 0, 0)));
}

/* upload(id): GPU prewarm on Android. The software and Core Animation paths
 * upload on use, so this only validates the id. */
LAYERS_FN(js_layers_upload) {
    LAYERS_ENGINE();
    if (!e || argc < 1) return JS_NewBool(ctx, 0);
    return JS_NewBool(ctx, layer_engine_texture_upload(e, (int)arg_num(ctx, argc, argv, 0, 0)));
}

/* paint(w, h, fn(ctx), priorId): draw a content texture with the ordinary
 * ctx, retargeted at a transparent w x h buffer for the call. */
LAYERS_FN(js_layers_paint) {
    /* Not under the threaded lock as a whole (put_fn): fn draws in JS, which
     * may take any time; only the engine lookup and the upload take it. */
    layers_lock();
    LAYERS_ENGINE();
    layers_unlock();
    if (!e || argc < 3 || !JS_IsFunction(ctx, argv[2])) return JS_NewInt32(ctx, 0);
    int w = (int)arg_num(ctx, argc, argv, 0, 0), h = (int)arg_num(ctx, argc, argv, 1, 0);
    int prior_id = (int)arg_num(ctx, argc, argv, 3, 0);
    if (w <= 0 || h <= 0 || w > 8192 || h > 8192) return JS_NewInt32(ctx, 0);
    FrameBuffer temp;
    memset(&temp, 0, sizeof(temp));
    temp.pixels = (uint32_t *)calloc((size_t)w * h, sizeof(uint32_t));   /* transparent */
    if (!temp.pixels) return JS_NewInt32(ctx, 0);
    temp.w = w; temp.h = h;
    JSValue draw = JS_GetPropertyStr(ctx, this_val, "_ctx");
    uint32_t saved_color = r->color;
    int saved_line = r->line_width, saved_size = r->font_size;
    /* fn's ctx.setAntialias / setPaper stay its own, as a child's do: the
     * next texture or the frame goes on with the caller's. */
    int saved_aa = r->antialias, saved_paper = r->paper;
    TtfFont *saved_font = r->active_font;
    int saved_ox = r->draw_offset_x, saved_oy = r->draw_offset_y;
    RasterTarget t;
    target_push(r, &temp, &t);
    r->draw_offset_x = r->draw_offset_y = 0;
    r->line_width = 1;
    CtxScope ctx_scope;
    ctx_scope_enter(r, &ctx_scope);
    berrry_check_off_main("layers callback");
    JSValue ret = JS_Call(ctx, argv[2], JS_UNDEFINED, 1, (JSValueConst *)&draw);
    target_pop(r, &t);
    ctx_scope_leave(r, &ctx_scope);
    r->draw_offset_x = saved_ox; r->draw_offset_y = saved_oy;
    r->color = saved_color; r->line_width = saved_line;
    r->font_size = saved_size; r->active_font = saved_font;
    r->antialias = saved_aa; r->paper = saved_paper;
    JS_FreeValue(ctx, draw);
    layers_lock();
    e = r->layers;   /* a reload inside fn can have replaced the engine */
    /* A prior id that was freed (freeTexture) paints a new texture: the
     * caller keeps the returned id either way. */
    layers_lock();
    app_enter(e);
    int id = !e ? 0 : prior_id && layer_engine_texture_valid(e, prior_id)
           ? layer_engine_texture_update_rgba(e, prior_id, w, h, temp.pixels, (size_t)w * h * 4)
           : layer_engine_texture_rgba(e, w, h, temp.pixels, (size_t)w * h * 4);
    app_leave(e);
    layers_unlock();
    layers_unlock();
    free(temp.pixels);
    if (JS_IsException(ret)) return ret;   /* the callback's throw, like Android */
    JS_FreeValue(ctx, ret);
    return JS_NewInt32(ctx, id);
}

LAYERS_FN(js_gl_create_buffer) {
    LAYERS_ENGINE();
    if (!e || argc < 1) return JS_NewInt32(ctx, 0);
    uint8_t *bytes = NULL;
    size_t len = 0;
    if (!typed_bytes(ctx, argv[0], &bytes, &len) || len < sizeof(float) || len % sizeof(float))
        return JS_NewInt32(ctx, 0);
    return JS_NewInt32(ctx, layer_engine_gl_create_buffer(e, layer_owner(r),
                                                          (const float *)bytes, len / sizeof(float)));
}

/* createIndexBuffer(Uint16Array): indices for DRAW_ELEMENTS. */
LAYERS_FN(js_gl_create_index_buffer) {
    LAYERS_ENGINE();
    if (!e || argc < 1) return JS_NewInt32(ctx, 0);
    size_t offset = 0, byte_len = 0, bpe = 0;
    JSValue buf = JS_GetTypedArrayBuffer(ctx, argv[0], &offset, &byte_len, &bpe);
    if (JS_IsException(buf)) {
        JS_FreeValue(ctx, JS_GetException(ctx));
        return JS_NewInt32(ctx, 0);
    }
    JS_FreeValue(ctx, buf);
    uint8_t *bytes = NULL;
    size_t len = 0;
    if (bpe != 2 || !typed_bytes(ctx, argv[0], &bytes, &len) || len < 2 || len % 2)
        return JS_NewInt32(ctx, 0);
    return JS_NewInt32(ctx, layer_engine_gl_create_index_buffer(e, layer_owner(r),
                                                                (const uint16_t *)bytes, len / 2));
}

static void gl_kick(Runner *r);

/* updateBuffer(id, Float32Array | Uint16Array): new contents for a buffer
 * (the array type must match the buffer's kind); re-uploaded before its next
 * draw. The GL worker reads buffers under the app lock, so swap under it. */
LAYERS_FN(js_gl_update_buffer) {
    LAYERS_ENGINE();
    if (!e || argc < 2) return JS_NewBool(ctx, 0);
    int id = (int)arg_num(ctx, argc, argv, 0, 0);
    size_t offset = 0, byte_len = 0, bpe = 0;
    JSValue buf = JS_GetTypedArrayBuffer(ctx, argv[1], &offset, &byte_len, &bpe);
    if (JS_IsException(buf)) {
        JS_FreeValue(ctx, JS_GetException(ctx));
        return JS_NewBool(ctx, 0);
    }
    JS_FreeValue(ctx, buf);
    uint8_t *bytes = NULL;
    size_t len = 0;
    if (!typed_bytes(ctx, argv[1], &bytes, &len) || !len || (bpe != 2 && bpe != 4) || len % bpe)
        return JS_NewBool(ctx, 0);
    int ok = 0;
    layers_lock();
    app_enter(e);
    ok = layer_engine_gl_update_buffer(e, id, bytes, len / bpe, (int)bpe);
    app_leave(e);
    layers_unlock();
    if (ok) gl_kick(r);
    return JS_NewBool(ctx, ok);
}

LAYERS_FN(js_gl_create_program) {
    LAYERS_ENGINE();
    if (!e || argc < 2) return JS_NewInt32(ctx, 0);
    char *vs = arg_str(ctx, argc, argv, 0), *fs = arg_str(ctx, argc, argv, 1);
    int id = vs && fs ? layer_engine_gl_create_program(e, layer_owner(r), vs, fs) : 0;
    free(vs); free(fs);
    return JS_NewInt32(ctx, id);
}

LAYERS_FN(js_gl_create_surface) {
    LAYERS_ENGINE();
    if (!e || argc < 2) return JS_NULL;
    int w = (int)arg_num(ctx, argc, argv, 0, 0), h = (int)arg_num(ctx, argc, argv, 1, 0), tex = 0;
    int depth = 0;
    if (argc >= 3 && JS_IsObject(argv[2])) {
        JSValue dv = JS_GetPropertyStr(ctx, argv[2], "depth");
        depth = JS_ToBool(ctx, dv);
        JS_FreeValue(ctx, dv);
    }
    int id = layer_engine_gl_create_surface_ex(e, layer_owner(r), w, h, depth, &tex);
    if (!id) return JS_NULL;
    JSValue out = JS_NewObject(ctx);
    set_int(ctx, out, "surface", id);
    set_int(ctx, out, "texture", tex);
    set_int(ctx, out, "w", w);
    set_int(ctx, out, "h", h);
    JS_SetPropertyStr(ctx, out, "depth", JS_NewBool(ctx, depth));
    return out;
}

LAYERS_FN(js_gl_attrib) {
    LAYERS_ENGINE();
    if (!e || argc < 2) return JS_NewInt32(ctx, 0);
    int program = (int)arg_num(ctx, argc, argv, 0, 0);
    char *name = arg_str(ctx, argc, argv, 1);
    int id = name ? layer_engine_gl_attrib(e, layer_owner(r), program, name) : 0;
    free(name);
    return JS_NewInt32(ctx, id);
}

LAYERS_FN(js_gl_uniform) {
    LAYERS_ENGINE();
    if (!e || argc < 2) return JS_NewInt32(ctx, 0);
    int program = (int)arg_num(ctx, argc, argv, 0, 0);
    char *name = arg_str(ctx, argc, argv, 1);
    int id = name ? layer_engine_gl_uniform(e, layer_owner(r), program, name) : 0;
    free(name);
    return JS_NewInt32(ctx, id);
}

LAYERS_FN(js_gl_buffer) {
    (void)argc; (void)argv;
    LAYERS_ENGINE();
    if (!e) return JS_NULL;
    size_t cw = 0, uf = 0, ctl = 0;
    uint32_t *commands = layer_engine_gl_command_words(e, &cw);
    float *uniforms = layer_engine_gl_uniform_values(e, &uf);
    uint32_t *control = layer_engine_gl_control(e, &ctl);
    JSValue out = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, out, "commands",
        shared_array(ctx, commands, cw * sizeof(uint32_t), JS_TYPED_ARRAY_UINT32));
    JS_SetPropertyStr(ctx, out, "uniforms",
        shared_array(ctx, uniforms, uf * sizeof(float), JS_TYPED_ARRAY_FLOAT32));
    JS_SetPropertyStr(ctx, out, "control",
        shared_array(ctx, control, ctl * sizeof(uint32_t), JS_TYPED_ARRAY_UINT32));
    set_int(ctx, out, "commandCapacity", (int)(cw / 4));
    set_int(ctx, out, "uniformCapacity", (int)uf);
    set_int(ctx, out, "timeSlot", (int)(uf - 4));
    JSValue ops = JS_NewObject(ctx);
    set_int(ctx, ops, "CLEAR", LAYER_GL_CLEAR);
    set_int(ctx, ops, "USE_PROGRAM", LAYER_GL_USE_PROGRAM);
    set_int(ctx, ops, "BIND_BUFFER", LAYER_GL_BIND_BUFFER);
    set_int(ctx, ops, "UNIFORM1", LAYER_GL_UNIFORM1);
    set_int(ctx, ops, "UNIFORM2", LAYER_GL_UNIFORM2);
    set_int(ctx, ops, "UNIFORM4", LAYER_GL_UNIFORM4);
    set_int(ctx, ops, "DRAW", LAYER_GL_DRAW);
    set_int(ctx, ops, "ENABLE", LAYER_GL_ENABLE);
    set_int(ctx, ops, "DISABLE", LAYER_GL_DISABLE);
    set_int(ctx, ops, "UNIFORM_MAT4", LAYER_GL_UNIFORM_MAT4);
    set_int(ctx, ops, "ATTRIB", LAYER_GL_ATTRIB);
    set_int(ctx, ops, "BIND_INDEX", LAYER_GL_BIND_INDEX);
    set_int(ctx, ops, "DRAW_ELEMENTS", LAYER_GL_DRAW_ELEMENTS);
    set_int(ctx, ops, "TEXTURE", LAYER_GL_TEXTURE);
    set_int(ctx, ops, "UNIFORM3", LAYER_GL_UNIFORM3);
    JS_SetPropertyStr(ctx, out, "ops", ops);
    JSValue caps = JS_NewObject(ctx);
    set_int(ctx, caps, "DEPTH_TEST", LAYER_GL_CAP_DEPTH_TEST);
    set_int(ctx, caps, "CULL_FACE", LAYER_GL_CAP_CULL_FACE);
    set_int(ctx, caps, "BLEND", LAYER_GL_CAP_BLEND);
    JS_SetPropertyStr(ctx, out, "caps", caps);
    JSValue blends = JS_NewObject(ctx);
    set_int(ctx, blends, "ALPHA", LAYER_GL_BLEND_ALPHA);
    set_int(ctx, blends, "ADDITIVE", LAYER_GL_BLEND_ADDITIVE);
    set_int(ctx, blends, "PREMULTIPLIED", LAYER_GL_BLEND_PREMULTIPLIED);
    JS_SetPropertyStr(ctx, out, "blends", blends);
    set_int(ctx, out, "textureUnits", LAYER_GL_TEXTURE_UNITS);
    JSValue modes = JS_NewObject(ctx);
    set_int(ctx, modes, "TRIANGLES", LAYER_GL_TRIANGLES);
    set_int(ctx, modes, "TRIANGLE_STRIP", LAYER_GL_TRIANGLE_STRIP);
    set_int(ctx, modes, "LINES", LAYER_GL_LINES);
    JS_SetPropertyStr(ctx, out, "modes", modes);
    return out;
}

/* A host with its own GL thread learns of new work here (BerrryHost.app_gl_kick). */
static void gl_kick(Runner *r) {
    const BerrryHost *host = berrry_engine_host();
    if (host->app_gl_kick) host->app_gl_kick(r);
}

/* stats().gpu: the GLES compositor (Android) or the host's app GL backend. */
static int gpu_ready(Runner *r, LayerEngine *e) {
    const BerrryHost *host = berrry_engine_host();
    if (e && layer_engine_gpu_ready(e)) return 1;
    return host->app_gl_ready && host->app_gl_ready(r);
}

LAYERS_FN(js_gl_repeat) {
    LAYERS_ENGINE();
    if (!e) return JS_NewBool(ctx, 0);
    int on = argc ? JS_ToBool(ctx, argv[0]) : 1;
    int ok = layer_engine_gl_repeat(e, on);
    gl_kick(r);
    return JS_NewBool(ctx, ok);
}

LAYERS_FN(js_gl_commit) {
    LAYERS_ENGINE();
    if (!e) return JS_NewInt32(ctx, 0);
    size_t n = 0;
    uint32_t *control = layer_engine_gl_control(e, &n);
    uint32_t head = argc && JS_IsNumber(argv[0])
                  ? (uint32_t)arg_num(ctx, argc, argv, 0, 0) : control[0];
    control[0] = head;
    int pending = layer_engine_gl_commit(e, head);
    if (pending > 0) gl_kick(r);
    return JS_NewInt32(ctx, pending);
}

static int metric_of(const char *s) {
    return s && !strcmp(s, "fps") ? LAYER_METRIC_FPS
         : s && !strcmp(s, "perf") ? LAYER_METRIC_PERF : LAYER_METRIC_NONE;
}

static int icon_of(const char *s) {
    return s && !strcmp(s, "chevron_left") ? LAYER_ICON_CHEVRON_LEFT
         : s && !strcmp(s, "chevron_right") ? LAYER_ICON_CHEVRON_RIGHT : LAYER_ICON_NONE;
}

static int filter_of(const char *s) {
    return s && !strcmp(s, "blur") ? LAYER_FILTER_BLUR : LAYER_FILTER_NONE;
}

/* card(key, opts): a retained card; cx/cy are widget-local centers. */
LAYERS_FN(js_layers_card) {
    LAYERS_ENGINE();
    if (!e || argc < 2 || !JS_IsObject(argv[1])) return JS_NewBool(ctx, 0);
    char *key = arg_str(ctx, argc, argv, 0);
    JSValueConst o = argv[1];
    char *label = obj_str(ctx, o, "label"), *hit = obj_str(ctx, o, "hit");
    char *metric = obj_str(ctx, o, "metric"), *icon = obj_str(ctx, o, "icon");
    char *filter = obj_str(ctx, o, "filter");
    LayerCardSpec card;
    memset(&card, 0, sizeof(card));
    card.w = (int)obj_num(ctx, o, "w", 120, NULL);
    card.h = (int)obj_num(ctx, o, "h", 72, NULL);
    card.radius = (int)obj_num(ctx, o, "radius", 16, NULL);
    card.font_size = (int)obj_num(ctx, o, "fontSize", 24, NULL);
    card.z = (int)obj_num(ctx, o, "z", 0, NULL);
    card.metric = metric_of(metric);
    card.icon = icon_of(icon);
    card.filter = filter_of(filter);
    card.fill = obj_color(ctx, o, "fill", "#ffffff");
    card.border = obj_color(ctx, o, "border", "#111111");
    card.label_color = obj_color(ctx, o, "labelColor", "#111111");
    card.label = label;
    card.hit = hit;
    card.route_owner = layer_owner(r);
    card.origin_x = (float)LAYER_OX(r);
    card.origin_y = (float)LAYER_OY(r);
    card.has_origin = 1;
    LayerTarget initial;
    memset(&initial, 0, sizeof(initial));
    int has_cx = 0, has_cy = 0, has_scale = 0, has_rot = 0, has_op = 0;
    initial.cx = (float)obj_num(ctx, o, "cx", card.w * .5, &has_cx) + LAYER_OX(r);
    initial.cy = (float)obj_num(ctx, o, "cy", card.h * .5, &has_cy) + LAYER_OY(r);
    initial.scale = (float)obj_num(ctx, o, "scale", 1, &has_scale);
    initial.rotation = (float)obj_num(ctx, o, "rotation", 0, &has_rot);
    initial.opacity = (float)obj_num(ctx, o, "opacity", 1, &has_op);
    initial.mask = LAYER_CX | LAYER_CY | LAYER_SCALE | LAYER_ROTATION | LAYER_OPACITY;
    initial.seed_mask = (has_cx ? LAYER_CX : 0) | (has_cy ? LAYER_CY : 0)
                      | (has_scale ? LAYER_SCALE : 0) | (has_rot ? LAYER_ROTATION : 0)
                      | (has_op ? LAYER_OPACITY : 0);
    int ok = key ? layer_engine_card(e, layer_owner(r), key, &card, &initial) : 0;
    free(key); free(label); free(hit); free(metric); free(icon); free(filter);
    return JS_NewBool(ctx, ok);
}

/* grid(prefix, count, opts): a dense run of identical cards in one call. */
LAYERS_FN(js_layers_grid) {
    LAYERS_ENGINE();
    if (!e || argc < 3 || !JS_IsObject(argv[2])) return JS_NewInt32(ctx, 0);
    char *prefix = arg_str(ctx, argc, argv, 0);
    int count = (int)arg_num(ctx, argc, argv, 1, 0);
    JSValueConst o = argv[2];
    char *hit = obj_str(ctx, o, "hitPrefix"), *label = obj_str(ctx, o, "label");
    char *filter = obj_str(ctx, o, "filter");
    LayerCardSpec card;
    memset(&card, 0, sizeof(card));
    card.w = (int)obj_num(ctx, o, "w", 8, NULL);
    card.h = (int)obj_num(ctx, o, "h", 8, NULL);
    card.radius = (int)obj_num(ctx, o, "radius", 0, NULL);
    card.font_size = (int)obj_num(ctx, o, "fontSize", 24, NULL);
    card.z = (int)obj_num(ctx, o, "z", 0, NULL);
    card.filter = filter_of(filter);
    card.fill = obj_color(ctx, o, "fill", "#ffffff");
    card.border = obj_color(ctx, o, "border", "#111111");
    card.label_color = obj_color(ctx, o, "labelColor", "#111111");
    card.label = label;
    card.route_owner = layer_owner(r);
    LayerTarget initial;
    memset(&initial, 0, sizeof(initial));
    initial.scale = (float)obj_num(ctx, o, "scale", 1, NULL);
    initial.rotation = (float)obj_num(ctx, o, "rotation", 0, NULL);
    initial.opacity = (float)obj_num(ctx, o, "opacity", 1, NULL);
    initial.mask = LAYER_SCALE | LAYER_ROTATION | LAYER_OPACITY;
    int columns = (int)obj_num(ctx, o, "columns", 1, NULL);
    float x = (float)obj_num(ctx, o, "x", 0, NULL) + LAYER_OX(r);
    float y = (float)obj_num(ctx, o, "y", 0, NULL) + LAYER_OY(r);
    float cw = (float)obj_num(ctx, o, "cellW", card.w, NULL);
    float ch = (float)obj_num(ctx, o, "cellH", card.h, NULL);
    int made = prefix ? layer_engine_card_grid(e, layer_owner(r), prefix, hit, count,
                                               columns, x, y, cw, ch, &card, &initial) : 0;
    free(prefix); free(hit); free(label); free(filter);
    return JS_NewInt32(ctx, made);
}

LAYERS_FN(js_layers_to) {
    LAYERS_ENGINE();
    if (!e || argc < 2 || !JS_IsObject(argv[1])) return JS_NewBool(ctx, 0);
    char *key = arg_str(ctx, argc, argv, 0);
    JSValueConst o = argv[1];
    LayerTarget target;
    memset(&target, 0, sizeof(target));
    int has = 0;
    target.cx = (float)obj_num(ctx, o, "cx", 0, &has) + LAYER_OX(r);
    if (has) target.mask |= LAYER_CX;
    target.cy = (float)obj_num(ctx, o, "cy", 0, &has) + LAYER_OY(r);
    if (has) target.mask |= LAYER_CY;
    target.scale = (float)obj_num(ctx, o, "scale", 1, &has);
    if (has) target.mask |= LAYER_SCALE;
    target.rotation = (float)obj_num(ctx, o, "rotation", 0, &has);
    if (has) target.mask |= LAYER_ROTATION;
    target.opacity = (float)obj_num(ctx, o, "opacity", 1, &has);
    if (has) target.mask |= LAYER_OPACITY;
    target.duration_ms = (int)obj_num(ctx, o, "duration", 300, NULL);
    char *ease = obj_str(ctx, o, "ease");
    target.ease = ease && !strcmp(ease, "spring") ? LAYER_EASE_SPRING
                : ease && !strcmp(ease, "linear") ? LAYER_EASE_LINEAR
                : LAYER_EASE_IN_OUT;
    int ok = key ? layer_engine_to(e, layer_owner(r), key, &target, monotonic_ms()) : 0;
    free(ease);
    free(key);
    return JS_NewBool(ctx, ok);
}

/* env.layers.debugHit(hitId, x, y) -> string: each layer carrying that hit
 * id and whether a tap at screen (x, y) reaches it. Diagnostics only. */
LAYERS_FN(js_layers_debug_hit) {
    LAYERS_ENGINE();
    if (!e || argc < 3) return JS_NULL;
    char *hit = arg_str(ctx, argc, argv, 0);
    double x = 0, y = 0;
    JS_ToFloat64(ctx, &x, argv[1]);
    JS_ToFloat64(ctx, &y, argv[2]);
    static char buf[2048];
    layer_engine_debug_hit(e, hit ? hit : "", (int)x, (int)y, buf, sizeof buf);
    free(hit);
    return JS_NewString(ctx, buf);
}

LAYERS_FN(js_layers_present) {
    LAYERS_ENGINE();
    if (!e || argc < 1) return JS_NULL;
    char *key = arg_str(ctx, argc, argv, 0);
    LayerTarget p;
    memset(&p, 0, sizeof(p));
    int ok = key ? layer_engine_present(e, layer_owner(r), key, &p) : 0;
    free(key);
    if (!ok) return JS_NULL;
    JSValue out = JS_NewObject(ctx);
    set_num(ctx, out, "cx", p.cx - LAYER_OX(r));
    set_num(ctx, out, "cy", p.cy - LAYER_OY(r));
    set_num(ctx, out, "scale", p.scale);
    set_num(ctx, out, "rotation", p.rotation);
    set_num(ctx, out, "opacity", p.opacity);
    return out;
}

/* swipe(dx, y, h, timeMs, prevDx, prevTimeMs) / swipeReveal(dir) /
 * swipeEnd(dir): page a clipped viewport under the finger without JS. */
/* Outside a JS render (onInput) the engine is not locked, while Android's GL
 * worker reads the swipe state every frame and swipeReveal waits on its
 * condition variable, which needs the mutex held. Inside a render
 * The render no longer holds it from begin to end: every call locks. */
static int lock_outside_frame(LayerEngine *e) {
    if (!e) return 0;
    app_enter(e);
    return 1;
}

static JSValue swipe_result(LayerEngine *e, int locked, int ok, JSContext *ctx) {
    if (locked) app_leave(e);
    return JS_NewBool(ctx, ok);
}

LAYERS_FN(js_layers_swipe) {
    LAYERS_ENGINE();
    if (!e || argc < 1) return JS_NewBool(ctx, 0);
    float dx = (float)arg_num(ctx, argc, argv, 0, 0);
    int y = argc >= 2 ? (int)arg_num(ctx, argc, argv, 1, 0) + r->draw_offset_y : 0;
    int h = argc >= 3 ? (int)arg_num(ctx, argc, argv, 2, r->height) : r->height;
    long long frame_now = monotonic_ms();
    long long sample_ms = (long long)arg_num(ctx, argc, argv, 3, (double)frame_now);
    float prev_dx = (float)arg_num(ctx, argc, argv, 4, dx);
    long long prev_ms = (long long)arg_num(ctx, argc, argv, 5, (double)sample_ms);
    /* Touch times are monotonic_ms() (the kernel's clock); reject a foreign
     * one instead of projecting from a meaningless age. */
    if (sample_ms <= 0 || llabs(frame_now - sample_ms) > 10000) {
        sample_ms = frame_now;
        prev_ms = frame_now;
        prev_dx = dx;
    }
    layers_lock();
    int locked = lock_outside_frame(e);
    /* The engine is moving this page from the finger's own samples: JS's are
     * older, so they only say "still dragging". */
    int ok = layer_engine_swipe_tracking(e) ||
             layer_engine_swipe(e, dx, y, h, sample_ms, prev_dx, prev_ms);
    if (locked) app_leave(e);
    layers_unlock();
    return JS_NewBool(ctx, ok);
}

/* swipeReveal(dir[, pageKey]) -> 0 failed, 1 revealed (render the neighbor
 * now), 2 revealed from the env.layer page pageKey (no render needed). */
LAYERS_FN(js_layers_swipe_reveal) {
    LAYERS_ENGINE();
    if (!e || argc < 1) return JS_NewInt32(ctx, 0);
    int dir = clamp_dir(arg_num(ctx, argc, argv, 0, 0));
    /* Same lock order as a nav slide: the presenter's, then the engine's. */
    layers_lock();
    int locked = lock_outside_frame(e);
    int ok = 0;
    char *key = argc >= 2 && JS_IsString(argv[1]) ? arg_str(ctx, argc, argv, 1) : NULL;
    if (key) {
        JSValue env = JS_GetPropertyStr(ctx, this_val, "_env");
        char owner[256];
        page_owner(ctx, r, env, owner, sizeof(owner));
        JS_FreeValue(ctx, env);
        PageLayer *p = page_find(r, owner, key);
        layers_sync_fb(r);
        if (p && p->x == 0 && p->w == r->width &&
            layer_engine_swipe_reveal_band(e, dir, p->pixels, p->w, p->h))
            ok = 2;
        free(key);
    }
    /* A host compositor holds the cards, so the framebuffer is the page
     * without them and a snapshot of it slides out bare. Bake them in first,
     * as a nav slide does; the cards inside the band then ride the incoming
     * page instead of appearing at rest over the outgoing one. */
    if (!ok && r->layers_external) {
        layers_sync_fb(r);
        if (layer_engine_bake_cards(e, berrry_engine_host()->app_gl_read)) ok = layer_engine_swipe_reveal_composited(e, dir);
    }
    if (!ok) ok = layer_engine_swipe_reveal(e, dir);
    if (locked) app_leave(e);
    layers_unlock();
    return JS_NewInt32(ctx, ok);
}

LAYERS_FN(js_layers_swipe_end) {
    LAYERS_ENGINE();
    if (!e || argc < 1) return JS_NewBool(ctx, 0);
    int dir = clamp_dir(arg_num(ctx, argc, argv, 0, 0));
    int locked = lock_outside_frame(e);
    return swipe_result(e, locked, layer_engine_swipe_end(e, dir, monotonic_ms()), ctx);
}

/* swipeArm(dir, startX, startY, farPx[, slopPx]) -> bool: after a reveal, let
 * the engine move the page from the host's touch samples and settle it on the
 * finger's UP (layer_engine_swipe_arm). startX/Y: where the drag began,
 * widget-local. slopPx: how far the finger had gone when JS took the drag;
 * the page trails it by that much (layer_engine_swipe_slop). */
LAYERS_FN(js_layers_swipe_arm) {
    LAYERS_ENGINE();
    if (!e || argc < 3) return JS_NewBool(ctx, 0);
    int dir = clamp_dir(arg_num(ctx, argc, argv, 0, 0));
    int x = (int)arg_num(ctx, argc, argv, 1, 0) + r->draw_offset_x;
    int y = (int)arg_num(ctx, argc, argv, 2, 0) + r->draw_offset_y;
    int far = (int)arg_num(ctx, argc, argv, 3, 0);
    layers_lock();
    int locked = lock_outside_frame(e);
    int ok = layer_engine_swipe_arm(e, dir, x, y, far);
    if (ok && argc >= 5) layer_engine_swipe_slop(e, (int)arg_num(ctx, argc, argv, 4, 0));
    if (locked) app_leave(e);
    layers_unlock();
    return JS_NewBool(ctx, ok);
}

/* swipeBand(y, h, dirs, farPx): the pager band this frame draws, widget-local
 * (full width only). dirs bit 1 = a next page, bit 2 = a previous one. A
 * finger that moves sideways in it starts the drag on the frame clock before
 * JS sees the event (layer_engine_swipe_band); declare it every frame. */
LAYERS_FN(js_layers_swipe_band) {
    LAYERS_ENGINE();
    if (!e || argc < 2) return JS_UNDEFINED;
    int y = (int)arg_num(ctx, argc, argv, 0, 0) + r->draw_offset_y;
    int h = (int)arg_num(ctx, argc, argv, 1, 0);
    int dirs = (int)arg_num(ctx, argc, argv, 2, 3);
    int far = (int)arg_num(ctx, argc, argv, 3, 0);
    layers_lock();
    int locked = lock_outside_frame(e);
    layer_engine_swipe_band(e, y, h, dirs, far);
    if (locked) app_leave(e);
    layers_unlock();
    return JS_UNDEFINED;
}

/* swipeResult() -> 0 not tracked natively (call swipeEnd), 1 the engine
 * cancelled it, 2 it committed the page. */
LAYERS_FN(js_layers_swipe_result_fn) {
    LAYERS_ENGINE();
    if (!e) return JS_NewInt32(ctx, 0);
    layers_lock();
    int locked = lock_outside_frame(e);
    int result = layer_engine_swipe_result(e, monotonic_ms());
    if (locked) app_leave(e);
    layers_unlock();
    return JS_NewInt32(ctx, result);
}

/* track({x, y, w, h, originX, originY, scale: [keys], anchor: [keys],
 * anchorOffsets: [dx, dy, ...]}) -> bool: the native view tracker for the
 * next pinch (layer_engine_view_declare). A pinch whose first midpoint lands
 * in the widget-local rect moves the layers named by full layer key (all
 * children of one parent whose (0, 0) sits at originX/Y, widget-local) on the
 * frame clock: `scale` keys scale and move with the fingers, `anchor` keys
 * only move their anchor point (centre + offset) and keep their size.
 * Declare it every render; false (and nothing armed) where the host has no
 * such clock (BerrryHost.layers_view_track) or on INK. track(null) clears. */
static int track_keys(JSContext *ctx, JSValueConst o, const char *name, int mode,
                      char **keys, int *modes, float *offs, JSValueConst offv, int n, int cap) {
    JSValue arr = JS_GetPropertyStr(ctx, o, name);
    int32_t len = 0;
    if (JS_IsArray(ctx, arr)) {
        JSValue lv = JS_GetPropertyStr(ctx, arr, "length");
        JS_ToInt32(ctx, &len, lv);
        JS_FreeValue(ctx, lv);
    }
    if (len > 0) {
        for (int64_t i = 0; i < len && n < cap; i++) {
            JSValue v = JS_GetPropertyUint32(ctx, arr, (uint32_t)i);
            char *k = dup_cstring(ctx, v);
            JS_FreeValue(ctx, v);
            if (!k) continue;
            keys[n] = k;
            modes[n] = mode;
            offs[2 * n] = offs[2 * n + 1] = 0;
            if (mode == 2 && JS_IsArray(ctx, offv)) {
                for (int c = 0; c < 2; c++) {
                    JSValue d = JS_GetPropertyUint32(ctx, offv, (uint32_t)(2 * i + c));
                    double dv = 0;
                    if (JS_IsNumber(d)) JS_ToFloat64(ctx, &dv, d);
                    JS_FreeValue(ctx, d);
                    offs[2 * n + c] = (float)dv;
                }
            }
            n++;
        }
    }
    JS_FreeValue(ctx, arr);
    return n;
}

LAYERS_FN(js_layers_track) {
    LAYERS_ENGINE();
    if (!e) return JS_NewBool(ctx, 0);
    if (!berrry_engine_host()->layers_view_track) layer_engine_set_view_track(e, 0);
    else layer_engine_set_view_track(e, 1);
    if (argc < 1 || !JS_IsObject(argv[0])) {
        int locked = lock_outside_frame(e);
        layer_engine_view_declare(e, NULL, 0, 0, 0, 0, 0, 0, NULL, NULL, NULL, 0);
        if (locked) app_leave(e);
        return JS_NewBool(ctx, 0);
    }
    JSValueConst o = argv[0];
    enum { CAP = 1024 };
    char **keys = (char **)calloc(CAP, sizeof(char *));
    int *modes = (int *)calloc(CAP, sizeof(int));
    float *offs = (float *)calloc(2 * CAP, sizeof(float));
    if (!keys || !modes || !offs) {
        free(keys); free(modes); free(offs);
        return JS_NewBool(ctx, 0);
    }
    JSValue offv = JS_GetPropertyStr(ctx, o, "anchorOffsets");
    int n = track_keys(ctx, o, "scale", 1, keys, modes, offs, JS_UNDEFINED, 0, CAP);
    n = track_keys(ctx, o, "anchor", 2, keys, modes, offs, offv, n, CAP);
    JS_FreeValue(ctx, offv);
    int x = (int)obj_num(ctx, o, "x", 0, NULL) + r->draw_offset_x;
    int y = (int)obj_num(ctx, o, "y", 0, NULL) + r->draw_offset_y;
    int w = (int)obj_num(ctx, o, "w", 0, NULL);
    int h = (int)obj_num(ctx, o, "h", 0, NULL);
    /* Targets' values are layer space (to() adds LAYER_OX to widget-local). */
    float ox = (float)obj_num(ctx, o, "originX", 0, NULL) + r->draw_offset_x - LAYER_OX(r);
    float oy = (float)obj_num(ctx, o, "originY", 0, NULL) + r->draw_offset_y - LAYER_OY(r);
    int locked = lock_outside_frame(e);
    int ok = layer_engine_view_declare(e, layer_owner(r), x, y, w, h, ox, oy,
                                       (const char *const *)keys, modes, offs, n);
    if (locked) app_leave(e);
    for (int i = 0; i < n; i++) free(keys[i]);
    free(keys); free(modes); free(offs);
    return JS_NewBool(ctx, ok);
}

/* trackState() -> null (no pinch tracked yet) or the last pinch the tracker
 * took: {gesture, active, cancelled, k, x, y, x0, y0, frames, samples,
 * maxGapMs, ms}, x/y widget-local. Reading it also steps the tracker, so a
 * JS thread that reaches the release first sees it ended. */
LAYERS_FN(js_layers_track_state) {
    LAYERS_ENGINE();
    if (!e) return JS_NULL;
    LayerViewState st;
    int locked = lock_outside_frame(e);
    int ok = layer_engine_view_state(e, monotonic_ms(), &st);
    if (locked) app_leave(e);
    if (!ok) return JS_NULL;
    JSValue out = JS_NewObject(ctx);
    set_int(ctx, out, "gesture", st.gesture);
    JS_SetPropertyStr(ctx, out, "active", JS_NewBool(ctx, st.active));
    JS_SetPropertyStr(ctx, out, "cancelled", JS_NewBool(ctx, st.cancelled));
    set_num(ctx, out, "k", st.k);
    set_num(ctx, out, "x", st.x - r->draw_offset_x);
    set_num(ctx, out, "y", st.y - r->draw_offset_y);
    set_num(ctx, out, "x0", st.x0 - r->draw_offset_x);
    set_num(ctx, out, "y0", st.y0 - r->draw_offset_y);
    set_int(ctx, out, "frames", st.frames);
    set_int(ctx, out, "samples", st.samples);
    set_int(ctx, out, "maxGapMs", st.max_gap_ms);
    set_int(ctx, out, "ms", st.ms);
    return out;
}

/* trackRebase(fx, fy, k) -> bool: the content JS is about to show (and the
 * poses it sets with to() from here) were made for the pinch at midpoint
 * (fx, fy), widget-local, and scale k; the tracker carries on from there. */
LAYERS_FN(js_layers_track_rebase) {
    LAYERS_ENGINE();
    if (!e || argc < 3) return JS_NewBool(ctx, 0);
    float fx = (float)arg_num(ctx, argc, argv, 0, 0) + r->draw_offset_x;
    float fy = (float)arg_num(ctx, argc, argv, 1, 0) + r->draw_offset_y;
    float k = (float)arg_num(ctx, argc, argv, 2, 1);
    int locked = lock_outside_frame(e);
    int ok = layer_engine_view_rebase(e, fx, fy, k);
    if (locked) app_leave(e);
    return JS_NewBool(ctx, ok);
}

LAYERS_FN(js_layers_swipe_header) {
    LAYERS_ENGINE();
    if (!e || argc < 4) return JS_NewBool(ctx, 0);
    char *from_key = arg_str(ctx, argc, argv, 0), *to_key = arg_str(ctx, argc, argv, 1);
    int direction = (int)arg_num(ctx, argc, argv, 2, 0);
    float lift = (float)arg_num(ctx, argc, argv, 3, 0);
    int locked = lock_outside_frame(e);
    int ok = from_key && to_key
           ? layer_engine_swipe_header(e, layer_owner(r), from_key, to_key, direction, lift) : 0;
    if (locked) app_leave(e);
    free(from_key);
    free(to_key);
    return JS_NewBool(ctx, ok);
}

LAYERS_FN(js_layers_swipe_move) {
    LAYERS_ENGINE();
    if (!e || argc < 5) return JS_NewBool(ctx, 0);
    char *key = arg_str(ctx, argc, argv, 0);
    float from_cx = (float)arg_num(ctx, argc, argv, 1, 0) + LAYER_OX(r);
    float from_cy = (float)arg_num(ctx, argc, argv, 2, 0) + LAYER_OY(r);
    float to_cx = (float)arg_num(ctx, argc, argv, 3, 0) + LAYER_OX(r);
    float to_cy = (float)arg_num(ctx, argc, argv, 4, 0) + LAYER_OY(r);
    float from_op = (float)arg_num(ctx, argc, argv, 5, 1);
    float to_op = (float)arg_num(ctx, argc, argv, 6, 1);
    float from_scale = (float)arg_num(ctx, argc, argv, 7, 1);
    float to_scale = (float)arg_num(ctx, argc, argv, 8, 1);
    int locked = lock_outside_frame(e);
    int ok = key ? layer_engine_swipe_move(e, layer_owner(r), key, from_cx, from_cy,
                                           to_cx, to_cy, from_op, to_op,
                                           from_scale, to_scale) : 0;
    if (locked) app_leave(e);
    free(key);
    return JS_NewBool(ctx, ok);
}

LAYERS_FN(js_layers_clear) {
    (void)argc; (void)argv;
    LAYERS_ENGINE();
    if (e) layer_engine_clear_owner(e, layer_owner(r));
    return JS_UNDEFINED;
}

LAYERS_FN(js_layers_keep) {
    LAYERS_ENGINE();
    if (!e || argc < 1) return JS_NewInt32(ctx, 0);
    char *prefix = arg_str(ctx, argc, argv, 0);
    int kept = prefix ? layer_engine_keep_prefix(e, layer_owner(r), prefix) : 0;
    free(prefix);
    return JS_NewInt32(ctx, kept);
}

LAYERS_FN(js_layers_discard) {
    LAYERS_ENGINE();
    if (!e || argc < 1) return JS_NewInt32(ctx, 0);
    char *prefix = arg_str(ctx, argc, argv, 0);
    int removed = prefix ? layer_engine_discard_prefix(e, layer_owner(r), prefix) : 0;
    free(prefix);
    return JS_NewInt32(ctx, removed);
}

LAYERS_FN(js_layers_settling) {
    (void)argc; (void)argv; (void)this_val;
    Runner *r = runner(ctx);
    return JS_NewBool(ctx, r->layers ? layer_engine_settling(r->layers) : 0);
}

LAYERS_FN(js_layers_when_idle) {
    (void)argc; (void)argv;
    LAYERS_ENGINE();
    if (e) layer_engine_render_when_idle(e);
    return JS_UNDEFINED;
}

/* env.layers.cadence() -> "ink" | "vsync". Widgets ask it before animating:
 * on INK a drag must not move pixels and a settle lands in one frame. */
LAYERS_FN(js_layers_cadence) {
    (void)argc; (void)argv; (void)this_val;
    Runner *r = runner(ctx);
    int cadence = r->layers ? layer_engine_cadence(r->layers) : berrry_layers_cadence(r);
    return JS_NewString(ctx, cadence == LAYER_CADENCE_INK ? "ink" : "vsync");
}

/* stats(): the Android fields, cadence and damage included. Reading it does
 * not create the engine. */
LAYERS_FN(js_layers_stats) {
    (void)argc; (void)argv; (void)this_val;
    Runner *r = runner(ctx);
    LayerEngine *e = r->layers;
    JSValue out = JS_NewObject(ctx);
    set_int(ctx, out, "count", e ? layer_engine_count(e) : 0);
    set_int(ctx, out, "capacity", layer_engine_capacity());
    int texture_ids = 0;
    set_int(ctx, out, "textures", e ? layer_engine_texture_count(e, &texture_ids) : 0);
    set_int(ctx, out, "textureIds", texture_ids);
    JS_SetPropertyStr(ctx, out, "animating", JS_NewBool(ctx, e ? layer_engine_needs_frame(e) : 0));
    set_num(ctx, out, "fps", e ? layer_engine_fps(e) : 0);
    set_num(ctx, out, "p95Ms", e ? layer_engine_p95_ms(e) : 0);
    set_num(ctx, out, "worstMs", e ? layer_engine_worst_ms(e) : 0);
    JS_SetPropertyStr(ctx, out, "gpu", JS_NewBool(ctx, gpu_ready(r, e)));
    set_int(ctx, out, "activeAnimations", e ? layer_engine_active_anims(e) : 0);
    set_int(ctx, out, "drawCalls", e ? layer_engine_draw_calls(e) : 0);
    set_int(ctx, out, "instanceBatches", e ? layer_engine_instance_batches(e) : 0);
    set_int(ctx, out, "instances", e ? layer_engine_instances(e) : 0);
    set_int(ctx, out, "presentFps", e ? layer_engine_present_fps(e) : 0);
    set_int(ctx, out, "animateFps", e ? layer_engine_animate_fps(e) : 0);
    set_int(ctx, out, "updateHz", e ? layer_engine_update_hz(e) : 0);
    int cadence = e ? layer_engine_cadence(e) : berrry_layers_cadence(r);
    JS_SetPropertyStr(ctx, out, "cadence",
                      JS_NewString(ctx, cadence == LAYER_CADENCE_INK ? "ink" : "vsync"));
    /* Which compositor drew the last frame: "cpu" (software, into base) or
     * "host" (BerrryHost.layers_present, e.g. Core Animation; the host may
     * name it, bare metal's Voodoo says "voodoo"). Android has no such
     * field; its "gpu" flag answers the same question there. */
    const char *external = berrry_engine_host()->compositor_name;
    JS_SetPropertyStr(ctx, out, "compositor",
                      JS_NewString(ctx, r->layers_external ? (external ? external : "host") : "cpu"));
    int damage[4];
    if (e && layer_engine_damage(e, damage)) {
        JSValue rect = JS_NewObject(ctx);
        set_int(ctx, rect, "x", damage[0]);
        set_int(ctx, rect, "y", damage[1]);
        set_int(ctx, rect, "w", damage[2]);
        set_int(ctx, rect, "h", damage[3]);
        JS_SetPropertyStr(ctx, out, "damage", rect);
    } else {
        JS_SetPropertyStr(ctx, out, "damage", JS_NULL);
    }
    return out;
}

/* Threaded hosts: each env.layers call runs under the engine lock. */
static JSValue layers_locked_call(JSContext *ctx, JSValueConst this_val, int argc,
                                  JSValueConst *argv, int magic, JSValue *data) {
    (void)magic;
    int64_t p = 0;
    JS_ToInt64(ctx, &p, data[0]);
    JSCFunction *fn = (JSCFunction *)(intptr_t)p;
    layers_lock();
    /* An engine the call itself creates is not shared yet. */
    LayerEngine *e = g_layers_runner ? g_layers_runner->layers : NULL;
    app_enter(e);
    JSValue ret = fn(ctx, this_val, argc, argv);
    app_leave(e);
    layers_unlock();
    return ret;
}

static void put_fn(JSContext *ctx, JSValue obj, const char *name, JSCFunction *fn, int len) {
    /* paint() runs a JS callback: it locks around its engine calls itself. */
    if (fn == js_layers_paint) {
        JS_SetPropertyStr(ctx, obj, name, JS_NewCFunction(ctx, fn, name, len));
        return;
    }
    JSValue data = JS_NewInt64(ctx, (int64_t)(intptr_t)fn);
    JS_SetPropertyStr(ctx, obj, name, JS_NewCFunctionData(ctx, layers_locked_call, len, 0, 1, &data));
    JS_FreeValue(ctx, data);
}

void install_env_layers(JSContext *ctx, Runner *r, JSValue env) {
    (void)r;
    JSValue layers = JS_NewObject(ctx);
    put_fn(ctx, layers, "buffer", js_layers_buffer, 0);
    put_fn(ctx, layers, "slot", js_layers_slot, 1);
    put_fn(ctx, layers, "commit", js_layers_commit, 1);
    put_fn(ctx, layers, "configure", js_layers_configure, 2);
    put_fn(ctx, layers, "texture", js_layers_texture, 3);
    put_fn(ctx, layers, "useTexture", js_layers_use_texture, 2);
    put_fn(ctx, layers, "paint", js_layers_paint, 4);
    put_fn(ctx, layers, "upload", js_layers_upload, 1);
    put_fn(ctx, layers, "freeTexture", js_layers_free_texture, 1);
    put_fn(ctx, layers, "card", js_layers_card, 2);
    put_fn(ctx, layers, "grid", js_layers_grid, 3);
    put_fn(ctx, layers, "to", js_layers_to, 2);
    put_fn(ctx, layers, "present", js_layers_present, 1);
    put_fn(ctx, layers, "swipe", js_layers_swipe, 6);
    put_fn(ctx, layers, "swipeReveal", js_layers_swipe_reveal, 1);
    put_fn(ctx, layers, "swipeEnd", js_layers_swipe_end, 1);
    put_fn(ctx, layers, "swipeArm", js_layers_swipe_arm, 4);
    put_fn(ctx, layers, "swipeResult", js_layers_swipe_result_fn, 0);
    put_fn(ctx, layers, "swipeBand", js_layers_swipe_band, 4);
    put_fn(ctx, layers, "track", js_layers_track, 1);
    put_fn(ctx, layers, "trackState", js_layers_track_state, 0);
    put_fn(ctx, layers, "trackRebase", js_layers_track_rebase, 3);
    put_fn(ctx, layers, "swipeHeader", js_layers_swipe_header, 4);
    put_fn(ctx, layers, "swipeMove", js_layers_swipe_move, 9);
    put_fn(ctx, layers, "discard", js_layers_discard, 1);
    put_fn(ctx, layers, "keep", js_layers_keep, 1);
    put_fn(ctx, layers, "clear", js_layers_clear, 0);
    put_fn(ctx, layers, "stats", js_layers_stats, 0);
    put_fn(ctx, layers, "debugHit", js_layers_debug_hit, 3);
    put_fn(ctx, layers, "cadence", js_layers_cadence, 0);
    put_fn(ctx, layers, "settling", js_layers_settling, 0);
    put_fn(ctx, layers, "whenIdle", js_layers_when_idle, 0);
    JSValue gl = JS_NewObject(ctx);
    put_fn(ctx, gl, "createBuffer", js_gl_create_buffer, 1);
    put_fn(ctx, gl, "createProgram", js_gl_create_program, 2);
    put_fn(ctx, gl, "createSurface", js_gl_create_surface, 2);
    put_fn(ctx, gl, "createIndexBuffer", js_gl_create_index_buffer, 1);
    put_fn(ctx, gl, "updateBuffer", js_gl_update_buffer, 2);
    put_fn(ctx, gl, "uniform", js_gl_uniform, 2);
    put_fn(ctx, gl, "attrib", js_gl_attrib, 2);
    put_fn(ctx, gl, "buffer", js_gl_buffer, 0);
    put_fn(ctx, gl, "commit", js_gl_commit, 1);
    put_fn(ctx, gl, "repeat", js_gl_repeat, 1);
    JS_SetPropertyStr(ctx, layers, "gl", gl);
    /* swipeReveal(dir, pageKey) names an env.layer page of this widget. */
    JS_SetPropertyStr(ctx, layers, "_env", JS_DupValue(ctx, env));
    JS_SetPropertyStr(ctx, env, "layers", layers);
}

void layers_bind_ctx(JSContext *ctx, JSValueConst env_obj, JSValueConst ctx_obj) {
    JSValue layers = JS_GetPropertyStr(ctx, env_obj, "layers");
    if (JS_IsObject(layers)) JS_SetPropertyStr(ctx, layers, "_ctx", JS_DupValue(ctx, ctx_obj));
    JS_FreeValue(ctx, layers);
}

/* ---- frames --------------------------------------------------------------- */

static int ensure_items(Runner *r, int want) {
    if (want <= r->layer_items_cap) return 1;
    int cap = r->layer_items_cap ? r->layer_items_cap : 64;
    while (cap < want) cap *= 2;
    LayerSceneItem *items = (LayerSceneItem *)realloc(r->layer_items, (size_t)cap * sizeof(*items));
    if (!items) return 0;
    r->layer_items = items;
    r->layer_items_cap = cap;
    return 1;
}

/* Take the host compositor's layers down; the next software composite must
 * repaint everything, since base held no layer pixels meanwhile. */
static void external_off(Runner *r) {
    if (!r->layers_external) return;
    const BerrryHost *host = berrry_engine_host();
    if (host->layers_present) host_present(r, NULL, 0);
    r->layers_external = 0;
    if (r->layers) layer_engine_damage_all(r->layers);
}

/* Hand the scene to the host. 1 = shown there, base holds no layers. */
static int present_external(Runner *r) {
    LayerEngine *e = r->layers;
    int n = layer_engine_scene(e, NULL, 0);
    if (n < 0 || !ensure_items(r, n > 0 ? n : 1)) return 0;
    n = layer_engine_scene(e, r->layer_items, r->layer_items_cap);
    if (n < 0) return 0;
    if (!host_present(r, r->layer_items, n)) return 0;
    r->layers_external = 1;
    return 1;
}

static int layers_native(Runner *r) {
    const BerrryHost *host = berrry_engine_host();
    return host->layers_native && host->layers_native(r);
}

static void frame_begin_held(Runner *r) {
    g_layers_in_frame = 1;
    /* A JS frame can change any pixel: the diff must scan everything, which
     * also covers a layer frame whose hint was not consumed yet. */
    if (r) r->damage_hint_valid = 0;
    LayerEngine *e = r ? r->layers : NULL;
    if (!e) return;
    layers_sync_fb(r);
    /* Software frames baked the layers into base: start JS from the
     * layer-free copy, so a widget that does not repaint everything never
     * leaves an old layer's pixels behind (Android: restore_base). */
    if (!r->layers_external && !layers_native(r)) { PERF_T0(); layer_engine_restore_base(e); PERF_T1(); }
    layer_engine_begin_render(e);
}

static void frame_end_held(Runner *r) {
    g_layers_in_frame = 0;
    LayerEngine *e = r ? r->layers : NULL;
    if (!e) return;
    layer_engine_end_render(e);
    layers_sync_fb(r);
    long long now = monotonic_ms();
    r->layers_last_frame_ms = now;
    if (layers_native(r)) return;
    const BerrryHost *host = berrry_engine_host();
    if (host->layers_present) {
        int count = layer_engine_capture(e, now);
        if (count == 0) {
            /* Nothing retained: base is the whole frame. */
            if (r->layers_external) {
                host_present(r, NULL, 0);
                r->layers_external = 0;
            }
            return;
        }
        if (present_external(r)) return;
        external_off(r);
    }
    PERF_T0();
    layer_engine_capture_and_composite(e, now);
    PERF_T1();
}

struct LayerEngine *berrry_layers_engine(Runner *r) { return layers_get(r); }

/* A nav push/pop as a page slide: the screen on display is the swipe's
 * outgoing snapshot, the route change renders the incoming screen, and the
 * engine settles the pair in C (layer_engine_swipe_end), so a transition
 * costs one JS render like a cut does. VSYNC only: an e-ink panel would
 * show every intermediate frame as a smeared refresh. */
static int nav_transition_held(Runner *r, int direction) {
    if (!r || !direction || !r->base || r->width <= 0 || r->height <= 0) return 0;
    if (berrry_layers_cadence(r) != LAYER_CADENCE_VSYNC) return 0;
    const char *ev = getenv("BERRRY_NAV_SLIDE");
    if (ev && !strcmp(ev, "0")) return 0;
    LayerEngine *e = layers_get(r);
    if (!e || layer_engine_settling(e)) return 0;
    int started = 0;
    long long now = monotonic_ms();
    int locked = lock_outside_frame(e);
    /* The snapshot is read from the framebuffer. A host compositor (iOS Core
     * Animation) holds the layers elsewhere: bake them in first so the
     * outgoing screen keeps its cards while it slides. */
    if (r->layers_external) {
        layers_sync_fb(r);
        layer_engine_capture_and_composite(e, now);
    }
    PERF_T0();
    if (layer_engine_swipe(e, 0, 0, r->height, now, 0, now)) {
        if (r->layers_external ? layer_engine_swipe_reveal_composited(e, direction)
                               : layer_engine_swipe_reveal(e, direction)) {
            layer_engine_swipe_end(e, direction, now);
            started = 1;
        } else
            layer_engine_swipe_end(e, 0, now);
    }
    PERF_T1();
    if (locked) app_leave(e);
    return started;
}

int berrry_capture_screen_pixels(Runner *r, uint32_t **out_pixels, int *out_w, int *out_h) {
    if (!r || !r->base || r->width <= 0 || r->height <= 0 || !out_pixels) return 0;
    size_t npix = (size_t)r->width * (size_t)r->height;
    uint32_t *copy = (uint32_t *)malloc(npix * sizeof(uint32_t));
    if (!copy) return 0;
    if (r->layers_external && r->layers) {
        uint32_t *saved = (uint32_t *)malloc(npix * sizeof(uint32_t));
        if (!saved) { free(copy); return 0; }
        memcpy(saved, r->base, npix * sizeof(uint32_t));
        LayerEngine *e = r->layers;
        layers_lock();
        int locked = lock_outside_frame(e);
        layers_sync_fb(r);
        layer_engine_bake_cards(e, berrry_engine_host()->app_gl_read);
        /* Copy out and put the widget frame back before the lock is given
         * up, so no other thread ever sees r->base holding the baked cards. */
        memcpy(copy, r->base, npix * sizeof(uint32_t));
        memcpy(r->base, saved, npix * sizeof(uint32_t));
        if (locked) app_leave(e);
        layers_unlock();
        free(saved);
    } else {
        memcpy(copy, r->base, npix * sizeof(uint32_t));
    }
    *out_pixels = copy;
    if (out_w) *out_w = r->width;
    if (out_h) *out_h = r->height;
    return 1;
}

static int wait_ms_held(Runner *r) {
    LayerEngine *e = r ? r->layers : NULL;
    if (!e) return -1;
    if (layer_engine_take_repaint(e)) r->pending_render = 1;
    if (layers_native(r)) return -1;
    /* Threaded: while the host presents, its display thread runs the clock. */
    if (g_layers_threaded && g_software_pending) return 0;
    if (g_layers_threaded && r->layers_external) return -1;
    if (!layer_engine_needs_frame(e)) return -1;
    if (layer_engine_cadence(e) == LAYER_CADENCE_INK && r->layers_ink_ms > 0) {
        long long due = r->layers_last_frame_ms + r->layers_ink_ms - monotonic_ms();
        return due > 0 ? (int)due : 0;
    }
    return 0;
}

static int frame_held(Runner *r) {
    LayerEngine *e = r ? r->layers : NULL;
    if (!e || layers_native(r)) return 0;
    if (g_layers_threaded && g_software_pending) {
        /* The host could not express this scene: composite it here. */
        g_software_pending = 0;
        if (getenv("BERRRY_TRACE_FRAMES")) printf("layers_software_frame\n");
        external_off(r);
    }
    layers_sync_fb(r);
    long long now = monotonic_ms();
    r->layers_last_frame_ms = now;
    const BerrryHost *host = berrry_engine_host();
    if (host->layers_present) {
        int was_external = r->layers_external;
        if (!layer_engine_advance(e, now) && was_external) return 0;
        if (present_external(r)) {
            /* Coming from software frames, base still shows baked layers. */
            if (!was_external) {
                layer_engine_restore_base(e);
                r->drew_anything = 1;
                return 1;
            }
            return 0;
        }
        external_off(r);
    }
    PERF_T0();
    int composed = layer_engine_animate_and_composite(e, now);
    PERF_T1();
    if (!composed) return 0;
    int d[4];
    if (layer_engine_damage(e, d)) {
        int x1 = d[0] + d[2], y1 = d[1] + d[3];
        if (r->damage_hint_valid) {
            /* Not yet diffed (the panel worker was busy): keep the union. */
            if (r->damage_hint[0] < d[0]) d[0] = r->damage_hint[0];
            if (r->damage_hint[1] < d[1]) d[1] = r->damage_hint[1];
            if (r->damage_hint[2] > x1) x1 = r->damage_hint[2];
            if (r->damage_hint[3] > y1) y1 = r->damage_hint[3];
        }
        r->damage_hint[0] = d[0];
        r->damage_hint[1] = d[1];
        r->damage_hint[2] = x1;
        r->damage_hint[3] = y1;
        r->damage_hint_valid = 1;
    } else {
        /* Changed pixels but no rect: diff everything. */
        r->damage_hint_valid = 0;
    }
    r->drew_anything = 1;
    return 1;
}

static int hit_held(Runner *r, int x, int y, const char **hit, const char **owner) {
    static char hit_buf[HIT_ID_LEN];
    static char owner_buf[OWNER_ID_LEN];
    if (!r || !r->layers) return 0;
    if (!layer_engine_hit_test(r->layers, x, y, hit_buf, sizeof(hit_buf),
                               owner_buf, sizeof(owner_buf)) || !hit_buf[0])
        return 0;
    if (hit) *hit = hit_buf;
    if (owner) *owner = owner_buf;
    return 1;
}

static void reset_held(Runner *r) {
    if (!r) return;
    if (r->layers_external) {
        const BerrryHost *host = berrry_engine_host();
        if (host->layers_present) host_present(r, NULL, 0);
        r->layers_external = 0;
    }
    if (r->layers) {
        layer_engine_destroy(r->layers);
        r->layers = NULL;
    }
}

void layers_frame_begin(Runner *r) { layers_lock(); frame_begin_held(r); layers_unlock(); }
void layers_frame_end(Runner *r) { layers_lock(); frame_end_held(r); layers_unlock(); }
void layers_reset(Runner *r) { layers_lock(); reset_held(r); layers_unlock(); }

int layers_nav_transition(Runner *r, int direction) {
    layers_lock();
    int started = nav_transition_held(r, direction);
    layers_unlock();
    return started;
}

int berrry_layers_wait_ms(Runner *r) {
    layers_lock();
    int ms = wait_ms_held(r);
    layers_unlock();
    return ms;
}

/* Any thread, never blocks on the engine: the host's input thread posts each
 * primary-finger touch before it queues it for JS. */
int berrry_layers_touch(int phase, int x, int y) {
    return layer_touch_post(phase, x, y, monotonic_ms());
}

void berrry_layers_pinch(int phase, int x, int y, double scale) {
    layer_pinch_post(phase, x, y, (float)scale, monotonic_ms());
}

/* JS thread, after the input pass for that gesture's UP or cancel. */
void berrry_layers_touch_handled(int gesture) {
    layer_touch_handled(gesture);
}

void berrry_layers_set_trace(void (*trace)(const char *msg)) {
    layer_engine_set_trace(trace);
}

int berrry_layers_frame(Runner *r) {
    layers_lock();
    int drew = frame_held(r);
    layers_unlock();
    return drew;
}

/* The overlay keyboard (render_keyboard_overlay) draws into the base like any
 * widget, which would leave it under every retained card. Each frame it shows,
 * its rect is copied into one texture and declared as a card on top; a frame
 * that does not declare it lets the card lapse like any other. */
void layers_lift_base_rect(Runner *r, int x, int y, int w, int h) {
    static int tex_id;
    if (!r || !r->base || w <= 0 || h <= 0 || x < 0 || y < 0 ||
        x + w > r->width || y + h > r->height)
        return;
    layers_lock();
    LayerEngine *e = r->layers;
    app_enter(e);
    /* Nothing retained: the base is the whole frame and already on top. */
    if (!e || layer_engine_count(e) == 0) { app_leave(e); layers_unlock(); return; }
    uint32_t *px = (uint32_t *)malloc((size_t)w * h * sizeof(uint32_t));
    if (!px) { layers_unlock(); return; }
    copy_rect_out(r, px, x, y, w, h);
    size_t bytes = (size_t)w * h * 4;
    tex_id = tex_id && layer_engine_texture_valid(e, tex_id)
           ? layer_engine_texture_update_rgba(e, tex_id, w, h, px, bytes)
           : layer_engine_texture_rgba(e, w, h, px, bytes);
    free(px);
    LayerCardSpec card;
    memset(&card, 0, sizeof(card));
    card.w = w; card.h = h;
    card.z = 1 << 20;
    card.fill = card.border = 0xFFFFFFFFu;
    card.route_owner = "";
    LayerTarget at;
    memset(&at, 0, sizeof(at));
    at.cx = x + w * .5f; at.cy = y + h * .5f;
    at.scale = 1; at.opacity = 1;
    at.mask = at.seed_mask = LAYER_CX | LAYER_CY | LAYER_SCALE | LAYER_ROTATION | LAYER_OPACITY;
    if (tex_id && layer_engine_card(e, "#keyboard", "kbd", &card, &at))
        layer_engine_set_texture(e, "#keyboard", "kbd", tex_id);
    app_leave(e);
    layers_unlock();
}

int layers_hit(Runner *r, int x, int y, const char **hit, const char **owner) {
    /* The keyboard sits above every layer: its own zones answer there. */
    if (r && r->kbd_overlay_valid && x >= r->kbd_overlay[0] && y >= r->kbd_overlay[1] &&
        x < r->kbd_overlay[0] + r->kbd_overlay[2] && y < r->kbd_overlay[1] + r->kbd_overlay[3])
        return 0;
    layers_lock();
    int found = hit_held(r, x, y, hit, owner);
    layers_unlock();
    return found;
}

/* Threaded hosts, on the display thread: advance the clock and hand the scene
 * to `present` while the JS thread may be running anything (a render, GC).
 * 1 = presented, 0 = nothing to show, -1 = the scene needs the software
 * compositor, which the JS thread runs on its next tick. present returning 0
 * keeps the scene pending (its pixels are not committed yet). */
int berrry_layers_host_frame(Runner *r, int (*present)(const LayerSceneItem *items, int count),
                             int *animating) {
    static LayerSceneItem *items;
    static int cap;
    if (animating) *animating = 0;
    if (!g_layers_threaded || !r || !present) return 0;
    /* Never wait long here: the JS thread holds the lock through a software
     * composite (frame end, a nav slide's snapshot), which took 50ms+ on an
     * iPad; skip this vsync then and ask for the next one. But the app-GL
     * thread ticks on the same vsync and holds the lock ~0.5ms to run its
     * batch: skipping on that contention dropped 59 of 60 frames, so wait out
     * a short hold (up to 2ms) before giving up. */
    int locked = pthread_mutex_trylock(&g_layers_mutex) == 0;
    for (int spin = 0; !locked && spin < 20; spin++) {
        struct timespec ts = { 0, 100000 };
        nanosleep(&ts, NULL);
        locked = pthread_mutex_trylock(&g_layers_mutex) == 0;
    }
    if (!locked) {
        if (animating) *animating = 1;
        return 0;
    }
    int shown = 0;
    if (g_takedown_pending) {
        g_takedown_pending = 0;
        present(NULL, 0);
        shown = 1;
    }
    LayerEngine *e = r->layers;
    /* The display link watches the touch mailbox for a drag in a pager band
     * (layer_engine_swipe_poll), so it starts without the JS thread. */
    if (e && r->layers_external) {
        layer_engine_swipe_needs_scene(e, 1);
        layer_engine_swipe_poll(e, monotonic_ms());
    }
    if (e && r->layers_external && !g_software_pending &&
        (g_scene_pending || layer_engine_needs_frame(e))) {
        if (animating) *animating = 1;
        layer_engine_advance(e, monotonic_ms());
        int n = layer_engine_scene(e, NULL, 0);
        if (n >= 0 && n > cap) {
            int want = cap ? cap : 64;
            while (want < n) want *= 2;
            LayerSceneItem *grown = (LayerSceneItem *)realloc(items, (size_t)want * sizeof(*items));
            if (grown) { items = grown; cap = want; }
            else n = -1;
        }
        if (n >= 0) n = layer_engine_scene(e, items, cap);
        if (n < 0) {
            g_software_pending = 1;
            shown = -1;
        } else if (present(items, n)) {
            g_scene_pending = 0;
            shown = 1;
        }
    }
    pthread_mutex_unlock(&g_layers_mutex);
    return shown;
}

/* The JS thread's view of the base the presenter reads (see the iOS host). */
unsigned berrry_layers_base_version(Runner *r) {
    layers_lock();
    unsigned v = r && r->layers ? layer_engine_base_version(r->layers) : 0;
    layers_unlock();
    return v;
}

void layers_shutdown(Runner *r) {
    if (!r) return;
    layers_reset(r);
    free(r->layer_font);
    r->layer_font = NULL;
    free(r->layer_items);
    r->layer_items = NULL;
    r->layer_items_cap = 0;
    if (g_layers_runner == r) g_layers_runner = NULL;
    page_layers_flush(r);
    free(r->page_store);
    r->page_store = NULL;
}
