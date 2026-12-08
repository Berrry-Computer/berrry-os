/* engine/wine/gps/gps_soft.c -- see gps_soft.h.
 *
 * Mirrors gps_gles.c op for op (same validation, same failures) so a stream
 * that runs on GL runs here; where GL draws through gps_ir_glsl.c's shaders
 * this draws through an interpreter of the same IR with the same arithmetic:
 *
 *   pretransformed VS   pixel (i, j) samples contract point (i, j + yo),
 *                       yo = 0 for linear (Glide) draws, 1/16 otherwise
 *                       (Y_CENTRE 0.4375); W = 1/rhw perspective, or affine
 *   depth               p.z, or W-depth from q = rhw (gps_wdepth) + depth_bias
 *   gps_out             clamp, alpha test, fog (vertex alpha / 64-entry table
 *                       on W-depth / p.z), logic CLEAR/SET/INVERT/CINV
 *   blend, colour mask, scissor (RASTER scissor & viewport), cull (D3D CW/CCW)
 *
 * Storage is top-down (contract y), so RT uploads and RT sampling need none
 * of GL's flips. Colour is RGBA8 (A8B8G8R8 bytes = one little-endian u32 with
 * R in the low byte, what CLEAR's rgba already is). */
#include "gps_soft.h"
#include "gps_ir_glsl.h"
#include "gps_layout.h"

#include <math.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define MAX_SLOTS 8
#define MAX_PS_CONSTS 8
#define MAX_TEX 2048

static int fail(char* err, size_t n, int code, const char* fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(err, n, fmt, ap);
    va_end(ap);
    return code;
}
#define FAIL(...) return fail(err, errlen, GPS_ERR_EXECUTOR, __VA_ARGS__)
#define UNSUP(...) return fail(err, errlen, GPS_ERR_UNSUPPORTED, __VA_ARGS__)

/* ---- pixel programs ---- */

/* Register file: r0..r31, v0 v1, t0..t7, c0..c15, a result scratch. */
#define REG_R 0
#define REG_V 32
#define REG_T 34
#define REG_C 42
#define NREGS 58

enum { SK_VS, SK_PRIM, SK_CUBE, SK_STENCIL, SK_LOGIC, SK_SHADER, SK_COUNT };
static const char* const SK_NAME[SK_COUNT] = { "vs", "pts/lines", "cube", "stencil", "logic", "shader" };

typedef struct { uint8_t reg, mod, swz[4]; } SSrc;

typedef struct {
    uint16_t op;
    uint8_t dst, mask, sat, nsrc, coissue_next;
    uint8_t stage, tmod, den, core;   /* texld: slot, 0/9/10, divisor component */
    float scale;
    SSrc s[3];
} SIns;

typedef struct {
    int ok;
    char why[48];
    int n;
    SIns* ins;
    uint16_t const_def;
    float defs[16][4];
    uint8_t color_in, tex_in, samplers;
    uint32_t temps;
    int kill;
} SProg;

typedef struct SRes SRes;
struct SRes {
    uint32_t id;
    uint8_t kind, filled;
    int w, h, levels, faces;
    uint32_t** px;            /* [face * levels + level], top-down RGBA8 */
    uint32_t* depth;          /* DS: quantised to bits */
    int stencil, bits;
    uint8_t* bytes;           /* VBUF / IBUF */
    uint32_t size;
    int stage;                /* SHADER */
    SProg* prog;
    GpsIrInfo info;
    GpsLayoutInfo L;          /* LAYOUT */
    uint8_t u, v, min, mag, mip, max_level;   /* SAMPLER */
    float bias, border[4];
};

struct GpsSoft {
    GpsCaps caps;
    SRes** res;
    uint32_t cap, used;
    SRes *rt, *ds;
    int has_vp, vp_x, vp_y, vp_w, vp_h;
    int has_raster;
    uint8_t raster[GPS_SZ_RASTER];
    struct { uint32_t tex, smp; } binds[MAX_SLOTS];
    float pc[MAX_PS_CONSTS * 4];
    GpsPresentFn on_present;
    void* user;
    uint8_t* tmp;
    size_t tmp_len;
    uint32_t skipped, sk[SK_COUNT];
    uint64_t pixels;
};

static float U8F[256];

/* ---- resource map (gps_gles.c's) ---- */

#define TOMB ((SRes*)1)

static SRes* find(GpsSoft* g, uint32_t id) {
    if (!g->cap || !id) return NULL;
    uint32_t m = g->cap - 1, i = (id * 2654435761u) & m;
    for (uint32_t n = 0; n < g->cap; n++, i = (i + 1) & m) {
        SRes* r = g->res[i];
        if (!r) return NULL;
        if (r != TOMB && r->id == id) return r;
    }
    return NULL;
}

static int put(GpsSoft* g, SRes* r) {
    if ((g->used + 1) * 2 > g->cap) {
        uint32_t ncap = g->cap ? g->cap * 2 : 256, ocap = g->cap;
        SRes** old = g->res;
        SRes** nr = (SRes**)calloc(ncap, sizeof(SRes*));
        if (!nr) return 0;
        g->res = nr; g->cap = ncap; g->used = 0;
        for (uint32_t i = 0; i < ocap; i++)
            if (old[i] && old[i] != TOMB) {
                uint32_t m = ncap - 1, j = (old[i]->id * 2654435761u) & m;
                while (nr[j]) j = (j + 1) & m;
                nr[j] = old[i];
                g->used++;
            }
        free(old);
    }
    uint32_t m = g->cap - 1, i = (r->id * 2654435761u) & m;
    while (g->res[i] && g->res[i] != TOMB) i = (i + 1) & m;
    if (!g->res[i]) g->used++;
    g->res[i] = r;
    return 1;
}

static void unput(GpsSoft* g, SRes* r) {
    uint32_t m = g->cap - 1, i = (r->id * 2654435761u) & m;
    for (uint32_t n = 0; n < g->cap; n++, i = (i + 1) & m)
        if (g->res[i] == r) { g->res[i] = TOMB; return; }
}

static void free_res(SRes* r) {
    if (r->px) {
        for (int i = 0; i < r->faces * r->levels; i++) free(r->px[i]);
        free(r->px);
    }
    free(r->depth);
    free(r->bytes);
    if (r->prog) { free(r->prog->ins); free(r->prog); }
    free(r);
}

static void skip(GpsSoft* g, int why) { g->skipped++; g->sk[why]++; }

/* ---- lifecycle ---- */

GpsSoft* gps_soft_new(GpsPresentFn present, void* user) {
    GpsSoft* g = (GpsSoft*)calloc(1, sizeof(GpsSoft));
    if (!g) return NULL;
    for (int i = 0; i < 256; i++) U8F[i] = (float)i / 255.0f;
    g->caps.flags = GPS_CAP_BORDER_LINEAR;
    g->caps.max_texture = MAX_TEX;
    g->caps.max_samplers = MAX_SLOTS;
    g->caps.max_aniso = 1;
    g->caps.formats = (1u << GPS_FMT_A8B8G8R8) | (1u << GPS_FMT_D16) | (1u << GPS_FMT_D24S8);
    g->on_present = present;
    g->user = user;
    return g;
}

static void destroy(void* b) {
    GpsSoft* g = (GpsSoft*)b;
    if (!g) return;
    for (uint32_t i = 0; i < g->cap; i++)
        if (g->res[i] && g->res[i] != TOMB) free_res(g->res[i]);
    free(g->res);
    free(g->tmp);
    free(g);
}

static void caps(void* b, GpsCaps* out) { *out = ((GpsSoft*)b)->caps; }

void gps_soft_status(GpsSoft* g, uint32_t* skipped, char* info, size_t n) {
    if (skipped) *skipped = g->skipped;
    if (!info || !n) return;
    size_t o = (size_t)snprintf(info, n, "cpu px=%llu", (unsigned long long)g->pixels);
    for (int i = 0; i < SK_COUNT && o < n; i++)
        if (g->sk[i]) o += (size_t)snprintf(info + o, n - o, " %s=%u", SK_NAME[i], g->sk[i]);
}

uint64_t gps_soft_pixels(const GpsSoft* g) { return g->pixels; }

/* ---- resources ---- */

static int full_chain(int w, int h) {
    int n = 1;
    while ((w >> n) > 0 || (h >> n) > 0) n++;
    return n;
}

static int define(GpsSoft* g, const GpsRec* r, uint32_t id, int kind, SRes** out, char* err, size_t errlen) {
    SRes* prev = find(g, id);
    if (prev) {
        if (r->op != GPS_OP_CREATE && prev->kind == kind && !prev->filled && !prev->px && !prev->bytes) {
            prev->filled = 1;
            *out = prev;
            return 0;
        }
        FAIL("id %u is already live (kind %u)", id, prev->kind);
    }
    SRes* e = (SRes*)calloc(1, sizeof(SRes));
    if (!e) FAIL("out of memory");
    e->id = id;
    if (!put(g, e)) { free(e); FAIL("out of memory"); }
    e->kind = (uint8_t)kind;
    e->filled = r->op != GPS_OP_CREATE;
    *out = e;
    return 0;
}

/* x, y, w, h inside W x H, without int overflow (x + w wraps for x near
 * INT_MAX and would pass a plain x + w <= W). */
static int rect_in(int x, int y, int w, int h, int W, int H) {
    return w >= 1 && h >= 1 && x >= 0 && y >= 0 && w <= W - x && h <= H - y;
}

static int lw_of(const SRes* t, int l) { int v = t->w >> l; return v > 0 ? v : 1; }
static int lh_of(const SRes* t, int l) { int v = t->h >> l; return v > 0 ? v : 1; }

