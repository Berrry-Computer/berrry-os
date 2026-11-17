/* engine/wine/gps/gps_gles.h -- the GPU stream v2 executor on OpenGL ES 3
 * (Android, iOS) or desktop GL 3.3 core (the Mac test host). A port of
 * wine-assembly's lib/gpu-stream-webgl.js onto GpsBackendOps (gps_exec.h);
 * shaders come from gps_ir_glsl.c.
 *
 * Every call runs on the thread whose GL context is current (the host's GL
 * worker, gps_service.c): never main, never the JS thread. Without GL headers
 * (Kindle) it compiles to a stub and gps_gles_available() is 0.
 *
 * Caps: VS_IR (when the context has the uniforms), STENCIL, BORDER_LINEAR
 * (filtered in the shader). Not LOGIC_OP (destination-reading ops fail
 * UNSUPPORTED; CLEAR/SET/COPY_INVERTED/INVERT/NOOP work), not OCCLUSION,
 * not MIRRORONCE. COPY is
 * UNSUPPORTED as upstream's.
 *
 * PRESENT reads the presented rect back (gamma applied on the GPU when the
 * record names a table) and hands it to the present callback top-down RGBA:
 * the compositor places it over the guest window like any other frame. */
#ifndef GPS_GLES_H
#define GPS_GLES_H

#include "gps_exec.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct GpsGles GpsGles;

typedef struct {
    uint32_t surface;      /* PRESENT.surface: the guest hwnd */
    uint32_t stamp;
    int32_t dst_x, dst_y;  /* where in the window's client area */
    int w, h;
} GpsPresentInfo;

typedef void (*GpsPresentFn)(void* user, const GpsPresentInfo* info, const uint8_t* rgba_topdown);

int gps_gles_available(void);
/* Needs the GL context current. NULL when there is no usable GL. */
GpsGles* gps_gles_new(void);
void gps_gles_on_present(GpsGles* g, GpsPresentFn fn, void* user);
/* Back to the state a host's own GL code expects after a drain: default
 * framebuffer, no program/VAO/buffers, tests off. */
void gps_gles_unbind(GpsGles* g);
const char* gps_gles_renderer(GpsGles* g);

extern const GpsBackendOps gps_gles_ops;

#ifdef __cplusplus
}
#endif

#endif
