/* berrry-wine: guest threads on pthreads, the Win32 sync table, and the
 * bridge between guest threads and the JS thread.
 *
 * Model (the same as wine-assembly's worker backend, lib/thread-manager.js +
 * lib/guest-worker.js, with pthreads for Web Workers):
 *
 *   - one shared linear memory (wasm_rt_shared_memory_t), one w2c_wa instance
 *     per guest thread, one pthread per guest thread. CreateThread makes the
 *     instance on the creating thread (it needs the creator's heap and TIB)
 *     and starts its pthread, following spawnPending().
 *   - thread and sync imports (create_event, wait_single, ...) are served
 *     here, on whatever thread calls them, against the sync table that lives
 *     in guest memory (get_sync_table(), 4 ints per object: issued handle,
 *     type, state, manual-reset / max / recursion). A wait off the JS thread
 *     blocks inside the import and returns the WAIT_* result directly, so no
 *     scheduler has to complete it later; on the JS thread it returns 0xFFFF
 *     (park) and the JS run loop polls it (pollWait), like the web's main.
 *   - every other import needs lib/_wine.js (windows, GDI, files, ...). Off
 *     the JS thread it becomes an RPC: the guest thread posts it in one slot,
 *     rings the bell and blocks; the JS thread serves it in serve(). QuickJS
 *     is never entered from a guest thread.
 *   - guest thread 0 runs either inline (the JS run loop calls `run`, as
 *     before) or threaded: on its own pthread, with its yields handled here.
 *     JS then calls thread 0's exports under the t0 lock, which the runner
 *     drops between short batches and whenever it parks.
 *   - WINE_SERIAL=1 (env var or instantiate option; default on 32-bit ARM,
 *     the Kindle): one guest thread runs at a time (a ticket lock around every
 *     run slice, dropped while parked), and thread 0 stays inline. That is
 *     the web's serialSlices: deterministic enough for tests and debugging.
 *
 * Locks, always taken in this order: serial -> t0 -> W.lock / rpc_m. A guest
 * thread drops serial and t0 before it blocks (park_begin / park_end).
 */
#include <errno.h>
#include <pthread.h>
#include <sched.h>
#include <setjmp.h>
#include <signal.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <sys/resource.h>
#include <unistd.h>

#include "wine_bind.h"
#include "berrry_wasm_atomics.h"
#include "../berrry_host.h"

#define MAX_SYNC 4096
#define MAX_WORKERS 15
#define SYNC_EVENT 1
#define SYNC_SEM 2
#define SYNC_MUTEX 3
#define WAIT_TIMEOUT 0x102u
#define WAIT_FAILED 0xFFFFFFFFu
#define WAIT_PARK 0xFFFFu
#define NOT_READY 0xFFFFFFFEu
#define THREAD_HANDLE_BASE 0xE1000u
#define APP_HWND_BASE 0x10001u      /* lib/_wine.js loadExe: set_hwnd_base */

enum { T_FREE, T_PENDING, T_RUNNING, T_EXITED };
enum { T0_OFF, T0_RUNNING, T0_NEED_JS, T0_EXITED, T0_TRAPPED };

typedef struct WThread {
    int slot;
    _Atomic int state;
    uint32_t handle, exit_code;
    _Atomic int exit_req, terminate;
    _Atomic int suspend;
    int32_t priority;
    uint32_t locale;
    int com_count;
    pthread_t th;
    int has_th;
    w2c_wa *wa;
    struct w2c_host *host;
    struct SendReq *inbox;          /* cross-thread SendMessages for this thread (W.lock) */
    _Atomic int inbox_n;
    _Atomic int where;              /* WH_*: what it is doing (the profiler) */
    _Atomic uint32_t wait_h;        /* WH_WAIT: the first handle */
} WThread;

/* A SendMessage from another guest thread, parked on its sender until the
 * receiver reaches a message call (send_deliver). */
typedef struct SendReq {
    uint32_t hwnd, msg, wp, lp, kind, result;
    _Atomic uint32_t done;
    struct SendReq *next;
} SendReq;

_Thread_local int wine_on_js_thread;
static _Thread_local int t_serial_depth, t_t0_depth, t_js_holds, t_runner_holds;
static _Thread_local WThread *t_self;

/* ---- profiler: what each guest thread is doing (env.wine.threads.profile) */
enum { WH_NONE, WH_RUN, WH_WAIT, WH_SLEEP, WH_RPC, WH_IDLE, WH_T0LK, WH_YIELD, WH_SEND, WH_AUDIO, WH_LOOP, WH_N };
static const char *const WH_NAMES[WH_N] = { "-", "run", "wait", "sleep", "rpc", "idle", "t0lk", "yield", "send", "audio", "loop" };
#define WHERE(w) do { if (t_self) atomic_store(&t_self->where, (w)); } while (0)
static void prof_stop(void);
void wine_thr_where(int w) { if (t_self) atomic_store(&t_self->where, w == 1 ? WH_AUDIO : WH_RUN); }

static struct {
    int live;
    JSContext *ctx;
    struct w2c_host *h0;
    wasm_rt_shared_memory_t *mem;
    pthread_mutex_t lock;
    pthread_cond_t cv;
    WThread t[MAX_WORKERS + 1];
    uint32_t sync_wa;
    uint32_t cur[MAX_SYNC];
    uint8_t ever[MAX_SYNC];
    uint32_t refs[MAX_SYNC];
    char *names[MAX_SYNC];
    uint32_t next_sync, next_thread;
    _Atomic int stopping;
    int serial, threaded;
    pthread_mutex_t serial_m;
    pthread_cond_t serial_cv;
    uint64_t ticket_next, ticket_serving;
    pthread_mutex_t t0_m;
    _Atomic int t0_want;
    pthread_mutex_t rpc_m;
    _Atomic uint32_t rpc_state;       /* 0 idle, 1 posted, 2 answered */
    /* Thread 0 is parked in wine_rpc in the middle of a guest call (its
     * WAT state half done): see js_settle. */
    _Atomic int t0_in_rpc;
    /* js_settle is waiting: thread 0 stops before its next batch. */
    _Atomic uint32_t settle_want;
    int rpc_idx, rpc_argc;
    uint64_t rpc_args[16], rpc_ret;
    _Atomic uint32_t bell;
    _Atomic int t0_status;
    _Atomic uint32_t t0_kick;
    /* Bumped each time thread 0 goes from running to parked in a message
     * wait (yield 7, nothing queued): its frame is done until a timer or
     * input. serve(ms, seq) returns early once it moves past seq. */
    _Atomic uint32_t t0_idle_seq;
    _Atomic int host_input;
    _Atomic uint64_t blocks, run_us;
    _Atomic uint32_t rpcs;
    pthread_mutex_t msg_m;
    char msgs[16][200];
    int msg_n;
    /* waveOut and midiOut CALLBACK_FUNCTION completions (lib/_wine_audio.js,
     * lib/_wine_midi.js) for thread 0 to run at its own batch boundary, in
     * order: kind (0 wave, 1 midi), handle, header guest address, callback,
     * instance, message (midi). Kind 2 is a window message from the native
     * mixer (engine/wine/wine_audio.c: CALLBACK_WINDOW's WOM_DONE): hwnd,
     * message, wParam, lParam, posted by thread 0 (post_message_q). The web queues them the same way and calls
     * fire_{wave,midi}_out_callback_bound between slices, never inside an
     * import. */
    pthread_mutex_t wcb_m;
    uint32_t wcb[64][6];
    _Atomic int wcb_n;
    struct timespec t_start;
} W = {
    .lock = PTHREAD_MUTEX_INITIALIZER, .cv = PTHREAD_COND_INITIALIZER,
    .serial_m = PTHREAD_MUTEX_INITIALIZER, .serial_cv = PTHREAD_COND_INITIALIZER,
    .t0_m = PTHREAD_MUTEX_INITIALIZER, .rpc_m = PTHREAD_MUTEX_INITIALIZER,
    .msg_m = PTHREAD_MUTEX_INITIALIZER, .wcb_m = PTHREAD_MUTEX_INITIALIZER,
};

/* Thread 0, at a batch boundary: deliver the oldest queued callback.
 * The export refuses (0) while another async callback is still running; the
 * entry then waits for the next boundary. */
static void wave_callbacks_step(w2c_wa *wa) {
    if (!atomic_load(&W.wcb_n)) return;
    pthread_mutex_lock(&W.wcb_m);
    if (W.wcb_n > 0) {
        uint32_t *q = W.wcb[0];
        if (q[0] == 2 ? w2c_wa_post_message_q(wa, q[1], q[2], q[3], q[4])
            : q[0] ? w2c_wa_fire_midi_out_callback_bound(wa, q[1], q[2], q[3], q[4], q[5])
                   : w2c_wa_fire_wave_out_callback_bound(wa, q[1], q[2], q[3], q[4])) {
            memmove(W.wcb[0], W.wcb[1], sizeof W.wcb[0] * (size_t)(W.wcb_n - 1));
            atomic_fetch_sub(&W.wcb_n, 1);
        }
    }
    pthread_mutex_unlock(&W.wcb_m);
}

/* ---- small helpers ----------------------------------------------------- */

static double now_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

/* Fixed-work benchmark clock (lib/_wine.js benchRun, threads.benchClock):
 * wine-assembly's headless batch clock (lib/batch-clock.js, call step 1 ms).
 * Guest time is batch * step plus 1 ms per read inside the batch, never
 * reaching the next batch's base and never going backwards, so a run is a
 * function of the guest's own work, not of how fast the host executed it. */
static struct { atomic_int on; atomic_uint batch, step, calls, last; } BC;

static uint32_t bench_ticks(void) {
    uint32_t b = atomic_load(&BC.batch), step = atomic_load(&BC.step);
    uint32_t base = (b * step) & 0x7fffffffu;
    uint32_t cand = (base + atomic_fetch_add(&BC.calls, 1)) & 0x7fffffffu;
    if (step && cand >= base + step) cand = base + step - 1;
    uint32_t last = atomic_load(&BC.last);
    if (cand < last && last - cand < 0x40000000u) return last;
    atomic_store(&BC.last, cand);
    return cand;
}

uint32_t wine_ticks(void) {
    if (atomic_load(&BC.on)) return bench_ticks();
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    int64_t ms = (int64_t)(t.tv_sec - W.t_start.tv_sec) * 1000 + (t.tv_nsec - W.t_start.tv_nsec) / 1000000;
    return (uint32_t)ms & 0x7fffffffu;
}

static void tlog(const char *fmt, ...) {
    char buf[200];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(buf, sizeof buf, fmt, ap);
    va_end(ap);
    pthread_mutex_lock(&W.msg_m);
    if (W.msg_n < 16) snprintf(W.msgs[W.msg_n++], sizeof W.msgs[0], "%s", buf);
    pthread_mutex_unlock(&W.msg_m);
}

static void ring_bell(void) {
    atomic_fetch_add(&W.bell, 1);
    berrry_futex_notify(&W.bell, 0xffffffffu);
}

static volatile uint8_t *gmem(uint32_t wa) { return (volatile uint8_t *)W.mem->data + wa; }
static uint32_t rd32(uint32_t wa) { return __atomic_load_n((volatile uint32_t *)gmem(wa), __ATOMIC_SEQ_CST); }
static void wr32(uint32_t wa, uint32_t v) { __atomic_store_n((volatile uint32_t *)gmem(wa), v, __ATOMIC_SEQ_CST); }
/* sync table slot i, field f */
static uint32_t sget(int i, int f) { return rd32(W.sync_wa + (uint32_t)(i * 4 + f) * 4); }
static void sset(int i, int f, uint32_t v) { wr32(W.sync_wa + (uint32_t)(i * 4 + f) * 4, v); }

static void sleep_ms(double ms) {
    if (ms <= 0) { sched_yield(); return; }
    struct timespec ts = { (time_t)(ms / 1000), (long)((ms - (double)(time_t)(ms / 1000) * 1000) * 1e6) };
    nanosleep(&ts, NULL);
}

/* ---- serial and t0 locks ----------------------------------------------- */

