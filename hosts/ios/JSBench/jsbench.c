/* JS engine benchmark core: Apple JavaScriptCore (public C API) vs QuickJS.
 * See jsbench.h. Both engines run the same JS (workloads.js + real Berrry
 * widget sources wrapped the way the hosts wrap CommonJS modules) and the same
 * C host stubs, so the numbers compare engine + bridge cost, not harness cost. */
#include "jsbench.h"

#ifdef __APPLE__
#include <JavaScriptCore/JavaScriptCore.h>
#include <CoreFoundation/CoreFoundation.h>
#include <dlfcn.h>
#include <mach/mach.h>
#include <mach/mach_time.h>
#else
/* Android (tools/android/js-bench-android.sh): the jsc-android libjsc.so the app ships. */
#include <JavaScriptCore/JavaScript.h>
#include <time.h>
#endif
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "quickjs.h"

/* ---------- helpers ---------- */

#ifdef __APPLE__
static double now_ms(void) {
    static mach_timebase_info_data_t tb;
    if (!tb.denom) mach_timebase_info(&tb);
    return (double)mach_absolute_time() * tb.numer / tb.denom / 1e6;
}

static long long footprint_bytes(void) {
    task_vm_info_data_t info;
    mach_msg_type_number_t count = TASK_VM_INFO_COUNT;
    if (task_info(mach_task_self(), TASK_VM_INFO, (task_info_t)&info, &count) != KERN_SUCCESS) return -1;
    return (long long)info.phys_footprint;
}

static long long footprint_peak_bytes(void) {
    task_vm_info_data_t info;
    mach_msg_type_number_t count = TASK_VM_INFO_COUNT;
    if (task_info(mach_task_self(), TASK_VM_INFO, (task_info_t)&info, &count) != KERN_SUCCESS) return -1;
    return (long long)info.ledger_phys_footprint_peak;
}

void jsbench_jit_regions(unsigned long long *tagged, unsigned long long *exec_bytes) {
    /* VM_MEMORY_JAVASCRIPT_JIT_EXECUTABLE_ALLOCATOR == 64 */
    vm_address_t addr = 0;
    unsigned long long t = 0, x = 0;
    natural_t depth = 0;
    for (int guard = 0; guard < 200000; guard++) {
        vm_size_t size = 0;
        vm_region_submap_info_data_64_t info;
        mach_msg_type_number_t cnt = VM_REGION_SUBMAP_INFO_COUNT_64;
        if (vm_region_recurse_64(mach_task_self(), &addr, &size, &depth,
                                   (vm_region_recurse_info_64_t)&info, &cnt) != KERN_SUCCESS) break;
        if (info.is_submap) { depth++; continue; }
        if (info.user_tag == 64) {
            t += size;
            if (info.protection & VM_PROT_EXECUTE) x += size;
        }
        addr += size;
    }
    if (tagged) *tagged = t;
    if (exec_bytes) *exec_bytes = x;
}

#else
static double now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec * 1e3 + ts.tv_nsec / 1e6;
}

/* Linux has no phys_footprint: report resident set (VmRSS) and its high-water
 * mark (VmHWM) from /proc/self/status. */
static long long proc_status_kb(const char *key) {
    FILE *f = fopen("/proc/self/status", "r");
    if (!f) return -1;
    char line[256];
    size_t kl = strlen(key);
    long long v = -1;
    while (fgets(line, sizeof line, f)) {
        if (!strncmp(line, key, kl) && line[kl] == ':') { v = atoll(line + kl + 1); break; }
    }
    fclose(f);
    return v;
}
static long long footprint_bytes(void) { return proc_status_kb("VmRSS") * 1024; }
static long long footprint_peak_bytes(void) { return proc_status_kb("VmHWM") * 1024; }

/* No VM tags on Linux: count anonymous executable mappings (where JSC puts its
 * JIT pool) from /proc/self/maps. tagged = all anon rwx/r-x, exec = same. */
