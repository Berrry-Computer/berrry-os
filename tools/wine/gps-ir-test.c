/* tools/wine/gps-ir-test.c -- Mac harness for engine/wine/gps/gps_ir_glsl.c.
 *
 * Reads the cases tools/wine/gps-ir-cases.cjs wrote (IR + variant inputs +
 * upstream wine-assembly's own GLSL for the same program, ported to 330 core
 * by upstream's WebGL2 rewrite) and for each one:
 *
 *   1. generates our program with gps_ir_to_glsl / gps_ir_default_vs
 *      (profile 1, GLSL 330 core) and checks accept/reject parity with
 *      upstream;
 *   2. compiles + links ours and upstream's on an offscreen CGL 4.1 core
 *      context;
 *   3. renders both fragment shaders under one canned vertex shader that
 *      feeds every varying (perspective-interpolated, out-of-range texture
 *      coordinates, fog/depth values past [0, 1]) into a 64x64 RGBA8 + D32F
 *      target with procedural textures on units 0..7 (2D mip chains and
 *      cubes), the fog table on unit 8 and a destination copy on unit 9, and
 *      compares colour and depth;
 *   4. renders both full programs (vertex + fragment) over a fixed quad;
 *   5. for a programmed vertex shader, captures both vertex stages' outputs
 *      with transform feedback and compares them.
 *
 * It also writes our GLSL ES 3.00 (profile 0) sources to --es-out for the
 * WebGL2 compile check (tools/wine/gps-ir-es.cjs).
 *
 *   gps-ir-test CASES_DIR [--es-out DIR] [--dump DIR] [--only NNNNN] [-v]
 *
 * Exit status 0 when every case agrees. */
#define GL_SILENCE_DEPRECATION
#include <OpenGL/OpenGL.h>
#include <OpenGL/gl3.h>
#include <dirent.h>
#include <math.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "../../engine/wine/gps/gps_ir_glsl.h"

#define W 64
#define H 64

typedef struct {
    char id[16];
    char tag[128];
    uint8_t* ps; uint32_t ps_n;
    uint8_t* vs; uint32_t vs_n;
    uint8_t* layout; uint32_t layout_n;
    int alpha_func, fog_mode, fog_flags, depth_mode, linear, logic_op;
    int cube, count;
    int n_slots;
    struct { int n, kind, u, v, min, mag, mip; } slots[8];
    int expect_ok;
    char why[256];
    char* up_vs;
    char* up_fs;
} Case;

static int verbose;

/* ---- small utilities ---- */

static char* slurp(const char* path)
{
    FILE* f = fopen(path, "rb");
    long n;
    char* p;
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    n = ftell(f);
    fseek(f, 0, SEEK_SET);
    p = (char*)malloc((size_t)n + 1);
    if (fread(p, 1, (size_t)n, f) != (size_t)n) { free(p); fclose(f); return NULL; }
    p[n] = 0;
    fclose(f);
    return p;
}

static void spit(const char* path, const char* s)
{
    FILE* f = fopen(path, "wb");
    if (!f) return;
    fputs(s, f);
    fclose(f);
}

static uint8_t* unhex(const char* s, uint32_t* n)
{
    size_t k = 0, len = strcspn(s, " \n\r");
    uint8_t* p;
    if (len == 1 && s[0] == '-') { *n = 0; return NULL; }
    p = (uint8_t*)malloc(len / 2 + 1);
    for (k = 0; k + 1 < len; k += 2) {
        unsigned v;
        sscanf(s + k, "%2x", &v);
        p[k / 2] = (uint8_t)v;
    }
    *n = (uint32_t)(len / 2);
    return p;
}

static uint32_t hash32(uint32_t x)
{
    x ^= x >> 16; x *= 0x7feb352du; x ^= x >> 15; x *= 0x846ca68bu; x ^= x >> 16;
    return x;
}

static float hashf(uint32_t a, uint32_t b, float lo, float hi)
{
    return lo + (hi - lo) * (float)(hash32(a * 0x9e3779b9u ^ hash32(b)) & 0xffffff) / 16777215.0f;
}

static uint32_t strhash(const char* s)
{
    uint32_t h = 2166136261u;
    while (*s) { h ^= (uint8_t)*s++; h *= 16777619u; }
    return h;
}

static int load_case(const char* dir, const char* id, Case* c)
{
    char path[1024];
    char* txt;
    char* line;
    memset(c, 0, sizeof *c);
    snprintf(c->id, sizeof c->id, "%s", id);
    snprintf(path, sizeof path, "%s/%s.case", dir, id);
    if (!(txt = slurp(path))) return -1;
    for (line = strtok(txt, "\n"); line; line = strtok(NULL, "\n")) {
        if (!strncmp(line, "tag ", 4)) snprintf(c->tag, sizeof c->tag, "%s", line + 4);
        else if (!strncmp(line, "ps ", 3)) c->ps = unhex(line + 3, &c->ps_n);
        else if (!strncmp(line, "vs ", 3)) c->vs = unhex(line + 3, &c->vs_n);
        else if (!strncmp(line, "layout ", 7)) c->layout = unhex(line + 7, &c->layout_n);
        else if (!strncmp(line, "raster ", 7))
            sscanf(line + 7, "%d %d %d %d %d %d", &c->alpha_func, &c->fog_mode, &c->fog_flags, &c->depth_mode, &c->linear, &c->logic_op);
        else if (!strncmp(line, "cube ", 5)) c->cube = atoi(line + 5);
        else if (!strncmp(line, "count ", 6)) c->count = atoi(line + 6);
        else if (!strncmp(line, "slot ", 5) && c->n_slots < 8) {
            int* s = &c->slots[c->n_slots].n;
            sscanf(line + 5, "%d %d %d %d %d %d %d", s, s + 1, s + 2, s + 3, s + 4, s + 5, s + 6);
            c->n_slots++;
        } else if (!strncmp(line, "expect ", 7)) c->expect_ok = !strcmp(line + 7, "ok");
        else if (!strncmp(line, "why ", 4)) snprintf(c->why, sizeof c->why, "%s", line + 4);
    }
    free(txt);
    if (c->expect_ok) {
        snprintf(path, sizeof path, "%s/%s.up.vs", dir, id);
        c->up_vs = slurp(path);
        snprintf(path, sizeof path, "%s/%s.up.fs", dir, id);
        c->up_fs = slurp(path);
        if (!c->up_vs || !c->up_fs) return -1;
    }
    return 0;
}