void wine_serial_enter(void) {
    if (!W.serial || t_serial_depth++ > 0) return;
    pthread_mutex_lock(&W.serial_m);
    uint64_t me = W.ticket_next++;
    while (W.ticket_serving != me) pthread_cond_wait(&W.serial_cv, &W.serial_m);
    pthread_mutex_unlock(&W.serial_m);
}

void wine_serial_leave(void) {
    if (!W.serial || t_serial_depth <= 0 || --t_serial_depth > 0) return;
    pthread_mutex_lock(&W.serial_m);
    W.ticket_serving++;
    pthread_cond_broadcast(&W.serial_cv);
    pthread_mutex_unlock(&W.serial_m);
}

/* JS side of the t0 lock. Sticky: once JS has it, it keeps it until serve()
 * or release() (lib/_wine.js calls release at the end of each render and
 * onInput), so a compose that makes hundreds of export calls takes it once. */
void wine_t0_enter(void) {
    if (wine_on_js_thread && W.threaded && !t_js_holds) {
        atomic_fetch_add(&W.t0_want, 1);
        pthread_mutex_lock(&W.t0_m);
        atomic_fetch_sub(&W.t0_want, 1);
        t_js_holds = 1;
    }
    t_t0_depth++;
}

void wine_t0_leave(void) {
    if (t_t0_depth > 0) t_t0_depth--;
}

static void js_release_t0(void) {
    if (t_js_holds && t_t0_depth == 0) {
        t_js_holds = 0;
        pthread_mutex_unlock(&W.t0_m);
    }
}

int wine_lock_depth(void) { return (t_serial_depth << 16) | (t_t0_depth & 0xffff); }

void wine_lock_unwind(int saved) {
    t_t0_depth = saved & 0xffff;
    while (t_serial_depth > (saved >> 16)) wine_serial_leave();
}

static void runner_lock(void) {
    for (;;) {
        /* Let a waiting JS thread in first: macOS mutexes are not fair. */
        while (atomic_load(&W.t0_want) && !atomic_load(&W.stopping)) sched_yield();
        pthread_mutex_lock(&W.t0_m);
        /* Suspended (wine_thr_suspend_thread): thread 0 runs no guest code
         * until ResumeThread, wherever it was parked. */
        int s = atomic_load(&W.t[0].suspend);
        if (s <= 0 || atomic_load(&W.stopping) || atomic_load(&W.t[0].terminate)) break;
        pthread_mutex_unlock(&W.t0_m);
        berrry_futex_wait32((volatile void *)&W.t[0].suspend, (uint32_t)s, 20000000);
    }
    t_runner_holds = 1;
}

static void runner_unlock(void) {
    if (t_runner_holds) { t_runner_holds = 0; pthread_mutex_unlock(&W.t0_m); }
}

typedef struct { int serial, t0; } Parked;

/* A guest thread is about to block: let the others run. */
static Parked park_begin(void) {
    Parked p = { t_serial_depth, t_runner_holds };
    if (p.t0) runner_unlock();
    if (p.serial) { t_serial_depth = 1; wine_serial_leave(); }
    return p;
}

static void park_end(Parked p) {
    if (p.serial) { wine_serial_enter(); t_serial_depth = p.serial; }
    if (p.t0) runner_lock();
}

/* ---- constant answers (wine_bind.h wine_const) -------------------------- */

uint8_t wine_const_on[WINE_CONST_MAX];
uint64_t wine_const_val[WINE_CONST_MAX];
uint32_t wine_const_hits[WINE_CONST_MAX];

/* constSet(idx, value): import idx answers value in C until constClear. */
static JSValue js_const_set(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    int32_t i = -1;
    double v = 0;
    if (argc < 1 || JS_ToInt32(c, &i, argv[0]) || i < 0 || i >= WINE_CONST_MAX) return JS_FALSE;
    if (argc > 1 && JS_ToFloat64(c, &v, argv[1])) return JS_EXCEPTION;
    __atomic_store_n(&wine_const_val[i], (uint64_t)(uint32_t)(int64_t)v, __ATOMIC_RELAXED);
    __atomic_store_n(&wine_const_on[i], 1, __ATOMIC_RELEASE);
    return JS_TRUE;
}
static JSValue js_const_clear(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    int32_t i = -1;
    if (argc < 1 || JS_ToInt32(c, &i, argv[0]) || i < 0 || i >= WINE_CONST_MAX) return JS_FALSE;
    __atomic_store_n(&wine_const_on[i], 0, __ATOMIC_RELEASE);
    return JS_TRUE;
}
/* constHits(idx): calls answered in C so far (only grows; JS diffs it). */
static JSValue js_const_hits(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    int32_t i = -1;
    if (argc < 1 || JS_ToInt32(c, &i, argv[0]) || i < 0 || i >= WINE_CONST_MAX) return JS_NewInt32(c, 0);
    return JS_NewUint32(c, __atomic_load_n(&wine_const_hits[i], __ATOMIC_RELAXED));
}

/* ---- RPC: a guest thread asks the JS thread to run an import ------------ */

/* Per import: RPCs and the time guest threads waited for them (status().rpcTop). */
#define RPC_STAT_MAX 512
static _Atomic uint32_t rpc_stat_n[RPC_STAT_MAX];
static _Atomic uint64_t rpc_stat_us[RPC_STAT_MAX], rpc_stat_max[RPC_STAT_MAX];
static uint64_t rpc_now_us(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (uint64_t)t.tv_sec * 1000000u + (uint64_t)t.tv_nsec / 1000u;
}

uint64_t wine_rpc(struct w2c_host *h, int idx, int argc, const uint64_t *av) {
    (void)h;
    if (!W.live || atomic_load(&W.stopping)) return 0;
    int mid = t_runner_holds;   /* only thread 0 holds it, and only inside w2c_wa_run */
    if (mid) atomic_store(&W.t0_in_rpc, 1);
    uint64_t t_rpc = rpc_now_us();
    Parked p = park_begin();
    WHERE(WH_RPC);
    pthread_mutex_lock(&W.rpc_m);
    uint64_t r = 0;
    if (!atomic_load(&W.stopping)) {
        W.rpc_idx = idx;
        W.rpc_argc = argc > 16 ? 16 : argc;
        memcpy(W.rpc_args, av, sizeof(uint64_t) * (size_t)W.rpc_argc);
        atomic_store(&W.rpc_state, 1);
        ring_bell();
        while (atomic_load(&W.rpc_state) == 1 && !atomic_load(&W.stopping))
            berrry_futex_wait32(&W.rpc_state, 1, 20000000);
        r = W.rpc_ret;
        atomic_store(&W.rpc_state, 0);
    }
    pthread_mutex_unlock(&W.rpc_m);
    park_end(p);
    WHERE(WH_RUN);
    if (mid) atomic_store(&W.t0_in_rpc, 0);
    if (idx >= 0 && idx < RPC_STAT_MAX) {
        uint64_t us = rpc_now_us() - t_rpc;
        atomic_fetch_add(&rpc_stat_n[idx], 1);
        atomic_fetch_add(&rpc_stat_us[idx], us);
        if (us > atomic_load(&rpc_stat_max[idx])) atomic_store(&rpc_stat_max[idx], us);
    }
    return r;
}

/* Run the posted import's JS function (JS thread). */
static int js_serving;   /* JS thread: inside an import thread 0 or a worker posted */
static int serve_one(JSContext *c) {
    if (atomic_load(&W.rpc_state) != 1) return 0;
    struct w2c_host *h = W.h0;
    int idx = W.rpc_idx, argc = W.rpc_argc;
    const char *sig = wine_import_sigs[idx];
    JSValue av[16];
    for (int i = 0; i < argc; i++) {
        uint64_t a = W.rpc_args[i];
        double d;
        switch (sig[i + 1]) {
        case 'i': av[i] = JS_NewInt32(c, (int32_t)(uint32_t)a); break;
        case 'I': av[i] = JS_NewBigUint64(c, a); break;
        default: memcpy(&d, &a, 8); av[i] = JS_NewFloat64(c, d); break;
        }
    }
    uint64_t ret = 0;
    js_serving++;
    JSValue r = JS_IsFunction(c, h->fn[idx]) ? JS_Call(c, h->fn[idx], JS_UNDEFINED, argc, av) : JS_UNDEFINED;
    js_serving--;
    for (int i = 0; i < argc; i++) JS_FreeValue(c, av[i]);
    if (JS_IsException(r)) {
        JSValue e = JS_GetException(c);
        const char *s = JS_ToCString(c, e);
        tlog("[wine] import %s threw on a guest thread: %s", wine_import_names[idx], s ? s : "?");
        if (s) JS_FreeCString(c, s);
        JS_FreeValue(c, e);
    } else if (sig[0] == 'i') {
        int32_t v = 0;
        if (JS_IsBool(r)) v = JS_ToBool(c, r);
        else if (!JS_IsUndefined(r) && !JS_IsNull(r)) JS_ToInt32(c, &v, r);
        ret = (uint32_t)v;
    } else if (sig[0] == 'I') {
        int64_t v = 0;
        if (JS_IsBigInt(c, r)) JS_ToBigInt64(c, &v, r); else JS_ToInt64(c, &v, r);
        ret = (uint64_t)v;
    } else if (sig[0] == 'f' || sig[0] == 'd') {
        double d = 0;
        JS_ToFloat64(c, &d, r);
        memcpy(&ret, &d, 8);
    }
    JS_FreeValue(c, r);
    W.rpc_ret = ret;
    atomic_fetch_add(&W.rpcs, 1);
    atomic_store(&W.rpc_state, 2);
    berrry_futex_notify(&W.rpc_state, 1);
    return 1;
}

/* ---- sync table -------------------------------------------------------- */

static uint32_t my_tid(struct w2c_host *h) { return (uint32_t)h->tid + 1; }

static int sync_idx(uint32_t handle) {
    if (handle >= 0xE0000u && handle < 0xE0000u + MAX_SYNC) {
        int i = (int)(handle - 0xE0000u);
        return W.cur[i] == handle ? i : -1;
    }
    if (handle < 0x0E000000u) return -1;
    for (int i = 0; i < MAX_SYNC; i++) if (W.cur[i] == handle) return i;
    return -1;
}

static uint32_t alloc_sync_handle(int idx) {
    uint32_t h;
    if (!W.ever[idx]) {
        h = 0xE0000u + (uint32_t)idx;
        W.ever[idx] = 1;
    } else {
        do {
            h = W.next_sync++;
            if (W.next_sync >= 0x7F000000u) W.next_sync = 0x0E000000u;
        } while (sync_idx(h) >= 0);
    }
    W.cur[idx] = h;
    return h;
}

static int free_slot(void) {
    for (int i = 0; i < MAX_SYNC; i++) if (sget(i, 1) == 0) return i;
    return -1;
}

/* name at a wasm address; bit 0 of `wide` = UTF-16 */
static int read_name(uint32_t wa, uint32_t wide, char *out, int cap) {
    out[0] = 0;
    if (!wa || wa >= W.mem->size - 520) return 0;
    int n = 0;
    for (; n < cap - 1; n++) {
        uint32_t ch = (wide & 1) ? (uint32_t)(gmem(wa + (uint32_t)n * 2)[0] | (gmem(wa + (uint32_t)n * 2)[1] << 8))
                                 : gmem(wa + (uint32_t)n)[0];
        if (!ch) break;
        out[n] = (char)(ch < 0x80 ? ch : '?');
    }
    out[n] = 0;
    return n;
}

static int find_named(const char *name) {
    for (int i = 0; i < MAX_SYNC; i++)
        if (W.names[i] && sget(i, 1) && !strcmp(W.names[i], name)) return i;
    return -1;
}

static void wake_all(void) {
    pthread_cond_broadcast(&W.cv);
}

