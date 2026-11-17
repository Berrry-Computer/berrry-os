/* engine/wine/gps/gps_ir_glsl.h -- GPU stream v2 shader IR -> GLSL.
 *
 * A port of wine-assembly's lib/d3d9-shader.js compileNativeIR (compileCoreIR,
 * compileCoreVS and the legacy ps_1_4 subset of compileIR) plus the program
 * wrapper of lib/gpu-stream-webgl.js (_program, _filteredTex, _vsSource and
 * the PRESENT shader), printed as GLSL ES 3.00 (device) or GLSL 330 core (Mac
 * tests). The IR is src/09af-d3d-shader-ir.wat's encoding, ABI 1; the record
 * semantics are docs/gpu-stream-v2.md. Pure C99, no GL calls: the executor
 * compiles and links. The only allocation is the returned string (free()).
 *
 * What reaches a SHADER record, and which printer takes it:
 *   stage 1, flags & 8 (core pixel IR, 09af1; 0xffff0101..0104, 0xffff0200)
 *            D3DIM, OpenGL, D3D9/8      -> core printer (compileCoreIR)
 *   stage 1, flags 0..3, 0xffff0104     Glide's combine IR  -> legacy ps_1_4
 *            printer (compileIR: ALU + texld + texkill, modifiers, shifts,
 *            coissue pairs)
 *   stage 0, 0xfffe0200, flags 8|(1)    core vertex IR      -> core VS printer
 *   anything else                       NULL + err (the executor fails the
 *            record as unsupported, as upstream does)
 *
 * A program is a pair:
 *   vertex   gps_ir_default_vs(LAYOUT)  for vs == 0 (POSITIONT) draws, or
 *            gps_ir_to_glsl(stage 0)     for vs != 0 draws
 *   fragment gps_ir_to_glsl(stage 1)
 * Both halves depend on a GpsGlslVariant derived from RASTER / BIND /
 * SAMPLER / LAYOUT state (as upstream specialises its programs). Cache linked
 * programs by (gps_ir_hash(ps), gps_ir_hash(vs) or a layout hash,
 * gps_glsl_variant_hash(variant)): Adreno/Mali compile stalls must not repeat
 * per frame.
 *
 * ---- Naming contract the executor binds ---------------------------------
 *
 * Vertex inputs (explicit layout(location)):
 *   pretransformed (vs 0)   gps_pos  location 0   POSITIONT0 (FLOAT4)
 *                           gps_c0   location 1   COLOR0
 *                           gps_c1   location 2   COLOR1
 *                           gps_t<k> location 3+k TEXCOORD0..7
 *     Only elements the LAYOUT has are declared. FLOATn binds size n
 *     (GL_FLOAT); D3DCOLOR binds size 4 GL_UNSIGNED_BYTE normalized: the
 *     shader swizzles B,G,R,A -> R,G,B,A itself. A missing COLOR0 reads
 *     (1,1,1,1), COLOR1 (0,0,0,0), TEXCOORDk (0,0,0,1).
 *   programmed (vs != 0)    d3d_a<r> location r   (r = the DCL'd v# register,
 *     0..15). gps_ir_info() lists each input's (usage, usage index); bind the
 *     LAYOUT element of that semantic there (missing one = fail the draw).
 *     Set GpsGlslVariant.vs_color_mask bit r when that element is D3DCOLOR.
 *
 * Vertex uniforms:
 *   vec4 gps_target          (rt.w, rt.h, 0, 0)                both VS kinds
 *   vec4 gps_vp              VIEWPORT (x, y, w, h), or (0, 0, rt.w, rt.h)
 *                            when no VIEWPORT is in force     programmed only
 *   vec4 d3d_vs_c[N]         N = GpsIrInfo.vs_constants (0: not declared;
 *                            256 when the IR reads c[a0+n]). Upload the
 *                            CONSTS stage-0 bank c0..c(N-1) with
 *                            gps_ir_vs_apply_defs() applied (DEF'd
 *                            registers replace the bank's values, as in the
 *                            VM). Needs N + 2 vertex uniform vectors: CAP_VS_IR
 *                            only when GL_MAX_VERTEX_UNIFORM_VECTORS >= 258.
 *   Depth: programmed draws glDepthRangef(vp.zmin, vp.zmax); pretransformed
 *   draws (0, 1).
 *
 * Varyings (VS out -> FS in, all vec4): d3d_color0..1, d3d_tex0..7, gps_aux.
 *   Every VS writes all of them; a FS declares only those it reads.
 *
 * Fragment uniforms:
 *   vec4 d3d_ps_c[8]         CONSTS stage-1 c0..c7 (one glUniform4fv)
 *   vec4 d3d_bump<s>, d3d_bumpL<s>   ps_1_x core IR c16..c27 (bump matrix /
 *                            luminance of stage s). No GPS record sets them
 *                            today: leave at 0, as upstream does.
 *   sampler d3d_s<n>         texture unit n (0..7): sampler2D, or samplerCube
 *                            when GpsGlslVariant.cube_mask has bit n
 *   vec4 gps_size<n>         (tex.w, tex.h, tex.levels - 1, sampler.max_level)
 *   float gps_bias<n>        sampler.lod_bias
 *   vec4 gps_border<n>       sampler border (R,G,B,A) / 255
 *   float gps_alpha_ref      RASTER alpha_ref / 255
 *   float gps_depth_bias     RASTER depth_bias (W-depth units)
 *   vec4 gps_fog_color       RASTER fog_color (R,G,B,A) / 255
 *   sampler2D gps_fog_table  texture unit GPS_GLSL_FOG_UNIT (8): the 64x1
 *                            fog table, LINEAR, CLAMP_TO_EDGE
 *   sampler2D gps_dst        unit GPS_GLSL_DST_UNIT (9): RT snapshot for
 *                            logic op DST, NEAREST, CLAMP_TO_EDGE
 *   vec4 gps_dst_size        (1/rt.w, 1/rt.h, 0, 0)
 *   vec4 gps_logic           truth table n = logic_op - 1:
 *                            (n & 1, n >> 1 & 1, n >> 2 & 1, n >> 3 & 1)
 * Texture objects keep upstream's per-draw parameters: wrap REPEAT /
 * MIRRORED_REPEAT / CLAMP_TO_EDGE per address (cubes always clamp), and for a
 * shader-filtered slot (filt_min[n] != 0) NEAREST mag and NEAREST (or
 * NEAREST_MIPMAP_NEAREST when mip) min.
 *
 * Fragment output: layout(location = 0) out vec4 gps_frag.
 * Unused uniforms may be optimised away: glGetUniformLocation -1 is not an
 * error.
 *
 * PRESENT (gps_glsl_present): attribute p (vec2) location 0, uniform vec4
 * area, sampler2D image unit GPS_GLSL_PRESENT_IMAGE_UNIT (0), sampler2D
 * gammaRamp unit GPS_GLSL_PRESENT_GAMMA_UNIT (1), float useGammaRamp. */
