/* JS engine benchmark: Apple JavaScriptCore (C API) vs QuickJS.
 * Shared by the iOS XCTest (JSBench/Tests) and the macOS CLI (tools/ios/js-bench-mac.sh).
 * The fixture dir holds workloads.js plus the staged Berrry widget sources
 * (tools/ios/stage-js-bench.sh). */
#ifndef JSBENCH_H
#define JSBENCH_H
#include <stddef.h>

/* engine: "jsc" or "qjs". Appends one line per workload to out:
 *   JSBENCH|<label>|<engine>|<workload>|n=..|median=..|p95=..|min=..|mem_kb=..|extra
 * Returns 0 on success, nonzero if a workload failed (details in out). */
int jsbench_run(const char *fixture_dir, const char *engine, const char *label,
                int reps_scale, char *out, size_t outsz);

/* Bytes of VM tagged as JSC JIT executable memory (VM_MEMORY_JAVASCRIPT_JIT_EXECUTABLE_ALLOCATOR)
 * mapped in this process, and how much of it is executable. */
void jsbench_jit_regions(unsigned long long *tagged, unsigned long long *exec_bytes);

#endif
