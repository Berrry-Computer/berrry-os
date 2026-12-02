/* env.pcm on Android: one 44.1 kHz mono PCM16 output stream through AAudio,
 * with the contract of iOS's PCMPlayer.m (hosts/ios), so lib/_tone.js and
 * lib/_wine_audio.js run unchanged on both:
 *
 *   env.pcm.start()     -> {playing, frames, lead, queued, error}   (re)opens it
 *   env.pcm.write(u8)   -> Promise, resolved once those bytes have been heard,
 *                          rejected when the queue is full (64) or the stream stops
 *   env.pcm.status()    -> {playing, frames, lead, queued, error}
 *   env.pcm.stop()
 *
 * `frames` is the frame being heard now, silence included (iOS: the player
 * node's sample time): AAudio's presentation timestamp run forward to now, so
 * it moves smoothly instead of in callback-sized jumps. `lead` (Android only)
 * is how far ahead of that the device pulls: a mixer pacing on `frames` must
 * keep at least that much written, or the callback pads with silence.
 * The data callback runs on AAudio's real-time thread and only touches the
 * ring and atomics; promises are settled on the JS thread by pcm_pump(). */
#include "pcm_android.h"

#include <aaudio/AAudio.h>
#include <errno.h>
#include <android/log.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, "VibePCM", __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, "VibePCM", __VA_ARGS__)

#define PCM_RATE 44100
#define RING (1 << 18)            /* frames, ~5.9 s: 8 chunks of a long tone fit */
/* Writes not yet heard. A mixer keeps `lead` + a block written in 20 ms
 * blocks; on the A142 (burst 1885, buffer 3770 frames) that is ~7.5 blocks,
 * so a cap of 8 refused a block every few writes ("PCM queue is full") and
 * each refusal was a 20 ms hole in the sound. The ring (RING) is the real
 * limit; this only bounds the promises. */
#define MAX_PENDING 64
#define MAX_CHUNK (2 * 1024 * 1024) /* frames; iOS caps a write at 4 MB of bytes */

static AAudioStream *g_stream;
static int16_t g_ring[RING];
/* Total frames written / consumed since start; the ring index is mod RING.
 * Written by the JS thread / the callback respectively. */
static _Atomic uint64_t g_wr, g_rd, g_frames;
static _Atomic int g_failed;
static _Atomic uint32_t g_short;  /* callbacks padded with silence after the first write */
static uint64_t g_heard;          /* last `frames` reported: never goes back */
static char g_error[128];
static pthread_mutex_t g_err_mutex = PTHREAD_MUTEX_INITIALIZER;

typedef struct { uint64_t end; JSValue resolve, reject; } Pending;
static Pending g_pending[MAX_PENDING];
static int g_npending;
static JSContext *g_pctx;

static void set_error(const char *msg) {
    pthread_mutex_lock(&g_err_mutex);
    snprintf(g_error, sizeof g_error, "%s", msg ? msg : "");
    pthread_mutex_unlock(&g_err_mutex);
}

static aaudio_data_callback_result_t on_data(AAudioStream *s, void *user, void *audio, int32_t n) {
    (void)s; (void)user;
    int16_t *out = (int16_t *)audio;
    uint64_t rd = atomic_load_explicit(&g_rd, memory_order_relaxed);
    uint64_t wr = atomic_load_explicit(&g_wr, memory_order_acquire);
    uint64_t have = wr - rd;
    int32_t take = have < (uint64_t)n ? (int32_t)have : n;
    for (int32_t i = 0; i < take; i++) out[i] = g_ring[(rd + (uint64_t)i) & (RING - 1)];
    if (take < n) {
        memset(out + take, 0, (size_t)(n - take) * sizeof(int16_t));
        if (wr) atomic_fetch_add_explicit(&g_short, 1, memory_order_relaxed);
    }
    atomic_store_explicit(&g_rd, rd + (uint64_t)take, memory_order_release);
    atomic_fetch_add_explicit(&g_frames, (uint64_t)n, memory_order_relaxed);
    return AAUDIO_CALLBACK_RESULT_CONTINUE;
}

static void on_error(AAudioStream *s, void *user, aaudio_result_t err) {
    (void)s; (void)user;
    /* A device change (headphones, BT) disconnects the stream; the next
     * start() reopens it. Nothing may close the stream from this thread. */
    set_error(AAudio_convertResultToText(err));
    atomic_store(&g_failed, 1);
}

