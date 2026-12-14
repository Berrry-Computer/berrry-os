/* Test for wabt-stack-limit.patch (-DWASM_RT_STACK_LIMIT_CHECK=1): unbounded
 * wasm recursion must end in a clean WASM_RT_TRAP_EXHAUSTION, caught the way
 * engine/wine/wine_bind.h's WINE_GUARD catches traps, and the instance must
 * work afterwards. On the main thread, on a pthread with a small (512 KB)
 * stack, and with two threads in one instance (a JS thread calling in while
 * the instance's own thread is parked in an import). Run by
 * tools/wine/test-stack-limit.sh, which also builds it against the stock
 * depth counter (-DWASM_RT_MEMCHECK_BOUNDS_CHECK=1 alone) for comparison. */
#include <pthread.h>
#include <setjmp.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "sl.h"
#include "wasm-rt-impl.h"

static int fails;
#define CHECK(cond, ...) do { if (!(cond)) { fails++; printf("FAIL %s:%d ", __FILE__, __LINE__); printf(__VA_ARGS__); printf("\n"); } } while (0)

struct w2c_env { int unused; };

static w2c_sl inst;
static struct w2c_env env;

/* park: the instance's thread blocks here until main says go */
static pthread_mutex_t pm = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t pc = PTHREAD_COND_INITIALIZER;
static int parked, go;
void w2c_env_park(struct w2c_env *e, u32 x) {
    (void)e; (void)x;
    pthread_mutex_lock(&pm);
    parked = 1;
    pthread_cond_broadcast(&pc);
    while (!go) pthread_cond_wait(&pc, &pm);
    go = 0;
    parked = 0;
    pthread_mutex_unlock(&pm);
}
static void wait_parked(void) {
    pthread_mutex_lock(&pm);
    while (!parked) pthread_cond_wait(&pc, &pm);
    pthread_mutex_unlock(&pm);
}
static void release_parked(void) {
    pthread_mutex_lock(&pm);
    go = 1;
    pthread_cond_broadcast(&pc);
    pthread_mutex_unlock(&pm);
}

/* WINE_GUARD's shape: own trap target, restore the caller's after */
#define GUARD(code, CALL) do {                                       \
    wasm_rt_jmp_buf saved_ = g_wasm_rt_jmp_buf;                      \
    g_wasm_rt_jmp_buf.initialized = true;                            \
    int c_ = sigsetjmp(g_wasm_rt_jmp_buf.buffer, 0);                 \
    if (c_) { g_wasm_rt_jmp_buf = saved_; (code) = c_; }             \
    else { CALL; g_wasm_rt_jmp_buf = saved_; (code) = 0; }           \
} while (0)

static volatile u32 result;

/* rec(n) on this thread: 0 or the trap code */
static int call_rec(int which, int32_t n) {
    int code;
    w2c_sl_reset(&inst);
    if (which) GUARD(code, result = w2c_sl_rec_ind(&inst, (u32)n));
    else GUARD(code, result = w2c_sl_rec(&inst, (u32)n));
    return code;
}

static const char *where;
static u32 last_depth;

static void overflow_cases(const char *name) {
    where = name;
    int code = call_rec(0, 10000);
    CHECK(code == 0 && result == 10000, "%s: rec(10000) code %d result %u", name, code, result);
    for (int which = 0; which < 2; which++) {
        code = call_rec(which, -1);
        last_depth = w2c_sl_max_depth(&inst);
        printf("%s: %s(-1) -> %s at depth %u\n", name, which ? "rec_ind" : "rec",
               code ? wasm_rt_strerror((wasm_rt_trap_t)code) : "returned", last_depth);
        CHECK(code == WASM_RT_TRAP_EXHAUSTION, "%s: unbounded %d: code %d", name, which, code);
        /* the instance still works */
        code = call_rec(which, 100);
        CHECK(code == 0 && result == 100, "%s: after trap %d: code %d result %u", name, which, code, result);
    }
#if WASM_RT_STACK_LIMIT_CHECK
    /* outside a call: 0, or (a trap skips the restore) this thread's own */
    CHECK(inst.wasm_rt_stack_limit == 0 || inst.wasm_rt_stack_limit == wasm_rt_thread_stack_limit(),
          "%s: limit slot %#lx outside a call, thread's %#lx", name,
          (unsigned long)inst.wasm_rt_stack_limit, (unsigned long)wasm_rt_thread_stack_limit());
    printf("%s: thread limit %#lx, sp %#lx\n", name, (unsigned long)wasm_rt_thread_stack_limit(),
           (unsigned long)wasm_rt_stack_pointer());
#endif
}

