/* berrry-wine: env.wine, the native half of lib/_wine.js.
 *
 * wine-assembly (an x86 interpreter + Win32 in WebAssembly) is compiled
 * ahead of time to C by wasm2c (tools/wine/build-wine.sh), so it runs as
 * native code on every host -- including iOS, where a wasm JIT is not
 * allowed. This file gives that compiled module the same shape a V8
 * WebAssembly.Instance has, so lib/_wine.js runs unchanged on both:
 *
 *   env.wine.importNames()      -> ["log", "create_window", ...]
 *   env.wine.instantiate(imps)  -> {exports: {run, load_pe, ...}, buffer}
 *   env.wine.blit(dst, dw, dh, surface, dx, dy)   native surface -> RGBA
 *   env.wine.fill(dst, w, h, r, g, b)
 *   env.wine.gpsFrames()        -> [{surface, serial, x, y, w, h}] GPU frames
 *   env.wine.gpsBlit(dst, dw, dh, surface, dx, dy[, cx, cy, cw, ch]) -> bool
 *   env.wine.gpsSerial()        -> bumped by every GPU present / forget
 *   env.wine.gpsStats()         -> {backend, kicks, draws, presents, ...}
 *   env.wine.destroy()
 *
 * `buffer` is an ArrayBuffer over the guest's 512 MB linear memory (no copy).
 * One guest per process: wasm2c's trap state is thread-local and the
 * generated export wrappers use one global instance.
 *
 * The host links this file only when it is built with the guest; it plugs in
 * through berrry_wine_install(), which hosts/kindle.c calls from its
 * install_env hook (a weak no-op there otherwise). It sets
 * env.capabilities.wine = true.
 */
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "wine_bind.h"
#include "../berrry_host.h"
#include "gps/gps_service.h"
#include "gps/gps_layout.h"   /* gps_op_name */

w2c_wa *wine_g_wa;
static struct w2c_host *g_host;
static int g_arg_err;
static _Thread_local int g_rt_thread_ready;
static int g_rt_ready;

wasm_rt_shared_memory_t *w2c_host_memory(struct w2c_host *h) { return h->mem; }

/* ---- imports: wasm -> JS --------------------------------------------- */

static JSValue call_import(struct w2c_host *h, int idx, int argc, JSValue *av) {
    JSContext *c = h->ctx;
    JSValue r;
    if (!JS_IsFunction(c, h->fn[idx])) {
        r = JS_UNDEFINED;
    } else {
        r = JS_Call(c, h->fn[idx], JS_UNDEFINED, argc, av);
    }
    for (int i = 0; i < argc; i++) JS_FreeValue(c, av[i]);
    if (JS_IsException(r)) {
        /* The JS exception stays pending; the export wrapper that catches
         * this trap returns JS_EXCEPTION so it reaches the widget. */
        h->js_exc = 1;
        wasm_rt_trap(WASM_RT_TRAP_UNREACHABLE);
    }
    return r;
}

uint32_t wine_call_import_u32(struct w2c_host *h, int idx, int argc, JSValue *av) {
    JSValue r = call_import(h, idx, argc, av);
    int32_t v = 0;
    if (JS_IsBool(r)) v = JS_ToBool(h->ctx, r);
    else if (!JS_IsUndefined(r) && !JS_IsNull(r)) JS_ToInt32(h->ctx, &v, r);
    JS_FreeValue(h->ctx, r);
    return (uint32_t)v;
}

double wine_call_import_f64(struct w2c_host *h, int idx, int argc, JSValue *av) {
    JSValue r = call_import(h, idx, argc, av);
    double v = 0;
    JS_ToFloat64(h->ctx, &v, r);
    JS_FreeValue(h->ctx, r);
    return v;
}

uint64_t wine_call_import_u64(struct w2c_host *h, int idx, int argc, JSValue *av) {
    JSValue r = call_import(h, idx, argc, av);
    int64_t v = 0;
    if (JS_IsBigInt(h->ctx, r)) JS_ToBigInt64(h->ctx, &v, r);
    else JS_ToInt64(h->ctx, &v, r);
    JS_FreeValue(h->ctx, r);
    return (uint64_t)v;
}

/* ---- exports: JS -> wasm --------------------------------------------- */