static void free_case(Case* c)
{
    free(c->ps); free(c->vs); free(c->layout); free(c->up_vs); free(c->up_fs);
}

/* ---- GL ---- */

static char gl_log[8192];

static GLuint compile(GLenum type, const char* src)
{
    GLuint s = glCreateShader(type);
    GLint ok = 0;
    glShaderSource(s, 1, &src, NULL);
    glCompileShader(s);
    glGetShaderiv(s, GL_COMPILE_STATUS, &ok);
    if (!ok) {
        glGetShaderInfoLog(s, sizeof gl_log, NULL, gl_log);
        glDeleteShader(s);
        return 0;
    }
    return s;
}

/* Attribute locations by the naming contract (ours declare them; upstream's
 * get the same through glBindAttribLocation). */
static int attr_location(const char* name)
{
    if (!strcmp(name, "gps_pos")) return 0;
    if (!strncmp(name, "gps_c", 5) && name[5] >= '0' && name[5] <= '1' && !name[6]) return 1 + name[5] - '0';
    if (!strncmp(name, "gps_t", 5) && name[5] >= '0' && name[5] <= '7' && !name[6]) return 3 + name[5] - '0';
    if (!strncmp(name, "d3d_a", 5)) return atoi(name + 5);
    if (!strncmp(name, "cv_", 3)) return atoi(name + 3);
    return -1;
}

static void bind_attribs(GLuint p, const char* vs_src)
{
    const char* q = vs_src;
    while ((q = strstr(q, "in vec4 ")) != NULL) {
        char name[64];
        int k = 0;
        q += 8;
        while (k < 63 && (q[k] == '_' || (q[k] >= 'a' && q[k] <= 'z') || (q[k] >= '0' && q[k] <= '9'))) { name[k] = q[k]; k++; }
        name[k] = 0;
        if (attr_location(name) >= 0) glBindAttribLocation(p, (GLuint)attr_location(name), name);
    }
}

static GLuint link2(const char* vs_src, const char* fs_src, const char* const* tf, int n_tf, const char** stage_err)
{
    GLuint vs = compile(GL_VERTEX_SHADER, vs_src), fs = 0, p;
    GLint ok = 0;
    if (!vs) { *stage_err = "vertex compile"; return 0; }
    if (fs_src && !(fs = compile(GL_FRAGMENT_SHADER, fs_src))) { glDeleteShader(vs); *stage_err = "fragment compile"; return 0; }
    p = glCreateProgram();
    glAttachShader(p, vs);
    if (fs) glAttachShader(p, fs);
    bind_attribs(p, vs_src);
    glBindFragDataLocation(p, 0, "wa_FragColor");
    if (tf) glTransformFeedbackVaryings(p, n_tf, tf, GL_INTERLEAVED_ATTRIBS);
    glLinkProgram(p);
    glDeleteShader(vs);
    if (fs) glDeleteShader(fs);
    glGetProgramiv(p, GL_LINK_STATUS, &ok);
    if (!ok) {
        glGetProgramInfoLog(p, sizeof gl_log, NULL, gl_log);
        glDeleteProgram(p);
        *stage_err = "link";
        return 0;
    }
    return p;
}

static GLuint tex2d, texcube, texfog, texdst, fbo, rb_color, rb_depth, vao, vbo, tfbuf;

static void make_textures(void)
{
    static uint8_t px[16 * 16 * 4];
    int unit, l, f, i;
    glGenTextures(1, &tex2d);
    /* one 2D texture per unit 0..7 (texture names 2D: tex2d + unit via array) */
    (void)tex2d;
    for (unit = 0; unit < 8; unit++) {
        GLuint t;
        glGenTextures(1, &t);
        glActiveTexture(GL_TEXTURE0 + (GLenum)unit);
        glBindTexture(GL_TEXTURE_2D, t);
        for (l = 0; l < 5; l++) {
            int s = 16 >> l;
            for (i = 0; i < s * s * 4; i++) px[i] = (uint8_t)(hash32((uint32_t)(unit * 100000 + l * 10000 + i)) & 255);
            glTexImage2D(GL_TEXTURE_2D, l, GL_RGBA8, s, s, 0, GL_RGBA, GL_UNSIGNED_BYTE, px);
        }
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAX_LEVEL, 4);
        glGenTextures(1, &t);
        glBindTexture(GL_TEXTURE_CUBE_MAP, t);
        for (f = 0; f < 6; f++)
            for (l = 0; l < 4; l++) {
                int s = 8 >> l;
                for (i = 0; i < s * s * 4; i++) px[i] = (uint8_t)(hash32((uint32_t)(unit * 7777 + f * 1000 + l * 100 + i + 31)) & 255);
                glTexImage2D(GL_TEXTURE_CUBE_MAP_POSITIVE_X + (GLenum)f, l, GL_RGBA8, s, s, 0, GL_RGBA, GL_UNSIGNED_BYTE, px);
            }
        glTexParameteri(GL_TEXTURE_CUBE_MAP, GL_TEXTURE_MAX_LEVEL, 3);
    }
    {
        static uint8_t fogpx[64 * 4];
        for (i = 0; i < 64 * 4; i++) fogpx[i] = (uint8_t)((i / 4) * 4 + (hash32((uint32_t)i) & 3));
        glGenTextures(1, &texfog);
        glActiveTexture(GL_TEXTURE0 + GPS_GLSL_FOG_UNIT);
        glBindTexture(GL_TEXTURE_2D, texfog);
        glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, 64, 1, 0, GL_RGBA, GL_UNSIGNED_BYTE, fogpx);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
    }
    {
        static uint8_t dpx[W * H * 4];
        for (i = 0; i < W * H * 4; i++) dpx[i] = (uint8_t)(hash32((uint32_t)i + 99u) & 255);
        glGenTextures(1, &texdst);
        glActiveTexture(GL_TEXTURE0 + GPS_GLSL_DST_UNIT);
        glBindTexture(GL_TEXTURE_2D, texdst);
        glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, W, H, 0, GL_RGBA, GL_UNSIGNED_BYTE, dpx);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
    }
    (void)texcube;
}