void jsbench_jit_regions(unsigned long long *tagged, unsigned long long *exec_bytes) {
    unsigned long long x = 0;
    FILE *f = fopen("/proc/self/maps", "r");
    if (f) {
        char line[512];
        while (fgets(line, sizeof line, f)) {
            unsigned long long lo, hi;
            char perms[8] = {0};
            int off = 0;
            if (sscanf(line, "%llx-%llx %7s %*s %*s %*s%n", &lo, &hi, perms, &off) < 3) continue;
            const char *path = line + off;
            while (*path == ' ') path++;
            int anon = (*path == '\n' || *path == 0 || !strncmp(path, "[anon", 5));
            if (perms[2] == 'x' && anon) x += hi - lo;
        }
        fclose(f);
    }
    if (tagged) *tagged = x;
    if (exec_bytes) *exec_bytes = x;
}

#endif

static char *read_file(const char *dir, const char *name, size_t *len) {
    char path[2048];
    snprintf(path, sizeof path, "%s/%s", dir, name);
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    long n = ftell(f);
    fseek(f, 0, SEEK_SET);
    char *buf = malloc((size_t)n + 1);
    size_t got = fread(buf, 1, (size_t)n, f);
    fclose(f);
    buf[got] = 0;
    if (len) *len = got;
    return buf;
}

static int cmp_d(const void *a, const void *b) {
    double x = *(const double *)a, y = *(const double *)b;
    return x < y ? -1 : x > y;
}

typedef struct { char *buf; size_t sz, len; } Out;
static void outf(Out *o, const char *fmt, ...) {
    if (o->len >= o->sz) return;
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(o->buf + o->len, o->sz - o->len, fmt, ap);
    va_end(ap);
    if (n > 0) o->len += (size_t)n;
    if (o->len >= o->sz) o->len = o->sz - 1;
}

static void report(Out *o, const char *label, const char *engine, const char *wl,
                   double *s, int n, long long mem_kb, const char *extra) {
    qsort(s, (size_t)n, sizeof(double), cmp_d);
    double med = n % 2 ? s[n / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
    int i95 = (int)(0.95 * (n - 1) + 0.5);
    outf(o, "JSBENCH|%s|%s|%s|n=%d|median=%.3f|p95=%.3f|min=%.3f|mem_kb=%lld|%s\n",
         label, engine, wl, n, med, s[i95], s[0], mem_kb, extra ? extra : "");
}

/* Checksum the stubs write into so nothing is optimized away. */
static volatile double g_sink;

static unsigned parse_hex(const char *s) {
    unsigned v = 0;
    if (*s == '#') s++;
    for (; *s; s++) {
        char c = *s;
        v <<= 4;
        if (c >= '0' && c <= '9') v |= (unsigned)(c - '0');
        else if (c >= 'a' && c <= 'f') v |= (unsigned)(c - 'a' + 10);
        else if (c >= 'A' && c <= 'F') v |= (unsigned)(c - 'A' + 10);
    }
    return v;
}

/* ---------- engine abstraction ---------- */

typedef struct Eng {
    const char *name;
    int (*create)(struct Eng *);
    void (*destroy)(struct Eng *);
    /* global-scope evaluation; returns 0 ok, else fills err */
    int (*eval)(struct Eng *, const char *src, size_t len, const char *file);
    /* calls a global zero-arg function (looked up once by bind) */
    void *(*bind)(struct Eng *, const char *fn);
    int (*call)(struct Eng *, void *fn, double *ret);
    void (*unbind)(struct Eng *, void *fn);
    void (*gc)(struct Eng *);
    long long (*heap_bytes)(struct Eng *);
    char err[512];
    void *a, *b; /* engine-private */
} Eng;

/* ---------- JavaScriptCore ---------- */

static JSStringRef js_sWidth, js_sHeight;

static size_t jsc_utf8(JSContextRef ctx, JSValueRef v, char *buf, size_t cap) {
    JSStringRef s = JSValueToStringCopy(ctx, v, NULL);
    if (!s) { buf[0] = 0; return 0; }
    size_t n = JSStringGetUTF8CString(s, buf, cap);
    JSStringRelease(s);
    return n ? n - 1 : 0;
}

#define JSC_FN(name) static JSValueRef name(JSContextRef ctx, JSObjectRef fn, JSObjectRef self, \
    size_t argc, const JSValueRef argv[], JSValueRef *exc)

