/* engine/wine/gps/gps_gles.c -- GPU stream v2 on GLES 3 / GL 3.3 core. See
 * gps_gles.h. Follows lib/gpu-stream-webgl.js record by record; the comments
 * name its methods. The contract checks shared with the null executor
 * (lifetimes, layouts, raster, assembly) already ran in gps_exec.c. */
#include "gps_gles.h"

#ifndef GLES_SILENCE_DEPRECATION
#define GLES_SILENCE_DEPRECATION 1
#endif
#ifndef GL_SILENCE_DEPRECATION
#define GL_SILENCE_DEPRECATION 1
#endif

#if __has_include(<OpenGLES/ES3/gl.h>)
#include <OpenGLES/ES3/gl.h>
#define GPS_HAVE_GL 1
#elif __has_include(<GLES3/gl3.h>)
#include <GLES3/gl3.h>
#define GPS_HAVE_GL 1
#elif __has_include(<OpenGL/gl3.h>)
#include <OpenGL/gl3.h>
#define GPS_HAVE_GL 1
#endif

#ifndef GPS_HAVE_GL

int gps_gles_available(void) { return 0; }
GpsGles* gps_gles_new(void) { return NULL; }
void gps_gles_on_present(GpsGles* g, GpsPresentFn fn, void* user) { (void)g; (void)fn; (void)user; }
void gps_gles_unbind(GpsGles* g) { (void)g; }
const char* gps_gles_renderer(GpsGles* g) { (void)g; return "none"; }
const GpsBackendOps gps_gles_ops = { 0, 0, 0 };

#else

#include "gps_ir_glsl.h"
#include "gps_layout.h"

#include <math.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define MAX_SLOTS 8
#define MAX_PS_CONSTS 8

typedef struct GRes GRes;
struct GRes {
    uint32_t id;
    uint8_t kind, filled;
    int w, h, levels;
    /* RT / DS / textures */
    GLuint tex, fbo, rb;
    GRes* depth;              /* RT: attached DS */
    int stencil, bits, fresh; /* DS */
    int lazy;                 /* TEX2D/CUBE: name only, storage at the first UPLOAD or use */
    /* buffers */
    uint8_t* bytes;
    uint32_t size;
    /* SHADER */
    int stage;
    uint8_t* ir;
    uint32_t ir_bytes;
    uint64_t ir_hash;
    GpsIrInfo info;
    /* LAYOUT */
    uint8_t* payload;
    uint32_t payload_len;
    GpsLayoutInfo L;
    uint64_t lhash;
    /* SAMPLER */
    uint8_t u, v, min, mag, mip, max_level;
    float bias, border[4];
};

typedef struct {
    uint64_t k[3];
    GLuint prog;
    GLint target, vp, vs_c, ps_c, alpha_ref, depth_bias, fog_color, fog_table;
    GLint s[MAX_SLOTS], size[MAX_SLOTS], bias[MAX_SLOTS], border[MAX_SLOTS];
    uint32_t vs_constants;
} Prog;

struct GpsGles {
    int profile;              /* 0 GLSL ES 3.00, 1 GLSL 330 */
    GpsCaps caps;
    char renderer[128];
    GRes** res;
    uint32_t cap, used;
    Prog** progs;
    uint32_t pcap, pused;
    GRes* rt;                 /* TARGETS */
    GRes* ds;
    uint32_t rt_id, ds_id;
    int has_vp, vp_x, vp_y, vp_w, vp_h;
    float vp_zmin, vp_zmax;
    int has_raster;
    uint8_t raster[GPS_SZ_RASTER];
    struct { uint32_t tex, smp; } binds[MAX_SLOTS];
    float pc[MAX_PS_CONSTS * 4];
    float vc[256 * 4];
    float vtmp[256 * 4];
    GLuint vao, vbo, ibo;
    uint32_t vb_off, ib_off;   /* streaming ring cursors; UINT32_MAX = orphan next */
    struct { uint32_t key; GLuint so; } samp[64];   /* sampler objects by state */
    int nsamp;
    uint32_t attr_mask;
    GLuint present_prog, present_vbo, present_fbo, present_tex;
    GLint present_area, present_image, present_gamma, present_use;
    int present_w, present_h;
    uint8_t* zero;
    size_t zero_len;
    uint8_t* tmp;
    size_t tmp_len;
    GpsPresentFn on_present;
    void* user;
};

int gps_gles_available(void) { return 1; }

static int fail(char* err, size_t n, int code, const char* fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(err, n, fmt, ap);
    va_end(ap);
    return code;
}
#define FAIL(...) return fail(err, errlen, GPS_ERR_EXECUTOR, __VA_ARGS__)
#define UNSUP(...) return fail(err, errlen, GPS_ERR_UNSUPPORTED, __VA_ARGS__)

static void* scratch(uint8_t** buf, size_t* len, size_t need, int zero) {
    if (*len < need) {
        free(*buf);
        *buf = (uint8_t*)(zero ? calloc(1, need) : malloc(need));
        *len = *buf ? need : 0;
        return *buf;
    }
    if (zero) memset(*buf, 0, need);
    return *buf;
}

/* ---- resource map ---- */

#define TOMB ((GRes*)1)

static GRes* find(GpsGles* g, uint32_t id) {
    if (!g->cap || !id) return NULL;
    uint32_t m = g->cap - 1, i = (id * 2654435761u) & m;
    for (uint32_t n = 0; n < g->cap; n++, i = (i + 1) & m) {
        GRes* r = g->res[i];
        if (!r) return NULL;
        if (r != TOMB && r->id == id) return r;
    }
    return NULL;
}