static uint32_t create_sync(int type, uint32_t a, uint32_t b, uint32_t nameWa, uint32_t wide, struct w2c_host *h) {
    char name[264];
    read_name(nameWa, wide, name, sizeof name);
    pthread_mutex_lock(&W.lock);
    if (name[0]) {
        int i = find_named(name);
        if (i >= 0) {
            uint32_t r = sget(i, 1) == (uint32_t)type ? (W.cur[i] | 0x80000000u) : 0x80000000u;
            if (sget(i, 1) == (uint32_t)type) W.refs[i]++;
            pthread_mutex_unlock(&W.lock);
            return r;
        }
    }
    if (type == SYNC_SEM && ((int32_t)b <= 0 || (int32_t)a < 0 || (int32_t)a > (int32_t)b)) {
        pthread_mutex_unlock(&W.lock);
        return 0;
    }
    int i = free_slot();
    if (i < 0) { pthread_mutex_unlock(&W.lock); return 0; }
    uint32_t handle = alloc_sync_handle(i);
    if (type == SYNC_EVENT) { sset(i, 2, a ? 1 : 0); sset(i, 3, b ? 1 : 0); }      /* a = initial state, b = manual reset */
    if (type == SYNC_SEM) { sset(i, 2, a); sset(i, 3, b); }
    if (type == SYNC_MUTEX) { sset(i, 2, b ? my_tid(h) : 0); sset(i, 3, b ? 1 : 0); }
    sset(i, 0, handle);
    sset(i, 1, (uint32_t)type);
    W.refs[i] = 1;
    free(W.names[i]);
    W.names[i] = name[0] ? strdup(name) : NULL;
    pthread_mutex_unlock(&W.lock);
    return handle;
}

uint32_t wine_thr_create_event(struct w2c_host *h, uint32_t manual, uint32_t initial, uint32_t nameWa, uint32_t wide) {
    if (wide & 2) return create_sync(SYNC_MUTEX, 0, initial, nameWa, wide, h);
    /* create_sync(EVENT) stores state = arg a, manual = arg b */
    return create_sync(SYNC_EVENT, initial, manual, nameWa, wide, h);
}

static uint32_t open_sync(int type, uint32_t nameWa, uint32_t wide) {
    char name[264];
    if (!read_name(nameWa, wide, name, sizeof name)) return 0;
    pthread_mutex_lock(&W.lock);
    int i = find_named(name);
    uint32_t r = 0;
    if (i >= 0) {
        if (sget(i, 1) != (uint32_t)type) r = 0x80000000u;
        else { W.refs[i]++; r = W.cur[i]; }
    }
    pthread_mutex_unlock(&W.lock);
    return r;
}

uint32_t wine_thr_open_event(struct w2c_host *h, uint32_t nameWa, uint32_t wide) {
    (void)h;
    return open_sync((wide & 2) ? SYNC_MUTEX : SYNC_EVENT, nameWa, wide);
}

uint32_t wine_thr_set_event(struct w2c_host *h, uint32_t handle) {
    pthread_mutex_lock(&W.lock);
    uint32_t r;
    if (handle & 0x80000000u) {              /* ReleaseMutex rides SetEvent */
        int i = sync_idx(handle & 0x7fffffffu);
        if (i < 0 || sget(i, 1) != SYNC_MUTEX) r = 0xFFFFFFFFu;
        else if (sget(i, 2) != my_tid(h)) r = 0;
        else {
            int32_t rec = (int32_t)sget(i, 3) - 1;
            if (rec <= 0) { sset(i, 3, 0); sset(i, 2, 0); } else sset(i, 3, (uint32_t)rec);
            r = 1;
        }
    } else {
        int i = sync_idx(handle);
        if (i < 0 || sget(i, 1) != SYNC_EVENT) r = 0;
        else {
            sset(i, 2, 1);
            berrry_futex_notify(gmem(W.sync_wa + (uint32_t)(i * 4 + 2) * 4), 0xffffffffu);
            r = 1;
        }
    }
    wake_all();
    pthread_mutex_unlock(&W.lock);
    return r;
}

uint32_t wine_thr_reset_event(struct w2c_host *h, uint32_t handle) {
    (void)h;
    pthread_mutex_lock(&W.lock);
    int i = sync_idx(handle);
    uint32_t r = 0;
    if (i >= 0 && sget(i, 1) == SYNC_EVENT) { sset(i, 2, 0); r = 1; }
    pthread_mutex_unlock(&W.lock);
    return r;
}

uint32_t wine_thr_close_event(struct w2c_host *h, uint32_t handle) {
    (void)h;
    pthread_mutex_lock(&W.lock);
    int i = sync_idx(handle);
    uint32_t r = 0;
    if (i >= 0 && sget(i, 1)) {
        if (W.refs[i] > 0) W.refs[i]--;
        if (!W.refs[i]) {
            sset(i, 1, 0);
            sset(i, 0, 0);
            W.cur[i] = 0;
            free(W.names[i]);
            W.names[i] = NULL;
        }
        r = 1;
    }
    pthread_mutex_unlock(&W.lock);
    return r;
}

uint32_t wine_thr_create_semaphore(struct w2c_host *h, uint32_t initial, uint32_t max, uint32_t nameWa, uint32_t wide) {
    return create_sync(SYNC_SEM, initial, max, nameWa, wide, h);
}

uint32_t wine_thr_open_semaphore(struct w2c_host *h, uint32_t nameWa, uint32_t wide) {
    (void)h;
    return open_sync(SYNC_SEM, nameWa, wide);
}

uint32_t wine_thr_release_semaphore(struct w2c_host *h, uint32_t handle, uint32_t count, uint32_t prevWa) {
    (void)h;
    pthread_mutex_lock(&W.lock);
    int i = sync_idx(handle);
    uint32_t r = 0;
    if (i >= 0 && sget(i, 1) == SYNC_SEM && (int32_t)count > 0) {
        int32_t cur = (int32_t)sget(i, 2), max = (int32_t)sget(i, 3);
        if ((int64_t)cur + (int32_t)count <= max) {
            sset(i, 2, (uint32_t)(cur + (int32_t)count));
            if (prevWa && prevWa + 4 <= W.mem->size) wr32(prevWa, (uint32_t)cur);
            r = 1;
            wake_all();
        }
    }
    pthread_mutex_unlock(&W.lock);
    return r;
}

/* ---- threads table ----------------------------------------------------- */

static WThread *thread_of(uint32_t handle) {
    if (!handle) return NULL;
    for (int i = 0; i <= MAX_WORKERS; i++)
        if (W.t[i].handle == handle && W.t[i].state != T_FREE) return &W.t[i];
    return NULL;
}

/* Under W.lock. 0 acquired, 0x80 abandoned mutex, NOT_READY, or an
 * immediate answer (WAIT_FAILED for a child-process handle). */
static uint32_t try_one(uint32_t handle, uint32_t me, int take) {
    if ((handle & 0xFFFFF000u) == 0x000E2000u) return NOT_READY;      /* OpenProcess: never */
    if ((handle & 0xFFFF0000u) == 0x00E40000u || (handle & 0xFFFF0000u) == 0x00E60000u) return WAIT_FAILED;
    int i = sync_idx(handle);
    if (i >= 0) {
        uint32_t type = sget(i, 1);
        if (type == SYNC_EVENT) {
            if (sget(i, 2) != 1) return NOT_READY;
            if (take && !sget(i, 3)) sset(i, 2, 0);
            return 0;
        }
        if (type == SYNC_SEM) {
            if ((int32_t)sget(i, 2) <= 0) return NOT_READY;
            if (take) sset(i, 2, sget(i, 2) - 1);
            return 0;
        }
        if (type == SYNC_MUTEX) {
            uint32_t owner = sget(i, 2);
            if (owner == me) { if (take) sset(i, 3, sget(i, 3) + 1); return 0; }
            if (owner) return NOT_READY;
            if (take) {
                int abandoned = (int32_t)sget(i, 3) < 0;
                sset(i, 2, me);
                sset(i, 3, 1);
                return abandoned ? 0x80 : 0;
            }
            return 0;
        }
    }
    WThread *t = thread_of(handle);
    if (t) return t->state == T_EXITED ? 0 : NOT_READY;
    return 0;   /* unknown handles are signaled (the web's tolerant reading) */
}

static uint32_t try_wait(uint32_t n, const uint32_t *hs, int all, uint32_t me) {
    if (all) {
        for (uint32_t k = 0; k < n; k++) {
            uint32_t r = try_one(hs[k], me, 0);
            if (r == NOT_READY) return NOT_READY;
        }
        uint32_t ab = 0;
        for (uint32_t k = 0; k < n; k++) if (try_one(hs[k], me, 1) == 0x80) ab = 0x80;
        return ab;
    }
    for (uint32_t k = 0; k < n; k++) {
        uint32_t r = try_one(hs[k], me, 1);
        if (r == WAIT_FAILED) return r;
        if (r != NOT_READY) return r + k;
    }
    return NOT_READY;
}

/* can_block: off the JS thread. Otherwise an unready wait returns WAIT_PARK
 * and the JS run loop polls it (pollWait). */
static uint32_t wait_core(struct w2c_host *h, uint32_t n, const uint32_t *hs, int all, uint32_t timeout, int can_block) {
    uint32_t me = my_tid(h);
    pthread_mutex_lock(&W.lock);
    uint32_t r = try_wait(n, hs, all, me);
    pthread_mutex_unlock(&W.lock);
    if (r != NOT_READY) return r;
    if (timeout == 0) return WAIT_TIMEOUT;
    if (!can_block) return WAIT_PARK;
    double deadline = timeout == 0xFFFFFFFFu ? 0 : now_ms() + timeout;
    Parked p = park_begin();
    if (t_self) atomic_store(&t_self->wait_h, hs[0]);
    WHERE(WH_WAIT);
    pthread_mutex_lock(&W.lock);
    for (;;) {
        r = try_wait(n, hs, all, me);
        if (r != NOT_READY) break;
        double now = now_ms();
        if (atomic_load(&W.stopping) || (t_self && atomic_load(&t_self->terminate))) { r = WAIT_FAILED; break; }
        if (deadline && now >= deadline) { r = WAIT_TIMEOUT; break; }
        /* 20 ms slices: also notices a state the guest changed in memory */
        double until = now + 20;
        if (deadline && deadline < until) until = deadline;
        struct timespec ts;
        clock_gettime(CLOCK_REALTIME, &ts);
        double add = until - now;
        ts.tv_sec += (time_t)(add / 1000);
        ts.tv_nsec += (long)((add - (double)(time_t)(add / 1000) * 1000) * 1e6);
        if (ts.tv_nsec >= 1000000000L) { ts.tv_nsec -= 1000000000L; ts.tv_sec++; }
        pthread_cond_timedwait(&W.cv, &W.lock, &ts);
    }
    pthread_mutex_unlock(&W.lock);
    park_end(p);
    WHERE(WH_RUN);
    return r;
}

uint32_t wine_thr_wait_single(struct w2c_host *h, uint32_t handle, uint32_t timeout) {
    return wait_core(h, 1, &handle, 0, timeout, !wine_on_js_thread);
}

uint32_t wine_thr_wait_multiple(struct w2c_host *h, uint32_t n, uint32_t handlesWa, uint32_t all, uint32_t timeout) {
    uint32_t hs[64];
    if (n == 0 || n > 64 || handlesWa + n * 4 > W.mem->size) return WAIT_FAILED;
    for (uint32_t k = 0; k < n; k++) hs[k] = rd32(handlesWa + k * 4);
    return wait_core(h, n, hs, all != 0, timeout, !wine_on_js_thread);
}

/* ---- CreateThread ------------------------------------------------------ */

static void *worker_main(void *arg);

static uint32_t stack_reserve(w2c_wa *cw, uint32_t requested, uint32_t flags) {
    if (requested && (flags & 0x10000)) return requested;
    uint32_t header = w2c_wa_get_exe_stack_reserve(cw);
    uint32_t reserve = header ? header : 0x100000;
    if (reserve < 0x10000) reserve = 0x10000;
    if (reserve > 0x800000) reserve = 0x800000;
    if (requested > reserve) return (requested + 0xFFFFF) & ~0xFFFFFu;
    return reserve;
}

static void start_pthread(WThread *t) {
    pthread_attr_t at;
    pthread_attr_init(&at);
    pthread_attr_setstacksize(&at, 8u << 20);   /* the interpreter recurses */
    t->state = T_RUNNING;
    if (pthread_create(&t->th, &at, worker_main, t) == 0) t->has_th = 1;
    else { t->state = T_EXITED; tlog("[wine] pthread_create failed for thread %d", t->slot); }
    pthread_attr_destroy(&at);
}