static void settle_all(JSContext *ctx, const char *why) {
    for (int i = 0; i < g_npending; i++) {
        if (ctx) {
            JSValue msg = JS_NewString(ctx, why);
            JSValue r = JS_Call(ctx, g_pending[i].reject, JS_UNDEFINED, 1, &msg);
            JS_FreeValue(ctx, r);
            JS_FreeValue(ctx, msg);
            JS_FreeValue(ctx, g_pending[i].resolve);
            JS_FreeValue(ctx, g_pending[i].reject);
        }
    }
    g_npending = 0;
}

static void close_stream(void) {
    if (!g_stream) return;
    AAudioStream_requestStop(g_stream);
    AAudioStream_close(g_stream);
    g_stream = NULL;
}

static int playing(void) {
    if (!g_stream || atomic_load(&g_failed)) return 0;
    aaudio_stream_state_t st = AAudioStream_getState(g_stream);
    return st == AAUDIO_STREAM_STATE_STARTED || st == AAUDIO_STREAM_STATE_STARTING;
}

/* The frame at the speaker now. Before the first timestamp (and if the
 * device has none) assume the whole device buffer is still ahead of it. */
static uint64_t heard_now(void) {
    uint64_t pulled = atomic_load(&g_frames), h = 0;
    if (!g_stream) return g_heard;
    int64_t pos = 0, ns = 0;
    if (AAudioStream_getTimestamp(g_stream, CLOCK_MONOTONIC, &pos, &ns) == AAUDIO_OK && pos >= 0) {
        struct timespec ts;
        clock_gettime(CLOCK_MONOTONIC, &ts);
        int64_t dt = (int64_t)ts.tv_sec * 1000000000LL + ts.tv_nsec - ns;
        double f = (double)pos + (dt > 0 ? (double)dt * PCM_RATE / 1e9 : 0);
        h = f > 0 ? (uint64_t)f : 0;
    } else {
        uint64_t buf = (uint64_t)AAudioStream_getBufferSizeInFrames(g_stream);
        h = pulled > buf ? pulled - buf : 0;
    }
    if (h > pulled) h = pulled;
    if (h < g_heard) h = g_heard;
    return g_heard = h;
}

static JSValue status_obj(JSContext *ctx) {
    JSValue o = JS_NewObject(ctx);
    uint64_t heard = heard_now(), pulled = atomic_load(&g_frames);
    int32_t burst = g_stream ? AAudioStream_getFramesPerBurst(g_stream) : 0;
    JS_SetPropertyStr(ctx, o, "playing", JS_NewBool(ctx, playing()));
    JS_SetPropertyStr(ctx, o, "frames", JS_NewFloat64(ctx, (double)heard));
    JS_SetPropertyStr(ctx, o, "lead", JS_NewFloat64(ctx, (double)(pulled - heard) + (burst > 0 ? burst : 0)));
    JS_SetPropertyStr(ctx, o, "queued", JS_NewInt32(ctx, g_npending));
    JS_SetPropertyStr(ctx, o, "underruns", JS_NewInt64(ctx, atomic_load(&g_short)));
    static uint64_t last_log;
    if (playing() && heard - last_log >= 10 * PCM_RATE) {   /* every 10 s heard */
        last_log = heard;
        LOGI("heard %llu pulled %llu buffered %llu underruns %u", (unsigned long long)heard,
             (unsigned long long)pulled, (unsigned long long)(atomic_load(&g_wr) - atomic_load(&g_rd)),
             (unsigned)atomic_load(&g_short));
    }
    pthread_mutex_lock(&g_err_mutex);
    JS_SetPropertyStr(ctx, o, "error", JS_NewString(ctx, g_error));
    pthread_mutex_unlock(&g_err_mutex);
    return o;
}

static void stop_here(JSContext *ctx) {
    close_stream();
    settle_all(ctx, "PCM playback stopped");
    atomic_store(&g_wr, 0); atomic_store(&g_rd, 0); atomic_store(&g_frames, 0);
    g_heard = 0; atomic_store(&g_short, 0);
}

