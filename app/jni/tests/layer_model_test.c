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
    printf("%s (%d failure%s)\n", failures ? "FAILED" : "OK", failures, failures == 1 ? "" : "s");
    return failures ? 1 : 0;
}
