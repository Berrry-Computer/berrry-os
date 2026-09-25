#ifndef RENDERER_H
#define RENDERER_H

#include <stdint.h>
#ifdef __ANDROID__
#include <android/native_window.h>
#else
/* Host builds (layer engine tests, other ports) never present to a window. */
typedef struct ANativeWindow ANativeWindow;
#endif

/* Default logical dimensions, used as initial fb size before window is known
 * and as a fallback when no surface exists (e.g. testbed). The real fb is
 * resized to match the ANativeWindow on APP_CMD_INIT_WINDOW. */
#define DEFAULT_SCREEN_W 600
#define DEFAULT_SCREEN_H 800

typedef struct {
    uint32_t* pixels;        /* heap, w*h ABGR */
    int w, h;
    int dirty;
    int clip_active;
    int clip_x, clip_y, clip_w, clip_h;
} FrameBuffer;

int  fb_init(FrameBuffer* fb, int w, int h);
void fb_free(FrameBuffer* fb);
int  fb_resize(FrameBuffer* fb, int w, int h);  /* no-op if same size */

void fb_clear(FrameBuffer* fb, uint32_t color);
void fb_fill_rect(FrameBuffer* fb, int x, int y, int w, int h, uint32_t color);
void fb_stroke_rect(FrameBuffer* fb, int x, int y, int w, int h, uint32_t color);
void fb_draw_line(FrameBuffer* fb, int x1, int y1, int x2, int y2, uint32_t color);
void fb_draw_circle(FrameBuffer* fb, int cx, int cy, int r, uint32_t color);
void fb_fill_circle(FrameBuffer* fb, int cx, int cy, int r, uint32_t color);
void fb_set_pixel(FrameBuffer* fb, int x, int y, uint32_t color);
void fb_fill_polygon(FrameBuffer* fb, const int* pts, int npts, uint32_t color);
void fb_draw_line_thick(FrameBuffer* fb, int x1, int y1, int x2, int y2, int w, uint32_t color);
void fb_stroke_rect_thick(FrameBuffer* fb, int x, int y, int w, int h, int lw, uint32_t color);
void fb_draw_circle_thick(FrameBuffer* fb, int cx, int cy, int r, int lw, uint32_t color);
void fb_fill_round_rect(FrameBuffer* fb, int x, int y, int w, int h, int r, uint32_t color);
/* Blit an 8-bit grayscale buffer to fb, nearest-neighbor scaled, honoring
 * the active clip rect. dither: 0 = direct (luma -> ABGR with b=g=r=luma),
 * 1 = Atkinson dither to 1-bit (0/255),
 * 2 = 8x8 Bayer ordered dither. Bayer levels defaults to 2 and is normalized
 * to a power of two in [2, 256]. */
void fb_blit_luma(FrameBuffer* fb, const uint8_t* luma, int sw, int sh,
                  int dx, int dy, int dw, int dh, int dither, int dither_levels);
uint32_t color_from_hex(const char* hex);
void fb_draw_glyph(FrameBuffer* fb, unsigned char* bitmap, int bw, int bh, int x, int y, uint32_t color, float alpha_scale);
void fb_clip(FrameBuffer* fb, int x, int y, int w, int h);
void fb_unclip(FrameBuffer* fb);
void fb_present(FrameBuffer* fb, ANativeWindow* window);
int fb_save_png(FrameBuffer* fb, const char* path);

#endif
