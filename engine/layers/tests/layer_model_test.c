/* Host harness for the layer engine's portable half: layer_model.c +
 * layer_cpu.c + layer_gpu_none.c, with no Android, EGL or GLES. It checks the
 * behaviour the software compositor shares with the GPU path -- declare,
 * animate at the engine's clock, hit-test, liveness, page swipe -- so a change
 * to the model can be checked on a Mac before it goes near a phone. Not part
 * of the app build; run scripts/test-layer-model.sh. */
#include "../layer_engine.h"
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define W 100
#define H 100
#define WHITE 0xffffffffu
#define RED   0xff0000ffu   /* ABGR */

/* renderer.c and font.c are Android-bound; a card texture only needs a rect
 * fill here, and no test card carries a label. */
void fb_fill_round_rect(FrameBuffer* fb, int x, int y, int w, int h, int r, uint32_t c) {
    (void)r;
    for (int j = y; j < y + h; j++)
        for (int i = x; i < x + w; i++)
            if (i >= 0 && j >= 0 && i < fb->w && j < fb->h) fb->pixels[j * fb->w + i] = c;
}
void fb_fill_polygon(FrameBuffer* fb, const int* p, int n, uint32_t c) { (void)fb; (void)p; (void)n; (void)c; }
void fb_fill_circle(FrameBuffer* fb, int x, int y, int r, uint32_t c) { (void)fb; (void)x; (void)y; (void)r; (void)c; }
void font_set_size(FontRenderer* f, float s) { (void)f; (void)s; }
float font_get_size(FontRenderer* f) { (void)f; return 0.0f; }
TextMetrics font_measure_text(FontRenderer* f, const char* t) {
    (void)f; (void)t;
    TextMetrics m;
    memset(&m, 0, sizeof(m));
    return m;
}
void font_render_text(FontRenderer* f, FrameBuffer* fb, const char* t, int x, int y,
                      uint32_t c, float a) {
    (void)f; (void)fb; (void)t; (void)x; (void)y; (void)c; (void)a;
}

static int failures = 0;
static void check(const char* name, int ok) {
    printf("%s: %s\n", ok ? "PASS" : "FAIL", name);
    if (!ok) failures++;
}

static uint32_t px(FrameBuffer* fb, int x, int y) { return fb->pixels[y * fb->w + x]; }

static void base(FrameBuffer* fb) {
    for (int i = 0; i < W * H; i++) fb->pixels[i] = WHITE;
}

static void declare(LayerEngine* e, float cx, float cy) {
    LayerCardSpec spec;
    memset(&spec, 0, sizeof(spec));
    spec.w = 10; spec.h = 10; spec.fill = spec.border = RED;
    spec.label = ""; spec.hit = "tile"; spec.route_owner = "t";
    LayerTarget init;
    memset(&init, 0, sizeof(init));
    init.cx = cx; init.cy = cy; init.scale = 1; init.opacity = 1;
    init.mask = init.seed_mask = LAYER_CX | LAYER_CY;
    layer_engine_card(e, "t", "a", &spec, &init);
}

/* ---- damage-limited vs full composite ---- */

static uint32_t rng = 12345;
static int rnd(int n) { rng = rng * 1103515245u + 12345u; return (int)((rng >> 16) % (uint32_t)n); }

typedef struct { FrameBuffer fb; LayerEngine* e; } Rig;

static void rig_init(Rig* r, int tracking, int cadence) {
    memset(r, 0, sizeof(*r));
    r->fb.w = W; r->fb.h = H;
    r->fb.pixels = (uint32_t*)calloc(W * H, sizeof(uint32_t));
    r->e = layer_engine_create(&r->fb, NULL);
    layer_engine_set_cadence(r->e, cadence);
    layer_engine_set_damage_tracking(r->e, tracking);
}

static void rig_base(Rig* r, uint32_t seed) {
    for (int i = 0; i < W * H; i++) r->fb.pixels[i] = 0xff000000u | (seed * 2654435761u + (uint32_t)i * 40503u);
}

static const char* KEYS[] = { "k0", "k1", "k2", "k3", "k4", "k5" };
static const uint32_t FILLS[] = { 0xff0000ffu, 0x8000ff00u, 0xffff0000u, 0x40ffffffu };