static void reap(WThread *t) {
    if (t->has_th) { pthread_join(t->th, NULL); t->has_th = 0; }
    if (t->wa) { wasm2c_wa_free(t->wa); free(t->wa); t->wa = NULL; }
    free(t->host);
    t->host = NULL;
}

uint32_t wine_thr_create_thread(struct w2c_host *h, uint32_t start, uint32_t param, uint32_t stackSize,
                                uint32_t flags, uint32_t threadIdWa, uint32_t creatorTid) {
    (void)creatorTid;
    if (!W.live) return 0;
    pthread_mutex_lock(&W.lock);
    WThread *t = NULL;
    for (int i = 1; i <= MAX_WORKERS; i++)
        if (W.t[i].state == T_FREE || W.t[i].state == T_EXITED) { t = &W.t[i]; break; }
    if (!t) {
        pthread_mutex_unlock(&W.lock);
        tlog("[wine] CreateThread: all %d guest thread slots in use", MAX_WORKERS);
        return 0;
    }
    int old_state = t->state;
    t->state = T_PENDING;   /* claim it */
    pthread_mutex_unlock(&W.lock);
    if (old_state == T_EXITED) reap(t);

    w2c_wa *cw = h->wa;
    struct w2c_host *nh = calloc(1, sizeof *nh);
    w2c_wa *nwa = calloc(1, sizeof *nwa);
    nh->tid = t->slot;
    nh->wa = nwa;
    nh->mem = W.mem;
    nh->fn = W.h0->fn;
    /* Read only on the JS thread: a thread created there (inline or serial
     * mode) runs its init_thread imports straight into JS, like thread 0. */
    nh->ctx = W.h0->ctx;
    /* Re-applies the active data segments, as a new web Worker instance does. */
    wasm2c_wa_instantiate(nwa, nh);
    w2c_wa_init_thread(nwa, (uint32_t)t->slot, w2c_wa_get_image_base(cw), w2c_wa_get_code_start(cw),
                       w2c_wa_get_code_end(cw), w2c_wa_get_thunk_base(cw), w2c_wa_get_thunk_end(cw),
                       w2c_wa_get_num_thunks(cw), w2c_wa_get_rsrc_rva(cw));
    if (!w2c_wa_has_shared_dll_registry(cw)) w2c_wa_set_dll_count(nwa, w2c_wa_get_dll_count(cw));
    w2c_wa_set_vlan_local_ip(nwa, w2c_wa_get_vlan_local_ip(cw));
    w2c_wa_set_vlan_nagle_ms(nwa, w2c_wa_get_vlan_nagle_ms(cw));
    w2c_wa_set_ansi_code_page(nwa, w2c_wa_get_ansi_code_page(cw));

    uint32_t size = stack_reserve(cw, stackSize, flags);
    uint32_t mapped = w2c_wa_guest_stack_alloc(cw, size);
    uint32_t base = mapped ? mapped : w2c_wa_guest_alloc(cw, size);
    if (!base) {
        tlog("[wine] CreateThread: no memory for a %u-byte stack", size);
        wasm2c_wa_free(nwa); free(nwa); free(nh);
        t->state = T_FREE;
        return 0;
    }
    uint32_t top = base + size;
    for (uint32_t off = 0; off < size;) {      /* Windows zero-fills a new stack */
        uint32_t ga = base + off, len = 0x1000 - (ga & 0xFFF);
        if (len > size - off) len = size - off;
        uint32_t wa = w2c_wa_guest_to_wasm(cw, ga);
        if (wa && wa + len <= W.mem->size) memset((uint8_t *)gmem(wa), 0, len);
        off += len;
    }
    w2c_wa_set_esp(nwa, top - 4);
    w2c_wa_guest_write32(nwa, top - 4, param);
    w2c_wa_set_esp(nwa, top - 8);
    w2c_wa_guest_write32(nwa, top - 8, 0);
    w2c_wa_set_eip(nwa, start);
    w2c_wa_set_hwnd_base(nwa, APP_HWND_BASE + 0x8000 + (uint32_t)(t->slot - 1) * 0x800);
    uint32_t tib = w2c_wa_guest_alloc(cw, 0x34);
    uint32_t tls = w2c_wa_ensure_tls_slots(nwa);
    w2c_wa_guest_write32(nwa, tib, 0xFFFFFFFFu);
    w2c_wa_guest_write32(nwa, tib + 4, top);
    w2c_wa_guest_write32(nwa, tib + 8, base);
    w2c_wa_guest_write32(nwa, tib + 0x18, tib);
    w2c_wa_guest_write32(nwa, tib + 0x2c, tls);
    w2c_wa_guest_write32(nwa, tib + 0x30, w2c_wa_guest_read32(cw, w2c_wa_get_fs_base(cw) + 0x30));
    w2c_wa_set_fs_base(nwa, tib);
    w2c_wa_set_tls_next_index(nwa, w2c_wa_get_tls_next_index(cw));
    /* wine-assembly INHERITED_WASM_GLOBALS with a getter */
    w2c_wa_set_cpu_mmx(nwa, w2c_wa_get_cpu_mmx(cw));
    w2c_wa_set_smc_same_block(nwa, w2c_wa_get_smc_same_block(cw));
    w2c_wa_set_winver(nwa, w2c_wa_get_winver(cw));
    /* (x87_island_predecode: gone upstream, dcfefe9a1 deleted the x87 folds) */
    w2c_wa_set_delphi_fold(nwa, w2c_wa_get_delphi_fold(cw));
    w2c_wa_set_gm_fold(nwa, w2c_wa_get_gm_fold(cw));
    w2c_wa_set_uop_qsort(nwa, w2c_wa_get_uop_qsort(cw));
    w2c_wa_set_uop_evict(nwa, w2c_wa_get_uop_evict(cw));
    w2c_wa_set_uop_evict_strikes(nwa, w2c_wa_get_uop_evict_strikes(cw));
    w2c_wa_set_uop(nwa, w2c_wa_get_uop(cw));

    pthread_mutex_lock(&W.lock);
    uint32_t handle;
    do { handle = W.next_thread++; } while (thread_of(handle) || sync_idx(handle) >= 0);
    t->handle = handle;
    t->exit_code = 0x103;
    t->exit_req = 0;
    t->terminate = 0;
    t->suspend = (flags & 0x4) ? 1 : 0;
    t->priority = 0;
    t->locale = W.t[h->tid].locale ? W.t[h->tid].locale : 0x0409;
    t->com_count = 0;
    t->wa = nwa;
    t->host = nh;
    if (threadIdWa && threadIdWa + 4 <= W.mem->size) wr32(threadIdWa, (uint32_t)t->slot + 1);
    pthread_mutex_unlock(&W.lock);
    tlog("[wine] CreateThread %d handle=0x%x start=0x%x param=0x%x stack=%u%s", t->slot, handle, start, param,
         size, t->suspend ? " (suspended)" : "");
    if (!t->suspend) start_pthread(t);
    return handle;
}

uint32_t wine_thr_resume_thread(struct w2c_host *h, uint32_t handle) {
    (void)h;
    pthread_mutex_lock(&W.lock);
    WThread *t = thread_of(handle);
    uint32_t prev = 0xFFFFFFFFu;
    int start = 0;
    if (t && t->state != T_EXITED) {
        prev = (uint32_t)t->suspend;
        if (t->suspend > 0) t->suspend--;
        if (t->slot && !t->suspend && t->state == T_PENDING) start = 1;
    }
    pthread_mutex_unlock(&W.lock);
    if (prev != 0xFFFFFFFFu && !t->slot) berrry_futex_notify((volatile void *)&t->suspend, 1);
    if (start) start_pthread(t);
    return prev;
}

/* A worker stops at its next slice boundary. Thread 0 on its own pthread has
 * stopped by the time this returns: the Miles Sound System's 5 ms timer thread
 * suspends the main thread around every mix, and mixes nothing at all when
 * this fails (Heroes III was silent after its intro). Thread 0 inline runs on
 * the JS thread, which must not stop, so there it only counts: under
 * WINE_SERIAL the caller's slice already excludes it. */
uint32_t wine_thr_suspend_thread(struct w2c_host *h, uint32_t handle) {
    pthread_mutex_lock(&W.lock);
    WThread *t = thread_of(handle);
    uint32_t prev = 0xFFFFFFFFu;
    int self = t == &W.t[h->tid];
    if (t && t->state != T_EXITED && !(self && !t->slot && !W.threaded)) prev = (uint32_t)atomic_fetch_add(&t->suspend, 1);
    pthread_mutex_unlock(&W.lock);
    if (prev == 0xFFFFFFFFu || t->slot || !W.threaded) return prev;
    if (self) return prev | 0x80000000u;    /* WAT ends this slice; runner_lock then waits */
    atomic_fetch_add(&W.t0_want, 1);
    pthread_mutex_lock(&W.t0_m);
    atomic_fetch_sub(&W.t0_want, 1);
    pthread_mutex_unlock(&W.t0_m);
    return prev;
}

uint32_t wine_thr_duplicate_current_thread(struct w2c_host *h, uint32_t threadId) {
    (void)threadId;
    WThread *t = &W.t[h->tid];
    pthread_mutex_lock(&W.lock);
    if (!t->handle) {
        uint32_t handle;
        do { handle = W.next_thread++; } while (thread_of(handle) || sync_idx(handle) >= 0);
        t->handle = handle;
    }
    pthread_mutex_unlock(&W.lock);
    return t->handle;
}

uint32_t wine_thr_thread_apc_target(struct w2c_host *h, uint32_t handle, uint32_t callerTid) {
    (void)h; (void)handle; (void)callerTid;
    return 0;
}

void wine_thr_thread_alert(struct w2c_host *h, uint32_t tid) { (void)h; (void)tid; }

static WThread *thread_by_handle_or_tid(uint32_t handle, uint32_t tid) {
    WThread *t = thread_of(handle);
    if (!t && tid >= 1 && tid <= MAX_WORKERS + 1) t = &W.t[tid - 1];
    return t;
}

uint32_t wine_thr_get_thread_priority(struct w2c_host *h, uint32_t handle, uint32_t tid) {
    (void)h;
    WThread *t = thread_by_handle_or_tid(handle, tid);
    return t ? (uint32_t)t->priority : 0x7FFFFFFFu;
}

uint32_t wine_thr_set_thread_priority(struct w2c_host *h, uint32_t handle, uint32_t prio, uint32_t tid) {
    (void)h;
    WThread *t = thread_by_handle_or_tid(handle, tid);
    if (!t) return 0;
    t->priority = (int32_t)prio;
    return 1;
}

uint32_t wine_thr_snapshot_threads(struct w2c_host *h, uint32_t out, uint32_t cap, uint32_t pid, uint32_t pc) {
    (void)h; (void)out; (void)cap; (void)pid; (void)pc;
    return (uint32_t)-120;   /* ERROR_CALL_NOT_IMPLEMENTED, as the web's single-process stub */
}

uint32_t wine_thr_get_thread_locale(struct w2c_host *h, uint32_t tid) {
    WThread *t = (tid >= 1 && tid <= MAX_WORKERS + 1) ? &W.t[tid - 1] : &W.t[h->tid];
    return t->locale ? t->locale : 0x0409;
}

uint32_t wine_thr_set_thread_locale(struct w2c_host *h, uint32_t locale, uint32_t tid) {
    WThread *t = (tid >= 1 && tid <= MAX_WORKERS + 1) ? &W.t[tid - 1] : &W.t[h->tid];
    if (!locale) return 0;
    t->locale = locale;
    return 1;
}

uint32_t wine_thr_com_initialize_thread(struct w2c_host *h, uint32_t reserved, uint32_t flags, uint32_t tid) {
    (void)reserved; (void)flags;
    WThread *t = (tid >= 1 && tid <= MAX_WORKERS + 1) ? &W.t[tid - 1] : &W.t[h->tid];
    return t->com_count++ ? 1u : 0u;   /* S_FALSE when already initialised */
}