static int put(GpsGles* g, GRes* r) {
    if ((g->used + 1) * 2 > g->cap) {
        uint32_t ncap = g->cap ? g->cap * 2 : 256, ocap = g->cap;
        GRes** old = g->res;
        GRes** nr = (GRes**)calloc(ncap, sizeof(GRes*));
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

static void unput(GpsGles* g, GRes* r) {
    uint32_t m = g->cap - 1, i = (r->id * 2654435761u) & m;
    for (uint32_t n = 0; n < g->cap; n++, i = (i + 1) & m)
        if (g->res[i] == r) { g->res[i] = TOMB; return; }
}

static void free_gl(GpsGles* g, GRes* r) {
    if (r->fbo) glDeleteFramebuffers(1, &r->fbo);
    if (r->tex) glDeleteTextures(1, &r->tex);
    if (r->rb) glDeleteRenderbuffers(1, &r->rb);
    free(r->bytes);
    free(r->ir);
    free(r->payload);
    (void)g;
    free(r);
}

/* ---- programs ---- */

static Prog* prog_find(GpsGles* g, const uint64_t k[3]) {
    if (!g->pcap) return NULL;
    uint32_t m = g->pcap - 1, i = (uint32_t)(k[0] ^ k[1] * 31 ^ k[2] * 131) & m;
    for (uint32_t n = 0; n < g->pcap; n++, i = (i + 1) & m) {
        Prog* p = g->progs[i];
        if (!p) return NULL;
        if (!memcmp(p->k, k, sizeof(p->k))) return p;
    }
    return NULL;
}

static void prog_put(GpsGles* g, Prog* p) {
    if ((g->pused + 1) * 2 > g->pcap) {
        uint32_t ncap = g->pcap ? g->pcap * 2 : 64, ocap = g->pcap;
        Prog** old = g->progs;
        g->progs = (Prog**)calloc(ncap, sizeof(Prog*));
        g->pcap = ncap;
        g->pused = 0;
        for (uint32_t i = 0; i < ocap; i++) if (old[i]) prog_put(g, old[i]);
        free(old);
    }
    uint32_t m = g->pcap - 1, i = (uint32_t)(p->k[0] ^ p->k[1] * 31 ^ p->k[2] * 131) & m;
    while (g->progs[i]) i = (i + 1) & m;
    g->progs[i] = p;
    g->pused++;
}

static GLuint compile(GLenum type, const char* src, char* err, size_t errlen) {
    GLuint s = glCreateShader(type);
    glShaderSource(s, 1, &src, NULL);
    glCompileShader(s);
    GLint ok = 0;
    glGetShaderiv(s, GL_COMPILE_STATUS, &ok);
    if (!ok) {
        char log[600] = {0};
        glGetShaderInfoLog(s, sizeof(log) - 1, NULL, log);
        snprintf(err, errlen, "%s shader compile failed: %s", type == GL_VERTEX_SHADER ? "vertex" : "fragment", log);
        glDeleteShader(s);
        return 0;
    }
    return s;
}

static GLuint link(const char* vs, const char* fs, char* err, size_t errlen) {
    GLuint v = compile(GL_VERTEX_SHADER, vs, err, errlen);
    if (!v) return 0;
    GLuint f = compile(GL_FRAGMENT_SHADER, fs, err, errlen);
    if (!f) { glDeleteShader(v); return 0; }
    GLuint p = glCreateProgram();
    glAttachShader(p, v);
    glAttachShader(p, f);
    glLinkProgram(p);
    glDeleteShader(v);
    glDeleteShader(f);
    GLint ok = 0;
    glGetProgramiv(p, GL_LINK_STATUS, &ok);
    if (!ok) {
        char log[600] = {0};
        glGetProgramInfoLog(p, sizeof(log) - 1, NULL, log);
        snprintf(err, errlen, "program link failed: %s", log);
        glDeleteProgram(p);
        return 0;
    }
    return p;
}

/* ---- lifecycle ---- */

static GLint geti(GLenum e) { GLint v = 0; glGetIntegerv(e, &v); return v; }

GpsGles* gps_gles_new(void) {
    const char* ver = (const char*)glGetString(GL_VERSION);
    if (!ver) return NULL;
    GpsGles* g = (GpsGles*)calloc(1, sizeof(GpsGles));
    if (!g) return NULL;
    g->profile = strstr(ver, "OpenGL ES") ? 0 : 1;
    const char* rnd = (const char*)glGetString(GL_RENDERER);
    snprintf(g->renderer, sizeof(g->renderer), "%s | %s", rnd ? rnd : "?", ver);
    while (glGetError() != GL_NO_ERROR) {}
    int units = geti(GL_MAX_TEXTURE_IMAGE_UNITS);
    int vuni = geti(GL_MAX_VERTEX_UNIFORM_COMPONENTS) / 4;
    int vary = geti(GL_MAX_VARYING_COMPONENTS) / 4;
    int attrs = geti(GL_MAX_VERTEX_ATTRIBS);
    while (glGetError() != GL_NO_ERROR) {}
    /* BORDER_LINEAR: a BORDER axis with linear filtering is filtered in the
     * shader from NEAREST fetches (gps_ir_glsl.c tex_filtered, the variant's
     * filt_* slots), as upstream's WebGL executor does. Without it software
     * GL declines every GL_CLAMP + GL_LINEAR draw (reason 10) and Quake 3 /
     * Hexen II drew nearly every frame in the guest's rasterizer. */
    g->caps.flags = GPS_CAP_STENCIL | GPS_CAP_BORDER_LINEAR | (vuni >= 258 && vary >= 11 && attrs >= 16 ? GPS_CAP_VS_IR : 0);
    g->caps.max_texture = (uint32_t)geti(GL_MAX_TEXTURE_SIZE);
    g->caps.max_samplers = units >= GPS_GLSL_DST_UNIT + 1 ? MAX_SLOTS : (uint32_t)(units > 4 ? units - 2 : 2);
    g->caps.max_aniso = 1;
    g->caps.formats = (1u << GPS_FMT_A8B8G8R8) | (1u << GPS_FMT_D16) | (1u << GPS_FMT_D24S8);
    glGenVertexArrays(1, &g->vao);
    glGenBuffers(1, &g->vbo);
    glGenBuffers(1, &g->ibo);
    g->vb_off = g->ib_off = UINT32_MAX;
    return g;
}

void gps_gles_on_present(GpsGles* g, GpsPresentFn fn, void* user) { g->on_present = fn; g->user = user; }
const char* gps_gles_renderer(GpsGles* g) { return g ? g->renderer : "none"; }

void gps_gles_unbind(GpsGles* g) {
    (void)g;
    glBindFramebuffer(GL_FRAMEBUFFER, 0);
    glUseProgram(0);
    glBindVertexArray(0);
    glBindBuffer(GL_ARRAY_BUFFER, 0);
    glBindBuffer(GL_ELEMENT_ARRAY_BUFFER, 0);
    for (int u = GPS_GLSL_DST_UNIT; u >= 0; u--) {
        glActiveTexture(GL_TEXTURE0 + u);
        glBindTexture(GL_TEXTURE_2D, 0);
        glBindTexture(GL_TEXTURE_CUBE_MAP, 0);
        glBindSampler((GLuint)u, 0);
    }
    glDisable(GL_DEPTH_TEST);
    glDisable(GL_STENCIL_TEST);
    glDisable(GL_SCISSOR_TEST);
    glDisable(GL_CULL_FACE);
    glDisable(GL_POLYGON_OFFSET_FILL);
    glDisable(GL_BLEND);
    glColorMask(1, 1, 1, 1);
    glDepthMask(1);
    glStencilMask(0xff);
    glPixelStorei(GL_UNPACK_ALIGNMENT, 4);
    glPixelStorei(GL_UNPACK_ROW_LENGTH, 0);
    glPixelStorei(GL_PACK_ALIGNMENT, 4);
}

static void destroy(void* b) {
    GpsGles* g = (GpsGles*)b;
    if (!g) return;
    glBindFramebuffer(GL_FRAMEBUFFER, 0);
    for (uint32_t i = 0; i < g->cap; i++)
        if (g->res[i] && g->res[i] != TOMB) free_gl(g, g->res[i]);
    for (uint32_t i = 0; i < g->pcap; i++)
        if (g->progs[i]) { glDeleteProgram(g->progs[i]->prog); free(g->progs[i]); }
    if (g->vao) glDeleteVertexArrays(1, &g->vao);
    for (int i = 0; i < g->nsamp; i++) glDeleteSamplers(1, &g->samp[i].so);
    if (g->vbo) glDeleteBuffers(1, &g->vbo);
    if (g->ibo) glDeleteBuffers(1, &g->ibo);
    if (g->present_prog) glDeleteProgram(g->present_prog);
    if (g->present_vbo) glDeleteBuffers(1, &g->present_vbo);
    if (g->present_fbo) glDeleteFramebuffers(1, &g->present_fbo);
    if (g->present_tex) glDeleteTextures(1, &g->present_tex);
    gps_gles_unbind(g);
    free(g->res);
    free(g->progs);
    free(g->zero);
    free(g->tmp);
    free(g);
}

static void caps(void* b, GpsCaps* out) { *out = ((GpsGles*)b)->caps; }

/* ---- resources (_create, _upload, _release) ---- */

static int full_chain(int w, int h) {
    int n = 1;
    while ((w >> n) > 0 || (h >> n) > 0) n++;
    return n;
}

static int define(GpsGles* g, const GpsRec* r, uint32_t id, int kind, GRes** out, char* err, size_t errlen) {
    GRes* prev = find(g, id);
    if (prev) {
        /* SHADER/LAYOUT/SAMPLER may fill an id CREATEd with the same kind, once */
        if (r->op != GPS_OP_CREATE && prev->kind == kind && !prev->filled && !prev->tex && !prev->bytes) {
            prev->filled = 1;
            *out = prev;
            return 0;
        }
        FAIL("id %u is already live (kind %u)", id, prev->kind);
    }
    GRes* e = (GRes*)calloc(1, sizeof(GRes));
    if (!e) FAIL("out of memory");
    e->id = id;
    if (!put(g, e)) { free(e); FAIL("out of memory"); }
    e->kind = (uint8_t)kind;
    e->filled = r->op != GPS_OP_CREATE;
    *out = e;
    return 0;
}

static int x_create(GpsGles* g, const GpsRec* r, char* err, size_t errlen) {
    const uint8_t* f = r->p;
    uint32_t id = gps_rd32(f, GPS_O_CREATE_ID), kind = gps_rd8(f, GPS_O_CREATE_KIND), fmt = gps_rd8(f, GPS_O_CREATE_FMT);
    uint32_t levels = gps_rd16(f, GPS_O_CREATE_LEVELS);
    int w = (int32_t)gps_rd32(f, GPS_O_CREATE_WIDTH), h = (int32_t)gps_rd32(f, GPS_O_CREATE_HEIGHT);
    uint32_t size = gps_rd32(f, GPS_O_CREATE_SIZE);
    if (kind == GPS_KIND_VBUF || kind == GPS_KIND_IBUF) {
        if (!(size >= 1 && size <= (64u << 20)) || (uint32_t)w != size || h != 1 || levels != 1 || fmt != 0)
            FAIL("buffer CREATE size %u %dx%d levels %u fmt %u", size, w, h, levels, fmt);
        GRes* e;
        int rc = define(g, r, id, kind, &e, err, errlen);
        if (rc) return rc;
        e->bytes = (uint8_t*)calloc(1, size);
        if (!e->bytes) FAIL("out of memory for a %u-byte buffer", size);
        e->size = size;
        return 0;
    }
    if (kind == GPS_KIND_SHADER || kind == GPS_KIND_LAYOUT || kind == GPS_KIND_SAMPLER) {
        GRes* e;
        return define(g, r, id, kind, &e, err, errlen);
    }
    int limit = (int)g->caps.max_texture;
    if (!(w >= 1 && h >= 1 && w <= limit && h <= limit)) FAIL("bad dimensions %dx%d", w, h);
    if (kind == GPS_KIND_RT) {
        if (fmt != GPS_FMT_A8B8G8R8 || levels != 1) UNSUP("RT fmt %u levels %u", fmt, levels);
    } else if (kind == GPS_KIND_DS) {
        if ((fmt != GPS_FMT_D16 && fmt != GPS_FMT_D24S8) || levels != 1) UNSUP("DS fmt %u levels %u (want D16 or D24S8, 1)", fmt, levels);
    } else if (kind == GPS_KIND_TEX2D || kind == GPS_KIND_CUBE) {
        if (fmt != GPS_FMT_A8B8G8R8) UNSUP("%s fmt %u (only A8B8G8R8; producers convert at UPLOAD)", kind == GPS_KIND_CUBE ? "CUBE" : "TEX2D", fmt);
        if (kind == GPS_KIND_CUBE && w != h) FAIL("CUBE %dx%d is not square", w, h);
        if (!(levels >= 1 && (int)levels <= full_chain(w, h))) FAIL("%u levels for %dx%d", levels, w, h);
    } else UNSUP("CREATE kind %u", kind);
    GRes* e;
    int rc = define(g, r, id, kind, &e, err, errlen);
    if (rc) return rc;
    e->w = w; e->h = h; e->levels = (int)levels;
    while (glGetError() != GL_NO_ERROR) {}
    glPixelStorei(GL_UNPACK_ALIGNMENT, 1);
    glPixelStorei(GL_UNPACK_ROW_LENGTH, 0);
    if (kind == GPS_KIND_RT) {
        void* z = scratch(&g->zero, &g->zero_len, (size_t)w * h * 4, 1);
        if (!z) FAIL("out of memory");
        glGenTextures(1, &e->tex);
        glActiveTexture(GL_TEXTURE0);
        glBindTexture(GL_TEXTURE_2D, e->tex);
        glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, w, h, 0, GL_RGBA, GL_UNSIGNED_BYTE, z);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAX_LEVEL, 0);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
        glGenFramebuffers(1, &e->fbo);
        glBindFramebuffer(GL_FRAMEBUFFER, e->fbo);
        glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, e->tex, 0);
        if (glCheckFramebufferStatus(GL_FRAMEBUFFER) != GL_FRAMEBUFFER_COMPLETE) FAIL("RT framebuffer incomplete");
    } else if (kind == GPS_KIND_DS) {
        e->stencil = fmt == GPS_FMT_D24S8;
        e->bits = e->stencil ? 24 : 16;
        e->fresh = 1;
        glGenRenderbuffers(1, &e->rb);
        glBindRenderbuffer(GL_RENDERBUFFER, e->rb);
        glRenderbufferStorage(GL_RENDERBUFFER, e->stencil ? GL_DEPTH24_STENCIL8 : GL_DEPTH_COMPONENT16, w, h);
    } else {
        /* Storage waits for the first UPLOAD (tex_storage): a CREATE is
         * nearly always followed by a whole-level upload, and allocating
         * zeros then overwriting them made every texture two transfers. */
        glGenTextures(1, &e->tex);
        e->lazy = 1;
    }
    GLenum e2 = glGetError();
    if (e2 != GL_NO_ERROR) FAIL("allocation of %dx%d kind %u failed (GL error 0x%x)", w, h, kind, e2);
    return 0;
}

