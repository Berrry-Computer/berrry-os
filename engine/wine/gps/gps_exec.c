/* engine/wine/gps/gps_exec.c -- GPU stream v2 ring walk, contract checks and
 * the null executor. A port of wine-assembly's lib/gpu-stream.js (Ring,
 * Cursor, drain, buildRecord, arenaRefs, validateLayout, validateRaster,
 * assemble, NullExecutor, DumpReader) against engine/wine/gps/gps_layout.h,
 * which tools/wine/gen-gps-header.js generates from the pinned guest. See
 * gps_exec.h. */
#include "gps_exec.h"
#include "gps_layout.h"

#include <math.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>
#include <string.h>

#define REC GPS_SZ_RECORD
#define SLOT_COUNT 16
#define MAX_RINGS GPS_RING_MAX
#define FNV_OFFSET 0x811c9dc5u
#define FNV_PRIME 0x01000193u

/* id -> kind map (open addressing; ids are u32, 0 = empty). */
typedef struct {
    uint32_t id;
    uint8_t kind, filled, pos_layout, layout_ok;
} Res;

struct GpsExec {
    const GpsBackendOps* ops;
    void* backend;
    Res* res;
    uint32_t cap, used;           /* used counts live + tombstones */
    int occlusion;
    int failed;
    GpsStats st;
    char err[256];
    GpsRecordFn on_record;
    void* on_record_user;
};

void gps_exec_on_record(GpsExec* x, GpsRecordFn fn, void* user) { x->on_record = fn; x->on_record_user = user; }

static const uint8_t VTYPE_BYTES[5] = { 4, 8, 12, 16, 4 };

/* ---- errors ---- */

static int failf(GpsExec* x, int code, const char* fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(x->err, sizeof(x->err), fmt, ap);
    va_end(ap);
    return code;
}

/* ---- resource table ---- */

#define TOMB 0xffffffffu

static Res* res_find(GpsExec* x, uint32_t id) {
    if (!x->cap || id == 0 || id == TOMB) return NULL;
    uint32_t m = x->cap - 1, i = (id * 2654435761u) & m;
    for (uint32_t n = 0; n < x->cap; n++, i = (i + 1) & m) {
        if (x->res[i].id == id) return &x->res[i];
        if (x->res[i].id == 0) return NULL;
    }
    return NULL;
}

static int res_grow(GpsExec* x) {
    uint32_t ncap = x->cap ? x->cap * 2 : 256;
    Res* old = x->res;
    uint32_t ocap = x->cap;
    x->res = (Res*)calloc(ncap, sizeof(Res));
    if (!x->res) { x->res = old; return 0; }
    x->cap = ncap;
    x->used = 0;
    for (uint32_t i = 0; i < ocap; i++) {
        if (!old[i].id || old[i].id == TOMB) continue;
        uint32_t m = ncap - 1, j = (old[i].id * 2654435761u) & m;
        while (x->res[j].id) j = (j + 1) & m;
        x->res[j] = old[i];
        x->used++;
    }
    free(old);
    return 1;
}

static Res* res_add(GpsExec* x, uint32_t id, int kind) {
    if ((x->used + 1) * 2 > x->cap && !res_grow(x)) return NULL;
    uint32_t m = x->cap - 1, i = (id * 2654435761u) & m;
    while (x->res[i].id && x->res[i].id != TOMB) i = (i + 1) & m;
    if (x->res[i].id == 0) x->used++;
    memset(&x->res[i], 0, sizeof(Res));
    x->res[i].id = id;
    x->res[i].kind = (uint8_t)kind;
    return &x->res[i];
}

static void res_del(Res* r) { memset(r, 0, sizeof(*r)); r->id = TOMB; }

/* ---- lifecycle ---- */

GpsExec* gps_exec_new(const GpsBackendOps* ops, void* backend) {
    GpsExec* x = (GpsExec*)calloc(1, sizeof(GpsExec));
    if (!x) return NULL;
    x->ops = ops;
    x->backend = backend;
    x->st.hash = FNV_OFFSET;
    return x;
}

void gps_exec_free(GpsExec* x) {
    if (!x) return;
    if (x->ops && x->ops->destroy) x->ops->destroy(x->backend);
    free(x->res);
    free(x);
}

const GpsStats* gps_exec_stats(const GpsExec* x) { return &x->st; }
const char* gps_exec_error(const GpsExec* x) { return x->err; }
int gps_exec_failed(const GpsExec* x) { return x->failed; }

static void null_caps(GpsCaps* c) {
    c->flags = GPS_CAP_VS_IR | GPS_CAP_STENCIL | GPS_CAP_LOGIC_OP | GPS_CAP_OCCLUSION |
               GPS_CAP_BORDER_LINEAR | GPS_CAP_MIRRORONCE;
    c->max_texture = 16384;
    c->max_samplers = 16;
    c->max_aniso = 16;
    c->formats = (1u << GPS_FMT_A8B8G8R8) | (1u << GPS_FMT_D16) | (1u << GPS_FMT_D24S8);
}

/* ---- records ---- */

static uint32_t tail_needed(const GpsRec* r) {
    switch (r->op) {
    case GPS_OP_SHADER: return gps_rd32(r->p, GPS_O_SHADER_IR_BYTES);
    case GPS_OP_LAYOUT: return gps_rd32(r->p, GPS_O_LAYOUT_COUNT) * GPS_SZ_LAYOUT_ELEM;
    case GPS_OP_BIND: return gps_rd32(r->p, GPS_O_BIND_COUNT) * GPS_SZ_BIND_ENTRY;
    case GPS_OP_CONSTS: return gps_rd32(r->p, GPS_O_CONSTS_COUNT) * 16;
    default: return 0;
    }
}

/* Counts that overflow 32 bits are malformed, not huge. */
static int mul_ok(uint32_t a, uint32_t b, uint32_t* out) {
    uint64_t v = (uint64_t)a * b;
    if (v > 0xffffffffu) return 0;
    *out = (uint32_t)v;
    return 1;
}