uint32_t wine_thr_com_uninitialize_thread(struct w2c_host *h, uint32_t tid) {
    WThread *t = (tid >= 1 && tid <= MAX_WORKERS + 1) ? &W.t[tid - 1] : &W.t[h->tid];
    if (t->com_count > 0) t->com_count--;
    return 0;
}

void wine_thr_exit_thread(struct w2c_host *h, uint32_t code) {
    WThread *t = &W.t[h->tid];
    t->exit_code = code;
    if (h->tid) t->exit_req = 1;   /* the runner ends the pthread after this slice */
}

static void mark_exited(WThread *t, uint32_t code) {
    pthread_mutex_lock(&W.lock);
    if (t->state != T_EXITED) {
        t->exit_code = code;
        t->state = T_EXITED;
        /* mutexes it still owns are abandoned */
        for (int i = 0; i < MAX_SYNC; i++)
            if (sget(i, 1) == SYNC_MUTEX && sget(i, 2) == (uint32_t)t->slot + 1) { sset(i, 2, 0); sset(i, 3, 0xFFFFFFFFu); }
    }
    wake_all();
    pthread_mutex_unlock(&W.lock);
    ring_bell();
}

uint32_t wine_thr_terminate_thread(struct w2c_host *h, uint32_t handle, uint32_t code) {
    (void)h;
    WThread *t = thread_of(handle);
    if (t && t->slot) {
        t->exit_code = code;
        atomic_store(&t->terminate, 1);
        if (t->state == T_PENDING) mark_exited(t, code);
        pthread_mutex_lock(&W.lock);
        wake_all();
        pthread_mutex_unlock(&W.lock);
    }
    return 1;
}

uint32_t wine_thr_get_exit_code_thread(struct w2c_host *h, uint32_t handle) {
    (void)h;
    WThread *t = thread_of(handle);
    if (!t) return 0;
    return t->state == T_EXITED ? t->exit_code : 0x103;
}

/* process_ctl ops 13/14, GetExitCodeThread since wine-assembly 3fdef0cc2
 * (ThreadManager.queryExitCodeThread): 13 = 1 for a thread handle or the
 * caller's pseudo handle (-2), else -6 (ERROR_INVALID_HANDLE); 14 = its
 * exit code, 259 (STILL_ACTIVE) while it runs. Served in C (gen-bind.py
 * C_FIRST) because the thread table is here and any guest thread asks. */
uint32_t wine_thr_exit_code_query(struct w2c_host *h, uint32_t op, uint32_t handle) {
    pthread_mutex_lock(&W.lock);
    WThread *t = handle == 0xFFFFFFFEu ? &W.t[h->tid] : thread_of(handle);
    uint32_t r = op == 13 ? (t ? 1u : (uint32_t)-6)
                          : (t && t->state == T_EXITED ? t->exit_code : 259u);
    pthread_mutex_unlock(&W.lock);
    return r;
}

/* ---- a parked wait (yield 1) ------------------------------------------- */

/* Complete a wait the guest parked: eax = result, pop its stdcall frame,
 * return to the caller (wine-assembly ThreadManager._completeWait). Returns
 * 1 when done. Caller holds whatever protects `wa`. */
static int finish_parked_wait(struct w2c_host *h, w2c_wa *wa, double elapsed_ms, int block) {
    uint32_t n = w2c_wa_get_wait_handle(wa), ptr = w2c_wa_get_wait_handles_ptr(wa);
    uint32_t all = w2c_wa_get_wait_all(wa), timeout = w2c_wa_get_wait_timeout(wa);
    uint32_t bytes = w2c_wa_get_wait_stack_bytes(wa);
    uint32_t hs[64], cnt = 1;
    if (ptr) {
        cnt = n > 64 ? 64 : n;
        for (uint32_t k = 0; k < cnt; k++) hs[k] = rd32(ptr + k * 4);
    } else {
        hs[0] = n;
    }
    uint32_t left = timeout;
    if (timeout != 0xFFFFFFFFu) left = elapsed_ms >= timeout ? 0 : (uint32_t)(timeout - elapsed_ms);
    uint32_t r = wait_core(h, cnt, hs, ptr ? all != 0 : 0, block ? left : 0, block);
    if (r == WAIT_PARK) return 0;
    if (r == WAIT_TIMEOUT && !block && left) return 0;
    uint32_t esp = w2c_wa_get_esp(wa), ret = w2c_wa_guest_read32(wa, esp);
    w2c_wa_clear_yield(wa);
    w2c_wa_set_eax(wa, r);
    w2c_wa_set_esp(wa, esp + bytes);
    w2c_wa_set_eip(wa, ret);
    return 1;
}

/* ---- cross-thread SendMessage --------------------------------------------
 *
 * The web's cooperative scheduler (lib/thread-manager.js
 * resolveCooperativeThreadSend / serviceIncomingSends / _dispatchCooperativeSend)
 * in pthread form. A SendMessage to a window of another thread parks the
 * sender with yield 10 (get_send_target_tid/hwnd/msg/...). The sender posts
 * a SendReq in the receiver's inbox and blocks; the receiver runs it on its
 * own instance, but only at a message call (yield 7 GetMessage, 15 PeekMessage
 * park, 10 its own outgoing send, 17 a message call that stopped because
 * set_incoming_send_pending was raised), never mid-code: Blobby Volley's game
 * thread paints every frame with TThread.Synchronize (SendMessage CM_EXECPROC
 * to the main thread), and before this nothing answered yield 10, so its
 * window stayed black. Win32 has the same rule. While a thread waits in its
 * own SendMessage it delivers sends addressed to it (Win32 does too), so two
 * threads sending to each other do not deadlock. */

static int at_message_point(uint32_t y) { return y == 7 || y == 10 || y == 15 || y == 17; }

/* A thread parked in GetMessage / WaitMessage (yield 7) has work when its own
 * queue does, or when host input (lib/_wine.js inputQ) is waiting, on ANY
 * thread: USER hands a key to whichever thread polls, and the guest
 * (wine-assembly $input_route_to_owner) forwards it to the focus window's
 * owner. NFS II SE pumps messages only on a helper thread (T1 owns its
 * window; thread 0 renders and never calls GetMessage in a race), so with
 * the slot-0-only test held keys stayed in inputQ and the car never moved.
 * The web wakes every worker the same way (thread-manager.js
 * _hasPendingMessage). */
static int message_wait_ready(w2c_wa *wa) {
    return w2c_wa_has_pending_message(wa) || atomic_load(&W.host_input);
}

/* Resume a parked message wait. resume_message_wait re-runs the call; it
 * returns to the frame's return address unless the retrieved message entered
 * a USER hook (a WH_KEYBOARD proc), which set EIP itself and returns through
 * its own continuation: only an untouched EIP is replaced. */
static void message_wait_resume(w2c_wa *wa) {
    uint32_t ret = w2c_wa_guest_read32(wa, w2c_wa_get_esp(wa)), parked = w2c_wa_get_eip(wa);
    if (w2c_wa_resume_message_wait(wa) && w2c_wa_get_eip(wa) == parked) w2c_wa_set_eip(wa, ret);
}

static void send_kick(WThread *r) {
    if (r->slot == 0) {
        atomic_fetch_add(&W.t0_kick, 1);
        berrry_futex_notify(&W.t0_kick, 1);
    }
}

static SendReq *inbox_pop(WThread *t) {
    if (!atomic_load(&t->inbox_n)) return NULL;
    pthread_mutex_lock(&W.lock);
    SendReq *q = t->inbox;
    if (q) { t->inbox = q->next; atomic_fetch_sub(&t->inbox_n, 1); }
    pthread_mutex_unlock(&W.lock);
    return q;
}

static void send_deliver(WThread *t, int depth);
static void send_wait(WThread *t, int depth);

typedef struct {
    uint32_t eip, esp, ebp, eax, ebx, ecx, edx, esi, edi, hse, steps, y, yf;
} RegSnap;

static void regs_save(w2c_wa *wa, RegSnap *s) {
    s->eip = w2c_wa_get_eip(wa); s->esp = w2c_wa_get_esp(wa); s->ebp = w2c_wa_get_ebp(wa);
    s->eax = w2c_wa_get_eax(wa); s->ebx = w2c_wa_get_ebx(wa); s->ecx = w2c_wa_get_ecx(wa);
    s->edx = w2c_wa_get_edx(wa); s->esi = w2c_wa_get_esi(wa); s->edi = w2c_wa_get_edi(wa);
    s->hse = w2c_wa_get_handler_set_eip(wa); s->steps = w2c_wa_get_steps(wa);
    s->y = w2c_wa_get_yield_reason(wa); s->yf = w2c_wa_get_yield_flag(wa);
}

static void regs_restore(w2c_wa *wa, const RegSnap *s) {
    w2c_wa_set_esp(wa, s->esp); w2c_wa_set_ebp(wa, s->ebp); w2c_wa_set_eax(wa, s->eax);
    w2c_wa_set_ebx(wa, s->ebx); w2c_wa_set_ecx(wa, s->ecx); w2c_wa_set_edx(wa, s->edx);
    w2c_wa_set_esi(wa, s->esi); w2c_wa_set_edi(wa, s->edi);
    w2c_wa_set_handler_set_eip(wa, s->hse); w2c_wa_set_steps(wa, s->steps);
    w2c_wa_set_yield_state(wa, s->y, s->yf); w2c_wa_set_eip(wa, s->eip);
}

/* Block (a guest thread) or keep the JS thread serving imports, ~ms. */
static void send_pause(double ms) {
    if (wine_on_js_thread) {
        double until = now_ms() + ms;
        do { if (!serve_one(W.ctx)) sched_yield(); } while (now_ms() < until);
        return;
    }
    Parked p = park_begin();
    sleep_ms(ms);
    park_end(p);
}

/* Run one SendReq as a nested WndProc call on t's instance, then put t back
 * exactly where it was. _dispatchCooperativeSend. */
static uint32_t send_dispatch(WThread *t, SendReq *q, int depth) {
    w2c_wa *wa = t->wa;
    RegSnap saved;
    regs_save(wa, &saved);
    uint32_t r = 0;
    if (q->kind == 1 && (!q->wp || !q->lp)) {
        r = w2c_wa_thread_send_post(wa, q->hwnd, q->msg, q->wp, q->lp, q->kind, 0);
        regs_restore(wa, &saved);
        return r;
    }
    if (!w2c_wa_thread_send_begin(wa, q->hwnd, q->msg, q->wp, q->lp)) {
        r = w2c_wa_get_eax(wa);
        r = w2c_wa_thread_send_post(wa, q->hwnd, q->msg, q->wp, q->lp, q->kind, r);
        regs_restore(wa, &saved);
        return r;
    }
    int finished = 0;
    double parked_at = 0;
    while (!atomic_load(&W.stopping)) {
        w2c_wa_run(wa, 1000000);
        atomic_fetch_add(&W.blocks, w2c_wa_get_last_run_blocks(wa));
        uint32_t y = w2c_wa_get_yield_reason(wa);
        if (y != 1) parked_at = 0;
        if (y == 10) { send_wait(t, depth + 1); continue; }
        if (y == 17) { send_deliver(t, depth + 1); if (w2c_wa_get_yield_reason(wa) == 17) w2c_wa_clear_yield(wa); continue; }
        if (y == 7) {
            /* a modal loop inside the WndProc */
            if (message_wait_ready(wa)) message_wait_resume(wa);
            else { send_deliver(t, depth + 1); send_pause(2); }
            continue;
        }
        if (y == 1) {
            if (!parked_at) parked_at = now_ms();
            if (!finish_parked_wait(t->host, wa, now_ms() - parked_at, !wine_on_js_thread)) send_pause(1);
            continue;
        }
        if (y == 9 || y == 13 || y == 14 || y == 15) { w2c_wa_clear_yield(wa); send_pause(0.2); continue; }
        if (y) break;
        if (w2c_wa_get_sleep_yielded(wa)) {
            uint32_t ms = w2c_wa_get_sleep_timeout(wa);
            send_pause(ms ? ms : 0);
        }
        if (!w2c_wa_get_eip(wa)) {
            r = w2c_wa_thread_send_end(wa);
            r = w2c_wa_thread_send_post(wa, q->hwnd, q->msg, q->wp, q->lp, q->kind, r);
            finished = 1;
            break;
        }
    }
    if (!finished && w2c_wa_get_eip(wa)) w2c_wa_thread_send_end(wa);
    regs_restore(wa, &saved);
    return r;
}

