/* engine/wine/gps/gps_ir_glsl.c -- GPU stream v2 shader IR -> GLSL ES 3.00.
 *
 * Contract, naming and which IR reaches which printer: gps_ir_glsl.h. This is
 * a statement-for-statement port of wine-assembly (pinned at cfdb58b61):
 *
 *   lib/d3d-shader-ir.js   read()            ir_header / ir_check_ops
 *   lib/d3d9-shader.js     compileCoreIR     ps_core
 *                          compileIR (pixel) ps_legacy (Glide's ps_1_4 IR)
 *                          compileCoreVS     vs_core
 *   lib/gpu-stream-webgl.js _program         ps_wrap (alpha test, fog, W
 *                                            depth, logic op, samplers)
 *                          _filteredTex      tex_filtered
 *                          _program (VS)     gps_ir_default_vs
 *                          _vsSource         vs_core epilogue
 *                          PRESENT_VS/FS     gps_glsl_present
 *
 * Upstream prints GLSL ES 1.00 and its backend rewrites it for WebGL2
 * (shader300: attribute/varying -> in/out, texture2D/textureCube ->
 * texture, texture2DLodEXT -> textureLod, gl_FragDepthEXT -> gl_FragDepth).
 * We print the ES 3.00 form directly; the 330 core profile only changes the
 * #version line. Upstream rewrites `texture2D(d3d_s<n>,` into its per-slot
 * `gps_tex<n>(` helper after compiling; we emit the helper call directly.
 *
 * Differences that are naming only (same values): CONSTS c0..c7 are one
 * uniform array d3d_ps_c[8] (upstream: d3d_ps_c0..7); an undefined c8..c15
 * reads vec4(0.0) (upstream: a uniform nothing sets); every vertex shader
 * writes all ten colour/texcoord varyings (upstream: the ones the pixel
 * shader reads, zero when the VS does not write them); attributes carry
 * explicit locations.
 *
 * Every program is built in two passes over the IR: a dry pass collects the
 * registers, constants and samplers for the declarations (and makes every
 * check, in upstream's order), then the real pass prints the body after the
 * header. The output buffer is the only allocation. */
#include "gps_ir_glsl.h"

#include <stdarg.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define IR_MAGIC 0x44534952u
#define IR_HEADER 32u
#define IR_INS 128u

#define V_VS20 0xfffe0200u
#define V_PS11 0xffff0101u
#define V_PS12 0xffff0102u
#define V_PS13 0xffff0103u
#define V_PS14 0xffff0104u
#define V_PS20 0xffff0200u

#define KIND_CUBE 2
#define KIND_RT 5
#define ADDR_WRAP 1
#define ADDR_MIRROR 2
#define ADDR_CLAMP 3
#define ADDR_BORDER 4

/* GL window y of a perspective draw's contract y = 0 (webgl Y_CENTRE): half
 * a pixel less a 1/16 px lift so an edge on a pixel centre follows D3D's
 * top-left rule on any 4-bit subpixel grid. Linear (Glide) draws: 0.5. */
#define Y_CENTRE "0.4375"

static const char W_DEPTH[] =
    "float gps_wdepth(float q){if(q>=1.0)return 0.0;if(q<=1.0/65536.0)return 65535.0;"
    "float e=max(0.0,ceil(-log2(q))-1.0);return clamp(e*4096.0+8192.0-floor(q*exp2(e+13.0)),0.0,65535.0);}";

static const char LOGIC_DST[] =
    "uniform sampler2D gps_dst;uniform vec4 gps_dst_size;uniform vec4 gps_logic;"
    "vec4 gps_logic_op(vec4 c){vec4 s=floor(c*255.0+0.5);vec4 d=floor(texture(gps_dst,gl_FragCoord.xy*gps_dst_size.xy)*255.0+0.5);"
    "vec4 r=vec4(0.0);float p=1.0;for(int k=0;k<8;k++){vec4 a=mod(s,2.0);vec4 e=mod(d,2.0);"
    "r+=p*(a*e*gps_logic.x+a*(1.0-e)*gps_logic.y+(1.0-a)*e*gps_logic.z+(1.0-a)*(1.0-e)*gps_logic.w);"
    "s=floor(s*0.5);d=floor(d*0.5);p*=2.0;}return r/255.0;}";

/* D3DCMP 1..8 -> test of a (fragment alpha) against b (reference). */
static const char* const ALPHA_TEST[9] = {
    NULL, "false", "a<b", "a==b", "a<=b", "a>b", "a!=b", "a>=b", "true"
};

static const char XYZW[] = "xyzw";

/* ---- output buffer ---------------------------------------------------- */

typedef struct {
    char* p;
    size_t n, cap;
    int dry;        /* collecting pass: print nothing */
    int oom;
} Sb;

static void sb_grow(Sb* b, size_t need)
{
    size_t cap;
    char* np;
    if (b->oom || b->n + need + 1 <= b->cap) return;
    cap = b->cap ? b->cap : 4096;
    while (cap < b->n + need + 1) cap *= 2;
    np = (char*)realloc(b->p, cap);
    if (!np) { b->oom = 1; return; }
    b->p = np;
    b->cap = cap;
}

static void sb_put(Sb* b, const char* s)
{
    size_t k;
    if (b->dry) return;
    k = strlen(s);
    sb_grow(b, k);
    if (b->oom) return;
    memcpy(b->p + b->n, s, k);
    b->n += k;
    b->p[b->n] = 0;
}

static void sb_printf(Sb* b, const char* fmt, ...)
{
    va_list ap;
    int k;
    if (b->dry || b->oom) return;
    sb_grow(b, 256);
    if (b->oom) return;
    va_start(ap, fmt);
    k = vsnprintf(b->p + b->n, b->cap - b->n, fmt, ap);
    va_end(ap);
    if (k < 0) { b->oom = 1; return; }
    if ((size_t)k >= b->cap - b->n) {
        sb_grow(b, (size_t)k);
        if (b->oom) return;
        va_start(ap, fmt);
        vsnprintf(b->p + b->n, b->cap - b->n, fmt, ap);
        va_end(ap);
    }
    b->n += (size_t)k;
}

static char* sb_finish(Sb* b, const char** err)
{
    if (b->oom) { free(b->p); *err = "out of memory"; return NULL; }
    if (!b->p) sb_put(b, "");
    return b->p;
}

/* JS String(float32 value) parity for literals: -0 prints as 0, and a
 * literal always carries a '.' or an exponent. %.9g round-trips a float. */
static void fmt_float(char out[32], float v)
{
    char* c;
    if (v == 0.0f) v = 0.0f;
    snprintf(out, 32, "%.9g", (double)v);
    for (c = out; *c; c++) if (*c == ',') *c = '.';
    if (!strchr(out, '.') && !strchr(out, 'e') && !strchr(out, 'E')) strcat(out, ".0");
}

static int is_finite(float v) { return v == v && v - v == 0.0f; }

/* ---- IR reading (lib/d3d-shader-ir.js read) --------------------------- */

static uint32_t rd32(const uint8_t* p) { return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24; }

static float rdf32(const uint8_t* p)
{
    uint32_t u = rd32(p);
    float f;
    memcpy(&f, &u, 4);
    return f;
}

typedef struct { uint32_t bank, index, sel, mod; } Opnd;

typedef struct {
    uint32_t stage, version, count, length, bytes, flags;
    const uint8_t* base;
} Ir;

static const uint8_t* ins_at(const Ir* ir, uint32_t i) { return ir->base + IR_HEADER + i * IR_INS; }
static uint32_t ins_op(const uint8_t* at) { return rd32(at); }
static uint32_t ins_origin(const uint8_t* at) { return rd32(at + 4); }
static uint32_t ins_n(const uint8_t* at) { return rd32(at + 8); }
static uint32_t ins_coissue(const uint8_t* at) { return rd32(at + 12); }

static Opnd ins_opnd(const uint8_t* at, int j)
{
    const uint8_t* q = at + 16 + j * 16;
    Opnd o;
    o.bank = rd32(q);
    o.index = rd32(q + 4);
    o.sel = rd32(q + 8);
    o.mod = rd32(q + 12);
    return o;
}

/* DEF literal j (1..4): the operand's index word as f32. */
static float ins_lit(const uint8_t* at, int j) { return rdf32(at + 16 + j * 16 + 4); }