JSC_FN(jsc_setColor) {
    char buf[64];
    if (argc > 0) { jsc_utf8(ctx, argv[0], buf, sizeof buf); g_sink += parse_hex(buf); }
    return JSValueMakeUndefined(ctx);
}
JSC_FN(jsc_fillRect) {
    double s = 0;
    for (size_t i = 0; i < argc && i < 4; i++) s += JSValueToNumber(ctx, argv[i], NULL);
    g_sink += s;
    return JSValueMakeUndefined(ctx);
}
JSC_FN(jsc_fillText) {
    char buf[512];
    size_t n = argc > 0 ? jsc_utf8(ctx, argv[0], buf, sizeof buf) : 0;
    double x = argc > 1 ? JSValueToNumber(ctx, argv[1], NULL) : 0;
    double y = argc > 2 ? JSValueToNumber(ctx, argv[2], NULL) : 0;
    g_sink += (double)n + x + y;
    return JSValueMakeUndefined(ctx);
}
JSC_FN(jsc_measureText) {
    char buf[512];
    size_t n = argc > 0 ? jsc_utf8(ctx, argv[0], buf, sizeof buf) : 0;
    JSObjectRef o = JSObjectMake(ctx, NULL, NULL);
    JSObjectSetProperty(ctx, o, js_sWidth, JSValueMakeNumber(ctx, (double)n * 9.0), 0, NULL);
    JSObjectSetProperty(ctx, o, js_sHeight, JSValueMakeNumber(ctx, 18.0), 0, NULL);
    return o;
}
JSC_FN(jsc_hitZone) {
    char buf[128];
    double s = 0;
    for (size_t i = 0; i < argc && i < 4; i++) s += JSValueToNumber(ctx, argv[i], NULL);
    if (argc > 4) s += (double)jsc_utf8(ctx, argv[4], buf, sizeof buf);
    g_sink += s;
    return JSValueMakeUndefined(ctx);
}

static void jsc_add_fn(JSContextRef ctx, JSObjectRef obj, const char *name, JSObjectCallAsFunctionCallback cb) {
    JSStringRef n = JSStringCreateWithUTF8CString(name);
    JSObjectSetProperty(ctx, obj, n, JSObjectMakeFunctionWithCallback(ctx, n, cb), 0, NULL);
    JSStringRelease(n);
}

static int jsc_create(Eng *e) {
    if (!js_sWidth) {
        js_sWidth = JSStringCreateWithUTF8CString("width");
        js_sHeight = JSStringCreateWithUTF8CString("height");
    }
    JSGlobalContextRef ctx = JSGlobalContextCreate(NULL);
    if (!ctx) return -1;
    JSObjectRef host = JSObjectMake(ctx, NULL, NULL);
    jsc_add_fn(ctx, host, "setColor", jsc_setColor);
    jsc_add_fn(ctx, host, "fillRect", jsc_fillRect);
    jsc_add_fn(ctx, host, "fillText", jsc_fillText);
    jsc_add_fn(ctx, host, "measureText", jsc_measureText);
    jsc_add_fn(ctx, host, "hitZone", jsc_hitZone);
    JSStringRef hn = JSStringCreateWithUTF8CString("__host");
    JSObjectSetProperty(ctx, JSContextGetGlobalObject(ctx), hn, host, 0, NULL);
    JSStringRelease(hn);
    e->a = (void *)ctx;
    return 0;
}
static void jsc_destroy(Eng *e) {
    if (e->a) JSGlobalContextRelease((JSGlobalContextRef)e->a);
    e->a = NULL;
}
static void jsc_exc(Eng *e, JSValueRef exc) {
    char buf[512];
    jsc_utf8((JSContextRef)e->a, exc, buf, sizeof buf);
    snprintf(e->err, sizeof e->err, "%s", buf);
}
static int jsc_eval(Eng *e, const char *src, size_t len, const char *file) {
    (void)len;
    JSContextRef ctx = (JSContextRef)e->a;
    JSStringRef s = JSStringCreateWithUTF8CString(src);
    JSStringRef url = JSStringCreateWithUTF8CString(file);
    JSValueRef exc = NULL;
    JSEvaluateScript(ctx, s, NULL, url, 1, &exc);
    JSStringRelease(s);
    JSStringRelease(url);
    if (exc) { jsc_exc(e, exc); return -1; }
    return 0;
}
static void *jsc_bind(Eng *e, const char *fn) {
    JSContextRef ctx = (JSContextRef)e->a;
    JSStringRef n = JSStringCreateWithUTF8CString(fn);
    JSValueRef v = JSObjectGetProperty(ctx, JSContextGetGlobalObject(ctx), n, NULL);
    JSStringRelease(n);
    if (!JSValueIsObject(ctx, v)) return NULL;
    JSValueProtect(ctx, v);
    return (void *)v;
}
static int jsc_call(Eng *e, void *fn, double *ret) {
    JSContextRef ctx = (JSContextRef)e->a;
    JSValueRef exc = NULL;
    JSValueRef r = JSObjectCallAsFunction(ctx, (JSObjectRef)fn, NULL, 0, NULL, &exc);
    if (exc) { jsc_exc(e, exc); return -1; }
    if (ret) *ret = JSValueToNumber(ctx, r, NULL);
    return 0;
}
static void jsc_unbind(Eng *e, void *fn) { JSValueUnprotect((JSContextRef)e->a, (JSValueRef)fn); }
static void jsc_gc(Eng *e) { JSGarbageCollect((JSContextRef)e->a); }
/* No public heap-size API in JavaScriptCore (the JSGetMemoryUsageStatistics SPI
 * crashes when called from a plain C client on macOS 14), so JSC memory is reported
 * as process phys_footprint deltas only. */
