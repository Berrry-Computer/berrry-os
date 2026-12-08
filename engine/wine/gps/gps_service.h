/* engine/wine/gps/gps_service.h -- gpu_stream_kick for the wasm2c guest.
 *
 * The guest's host.gpu_stream_kick(ring, mode) lands here from whichever
 * thread runs guest code (the JS thread for a single-threaded guest, a guest
 * worker otherwise). Records are executed on the host's GL thread through
 * BerrryHost.gl_worker_post: the kick only posts a drain (coalesced per
 * device) and, for SYNC/CLOSE, waits up to 30 s for it. The kicking thread
 * never touches GL and the GL thread never touches JS, so a guest blocked in
 * SYNC on the JS thread cannot deadlock against the compositor -- the post is
 * the mailbox.
 *
 *   no poster (Kindle, a host without GL), BERRRY_GPS=0  -> kick returns 0:
 *       D3DIM / OpenGL keep their software paths, Glide has none.
 *   BERRRY_GPS=null  -> the null executor, inline on the kicking thread
 *       (validates and counts; draws nothing). Tests, and the guest-alone
 *       benchmark on bare metal.
 *   BERRRY_GPS=cpu   -> the software rasteriser (gps_soft.c), inline.
 *   BERRRY_GPS=<name> of a backend the host added (gps_service_add_backend:
 *       bare metal's virgl and Voodoo), inline.
 *   BERRRY_GPS=gl, or unset with a poster -> the GL thread.
 *
 * An inline backend runs records on the kicking thread with no GL thread
 * and no SYNC wait: what it costs is the guest's time (busy_us says how much).
 *
 * A device is the set of rings sharing a seq_counter; CLOSE drains it,
 * destroys its executor on the GL thread and forgets its rings (the guest
 * resets and reuses the ring entry next).
 *
 * PRESENT frames land in a per-surface store the compositor reads from the
 * JS thread (gps_service_frames / gps_service_blit). */
#ifndef GPS_SERVICE_H
#define GPS_SERVICE_H

#include <stddef.h>
#include <stdint.h>

#include "gps_exec.h"

#define GPS_STATS_OPS 34   /* = GPS_OP_COUNT (gps_exec.h) */

#ifdef __cplusplus
extern "C" {
#endif

typedef void (*GpsPostFn)(void (*fn)(void* arg), void* arg);

/* Before the guest runs: post = the host's gl_worker_post (or NULL). */
void gps_service_configure(GpsPostFn post);
/* An inline backend BERRRY_GPS can name (at most 4; the pointer is kept).
 * "cpu" (gps_soft.c) is built in. */
void gps_service_add_backend(const GpsInlineBackend* b);
/* GpsRing header address `ring` in mem. mode GPS_KICK_*. */
uint32_t gps_service_kick(uint8_t* mem, uint64_t mem_bytes, uint32_t ring, uint32_t mode);
/* 1 when kicks run (an executor, or BERRRY_GPS=null), 0 when they are refused. */
int gps_service_available(void);
/* Instance gone: destroy every device (waits for the GL thread). */
void gps_service_reset(void);

typedef struct {
    uint32_t surface, serial, stamp;
    int32_t dst_x, dst_y;
    int w, h;
} GpsFrameInfo;
/* Up to max newest frames (one per surface). Returns the count. */
int gps_service_frames(GpsFrameInfo* out, int max);
/* Bumped by every PRESENT: cheap "anything new?" for the compositor. */
uint32_t gps_service_serial(void);
/* Copy the newest frame of surface onto dst (dw x dh RGBA) at (dx, dy),
 * clipped to (cx, cy, cw, ch) in dst. 1 when a frame was drawn. */
int gps_service_blit(uint32_t surface, uint8_t* dst, int dw, int dh, int dx, int dy, int cx, int cy, int cw, int ch);
/* Drop a surface's frame (the window closed / went back to GDI). */
void gps_service_forget(uint32_t surface);

/* Counters for env.wine.gpsStats(). */
typedef struct {
    uint32_t kicks, sync_kicks, drains, records, draws, presents, errors, devices, timeouts;
    /* Microseconds: the GL thread executing records, guests blocked in SYNC
     * kicks (where a slow frame's time goes). */
    uint64_t busy_us, sync_wait_us, upload_bytes;
    uint32_t counts[GPS_STATS_OPS];   /* records per op (gps_op_name) */
    uint64_t op_us[GPS_STATS_OPS];    /* GL time per op */
    uint32_t skipped;                 /* inline backend: records it could not draw */
    char backend[96];
    char info[96];                    /* inline backend's status line */
    char error[200];
} GpsServiceStats;
void gps_service_stats(GpsServiceStats* out);

#ifdef __cplusplus
}
#endif

#endif
