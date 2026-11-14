/* berrry-wine: the futex table behind memory.atomic.wait / notify
 * (berrry_wasm_atomics.h).
 *
 * 128 buckets, picked by a hash of the watched address. A waiter locks its
 * bucket, re-reads the word (a notify that ran before the lock was taken has
 * already changed it), and only then queues itself and sleeps on its own
 * condition variable. notify takes the same lock, so a waiter that saw the
 * old value is always queued by the time the writer's notify looks.
 */
#include <errno.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stddef.h>
#include <stdint.h>
#include <time.h>

#include "berrry_wasm_atomics.h"

#define FUTEX_BUCKETS 128

typedef struct futex_waiter {
    volatile void *addr;
    pthread_cond_t cv;
    int woken;
    struct futex_waiter *next;
} futex_waiter;

typedef struct {
    pthread_mutex_t lock;
    futex_waiter *head;
} futex_bucket;

static futex_bucket g_buckets[FUTEX_BUCKETS];
static pthread_once_t g_once = PTHREAD_ONCE_INIT;

static void futex_init(void) {
    for (int i = 0; i < FUTEX_BUCKETS; i++) pthread_mutex_init(&g_buckets[i].lock, NULL);
}

static futex_bucket *bucket_of(volatile void *addr) {
    uintptr_t a = (uintptr_t)addr >> 2;
    a ^= a >> 7;
    a *= 0x9E3779B1u;
    return &g_buckets[(a >> 8) % FUTEX_BUCKETS];
}

static void cond_init(pthread_cond_t *cv) {
#if defined(__APPLE__)
    pthread_cond_init(cv, NULL);
#else
    pthread_condattr_t at;
    pthread_condattr_init(&at);
    pthread_condattr_setclock(&at, CLOCK_MONOTONIC);
    pthread_cond_init(cv, &at);
    pthread_condattr_destroy(&at);
#endif
}

/* 0 = signalled (or spurious), ETIMEDOUT = the deadline passed. */
static int cond_wait_until(pthread_cond_t *cv, pthread_mutex_t *m,
                           const struct timespec *deadline_mono) {
#if defined(__APPLE__)
    struct timespec now, rel;
    clock_gettime(CLOCK_MONOTONIC, &now);
    rel.tv_sec = deadline_mono->tv_sec - now.tv_sec;
    rel.tv_nsec = deadline_mono->tv_nsec - now.tv_nsec;
    if (rel.tv_nsec < 0) { rel.tv_nsec += 1000000000L; rel.tv_sec--; }
    if (rel.tv_sec < 0) return ETIMEDOUT;
    int r = pthread_cond_timedwait_relative_np(cv, m, &rel);
    return r == ETIMEDOUT ? ETIMEDOUT : 0;
#else
    int r = pthread_cond_timedwait(cv, m, deadline_mono);
    return r == ETIMEDOUT ? ETIMEDOUT : 0;
#endif
}

static uint32_t futex_wait(volatile void *addr, uint64_t expected, int is64, int64_t timeout_ns) {
    pthread_once(&g_once, futex_init);
    futex_bucket *b = bucket_of(addr);
    struct timespec deadline;
    if (timeout_ns >= 0) {
        clock_gettime(CLOCK_MONOTONIC, &deadline);
        deadline.tv_sec += timeout_ns / 1000000000LL;
        deadline.tv_nsec += timeout_ns % 1000000000LL;
        if (deadline.tv_nsec >= 1000000000L) { deadline.tv_nsec -= 1000000000L; deadline.tv_sec++; }
    }
    pthread_mutex_lock(&b->lock);
    uint64_t cur = is64 ? atomic_load((_Atomic volatile uint64_t *)addr)
                        : atomic_load((_Atomic volatile uint32_t *)addr);
    if (cur != expected) {
        pthread_mutex_unlock(&b->lock);
        return 1;
    }
    if (timeout_ns == 0) {
        pthread_mutex_unlock(&b->lock);
        return 2;
    }
    futex_waiter w = { addr, PTHREAD_COND_INITIALIZER, 0, NULL };
    cond_init(&w.cv);
    futex_waiter **tail = &b->head;
    while (*tail) tail = &(*tail)->next;
    *tail = &w;
    int timed_out = 0;
    while (!w.woken && !timed_out) {
        if (timeout_ns < 0) pthread_cond_wait(&w.cv, &b->lock);
        else timed_out = cond_wait_until(&w.cv, &b->lock, &deadline) == ETIMEDOUT;
    }
    if (!w.woken) {  /* still queued: take it out */
        for (futex_waiter **p = &b->head; *p; p = &(*p)->next)
            if (*p == &w) { *p = w.next; break; }
    }
    pthread_mutex_unlock(&b->lock);
    pthread_cond_destroy(&w.cv);
    return w.woken ? 0 : 2;
}

uint32_t berrry_futex_wait32(volatile void *addr, uint32_t expected, int64_t timeout_ns) {
    return futex_wait(addr, expected, 0, timeout_ns);
}

uint32_t berrry_futex_wait64(volatile void *addr, uint64_t expected, int64_t timeout_ns) {
    return futex_wait(addr, expected, 1, timeout_ns);
}

uint32_t berrry_futex_notify(volatile void *addr, uint32_t count) {
    pthread_once(&g_once, futex_init);
    futex_bucket *b = bucket_of(addr);
    uint32_t n = 0;
    pthread_mutex_lock(&b->lock);
    futex_waiter **p = &b->head;
    while (*p && n < count) {
        futex_waiter *w = *p;
        if (w->addr == addr) {
            *p = w->next;
            w->woken = 1;
            pthread_cond_signal(&w->cv);
            n++;
        } else {
            p = &w->next;
        }
    }
    pthread_mutex_unlock(&b->lock);
    return n;
}
