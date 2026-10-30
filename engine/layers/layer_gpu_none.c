/* The GPU backend for hosts without GLES: there is never a GPU, so the engine
 * always composites in software (layer_cpu.c). Link this instead of
 * layer_gpu.c. The Android build does not use it. */
#include "layer_internal.h"

int layer_engine_gpu_attach(LayerEngine* e, struct ANativeWindow* window) {
    (void)e; (void)window;
    return 0;
}

void layer_engine_gpu_detach(LayerEngine* e) { (void)e; }
void layer_engine_gpu_stop(LayerEngine* e) { (void)e; }

int layer_engine_gpu_ready(const LayerEngine* e) { (void)e; return 0; }

int layer_engine_gpu_capture_and_present(LayerEngine* e, int64_t now_ms) {
    (void)e; (void)now_ms;
    return 0;
}

int layer_engine_gpu_animate_and_present(LayerEngine* e, int64_t now_ms) {
    (void)e; (void)now_ms;
    return 0;
}

int layer_engine_gpu_present_base(LayerEngine* e) { (void)e; return 0; }

int request_gpu_swipe_capture(LayerEngine* e) { (void)e; return 0; }

/* Without Android there is no logcat: diagnostics go to stderr. */
#include <stdarg.h>
void layer_log(char level, const char* fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    fprintf(stderr, "%c/VibeLayers: ", level);
    vfprintf(stderr, fmt, ap);
    fputc('\n', stderr);
    va_end(ap);
}
