#ifndef LAYER_ENGINE_H
#define LAYER_ENGINE_H

#include <stdint.h>
#include <stddef.h>
#include <android/native_window.h>
#include "renderer.h"
#include "font.h"

typedef struct LayerEngine LayerEngine;

enum {
    LAYER_CX       = 1u << 0,
    LAYER_CY       = 1u << 1,
    LAYER_SCALE    = 1u << 2,
    LAYER_ROTATION = 1u << 3,
    LAYER_OPACITY  = 1u << 4,
};

enum {
    LAYER_EASE_LINEAR = 0,
    LAYER_EASE_IN_OUT = 1,
    LAYER_EASE_SPRING = 2,
};

typedef struct {
    float cx, cy, scale, rotation, opacity;
    unsigned mask;
    int duration_ms;
    int ease;
} LayerTarget;

typedef struct {
    int w, h, radius, font_size, z;
    int metric;
    int icon;
    int filter;
    uint32_t fill, border, label_color;
    const char* label;
    const char* hit;
    const char* route_owner;
} LayerCardSpec;

enum {
    LAYER_METRIC_NONE = 0,
    LAYER_METRIC_FPS = 1,
    LAYER_METRIC_PERF = 2,
};

enum {
    LAYER_ICON_NONE = 0,
    LAYER_ICON_CHEVRON_LEFT = 1,
    LAYER_ICON_CHEVRON_RIGHT = 2,
};

enum {
    LAYER_FILTER_NONE = 0,
    LAYER_FILTER_BLUR = 1,
};

LayerEngine* layer_engine_create(FrameBuffer* fb, FontRenderer* font);
void layer_engine_destroy(LayerEngine* engine);
void layer_engine_begin_render(LayerEngine* engine);
void layer_engine_end_render(LayerEngine* engine);
int layer_engine_card(LayerEngine* engine, const char* owner, const char* key,
                      const LayerCardSpec* card, const LayerTarget* initial);
int layer_engine_to(LayerEngine* engine, const char* owner, const char* key,
                    const LayerTarget* target, int64_t now_ms);
void layer_engine_clear_owner(LayerEngine* engine, const char* owner);
int layer_engine_discard_prefix(LayerEngine* engine, const char* owner,
                                const char* prefix);
int layer_engine_needs_frame(const LayerEngine* engine);
void layer_engine_restore_base(LayerEngine* engine);
void layer_engine_capture_and_composite(LayerEngine* engine, int64_t now_ms);
int layer_engine_animate_and_composite(LayerEngine* engine, int64_t now_ms);
int layer_engine_hit_test(LayerEngine* engine, int x, int y,
                          char* hit, size_t hit_size,
                          char* owner, size_t owner_size);
int layer_engine_present(LayerEngine* engine, const char* owner, const char* key,
                         LayerTarget* out);
/* Interactive paging inside a clipped viewport. swipe() tracks a horizontal
 * drag without a JS repaint; reveal() preserves the outgoing pixels before JS
 * renders the neighbor; end() settles or cancels the already-visible pair.
 * GLES and software backends share the same gesture behavior. */
int layer_engine_swipe(LayerEngine* engine, float dx, int y, int h,
                       int64_t sample_ms, float prev_dx, int64_t prev_ms);
int layer_engine_swipe_reveal(LayerEngine* engine, int direction);
int layer_engine_swipe_end(LayerEngine* engine, int direction, int64_t now_ms);
int layer_engine_swipe_header(LayerEngine* engine, const char* owner,
                              const char* from_key, const char* to_key,
                              int direction, float lift);
int layer_engine_swipe_move(LayerEngine* engine, const char* owner,
                            const char* key, float from_cx, float from_cy,
                            float to_cx, float to_cy,
                            float from_opacity, float to_opacity,
                            float from_scale, float to_scale);
int layer_engine_take_repaint(LayerEngine* engine);
int layer_engine_count(const LayerEngine* engine);
float layer_engine_fps(const LayerEngine* engine);
float layer_engine_p95_ms(const LayerEngine* engine);
float layer_engine_worst_ms(const LayerEngine* engine);
int layer_engine_capacity(void);
/* Android fast-refresh backend. The CPU framebuffer remains the immediate
 * base; GL uploads it after a JS render and transforms cached layer textures
 * until the next one. All functions fall back cleanly when EGL is unavailable. */
int layer_engine_gpu_attach(LayerEngine* engine, ANativeWindow* window);
void layer_engine_gpu_detach(LayerEngine* engine);
int layer_engine_gpu_ready(const LayerEngine* engine);
int layer_engine_gpu_capture_and_present(LayerEngine* engine, int64_t now_ms);
int layer_engine_gpu_animate_and_present(LayerEngine* engine, int64_t now_ms);
int layer_engine_gpu_present_base(LayerEngine* engine);

#endif