static int arena_refs(GpsRec* r) {
    const uint8_t* p = r->p;
    uint32_t len;
    r->nrefs = 0;
    switch (r->op) {
    case GPS_OP_UPLOAD:
        if (gps_rd32(p, GPS_O_UPLOAD_BYTES)) {
            r->refs[0].pos = gps_rd32(p, GPS_O_UPLOAD_SRC);
            r->refs[0].len = gps_rd32(p, GPS_O_UPLOAD_BYTES);
            r->refs[0].input = 1;
            r->nrefs = 1;
        }
        break;
    case GPS_OP_DRAW_UP: {
        uint32_t vc = gps_rd32(p, GPS_O_DRAW_VCOUNT), stride = gps_rd32(p, GPS_O_DRAW_STRIDE);
        uint32_t isz = gps_rd8(p, GPS_O_DRAW_INDEX_SIZE), cnt = gps_rd32(p, GPS_O_DRAW_COUNT);
        if (!mul_ok(vc, stride, &len)) return 0;
        if (len) { r->refs[r->nrefs].pos = gps_rd32(p, GPS_O_DRAW_VOFF); r->refs[r->nrefs].len = len; r->refs[r->nrefs++].input = 1; }
        if (isz && cnt) {
            if (!mul_ok(cnt, isz, &len)) return 0;
            r->refs[r->nrefs].pos = gps_rd32(p, GPS_O_DRAW_IOFF); r->refs[r->nrefs].len = len; r->refs[r->nrefs++].input = 1;
        }
        break;
    }
    case GPS_OP_FENCE:
        if (gps_rd8(p, GPS_O_FENCE_KIND) == GPS_FENCEK_OCCLUSION_END) {
            r->refs[0].pos = gps_rd32(p, GPS_O_FENCE_DST); r->refs[0].len = 4; r->refs[0].input = 0; r->nrefs = 1;
        }
        break;
    case GPS_OP_READBACK:
        if (!mul_ok(gps_rd32(p, GPS_O_READBACK_PITCH), gps_rd32(p, GPS_O_READBACK_H), &len)) return 0;
        if (len) { r->refs[0].pos = gps_rd32(p, GPS_O_READBACK_DST); r->refs[0].len = len; r->refs[0].input = 0; r->nrefs = 1; }
        break;
    default: break;
    }
    return 1;
}

/* buildRecord: header + payload checks. raw points at the record. */
static int build_record(GpsExec* x, const uint8_t* raw, GpsRec* r) {
    memset(r, 0, sizeof(*r));
    r->op = (uint16_t)gps_rd16(raw, 0);
    r->flags = (uint16_t)gps_rd16(raw, 2);
    r->size = gps_rd32(raw, 4);
    r->seq = gps_rd32(raw, 8);
    r->raw = raw;
    uint32_t fixed = r->op == GPS_OP_WRAP ? 0 : gps_op_payload(r->op);
    if (!fixed) return failf(x, GPS_ERR_UNKNOWN_OP, "unknown op %u (seq %u)", r->op, r->seq);
    if (r->size < REC + fixed)
        return failf(x, GPS_ERR_MALFORMED, "%s seq %u: %u bytes < %u + %u", gps_op_name(r->op), r->seq, r->size, REC, fixed);
    r->p = raw + REC;
    r->plen = r->size - REC;
    r->tail = r->p + fixed;
    r->tail_len = r->plen - fixed;
    uint64_t need;
    switch (r->op) {   /* tail_needed in 64 bits: counts are guest data */
    case GPS_OP_SHADER: need = gps_rd32(r->p, GPS_O_SHADER_IR_BYTES); break;
    case GPS_OP_LAYOUT: need = (uint64_t)gps_rd32(r->p, GPS_O_LAYOUT_COUNT) * GPS_SZ_LAYOUT_ELEM; break;
    case GPS_OP_BIND: need = (uint64_t)gps_rd32(r->p, GPS_O_BIND_COUNT) * GPS_SZ_BIND_ENTRY; break;
    case GPS_OP_CONSTS: need = (uint64_t)gps_rd32(r->p, GPS_O_CONSTS_COUNT) * 16; break;
    default: need = tail_needed(r); break;
    }
    if (need > r->tail_len)
        return failf(x, GPS_ERR_MALFORMED, "%s seq %u: needs %llu trailing bytes, record has %u",
                     gps_op_name(r->op), r->seq, (unsigned long long)need, r->tail_len);
    if (!arena_refs(r)) return failf(x, GPS_ERR_MALFORMED, "%s seq %u: arena size overflows", gps_op_name(r->op), r->seq);
    return 0;
}

/* ---- contract checks (the null executor) ---- */

#define FAIL(...) return failf(x, GPS_ERR_EXECUTOR, __VA_ARGS__)

static int need_res(GpsExec* x, const GpsRec* r, uint32_t id, const char* what, unsigned kinds) {
    if (id == 0) return 0;
    Res* e = res_find(x, id);
    if (!e) FAIL("null executor: %s seq %u: %s %u was never created or was released", gps_op_name(r->op), r->seq, what, id);
    if (kinds && !(kinds & (1u << e->kind)))
        FAIL("null executor: %s seq %u: %s %u is kind %u", gps_op_name(r->op), r->seq, what, id, e->kind);
    return 0;
}

static int define_res(GpsExec* x, const GpsRec* r, uint32_t id, int kind, Res** out) {
    if (id == 0) FAIL("null executor: %s seq %u: id 0 is reserved for none", gps_op_name(r->op), r->seq);
    Res* prev = res_find(x, id);
    int fills = r->op != GPS_OP_CREATE && prev && prev->kind == kind && !prev->filled;
    if (prev && !fills) FAIL("null executor: %s seq %u: id %u is already live (kind %u)", gps_op_name(r->op), r->seq, id, prev->kind);
    Res* e = prev ? prev : res_add(x, id, kind);
    if (!e) FAIL("out of memory");
    if (r->op != GPS_OP_CREATE) e->filled = 1;
    if (out) *out = e;
    return 0;
}

