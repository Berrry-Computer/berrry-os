/* engine/trace.c -- conformance switches: what a run did, written down so the
 * web host (or any other host) can be diffed against this engine
 * (docs/web-conformance.md, hosts/web/conform/README.md for the file formats).
 *
 * Host-neutral and off by default; each one is an env var read once:
 *   BERRRY_CONFORM=1          evaluate tools/conform/determinism_prelude.js
 *                             before the stdlib: Date from the virtual clock,
 *                             a seeded Math.random. BERRRY_CONFORM_SEED and
 *                             BERRRY_CONFORM_START (epoch ms) feed it.
 *   BERRRY_TRACE_CALLS=path   wrap every function on ctx and env (and their
 *                             member objects: env.fs, env.layers, ...) in one
 *                             trampoline that appends a JSON line per call:
 *                             frame, sequence, depth, name, args, return
 *                             (line format: tools/conform/trace_format.js).
 *   BERRRY_DUMP_ZONES=path    after every JS frame, the hit zones (id, rect,
 *                             owner) and keyboard focus, one JSON line per
 *                             frame whose list changed.
 *   BERRRY_DUMP_SCENE=path    after every JS frame, the retained layer scene
 *                             (key, owner, hit, z, rect, anchor, matrix,
 *                             opacity, clip, parent, texture version), one
 *                             JSON line per frame whose scene changed.
 *   BERRRY_TRACE_FILES=1|path every env.fs / image path the engine resolves,
 *                             as JSON lines (1 = stderr).
 *
 * The virtual clock (g_berrry_vclock_ms in util.c) is turned on only by a
 * host's timeline loop (berrry_vclock_start): a scripted run that waits on the
 * wall clock must not freeze. Off, every switch costs one branch. */
#include "engine.h"
#include "conform_js.h"
#include "layers/layer_internal.h"

static int g_inited;
static int g_conform;
static FILE *g_calls;
static FILE *g_zones;
static FILE *g_scene;
static FILE *g_files;
static int g_frame;
static long long g_seq;
static int g_depth;
static int g_suspend;
static long long g_clock_origin;   /* monotonic ms the prelude counts from */
static char *g_last_zones;
static char *g_last_scene;

#define VCLOCK_BASE_MS 10000000LL

static FILE *open_trace(const char *var) {
    const char *p = getenv(var);
    if (!p || !*p) return NULL;
    FILE *f = fopen(p, "w");
    if (!f) fprintf(stderr, "trace: cannot open %s=%s\n", var, p);
    return f;
}

static void trace_atexit(void) { berrry_trace_close(); }

void berrry_trace_init(void) {
    if (g_inited) return;
    g_inited = 1;
    const char *c = getenv("BERRRY_CONFORM");
    g_conform = c && *c && strcmp(c, "0") != 0;
    g_calls = open_trace("BERRRY_TRACE_CALLS");
    g_zones = open_trace("BERRRY_DUMP_ZONES");
    g_scene = open_trace("BERRRY_DUMP_SCENE");
    const char *tf = getenv("BERRRY_TRACE_FILES");
    if (tf && *tf && strcmp(tf, "0") != 0) {
        g_files = strcmp(tf, "1") == 0 ? stderr : fopen(tf, "w");
    }
    if (g_calls || g_zones || g_scene || (g_files && g_files != stderr)) atexit(trace_atexit);
}

void berrry_trace_close(void) {
    if (g_calls) { fclose(g_calls); g_calls = NULL; }
    if (g_zones) { fclose(g_zones); g_zones = NULL; }
    if (g_scene) { fclose(g_scene); g_scene = NULL; }
    if (g_files && g_files != stderr) fclose(g_files);
    g_files = NULL;
    free(g_last_zones); g_last_zones = NULL;
    free(g_last_scene); g_last_scene = NULL;
}

int berrry_trace_frame(void) { return g_frame; }
void berrry_trace_suspend(int on) { g_suspend += on ? 1 : -1; if (g_suspend < 0) g_suspend = 0; }

/* ---- virtual clock ---------------------------------------------------- */