static const char* ir_open(const GpsIrShader* s, Ir* ir)
{
    const uint8_t* p;
    uint32_t i, j;
    int core;
    if (!s || !s->ir || s->ir_bytes < IR_HEADER) return "shader IR header bounds";
    p = s->ir;
    if (rd32(p) != IR_MAGIC || rd32(p + 4) != 1) return "shader IR ABI mismatch";
    ir->base = p;
    ir->stage = rd32(p + 8);
    ir->version = rd32(p + 12);
    ir->count = rd32(p + 16);
    ir->length = rd32(p + 20);
    ir->bytes = rd32(p + 24);
    ir->flags = rd32(p + 28);
    core = (ir->flags & 8) != 0;
    if (ir->stage > 1) return "shader IR layout bounds";
    if (ir->stage) {
        if (!(ir->version >= V_PS11 && ir->version <= V_PS14) && !(core && ir->version == V_PS20))
            return "shader IR layout bounds";
    } else if (!(ir->version == 0xfffe0100u || ir->version == 0xfffe0101u || (core && ir->version == V_VS20))) {
        return "shader IR layout bounds";
    }
    if (ir->count > 65536 || ir->length < 2 || ir->length > 65536
        || ir->bytes != IR_HEADER + ir->count * IR_INS || ir->bytes > s->ir_bytes)
        return "shader IR layout bounds";
    if ((int)ir->stage != s->stage) return "SHADER stage differs from the IR's";
    for (i = 0; i < ir->count; i++) {
        const uint8_t* at = ins_at(ir, i);
        uint32_t op = ins_op(at), n = ins_n(at), off = ins_origin(at), co = ins_coissue(at);
        if (n > 5 || off < 1 || off >= ir->length || co > 1) return "shader IR instruction bounds";
        for (j = 0; j < n; j++) {
            Opnd o = ins_opnd(at, (int)j);
            int dest;
            if (ir->version == V_VS20 && (o.mod & 1024) && !(o.bank == 2 && (o.mod & 256)))
                return "shader IR loop-relative metadata";
            if (ir->version == V_VS20 && (o.mod & 6144) && (o.bank != 2 || !(o.mod & 256) || (o.mod & 1024)))
                return "shader IR address component metadata";
            if (o.bank == 255) {
                if (ir->version == V_VS20 && (op == 47 || op == 48) && (o.sel || o.mod))
                    return "shader IR typed immediate metadata";
                continue;
            }
            if (o.bank == 254) continue;
            if (o.bank > 31 || o.index > 2047) return "shader IR register bounds";
            dest = (j == 0 && !(ir->version == V_VS20 && (op == 25 || op == 26 || op == 27 || op == 30 || op == 38 || op == 40)))
                || op == 31;
            if (dest ? o.sel > 15 : o.sel > 255) return dest ? "shader IR write mask" : "shader IR swizzle";
        }
    }
    return NULL;
}

/* ---- pixel shader state ----------------------------------------------- */

typedef struct {
    const GpsGlslVariant* v;
    int profile;
    Ir ir;
    int legacy;                /* compileIR ps_1_4 subset (non-core) */
    int stages;                /* core: 6, or 8 for 0xffff0200 */
    uint32_t temps;            /* r0..r31 used */
    uint8_t color_in, tex_in;
    uint16_t const_used;       /* c0..c15 read */
    uint16_t const_def;        /* c0..c15 DEF'd */
    float defs[16][4];
    uint8_t samplers, cube_sel, flat_sel, bumps;
    int depth_out;
    /* legacy coissue pairing (compileIR assign) */
    char pending[96];
    int pairable;
} Ps;

static const char* ps_name(Ps* ps, Sb* b, uint32_t bank, uint32_t index, int write)
{
    if (ps->legacy) {
        if (bank == 0 && index < 6) { ps->temps |= 1u << index; sb_printf(b, "r%u", index); return NULL; }
        if (bank == 1 && index < 2 && !write) { ps->color_in |= (uint8_t)(1u << index); sb_printf(b, "d3d_color%u", index); return NULL; }
        if (bank == 2 && index < 8 && !write) { ps->const_used |= (uint16_t)(1u << index); goto constant; }
        if (bank == 3 && index < 6) {
            ps->tex_in |= (uint8_t)(1u << index);
            if (write) return "ps_1_4 coordinates are read-only";
            sb_printf(b, "d3d_tex%u", index);
            return NULL;
        }
        return write ? "unsupported destination register" : "unsupported source register";
    }
    if (bank == 0 && index < 32) { ps->temps |= 1u << index; sb_printf(b, "r%u", index); return NULL; }
    if (write) return "core IR destination bank";
    if (bank == 1 && index < 2) { ps->color_in |= (uint8_t)(1u << index); sb_printf(b, "d3d_color%u", index); return NULL; }
    if (bank == 3 && index < (uint32_t)ps->stages) { ps->tex_in |= (uint8_t)(1u << index); sb_printf(b, "d3d_tex%u", index); return NULL; }
    if (bank == 2 && index < 16) { ps->const_used |= (uint16_t)(1u << index); goto constant; }
    if (bank == 2 && index < 28) {
        uint32_t s = (index - 16) >> 1;
        ps->bumps |= (uint8_t)(1u << s);
        sb_printf(b, (index & 1) ? "d3d_bumpL%u" : "d3d_bump%u", s);
        return NULL;
    }
    return "core IR register";
constant:
    /* DEF'd: a const; c0..c7 otherwise the CONSTS array; c8..c15 a zero const. */
    if (index < 8 && !(ps->const_def & (1u << index))) sb_printf(b, "d3d_ps_c[%u]", index);
    else sb_printf(b, "d3d_ps_c%u", index);
    return NULL;
}

static void put_swizzle(Sb* b, uint32_t sel)
{
    char s[5];
    int i;
    for (i = 0; i < 4; i++) s[i] = XYZW[(sel >> (2 * i)) & 3];
    s[4] = 0;
    sb_put(b, s);
}

static void put_mask(Sb* b, uint32_t mask)
{
    char s[5];
    int i, k = 0;
    for (i = 0; i < 4; i++) if (mask & (1u << i)) s[k++] = XYZW[i];
    s[k] = 0;
    sb_put(b, s);
}

static int mask_len(uint32_t mask) { return (mask & 1) + (mask >> 1 & 1) + (mask >> 2 & 1) + (mask >> 3 & 1); }

/* Core source operand: "(name.swiz)" or "(-name.swiz)". */
static const char* ps_core_src(Ps* ps, Sb* b, Opnd o)
{
    const char* e;
    if (o.mod > 1 || o.sel > 255) return "core IR source modifier";
    sb_put(b, o.mod ? "(-" : "(");
    if ((e = ps_name(ps, b, o.bank, o.index, 0))) return e;
    sb_put(b, ".");
    put_swizzle(b, o.sel);
    sb_put(b, ")");
    return NULL;
}

static int is_cube(const Ps* ps, uint32_t n) { return (ps->v->cube_mask >> n) & 1; }