#ifndef GPS_IR_GLSL_H
#define GPS_IR_GLSL_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define GPS_GLSL_FOG_UNIT 8
#define GPS_GLSL_DST_UNIT 9
#define GPS_GLSL_PRESENT_IMAGE_UNIT 0
#define GPS_GLSL_PRESENT_GAMMA_UNIT 1

/* GpsGlslVariant.logic */
#define GPS_GLSL_LOGIC_NONE 0  /* off, COPY, NOOP (executor: colour mask 0) */
#define GPS_GLSL_LOGIC_CLEAR 1
#define GPS_GLSL_LOGIC_SET 2   /* SET, and INVERT (executor: blend 1*(1-dst)) */
#define GPS_GLSL_LOGIC_CINV 3  /* COPY_INVERTED */
#define GPS_GLSL_LOGIC_DST 4   /* every other op: reads gps_dst */

typedef struct {
    int stage;                 /* 0 vertex, 1 pixel (the SHADER record's) */
    const uint8_t* ir;         /* the record's IR bytes */
    uint32_t ir_bytes;
} GpsIrShader;

/* Program specialisation. Zero it, then fill it with the helpers below
 * (gps_glsl_variant_raster once per draw, gps_glsl_variant_slot for each
 * slot the pixel shader samples, vs_color_mask for programmed draws). Plain
 * bytes with no padding: gps_glsl_variant_hash / memcmp are its identity. */
