#define STB_IMAGE_IMPLEMENTATION
#define STBI_ONLY_JPEG
#define STBI_ONLY_PNG
#define STBI_ONLY_BMP
#define STBI_NO_STDIO
#include "stb_image.h"
#include "image.h"
#include <android/log.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>

#define TAG "VibeImage"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

#define IMAGE_CACHE_SIZE 16
#define MAX_IMAGE_PIXELS (4096 * 4096)
/* Cap cached bitmaps to this longest-side size. The screen is 600x800, so
 * storing multi-thousand-pixel decodes is pure waste — a 4000px photo would
 * pin 64MB in one cache slot. Downscaling on load bounds each slot to
 * ~CAP*CAP*4 (≈6.5MB at 1280) and keeps a full gallery's worth in memory.
 * image_info still reports the ORIGINAL dimensions (stored as ow/oh). */
#define IMAGE_CACHE_CAP 1280

typedef struct {
    char path[512];
    uint32_t* pixels;  /* ABGR format matching framebuffer (possibly downscaled) */
    int w, h;          /* dimensions of the cached (possibly downscaled) bitmap */
    int ow, oh;        /* original decoded dimensions, for image_info */
    int lru;           /* higher = more recently used */
} CachedImage;

static CachedImage cache[IMAGE_CACHE_SIZE];
static int lru_counter = 0;

void image_init(void) {
    memset(cache, 0, sizeof(cache));
    lru_counter = 0;
}

void image_destroy(void) {
    for (int i = 0; i < IMAGE_CACHE_SIZE; i++) {
        if (cache[i].pixels) {
            free(cache[i].pixels);
            cache[i].pixels = NULL;
        }
        cache[i].path[0] = '\0';
    }
}

void image_evict(const char* path) {
    for (int i = 0; i < IMAGE_CACHE_SIZE; i++) {
        if (cache[i].pixels && strcmp(cache[i].path, path) == 0) {
            free(cache[i].pixels);
            cache[i].pixels = NULL;
            cache[i].path[0] = '\0';
            return;
        }
    }
}

static CachedImage* find_cached(const char* path) {
    for (int i = 0; i < IMAGE_CACHE_SIZE; i++) {
        if (cache[i].pixels && strcmp(cache[i].path, path) == 0) {
            cache[i].lru = ++lru_counter;
            return &cache[i];
        }
    }
    return NULL;
}

static CachedImage* find_slot(void) {
    int oldest_idx = 0;
    int oldest_lru = cache[0].lru;
    for (int i = 0; i < IMAGE_CACHE_SIZE; i++) {
        if (!cache[i].pixels) return &cache[i];
        if (cache[i].lru < oldest_lru) {
            oldest_lru = cache[i].lru;
            oldest_idx = i;
        }
    }
    /* Evict oldest */
    if (cache[oldest_idx].pixels) {
        free(cache[oldest_idx].pixels);
        cache[oldest_idx].pixels = NULL;
    }
    return &cache[oldest_idx];
}

static uint16_t read16be(const unsigned char* p) {
    return (uint16_t)(((uint16_t)p[0] << 8) | p[1]);
}

static uint16_t tiff16(const unsigned char* p, int le) {
    return le ? (uint16_t)(p[0] | ((uint16_t)p[1] << 8)) : read16be(p);
}

static uint32_t tiff32(const unsigned char* p, int le) {
    if (le) return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) | ((uint32_t)p[2] << 8) | p[3];
}