/* compileCoreIR's statement loop. */
static const char* ps_core(Ps* ps, Sb* b)
{
    static const int ARITY[89] = {
        [1] = 1, [2] = 2, [4] = 3, [5] = 2, [6] = 1, [8] = 2, [9] = 2, [10] = 2, [11] = 2, [18] = 3, [88] = 3
    };
    uint32_t i;
    const char* e;
    for (i = 0; i < ps->ir.count; i++) {
        const uint8_t* at = ins_at(&ps->ir, i);
        uint32_t op = ins_op(at), n = ins_n(at), mask;
        Opnd d;
        if (ins_coissue(at)) return "core IR coissue";
        if (op == 81) {
            int j;
            d = ins_opnd(at, 0);
            if (d.bank != 2 || d.index >= 16) return "invalid core DEF register";
            for (j = 1; j <= 4; j++) if (!is_finite(ins_lit(at, j))) return "non-finite DEF value";
            if (b->dry) {
                ps->const_def |= (uint16_t)(1u << d.index);
                for (j = 0; j < 4; j++) ps->defs[d.index][j] = ins_lit(at, j + 1);
            }
            continue;
        }
        d = ins_opnd(at, 0);
        mask = d.sel & 15;
        if (!mask || d.sel > 15 || d.mod) return "core IR destination mask/modifier";
        if (op == 65) {
            if (n != 1) return "invalid core texkill";
            sb_put(b, mask_len(mask) == 1 ? "if (" : "if (any(lessThan(");
            if ((e = ps_name(ps, b, d.bank, d.index, 0))) return e;
            sb_put(b, ".");
            put_mask(b, mask);
            if (mask_len(mask) == 1) sb_put(b, " < 0.0) discard;\n");
            else sb_printf(b, ", vec%d(0.0)))) discard;\n", mask_len(mask));
            continue;
        }
        if (op == 1 && d.bank == 9) {
            if (d.index || mask != 1) return "invalid core oDepth write";
            ps->depth_out = 1;
            sb_put(b, "gl_FragDepth = ");
            if ((e = ps_core_src(ps, b, ins_opnd(at, 1)))) return e;
            sb_put(b, ".x;\n");
            continue;
        }
        {
            /* target first: a non-temp destination fails before the sources */
            Sb dry = { 0 };
            dry.dry = 1;
            if ((e = ps_name(ps, &dry, d.bank, d.index, 1))) return e;
        }
        sb_printf(b, "vec4 result%u = ", i);
        if (op == 66) {
            Opnd c = ins_opnd(at, 1), s = ins_opnd(at, 2);
            uint32_t st = s.index;
            if (n != 3 || s.bank != 10 || st >= (uint32_t)ps->stages || s.sel > 3 || s.sel == 1)
                return "invalid core texld sampler";
            if (s.sel && (s.sel == 3) != is_cube(ps, st)) return is_cube(ps, st) ? "texld names a 2D sampler bound to a cube"
                                                                                 : "texld names a cube sampler bound to a 2D texture";
            if (c.mod != 0 && c.mod != 9 && c.mod != 10) return "invalid core texld coordinate";
            ps->samplers |= (uint8_t)(1u << st);
            if (s.sel == 3) ps->cube_sel |= (uint8_t)(1u << st);
            if (s.sel == 2) ps->flat_sel |= (uint8_t)(1u << st);
            if (is_cube(ps, st)) {
                if (c.mod) return "projective cube lookup is undefined";
                sb_printf(b, "texture(d3d_s%u, ", st);
                if ((e = ps_name(ps, b, c.bank, c.index, 0))) return e;
                sb_put(b, ".");
                put_swizzle(b, c.sel);
                sb_put(b, ".xyz)");
            } else if (c.mod) {
                /* t#_dz / t#_dw: (den == 0 ? 1 : xy / den), den unswizzled */
                const char* den = c.mod == 9 ? "z" : "w";
                sb_printf(b, "gps_tex%u( (", st);
                if ((e = ps_name(ps, b, c.bank, c.index, 0))) return e;
                sb_printf(b, ".%s == 0.0 ? vec2(1.0) : ", den);
                ps_name(ps, b, c.bank, c.index, 0);
                sb_put(b, ".");
                put_swizzle(b, c.sel);
                sb_put(b, ".xy / ");
                ps_name(ps, b, c.bank, c.index, 0);
                sb_printf(b, ".%s))", den);
            } else {
                sb_printf(b, "gps_tex%u( ", st);
                if ((e = ps_name(ps, b, c.bank, c.index, 0))) return e;
                sb_put(b, ".");
                put_swizzle(b, c.sel);
                sb_put(b, ".xy)");
            }
        } else {
            int arity = op < 89 ? ARITY[op] : 0;
            Sb t = { 0 };
            if (!arity || n != (uint32_t)arity + 1) return "core IR opcode";
            /* sources, in operand order: (a) (b) (c) */
            switch (op) {
            case 1:
                if ((e = ps_core_src(ps, b, ins_opnd(at, 1)))) return e;
                break;
            case 2: case 4: case 5:
                if ((e = ps_core_src(ps, b, ins_opnd(at, 1)))) return e;
                sb_put(b, op == 2 ? " + " : " * ");
                if ((e = ps_core_src(ps, b, ins_opnd(at, 2)))) return e;
                if (op == 4) {
                    sb_put(b, " + ");
                    if ((e = ps_core_src(ps, b, ins_opnd(at, 3)))) return e;
                }
                break;
            case 6:
                sb_put(b, "vec4(1.0 / ");
                if ((e = ps_core_src(ps, b, ins_opnd(at, 1)))) return e;
                sb_put(b, ".x)");
                break;
            case 8: case 9:
                sb_put(b, "vec4(dot(");
                if ((e = ps_core_src(ps, b, ins_opnd(at, 1)))) return e;
                if (op == 8) sb_put(b, ".xyz");
                sb_put(b, ", ");
                if ((e = ps_core_src(ps, b, ins_opnd(at, 2)))) return e;
                sb_put(b, op == 8 ? ".xyz))" : "))");
                break;
            case 10: case 11:
                sb_put(b, op == 10 ? "min(" : "max(");
                if ((e = ps_core_src(ps, b, ins_opnd(at, 1)))) return e;
                sb_put(b, ", ");
                if ((e = ps_core_src(ps, b, ins_opnd(at, 2)))) return e;
                sb_put(b, ")");
                break;
            case 18: {
                /* a * b + (1 - a) * c */
                const char* ea;
                if ((e = ps_core_src(ps, b, ins_opnd(at, 1)))) return e;
                sb_put(b, " * ");
                if ((e = ps_core_src(ps, b, ins_opnd(at, 2)))) return e;
                sb_put(b, " + (vec4(1.0) - ");
                ea = ps_core_src(ps, b, ins_opnd(at, 1));
                (void)ea;
                sb_put(b, ") * ");
                if ((e = ps_core_src(ps, b, ins_opnd(at, 3)))) return e;
                break;
            }
            case 88: {
                /* cmp: per component a >= 0 ? b : c */
                int k;
                t.dry = 1;
                if ((e = ps_core_src(ps, &t, ins_opnd(at, 1)))) return e;
                if ((e = ps_core_src(ps, &t, ins_opnd(at, 2)))) return e;
                if ((e = ps_core_src(ps, &t, ins_opnd(at, 3)))) return e;
                sb_put(b, "vec4(");
                for (k = 0; k < 4; k++) {
                    if (k) sb_put(b, ", ");
                    ps_core_src(ps, b, ins_opnd(at, 1));
                    sb_printf(b, ".%c >= 0.0 ? ", XYZW[k]);
                    ps_core_src(ps, b, ins_opnd(at, 2));
                    sb_printf(b, ".%c : ", XYZW[k]);
                    ps_core_src(ps, b, ins_opnd(at, 3));
                    sb_printf(b, ".%c", XYZW[k]);
                }
                sb_put(b, ")");
                break;
            }
            }
        }
        sb_put(b, ";\n");
        ps_name(ps, b, d.bank, d.index, 1);
        sb_put(b, ".");
        put_mask(b, mask);
        sb_printf(b, " = result%u.", i);
        put_mask(b, mask);
        sb_put(b, ";\n");
    }
    return NULL;
}

/* ---- legacy ps_1_4 (compileIR, pixel subset) ------------------------- */

/* Operand count by ps_1_4 opcode (instructionSpec(0xffff0104, op)). */
static int ps14_arity(uint32_t op)
{
    switch (op) {
    case 0: return 0;      /* nop */
    case 1: return 2;      /* mov */
    case 2: case 3: case 5: case 8: case 9: return 3;  /* add sub mul dp3 dp4 */
    case 4: case 18: case 80: case 88: return 4;       /* mad lrp cnd cmp */
    case 65: return 1;     /* texkill */
    case 81: return 5;     /* def */
    case 64: return 2;     /* texcrd */
    case 66: return 2;     /* texld */
    case 87: return 1;     /* texdepth */
    case 89: return 3;     /* bem */
    case 65533: return 0;  /* phase */
    default: return -1;
    }
}

/* compileIR src(): register + swizzle + ps_1_x source modifier. */
static const char* ps_legacy_src(Ps* ps, Sb* b, Opnd o)
{
    uint32_t m = o.mod & 15;
    const char* e;
    Sb t = { 0 };
    /* the token's relative bit only means something on c#: no a0 in a pixel shader */
    if (((o.mod >> 8) & 1) && o.bank == 2 && o.index < 8) return "relative address used before a0 initialization";
    t.dry = 1;
    if ((e = ps_name(ps, &t, o.bank, o.index, 0))) return e;
    if (m > 8) return "unsupported source modifier";
    switch (m) {
    case 1: sb_put(b, "(-"); break;
    case 2: case 4: case 7: case 8: sb_put(b, "("); break;
    case 3: sb_put(b, "(vec4(0.5) - "); break;
    case 5: sb_put(b, "(vec4(1.0) - "); break;
    case 6: sb_put(b, "(vec4(1.0) - "); break;
    default: break;
    }
    sb_put(b, "(");
    ps_name(ps, b, o.bank, o.index, 0);
    sb_put(b, ".");
    put_swizzle(b, o.sel);
    sb_put(b, ")");
    switch (m) {
    case 1: case 3: case 6: sb_put(b, ")"); break;
    case 2: sb_put(b, " - vec4(0.5))"); break;
    case 4: sb_put(b, " * 2.0 - vec4(1.0))"); break;
    case 5: sb_put(b, " * 2.0)"); break;
    case 7: sb_put(b, " * 2.0)"); break;
    case 8: sb_put(b, " * -2.0)"); break;
    default: break;
    }
    return NULL;
}

/* compileIR assign(): the expression is already printed after
 * "vec4 result<k> = <prefix>"; close it with the shift / saturate suffix,
 * then the masked write -- deferred so a coissued partner's result line can
 * be printed before it ("evaluate all sources before the masked write"). */
static void ps_legacy_flush(Ps* ps, Sb* b)
{
    if (ps->pending[0]) sb_put(b, ps->pending);
    ps->pending[0] = 0;
}

static const char* ps_legacy_assign_check(Opnd d, uint32_t* shift_out)
{
    uint32_t mask = d.sel & 15, sat = d.mod & 1, shift = (d.mod >> 8) & 15;
    (void)sat;
    if (!mask) return "invalid destination mask/modifier";
    if (!(shift == 0 || shift == 1 || shift == 2 || shift == 3 || shift == 13 || shift == 14 || shift == 15))
        return "invalid result shift";
    *shift_out = shift;
    return NULL;
}