static long long jsc_heap(Eng *e) { (void)e; return -1024; }

/* ---------- QuickJS ---------- */

static JSValue qjs_setColor(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc > 0) {
        const char *s = JS_ToCString(ctx, argv[0]);
        if (s) { g_sink += parse_hex(s); JS_FreeCString(ctx, s); }
    }
    return JS_UNDEFINED;
}
static JSValue qjs_fillRect(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    double s = 0, d;
    for (int i = 0; i < argc && i < 4; i++) { if (!JS_ToFloat64(ctx, &d, argv[i])) s += d; }
    g_sink += s;
    return JS_UNDEFINED;
}
static JSValue qjs_fillText(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    size_t n = 0;
    double x = 0, y = 0;
    if (argc > 0) {
        const char *s = JS_ToCStringLen(ctx, &n, argv[0]);
        if (s) JS_FreeCString(ctx, s);
    }
    if (argc > 1) JS_ToFloat64(ctx, &x, argv[1]);
    if (argc > 2) JS_ToFloat64(ctx, &y, argv[2]);
    g_sink += (double)n + x + y;
    return JS_UNDEFINED;
}
static JSValue qjs_measureText(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    size_t n = 0;
    if (argc > 0) {
        const char *s = JS_ToCStringLen(ctx, &n, argv[0]);
        if (s) JS_FreeCString(ctx, s);
    }
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "width", JS_NewFloat64(ctx, (double)n * 9.0));
    JS_SetPropertyStr(ctx, o, "height", JS_NewFloat64(ctx, 18.0));
    return o;
}
static JSValue qjs_hitZone(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    double s = 0, d;
    for (int i = 0; i < argc && i < 4; i++) { if (!JS_ToFloat64(ctx, &d, argv[i])) s += d; }
    if (argc > 4) {
        size_t n = 0;
        const char *str = JS_ToCStringLen(ctx, &n, argv[4]);
        if (str) JS_FreeCString(ctx, str);
        s += (double)n;
    }
    g_sink += s;
    return JS_UNDEFINED;
}