static int x_create(GpsSoft* g, const GpsRec* r, char* err, size_t errlen) {
    const uint8_t* f = r->p;
    uint32_t id = gps_rd32(f, GPS_O_CREATE_ID), kind = gps_rd8(f, GPS_O_CREATE_KIND), fmt = gps_rd8(f, GPS_O_CREATE_FMT);
    uint32_t levels = gps_rd16(f, GPS_O_CREATE_LEVELS);
    int w = (int32_t)gps_rd32(f, GPS_O_CREATE_WIDTH), h = (int32_t)gps_rd32(f, GPS_O_CREATE_HEIGHT);
    uint32_t size = gps_rd32(f, GPS_O_CREATE_SIZE);
    SRes* e;
    int rc;
    if (kind == GPS_KIND_VBUF || kind == GPS_KIND_IBUF) {
        if (!(size >= 1 && size <= (64u << 20)) || (uint32_t)w != size || h != 1 || levels != 1 || fmt != 0)
            FAIL("buffer CREATE size %u %dx%d levels %u fmt %u", size, w, h, levels, fmt);
        if ((rc = define(g, r, id, (int)kind, &e, err, errlen))) return rc;
        e->bytes = (uint8_t*)calloc(1, size);
        if (!e->bytes) FAIL("out of memory for a %u-byte buffer", size);
        e->size = size;
        return 0;
    }
    if (kind == GPS_KIND_SHADER || kind == GPS_KIND_LAYOUT || kind == GPS_KIND_SAMPLER)
        return define(g, r, id, (int)kind, &e, err, errlen);
    if (!(w >= 1 && h >= 1 && w <= MAX_TEX && h <= MAX_TEX)) FAIL("bad dimensions %dx%d", w, h);
    if (kind == GPS_KIND_RT) {
        if (fmt != GPS_FMT_A8B8G8R8 || levels != 1) UNSUP("RT fmt %u levels %u", fmt, levels);
    } else if (kind == GPS_KIND_DS) {
        if ((fmt != GPS_FMT_D16 && fmt != GPS_FMT_D24S8) || levels != 1) UNSUP("DS fmt %u levels %u (want D16 or D24S8, 1)", fmt, levels);
    } else if (kind == GPS_KIND_TEX2D || kind == GPS_KIND_CUBE) {
        if (fmt != GPS_FMT_A8B8G8R8) UNSUP("%s fmt %u (only A8B8G8R8; producers convert at UPLOAD)", kind == GPS_KIND_CUBE ? "CUBE" : "TEX2D", fmt);
        if (kind == GPS_KIND_CUBE && w != h) FAIL("CUBE %dx%d is not square", w, h);
        if (!(levels >= 1 && (int)levels <= full_chain(w, h))) FAIL("%u levels for %dx%d", levels, w, h);
    } else UNSUP("CREATE kind %u", kind);
    if ((rc = define(g, r, id, (int)kind, &e, err, errlen))) return rc;
    e->w = w; e->h = h; e->levels = (int)levels; e->faces = kind == GPS_KIND_CUBE ? 6 : 1;
    if (kind == GPS_KIND_DS) {
        e->stencil = fmt == GPS_FMT_D24S8;
        e->bits = e->stencil ? 24 : 16;
        e->depth = (uint32_t*)malloc((size_t)w * h * 4);
        if (!e->depth) FAIL("out of memory");
        uint32_t far = (1u << e->bits) - 1;
        for (size_t i = 0; i < (size_t)w * h; i++) e->depth[i] = far;
        return 0;
    }
    e->px = (uint32_t**)calloc((size_t)e->faces * e->levels, sizeof(uint32_t*));
    if (!e->px) FAIL("out of memory");
    for (int fc = 0; fc < e->faces; fc++)
        for (int l = 0; l < e->levels; l++) {
            uint32_t** p = &e->px[fc * e->levels + l];
            *p = (uint32_t*)calloc((size_t)lw_of(e, l) * lh_of(e, l), 4);
            if (!*p) FAIL("out of memory for %dx%d", w, h);
        }
    return 0;
}

static int x_upload(GpsSoft* g, const GpsRec* r, char* err, size_t errlen) {
    const uint8_t* f = r->p;
    uint32_t id = gps_rd32(f, GPS_O_UPLOAD_ID);
    SRes* t = find(g, id);
    if (!t) FAIL("upload target %u was never created", id);
    uint32_t level = gps_rd16(f, GPS_O_UPLOAD_LEVEL), face = gps_rd16(f, GPS_O_UPLOAD_FACE);
    int x = (int32_t)gps_rd32(f, GPS_O_UPLOAD_X), y = (int32_t)gps_rd32(f, GPS_O_UPLOAD_Y);
    int w = (int32_t)gps_rd32(f, GPS_O_UPLOAD_W), h = (int32_t)gps_rd32(f, GPS_O_UPLOAD_H);
    uint32_t pitch = gps_rd32(f, GPS_O_UPLOAD_PITCH), bytes = gps_rd32(f, GPS_O_UPLOAD_BYTES);
    const uint8_t* src = r->nrefs ? r->refs[0].ptr : NULL;
    if (t->kind == GPS_KIND_VBUF || t->kind == GPS_KIND_IBUF) {
        if (level || face || y || h != 1 || (uint32_t)w != bytes || pitch != bytes)
            FAIL("buffer upload shape level %u face %u %d,%d %dx%d pitch %u bytes %u", level, face, x, y, w, h, pitch, bytes);
        if (x < 0 || (uint64_t)(uint32_t)x + bytes > t->size) FAIL("buffer upload %d+%u beyond %u bytes", x, bytes, t->size);
        if (bytes) memcpy(t->bytes + x, src, bytes);
        return 0;
    }
    if (t->kind != GPS_KIND_TEX2D && t->kind != GPS_KIND_CUBE && t->kind != GPS_KIND_RT) FAIL("upload target %u is kind %u", id, t->kind);
    if (t->kind == GPS_KIND_CUBE ? face > 5 : face != 0) FAIL("face %u of kind %u", face, t->kind);
    if ((int)level >= t->levels) FAIL("level %u of %d", level, t->levels);
    int lw = lw_of(t, (int)level), lh = lh_of(t, (int)level);
    if (!rect_in(x, y, w, h, lw, lh)) FAIL("rect %d,%d %dx%d outside %dx%d", x, y, w, h, lw, lh);
    if (pitch < (uint32_t)w * 4 || (uint64_t)bytes < (uint64_t)pitch * (h - 1) + (uint64_t)w * 4)
        FAIL("pitch %u / bytes %u too small for %dx%d", pitch, bytes, w, h);
    uint32_t* dst = t->px[face * t->levels + level];
    for (int row = 0; row < h; row++) memcpy(dst + (size_t)(y + row) * lw + x, src + (size_t)row * pitch, (size_t)w * 4);
    return 0;
}

static int x_release(GpsSoft* g, const GpsRec* r, char* err, size_t errlen) {
    uint32_t id = gps_rd32(r->p, GPS_O_RELEASE_ID);
    SRes* e = find(g, id);
    if (!e) FAIL("release of id %u that is not live", id);
    if (g->rt == e || g->ds == e) { g->rt = NULL; g->ds = NULL; }
    unput(g, e);
    free_res(e);
    return 0;
}

/* -- IR decode (layout as gps_ir_glsl.c reads it) -- */

static uint32_t ird(const uint8_t* p) { return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24; }
static float irf(const uint8_t* p) { uint32_t u = ird(p); float v; memcpy(&v, &u, 4); return v; }

typedef struct { uint32_t bank, index, sel, mod; } Op;
static Op opnd(const uint8_t* at, int j) {
    const uint8_t* q = at + 16 + j * 16;
    Op o = { ird(q), ird(q + 4), ird(q + 8), ird(q + 12) };
    return o;
}

static int src_reg(SProg* p, int legacy, Op o, int write) {
    if (o.bank == 0 && o.index < (legacy ? 6u : 32u)) { p->temps |= 1u << o.index; return REG_R + (int)o.index; }
    if (write) return -1;
    if (o.bank == 1 && o.index < 2) { p->color_in |= (uint8_t)(1u << o.index); return REG_V + (int)o.index; }
    if (o.bank == 3 && o.index < (legacy ? 6u : 8u)) { p->tex_in |= (uint8_t)(1u << o.index); return REG_T + (int)o.index; }
    if (o.bank == 2 && o.index < (legacy ? 8u : 16u)) return REG_C + (int)o.index;
    return -1;
}

static int mk_src(SProg* p, int legacy, Op o, SSrc* s) {
    int reg = src_reg(p, legacy, o, 0);
    if (reg < 0) return 0;
    uint32_t m = legacy ? (o.mod & 15) : o.mod;
    if (m > 8 || (!legacy && m > 1)) return 0;
    s->reg = (uint8_t)reg;
    s->mod = (uint8_t)m;
    for (int i = 0; i < 4; i++) s->swz[i] = (uint8_t)((o.sel >> (2 * i)) & 3);
    return 1;
}

static const float SHIFT[16] = { 1, 2, 4, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0.125f, 0.25f, 0.5f };

/* Returns NULL with p->ok set, or why it cannot run here. */
/* The Glide combiner IR is mostly register moves (NFS II SE: 15
 * instructions for texld + modulate). Copy propagation then dead-store
 * removal leave what changes the pixel; the interpreter runs per pixel, so
 * this is most of the software executor's time on such programs. */
static int is_copy(const SIns* x) {
    return x->op == 1 && !x->coissue_next && x->mask == 15 && !x->sat && x->scale == 1 && x->s[0].mod == 0 &&
           x->s[0].swz[0] == 0 && x->s[0].swz[1] == 1 && x->s[0].swz[2] == 2 && x->s[0].swz[3] == 3 && x->s[0].reg != x->dst;
}

static void optimize(SProg* p) {
    int copyof[NREGS];
    for (int r = 0; r < NREGS; r++) copyof[r] = -1;
    for (int i = 0; i < p->n; i++) {
        int pair = p->ins[i].coissue_next && i + 1 < p->n;   /* both read before either writes */
        for (int j = i; j <= i + pair; j++) {
            SIns* y = &p->ins[j];
            if (y->op == 65) { if (copyof[y->dst] >= 0) y->dst = (uint8_t)copyof[y->dst]; continue; }
            for (int k = 0; k < y->nsrc; k++) if (copyof[y->s[k].reg] >= 0) y->s[k].reg = (uint8_t)copyof[y->s[k].reg];
        }
        for (int j = i; j <= i + pair; j++) {
            SIns* y = &p->ins[j];
            if (y->op == 65) continue;
            int w = y->dst;
            copyof[w] = -1;
            for (int r = 0; r < NREGS; r++) if (copyof[r] == w) copyof[r] = -1;
            if (is_copy(y)) copyof[w] = y->s[0].reg;
        }
        i += pair;
    }
    uint8_t live[NREGS];
    memset(live, 0, sizeof live);
    live[REG_R] = 15;
    uint8_t* keep = (uint8_t*)calloc((size_t)p->n + 1, 1);
    if (!keep) return;
    for (int i = p->n - 1; i >= 0; i--) {
        int first = i > 0 && p->ins[i - 1].coissue_next ? i - 1 : i;
        int any = 0;
        for (int j = first; j <= i; j++) {
            const SIns* y = &p->ins[j];
            if (y->op == 65 || first != i || (y->mask & live[y->dst])) { keep[j] = 1; any = 1; }
        }
        if (any) {
            for (int j = first; j <= i; j++) if (p->ins[j].op != 65) live[p->ins[j].dst] &= (uint8_t)~p->ins[j].mask;
            for (int j = first; j <= i; j++) {
                const SIns* y = &p->ins[j];
                if (y->op == 65) { live[y->dst] = 15; continue; }
                for (int k = 0; k < y->nsrc; k++) live[y->s[k].reg] = 15;
            }
        }
        i = first;
    }
    int m = 0;
    for (int i = 0; i < p->n; i++) if (keep[i]) p->ins[m++] = p->ins[i];
    p->n = m;
    free(keep);
}

