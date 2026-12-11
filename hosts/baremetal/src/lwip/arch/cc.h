/* lwIP compiler/platform glue for the bare-metal kernel: i386, x86_64 or
 * aarch64, little endian, musl headers (declarations only; libc.zig
 * implements them). */
#ifndef BERRRY_LWIP_ARCH_CC_H
#define BERRRY_LWIP_ARCH_CC_H

#include <stdio.h>
#include <stdlib.h>

#define BYTE_ORDER LITTLE_ENDIAN
#define LWIP_NO_INTTYPES_H 0
#define LWIP_TIMEVAL_PRIVATE 0
#ifdef __LP64__
/* musl's ssize_t is long here; lwIP would typedef int without SSIZE_MAX. */
#include <sys/types.h>
#include <limits.h>
#ifndef SSIZE_MAX
#define SSIZE_MAX LONG_MAX
#endif
#define LWIP_NO_UNISTD_H 1
#endif

/* printf goes to COM1 (libc.zig). */
#define LWIP_PLATFORM_DIAG(x) do { printf x; } while (0)
#define LWIP_PLATFORM_ASSERT(x) do { printf("lwip assert: %s at %s:%d\n", x, __FILE__, __LINE__); abort(); } while (0)

#endif