static void rig_declare(Rig* r, int k, int size, int fill, int z, float cx, float cy) {
    LayerCardSpec spec;
    memset(&spec, 0, sizeof(spec));
    spec.w = size; spec.h = size + 3; spec.z = z;
    spec.fill = spec.border = FILLS[fill];
    spec.label = ""; spec.hit = ""; spec.route_owner = "r";
    LayerTarget init;
    memset(&init, 0, sizeof(init));
    init.cx = cx; init.cy = cy; init.scale = 1; init.opacity = 1;
    init.mask = init.seed_mask = LAYER_CX | LAYER_CY | LAYER_SCALE | LAYER_OPACITY;
    layer_engine_card(r->e, "r", KEYS[k], &spec, &init);
}

static int fb_equal(const Rig* a, const Rig* b) {
    return !memcmp(a->fb.pixels, b->fb.pixels, W * H * sizeof(uint32_t));
}

static void damage_equivalence(int cadence, uint32_t seed0) {
    Rig a, b;
    rng = seed0;
    rig_init(&a, 1, cadence);   /* damage-limited */
    rig_init(&b, 0, cadence);   /* every frame full */
    int dragging = 0;
    int64_t t = 5000;
    int mismatches = 0, limited = 0, idle = 0;
    int live[6] = {0};
    for (int step = 0; step < 600; step++) {
        int op = rnd(10);
        if (op == 0 || step == 0) {
            /* A JS render: new base, a random subset of cards declared. */
            uint32_t seed = (uint32_t)rnd(1000);
            int clip = rnd(2);
            int decl[6], size[6], fill[6], z[6], cx[6], cy[6];
            for (int k = 0; k < 6; k++) {
                decl[k] = rnd(3) != 0; size[k] = 4 + rnd(20); fill[k] = rnd(4);
                z[k] = rnd(3); cx[k] = rnd(W + 20) - 10; cy[k] = rnd(H + 20) - 10;
            }
            Rig* rigs[2] = { &a, &b };
            for (int i = 0; i < 2; i++) {
                rig_base(rigs[i], seed);
                layer_engine_begin_render(rigs[i]->e);
                for (int k = 0; k < 6; k++)
                    if (decl[k]) rig_declare(rigs[i], k, size[k], fill[k], z[k], (float)cx[k], (float)cy[k]);
                if (decl[1] && decl[2]) {
                    LayerNodeConfig nc;
                    memset(&nc, 0, sizeof(nc));
                    nc.parent_key = "k1";
                    nc.clip_enabled = clip;
                    nc.clip_x = 2; nc.clip_y = 1; nc.clip_w = 6; nc.clip_h = 5;
                    layer_engine_configure_node(rigs[i]->e, "r", "k2", &nc);
                }
                layer_engine_end_render(rigs[i]->e);
                layer_engine_capture_and_composite(rigs[i]->e, t);
            }
            for (int k = 0; k < 6; k++) live[k] = decl[k];
        } else if (op == 7 || op == 8) {
            /* Page swipe: drag, and sometimes release with or without a commit. */
            float dx = (float)(rnd(2 * W) - W);
            int dir = rnd(3) - 1;
            int end = dragging && op == 8;
            if (end) {
                layer_engine_swipe_end(a.e, dir, t);
                layer_engine_swipe_end(b.e, dir, t);
                dragging = 0;
            } else {
                /* A pager's viewport is fixed; the engine does not support it
                 * changing size mid-transition. */
                int y = 20, h = 70;
                layer_engine_swipe(a.e, dx, y, h, t, dx + 5, t - 10);
                layer_engine_swipe(b.e, dx, y, h, t, dx + 5, t - 10);
                dragging = 1;
            }
        } else if (op <= 6) {
            int k = rnd(6);
            if (!live[k]) continue;
            LayerTarget to;
            memset(&to, 0, sizeof(to));
            to.cx = (float)(rnd(W + 40) - 20); to.cy = (float)(rnd(H + 40) - 20);
            to.scale = 0.5f + rnd(20) / 10.0f; to.rotation = (float)rnd(90);
            to.opacity = rnd(4) / 3.0f;
            to.mask = 1u << rnd(5) | 1u << rnd(5);
            to.duration_ms = rnd(3) ? rnd(200) : 0;
            to.ease = rnd(3);
            layer_engine_to(a.e, "r", KEYS[k], &to, t);
            layer_engine_to(b.e, "r", KEYS[k], &to, t);
        }
        t += 16 + rnd(20);
        int da = layer_engine_animate_and_composite(a.e, t);
        layer_engine_animate_and_composite(b.e, t);
        int rect[4];
        if (da && layer_engine_damage(a.e, rect) && rect[2] * rect[3] < W * H) limited++;
        if (!da) idle++;
        if (!fb_equal(&a, &b)) mismatches++;
    }
    printf("  %s seed %u: %d partial, %d idle, %d mismatched frames\n",
           cadence == LAYER_CADENCE_INK ? "ink" : "vsync", seed0, limited, idle, mismatches);
    check("damage-limited composite matches full composite", mismatches == 0);
    check("damage actually limited some frames", limited > 20);
    check("unchanged frames are skipped", idle > 20);
    layer_engine_destroy(a.e); layer_engine_destroy(b.e);
    free(a.fb.pixels); free(b.fb.pixels);
}