uint32_t wine_arg_u32(JSContext *c, int argc, JSValueConst *v, int i) {
    int32_t x = 0;
    if (i < argc && JS_ToInt32(c, &x, v[i]) < 0) g_arg_err = 1;
    return (uint32_t)x;
}

double wine_arg_f64(JSContext *c, int argc, JSValueConst *v, int i) {
    double x = 0;
    if (i < argc && JS_ToFloat64(c, &x, v[i]) < 0) g_arg_err = 1;
    return x;
}

uint64_t wine_arg_u64(JSContext *c, int argc, JSValueConst *v, int i) {
    int64_t x = 0;
    if (i >= argc) return 0;
    if (JS_IsBigInt(c, v[i])) {
        if (JS_ToBigInt64(c, &x, v[i]) < 0) g_arg_err = 1;
    } else if (JS_ToInt64(c, &x, v[i]) < 0) {
        g_arg_err = 1;
    }
    return (uint64_t)x;
}

int wine_arg_error(JSContext *c) {
    (void)c;
    int e = g_arg_err;
    g_arg_err = 0;
    return e;
}

JSValue wine_trapped(JSContext *c, int code) {
    /* A guard-page trap longjmps out of the SIGSEGV/SIGBUS handler; we did
     * not save the mask (WINE_GUARD), so unblock them here. */
    sigset_t s;
    sigemptyset(&s);
    sigaddset(&s, SIGSEGV);
    sigaddset(&s, SIGBUS);
    sigprocmask(SIG_UNBLOCK, &s, NULL);
    if (g_host && g_host->js_exc) {
        g_host->js_exc = 0;
        return JS_EXCEPTION;
    }
    return JS_ThrowInternalError(c, "wasm trap: %s", wasm_rt_strerror((wasm_rt_trap_t)code));
}

/* ---- env.wine --------------------------------------------------------- */

/* GPU stream v2: the guest's Glide / D3DIM / OpenGL / D3D9 frontends write
 * command rings into its memory and kick; the records execute on the host's
 * GL thread (gps_service.c). Called from whichever thread runs guest code. */
uint32_t wine_gps_kick(struct w2c_host *h, uint32_t ring, uint32_t mode) {
    return gps_service_kick((uint8_t *)h->mem->data, h->mem->size, ring, mode);
}

/* OpenGL's one host call. The guest owns WGL and lowers GL onto the GPU
 * stream (wine-assembly src/09a8cw-gl-wgl.wat): its first GL record, the
 * 0x10008 mode query sent as a stream flush (0x10001), is answered "WAT owns
 * contexts, GPU stream decided" (the tag 0x5747 in the high half), on when
 * kicks run, off otherwise (the Kindle: the guest's software rasteriser draws
 * into the DIB); no other GL record reaches a host. 0x10002 (resolve a GPU-owned window before
 * GDI) has nothing to resolve here: the frame is on the ring. Everything
 * else (the D3D9 shader validator 0x30000, the software D3DIM protocol) is
 * declined with 0, which keeps the guest on its own path. Any thread. */
#define WINE_GL_FLUSH 0x10001u
#define WINE_GL_GDI_BARRIER 0x10002u
#define WINE_GL_MODE_QUERY 0x10008u
#define WINE_GL_MODE_OWNED 0x57470003u   /* + 4: GPU stream on */
uint32_t wine_gl_call(struct w2c_host *h, uint32_t opcode, uint32_t stack, uint32_t bytes) {
    if (opcode == WINE_GL_GDI_BARRIER) return 1;
    if (opcode != WINE_GL_FLUSH || bytes < 8 || (uint64_t)stack + 8 > h->mem->size) return 0;
    uint32_t rec[2];
    memcpy(rec, (const uint8_t *)h->mem->data + stack, 8);
    if (rec[0] != bytes || rec[1] != WINE_GL_MODE_QUERY) return 0;
    return WINE_GL_MODE_OWNED | (gps_service_available() ? 4u : 0u);
}

