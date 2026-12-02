/* The wasm2c-compiled guest (build/wine/wa.c) for the bare-metal kernel,
 * with the futex table its atomic wait/notify calls land in declared first
 * (what build-wine.sh does with -include). wine_build.zig. */
#include "berrry_wasm_atomics.h"
#include "wa.c"