static JSValue js_pcm_start(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    stop_here(ctx);
    set_error("");
    atomic_store(&g_failed, 0);
    AAudioStreamBuilder *b = NULL;
    aaudio_result_t r = AAudio_createStreamBuilder(&b);
    if (r != AAUDIO_OK) { set_error(AAudio_convertResultToText(r)); return status_obj(ctx); }
    AAudioStreamBuilder_setDirection(b, AAUDIO_DIRECTION_OUTPUT);
    AAudioStreamBuilder_setSampleRate(b, PCM_RATE);
    AAudioStreamBuilder_setChannelCount(b, 1);
    AAudioStreamBuilder_setFormat(b, AAUDIO_FORMAT_PCM_I16);
    AAudioStreamBuilder_setSharingMode(b, AAUDIO_SHARING_MODE_SHARED);
    AAudioStreamBuilder_setPerformanceMode(b, AAUDIO_PERFORMANCE_MODE_NONE);
    AAudioStreamBuilder_setDataCallback(b, on_data, NULL);
    AAudioStreamBuilder_setErrorCallback(b, on_error, NULL);
    r = AAudioStreamBuilder_openStream(b, &g_stream);
    AAudioStreamBuilder_delete(b);
    if (r != AAUDIO_OK) { g_stream = NULL; set_error(AAudio_convertResultToText(r)); return status_obj(ctx); }
    /* The stream must run at our rate: AAudio resamples when asked for one. */
    if (AAudioStream_getSampleRate(g_stream) != PCM_RATE || AAudioStream_getFormat(g_stream) != AAUDIO_FORMAT_PCM_I16) {
        close_stream(); set_error("Audio output format unavailable"); return status_obj(ctx);
    }
    /* Two bursts of device buffer: enough not to glitch, no more latency. */
    int32_t burst = AAudioStream_getFramesPerBurst(g_stream);
    if (burst > 0) AAudioStream_setBufferSizeInFrames(g_stream, 2 * burst);
    r = AAudioStream_requestStart(g_stream);
    if (r != AAUDIO_OK) { close_stream(); set_error(AAudio_convertResultToText(r)); return status_obj(ctx); }
    LOGI("start: %d Hz mono, burst %d, buffer %d of %d frames", PCM_RATE, burst,
         AAudioStream_getBufferSizeInFrames(g_stream), AAudioStream_getBufferCapacityInFrames(g_stream));
    return status_obj(ctx);
}

static JSValue js_pcm_stop(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    stop_here(ctx);
    return JS_UNDEFINED;
}

static JSValue js_pcm_status(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    return status_obj(ctx);
}

static JSValue rejected(JSContext *ctx, const char *why) {
    JSValue fns[2];
    JSValue p = JS_NewPromiseCapability(ctx, fns);
    if (JS_IsException(p)) return p;
    JSValue msg = JS_NewString(ctx, why);
    JSValue r = JS_Call(ctx, fns[1], JS_UNDEFINED, 1, &msg);
    JS_FreeValue(ctx, r); JS_FreeValue(ctx, msg);
    JS_FreeValue(ctx, fns[0]); JS_FreeValue(ctx, fns[1]);
    return p;
}

static JSValue js_pcm_write(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc != 1) return JS_ThrowTypeError(ctx, "Expected PCM16 Uint8Array");
    size_t off = 0, len = 0, el = 0, size = 0;
    JSValue buf = JS_GetTypedArrayBuffer(ctx, argv[0], &off, &len, &el);
    if (JS_IsException(buf)) return buf;
    uint8_t *bytes = JS_GetArrayBuffer(ctx, &size, buf);
    if (!bytes || el != 1 || !len || len % 2 || len / 2 > MAX_CHUNK || off > size || len > size - off) {
        JS_FreeValue(ctx, buf);
        return JS_ThrowTypeError(ctx, "Expected bounded mono PCM16 bytes");
    }
    if (!playing()) { JS_FreeValue(ctx, buf); return rejected(ctx, "PCM playback is not running"); }
    if (g_npending >= MAX_PENDING) { JS_FreeValue(ctx, buf); return rejected(ctx, "PCM queue is full"); }
    uint64_t n = len / 2;
    uint64_t wr = atomic_load_explicit(&g_wr, memory_order_relaxed);
    uint64_t rd = atomic_load_explicit(&g_rd, memory_order_acquire);
    if (wr - rd + n > RING) { JS_FreeValue(ctx, buf); return rejected(ctx, "PCM queue is full"); }
    const uint8_t *src = bytes + off;
    for (uint64_t i = 0; i < n; i++)
        g_ring[(wr + i) & (RING - 1)] = (int16_t)(src[2 * i] | (src[2 * i + 1] << 8));
    JS_FreeValue(ctx, buf);
    atomic_store_explicit(&g_wr, wr + n, memory_order_release);
    JSValue fns[2];
    JSValue p = JS_NewPromiseCapability(ctx, fns);
    if (JS_IsException(p)) return p;
    g_pending[g_npending].end = wr + n;
    g_pending[g_npending].resolve = fns[0];
    g_pending[g_npending].reject = fns[1];
    g_npending++;
    g_pctx = ctx;
    return p;
}