static void wine_free(JSContext *ctx) {
    if (!g_host) return;
    wine_audio_unbind();   /* the mixer thread reads guest memory */
    wine_fs_clear();
    wine_threads_free();   /* stops and joins the guest threads first */
    gps_service_reset();   /* GPU devices hold pointers into guest memory */
    if (wine_g_wa) {
        wasm2c_wa_free(wine_g_wa);
        free(wine_g_wa);
        wine_g_wa = NULL;
    }
    /* fn[] and buffer are borrowed: the exports object owns them (__fns,
     * __buffer), so the JS heap stays self-contained and a runtime torn down
     * without destroy() has nothing of ours to leak. Detach only while the
     * caller still holds the instance (lib/_wine.js destroy()). */
    if (g_host->ctx == ctx && g_host->buffer_live) JS_DetachArrayBuffer(ctx, g_host->buffer);
    free(g_host->fn);
    wasm_rt_free_memory_shared(g_host->mem);
    free(g_host->mem);
    free(g_host);
    g_host = NULL;
}

static JSValue js_wine_import_names(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    JSValue a = JS_NewArray(ctx);
    for (int i = 0; i < wine_import_count; i++)
        JS_SetPropertyUint32(ctx, a, (uint32_t)i, JS_NewString(ctx, wine_import_names[i]));
    return a;
}

static JSValue js_wine_instantiate(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1 || !JS_IsObject(argv[0])) return JS_ThrowTypeError(ctx, "wine.instantiate(imports)");
    if (!g_rt_ready) { wasm_rt_init(); g_rt_ready = 1; g_rt_thread_ready = 1; }
    else if (!g_rt_thread_ready) { wasm_rt_init_thread(); g_rt_thread_ready = 1; }
    wine_free(ctx);   /* a new guest replaces the old one */

    struct w2c_host *h = calloc(1, sizeof *h);
    h->ctx = ctx;
    h->tid = 0;
    h->fn = calloc((size_t)wine_import_count, sizeof(JSValue));
    JSValue fns = JS_NewArray(ctx);
    for (int i = 0; i < wine_import_count; i++) {
        JSValue f = JS_GetPropertyStr(ctx, argv[0], wine_import_names[i]);
        h->fn[i] = f;   /* borrowed: the array holds the reference */
        JS_SetPropertyUint32(ctx, fns, (uint32_t)i, f);
    }
    /* (import "host" "memory" (memory 8192 32768 shared)) -- pinned at 512 MB
     * so `buffer` never moves under the JS views. */
    h->mem = calloc(1, sizeof *h->mem);
    wasm_rt_allocate_memory_shared(h->mem, 8192, 8192, false, WASM_DEFAULT_PAGE_SIZE);
    g_host = h;
    gps_service_configure(berrry_engine_host()->gl_worker_post);
    wine_audio_bind(h);

    wine_g_wa = calloc(1, sizeof(w2c_wa));
    h->wa = wine_g_wa;
    wine_on_js_thread = 1;
    /* The start function and data segments can trap too. */
    {
        wasm_rt_jmp_buf saved = g_wasm_rt_jmp_buf;
        g_wasm_rt_jmp_buf.initialized = true;
        int code = sigsetjmp(g_wasm_rt_jmp_buf.buffer, 0);
        if (code) {
            g_wasm_rt_jmp_buf = saved;
            JSValue err = wine_trapped(ctx, code);
            free(wine_g_wa);
            wine_g_wa = NULL;
            wine_free(ctx);
            JS_FreeValue(ctx, fns);
            return err;
        }
        wasm2c_wa_instantiate(wine_g_wa, h);
        g_wasm_rt_jmp_buf = saved;
    }
    wine_threads_init(ctx, h);

    JSValue exports = JS_NewObject(ctx);
    for (int i = 0; i < wine_export_count; i++)
        JS_SetPropertyStr(ctx, exports, wine_exports[i].name,
                          JS_NewCFunction(ctx, wine_exports[i].fn, wine_exports[i].name, wine_exports[i].length));
    h->buffer = JS_NewArrayBuffer(ctx, (uint8_t *)h->mem->data, (size_t)h->mem->size, NULL, NULL, 0);
    h->buffer_live = 1;
    JS_DefinePropertyValueStr(ctx, exports, "__fns", fns, 0);
    JS_DefinePropertyValueStr(ctx, exports, "__buffer", JS_DupValue(ctx, h->buffer), 0);
    JSValue res = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, res, "exports", exports);
    JS_SetPropertyStr(ctx, res, "buffer", h->buffer);
    return res;
}

static JSValue js_wine_destroy(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    /* JS views over `buffer` still point into the mapping; the widget drops
     * them before calling this (lib/_wine.js w.destroy()). */
    wine_free(ctx);
    return JS_UNDEFINED;
}