int gps_layout_parse(const GpsRec* r, GpsLayoutInfo* L, char* err, size_t errlen) {
#define LFAIL(...) do { snprintf(err, errlen, __VA_ARGS__); return -1; } while (0)
    memset(L, 0, sizeof(*L));
    uint32_t stride = gps_rd32(r->p, GPS_O_LAYOUT_STRIDE), n = gps_rd32(r->p, GPS_O_LAYOUT_COUNT);
    L->stride = stride;
    L->pos = -1;
    if (!(stride >= 4 && stride <= 1024 && (stride & 3) == 0)) LFAIL("stride %u (4..1024, a multiple of 4)", stride);
    if (!n) LFAIL("no elements");
    if (n > 16) LFAIL("%u elements (at most 16)", n);
    int programmable = 1;
    for (uint32_t i = 0; i < n; i++)
        if (gps_rd8(r->tail, i * GPS_SZ_LAYOUT_ELEM + GPS_O_LAYOUT_ELEM_USAGE) == GPS_USAGE_POSITIONT) programmable = 0;
    L->programmable = programmable;
    for (uint32_t i = 0; i < n; i++) {
        const uint8_t* q = r->tail + i * GPS_SZ_LAYOUT_ELEM;
        uint32_t slot = q[GPS_O_LAYOUT_ELEM_SLOT], type = q[GPS_O_LAYOUT_ELEM_TYPE];
        uint32_t usage = q[GPS_O_LAYOUT_ELEM_USAGE], index = q[GPS_O_LAYOUT_ELEM_INDEX];
        uint32_t off = gps_rd16(q, GPS_O_LAYOUT_ELEM_OFFSET), pad = gps_rd16(q, GPS_O_LAYOUT_ELEM_PAD);
        if (slot != 0) LFAIL("element stream slot %u (only 0)", slot);
        if (type > 4) LFAIL("element type %u", type);
        uint32_t size = VTYPE_BYTES[type];
        if ((off & 3) || off + size > stride) LFAIL("element at %u+%u outside a %u-byte vertex or unaligned", off, size, stride);
        if (pad) LFAIL("element pad %u", pad);
        for (uint32_t j = 0; j < i; j++)
            if (L->e[j].usage == usage && L->e[j].index == index) LFAIL("usage %u index %u declared twice", usage, index);
        if (programmable) {
            if (usage > 13 || index > 15) LFAIL("usage %u index %u (D3DDECLUSAGE 0..13, index 0..15)", usage, index);
        } else if (usage == GPS_USAGE_POSITIONT) {
            if (index != 0 || type != GPS_VTYPE_FLOAT4) LFAIL("POSITIONT must be index 0, FLOAT4");
            L->pos = (int)i;
        } else if (usage == GPS_USAGE_COLOR) {
            if (index > 1) LFAIL("COLOR%u", index);
        } else if (usage == GPS_USAGE_TEXCOORD) {
            if (index > 7) LFAIL("TEXCOORD%u", index);
        } else LFAIL("usage %u", usage);
        L->e[i].usage = (uint8_t)usage; L->e[i].index = (uint8_t)index; L->e[i].type = (uint8_t)type;
        L->e[i].size = (uint8_t)size; L->e[i].offset = (uint16_t)off;
    }
    L->count = (int)n;
    return 0;
#undef LFAIL
}

static int range(uint32_t v, uint32_t lo, uint32_t hi) { return v >= lo && v <= hi; }

/* validateRaster. */
static int check_raster(GpsExec* x, const GpsRec* r) {
    const uint8_t* f = r->p;
    const char* n = "RASTER";
#define R8(k) gps_rd8(f, GPS_O_RASTER_##k)
#define RF(name, k, lo, hi) if (!range(R8(k), lo, hi)) FAIL("null executor: %s seq %u: %s %u", n, r->seq, name, R8(k))
    RF("depth_mode", DEPTH_MODE, 0, 2); RF("zfunc", ZFUNC, 1, 8); RF("zwrite", ZWRITE, 0, 1); RF("cull", CULL, 1, 3);
    RF("blend", BLEND, 0, 1); RF("alpha_func", ALPHA_FUNC, 1, 8); RF("colormask", COLORMASK, 0, 15);
    RF("fog_mode", FOG_MODE, 0, 3); RF("fog_flags", FOG_FLAGS, 0, 3); RF("fill", FILL, 1, 3); RF("linear", LINEAR, 0, 1);
    RF("stencil_enable", STENCIL_ENABLE, 0, 1); RF("two_sided", TWO_SIDED, 0, 1); RF("logic_op", LOGIC_OP, 0, 16);
    if (R8(LOGIC_OP) && R8(BLEND)) FAIL("null executor: RASTER seq %u: logic_op with blend 1", r->seq);
    if (R8(BLEND)) {
        RF("src_rgb", SRC_RGB, 1, 11); RF("dst_rgb", DST_RGB, 1, 11); RF("src_alpha", SRC_ALPHA, 1, 11); RF("dst_alpha", DST_ALPHA, 1, 11);
        RF("blend_op", BLEND_OP, 1, 5); RF("blend_op_alpha", BLEND_OP_ALPHA, 1, 5);
    }
    if (R8(STENCIL_ENABLE)) {
        RF("stencil_func", STENCIL_FUNC, 1, 8); RF("stencil_fail", STENCIL_FAIL, 1, 8);
        RF("stencil_zfail", STENCIL_ZFAIL, 1, 8); RF("stencil_pass", STENCIL_PASS, 1, 8);
        if (R8(TWO_SIDED)) {
            RF("ccw_func", CCW_FUNC, 1, 8); RF("ccw_fail", CCW_FAIL, 1, 8);
            RF("ccw_zfail", CCW_ZFAIL, 1, 8); RF("ccw_pass", CCW_PASS, 1, 8);
        }
    } else if (R8(TWO_SIDED)) FAIL("null executor: RASTER seq %u: two_sided without stencil_enable", r->seq);
    float zb = gps_rdf(f, GPS_O_RASTER_Z_BIAS), sb = gps_rdf(f, GPS_O_RASTER_SLOPE_BIAS);
    if (!isfinite(zb) || !isfinite(sb)) FAIL("null executor: RASTER seq %u: z_bias %g slope_bias %g", r->seq, zb, sb);
    if ((zb != 0 || sb != 0) && R8(DEPTH_MODE) != GPS_DEPTH_Z)
        FAIL("null executor: RASTER seq %u: z_bias/slope_bias apply to depth_mode 1 only", r->seq);
    int32_t db = (int32_t)gps_rd32(f, GPS_O_RASTER_DEPTH_BIAS);
    if (db > 65535 || db < -65535) FAIL("null executor: RASTER seq %u: depth_bias %d", r->seq, db);
    if (R8(FOG_MODE) == GPS_FOG_TABLE_W && !gps_rd32(f, GPS_O_RASTER_FOG_TABLE))
        FAIL("null executor: RASTER seq %u: table fog without a fog table", r->seq);
    int32_t sl = (int32_t)gps_rd32(f, GPS_O_RASTER_SCISSOR_LEFT), st = (int32_t)gps_rd32(f, GPS_O_RASTER_SCISSOR_TOP);
    int32_t sr = (int32_t)gps_rd32(f, GPS_O_RASTER_SCISSOR_RIGHT), sbm = (int32_t)gps_rd32(f, GPS_O_RASTER_SCISSOR_BOTTOM);
    if (sl < 0 || st < 0 || sr < sl || sbm < st) FAIL("null executor: RASTER seq %u: negative or inverted scissor", r->seq);
    /* w_far belongs to depth_mode 3 (the D3D W-buffer), behind GPS_CAP_WBUFFER, which is not advertised. */
    if (gps_rd32(f, GPS_O_RASTER_W_FAR)) FAIL("null executor: RASTER seq %u: w_far without a W-buffer", r->seq);
    /* The reserved tail, to the payload's end (its length moves as fields are added). */
    for (int o = GPS_O_RASTER_RESERVED; o + 4 <= (int)gps_op_payload(GPS_OP_RASTER); o += 4)
        if (gps_rd32(f, o)) FAIL("null executor: RASTER seq %u: reserved words are not zero", r->seq);
    return 0;
#undef RF
#undef R8
}

