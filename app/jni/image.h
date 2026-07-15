#ifndef IMAGE_H
#define IMAGE_H

#include "renderer.h"
#include <stddef.h>
#include <stdint.h>

void image_init(void);
void image_destroy(void);

/* Draw image at (dst_x, dst_y) scaled to fit (dst_w, dst_h) with aspect ratio preserved.
   Returns 1 on success, 0 on failure. */
int image_draw(FrameBuffer* fb, const char* path, int dst_x, int dst_y, int dst_w, int dst_h);
int image_draw_dither(FrameBuffer* fb, const char* path, int dst_x, int dst_y, int dst_w, int dst_h, int dither);
int image_draw_dither_levels(FrameBuffer* fb, const char* path, int dst_x, int dst_y, int dst_w, int dst_h, int dither, int dither_levels);

/* Get image dimensions without drawing. Returns 1 on success. */
int image_info(const char* path, int* out_w, int* out_h);
int image_pixels(const char* path, const char* format, int* out_w, int* out_h, uint8_t** out_data, size_t* out_len);

/* Evict a specific image from cache */
void image_evict(const char* path);

#endif