static int get_int(JSContext *ctx, JSValueConst o, const char *k, int def) {
    JSValue v = JS_GetPropertyStr(ctx, o, k);
    int32_t x = def;
    if (!JS_IsUndefined(v) && !JS_IsNull(v)) {
        if (JS_IsBool(v)) x = JS_ToBool(ctx, v);
        else JS_ToInt32(ctx, &x, v);
    }
    JS_FreeValue(ctx, v);
    return x;
}

static uint8_t *u8_arg(JSContext *ctx, JSValueConst v, size_t *len) {
    size_t off = 0, n = 0, bpe = 0;
    JSValue ab = JS_GetTypedArrayBuffer(ctx, v, &off, &n, &bpe);
    if (JS_IsException(ab)) return NULL;
    size_t ablen = 0;
    uint8_t *p = JS_GetArrayBuffer(ctx, &ablen, ab);
    JS_FreeValue(ctx, ab);
    if (!p) return NULL;
    *len = n;
    return p + off;
}

/* blit(dst, dw, dh, surface, dx, dy): the same conversion as blitSurfaceJS in
 * lib/_wine.js (32/24/16/8/4/1 bpp, DIB or DirectDraw palette, bottom-up). */
static JSValue js_wine_blit(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 6 || !g_host) return JS_UNDEFINED;
    size_t dlen = 0;
    uint8_t *dst = u8_arg(ctx, argv[0], &dlen);
    int32_t dw, dh, dx, dy;
    if (!dst || JS_ToInt32(ctx, &dw, argv[1]) || JS_ToInt32(ctx, &dh, argv[2]) ||
        JS_ToInt32(ctx, &dx, argv[4]) || JS_ToInt32(ctx, &dy, argv[5]))
        return JS_ThrowTypeError(ctx, "wine.blit(dst, dw, dh, surface, dx, dy)");
    if ((size_t)dw * (size_t)dh * 4 > dlen) return JS_ThrowRangeError(ctx, "wine.blit: dst too small");
    JSValueConst s = argv[3];
    int w = get_int(ctx, s, "w", 0), h = get_int(ctx, s, "h", 0), bpp = get_int(ctx, s, "bpp", 32);
    uint32_t bits = (uint32_t)get_int(ctx, s, "bits", 0), stride = (uint32_t)get_int(ctx, s, "stride", 0);
    int top_down = get_int(ctx, s, "topDown", 0), dd = get_int(ctx, s, "dd", 0);
    uint32_t pal = (uint32_t)get_int(ctx, s, "pal", 0);
    int pal_n = get_int(ctx, s, "palN", 256);
    int g565 = 0;
    JSValue masks = JS_GetPropertyStr(ctx, s, "masks");
    if (JS_IsObject(masks)) {
        JSValue g = JS_GetPropertyUint32(ctx, masks, 1);
        int32_t gm = 0;
        JS_ToInt32(ctx, &gm, g);
        JS_FreeValue(ctx, g);
        g565 = gm == 0x7e0;
    }
    JS_FreeValue(ctx, masks);

    const uint8_t *m = (const uint8_t *)g_host->mem->data;
    uint64_t msize = g_host->mem->size;
    if (w <= 0 || h <= 0) return JS_UNDEFINED;
    if ((uint64_t)bits + (uint64_t)stride * (uint64_t)h > msize) return JS_ThrowRangeError(ctx, "wine.blit: surface outside memory");

    uint8_t lut[256][3];
    int ncol = bpp <= 8 ? (1 << bpp) : 0;
    for (int i = 0; i < ncol; i++) {
        if (pal && i < pal_n && (uint64_t)pal + (uint64_t)i * 4 + 3 <= msize) {
            const uint8_t *p = m + pal + i * 4;
            if (dd) { lut[i][0] = p[0]; lut[i][1] = p[1]; lut[i][2] = p[2]; }
            else    { lut[i][0] = p[2]; lut[i][1] = p[1]; lut[i][2] = p[0]; }
        } else {
            lut[i][0] = lut[i][1] = lut[i][2] = (uint8_t)i;
        }
    }
    int x0 = dx < 0 ? -dx : 0, x1 = dx + w > dw ? dw - dx : w;
    for (int y = 0; y < h; y++) {
        int ty = dy + y;
        if (ty < 0 || ty >= dh) continue;
        const uint8_t *row = m + bits + (uint64_t)(top_down ? y : (h - 1 - y)) * stride;
        uint8_t *o = dst + ((size_t)ty * dw + dx) * 4;
        for (int x = x0; x < x1; x++) {
            uint8_t r, g, b;
            if (bpp == 32 || bpp == 24) {
                const uint8_t *q = row + x * (bpp >> 3);
                b = q[0]; g = q[1]; r = q[2];
            } else if (bpp == 16) {
                unsigned v = row[x * 2] | (row[x * 2 + 1] << 8);
                if (g565) { r = (uint8_t)((v >> 11) << 3); g = (uint8_t)(((v >> 5) & 63) << 2); b = (uint8_t)((v & 31) << 3); }
                else { r = (uint8_t)(((v >> 10) & 31) << 3); g = (uint8_t)(((v >> 5) & 31) << 3); b = (uint8_t)((v & 31) << 3); }
            } else {
                unsigned idx;
                if (bpp == 8) idx = row[x];
                else if (bpp == 4) idx = (row[x >> 1] >> ((x & 1) ? 0 : 4)) & 15;
                else idx = (row[x >> 3] >> (7 - (x & 7))) & 1;
                r = lut[idx][0]; g = lut[idx][1]; b = lut[idx][2];
            }
            uint8_t *px = o + x * 4;
            px[0] = r; px[1] = g; px[2] = b; px[3] = 255;
        }
    }
    return JS_UNDEFINED;
}

