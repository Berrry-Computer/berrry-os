/* engine/layers/layer_surface.h -- what the layer engine needs from its host.
 *
 * The layer engine (layer_model.c, layer_cpu.c, layer_gpu_none.c here, plus
 * Android's app/jni/layer_gpu.c) is shared C: Android's JavaScriptCore build
 * and the QuickJS engine (Kindle, iOS) both compile it. It draws card textures
 * and composites into a plain RGBA32 FrameBuffer, and rasterizes labels with a
 * FontRenderer it never looks inside. Each side supplies the functions below:
 *
 *   Android   app/jni/renderer.c + font.c (its own renderer), layer_gpu.c
 *   engine    engine/layer_surface.c over the engine's raster and TTF fonts
 *   test      engine/layers/tests/layer_model_test.c (stubs)
 *
 * Pixels are 0xAABBGGRR words (bytes R,G,B,A in memory), the Android
 * framebuffer layout and the engine raster's. */
#ifndef LAYER_SURFACE_H
#define LAYER_SURFACE_H

#include <stdint.h>

typedef struct {
    uint32_t* pixels;        /* heap, w*h ABGR */
    int w, h;
    int dirty;
    int clip_active;
    int clip_x, clip_y, clip_w, clip_h;
} FrameBuffer;

typedef struct FontRenderer FontRenderer;

typedef struct {
    int w;
    int h;
} TextMetrics;

/* Shapes for card textures (chevrons, rounded cards). */
void fb_fill_round_rect(FrameBuffer* fb, int x, int y, int w, int h, int r, uint32_t color);
void fb_fill_polygon(FrameBuffer* fb, const int* pts, int npts, uint32_t color);
void fb_fill_circle(FrameBuffer* fb, int cx, int cy, int r, uint32_t color);

/* Card labels. font_get_size() lets the engine restore the caller's size. */
void font_set_size(FontRenderer* fr, float size);
float font_get_size(FontRenderer* fr);
TextMetrics font_measure_text(FontRenderer* fr, const char* text);
void font_render_text(FontRenderer* fr, FrameBuffer* fb, const char* text,
                      int x, int y, uint32_t color, float alpha);

/* Diagnostics. level is 'I' or 'E'. Android sends it to logcat, the engine
 * and the host test to stderr. */
void layer_log(char level, const char* fmt, ...);

#endif