static int jpeg_exif_orientation(const unsigned char* data, long size) {
    if (!data || size < 4 || data[0] != 0xFF || data[1] != 0xD8) return 1;
    long pos = 2;
    while (pos + 4 <= size) {
        while (pos < size && data[pos] == 0xFF) pos++;
        if (pos >= size) break;
        unsigned char marker = data[pos++];
        if (marker == 0xD9 || marker == 0xDA) break; /* EOI / SOS */
        if (pos + 2 > size) break;
        int seg_len = read16be(data + pos);
        pos += 2;
        if (seg_len < 2 || pos + seg_len - 2 > size) break;
        long payload_len = seg_len - 2;
        const unsigned char* payload = data + pos;
        if (marker == 0xE1 && payload_len >= 14 &&
            memcmp(payload, "Exif\0\0", 6) == 0) {
            const unsigned char* tiff = payload + 6;
            long tiff_len = payload_len - 6;
            int le;
            if (tiff_len < 8) return 1;
            if (tiff[0] == 'I' && tiff[1] == 'I') le = 1;
            else if (tiff[0] == 'M' && tiff[1] == 'M') le = 0;
            else return 1;
            if (tiff16(tiff + 2, le) != 42) return 1;
            uint32_t ifd0 = tiff32(tiff + 4, le);
            if (ifd0 > (uint32_t)tiff_len || ifd0 + 2 > (uint32_t)tiff_len) return 1;
            const unsigned char* ifd = tiff + ifd0;
            uint16_t count = tiff16(ifd, le);
            ifd += 2;
            for (uint16_t i = 0; i < count; i++) {
                long off = ifd0 + 2 + (long)i * 12;
                if (off + 12 > tiff_len) break;
                const unsigned char* ent = ifd + (long)i * 12;
                uint16_t tag = tiff16(ent, le);
                if (tag != 0x0112) continue;
                uint16_t type = tiff16(ent + 2, le);
                uint32_t n = tiff32(ent + 4, le);
                if (type == 3 && n >= 1) {
                    int o = tiff16(ent + 8, le);
                    return (o >= 1 && o <= 8) ? o : 1;
                }
            }
        }
        pos += payload_len;
    }
    return 1;
}

static int orient_swaps_axes(int orientation) {
    return orientation >= 5 && orientation <= 8;
}

static unsigned char* apply_orientation(unsigned char* rgba, int* w, int* h, int orientation, int* is_malloc) {
    if (!rgba || !w || !h || orientation <= 1 || orientation > 8) return rgba;
    int sw = *w, sh = *h;
    int dw = orient_swaps_axes(orientation) ? sh : sw;
    int dh = orient_swaps_axes(orientation) ? sw : sh;
    unsigned char* out = (unsigned char*)malloc((size_t)dw * dh * 4);
    if (!out) return rgba;

    for (int y = 0; y < dh; y++) {
        for (int x = 0; x < dw; x++) {
            int sx = x, sy = y;
            switch (orientation) {
                case 2: sx = sw - 1 - x; sy = y; break;             /* mirror horizontal */
                case 3: sx = sw - 1 - x; sy = sh - 1 - y; break;    /* rotate 180 */
                case 4: sx = x; sy = sh - 1 - y; break;             /* mirror vertical */
                case 5: sx = y; sy = x; break;                      /* transpose */
                case 6: sx = y; sy = sh - 1 - x; break;             /* rotate 90 CW */
                case 7: sx = sw - 1 - y; sy = sh - 1 - x; break;    /* transverse */
                case 8: sx = sw - 1 - y; sy = x; break;             /* rotate 270 CW */
            }
            memcpy(out + ((size_t)y * dw + x) * 4,
                   rgba + ((size_t)sy * sw + sx) * 4, 4);
        }
    }

    if (*is_malloc) free(rgba); else stbi_image_free(rgba);
    *is_malloc = 1;
    *w = dw;
    *h = dh;
    return out;
}