static const char* ps_legacy(Ps* ps, Sb* b)
{
    uint32_t i;
    const char* e;
    ps->pending[0] = 0;
    ps->pairable = 0;
    for (i = 0; i < ps->ir.count; i++) {
        const uint8_t* at = ins_at(&ps->ir, i);
        uint32_t op = ins_op(at), n = ins_n(at), origin = ins_origin(at), shift = 0, mask;
        int coissue = ins_coissue(at) != 0, arity = ps14_arity(op), j;
        Opnd d = ins_opnd(at, 0);
        static const char* const SHIFT[16] = {
            "", " * 2.000", " * 4.000", " * 8.000", 0, 0, 0, 0, 0, 0, 0, 0, 0, " * 0.125", " * 0.250", " * 0.500"
        };
        Sb t = { 0 };
        if (arity < 0 || (uint32_t)arity != n) return "invalid IR instruction";
        if (op == 64 || op == 87 || op == 89 || op == 65533) return "instruction requires core IR";
        if (op == 65 || op == 66) {
            uint32_t stage = d.index;
            if (coissue) return "ps_1_4 texture instructions cannot coissue";
            if (stage >= 6) return "ps_1_4 destination index";
            if (op == 65) {
                ps_legacy_flush(ps, b);
                sb_put(b, "if (any(lessThan(");
                if ((e = ps_name(ps, b, d.bank, d.index, 0))) return e;
                sb_put(b, ".xyz, vec3(0.0)))) discard;\n");
                ps->pairable = 0;
                continue;
            }
            {
                Opnd c = ins_opnd(at, 1);
                uint32_t mod = c.mod & 15;
                int cube = is_cube(ps, stage);
                const char* den = mod == 9 ? "z" : "w";
                if ((c.bank != 0 && c.bank != 3) || (c.sel != 228 && c.sel != 244) || (mod != 0 && mod != 9 && mod != 10))
                    return "invalid ps_1_4 texture operand";
                t.dry = 1;
                if ((e = ps_name(ps, &t, c.bank, c.index, 0))) return e;
                if (mod && cube) return "projective cube lookup is undefined";
                ps->samplers |= (uint8_t)(1u << stage);
                if ((e = ps_legacy_assign_check(d, &shift))) return e;
                if ((e = ps_name(ps, &t, d.bank, d.index, 1))) return e;
                ps_legacy_flush(ps, b);
                sb_printf(b, "vec4 result%u = ", origin);
                if (d.mod & 1) sb_put(b, "clamp(");
                if (shift) sb_put(b, "(");
                if (cube) {
                    sb_printf(b, "texture(d3d_s%u, ", stage);
                    ps_name(ps, b, c.bank, c.index, 0);
                    sb_put(b, c.sel == 244 ? ".xyw)" : ".xyz)");
                } else if (mod) {
                    sb_printf(b, "gps_tex%u( (", stage);
                    ps_name(ps, b, c.bank, c.index, 0);
                    sb_printf(b, ".%s == 0.0 ? vec2(1.0) : ", den);
                    ps_name(ps, b, c.bank, c.index, 0);
                    sb_put(b, ".xy / ");
                    ps_name(ps, b, c.bank, c.index, 0);
                    sb_printf(b, ".%s))", den);
                } else {
                    sb_printf(b, "gps_tex%u( ", stage);
                    ps_name(ps, b, c.bank, c.index, 0);
                    sb_put(b, ".xy)");
                }
                if (shift) sb_printf(b, ")%s", SHIFT[shift]);
                if (d.mod & 1) sb_put(b, ", 0.0, 1.0)");
                sb_put(b, ";\n");
                mask = d.sel & 15;
                if (!b->dry) {
                    Sb w = { 0 };
                    ps_name(ps, &w, d.bank, d.index, 1);
                    sb_put(&w, ".");
                    put_mask(&w, mask);
                    sb_printf(&w, " = result%u.", origin);
                    put_mask(&w, mask);
                    sb_put(&w, ";\n");
                    if (w.p && w.n < sizeof ps->pending) memcpy(ps->pending, w.p, w.n + 1);
                    free(w.p);
                } else {
                    ps->pending[0] = 1;
                    ps->pending[1] = 0;
                }
                ps->pairable = 0;
            }
            continue;
        }
        if (op == 0) continue;
        if (op == 81) {
            if (d.bank != 2 || d.index >= 8) return "invalid DEF register";
            for (j = 1; j <= 4; j++) if (!is_finite(ins_lit(at, j))) return "non-finite DEF value";
            if (b->dry) {
                ps->const_def |= (uint16_t)(1u << d.index);
                for (j = 0; j < 4; j++) ps->defs[d.index][j] = ins_lit(at, j + 1);
            }
            continue;
        }
        if (op == 80 || op == 88 || op == 9) {
            /* cnd/cmp/dp4 need ps_1_2+: always true for 0xffff0104 */
        }
        /* sources first (errors in operand order), then the destination */
        t.dry = 1;
        for (j = 1; j < arity; j++) if ((e = ps_legacy_src(ps, &t, ins_opnd(at, j)))) return e;
        if ((e = ps_name(ps, &t, d.bank, d.index, 1))) return e;
        mask = d.sel & 15;
        if ((e = ps_legacy_assign_check(d, &shift))) return e;
        if (d.mod & ~(uint32_t)(1 | (15u << 8))) { /* only sat + shift travel in a dest */ }
        if (coissue) {
            if (!ps->pairable) return "invalid coissue pair";
        } else {
            ps_legacy_flush(ps, b);
        }
        sb_printf(b, "vec4 result%u = ", origin);
        if (d.mod & 1) sb_put(b, "clamp(");
        if (shift) sb_put(b, "(");
        {
            Opnd a = ins_opnd(at, 1), bb = ins_opnd(at, 2), c = ins_opnd(at, 3);
            int k;
            switch (op) {
            case 1: ps_legacy_src(ps, b, a); break;
            case 2: case 3: case 5:
                ps_legacy_src(ps, b, a);
                sb_put(b, op == 2 ? " + " : op == 3 ? " - " : " * ");
                ps_legacy_src(ps, b, bb);
                break;
            case 4:
                ps_legacy_src(ps, b, a); sb_put(b, " * "); ps_legacy_src(ps, b, bb);
                sb_put(b, " + "); ps_legacy_src(ps, b, c);
                break;
            case 8: case 9:
                sb_put(b, "vec4(dot(");
                ps_legacy_src(ps, b, a);
                if (op == 8) sb_put(b, ".xyz");
                sb_put(b, ", ");
                ps_legacy_src(ps, b, bb);
                sb_put(b, op == 8 ? ".xyz))" : "))");
                break;
            case 18:
                ps_legacy_src(ps, b, a); sb_put(b, " * "); ps_legacy_src(ps, b, bb);
                sb_put(b, " + (vec4(1.0) - "); ps_legacy_src(ps, b, a); sb_put(b, ") * "); ps_legacy_src(ps, b, c);
                break;
            case 80: case 88:
                sb_put(b, "vec4(");
                for (k = 0; k < 4; k++) {
                    if (k) sb_put(b, ", ");
                    ps_legacy_src(ps, b, a);
                    sb_printf(b, ".%c %s ? ", XYZW[k], op == 80 ? "> 0.5" : ">= 0.0");
                    ps_legacy_src(ps, b, bb);
                    sb_printf(b, ".%c : ", XYZW[k]);
                    ps_legacy_src(ps, b, c);
                    sb_printf(b, ".%c", XYZW[k]);
                }
                sb_put(b, ")");
                break;
            default:
                return "lowering not implemented";
            }
        }
        if (shift) sb_printf(b, ")%s", SHIFT[shift]);
        if (d.mod & 1) sb_put(b, ", 0.0, 1.0)");
        sb_put(b, ";\n");
        if (coissue) ps_legacy_flush(ps, b);
        if (!b->dry) {
            Sb w = { 0 };
            ps_name(ps, &w, d.bank, d.index, 1);
            sb_put(&w, ".");
            put_mask(&w, mask);
            sb_printf(&w, " = result%u.", origin);
            put_mask(&w, mask);
            sb_put(&w, ";\n");
            if (w.oom || !w.p || w.n >= sizeof ps->pending) { free(w.p); b->oom = 1; return "out of memory"; }
            memcpy(ps->pending, w.p, w.n + 1);
            free(w.p);
        } else {
            ps->pending[0] = 1;
            ps->pending[1] = 0;
        }
        ps->pairable = !coissue;
    }
    ps_legacy_flush(ps, b);
    return NULL;
}

/* ---- pixel program wrapper (gpu-stream-webgl.js _program) ------------ */

static const char* fold(int a)
{
    switch (a) {
    case ADDR_WRAP: return "fract(%s)";
    case ADDR_MIRROR: return "(1.0-abs(1.0-mod(%s,2.0)))";
    case ADDR_CLAMP: return "clamp(%s,0.0,1.0)";
    default: return "clamp(%s,-1.0,2.0)";
    }
}

/* _filteredTex: the whole filter in the shader from NEAREST texel fetches,
 * the software executor's arithmetic (BORDER with linear filtering). */