uint32_t* gps_assemble(const uint8_t* f, const uint8_t* ib, int* kind, uint32_t* out_n, char* err, size_t errlen) {
#define AFAIL(...) do { snprintf(err, errlen, __VA_ARGS__); free(src); return NULL; } while (0)
    uint32_t* src = NULL;
    uint32_t n = gps_rd32(f, GPS_O_DRAW_COUNT), isz = gps_rd8(f, GPS_O_DRAW_INDEX_SIZE);
    uint32_t vcount = gps_rd32(f, GPS_O_DRAW_VCOUNT), prim = gps_rd8(f, GPS_O_DRAW_PRIM);
    if (!(isz == 0 || isz == 2 || isz == 4)) AFAIL("index_size %u", isz);
    if (gps_rd16(f, GPS_O_DRAW_PAD2)) AFAIL("pad2 %u", gps_rd16(f, GPS_O_DRAW_PAD2));
    if (!n) AFAIL("count 0");
    if (n > (64u << 20)) AFAIL("count %u", n);
    src = (uint32_t*)malloc((size_t)n * 4);
    if (!src) AFAIL("out of memory");
    if (isz == 0) {
        if (vcount != n) AFAIL("vcount %u differs from count %u in a non-indexed draw", vcount, n);
        for (uint32_t i = 0; i < n; i++) src[i] = i;
    } else {
        if (vcount < 1) AFAIL("indexed draw with vcount %u", vcount);
        for (uint32_t i = 0; i < n; i++) {
            uint32_t v = isz == 2 ? gps_rd16(ib, i * 2) : gps_rd32(ib, i * 4);
            if (v >= vcount) AFAIL("index %u at %u >= vcount %u", v, i, vcount);
            src[i] = v;
        }
    }
    switch (prim) {
    case GPS_PRIM_POINTLIST: *kind = 1; *out_n = n; return src;
    case GPS_PRIM_LINELIST:
        if (n % 2) AFAIL("%u vertices is not a line list", n);
        *kind = 2; *out_n = n; return src;
    case GPS_PRIM_LINESTRIP: {
        if (n < 2) AFAIL("%u vertices is not a line strip", n);
        uint32_t* idx = (uint32_t*)malloc((size_t)(n - 1) * 2 * 4);
        if (!idx) AFAIL("out of memory");
        for (uint32_t i = 0; i + 1 < n; i++) { idx[i * 2] = src[i]; idx[i * 2 + 1] = src[i + 1]; }
        free(src);
        *kind = 2; *out_n = (n - 1) * 2; return idx;
    }
    case GPS_PRIM_TRIANGLELIST:
        if (n % 3) AFAIL("%u vertices is not a triangle list", n);
        *kind = 3; *out_n = n; return src;
    case GPS_PRIM_TRIANGLESTRIP: {
        if (n < 3) AFAIL("%u vertices is not a triangle strip", n);
        uint32_t* idx = (uint32_t*)malloc((size_t)(n - 2) * 3 * 4);
        if (!idx) AFAIL("out of memory");
        for (uint32_t i = 0; i + 2 < n; i++) {
            uint32_t odd = i & 1;
            idx[i * 3] = src[odd ? i + 1 : i]; idx[i * 3 + 1] = src[odd ? i : i + 1]; idx[i * 3 + 2] = src[i + 2];
        }
        free(src);
        *kind = 3; *out_n = (n - 2) * 3; return idx;
    }
    default: AFAIL("prim %u (1..5; producers lower fans to indexed lists)", prim);
    }
#undef AFAIL
}

#define K(k) (1u << GPS_KIND_##k)