void berrry_vclock_start(void) {
    if (g_berrry_vclock_ms < 0) g_berrry_vclock_ms = VCLOCK_BASE_MS;
}
void berrry_vclock_set(long long rel_ms) {
    if (rel_ms < 0) rel_ms = 0;
    g_berrry_vclock_ms = VCLOCK_BASE_MS + rel_ms;
}
long long berrry_vclock_rel(void) {
    return g_berrry_vclock_ms >= 0 ? g_berrry_vclock_ms - VCLOCK_BASE_MS : -1;
}

/* ---- JSON helpers ------------------------------------------------------- */

typedef struct { char *s; size_t n, cap; } Buf;

static void buf_put(Buf *b, const char *s, size_t n) {
    if (b->n + n + 1 > b->cap) {
        size_t cap = b->cap ? b->cap * 2 : 1024;
        while (cap < b->n + n + 1) cap *= 2;
        char *p = realloc(b->s, cap);
        if (!p) return;
        b->s = p; b->cap = cap;
    }
    memcpy(b->s + b->n, s, n);
    b->n += n;
    b->s[b->n] = '\0';
}
static void buf_str(Buf *b, const char *s) { buf_put(b, s, strlen(s)); }
static void buf_fmt(Buf *b, const char *fmt, ...) {
    char tmp[256];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(tmp, sizeof(tmp), fmt, ap);
    va_end(ap);
    if (n > 0) buf_put(b, tmp, (size_t)(n < (int)sizeof(tmp) ? n : (int)sizeof(tmp) - 1));
}
static void buf_json_str(Buf *b, const char *s) {
    buf_put(b, "\"", 1);
    for (const unsigned char *p = (const unsigned char *)(s ? s : ""); *p; p++) {
        if (*p == '"' || *p == '\\') { char e[2] = {'\\', (char)*p}; buf_put(b, e, 2); }
        else if (*p < 0x20) buf_fmt(b, "\\u%04x", *p);
        else buf_put(b, (const char *)p, 1);
    }
    buf_put(b, "\"", 1);
}
/* Floats as the shortest of %.6g that JSON accepts; ints exactly. */
static void buf_num(Buf *b, double v) {
    if (!isfinite(v)) { buf_str(b, "null"); return; }
    if (v == (double)(long long)v && fabs(v) < 9e15) { buf_fmt(b, "%lld", (long long)v); return; }
    buf_fmt(b, "%.6g", v);
}

/* Write line (dedup: only when it differs from the last one written). */
static void write_changed(FILE *f, char **last, Buf *body, int frame) {
    if (!f || !body->s) return;
    if (*last && strcmp(*last, body->s) == 0) return;
    free(*last);
    *last = strdup(body->s);
    fprintf(f, "{\"f\":%d,%s}\n", frame, body->s);
}

/* ---- BERRRY_CONFORM ------------------------------------------------------ */

int berrry_conform_on(void) {
    berrry_trace_init();
    return g_conform;
}

/* Epoch ms of the run's virtual clock (what Date.now() returns to JS). */
long long berrry_conform_now_ms(void) {
    const char *start = getenv("BERRRY_CONFORM_START");
    long long base = start && *start ? atoll(start) : 1780000000000LL;
    return base + (monotonic_ms() - g_clock_origin);
}

static JSValue js_conform_clock(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    return JS_NewInt64(ctx, monotonic_ms() - g_clock_origin);
}

static int eval_src(JSContext *ctx, const char *src, const char *name) {
    JSValue v = JS_Eval(ctx, src, strlen(src), name, JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(v)) {
        dump_exception(ctx);
        return -1;
    }
    JS_FreeValue(ctx, v);
    return 0;
}

int berrry_conform_install(JSContext *ctx) {
    berrry_trace_init();
    int rc = 0;
    if (g_calls) rc |= eval_src(ctx, BERRRY_TRACE_FORMAT_JS, "<trace_format.js>");
    if (!g_conform) return rc;
    /* The run's clock counts from the virtual origin when a timeline drives
     * it, else from now (Date still starts at BERRRY_CONFORM_START). */
    g_clock_origin = g_berrry_vclock_ms >= 0 ? VCLOCK_BASE_MS : monotonic_ms();
    const char *seed = getenv("BERRRY_CONFORM_SEED");
    const char *start = getenv("BERRRY_CONFORM_START");
    char cfg[256];
    snprintf(cfg, sizeof(cfg), "globalThis.__berrryConform={seed:%lld,start:%lld};",
             seed && *seed ? atoll(seed) : 1LL,
             start && *start ? atoll(start) : 1780000000000LL);
    JSValue global = JS_GetGlobalObject(ctx);
    JS_SetPropertyStr(ctx, global, "__berrryClockMs",
                      JS_NewCFunction(ctx, js_conform_clock, "__berrryClockMs", 0));
    JS_FreeValue(ctx, global);
    rc |= eval_src(ctx, cfg, "<conform-cfg>");
    rc |= eval_src(ctx, BERRRY_CONFORM_PRELUDE_JS, "<determinism_prelude.js>");
    return rc;
}