int pcm_pump(JSContext *ctx) {
    if (!g_npending || ctx != g_pctx) return 0;
    if (atomic_load(&g_failed)) {
        close_stream();
        settle_all(ctx, "PCM playback stopped");
        return 1;
    }
    uint64_t rd = atomic_load_explicit(&g_rd, memory_order_acquire);
    int done = 0;
    while (done < g_npending && g_pending[done].end <= rd) {
        JSValue frames = JS_NewFloat64(ctx, (double)(g_pending[done].end - (done ? g_pending[done - 1].end : 0)));
        JSValue r = JS_Call(ctx, g_pending[done].resolve, JS_UNDEFINED, 1, &frames);
        JS_FreeValue(ctx, r); JS_FreeValue(ctx, frames);
        JS_FreeValue(ctx, g_pending[done].resolve);
        JS_FreeValue(ctx, g_pending[done].reject);
        done++;
    }
    if (done) {
        memmove(g_pending, g_pending + done, (size_t)(g_npending - done) * sizeof(Pending));
        g_npending -= done;
    }
    return done;
}

void pcm_forget_js(JSContext *ctx) {
    close_stream();
    /* The context is about to be freed: drop the promise functions without
     * calling into JS (a reload or exit, never a running program). */
    for (int i = 0; i < g_npending; i++) {
        if (ctx) { JS_FreeValue(ctx, g_pending[i].resolve); JS_FreeValue(ctx, g_pending[i].reject); }
    }
    g_npending = 0;
    g_pctx = NULL;
    atomic_store(&g_wr, 0); atomic_store(&g_rd, 0); atomic_store(&g_frames, 0);
    g_heard = 0;
}

void pcm_install(JSContext *ctx, JSValue env) {
    JSValue pcm = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, pcm, "start", JS_NewCFunction(ctx, js_pcm_start, "start", 0));
    JS_SetPropertyStr(ctx, pcm, "stop", JS_NewCFunction(ctx, js_pcm_stop, "stop", 0));
    JS_SetPropertyStr(ctx, pcm, "status", JS_NewCFunction(ctx, js_pcm_status, "status", 0));
    JS_SetPropertyStr(ctx, pcm, "write", JS_NewCFunction(ctx, js_pcm_write, "write", 1));
    JS_SetPropertyStr(ctx, env, "pcm", pcm);
}

/* ---- the native sink (BerrryHost.pcm_*) ------------------------------------------
 * The same stream setup as env.pcm (shared mode, two bursts of buffer), its
 * own stream and ring: the callback reads only the ring and atomics; the
 * mixer thread writes and asks for the position. */
#include <sys/resource.h>
#include <sys/syscall.h>
#include <unistd.h>

#define NRING (1 << 16)            /* frames, ~1.5 s */
static AAudioStream *n_stream;
static int16_t n_ring[NRING];
static _Atomic uint64_t n_wr, n_rd, n_pulled;
static _Atomic uint32_t n_short;
static _Atomic int n_failed;
static uint64_t n_heard;

static aaudio_data_callback_result_t n_on_data(AAudioStream *s, void *user, void *audio, int32_t n) {
    (void)s; (void)user;
    int16_t *out = (int16_t *)audio;
    uint64_t rd = atomic_load_explicit(&n_rd, memory_order_relaxed);
    uint64_t wr = atomic_load_explicit(&n_wr, memory_order_acquire);
    uint64_t have = wr - rd;
    int32_t take = have < (uint64_t)n ? (int32_t)have : n;
    for (int32_t i = 0; i < take; i++) out[i] = n_ring[(rd + (uint64_t)i) & (NRING - 1)];
    if (take < n) {
        memset(out + take, 0, (size_t)(n - take) * sizeof(int16_t));
        if (wr) atomic_fetch_add_explicit(&n_short, 1, memory_order_relaxed);
    }
    atomic_store_explicit(&n_rd, rd + (uint64_t)take, memory_order_release);
    atomic_fetch_add_explicit(&n_pulled, (uint64_t)n, memory_order_relaxed);
    return AAUDIO_CALLBACK_RESULT_CONTINUE;
}
static void n_on_error(AAudioStream *s, void *user, aaudio_result_t err) {
    (void)s; (void)user;
    LOGE("native: %s", AAudio_convertResultToText(err));
    atomic_store(&n_failed, 1);
}

void pcm_native_close(void) {
    if (n_stream) {
        AAudioStream_requestStop(n_stream);
        AAudioStream_close(n_stream);
        n_stream = NULL;
    }
    atomic_store(&n_wr, 0); atomic_store(&n_rd, 0); atomic_store(&n_pulled, 0);
    n_heard = 0;
}