static void tex_filtered(Sb* b, const GpsGlslVariant* v, unsigned n)
{
    int mn = v->filt_min[n], mg = v->filt_mag[n], mip = v->filt_mip[n], u = v->filt_u[n], w = v->filt_v[n];
    int flip = (v->flip_mask >> n) & 1, lod = mip > 0 || mn != mg;
    char pick[48];
    const char* lin_min = mn == 2 ? "true" : "false";
    const char* lin_mag = mg == 2 ? "true" : "false";
    if (mn == mg) snprintf(pick, sizeof pick, "%s", lin_min);
    else snprintf(pick, sizeof pick, "(lod<=0.0?%s:%s)", lin_mag, lin_min);
    sb_printf(b, "uniform vec4 gps_size%u;uniform float gps_bias%u;uniform vec4 gps_border%u;\n", n, n, n);
    sb_printf(b, "vec4 gps_fx%u(vec2 c,vec2 z,float l){if(", n);
    if (u == ADDR_BORDER) sb_put(b, "c.x<0.0||c.x>=z.x");
    if (u == ADDR_BORDER && w == ADDR_BORDER) sb_put(b, "||");
    if (w == ADDR_BORDER) sb_put(b, "c.y<0.0||c.y>=z.y");
    sb_printf(b, ")return gps_border%u;vec2 q=(c+0.5)/z;%s", n, flip ? "q.y=1.0-q.y;" : "");
    if (mip) sb_printf(b, "return textureLod(d3d_s%u,q,l);}\n", n);
    else sb_printf(b, "return texture(d3d_s%u,q);}\n", n);
    sb_printf(b, "vec4 gps_fl%u(vec2 uv,float l,bool lin){vec2 z=max(floor(gps_size%u.xy/exp2(l)),1.0);"
                 "if(!lin)return gps_fx%u(floor(uv*z),z,l);vec2 t=uv*z-0.5;vec2 i=floor(t);vec2 f=t-i;"
                 "return mix(mix(gps_fx%u(i,z,l),gps_fx%u(i+vec2(1.0,0.0),z,l),f.x),"
                 "mix(gps_fx%u(i+vec2(0.0,1.0),z,l),gps_fx%u(i+vec2(1.0,1.0),z,l),f.x),f.y);}\n",
              n, n, n, n, n, n, n);
    sb_printf(b, "vec4 gps_tex%u(vec2 uv){", n);
    if (lod)
        sb_printf(b, "vec2 dx=dFdx(uv)*gps_size%u.xy;vec2 dy=dFdy(uv)*gps_size%u.xy;"
                     "float lod=0.5*log2(max(max(dot(dx,dx),dot(dy,dy)),1.0e-16))+gps_bias%u;", n, n, n);
    sb_put(b, "uv=vec2(");
    sb_printf(b, fold(u), "uv.x");
    sb_put(b, ",");
    sb_printf(b, fold(w), "uv.y");
    sb_put(b, ");");
    if (!mip) sb_printf(b, "return gps_fl%u(uv,0.0,%s);}\n", n, pick);
    else if (mip == 1)
        sb_printf(b, "float L=min(max(lod,gps_size%u.w),gps_size%u.z);return gps_fl%u(uv,floor(L+0.5),%s);}\n", n, n, n, pick);
    else
        sb_printf(b, "float L=min(max(lod,gps_size%u.w),gps_size%u.z);float L0=floor(L);vec4 a=gps_fl%u(uv,L0,%s);"
                     "float r=L-L0;if(r==0.0)return a;return mix(a,gps_fl%u(uv,L0+1.0,%s),r);}\n",
                  n, n, n, pick, n, pick);
}

/* The per-slot sampling helper of a 2D (or RT) slot. */
static void tex_helper(Sb* b, const GpsGlslVariant* v, unsigned n)
{
    int bu = (v->border_u_mask >> n) & 1, bv = (v->border_v_mask >> n) & 1, flip = (v->flip_mask >> n) & 1;
    if (v->filt_min[n]) { tex_filtered(b, v, n); return; }
    if ((v->mip_mask >> n) & 1) sb_printf(b, "uniform vec4 gps_size%u;uniform float gps_bias%u;", n, n);
    if (bu || bv) sb_printf(b, "uniform vec4 gps_border%u;", n);
    if ((v->mip_mask >> n) & 1) sb_put(b, "\n");
    sb_printf(b, "vec4 gps_tex%u(vec2 uv){", n);
    if (bu || bv) {
        sb_put(b, "if(");
        if (bu) sb_put(b, "uv.x<0.0||uv.x>=1.0");
        if (bu && bv) sb_put(b, "||");
        if (bv) sb_put(b, "uv.y<0.0||uv.y>=1.0");
        sb_printf(b, ")return gps_border%u;", n);
    }
    if (flip) sb_put(b, "uv.y=1.0-uv.y;");
    if ((v->mip_mask >> n) & 1)
        sb_printf(b, "vec2 dx=dFdx(uv)*gps_size%u.xy;vec2 dy=dFdy(uv)*gps_size%u.xy;"
                     "float lod=0.5*log2(max(max(dot(dx,dx),dot(dy,dy)),1.0e-16))+gps_bias%u;"
                     "return textureLod(d3d_s%u,uv,min(max(lod,gps_size%u.w),gps_size%u.z));}\n", n, n, n, n, n, n);
    else sb_printf(b, "return texture(d3d_s%u,uv);}\n", n);
}

static void put_version(Sb* b, int profile, int fragment)
{
    sb_put(b, profile == 1 ? "#version 330 core\n" : "#version 300 es\n");
    sb_put(b, "precision highp float;\nprecision highp int;\n");
    (void)fragment;
}

static const GpsGlslVariant* variant_or_default(const GpsGlslOpts* o, GpsGlslVariant* dflt)
{
    if (o && o->variant) return o->variant;
    memset(dflt, 0, sizeof *dflt);
    dflt->alpha_func = 8;
    return dflt;
}

static char* ps_program(const GpsIrShader* s, const GpsGlslOpts* o, const char** err)
{
    Ps ps;
    Sb b = { 0 };
    GpsGlslVariant dflt;
    const GpsGlslVariant* v = variant_or_default(o, &dflt);
    const char* e;
    unsigned k;
    memset(&ps, 0, sizeof ps);
    ps.v = v;
    ps.profile = o ? o->profile : 0;
    if ((e = ir_open(s, &ps.ir))) { *err = e; return NULL; }
    if (ps.ir.flags & 8) {
        if (!(ps.ir.version >= V_PS11 && ps.ir.version <= V_PS14) && ps.ir.version != V_PS20) { *err = "invalid core pixel IR"; return NULL; }
        if ((ps.ir.flags & ~4u) != 8) { *err = "invalid core pixel IR"; return NULL; }
        ps.stages = ps.ir.version == V_PS20 ? 8 : 6;
    } else {
        if (ps.ir.flags & ~3u) { *err = "native shader IR guest profile is not enabled"; return NULL; }
        if (ps.ir.version != V_PS14) { *err = "invalid D3D shader IR"; return NULL; }
        ps.legacy = 1;
        ps.stages = 6;
    }
    if (v->alpha_func < 1 || v->alpha_func > 8) { *err = "alpha_func outside 1..8"; return NULL; }
    if (v->fog_mode > 3) { *err = "fog_mode outside 0..3"; return NULL; }
    if (v->logic > GPS_GLSL_LOGIC_DST) { *err = "logic mode"; return NULL; }
    /* pass 1: collect + check */
    b.dry = 1;
    if ((e = ps.legacy ? ps_legacy(&ps, &b) : ps_core(&ps, &b))) { *err = e; return NULL; }
    b.dry = 0;

    put_version(&b, ps.profile, 1);
    for (k = 0; k < 16; k++) {
        char lit[4][32];
        int j;
        if (!(ps.const_def & (1u << k))) continue;
        for (j = 0; j < 4; j++) fmt_float(lit[j], ps.defs[k][j]);
        sb_printf(&b, "const vec4 d3d_ps_c%u = vec4(%s, %s, %s, %s);\n", k, lit[0], lit[1], lit[2], lit[3]);
    }
    for (k = 8; k < 16; k++)
        if ((ps.const_used & (1u << k)) && !(ps.const_def & (1u << k))) sb_printf(&b, "const vec4 d3d_ps_c%u = vec4(0.0);\n", k);
    if (ps.const_used & ~ps.const_def & 0xff) sb_put(&b, "uniform vec4 d3d_ps_c[8];\n");
    for (k = 0; k < 8; k++)
        if (ps.samplers & (1u << k)) sb_printf(&b, "uniform %s d3d_s%u;\n", is_cube(&ps, k) ? "samplerCube" : "sampler2D", k);
    for (k = 0; k < 6; k++)
        if (ps.bumps & (1u << k)) sb_printf(&b, "uniform vec4 d3d_bump%u;\nuniform vec4 d3d_bumpL%u;\n", k, k);
    for (k = 0; k < 2; k++) if (ps.color_in & (1u << k)) sb_printf(&b, "in vec4 d3d_color%u;\n", k);
    for (k = 0; k < 8; k++) if (ps.tex_in & (1u << k)) sb_printf(&b, "in vec4 d3d_tex%u;\n", k);
    sb_put(&b, "layout(location = 0) out vec4 gps_frag;\n");
    sb_put(&b, "uniform float gps_alpha_ref;uniform float gps_depth_bias;uniform vec4 gps_fog_color;uniform sampler2D gps_fog_table;\n");
    sb_put(&b, "in vec4 gps_aux;\n");
    sb_put(&b, W_DEPTH);
    sb_printf(&b, "\nfloat gps_q(){return %s;}\n", v->linear ? "gps_aux.z" : "gl_FragCoord.w");
    if (v->logic == GPS_GLSL_LOGIC_DST && !v->count) { sb_put(&b, LOGIC_DST); sb_put(&b, "\n"); }
    for (k = 0; k < 8; k++)
        if ((ps.samplers & (1u << k)) && !is_cube(&ps, k)) tex_helper(&b, v, k);
    sb_put(&b, "void gps_out(vec4 c){c=clamp(c,0.0,1.0);");
    if (v->alpha_func != 8) sb_printf(&b, "float a=c.a;float b=gps_alpha_ref;if(!(%s))discard;", ALPHA_TEST[v->alpha_func]);
    if (v->fog_mode) {
        const char* fog = v->fog_mode == 1 ? "clamp(gps_aux.x,0.0,1.0)"
                        : v->fog_mode == 3 ? "clamp(gps_aux.y,0.0,1.0)"
                        : "texture(gps_fog_table,vec2((clamp((gps_wdepth(gps_q())+gps_depth_bias)/1024.0,0.0,63.0)+0.5)/64.0,0.5)).r";
        sb_printf(&b, "float fog=%s;c.rgb=%s+%s;", fog, (v->fog_flags & 1) ? "vec3(0.0)" : "c.rgb*(1.0-fog)",
                  (v->fog_flags & 2) ? "vec3(0.0)" : "gps_fog_color.rgb*fog");
    }
    if (v->depth_w) sb_put(&b, "gl_FragDepth=clamp((gps_wdepth(gps_q())+gps_depth_bias)/65535.0,0.0,1.0);");
    if (v->count) sb_put(&b, "c=vec4(1.0/255.0,0.0,0.0,0.0);");
    else if (v->logic == GPS_GLSL_LOGIC_CLEAR) sb_put(&b, "c=vec4(0.0);");
    else if (v->logic == GPS_GLSL_LOGIC_SET) sb_put(&b, "c=vec4(1.0);");
    else if (v->logic == GPS_GLSL_LOGIC_CINV) sb_put(&b, "c=(255.0-floor(c*255.0+0.5))/255.0;");
    else if (v->logic == GPS_GLSL_LOGIC_DST) sb_put(&b, "c=gps_logic_op(c);");
    sb_put(&b, "gps_frag=c;}\nvoid main() {\n");
    ps.temps |= 1u;
    for (k = 0; k < 32; k++) if (ps.temps & (1u << k)) sb_printf(&b, "vec4 r%u = vec4(0.0);\n", k);
    /* pass 2: the body */
    if ((e = ps.legacy ? ps_legacy(&ps, &b) : ps_core(&ps, &b))) { free(b.p); *err = e; return NULL; }
    sb_put(&b, "gps_out(r0);\n}\n");
    return sb_finish(&b, err);
}

