#define STB_TRUETYPE_IMPLEMENTATION
#include "stb_truetype.h"
#include "font.h"
#include "paths.h"
#include "renderer.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include <android/log.h>

#define TAG "VibeFont"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

#define INFO(fr) ((stbtt_fontinfo*)(fr)->info)

/* Decode one UTF-8 codepoint, advance pointer. Returns 0xFFFD on error. */
static int utf8_decode(const char** pp) {
    const unsigned char* p = (const unsigned char*)*pp;
    int cp, len;
    if (p[0] < 0x80)       { cp = p[0]; len = 1; }
    else if (p[0] < 0xC0)  { cp = 0xFFFD; len = 1; }
    else if (p[0] < 0xE0)  { cp = p[0] & 0x1F; len = 2; }
    else if (p[0] < 0xF0)  { cp = p[0] & 0x0F; len = 3; }
    else if (p[0] < 0xF8)  { cp = p[0] & 0x07; len = 4; }
    else                    { cp = 0xFFFD; len = 1; }
    for (int i = 1; i < len; i++) {
        if ((p[i] & 0xC0) != 0x80) { cp = 0xFFFD; len = i; break; }
        cp = (cp << 6) | (p[i] & 0x3F);
    }
    *pp += len;
    return cp;
}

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

static void draw_glyph_rotated(FrameBuffer* fb, unsigned char* bitmap, int bw, int bh,
        float x, float y, float c, float s, uint32_t color, float alpha_scale) {
    uint8_t cr = color & 0xFF;
    uint8_t cg = (color >> 8) & 0xFF;
    uint8_t cb = (color >> 16) & 0xFF;

    for (int row = 0; row < bh; row++) {
        for (int col = 0; col < bw; col++) {
            unsigned char alpha_byte = bitmap[row * bw + col];
            if (alpha_byte == 0) continue;

            int px = (int)roundf(x + col * c - row * s);
            int py = (int)roundf(y + col * s + row * c);
            if (px < 0 || px >= fb->w || py < 0 || py >= fb->h) continue;
            if (fb->clip_active) {
                if (px < fb->clip_x || px >= fb->clip_x + fb->clip_w ||
                    py < fb->clip_y || py >= fb->clip_y + fb->clip_h) continue;
            }

            float a = (alpha_byte / 255.0f) * alpha_scale;
            uint32_t dst = fb->pixels[py * fb->w + px];
            uint8_t dr = dst & 0xFF;
            uint8_t dg = (dst >> 8) & 0xFF;
            uint8_t db = (dst >> 16) & 0xFF;

            uint8_t or_ = (uint8_t)(cr * a + dr * (1.0f - a));
            uint8_t og = (uint8_t)(cg * a + dg * (1.0f - a));
            uint8_t ob = (uint8_t)(cb * a + db * (1.0f - a));
            fb->pixels[py * fb->w + px] = 0xFF000000 | (ob << 16) | (og << 8) | or_;
        }
    }
    fb->dirty = 1;
}

