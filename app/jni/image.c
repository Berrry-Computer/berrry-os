#define STB_IMAGE_IMPLEMENTATION
#define STBI_ONLY_JPEG
#define STBI_ONLY_PNG
#define STBI_ONLY_BMP
#define STBI_NO_STDIO
#include "stb_image.h"
#include "image.h"
#include <android/log.h>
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

    int w, h, channels;
    unsigned char* rgba = stbi_load_from_memory(data, (int)size, &w, &h, &channels, 4);
    free(data);
    if (!rgba) { LOGE("Decode failed: %s", path); return NULL; }
    if ((long)w * h > MAX_IMAGE_PIXELS) { stbi_image_free(rgba); return NULL; }

    int ow = w, oh = h;       /* remember original size for image_info */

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

    LOGI("Loaded %s (%dx%d, orig %dx%d)", path, w, h, ow, oh);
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

/* Nearest-neighbor scale blit with clipping */
int image_draw(FrameBuffer* fb, const char* path, int dst_x, int dst_y, int dst_w, int dst_h) {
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
