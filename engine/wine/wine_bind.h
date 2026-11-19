/* berrry-wine: shared declarations between the hand-written QuickJS module
 * (wine_env.c) and the glue tools/wine/gen-bind.py generates from wasm2c's
 * wa.h (build/wine/wine_bind.c).
 *
 * Only linked into hosts built with the wine guest (BERRRY_WINE=1 in
 * tools/kindle/build-berrry-js-runner.sh); every other build leaves
 * engine/wine/ out, so env.wine is absent and app.wine draws "unavailable".
 */
#ifndef BERRRY_WINE_BIND_H
#define BERRRY_WINE_BIND_H

#include <setjmp.h>
#include <stdint.h>
#include "quickjs.h"
#include "wa.h"
#include "wasm-rt-impl.h"

struct w2c_host {
    int tid;                  /* guest thread slot: 0 main, 1..15 CreateThread */
    w2c_wa *wa;               /* this thread's instance */
    JSContext *ctx;           /* used on the JS thread only (a worker host shares thread 0's) */
    JSValue *fn;              /* one per wine_import_names[i]; JS_UNDEFINED = missing */
    int js_exc;               /* an import threw: the trap carries a pending JS exception */
    wasm_rt_shared_memory_t *mem; /* the guest's 512 MB linear memory, one for every thread */
    JSValue buffer;           /* ArrayBuffer over mem.data (borrowed), detached on free */
    int buffer_live;
};

typedef struct {
    const char *name;
    JSCFunction *fn;
    int length;
} WineExport;

extern const int wine_import_count;
extern const char *const wine_import_names[];
extern const int wine_export_count;
extern const WineExport wine_exports[];

/* Guest thread 0's instance: the generated export wrappers (the JS-facing
 * `exports`) call into it. Other guest threads have their own instances in
 * engine/wine/wine_threads.c. */
extern w2c_wa *wine_g_wa;
extern const char *const wine_import_sigs[];

/* ---- engine/wine/wine_env.c ---- */
/* host.gpu_stream_kick(ring, mode): engine/wine/gps/gps_service.c. */
uint32_t wine_gps_kick(struct w2c_host *h, uint32_t ring, uint32_t mode);
uint32_t wine_gl_call(struct w2c_host *h, uint32_t opcode, uint32_t stack, uint32_t bytes);

/* ---- engine/wine/wine_threads.c ---- */
/* True on the thread that owns the QuickJS context. Import shims call JS only
 * there; anywhere else they go through wine_rpc(). */
extern _Thread_local int wine_on_js_thread;
uint64_t wine_rpc(struct w2c_host *h, int idx, int argc, const uint64_t *av);
uint32_t wine_ticks(void);
/* WINE_SERIAL=1: one guest thread runs at a time (taken around `run`). */
void wine_serial_enter(void);
void wine_serial_leave(void);
/* Guest thread 0's instance lock, taken by every export call from JS: in
 * threaded mode thread 0 runs on its own pthread and holds it while it runs. */
void wine_t0_enter(void);
void wine_t0_leave(void);
int  wine_lock_depth(void);
void wine_lock_unwind(int saved);
void wine_threads_init(JSContext *ctx, struct w2c_host *h0);
void wine_threads_free(void);
void wine_threads_install(JSContext *ctx, JSValue wine);

/* Queue a callback for thread 0's next batch boundary (wave_callbacks_step):
 * {kind 0 wave / 1 midi / 2 window message, ...}. 1 if queued. Any thread. */
int wine_thr_queue_wave_callback(const uint32_t a[6]);
uint32_t wine_thr_set_event(struct w2c_host *h, uint32_t handle);

/* Constant answers (engine/wine/wine_threads.c, env.wine.threads.constSet):
 * while wine_const_on[i], import i returns wine_const_val[i] in C on every
 * thread and counts a hit, instead of calling JS (on a guest thread, a
 * wine_rpc round trip to the JS thread). JS turns an entry on while the
 * answer cannot change without JS changing it first: an empty input queue,
 * no MIDI stream queued, a stub. Indexes are wine_import_names'. */
