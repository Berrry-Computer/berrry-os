/* env.pcm on Android (AAudio); see pcm_android.c. */
#ifndef PCM_ANDROID_H
#define PCM_ANDROID_H

#include "quickjs.h"

void pcm_install(JSContext *ctx, JSValue env);
/* Settle write() promises whose bytes have been played; JS thread, every tick. */
int pcm_pump(JSContext *ctx);
/* Stop the stream and drop promises held against ctx before it is freed. */
void pcm_forget_js(JSContext *ctx);

#endif

/* The native sink (BerrryHost.pcm_*, engine/berrry_host.h) for the wine
 * guest's C mixer (engine/wine/wine_audio.c): its own AAudio stream and
 * ring, apart from env.pcm's. Called from the mixer thread only. */
#include <stdint.h>
int pcm_native_open(void);
int pcm_native_write(const int16_t *pcm, int n);
int pcm_native_status(uint64_t *heard, uint32_t *lead);
void pcm_native_close(void);
void pcm_native_thread_begin(void);