static GLenum wrap(int a) { return a == 1 ? GL_REPEAT : a == 2 ? GL_MIRRORED_REPEAT : GL_CLAMP_TO_EDGE; }

/* Texture parameters as the upstream executor sets them per draw. */
static void set_samplers(const Case* c)
{
    int i;
    for (i = 0; i < c->n_slots; i++) {
        int n = c->slots[i].n, cube = c->slots[i].kind == 2, mip = c->slots[i].kind == 5 ? 0 : c->slots[i].mip;
        int mn = c->slots[i].min, mg = c->slots[i].mag, u = c->slots[i].u, v = c->slots[i].v;
        int point = !cube && (u == 4 || v == 4) && !(mn == 1 && mg == 1 && mip != 2);
        GLenum target = cube ? GL_TEXTURE_CUBE_MAP : GL_TEXTURE_2D;
        if (n < 0 || n > 7) continue;
        glActiveTexture(GL_TEXTURE0 + (GLenum)n);
        glTexParameteri(target, GL_TEXTURE_WRAP_S, cube ? GL_CLAMP_TO_EDGE : (GLint)wrap(u));
        glTexParameteri(target, GL_TEXTURE_WRAP_T, cube ? GL_CLAMP_TO_EDGE : (GLint)wrap(v));
        glTexParameteri(target, GL_TEXTURE_MIN_FILTER, point ? (mip ? GL_NEAREST_MIPMAP_NEAREST : GL_NEAREST)
                        : mip ? (mn == 2 ? (mip == 2 ? GL_LINEAR_MIPMAP_LINEAR : GL_LINEAR_MIPMAP_NEAREST)
                                         : (mip == 2 ? GL_NEAREST_MIPMAP_LINEAR : GL_NEAREST_MIPMAP_NEAREST))
                              : (mn == 2 ? GL_LINEAR : GL_NEAREST));
        glTexParameteri(target, GL_TEXTURE_MAG_FILTER, mg == 2 && !point ? GL_LINEAR : GL_NEAREST);
    }
}

/* ---- uniforms: one value per contract name, same for both programs ---- */

static float vs_consts[256 * 4];
static int ps_seed;
static int vs_consts_n;

static void uniform_value(const Case* c, const char* base, int idx, float v[4])
{
    int k;
    v[0] = v[1] = v[2] = v[3] = 0.0f;
    if (!strcmp(base, "gps_target")) { v[0] = W; v[1] = H; return; }
    if (!strcmp(base, "gps_vp")) { v[0] = 2; v[1] = 3; v[2] = 60; v[3] = 58; return; }
    if (!strcmp(base, "gps_alpha_ref")) { v[0] = ps_seed == 1 ? 0.0f : ps_seed == 2 ? 1.0f : 0.45f; return; }
    if (!strcmp(base, "gps_depth_bias")) { v[0] = 700.0f; return; }
    if (!strcmp(base, "gps_fog_color")) { v[0] = 0.25f; v[1] = 0.75f; v[2] = 0.5f; v[3] = 1.0f; return; }
    if (!strcmp(base, "gps_dst_size")) { v[0] = 1.0f / W; v[1] = 1.0f / H; return; }
    if (!strcmp(base, "gps_logic")) {
        int n4 = (c->logic_op ? c->logic_op : 1) - 1;
        v[0] = (float)(n4 & 1); v[1] = (float)(n4 >> 1 & 1); v[2] = (float)(n4 >> 2 & 1); v[3] = (float)(n4 >> 3 & 1);
        return;
    }
    if (!strncmp(base, "gps_size", 8)) { v[0] = 16; v[1] = 16; v[2] = 4; v[3] = 0; return; }
    if (!strncmp(base, "gps_bias", 8)) { v[0] = 0.3f; return; }
    if (!strncmp(base, "gps_border", 10)) { v[0] = 0.9f; v[1] = 0.2f; v[2] = 0.6f; v[3] = 0.35f; return; }
    if (!strcmp(base, "d3d_vs_c")) {
        if (idx < vs_consts_n) memcpy(v, vs_consts + idx * 4, 16);
        return;
    }
    if (!strcmp(base, "d3d_ps_c")) {
        for (k = 0; k < 4; k++)
            v[k] = ps_seed ? hashf(1000u + (uint32_t)idx + 7919u * (uint32_t)ps_seed, (uint32_t)k, -0.25f, 1.0f)
                           : hashf(1000u + (uint32_t)idx, (uint32_t)k, -1.2f, 1.2f);
        return;
    }
    if (!strncmp(base, "d3d_ps_c", 8)) {
        /* the executor sets c0..c7 from CONSTS only; c8..c15 and the bump
         * uniforms stay 0 on upstream's programs */
        int n = atoi(base + 8);
        if (n >= 8) return;
        for (k = 0; k < 4; k++)
            v[k] = ps_seed ? hashf(1000u + (uint32_t)n + 7919u * (uint32_t)ps_seed, (uint32_t)k, -0.25f, 1.0f)
                           : hashf(1000u + (uint32_t)n, (uint32_t)k, -1.2f, 1.2f);
        return;
    }
    if (!strncmp(base, "d3d_bump", 8)) return;
    for (k = 0; k < 4; k++) v[k] = hashf(strhash(base) + (uint32_t)idx, (uint32_t)k, -1.0f, 1.0f);
}

