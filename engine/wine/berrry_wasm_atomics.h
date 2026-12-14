/* berrry-wine: memory.atomic.wait / notify for wasm2c output.
 *
 * Stock wasm2c (wabt 1.0.37) aborts on these two instructions. Our patched
 * c-writer (tools/wine/patches/wabt-atomic-wait.patch) emits calls to the
 * functions below instead. The guest's memory is shared and each guest
 * thread runs on its own pthread, so these are real waits: a futex table
 * (berrry_wasm_atomics.c) keyed by the watched address. Return values are
 * the spec's: 0 "ok" (woken by notify), 1 "not-equal", 2 "timed-out".
 * Force-included into the generated C with -include.
 */
#ifndef BERRRY_WASM_ATOMICS_H
#define BERRRY_WASM_ATOMICS_H

#include <stdint.h>
#include "wasm-rt.h"

/* The futex table. `addr` is the host address of the watched word;
 * timeout_ns < 0 waits forever. Usable from host code too (the C glue parks
 * guest threads on words in guest memory the same way). */
uint32_t berrry_futex_wait32(volatile void *addr, uint32_t expected, int64_t timeout_ns);
uint32_t berrry_futex_wait64(volatile void *addr, uint64_t expected, int64_t timeout_ns);
uint32_t berrry_futex_notify(volatile void *addr, uint32_t count);

#if WASM_RT_MEMCHECK_MASK
/* Masked like every other access (wabt-memcheck-mask.patch): the address is
 * folded into the reservation instead of range-checked. Alignment is still
 * the spec's trap; the mask keeps the low bits, so it is unaffected. */
#define BERRRY_ATOMIC_CHECK(mem, addr, n)                                 \
  do {                                                                    \
    (addr) &= WASM_RT_MEM_MASK(mem);                                      \
    if ((addr) & ((n) - 1)) wasm_rt_trap(WASM_RT_TRAP_UNALIGNED);         \
  } while (0)
#else
#define BERRRY_ATOMIC_CHECK(mem, addr, n)                                 \
  do {                                                                    \
    if ((addr) + (n) > (mem)->size) wasm_rt_trap(WASM_RT_TRAP_OOB);       \
    if ((addr) & ((n) - 1)) wasm_rt_trap(WASM_RT_TRAP_UNALIGNED);         \
  } while (0)
#endif

static inline uint32_t berrry_wasm_atomic_wait32(wasm_rt_shared_memory_t *mem,
                                                 uint64_t addr, uint32_t expected,
                                                 uint64_t timeout) {
  BERRRY_ATOMIC_CHECK(mem, addr, 4);
  return berrry_futex_wait32(mem->data + addr, expected, (int64_t)timeout);
}

static inline uint32_t berrry_wasm_atomic_wait64(wasm_rt_shared_memory_t *mem,
                                                 uint64_t addr, uint64_t expected,
                                                 uint64_t timeout) {
  BERRRY_ATOMIC_CHECK(mem, addr, 8);
  return berrry_futex_wait64(mem->data + addr, expected, (int64_t)timeout);
}

static inline uint32_t berrry_wasm_atomic_notify(wasm_rt_shared_memory_t *mem,
                                                 uint64_t addr, uint32_t count) {
  BERRRY_ATOMIC_CHECK(mem, addr, 4);
  return berrry_futex_notify(mem->data + addr, count);
}

#endif
