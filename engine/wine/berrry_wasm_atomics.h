/* berrry-wine: memory.atomic.wait / notify for wasm2c output.
 *
 * Stock wasm2c (wabt 1.0.37) aborts on these two instructions. Our patched
 * c-writer (tools/wine/patches/wabt-atomic-wait.patch) emits calls to the
 * functions below instead. The guest runs on a single native thread, so no
 * other agent can ever change the watched word: a wait whose expected value
 * already differs returns 1 ("not-equal"), any other wait returns 2
 * ("timed-out") so the WAT scheduler falls back to its cooperative path, and
 * notify wakes nobody. Force-included into the generated C with -include.
 */
#ifndef BERRRY_WASM_ATOMICS_H
#define BERRRY_WASM_ATOMICS_H

#include <stdint.h>
#include <string.h>
#include "wasm-rt.h"

static inline uint32_t berrry_wasm_atomic_wait32(wasm_rt_memory_t *mem,
                                                 uint64_t addr, uint32_t expected,
                                                 uint64_t timeout) {
  uint32_t cur;
  (void)timeout;
  if (addr + 4 > mem->size) wasm_rt_trap(WASM_RT_TRAP_OOB);
  memcpy(&cur, mem->data + addr, 4);
  return cur != expected ? 1u : 2u;
}

static inline uint32_t berrry_wasm_atomic_wait64(wasm_rt_memory_t *mem,
                                                 uint64_t addr, uint64_t expected,
                                                 uint64_t timeout) {
  uint64_t cur;
  (void)timeout;
  if (addr + 8 > mem->size) wasm_rt_trap(WASM_RT_TRAP_OOB);
  memcpy(&cur, mem->data + addr, 8);
  return cur != expected ? 1u : 2u;
}

static inline uint32_t berrry_wasm_atomic_notify(wasm_rt_memory_t *mem,
                                                 uint64_t addr, uint32_t count) {
  (void)count;
  if (addr + 4 > mem->size) wasm_rt_trap(WASM_RT_TRAP_OOB);
  return 0;
}

#endif
