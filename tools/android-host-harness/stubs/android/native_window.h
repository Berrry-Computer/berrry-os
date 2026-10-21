#pragma once
#include <stdint.h>

typedef struct ANativeWindow ANativeWindow;   /* defined by harness.c */
typedef struct {
    int32_t width, height, stride, format;
    void *bits;
    uint32_t reserved[6];
} ANativeWindow_Buffer;
typedef struct { int32_t left, top, right, bottom; } ARect;
enum { WINDOW_FORMAT_RGBA_8888 = 1 };

int32_t ANativeWindow_getWidth(ANativeWindow *window);
int32_t ANativeWindow_getHeight(ANativeWindow *window);
int32_t ANativeWindow_setBuffersGeometry(ANativeWindow *window, int32_t w, int32_t h, int32_t format);
int32_t ANativeWindow_lock(ANativeWindow *window, ANativeWindow_Buffer *out, ARect *dirty);
int32_t ANativeWindow_unlockAndPost(ANativeWindow *window);