static void set_uniforms(const Case* c, GLuint p)
{
    GLint n = 0, i;
    glUseProgram(p);
    glGetProgramiv(p, GL_ACTIVE_UNIFORMS, &n);
    for (i = 0; i < n; i++) {
        char name[128], base[128];
        GLint size = 0, e;
        GLenum type = 0;
        char* br;
        glGetActiveUniform(p, (GLuint)i, sizeof name, NULL, &size, &type, name);
        snprintf(base, sizeof base, "%s", name);
        if ((br = strchr(base, '['))) *br = 0;
        for (e = 0; e < size; e++) {
            char nm[160];
            GLint loc;
            float v[4];
            if (size > 1 || br) snprintf(nm, sizeof nm, "%s[%d]", base, e);
            else snprintf(nm, sizeof nm, "%s", base);
            loc = glGetUniformLocation(p, nm);
            if (loc < 0) continue;
            if (type == GL_SAMPLER_2D || type == GL_SAMPLER_CUBE) {
                int unit = !strcmp(base, "gps_fog_table") ? GPS_GLSL_FOG_UNIT : !strcmp(base, "gps_dst") ? GPS_GLSL_DST_UNIT
                         : !strncmp(base, "d3d_s", 5) ? atoi(base + 5) : 15;
                glUniform1i(loc, unit);
                continue;
            }
            uniform_value(c, base, e, v);
            if (type == GL_FLOAT) glUniform1f(loc, v[0]);
            else if (type == GL_FLOAT_VEC4) glUniform4fv(loc, 1, v);
            else if (type == GL_FLOAT_VEC2) glUniform2fv(loc, 1, v);
            else if (type == GL_FLOAT_VEC3) glUniform3fv(loc, 1, v);
        }
    }
}

/* ---- geometry ---- */

/* 4 vertices (triangle strip), 16 attribute locations x vec4 */
static float verts[4][16][4];

static void build_vertices(const Case* c, int programmed, const GpsIrInfo* vi)
{
    static const float cx[4] = { 0, 1, 0, 1 }, cy[4] = { 0, 0, 1, 1 };
    int k, a;
    memset(verts, 0, sizeof verts);
    for (k = 0; k < 4; k++) {
        for (a = 0; a < 16; a++) {
            int j;
            for (j = 0; j < 4; j++) verts[k][a][j] = hashf((uint32_t)(a * 16 + k), (uint32_t)j + 7u, 0.0f, 1.0f);
        }
        if (!programmed) {
            float rhw[4] = { 1.0f, 0.5f, 2.0f, 0.25f };
            verts[k][0][0] = -3.0f + 70.0f * cx[k];
            verts[k][0][1] = -2.0f + 69.0f * cy[k];
            verts[k][0][2] = 0.1f + 0.25f * (float)k;
            verts[k][0][3] = c->linear ? 1.0f : rhw[k];
            for (a = 3; a < 11; a++) {
                verts[k][a][0] = -0.3f + 1.6f * cx[k] + 0.05f * (float)a;
                verts[k][a][1] = -0.2f + 1.45f * cy[k] - 0.03f * (float)a;
                verts[k][a][2] = 0.5f + 1.5f * cx[k] * cy[k];
                verts[k][a][3] = 1.0f + 0.5f * cy[k];
            }
        } else {
            int r;
            for (r = 0; r < vi->n_inputs; r++) {
                float* p = verts[k][vi->inputs[r].reg];
                if (vi->inputs[r].usage == 0 && vi->inputs[r].usage_index == 0) {
                    float w = 1.0f + 0.5f * (float)k;
                    p[0] = (-1.1f + 2.2f * cx[k]) * w; p[1] = (-1.1f + 2.2f * cy[k]) * w; p[2] = 0.3f * w; p[3] = w;
                }
            }
        }
    }
    (void)c;
}

static void upload_vertices(void)
{
    int a;
    glBindVertexArray(vao);
    glBindBuffer(GL_ARRAY_BUFFER, vbo);
    glBufferData(GL_ARRAY_BUFFER, sizeof verts, verts, GL_STATIC_DRAW);
    for (a = 0; a < 16; a++) {
        glEnableVertexAttribArray((GLuint)a);
        glVertexAttribPointer((GLuint)a, 4, GL_FLOAT, GL_FALSE, 16 * 4 * 4, (const void*)(uintptr_t)(a * 16));
    }
}

/* Canned vertex stage for the fragment-only comparison: every varying the
 * contract has, perspective-correct, values past their natural ranges. */