static int qjs_create(Eng *e) {
    JSRuntime *rt = JS_NewRuntime();
    if (!rt) return -1;
    /* Same limits as the widget runner (engine/runtime.c create_js_context). */
    JS_SetMemoryLimit(rt, 16 * 1024 * 1024);
    JS_SetMaxStackSize(rt, 1024 * 1024);
    JSContext *ctx = JS_NewContext(rt);
    if (!ctx) { JS_FreeRuntime(rt); return -1; }
    JSValue host = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, host, "setColor", JS_NewCFunction(ctx, qjs_setColor, "setColor", 1));
    JS_SetPropertyStr(ctx, host, "fillRect", JS_NewCFunction(ctx, qjs_fillRect, "fillRect", 4));
    JS_SetPropertyStr(ctx, host, "fillText", JS_NewCFunction(ctx, qjs_fillText, "fillText", 3));
    JS_SetPropertyStr(ctx, host, "measureText", JS_NewCFunction(ctx, qjs_measureText, "measureText", 1));
    JS_SetPropertyStr(ctx, host, "hitZone", JS_NewCFunction(ctx, qjs_hitZone, "hitZone", 5));
    JSValue g = JS_GetGlobalObject(ctx);
    JS_SetPropertyStr(ctx, g, "__host", host);
    JS_FreeValue(ctx, g);
    e->a = rt;
    e->b = ctx;
    return 0;
}
static void qjs_destroy(Eng *e) {
    if (e->b) JS_FreeContext((JSContext *)e->b);
    if (e->a) JS_FreeRuntime((JSRuntime *)e->a);
    e->a = e->b = NULL;
}
static void qjs_exc(Eng *e) {
    JSContext *ctx = (JSContext *)e->b;
    JSValue ex = JS_GetException(ctx);
    const char *s = JS_ToCString(ctx, ex);
    snprintf(e->err, sizeof e->err, "%s", s ? s : "?");
    if (s) JS_FreeCString(ctx, s);
    JS_FreeValue(ctx, ex);
}
static int qjs_eval(Eng *e, const char *src, size_t len, const char *file) {
    JSContext *ctx = (JSContext *)e->b;
    JSValue v = JS_Eval(ctx, src, len, file, JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(v)) { qjs_exc(e); return -1; }
    JS_FreeValue(ctx, v);
    return 0;
}
static void *qjs_bind(Eng *e, const char *fn) {
    JSContext *ctx = (JSContext *)e->b;
    JSValue g = JS_GetGlobalObject(ctx);
    JSValue f = JS_GetPropertyStr(ctx, g, fn);
    JS_FreeValue(ctx, g);
    if (!JS_IsFunction(ctx, f)) { JS_FreeValue(ctx, f); return NULL; }
    JSValue *p = malloc(sizeof(JSValue));
    *p = f;
    return p;
}
static int qjs_call(Eng *e, void *fn, double *ret) {
    JSContext *ctx = (JSContext *)e->b;
    JSValue r = JS_Call(ctx, *(JSValue *)fn, JS_UNDEFINED, 0, NULL);
    if (JS_IsException(r)) { qjs_exc(e); return -1; }
    if (ret) JS_ToFloat64(ctx, ret, r);
    JS_FreeValue(ctx, r);
    return 0;
}
static void qjs_unbind(Eng *e, void *fn) {
    JS_FreeValue((JSContext *)e->b, *(JSValue *)fn);
    free(fn);
}
static void qjs_gc(Eng *e) { JS_RunGC((JSRuntime *)e->a); }
static long long qjs_heap(Eng *e) {
    JSMemoryUsage u;
    JS_ComputeMemoryUsage((JSRuntime *)e->a, &u);
    return (long long)u.malloc_size;
}

static void eng_init(Eng *e, const char *engine) {
    memset(e, 0, sizeof *e);
    if (!strcmp(engine, "jsc")) {
        e->name = "jsc"; e->create = jsc_create; e->destroy = jsc_destroy; e->eval = jsc_eval;
        e->bind = jsc_bind; e->call = jsc_call; e->unbind = jsc_unbind; e->gc = jsc_gc; e->heap_bytes = jsc_heap;
    } else {
        e->name = "qjs"; e->create = qjs_create; e->destroy = qjs_destroy; e->eval = qjs_eval;
        e->bind = qjs_bind; e->call = qjs_call; e->unbind = qjs_unbind; e->gc = qjs_gc; e->heap_bytes = qjs_heap;
    }
}

/* ---------- Berrry boot: stdlib + real widgets, wrapped like the hosts do ---------- */

