#pragma once
/* App shader layers (env.layers.gl) on iOS: an OpenGL ES 3 context on its own
 * thread ("berrry.gl"), never main and never the JS thread, running the
 * executor Android's compositor runs (engine/layers/gles/layer_app_gl.c).
 *
 * Each GL surface renders into a ring of IOSurface-backed CVPixelBuffers
 * (CVOpenGLESTextureCache: the GL texture and the IOSurface are the same
 * memory). A finished frame is published by surface and texture serial; the
 * Core Animation presenter (LayerPresenter.m) sets that IOSurface as the
 * layer's contents on main. No pixel ever crosses the CPU.
 *
 * Work arrives two ways: the JS thread commits a batch or switches repeat
 * (BerrryHost.app_gl_kick -> berrry_gl_kick), and a repeating batch re-runs
 * at every tick of the GL thread's own CADisplayLink with engine time in its
 * time uniform. The link pauses itself when there is nothing to draw.
 * BERRRY_APP_GL=0 keeps the backend down (env.capabilities.appGl false). */
#import <CoreVideo/CoreVideo.h>
#include <stdint.h>

struct Runner;

/* Bring the context up on the GL thread and wait for it (call once, before
 * the first env is built, so env.capabilities.appGl is truthful). Any thread
 * but the GL thread. Returns 1 when ES3 is up. */
int berrry_gl_start(struct Runner *r);
/* The context came up (BerrryHost.app_gl_ready). */
int berrry_gl_ready(void);
/* New commands or a repeat switch (BerrryHost.app_gl_kick). Never blocks. */
void berrry_gl_kick(void);
/* BerrryHost.gl_worker_post: run fn(arg) on the GL thread with an ES3
 * context of its own current (the wine guest's GPU stream executor,
 * engine/wine/gps/). Queues and returns. Without the GL thread it runs on a
 * serial queue with no context: the executor then finds no GL and the guest
 * keeps its software paths. */
void berrry_gl_worker_post(void (*fn)(void *arg), void *arg);
/* Main, from the presenter: the newest finished frame of `surface` while it
 * still belongs to the texture `serial`. Returns a retained pixel buffer (the
 * caller releases it) and its frame number, or NULL if none is published. */
CVPixelBufferRef berrry_gl_copy_frame(int surface, uint32_t serial, uint32_t *frame);
/* BerrryHost.app_gl_read: that frame, nearest-sampled to w x h and turned
 * upright, as engine pixels. Any thread. */
int berrry_gl_read(int surface, uint32_t serial, uint32_t *dst, int w, int h);
/* Called on main after the GL thread published new frames (coalesced). */
void berrry_gl_set_frame_handler(void (^handler)(void));