static const char* decode(SProg* p, const uint8_t* ir, uint32_t bytes) {
    if (bytes < 32) return "header";
    uint32_t count = ird(ir + 16), flags = ird(ir + 28);
    int legacy = !(flags & 8);
    if (32 + (uint64_t)count * 128 > bytes) return "bounds";
    p->ins = (SIns*)calloc(count ? count : 1, sizeof(SIns));
    if (!p->ins) return "oom";
    for (uint32_t i = 0; i < count; i++) {
        const uint8_t* at = ir + 32 + i * 128;
        uint32_t op = ird(at), n = ird(at + 8), co = ird(at + 12);
        Op d = opnd(at, 0);
        SIns* x = &p->ins[p->n];
        memset(x, 0, sizeof *x);
        x->op = (uint16_t)op;
        x->core = (uint8_t)!legacy;
        x->scale = 1;
        if (op == 0 || op == 65533) continue;
        if (op == 81) {
            if (d.bank != 2 || d.index >= 16) return "def";
            p->const_def |= (uint16_t)(1u << d.index);
            for (int j = 0; j < 4; j++) p->defs[d.index][j] = irf(at + 16 + (j + 1) * 16 + 4);
            continue;
        }
        if (co) {
            if (!p->n) return "coissue";
            p->ins[p->n - 1].coissue_next = 1;
        }
        if (op == 65) {
            int reg = src_reg(p, legacy, d, 0);
            if (reg < 0) return "texkill reg";
            x->dst = (uint8_t)reg;
            x->mask = (uint8_t)(legacy ? 7 : (d.sel & 15));
            p->kill = 1;
            p->n++;
            continue;
        }
        if (!legacy && d.bank == 9) return "oDepth";
        int dreg = src_reg(p, legacy, d, 1);
        if (dreg < 0) return "dest";
        x->dst = (uint8_t)dreg;
        x->mask = (uint8_t)(d.sel & 15);
        if (legacy) {
            uint32_t sh = (d.mod >> 8) & 15;
            x->sat = (uint8_t)(d.mod & 1);
            x->scale = SHIFT[sh];
            if (x->scale == 0) return "shift";
        } else if (d.mod) return "core dest mod";
        if (op == 66) {
            Op c = opnd(at, 1);
            uint32_t st = legacy ? d.index : opnd(at, 2).index;
            if (!legacy && opnd(at, 2).sel == 3) return "cube";
            if (st >= MAX_SLOTS) return "stage";
            x->stage = (uint8_t)st;
            x->tmod = (uint8_t)(c.mod & 15);
            if (x->tmod != 0 && x->tmod != 9 && x->tmod != 10) return "texld mod";
            x->den = x->tmod == 9 ? 2 : 3;
            Op cc = c;
            cc.mod = 0;
            if (legacy) cc.sel = 228;   /* .xy of the register itself */
            if (!mk_src(p, legacy, cc, &x->s[0])) return "texld coord";
            x->nsrc = 1;
            p->samplers |= (uint8_t)(1u << st);
            p->n++;
            continue;
        }
        int ns;
        switch (op) {
        case 1: case 6: ns = 1; break;
        case 2: case 3: case 5: case 8: case 9: case 10: case 11: ns = 2; break;
        case 4: case 18: case 80: case 88: ns = 3; break;
        default: return "opcode";
        }
        if (n != (uint32_t)ns + 1) return "arity";
        for (int j = 0; j < ns; j++)
            if (!mk_src(p, legacy, opnd(at, j + 1), &x->s[j])) return "source";
        x->nsrc = (uint8_t)ns;
        p->n++;
    }
    p->temps |= 1;
    optimize(p);
    p->ok = 1;
    return NULL;
}

static int x_shader(GpsSoft* g, const GpsRec* r, char* err, size_t errlen) {
    const uint8_t* f = r->p;
    uint32_t stage = gps_rd8(f, GPS_O_SHADER_STAGE), n = gps_rd32(f, GPS_O_SHADER_IR_BYTES);
    if (stage != GPS_STAGE_PS && stage != GPS_STAGE_VS) FAIL("stage %u", stage);
    if (stage == GPS_STAGE_VS) UNSUP("vertex shaders (no GPS_CAP_VS_IR in software)");
    GpsIrShader s = { (int)stage, r->tail, n };
    GpsIrInfo info;
    const char* e = NULL;
    if (gps_ir_info(&s, &info, &e)) UNSUP("pixel IR: %s", e ? e : "rejected");
    SRes* d;
    int rc = define(g, r, gps_rd32(f, GPS_O_SHADER_ID), GPS_KIND_SHADER, &d, err, errlen);
    if (rc) return rc;
    d->stage = (int)stage;
    d->info = info;
    d->prog = (SProg*)calloc(1, sizeof(SProg));
    if (!d->prog) FAIL("out of memory");
    const char* why = decode(d->prog, r->tail, n);
    if (why) { d->prog->ok = 0; snprintf(d->prog->why, sizeof d->prog->why, "%s", why); }
#ifdef GPS_SOFT_DEBUG
    fprintf(stderr, "ps %u: %d ins, temps %x tex_in %x color_in %x:", gps_rd32(f, GPS_O_SHADER_ID), d->prog->n, d->prog->temps, d->prog->tex_in, d->prog->color_in);
    for (int i = 0; i < d->prog->n; i++) { const SIns* x = &d->prog->ins[i]; fprintf(stderr, " %u(d%u m%x s%u%s|%u.%u,%u.%u,%u.%u)", x->op, x->dst, x->mask, x->sat, x->coissue_next ? "+" : "", x->s[0].reg, x->s[0].mod, x->s[1].reg, x->s[1].mod, x->s[2].reg, x->s[2].mod); }
    fprintf(stderr, "\n");
#endif
    return 0;
}

static int x_layout(GpsSoft* g, const GpsRec* r, char* err, size_t errlen) {
    GpsLayoutInfo L;
    char e[160];
    if (gps_layout_parse(r, &L, e, sizeof(e))) FAIL("%s", e);
    if (!L.programmable)
        for (int i = 0; i < L.count; i++)
            if (L.e[i].usage == GPS_USAGE_TEXCOORD && L.e[i].index >= 8) UNSUP("TEXCOORD%u", L.e[i].index);
    SRes* d;
    int rc = define(g, r, gps_rd32(r->p, GPS_O_LAYOUT_ID), GPS_KIND_LAYOUT, &d, err, errlen);
    if (rc) return rc;
    d->L = L;
    d->size = 1;   /* defined */
    return 0;
}

static int x_sampler(GpsSoft* g, const GpsRec* r, char* err, size_t errlen) {
    const uint8_t* f = r->p;
    uint32_t a[3] = { gps_rd8(f, GPS_O_SAMPLER_ADDRESS_U), gps_rd8(f, GPS_O_SAMPLER_ADDRESS_V), gps_rd8(f, GPS_O_SAMPLER_ADDRESS_W) };
    for (int i = 0; i < 3; i++)
        if (a[i] == GPS_ADDR_MIRRORONCE) UNSUP("address MIRRORONCE (no GPS_CAP_MIRRORONCE)");
    if (gps_rd8(f, GPS_O_SAMPLER_MAX_ANISO) > g->caps.max_aniso)
        UNSUP("max_aniso %u (caps %u)", gps_rd8(f, GPS_O_SAMPLER_MAX_ANISO), g->caps.max_aniso);
    SRes* d;
    int rc = define(g, r, gps_rd32(f, GPS_O_SAMPLER_ID), GPS_KIND_SAMPLER, &d, err, errlen);
    if (rc) return rc;
    d->u = (uint8_t)a[0]; d->v = (uint8_t)a[1];
    d->min = (uint8_t)gps_rd8(f, GPS_O_SAMPLER_MIN); d->mag = (uint8_t)gps_rd8(f, GPS_O_SAMPLER_MAG);
    d->mip = (uint8_t)gps_rd8(f, GPS_O_SAMPLER_MIP); d->max_level = (uint8_t)gps_rd8(f, GPS_O_SAMPLER_MAX_LEVEL);
    d->bias = gps_rdf(f, GPS_O_SAMPLER_LOD_BIAS);
    uint32_t c = gps_rd32(f, GPS_O_SAMPLER_BORDER);
    for (int i = 0; i < 4; i++) d->border[i] = U8F[(c >> (8 * i)) & 255];
    return 0;
}

/* ---- state ---- */

static int x_targets(GpsSoft* g, const GpsRec* r, char* err, size_t errlen) {
    uint32_t cid = gps_rd32(r->p, GPS_O_TARGETS_COLOR), did = gps_rd32(r->p, GPS_O_TARGETS_DEPTH);
    if (!cid) UNSUP("implicit backbuffer target");
    SRes* rt = find(g, cid);
    if (!rt || rt->kind != GPS_KIND_RT) FAIL("color target %u is not an RT", cid);
    SRes* ds = did ? find(g, did) : NULL;
    if (did && (!ds || ds->kind != GPS_KIND_DS)) FAIL("depth target %u is not a DS", did);
    if (ds && (ds->w != rt->w || ds->h != rt->h)) FAIL("depth %dx%d differs from color %dx%d", ds->w, ds->h, rt->w, rt->h);
    g->rt = rt; g->ds = ds;
    g->has_vp = 0;
    return 0;
}