/* ---- core vertex IR (compileCoreVS + _vsSource) ---------------------- */

typedef struct {
    Ir ir;
    uint32_t temps;
    uint16_t declared, inputs;
    uint8_t usage[16], usage_index[16];
    int relative, address, fog, pts;
    int max_const;
    uint8_t colors, tex;
} Vs;

static const char* vs_src(Vs* vs, Sb* b, Opnd o)
{
    if ((o.mod & ~(uint32_t)(1 | 256 | 0x1800)) || o.sel > 255) return "core vertex IR source modifier";
    sb_put(b, (o.mod & 1) ? "(-" : "(");
    if (o.mod & 256) {
        if (o.bank != 2 || o.index > 255) return "core vertex IR relative source";
        vs->relative = vs->address = 1;
        sb_printf(b, "d3d_rel(a0.%c + %u.0)", XYZW[(o.mod >> 11) & 3], o.index);
    } else if (o.bank == 0 && o.index < 32) {
        vs->temps |= 1u << o.index;
        sb_printf(b, "r%u", o.index);
    } else if (o.bank == 1 && o.index < 16) {
        if (!(vs->declared & (1u << o.index))) return "core vertex IR reads an undeclared v#";
        vs->inputs |= (uint16_t)(1u << o.index);
        sb_printf(b, "d3d_v%u", o.index);
    } else if (o.bank == 2 && o.index < 256) {
        if ((int)o.index > vs->max_const) vs->max_const = (int)o.index;
        sb_printf(b, "d3d_vs_c[%u]", o.index);
    } else if (o.bank == 3 && o.index == 0) {
        vs->address = 1;
        sb_put(b, "a0");
    } else {
        return "core vertex IR register";
    }
    sb_put(b, ".");
    put_swizzle(b, o.sel);
    sb_put(b, ")");
    return NULL;
}

static const char* vs_target(Vs* vs, Sb* b, Opnd o)
{
    if (o.bank == 0 && o.index < 32) { vs->temps |= 1u << o.index; sb_printf(b, "r%u", o.index); return NULL; }
    if (o.bank == 3 && o.index == 0) { vs->address = 1; sb_put(b, "a0"); return NULL; }
    if (o.bank == 4 && o.index == 0) { sb_put(b, "gps_opos"); return NULL; }
    if (o.bank == 4 && o.index == 1) { vs->fog = 1; sb_put(b, "gps_ofog"); return NULL; }
    if (o.bank == 4 && o.index == 2) { vs->pts = 1; sb_put(b, "gps_opts"); return NULL; }
    if (o.bank == 5 && o.index < 2) { vs->colors |= (uint8_t)(1u << o.index); sb_printf(b, "d3d_color%u", o.index); return NULL; }
    if (o.bank == 6 && o.index < 8) { vs->tex |= (uint8_t)(1u << o.index); sb_printf(b, "d3d_tex%u", o.index); return NULL; }
    return "core vertex IR destination";
}

static const char* vs_core(Vs* vs, Sb* b)
{
    static const int ARITY[47] = {
        [1] = 1, [2] = 2, [4] = 3, [5] = 2, [6] = 1, [7] = 1, [8] = 2, [9] = 2, [10] = 2, [11] = 2,
        [12] = 2, [13] = 2, [14] = 1, [15] = 1, [19] = 1, [46] = 1
    };
    uint32_t i;
    const char* e;
    for (i = 0; i < vs->ir.count; i++) {
        const uint8_t* at = ins_at(&vs->ir, i);
        uint32_t op = ins_op(at), n = ins_n(at), mask;
        int arity, j;
        Opnd d;
        Sb t = { 0 };
        if (ins_coissue(at)) return "core vertex IR coissue";
        if (op == 31) {
            Opnd r = ins_opnd(at, 1);
            d = ins_opnd(at, 0);
            if (n != 2 || d.bank != 254 || r.bank != 1 || r.index >= 16) return "invalid core vertex DCL";
            vs->declared |= (uint16_t)(1u << r.index);
            vs->usage[r.index] = (uint8_t)d.index;
            vs->usage_index[r.index] = (uint8_t)d.sel;
            continue;
        }
        if (op == 81) {
            d = ins_opnd(at, 0);
            if (n != 5 || d.bank != 2 || d.index > 255) return "invalid core vertex DEF";
            for (j = 1; j <= 4; j++) if (!is_finite(ins_lit(at, j))) return "non-finite DEF value";
            continue;
        }
        arity = op < 47 ? ARITY[op] : 0;
        if (!arity || n != (uint32_t)arity + 1) return "core vertex IR opcode";
        d = ins_opnd(at, 0);
        mask = d.sel & 15;
        if (!mask || d.sel > 15 || d.mod > 1) return "core vertex IR destination mask/modifier";
        if (op == 46 && !(d.bank == 3 && d.index == 0)) return "MOVA writes a0 only";
        if (op != 46 && d.bank == 3) return "only MOVA writes a0";
        t.dry = 1;
        for (j = 1; j <= arity; j++) if ((e = vs_src(vs, &t, ins_opnd(at, j)))) return e;
        if ((e = vs_target(vs, &t, d))) return e;
        sb_printf(b, "vec4 result%u = %s", i, d.mod ? "clamp(" : "");
        switch (op) {
        case 1: vs_src(vs, b, ins_opnd(at, 1)); break;
        case 2: case 5:
            vs_src(vs, b, ins_opnd(at, 1)); sb_put(b, op == 2 ? " + " : " * "); vs_src(vs, b, ins_opnd(at, 2));
            break;
        case 4:
            vs_src(vs, b, ins_opnd(at, 1)); sb_put(b, " * "); vs_src(vs, b, ins_opnd(at, 2));
            sb_put(b, " + "); vs_src(vs, b, ins_opnd(at, 3));
            break;
        case 6: sb_put(b, "vec4(1.0 / "); vs_src(vs, b, ins_opnd(at, 1)); sb_put(b, ".x)"); break;
        case 7: sb_put(b, "vec4(inversesqrt(abs("); vs_src(vs, b, ins_opnd(at, 1)); sb_put(b, ".x)))"); break;
        case 8: case 9:
            sb_put(b, "vec4(dot("); vs_src(vs, b, ins_opnd(at, 1)); if (op == 8) sb_put(b, ".xyz");
            sb_put(b, ", "); vs_src(vs, b, ins_opnd(at, 2)); sb_put(b, op == 8 ? ".xyz))" : "))");
            break;
        case 10: case 11:
            sb_put(b, op == 10 ? "min(" : "max("); vs_src(vs, b, ins_opnd(at, 1)); sb_put(b, ", ");
            vs_src(vs, b, ins_opnd(at, 2)); sb_put(b, ")");
            break;
        case 12: case 13:
            sb_put(b, op == 12 ? "vec4(lessThan(" : "vec4(greaterThanEqual("); vs_src(vs, b, ins_opnd(at, 1));
            sb_put(b, ", "); vs_src(vs, b, ins_opnd(at, 2)); sb_put(b, "))");
            break;
        case 14: sb_put(b, "vec4(exp2("); vs_src(vs, b, ins_opnd(at, 1)); sb_put(b, ".x))"); break;
        case 15: sb_put(b, "vec4(d3d_log("); vs_src(vs, b, ins_opnd(at, 1)); sb_put(b, ".x))"); break;
        case 19: vs_src(vs, b, ins_opnd(at, 1)); sb_put(b, " - floor("); vs_src(vs, b, ins_opnd(at, 1)); sb_put(b, ")"); break;
        case 46: sb_put(b, "d3d_rne("); vs_src(vs, b, ins_opnd(at, 1)); sb_put(b, ")"); break;
        }
        sb_printf(b, "%s;\n", d.mod ? ", 0.0, 1.0)" : "");
        vs_target(vs, b, d);
        sb_put(b, ".");
        put_mask(b, mask);
        sb_printf(b, " = result%u.", i);
        put_mask(b, mask);
        sb_put(b, ";\n");
    }
    return NULL;
}