static const char *k_prelude =
    "var __mods = {}, __modExports = {}, __modErrors = [];\n"
    "function __require(name) {\n"
    "  var k = String(name).replace(/^.*\\//, '').replace(/\\.js$/, '');\n"
    "  return __modExports[k] || {};\n"
    "}\n"
    "function __initModule(name) {\n"
    "  var module = { exports: {} };\n"
    "  try { var r = __mods[name](module, module.exports, __require); __modExports[name] = r || module.exports; }\n"
    "  catch (e) { __modErrors.push(name + ': ' + e); __modExports[name] = module.exports; }\n"
    "  return 0;\n"
    "}\n"
    "function __modErrorCount() { return __modErrors.length; }\n";

/* staged file -> module key (what require() resolves to). Dependencies first. */
static const struct { const char *file, *key; } k_modules[] = {
    {"_android.js", "_android"},
    {"_jobs.js", "_jobs"},
    {"_agents.js", "_agents"},
    {"_inline_widgets.js", "_inline_widgets"},
    {"calendar_provider.js", "calendar"},
    {"terminal.js", "terminal"},
    {"home_launcher.js", "home_launcher"},
    {"calendar_app.js", "calendar_app"},
};
#define N_MODULES (sizeof k_modules / sizeof k_modules[0])

typedef struct {
    char *stdlib; size_t stdlib_len;
    char *wrapped[N_MODULES]; size_t wrapped_len[N_MODULES];
    char *init[N_MODULES];
    char *workloads; size_t workloads_len;
    size_t total_src;
} Fixtures;

static int load_fixtures(const char *dir, Fixtures *fx, Out *o) {
    memset(fx, 0, sizeof *fx);
    {
        size_t n = 0;
        char *raw = read_file(dir, "_stdlib.js", &n);
        if (raw) {
            fx->stdlib = malloc(n + 16);
            memcpy(fx->stdlib, raw, n);
            fx->stdlib_len = n + (size_t)snprintf(fx->stdlib + n, 16, "\n//%08d", 0);
            free(raw);
        }
    }
    fx->workloads = read_file(dir, "workloads.js", &fx->workloads_len);
    if (!fx->stdlib || !fx->workloads) { outf(o, "JSBENCH_ERR|missing _stdlib.js/workloads.js in %s\n", dir); return -1; }
    fx->total_src = fx->stdlib_len;
    for (size_t i = 0; i < N_MODULES; i++) {
        size_t n = 0;
        char *src = read_file(dir, k_modules[i].file, &n);
        if (!src) { outf(o, "JSBENCH_ERR|missing %s\n", k_modules[i].file); return -1; }
        fx->total_src += n;
        const char *pre1 = "__mods['", *pre2 = "'] = (function(module, exports, require) {\n";
        const char *post = "\n;return module.exports;});\n//00000000";
        size_t cap = strlen(pre1) + strlen(k_modules[i].key) + strlen(pre2) + n + strlen(post) + 1;
        char *w = malloc(cap);
        int len = snprintf(w, cap, "%s%s%s%s%s", pre1, k_modules[i].key, pre2, src, post);
        free(src);
        fx->wrapped[i] = w;
        fx->wrapped_len[i] = (size_t)len;
        char ib[128];
        snprintf(ib, sizeof ib, "__initModule('%s');", k_modules[i].key);
        fx->init[i] = strdup(ib);
    }
    return 0;
}
static void free_fixtures(Fixtures *fx) {
    free(fx->stdlib); free(fx->workloads);
    for (size_t i = 0; i < N_MODULES; i++) { free(fx->wrapped[i]); free(fx->init[i]); }
}

/* Rewrite the trailing //NNNNNNNN of every source so each cold rep evaluates
 * byte-distinct sources (defeats any source-keyed code cache). */
static void stamp_sources(Fixtures *fx, int rep) {
    char tag[9];
    snprintf(tag, sizeof tag, "%08d", rep % 100000000);
    memcpy(fx->stdlib + fx->stdlib_len - 8, tag, 8);
    for (size_t i = 0; i < N_MODULES; i++) memcpy(fx->wrapped[i] + fx->wrapped_len[i] - 8, tag, 8);
}

