/* engine/wine/gps/gps_soft.h -- the GPU stream v2 executor in software.
 *
 * A CPU rasteriser for what the wine producers emit on a host without GL
 * (bare metal; any host with BERRRY_GPS=cpu): pretransformed (vs 0) triangle
 * draws with the pixel IR run by an interpreter -- the legacy ps_1_4 subset
 * Glide and D3DIM's fixed function lower to, and the core IR ALU/texld/texkill
 * ops. Z and W depth (D16/D24 quantised), alpha test, blend (all factors and
 * equations), colour mask, scissor, cull, the three fog modes, point/bilinear
 * sampling with wrap/mirror/clamp/border, a mip level per triangle, CLEAR,
 * READBACK and PRESENT with the gamma ramp. Portable C, no host code: the Mac
 * host runner tests it (tools/wine/test-gps.sh --soft).
 *
 * What it does not draw is skipped and counted, never an error the guest
 * sees: draws with a vertex shader (it advertises no GPS_CAP_VS_IR, so the
 * producers keep T&L on their side), cube maps, stencil (the test is
 * ignored), bump/oDepth shaders. Points and lines are drawn as 1-px quads.
 * COPY, occlusion fences and destination-reading logic ops fail UNSUPPORTED
 * exactly as on GL. */
#ifndef GPS_SOFT_H
#define GPS_SOFT_H

#include "gps_exec.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct GpsSoft GpsSoft;

GpsSoft* gps_soft_new(GpsPresentFn present, void* user);
/* Records skipped (counted, not drawn) and a one-line breakdown. */
void gps_soft_status(GpsSoft* s, uint32_t* skipped, char* info, size_t n);
/* Pixels shaded since creation (for draw-cost accounting). */
uint64_t gps_soft_pixels(const GpsSoft* s);

extern const GpsBackendOps gps_soft_ops;
/* BERRRY_GPS=cpu (gps_service.c). */
extern const GpsInlineBackend gps_soft_backend;

#ifdef __cplusplus
}
#endif

#endif