/* Give a lazy texture its storage: zeros (what CREATE promises), except that
 * level 0 of a 2D texture takes `px` when the first upload covers it whole.
 * Levels 0..levels-1 only: MAX_LEVEL makes that a complete texture. Leaves
 * the texture bound on unit 0. Returns 1 when px was consumed. */
static int tex_storage(GpsGles* g, GRes* e, const void* px) {
    GLenum tgt = e->kind == GPS_KIND_CUBE ? GL_TEXTURE_CUBE_MAP : GL_TEXTURE_2D;
    glActiveTexture(GL_TEXTURE0);
    glBindTexture(tgt, e->tex);
    if (!e->lazy) return 0;
    e->lazy = 0;
    void* z = scratch(&g->zero, &g->zero_len, (size_t)e->w * e->h * 4, 1);
    for (int face = 0; face < (e->kind == GPS_KIND_CUBE ? 6 : 1); face++)
        for (int i = 0; i < e->levels; i++) {
            int lw = e->w >> i > 0 ? e->w >> i : 1, lh = e->h >> i > 0 ? e->h >> i : 1;
            const void* data = px && i == 0 ? px : z;
            if (data == z) glPixelStorei(GL_UNPACK_ROW_LENGTH, 0);
            glTexImage2D(e->kind == GPS_KIND_CUBE ? (GLenum)(GL_TEXTURE_CUBE_MAP_POSITIVE_X + face) : GL_TEXTURE_2D,
                         i, GL_RGBA8, lw, lh, 0, GL_RGBA, GL_UNSIGNED_BYTE, data);
        }
    glTexParameteri(tgt, GL_TEXTURE_MAX_LEVEL, (GLint)e->levels - 1);
    return px != NULL;
}

static int x_upload(GpsGles* g, const GpsRec* r, char* err, size_t errlen) {
    const uint8_t* f = r->p;
    uint32_t id = gps_rd32(f, GPS_O_UPLOAD_ID);
    GRes* t = find(g, id);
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
    int levels = t->kind == GPS_KIND_RT ? 1 : t->levels;
    if ((int)level >= levels) FAIL("level %u of %d", level, levels);
    int lw = t->w >> level > 0 ? t->w >> level : 1, lh = t->h >> level > 0 ? t->h >> level : 1;
    if (!(w >= 1 && h >= 1) || x < 0 || y < 0 || x + w > lw || y + h > lh) FAIL("rect %d,%d %dx%d outside %dx%d", x, y, w, h, lw, lh);
    if (pitch < (uint32_t)w * 4 || (uint64_t)bytes < (uint64_t)pitch * (h - 1) + (uint64_t)w * 4)
        FAIL("pitch %u / bytes %u too small for %dx%d", pitch, bytes, w, h);
    int flip = t->kind == GPS_KIND_RT;
    const uint8_t* px = src;
    glPixelStorei(GL_UNPACK_ALIGNMENT, 1);
    if (!flip && (pitch & 3) == 0) {
        glPixelStorei(GL_UNPACK_ROW_LENGTH, (GLint)(pitch / 4));
    } else {
        uint8_t* out = (uint8_t*)scratch(&g->tmp, &g->tmp_len, (size_t)w * h * 4, 0);
        if (!out) FAIL("out of memory");
        for (int row = 0; row < h; row++)
            memcpy(out + (size_t)(flip ? h - 1 - row : row) * w * 4, src + (size_t)row * pitch, (size_t)w * 4);
        px = out;
        glPixelStorei(GL_UNPACK_ROW_LENGTH, 0);
    }
    if (t->lazy) {
        int whole = t->kind == GPS_KIND_TEX2D && level == 0 && x == 0 && y == 0 && w == t->w && h == t->h;
        if (tex_storage(g, t, whole ? px : NULL)) { glPixelStorei(GL_UNPACK_ROW_LENGTH, 0); return 0; }
        glPixelStorei(GL_UNPACK_ROW_LENGTH, px == src ? (GLint)(pitch / 4) : 0);   /* the zero levels reset it */
    }
    glActiveTexture(GL_TEXTURE0);
    if (t->kind == GPS_KIND_CUBE) {
        glBindTexture(GL_TEXTURE_CUBE_MAP, t->tex);
        glTexSubImage2D(GL_TEXTURE_CUBE_MAP_POSITIVE_X + face, (GLint)level, x, y, w, h, GL_RGBA, GL_UNSIGNED_BYTE, px);
    } else {
        glBindTexture(GL_TEXTURE_2D, t->tex);
        glTexSubImage2D(GL_TEXTURE_2D, (GLint)level, x, flip ? t->h - y - h : y, w, h, GL_RGBA, GL_UNSIGNED_BYTE, px);
    }
    glPixelStorei(GL_UNPACK_ROW_LENGTH, 0);
    return 0;
}

static void detach_depth(GRes* rt) {
    glBindFramebuffer(GL_FRAMEBUFFER, rt->fbo);
    glFramebufferRenderbuffer(GL_FRAMEBUFFER, GL_DEPTH_ATTACHMENT, GL_RENDERBUFFER, 0);
    glFramebufferRenderbuffer(GL_FRAMEBUFFER, GL_STENCIL_ATTACHMENT, GL_RENDERBUFFER, 0);
    rt->depth = NULL;
}

static int x_release(GpsGles* g, const GpsRec* r, char* err, size_t errlen) {
    uint32_t id = gps_rd32(r->p, GPS_O_RELEASE_ID);
    GRes* e = find(g, id);
    if (!e) FAIL("release of id %u that is not live", id);
    if (e->kind == GPS_KIND_RT && g->rt == e) { g->rt = NULL; g->ds = NULL; }
    if (e->kind == GPS_KIND_DS) {
        if (g->ds == e) { g->rt = NULL; g->ds = NULL; }
        for (uint32_t i = 0; i < g->cap; i++) {
            GRes* o = g->res[i];
            if (o && o != TOMB && o->kind == GPS_KIND_RT && o->depth == e) detach_depth(o);
        }
    }
    glBindFramebuffer(GL_FRAMEBUFFER, 0);
    unput(g, e);
    free_gl(g, e);
    return 0;
}

static int x_shader(GpsGles* g, const GpsRec* r, char* err, size_t errlen) {
    const uint8_t* f = r->p;
    uint32_t stage = gps_rd8(f, GPS_O_SHADER_STAGE), n = gps_rd32(f, GPS_O_SHADER_IR_BYTES);
    if (stage != GPS_STAGE_PS && stage != GPS_STAGE_VS) FAIL("stage %u", stage);
    if (stage == GPS_STAGE_VS && !(g->caps.flags & GPS_CAP_VS_IR)) UNSUP("vertex shaders (no GPS_CAP_VS_IR on this context)");
    GpsIrShader s = { (int)stage, r->tail, n };
    GpsIrInfo info;
    const char* e = NULL;
    if (gps_ir_info(&s, &info, &e)) UNSUP("%s IR: %s", stage ? "pixel" : "vertex", e ? e : "rejected");
    if (stage == GPS_STAGE_PS && (info.sampler_mask >> g->caps.max_samplers))
        UNSUP("sampler slots 0x%x (caps %u)", info.sampler_mask, g->caps.max_samplers);
    GRes* d;
    int rc = define(g, r, gps_rd32(f, GPS_O_SHADER_ID), GPS_KIND_SHADER, &d, err, errlen);
    if (rc) return rc;
    d->stage = (int)stage;
    d->ir = (uint8_t*)malloc(n ? n : 1);
    if (!d->ir) FAIL("out of memory");
    memcpy(d->ir, r->tail, n);
    d->ir_bytes = n;
    d->ir_hash = gps_ir_hash(r->tail, n) ^ (uint64_t)stage;
    d->info = info;
    return 0;
}

static int x_layout(GpsGles* g, const GpsRec* r, char* err, size_t errlen) {
    GpsLayoutInfo L;
    char e[160];
    if (gps_layout_parse(r, &L, e, sizeof(e))) FAIL("%s", e);
    if (!L.programmable)
        for (int i = 0; i < L.count; i++)
            if (L.e[i].usage == GPS_USAGE_TEXCOORD && L.e[i].index >= 8) UNSUP("TEXCOORD%u", L.e[i].index);
    GRes* d;
    int rc = define(g, r, gps_rd32(r->p, GPS_O_LAYOUT_ID), GPS_KIND_LAYOUT, &d, err, errlen);
    if (rc) return rc;
    d->L = L;
    d->payload_len = r->plen;
    d->payload = (uint8_t*)malloc(r->plen);
    if (!d->payload) FAIL("out of memory");
    memcpy(d->payload, r->p, r->plen);
    /* The id is not part of the program: hash from the count on. */
    d->lhash = gps_ir_hash(r->p + 4, r->plen - 4);
    return 0;
}

