#include "renderer.h"
#include <string.h>
#include <stdlib.h>
#include <math.h>
#include <android/log.h>
#include <android/native_window.h>

#define TAG "VibeRenderer"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

int fb_init(FrameBuffer* fb, int w, int h) {
    memset(fb, 0, sizeof(*fb));
    fb->pixels = (uint32_t*)malloc((size_t)w * h * sizeof(uint32_t));
    if (!fb->pixels) {
        LOGE("fb_init: alloc failed for %dx%d", w, h);
        return -1;
    }
    fb->w = w;
    fb->h = h;
    /* Initialize to white — this is an e-ink app; widgets that don't
     * ctx.clear shouldn't reveal black underneath after a resize. */
    uint32_t* p = fb->pixels;
    for (size_t i = 0, n = (size_t)w * h; i < n; i++) p[i] = 0xFFFFFFFFu;
    LOGI("fb_init: %dx%d (%zu bytes)", w, h, (size_t)w * h * 4);
    return 0;
}

void fb_free(FrameBuffer* fb) {
    if (fb->pixels) { free(fb->pixels); fb->pixels = NULL; }
    fb->w = fb->h = 0;
}

int fb_resize(FrameBuffer* fb, int w, int h) {
    if (fb->pixels && fb->w == w && fb->h == h) return 0;
    fb_free(fb);
    return fb_init(fb, w, h);
}

void fb_clear(FrameBuffer* fb, uint32_t color) {
    if (fb->clip_active) {
        fb_fill_rect(fb, fb->clip_x, fb->clip_y, fb->clip_w, fb->clip_h, color);
    } else {
        for (int i = 0; i < fb->w * fb->h; i++) {
            fb->pixels[i] = color;
        }
    }
    fb->dirty = 1;
}

void fb_set_pixel(FrameBuffer* fb, int x, int y, uint32_t color) {
    if (x < 0 || x >= fb->w || y < 0 || y >= fb->h) return;
    if (fb->clip_active) {
        if (x < fb->clip_x || x >= fb->clip_x + fb->clip_w ||
            y < fb->clip_y || y >= fb->clip_y + fb->clip_h) {
            return;
        }
    }
    fb->pixels[y * fb->w + x] = color;
}

void fb_fill_rect(FrameBuffer* fb, int x, int y, int w, int h, uint32_t color) {
    int x0 = x < 0 ? 0 : x;
    int y0 = y < 0 ? 0 : y;
    int x1 = (x + w) > fb->w ? fb->w : (x + w);
    int y1 = (y + h) > fb->h ? fb->h : (y + h);

    if (fb->clip_active) {
        if (x0 < fb->clip_x) x0 = fb->clip_x;
        if (y0 < fb->clip_y) y0 = fb->clip_y;
        if (x1 > fb->clip_x + fb->clip_w) x1 = fb->clip_x + fb->clip_w;
        if (y1 > fb->clip_y + fb->clip_h) y1 = fb->clip_y + fb->clip_h;
    }

    for (int row = y0; row < y1; row++) {
        for (int col = x0; col < x1; col++) {
            fb->pixels[row * fb->w + col] = color;
        }
    }
    fb->dirty = 1;
}

void fb_stroke_rect(FrameBuffer* fb, int x, int y, int w, int h, uint32_t color) {
    fb_draw_line(fb, x, y, x + w - 1, y, color);
    fb_draw_line(fb, x, y + h - 1, x + w - 1, y + h - 1, color);
    fb_draw_line(fb, x, y, x, y + h - 1, color);
    fb_draw_line(fb, x + w - 1, y, x + w - 1, y + h - 1, color);
    fb->dirty = 1;
}