/* ---- BERRRY_TRACE_CALLS --------------------------------------------------- */

/* data[0] = the original function, data[1] = its path ("ctx.fillText"). */
static JSValue trace_tramp(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv,
                           int magic, JSValue *data) {
    (void)magic;
    if (!g_calls || g_suspend) return JS_Call(ctx, data[0], this_val, argc, argv);
    long long seq = ++g_seq;
    int depth = g_depth++;
    int frame = g_frame;
    JSValue ret = JS_Call(ctx, data[0], this_val, argc, argv);
    g_depth--;
    int threw = JS_IsException(ret);
    JSValue val = threw ? JS_GetException(ctx) : JS_DupValue(ctx, ret);

    JSValue args = JS_NewArray(ctx);
    for (int i = 0; i < argc; i++) JS_SetPropertyUint32(ctx, args, (uint32_t)i, JS_DupValue(ctx, argv[i]));
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue fmt = JS_GetPropertyStr(ctx, global, "__berrryTraceLine");
    JS_FreeValue(ctx, global);
    if (JS_IsFunction(ctx, fmt)) {
        JSValue a[7] = {
            JS_NewInt32(ctx, frame), JS_NewInt64(ctx, seq), JS_NewInt32(ctx, depth),
            JS_DupValue(ctx, data[1]), args, JS_DupValue(ctx, val), JS_NewBool(ctx, threw)
        };
        JSValue line = JS_Call(ctx, fmt, JS_UNDEFINED, 7, a);
        for (int i = 0; i < 7; i++) JS_FreeValue(ctx, a[i]);
        args = JS_UNDEFINED;
        if (JS_IsString(line)) {
            const char *s = JS_ToCString(ctx, line);
            if (s) { fputs(s, g_calls); fputc('\n', g_calls); JS_FreeCString(ctx, s); }
        } else if (JS_IsException(line)) {
            JSValue ex = JS_GetException(ctx);
            JS_FreeValue(ctx, ex);
            const char *n = JS_ToCString(ctx, data[1]);
            fprintf(g_calls, "{\"f\":%d,\"i\":%lld,\"d\":%d,\"fn\":\"%s\",\"err\":\"trace\"}\n",
                    frame, seq, depth, n ? n : "?");
            if (n) JS_FreeCString(ctx, n);
        }
        JS_FreeValue(ctx, line);
    }
    JS_FreeValue(ctx, args);
    JS_FreeValue(ctx, fmt);
    if (threw) return JS_Throw(ctx, val);
    JS_FreeValue(ctx, val);
    return ret;
}

/* Members whose values are data, not API: never walked (their contents
 * change under the widget, and functions never live there). */
static int skip_member(const char *name) {
    static const char *const data_members[] = {
        "state", "params", "input", "system", "screen", "metrics", "capabilities", NULL
    };
    if (!name || name[0] == '_') return 1;
    for (int i = 0; data_members[i]; i++)
        if (strcmp(name, data_members[i]) == 0) return 1;
    return 0;
}

