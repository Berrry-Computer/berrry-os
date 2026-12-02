/* lwIP compiler/platform glue for the bare-x86 kernel: i386, little
 * endian, musl headers (declarations only; libc.zig implements them). */
#ifndef BERRRY_LWIP_ARCH_CC_H
#define BERRRY_LWIP_ARCH_CC_H

#include <stdio.h>
#include <stdlib.h>

#define BYTE_ORDER LITTLE_ENDIAN
#define LWIP_NO_INTTYPES_H 0
#define LWIP_TIMEVAL_PRIVATE 0

/* printf goes to COM1 (libc.zig). */
#define LWIP_PLATFORM_DIAG(x) do { printf x; } while (0)
#define LWIP_PLATFORM_ASSERT(x) do { printf("lwip assert: %s at %s:%d\n", x, __FILE__, __LINE__); abort(); } while (0)

#endif
