/* wine_fs.c -- file reads in C, on whichever guest thread asks.
 *
 * The guest's files live in JS (lib/_wine.js: a record per handle over the
 * file's Uint8Array), and a guest thread reaches an import in JS only by an
 * RPC the JS thread answers between its frames. A program that streams from
 * a file on a thread of its own waited for whole frames per read: NFS II SE's
 * sound thread reads its music (~40 ReadFile a second) between reading the
 * DirectSound play cursor and writing the ring, and with the mixer in C
 * (wine_audio.c) moving on meanwhile, the writes landed behind it.
 *
 * So lib/_wine.js hands each open handle over a plain Uint8Array to C
 * (env.wine.fs.attach), and the read side of the file API is answered here
 * (tools/wine/gen-bind.py: wine_fs_NAME before the JS path): ReadFile and
 * its _result / _at variants, SetFilePointer, the seek _result, GetFileSize.
 * The seek position of an attached handle lives here; JS reads and sets it
 * through env.wine.fs.pos / setPos (the record's `pos` becomes an accessor).
 * JS re-points an entry when it replaces the file's bytes (a write that
 * grows it, truncation, SetEndOfFile) and detaches it on close. Writes stay
 * in JS: they go into the same bytes (or rebind), so reads here see them.
 *
 * F.m guards the table; the C side holds a reference to each array so its
 * bytes outlive a JS replacement until rebind/detach (JS thread) drops it.
 */
#include <pthread.h>
#include <stdint.h>
#include <string.h>

#include "wine_bind.h"

#define FS_MAX 1024

typedef struct {
    uint32_t h;                   /* 0: free */
    JSValue arr;
    const uint8_t *data;
    uint64_t len, pos;
} FEnt;

static struct {
    pthread_mutex_t m;
    FEnt e[FS_MAX];
    int n;                        /* entries in use (a fast "none" check) */
    JSRuntime *rt;
} F = { .m = PTHREAD_MUTEX_INITIALIZER };

/* Calls answered here since the last env.wine.fs.stats() (F.m held). */
static uint32_t n_read, n_eof, n_seek, n_size;
static FEnt *find(uint32_t h) {
    if (!h || !F.n) return NULL;
    for (int i = 0; i < FS_MAX; i++) if (F.e[i].h == h) return &F.e[i];
    return NULL;
}

/* Guest bytes [ga, ga+n) <- src, a page at a time (sparse VirtualAlloc
 * backings are not contiguous in wasm memory). 0 on a bad address. */
static int to_guest(struct w2c_host *h, uint32_t ga, const uint8_t *src, uint64_t n) {
    uint64_t done = 0;
    while (done < n) {
        uint32_t g = ga + (uint32_t)done;
        uint64_t chunk = 4096 - (g & 4095);
        if (chunk > n - done) chunk = n - done;
        uint32_t wa = w2c_wa_guest_to_wasm(h->wa, g);
        if (!wa || (uint64_t)wa + chunk > h->mem->size) return 0;
        memcpy((uint8_t *)h->mem->data + wa, src + done, (size_t)chunk);
        done += chunk;
    }
    return 1;
}

/* F.m held. lib/_wine.js fs_read_file. */
static void read_locked(struct w2c_host *h, FEnt *e, uint32_t buf, uint32_t n, uint32_t nread) {
    uint64_t take = e->pos < e->len ? e->len - e->pos : 0;
    n_read++;
    if (!take) n_eof++;
    if (take > n) take = n;
    if (take && !to_guest(h, buf, e->data + e->pos, take)) take = 0;
    e->pos += take;
    if (nread) w2c_wa_guest_write32(h->wa, nread, (uint32_t)take);
}
static uint32_t seek_locked(FEnt *e, uint32_t dist, uint32_t method) {
    n_seek++;
    int64_t base = method == 1 ? (int64_t)e->pos : method == 2 ? (int64_t)e->len : 0;
    int64_t p = base + (int32_t)dist;
    e->pos = p > 0 ? (uint64_t)p : 0;
    return (uint32_t)e->pos;
}

#define BEGIN(hd) if (!F.n) return 0; pthread_mutex_lock(&F.m); FEnt *e = find(hd); \
    if (!e) { pthread_mutex_unlock(&F.m); return 0; }
#define END(v) *ret = (v); pthread_mutex_unlock(&F.m); return 1