static const char CANNED_VS[] =
    "#version 330 core\n"
    "out vec4 d3d_color0;out vec4 d3d_color1;out vec4 d3d_tex0;out vec4 d3d_tex1;out vec4 d3d_tex2;out vec4 d3d_tex3;"
    "out vec4 d3d_tex4;out vec4 d3d_tex5;out vec4 d3d_tex6;out vec4 d3d_tex7;out vec4 gps_aux;\n"
    "void main(){vec2 c=vec2(float(gl_VertexID&1),float(gl_VertexID>>1));float w=mix(0.6,2.8,c.x*0.7+c.y*0.3);\n"
    "gl_Position=vec4((c*2.08-1.04)*w,(0.2+0.6*c.x*c.y)*w,w);\n"
    "d3d_color0=vec4(c,1.0-c.x,0.3+0.6*c.y);d3d_color1=vec4(0.9-c.y,c.x*c.y,0.5,c.x);\n"
    "vec4 t=vec4(-0.35+1.7*c.x,-0.25+1.5*c.y,0.4+1.8*c.x*c.y,0.8+0.9*c.y);\n"
    "d3d_tex0=t;d3d_tex1=t.yxzw*1.3-0.1;d3d_tex2=vec4(t.x*3.0,t.y*0.5,-t.z,t.w);d3d_tex3=t-vec4(0.5,0.5,0.0,0.0);"
    "d3d_tex4=t.wzyx;d3d_tex5=vec4(t.xy*-1.0,t.zw);d3d_tex6=t*0.25+0.4;d3d_tex7=t*2.0;\n"
    "gps_aux=vec4(-0.2+1.4*c.x,-0.1+1.2*c.y,0.3+1.7*c.x*c.y,0.0);}\n";

typedef struct { uint8_t rgba[W * H * 4]; float depth[W * H]; } Frame;

static void render(const Case* c, GLuint p, Frame* f, int fullscreen_canned)
{
    glBindFramebuffer(GL_FRAMEBUFFER, fbo);
    glViewport(0, 0, W, H);
    glClearColor(0.1f, 0.2f, 0.3f, 0.4f);
    glClearDepth(1.0);
    glDepthMask(GL_TRUE);
    glEnable(GL_DEPTH_TEST);
    glDepthFunc(GL_ALWAYS);
    glDisable(GL_BLEND);
    glClear(GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT);
    set_uniforms(c, p);
    glBindVertexArray(vao);
    glDrawArrays(GL_TRIANGLE_STRIP, 0, 4);
    (void)fullscreen_canned;
    glReadPixels(0, 0, W, H, GL_RGBA, GL_UNSIGNED_BYTE, f->rgba);
    glReadPixels(0, 0, W, H, GL_DEPTH_COMPONENT, GL_FLOAT, f->depth);
}

/* max channel difference, and the count of depth samples apart */
static void compare(const Frame* a, const Frame* b, int* maxd, int* depth_bad, int* covered)
{
    int i, m = 0, db = 0, cov = 0;
    for (i = 0; i < W * H * 4; i++) {
        int d = abs((int)a->rgba[i] - (int)b->rgba[i]);
        if (d > m) m = d;
    }
    for (i = 0; i < W * H; i++) {
        if (fabsf(a->depth[i] - b->depth[i]) > 1e-6f) db++;
        if (a->rgba[i * 4] != 26 || a->rgba[i * 4 + 1] != 51 || a->rgba[i * 4 + 2] != 77) cov++;
    }
    *maxd = m;
    *depth_bad = db;
    *covered = cov;
}

/* ---- transform feedback of a vertex stage ---- */

static int tf_capture(GLuint p, int n_out, float* out)
{
    glUseProgram(p);
    glBindVertexArray(vao);
    glBindBuffer(GL_TRANSFORM_FEEDBACK_BUFFER, tfbuf);
    glBufferData(GL_TRANSFORM_FEEDBACK_BUFFER, 4 * n_out * 16, NULL, GL_STATIC_READ);
    glBindBufferBase(GL_TRANSFORM_FEEDBACK_BUFFER, 0, tfbuf);
    glEnable(GL_RASTERIZER_DISCARD);
    glBeginTransformFeedback(GL_POINTS);
    glDrawArrays(GL_POINTS, 0, 4);
    glEndTransformFeedback();
    glDisable(GL_RASTERIZER_DISCARD);
    glGetBufferSubData(GL_TRANSFORM_FEEDBACK_BUFFER, 0, 4 * n_out * 16, out);
    return glGetError() == GL_NO_ERROR ? 0 : -1;
}

static int fsame(float a, float b)
{
    if (a != a || b != b) return (a != a) == (b != b);
    if (isinf(a) || isinf(b)) return a == b;
    return fabsf(a - b) <= 1e-5f + 1e-5f * fmaxf(fabsf(a), fabsf(b));
}

/* ---- tallies ---- */

typedef struct {
    char group[48];
    int cases, up_ok, up_reject, reject_match, reject_exec, mine_reject_bad, mine_accept_bad;
    int compiled, compile_fail, up_compile_fail;
    int fs_exact, fs_le1, fs_bad, fs_empty;
    int full_exact, full_le1, full_bad;
    int tf_ok, tf_bad;
} Tally;

static Tally tallies[64];
static int n_tallies;

static Tally* tally_for(const char* tag)
{
    char g[48];
    int i;
    size_t k = strcspn(tag, ":");
    if (k >= sizeof g) k = sizeof g - 1;
    memcpy(g, tag, k);
    g[k] = 0;
    for (i = 0; i < n_tallies; i++) if (!strcmp(tallies[i].group, g)) return &tallies[i];
    if (n_tallies == 64) return &tallies[63];
    memset(&tallies[n_tallies], 0, sizeof(Tally));
    snprintf(tallies[n_tallies].group, sizeof tallies[0].group, "%s", g);
    return &tallies[n_tallies++];
}

static int cmp_str(const void* a, const void* b) { return strcmp(*(char* const*)a, *(char* const*)b); }