void fb_draw_line(FrameBuffer* fb, int x1, int y1, int x2, int y2, uint32_t color) {
    int dx = abs(x2 - x1);
    int dy = abs(y2 - y1);
    int sx = x1 < x2 ? 1 : -1;
    int sy = y1 < y2 ? 1 : -1;
    int err = dx - dy;

    while (1) {
        fb_set_pixel(fb, x1, y1, color);
        if (x1 == x2 && y1 == y2) break;
        int e2 = 2 * err;
        if (e2 > -dy) { err -= dy; x1 += sx; }
        if (e2 < dx) { err += dx; y1 += sy; }
    }
    fb->dirty = 1;
}

void fb_draw_circle(FrameBuffer* fb, int cx, int cy, int r, uint32_t color) {
    int x = r, y = 0;
    int err = 1 - r;

    while (x >= y) {
        fb_set_pixel(fb, cx + x, cy + y, color);
        fb_set_pixel(fb, cx - x, cy + y, color);
        fb_set_pixel(fb, cx + x, cy - y, color);
        fb_set_pixel(fb, cx - x, cy - y, color);
        fb_set_pixel(fb, cx + y, cy + x, color);
        fb_set_pixel(fb, cx - y, cy + x, color);
        fb_set_pixel(fb, cx + y, cy - x, color);
        fb_set_pixel(fb, cx - y, cy - x, color);
        y++;
        if (err < 0) {
            err += 2 * y + 1;
        } else {
            x--;
            err += 2 * (y - x) + 1;
        }
    }
    fb->dirty = 1;
}

void fb_fill_circle(FrameBuffer* fb, int cx, int cy, int r, uint32_t color) {
    for (int dy = -r; dy <= r; dy++) {
        int dx = (int)sqrt((double)(r * r - dy * dy));
        fb_fill_rect(fb, cx - dx, cy + dy, 2 * dx + 1, 1, color);
    }
    fb->dirty = 1;
}

void fb_fill_polygon(FrameBuffer* fb, const int* pts, int npts, uint32_t color) {
    if (npts < 3) return;
    int ymin = pts[1], ymax = pts[1];
    for (int i = 1; i < npts; i++) {
        int y = pts[i * 2 + 1];
        if (y < ymin) ymin = y;
        if (y > ymax) ymax = y;
    }
    if (ymin < 0) ymin = 0;
    if (ymax >= fb->h) ymax = fb->h - 1;

    int* nodes = (int*)malloc(npts * sizeof(int));
    if (!nodes) return;

    for (int y = ymin; y <= ymax; y++) {
        int nn = 0;
        for (int i = 0, j = npts - 1; i < npts; j = i++) {
            int yi = pts[i * 2 + 1], yj = pts[j * 2 + 1];
            if ((yi <= y && yj > y) || (yj <= y && yi > y)) {
                int xi = pts[i * 2], xj = pts[j * 2];
                nodes[nn++] = xi + (long)(y - yi) * (xj - xi) / (yj - yi);
            }
        }
        for (int i = 0; i < nn - 1; i++)
            for (int k = i + 1; k < nn; k++)
                if (nodes[i] > nodes[k]) { int t = nodes[i]; nodes[i] = nodes[k]; nodes[k] = t; }
        for (int i = 0; i < nn - 1; i += 2)
            fb_fill_rect(fb, nodes[i], y, nodes[i + 1] - nodes[i] + 1, 1, color);
    }
    free(nodes);
    fb->dirty = 1;
}

void fb_draw_line_thick(FrameBuffer* fb, int x1, int y1, int x2, int y2, int w, uint32_t color) {
    if (w <= 1) { fb_draw_line(fb, x1, y1, x2, y2, color); return; }
    float dx = (float)(x2 - x1), dy = (float)(y2 - y1);
    float len = sqrtf(dx * dx + dy * dy);
    if (len < 0.001f) { fb_fill_circle(fb, x1, y1, w / 2, color); return; }
    float nx = -dy / len * w * 0.5f, ny = dx / len * w * 0.5f;
    int pts[8] = {
        (int)(x1 + nx), (int)(y1 + ny), (int)(x2 + nx), (int)(y2 + ny),
        (int)(x2 - nx), (int)(y2 - ny), (int)(x1 - nx), (int)(y1 - ny)
    };
    fb_fill_polygon(fb, pts, 4, color);
}