int font_init(FontRenderer* fr, const char* font_path) {
    memset(fr, 0, sizeof(FontRenderer));

    fr->info = calloc(1, sizeof(stbtt_fontinfo));
    if (!fr->info) return -1;

    const char* paths[] = {
        FONTS_DIR "default.ttf",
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

    /* Build the shared symbol-fallback chain on first use, then attach to every font.
     * Chain (each entry's fallback points to the next):
     *   NotoSansSymbols-Regular-Subsetted.ttf   — basic symbols (arrows, stars, math, …)
     *   NotoSansSymbols-Regular-Subsetted2.ttf  — misc symbols (card suits, weather, dingbats, …)
     *   NotoEmoji.ttf                           — monochrome (glyf outline) emoji, incl. U+1F300+
     * The emoji font is monochrome on purpose: it renders as a single-color alpha mask (stb_truetype
     * can't read the CBDT color bitmaps in /system/fonts/NotoColorEmoji.ttf), which is what e-ink wants.
     * The chain is owned by the first primary font that loads it; subsequent fonts share the
     * same pointer (do not free in font_destroy). */
    static FontRenderer* shared_fallback_head = NULL;
    if (!shared_fallback_head) {
        const char* paths[] = {
            "/system/fonts/NotoSansSymbols-Regular-Subsetted.ttf",
            "/system/fonts/NotoSansSymbols-Regular-Subsetted2.ttf",
            FONTS_DIR "NotoEmoji.ttf",
            NULL,
        };
        FontRenderer** tail = &shared_fallback_head;
        for (int i = 0; paths[i]; i++) {
            FontRenderer* fb = (FontRenderer*)calloc(1, sizeof(FontRenderer));
            if (!fb) continue;
            fb->info = calloc(1, sizeof(stbtt_fontinfo));
            if (!fb->info) { free(fb); continue; }
            fb->font_data = load_file(paths[i], NULL);
            if (!fb->font_data || !stbtt_InitFont(INFO(fb), fb->font_data, stbtt_GetFontOffsetForIndex(fb->font_data, 0))) {
                free(fb->font_data);
                free(fb->info);
                free(fb);
                continue;
            }
            font_set_size(fb, 16.0f);
            *tail = fb;
            tail = &fb->fallback;
            LOGI("Fallback chain += %s", paths[i]);
        }
    }
    if (!fr->fallback) fr->fallback = shared_fallback_head;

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

    float cx = (float)x;
    const char* p = text;
    int prev_cp = 0;
    while (*p) {
        int cp = utf8_decode(&p);
        if (cp < 32) continue;

        /* Walk the fallback chain until a font claims the glyph; fall back to primary
         * (which will render .notdef) if none do. */
        FontRenderer* use = fr;
        if (stbtt_FindGlyphIndex(INFO(fr), cp) == 0) {
            for (FontRenderer* fb_fr = fr->fallback; fb_fr && fb_fr->info; fb_fr = fb_fr->fallback) {
                if (stbtt_FindGlyphIndex(INFO(fb_fr), cp) != 0) { use = fb_fr; break; }
            }
        }
        float use_scale = (use == fr) ? scale : stbtt_ScaleForPixelHeight(INFO(use), fr->current_size);

        if (prev_cp) {
            int kern = stbtt_GetCodepointKernAdvance(INFO(use), prev_cp, cp);
            cx += kern * use_scale;
        }

        int w, h, xoff, yoff;
        unsigned char* bitmap = stbtt_GetCodepointBitmap(INFO(use), use_scale, use_scale, cp, &w, &h, &xoff, &yoff);
        if (bitmap) {
            int use_ascent, use_descent, use_lg;
            stbtt_GetFontVMetrics(INFO(use), &use_ascent, &use_descent, &use_lg);
            int use_baseline = y + (int)(use_ascent * use_scale);
            fb_draw_glyph(fb, bitmap, w, h, (int)cx + xoff, use_baseline + yoff, color, alpha);
            stbtt_FreeBitmap(bitmap, NULL);
        }

        int advance, lsb;
        stbtt_GetCodepointHMetrics(INFO(use), cp, &advance, &lsb);
        cx += advance * use_scale;
        prev_cp = cp;
    }
}

void font_render_text_rotated(FontRenderer* fr, FrameBuffer* fb, const char* text, int x, int y, float angle, uint32_t color, float alpha) {
    if (!fr->info || !fr->font_data || !text) return;

    float c = cosf(angle);
    float s = sinf(angle);
    int ascent, descent, lineGap;
    stbtt_GetFontVMetrics(INFO(fr), &ascent, &descent, &lineGap);
    float scale = fr->current_scale;

    float cx = 0.0f;
    const char* p = text;
    int prev_cp = 0;
    while (*p) {
        int cp = utf8_decode(&p);
        if (cp < 32) continue;

        FontRenderer* use = fr;
        if (stbtt_FindGlyphIndex(INFO(fr), cp) == 0) {
            for (FontRenderer* fb_fr = fr->fallback; fb_fr && fb_fr->info; fb_fr = fb_fr->fallback) {
                if (stbtt_FindGlyphIndex(INFO(fb_fr), cp) != 0) { use = fb_fr; break; }
            }
        }
        float use_scale = (use == fr) ? scale : stbtt_ScaleForPixelHeight(INFO(use), fr->current_size);

        if (prev_cp) {
            int kern = stbtt_GetCodepointKernAdvance(INFO(use), prev_cp, cp);
            cx += kern * use_scale;
        }

        int w, h, xoff, yoff;
        unsigned char* bitmap = stbtt_GetCodepointBitmap(INFO(use), use_scale, use_scale, cp, &w, &h, &xoff, &yoff);
        if (bitmap) {
            int use_ascent, use_descent, use_lg;
            stbtt_GetFontVMetrics(INFO(use), &use_ascent, &use_descent, &use_lg);
            float use_baseline = use_ascent * use_scale;
            float gx = (float)x + (cx + xoff) * c - (use_baseline + yoff) * s;
            float gy = (float)y + (cx + xoff) * s + (use_baseline + yoff) * c;
            draw_glyph_rotated(fb, bitmap, w, h, gx, gy, c, s, color, alpha);
            stbtt_FreeBitmap(bitmap, NULL);
        }

        int advance, lsb;
        stbtt_GetCodepointHMetrics(INFO(use), cp, &advance, &lsb);
        cx += advance * use_scale;
        prev_cp = cp;
    }
}

TextMetrics font_measure_text(FontRenderer* fr, const char* text) {
    TextMetrics m = {0, 0};
    if (!fr->info || !fr->font_data || !text) return m;

    int ascent, descent, lineGap;
    stbtt_GetFontVMetrics(INFO(fr), &ascent, &descent, &lineGap);
    float scale = fr->current_scale;

    m.h = (int)((ascent - descent) * scale);

    float cx = 0;
    const char* p = text;
    int prev_cp = 0;
    while (*p) {
        int cp = utf8_decode(&p);
        if (cp < 32) continue;

        FontRenderer* use = fr;
        if (stbtt_FindGlyphIndex(INFO(fr), cp) == 0) {
            for (FontRenderer* fb_fr = fr->fallback; fb_fr && fb_fr->info; fb_fr = fb_fr->fallback) {
                if (stbtt_FindGlyphIndex(INFO(fb_fr), cp) != 0) { use = fb_fr; break; }
            }
        }
        float use_scale = (use == fr) ? scale : stbtt_ScaleForPixelHeight(INFO(use), fr->current_size);

        if (prev_cp) {
            int kern = stbtt_GetCodepointKernAdvance(INFO(use), prev_cp, cp);
            cx += kern * use_scale;
        }

        int advance, lsb;
        stbtt_GetCodepointHMetrics(INFO(use), cp, &advance, &lsb);
        cx += advance * use_scale;
        prev_cp = cp;
    }
    m.w = (int)(cx + 0.5f);
    return m;
}

void font_render_codepoint(FontRenderer* fr, FrameBuffer* fb, uint32_t cp, int x, int y, uint32_t color, float alpha) {
    if (!fr->info || !fr->font_data || cp < 32) return;

    /* Check if font has this glyph (glyph index 0 = .notdef = missing) */
    int glyph_index = stbtt_FindGlyphIndex(INFO(fr), cp);
    if (glyph_index == 0) {
        /* Try fallback font */
        if (fr->fallback) {
            font_render_codepoint(fr->fallback, fb, cp, x, y, color, alpha);
        }
        return;
    }

    int ascent, descent, lineGap;
    stbtt_GetFontVMetrics(INFO(fr), &ascent, &descent, &lineGap);
    float scale = fr->current_scale;
    int baseline = y + (int)(ascent * scale);

    int w, h, xoff, yoff;
    unsigned char* bitmap = stbtt_GetCodepointBitmap(INFO(fr), scale, scale, cp, &w, &h, &xoff, &yoff);
    if (bitmap) {
        fb_draw_glyph(fb, bitmap, w, h, x + xoff, baseline + yoff, color, alpha);
        stbtt_FreeBitmap(bitmap, NULL);
    }
}

void font_destroy(FontRenderer* fr) {
    /* fallback chain is shared across all fonts (owned by static in font_init);
     * just detach without freeing. */
    fr->fallback = NULL;
    if (fr->font_data) {
        free(fr->font_data);
        fr->font_data = NULL;
    }
    if (fr->info) {
        free(fr->info);
        fr->info = NULL;
    }
}
