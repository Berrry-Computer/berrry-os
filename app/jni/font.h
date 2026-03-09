#ifndef FONT_H
#define FONT_H

#include "renderer.h"

typedef struct {
    void* info;            /* stbtt_fontinfo*, allocated in font_init */
    unsigned char* font_data;
    float current_size;
    float current_scale;
} FontRenderer;

typedef struct {
    int w;
    int h;
} TextMetrics;

int font_init(FontRenderer* fr, const char* font_path);
void font_set_size(FontRenderer* fr, float size);
void font_render_text(FontRenderer* fr, FrameBuffer* fb, const char* text, int x, int y, uint32_t color, float alpha);
TextMetrics font_measure_text(FontRenderer* fr, const char* text);
void font_destroy(FontRenderer* fr);

#endif