/* t is at a message point: run every send waiting for it. */
static void send_deliver(WThread *t, int depth) {
    w2c_wa_set_incoming_send_pending(t->wa, 0);
    if (depth > 64) return;
    SendReq *q;
    while ((q = inbox_pop(t))) {
        q->result = send_dispatch(t, q, depth);
        atomic_store(&q->done, 1);
        berrry_futex_notify(&q->done, 1);
    }
}

/* t is parked in its own SendMessage (yield 10): hand it to the receiver
 * and wait for the result, delivering sends addressed to t meanwhile. */
static void send_wait(WThread *t, int depth) {
    w2c_wa *wa = t->wa;
    uint32_t tid = w2c_wa_get_send_target_tid(wa);
    WThread *r = tid >= 1 && tid <= MAX_WORKERS + 1 ? &W.t[tid - 1] : NULL;
    if (r && (r == t || !r->wa || (r->slot && atomic_load(&r->state) != T_RUNNING) ||
              (!r->slot && (atomic_load(&W.t0_status) == T0_EXITED || atomic_load(&W.t0_status) == T0_TRAPPED))))
        r = NULL;
    if (!r || depth > 64) {
        static _Atomic int warned;
        if (!atomic_exchange(&warned, 1))
            tlog("[wine] thread %d: SendMessage to tid %u has no receiver", t->slot, tid);
        w2c_wa_complete_thread_send(wa, 0);
        return;
    }
    SendReq q = { w2c_wa_get_send_hwnd(wa), w2c_wa_get_send_msg(wa), w2c_wa_get_send_wparam(wa),
                  w2c_wa_get_send_lparam(wa), w2c_wa_get_send_post_kind(wa), 0, 0, NULL };
    pthread_mutex_lock(&W.lock);
    SendReq **pp = &r->inbox;
    while (*pp) pp = &(*pp)->next;
    *pp = &q;
    atomic_fetch_add(&r->inbox_n, 1);
    pthread_mutex_unlock(&W.lock);
    send_kick(r);
    while (!atomic_load(&q.done)) {
        int gone = atomic_load(&W.stopping) ||
            (r->slot && atomic_load(&r->state) != T_RUNNING) ||
            (!r->slot && (atomic_load(&W.t0_status) == T0_EXITED || atomic_load(&W.t0_status) == T0_TRAPPED));
        if (gone) {
            /* the receiver will never run it: take it back */
            pthread_mutex_lock(&W.lock);
            for (pp = &r->inbox; *pp; pp = &(*pp)->next)
                if (*pp == &q) { *pp = q.next; atomic_fetch_sub(&r->inbox_n, 1); break; }
            pthread_mutex_unlock(&W.lock);
            if (!atomic_load(&q.done)) { w2c_wa_complete_thread_send(wa, 0); return; }
            break;
        }
        if (atomic_load(&t->inbox_n)) send_deliver(t, depth + 1);
        if (wine_on_js_thread) { send_pause(1); continue; }
        Parked p = park_begin();
        WHERE(WH_SEND);
        berrry_futex_wait32(&q.done, 0, 2000000);
        park_end(p);
        WHERE(WH_RUN);
    }
    w2c_wa_complete_thread_send(wa, q.result);
}

/* After a run slice: answer t's own send, deliver the ones waiting for it,
 * or ask its next message call to stop for them (set_incoming_send_pending:
 * that call parks with yield 17). */
static void send_step(WThread *t) {
    w2c_wa *wa = t->wa;
    uint32_t y = w2c_wa_get_yield_reason(wa);
    if (y == 10) { send_wait(t, 0); y = w2c_wa_get_yield_reason(wa); }
    if (!atomic_load(&t->inbox_n)) return;
    if (at_message_point(y)) {
        send_deliver(t, 0);
        if (w2c_wa_get_yield_reason(wa) == 17) w2c_wa_clear_yield(wa);
    } else {
        w2c_wa_set_incoming_send_pending(wa, 1);
    }
}

/* ---- the run loop of a guest thread on its own pthread ----------------- */

static void run_loop(WThread *t) {
    w2c_wa *wa = t->wa;
    int is_t0 = t->slot == 0;
    uint32_t batch = is_t0 ? 2000 : 20000;
    double parked_at = 0;
    int warned5 = 0, msg_idle = 0;
    for (;;) {
        if (atomic_load(&W.stopping) || atomic_load(&t->terminate)) break;
        if (!is_t0 && atomic_load(&t->suspend) > 0) { Parked p = park_begin(); sleep_ms(5); park_end(p); continue; }
        if (is_t0) {
            WHERE(WH_T0LK);
            if (atomic_load(&W.settle_want)) {
                ring_bell();
                while (atomic_load(&W.settle_want) && !atomic_load(&W.stopping))
                    berrry_futex_wait32(&W.settle_want, 1, 2000000);
            }
            runner_lock();
        }
        wasm_rt_jmp_buf saved = g_wasm_rt_jmp_buf;
        g_wasm_rt_jmp_buf.initialized = true;
        int code = sigsetjmp(g_wasm_rt_jmp_buf.buffer, 0);
        if (code) {
            g_wasm_rt_jmp_buf = saved;
            sigset_t s;
            sigemptyset(&s);
            sigaddset(&s, SIGSEGV);
            sigaddset(&s, SIGBUS);
            sigprocmask(SIG_UNBLOCK, &s, NULL);
            runner_unlock();
            tlog("[wine] guest thread %d: wasm trap: %s", t->slot, wasm_rt_strerror((wasm_rt_trap_t)code));
            /* The x86 state at the trap, for an upstream report (register
             * getters only: a guest memory read could trap again here). */
            RegSnap r;
            regs_save(wa, &r);
            tlog("[wine] trap regs eip=%08x esp=%08x ebp=%08x eax=%08x ebx=%08x ecx=%08x edx=%08x esi=%08x edi=%08x",
                 r.eip, r.esp, r.ebp, r.eax, r.ebx, r.ecx, r.edx, r.esi, r.edi);
            tlog("[wine] trap state handler_set_eip=%08x steps=%u yield=%u/%u api_calls=%u fallback_fn=%u last_dll=%u",
                 r.hse, r.steps, r.y, r.yf, w2c_wa_get_api_calls(wa),
                 w2c_wa_get_block_exec_last_fallback_fn(wa), w2c_wa_get_last_loaded_dll_index(wa));
            t->exit_code = 0xC0000005u;
            if (is_t0) atomic_store(&W.t0_status, T0_TRAPPED);
            return;
        }
        if (is_t0) wave_callbacks_step(wa);
        double t0 = now_ms();
        WHERE(WH_RUN);
        w2c_wa_run(wa, batch);
        WHERE(WH_LOOP);
        double dt = now_ms() - t0;
        atomic_fetch_add(&W.blocks, w2c_wa_get_last_run_blocks(wa));
        atomic_fetch_add(&W.run_us, (uint64_t)(dt * 1000));
        if (is_t0) {
            if (dt > 2 && batch > 250) batch >>= 1;
            else if (dt < 0.5 && batch < 20000) batch <<= 1;
        }
        if (w2c_wa_get_yield_reason(wa) == 10 || atomic_load(&t->inbox_n)) send_step(t);
        uint32_t y = w2c_wa_get_yield_reason(wa), eip = w2c_wa_get_eip(wa);
        uint32_t slept = w2c_wa_get_sleep_yielded(wa);
        uint32_t sleep_ms_v = slept ? w2c_wa_get_sleep_timeout(wa) : 0;
        g_wasm_rt_jmp_buf = saved;
        if (atomic_load(&t->exit_req) || y == 2 || !eip) { runner_unlock(); break; }
        if (y != 1) parked_at = 0;
        if (y != 7) msg_idle = 0;
        if (y == 7) {
            if (message_wait_ready(wa)) {
                message_wait_resume(wa);
                msg_idle = 0;
                runner_unlock();
                continue;
            }
            runner_unlock();
            if (is_t0 && !msg_idle) {
                msg_idle = 1;
                atomic_fetch_add(&W.t0_idle_seq, 1);
                ring_bell();
            }
            Parked p = park_begin();
            WHERE(WH_IDLE);
            if (is_t0) berrry_futex_wait32(&W.t0_kick, atomic_load(&W.t0_kick), 4000000);
            else sleep_ms(4);
            park_end(p);
            continue;
        }
        if (y == 1) {
            /* A wait that parked anyway (an import outside wine_threads.c). */
            if (!parked_at) parked_at = now_ms();
            int done = finish_parked_wait(t->host, wa, now_ms() - parked_at, 1);
            if (done) parked_at = 0;
            runner_unlock();
            continue;
        }
        if (y == 5) {
            if (is_t0) {
                /* LoadLibrary / FreeLibrary: lib/_wine.js maps the DLL. */
                atomic_store(&W.t0_status, T0_NEED_JS);
                runner_unlock();
                ring_bell();
                while (atomic_load(&W.t0_status) == T0_NEED_JS && !atomic_load(&W.stopping))
                    berrry_futex_wait32((volatile void *)&W.t0_status, T0_NEED_JS, 20000000);
                continue;
            }
            if (!warned5++) tlog("[wine] guest thread %d: LoadLibrary off the main thread is not served", t->slot);
            uint32_t esp = w2c_wa_get_esp(wa);
            w2c_wa_set_eax(wa, 0);
            w2c_wa_clear_yield(wa);
            if (!w2c_wa_get_eip(wa)) { w2c_wa_set_eip(wa, w2c_wa_guest_read32(wa, esp)); w2c_wa_set_esp(wa, esp + 4); }
            runner_unlock();
            continue;
        }
        if (y) w2c_wa_clear_yield(wa);
        runner_unlock();
        if (slept) {
            Parked p = park_begin();
            WHERE(WH_SLEEP);
            if (sleep_ms_v) {
                double until = now_ms() + sleep_ms_v;
                while (!atomic_load(&W.stopping) && now_ms() < until) {
                    double left = until - now_ms();
                    sleep_ms(left > 20 ? 20 : left);
                }
            } else {
                sched_yield();
            }
            park_end(p);
        } else if (y == 9 || y == 13 || y == 14 || y == 15) {
            Parked p = park_begin();
            WHERE(WH_YIELD);
            sleep_ms(0.2);
            park_end(p);
        } else if (W.serial) {
            /* end of a slice: let the next guest thread have its turn */
            Parked p = park_begin();
            park_end(p);
        }
    }
}

static void *worker_main(void *arg) {
    WThread *t = arg;
    t_self = t;
    wasm_rt_init_thread();
    wine_serial_enter();
    run_loop(t);
    while (t_serial_depth) wine_serial_leave();
    runner_unlock();
    wasm_rt_free_thread();
    if (t->slot == 0) {
        if (atomic_load(&W.t0_status) != T0_TRAPPED) atomic_store(&W.t0_status, T0_EXITED);
        ring_bell();
    } else {
        tlog("[wine] guest thread %d exited (code %u)", t->slot, t->exit_code == 0x103 ? 0 : t->exit_code);
        mark_exited(t, t->exit_code == 0x103 ? 0 : t->exit_code);
    }
    return NULL;
}

/* ---- lifecycle ----------------------------------------------------------- */

static int env_flag(const char *name, int def) {
    const char *v = getenv(name);
    if (!v || !*v) return def;
    return !(v[0] == '0' || v[0] == 'n' || v[0] == 'N' || v[0] == 'f');
}

/* The guest is CPU-bound work the host must not throttle (BerrryHost.cpu_busy:
 * on the Mac, App Nap). WINE_CPU_BUSY=0 leaves the host alone (A/B). */
static void cpu_busy(int on) {
    const BerrryHost *h = berrry_engine_host();
    if (h && h->cpu_busy && env_flag("WINE_CPU_BUSY", 1)) h->cpu_busy(on);
}

