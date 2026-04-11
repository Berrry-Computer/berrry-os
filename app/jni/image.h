#ifndef IMAGE_H
#define IMAGE_H

#include "renderer.h"

void image_init(void);
void image_destroy(void);

/* Draw image at (dst_x, dst_y) scaled to fit (dst_w, dst_h) with aspect ratio preserved.
   Returns 1 on success, 0 on failure. */
int image_draw(FrameBuffer* fb, const char* path, int dst_x, int dst_y, int dst_w, int dst_h);

/* Get image dimensions without drawing. Returns 1 on success. */
int image_info(const char* path, int* out_w, int* out_h);

/* Evict a specific image from cache */
void image_evict(const char* path);

#endif