/* The trailing argument the JS imports ignore too (an OVERLAPPED). */
int wine_fs_read_file(struct w2c_host *h, uint32_t hd, uint32_t buf, uint32_t n, uint32_t nread, uint32_t x, uint32_t *ret) {
    (void)x;
    BEGIN(hd);
    read_locked(h, e, buf, n, nread);
    END(1);
}
int wine_fs_read_file_result(struct w2c_host *h, uint32_t hd, uint32_t buf, uint32_t n, uint32_t nread, uint32_t x, uint32_t *ret) {
    (void)x;
    BEGIN(hd);
    read_locked(h, e, buf, n, nread);
    END(0);
}
int wine_fs_read_file_at(struct w2c_host *h, uint32_t hd, uint32_t buf, uint32_t n, uint32_t nread,
                         uint32_t lo, uint32_t hi, uint32_t x, uint32_t *ret) {
    (void)x;
    BEGIN(hd);
    if (nread) w2c_wa_guest_write32(h->wa, nread, 0);
    if (hi) { END(38); }                                  /* ERROR_HANDLE_EOF */
    uint64_t keep = e->pos;
    e->pos = lo;
    read_locked(h, e, buf, n, nread);
    int moved = e->pos != lo;
    e->pos = keep;
    END(n && !moved ? 38 : 0);
}
int wine_fs_set_file_pointer(struct w2c_host *h, uint32_t hd, uint32_t dist, uint32_t method, uint32_t *ret) {
    (void)h;
    BEGIN(hd);
    END(seek_locked(e, dist, method));
}
int wine_fs_seek_result(struct w2c_host *h, uint32_t hd, uint32_t low, uint32_t high, uint32_t method,
                        uint32_t result, uint32_t *ret) {
    BEGIN(hd);
    uint32_t p = seek_locked(e, low, method);
    if ((uint64_t)result + 4 <= h->mem->size) memcpy((uint8_t *)h->mem->data + result, &p, 4);
    if (high) w2c_wa_guest_write32(h->wa, high, 0);
    END(0);
}
int wine_fs_get_file_size(struct w2c_host *h, uint32_t hd, uint32_t *ret) {
    (void)h;
    BEGIN(hd);
    n_size++;
    END((uint32_t)e->len);
}

/* ---- env.wine.fs (JS thread) --------------------------------------------- */
static int bytes_of(JSContext *c, JSValueConst v, const uint8_t **data, uint64_t *len) {
    size_t off = 0, n = 0, el = 0, size = 0;
    JSValue ab = JS_GetTypedArrayBuffer(c, v, &off, &n, &el);
    if (JS_IsException(ab)) { JS_FreeValue(c, JS_GetException(c)); return 0; }
    uint8_t *p = JS_GetArrayBuffer(c, &size, ab);
    JS_FreeValue(c, ab);
    if (el != 1 || (!p && n) || off + n > size) return 0;
    *data = p ? p + off : NULL;
    *len = n;
    return 1;
}
/* attach(h, u8) -> true; rebind(h, u8) -> true (false: detached, not a
 * plain Uint8Array). Both keep the position. */