void fb_stroke_rect_thick(FrameBuffer* fb, int x, int y, int w, int h, int lw, uint32_t color) {
    fb_fill_rect(fb, x, y, w, lw, color);           // top
    fb_fill_rect(fb, x, y + h - lw, w, lw, color);  // bottom
    fb_fill_rect(fb, x, y, lw, h, color);            // left
    fb_fill_rect(fb, x + w - lw, y, lw, h, color);  // right
    fb->dirty = 1;
}

void fb_draw_circle_thick(FrameBuffer* fb, int cx, int cy, int r, int lw, uint32_t color) {
    for (int i = 0; i < lw; i++)
        fb_draw_circle(fb, cx, cy, r - i, color);
    fb->dirty = 1;
}

void fb_fill_round_rect(FrameBuffer* fb, int x, int y, int w, int h, int r, uint32_t color) {
    if (r <= 0) { fb_fill_rect(fb, x, y, w, h, color); return; }
    if (r > w / 2) r = w / 2;
    if (r > h / 2) r = h / 2;
    fb_fill_rect(fb, x + r, y, w - 2 * r, h, color);       // center column
    fb_fill_rect(fb, x, y + r, r, h - 2 * r, color);       // left strip
    fb_fill_rect(fb, x + w - r, y + r, r, h - 2 * r, color); // right strip
    // Quarter circles at corners
    for (int dy = -r; dy <= 0; dy++) {
        int dx = (int)sqrt((double)(r * r - dy * dy));
        fb_fill_rect(fb, x + r - dx, y + r + dy, dx, 1, color);             // top-left
        fb_fill_rect(fb, x + w - r, y + r + dy, dx, 1, color);              // top-right
        fb_fill_rect(fb, x + r - dx, y + h - r - 1 - dy, dx, 1, color);    // bottom-left
        fb_fill_rect(fb, x + w - r, y + h - r - 1 - dy, dx, 1, color);     // bottom-right
    }
    fb->dirty = 1;
}

static int hex_digit(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return 0;
}

uint32_t color_from_hex(const char* hex) {
    if (!hex) return 0xFF000000;
    if (hex[0] == '#') hex++;

    int r, g, b;
    size_t len = strlen(hex);

    if (len == 3) {
        r = hex_digit(hex[0]) * 17;
        g = hex_digit(hex[1]) * 17;
        b = hex_digit(hex[2]) * 17;
    } else if (len >= 6) {
        r = hex_digit(hex[0]) * 16 + hex_digit(hex[1]);
        g = hex_digit(hex[2]) * 16 + hex_digit(hex[3]);
        b = hex_digit(hex[4]) * 16 + hex_digit(hex[5]);
    } else {
        return 0xFF000000;
    }

    /* ABGR format for Android native window */
    return 0xFF000000 | (b << 16) | (g << 8) | r;
}

