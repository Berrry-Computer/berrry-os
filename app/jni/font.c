#define STB_TRUETYPE_IMPLEMENTATION
#include "stb_truetype.h"
#include "font.h"
#include "renderer.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <android/log.h>

#define TAG "VibeFont"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

#define INFO(fr) ((stbtt_fontinfo*)(fr)->info)

static unsigned char* load_file(const char* path, long* out_size) {
    FILE* f = fopen(path, "rb");
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    long size = ftell(f);
    fseek(f, 0, SEEK_SET);
    unsigned char* data = (unsigned char*)malloc(size);
    if (!data) { fclose(f); return NULL; }
    fread(data, 1, size, f);
    fclose(f);
    if (out_size) *out_size = size;
    return data;
}

int font_init(FontRenderer* fr, const char* font_path) {
    memset(fr, 0, sizeof(FontRenderer));

    fr->info = calloc(1, sizeof(stbtt_fontinfo));
    if (!fr->info) return -1;

    const char* paths[] = {
        "/sdcard/vibe/fonts/default.ttf",
        "/system/fonts/DroidSansMono.ttf",
        "/system/fonts/DroidSans.ttf",
        "/system/fonts/Roboto-Regular.ttf",
        NULL
    };

    long size = 0;

    /* Try explicit path first */
    if (font_path) {
        fr->font_data = load_file(font_path, &size);
        if (fr->font_data) {
            LOGI("Loaded font: %s", font_path);
        }
    }

    for (int i = 0; !fr->font_data && paths[i]; i++) {
        fr->font_data = load_file(paths[i], &size);
        if (fr->font_data) {
            LOGI("Loaded font: %s", paths[i]);
            break;
        }
    }

    if (!fr->font_data) {
        LOGE("Failed to load any font");
        free(fr->info);
        fr->info = NULL;
        return -1;
    }

    if (!stbtt_InitFont(INFO(fr), fr->font_data, stbtt_GetFontOffsetForIndex(fr->font_data, 0))) {
        LOGE("Failed to init font");
        free(fr->font_data);
        free(fr->info);
        fr->font_data = NULL;
        fr->info = NULL;
        return -1;
    }

    font_set_size(fr, 16.0f);
    return 0;
}

void font_set_size(FontRenderer* fr, float size) {
    if (!fr->info) return;
    fr->current_size = size;
    fr->current_scale = stbtt_ScaleForPixelHeight(INFO(fr), size);
}

void font_render_text(FontRenderer* fr, FrameBuffer* fb, const char* text, int x, int y, uint32_t color, float alpha) {
    if (!fr->info || !fr->font_data || !text) return;

    int ascent, descent, lineGap;
    stbtt_GetFontVMetrics(INFO(fr), &ascent, &descent, &lineGap);
    float scale = fr->current_scale;
    int baseline = y + (int)(ascent * scale);

    int cx = x;
    for (const char* p = text; *p; p++) {
        unsigned char ch = (unsigned char)*p;
        if (ch < 32 || ch > 126) continue;

        int w, h, xoff, yoff;
        unsigned char* bitmap = stbtt_GetCodepointBitmap(INFO(fr), scale, scale, ch, &w, &h, &xoff, &yoff);
        if (bitmap) {
            fb_draw_glyph(fb, bitmap, w, h, cx + xoff, baseline + yoff, color, alpha);
            stbtt_FreeBitmap(bitmap, NULL);
        }

        int advance, lsb;
        stbtt_GetCodepointHMetrics(INFO(fr), ch, &advance, &lsb);
        cx += (int)(advance * scale);

        if (*(p + 1)) {
            int kern = stbtt_GetCodepointKernAdvance(INFO(fr), ch, *(p + 1));
            cx += (int)(kern * scale);
        }
    }
}

TextMetrics font_measure_text(FontRenderer* fr, const char* text) {
    TextMetrics m = {0, 0};
    if (!fr->info || !fr->font_data || !text) return m;

    int ascent, descent, lineGap;
    stbtt_GetFontVMetrics(INFO(fr), &ascent, &descent, &lineGap);
    float scale = fr->current_scale;

    m.h = (int)((ascent - descent) * scale);

    int cx = 0;
    for (const char* p = text; *p; p++) {
        unsigned char ch = (unsigned char)*p;
        if (ch < 32 || ch > 126) continue;

        int advance, lsb;
        stbtt_GetCodepointHMetrics(INFO(fr), ch, &advance, &lsb);
        cx += (int)(advance * scale);

        if (*(p + 1)) {
            int kern = stbtt_GetCodepointKernAdvance(INFO(fr), ch, *(p + 1));
            cx += (int)(kern * scale);
        }
    }
    m.w = cx;
    return m;
}

void font_destroy(FontRenderer* fr) {
    if (fr->font_data) {
        free(fr->font_data);
        fr->font_data = NULL;
    }
    if (fr->info) {
        free(fr->info);
        fr->info = NULL;
    }
}