static void *small_thread(void *arg) {
    (void)arg;
    wasm_rt_init_thread();
    overflow_cases("pthread 512K");
    wasm_rt_free_thread();
    return NULL;
}

/* the instance's own thread: parks inside park_then_rec (no
 * wasm_rt_init_thread: the limit is computed lazily by the first export) */
static int32_t a_n;
static int a_code;
static u32 a_result;
static void *parker_thread(void *arg) {
    (void)arg;
    int code;
    w2c_sl_reset(&inst);
    GUARD(code, a_result = w2c_sl_park_then_rec(&inst, (u32)a_n));
    a_code = code;
    return NULL;
}

static void run_parker(int32_t n, int main_traps) {
    pthread_t th;
    pthread_attr_t at;
    pthread_attr_init(&at);
    pthread_attr_setstacksize(&at, 8u << 20);
    a_n = n;
    a_code = -1;
    pthread_create(&th, &at, parker_thread, NULL);
    pthread_attr_destroy(&at);
    wait_parked();
    /* main calls into the parked thread's instance */
    int code;
    if (main_traps) {
        GUARD(code, result = w2c_sl_rec(&inst, (u32)-1));
        CHECK(code == WASM_RT_TRAP_EXHAUSTION, "nested: main trap code %d", code);
    } else {
        GUARD(code, result = w2c_sl_rec(&inst, 50));
        CHECK(code == 0 && result == 50, "nested: main rec(50) code %d", code);
    }
    w2c_sl_reset(&inst);
    release_parked();
    pthread_join(th, NULL);
}

int main(void) {
    wasm_rt_init();
    wasm2c_sl_instantiate(&inst, &env);
#if WASM_RT_STACK_LIMIT_CHECK
    printf("mode: stack-limit check, margin %u KB\n", (unsigned)(WASM_RT_STACK_LIMIT_MARGIN / 1024));
#elif WASM_RT_STACK_DEPTH_COUNT
    printf("mode: stock depth counter (WASM_RT_MAX_CALL_STACK_DEPTH %d)\n", WASM_RT_MAX_CALL_STACK_DEPTH);
    /* the counter traps a legitimate 10000-deep recursion */
    int code = call_rec(0, 10000);
    printf("counter: rec(10000) -> %s at depth %u\n",
           code ? wasm_rt_strerror((wasm_rt_trap_t)code) : "returned", w2c_sl_max_depth(&inst));
    CHECK(code == WASM_RT_TRAP_EXHAUSTION, "counter: rec(10000) code %d", code);
    code = call_rec(0, 100);
    CHECK(code == 0 && result == 100, "counter: rec(100) code %d", code);
    wasm2c_sl_free(&inst);
    wasm_rt_free();
    printf(fails ? "test-stack-limit: %d FAILED\n" : "test-stack-limit: ok\n", fails);
    return fails != 0;
#endif

    overflow_cases("main thread");
    u32 main_depth = last_depth;

    pthread_t th;
    pthread_attr_t at;
    pthread_attr_init(&at);
    pthread_attr_setstacksize(&at, 512u << 10);
    pthread_create(&th, &at, small_thread, NULL);
    pthread_attr_destroy(&at);
    pthread_join(th, NULL);
    CHECK(last_depth > 0 && last_depth < main_depth, "small stack depth %u vs main %u", last_depth, main_depth);

    /* nested, no trap: the parked thread's limit comes back, so its own
     * unbounded recursion still traps */
    run_parker(-1, 0);
    printf("nested (main returns): parked thread rec(-1) -> %s at depth %u\n",
           a_code > 0 ? wasm_rt_strerror((wasm_rt_trap_t)a_code) : "returned", w2c_sl_max_depth(&inst));
    CHECK(a_code == WASM_RT_TRAP_EXHAUSTION, "nested: parked thread code %d", a_code);
    /* nested, main traps (skipping the restore): the parked thread then runs
     * on a stale limit, which must never trap a legitimate recursion */
    run_parker(20000, 1);
    printf("nested (main traps): parked thread rec(20000) -> %s %u\n",
           a_code ? wasm_rt_strerror((wasm_rt_trap_t)a_code) : "returned", a_result);
    CHECK(a_code == 0 && a_result == 20000, "nested stale: code %d result %u", a_code, a_result);
    /* ...and the next export call on that instance checks again */
    CHECK(call_rec(0, -1) == WASM_RT_TRAP_EXHAUSTION, "after stale: no trap");

    wasm2c_sl_free(&inst);
    wasm_rt_free();
    printf(fails ? "test-stack-limit: %d FAILED\n" : "test-stack-limit: ok\n", fails);
    return fails != 0;
}