static JSValue js_wine_fill(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    size_t len = 0;
    int32_t w, h, r, g, b;
    uint8_t *d = argc >= 6 ? u8_arg(ctx, argv[0], &len) : NULL;
    if (!d || JS_ToInt32(ctx, &w, argv[1]) || JS_ToInt32(ctx, &h, argv[2]) || JS_ToInt32(ctx, &r, argv[3]) ||
        JS_ToInt32(ctx, &g, argv[4]) || JS_ToInt32(ctx, &b, argv[5]))
        return JS_ThrowTypeError(ctx, "wine.fill(dst, w, h, r, g, b)");
    size_t n = (size_t)w * (size_t)h;
    if (n * 4 > len) n = len / 4;
    for (size_t i = 0; i < n; i++) {
        d[i * 4] = (uint8_t)r; d[i * 4 + 1] = (uint8_t)g; d[i * 4 + 2] = (uint8_t)b; d[i * 4 + 3] = 255;
    }
    return JS_UNDEFINED;
}

/* ---- GPU stream frames ---- */

static JSValue js_wine_gps_frames(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    GpsFrameInfo f[8];
    int n = gps_service_frames(f, 8);
    JSValue a = JS_NewArray(ctx);
    for (int i = 0; i < n; i++) {
        JSValue o = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, o, "surface", JS_NewUint32(ctx, f[i].surface));
        JS_SetPropertyStr(ctx, o, "serial", JS_NewUint32(ctx, f[i].serial));
        JS_SetPropertyStr(ctx, o, "stamp", JS_NewUint32(ctx, f[i].stamp));
        JS_SetPropertyStr(ctx, o, "x", JS_NewInt32(ctx, f[i].dst_x));
        JS_SetPropertyStr(ctx, o, "y", JS_NewInt32(ctx, f[i].dst_y));
        JS_SetPropertyStr(ctx, o, "w", JS_NewInt32(ctx, f[i].w));
        JS_SetPropertyStr(ctx, o, "h", JS_NewInt32(ctx, f[i].h));
        JS_SetPropertyUint32(ctx, a, (uint32_t)i, o);
    }
    return a;
}

/* sleep(ms): block this thread, at most a second (lib/_wine.js callGuest: a
 * Sleep inside a DllMain has nothing to go back to meanwhile). */
static JSValue js_wine_sleep(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    uint32_t ms = 0;
    if (argc < 1 || JS_ToUint32(ctx, &ms, argv[0])) return JS_ThrowTypeError(ctx, "wine.sleep(ms)");
    if (ms > 1000) ms = 1000;
    struct timespec t = { ms / 1000, (long)(ms % 1000) * 1000000L };
    while (nanosleep(&t, &t) && errno == EINTR) {}
    return JS_UNDEFINED;
}

