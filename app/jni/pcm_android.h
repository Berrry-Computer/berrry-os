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
