/* engine/wine/gps/gps_service.c -- see gps_service.h. */
#include "gps_service.h"
#include "gps_exec.h"
#include "gps_gles.h"
#include "gps_layout.h"

#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#define MAX_DEVICES 8
#define MAX_FRAMES 8
#define SYNC_TIMEOUT_S 30

typedef struct Device {
    int used, closing, failed;
    uint32_t key;                 /* seq_counter address, or the ring */
    uint32_t rings[GPS_RING_MAX];
    int nrings;
    uint8_t* mem;
    uint64_t mem_bytes;
    GpsExec* exec;
    int backend_tried;
    int queued;
    uint64_t want, done;
    GpsStats seen;                /* the exec's counters at the last drain */
} Device;

typedef struct {
    GpsFrameInfo info;
    uint8_t* px;
    size_t cap;
} Frame;

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_cv = PTHREAD_COND_INITIALIZER;
static Device g_dev[MAX_DEVICES];
static GpsPostFn g_post;
static int g_mode = -1;           /* 0 off, 1 GL, 2 null */
static Frame g_frames[MAX_FRAMES];
static uint32_t g_serial;
static GpsServiceStats g_st;

static void pick_mode(void) {
    if (g_mode >= 0) return;
    const char* e = getenv("BERRRY_GPS");
    if (e && !strcmp(e, "0")) g_mode = 0;
    else if (e && !strcmp(e, "null")) g_mode = 2;
    else g_mode = g_post ? 1 : 0;
}

int gps_service_available(void) {
    pthread_mutex_lock(&g_mu);
    pick_mode();
    int on = g_mode != 0;
    pthread_mutex_unlock(&g_mu);
    return on;
}

void gps_service_configure(GpsPostFn post) {
    pthread_mutex_lock(&g_mu);
    g_post = post;
    g_mode = -1;
    pick_mode();
    snprintf(g_st.backend, sizeof g_st.backend, "%s", g_mode == 1 ? "gles (pending)" : g_mode == 2 ? "null" : "none");
    pthread_mutex_unlock(&g_mu);
}

static uint64_t now_us(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (uint64_t)t.tv_sec * 1000000u + (uint64_t)t.tv_nsec / 1000u;
}

static inline uint32_t ld(uint8_t* mem, uint32_t h, uint32_t off) {
    return __atomic_load_n((uint32_t*)(mem + h + off), __ATOMIC_ACQUIRE);
}

/* ---- frames (GL thread writes, JS thread reads) ---- */

static void on_present(void* user, const GpsPresentInfo* p, const uint8_t* rgba) {
    (void)user;
    size_t n = (size_t)p->w * p->h * 4;
    pthread_mutex_lock(&g_mu);
    Frame* f = NULL;
    for (int i = 0; i < MAX_FRAMES; i++)
        if (g_frames[i].px && g_frames[i].info.surface == p->surface) { f = &g_frames[i]; break; }
    if (!f) for (int i = 0; i < MAX_FRAMES; i++) if (!g_frames[i].px) { f = &g_frames[i]; break; }
    if (!f) {   /* evict the oldest */
        f = &g_frames[0];
        for (int i = 1; i < MAX_FRAMES; i++) if ((int32_t)(g_frames[i].info.serial - f->info.serial) < 0) f = &g_frames[i];
    }
    if (f->cap < n) {
        uint8_t* q = (uint8_t*)realloc(f->px, n);
        if (!q) { pthread_mutex_unlock(&g_mu); return; }
        f->px = q;
        f->cap = n;
    }
    memcpy(f->px, rgba, n);
    f->info.surface = p->surface;
    f->info.stamp = p->stamp;
    f->info.dst_x = p->dst_x;
    f->info.dst_y = p->dst_y;
    f->info.w = p->w;
    f->info.h = p->h;
    f->info.serial = __atomic_add_fetch(&g_serial, 1, __ATOMIC_RELEASE);
    g_st.presents++;
    pthread_mutex_unlock(&g_mu);
}

int gps_service_frames(GpsFrameInfo* out, int max) {
    int n = 0;
    pthread_mutex_lock(&g_mu);
    for (int i = 0; i < MAX_FRAMES && n < max; i++) if (g_frames[i].px) out[n++] = g_frames[i].info;
    pthread_mutex_unlock(&g_mu);
    return n;
}

uint32_t gps_service_serial(void) { return __atomic_load_n(&g_serial, __ATOMIC_ACQUIRE); }