typedef struct {
    uint8_t alpha_func;        /* RASTER alpha_func, D3DCMP 1..8 (8: no test) */
    uint8_t fog_mode;          /* RASTER fog_mode 0..3 */
    uint8_t fog_flags;         /* RASTER fog_flags: 1 no multiply, 2 no add */
    uint8_t depth_w;           /* RASTER depth_mode == 2 (writes gl_FragDepth) */
    uint8_t linear;            /* RASTER linear */
    uint8_t logic;             /* GPS_GLSL_LOGIC_* */
    uint8_t count;             /* 1: occlusion count pass (writes 1/255 red) */
    uint8_t cube_mask;         /* slot n is bound to a CUBE */
    uint8_t mip_mask;          /* slot n: 2D/RT with sampler mip > 0 */
    uint8_t flip_mask;         /* slot n: texture is an RT (rows bottom-up) */
    uint8_t border_u_mask;     /* slot n: address_u BORDER (point path) */
    uint8_t border_v_mask;     /* slot n: address_v BORDER (point path) */
    uint8_t filt_min[8];       /* != 0: slot n filtered in the shader */
    uint8_t filt_mag[8];
    uint8_t filt_mip[8];
    uint8_t filt_u[8];
    uint8_t filt_v[8];
    uint16_t vs_color_mask;    /* programmed VS: v# fed by a D3DCOLOR element */
} GpsGlslVariant;

typedef struct {
    const char* vertex_attribs_hint;  /* unused (kept for the first draft) */
    int profile;                      /* 0 GLSL ES 3.00, 1 GLSL 330 core */
    const GpsGlslVariant* variant;    /* NULL: all zero + alpha_func 8 */
} GpsGlslOpts;

typedef struct {
    int stage;                 /* 0 vertex, 1 pixel */
    uint32_t version;          /* 0xfffe0200, 0xffff0101..0104, 0xffff0200 */
    uint32_t flags;
    int core;                  /* 1: core IR (flag 8); 0: legacy ps_1_4 */
    /* pixel */
    uint8_t sampler_mask;      /* slots texld samples */
    uint8_t cube_mask;         /* core texld with selector 3 (needs a CUBE) */
    uint8_t flat_mask;         /* core texld with selector 2 (needs 2D/RT) */
    uint8_t color_in;          /* v0/v1 read */
    uint8_t tex_in;            /* t0..t7 read */
    uint8_t depth_out;         /* writes oDepth */
    /* vertex */
    uint32_t vs_constants;     /* d3d_vs_c array size (0, max read + 1, 256) */
    uint8_t vs_relative;       /* reads c[a0.? + n] */
    uint8_t vs_fog;            /* writes oFog (fog_mode 1 needs it) */
    uint8_t vs_point_size;     /* writes oPts (ignored, as upstream) */
    uint8_t n_inputs;
    struct { uint8_t reg, usage, usage_index; } inputs[16];  /* by reg */
    uint8_t colors_out;        /* oD0/oD1 written */
    uint8_t tex_out;           /* oT0..7 written */
} GpsIrInfo;

/* Validates the IR (the same checks the printers make, for the variant-free
 * part) and describes it. 0 on success, -1 + *err. */
int gps_ir_info(const GpsIrShader* s, GpsIrInfo* out, const char** err);

/* Fragment shader (stage 1) or programmed vertex shader (stage 0) for the
 * variant. malloc'd NUL-terminated GLSL, or NULL + *err (static string). */
char* gps_ir_to_glsl(const GpsIrShader* s, const GpsGlslOpts* o, const char** err);

/* Vertex shader for pretransformed (vs 0) draws. layout_rec is the LAYOUT
 * record payload (u32 id, u32 n, u32 stride, n x 8-byte elements) and must
 * hold a POSITIONT0 element. Uses variant->linear and variant->depth_w. */
char* gps_ir_default_vs(const void* layout_rec, uint32_t layout_bytes, const GpsGlslOpts* o, const char** err);

/* PRESENT program half (stage 0 vertex, 1 fragment). */
char* gps_glsl_present(int stage, const GpsGlslOpts* o, const char** err);

/* Writes every DEF of a core vertex IR into consts (vec4s), for registers
 * < n_vec4. Returns how many it wrote, -1 on a malformed IR. */
int gps_ir_vs_apply_defs(const GpsIrShader* s, float* consts, uint32_t n_vec4);

/* Variant helpers: exactly upstream's per-draw derivations. */
void gps_glsl_variant_raster(GpsGlslVariant* v, const uint8_t raster[96]);
/* tex_kind: GPS KIND (1 TEX2D, 2 CUBE, 5 RT); addr/min/mag/mip: SAMPLER. */
void gps_glsl_variant_slot(GpsGlslVariant* v, int slot, int tex_kind, int address_u, int address_v,
                           int min_filter, int mag_filter, int mip_filter);
int gps_glsl_logic_mode(int raster_logic_op);

/* FNV-1a 64 of the bytes (program cache keys). */
uint64_t gps_ir_hash(const void* bytes, uint32_t n);
uint64_t gps_glsl_variant_hash(const GpsGlslVariant* v);

#ifdef __cplusplus
}
#endif

#endif