void wine_threads_init(JSContext *ctx, struct w2c_host *h0) {
    wine_on_js_thread = 1;
    memset(W.t, 0, sizeof W.t);
    memset(W.cur, 0, sizeof W.cur);
    memset(W.ever, 0, sizeof W.ever);
    memset(W.refs, 0, sizeof W.refs);
    for (int i = 0; i < MAX_SYNC; i++) { free(W.names[i]); W.names[i] = NULL; }
    for (int i = 0; i <= MAX_WORKERS; i++) W.t[i].slot = i;
    W.t[0].state = T_RUNNING;
    W.t[0].wa = h0->wa;
    W.t[0].host = h0;
    W.t[0].locale = 0x0409;
    W.ctx = ctx;
    W.h0 = h0;
    W.mem = h0->mem;
    W.sync_wa = 0;
    W.next_sync = 0x0E000000u;
    W.next_thread = THREAD_HANDLE_BASE;
    atomic_store(&W.stopping, 0);
    atomic_store(&W.rpc_state, 0);
    atomic_store(&W.t0_status, T0_OFF);
    atomic_store(&W.blocks, 0);
    atomic_store(&W.run_us, 0);
    atomic_store(&W.rpcs, 0);
    atomic_store(&W.t0_in_rpc, 0);
    W.msg_n = 0;
    atomic_store(&W.wcb_n, 0);
#if defined(__arm__) && !defined(__aarch64__)
    int serial_def = 1;   /* the Kindle: one slow core */
#else
    int serial_def = 0;
#endif
    W.serial = env_flag("WINE_SERIAL", serial_def);
    W.threaded = 0;
    W.ticket_next = W.ticket_serving = 0;
    clock_gettime(CLOCK_MONOTONIC, &W.t_start);
    W.live = 1;
    cpu_busy(1);
    W.sync_wa = w2c_wa_get_sync_table(h0->wa);
}

void wine_threads_free(void) {
    /* The next guest starts with every import answered by JS. Not in init:
     * lib/_wine.js sets its constants while building the imports, before
     * env.wine.load instantiates (and inits) the module. */
    for (int i = 0; i < WINE_CONST_MAX; i++) { __atomic_store_n(&wine_const_on[i], 0, __ATOMIC_RELEASE); wine_const_hits[i] = 0; }
    if (!W.live) return;
    prof_stop();
    atomic_store(&W.stopping, 1);
    if (t_js_holds) { t_js_holds = 0; t_t0_depth = 0; pthread_mutex_unlock(&W.t0_m); }
    while (t_serial_depth) wine_serial_leave();
    pthread_mutex_lock(&W.lock);
    wake_all();
    pthread_mutex_unlock(&W.lock);
    ring_bell();
    berrry_futex_notify(&W.rpc_state, 0xffffffffu);
    berrry_futex_notify(&W.t0_kick, 0xffffffffu);
    pthread_mutex_lock(&W.serial_m);
    W.ticket_serving = W.ticket_next;   /* let anyone queued in */
    pthread_cond_broadcast(&W.serial_cv);
    pthread_mutex_unlock(&W.serial_m);
    /* A guest thread blocked in an RPC is answered with 0 by wine_rpc's
     * stopping check; one inside a slice finishes it (bounded). */
    if (W.t[0].has_th) { pthread_join(W.t[0].th, NULL); W.t[0].has_th = 0; }
    for (int i = 1; i <= MAX_WORKERS; i++) reap(&W.t[i]);
    W.serial = 0;
    W.threaded = 0;
    W.live = 0;
    cpu_busy(0);
    W.ticket_next = W.ticket_serving = 0;
}

/* ---- env.wine.threads (JS thread) ---------------------------------------- */

/* serve(ms[, idleSeq]): answer guest RPCs for up to ms. With idleSeq (from
 * status().idleSeq), also return once thread 0 has gone idle in a message
 * wait since then, so the app can show a finished frame at once. */
static JSValue js_serve(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    double ms = 0;
    if (argc > 0) JS_ToFloat64(c, &ms, argv[0]);
    int until_idle = argc > 1 && !JS_IsUndefined(argv[1]);
    uint32_t idle_seq = 0;
    if (until_idle) JS_ToUint32(c, &idle_seq, argv[1]);
    if (!W.live) return JS_NewInt32(c, 0);
    double deadline = now_ms() + ms;
    int served = 0;
    for (;;) {
        js_release_t0();
        uint32_t b = atomic_load(&W.bell);
        if (serve_one(c)) { served++; continue; }
        int st = atomic_load(&W.t0_status);
        if (st == T0_NEED_JS || st == T0_EXITED || st == T0_TRAPPED || W.msg_n) break;
        if (until_idle && atomic_load(&W.t0_idle_seq) != idle_seq) break;
        double now = now_ms();
        if (now >= deadline) break;
        berrry_futex_wait32(&W.bell, b, (int64_t)((deadline - now) * 1e6));
    }
    return JS_NewInt32(c, served);
}

/* settle(ms): the JS thread is about to call thread 0's drawing exports
 * outside an import (lib/_wine.js compose: the menu bar). If thread 0 is
 * parked in wine_rpc in the middle of a guest call, they would run on its
 * half-done state: WAT's DrawText decodes into one shared text scratch, so
 * Calculator's labels came out as the menu bar's "Help" ("He", "H").
 * Ask it to stop before its next batch and answer its imports until then,
 * up to ms. (Without asking, a program that draws all the time was never
 * caught between batches: SimCity 2000's menu bar stayed blank.) Leaves the
 * t0 lock held, as any export call does. -> true when settled. */
static JSValue js_settle(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    double ms = 0;
    if (argc > 0) JS_ToFloat64(c, &ms, argv[0]);
    if (!W.live || !W.threaded || !wine_on_js_thread) return JS_TRUE;
    /* Inside an import thread 0 waits for this very call: no way forward. */
    if (js_serving) return JS_NewBool(c, !atomic_load(&W.t0_in_rpc));
    double deadline = now_ms() + ms;
    int ok;
    for (;;) {
        uint32_t b = atomic_load(&W.bell);
        wine_t0_enter();
        wine_t0_leave();
        ok = !atomic_load(&W.t0_in_rpc);
        if (ok || now_ms() >= deadline) break;
        atomic_store(&W.settle_want, 1);
        js_release_t0();
        if (!serve_one(c)) berrry_futex_wait32(&W.bell, b, 1000000);
    }
    if (atomic_exchange(&W.settle_want, 0)) berrry_futex_notify(&W.settle_want, 1);
    return JS_NewBool(c, ok);
}

static JSValue js_release(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)c; (void)this_val; (void)argc; (void)argv;
    js_release_t0();
    return JS_UNDEFINED;
}

/* start(): guest thread 0 leaves the JS run loop for its own pthread. */
static JSValue js_start(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    /* WINE_T0_THREAD=0 keeps thread 0 in the JS run loop (A/B). */
    if (!W.live || W.serial || W.t[0].has_th || !env_flag("WINE_T0_THREAD", 1)) return JS_FALSE;
    W.threaded = 1;
    atomic_store(&W.t0_status, T0_RUNNING);
    pthread_attr_t at;
    pthread_attr_init(&at);
    pthread_attr_setstacksize(&at, 8u << 20);
    int ok = pthread_create(&W.t[0].th, &at, worker_main, &W.t[0]) == 0;
    pthread_attr_destroy(&at);
    if (ok) W.t[0].has_th = 1;
    else { W.threaded = 0; atomic_store(&W.t0_status, T0_OFF); }
    return JS_NewBool(c, ok);
}

/* resume(): lib/_wine.js served thread 0's LoadLibrary yield. */
static JSValue js_resume(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)c; (void)this_val; (void)argc; (void)argv;
    js_release_t0();
    int expect = T0_NEED_JS;
    if (atomic_compare_exchange_strong(&W.t0_status, &expect, T0_RUNNING))
        berrry_futex_notify((volatile void *)&W.t0_status, 1);
    return JS_UNDEFINED;
}

static JSValue js_input(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    int32_t n = 0;
    if (argc > 0) JS_ToInt32(c, &n, argv[0]);
    int old = atomic_exchange(&W.host_input, n);
    if (n && !old) {
        atomic_fetch_add(&W.t0_kick, 1);
        berrry_futex_notify(&W.t0_kick, 1);
    }
    return JS_UNDEFINED;
}

/* A sampler thread (profile(true) .. profile(false)): every 2 ms, each live
 * guest thread's WH_* state and guest EIP; status(true).prof reports, per
 * thread, the share of samples per state, the waited-on handle, and the
 * most frequent EIPs while running, then resets. */
#define PE 24
static struct {
    pthread_mutex_t m;
    pthread_t th;
    _Atomic int on;
    uint32_t n[MAX_WORKERS + 1][WH_N];
    uint32_t eip[MAX_WORKERS + 1][PE], eipn[MAX_WORKERS + 1][PE];
    uint32_t wh[MAX_WORKERS + 1], aeip[MAX_WORKERS + 1][PE], aeipn[MAX_WORKERS + 1][PE];
} PR = { .m = PTHREAD_MUTEX_INITIALIZER };
static void prof_eip(uint32_t *tab, uint32_t *cnt, uint32_t e) {
    int lo = 0;
    for (int k = 0; k < PE; k++) {
        if (tab[k] == e) { cnt[k]++; return; }
        if (cnt[k] < cnt[lo]) lo = k;
    }
    tab[lo] = e; cnt[lo] = 1;
}
static void *prof_main(void *arg) {
    (void)arg;
    while (atomic_load(&PR.on) && W.live && !atomic_load(&W.stopping)) {
        pthread_mutex_lock(&PR.m);
        for (int i = 0; i <= MAX_WORKERS; i++) {
            WThread *t = &W.t[i];
            if (!t->has_th || !t->wa || (i && t->state != T_RUNNING)) continue;
            int w = atomic_load(&t->where);
            if (w < 0 || w >= WH_N) w = 0;
            PR.n[i][w]++;
            if (w == WH_WAIT) PR.wh[i] = atomic_load(&t->wait_h);
            if (w == WH_RUN) prof_eip(PR.eip[i], PR.eipn[i], w2c_wa_get_eip(t->wa));
            if (w == WH_AUDIO) prof_eip(PR.aeip[i], PR.aeipn[i], w2c_wa_get_eip(t->wa));
        }
        pthread_mutex_unlock(&PR.m);
        sleep_ms(2);
    }
    return NULL;
}
static void top3(char *b, size_t cap, size_t *len, const uint32_t *tab, const uint32_t *cnt) {
    int used[3] = {-1, -1, -1};
    for (int r = 0; r < 3; r++) {
        int best = -1;
        for (int k = 0; k < PE; k++) {
            if (!cnt[k] || k == used[0] || k == used[1]) continue;
            if (best < 0 || cnt[k] > cnt[best]) best = k;
        }
        if (best < 0) break;
        used[r] = best;
        if (*len < cap - 32) *len += (size_t)snprintf(b + *len, cap - *len, " %x:%u", tab[best], cnt[best]);
    }
}
static void prof_report(char *b, size_t cap) {
    size_t len = 0;
    b[0] = 0;
    pthread_mutex_lock(&PR.m);
    for (int i = 0; i <= MAX_WORKERS; i++) {
        uint32_t tot = 0;
        for (int w = 1; w < WH_N; w++) tot += PR.n[i][w];
        if (!tot) continue;
        if (len < cap - 64) len += (size_t)snprintf(b + len, cap - len, "%s[s%d n%u", len ? " " : "", i, tot);
        for (int w = 1; w < WH_N; w++)
            if (PR.n[i][w] && len < cap - 32)
                len += (size_t)snprintf(b + len, cap - len, " %s%u%%", WH_NAMES[w], PR.n[i][w] * 100 / tot);
        if (PR.n[i][WH_WAIT] && len < cap - 32) len += (size_t)snprintf(b + len, cap - len, " h=%u", PR.wh[i]);
        if (len < cap - 8) len += (size_t)snprintf(b + len, cap - len, " eip");
        top3(b, cap, &len, PR.eip[i], PR.eipn[i]);
        if (PR.n[i][WH_AUDIO] && len < cap - 8) { len += (size_t)snprintf(b + len, cap - len, " aud"); top3(b, cap, &len, PR.aeip[i], PR.aeipn[i]); }
        if (len < cap - 2) len += (size_t)snprintf(b + len, cap - len, "]");
    }
    memset(PR.n, 0, sizeof PR.n); memset(PR.eipn, 0, sizeof PR.eipn); memset(PR.aeipn, 0, sizeof PR.aeipn);
    pthread_mutex_unlock(&PR.m);
}
static void prof_stop(void) {
    if (atomic_load(&PR.on)) { atomic_store(&PR.on, 0); pthread_join(PR.th, NULL); }
}
/* profile(on) */
static JSValue js_profile(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    int on = argc > 0 && JS_ToBool(c, argv[0]);
    if (on && !atomic_load(&PR.on)) {
        atomic_store(&PR.on, 1);
        if (pthread_create(&PR.th, NULL, prof_main, NULL)) atomic_store(&PR.on, 0);
    } else if (!on && atomic_load(&PR.on)) {
        atomic_store(&PR.on, 0);
        pthread_join(PR.th, NULL);
    }
    return JS_NewBool(c, atomic_load(&PR.on));
}