/* Fill a 96-byte RASTER and derive the variant through the public helpers. */
static void case_variant(const Case* c, GpsGlslVariant* v)
{
    uint8_t r[96];
    int i;
    memset(v, 0, sizeof *v);
    memset(r, 0, sizeof r);
    r[0] = (uint8_t)c->depth_mode;
    r[9] = (uint8_t)c->alpha_func;
    r[12] = (uint8_t)c->fog_mode;
    r[13] = (uint8_t)c->fog_flags;
    r[15] = (uint8_t)c->linear;
    r[59] = (uint8_t)c->logic_op;
    gps_glsl_variant_raster(v, r);
    v->count = (uint8_t)c->count;
    for (i = 0; i < c->n_slots; i++)
        gps_glsl_variant_slot(v, c->slots[i].n, c->slots[i].kind, c->slots[i].u, c->slots[i].v, c->slots[i].min, c->slots[i].mag,
                              c->slots[i].mip);
}

/* vs_color_mask: inputs whose LAYOUT element is D3DCOLOR. */
static uint16_t color_mask(const Case* c, const GpsIrInfo* vi)
{
    uint16_t m = 0;
    uint32_t n, i;
    int r;
    if (!c->layout || c->layout_n < 12) return 0;
    n = (uint32_t)c->layout[4] | (uint32_t)c->layout[5] << 8;
    for (r = 0; r < vi->n_inputs; r++)
        for (i = 0; i < n && 12 + i * 8 + 8 <= c->layout_n; i++) {
            const uint8_t* e = c->layout + 12 + i * 8;
            if (e[2] == vi->inputs[r].usage && e[3] == vi->inputs[r].usage_index && e[1] == 4) m |= (uint16_t)(1u << vi->inputs[r].reg);
        }
    return m;
}

static int layout_has(const Case* c, const GpsIrInfo* vi)
{
    uint32_t n, i;
    int r;
    if (!c->layout || c->layout_n < 12) return 0;
    n = (uint32_t)c->layout[4] | (uint32_t)c->layout[5] << 8;
    for (r = 0; r < vi->n_inputs; r++) {
        int found = 0;
        for (i = 0; i < n && 12 + i * 8 + 8 <= c->layout_n; i++) {
            const uint8_t* e = c->layout + 12 + i * 8;
            if (e[2] == vi->inputs[r].usage && e[3] == vi->inputs[r].usage_index) found = 1;
        }
        if (!found) return 0;
    }
    return 1;
}