/* create + stdlib (global script) + modules (wrapped, evaluated, top-level run) */
static int boot(Eng *e, Fixtures *fx) {
    if (e->create(e)) { snprintf(e->err, sizeof e->err, "create failed"); return -1; }
    if (e->eval(e, k_prelude, strlen(k_prelude), "<prelude>")) return -1;
    if (e->eval(e, fx->stdlib, fx->stdlib_len, "_stdlib.js")) return -1;
    for (size_t i = 0; i < N_MODULES; i++) {
        if (e->eval(e, fx->wrapped[i], fx->wrapped_len[i], k_modules[i].file)) return -1;
        if (e->eval(e, fx->init[i], strlen(fx->init[i]), "<init>")) return -1;
    }
    return 0;
}

static int timed_loop(Eng *e, const char *fn, int warm, int n, double *samples, double *ret) {
    void *f = e->bind(e, fn);
    if (!f) { snprintf(e->err, sizeof e->err, "no function %s", fn); return -1; }
    for (int i = 0; i < warm; i++) if (e->call(e, f, ret)) { e->unbind(e, f); return -1; }
    for (int i = 0; i < n; i++) {
        double t0 = now_ms();
        if (e->call(e, f, ret)) { e->unbind(e, f); return -1; }
        samples[i] = now_ms() - t0;
    }
    e->unbind(e, f);
    return 0;
}