static int x_viewport(GpsSoft* g, const GpsRec* r, char* err, size_t errlen) {
    if (!g->rt) FAIL("VIEWPORT without TARGETS");
    const uint8_t* f = r->p;
    int x = (int32_t)gps_rd32(f, GPS_O_VIEWPORT_X), y = (int32_t)gps_rd32(f, GPS_O_VIEWPORT_Y);
    int w = (int32_t)gps_rd32(f, GPS_O_VIEWPORT_W), h = (int32_t)gps_rd32(f, GPS_O_VIEWPORT_H);
    if (!rect_in(x, y, w, h, g->rt->w, g->rt->h))
        FAIL("rect %d,%d %dx%d outside %dx%d", x, y, w, h, g->rt->w, g->rt->h);
    g->has_vp = 1;
    g->vp_x = x; g->vp_y = y; g->vp_w = w; g->vp_h = h;
    return 0;
}

static int x_raster(GpsSoft* g, const GpsRec* r, char* err, size_t errlen) {
    const uint8_t* f = r->p;
    if (gps_rd8(f, GPS_O_RASTER_BLEND) &&
        (gps_rd8(f, GPS_O_RASTER_DST_RGB) == 11 || gps_rd8(f, GPS_O_RASTER_DST_ALPHA) == 11))
        UNSUP("SRC_ALPHA_SATURATE as a destination factor");
    if (gps_rd8(f, GPS_O_RASTER_FILL) != 3) UNSUP("fill %u", gps_rd8(f, GPS_O_RASTER_FILL));
    if (gps_glsl_logic_mode(gps_rd8(f, GPS_O_RASTER_LOGIC_OP)) == GPS_GLSL_LOGIC_DST)
        UNSUP("logic_op %u reads the destination (no GPS_CAP_LOGIC_OP)", gps_rd8(f, GPS_O_RASTER_LOGIC_OP));
    if (gps_rd8(f, GPS_O_RASTER_FOG_MODE) == GPS_FOG_TABLE_W) {
        SRes* t = find(g, gps_rd32(f, GPS_O_RASTER_FOG_TABLE));
        if (!t || t->kind != GPS_KIND_TEX2D) FAIL("fog table %u is not a TEX2D", gps_rd32(f, GPS_O_RASTER_FOG_TABLE));
        if (t->w != 64 || t->h != 1) FAIL("fog table is %dx%d, not 64x1", t->w, t->h);
    }
    memcpy(g->raster, f, GPS_SZ_RASTER);
    g->has_raster = 1;
    return 0;
}

static int x_bind(GpsSoft* g, const GpsRec* r, char* err, size_t errlen) {
    uint32_t n = gps_rd32(r->p, GPS_O_BIND_COUNT);
    uint8_t seen = 0;
    memset(g->binds, 0, sizeof(g->binds));
    for (uint32_t i = 0; i < n; i++) {
        const uint8_t* q = r->tail + i * GPS_SZ_BIND_ENTRY;
        uint32_t slot = gps_rd32(q, GPS_O_BIND_ENTRY_SLOT), tex = gps_rd32(q, GPS_O_BIND_ENTRY_TEXTURE);
        uint32_t smp = gps_rd32(q, GPS_O_BIND_ENTRY_SAMPLER);
        if (slot >= g->caps.max_samplers) UNSUP("slot %u (caps %u)", slot, g->caps.max_samplers);
        if (seen & (1u << slot)) FAIL("slot %u bound twice", slot);
        seen |= (uint8_t)(1u << slot);
        if (!tex) continue;
        SRes* s = find(g, smp);
        if (!s || s->kind != GPS_KIND_SAMPLER) FAIL("slot %u sampler %u is not a sampler", slot, smp);
        if (!s->filled) FAIL("sampler %u was never defined", smp);
        g->binds[slot].tex = tex;
        g->binds[slot].smp = smp;
    }
    return 0;
}

static int x_consts(GpsSoft* g, const GpsRec* r, char* err, size_t errlen) {
    uint32_t stage = gps_rd8(r->p, GPS_O_CONSTS_STAGE), first = gps_rd16(r->p, GPS_O_CONSTS_FIRST);
    uint32_t n = gps_rd32(r->p, GPS_O_CONSTS_COUNT);
    if (stage != GPS_STAGE_PS && stage != GPS_STAGE_VS) FAIL("stage %u", stage);
    if (stage == GPS_STAGE_VS) return 0;   /* no vertex programs here */
    if (first > MAX_PS_CONSTS || n > MAX_PS_CONSTS - first) UNSUP("constants %u+%u > %u", first, n, MAX_PS_CONSTS);
    for (uint32_t i = 0; i < n * 4; i++) g->pc[first * 4 + i] = gps_rdf(r->tail, i * 4);
    return 0;
}

/* ---- sampling ---- */

typedef struct {
    const SRes* t;
    const SRes* s;
    int lin_min, lin_mag, mip;
    float lod[1];
} Slot;

static inline int addr(int i, int n, int mode) {
    if ((unsigned)i < (unsigned)n) return i;
    if (mode == GPS_ADDR_WRAP) {
        if (!(n & (n - 1))) return i & (n - 1);
        i %= n;
        return i < 0 ? i + n : i;
    }
    if (mode == GPS_ADDR_MIRROR) {
        int p = 2 * n, m = i % p;
        if (m < 0) m += p;
        return m >= n ? p - 1 - m : m;
    }
    if (mode == GPS_ADDR_BORDER) return i < 0 || i >= n ? -1 : i;
    return i < 0 ? 0 : i >= n ? n - 1 : i;
}

static inline void texel(const SRes* t, const SRes* s, const uint32_t* px, int lw, int lh, int i, int j, float* o) {
    int x = addr(i, lw, s->u), y = addr(j, lh, s->v);
    if (x < 0 || y < 0) { o[0] = s->border[0]; o[1] = s->border[1]; o[2] = s->border[2]; o[3] = s->border[3]; return; }
    uint32_t c = px[(size_t)y * lw + x];
    o[0] = U8F[c & 255]; o[1] = U8F[(c >> 8) & 255]; o[2] = U8F[(c >> 16) & 255]; o[3] = U8F[c >> 24];
    (void)t;
}

static void sample(const SRes* t, const SRes* s, float u, float v, float lod, float* o) {
    int level = 0, lin;
    if (s->mip && t->kind != GPS_KIND_RT && t->levels > 1) {
        float L = lod;
        if (L < (float)s->max_level) L = (float)s->max_level;
        if (L > (float)(t->levels - 1)) L = (float)(t->levels - 1);
        level = (int)floorf(L + 0.5f);   /* mip linear: the nearer level */
    }
    lin = lod <= 0 ? s->mag == 2 : s->min == 2;
    int lw = lw_of(t, level), lh = lh_of(t, level);
    const uint32_t* px = t->px[level];
    if (!(u == u)) u = 0;
    if (!(v == v)) v = 0;
    if (u > 1e6f) u = 1e6f; else if (u < -1e6f) u = -1e6f;
    if (v > 1e6f) v = 1e6f; else if (v < -1e6f) v = -1e6f;
    if (!lin) {
        texel(t, s, px, lw, lh, (int)floorf(u * lw), (int)floorf(v * lh), o);
        return;
    }
    float fx = u * lw - 0.5f, fy = v * lh - 0.5f;
    float x0 = floorf(fx), y0 = floorf(fy);
    float ax = fx - x0, ay = fy - y0;
    int i = (int)x0, j = (int)y0;
    float a[4], b[4], c[4], d[4];
    texel(t, s, px, lw, lh, i, j, a);
    texel(t, s, px, lw, lh, i + 1, j, b);
    texel(t, s, px, lw, lh, i, j + 1, c);
    texel(t, s, px, lw, lh, i + 1, j + 1, d);
    for (int k = 0; k < 4; k++) {
        float top = a[k] + (b[k] - a[k]) * ax, bot = c[k] + (d[k] - c[k]) * ax;
        o[k] = top + (bot - top) * ay;
    }
}

/* ---- the pixel interpreter ---- */

static inline void rd_src(const float (*R)[4], const SSrc* s, float* o) {
    const float* v = R[s->reg];
    float a = v[s->swz[0]], b = v[s->swz[1]], c = v[s->swz[2]], d = v[s->swz[3]];
    switch (s->mod) {
    case 0: break;
    case 1: a = -a; b = -b; c = -c; d = -d; break;
    case 2: a -= 0.5f; b -= 0.5f; c -= 0.5f; d -= 0.5f; break;
    case 3: a = 0.5f - a; b = 0.5f - b; c = 0.5f - c; d = 0.5f - d; break;
    case 4: a = a * 2 - 1; b = b * 2 - 1; c = c * 2 - 1; d = d * 2 - 1; break;
    case 5: a = 1 - a * 2; b = 1 - b * 2; c = 1 - c * 2; d = 1 - d * 2; break;
    case 6: a = 1 - a; b = 1 - b; c = 1 - c; d = 1 - d; break;
    case 7: a *= 2; b *= 2; c *= 2; d *= 2; break;
    case 8: a *= -2; b *= -2; c *= -2; d *= -2; break;
    }
    o[0] = a; o[1] = b; o[2] = c; o[3] = d;
}

typedef struct {
    const SProg* p;
    const SRes* tex[MAX_SLOTS];
    const SRes* smp[MAX_SLOTS];
    float lod[64];            /* per texld instruction, per triangle */
} PsRun;