static void wrap_object(JSContext *ctx, JSValueConst obj, const char *prefix, int depth) {
    JSPropertyEnum *tab = NULL;
    uint32_t n = 0;
    if (JS_GetOwnPropertyNames(ctx, &tab, &n, obj, JS_GPN_STRING_MASK) != 0) return;
    for (uint32_t i = 0; i < n; i++) {
        const char *name = JS_AtomToCString(ctx, tab[i].atom);
        if (!name || skip_member(name)) {
            if (name) JS_FreeCString(ctx, name);
            continue;
        }
        char path[256];
        snprintf(path, sizeof(path), "%s.%s", prefix, name);
        JSValue v = JS_GetProperty(ctx, obj, tab[i].atom);
        if (JS_IsFunction(ctx, v)) {
            int len = 0;
            JSValue lv = JS_GetPropertyStr(ctx, v, "length");
            JS_ToInt32(ctx, &len, lv);
            JS_FreeValue(ctx, lv);
            JSValue data[2] = { v, JS_NewString(ctx, path) };
            JSValue w = JS_NewCFunctionData(ctx, trace_tramp, len, 0, 2, data);
            JS_FreeValue(ctx, data[1]);
            JS_DefinePropertyValueStr(ctx, w, "name", JS_NewString(ctx, name), JS_PROP_CONFIGURABLE);
            JS_SetProperty(ctx, obj, tab[i].atom, w);
        } else if (JS_IsObject(v) && !JS_IsArray(ctx, v) && depth < 3) {
            wrap_object(ctx, v, path, depth + 1);
        }
        JS_FreeValue(ctx, v);
        JS_FreeCString(ctx, name);
    }
    for (uint32_t i = 0; i < n; i++) JS_FreeAtom(ctx, tab[i].atom);
    js_free(ctx, tab);
}

void berrry_trace_wrap(JSContext *ctx, JSValueConst ctx_obj, JSValueConst env_obj) {
    berrry_trace_init();
    if (!g_calls) return;
    wrap_object(ctx, ctx_obj, "ctx", 0);
    wrap_object(ctx, env_obj, "env", 0);
}

/* ---- frames: zones + scene -------------------------------------------------- */

void berrry_trace_frame_begin(Runner *r) {
    (void)r;
    g_frame++;
}

static void dump_zones(JSContext *ctx, Runner *r) {
    Buf b = {0};
    char focus[OWNER_ID_LEN];
    focus[0] = '\0';
    kernel_str(ctx, "focusOwner", focus, sizeof(focus));
    buf_str(&b, "\"focus\":");
    if (focus[0]) buf_json_str(&b, focus); else buf_str(&b, "null");
    buf_str(&b, ",\"zones\":[");
    for (int i = 0; i < r->hit_zone_count; i++) {
        HitZone *z = &r->hit_zones[i];
        if (i) buf_str(&b, ",");
        buf_str(&b, "{\"id\":");
        buf_json_str(&b, z->id);
        buf_fmt(&b, ",\"x\":%d,\"y\":%d,\"w\":%d,\"h\":%d,\"owner\":", z->x, z->y, z->w, z->h);
        buf_json_str(&b, z->owner);
        buf_str(&b, "}");
    }
    buf_str(&b, "]");
    write_changed(g_zones, &g_last_zones, &b, g_frame);
    free(b.s);
}

static void hex_color(Buf *b, const char *key, uint32_t c) {
    /* Layer colors are 0xAABBGGRR (engine pixel order). */
    buf_fmt(b, ",\"%s\":\"#%02x%02x%02x%02x\"", key,
            c & 0xff, (c >> 8) & 0xff, (c >> 16) & 0xff, (c >> 24) & 0xff);
}