int pcm_native_open(void) {
    pcm_native_close();
    atomic_store(&n_failed, 0);
    AAudioStreamBuilder *b = NULL;
    aaudio_result_t r = AAudio_createStreamBuilder(&b);
    if (r != AAUDIO_OK) { LOGE("native: %s", AAudio_convertResultToText(r)); return 0; }
    AAudioStreamBuilder_setDirection(b, AAUDIO_DIRECTION_OUTPUT);
    AAudioStreamBuilder_setSampleRate(b, PCM_RATE);
    AAudioStreamBuilder_setChannelCount(b, 1);
    AAudioStreamBuilder_setFormat(b, AAUDIO_FORMAT_PCM_I16);
    AAudioStreamBuilder_setSharingMode(b, AAUDIO_SHARING_MODE_SHARED);
    AAudioStreamBuilder_setPerformanceMode(b, AAUDIO_PERFORMANCE_MODE_NONE);
    AAudioStreamBuilder_setDataCallback(b, n_on_data, NULL);
    AAudioStreamBuilder_setErrorCallback(b, n_on_error, NULL);
    r = AAudioStreamBuilder_openStream(b, &n_stream);
    AAudioStreamBuilder_delete(b);
    if (r != AAUDIO_OK) { n_stream = NULL; LOGE("native open: %s", AAudio_convertResultToText(r)); return 0; }
    if (AAudioStream_getSampleRate(n_stream) != PCM_RATE || AAudioStream_getFormat(n_stream) != AAUDIO_FORMAT_PCM_I16) {
        LOGE("native: output format unavailable");
        pcm_native_close();
        return 0;
    }
    int32_t burst = AAudioStream_getFramesPerBurst(n_stream);
    if (burst > 0) AAudioStream_setBufferSizeInFrames(n_stream, 2 * burst);
    r = AAudioStream_requestStart(n_stream);
    if (r != AAUDIO_OK) { LOGE("native start: %s", AAudio_convertResultToText(r)); pcm_native_close(); return 0; }
    LOGI("native start: %d Hz mono, burst %d, buffer %d of %d frames", PCM_RATE, burst,
         AAudioStream_getBufferSizeInFrames(n_stream), AAudioStream_getBufferCapacityInFrames(n_stream));
    return 1;
}

int pcm_native_write(const int16_t *pcm, int n) {
    uint64_t wr = atomic_load_explicit(&n_wr, memory_order_relaxed);
    uint64_t rd = atomic_load_explicit(&n_rd, memory_order_acquire);
    uint64_t room = NRING - (wr - rd);
    int take = (uint64_t)n < room ? n : (int)room;
    for (int i = 0; i < take; i++) n_ring[(wr + (uint64_t)i) & (NRING - 1)] = pcm[i];
    atomic_store_explicit(&n_wr, wr + (uint64_t)take, memory_order_release);
    return take;
}

/* As heard_now(): the presentation timestamp run forward to now. */
int pcm_native_status(uint64_t *heard, uint32_t *lead) {
    if (!n_stream || atomic_load(&n_failed)) return 0;
    aaudio_stream_state_t st = AAudioStream_getState(n_stream);
    if (st != AAUDIO_STREAM_STATE_STARTED && st != AAUDIO_STREAM_STATE_STARTING) return 0;
    uint64_t pulled = atomic_load(&n_pulled), h = 0;
    int64_t pos = 0, ns = 0;
    if (AAudioStream_getTimestamp(n_stream, CLOCK_MONOTONIC, &pos, &ns) == AAUDIO_OK && pos >= 0) {
        struct timespec ts;
        clock_gettime(CLOCK_MONOTONIC, &ts);
        int64_t dt = (int64_t)ts.tv_sec * 1000000000LL + ts.tv_nsec - ns;
        double f = (double)pos + (dt > 0 ? (double)dt * PCM_RATE / 1e9 : 0);
        h = f > 0 ? (uint64_t)f : 0;
    } else {
        uint64_t buf = (uint64_t)AAudioStream_getBufferSizeInFrames(n_stream);
        h = pulled > buf ? pulled - buf : 0;
    }
    if (h > pulled) h = pulled;
    if (h < n_heard) h = n_heard;
    n_heard = h;
    int32_t burst = AAudioStream_getFramesPerBurst(n_stream);
    *heard = h;
    *lead = (uint32_t)(pulled - h + (uint64_t)(burst > 0 ? burst : 0));
    return 1;
}

/* Android's THREAD_PRIORITY_AUDIO (-16): what an app's audio thread may ask. */
void pcm_native_thread_begin(void) {
    if (setpriority(PRIO_PROCESS, (id_t)syscall(SYS_gettid), -16) != 0)
        LOGI("native: mixer thread priority unchanged (%d)", errno);
}