/* 0 = killed. */
static int run_ps(const PsRun* run, float (*R)[4]) {
    const SProg* p = run->p;
    float res[2][4];
    int pend = 0;   /* results waiting for a coissued partner */
    for (int i = 0; i < p->n; i++) {
        const SIns* x = &p->ins[i];
        float* o = res[pend];
        float a[4], b[4], c[4];
        switch (x->op) {
        case 65: {
            const float* v = R[x->dst];
            for (int k = 0; k < 4; k++) if ((x->mask >> k & 1) && v[k] < 0) return 0;
            continue;
        }
        case 66: {
            rd_src((const float(*)[4])R, &x->s[0], a);
            float u = a[0], v = a[1];
            if (x->tmod) {
                float den = R[x->s[0].reg][x->den];
                if (den == 0) { u = 1; v = 1; } else { u /= den; v /= den; }
            }
            const SRes* t = run->tex[x->stage];
            sample(t, run->smp[x->stage], u, v, run->lod[i < 64 ? i : 63], o);
            break;
        }
        default:
            rd_src((const float(*)[4])R, &x->s[0], a);
            if (x->nsrc > 1) rd_src((const float(*)[4])R, &x->s[1], b);
            if (x->nsrc > 2) rd_src((const float(*)[4])R, &x->s[2], c);
            switch (x->op) {
            case 1: for (int k = 0; k < 4; k++) o[k] = a[k]; break;
            case 2: for (int k = 0; k < 4; k++) o[k] = a[k] + b[k]; break;
            case 3: for (int k = 0; k < 4; k++) o[k] = a[k] - b[k]; break;
            case 4: for (int k = 0; k < 4; k++) o[k] = a[k] * b[k] + c[k]; break;
            case 5: for (int k = 0; k < 4; k++) o[k] = a[k] * b[k]; break;
            case 6: { float v = 1.0f / a[0]; o[0] = o[1] = o[2] = o[3] = v; break; }
            case 8: { float v = a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; o[0] = o[1] = o[2] = o[3] = v; break; }
            case 9: { float v = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]; o[0] = o[1] = o[2] = o[3] = v; break; }
            case 10: for (int k = 0; k < 4; k++) o[k] = a[k] < b[k] ? a[k] : b[k]; break;
            case 11: for (int k = 0; k < 4; k++) o[k] = a[k] > b[k] ? a[k] : b[k]; break;
            case 18: for (int k = 0; k < 4; k++) o[k] = a[k] * b[k] + (1 - a[k]) * c[k]; break;
            case 80: for (int k = 0; k < 4; k++) o[k] = a[k] > 0.5f ? b[k] : c[k]; break;
            case 88: for (int k = 0; k < 4; k++) o[k] = a[k] >= 0 ? b[k] : c[k]; break;
            }
        }
        if (x->scale != 1) for (int k = 0; k < 4; k++) o[k] *= x->scale;
        if (x->sat) for (int k = 0; k < 4; k++) o[k] = o[k] < 0 ? 0 : o[k] > 1 ? 1 : o[k];
        if (x->coissue_next) { pend = 1; continue; }
        /* write this result (and a pending partner's, sources already read) */
        if (pend) {
            const SIns* y = &p->ins[i - 1];
            for (int k = 0; k < 4; k++) if (y->mask >> k & 1) R[y->dst][k] = res[0][k];
            for (int k = 0; k < 4; k++) if (x->mask >> k & 1) R[x->dst][k] = res[1][k];
            pend = 0;
        } else {
            for (int k = 0; k < 4; k++) if (x->mask >> k & 1) R[x->dst][k] = o[k];
        }
    }
    return 1;
}

/* ---- draw ---- */

/* q = m * 2^x, m in [0.5, 1): ceil(-log2 q) - 1 = -x and q * 2^(-x + 13)
 * = m * 8192, so no log2f / exp2f per pixel. */
static float wdepth(float q) {
    if (q >= 1.0f) return 0.0f;
    if (q <= 1.0f / 65536.0f) return 65535.0f;
    uint32_t u, mu;
    memcpy(&u, &q, 4);   /* normal here: q in (2^-16, 1); frexpf by hand (bare metal has no libm) */
    int x = (int)((u >> 23) & 255) - 126;
    mu = (u & 0x7fffffu) | 0x3f000000u;
    float m;
    memcpy(&m, &mu, 4);
    float e = (float)-x;
    if (e < 0) e = 0;
    float v = e * 4096.0f + 8192.0f - floorf(m * 8192.0f);
    return v < 0 ? 0 : v > 65535.0f ? 65535.0f : v;
}

static inline float blend_f(int f, const float* s, const float* d, int k) {
    switch (f) {
    case 1: return 0;
    case 2: return 1;
    case 3: return s[k];
    case 4: return 1 - s[k];
    case 5: return s[3];
    case 6: return 1 - s[3];
    case 7: return d[3];
    case 8: return 1 - d[3];
    case 9: return d[k];
    case 10: return 1 - d[k];
    case 11: if (k == 3) return 1; { float a = s[3], b = 1 - d[3]; return a < b ? a : b; }
    default: return 0;
    }
}

#define MAXV 48    /* interpolated scalars */

typedef struct {
    float x, y, z, q;
    float a[MAXV];
} SVert;

typedef struct {
    GpsSoft* g;
    const uint8_t* R;
    int nv;                   /* scalars in SVert.a */
    int off_c[2], off_t[8], off_fogz;
    int persp;
    int left, top, right, bottom;
    PsRun run;
    const SRes* fog_tab;
    float fog_col[4];
    int depth_mode, zfunc, zwrite, bits;
    float zbias;
    float alpha_ref;
    int alpha_func, fog_mode, fog_flags, logic, blend, cm;
    int f_srgb, f_drgb, f_sa, f_da, op_rgb, op_a;
    float depth_bias;
    float consts[16][4];
    float Rf[NREGS][4];   /* the register file: constants set once per draw */
    int nocull;   /* lines and points are drawn as quads of either winding */
} Draw;

static void fetch(const Draw* D, const GpsLayoutInfo* L, const uint8_t* vb, uint32_t stride, uint32_t i, float yo, SVert* o) {
    const uint8_t* v = vb + (size_t)i * stride;
    for (int k = 0; k < D->nv; k++) o->a[k] = 0;
    if (D->off_c[0] >= 0) { o->a[D->off_c[0]] = o->a[D->off_c[0] + 1] = o->a[D->off_c[0] + 2] = o->a[D->off_c[0] + 3] = 1; }
    for (int t = 0; t < 8; t++) if (D->off_t[t] >= 0) o->a[D->off_t[t] + 3] = 1;
    for (int e = 0; e < L->count; e++) {
        const GpsElem* el = &L->e[e];
        const uint8_t* q = v + el->offset;
        float c[4] = { 0, 0, 0, 1 };
        if (el->type == GPS_VTYPE_D3DCOLOR) {
            c[0] = U8F[q[2]]; c[1] = U8F[q[1]]; c[2] = U8F[q[0]]; c[3] = U8F[q[3]];
        } else for (int k = 0; k <= el->type && k < 4; k++) c[k] = gps_rdf(q, (uint32_t)k * 4);
        int dst = -1;
        if (el->usage == GPS_USAGE_POSITIONT) {
            o->x = c[0]; o->y = c[1] - yo; o->z = c[2]; o->q = c[3];
            if (D->off_fogz >= 0) o->a[D->off_fogz] = c[2];
            continue;
        }
        if (el->usage == GPS_USAGE_COLOR && el->index < 2) dst = D->off_c[el->index];
        else if (el->usage == GPS_USAGE_TEXCOORD && el->index < 8) dst = D->off_t[el->index];
        if (dst >= 0) for (int k = 0; k < 4; k++) o->a[dst + k] = c[k];
    }
}

/* Per-triangle LOD for each texld reading t# directly. */
static void tri_lod(Draw* D, const SVert* v0, const SVert* v1, const SVert* v2, float det) {
    const SProg* p = D->run.p;
    for (int i = 0; i < p->n && i < 64; i++) {
        const SIns* x = &p->ins[i];
        D->run.lod[i] = 0;
        if (x->op != 66) continue;
        int reg = x->s[0].reg;
        if (reg < REG_T || reg >= REG_T + 8) continue;
        int base = D->off_t[reg - REG_T];
        if (base < 0) continue;
        const SVert* vv[3] = { v0, v1, v2 };
        float u[3], w[3];
        for (int k = 0; k < 3; k++) {
            const float* a = vv[k]->a + base;
            float uu = a[x->s[0].swz[0]], ww = a[x->s[0].swz[1]];
            if (x->tmod) {
                float den = a[x->den];
                if (den == 0) { uu = ww = 1; } else { uu /= den; ww /= den; }
            }
            u[k] = uu; w[k] = ww;
        }
        const SRes* t = D->run.tex[x->stage];
        float dx1 = v1->x - v0->x, dy1 = v1->y - v0->y, dx2 = v2->x - v0->x, dy2 = v2->y - v0->y;
        float dudx = ((u[1] - u[0]) * dy2 - (u[2] - u[0]) * dy1) / det * t->w;
        float dudy = ((u[2] - u[0]) * dx1 - (u[1] - u[0]) * dx2) / det * t->w;
        float dvdx = ((w[1] - w[0]) * dy2 - (w[2] - w[0]) * dy1) / det * t->h;
        float dvdy = ((w[2] - w[0]) * dx1 - (w[1] - w[0]) * dx2) / det * t->h;
        float a = dudx * dudx + dvdx * dvdx, b = dudy * dudy + dvdy * dvdy;
        float m = a > b ? a : b;
        if (m < 1e-16f) m = 1e-16f;
        D->run.lod[i] = 0.5f * log2f(m) + D->run.smp[x->stage]->bias;
    }
}

