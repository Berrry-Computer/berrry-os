/* engine/wine/gps/gps_exec.h -- GPU stream v2 consumer (docs/berrry-wine.md,
 * "GL / D3D path"; upstream docs/gpu-stream-v2.md).
 *
 * gps_exec.c is the portable half: it walks a GpsRing straight out of wasm
 * memory (8-byte records, WRAP), merges a device's rings by seq, checks every
 * record against the contract (lib/gpu-stream.js's buildRecord, arena range
 * checks and NullExecutor: lifetimes, layouts, raster, draw assembly),
 * publishes read_pos / arena_tail / done_seq / completion slots / error, and
 * writes the consumer capability block before the first record. A backend
 * (gps_gles.c) then runs the record on a GPU; without one it is the null
 * executor, which counts and hashes exactly as upstream's NullExecutor does
 * (FNV-1a over each record, then its arena inputs) and zeroes READBACK and
 * occlusion results.
 *
 * Nothing here touches GL or threads: gps_service.c owns the kick and the
 * hand-off to the host's GL thread. */
#ifndef GPS_EXEC_H
#define GPS_EXEC_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define GPS_OP_COUNT 34

typedef struct GpsRec {
    uint16_t op, flags;
    uint32_t size, seq;
    const uint8_t* raw;        /* the record, size bytes */
    const uint8_t* p;          /* payload (after the 12-byte header) */
    uint32_t plen;
    const uint8_t* tail;       /* bytes after the op's fixed layout */
    uint32_t tail_len;
    int nrefs;                 /* arena ranges, resolved and range-checked */
    struct { uint32_t pos, len; int input; uint8_t* ptr; } refs[2];
} GpsRec;

typedef struct {
    uint32_t flags, max_texture, max_samplers, max_aniso, formats;
} GpsCaps;

/* What a GPU backend implements. execute returns 0, or a GPS_ERR_* code with
 * a message in err. The core has already validated the record. */
typedef struct {
    void (*caps)(void* b, GpsCaps* out);
    int (*execute)(void* b, const GpsRec* r, char* err, size_t errlen);
    void (*destroy)(void* b);       /* drop every resource (CLOSE / teardown) */
} GpsBackendOps;

typedef struct {
    uint32_t records, draws, vertices, presents, readbacks, uploads;
    uint64_t bytes, upload_bytes;
    uint32_t hash;                  /* FNV-1a, upstream NullExecutor's */
    uint32_t counts[GPS_OP_COUNT];
    uint32_t errors;
    uint64_t op_us[GPS_OP_COUNT];   /* backend time per op (wall clock) */
} GpsStats;

/* A PRESENT handed to the host: the presented rect, top-down RGBA. */
typedef struct {
    uint32_t surface;      /* PRESENT.surface: the guest hwnd */
    uint32_t stamp;
    int32_t dst_x, dst_y;  /* where in the window's client area */
    int w, h;
} GpsPresentInfo;

typedef void (*GpsPresentFn)(void* user, const GpsPresentInfo* info, const uint8_t* rgba_topdown);

/* An executor that runs inline on the kicking thread, with no GL thread
 * (gps_service.c mode "inline"): the software rasteriser (gps_soft.c) or a
 * host GPU driven from the guest's own thread (bare metal: virgl, Voodoo).
 * BERRRY_GPS=<name> selects it. */
typedef struct {
    const char* name;
    /* NULL when the device is unusable (the kick then answers 0). */
    void* (*create)(GpsPresentFn present, void* user);
    const GpsBackendOps* ops;
    /* Optional: records the backend skipped (could not draw, counted, no
     * error) and a short status line. */
    void (*status)(void* b, uint32_t* skipped, char* info, size_t n);
} GpsInlineBackend;

typedef struct GpsExec GpsExec;

/* ops NULL = the null executor. */
GpsExec* gps_exec_new(const GpsBackendOps* ops, void* backend);
void gps_exec_free(GpsExec* x);     /* also destroys the backend */

/* Execute every record published on the device's rings when the call starts,
 * merged by seq. mem/mem_bytes: wasm linear memory; rings: GpsRing header
 * addresses. Returns records executed, or -1 when a record failed (the ring's
 * error_seq/error_code are stored; gps_exec_error() says why). */
int gps_exec_drain(GpsExec* x, uint8_t* mem, uint64_t mem_bytes, const uint32_t* rings, int nrings);

/* Replay an upstream --gpu-stream-dump ('GPSD' v1). Returns records executed,
 * or -1 (gps_exec_error()). */
int gps_exec_replay(GpsExec* x, const uint8_t* dump, size_t len);

const GpsStats* gps_exec_stats(const GpsExec* x);
/* Called after every record executed (tests: gps-replay saves READBACKs). */
typedef void (*GpsRecordFn)(void* user, const GpsRec* r);
void gps_exec_on_record(GpsExec* x, GpsRecordFn fn, void* user);
const char* gps_exec_error(const GpsExec* x);
int gps_exec_failed(const GpsExec* x);

/* ---- helpers shared with backends ---- */
static inline uint32_t gps_rd8(const uint8_t* p, uint32_t o) { return p[o]; }
static inline uint32_t gps_rd16(const uint8_t* p, uint32_t o) { return (uint32_t)p[o] | ((uint32_t)p[o + 1] << 8); }
static inline uint32_t gps_rd32(const uint8_t* p, uint32_t o) {
    return (uint32_t)p[o] | ((uint32_t)p[o + 1] << 8) | ((uint32_t)p[o + 2] << 16) | ((uint32_t)p[o + 3] << 24);
}
static inline float gps_rdf(const uint8_t* p, uint32_t o) {
    union { uint32_t u; float f; } v; v.u = gps_rd32(p, o); return v.f;
}

/* Primitive assembly of a DRAW/DRAW_UP (lib/gpu-stream.js assemble): strips
 * become lists, indices are checked against vcount. *kind 1 points, 2 lines,
 * 3 triangles. Returns a malloc'd index list (*n entries), or NULL with err. */
uint32_t* gps_assemble(const uint8_t* draw, const uint8_t* index_bytes, int* kind, uint32_t* n,
                       char* err, size_t errlen);

/* Validated layout element (lib/gpu-stream.js validateLayout). */
typedef struct { uint8_t usage, index, type, size; uint16_t offset; } GpsElem;
typedef struct {
    uint32_t stride;
    int count, programmable, pos;   /* pos: index of POSITIONT0, -1 none */
    GpsElem e[16];
} GpsLayoutInfo;
int gps_layout_parse(const GpsRec* r, GpsLayoutInfo* out, char* err, size_t errlen);

#ifdef __cplusplus
}
#endif

#endif