int gps_service_blit(uint32_t surface, uint8_t* dst, int dw, int dh, int dx, int dy, int cx, int cy, int cw, int ch) {
    int drawn = 0;
    if (cx < 0) { cw += cx; cx = 0; }
    if (cy < 0) { ch += cy; cy = 0; }
    if (cx + cw > dw) cw = dw - cx;
    if (cy + ch > dh) ch = dh - cy;
    pthread_mutex_lock(&g_mu);
    for (int i = 0; i < MAX_FRAMES; i++) {
        Frame* f = &g_frames[i];
        if (!f->px || f->info.surface != surface) continue;
        int x0 = dx > cx ? dx : cx, x1 = dx + f->info.w < cx + cw ? dx + f->info.w : cx + cw;
        int y0 = dy > cy ? dy : cy, y1 = dy + f->info.h < cy + ch ? dy + f->info.h : cy + ch;
        for (int y = y0; y < y1; y++)
            memcpy(dst + ((size_t)y * dw + x0) * 4, f->px + ((size_t)(y - dy) * f->info.w + (x0 - dx)) * 4, (size_t)(x1 - x0) * 4);
        drawn = x1 > x0 && y1 > y0;
        break;
    }
    pthread_mutex_unlock(&g_mu);
    return drawn;
}

static void drop_frames_locked(int all, uint32_t surface) {
    int any = 0;
    for (int i = 0; i < MAX_FRAMES; i++)
        if (g_frames[i].px && (all || g_frames[i].info.surface == surface)) {
            free(g_frames[i].px);
            memset(&g_frames[i], 0, sizeof(Frame));
            any = 1;
        }
    if (any) __atomic_add_fetch(&g_serial, 1, __ATOMIC_RELEASE);
}

void gps_service_forget(uint32_t surface) {
    pthread_mutex_lock(&g_mu);
    drop_frames_locked(0, surface);
    pthread_mutex_unlock(&g_mu);
}

void gps_service_stats(GpsServiceStats* out) {
    pthread_mutex_lock(&g_mu);
    *out = g_st;
    pthread_mutex_unlock(&g_mu);
}

/* ---- drains ---- */

/* The exec's counters are per device and start over with each one (a
 * program that closes its context and opens another, two at once): add what
 * this device ran since its last drain, so the totals only grow. */
static void note_stats(Device* d, int n) {
    const GpsStats* s = gps_exec_stats(d->exec);
    GpsStats* o = &d->seen;
    g_st.drains++;
    g_st.records += s->records - o->records;
    g_st.draws += s->draws - o->draws;
    g_st.upload_bytes += s->upload_bytes - o->upload_bytes;
    for (int i = 0; i < GPS_STATS_OPS && i < GPS_OP_COUNT; i++) {
        g_st.counts[i] += s->counts[i] - o->counts[i];
        g_st.op_us[i] += s->op_us[i] - o->op_us[i];
    }
    *o = *s;
    if (n < 0) {
        g_st.errors++;
        snprintf(g_st.error, sizeof g_st.error, "%s", gps_exec_error(d->exec));
    }
}

/* Runs where records execute: the GL thread (mode 1) or inline (mode 2). */
static void drain_job(void* arg) {
    Device* d = (Device*)arg;
    pthread_mutex_lock(&g_mu);
    d->queued = 0;
    uint64_t target = d->want;
    uint32_t rings[GPS_RING_MAX];
    int nr = d->nrings;
    memcpy(rings, d->rings, sizeof rings);
    uint8_t* mem = d->mem;
    uint64_t mem_bytes = d->mem_bytes;
    int closing = d->closing;
    pthread_mutex_unlock(&g_mu);

    if (!d->exec && !d->backend_tried) {
        d->backend_tried = 1;
        if (g_mode == 1) {
            GpsGles* gl = gps_gles_new();
            if (gl) {
                gps_gles_on_present(gl, on_present, NULL);
                d->exec = gps_exec_new(&gps_gles_ops, gl);
                pthread_mutex_lock(&g_mu);
                snprintf(g_st.backend, sizeof g_st.backend, "gles: %s", gps_gles_renderer(gl));
                pthread_mutex_unlock(&g_mu);
            }
        } else d->exec = gps_exec_new(NULL, NULL);
        if (!d->exec) d->failed = 1;
    }
    if (d->exec) {
        uint64_t t0 = now_us();
        int n = gps_exec_drain(d->exec, mem, mem_bytes, rings, nr);
        if (g_mode == 1) gps_gles_unbind(NULL);
        uint64_t dt = now_us() - t0;
        pthread_mutex_lock(&g_mu);
        g_st.busy_us += dt;
        note_stats(d, n);
        pthread_mutex_unlock(&g_mu);
        if (closing) {
            gps_exec_free(d->exec);
            d->exec = NULL;
            if (g_mode == 1) gps_gles_unbind(NULL);
        }
    }
    pthread_mutex_lock(&g_mu);
    if (closing) {
        memset(d, 0, sizeof *d);
        g_st.devices--;
        /* The program left its GPU mode (grSstWinClose, Release): its
         * windows are GDI again. */
        drop_frames_locked(1, 0);
    }
    d->done = target;   /* after a close: d is zeroed, done = want = target */
    if (closing) d->want = target;
    pthread_cond_broadcast(&g_cv);
    pthread_mutex_unlock(&g_mu);
}