static void shade(Draw* D, int px, int py, float z, float q, float* att) {
    GpsSoft* g = D->g;
    SRes* rt = g->rt;
    size_t pi = (size_t)py * rt->w + px;
    uint32_t dval = 0;
    float depth = 0;
    if (D->depth_mode) {
        if (D->depth_mode == GPS_DEPTH_W) depth = (wdepth(q) + D->depth_bias) / 65535.0f;
        else depth = z + D->zbias;
        depth = depth < 0 ? 0 : depth > 1 ? 1 : depth;
        uint32_t maxd = (1u << D->bits) - 1;
        dval = (uint32_t)(depth * (float)maxd + 0.5f);
        uint32_t cur = g->ds->depth[pi];
        int pass;
        switch (D->zfunc) {
        case 1: pass = 0; break;
        case 2: pass = dval < cur; break;
        case 3: pass = dval == cur; break;
        case 4: pass = dval <= cur; break;
        case 5: pass = dval > cur; break;
        case 6: pass = dval != cur; break;
        case 7: pass = dval >= cur; break;
        default: pass = 1; break;
        }
        if (!pass) return;
    }
    float (*R)[4] = D->Rf;
    const SProg* p = D->run.p;
    for (int k = 0; k < 32; k++) if (p->temps >> k & 1) R[REG_R + k][0] = R[REG_R + k][1] = R[REG_R + k][2] = R[REG_R + k][3] = 0;
    for (int k = 0; k < 2; k++) {
        if (D->off_c[k] >= 0) memcpy(R[REG_V + k], att + D->off_c[k], 16);
        else { float d = k == 0 ? 1.0f : 0.0f; R[REG_V + k][0] = R[REG_V + k][1] = R[REG_V + k][2] = R[REG_V + k][3] = d; }
    }
    for (int k = 0; k < 8; k++) {
        if (!(p->tex_in >> k & 1)) continue;
        if (D->off_t[k] >= 0) memcpy(R[REG_T + k], att + D->off_t[k], 16);
        else { R[REG_T + k][0] = R[REG_T + k][1] = R[REG_T + k][2] = 0; R[REG_T + k][3] = 1; }
    }
    if (!run_ps(&D->run, R)) return;
    g->pixels++;
    float c[4];
    for (int k = 0; k < 4; k++) { float v = R[REG_R][k]; c[k] = v < 0 ? 0 : v > 1 ? 1 : (v == v ? v : 0); }
    if (D->alpha_func != 8) {
        float a = c[3], b = D->alpha_ref;
        int pass;
        switch (D->alpha_func) {
        case 1: pass = 0; break;
        case 2: pass = a < b; break;
        case 3: pass = a == b; break;
        case 4: pass = a <= b; break;
        case 5: pass = a > b; break;
        case 6: pass = a != b; break;
        case 7: pass = a >= b; break;
        default: pass = 1;
        }
        if (!pass) return;
    }
    if (D->fog_mode) {
        float fog;
        if (D->fog_mode == 1) fog = D->off_c[0] >= 0 ? att[D->off_c[0] + 3] : 1.0f;
        else if (D->fog_mode == 3) fog = att[D->off_fogz];
        else {
            float i = (wdepth(q) + D->depth_bias) / 1024.0f;
            i = i < 0 ? 0 : i > 63 ? 63 : i;
            /* linear filter, clamp to edge, at (i + 0.5) / 64 */
            int i0 = (int)floorf(i), i1 = i0 + 1 > 63 ? 63 : i0 + 1;
            float f = i - (float)i0;
            const uint32_t* t = D->fog_tab->px[0];
            fog = U8F[t[i0] & 255] * (1 - f) + U8F[t[i1] & 255] * f;
        }
        fog = fog < 0 ? 0 : fog > 1 ? 1 : fog;
        for (int k = 0; k < 3; k++)
            c[k] = ((D->fog_flags & 1) ? 0 : c[k] * (1 - fog)) + ((D->fog_flags & 2) ? 0 : D->fog_col[k] * fog);
    }
    uint32_t* dp = &rt->px[0][pi];
    uint32_t dst = *dp;
    float d[4] = { U8F[dst & 255], U8F[(dst >> 8) & 255], U8F[(dst >> 16) & 255], U8F[dst >> 24] };
    if (D->logic == GPS_GLSL_LOGIC_CLEAR) c[0] = c[1] = c[2] = c[3] = 0;
    else if (D->logic == GPS_GLSL_LOGIC_SET) c[0] = c[1] = c[2] = c[3] = 1;
    else if (D->logic == GPS_GLSL_LOGIC_CINV)
        for (int k = 0; k < 4; k++) c[k] = (255.0f - floorf(c[k] * 255.0f + 0.5f)) / 255.0f;
    float o[4];
    if (D->blend == 2) {   /* logic INVERT: 1 * (1 - dst) */
        for (int k = 0; k < 4; k++) o[k] = 1 - d[k];
    } else if (D->blend) {
        for (int k = 0; k < 4; k++) {
            int sf = k < 3 ? D->f_srgb : D->f_sa, df = k < 3 ? D->f_drgb : D->f_da, op = k < 3 ? D->op_rgb : D->op_a;
            float s = c[k], dd = d[k], v;
            switch (op) {
            case 1: v = s * blend_f(sf, c, d, k) + dd * blend_f(df, c, d, k); break;
            case 2: v = s * blend_f(sf, c, d, k) - dd * blend_f(df, c, d, k); break;
            case 3: v = dd * blend_f(df, c, d, k) - s * blend_f(sf, c, d, k); break;
            case 4: v = s < dd ? s : dd; break;
            default: v = s > dd ? s : dd; break;
            }
            o[k] = v < 0 ? 0 : v > 1 ? 1 : v;
        }
    } else memcpy(o, c, sizeof o);
    uint32_t out = dst;
    for (int k = 0; k < 4; k++)
        if (D->cm >> k & 1) {
            uint32_t b = (uint32_t)(o[k] * 255.0f + 0.5f);
            out = (out & ~(255u << (8 * k))) | (b << (8 * k));
        }
    *dp = out;
    if (D->depth_mode && D->zwrite) g->ds->depth[pi] = dval;
}

static void raster_tri(Draw* D, SVert* v0, SVert* v1, SVert* v2) {
    double x0 = v0->x, y0 = v0->y, x1 = v1->x, y1 = v1->y, x2 = v2->x, y2 = v2->y;
    double area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
    if (!(area == area) || area == 0) return;
    int cull = D->nocull ? 1 : D->R[GPS_O_RASTER_CULL];
    if (cull == 2 && area > 0) return;
    if (cull != 1 && cull != 2 && area < 0) return;
    if (area < 0) { SVert* t = v1; v1 = v2; v2 = t; x1 = v1->x; y1 = v1->y; x2 = v2->x; y2 = v2->y; area = -area; }
    tri_lod(D, v0, v1, v2, (float)area);
    /* attribute planes: value at v0 + gradients (perspective: a*q and q) */
    int n = D->nv;
    float A0[MAXV + 2], DX[MAXV + 2], DY[MAXV + 2];
    double dx1 = x1 - x0, dy1 = y1 - y0, dx2 = x2 - x0, dy2 = y2 - y0;
    const SVert* vv[3] = { v0, v1, v2 };
    for (int k = 0; k < n + 2; k++) {
        double a[3];
        for (int m = 0; m < 3; m++) {
            const SVert* v = vv[m];
            double val = k < n ? v->a[k] : k == n ? v->z : v->q;
            if (D->persp && k < n) val *= v->q;
            a[m] = val;
        }
        A0[k] = (float)a[0];
        DX[k] = (float)(((a[1] - a[0]) * dy2 - (a[2] - a[0]) * dy1) / area);
        DY[k] = (float)(((a[2] - a[0]) * dx1 - (a[1] - a[0]) * dx2) / area);
    }
    double ymin = y0 < y1 ? (y0 < y2 ? y0 : y2) : (y1 < y2 ? y1 : y2);
    double ymax = y0 > y1 ? (y0 > y2 ? y0 : y2) : (y1 > y2 ? y1 : y2);
    /* clamp before the int conversion: a huge coordinate is UB as an int */
    if (ymin < D->top) ymin = D->top;
    if (ymax > D->bottom) ymax = D->bottom;
    int ys = (int)ceil(ymin), ye = (int)ceil(ymax);
    if (ys < D->top) ys = D->top;
    if (ye > D->bottom) ye = D->bottom;
    const double ex[3][2] = { { x0, y0 }, { x1, y1 }, { x2, y2 } };
    float att[MAXV];
    for (int j = ys; j < ye; j++) {
        double lo = D->left, hi = D->right;
        int empty = 0;
        for (int e = 0; e < 3 && !empty; e++) {
            double ax = ex[e][0], ay = ex[e][1], bx = ex[(e + 1) % 3][0], by = ex[(e + 1) % 3][1];
            double dx = bx - ax, dy = by - ay, cj = dx * (j - ay);
            if (dy == 0) {
                if (!(cj > 0 || (cj == 0 && dx > 0))) empty = 1;
                continue;
            }
            double t = ax + cj / dy;
            if (dy < 0) { double c = ceil(t); if (c > lo) lo = c; }       /* x >= t (left edge, inclusive) */
            else { double c = ceil(t); if (c < hi) hi = c; }              /* x < t */
        }
        if (empty || hi <= lo) continue;
        int xs = (int)lo, xe = (int)hi;
        float fx = (float)(xs - x0), fy = (float)(j - y0);
        float V[MAXV + 2];
        for (int k = 0; k < n + 2; k++) V[k] = A0[k] + DX[k] * fx + DY[k] * fy;
        for (int i = xs; i < xe; i++) {
            float q = V[n + 1];
            if (D->persp) {
                float w = q != 0 ? 1.0f / q : 0;
                for (int k = 0; k < n; k++) att[k] = V[k] * w;
            } else memcpy(att, V, (size_t)n * 4);
            shade(D, i, j, V[n], q, att);
            for (int k = 0; k < n + 2; k++) V[k] += DX[k];
        }
    }
}