int main(int argc, char** argv)
{
    const char* dir = NULL;
    const char* es_out = NULL;
    const char* dump = NULL;
    const char* only = NULL;
    CGLPixelFormatAttribute attrs[] = { kCGLPFAOpenGLProfile, (CGLPixelFormatAttribute)kCGLOGLPVersion_3_2_Core, kCGLPFAAccelerated,
                                        (CGLPixelFormatAttribute)0 };
    CGLPixelFormatObj pf;
    CGLContextObj ctx;
    GLint npf;
    DIR* d;
    struct dirent* de;
    char** ids = NULL;
    int n_ids = 0, cap = 0, i, failures = 0;
    static Frame fa, fb;

    for (i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "--es-out") && i + 1 < argc) es_out = argv[++i];
        else if (!strcmp(argv[i], "--dump") && i + 1 < argc) dump = argv[++i];
        else if (!strcmp(argv[i], "--only") && i + 1 < argc) only = argv[++i];
        else if (!strcmp(argv[i], "-v")) verbose = 1;
        else dir = argv[i];
    }
    if (!dir) { fprintf(stderr, "usage: gps-ir-test CASES_DIR [--es-out DIR] [--dump DIR] [--only ID] [-v]\n"); return 2; }
    if (CGLChoosePixelFormat(attrs, &pf, &npf) != kCGLNoError || !pf) {
        attrs[2] = (CGLPixelFormatAttribute)0;
        if (CGLChoosePixelFormat(attrs, &pf, &npf) != kCGLNoError || !pf) { fprintf(stderr, "no CGL pixel format\n"); return 2; }
    }
    if (CGLCreateContext(pf, NULL, &ctx) != kCGLNoError) { fprintf(stderr, "no CGL context\n"); return 2; }
    CGLSetCurrentContext(ctx);
    printf("GL %s | %s | GLSL %s\n", glGetString(GL_VERSION), glGetString(GL_RENDERER), glGetString(GL_SHADING_LANGUAGE_VERSION));

    glGenFramebuffers(1, &fbo);
    glBindFramebuffer(GL_FRAMEBUFFER, fbo);
    glGenRenderbuffers(1, &rb_color);
    glBindRenderbuffer(GL_RENDERBUFFER, rb_color);
    glRenderbufferStorage(GL_RENDERBUFFER, GL_RGBA8, W, H);
    glFramebufferRenderbuffer(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_RENDERBUFFER, rb_color);
    glGenRenderbuffers(1, &rb_depth);
    glBindRenderbuffer(GL_RENDERBUFFER, rb_depth);
    glRenderbufferStorage(GL_RENDERBUFFER, GL_DEPTH_COMPONENT32F, W, H);
    glFramebufferRenderbuffer(GL_FRAMEBUFFER, GL_DEPTH_ATTACHMENT, GL_RENDERBUFFER, rb_depth);
    if (glCheckFramebufferStatus(GL_FRAMEBUFFER) != GL_FRAMEBUFFER_COMPLETE) { fprintf(stderr, "fbo incomplete\n"); return 2; }
    glGenVertexArrays(1, &vao);
    glGenBuffers(1, &vbo);
    glGenBuffers(1, &tfbuf);
    make_textures();

    if (!(d = opendir(dir))) { perror(dir); return 2; }
    while ((de = readdir(d))) {
        size_t L = strlen(de->d_name);
        if (L > 5 && !strcmp(de->d_name + L - 5, ".case")) {
            if (n_ids == cap) { cap = cap ? cap * 2 : 256; ids = (char**)realloc(ids, sizeof(char*) * (size_t)cap); }
            ids[n_ids] = strdup(de->d_name);
            ids[n_ids][L - 5] = 0;
            n_ids++;
        }
    }
    closedir(d);
    qsort(ids, (size_t)n_ids, sizeof(char*), cmp_str);

    for (i = 0; i < n_ids; i++) {
        Case c;
        Tally* t;
        GpsGlslVariant var;
        GpsGlslOpts o = { 0 };
        GpsIrShader ps, vs;
        GpsIrInfo vi;
        const char* err = NULL;
        const char* serr = NULL;
        char* my_fs = NULL;
        char* my_vs = NULL;
        int programmed, mine_ok;
        if (only && strcmp(only, ids[i])) continue;
        if (load_case(dir, ids[i], &c)) { fprintf(stderr, "%s: unreadable case\n", ids[i]); failures++; continue; }
        t = tally_for(c.tag);
        t->cases++;
        if (c.expect_ok) t->up_ok++; else t->up_reject++;
        case_variant(&c, &var);
        programmed = c.vs_n > 0;
        memset(&vi, 0, sizeof vi);
        ps.stage = 1; ps.ir = c.ps; ps.ir_bytes = c.ps_n;
        vs.stage = 0; vs.ir = c.vs; vs.ir_bytes = c.vs_n;
        if (programmed) {
            const char* ierr = NULL;
            if (gps_ir_info(&vs, &vi, &ierr) == 0) var.vs_color_mask = color_mask(&c, &vi);
        }
        o.profile = 1;
        o.variant = &var;
        my_fs = gps_ir_to_glsl(&ps, &o, &err);
        if (my_fs) my_vs = programmed ? gps_ir_to_glsl(&vs, &o, &err) : gps_ir_default_vs(c.layout, c.layout_n, &o, &err);
        mine_ok = my_fs && my_vs;
        /* the executor binds programmed inputs to LAYOUT elements by DCL
         * semantic: a missing one fails the draw before any GLSL */
        if (mine_ok && programmed && !layout_has(&c, &vi)) { mine_ok = 0; err = "layout lacks a DCL'd input (executor binding)"; }
        if (!c.expect_ok) {
            if (!mine_ok) t->reject_match++;
            else if (strstr(c.why, "layout has no usage")) t->reject_exec++;
            else {
                t->mine_accept_bad++;
                failures++;
                printf("%s %s: upstream rejects (%s), ours accepts\n", c.id, c.tag, c.why);
            }
            goto next;
        }
        if (!mine_ok) {
            t->mine_reject_bad++;
            failures++;
            printf("%s %s: upstream accepts, ours rejects: %s\n", c.id, c.tag, err ? err : "?");
            goto next;
        }
        if (es_out) {
            /* the device profile, for the WebGL2 (GLSL ES 3.00) compile check */
            GpsGlslOpts oe = o;
            char path[1024];
            char *efs, *evs;
            oe.profile = 0;
            efs = gps_ir_to_glsl(&ps, &oe, &err);
            evs = programmed ? gps_ir_to_glsl(&vs, &oe, &err) : gps_ir_default_vs(c.layout, c.layout_n, &oe, &err);
            snprintf(path, sizeof path, "%s/%s.fs", es_out, c.id);
            if (efs) spit(path, efs);
            snprintf(path, sizeof path, "%s/%s.vs", es_out, c.id);
            if (evs) spit(path, evs);
            free(efs);
            free(evs);
        }
        if (dump) {
            char path[1024];
            snprintf(path, sizeof path, "%s/%s.mine.fs", dump, c.id); spit(path, my_fs);
            snprintf(path, sizeof path, "%s/%s.mine.vs", dump, c.id); spit(path, my_vs);
        }
        {
            GLuint mine_iso, up_iso, mine_full, up_full;
            int md, db, cov;
            mine_iso = link2(CANNED_VS, my_fs, NULL, 0, &serr);
            if (!mine_iso) {
                t->compile_fail++;
                failures++;
                printf("%s %s: ours fails %s:\n%s\n", c.id, c.tag, serr, gl_log);
                if (verbose) printf("%s\n", my_fs);
                goto next;
            }
            mine_full = link2(my_vs, my_fs, NULL, 0, &serr);
            if (!mine_full) {
                t->compile_fail++;
                failures++;
                printf("%s %s: ours (full) fails %s:\n%s\n", c.id, c.tag, serr, gl_log);
                if (verbose) printf("%s\n", my_vs);
                glDeleteProgram(mine_iso);
                goto next;
            }
            t->compiled++;
            up_iso = link2(CANNED_VS, c.up_fs, NULL, 0, &serr);
            up_full = link2(c.up_vs, c.up_fs, NULL, 0, &serr);
            if (!up_iso || !up_full) {
                t->up_compile_fail++;
                printf("%s %s: upstream fails to compile on this GL (%s): %.300s\n", c.id, c.tag, serr, gl_log);
                if (up_iso) glDeleteProgram(up_iso);
                if (up_full) glDeleteProgram(up_full);
                glDeleteProgram(mine_iso);
                glDeleteProgram(mine_full);
                goto next;
            }
            set_samplers(&c);
            /* vertex constants: identity-ish matrix rows, the rest hashed, DEFs on top */
            {
                int k;
                vs_consts_n = 256;
                for (k = 0; k < 256 * 4; k++) vs_consts[k] = (k / 4 < 4) ? ((k % 4) == (k / 4) ? 1.0f : 0.0f)
                                                                         : hashf(77u + (uint32_t)(k / 4), (uint32_t)(k % 4), -1.0f, 1.0f);
                if (programmed) gps_ir_vs_apply_defs(&vs, vs_consts, 256);
            }
            build_vertices(&c, programmed, &vi);
            upload_vertices();
            /* three constant sets: a random one, then two in [-0.25, 1]
             * (alpha-tested and texkill'd shaders cover more of the target) */
            {
                int seed, mdx = 0, dbx = 0, covx = 0;
                for (seed = 0; seed < 3; seed++) {
                    ps_seed = seed;
                    render(&c, up_iso, &fa, 1);
                    render(&c, mine_iso, &fb, 1);
                    compare(&fa, &fb, &md, &db, &cov);
                    if (md > mdx) mdx = md;
                    dbx += db;
                    covx += cov;
                    if (verbose) {
                        const uint8_t* q = fa.rgba + (H / 2 * W + W / 2) * 4;
                        printf("%s iso seed %d: covered %d, centre %d %d %d %d, depth %g\n", c.id, seed, cov, q[0], q[1], q[2], q[3],
                               (double)fa.depth[H / 2 * W + W / 2]);
                    }
                }
                ps_seed = 0;
                md = mdx;
                db = dbx;
                cov = covx;
            }
            if (cov == 0) t->fs_empty++;
            if (md == 0 && db == 0) t->fs_exact++;
            else if (md <= 1 && db == 0) t->fs_le1++;
            else {
                t->fs_bad++;
                failures++;
                printf("%s %s: fragment differs (max %d, depth %d px)\n", c.id, c.tag, md, db);
            }
            render(&c, up_full, &fa, 0);
            render(&c, mine_full, &fb, 0);
            compare(&fa, &fb, &md, &db, &cov);
            if (md == 0 && db == 0) t->full_exact++;
            else if (md <= 1 && db == 0) t->full_le1++;
            else {
                t->full_bad++;
                failures++;
                printf("%s %s: full program differs (max %d, depth %d px)\n", c.id, c.tag, md, db);
            }
            if (programmed) {
                /* outputs both vertex stages have: position, gps_aux, and
                 * the varyings upstream declares (the ones its PS reads) */
                const char* names[12];
                int n = 0, k, bad = 0;
                static float oa[4 * 12 * 4], ob[4 * 12 * 4];
                static const char* const VAR[] = { "d3d_color0", "d3d_color1", "d3d_tex0", "d3d_tex1", "d3d_tex2",
                                                   "d3d_tex3", "d3d_tex4", "d3d_tex5", "d3d_tex6", "d3d_tex7" };
                GLuint pa, pb;
                names[n++] = "gl_Position";
                names[n++] = "gps_aux";
                for (k = 0; k < 10; k++) {
                    char decl[64];
                    snprintf(decl, sizeof decl, "out vec4 %s;", VAR[k]);
                    if (strstr(c.up_vs, decl)) names[n++] = VAR[k];
                }
                pa = link2(c.up_vs, NULL, names, n, &serr);
                pb = link2(my_vs, NULL, names, n, &serr);
                if (pa && pb) {
                    set_uniforms(&c, pa);
                    tf_capture(pa, n, oa);
                    set_uniforms(&c, pb);
                    tf_capture(pb, n, ob);
                    for (k = 0; k < 4 * n * 4; k++) if (!fsame(oa[k], ob[k])) bad++;
                    if (bad) {
                        t->tf_bad++;
                        failures++;
                        printf("%s %s: vertex outputs differ in %d floats\n", c.id, c.tag, bad);
                    } else {
                        t->tf_ok++;
                    }
                } else {
                    t->tf_bad++;
                    failures++;
                    printf("%s %s: transform feedback link failed: %.300s\n", c.id, c.tag, gl_log);
                }
                if (pa) glDeleteProgram(pa);
                if (pb) glDeleteProgram(pb);
            }
            glDeleteProgram(mine_iso);
            glDeleteProgram(mine_full);
            glDeleteProgram(up_iso);
            glDeleteProgram(up_full);
        }
    next:
        free(my_fs);
        free(my_vs);
        free_case(&c);
    }

    printf("\n%-34s %5s %5s %5s | %5s %5s %4s %4s | %5s %4s %4s | %5s %4s %4s %4s | %5s %4s %4s | %4s %4s\n", "group", "cases", "upOK", "upRej",
           "rejOK", "exec", "badA", "badR", "built", "cmpF", "upCF", "fs=", "fs<=1", "fsX", "empty", "full=", "<=1", "fulX", "tfOK", "tfX");
    {
        Tally sum;
        memset(&sum, 0, sizeof sum);
        snprintf(sum.group, sizeof sum.group, "TOTAL");
        for (i = 0; i <= n_tallies; i++) {
            Tally* t = i < n_tallies ? &tallies[i] : &sum;
            if (i < n_tallies) {
                int* a = &sum.cases;
                int* b = &t->cases;
                int k;
                for (k = 0; k < (int)((sizeof(Tally) - offsetof(Tally, cases)) / sizeof(int)); k++) a[k] += b[k];
            }
            printf("%-34s %5d %5d %5d | %5d %5d %4d %4d | %5d %4d %4d | %5d %4d %4d %4d | %5d %4d %4d | %4d %4d\n", t->group, t->cases, t->up_ok,
                   t->up_reject, t->reject_match, t->reject_exec, t->mine_accept_bad, t->mine_reject_bad, t->compiled, t->compile_fail,
                   t->up_compile_fail, t->fs_exact, t->fs_le1, t->fs_bad, t->fs_empty, t->full_exact, t->full_le1, t->full_bad,
                   t->tf_ok, t->tf_bad);
        }
    }
    printf("\nfailures %d\n", failures);
    CGLSetCurrentContext(NULL);
    CGLDestroyContext(ctx);
    return failures ? 1 : 0;
}