static void dump_scene(Runner *r) {
    Buf b = {0};
    buf_str(&b, "\"layers\":[");
    LayerEngine *e = r->layers;
    if (e) {
        berrry_layers_lock();
        int n = layer_order(e);
        const float *p = e->present_fields;
        for (int i = 0; i < n; i++) {
            int slot = e->order[i];
            Layer *l = &e->layers[slot];
            if (i) buf_str(&b, ",");
            buf_str(&b, "{\"key\":");
            buf_json_str(&b, l->key);
            buf_str(&b, ",\"owner\":");
            buf_json_str(&b, l->owner);
            if (l->hit[0]) { buf_str(&b, ",\"hit\":"); buf_json_str(&b, l->hit); }
            buf_fmt(&b, ",\"z\":%d", l->z);
            if (p) {
                buf_str(&b, ",\"x\":"); buf_num(&b, SOA(p, LAYER_FIELD_POS_X, slot));
                buf_str(&b, ",\"y\":"); buf_num(&b, SOA(p, LAYER_FIELD_POS_Y, slot));
                buf_str(&b, ",\"w\":"); buf_num(&b, SOA(p, LAYER_FIELD_BOUNDS_W, slot));
                buf_str(&b, ",\"h\":"); buf_num(&b, SOA(p, LAYER_FIELD_BOUNDS_H, slot));
                buf_str(&b, ",\"ax\":"); buf_num(&b, SOA(p, LAYER_FIELD_ANCHOR_X, slot));
                buf_str(&b, ",\"ay\":"); buf_num(&b, SOA(p, LAYER_FIELD_ANCHOR_Y, slot));
                int ident = 1;
                for (int k = 0; k < 16; k++) {
                    float want = (k % 5 == 0) ? 1.0f : 0.0f;
                    if (fabsf(SOA(p, LAYER_FIELD_MAT_0 + k, slot) - want) > 1e-6f) ident = 0;
                }
                if (!ident) {
                    buf_str(&b, ",\"m\":[");
                    for (int k = 0; k < 16; k++) {
                        if (k) buf_str(&b, ",");
                        buf_num(&b, SOA(p, LAYER_FIELD_MAT_0 + k, slot));
                    }
                    buf_str(&b, "]");
                }
                buf_str(&b, ",\"o\":"); buf_num(&b, SOA(p, LAYER_FIELD_OPACITY, slot));
            } else {
                buf_fmt(&b, ",\"w\":%d,\"h\":%d", l->w, l->h);
            }
            if (l->clip_enabled) {
                buf_str(&b, ",\"clip\":[");
                buf_num(&b, l->clip_x); buf_str(&b, ",");
                buf_num(&b, l->clip_y); buf_str(&b, ",");
                buf_num(&b, l->clip_w); buf_str(&b, ",");
                buf_num(&b, l->clip_h); buf_str(&b, "]");
            }
            if (l->parent_slot >= 0 && l->parent_slot < (int)LAYER_MAX_LAYERS) {
                Layer *pl = &e->layers[l->parent_slot];
                buf_str(&b, ",\"parent\":");
                buf_json_str(&b, pl->key);
            }
            if (l->radius) buf_fmt(&b, ",\"radius\":%d", l->radius);
            if (l->fill) hex_color(&b, "fill", l->fill);
            if (l->border) hex_color(&b, "border", l->border);
            if (l->label[0]) {
                buf_str(&b, ",\"label\":");
                buf_json_str(&b, l->label);
                buf_fmt(&b, ",\"font\":%d", l->font_size);
            }
            if (l->content) buf_fmt(&b, ",\"tex\":{\"w\":%d,\"h\":%d,\"v\":%u}",
                                    l->content->w, l->content->h, l->content->version);
            buf_str(&b, "}");
        }
        berrry_layers_unlock();
    }
    buf_str(&b, "]");
    write_changed(g_scene, &g_last_scene, &b, g_frame);
    free(b.s);
}

void berrry_trace_frame_end(JSContext *ctx, Runner *r) {
    if (g_zones) dump_zones(ctx, r);
    if (g_scene) dump_scene(r);
    if (g_calls) fflush(g_calls);
    if (g_zones) fflush(g_zones);
    if (g_scene) fflush(g_scene);
}

/* A host's event boundary (a timeline step): one marker line in every open
 * stream, so a reader can cut them per event. */
void berrry_trace_mark(const char *label) {
    FILE *fs[3] = { g_calls, g_zones, g_scene };
    for (int i = 0; i < 3; i++) {
        if (!fs[i]) continue;
        Buf b = {0};
        buf_fmt(&b, "{\"f\":%d,\"mark\":", g_frame);
        buf_json_str(&b, label);
        buf_str(&b, "}\n");
        fputs(b.s, fs[i]);
        free(b.s);
    }
    /* A mark separates events: the next record is always written, even if it
     * equals the last one, so each event's result is present. */
    free(g_last_zones); g_last_zones = NULL;
    free(g_last_scene); g_last_scene = NULL;
}

/* ---- BERRRY_TRACE_FILES -------------------------------------------------------- */

void berrry_trace_file(const char *op, const char *arg, const char *path) {
    if (!g_inited) berrry_trace_init();
    if (!g_files) return;
    Buf b = {0};
    buf_fmt(&b, "{\"f\":%d,\"op\":", g_frame);
    buf_json_str(&b, op);
    buf_str(&b, ",\"arg\":");
    buf_json_str(&b, arg);
    buf_str(&b, ",\"path\":");
    if (path) buf_json_str(&b, path); else buf_str(&b, "null");
    buf_str(&b, "}\n");
    fputs(b.s, g_files);
    fflush(g_files);
    free(b.s);
}