static const char *const T0_NAMES[] = { "inline", "running", "loadlibrary", "exited", "trapped" };

static JSValue js_status(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    JSValue o = JS_NewObject(c);
    JS_SetPropertyStr(c, o, "mode", JS_NewString(c, W.serial ? "serial" : W.threaded ? "threaded" : "inline"));
    JS_SetPropertyStr(c, o, "t0", JS_NewString(c, T0_NAMES[atomic_load(&W.t0_status)]));
    int live = 0;
    for (int i = 1; i <= MAX_WORKERS; i++) if (W.t[i].state == T_RUNNING || W.t[i].state == T_PENDING) live++;
    JS_SetPropertyStr(c, o, "threads", JS_NewInt32(c, live));
    JS_SetPropertyStr(c, o, "blocks", JS_NewFloat64(c, (double)atomic_load(&W.blocks)));
    JS_SetPropertyStr(c, o, "runMs", JS_NewFloat64(c, (double)atomic_load(&W.run_us) / 1000.0));
    JS_SetPropertyStr(c, o, "rpcs", JS_NewInt32(c, (int32_t)atomic_load(&W.rpcs)));
    if (argc > 0 && JS_ToBool(c, argv[0])) {
        /* status(true): + rpcTop, "name n/total ms/max ms" for the 8 imports
         * guest threads waited longest on since the last status(true). */
        char buf[1024];
        size_t len = 0;
        int used[8] = {0}, nu = 0;
        for (int k = 0; k < 8; k++) {
            int best = -1;
            for (int i = 0; i < wine_import_count && i < RPC_STAT_MAX; i++) {
                int dup = 0;
                for (int j = 0; j < nu; j++) if (used[j] == i) dup = 1;
                if (dup || !atomic_load(&rpc_stat_n[i])) continue;
                if (best < 0 || atomic_load(&rpc_stat_us[i]) > atomic_load(&rpc_stat_us[best])) best = i;
            }
            if (best < 0) break;
            used[nu++] = best;
            len += (size_t)snprintf(buf + len, sizeof buf - len, "%s%s %u/%llu/%llu", k ? ", " : "", wine_import_names[best],
                atomic_load(&rpc_stat_n[best]), (unsigned long long)(atomic_load(&rpc_stat_us[best]) / 1000),
                (unsigned long long)(atomic_load(&rpc_stat_max[best]) / 1000));
            if (len >= sizeof buf) { len = sizeof buf - 1; break; }
        }
        buf[len] = 0;
        JS_SetPropertyStr(c, o, "rpcTop", JS_NewString(c, buf));
        char pb[2048];
        prof_report(pb, sizeof pb);
        JS_SetPropertyStr(c, o, "prof", JS_NewString(c, pb));
        for (int i = 0; i < RPC_STAT_MAX; i++) { rpc_stat_n[i] = 0; rpc_stat_us[i] = 0; rpc_stat_max[i] = 0; }
    }
    JS_SetPropertyStr(c, o, "idleSeq", JS_NewUint32(c, atomic_load(&W.t0_idle_seq)));
    pthread_mutex_lock(&W.msg_m);
    JSValue a = JS_NewArray(c);
    for (int i = 0; i < W.msg_n; i++) JS_SetPropertyUint32(c, a, (uint32_t)i, JS_NewString(c, W.msgs[i]));
    W.msg_n = 0;
    pthread_mutex_unlock(&W.msg_m);
    JS_SetPropertyStr(c, o, "log", a);
    return o;
}

/* pollWait(elapsedMs): thread 0 parked on a wait (yield 1) in the inline
 * run loop: complete it when it is satisfied or timed out. */
static JSValue js_poll_wait(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    double el = 0;
    if (argc > 0) JS_ToFloat64(c, &el, argv[0]);
    if (!W.live || w2c_wa_get_yield_reason(wine_g_wa) != 1) return JS_FALSE;
    int done = 0;
    WINE_GUARD(c, done = finish_parked_wait(W.h0, wine_g_wa, el, 0));
    return JS_NewBool(c, done);
}

/* sends(): thread 0 runs inline (in the JS run loop): its SendMessage to
 * another thread (yield 10) and the sends waiting for it (send_step). */
static JSValue js_sends(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    if (!W.live || W.threaded) return JS_UNDEFINED;
    WThread *t = &W.t[0];
    if (w2c_wa_get_yield_reason(t->wa) != 10 && !atomic_load(&t->inbox_n)) return JS_UNDEFINED;
    int ok = 0;
    WINE_GUARD(c, (send_step(t), ok = 1));
    (void)ok;
    return JS_UNDEFINED;
}

/* setEvent(handle): SetEvent from the JS thread (waveOut CALLBACK_EVENT,
 * DirectSound notification positions). Events only, never a mutex. */
static JSValue js_set_event(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    uint32_t h = 0;
    if (argc > 0) JS_ToUint32(c, &h, argv[0]);
    if (!W.live || !h || (h & 0x80000000u)) return JS_NewInt32(c, 0);
    return JS_NewInt32(c, (int32_t)wine_thr_set_event(W.h0, h));
}

/* waveCallback(handle, waveHdr, callback, instance): queue a CALLBACK_FUNCTION
 * WOM_DONE. Threaded: thread 0 runs it (wave_callbacks_step). Inline: the JS
 * run loop calls fireWaveCallbacks() between its run slices. */
/* Any thread (the native mixer's included): 1 if queued, 0 when the queue
 * is full or there is no guest. */
int wine_thr_queue_wave_callback(const uint32_t a[6]) {
    if (!W.live) return 0;
    pthread_mutex_lock(&W.wcb_m);
    int ok = W.wcb_n < 64;
    if (ok) { memcpy(W.wcb[W.wcb_n], a, sizeof W.wcb[0]); atomic_fetch_add(&W.wcb_n, 1); }
    pthread_mutex_unlock(&W.wcb_m);
    if (ok) { atomic_fetch_add(&W.t0_kick, 1); berrry_futex_notify(&W.t0_kick, 1); }
    return ok;
}
static JSValue queue_callback(JSContext *c, int argc, JSValueConst *argv, uint32_t kind) {
    uint32_t a[6] = {kind, 0, 0, 0, 0, 0};
    for (int i = 0; i < 5 && i < argc; i++) JS_ToUint32(c, &a[i + 1], argv[i]);
    return JS_NewBool(c, wine_thr_queue_wave_callback(a));
}
static JSValue js_wave_callback(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    return queue_callback(c, argc < 4 ? argc : 4, argv, 0);
}
/* midiCallback(handle, midiHdr, callback, instance, message): the same for a
 * midiOut / midiStream CALLBACK_FUNCTION (MOM_DONE, MOM_POSITIONCB, ...). */
static JSValue js_midi_callback(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    return queue_callback(c, argc, argv, 1);
}

static JSValue js_fire_wave_callbacks(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    if (!W.live || W.threaded || !atomic_load(&W.wcb_n)) return JS_UNDEFINED;
    int ok = 0;
    WINE_GUARD(c, (wave_callbacks_step(wine_g_wa), ok = 1));
    (void)ok;
    return JS_UNDEFINED;
}

static JSValue js_ticks(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    return JS_NewInt32(c, (int32_t)wine_ticks());
}

/* benchClock(batch, stepMs): turn the batch clock on (stays on) and move it
 * to `batch`; a new batch restarts the per-read step. */
static JSValue js_bench_clock(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    uint32_t b = 0, step = 0;
    if (argc < 2 || JS_ToUint32(c, &b, argv[0]) || JS_ToUint32(c, &step, argv[1])) return JS_EXCEPTION;
    if (b != atomic_load(&BC.batch) || !atomic_load(&BC.on)) { atomic_store(&BC.batch, b); atomic_store(&BC.calls, 0); }
    atomic_store(&BC.step, step);
    atomic_store(&BC.on, 1);
    return JS_UNDEFINED;
}

/* cpu(): {user, sys} ms of this process (getrusage RUSAGE_SELF: every thread). */
static JSValue js_cpu(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    struct rusage ru;
    getrusage(RUSAGE_SELF, &ru);
    JSValue o = JS_NewObject(c);
    JS_SetPropertyStr(c, o, "user", JS_NewFloat64(c, ru.ru_utime.tv_sec * 1e3 + ru.ru_utime.tv_usec / 1e3));
    JS_SetPropertyStr(c, o, "sys", JS_NewFloat64(c, ru.ru_stime.tv_sec * 1e3 + ru.ru_stime.tv_usec / 1e3));
    return o;
}

void wine_threads_install(JSContext *ctx, JSValue wine) {
    JSValue t = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, t, "benchClock", JS_NewCFunction(ctx, js_bench_clock, "benchClock", 2));
    JS_SetPropertyStr(ctx, t, "cpu", JS_NewCFunction(ctx, js_cpu, "cpu", 0));
    JS_SetPropertyStr(ctx, t, "ticks", JS_NewCFunction(ctx, js_ticks, "ticks", 0));
    JS_SetPropertyStr(ctx, t, "serve", JS_NewCFunction(ctx, js_serve, "serve", 1));
    JS_SetPropertyStr(ctx, t, "release", JS_NewCFunction(ctx, js_release, "release", 0));
    JS_SetPropertyStr(ctx, t, "settle", JS_NewCFunction(ctx, js_settle, "settle", 1));
    JS_SetPropertyStr(ctx, t, "start", JS_NewCFunction(ctx, js_start, "start", 0));
    JS_SetPropertyStr(ctx, t, "resume", JS_NewCFunction(ctx, js_resume, "resume", 0));
    JS_SetPropertyStr(ctx, t, "input", JS_NewCFunction(ctx, js_input, "input", 1));
    JS_SetPropertyStr(ctx, t, "status", JS_NewCFunction(ctx, js_status, "status", 0));
    JS_SetPropertyStr(ctx, t, "profile", JS_NewCFunction(ctx, js_profile, "profile", 1));
    JS_SetPropertyStr(ctx, t, "pollWait", JS_NewCFunction(ctx, js_poll_wait, "pollWait", 1));
    JS_SetPropertyStr(ctx, t, "sends", JS_NewCFunction(ctx, js_sends, "sends", 0));
    JS_SetPropertyStr(ctx, t, "setEvent", JS_NewCFunction(ctx, js_set_event, "setEvent", 1));
    JS_SetPropertyStr(ctx, t, "waveCallback", JS_NewCFunction(ctx, js_wave_callback, "waveCallback", 4));
    JS_SetPropertyStr(ctx, t, "midiCallback", JS_NewCFunction(ctx, js_midi_callback, "midiCallback", 5));
    JS_SetPropertyStr(ctx, t, "fireWaveCallbacks", JS_NewCFunction(ctx, js_fire_wave_callbacks, "fireWaveCallbacks", 0));
    JS_SetPropertyStr(ctx, t, "constSet", JS_NewCFunction(ctx, js_const_set, "constSet", 2));
    JS_SetPropertyStr(ctx, t, "constClear", JS_NewCFunction(ctx, js_const_clear, "constClear", 1));
    JS_SetPropertyStr(ctx, t, "constHits", JS_NewCFunction(ctx, js_const_hits, "constHits", 1));
    JS_SetPropertyStr(ctx, wine, "threads", t);
}
