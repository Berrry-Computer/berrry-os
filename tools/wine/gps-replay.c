/* tools/wine/gps-replay.c -- replay upstream GPU stream v2 dumps
 * (wine-assembly test/run.js --gpu-stream-dump=FILE, 'GPSD' v1) through the
 * C executor (engine/wine/gps/gps_exec.c), and print the stats in
 * lib/gpu-stream.js NullExecutor.stats() form so tools/wine/test-gps.sh can
 * compare them with `node tools/gpu-stream.js stats FILE --json`.
 *
 *   gps-replay [--gl | --soft] [--png-dir DIR] FILE...
 *
 * --gl replays on the GLES executor (gps_gles.c) in an offscreen context the
 * host provides (gl_worker_cgl.c on the Mac) and, with --png-dir, writes the
 * last PRESENT as DIR/<base>.png (every one with --png-all, <base>-<n>.png).
 * --soft replays on the software executor (gps_soft.c; builds with
 * GPS_REPLAY_SOFT or GPS_REPLAY_GL), same pictures, plus its skip counts.
 * Without either the null executor runs. */
#include "gps_exec.h"
#include "gps_layout.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#if defined(GPS_REPLAY_GL) || defined(GPS_REPLAY_SOFT)
#define GPS_REPLAY_SHOTS 1
#include "gps_soft.h"
#define STB_IMAGE_WRITE_IMPLEMENTATION
#include "../../hosts/android/jni/stb_image_write.h"
#endif
#ifdef GPS_REPLAY_GL
#include "gps_gles.h"
int gps_replay_gl_context(void); /* gl_worker_cgl.c: make a context current here */
#endif
#ifdef GPS_REPLAY_SHOTS

typedef struct {
    const char* dir;
    char base[256];
    int all, n, last_w, last_h, rb_x, rb_y;
    uint8_t* last;
} Shots;

static void on_present(void* user, const GpsPresentInfo* p, const uint8_t* rgba) {
    Shots* s = (Shots*)user;
    s->n++;
    if (!s->dir) return;
    size_t bytes = (size_t)p->w * p->h * 4;
    if (s->all) {
        char path[1024];
        snprintf(path, sizeof path, "%s/%s-%04d.png", s->dir, s->base, s->n);
        stbi_write_png(path, p->w, p->h, 4, rgba, p->w * 4);
        return;
    }
    uint8_t* q = (uint8_t*)realloc(s->last, bytes);
    if (!q) return;
    memcpy(q, rgba, bytes);
    s->last = q;
    s->last_w = p->w;
    s->last_h = p->h;
}

/* The last READBACK as a picture: a D3DIM/DirectDraw program (flip3dtl) has
 * no PRESENT, its frames come back through Lock. */
static void on_record(void* user, const GpsRec* r) {
    Shots* s = (Shots*)user;
    if (r->op != GPS_OP_READBACK || !s->dir || r->nrefs < 1) return;
    int w = (int)gps_rd32(r->p, GPS_O_READBACK_W), h = (int)gps_rd32(r->p, GPS_O_READBACK_H);
    uint32_t pitch = gps_rd32(r->p, GPS_O_READBACK_PITCH);
    if (w <= 0 || h <= 0 || (uint64_t)pitch * (h - 1) + (uint64_t)w * 4 > r->refs[0].len) return;
    uint8_t* q = (uint8_t*)realloc(s->last, (size_t)w * h * 4);
    if (!q) return;
    for (int y = 0; y < h; y++) memcpy(q + (size_t)y * w * 4, r->refs[0].ptr + (size_t)y * pitch, (size_t)w * 4);
    for (size_t i = 0; i < (size_t)w * h; i++) q[i * 4 + 3] = 255;
    s->last = q;
    s->last_w = w;
    s->last_h = h;
    s->rb_x = (int)gps_rd32(r->p, GPS_O_READBACK_X);
    s->rb_y = (int)gps_rd32(r->p, GPS_O_READBACK_Y);
}
#endif

static uint8_t* slurp(const char* path, size_t* len) {
    FILE* f = fopen(path, "rb");
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    long n = ftell(f);
    fseek(f, 0, SEEK_SET);
    uint8_t* b = (uint8_t*)malloc(n > 0 ? (size_t)n : 1);
    if (b && fread(b, 1, (size_t)n, f) != (size_t)n) { free(b); b = NULL; }
    fclose(f);
    *len = (size_t)n;
    return b;
}