static int x_sampler(GpsGles* g, const GpsRec* r, char* err, size_t errlen) {
    const uint8_t* f = r->p;
    uint32_t a[3] = { gps_rd8(f, GPS_O_SAMPLER_ADDRESS_U), gps_rd8(f, GPS_O_SAMPLER_ADDRESS_V), gps_rd8(f, GPS_O_SAMPLER_ADDRESS_W) };
    for (int i = 0; i < 3; i++)
        if (a[i] == GPS_ADDR_MIRRORONCE) UNSUP("address MIRRORONCE (no GPS_CAP_MIRRORONCE)");
    if (gps_rd8(f, GPS_O_SAMPLER_MAX_ANISO) > g->caps.max_aniso)
        UNSUP("max_aniso %u (caps %u)", gps_rd8(f, GPS_O_SAMPLER_MAX_ANISO), g->caps.max_aniso);
    GRes* d;
    int rc = define(g, r, gps_rd32(f, GPS_O_SAMPLER_ID), GPS_KIND_SAMPLER, &d, err, errlen);
    if (rc) return rc;
    d->u = (uint8_t)a[0]; d->v = (uint8_t)a[1];
    d->min = (uint8_t)gps_rd8(f, GPS_O_SAMPLER_MIN); d->mag = (uint8_t)gps_rd8(f, GPS_O_SAMPLER_MAG);
    d->mip = (uint8_t)gps_rd8(f, GPS_O_SAMPLER_MIP); d->max_level = (uint8_t)gps_rd8(f, GPS_O_SAMPLER_MAX_LEVEL);
    d->bias = gps_rdf(f, GPS_O_SAMPLER_LOD_BIAS);
    uint32_t c = gps_rd32(f, GPS_O_SAMPLER_BORDER);
    d->border[0] = (float)(c & 255) / 255.0f; d->border[1] = (float)((c >> 8) & 255) / 255.0f;
    d->border[2] = (float)((c >> 16) & 255) / 255.0f; d->border[3] = (float)(c >> 24) / 255.0f;
    return 0;
}

/* ---- state ---- */

static int x_targets(GpsGles* g, const GpsRec* r, char* err, size_t errlen) {
    uint32_t cid = gps_rd32(r->p, GPS_O_TARGETS_COLOR), did = gps_rd32(r->p, GPS_O_TARGETS_DEPTH);
    if (!cid) UNSUP("implicit backbuffer target");
    GRes* rt = find(g, cid);
    if (!rt || rt->kind != GPS_KIND_RT) FAIL("color target %u is not an RT", cid);
    GRes* ds = did ? find(g, did) : NULL;
    if (did && (!ds || ds->kind != GPS_KIND_DS)) FAIL("depth target %u is not a DS", did);
    if (ds && (ds->w != rt->w || ds->h != rt->h)) FAIL("depth %dx%d differs from color %dx%d", ds->w, ds->h, rt->w, rt->h);
    glBindFramebuffer(GL_FRAMEBUFFER, rt->fbo);
    if (rt->depth != ds) {
        if (rt->depth) detach_depth(rt);
        if (ds) {
            glFramebufferRenderbuffer(GL_FRAMEBUFFER, GL_DEPTH_ATTACHMENT, GL_RENDERBUFFER, ds->rb);
            if (ds->stencil) glFramebufferRenderbuffer(GL_FRAMEBUFFER, GL_STENCIL_ATTACHMENT, GL_RENDERBUFFER, ds->rb);
        }
        if (glCheckFramebufferStatus(GL_FRAMEBUFFER) != GL_FRAMEBUFFER_COMPLETE) FAIL("color/depth framebuffer incomplete");
        rt->depth = ds;
    }
    if (ds && ds->fresh) {
        /* A created DS starts at depth 1.0 (far), stencil 0. */
        glDisable(GL_SCISSOR_TEST);
        glDepthMask(1);
        glClearDepthf(1.0f);
        GLbitfield bits = GL_DEPTH_BUFFER_BIT;
        if (ds->stencil) { glStencilMask(0xff); glClearStencil(0); bits |= GL_STENCIL_BUFFER_BIT; }
        glClear(bits);
        ds->fresh = 0;
    }
    g->rt = rt; g->ds = ds; g->rt_id = cid; g->ds_id = did;
    g->has_vp = 0;
    return 0;
}

static int x_viewport(GpsGles* g, const GpsRec* r, char* err, size_t errlen) {
    if (!g->rt) FAIL("VIEWPORT without TARGETS");
    const uint8_t* f = r->p;
    int x = (int32_t)gps_rd32(f, GPS_O_VIEWPORT_X), y = (int32_t)gps_rd32(f, GPS_O_VIEWPORT_Y);
    int w = (int32_t)gps_rd32(f, GPS_O_VIEWPORT_W), h = (int32_t)gps_rd32(f, GPS_O_VIEWPORT_H);
    if (!(x >= 0 && y >= 0 && w >= 1 && h >= 1 && x + w <= g->rt->w && y + h <= g->rt->h))
        FAIL("rect %d,%d %dx%d outside %dx%d", x, y, w, h, g->rt->w, g->rt->h);
    g->has_vp = 1;
    g->vp_x = x; g->vp_y = y; g->vp_w = w; g->vp_h = h;
    g->vp_zmin = gps_rdf(f, GPS_O_VIEWPORT_ZMIN);
    g->vp_zmax = gps_rdf(f, GPS_O_VIEWPORT_ZMAX);
    return 0;
}

static int x_raster(GpsGles* g, const GpsRec* r, char* err, size_t errlen) {
    const uint8_t* f = r->p;
    if (gps_rd8(f, GPS_O_RASTER_BLEND) &&
        (gps_rd8(f, GPS_O_RASTER_DST_RGB) == 11 || gps_rd8(f, GPS_O_RASTER_DST_ALPHA) == 11))
        UNSUP("SRC_ALPHA_SATURATE as a destination factor");
    if (gps_rd8(f, GPS_O_RASTER_FILL) != 3) UNSUP("fill %u", gps_rd8(f, GPS_O_RASTER_FILL));
    if (gps_glsl_logic_mode(gps_rd8(f, GPS_O_RASTER_LOGIC_OP)) == GPS_GLSL_LOGIC_DST)
        UNSUP("logic_op %u reads the destination (no GPS_CAP_LOGIC_OP)", gps_rd8(f, GPS_O_RASTER_LOGIC_OP));
    if (gps_rd8(f, GPS_O_RASTER_FOG_MODE) == GPS_FOG_TABLE_W) {
        GRes* t = find(g, gps_rd32(f, GPS_O_RASTER_FOG_TABLE));
        if (!t || t->kind != GPS_KIND_TEX2D) FAIL("fog table %u is not a TEX2D", gps_rd32(f, GPS_O_RASTER_FOG_TABLE));
        if (t->w != 64 || t->h != 1) FAIL("fog table is %dx%d, not 64x1", t->w, t->h);
    }
    memcpy(g->raster, f, GPS_SZ_RASTER);
    g->has_raster = 1;
    return 0;
}

static int x_bind(GpsGles* g, const GpsRec* r, char* err, size_t errlen) {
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
        GRes* s = find(g, smp);
        if (!s || s->kind != GPS_KIND_SAMPLER) FAIL("slot %u sampler %u is not a sampler", slot, smp);
        if (!s->filled) FAIL("sampler %u was never defined", smp);
        g->binds[slot].tex = tex;
        g->binds[slot].smp = smp;
    }
    return 0;
}

static int x_consts(GpsGles* g, const GpsRec* r, char* err, size_t errlen) {
    uint32_t stage = gps_rd8(r->p, GPS_O_CONSTS_STAGE), first = gps_rd16(r->p, GPS_O_CONSTS_FIRST);
    uint32_t n = gps_rd32(r->p, GPS_O_CONSTS_COUNT);
    if (stage != GPS_STAGE_PS && stage != GPS_STAGE_VS) FAIL("stage %u", stage);
    uint32_t max = stage == GPS_STAGE_VS ? 256 : MAX_PS_CONSTS;
    if (first + n > max) UNSUP("constants %u+%u > %u", first, n, max);
    float* dst = (stage == GPS_STAGE_VS ? g->vc : g->pc) + first * 4;
    for (uint32_t i = 0; i < n * 4; i++) dst[i] = gps_rdf(r->tail, i * 4);
    return 0;
}

/* ---- draw ---- */

static const GLenum BLEND_F[12] = { 0, GL_ZERO, GL_ONE, GL_SRC_COLOR, GL_ONE_MINUS_SRC_COLOR, GL_SRC_ALPHA,
    GL_ONE_MINUS_SRC_ALPHA, GL_DST_ALPHA, GL_ONE_MINUS_DST_ALPHA, GL_DST_COLOR, GL_ONE_MINUS_DST_COLOR,
    GL_SRC_ALPHA_SATURATE };
static const GLenum STENCIL_OP[9] = { 0, GL_KEEP, GL_ZERO, GL_REPLACE, GL_INCR, GL_DECR, GL_INVERT, GL_INCR_WRAP, GL_DECR_WRAP };

static GLenum blend_eq(uint32_t o) {
    return o == 1 ? GL_FUNC_ADD : o == 2 ? GL_FUNC_SUBTRACT : o == 3 ? GL_FUNC_REVERSE_SUBTRACT : o == 4 ? GL_MIN : GL_MAX;
}