static int null_execute(GpsExec* x, const GpsRec* r) {
    const uint8_t* f = r->p;
    const char* nm = gps_op_name(r->op);
    char e[200];
    Res* d;
    switch (r->op) {
    case GPS_OP_CREATE:
        return define_res(x, r, gps_rd32(f, GPS_O_CREATE_ID), gps_rd8(f, GPS_O_CREATE_KIND), NULL);
    case GPS_OP_RELEASE: {
        Res* q = res_find(x, gps_rd32(f, GPS_O_RELEASE_ID));
        if (!q) FAIL("null executor: RELEASE seq %u: release of id %u that is not live", r->seq, gps_rd32(f, GPS_O_RELEASE_ID));
        res_del(q);
        return 0;
    }
    case GPS_OP_UPLOAD:
        if (!gps_rd32(f, GPS_O_UPLOAD_ID)) FAIL("null executor: UPLOAD seq %u: upload to id 0", r->seq);
        return need_res(x, r, gps_rd32(f, GPS_O_UPLOAD_ID), "upload target", 0);
    case GPS_OP_SHADER:
        return define_res(x, r, gps_rd32(f, GPS_O_SHADER_ID), GPS_KIND_SHADER, NULL);
    case GPS_OP_LAYOUT: {
        int rc = define_res(x, r, gps_rd32(f, GPS_O_LAYOUT_ID), GPS_KIND_LAYOUT, &d);
        if (rc) return rc;
        GpsLayoutInfo L;
        if (gps_layout_parse(r, &L, e, sizeof(e))) FAIL("null executor: LAYOUT seq %u: %s", r->seq, e);
        d->layout_ok = 1;
        d->pos_layout = L.pos >= 0;
        return 0;
    }
    case GPS_OP_SAMPLER: {
        int rc = define_res(x, r, gps_rd32(f, GPS_O_SAMPLER_ID), GPS_KIND_SAMPLER, NULL);
        if (rc) return rc;
        uint32_t u = gps_rd8(f, GPS_O_SAMPLER_ADDRESS_U), v = gps_rd8(f, GPS_O_SAMPLER_ADDRESS_V), w = gps_rd8(f, GPS_O_SAMPLER_ADDRESS_W);
        if (!range(u, 1, 5) || !range(v, 1, 5) || (w && !range(w, 1, 5))) FAIL("null executor: SAMPLER seq %u: address %u/%u/%u", r->seq, u, v, w);
        uint32_t mn = gps_rd8(f, GPS_O_SAMPLER_MIN), mg = gps_rd8(f, GPS_O_SAMPLER_MAG), mp = gps_rd8(f, GPS_O_SAMPLER_MIP);
        if (!range(mn, 1, 2) || !range(mg, 1, 2) || mp > 2) FAIL("null executor: SAMPLER seq %u: filter %u/%u/%u", r->seq, mn, mg, mp);
        if (!isfinite(gps_rdf(f, GPS_O_SAMPLER_LOD_BIAS))) FAIL("null executor: SAMPLER seq %u: lod_bias", r->seq);
        return 0;
    }
    case GPS_OP_TARGETS: {
        int rc = need_res(x, r, gps_rd32(f, GPS_O_TARGETS_COLOR), "color target", K(RT));
        return rc ? rc : need_res(x, r, gps_rd32(f, GPS_O_TARGETS_DEPTH), "depth target", K(DS));
    }
    case GPS_OP_VIEWPORT: {
        float a = gps_rdf(f, GPS_O_VIEWPORT_ZMIN), b = gps_rdf(f, GPS_O_VIEWPORT_ZMAX);
        if (!(isfinite(a) && isfinite(b) && a >= 0 && a <= b && b <= 1)) FAIL("null executor: VIEWPORT seq %u: z range %g..%g", r->seq, a, b);
        return 0;
    }
    case GPS_OP_RASTER: {
        int rc = check_raster(x, r);
        return rc ? rc : need_res(x, r, gps_rd32(f, GPS_O_RASTER_FOG_TABLE), "fog table", K(TEX2D));
    }
    case GPS_OP_BIND: {
        uint32_t n = gps_rd32(f, GPS_O_BIND_COUNT);
        for (uint32_t i = 0; i < n; i++) {
            const uint8_t* q = r->tail + i * GPS_SZ_BIND_ENTRY;
            int rc = need_res(x, r, gps_rd32(q, GPS_O_BIND_ENTRY_TEXTURE), "slot texture", K(TEX2D) | K(CUBE) | K(RT));
            if (!rc) rc = need_res(x, r, gps_rd32(q, GPS_O_BIND_ENTRY_SAMPLER), "slot sampler", K(SAMPLER));
            if (rc) return rc;
        }
        return 0;
    }
    case GPS_OP_CONSTS: return 0;
    case GPS_OP_DRAW:
    case GPS_OP_DRAW_UP: {
        uint32_t vs = gps_rd32(f, GPS_O_DRAW_VS), lay = gps_rd32(f, GPS_O_DRAW_LAYOUT);
        int rc = need_res(x, r, vs, "vs", K(SHADER));
        if (!rc) rc = need_res(x, r, gps_rd32(f, GPS_O_DRAW_PS), "ps", K(SHADER));
        if (!rc) rc = need_res(x, r, lay, "layout", K(LAYOUT));
        if (rc) return rc;
        Res* L = lay ? res_find(x, lay) : NULL;
        if (L && L->layout_ok) {
            if (vs == 0 && !L->pos_layout) FAIL("null executor: %s seq %u: layout %u has no POSITIONT (vs 0 draws are pretransformed)", nm, r->seq, lay);
            if (vs != 0 && L->pos_layout) FAIL("null executor: %s seq %u: layout %u has POSITIONT but vs %u is a vertex shader", nm, r->seq, lay, vs);
        }
        if (r->op == GPS_OP_DRAW) {
            if (!gps_rd32(f, GPS_O_DRAW_VBUF)) FAIL("null executor: DRAW seq %u: DRAW without a vertex buffer", r->seq);
            if ((rc = need_res(x, r, gps_rd32(f, GPS_O_DRAW_VBUF), "vbuf", 0))) return rc;
        } else {
            if (gps_rd32(f, GPS_O_DRAW_VBUF)) FAIL("null executor: DRAW_UP seq %u: DRAW_UP names vbuf %u (must be 0)", r->seq, gps_rd32(f, GPS_O_DRAW_VBUF));
            if (gps_rd32(f, GPS_O_DRAW_IBUF)) FAIL("null executor: DRAW_UP seq %u: DRAW_UP names ibuf %u (must be 0)", r->seq, gps_rd32(f, GPS_O_DRAW_IBUF));
            if (lay && (!L || !L->layout_ok)) FAIL("null executor: DRAW_UP seq %u: layout %u was never defined", r->seq, lay);
            int kind; uint32_t n;
            const uint8_t* ib = gps_rd8(f, GPS_O_DRAW_INDEX_SIZE) ? r->refs[r->nrefs - 1].ptr : NULL;
            uint32_t* idx = gps_assemble(f, ib, &kind, &n, e, sizeof(e));
            if (!idx) FAIL("null executor: DRAW_UP seq %u: %s", r->seq, e);
            free(idx);
        }
        if ((rc = need_res(x, r, gps_rd32(f, GPS_O_DRAW_IBUF), "ibuf", 0))) return rc;
        x->st.draws++;
        x->st.vertices += gps_rd32(f, GPS_O_DRAW_COUNT);
        return 0;
    }
    case GPS_OP_CLEAR: return 0;
    case GPS_OP_COPY: {
        int rc = need_res(x, r, gps_rd32(f, GPS_O_COPY_SRC), "copy src", 0);
        return rc ? rc : need_res(x, r, gps_rd32(f, GPS_O_COPY_DST), "copy dst", 0);
    }
    case GPS_OP_FENCE: {
        uint32_t kind = gps_rd8(f, GPS_O_FENCE_KIND);
        if (kind == GPS_FENCEK_OCCLUSION_BEGIN) {
            if (x->occlusion) FAIL("null executor: FENCE seq %u: occlusion BEGIN while one is open", r->seq);
            x->occlusion = 1;
        } else if (kind == GPS_FENCEK_OCCLUSION_END) {
            if (!x->occlusion) FAIL("null executor: FENCE seq %u: occlusion END without a BEGIN", r->seq);
            x->occlusion = 0;
            if (!x->ops) memset(r->refs[0].ptr, 0, 4);
        } else if (kind != GPS_FENCEK_FENCE) FAIL("null executor: FENCE seq %u: fence kind %u", r->seq, kind);
        return 0;
    }
    case GPS_OP_READBACK: {
        int rc = need_res(x, r, gps_rd32(f, GPS_O_READBACK_RT), "readback rt", K(RT));
        if (rc) return rc;
        if (gps_rd32(f, GPS_O_READBACK_FMT) != GPS_FMT_A8B8G8R8) FAIL("null executor: READBACK seq %u: readback fmt %u (only A8B8G8R8)", r->seq, gps_rd32(f, GPS_O_READBACK_FMT));
        if (gps_rd32(f, GPS_O_READBACK_PITCH) < gps_rd32(f, GPS_O_READBACK_W) * 4) FAIL("null executor: READBACK seq %u: pitch too small", r->seq);
        if (!x->ops && r->nrefs) memset(r->refs[0].ptr, 0, r->refs[0].len);
        x->st.readbacks++;
        return 0;
    }
    case GPS_OP_PRESENT: {
        int rc = need_res(x, r, gps_rd32(f, GPS_O_PRESENT_RT), "present rt", 0);
        if (!rc) rc = need_res(x, r, gps_rd32(f, GPS_O_PRESENT_GAMMA), "gamma table", 0);
        if (!rc) x->st.presents++;
        return rc;
    }
    case GPS_OP_MARK: return 0;
    default: return failf(x, GPS_ERR_UNKNOWN_OP, "null executor: unknown op %u", r->op);
    }
}