int main(int argc, char** argv) {
    int gl = 0, soft = 0, rc = 0, png_all = 0;
    const char* png_dir = NULL;
    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "--gl")) { gl = 1; continue; }
        if (!strcmp(argv[i], "--soft")) { soft = 1; continue; }
        if (!strcmp(argv[i], "--png-all")) { png_all = 1; continue; }
        if (!strcmp(argv[i], "--png-dir") && i + 1 < argc) { png_dir = argv[++i]; continue; }
        size_t len;
        uint8_t* b = slurp(argv[i], &len);
        if (!b) { fprintf(stderr, "%s: cannot read\n", argv[i]); rc = 1; continue; }
        GpsExec* x = NULL;
#ifdef GPS_REPLAY_SHOTS
        Shots shots;
        memset(&shots, 0, sizeof shots);
        {
            shots.dir = png_dir;
            shots.all = png_all;
            const char* b0 = strrchr(argv[i], '/');
            snprintf(shots.base, sizeof shots.base, "%s", b0 ? b0 + 1 : argv[i]);
            char* dot = strrchr(shots.base, '.');
            if (dot) *dot = 0;
        }
        GpsSoft* sw = NULL;
        if (soft) {
            sw = gps_soft_new(on_present, &shots);
            x = gps_exec_new(&gps_soft_ops, sw);
            gps_exec_on_record(x, on_record, &shots);
        }
#else
        if (soft) { fprintf(stderr, "built without the software executor\n"); return 2; }
#endif
#ifdef GPS_REPLAY_GL
        if (gl) {
            if (!gps_replay_gl_context()) { fprintf(stderr, "no GL context\n"); return 2; }
            GpsGles* g = gps_gles_new();
            if (!g) { fprintf(stderr, "gps_gles_new failed\n"); return 2; }
            fprintf(stderr, "renderer: %s\n", gps_gles_renderer(g));
            gps_gles_on_present(g, on_present, &shots);
            x = gps_exec_new(&gps_gles_ops, g);
            gps_exec_on_record(x, on_record, &shots);
        }
#else
        if (gl) { fprintf(stderr, "built without GL\n"); return 2; }
#endif
#ifndef GPS_REPLAY_SHOTS
        (void)png_dir; (void)png_all;
#endif
        if (!x) x = gps_exec_new(NULL, NULL);
        int n = gps_exec_replay(x, b, len);
        const GpsStats* s = gps_exec_stats(x);
        printf("{\"file\":\"%s\",\"ok\":%s,", argv[i], n >= 0 ? "true" : "false");
        if (n < 0) printf("\"error\":\"%s\",", gps_exec_error(x));
        printf("\"counts\":{");
        int first = 1;
        for (int op = 1; op < GPS_OP_COUNT; op++) {
            if (!s->counts[op]) continue;
            printf("%s\"%s\":%u", first ? "" : ",", gps_op_name(op), s->counts[op]);
            first = 0;
        }
        printf("},\"records\":%u,\"bytes\":%llu,\"hash\":\"%08x\",\"presents\":%u,\"draws\":%u,\"vertices\":%u}\n",
               s->records, (unsigned long long)s->bytes, s->hash, s->presents, s->draws, s->vertices);
        if (n < 0) rc = 1;
#ifdef GPS_REPLAY_SHOTS
        if (sw) {
            char info[160];
            uint32_t sk = 0;
            gps_soft_status(sw, &sk, info, sizeof info);
            fprintf(stderr, "soft: skipped %u (%s)\n", sk, info);
        }
        if (shots.last && shots.dir) {
            char path[1024];
            snprintf(path, sizeof path, "%s/%s.png", shots.dir, shots.base);
            stbi_write_png(path, shots.last_w, shots.last_h, 4, shots.last, shots.last_w * 4);
            fprintf(stderr, "wrote %s (%dx%d at %d,%d, %d presents)\n", path, shots.last_w, shots.last_h, shots.rb_x, shots.rb_y, shots.n);
            free(shots.last);
        }
#endif
        gps_exec_free(x);
        free(b);
    }
    return rc;
}