#define WINE_CONST_MAX 512
extern uint8_t wine_const_on[WINE_CONST_MAX];     /* __atomic_* access only */
extern uint64_t wine_const_val[WINE_CONST_MAX];
extern uint32_t wine_const_hits[WINE_CONST_MAX];
static inline int wine_const(int idx, uint64_t *v) {
    if (!__atomic_load_n(&wine_const_on[idx], __ATOMIC_ACQUIRE)) return 0;
    *v = __atomic_load_n(&wine_const_val[idx], __ATOMIC_RELAXED);
    __atomic_fetch_add(&wine_const_hits[idx], 1, __ATOMIC_RELAXED);
    return 1;
}

/* ---- engine/wine/wine_audio.c: the native mixer ---- */
/* Set while env.wine.audio is started: the voice_* / wave_out_* import shims
 * call wine_audio_NAME (tools/wine/gen-bind.py) instead of JS. */
extern _Atomic int wine_audio_native;
void wine_audio_install(JSContext *ctx, JSValue wine);
void wine_audio_bind(struct w2c_host *h);   /* a new guest's memory */
void wine_audio_unbind(void);               /* before the guest is freed */
/* ---- engine/wine/wine_fs.c: file reads off the JS thread (env.wine.fs) ---- */
void wine_fs_install(JSContext *ctx, JSValue wine);
void wine_fs_clear(void);

uint32_t wine_call_import_u32(struct w2c_host *h, int idx, int argc, JSValue *av);
double   wine_call_import_f64(struct w2c_host *h, int idx, int argc, JSValue *av);
uint64_t wine_call_import_u64(struct w2c_host *h, int idx, int argc, JSValue *av);

uint32_t wine_arg_u32(JSContext *c, int argc, JSValueConst *v, int i);
double   wine_arg_f64(JSContext *c, int argc, JSValueConst *v, int i);
uint64_t wine_arg_u64(JSContext *c, int argc, JSValueConst *v, int i);
int      wine_arg_error(JSContext *c);
JSValue  wine_trapped(JSContext *c, int code);

/* Run one wasm call with its own trap target, restoring the caller's after.
 * sigsetjmp(..., 0): saving the signal mask is a syscall per call, and most
 * exports are tiny getters; wine_trapped() unblocks SIGSEGV/SIGBUS instead,
 * for the guard-page trap path that longjmps out of the signal handler. */
#if WASM_RT_STACK_DEPTH_COUNT
#define WINE_DEPTH_SAVE uint32_t wine_depth_ = wasm_rt_call_stack_depth
#define WINE_DEPTH_RESTORE wasm_rt_call_stack_depth = wine_depth_
#else
#define WINE_DEPTH_SAVE (void)0
#define WINE_DEPTH_RESTORE (void)0
#endif

#define WINE_GUARD(c, CALL) do {                                        \
    wasm_rt_jmp_buf wine_saved_ = g_wasm_rt_jmp_buf;                    \
    WINE_DEPTH_SAVE;                                                    \
    int wine_locks_ = wine_lock_depth();                                \
    wine_t0_enter();                                                    \
    g_wasm_rt_jmp_buf.initialized = true;                               \
    int wine_code_ = sigsetjmp(g_wasm_rt_jmp_buf.buffer, 0);            \
    if (wine_code_) {                                                   \
        g_wasm_rt_jmp_buf = wine_saved_;                                \
        WINE_DEPTH_RESTORE;                                             \
        wine_lock_unwind(wine_locks_);                                  \
        return wine_trapped(c, wine_code_);                             \
    }                                                                   \
    CALL;                                                               \
    wine_t0_leave();                                                    \
    g_wasm_rt_jmp_buf = wine_saved_;                                    \
} while (0)

#endif