/* gpsBlit(dst, dw, dh, surface, dx, dy[, cx, cy, cw, ch]) */
static JSValue js_wine_gps_blit(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    size_t dlen = 0;
    uint8_t *dst = argc >= 6 ? u8_arg(ctx, argv[0], &dlen) : NULL;
    int32_t dw, dh, dx, dy, c[4] = {0, 0, 0, 0};
    uint32_t surface;
    if (!dst || JS_ToInt32(ctx, &dw, argv[1]) || JS_ToInt32(ctx, &dh, argv[2]) || JS_ToUint32(ctx, &surface, argv[3]) ||
        JS_ToInt32(ctx, &dx, argv[4]) || JS_ToInt32(ctx, &dy, argv[5]))
        return JS_ThrowTypeError(ctx, "wine.gpsBlit(dst, dw, dh, surface, dx, dy[, cx, cy, cw, ch])");
    if (dw <= 0 || dh <= 0 || (size_t)dw * (size_t)dh * 4 > dlen) return JS_ThrowRangeError(ctx, "wine.gpsBlit: dst too small");
    c[2] = dw; c[3] = dh;
    for (int i = 0; i < 4 && 6 + i < argc; i++) JS_ToInt32(ctx, &c[i], argv[6 + i]);
    return JS_NewBool(ctx, gps_service_blit(surface, dst, dw, dh, dx, dy, c[0], c[1], c[2], c[3]));
}

static JSValue js_wine_gps_stats(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    GpsServiceStats s;
    gps_service_stats(&s);
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "backend", JS_NewString(ctx, s.backend));
    JS_SetPropertyStr(ctx, o, "kicks", JS_NewUint32(ctx, s.kicks));
    JS_SetPropertyStr(ctx, o, "syncKicks", JS_NewUint32(ctx, s.sync_kicks));
    JS_SetPropertyStr(ctx, o, "drains", JS_NewUint32(ctx, s.drains));
    JS_SetPropertyStr(ctx, o, "records", JS_NewUint32(ctx, s.records));
    JS_SetPropertyStr(ctx, o, "draws", JS_NewUint32(ctx, s.draws));
    JS_SetPropertyStr(ctx, o, "presents", JS_NewUint32(ctx, s.presents));
    JS_SetPropertyStr(ctx, o, "errors", JS_NewUint32(ctx, s.errors));
    JS_SetPropertyStr(ctx, o, "devices", JS_NewUint32(ctx, s.devices));
    JS_SetPropertyStr(ctx, o, "timeouts", JS_NewUint32(ctx, s.timeouts));
    JS_SetPropertyStr(ctx, o, "busyMs", JS_NewFloat64(ctx, (double)s.busy_us / 1000.0));
    JS_SetPropertyStr(ctx, o, "syncWaitMs", JS_NewFloat64(ctx, (double)s.sync_wait_us / 1000.0));
    JS_SetPropertyStr(ctx, o, "uploadBytes", JS_NewFloat64(ctx, (double)s.upload_bytes));
    /* An inline backend (gps_soft.c, bare metal's virgl / Voodoo): records
     * it skipped (counted, not failed) and its status line. */
    JS_SetPropertyStr(ctx, o, "skipped", JS_NewUint32(ctx, s.skipped));
    if (s.info[0]) JS_SetPropertyStr(ctx, o, "info", JS_NewString(ctx, s.info));
    /* ops: {NAME: [records, GL ms]} for every op seen. */
    JSValue ops = JS_NewObject(ctx);
    for (int i = 0; i < GPS_STATS_OPS; i++) {
        if (!s.counts[i]) continue;
        JSValue a = JS_NewArray(ctx);
        JS_SetPropertyUint32(ctx, a, 0, JS_NewUint32(ctx, s.counts[i]));
        JS_SetPropertyUint32(ctx, a, 1, JS_NewFloat64(ctx, (double)s.op_us[i] / 1000.0));
        JS_SetPropertyStr(ctx, ops, gps_op_name((unsigned)i), a);
    }
    JS_SetPropertyStr(ctx, o, "ops", ops);
    JS_SetPropertyStr(ctx, o, "serial", JS_NewUint32(ctx, gps_service_serial()));
    if (s.error[0]) JS_SetPropertyStr(ctx, o, "error", JS_NewString(ctx, s.error));
    return o;
}

