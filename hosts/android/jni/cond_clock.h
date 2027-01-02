/* cond_clock.h -- condition variables timed against CLOCK_MONOTONIC.
 *
 * A pthread_cond_timedwait deadline on CLOCK_REALTIME (the default clock)
 * moves when the wall clock is stepped: an NTP or user change backwards
 * stalls the waiter until wall time catches up. Bionic's static
 * PTHREAD_COND_INITIALIZER_MONOTONIC_NP makes the condvar time its waits
 * on CLOCK_MONOTONIC; BERRRY_COND_CLOCK is the clock its deadlines must be
 * taken from. The Mac harness (no such initializer) keeps CLOCK_REALTIME. */
#ifndef BERRRY_COND_CLOCK_H
#define BERRRY_COND_CLOCK_H

#include <pthread.h>
#include <time.h>

#if defined(__ANDROID__) && defined(PTHREAD_COND_INITIALIZER_MONOTONIC_NP)
#define BERRRY_COND_INITIALIZER PTHREAD_COND_INITIALIZER_MONOTONIC_NP
#define BERRRY_COND_CLOCK CLOCK_MONOTONIC
#else
#define BERRRY_COND_INITIALIZER PTHREAD_COND_INITIALIZER
#define BERRRY_COND_CLOCK CLOCK_REALTIME
#endif

/* The absolute deadline `ms` from now, for a BERRRY_COND_INITIALIZER condvar. */
static inline void berrry_cond_deadline(struct timespec *ts, long long ms) {
    clock_gettime(BERRRY_COND_CLOCK, ts);
    long long ns = ts->tv_nsec + (ms % 1000) * 1000000LL;
    ts->tv_sec += (time_t)(ms / 1000 + ns / 1000000000LL);
    ts->tv_nsec = (long)(ns % 1000000000LL);
}

#endif