static void ink_cadence(void) {
    FrameBuffer fb;
    memset(&fb, 0, sizeof(fb));
    fb.w = W; fb.h = H;
    fb.pixels = (uint32_t*)calloc(W * H, sizeof(uint32_t));
    LayerEngine* e = layer_engine_create(&fb, NULL);
    check("AUTO resolves to VSYNC off a 600x800 panel", layer_engine_cadence(e) == LAYER_CADENCE_VSYNC);
    layer_engine_set_cadence(e, LAYER_CADENCE_INK);
    check("INK set", layer_engine_cadence(e) == LAYER_CADENCE_INK);

    base(&fb);
    layer_engine_begin_render(e);
    declare(e, 20, 20);
    layer_engine_end_render(e);
    layer_engine_capture_and_composite(e, 1000);
    int d[4];
    check("JS render damages the whole screen",
          layer_engine_damage(e, d) && d[0] == 0 && d[1] == 0 && d[2] == W && d[3] == H);

    LayerTarget to;
    memset(&to, 0, sizeof(to));
    to.cx = 60; to.mask = LAYER_CX; to.duration_ms = 300; to.ease = LAYER_EASE_IN_OUT;
    layer_engine_to(e, "t", "a", &to, 1000);
    layer_engine_animate_and_composite(e, 1016);
    LayerTarget now;
    layer_engine_present(e, "t", "a", &now);
    check("INK: to() lands in one frame", fabsf(now.cx - 60) < 0.01f && px(&fb, 60, 20) == RED
          && px(&fb, 20, 20) == WHITE);
    check("INK: nothing left animating", !layer_engine_needs_frame(e));
    check("damage covers the old and new box only",
          layer_engine_damage(e, d) && d[0] == 15 && d[1] == 15 && d[0] + d[2] == 65 && d[3] == 10);
    check("an unchanged frame composes nothing", !layer_engine_animate_and_composite(e, 1032));

    /* Drag: the page stays put, then snaps on release. */
    layer_engine_swipe(e, -30, 0, H, 1040, -20, 1030);
    layer_engine_animate_and_composite(e, 1050);
    check("INK: dragging leaves the page in place", px(&fb, 60, 20) == RED);
    layer_engine_swipe_reveal(e, 1);
    base(&fb);
    layer_engine_begin_render(e);
    declare(e, 30, 30);   /* to() owns cx now, so this page moves it to (60,30) */
    layer_engine_end_render(e);
    layer_engine_capture_and_composite(e, 1060);
    layer_engine_animate_and_composite(e, 1070);
    check("INK: incoming page stays hidden until release", px(&fb, 60, 18) == RED && px(&fb, 60, 32) == WHITE);
    layer_engine_swipe_end(e, 1, 1080);
    layer_engine_render_when_idle(e);
    layer_engine_animate_and_composite(e, 1096);
    check("INK: release snaps to the new page in one frame",
          !layer_engine_settling(e) && px(&fb, 60, 32) == RED && px(&fb, 60, 18) == WHITE);
    check("INK: idle render requested", layer_engine_take_repaint(e));
    layer_engine_destroy(e);
    free(fb.pixels);
}