static int x_draw(GpsSoft* g, const GpsRec* r, char* err, size_t errlen) {
    const uint8_t* f = r->p;
    uint32_t vs_id = gps_rd32(f, GPS_O_DRAW_VS), ps_id = gps_rd32(f, GPS_O_DRAW_PS), lay_id = gps_rd32(f, GPS_O_DRAW_LAYOUT);
    uint32_t stride = gps_rd32(f, GPS_O_DRAW_STRIDE), isz = gps_rd8(f, GPS_O_DRAW_INDEX_SIZE);
    uint32_t vcount = gps_rd32(f, GPS_O_DRAW_VCOUNT), count = gps_rd32(f, GPS_O_DRAW_COUNT);
    SRes* ps = find(g, ps_id);
    if (!ps || ps->kind != GPS_KIND_SHADER || !ps->prog || ps->stage != GPS_STAGE_PS) FAIL("ps %u was never defined as a pixel shader", ps_id);
    SRes* lay = find(g, lay_id);
    if (!lay || lay->kind != GPS_KIND_LAYOUT || !lay->size) FAIL("layout %u was never defined", lay_id);
    if (stride != lay->L.stride) FAIL("stride %u differs from layout %u's %u", stride, lay_id, lay->L.stride);
    if (vs_id) { skip(g, SK_VS); return 0; }
    if (!g->rt) FAIL("draw without TARGETS");
    if (!g->has_raster) FAIL("draw without RASTER");
    const uint8_t* R = g->raster;
    SRes *rt = g->rt, *ds = g->ds;
    uint32_t depth_mode = R[GPS_O_RASTER_DEPTH_MODE];
    if (depth_mode && !ds) FAIL("depth test without a depth target");
    if (R[GPS_O_RASTER_STENCIL_ENABLE] && (!ds || !ds->stencil)) FAIL("stencil without a D24S8 depth target");
    Draw D;
    memset(&D, 0, sizeof D);
    uint32_t sm = ps->info.sampler_mask;
    for (int n = 0; n < MAX_SLOTS; n++) {
        if (!(sm & (1u << n))) continue;
        if (!g->binds[n].tex) FAIL("shader samples slot %d, which BIND left empty", n);
        SRes* t = find(g, g->binds[n].tex);
        SRes* s = find(g, g->binds[n].smp);
        if (!t || !s) FAIL("slot %d texture %u or sampler %u was released", n, g->binds[n].tex, g->binds[n].smp);
        if (t == rt) FAIL("slot %d samples RT %u, which is the bound color target", n, g->binds[n].tex);
        if ((ps->info.cube_mask & (1u << n)) && t->kind != GPS_KIND_CUBE) FAIL("slot %d: the shader samples a cube, BIND gave kind %u", n, t->kind);
        if ((ps->info.flat_mask & (1u << n)) && t->kind == GPS_KIND_CUBE) FAIL("slot %d: the shader samples 2D, BIND gave a cube", n);
        if (t->kind == GPS_KIND_CUBE) { skip(g, SK_CUBE); return 0; }
        if (!t->px) FAIL("slot %d texture %u has no pixels (kind %u)", n, g->binds[n].tex, t->kind);
        D.run.tex[n] = t;
        D.run.smp[n] = s;
    }
    if (!ps->prog->ok) { skip(g, SK_SHADER); return 0; }
    /* Every stage a texld reads must have a texture (sampler_mask comes
     * from gps_ir_info, prog->samplers from decode: they should agree). */
    for (int n = 0; n < MAX_SLOTS; n++)
        if ((ps->prog->samplers >> n & 1) && (!D.run.tex[n] || !D.run.smp[n])) { skip(g, SK_SHADER); return 0; }
    if (R[GPS_O_RASTER_STENCIL_ENABLE]) g->sk[SK_STENCIL]++;   /* drawn, test ignored */
    const uint8_t *vbytes, *ibytes = NULL;
    uint64_t vlen = (uint64_t)vcount * stride;
    if (r->op == GPS_OP_DRAW_UP) {
        vbytes = r->nrefs ? r->refs[0].ptr : NULL;
        if (isz && count) ibytes = r->refs[r->nrefs - 1].ptr;
    } else {
        uint32_t voff = gps_rd32(f, GPS_O_DRAW_VOFF), ioff = gps_rd32(f, GPS_O_DRAW_IOFF), ib_id = gps_rd32(f, GPS_O_DRAW_IBUF);
        if (!isz && ib_id) FAIL("ibuf %u on a non-indexed draw", ib_id);
        if (isz && !ib_id) FAIL("indexed DRAW without an index buffer");
        SRes* vb = find(g, gps_rd32(f, GPS_O_DRAW_VBUF));
        if (!vb || vb->kind != GPS_KIND_VBUF) FAIL("vbuf %u is not a VBUF", gps_rd32(f, GPS_O_DRAW_VBUF));
        if (voff + vlen > vb->size) FAIL("vertices %u+%llu outside vbuf (%u bytes)", voff, (unsigned long long)vlen, vb->size);
        vbytes = vb->bytes + voff;
        if (isz) {
            SRes* ib = find(g, ib_id);
            if (!ib || ib->kind != GPS_KIND_IBUF) FAIL("ibuf %u is not an IBUF", ib_id);
            if (ioff % isz) FAIL("ioff %u is not %u-aligned", ioff, isz);
            if ((uint64_t)ioff + (uint64_t)count * isz > ib->size) FAIL("indices %u+%u outside ibuf (%u bytes)", ioff, count * isz, ib->size);
            ibytes = ib->bytes + ioff;
        }
    }
    int kind;
    uint32_t nidx;
    char e[160];
    uint32_t* idx = gps_assemble(f, ibytes, &kind, &nidx, e, sizeof(e));
    if (!idx) FAIL("%s", e);
    if (kind < 1 || kind > 3) { free(idx); skip(g, SK_PRIM); return 0; }

    D.g = g;
    D.R = R;
    D.run.p = ps->prog;
    D.persp = !R[GPS_O_RASTER_LINEAR];
    D.depth_mode = (int)depth_mode;
    D.zfunc = R[GPS_O_RASTER_ZFUNC];
    D.zwrite = R[GPS_O_RASTER_ZWRITE];
    D.bits = ds ? ds->bits : 16;
    D.zbias = depth_mode == GPS_DEPTH_Z ? gps_rdf(R, GPS_O_RASTER_Z_BIAS) : 0;
    D.alpha_func = R[GPS_O_RASTER_ALPHA_FUNC];
    D.alpha_ref = (float)R[GPS_O_RASTER_ALPHA_REF] / 255.0f;
    D.fog_mode = R[GPS_O_RASTER_FOG_MODE];
    D.fog_flags = R[GPS_O_RASTER_FOG_FLAGS];
    D.depth_bias = (float)(int32_t)gps_rd32(R, GPS_O_RASTER_DEPTH_BIAS);
    uint32_t fc = gps_rd32(R, GPS_O_RASTER_FOG_COLOR);
    for (int k = 0; k < 4; k++) D.fog_col[k] = U8F[(fc >> (8 * k)) & 255];
    if (D.fog_mode == GPS_FOG_TABLE_W) {
        D.fog_tab = find(g, gps_rd32(R, GPS_O_RASTER_FOG_TABLE));
        /* released and its id reused since RASTER checked it */
        if (!D.fog_tab || D.fog_tab->kind != GPS_KIND_TEX2D || !D.fog_tab->px || D.fog_tab->w < 64) D.fog_mode = 0;
    }
    uint32_t logic_op = R[GPS_O_RASTER_LOGIC_OP];
    D.logic = gps_glsl_logic_mode((int)logic_op);
    D.cm = logic_op == 6 ? 0 : R[GPS_O_RASTER_COLORMASK];
    D.blend = logic_op == 11 ? 2 : R[GPS_O_RASTER_BLEND] ? 1 : 0;
    D.f_srgb = R[GPS_O_RASTER_SRC_RGB]; D.f_drgb = R[GPS_O_RASTER_DST_RGB];
    D.f_sa = R[GPS_O_RASTER_SRC_ALPHA]; D.f_da = R[GPS_O_RASTER_DST_ALPHA];
    D.op_rgb = R[GPS_O_RASTER_BLEND_OP]; D.op_a = R[GPS_O_RASTER_BLEND_OP_ALPHA];
    if (D.op_rgb >= 1 && D.op_rgb <= 3 && D.op_a == D.op_rgb && D.f_srgb == 2 && D.f_drgb == 1 && D.f_sa == 2 && D.f_da == 1 && D.op_rgb == 1)
        D.blend = D.blend == 1 ? 0 : D.blend;   /* ONE, ZERO, ADD = no blend */
    /* constants: CONSTS c0..c7 unless DEF'd; c8..c15 DEF or zero */
    for (int k = 0; k < 16; k++)
        for (int m = 0; m < 4; m++)
            D.consts[k][m] = (ps->prog->const_def >> k & 1) ? ps->prog->defs[k][m] : k < 8 ? g->pc[k * 4 + m] : 0.0f;
    memcpy(D.Rf[REG_C], D.consts, sizeof D.consts);
    /* varyings this program reads */
    int nv = 0;
    D.off_c[0] = D.off_c[1] = D.off_fogz = -1;
    for (int k = 0; k < 8; k++) D.off_t[k] = -1;
    int has_c[2] = { 0, 0 }, has_t[8] = { 0 };
    for (int k = 0; k < lay->L.count; k++) {
        const GpsElem* el = &lay->L.e[k];
        if (el->usage == GPS_USAGE_COLOR && el->index < 2) has_c[el->index] = 1;
        if (el->usage == GPS_USAGE_TEXCOORD && el->index < 8) has_t[el->index] = 1;
    }
    for (int k = 0; k < 2; k++)
        if (has_c[k] && ((ps->prog->color_in >> k & 1) || (k == 0 && D.fog_mode == GPS_FOG_VERTEX_ALPHA))) { D.off_c[k] = nv; nv += 4; }
    for (int k = 0; k < 8; k++)
        if (has_t[k] && (ps->prog->tex_in >> k & 1) && nv + 4 <= MAXV - 1) { D.off_t[k] = nv; nv += 4; }
    if (D.fog_mode == GPS_FOG_Z) D.off_fogz = nv++;
    D.nv = nv;

    int left = (int32_t)gps_rd32(R, GPS_O_RASTER_SCISSOR_LEFT), top = (int32_t)gps_rd32(R, GPS_O_RASTER_SCISSOR_TOP);
    int right = (int32_t)gps_rd32(R, GPS_O_RASTER_SCISSOR_RIGHT), bottom = (int32_t)gps_rd32(R, GPS_O_RASTER_SCISSOR_BOTTOM);
    if (left < 0) left = 0;
    if (top < 0) top = 0;
    if (right > rt->w) right = rt->w;
    if (bottom > rt->h) bottom = rt->h;
    if (g->has_vp) {
        if (left < g->vp_x) left = g->vp_x;
        if (top < g->vp_y) top = g->vp_y;
        if (right > g->vp_x + g->vp_w) right = g->vp_x + g->vp_w;
        if (bottom > g->vp_y + g->vp_h) bottom = g->vp_y + g->vp_h;
    }
    if (right <= left || bottom <= top || !nidx) { free(idx); return 0; }
    D.left = left; D.top = top; D.right = right; D.bottom = bottom;
    float yo = D.persp ? 0.0625f : 0.0f;
    SVert tv[4];
    if (kind == 3) {
        for (uint32_t i = 0; i + 2 < nidx; i += 3) {
            for (int m = 0; m < 3; m++) fetch(&D, &lay->L, vbytes, stride, idx[i + m], yo, &tv[m]);
            raster_tri(&D, &tv[0], &tv[1], &tv[2]);
        }
    } else {
        /* Points: a 1x1 square around the vertex. Lines: a quad one pixel
         * across the minor axis (GL's diamond-exit rule, near enough), the
         * attributes of each end carried along its side. */
        D.nocull = 1;
        int step = kind == 1 ? 1 : 2;
        for (uint32_t i = 0; i + (uint32_t)step - 1 < nidx; i += (uint32_t)step) {
            fetch(&D, &lay->L, vbytes, stride, idx[i], yo, &tv[0]);
            if (kind == 1) tv[2] = tv[0];
            else fetch(&D, &lay->L, vbytes, stride, idx[i + 1], yo, &tv[2]);
            tv[1] = tv[0];
            tv[3] = tv[2];
            float ox = 0, oy = 0, ex = 0, ey = 0;
            if (kind == 1) { ox = 0.5f; ey = 0.5f; }
            else if (fabsf(tv[2].x - tv[0].x) >= fabsf(tv[2].y - tv[0].y)) oy = 0.5f;
            else ox = 0.5f;
            tv[0].x -= ox + ex; tv[0].y -= oy + ey;
            tv[1].x += ox - ex; tv[1].y += oy - ey;
            tv[2].x -= ox - ex; tv[2].y -= oy - ey;
            tv[3].x += ox + ex; tv[3].y += oy + ey;
            if (kind == 1) { tv[2].x = tv[0].x; tv[2].y = tv[0].y + 1; tv[3].x = tv[1].x; tv[3].y = tv[1].y + 1; }
            raster_tri(&D, &tv[0], &tv[1], &tv[3]);
            raster_tri(&D, &tv[0], &tv[3], &tv[2]);
        }
    }
    free(idx);
    return 0;
}