static Device* device_for(uint8_t* mem, uint64_t mem_bytes, uint32_t ring) {
    uint32_t key = ld(mem, ring, GPS_O_RING_SEQ_COUNTER);
    if (!key) key = ring;
    Device* d = NULL;
    for (int i = 0; i < MAX_DEVICES; i++)
        if (g_dev[i].used && g_dev[i].key == key) { d = &g_dev[i]; break; }
    if (!d) {
        for (int i = 0; i < MAX_DEVICES; i++) if (!g_dev[i].used) { d = &g_dev[i]; break; }
        if (!d) return NULL;
        memset(d, 0, sizeof *d);
        d->used = 1;
        d->key = key;
        g_st.devices++;
    }
    d->mem = mem;
    d->mem_bytes = mem_bytes;
    int have = 0;
    for (int i = 0; i < d->nrings; i++) if (d->rings[i] == ring) have = 1;
    if (!have && d->nrings < GPS_RING_MAX) d->rings[d->nrings++] = ring;
    return d;
}

uint32_t gps_service_kick(uint8_t* mem, uint64_t mem_bytes, uint32_t ring, uint32_t mode) {
    if ((uint64_t)ring + GPS_SZ_RING > mem_bytes || (ring & 3)) return 0;
    pthread_mutex_lock(&g_mu);
    pick_mode();
    g_st.kicks++;
    if (g_mode == 0) { pthread_mutex_unlock(&g_mu); return 0; }
    Device* d = device_for(mem, mem_bytes, ring);
    if (!d || d->failed) { pthread_mutex_unlock(&g_mu); return 0; }
    if (mode == GPS_KICK_CLOSE) d->closing = 1;
    uint64_t want = ++d->want;
    if (g_mode == 2) {
        /* Null: inline on the kicking thread, one drain at a time. */
        static pthread_mutex_t null_mu = PTHREAD_MUTEX_INITIALIZER;
        d->queued = 1;
        pthread_mutex_unlock(&g_mu);
        pthread_mutex_lock(&null_mu);
        drain_job(d);
        pthread_mutex_unlock(&null_mu);
        return 1;
    }
    if (!d->queued) {
        d->queued = 1;
        GpsPostFn post = g_post;
        pthread_mutex_unlock(&g_mu);
        post(drain_job, d);
        pthread_mutex_lock(&g_mu);
    }
    if (mode == GPS_KICK_ASYNC) { pthread_mutex_unlock(&g_mu); return 1; }
    g_st.sync_kicks++;
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    ts.tv_sec += SYNC_TIMEOUT_S;
    /* A CLOSE zeroes the device: its key goes, so wait on done or unused. */
    uint32_t key = d->key;
    int rc = 0;
    uint64_t w0 = now_us();
    while (d->used && d->key == key && d->done < want && rc != ETIMEDOUT) rc = pthread_cond_timedwait(&g_cv, &g_mu, &ts);
    g_st.sync_wait_us += now_us() - w0;
    if (rc == ETIMEDOUT) g_st.timeouts++;
    /* The first SYNC answers whether an executor exists at all. */
    uint32_t r = (d->used && d->key == key && d->failed) ? 0 : 1;
    pthread_mutex_unlock(&g_mu);
    return r;
}

static void reset_job(void* arg) {
    (void)arg;
    for (int i = 0; i < MAX_DEVICES; i++) {
        Device* d = &g_dev[i];
        if (d->exec) { gps_exec_free(d->exec); d->exec = NULL; }
    }
    if (g_mode == 1) gps_gles_unbind(NULL);
    pthread_mutex_lock(&g_mu);
    for (int i = 0; i < MAX_DEVICES; i++) memset(&g_dev[i], 0, sizeof(Device));
    g_st.devices = 0;
    drop_frames_locked(1, 0);
    pthread_cond_broadcast(&g_cv);
    pthread_mutex_unlock(&g_mu);
}

void gps_service_reset(void) {
    pthread_mutex_lock(&g_mu);
    int any = 0;
    for (int i = 0; i < MAX_DEVICES; i++) if (g_dev[i].used) any = 1;
    int mode = g_mode;
    GpsPostFn post = g_post;
    pthread_mutex_unlock(&g_mu);
    if (!any) {
        /* No device: no GL state to drop, and this is the JS thread (no GL
         * context here), so only the frame store is cleared. */
        pthread_mutex_lock(&g_mu);
        drop_frames_locked(1, 0);
        pthread_mutex_unlock(&g_mu);
        return;
    }
    if (mode != 1 || !post) { reset_job(NULL); return; }
    pthread_mutex_lock(&g_mu);
    post(reset_job, NULL);
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    ts.tv_sec += 5;
    int rc = 0;
    for (;;) {
        int still = 0;
        for (int i = 0; i < MAX_DEVICES; i++) if (g_dev[i].used) still = 1;
        if (!still || rc == ETIMEDOUT) break;
        rc = pthread_cond_timedwait(&g_cv, &g_mu, &ts);
    }
    pthread_mutex_unlock(&g_mu);
}