static JSValue bind(JSContext *c, int argc, JSValueConst *v, int fresh) {
    uint32_t hd = 0;
    if (argc < 2 || JS_ToUint32(c, &hd, v[0]) || !hd) return JS_FALSE;
    const uint8_t *d = NULL;
    uint64_t n = 0;
    int ok = bytes_of(c, v[1], &d, &n);
    F.rt = JS_GetRuntime(c);
    JSValue drop = JS_UNDEFINED;
    pthread_mutex_lock(&F.m);
    FEnt *e = find(hd);
    if (!e && fresh && ok)
        for (int i = 0; i < FS_MAX; i++) if (!F.e[i].h) { e = &F.e[i]; e->h = hd; e->pos = 0; e->arr = JS_UNDEFINED; F.n++; break; }
    if (e) {
        drop = e->arr;
        if (ok) { e->arr = JS_DupValue(c, v[1]); e->data = d; e->len = n; }
        else { e->h = 0; e->arr = JS_UNDEFINED; F.n--; }
    }
    pthread_mutex_unlock(&F.m);
    JS_FreeValue(c, drop);
    return JS_NewBool(c, e && ok);
}
static JSValue js_attach(JSContext *c, JSValueConst t, int argc, JSValueConst *v) { (void)t; return bind(c, argc, v, 1); }
static JSValue js_rebind(JSContext *c, JSValueConst t, int argc, JSValueConst *v) { (void)t; return bind(c, argc, v, 0); }
/* detach(h) -> the position it had (or -1). */
static JSValue js_detach(JSContext *c, JSValueConst t, int argc, JSValueConst *v) {
    (void)t;
    uint32_t hd = 0;
    if (argc < 1 || JS_ToUint32(c, &hd, v[0])) return JS_NewInt32(c, -1);
    JSValue drop = JS_UNDEFINED;
    double pos = -1;
    pthread_mutex_lock(&F.m);
    FEnt *e = find(hd);
    if (e) { drop = e->arr; pos = (double)e->pos; e->h = 0; e->arr = JS_UNDEFINED; F.n--; }
    pthread_mutex_unlock(&F.m);
    JS_FreeValue(c, drop);
    return JS_NewFloat64(c, pos);
}
static JSValue js_pos(JSContext *c, JSValueConst t, int argc, JSValueConst *v) {
    (void)t;
    uint32_t hd = 0;
    double pos = 0;
    if (argc > 0) JS_ToUint32(c, &hd, v[0]);
    pthread_mutex_lock(&F.m);
    FEnt *e = find(hd);
    if (e) pos = (double)e->pos;
    pthread_mutex_unlock(&F.m);
    return JS_NewFloat64(c, pos);
}
static JSValue js_set_pos(JSContext *c, JSValueConst t, int argc, JSValueConst *v) {
    (void)t;
    uint32_t hd = 0;
    double p = 0;
    if (argc < 2 || JS_ToUint32(c, &hd, v[0]) || JS_ToFloat64(c, &p, v[1])) return JS_UNDEFINED;
    pthread_mutex_lock(&F.m);
    FEnt *e = find(hd);
    if (e) e->pos = p > 0 ? (uint64_t)p : 0;
    pthread_mutex_unlock(&F.m);
    return JS_UNDEFINED;
}
/* Every entry, on the JS thread (a guest closing) or from wine_free. */
static void clear_rt(JSRuntime *rt) {
    JSValue drop[FS_MAX];
    int nd = 0;
    pthread_mutex_lock(&F.m);
    for (int i = 0; i < FS_MAX; i++) if (F.e[i].h) { drop[nd++] = F.e[i].arr; F.e[i].h = 0; F.e[i].arr = JS_UNDEFINED; }
    F.n = 0;
    pthread_mutex_unlock(&F.m);
    for (int i = 0; i < nd; i++) if (rt) JS_FreeValueRT(rt, drop[i]);
}
static JSValue js_clear(JSContext *c, JSValueConst t, int argc, JSValueConst *v) {
    (void)t; (void)argc; (void)v;
    clear_rt(JS_GetRuntime(c));
    return JS_UNDEFINED;
}
void wine_fs_clear(void) { clear_rt(F.rt); }
/* stats() -> {reads, eof, seeks, sizes, open} since the last call. */
static JSValue js_stats(JSContext *c, JSValueConst t, int argc, JSValueConst *v) {
    (void)t; (void)argc; (void)v;
    JSValue o = JS_NewObject(c);
    pthread_mutex_lock(&F.m);
    JS_SetPropertyStr(c, o, "reads", JS_NewUint32(c, n_read));
    JS_SetPropertyStr(c, o, "eof", JS_NewUint32(c, n_eof));
    JS_SetPropertyStr(c, o, "seeks", JS_NewUint32(c, n_seek));
    JS_SetPropertyStr(c, o, "sizes", JS_NewUint32(c, n_size));
    JS_SetPropertyStr(c, o, "open", JS_NewInt32(c, F.n));
    n_read = n_eof = n_seek = n_size = 0;
    pthread_mutex_unlock(&F.m);
    return o;
}

void wine_fs_install(JSContext *c, JSValue wine) {
    JSValue o = JS_NewObject(c);
    JS_SetPropertyStr(c, o, "attach", JS_NewCFunction(c, js_attach, "attach", 2));
    JS_SetPropertyStr(c, o, "rebind", JS_NewCFunction(c, js_rebind, "rebind", 2));
    JS_SetPropertyStr(c, o, "detach", JS_NewCFunction(c, js_detach, "detach", 1));
    JS_SetPropertyStr(c, o, "pos", JS_NewCFunction(c, js_pos, "pos", 1));
    JS_SetPropertyStr(c, o, "setPos", JS_NewCFunction(c, js_set_pos, "setPos", 2));
    JS_SetPropertyStr(c, o, "clear", JS_NewCFunction(c, js_clear, "clear", 0));
    JS_SetPropertyStr(c, o, "stats", JS_NewCFunction(c, js_stats, "stats", 0));
    JS_SetPropertyStr(c, wine, "fs", o);
}