/* ---- clear, readback, present ---- */

static int x_clear(GpsSoft* g, const GpsRec* r, char* err, size_t errlen) {
    const uint8_t* f = r->p;
    uint32_t mask = gps_rd8(f, GPS_O_CLEAR_MASK), cmask = gps_rd8(f, GPS_O_CLEAR_COLORMASK);
    if (mask & ~(uint32_t)(GPS_CLEAR_COLOR | GPS_CLEAR_DEPTH | GPS_CLEAR_STENCIL)) FAIL("mask %u", mask);
    if (!g->rt) FAIL("clear without TARGETS");
    int left = (int32_t)gps_rd32(f, GPS_O_CLEAR_LEFT), top = (int32_t)gps_rd32(f, GPS_O_CLEAR_TOP);
    int right = (int32_t)gps_rd32(f, GPS_O_CLEAR_RIGHT), bottom = (int32_t)gps_rd32(f, GPS_O_CLEAR_BOTTOM);
    if (right < left || bottom < top) FAIL("inverted clear rect");
    if ((mask & GPS_CLEAR_DEPTH) && !g->ds) FAIL("depth clear without a depth target");
    uint32_t st = gps_rd32(f, GPS_O_CLEAR_STENCIL);
    if (mask & GPS_CLEAR_STENCIL) {
        if (!g->ds || !g->ds->stencil) FAIL("stencil clear without a D24S8 depth target");
        if (st > 255) FAIL("stencil %u", st);
    }
    float z = gps_rdf(f, GPS_O_CLEAR_Z);
    if (!isfinite(z)) FAIL("clear z %g", z);
    SRes* rt = g->rt;
    if (left < 0) left = 0;
    if (top < 0) top = 0;
    if (right > rt->w) right = rt->w;
    if (bottom > rt->h) bottom = rt->h;
    if (right <= left || bottom <= top) return 0;
    if (mask & GPS_CLEAR_COLOR) {
        uint32_t c = gps_rd32(f, GPS_O_CLEAR_RGBA), keep = 0;
        for (int k = 0; k < 4; k++) if (!(cmask >> k & 1)) keep |= 255u << (8 * k);
        for (int y = top; y < bottom; y++) {
            uint32_t* p = rt->px[0] + (size_t)y * rt->w;
            if (!keep) for (int x = left; x < right; x++) p[x] = c;
            else for (int x = left; x < right; x++) p[x] = (p[x] & keep) | (c & ~keep);
        }
    }
    if (mask & GPS_CLEAR_DEPTH) {
        float zc = z < 0 ? 0 : z > 1 ? 1 : z;
        uint32_t d = (uint32_t)(zc * (float)((1u << g->ds->bits) - 1) + 0.5f);
        for (int y = top; y < bottom; y++) {
            uint32_t* p = g->ds->depth + (size_t)y * g->ds->w;
            for (int x = left; x < right; x++) p[x] = d;
        }
    }
    return 0;
}

static int x_readback(GpsSoft* g, const GpsRec* r, char* err, size_t errlen) {
    const uint8_t* f = r->p;
    SRes* rt = find(g, gps_rd32(f, GPS_O_READBACK_RT));
    if (!rt || rt->kind != GPS_KIND_RT) FAIL("readback rt %u is not an RT", gps_rd32(f, GPS_O_READBACK_RT));
    int x = (int32_t)gps_rd32(f, GPS_O_READBACK_X), y = (int32_t)gps_rd32(f, GPS_O_READBACK_Y);
    int w = (int32_t)gps_rd32(f, GPS_O_READBACK_W), h = (int32_t)gps_rd32(f, GPS_O_READBACK_H);
    uint32_t pitch = gps_rd32(f, GPS_O_READBACK_PITCH);
    if (!rect_in(x, y, w, h, rt->w, rt->h)) FAIL("rect %d,%d %dx%d outside %dx%d", x, y, w, h, rt->w, rt->h);
    if (!r->nrefs) FAIL("readback without a destination");
    for (int row = 0; row < h; row++)
        memcpy(r->refs[0].ptr + (size_t)row * pitch, rt->px[0] + (size_t)(y + row) * rt->w + x, (size_t)w * 4);
    return 0;
}

static int x_present(GpsSoft* g, const GpsRec* r, char* err, size_t errlen) {
    const uint8_t* f = r->p;
    SRes* rt = find(g, gps_rd32(f, GPS_O_PRESENT_RT));
    if (!rt || rt->kind != GPS_KIND_RT) FAIL("present rt %u is not an RT", gps_rd32(f, GPS_O_PRESENT_RT));
    uint32_t gid = gps_rd32(f, GPS_O_PRESENT_GAMMA);
    SRes* lut = gid ? find(g, gid) : NULL;
    if (gid && (!lut || lut->kind != GPS_KIND_TEX2D || lut->w != 256 || lut->h != 1)) FAIL("gamma table %u is not a 256x1 TEX2D", gid);
    int x = (int32_t)gps_rd32(f, GPS_O_PRESENT_X), y = (int32_t)gps_rd32(f, GPS_O_PRESENT_Y);
    int w = (int32_t)gps_rd32(f, GPS_O_PRESENT_W), h = (int32_t)gps_rd32(f, GPS_O_PRESENT_H);
    if (!rect_in(x, y, w, h, rt->w, rt->h)) FAIL("rect %d,%d %dx%d outside %dx%d", x, y, w, h, rt->w, rt->h);
    if (!g->on_present) return 0;
    GpsPresentInfo info = { gps_rd32(f, GPS_O_PRESENT_SURFACE), gps_rd32(f, GPS_O_PRESENT_STAMP),
                            (int32_t)gps_rd32(f, GPS_O_PRESENT_DST_X), (int32_t)gps_rd32(f, GPS_O_PRESENT_DST_Y), w, h };
    size_t n = (size_t)w * h * 4;
    if (g->tmp_len < n) {
        free(g->tmp);
        g->tmp = (uint8_t*)malloc(n);
        g->tmp_len = g->tmp ? n : 0;
        if (!g->tmp) FAIL("out of memory");
    }
    uint32_t* out = (uint32_t*)g->tmp;
    for (int row = 0; row < h; row++) {
        const uint32_t* s = rt->px[0] + (size_t)(y + row) * rt->w + x;
        uint32_t* d = out + (size_t)row * w;
        if (!lut) { memcpy(d, s, (size_t)w * 4); continue; }
        const uint32_t* L = lut->px[0];
        for (int i = 0; i < w; i++) {
            uint32_t c = s[i];
            d[i] = (L[c & 255] & 255) | (L[(c >> 8) & 255] & 0xff00) | (L[(c >> 16) & 255] & 0xff0000) | 0xff000000u;
        }
    }
    g->on_present(g->user, &info, g->tmp);
    return 0;
}

static int execute(void* b, const GpsRec* r, char* err, size_t errlen) {
    GpsSoft* g = (GpsSoft*)b;
    switch (r->op) {
    case GPS_OP_CREATE: return x_create(g, r, err, errlen);
    case GPS_OP_UPLOAD: return x_upload(g, r, err, errlen);
    case GPS_OP_RELEASE: return x_release(g, r, err, errlen);
    case GPS_OP_SHADER: return x_shader(g, r, err, errlen);
    case GPS_OP_LAYOUT: return x_layout(g, r, err, errlen);
    case GPS_OP_SAMPLER: return x_sampler(g, r, err, errlen);
    case GPS_OP_TARGETS: return x_targets(g, r, err, errlen);
    case GPS_OP_VIEWPORT: return x_viewport(g, r, err, errlen);
    case GPS_OP_RASTER: return x_raster(g, r, err, errlen);
    case GPS_OP_BIND: return x_bind(g, r, err, errlen);
    case GPS_OP_CONSTS: return x_consts(g, r, err, errlen);
    case GPS_OP_DRAW:
    case GPS_OP_DRAW_UP: return x_draw(g, r, err, errlen);
    case GPS_OP_CLEAR: return x_clear(g, r, err, errlen);
    case GPS_OP_READBACK: return x_readback(g, r, err, errlen);
    case GPS_OP_PRESENT: return x_present(g, r, err, errlen);
    case GPS_OP_FENCE: {
        uint32_t k = gps_rd8(r->p, GPS_O_FENCE_KIND);
        if (k == GPS_FENCEK_FENCE) return 0;
        UNSUP("occlusion queries (no GPS_CAP_OCCLUSION)");
    }
    case GPS_OP_MARK: return 0;
    case GPS_OP_COPY: UNSUP("not produced by any frontend this executor serves yet");
    default: return fail(err, errlen, GPS_ERR_UNKNOWN_OP, "unknown op %u", r->op);
    }
}

const GpsBackendOps gps_soft_ops = { caps, execute, destroy };

static void* soft_create(GpsPresentFn present, void* user) { return gps_soft_new(present, user); }
static void soft_status(void* b, uint32_t* skipped, char* info, size_t n) { gps_soft_status((GpsSoft*)b, skipped, info, n); }

const GpsInlineBackend gps_soft_backend = { "cpu", soft_create, &gps_soft_ops, soft_status };