static uint32_t fnv1a(uint32_t h, const uint8_t* b, uint32_t n) {
    for (uint32_t i = 0; i < n; i++) h = (h ^ b[i]) * FNV_PRIME;
    return h;
}

/* Validate, run on the backend, count. Returns 0 or a GPS_ERR_*. */
static int execute(GpsExec* x, GpsRec* r) {
    int rc = null_execute(x, r);
    if (rc) return rc;
    if (r->op == GPS_OP_UPLOAD) { x->st.uploads++; x->st.upload_bytes += gps_rd32(r->p, GPS_O_UPLOAD_BYTES); }
    if (x->ops) {
        char e[220] = {0};
        struct timespec t0, t1;
        clock_gettime(CLOCK_MONOTONIC, &t0);
        rc = x->ops->execute(x->backend, r, e, sizeof(e));
        clock_gettime(CLOCK_MONOTONIC, &t1);
        if (r->op < GPS_OP_COUNT)
            x->st.op_us[r->op] += (uint64_t)((t1.tv_sec - t0.tv_sec) * 1000000 + (t1.tv_nsec - t0.tv_nsec) / 1000);
        if (rc) return failf(x, rc, "%s seq %u: %s", gps_op_name(r->op), r->seq, e[0] ? e : "backend failed");
    }
    if (r->op < GPS_OP_COUNT) x->st.counts[r->op]++;
    x->st.records++;
    x->st.bytes += r->size;
    uint32_t h = fnv1a(x->st.hash, r->raw, r->size);
    for (int i = 0; i < r->nrefs; i++) if (r->refs[i].input) h = fnv1a(h, r->refs[i].ptr, r->refs[i].len);
    x->st.hash = h;
    if (x->on_record) x->on_record(x->on_record_user, r);
    return 0;
}

/* ---- ring drain ---- */

static inline uint32_t* hw(uint8_t* mem, uint32_t h, uint32_t off) { return (uint32_t*)(mem + h + off); }
static inline uint32_t ld(uint8_t* mem, uint32_t h, uint32_t off) { return __atomic_load_n(hw(mem, h, off), __ATOMIC_ACQUIRE); }
static inline void st(uint8_t* mem, uint32_t h, uint32_t off, uint32_t v) { __atomic_store_n(hw(mem, h, off), v, __ATOMIC_RELEASE); }

typedef struct {
    uint32_t h, ring_bytes, arena_bytes, ring_data, arena_data;
    uint32_t pos, end;
    int has_head;
    uint32_t head_seq, head_addr, head_padded;
} Cursor;

static int seq_before(uint32_t a, uint32_t b) { return (int32_t)(a - b) < 0; }
static int pow2(uint32_t n) { return n && !(n & (n - 1)); }