static CachedImage* load_image(const char* path) {
    CachedImage* cached = find_cached(path);
    if (cached) return cached;

    /* Read file into memory */
    FILE* f = fopen(path, "rb");
    if (!f) { LOGE("Cannot open: %s", path); return NULL; }
    fseek(f, 0, SEEK_END);
    long size = ftell(f);
    fseek(f, 0, SEEK_SET);
    if (size <= 0 || size > 50 * 1024 * 1024) { fclose(f); return NULL; }

    unsigned char* data = (unsigned char*)malloc(size);
    if (!data) { fclose(f); return NULL; }
    fread(data, 1, size, f);
    fclose(f);

    int orientation = jpeg_exif_orientation(data, size);
    int w, h, channels;
    unsigned char* rgba = stbi_load_from_memory(data, (int)size, &w, &h, &channels, 4);
    free(data);
    if (!rgba) { LOGE("Decode failed: %s", path); return NULL; }
    if ((long)w * h > MAX_IMAGE_PIXELS) { stbi_image_free(rgba); return NULL; }

    int ow = orient_swaps_axes(orientation) ? h : w;
    int oh = orient_swaps_axes(orientation) ? w : h;

    /* Downscale (nearest) to the cache cap so big photos don't pin huge
     * buffers. Aspect is preserved, so callers' fit/cover math is unaffected. */
    int rgba_is_malloc = 0;
    if (w > IMAGE_CACHE_CAP || h > IMAGE_CACHE_CAP) {
        float s = (w >= h) ? (float)IMAGE_CACHE_CAP / w : (float)IMAGE_CACHE_CAP / h;
        int nw = (int)(w * s); if (nw < 1) nw = 1;
        int nh = (int)(h * s); if (nh < 1) nh = 1;
        unsigned char* small = (unsigned char*)malloc((size_t)nw * nh * 4);
        if (small) {
            for (int y = 0; y < nh; y++) {
                int sy = (int)(y / s); if (sy >= h) sy = h - 1;
                for (int x = 0; x < nw; x++) {
                    int sx = (int)(x / s); if (sx >= w) sx = w - 1;
                    memcpy(small + ((size_t)y * nw + x) * 4,
                           rgba + ((size_t)sy * w + sx) * 4, 4);
                }
            }
            stbi_image_free(rgba);
            rgba = small; rgba_is_malloc = 1;
            w = nw; h = nh;
        }
    }

    rgba = apply_orientation(rgba, &w, &h, orientation, &rgba_is_malloc);

    /* Convert RGBA to ABGR (framebuffer format) */
    uint32_t* pixels = (uint32_t*)malloc((size_t)w * h * 4);
    if (!pixels) { if (rgba_is_malloc) free(rgba); else stbi_image_free(rgba); return NULL; }
    for (int i = 0; i < w * h; i++) {
        unsigned char r = rgba[i * 4 + 0];
        unsigned char g = rgba[i * 4 + 1];
        unsigned char b = rgba[i * 4 + 2];
        unsigned char a = rgba[i * 4 + 3];
        pixels[i] = ((uint32_t)a << 24) | ((uint32_t)b << 16) | ((uint32_t)g << 8) | r;
    }
    if (rgba_is_malloc) free(rgba); else stbi_image_free(rgba);

    CachedImage* slot = find_slot();
    strncpy(slot->path, path, sizeof(slot->path) - 1);
    slot->path[sizeof(slot->path) - 1] = '\0';
    slot->pixels = pixels;
    slot->w = w;
    slot->h = h;
    slot->ow = ow;
    slot->oh = oh;
    slot->lru = ++lru_counter;

    LOGI("Loaded %s (%dx%d, orig %dx%d, orientation %d)", path, w, h, ow, oh, orientation);
    return slot;
}

int image_info(const char* path, int* out_w, int* out_h) {
    CachedImage* img = load_image(path);
    if (!img) return 0;
    /* Report the original (pre-downscale) dimensions. */
    *out_w = img->ow;
    *out_h = img->oh;
    return 1;
}

int image_pixels(const char* path, const char* format, int* out_w, int* out_h, uint8_t** out_data, size_t* out_len) {
    CachedImage* img = load_image(path);
    if (!img || !out_w || !out_h || !out_data || !out_len) return 0;

    int channels = 1;
    if (format && strcmp(format, "rgb") == 0) channels = 3;
    else if (format && strcmp(format, "rgba") == 0) channels = 4;
    else channels = 1;

    size_t n = (size_t)img->w * img->h;
    size_t len = n * channels;
    uint8_t* out = (uint8_t*)malloc(len);
    if (!out) return 0;

    for (size_t i = 0; i < n; i++) {
        uint32_t p = img->pixels[i];
        uint8_t r = p & 0xFF;
        uint8_t g = (p >> 8) & 0xFF;
        uint8_t b = (p >> 16) & 0xFF;
        uint8_t a = (p >> 24) & 0xFF;
        if (channels == 1) {
            out[i] = (uint8_t)((r * 30 + g * 59 + b * 11) / 100);
        } else if (channels == 3) {
            out[i * 3 + 0] = r;
            out[i * 3 + 1] = g;
            out[i * 3 + 2] = b;
        } else {
            out[i * 4 + 0] = r;
            out[i * 4 + 1] = g;
            out[i * 4 + 2] = b;
            out[i * 4 + 3] = a;
        }
    }

    *out_w = img->w;
    *out_h = img->h;
    *out_data = out;
    *out_len = len;
    return 1;
}