static Prog* program(GpsGles* g, GRes* ps, GRes* vs, GRes* lay, const GpsGlslVariant* v, char* err, size_t errlen) {
    uint64_t k[3] = { ps->ir_hash, vs ? vs->ir_hash * 3 + 1 : lay->lhash, gps_glsl_variant_hash(v) };
    Prog* p = prog_find(g, k);
    if (p) return p;
    GpsGlslOpts o;
    memset(&o, 0, sizeof(o));
    o.profile = g->profile;
    o.variant = v;
    const char* e = NULL;
    GpsIrShader pss = { 1, ps->ir, ps->ir_bytes };
    char* fsrc = gps_ir_to_glsl(&pss, &o, &e);
    if (!fsrc) { snprintf(err, errlen, "pixel shader: %s", e ? e : "translation failed"); return NULL; }
    char* vsrc;
    if (vs) {
        GpsIrShader vss = { 0, vs->ir, vs->ir_bytes };
        vsrc = gps_ir_to_glsl(&vss, &o, &e);
    } else vsrc = gps_ir_default_vs(lay->payload, lay->payload_len, &o, &e);
    if (!vsrc) { free(fsrc); snprintf(err, errlen, "vertex shader: %s", e ? e : "translation failed"); return NULL; }
    GLuint prog = link(vsrc, fsrc, err, errlen);
    if (!prog && getenv("BERRRY_GPS_SHADER_LOG"))
        fprintf(stderr, "[gps] %s\n--- vertex ---\n%s\n--- fragment ---\n%s\n", err, vsrc, fsrc);
    free(vsrc);
    free(fsrc);
    if (!prog) return NULL;
    p = (Prog*)calloc(1, sizeof(Prog));
    if (!p) { glDeleteProgram(prog); snprintf(err, errlen, "out of memory"); return NULL; }
    memcpy(p->k, k, sizeof(k));
    p->prog = prog;
#define U(name) glGetUniformLocation(prog, name)
    p->target = U("gps_target"); p->vp = U("gps_vp");
    p->vs_c = U("d3d_vs_c"); if (p->vs_c < 0) p->vs_c = U("d3d_vs_c[0]");
    p->ps_c = U("d3d_ps_c"); if (p->ps_c < 0) p->ps_c = U("d3d_ps_c[0]");
    p->alpha_ref = U("gps_alpha_ref"); p->depth_bias = U("gps_depth_bias");
    p->fog_color = U("gps_fog_color"); p->fog_table = U("gps_fog_table");
    for (int n = 0; n < MAX_SLOTS; n++) {
        char b[24];
        snprintf(b, sizeof b, "d3d_s%d", n); p->s[n] = U(b);
        snprintf(b, sizeof b, "gps_size%d", n); p->size[n] = U(b);
        snprintf(b, sizeof b, "gps_bias%d", n); p->bias[n] = U(b);
        snprintf(b, sizeof b, "gps_border%d", n); p->border[n] = U(b);
    }
#undef U
    p->vs_constants = vs ? vs->info.vs_constants : 0;
    prog_put(g, p);
    return p;
}

/* Vertex and index data stream through one big buffer each: append with an
 * unsynchronized map, orphan (glBufferData NULL) when it is full. A
 * glBufferData per draw costs a driver allocation per draw, which on Mali
 * held NFS II SE (1000+ draws a frame) to ~1.5 frames/s. */
#define STREAM_VB (4u << 20)
#define STREAM_IB (1u << 20)
static uint32_t stream(GLenum tgt, uint32_t* off, uint32_t cap, const void* data, uint32_t n) {
    if (n > cap) {   /* one oversized draw: its own allocation, orphan again next time */
        glBufferData(tgt, (GLsizeiptr)n, data, GL_STREAM_DRAW);
        *off = UINT32_MAX;
        return 0;
    }
    uint32_t o = *off == UINT32_MAX ? UINT32_MAX : (*off + 15u) & ~15u;
    if (o == UINT32_MAX || o + n > cap) {
        glBufferData(tgt, (GLsizeiptr)cap, NULL, GL_STREAM_DRAW);
        o = 0;
    }
    void* p = n ? glMapBufferRange(tgt, (GLintptr)o, (GLsizeiptr)n,
                                   GL_MAP_WRITE_BIT | GL_MAP_UNSYNCHRONIZED_BIT | GL_MAP_INVALIDATE_RANGE_BIT) : NULL;
    if (p) {
        memcpy(p, data, n);
        glUnmapBuffer(tgt);
    } else if (n) {
        glBufferSubData(tgt, (GLintptr)o, (GLsizeiptr)n, data);
    }
    *off = o + n;
    return o;
}

/* Texture state rides on sampler objects, never on the texture: changing a
 * texture's parameters while an earlier draw still reads it makes a tiler
 * (Mali, PowerVR, Apple) copy the texture, per draw. */
static GLuint sampler(GpsGles* g, GLenum ws, GLenum wt, GLenum minf, GLenum magf) {
#define SIDX(e) ((e) == GL_REPEAT ? 0u : (e) == GL_MIRRORED_REPEAT ? 1u : (e) == GL_CLAMP_TO_EDGE ? 2u : \
                 (e) == GL_NEAREST ? 3u : (e) == GL_LINEAR ? 4u : (e) == GL_NEAREST_MIPMAP_NEAREST ? 5u : \
                 (e) == GL_LINEAR_MIPMAP_NEAREST ? 6u : (e) == GL_NEAREST_MIPMAP_LINEAR ? 7u : 8u)
    uint32_t key = 1u | SIDX(ws) << 4 | SIDX(wt) << 8 | SIDX(minf) << 12 | SIDX(magf) << 16;
#undef SIDX
    for (int i = 0; i < g->nsamp; i++) if (g->samp[i].key == key) return g->samp[i].so;
    GLuint so = 0;
    glGenSamplers(1, &so);
    glSamplerParameteri(so, GL_TEXTURE_WRAP_S, (GLint)ws);
    glSamplerParameteri(so, GL_TEXTURE_WRAP_T, (GLint)wt);
    glSamplerParameteri(so, GL_TEXTURE_WRAP_R, GL_CLAMP_TO_EDGE);
    glSamplerParameteri(so, GL_TEXTURE_MIN_FILTER, (GLint)minf);
    glSamplerParameteri(so, GL_TEXTURE_MAG_FILTER, (GLint)magf);
    if (g->nsamp < (int)(sizeof g->samp / sizeof g->samp[0])) {
        g->samp[g->nsamp].key = key;
        g->samp[g->nsamp++].so = so;
    }   /* else (never: 9^4 states, a few used) it leaks one name per draw */
    return so;
}

static void attrib(GpsGles* g, uint32_t loc, const GpsElem* e, uint32_t stride, uint32_t base, uint32_t* mask) {
    int color = e->type == GPS_VTYPE_D3DCOLOR;
    glVertexAttribPointer(loc, color ? 4 : e->type + 1, color ? GL_UNSIGNED_BYTE : GL_FLOAT, color ? GL_TRUE : GL_FALSE,
                          (GLsizei)stride, (const void*)(uintptr_t)(base + e->offset));
    *mask |= 1u << loc;
    (void)g;
}