static int cursor_open(GpsExec* x, Cursor* c, uint8_t* mem, uint64_t mem_bytes, uint32_t h) {
    memset(c, 0, sizeof(*c));
    c->h = h;
    if ((h & 3) || (uint64_t)h + GPS_SZ_RING > mem_bytes) return failf(x, GPS_ERR_MALFORMED, "ring header 0x%x outside memory", h);
    if (ld(mem, h, GPS_O_RING_MAGIC) != (uint32_t)GPS_MAGIC) return failf(x, GPS_ERR_MALFORMED, "ring 0x%x: bad magic", h);
    uint32_t ver = gps_rd16(mem + h, GPS_O_RING_VERSION);
    if (ver != GPS_VERSION) return failf(x, GPS_ERR_MALFORMED, "ring 0x%x: version %u, this consumer speaks %u", h, ver, GPS_VERSION);
    c->ring_bytes = ld(mem, h, GPS_O_RING_RING_BYTES);
    c->arena_bytes = ld(mem, h, GPS_O_RING_ARENA_BYTES);
    c->ring_data = ld(mem, h, GPS_O_RING_RING_DATA);
    c->arena_data = ld(mem, h, GPS_O_RING_ARENA_DATA);
    if (!pow2(c->ring_bytes) || !pow2(c->arena_bytes)) return failf(x, GPS_ERR_MALFORMED, "ring 0x%x: sizes not powers of two", h);
    if (c->ring_data & 7) return failf(x, GPS_ERR_MALFORMED, "ring 0x%x: ring_data not 8-aligned", h);
    if ((uint64_t)c->ring_data + c->ring_bytes > mem_bytes || (uint64_t)c->arena_data + c->arena_bytes > mem_bytes)
        return failf(x, GPS_ERR_MALFORMED, "ring 0x%x: data outside memory", h);
    uint32_t ec = ld(mem, h, GPS_O_RING_ERROR_CODE);
    if (ec) return failf(x, (int)ec, "ring 0x%x already failed (error %u at seq %u)", h, ec, ld(mem, h, GPS_O_RING_ERROR_SEQ));
    c->pos = ld(mem, h, GPS_O_RING_READ_POS);
    c->end = ld(mem, h, GPS_O_RING_WRITE_POS);
    if (c->end - c->pos > c->ring_bytes) return failf(x, GPS_ERR_MALFORMED, "ring 0x%x: write_pos %u is more than ring_bytes past read_pos %u", h, c->end, c->pos);
    return 0;
}

/* Next record header (skipping WRAPs), 0 = caught up, 1 = has head, <0 err. */
static int cursor_peek(GpsExec* x, Cursor* c, uint8_t* mem, uint32_t* err_seq) {
    if (c->has_head) return 1;
    while (c->pos != c->end) {
        uint32_t phys = c->pos & (c->ring_bytes - 1), left = c->ring_bytes - phys, avail = c->end - c->pos;
        if (avail < 8) return -failf(x, GPS_ERR_MALFORMED, "ring: %u published bytes is less than a record header", avail);
        uint32_t a = c->ring_data + phys;
        uint32_t op = gps_rd16(mem, a), bytes = gps_rd32(mem, a + 4);
        if (op == GPS_OP_WRAP) {
            if (bytes != left) return -failf(x, GPS_ERR_MALFORMED, "WRAP at phys %u says %u bytes, %u remain to the end", phys, bytes, left);
            if (bytes > avail) return -failf(x, GPS_ERR_MALFORMED, "WRAP extends past write_pos");
            c->pos += bytes;
            st(mem, c->h, GPS_O_RING_READ_POS, c->pos);
            continue;
        }
        uint32_t seq = left >= 12 ? gps_rd32(mem, a + 8) : 0;
        *err_seq = seq;
        if (bytes < REC) return -failf(x, GPS_ERR_MALFORMED, "record at phys %u: %u bytes < %u-byte header", phys, bytes, REC);
        uint32_t padded = (bytes + 7) & ~7u;
        if (padded < bytes || padded > left) return -failf(x, GPS_ERR_MALFORMED, "record seq %u (%u bytes) crosses the end of the ring", seq, padded);
        if (padded > avail) return -failf(x, GPS_ERR_MALFORMED, "record seq %u extends past write_pos", seq);
        c->has_head = 1;
        c->head_seq = seq;
        c->head_addr = a;
        c->head_padded = padded;
        return 1;
    }
    return 0;
}

static void ring_fail(uint8_t* mem, uint32_t h, uint32_t seq, int code) {
    st(mem, h, GPS_O_RING_ERROR_SEQ, seq);
    st(mem, h, GPS_O_RING_ERROR_CODE, (uint32_t)code);
}