int main(void) {
    FrameBuffer fb;
    memset(&fb, 0, sizeof(fb));
    fb.w = W; fb.h = H;
    fb.pixels = (uint32_t*)calloc(W * H, sizeof(uint32_t));
    LayerEngine* e = layer_engine_create(&fb, NULL);
    check("engine created without a GPU", e && !layer_engine_gpu_ready(e));

    /* A JS render: immediate base first, then the layer declaration. */
    base(&fb);
    layer_engine_begin_render(e);
    declare(e, 20, 20);
    layer_engine_end_render(e);
    layer_engine_capture_and_composite(e, 1000);
    check("declared card composites at its position", px(&fb, 20, 20) == RED);
    check("base shows everywhere else", px(&fb, 50, 50) == WHITE);

    /* to() sets a target; C interpolates it with no further declaration. */
    LayerTarget to;
    memset(&to, 0, sizeof(to));
    to.cx = 60; to.mask = LAYER_CX; to.duration_ms = 100; to.ease = LAYER_EASE_LINEAR;
    layer_engine_to(e, "t", "a", &to, 1000);
    check("animation needs frames", layer_engine_needs_frame(e));
    layer_engine_animate_and_composite(e, 1050);
    LayerTarget now;
    layer_engine_present(e, "t", "a", &now);
    check("halfway at t=50ms (present cx ~40)", fabsf(now.cx - 40) < 0.5f);
    check("card drawn at the interpolated x", px(&fb, 40, 20) == RED);
    check("old position restored from the base", px(&fb, 20, 20) == WHITE);
    layer_engine_animate_and_composite(e, 1100);
    layer_engine_present(e, "t", "a", &now);
    check("settled on target at t=100ms", fabsf(now.cx - 60) < 0.01f);
    check("card drawn at the target", px(&fb, 60, 20) == RED);

    /* A layer's hit moves with the layer. */
    char hit[64] = "", owner[64] = "";
    check("hit at the moved layer", layer_engine_hit_test(e, 60, 20, hit, sizeof hit, owner, sizeof owner)
          && !strcmp(hit, "tile") && !strcmp(owner, "t"));
    check("no hit where it used to be", !layer_engine_hit_test(e, 20, 20, hit, sizeof hit, owner, sizeof owner));

    /* Liveness: a render that neither declares nor keeps a layer frees it. */
    layer_engine_begin_render(e);
    layer_engine_keep_prefix(e, "t", "a");
    layer_engine_end_render(e);
    check("keep() retains an undeclared layer", layer_engine_count(e) == 1);
    layer_engine_begin_render(e);
    layer_engine_end_render(e);
    check("an undeclared layer is freed", layer_engine_count(e) == 0);

    /* Page swipe on the software path: drag, reveal, commit, settle. */
    base(&fb);
    layer_engine_begin_render(e);
    declare(e, 50, 50);
    layer_engine_end_render(e);
    layer_engine_capture_and_composite(e, 2000);
    layer_engine_swipe(e, -30, 0, H, 2000, -20, 1990);
    check("dragging counts as settling", layer_engine_settling(e));
    check("reveal snapshots the outgoing page", layer_engine_swipe_reveal(e, 1));
    /* The widget renders the incoming page; that render starts the transition. */
    base(&fb);
    layer_engine_begin_render(e);
    declare(e, 50, 50);
    layer_engine_end_render(e);
    layer_engine_capture_and_composite(e, 2005);
    layer_engine_swipe_end(e, 1, 2010);
    check("commit settles over time", layer_engine_settling(e));
    layer_engine_render_when_idle(e);
    for (int64_t t = 2026; t <= 2400; t += 16) layer_engine_animate_and_composite(e, t);
    check("settle finishes", !layer_engine_settling(e));
    check("idle render requested when the settle ends", layer_engine_take_repaint(e));

    layer_engine_destroy(e);
    free(fb.pixels);

    ink_cadence();
    for (uint32_t seed = 1; seed <= 4; seed++) {
        damage_equivalence(LAYER_CADENCE_VSYNC, seed * 7919u);
        damage_equivalence(LAYER_CADENCE_INK, seed * 104729u);
    }
    printf("%s (%d failure%s)\n", failures ? "FAILED" : "OK", failures, failures == 1 ? "" : "s");
    return failures ? 1 : 0;
}
