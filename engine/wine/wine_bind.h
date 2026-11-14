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
    JSContext *ctx;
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

/* One guest per process: the generated export wrappers call into this. */
extern w2c_wa *wine_g_wa;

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
    g_wasm_rt_jmp_buf.initialized = true;                               \
    int wine_code_ = sigsetjmp(g_wasm_rt_jmp_buf.buffer, 0);            \
    if (wine_code_) {                                                   \
        g_wasm_rt_jmp_buf = wine_saved_;                                \
        WINE_DEPTH_RESTORE;                                             \
        return wine_trapped(c, wine_code_);                             \
    }                                                                   \
    CALL;                                                               \
    g_wasm_rt_jmp_buf = wine_saved_;                                    \
} while (0)

#endif