int gps_exec_drain(GpsExec* x, uint8_t* mem, uint64_t mem_bytes, const uint32_t* rings, int nrings) {
    Cursor cur[MAX_RINGS];
    int done = 0;
    if (nrings > MAX_RINGS) nrings = MAX_RINGS;
    if (x->failed) return -1;
    for (int i = 0; i < nrings; i++) {
        int rc = cursor_open(x, &cur[i], mem, mem_bytes, rings[i]);
        if (rc) {
            /* A ring that already failed keeps its first error. */
            if (!ld(mem, rings[i], GPS_O_RING_ERROR_CODE) && (uint64_t)rings[i] + GPS_SZ_RING <= mem_bytes)
                ring_fail(mem, rings[i], 0, rc);
            x->failed = 1;
            return -1;
        }
    }
    /* The consumer's capability block goes in before its first record. */
    for (int i = 0; i < nrings; i++) {
        if (ld(mem, rings[i], GPS_O_RING_CAPS_FLAGS) & GPS_CAP_VALID) continue;
        GpsCaps c;
        memset(&c, 0, sizeof(c));
        if (x->ops && x->ops->caps) x->ops->caps(x->backend, &c); else null_caps(&c);
        st(mem, rings[i], GPS_O_RING_CAPS_MAX_TEXTURE, c.max_texture);
        st(mem, rings[i], GPS_O_RING_CAPS_MAX_SAMPLERS, c.max_samplers);
        st(mem, rings[i], GPS_O_RING_CAPS_MAX_ANISO, c.max_aniso);
        st(mem, rings[i], GPS_O_RING_CAPS_FORMATS, c.formats);
        st(mem, rings[i], GPS_O_RING_CAPS_FLAGS, c.flags | GPS_CAP_VALID);
    }
    for (;;) {
        int best = -1;
        uint32_t eseq = 0;
        for (int i = 0; i < nrings; i++) {
            int p = cursor_peek(x, &cur[i], mem, &eseq);
            if (p < 0) { ring_fail(mem, cur[i].h, eseq, -p); x->failed = 1; x->st.errors++; return -1; }
            if (p && (best < 0 || seq_before(cur[i].head_seq, cur[best].head_seq))) best = i;
        }
        if (best < 0) break;
        Cursor* c = &cur[best];
        GpsRec r;
        int rc = build_record(x, mem + c->head_addr, &r);
        /* Arena ranges: never across the end. */
        for (int k = 0; !rc && k < r.nrefs; k++) {
            uint32_t phys = r.refs[k].pos & (c->arena_bytes - 1);
            if ((uint64_t)phys + r.refs[k].len > c->arena_bytes)
                rc = failf(x, GPS_ERR_MALFORMED, "%s seq %u: arena range pos=%u len=%u crosses the end of a %u-byte arena",
                           gps_op_name(r.op), r.seq, r.refs[k].pos, r.refs[k].len, c->arena_bytes);
            else r.refs[k].ptr = mem + c->arena_data + phys;
        }
        if (!rc && (r.op == GPS_OP_FENCE || r.op == GPS_OP_READBACK)) {
            uint32_t slot = gps_rd32(r.p, r.op == GPS_OP_FENCE ? GPS_O_FENCE_SLOT : GPS_O_READBACK_SLOT);
            if (slot >= SLOT_COUNT) rc = failf(x, GPS_ERR_MALFORMED, "%s seq %u: slot %u out of range", gps_op_name(r.op), r.seq, slot);
        }
        if (!rc) rc = execute(x, &r);
        if (rc) {
            ring_fail(mem, c->h, r.seq, rc);
            x->failed = 1;
            x->st.errors++;
            return -1;
        }
        if (r.op == GPS_OP_FENCE || r.op == GPS_OP_READBACK) {
            uint32_t slot = gps_rd32(r.p, r.op == GPS_OP_FENCE ? GPS_O_FENCE_SLOT : GPS_O_READBACK_SLOT);
            st(mem, c->h, GPS_O_RING_SLOTS + slot * 4, r.seq);
        }
        c->pos += c->head_padded;
        c->has_head = 0;
        st(mem, c->h, GPS_O_RING_READ_POS, c->pos);
        int have_end = 0;
        uint32_t end = 0;
        for (int k = 0; k < r.nrefs; k++) {
            uint32_t e = r.refs[k].pos + r.refs[k].len;
            if (!have_end || seq_before(end, e)) { end = e; have_end = 1; }
        }
        if (have_end) st(mem, c->h, GPS_O_RING_ARENA_TAIL, end);
        st(mem, c->h, GPS_O_RING_DONE_SEQ, r.seq);
        done++;
    }
    return done;
}

/* ---- dump replay ('GPSD' v1, lib/gpu-stream.js DumpReader) ---- */

int gps_exec_replay(GpsExec* x, const uint8_t* b, size_t len) {
    if (len < 8 || gps_rd32(b, 0) != 0x44535047u) return failf(x, GPS_ERR_MALFORMED, "not a GPSD dump"), -1;
    if (gps_rd32(b, 4) != 1) return failf(x, GPS_ERR_MALFORMED, "dump version %u", gps_rd32(b, 4)), -1;
    size_t o = 8;
    int n = 0;
    uint8_t* scratch = NULL;
    size_t scratch_len = 0;
    /* Records are copied to an aligned buffer: the core reads them in place. */
    uint8_t* recbuf = NULL;
    size_t recbuf_len = 0;
    while (o < len) {
#define NEED(k, what) if (o + (k) > len) { failf(x, GPS_ERR_MALFORMED, "dump truncated in %s at byte %zu", what, o); goto bad; }
        NEED(4, "record length");
        uint32_t padded = gps_rd32(b, (uint32_t)o); o += 4;
        if (padded < REC || (padded & 7)) { failf(x, GPS_ERR_MALFORMED, "dump: bad record length %u", padded); goto bad; }
        NEED(padded, "record");
        size_t rec_off = o; o += padded;
        NEED(4, "blob count");
        uint32_t nb = gps_rd32(b, (uint32_t)o); o += 4;
        struct { uint32_t pos, len; const uint8_t* data; } blobs[4];
        if (nb > 4) { failf(x, GPS_ERR_MALFORMED, "dump: %u blobs", nb); goto bad; }
        for (uint32_t i = 0; i < nb; i++) {
            NEED(8, "blob header");
            blobs[i].pos = gps_rd32(b, (uint32_t)o); blobs[i].len = gps_rd32(b, (uint32_t)o + 4); o += 8;
            NEED(blobs[i].len, "blob");
            blobs[i].data = b + o;
            o += (blobs[i].len + 3) & ~(size_t)3;
        }
        if (recbuf_len < padded) { free(recbuf); recbuf = (uint8_t*)malloc(padded); recbuf_len = recbuf ? padded : 0; if (!recbuf) goto bad; }
        memcpy(recbuf, b + rec_off, padded);
        uint32_t size = gps_rd32(recbuf, 4);
        if (((size + 7) & ~7u) != padded) { failf(x, GPS_ERR_MALFORMED, "dump: record says %u bytes, framed as %u", size, padded); goto bad; }
        GpsRec r;
        if (build_record(x, recbuf, &r)) goto bad;
        for (int k = 0; k < r.nrefs; k++) {
            r.refs[k].ptr = NULL;
            for (uint32_t i = 0; i < nb; i++) {
                uint32_t d = r.refs[k].pos - blobs[i].pos;
                if (d <= blobs[i].len && d + (uint64_t)r.refs[k].len <= blobs[i].len) { r.refs[k].ptr = (uint8_t*)blobs[i].data + d; break; }
            }
            if (!r.refs[k].ptr && !r.refs[k].input) {
                if (scratch_len < r.refs[k].len) { free(scratch); scratch = (uint8_t*)calloc(1, r.refs[k].len); scratch_len = scratch ? r.refs[k].len : 0; if (!scratch) goto bad; }
                memset(scratch, 0, r.refs[k].len);
                r.refs[k].ptr = scratch;
            }
            if (!r.refs[k].ptr) { failf(x, GPS_ERR_MALFORMED, "dump: seq %u reads arena %u+%u, which the dump did not record", r.seq, r.refs[k].pos, r.refs[k].len); goto bad; }
        }
        if (execute(x, &r)) goto bad;
        n++;
#undef NEED
    }
    free(scratch);
    free(recbuf);
    return n;
bad:
    x->failed = 1;
    free(scratch);
    free(recbuf);
    return -1;
}