static JSValue js_wine_gps_serial(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    return JS_NewUint32(ctx, gps_service_serial());
}

static JSValue js_wine_gps_forget(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    uint32_t s = 0;
    if (argc >= 1 && !JS_ToUint32(ctx, &s, argv[0])) gps_service_forget(s);
    return JS_UNDEFINED;
}

/* memHash() -> hex string: FNV-1a (64-bit, per 32-bit word) of the whole
 * guest memory, so a fixed-work run (lib/_wine.js benchRun) can show two
 * builds (bounds checks vs mask, docs/berrry-wine.md) did the same work. */
static JSValue js_wine_mem_hash(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    if (!g_host || !g_host->mem) return JS_NULL;
    const uint32_t *w = (const uint32_t *)g_host->mem->data;
    size_t n = (size_t)(g_host->mem->size / 4);
    uint64_t h = 0xcbf29ce484222325ull;
    for (size_t i = 0; i < n; i++) h = (h ^ w[i]) * 0x100000001b3ull;
    char buf[17];
    snprintf(buf, sizeof buf, "%016llx", (unsigned long long)h);
    return JS_NewString(ctx, buf);
}

void berrry_wine_install(JSContext *ctx, JSValue env) {
    JSValue wine = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, wine, "importNames", JS_NewCFunction(ctx, js_wine_import_names, "importNames", 0));
    JS_SetPropertyStr(ctx, wine, "instantiate", JS_NewCFunction(ctx, js_wine_instantiate, "instantiate", 1));
    JS_SetPropertyStr(ctx, wine, "destroy", JS_NewCFunction(ctx, js_wine_destroy, "destroy", 0));
    JS_SetPropertyStr(ctx, wine, "blit", JS_NewCFunction(ctx, js_wine_blit, "blit", 6));
    JS_SetPropertyStr(ctx, wine, "sleep", JS_NewCFunction(ctx, js_wine_sleep, "sleep", 1));
    JS_SetPropertyStr(ctx, wine, "fill", JS_NewCFunction(ctx, js_wine_fill, "fill", 6));
    JS_SetPropertyStr(ctx, wine, "gpsFrames", JS_NewCFunction(ctx, js_wine_gps_frames, "gpsFrames", 0));
    JS_SetPropertyStr(ctx, wine, "gpsBlit", JS_NewCFunction(ctx, js_wine_gps_blit, "gpsBlit", 6));
    JS_SetPropertyStr(ctx, wine, "gpsStats", JS_NewCFunction(ctx, js_wine_gps_stats, "gpsStats", 0));
    JS_SetPropertyStr(ctx, wine, "gpsSerial", JS_NewCFunction(ctx, js_wine_gps_serial, "gpsSerial", 0));
    JS_SetPropertyStr(ctx, wine, "gpsForget", JS_NewCFunction(ctx, js_wine_gps_forget, "gpsForget", 1));
    JS_SetPropertyStr(ctx, wine, "memHash", JS_NewCFunction(ctx, js_wine_mem_hash, "memHash", 0));
    JS_SetPropertyStr(ctx, wine, "runtime", JS_NewString(ctx, "wasm2c"));
#if WASM_RT_MEMCHECK_MASK
    JS_SetPropertyStr(ctx, wine, "memcheck", JS_NewString(ctx, "mask"));
#elif WASM_RT_MEMCHECK_BOUNDS_CHECK
    JS_SetPropertyStr(ctx, wine, "memcheck", JS_NewString(ctx, "bounds"));
#else
    JS_SetPropertyStr(ctx, wine, "memcheck", JS_NewString(ctx, "guard"));
#endif
    wine_threads_install(ctx, wine);
    wine_audio_install(ctx, wine);
    wine_fs_install(ctx, wine);
    gps_service_configure(berrry_engine_host()->gl_worker_post);   /* gpsStats().backend before a guest */
    JS_SetPropertyStr(ctx, env, "wine", wine);
    JSValue caps = JS_GetPropertyStr(ctx, env, "capabilities");
    if (JS_IsObject(caps)) JS_SetPropertyStr(ctx, caps, "wine", JS_NewBool(ctx, 1));
    JS_FreeValue(ctx, caps);
}
