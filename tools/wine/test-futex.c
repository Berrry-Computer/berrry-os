/* Unit test for the futex table behind memory.atomic.wait / notify
 * (engine/wine/berrry_wasm_atomics.c). Run by tools/wine/test-futex.sh. */
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>
#include <unistd.h>

#include "berrry_wasm_atomics.h"

static int fails;
#define CHECK(cond, ...) do { if (!(cond)) { fails++; printf("FAIL %s:%d ", __FILE__, __LINE__); printf(__VA_ARGS__); printf("\n"); } } while (0)

static double now_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

static _Atomic uint32_t words[64];
static _Atomic uint64_t word64;
static _Atomic int woke_count, started;

typedef struct { volatile void *addr; uint32_t expect; int64_t timeout; uint32_t ret; } waiter_arg;

static void *waiter(void *p) {
    waiter_arg *a = p;
    atomic_fetch_add(&started, 1);
    a->ret = berrry_futex_wait32(a->addr, a->expect, a->timeout);
    if (a->ret == 0) atomic_fetch_add(&woke_count, 1);
    return NULL;
}

static void wait_started(int n) {
    while (atomic_load(&started) < n) usleep(100);
    usleep(20000);  /* let them reach the condvar */
}

int main(void) {
    /* not-equal: returns 1 at once, whatever the timeout */
    atomic_store(&words[0], 7);
    CHECK(berrry_futex_wait32(&words[0], 8, -1) == 1, "not-equal 32");
    atomic_store(&word64, 0x100000000ull);
    CHECK(berrry_futex_wait64(&word64, 0, -1) == 1, "not-equal 64 (high half differs)");

    /* timeouts: 0 returns at once, 30 ms waits about 30 ms */
    CHECK(berrry_futex_wait32(&words[0], 7, 0) == 2, "timeout 0");
    double t0 = now_ms();
    CHECK(berrry_futex_wait32(&words[0], 7, 30000000) == 2, "timeout 30ms");
    double dt = now_ms() - t0;
    CHECK(dt >= 29 && dt < 500, "timeout took %.1f ms", dt);
    CHECK(berrry_futex_wait64(&word64, 0x100000000ull, 5000000) == 2, "timeout 64");

    /* notify with nobody waiting */
    CHECK(berrry_futex_notify(&words[0], 1) == 0, "notify nobody");

    /* one waiter, woken */
    {
        pthread_t th;
        waiter_arg a = { &words[1], 0, -1, 99 };
        atomic_store(&started, 0);
        pthread_create(&th, NULL, waiter, &a);
        wait_started(1);
        atomic_store(&words[1], 1);
        CHECK(berrry_futex_notify(&words[1], 1) == 1, "notify one");
        pthread_join(th, NULL);
        CHECK(a.ret == 0, "woken returns 0 (got %u)", a.ret);
    }

    /* many waiters: notify 5 wakes exactly 5, notify all wakes the rest;
     * waiters on other addresses (same buckets or not) are untouched */
    {
        enum { N = 48, OTHER = 8 };
        pthread_t th[N + OTHER];
        waiter_arg a[N + OTHER];
        atomic_store(&started, 0);
        atomic_store(&woke_count, 0);
        for (int i = 0; i < N; i++) {
            a[i] = (waiter_arg){ &words[2], 0, -1, 99 };
            pthread_create(&th[i], NULL, waiter, &a[i]);
        }
        for (int i = 0; i < OTHER; i++) {
            a[N + i] = (waiter_arg){ &words[3 + i], 0, 400000000, 99 };
            pthread_create(&th[N + i], NULL, waiter, &a[N + i]);
        }
        wait_started(N + OTHER);
        CHECK(berrry_futex_notify(&words[2], 5) == 5, "notify 5 of %d", N);
        usleep(50000);
        CHECK(atomic_load(&woke_count) == 5, "5 woke (got %d)", atomic_load(&woke_count));
        CHECK(berrry_futex_notify(&words[2], 0xffffffffu) == N - 5, "notify the rest");
        for (int i = 0; i < N; i++) pthread_join(th[i], NULL);
        CHECK(atomic_load(&woke_count) == N, "all woke (got %d)", atomic_load(&woke_count));
        for (int i = 0; i < OTHER; i++) {
            pthread_join(th[N + i], NULL);
            CHECK(a[N + i].ret == 2, "other address timed out (got %u)", a[N + i].ret);
        }
    }

    /* stress: ping-pong between two threads, no lost wakeups */
    {
        enum { ROUNDS = 20000 };
        pthread_t th;
        atomic_store(&words[20], 0);
        void *pong(void *p);
        pthread_create(&th, NULL, pong, NULL);
        t0 = now_ms();
        for (uint32_t i = 0; i < ROUNDS; i++) {
            atomic_store(&words[20], 2 * i + 1);
            berrry_futex_notify(&words[20], 1);
            while (atomic_load(&words[20]) == 2 * i + 1)
                berrry_futex_wait32(&words[20], 2 * i + 1, -1);
        }
        pthread_join(th, NULL);
        printf("ping-pong: %d round trips in %.0f ms\n", ROUNDS, now_ms() - t0);
    }

    printf(fails ? "futex test: %d FAILED\n" : "futex test: all passed\n", fails);
    return fails ? 1 : 0;
}

void *pong(void *p) {
    (void)p;
    for (uint32_t i = 0; i < 20000; i++) {
        uint32_t v;
        while ((v = atomic_load(&words[20])) != 2 * i + 1)
            berrry_futex_wait32(&words[20], v, -1);
        atomic_store(&words[20], 2 * i + 2);
        berrry_futex_notify(&words[20], 1);
    }
    return NULL;
}