void fb_draw_glyph(FrameBuffer* fb, unsigned char* bitmap, int bw, int bh,
                    int x, int y, uint32_t color, float alpha_scale) {
    uint8_t cr = color & 0xFF;
    uint8_t cg = (color >> 8) & 0xFF;
    uint8_t cb = (color >> 16) & 0xFF;

    for (int row = 0; row < bh; row++) {
        for (int col = 0; col < bw; col++) {
            int px = x + col;
            int py = y + row;
            if (px < 0 || px >= fb->w || py < 0 || py >= fb->h) continue;
            if (fb->clip_active) {
                if (px < fb->clip_x || px >= fb->clip_x + fb->clip_w ||
                    py < fb->clip_y || py >= fb->clip_y + fb->clip_h) continue;
            }

            unsigned char alpha_byte = bitmap[row * bw + col];
            if (alpha_byte == 0) continue;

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

static int normalize_bayer_levels(int levels) {
    if (levels < 2) return 2;
    if (levels > 256) return 256;
    int p = 1;
    while ((p << 1) <= levels) p <<= 1;
    return p < 2 ? 2 : p;
}

void fb_blit_luma(FrameBuffer* fb, const uint8_t* luma, int sw, int sh,
                  int dx, int dy, int dw, int dh, int dither, int dither_levels) {
    if (!fb || !luma || sw <= 0 || sh <= 0 || dw <= 0 || dh <= 0) return;

    int cx0 = 0, cy0 = 0, cx1 = fb->w, cy1 = fb->h;
    if (fb->clip_active) {
        if (fb->clip_x > cx0) cx0 = fb->clip_x;
        if (fb->clip_y > cy0) cy0 = fb->clip_y;
        if (fb->clip_x + fb->clip_w < cx1) cx1 = fb->clip_x + fb->clip_w;
        if (fb->clip_y + fb->clip_h < cy1) cy1 = fb->clip_y + fb->clip_h;
    }

    if (dither == 2) {
        /* 8x8 Bayer ordered dither. Threshold is a function of (px,py,gray)
         * only — same input → identical output, so noise that stays within
         * one threshold step never flips a pixel. Stable on a live feed. */
        static const uint8_t BAYER8[64] = {
             0,32, 8,40, 2,34,10,42,
            48,16,56,24,50,18,58,26,
            12,44, 4,36,14,46, 6,38,
            60,28,52,20,62,30,54,22,
             3,35,11,43, 1,33, 9,41,
            51,19,59,27,49,17,57,25,
            15,47, 7,39,13,45, 5,37,
            63,31,55,23,61,29,53,21
        };
        int levels = normalize_bayer_levels(dither_levels);
        int max_q = levels - 1;
        for (int y = 0; y < dh; y++) {
            int py = dy + y;
            if (py < cy0 || py >= cy1) continue;
            int sy = (int)((long)y * sh / dh);
            if (sy >= sh) sy = sh - 1;
            const uint8_t* srow = luma + (size_t)sy * sw;
            uint32_t* drow = fb->pixels + (size_t)py * fb->w;
            for (int x = 0; x < dw; x++) {
                int px = dx + x;
                if (px < cx0 || px >= cx1) continue;
                int sx = (int)((long)x * sw / dw);
                if (sx >= sw) sx = sw - 1;
                int scaled = (int)srow[sx] * max_q;
                int q = scaled / 255;
                int rem = scaled - q * 255;
                int t = BAYER8[(py & 7) * 8 + (px & 7)] * 4 + 2;
                if (q < max_q && rem > t) q++;
                uint8_t v = (uint8_t)((q * 255 + max_q / 2) / max_q);
                drow[px] = 0xFF000000u | ((uint32_t)v << 16) | ((uint32_t)v << 8) | v;
            }
        }
        fb->dirty = 1;
        return;
    }

    if (dither != 1) {
        /* Fast path — no allocation, nearest-neighbor luma → ABGR. */
        for (int y = 0; y < dh; y++) {
            int py = dy + y;
            if (py < cy0 || py >= cy1) continue;
            int sy = (int)((long)y * sh / dh);
            if (sy >= sh) sy = sh - 1;
            const uint8_t* srow = luma + (size_t)sy * sw;
            uint32_t* drow = fb->pixels + (size_t)py * fb->w;
            for (int x = 0; x < dw; x++) {
                int px = dx + x;
                if (px < cx0 || px >= cx1) continue;
                int sx = (int)((long)x * sw / dw);
                if (sx >= sw) sx = sw - 1;
                uint8_t v = srow[sx];
                drow[px] = 0xFF000000u | ((uint32_t)v << 16) | ((uint32_t)v << 8) | v;
            }
        }
        fb->dirty = 1;
        return;
    }

    /* Atkinson: scale into a working int buffer, error-diffuse to 1-bit,
     * then write. ~1.9MB temp at 600x800 — fine on heap. */
    size_t n = (size_t)dw * dh;
    int* buf = (int*)malloc(n * sizeof(int));
    if (!buf) return;
    for (int y = 0; y < dh; y++) {
        int sy = (int)((long)y * sh / dh); if (sy >= sh) sy = sh - 1;
        const uint8_t* srow = luma + (size_t)sy * sw;
        for (int x = 0; x < dw; x++) {
            int sx = (int)((long)x * sw / dw); if (sx >= sw) sx = sw - 1;
            buf[(size_t)y * dw + x] = srow[sx];
        }
    }
    /* Atkinson: 1/8 of the quantization error to each of 6 forward pixels
     * (the remaining 1/4 is dropped — what gives the dither its airy look). */
    for (int y = 0; y < dh; y++) {
        for (int x = 0; x < dw; x++) {
            int i = y * dw + x;
            int old = buf[i];
            if (old < 0) old = 0; else if (old > 255) old = 255;
            int nv = old < 128 ? 0 : 255;
            int err = (old - nv) >> 3;  /* /8 */
            buf[i] = nv;
            #define AK(xx, yy) do {                                       \
                int X = x + (xx), Y = y + (yy);                            \
                if (X >= 0 && X < dw && Y >= 0 && Y < dh)                  \
                    buf[Y * dw + X] += err;                                \
            } while (0)
            AK(1, 0); AK(2, 0);
            AK(-1, 1); AK(0, 1); AK(1, 1);
            AK(0, 2);
            #undef AK
        }
    }
    for (int y = 0; y < dh; y++) {
        int py = dy + y;
        if (py < cy0 || py >= cy1) continue;
        uint32_t* drow = fb->pixels + (size_t)py * fb->w;
        for (int x = 0; x < dw; x++) {
            int px = dx + x;
            if (px < cx0 || px >= cx1) continue;
            uint8_t v = (uint8_t)buf[(size_t)y * dw + x];
            drow[px] = 0xFF000000u | ((uint32_t)v << 16) | ((uint32_t)v << 8) | v;
        }
    }
    free(buf);
    fb->dirty = 1;
}

void fb_clip(FrameBuffer* fb, int x, int y, int w, int h) {
    fb->clip_active = 1;
    fb->clip_x = x;
    fb->clip_y = y;
    fb->clip_w = w;
    fb->clip_h = h;
}

void fb_unclip(FrameBuffer* fb) {
    fb->clip_active = 0;
}

void fb_present(FrameBuffer* fb, ANativeWindow* window) {
    if (!window) return;

    ANativeWindow_Buffer buf;
    if (ANativeWindow_lock(window, &buf, NULL) != 0) {
        LOGE("Failed to lock window");
        return;
    }

    int w = buf.width < fb->w ? buf.width : fb->w;
    int h = buf.height < fb->h ? buf.height : fb->h;

    uint32_t* dst = (uint32_t*)buf.bits;
    for (int row = 0; row < h; row++) {
        memcpy(dst + row * buf.stride, fb->pixels + row * fb->w, w * sizeof(uint32_t));
    }

    ANativeWindow_unlockAndPost(window);
    fb->dirty = 0;
}

/* Convert ABGR framebuffer to RGBA and write PNG */
#define STB_IMAGE_WRITE_IMPLEMENTATION
#include "stb_image_write.h"

int fb_save_png(FrameBuffer* fb, const char* path) {
    /* Convert ABGR → RGBA */
    uint8_t* rgba = (uint8_t*)malloc(fb->w * fb->h * 4);
    if (!rgba) return -1;

    for (int i = 0; i < fb->w * fb->h; i++) {
        uint32_t p = fb->pixels[i];
        rgba[i * 4 + 0] = (p >>  0) & 0xFF; /* R (stored in low byte of ABGR) */
        rgba[i * 4 + 1] = (p >>  8) & 0xFF; /* G */
        rgba[i * 4 + 2] = (p >> 16) & 0xFF; /* B */
        rgba[i * 4 + 3] = (p >> 24) & 0xFF; /* A */
    }

    int ok = stbi_write_png(path, fb->w, fb->h, 4, rgba, fb->w * 4);
    free(rgba);
    return ok ? 0 : -1;
}
