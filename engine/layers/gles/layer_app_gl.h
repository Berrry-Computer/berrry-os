/* App shader layers (env.layers.gl): the executor that replays the command
 * stream engine/layers_env.c records into GL surfaces. Shared by every host
 * with a GLES 3 context: Android's compositor worker (hosts/android/jni/layer_gpu.c)
 * and the iOS GL thread (hosts/ios/LayerGL.m). Each host owns its context and
 * how a surface reaches the screen; this file owns what the stream means.
 *
 * Call with the host's GL context current on the calling thread and the
 * engine's lock held (Android: layer_engine_app_lock; iOS: the env.layers
 * lock), so the resource tables cannot change underneath. */
#ifndef LAYER_APP_GL_H
#define LAYER_APP_GL_H

#include "../layer_internal.h"

typedef struct {
    /* The GL texture to draw surface `surface_id` (w x h) into this batch.
     * NULL: the executor allocates one plain RGBA texture per surface and
     * keeps it in the surface's LayerTexture (gpu_texture), which a GL
     * compositor samples (Android). A host that hands surfaces to another
     * compositor returns its own storage (iOS: an IOSurface-backed texture,
     * rotated per batch). Called once per surface switch in a batch; 0 skips
     * the surface's commands. */
    unsigned int (*surface_target)(void* user, LayerEngine* e, int surface_id,
                                   int w, int h);
    void* user;
    /* The GL texture holding surface `surface_id`'s latest pixels, for a
     * TEXTURE command that samples it (render to texture): the one drawn
     * earlier in this batch, else the one on screen; 0 = nothing yet. NULL:
     * the executor's own texture (gpu_texture, Android). */
    unsigned int (*surface_sample)(void* user, LayerEngine* e, int surface_id);
} LayerAppGLHooks;

/* Compile one shader; 0 and a logged error on failure. */
unsigned int layer_gl_compile_shader(unsigned int type, const char* source);

/* Run the commands committed since the last drain. A batch run while repeat
 * is on is retained for layer_app_gl_replay. 1 = some surface changed. */
int layer_app_gl_drain(LayerEngine* e, const LayerAppGLHooks* hooks);

/* Re-run the retained batch with engine time (seconds since repeat began) in
 * the time slot. 0 = nothing retained or repeat is off. */
int layer_app_gl_replay(LayerEngine* e, int64_t now_ms, const LayerAppGLHooks* hooks);

/* Delete the executor's own GL names (depth renderbuffers, sampled painted
 * textures) with the host's context current: a host that keeps the engine
 * but drops or rebuilds its context (Android detach) calls this first. */
void layer_app_gl_release(LayerEngine* e);

/* There is something to execute: new commands, or a batch to repeat. */
int layer_app_gl_pending(const LayerEngine* e);

#endif