static const char* vs_check(const GpsIrShader* s, Vs* vs)
{
    const char* e;
    Sb t = { 0 };
    memset(vs, 0, sizeof *vs);
    vs->max_const = -1;
    if ((e = ir_open(s, &vs->ir))) return e;
    if (vs->ir.stage != 0 || vs->ir.version != V_VS20 || (vs->ir.flags & ~1u) != 8)
        return "vertex IR other than core vertex IR (stage 0, 0xfffe0200, flag 8)";
    t.dry = 1;
    return vs_core(vs, &t);
}

static void put_outputs(Sb* b)
{
    sb_put(b, "out vec4 d3d_color0;out vec4 d3d_color1;out vec4 d3d_tex0;out vec4 d3d_tex1;out vec4 d3d_tex2;"
              "out vec4 d3d_tex3;out vec4 d3d_tex4;out vec4 d3d_tex5;out vec4 d3d_tex6;out vec4 d3d_tex7;out vec4 gps_aux;\n");
}

static char* vs_program(const GpsIrShader* s, const GpsGlslOpts* o, const char** err)
{
    Vs vs;
    Sb b = { 0 };
    GpsGlslVariant dflt;
    const GpsGlslVariant* v = variant_or_default(o, &dflt);
    const char* e;
    unsigned k, count;
    if ((e = vs_check(s, &vs))) { *err = e; return NULL; }
    count = vs.relative ? 256u : (unsigned)(vs.max_const + 1);
    put_version(&b, o ? o->profile : 0, 0);
    for (k = 0; k < 16; k++)
        if (vs.inputs & (1u << k)) sb_printf(&b, "layout(location = %u) in vec4 d3d_a%u;vec4 d3d_v%u;\n", k, k, k);
    if (count) sb_printf(&b, "uniform vec4 d3d_vs_c[%u];\n", count);
    put_outputs(&b);
    sb_put(&b, "uniform vec4 gps_target;uniform vec4 gps_vp;\n");
    sb_put(&b, "float d3d_log(float x) { return x == 0.0 ? -3.4028234663852886e38 : log2(abs(x)); }\n"
               "vec4 d3d_rne(vec4 x) { vec4 f = floor(x + 0.5); return f - vec4(equal(f - x, vec4(0.5))) * mod(f, 2.0); }\n");
    if (vs.relative)
        sb_put(&b, "vec4 d3d_rel(float a) { if (a < 0.0 || a >= 256.0 || a != floor(a)) return vec4(0.0); "
                   "return d3d_vs_c[int(a)]; }\n");
    sb_put(&b, "void main() {");
    for (k = 0; k < 16; k++)
        if (vs.inputs & (1u << k)) sb_printf(&b, "d3d_v%u=d3d_a%u%s;", k, k, ((v->vs_color_mask >> k) & 1) ? ".zyxw" : "");
    sb_put(&b, "\n");
    for (k = 0; k < 32; k++) if (vs.temps & (1u << k)) sb_printf(&b, "vec4 r%u = vec4(0.0);\n", k);
    sb_put(&b, "vec4 gps_opos = vec4(0.0);\nvec4 gps_ofog = vec4(0.0);\nvec4 gps_opts = vec4(0.0);\n");
    if (vs.address) sb_put(&b, "vec4 a0 = vec4(0.0);\n");
    sb_put(&b, "d3d_color0 = vec4(0.0);d3d_color1 = vec4(0.0);d3d_tex0 = vec4(0.0);d3d_tex1 = vec4(0.0);d3d_tex2 = vec4(0.0);"
               "d3d_tex3 = vec4(0.0);d3d_tex4 = vec4(0.0);d3d_tex5 = vec4(0.0);d3d_tex6 = vec4(0.0);d3d_tex7 = vec4(0.0);\n");
    if ((e = vs_core(&vs, &b))) { free(b.p); *err = e; return NULL; }
    /* _vsSource epilogue: the D3D viewport onto the pixel-centre convention,
     * clip z 0..w onto GL's -w..w, oFog as the fragment's fog amount. */
    sb_put(&b, "vec4 p=gps_opos;"
               "gl_Position=vec4(((gps_vp.x+0.5)*2.0/gps_target.x-1.0)*p.w+(p.x+p.w)*gps_vp.z/gps_target.x,"
               "(1.0-(gps_vp.y+" Y_CENTRE ")*2.0/gps_target.y)*p.w-(p.w-p.y)*gps_vp.w/gps_target.y,p.z*2.0-p.w,p.w);"
               "gl_PointSize=1.0;gps_aux=vec4(1.0-gps_ofog.x,0.0,p.w,0.0);\n}\n");
    return sb_finish(&b, err);
}

/* ---- public ------------------------------------------------------------ */

char* gps_ir_to_glsl(const GpsIrShader* s, const GpsGlslOpts* o, const char** err)
{
    static const char* dummy;
    if (!err) err = &dummy;
    *err = NULL;
    if (!s) { *err = "no shader"; return NULL; }
    if (o && o->profile != 0 && o->profile != 1) { *err = "profile"; return NULL; }
    if (s->stage == 1) return ps_program(s, o, err);
    if (s->stage == 0) return vs_program(s, o, err);
    *err = "stage";
    return NULL;
}

int gps_ir_info(const GpsIrShader* s, GpsIrInfo* out, const char** err)
{
    static const char* dummy;
    const char* e;
    if (!err) err = &dummy;
    *err = NULL;
    memset(out, 0, sizeof *out);
    if (!s) { *err = "no shader"; return -1; }
    if (s->stage == 0) {
        Vs vs;
        unsigned k;
        if ((e = vs_check(s, &vs))) { *err = e; return -1; }
        out->stage = 0;
        out->version = vs.ir.version;
        out->flags = vs.ir.flags;
        out->core = 1;
        out->vs_relative = (uint8_t)vs.relative;
        out->vs_constants = vs.relative ? 256u : (uint32_t)(vs.max_const + 1);
        out->vs_fog = (uint8_t)vs.fog;
        out->vs_point_size = (uint8_t)vs.pts;
        out->colors_out = vs.colors;
        out->tex_out = vs.tex;
        for (k = 0; k < 16; k++) {
            if (!(vs.inputs & (1u << k))) continue;
            out->inputs[out->n_inputs].reg = (uint8_t)k;
            out->inputs[out->n_inputs].usage = vs.usage[k];
            out->inputs[out->n_inputs].usage_index = vs.usage_index[k];
            out->n_inputs++;
        }
        return 0;
    }
    if (s->stage == 1) {
        /* The cube/2D choice is BIND's: check with neither, report what the
         * IR's texld selectors demand. */
        Ps ps;
        Sb t = { 0 };
        GpsGlslVariant v;
        memset(&ps, 0, sizeof ps);
        memset(&v, 0, sizeof v);
        v.alpha_func = 8;
        ps.v = &v;
        if ((e = ir_open(s, &ps.ir))) { *err = e; return -1; }
        if (ps.ir.flags & 8) {
            if ((ps.ir.flags & ~4u) != 8) { *err = "invalid core pixel IR"; return -1; }
            ps.stages = ps.ir.version == V_PS20 ? 8 : 6;
        } else {
            if (ps.ir.flags & ~3u) { *err = "native shader IR guest profile is not enabled"; return -1; }
            if (ps.ir.version != V_PS14) { *err = "invalid D3D shader IR"; return -1; }
            ps.legacy = 1;
            ps.stages = 6;
        }
        t.dry = 1;
        if (!ps.legacy) {
            /* a selector-3 texld fails against a 2D bind: retry with the
             * slots the first failure names as cubes */
            int tries;
            for (tries = 0; tries < 9; tries++) {
                memset(&ps.temps, 0, sizeof ps - offsetof(Ps, temps));
                e = ps_core(&ps, &t);
                if (!e || strcmp(e, "texld names a cube sampler bound to a 2D texture")) break;
                v.cube_mask = (uint8_t)(v.cube_mask | ps.cube_sel);
                {
                    /* the failing instruction set no bit yet: find it */
                    uint32_t i;
                    for (i = 0; i < ps.ir.count; i++) {
                        const uint8_t* at = ins_at(&ps.ir, i);
                        if (ins_op(at) == 66 && ins_n(at) == 3) {
                            Opnd sm = ins_opnd(at, 2);
                            if (sm.bank == 10 && sm.sel == 3 && sm.index < 8) v.cube_mask |= (uint8_t)(1u << sm.index);
                        }
                    }
                }
            }
        } else {
            e = ps_legacy(&ps, &t);
        }
        if (e) { *err = e; return -1; }
        out->stage = 1;
        out->version = ps.ir.version;
        out->flags = ps.ir.flags;
        out->core = !ps.legacy;
        out->sampler_mask = ps.samplers;
        out->cube_mask = ps.cube_sel;
        out->flat_mask = ps.flat_sel;
        out->color_in = ps.color_in;
        out->tex_in = ps.tex_in;
        out->depth_out = (uint8_t)ps.depth_out;
        return 0;
    }
    *err = "stage";
    return -1;
}

