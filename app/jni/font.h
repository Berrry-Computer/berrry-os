#ifndef FONT_H
#define FONT_H

#include "renderer.h"

typedef struct FontRenderer FontRenderer;
struct FontRenderer {
    void* info;            /* stbtt_fontinfo*, allocated in font_init */
    unsigned char* font_data;
    float current_size;
    float current_scale;
    FontRenderer* fallback; /* optional fallback for missing glyphs */
};

/* TextMetrics and the FontRenderer typedef come from layer_surface.h (via
 * renderer.h): the layer engine renders card labels through this API. */

int font_init(FontRenderer* fr, const char* font_path);
void font_set_size(FontRenderer* fr, float size);
void font_render_text(FontRenderer* fr, FrameBuffer* fb, const char* text, int x, int y, uint32_t color, float alpha);
void font_render_text_rotated(FontRenderer* fr, FrameBuffer* fb, const char* text, int x, int y, float angle, uint32_t color, float alpha);
TextMetrics font_measure_text(FontRenderer* fr, const char* text);
void font_render_codepoint(FontRenderer* fr, FrameBuffer* fb, uint32_t cp, int x, int y, uint32_t color, float alpha);
void font_destroy(FontRenderer* fr);

#endif