int jsbench_run(const char *dir, const char *engine, const char *label, int scale,
                char *buf, size_t bufsz) {
    Out o = {buf, bufsz, strlen(buf)};
    if (scale < 1) scale = 1;
    long long proc_fp0 = footprint_bytes(), proc_peak0 = footprint_peak_bytes();
    Fixtures fx;
    if (load_fixtures(dir, &fx, &o)) return -1;
    Eng e;
    eng_init(&e, engine);
    int rc = 0;
    char extra[512];
    double *s = calloc(4096, sizeof(double));

    /* 1. cold start: fresh VM/context each rep */
    int ncold = 10 * scale;
    long long cold_heap = 0, cold_fp = 0, mod_errs = 0;
    double first_cold = 0;
    for (int i = 0; i < ncold + 1; i++) {
        stamp_sources(&fx, i + 1);
        long long fp0 = footprint_bytes();
        double t0 = now_ms();
        if (boot(&e, &fx)) {
            outf(&o, "JSBENCH_ERR|%s|%s|cold|%s\n", label, e.name, e.err);
            e.destroy(&e); rc = -1; goto done;
        }
        double dt = now_ms() - t0;
        if (i > 0) s[i - 1] = dt; /* rep 0 = first-ever boot in this process, reported separately */
        else first_cold = dt;
        if (i == ncold) {
            long long fp1 = footprint_bytes();
            cold_fp = (fp1 - fp0) / 1024;
            cold_heap = e.heap_bytes(&e) / 1024;
            void *f = e.bind(&e, "__modErrorCount");
            double ec = 0;
            if (f) { e.call(&e, f, &ec); e.unbind(&e, f); }
            mod_errs = (long long)ec;
        }
        e.destroy(&e);
    }
    snprintf(extra, sizeof extra, "first_boot_in_process_ms=%.3f|src_kb=%zu|heap_kb=%lld|footprint_delta_kb=%lld|module_errors=%lld",
             first_cold, fx.total_src / 1024, cold_heap, cold_fp, mod_errs);
    report(&o, label, e.name, "cold_boot", s, ncold, cold_heap, extra);

    /* persistent context for the steady-state workloads */
    stamp_sources(&fx, 77777777);
    long long fp_base = footprint_bytes(), fp_peak = fp_base;
    if (boot(&e, &fx) || e.eval(&e, fx.workloads, fx.workloads_len, "workloads.js")) {
        outf(&o, "JSBENCH_ERR|%s|%s|boot|%s\n", label, e.name, e.err);
        e.destroy(&e); rc = -1; goto done;
    }
    double ret = 0;
    outf(&o, "JSBENCH_MEM|%s|%s|after_boot|fp_delta_kb=%lld|heap_kb=%lld\n", label, e.name,
         (footprint_bytes() - fp_base) / 1024, e.heap_bytes(&e) / 1024);
#define FP_SAMPLE() do { long long f_ = footprint_bytes(); if (f_ > fp_peak) fp_peak = f_; } while (0)

    /* 2. render loop: 2000 host calls / frame */
    void *f;
    if ((f = e.bind(&e, "__bench_render_setup"))) { e.call(&e, f, NULL); e.unbind(&e, f); }
    int nr = 200 * scale;
    if (timed_loop(&e, "__bench_render", 20, nr, s, &ret)) goto fail;
    FP_SAMPLE();
    snprintf(extra, sizeof extra, "host_calls_per_frame=2000|us_per_call_median=see_median*0.5");
    snprintf(extra, sizeof extra, "host_calls_per_frame=2000|fp_delta_kb=%lld", (footprint_bytes() - fp_base) / 1024);
    report(&o, label, e.name, "render_2000_calls", s, nr, e.heap_bytes(&e) / 1024, extra);

    /* 3. JSON parse+stringify of a ~200KB state */
    double jl = 0;
    if ((f = e.bind(&e, "__bench_json_setup"))) { e.call(&e, f, &jl); e.unbind(&e, f); }
    int nj = 30 * scale;
    if (timed_loop(&e, "__bench_json", 3, nj, s, &ret)) goto fail;
    FP_SAMPLE();
    snprintf(extra, sizeof extra, "json_bytes=%.0f|fp_delta_kb=%lld", jl, (footprint_bytes() - fp_base) / 1024);
    report(&o, label, e.name, "json_200kb_roundtrip", s, nj, e.heap_bytes(&e) / 1024, extra);

    /* 4. pure JS compute mix */
    if ((f = e.bind(&e, "__bench_compute_setup"))) { e.call(&e, f, NULL); e.unbind(&e, f); }
    int nc = 30 * scale;
    if (timed_loop(&e, "__bench_compute", 3, nc, s, &ret)) goto fail;
    FP_SAMPLE();
    snprintf(extra, sizeof extra, "checksum=%.0f|fp_delta_kb=%lld", ret, (footprint_bytes() - fp_base) / 1024);
    report(&o, label, e.name, "compute_mix", s, nc, e.heap_bytes(&e) / 1024, extra);

    /* 4b. JIT probe: tight numeric loop (interpreter vs JIT tell-tale) */
    int np = 10;
    if (timed_loop(&e, "__bench_jit_probe", 2, np, s, &ret)) goto fail;
    report(&o, label, e.name, "jit_probe_loop2M", s, np, e.heap_bytes(&e) / 1024, "");

    /* 5. memory after everything, before/after full GC */
    {
        long long h0 = e.heap_bytes(&e);
        double t0 = now_ms();
        e.gc(&e);
        s[0] = now_ms() - t0;
        long long h1 = e.heap_bytes(&e);
        long long fp_end = footprint_bytes();
        if (fp_end > fp_peak) fp_peak = fp_end;
        unsigned long long jt = 0, jx = 0;
        jsbench_jit_regions(&jt, &jx);
        snprintf(extra, sizeof extra,
                 "heap_before_gc_kb=%lld|heap_after_gc_kb=%lld|footprint_peak_delta_kb=%lld|footprint_end_delta_kb=%lld|process_peak_over_start_kb=%lld|process_peak_raised_kb=%lld|process_peak_kb=%lld|jit_region_kb=%llu|jit_exec_kb=%llu",
                 h0 / 1024, h1 / 1024, (fp_peak - fp_base) / 1024, (fp_end - fp_base) / 1024,
                 (footprint_peak_bytes() - proc_fp0) / 1024, (footprint_peak_bytes() - proc_peak0) / 1024,
                 footprint_peak_bytes() / 1024, jt / 1024, jx / 1024);
        report(&o, label, e.name, "gc_full", s, 1, h1 / 1024, extra);
    }
    e.destroy(&e);
    goto done;
fail:
    outf(&o, "JSBENCH_ERR|%s|%s|run|%s\n", label, e.name, e.err);
    e.destroy(&e);
    rc = -1;
done:
    free(s);
    free_fixtures(&fx);
    return rc;
}