char* gps_ir_default_vs(const void* layout_rec, uint32_t layout_bytes, const GpsGlslOpts* o, const char** err)
{
    static const char* dummy;
    const uint8_t* p = (const uint8_t*)layout_rec;
    GpsGlslVariant dflt;
    const GpsGlslVariant* v = variant_or_default(o, &dflt);
    uint32_t n, i, stride;
    int pos = -1, col[2] = { -1, -1 }, tex[8] = { -1, -1, -1, -1, -1, -1, -1, -1 };
    uint8_t col_b[2] = { 0, 0 }, tex_b[8] = { 0 };
    Sb b = { 0 };
    unsigned k;
    if (!err) err = &dummy;
    *err = NULL;
    if (!p || layout_bytes < 12) { *err = "LAYOUT payload bounds"; return NULL; }
    n = rd32(p + 4);
    stride = rd32(p + 8);
    if (n == 0 || n > 64 || 12 + n * 8 > layout_bytes) { *err = "LAYOUT payload bounds"; return NULL; }
    if (!(stride >= 4 && stride <= 1024 && (stride & 3) == 0)) { *err = "LAYOUT stride"; return NULL; }
    for (i = 0; i < n; i++) {
        const uint8_t* e = p + 12 + i * 8;
        unsigned type = e[1], usage = e[2], index = e[3];
        if (type > 4) { *err = "LAYOUT element type"; return NULL; }
        if (usage == 9) {
            if (index != 0 || type != 3 || pos >= 0) { *err = "POSITIONT must be index 0, FLOAT4"; return NULL; }
            pos = (int)i;
        } else if (usage == 10) {
            if (index > 1 || col[index] >= 0) { *err = "LAYOUT COLOR index"; return NULL; }
            col[index] = (int)i;
            col_b[index] = type == 4;
        } else if (usage == 5) {
            if (index > 7 || tex[index] >= 0) { *err = "LAYOUT TEXCOORD index"; return NULL; }
            tex[index] = (int)i;
            tex_b[index] = type == 4;
        } else {
            *err = "LAYOUT usage in a pretransformed layout";
            return NULL;
        }
    }
    if (pos < 0) { *err = "layout has no POSITIONT (vs 0 draws are pretransformed)"; return NULL; }
    put_version(&b, o ? o->profile : 0, 0);
    sb_put(&b, "layout(location = 0) in vec4 gps_pos;\n");
    for (k = 0; k < 2; k++) if (col[k] >= 0) sb_printf(&b, "layout(location = %u) in vec4 gps_c%u;\n", 1 + k, k);
    for (k = 0; k < 8; k++) if (tex[k] >= 0) sb_printf(&b, "layout(location = %u) in vec4 gps_t%u;\n", 3 + k, k);
    sb_put(&b, "uniform vec4 gps_target;\n");
    put_outputs(&b);
    sb_put(&b, "void main(){vec4 p=gps_pos;");
    sb_put(&b, v->linear ? "float W=1.0;" : "float W=1.0/p.w;");
    sb_printf(&b, "vec2 ndc=vec2((p.x+0.5)*2.0/gps_target.x-1.0,1.0-(p.y+%s)*2.0/gps_target.y);",
              v->linear ? "0.5" : Y_CENTRE);
    sb_printf(&b, "gl_Position=vec4(ndc*W,%s,W);gl_PointSize=1.0;\n", v->depth_w ? "0.0" : "(p.z*2.0-1.0)*W");
    for (k = 0; k < 2; k++) {
        if (col[k] >= 0) sb_printf(&b, "d3d_color%u=gps_c%u%s;", k, k, col_b[k] ? ".zyxw" : "");
        else sb_printf(&b, "d3d_color%u=%s;", k, k == 0 ? "vec4(1.0)" : "vec4(0.0)");
    }
    for (k = 0; k < 8; k++) {
        if (tex[k] >= 0) sb_printf(&b, "d3d_tex%u=gps_t%u%s;", k, k, tex_b[k] ? ".zyxw" : "");
        else sb_printf(&b, "d3d_tex%u=vec4(0.0,0.0,0.0,1.0);", k);
    }
    if (col[0] >= 0) sb_printf(&b, "\ngps_aux=vec4(gps_c0%s.a,p.z,p.w,0.0);}\n", col_b[0] ? ".zyxw" : "");
    else sb_put(&b, "\ngps_aux=vec4(vec4(1.0).a,p.z,p.w,0.0);}\n");
    return sb_finish(&b, err);
}

char* gps_glsl_present(int stage, const GpsGlslOpts* o, const char** err)
{
    static const char* dummy;
    Sb b = { 0 };
    if (!err) err = &dummy;
    *err = NULL;
    put_version(&b, o ? o->profile : 0, stage);
    if (stage == 0) {
        sb_put(&b, "layout(location = 0) in vec2 p;uniform vec4 area;out vec2 uv;"
                   "void main(){gl_Position=vec4(p,0.,1.);uv=(p*.5+.5)*area.xy+area.zw;}\n");
    } else if (stage == 1) {
        /* LUT index (floor(c*255+0.5)+0.5)/256 */
        sb_put(&b, "in vec2 uv;uniform sampler2D image;uniform sampler2D gammaRamp;uniform float useGammaRamp;"
                   "layout(location = 0) out vec4 gps_frag;"
                   "void main(){vec3 c=texture(image,uv).rgb;if(useGammaRamp>0.5){vec3 t=(floor(c*255.0+0.5)+0.5)/256.0;"
                   "c=vec3(texture(gammaRamp,vec2(t.r,0.5)).r,texture(gammaRamp,vec2(t.g,0.5)).g,texture(gammaRamp,vec2(t.b,0.5)).b);}"
                   "gps_frag=vec4(c,1.0);}\n");
    } else {
        *err = "stage";
        return NULL;
    }
    return sb_finish(&b, err);
}

int gps_ir_vs_apply_defs(const GpsIrShader* s, float* consts, uint32_t n_vec4)
{
    Ir ir;
    uint32_t i;
    int wrote = 0, j;
    if (ir_open(s, &ir) || ir.stage != 0) return -1;
    for (i = 0; i < ir.count; i++) {
        const uint8_t* at = ins_at(&ir, i);
        Opnd d;
        if (ins_op(at) != 81 || ins_n(at) != 5) continue;
        d = ins_opnd(at, 0);
        if (d.bank != 2 || d.index > 255) return -1;
        if (d.index >= n_vec4) continue;
        for (j = 0; j < 4; j++) consts[d.index * 4 + (uint32_t)j] = ins_lit(at, j + 1);
        wrote++;
    }
    return wrote;
}

int gps_glsl_logic_mode(int op)
{
    switch (op) {
    case 0: case 4: case 6: return GPS_GLSL_LOGIC_NONE;  /* off, COPY, NOOP */
    case 1: return GPS_GLSL_LOGIC_CLEAR;
    case 16: case 11: return GPS_GLSL_LOGIC_SET;          /* SET; INVERT = 1 * (1 - dst) */
    case 13: return GPS_GLSL_LOGIC_CINV;
    default: return GPS_GLSL_LOGIC_DST;
    }
}

void gps_glsl_variant_raster(GpsGlslVariant* v, const uint8_t r[96])
{
    v->depth_w = r[0] == 2;
    v->alpha_func = r[9];
    v->fog_mode = r[12];
    v->fog_flags = r[13];
    v->linear = r[15];
    v->logic = (uint8_t)gps_glsl_logic_mode(r[59]);
}

void gps_glsl_variant_slot(GpsGlslVariant* v, int n, int kind, int u, int w, int mn, int mg, int mip)
{
    uint8_t bit;
    int m;
    if (n < 0 || n > 7) return;
    bit = (uint8_t)(1u << n);
    if (kind == KIND_CUBE) { v->cube_mask |= bit; return; }
    if (mip > 0) v->mip_mask |= bit;
    if (u == ADDR_BORDER) v->border_u_mask |= bit;
    if (w == ADDR_BORDER) v->border_v_mask |= bit;
    if (kind == KIND_RT) v->flip_mask |= bit;
    /* _samplerMode: a BORDER axis with any linear filtering */
    if (u != ADDR_BORDER && w != ADDR_BORDER) return;
    m = kind == KIND_RT ? 0 : mip;
    if (mn == 1 && mg == 1 && m != 2) return;
    v->filt_min[n] = (uint8_t)mn;
    v->filt_mag[n] = (uint8_t)mg;
    v->filt_mip[n] = (uint8_t)m;
    v->filt_u[n] = (uint8_t)u;
    v->filt_v[n] = (uint8_t)w;
}

uint64_t gps_ir_hash(const void* bytes, uint32_t n)
{
    const uint8_t* p = (const uint8_t*)bytes;
    uint64_t h = 0xcbf29ce484222325ull;
    uint32_t i;
    for (i = 0; i < n; i++) { h ^= p[i]; h *= 0x100000001b3ull; }
    return h;
}

uint64_t gps_glsl_variant_hash(const GpsGlslVariant* v)
{
    return gps_ir_hash(v, (uint32_t)sizeof *v);
}