static int x_draw(GpsGles* g, const GpsRec* r, char* err, size_t errlen) {
    const uint8_t* f = r->p;
    uint32_t vs_id = gps_rd32(f, GPS_O_DRAW_VS), ps_id = gps_rd32(f, GPS_O_DRAW_PS), lay_id = gps_rd32(f, GPS_O_DRAW_LAYOUT);
    uint32_t stride = gps_rd32(f, GPS_O_DRAW_STRIDE), isz = gps_rd8(f, GPS_O_DRAW_INDEX_SIZE), prim = gps_rd8(f, GPS_O_DRAW_PRIM);
    uint32_t vcount = gps_rd32(f, GPS_O_DRAW_VCOUNT), count = gps_rd32(f, GPS_O_DRAW_COUNT);
    GRes* ps = find(g, ps_id);
    if (!ps || ps->kind != GPS_KIND_SHADER || !ps->ir || ps->stage != GPS_STAGE_PS) FAIL("ps %u was never defined as a pixel shader", ps_id);
    GRes* lay = find(g, lay_id);
    if (!lay || lay->kind != GPS_KIND_LAYOUT || !lay->payload) FAIL("layout %u was never defined", lay_id);
    if (stride != lay->L.stride) FAIL("stride %u differs from layout %u's %u", stride, lay_id, lay->L.stride);
    GRes* vs = NULL;
    if (vs_id) {
        vs = find(g, vs_id);
        if (!vs || vs->kind != GPS_KIND_SHADER || !vs->ir || vs->stage != GPS_STAGE_VS) FAIL("vs %u was never defined as a vertex shader", vs_id);
    }
    if (!g->rt) FAIL("draw without TARGETS");
    if (!g->has_raster) FAIL("draw without RASTER");
    const uint8_t* R = g->raster;
    GRes *rt = g->rt, *ds = g->ds;
    uint32_t depth_mode = R[GPS_O_RASTER_DEPTH_MODE];
    if (depth_mode && !ds) FAIL("depth test without a depth target");
    if (R[GPS_O_RASTER_STENCIL_ENABLE] && (!ds || !ds->stencil)) FAIL("stencil without a D24S8 depth target");
    GRes* tex[MAX_SLOTS] = {0};
    GRes* smp[MAX_SLOTS] = {0};
    uint32_t sm = ps->info.sampler_mask;
    for (int n = 0; n < MAX_SLOTS; n++) {
        if (!(sm & (1u << n))) continue;
        if (!g->binds[n].tex) FAIL("shader samples slot %d, which BIND left empty", n);
        tex[n] = find(g, g->binds[n].tex);
        smp[n] = find(g, g->binds[n].smp);
        if (!tex[n] || !smp[n]) FAIL("slot %d texture %u or sampler %u was released", n, g->binds[n].tex, g->binds[n].smp);
        if (tex[n] == rt) FAIL("slot %d samples RT %u, which is the bound color target", n, g->binds[n].tex);
        if ((ps->info.cube_mask & (1u << n)) && tex[n]->kind != GPS_KIND_CUBE) FAIL("slot %d: the shader samples a cube, BIND gave kind %u", n, tex[n]->kind);
        if ((ps->info.flat_mask & (1u << n)) && tex[n]->kind == GPS_KIND_CUBE) FAIL("slot %d: the shader samples 2D, BIND gave a cube", n);
    }
    uint32_t fog_mode = R[GPS_O_RASTER_FOG_MODE];
    if (vs) {
        if (depth_mode == GPS_DEPTH_W) UNSUP("W depth with a vertex shader");
        if (fog_mode == GPS_FOG_TABLE_W || fog_mode == GPS_FOG_Z) UNSUP("fog_mode %u with a vertex shader", fog_mode);
        if (fog_mode == GPS_FOG_VERTEX_ALPHA && !vs->info.vs_fog) UNSUP("vertex fog with a vertex shader that writes no oFog");
        if (R[GPS_O_RASTER_LINEAR]) UNSUP("linear varyings with a vertex shader");
        if (gps_rdf(R, GPS_O_RASTER_Z_BIAS) != 0 || gps_rdf(R, GPS_O_RASTER_SLOPE_BIAS) != 0) UNSUP("z_bias/slope_bias with a vertex shader");
    }
    /* Vertex and index bytes (drawBytes). */
    const uint8_t *vbytes, *ibytes = NULL;
    uint64_t vlen = (uint64_t)vcount * stride;
    if (r->op == GPS_OP_DRAW_UP) {
        vbytes = r->nrefs ? r->refs[0].ptr : NULL;
        if (isz && count) ibytes = r->refs[r->nrefs - 1].ptr;
    } else {
        uint32_t voff = gps_rd32(f, GPS_O_DRAW_VOFF), ioff = gps_rd32(f, GPS_O_DRAW_IOFF), ib_id = gps_rd32(f, GPS_O_DRAW_IBUF);
        if (!isz && ib_id) FAIL("ibuf %u on a non-indexed draw", ib_id);
        if (isz && !ib_id) FAIL("indexed DRAW without an index buffer");
        GRes* vb = find(g, gps_rd32(f, GPS_O_DRAW_VBUF));
        if (!vb || vb->kind != GPS_KIND_VBUF) FAIL("vbuf %u is not a VBUF", gps_rd32(f, GPS_O_DRAW_VBUF));
        if (voff + vlen > vb->size) FAIL("vertices %u+%llu outside vbuf (%u bytes)", voff, (unsigned long long)vlen, vb->size);
        vbytes = vb->bytes + voff;
        if (isz) {
            GRes* ib = find(g, ib_id);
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

    /* Program variant. */
    GpsGlslVariant v;
    memset(&v, 0, sizeof(v));
    gps_glsl_variant_raster(&v, R);
    for (int n = 0; n < MAX_SLOTS; n++)
        if (tex[n]) gps_glsl_variant_slot(&v, n, tex[n]->kind, smp[n]->u, smp[n]->v, smp[n]->min, smp[n]->mag, smp[n]->mip);
    /* Programmed inputs: the layout element of each DCL'd semantic. */
    const GpsElem* in_elem[16] = {0};
    if (vs) {
        for (int i = 0; i < vs->info.n_inputs; i++) {
            const GpsElem* el = NULL;
            for (int k = 0; k < lay->L.count; k++)
                if (lay->L.e[k].usage == vs->info.inputs[i].usage && lay->L.e[k].index == vs->info.inputs[i].usage_index) el = &lay->L.e[k];
            if (!el) { free(idx); FAIL("layout has no usage %u index %u for vertex input v%u", vs->info.inputs[i].usage, vs->info.inputs[i].usage_index, vs->info.inputs[i].reg); }
            in_elem[vs->info.inputs[i].reg & 15] = el;
            if (el->type == GPS_VTYPE_D3DCOLOR) v.vs_color_mask |= (uint16_t)(1u << vs->info.inputs[i].reg);
        }
    }
    Prog* p = program(g, ps, vs, lay, &v, err, errlen);
    if (!p) { free(idx); return GPS_ERR_UNSUPPORTED; }

    /* Scissor, intersected with the viewport. */
    int left = (int32_t)gps_rd32(R, GPS_O_RASTER_SCISSOR_LEFT), top = (int32_t)gps_rd32(R, GPS_O_RASTER_SCISSOR_TOP);
    int right = (int32_t)gps_rd32(R, GPS_O_RASTER_SCISSOR_RIGHT), bottom = (int32_t)gps_rd32(R, GPS_O_RASTER_SCISSOR_BOTTOM);
    if (right > rt->w) right = rt->w;
    if (bottom > rt->h) bottom = rt->h;
    if (g->has_vp) {
        if (left < g->vp_x) left = g->vp_x;
        if (top < g->vp_y) top = g->vp_y;
        if (right > g->vp_x + g->vp_w) right = g->vp_x + g->vp_w;
        if (bottom > g->vp_y + g->vp_h) bottom = g->vp_y + g->vp_h;
    }
    if (right <= left || bottom <= top || !nidx) { free(idx); return 0; }

    glBindFramebuffer(GL_FRAMEBUFFER, rt->fbo);
    glViewport(0, 0, rt->w, rt->h);
    if (vs && g->has_vp) glDepthRangef(g->vp_zmin, g->vp_zmax); else glDepthRangef(0.0f, 1.0f);
    glEnable(GL_SCISSOR_TEST);
    glScissor(left, rt->h - bottom, right - left, bottom - top);
    if (depth_mode != GPS_DEPTH_OFF) glEnable(GL_DEPTH_TEST); else glDisable(GL_DEPTH_TEST);
    glDepthFunc(GL_NEVER + R[GPS_O_RASTER_ZFUNC] - 1);
    glDepthMask(R[GPS_O_RASTER_ZWRITE] ? GL_TRUE : GL_FALSE);
    float zb = gps_rdf(R, GPS_O_RASTER_Z_BIAS), sb = gps_rdf(R, GPS_O_RASTER_SLOPE_BIAS);
    if (depth_mode == GPS_DEPTH_Z && (zb != 0 || sb != 0)) {
        glEnable(GL_POLYGON_OFFSET_FILL);
        glPolygonOffset(sb, zb * (float)(1u << ds->bits));
    } else glDisable(GL_POLYGON_OFFSET_FILL);
    uint32_t logic_op = R[GPS_O_RASTER_LOGIC_OP];
    uint32_t cm = logic_op == 6 ? 0 : R[GPS_O_RASTER_COLORMASK];
    glColorMask(cm & 1, (cm >> 1) & 1, (cm >> 2) & 1, (cm >> 3) & 1);
    if (logic_op == 11) {
        /* INVERT: 1 * (1 - dst) */
        glEnable(GL_BLEND);
        glBlendFuncSeparate(GL_ONE_MINUS_DST_COLOR, GL_ZERO, GL_ONE_MINUS_DST_ALPHA, GL_ZERO);
        glBlendEquationSeparate(GL_FUNC_ADD, GL_FUNC_ADD);
    } else if (R[GPS_O_RASTER_BLEND]) {
        glEnable(GL_BLEND);
        glBlendFuncSeparate(BLEND_F[R[GPS_O_RASTER_SRC_RGB]], BLEND_F[R[GPS_O_RASTER_DST_RGB]],
                            BLEND_F[R[GPS_O_RASTER_SRC_ALPHA]], BLEND_F[R[GPS_O_RASTER_DST_ALPHA]]);
        glBlendEquationSeparate(blend_eq(R[GPS_O_RASTER_BLEND_OP]), blend_eq(R[GPS_O_RASTER_BLEND_OP_ALPHA]));
    } else glDisable(GL_BLEND);
    glFrontFace(GL_CCW);
    if (R[GPS_O_RASTER_STENCIL_ENABLE] && ds && ds->stencil) {
        glEnable(GL_STENCIL_TEST);
        glStencilMask(R[GPS_O_RASTER_STENCIL_WMASK]);
        GLint ref = R[GPS_O_RASTER_STENCIL_REF];
        GLuint msk = R[GPS_O_RASTER_STENCIL_MASK];
        glStencilFuncSeparate(GL_BACK, GL_NEVER + R[GPS_O_RASTER_STENCIL_FUNC] - 1, ref, msk);
        glStencilOpSeparate(GL_BACK, STENCIL_OP[R[GPS_O_RASTER_STENCIL_FAIL]], STENCIL_OP[R[GPS_O_RASTER_STENCIL_ZFAIL]], STENCIL_OP[R[GPS_O_RASTER_STENCIL_PASS]]);
        int two = R[GPS_O_RASTER_TWO_SIDED];
        glStencilFuncSeparate(GL_FRONT, GL_NEVER + R[two ? GPS_O_RASTER_CCW_FUNC : GPS_O_RASTER_STENCIL_FUNC] - 1, ref, msk);
        glStencilOpSeparate(GL_FRONT, STENCIL_OP[R[two ? GPS_O_RASTER_CCW_FAIL : GPS_O_RASTER_STENCIL_FAIL]],
                            STENCIL_OP[R[two ? GPS_O_RASTER_CCW_ZFAIL : GPS_O_RASTER_STENCIL_ZFAIL]],
                            STENCIL_OP[R[two ? GPS_O_RASTER_CCW_PASS : GPS_O_RASTER_STENCIL_PASS]]);
    } else glDisable(GL_STENCIL_TEST);
    uint32_t cull = R[GPS_O_RASTER_CULL];
    if (cull != 1) { glEnable(GL_CULL_FACE); glCullFace(cull == 2 ? GL_BACK : GL_FRONT); }
    else glDisable(GL_CULL_FACE);
#ifdef GL_PROGRAM_POINT_SIZE
    if (g->profile == 1) glEnable(GL_PROGRAM_POINT_SIZE);
#endif

    /* Textures: per-draw parameters, as upstream. */
    for (int n = 0; n < MAX_SLOTS; n++) {
        if (!tex[n]) continue;
        GRes *t = tex[n], *s = smp[n];
        GLenum tgt = t->kind == GPS_KIND_CUBE ? GL_TEXTURE_CUBE_MAP : GL_TEXTURE_2D;
        if (t->lazy) tex_storage(g, t, NULL);
        glActiveTexture(GL_TEXTURE0 + n);
        glBindTexture(tgt, t->tex);
#define WRAP(a) (t->kind == GPS_KIND_CUBE ? GL_CLAMP_TO_EDGE : (a) == GPS_ADDR_WRAP ? GL_REPEAT : (a) == GPS_ADDR_MIRROR ? GL_MIRRORED_REPEAT : GL_CLAMP_TO_EDGE)
        GLenum ws = WRAP(s->u), wt = WRAP(s->v);
#undef WRAP
        int mip = t->kind == GPS_KIND_RT ? 0 : s->mip;
        int point = t->kind != GPS_KIND_CUBE && v.filt_min[n] != 0;
        GLenum minf = point ? (mip ? GL_NEAREST_MIPMAP_NEAREST : GL_NEAREST)
            : mip ? (s->min == 2 ? (mip == 2 ? GL_LINEAR_MIPMAP_LINEAR : GL_LINEAR_MIPMAP_NEAREST)
                                 : (mip == 2 ? GL_NEAREST_MIPMAP_LINEAR : GL_NEAREST_MIPMAP_NEAREST))
                  : (s->min == 2 ? GL_LINEAR : GL_NEAREST);
        glBindSampler((GLuint)n, sampler(g, ws, wt, minf, s->mag == 2 && !point ? GL_LINEAR : GL_NEAREST));
    }
    if (fog_mode == GPS_FOG_TABLE_W) {
        GRes* ft = find(g, gps_rd32(R, GPS_O_RASTER_FOG_TABLE));
        if (ft && ft->lazy) tex_storage(g, ft, NULL);
        glActiveTexture(GL_TEXTURE0 + GPS_GLSL_FOG_UNIT);
        glBindTexture(GL_TEXTURE_2D, ft ? ft->tex : 0);
        glBindSampler(GPS_GLSL_FOG_UNIT, sampler(g, GL_CLAMP_TO_EDGE, GL_CLAMP_TO_EDGE, GL_LINEAR, GL_LINEAR));
    }

    glUseProgram(p->prog);
    for (int n = 0; n < MAX_SLOTS; n++) {
        if (!tex[n]) continue;
        if (p->s[n] >= 0) glUniform1i(p->s[n], n);
        if (p->size[n] >= 0) glUniform4f(p->size[n], (float)tex[n]->w, (float)tex[n]->h, (float)(tex[n]->levels - 1), (float)smp[n]->max_level);
        if (p->bias[n] >= 0) glUniform1f(p->bias[n], smp[n]->bias);
        if (p->border[n] >= 0) glUniform4fv(p->border[n], 1, smp[n]->border);
    }
    if (p->fog_table >= 0) glUniform1i(p->fog_table, GPS_GLSL_FOG_UNIT);
    if (p->target >= 0) glUniform4f(p->target, (float)rt->w, (float)rt->h, 0, 0);
    if (p->alpha_ref >= 0) glUniform1f(p->alpha_ref, (float)R[GPS_O_RASTER_ALPHA_REF] / 255.0f);
    if (p->depth_bias >= 0) glUniform1f(p->depth_bias, (float)(int32_t)gps_rd32(R, GPS_O_RASTER_DEPTH_BIAS));
    if (p->fog_color >= 0) {
        uint32_t fc = gps_rd32(R, GPS_O_RASTER_FOG_COLOR);
        glUniform4f(p->fog_color, (float)(fc & 255) / 255.0f, (float)((fc >> 8) & 255) / 255.0f,
                    (float)((fc >> 16) & 255) / 255.0f, (float)(fc >> 24) / 255.0f);
    }
    if (p->ps_c >= 0) glUniform4fv(p->ps_c, MAX_PS_CONSTS, g->pc);
    if (vs) {
        if (p->vp >= 0) {
            if (g->has_vp) glUniform4f(p->vp, (float)g->vp_x, (float)g->vp_y, (float)g->vp_w, (float)g->vp_h);
            else glUniform4f(p->vp, 0, 0, (float)rt->w, (float)rt->h);
        }
        uint32_t nc = p->vs_constants;
        if (nc > 256) nc = 256;
        if (nc && p->vs_c >= 0) {
            memcpy(g->vtmp, g->vc, nc * 16);
            GpsIrShader vss = { 0, vs->ir, vs->ir_bytes };
            gps_ir_vs_apply_defs(&vss, g->vtmp, nc);
            glUniform4fv(p->vs_c, (GLsizei)nc, g->vtmp);
        }
    }

    /* Vertices. */
    glBindVertexArray(g->vao);
    glBindBuffer(GL_ARRAY_BUFFER, g->vbo);
    uint32_t vbase = stream(GL_ARRAY_BUFFER, &g->vb_off, STREAM_VB, vbytes, (uint32_t)vlen);
    uint32_t mask = 0;
    if (vs) {
        for (int i = 0; i < 16; i++) if (in_elem[i]) attrib(g, (uint32_t)i, in_elem[i], stride, vbase, &mask);
    } else {
        for (int k = 0; k < lay->L.count; k++) {
            const GpsElem* el = &lay->L.e[k];
            uint32_t loc = el->usage == GPS_USAGE_POSITIONT ? 0 : el->usage == GPS_USAGE_COLOR ? 1u + el->index : 3u + el->index;
            attrib(g, loc, el, stride, vbase, &mask);
        }
    }
    for (uint32_t i = 0; i < 16; i++) {
        if ((mask & (1u << i)) && !(g->attr_mask & (1u << i))) glEnableVertexAttribArray(i);
        if (!(mask & (1u << i)) && (g->attr_mask & (1u << i))) glDisableVertexAttribArray(i);
    }
    g->attr_mask = mask;
    GLenum mode = kind == 3 ? GL_TRIANGLES : kind == 2 ? GL_LINES : GL_POINTS;
    int direct = isz == 0 && prim != GPS_PRIM_LINESTRIP && prim != GPS_PRIM_TRIANGLESTRIP;
    if (direct) {
        glDrawArrays(mode, 0, (GLsizei)nidx);
    } else {
        glBindBuffer(GL_ELEMENT_ARRAY_BUFFER, g->ibo);
        if (vcount <= 65536) {
            uint16_t* s16 = (uint16_t*)idx;   /* narrow in place */
            for (uint32_t i = 0; i < nidx; i++) s16[i] = (uint16_t)idx[i];
            uint32_t ib = stream(GL_ELEMENT_ARRAY_BUFFER, &g->ib_off, STREAM_IB, s16, nidx * 2);
            glDrawElements(mode, (GLsizei)nidx, GL_UNSIGNED_SHORT, (const void*)(uintptr_t)ib);
        } else {
            uint32_t ib = stream(GL_ELEMENT_ARRAY_BUFFER, &g->ib_off, STREAM_IB, idx, nidx * 4);
            glDrawElements(mode, (GLsizei)nidx, GL_UNSIGNED_INT, (const void*)(uintptr_t)ib);
        }
    }
    free(idx);
    return 0;
}

/* ---- clear, readback, present ---- */

static int x_clear(GpsGles* g, const GpsRec* r, char* err, size_t errlen) {
    const uint8_t* f = r->p;
    uint32_t mask = gps_rd8(f, GPS_O_CLEAR_MASK), cmask = gps_rd8(f, GPS_O_CLEAR_COLORMASK);
    if (mask & ~(uint32_t)(GPS_CLEAR_COLOR | GPS_CLEAR_DEPTH | GPS_CLEAR_STENCIL)) FAIL("mask %u", mask);
    if (!g->rt) FAIL("clear without TARGETS");
    int left = (int32_t)gps_rd32(f, GPS_O_CLEAR_LEFT), top = (int32_t)gps_rd32(f, GPS_O_CLEAR_TOP);
    int right = (int32_t)gps_rd32(f, GPS_O_CLEAR_RIGHT), bottom = (int32_t)gps_rd32(f, GPS_O_CLEAR_BOTTOM);
    if (right < left || bottom < top) FAIL("inverted clear rect");
    GLbitfield bits = 0;
    if (mask & GPS_CLEAR_COLOR) { bits |= GL_COLOR_BUFFER_BIT; glColorMask(cmask & 1, (cmask >> 1) & 1, (cmask >> 2) & 1, (cmask >> 3) & 1); }
    if (mask & GPS_CLEAR_DEPTH) {
        if (!g->ds) FAIL("depth clear without a depth target");
        bits |= GL_DEPTH_BUFFER_BIT;
        glDepthMask(GL_TRUE);
    }
    uint32_t st = gps_rd32(f, GPS_O_CLEAR_STENCIL);
    if (mask & GPS_CLEAR_STENCIL) {
        if (!g->ds || !g->ds->stencil) FAIL("stencil clear without a D24S8 depth target");
        if (st > 255) FAIL("stencil %u", st);
        bits |= GL_STENCIL_BUFFER_BIT;
        glStencilMask(0xff);
        glClearStencil((GLint)st);
    }
    if (!bits) return 0;
    float z = gps_rdf(f, GPS_O_CLEAR_Z);
    if (!isfinite(z)) FAIL("clear z %g", z);
    glBindFramebuffer(GL_FRAMEBUFFER, g->rt->fbo);
    glEnable(GL_SCISSOR_TEST);
    glScissor(left, g->rt->h - bottom, right - left, bottom - top);
    uint32_t c = gps_rd32(f, GPS_O_CLEAR_RGBA);
    glClearColor((float)(c & 255) / 255.0f, (float)((c >> 8) & 255) / 255.0f, (float)((c >> 16) & 255) / 255.0f, (float)(c >> 24) / 255.0f);
    glClearDepthf(z);
    glClear(bits);
    return 0;
}

static int read_rect(GpsGles* g, GLuint fbo, int x, int gl_y, int w, int h, uint8_t* dst, uint32_t pitch, char* err, size_t errlen) {
    uint8_t* px = (uint8_t*)scratch(&g->tmp, &g->tmp_len, (size_t)w * h * 4, 0);
    if (!px) FAIL("out of memory");
    glBindFramebuffer(GL_FRAMEBUFFER, fbo);
    glPixelStorei(GL_PACK_ALIGNMENT, 1);
    while (glGetError() != GL_NO_ERROR) {}
    glReadPixels(x, gl_y, w, h, GL_RGBA, GL_UNSIGNED_BYTE, px);
    GLenum e = glGetError();
    if (e != GL_NO_ERROR) FAIL("readPixels GL error 0x%x", e);
    for (int row = 0; row < h; row++) memcpy(dst + (size_t)row * pitch, px + (size_t)(h - 1 - row) * w * 4, (size_t)w * 4);
    return 0;
}

static int x_readback(GpsGles* g, const GpsRec* r, char* err, size_t errlen) {
    const uint8_t* f = r->p;
    GRes* rt = find(g, gps_rd32(f, GPS_O_READBACK_RT));
    if (!rt || rt->kind != GPS_KIND_RT) FAIL("readback rt %u is not an RT", gps_rd32(f, GPS_O_READBACK_RT));
    int x = (int32_t)gps_rd32(f, GPS_O_READBACK_X), y = (int32_t)gps_rd32(f, GPS_O_READBACK_Y);
    int w = (int32_t)gps_rd32(f, GPS_O_READBACK_W), h = (int32_t)gps_rd32(f, GPS_O_READBACK_H);
    uint32_t pitch = gps_rd32(f, GPS_O_READBACK_PITCH);
    if (!(w >= 1 && h >= 1) || x < 0 || y < 0 || x + w > rt->w || y + h > rt->h) FAIL("rect %d,%d %dx%d outside %dx%d", x, y, w, h, rt->w, rt->h);
    if (!r->nrefs) FAIL("readback without a destination");
    return read_rect(g, rt->fbo, x, rt->h - y - h, w, h, r->refs[0].ptr, pitch, err, errlen);
}

static int present_program(GpsGles* g, char* err, size_t errlen) {
    if (g->present_prog) return 0;
    GpsGlslOpts o;
    memset(&o, 0, sizeof(o));
    o.profile = g->profile;
    const char* e = NULL;
    char* vs = gps_glsl_present(0, &o, &e);
    char* fs = vs ? gps_glsl_present(1, &o, &e) : NULL;
    if (!vs || !fs) { free(vs); FAIL("present shader: %s", e ? e : "?"); }
    g->present_prog = link(vs, fs, err, errlen);
    free(vs);
    free(fs);
    if (!g->present_prog) return GPS_ERR_EXECUTOR;
    g->present_area = glGetUniformLocation(g->present_prog, "area");
    g->present_image = glGetUniformLocation(g->present_prog, "image");
    g->present_gamma = glGetUniformLocation(g->present_prog, "gammaRamp");
    g->present_use = glGetUniformLocation(g->present_prog, "useGammaRamp");
    static const float quad[8] = { -1, -1, 1, -1, -1, 1, 1, 1 };
    glGenBuffers(1, &g->present_vbo);
    glBindBuffer(GL_ARRAY_BUFFER, g->present_vbo);
    glBufferData(GL_ARRAY_BUFFER, sizeof(quad), quad, GL_STATIC_DRAW);
    glGenFramebuffers(1, &g->present_fbo);
    glGenTextures(1, &g->present_tex);
    return 0;
}

static int x_present(GpsGles* g, const GpsRec* r, char* err, size_t errlen) {
    const uint8_t* f = r->p;
    GRes* rt = find(g, gps_rd32(f, GPS_O_PRESENT_RT));
    if (!rt || rt->kind != GPS_KIND_RT) FAIL("present rt %u is not an RT", gps_rd32(f, GPS_O_PRESENT_RT));
    uint32_t gid = gps_rd32(f, GPS_O_PRESENT_GAMMA);
    GRes* lut = gid ? find(g, gid) : NULL;
    if (gid && (!lut || lut->kind != GPS_KIND_TEX2D || lut->w != 256 || lut->h != 1)) FAIL("gamma table %u is not a 256x1 TEX2D", gid);
    int x = (int32_t)gps_rd32(f, GPS_O_PRESENT_X), y = (int32_t)gps_rd32(f, GPS_O_PRESENT_Y);
    int w = (int32_t)gps_rd32(f, GPS_O_PRESENT_W), h = (int32_t)gps_rd32(f, GPS_O_PRESENT_H);
    if (!(w >= 1 && h >= 1) || x < 0 || y < 0 || x + w > rt->w || y + h > rt->h) FAIL("rect %d,%d %dx%d outside %dx%d", x, y, w, h, rt->w, rt->h);
    if (!g->on_present) return 0;
    GpsPresentInfo info = { gps_rd32(f, GPS_O_PRESENT_SURFACE), gps_rd32(f, GPS_O_PRESENT_STAMP),
                            (int32_t)gps_rd32(f, GPS_O_PRESENT_DST_X), (int32_t)gps_rd32(f, GPS_O_PRESENT_DST_Y), w, h };
    size_t n = (size_t)w * h * 4;
    uint8_t* out = (uint8_t*)malloc(n);
    if (!out) FAIL("out of memory");
    int rc;
    if (!lut) {
        rc = read_rect(g, rt->fbo, x, rt->h - y - h, w, h, out, (uint32_t)w * 4, err, errlen);
    } else {
        /* The gamma ramp on the GPU: the PRESENT program into a w x h target. */
        rc = present_program(g, err, errlen);
        if (!rc) {
            glActiveTexture(GL_TEXTURE0);
            if (g->present_w < w || g->present_h < h) {
                g->present_w = w > g->present_w ? w : g->present_w;
                g->present_h = h > g->present_h ? h : g->present_h;
                glBindTexture(GL_TEXTURE_2D, g->present_tex);
                glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, g->present_w, g->present_h, 0, GL_RGBA, GL_UNSIGNED_BYTE, NULL);
                glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
                glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
                glBindFramebuffer(GL_FRAMEBUFFER, g->present_fbo);
                glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, g->present_tex, 0);
            }
            glBindFramebuffer(GL_FRAMEBUFFER, g->present_fbo);
            glDisable(GL_DEPTH_TEST); glDisable(GL_STENCIL_TEST); glDisable(GL_BLEND);
            glDisable(GL_CULL_FACE); glDisable(GL_SCISSOR_TEST); glDisable(GL_POLYGON_OFFSET_FILL);
            glColorMask(1, 1, 1, 1);
            glViewport(0, 0, w, h);
            glBindSampler(GPS_GLSL_PRESENT_IMAGE_UNIT, sampler(g, GL_CLAMP_TO_EDGE, GL_CLAMP_TO_EDGE, GL_NEAREST, GL_NEAREST));
            glBindSampler(GPS_GLSL_PRESENT_GAMMA_UNIT, sampler(g, GL_CLAMP_TO_EDGE, GL_CLAMP_TO_EDGE, GL_NEAREST, GL_NEAREST));
            glActiveTexture(GL_TEXTURE0 + GPS_GLSL_PRESENT_IMAGE_UNIT);
            glBindTexture(GL_TEXTURE_2D, rt->tex);
            glActiveTexture(GL_TEXTURE0 + GPS_GLSL_PRESENT_GAMMA_UNIT);
            if (lut->lazy) { tex_storage(g, lut, NULL); glActiveTexture(GL_TEXTURE0 + GPS_GLSL_PRESENT_GAMMA_UNIT); }
            glBindTexture(GL_TEXTURE_2D, lut->tex);
            glUseProgram(g->present_prog);
            glUniform1i(g->present_image, GPS_GLSL_PRESENT_IMAGE_UNIT);
            glUniform1i(g->present_gamma, GPS_GLSL_PRESENT_GAMMA_UNIT);
            glUniform1f(g->present_use, 1.0f);
            glUniform4f(g->present_area, (float)w / rt->w, (float)h / rt->h, (float)x / rt->w, (float)(rt->h - y - h) / rt->h);
            glBindVertexArray(g->vao);
            for (uint32_t i = 0; i < 16; i++) if (g->attr_mask & (1u << i)) glDisableVertexAttribArray(i);
            g->attr_mask = 1;
            glBindBuffer(GL_ARRAY_BUFFER, g->present_vbo);
            glEnableVertexAttribArray(0);
            glVertexAttribPointer(0, 2, GL_FLOAT, GL_FALSE, 8, 0);
            glDrawArrays(GL_TRIANGLE_STRIP, 0, 4);
            glActiveTexture(GL_TEXTURE0 + GPS_GLSL_PRESENT_IMAGE_UNIT);
            glBindTexture(GL_TEXTURE_2D, 0);
            glActiveTexture(GL_TEXTURE0 + GPS_GLSL_PRESENT_GAMMA_UNIT);
            glBindTexture(GL_TEXTURE_2D, 0);
            rc = read_rect(g, g->present_fbo, 0, 0, w, h, out, (uint32_t)w * 4, err, errlen);
        }
    }
    if (!rc) g->on_present(g->user, &info, out);
    free(out);
    return rc;
}

static int execute(void* b, const GpsRec* r, char* err, size_t errlen) {
    GpsGles* g = (GpsGles*)b;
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
        if (k == GPS_FENCEK_FENCE) { glFlush(); return 0; }
        UNSUP("occlusion queries (no GPS_CAP_OCCLUSION)");
    }
    case GPS_OP_MARK: return 0;
    case GPS_OP_COPY: UNSUP("not produced by any frontend this executor serves yet");
    default: return fail(err, errlen, GPS_ERR_UNKNOWN_OP, "unknown op %u", r->op);
    }
}

const GpsBackendOps gps_gles_ops = { caps, execute, destroy };

#endif