/* Nearest-neighbor scale blit with clipping */
int image_draw_dither_levels(FrameBuffer* fb, const char* path, int dst_x, int dst_y, int dst_w, int dst_h, int dither, int dither_levels) {
    CachedImage* img = load_image(path);
    if (!img) return 0;

    int src_w = img->w, src_h = img->h;
    uint32_t* src = img->pixels;

    /* Aspect-fit: scale to fit dst_w x dst_h */
    float scale_x = (float)dst_w / src_w;
    float scale_y = (float)dst_h / src_h;
    float scale = scale_x < scale_y ? scale_x : scale_y;
    int draw_w = (int)(src_w * scale);
    int draw_h = (int)(src_h * scale);

    /* Center within destination rect */
    int off_x = dst_x + (dst_w - draw_w) / 2;
    int off_y = dst_y + (dst_h - draw_h) / 2;

    if (dither) {
        uint8_t* luma = (uint8_t*)malloc((size_t)src_w * src_h);
        if (!luma) return 0;
        for (int i = 0; i < src_w * src_h; i++) {
            uint32_t p = src[i];
            int r = p & 0xFF;
            int g = (p >> 8) & 0xFF;
            int b = (p >> 16) & 0xFF;
            luma[i] = (uint8_t)((r * 30 + g * 59 + b * 11) / 100);
        }
        fb_blit_luma(fb, luma, src_w, src_h, off_x, off_y, draw_w, draw_h, dither, dither_levels);
        free(luma);
        return 1;
    }

    /* Clip bounds */
    int clip_x0 = 0, clip_y0 = 0, clip_x1 = fb->w, clip_y1 = fb->h;
    if (fb->clip_active) {
        clip_x0 = fb->clip_x;
        clip_y0 = fb->clip_y;
        clip_x1 = fb->clip_x + fb->clip_w;
        clip_y1 = fb->clip_y + fb->clip_h;
    }

    for (int py = 0; py < draw_h; py++) {
        int screen_y = off_y + py;
        if (screen_y < clip_y0 || screen_y >= clip_y1) continue;
        int src_y = (int)(py / scale);
        if (src_y >= src_h) src_y = src_h - 1;

        for (int px = 0; px < draw_w; px++) {
            int screen_x = off_x + px;
            if (screen_x < clip_x0 || screen_x >= clip_x1) continue;
            int src_x_val = (int)(px / scale);
            if (src_x_val >= src_w) src_x_val = src_w - 1;

            uint32_t pixel = src[src_y * src_w + src_x_val];
            unsigned char a = (pixel >> 24) & 0xFF;
            if (a == 0) continue;

            if (a == 255) {
                fb->pixels[screen_y * fb->w + screen_x] = pixel;
            } else {
                /* Alpha blend */
                uint32_t dst = fb->pixels[screen_y * fb->w + screen_x];
                unsigned char dr = dst & 0xFF;
                unsigned char dg = (dst >> 8) & 0xFF;
                unsigned char db = (dst >> 16) & 0xFF;
                unsigned char sr = pixel & 0xFF;
                unsigned char sg = (pixel >> 8) & 0xFF;
                unsigned char sb = (pixel >> 16) & 0xFF;
                unsigned char or_ = (sr * a + dr * (255 - a)) / 255;
                unsigned char og = (sg * a + dg * (255 - a)) / 255;
                unsigned char ob = (sb * a + db * (255 - a)) / 255;
                fb->pixels[screen_y * fb->w + screen_x] = 0xFF000000 | ((uint32_t)ob << 16) | ((uint32_t)og << 8) | or_;
            }
        }
    }

    return 1;
}

int image_draw_dither(FrameBuffer* fb, const char* path, int dst_x, int dst_y, int dst_w, int dst_h, int dither) {
    return image_draw_dither_levels(fb, path, dst_x, dst_y, dst_w, dst_h, dither, 2);
}

int image_draw(FrameBuffer* fb, const char* path, int dst_x, int dst_y, int dst_w, int dst_h) {
    return image_draw_dither(fb, path, dst_x, dst_y, dst_w, dst_h, 0);
}
