/* Host harness for the layer engine's portable half: layer_model.c +
 * layer_cpu.c + layer_gpu_none.c + layer_scene.c, with no Android, EGL or GLES. It checks the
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

/* The real surface (engine/layers_env.c over raster.c) is not linked here; a card texture only needs a rect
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
    rig_init(&a, 1, cadence);   /* damage-limited, separable fast path */
    rig_init(&b, 0, cadence);   /* every frame full, per-pixel path */
    layer_engine_set_cpu_fast_path(b.e, 0);
    int dragging = 0;
    int64_t t = 5000;
    int mismatches = 0, limited = 0, idle = 0;
    int live[6] = {0};
    for (int step = 0; step < 600; step++) {
        int op = rnd(10);
        if (op == 0 || step == 0) {
            /* A JS render: new base, a random subset of cards declared. */
            uint32_t seed = (uint32_t)rnd(1000);
            /* Most renders repaint the same base, or change it in one rect:
             * the incremental capture must match a full one. */
            int base_kind = step == 0 ? 0 : rnd(3);
            int bx = rnd(W), by = rnd(H), bw = 1 + rnd(30), bh = 1 + rnd(30);
            int clip = rnd(2);
            int decl[6], size[6], fill[6], z[6], cx[6], cy[6];
            for (int k = 0; k < 6; k++) {
                decl[k] = rnd(3) != 0; size[k] = 4 + rnd(20); fill[k] = rnd(4);
                z[k] = rnd(3); cx[k] = rnd(W + 20) - 10; cy[k] = rnd(H + 20) - 10;
            }
            Rig* rigs[2] = { &a, &b };
            for (int i = 0; i < 2; i++) {
                if (base_kind == 0) {
                    rig_base(rigs[i], seed);
                } else {
                    layer_engine_restore_base(rigs[i]->e);
                    if (base_kind == 2)
                        for (int y = by; y < by + bh && y < H; y++)
                            for (int x = bx; x < bx + bw && x < W; x++)
                                rigs[i]->fb.pixels[y * W + x] = 0xff000000u | (seed * 7919u + (uint32_t)x);
                }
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

/* ---- texture ids: free, reuse, a card still bound ---- */
static void texture_free_reuse(void) {
    FrameBuffer fb;
    memset(&fb, 0, sizeof(fb));
    fb.w = W; fb.h = H;
    fb.pixels = (uint32_t*)calloc(W * H, sizeof(uint32_t));
    LayerEngine* e = layer_engine_create(&fb, NULL);
    layer_engine_set_cadence(e, LAYER_CADENCE_INK);
    uint32_t green[100], blue[100];
    for (int i = 0; i < 100; i++) { green[i] = 0xff00ff00u; blue[i] = 0xffff0000u; }
    base(&fb);
    layer_engine_begin_render(e);
    declare(e, 20, 20);
    int a = layer_engine_texture_rgba(e, 10, 10, green, sizeof green);
    check("texture: id allocated", a > 0 && layer_engine_set_texture(e, "t", "a", a));
    layer_engine_end_render(e);
    layer_engine_capture_and_composite(e, 1000);
    check("texture: bound card shows it", px(&fb, 20, 20) == 0xff00ff00u);
    int before = layer_engine_texture_count(e, NULL);
    check("free: live id frees", layer_engine_free_texture(e, a));
    check("free: twice is refused", !layer_engine_free_texture(e, a));
    check("free: dead id is invalid", !layer_engine_texture_valid(e, a) &&
          !layer_engine_texture_update_rgba(e, a, 10, 10, blue, sizeof blue) &&
          !layer_engine_texture_upload(e, a));
    check("free: a card still bound keeps the pixels",
          layer_engine_texture_count(e, NULL) == before);
    layer_engine_restore_base(e);
    layer_engine_begin_render(e);
    declare(e, 20, 20);
    check("free: a dead id cannot be bound", !layer_engine_set_texture(e, "t", "a", a));
    layer_engine_end_render(e);
    layer_engine_capture_and_composite(e, 1010);
    check("free: the bound card still draws it", px(&fb, 20, 20) == 0xff00ff00u);

    int b = layer_engine_texture_rgba(e, 10, 10, blue, sizeof blue);
    check("reuse: the freed slot comes back under a new id",
          b > 0 && b != a && (b - 1) % 16384 == (a - 1) % 16384);
    check("reuse: the old id still does not name it", !layer_engine_texture_valid(e, a) &&
          layer_engine_texture_valid(e, b));
    layer_engine_restore_base(e);
    layer_engine_begin_render(e);
    declare(e, 20, 20);
    layer_engine_set_texture(e, "t", "a", b);
    layer_engine_end_render(e);
    layer_engine_capture_and_composite(e, 1020);
    check("rebind: card shows the new texture", px(&fb, 20, 20) == 0xffff0000u);
    check("rebind: the freed texture is gone", layer_engine_texture_count(e, NULL) == before);

    /* Released card: the last reference goes with it. */
    layer_engine_free_texture(e, b);
    layer_engine_restore_base(e);
    layer_engine_begin_render(e);
    layer_engine_end_render(e);
    layer_engine_capture_and_composite(e, 1030);
    check("release: a freed texture goes with its last card",
          layer_engine_texture_count(e, NULL) == before - 1);

    /* 20K paint/free cycles never reach the 16384 cap. */
    int ok = 1, ids = 0;
    for (int i = 0; i < 20000 && ok; i++) {
        int id = layer_engine_texture_rgba(e, 10, 10, green, sizeof green);
        ok = id > 0 && layer_engine_free_texture(e, id);
    }
    layer_engine_texture_count(e, &ids);
    check("20K texture/free cycles: no cap, no leak",
          ok && ids == 0 && layer_engine_texture_count(e, NULL) == before - 1);
    /* Ids stay exact in a float field (TEX_ID): below 2^24. */
    int big = 0;
    for (int i = 0; i < 3000; i++) {
        int id = layer_engine_texture_rgba(e, 1, 1, green, 4);
        if (id > big) big = id;
        layer_engine_free_texture(e, id);
    }
    check("ids stay below 2^24", big > 0 && big <= (1 << 24));
    layer_engine_destroy(e);
    free(fb.pixels);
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

    /* A JS render that repaints the same base and re-declares the same card
     * changes nothing; one that changes the base in a rect damages that rect. */
    layer_engine_restore_base(e);
    layer_engine_begin_render(e);
    declare(e, 20, 20);
    layer_engine_end_render(e);
    layer_engine_capture_and_composite(e, 1033);
    check("JS render with nothing changed damages nothing",
          !layer_engine_damage(e, d) && px(&fb, 60, 20) == RED && px(&fb, 20, 20) == WHITE);
    layer_engine_restore_base(e);
    layer_engine_begin_render(e);
    for (int y = 80; y < 90; y++) for (int x = 70; x < 85; x++) fb.pixels[y * W + x] = 0xff00ff00u;
    declare(e, 20, 20);
    layer_engine_end_render(e);
    layer_engine_capture_and_composite(e, 1034);
    check("JS render damages only the base rect it changed",
          layer_engine_damage(e, d) && d[0] == 70 && d[1] == 80 && d[2] == 15 && d[3] == 10 &&
          px(&fb, 60, 20) == RED && px(&fb, 75, 85) == 0xff00ff00u);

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

/* ---- page swipe over a page with no layers ----
 * Most pages (a pageList of text rows) declare no layer at all; the swipe is
 * then the whole scene. VSYNC must follow the finger and settle over several
 * frames; INK must show exactly one changed frame: the new page on release. */
#define PAGE_A 0xff00ff00u
#define PAGE_B 0xffff0000u
static void fill_page(FrameBuffer* fb, uint32_t c) {
    for (int i = 0; i < W * H; i++) fb->pixels[i] = c;
}
static void render_page(LayerEngine* e, FrameBuffer* fb, uint32_t c, int64_t t) {
    layer_engine_restore_base(e);
    layer_engine_begin_render(e);
    fill_page(fb, c);
    layer_engine_end_render(e);
    layer_engine_capture_and_composite(e, t);
}
static void zero_layer_swipe(int cadence) {
    const char* tag = cadence == LAYER_CADENCE_INK ? "INK" : "VSYNC";
    char name[160];
    FrameBuffer fb;
    memset(&fb, 0, sizeof(fb));
    fb.w = W; fb.h = H;
    fb.pixels = (uint32_t*)calloc(W * H, sizeof(uint32_t));
    LayerEngine* e = layer_engine_create(&fb, NULL);
    layer_engine_set_cadence(e, cadence);
    layer_engine_set_ink_frame_ms(e, 0);
    render_page(e, &fb, PAGE_A, 1000);

    /* First drag sample past the threshold: snapshot A, render B. */
    layer_engine_swipe(e, -30, 0, H, 1010, -20, 1000);
    snprintf(name, sizeof name, "%s zero-layer: reveal works with no layers", tag);
    check(name, layer_engine_swipe_reveal(e, 1));
    render_page(e, &fb, PAGE_B, 1012);
    snprintf(name, sizeof name, "%s zero-layer: swipe keeps the scene alive", tag);
    check(name, layer_engine_needs_frame(e));
    if (cadence == LAYER_CADENCE_INK) {
        check("INK zero-layer: drag shows the outgoing page only",
              px(&fb, 5, 5) == PAGE_A && px(&fb, W - 5, 5) == PAGE_A);
    } else {
        check("VSYNC zero-layer: drag shows the neighbor sliding in",
              px(&fb, 5, 5) == PAGE_A && px(&fb, W - 5, 5) == PAGE_B);
    }
    int changed = 0;
    for (int i = 1; i <= 3; i++) {
        layer_engine_swipe(e, -30 - i * 10, 0, H, 1012 + i * 16, -20 - i * 10, 1004 + i * 16);
        changed += layer_engine_animate_and_composite(e, 1012 + i * 16) != 0;
    }
    if (cadence == LAYER_CADENCE_INK)
        check("INK zero-layer: drag frames change nothing", changed == 0 && px(&fb, W - 5, 5) == PAGE_A);
    else
        check("VSYNC zero-layer: every drag frame moves", changed == 3);
    layer_engine_swipe_end(e, 1, 1070);
    changed = 0;
    int frames = 0;
    for (int64_t t = 1072; t <= 1600 && layer_engine_needs_frame(e); t += 16, frames++)
        changed += layer_engine_animate_and_composite(e, t) != 0;
    if (cadence == LAYER_CADENCE_INK)
        check("INK zero-layer: release is exactly one changed frame", changed == 1);
    else
        check("VSYNC zero-layer: release settles over several frames", changed >= 5);
    snprintf(name, sizeof name, "%s zero-layer: settles on the new page", tag);
    check(name, !layer_engine_settling(e) && px(&fb, 5, 5) == PAGE_B && px(&fb, W - 5, 5) == PAGE_B);

    /* Fling: swipe(0) + reveal + end in one event, before the incoming page
     * is rendered. The settle must wait for that render, not run ahead. */
    layer_engine_take_repaint(e);
    layer_engine_swipe(e, 0, 0, H, 2000, 0, 2000);
    layer_engine_swipe_reveal(e, 1);
    layer_engine_swipe_end(e, 1, 2000);
    snprintf(name, sizeof name, "%s fling: commit asks for the incoming render", tag);
    check(name, layer_engine_take_repaint(e));
    for (int64_t t = 2016; t <= 2400; t += 16) layer_engine_animate_and_composite(e, t);
    snprintf(name, sizeof name, "%s fling: settle holds until the page renders", tag);
    check(name, layer_engine_settling(e) && px(&fb, W - 5, 5) == PAGE_B);
    render_page(e, &fb, PAGE_A, 2410);
    changed = 0;
    for (int64_t t = 2416; t <= 3000 && layer_engine_needs_frame(e); t += 16)
        changed += layer_engine_animate_and_composite(e, t) != 0;
    /* INK: the render that brings the page is itself the one frame. */
    snprintf(name, sizeof name, "%s fling: then settles on the new page", tag);
    check(name, !layer_engine_settling(e) && px(&fb, 5, 5) == PAGE_A &&
          (cadence == LAYER_CADENCE_INK ? changed == 0 : changed >= 5));
    /* The next render with nothing retained drops back to plain frames. */
    render_page(e, &fb, PAGE_A, 3100);
    snprintf(name, sizeof name, "%s zero-layer: idle afterwards", tag);
    check(name, !layer_engine_needs_frame(e));
    layer_engine_destroy(e);
    free(fb.pixels);
}

/* ---- native tracking: the finger moves the page while JS is busy ----
 * After the reveal, JS arms the swipe and says nothing more: the host's touch
 * samples alone must move the page on the frame clock, and the finger's UP
 * must settle it (commit past far_px, cancel short of it) with no swipe()
 * or swipe_end() from JS. JS reads the answer afterwards. */
static void native_swipe(void) {
    FrameBuffer fb;
    memset(&fb, 0, sizeof(fb));
    fb.w = W; fb.h = H;
    fb.pixels = (uint32_t*)calloc(W * H, sizeof(uint32_t));
    LayerEngine* e = layer_engine_create(&fb, NULL);
    layer_engine_set_cadence(e, LAYER_CADENCE_VSYNC);
    render_page(e, &fb, PAGE_A, 1000);

    layer_touch_post(0, 80, 50, 1000);
    layer_touch_post(1, 68, 50, 1008);
    layer_engine_swipe(e, -12, 0, H, 1008, -12, 1008);
    layer_engine_swipe_reveal(e, 1);
    render_page(e, &fb, PAGE_B, 1010);
    check("native: arm refuses another finger's start", !layer_engine_swipe_arm(e, 1, 10, 10, 30));
    check("native: arm takes the finger that is down", layer_engine_swipe_arm(e, 1, 80, 50, 30));
    /* JS is busy from here on: only the host posts. */
    layer_touch_post(1, 40, 50, 1030);
    layer_engine_animate_and_composite(e, 1032);
    check("native: the page follows a sample JS never saw",
          px(&fb, 5, 5) == PAGE_A && px(&fb, W - 30, 5) == PAGE_B && px(&fb, W - 50, 5) == PAGE_A);
    check("native: JS's stale samples are ignored", layer_engine_swipe_tracking(e));
    layer_touch_post(2, 20, 50, 1050);
    int frames = 0;
    for (int64_t t = 1052; t <= 1600 && layer_engine_needs_frame(e); t += 16, frames++)
        layer_engine_animate_and_composite(e, t);
    check("native: the UP settles it with no swipe_end from JS",
          !layer_engine_settling(e) && px(&fb, 5, 5) == PAGE_B && frames >= 5);
    check("native: JS reads a commit", layer_engine_swipe_result(e, 1700) == 2);
    check("native: and then nothing more", layer_engine_swipe_result(e, 1700) == 0 &&
          !layer_engine_swipe_tracking(e));

    /* Short and slow: the engine cancels; JS learns it from the result. */
    render_page(e, &fb, PAGE_B, 3000);
    layer_touch_post(0, 50, 50, 3000);
    layer_touch_post(1, 38, 50, 3200);
    layer_engine_swipe(e, -12, 0, H, 3200, -12, 3200);
    layer_engine_swipe_reveal(e, 1);
    render_page(e, &fb, PAGE_A, 3202);
    check("native: second finger arms", layer_engine_swipe_arm(e, 1, 50, 50, 30));
    layer_touch_post(1, 45, 50, 3300);
    layer_touch_post(2, 45, 50, 3400);
    /* JS got to the release first: it settles from the same mailbox. */
    check("native: a short slow drag is cancelled", layer_engine_swipe_result(e, 3402) == 1);
    check("native: a lifted finger can't be armed", !layer_engine_swipe_arm(e, 1, 50, 50, 30));
    layer_engine_destroy(e);
    free(fb.pixels);
}

/* ---- the engine starts the drag: a finger in the declared pager band ----
 * JS declares the band while it renders; from then on a finger that lands in
 * it and moves sideways starts the slide on the frame clock (swipe_poll)
 * before JS has seen a single event. JS joins it (reveal + arm), or the
 * finger lifts first: a paging release waits for JS, a short one goes back. */
static void render_band(LayerEngine* e, FrameBuffer* fb, uint32_t c, int dirs, int64_t t) {
    layer_engine_restore_base(e);
    layer_engine_begin_render(e);
    fill_page(fb, c);
    if (dirs) layer_engine_swipe_band(e, 0, H, dirs, 30);
    layer_engine_end_render(e);
    layer_engine_capture_and_composite(e, t);
}
static void settle(LayerEngine* e, int64_t from) {
    for (int64_t t = from; t <= from + 600 && layer_engine_needs_frame(e); t += 16)
        layer_engine_animate_and_composite(e, t);
}
static void band_swipe(void) {
    FrameBuffer fb;
    memset(&fb, 0, sizeof(fb));
    fb.w = W; fb.h = H;
    fb.pixels = (uint32_t*)calloc(W * H, sizeof(uint32_t));
    LayerEngine* e = layer_engine_create(&fb, NULL);
    layer_engine_set_cadence(e, LAYER_CADENCE_VSYNC);
    render_band(e, &fb, PAGE_A, 3, 1000);

    layer_touch_post(0, 80, 50, 1000);
    layer_touch_post(1, 75, 50, 1005);
    layer_engine_swipe_poll(e, 1006);
    check("band: inside the slop nothing starts", !layer_engine_swipe_tracking(e));
    layer_touch_post(1, 60, 50, 1010);
    check("band: sideways past the slop starts with no JS", layer_engine_swipe_poll(e, 1011));
    check("band: JS's samples are the engine's now", layer_engine_swipe_tracking(e));
    layer_engine_animate_and_composite(e, 1012);
    check("band: it starts from rest (no jump to the finger)", px(&fb, W - 5, 5) == PAGE_A);
    layer_touch_post(1, 50, 50, 1013);
    layer_engine_animate_and_composite(e, 1014);
    check("band: the page on display slides", px(&fb, 5, 5) == PAGE_A && px(&fb, W - 5, 5) != PAGE_A);
    /* JS catches up while the finger is down: it joins the same drag. */
    layer_engine_swipe_reveal(e, 1);
    render_page(e, &fb, PAGE_B, 1014);
    check("band: JS arms the engine's drag", layer_engine_swipe_arm(e, 1, 80, 50, 30));
    layer_touch_post(1, 30, 50, 1030);
    layer_touch_post(2, 30, 50, 1040);
    settle(e, 1042);
    check("band: the UP commits", px(&fb, 5, 5) == PAGE_B && layer_engine_swipe_result(e, 1700) == 2);

    /* Lifted far before JS got there: the page waits for JS's reveal. */
    render_band(e, &fb, PAGE_A, 3, 5000);
    layer_touch_post(0, 70, 50, 5000);
    layer_touch_post(1, 58, 50, 5005);
    layer_engine_swipe_poll(e, 5006);
    layer_touch_post(1, 30, 50, 5010);
    layer_engine_swipe_poll(e, 5011);
    layer_touch_post(2, 30, 50, 5400);
    layer_engine_animate_and_composite(e, 5402);
    /* However long JS takes to get there (1.5 s here): it has not finished
     * the UP, so the page is still waiting for it. */
    layer_engine_swipe_poll(e, 6900);
    layer_engine_animate_and_composite(e, 6902);
    check("band: a paging release before JS holds the page",
          layer_engine_needs_frame(e) && layer_engine_swipe_tracking(e) &&
          px(&fb, 5, 5) == PAGE_A && px(&fb, W - 5, 5) != PAGE_A);
    check("band: JS can still reveal it", layer_engine_swipe_reveal(e, 1));
    render_page(e, &fb, PAGE_B, 6950);
    check("band: and JS has the answer", layer_engine_swipe_result(e, 6951) == 0);
    layer_engine_swipe_end(e, 1, 6952);
    settle(e, 6954);
    check("band: JS's settle commits", px(&fb, 5, 5) == PAGE_B && !layer_engine_swipe_tracking(e));

    /* Lifted short and slow: back at once, and JS's late samples are ignored. */
    render_band(e, &fb, PAGE_B, 3, 7000);
    layer_touch_post(0, 70, 50, 7000);
    layer_touch_post(1, 55, 50, 7010);
    layer_engine_swipe_poll(e, 7011);
    layer_touch_post(2, 55, 50, 7400);
    settle(e, 7402);
    check("band: a short release goes back", px(&fb, 5, 5) == PAGE_B && px(&fb, W - 5, 5) == PAGE_B);
    check("band: its late JS samples are ignored", layer_engine_swipe_tracking(e));

    /* Lifted far, and JS declines it: back once JS has finished the UP. */
    render_band(e, &fb, PAGE_B, 3, 9000);
    layer_touch_post(0, 70, 50, 9000);
    layer_touch_post(1, 58, 50, 9005);
    layer_engine_swipe_poll(e, 9006);
    layer_touch_post(1, 30, 50, 9010);
    layer_engine_swipe_poll(e, 9011);
    int declined = layer_touch_post(2, 30, 50, 9400);
    layer_engine_animate_and_composite(e, 9402);
    layer_engine_swipe_poll(e, 9402 + 1600);
    check("band: still held while JS has not finished the UP",
          layer_engine_needs_frame(e) && px(&fb, W - 5, 5) != PAGE_B);
    layer_touch_handled(declined);
    layer_engine_swipe_poll(e, 9402 + 1700);
    settle(e, 9402 + 1702);
    check("band: an unclaimed page goes back", px(&fb, 5, 5) == PAGE_B && px(&fb, W - 5, 5) == PAGE_B &&
          !layer_engine_needs_frame(e));
    /* Samples of that finger still in some queue start nothing. */
    check("band: its late samples are ignored too",
          layer_engine_swipe_tracking(e) && !layer_engine_swipe_reveal(e, 1));
    settle(e, 9402 + 2400);
    check("band: and the page stays put", px(&fb, 5, 5) == PAGE_B && px(&fb, W - 5, 5) == PAGE_B);

    /* No next page that way, or no band this frame: nothing starts. */
    render_band(e, &fb, PAGE_B, 2, 11000);
    layer_touch_post(0, 70, 50, 11000);
    layer_touch_post(1, 30, 50, 11010);
    check("band: no page that way", !layer_engine_swipe_poll(e, 11011));
    layer_touch_post(2, 30, 50, 11020);
    render_band(e, &fb, PAGE_B, 3, 12000);
    render_band(e, &fb, PAGE_B, 0, 12010);
    layer_touch_post(0, 70, 50, 12020);
    layer_touch_post(1, 30, 50, 12030);
    check("band: lapses when a frame does not declare it", !layer_engine_swipe_poll(e, 12031));
    layer_touch_post(2, 30, 50, 12040);

    /* Lifted far, and JS never finishes the UP (hung): back after 10 s. */
    render_band(e, &fb, PAGE_B, 3, 13000);
    layer_touch_post(0, 70, 50, 13000);
    layer_touch_post(1, 30, 50, 13010);
    layer_engine_swipe_poll(e, 13011);
    layer_touch_post(2, 30, 50, 13400);
    layer_engine_animate_and_composite(e, 13402);
    layer_engine_swipe_poll(e, 13402 + 9000);
    check("band: a hung JS keeps it 10 s", layer_engine_needs_frame(e));
    layer_engine_swipe_poll(e, 13402 + 10100);
    settle(e, 13402 + 10102);
    check("band: then it goes back", px(&fb, 5, 5) == PAGE_B && px(&fb, W - 5, 5) == PAGE_B &&
          !layer_engine_needs_frame(e));
    layer_engine_destroy(e);
    free(fb.pixels);
}

/* ---- external presenter scene (layer_scene.c) ----
 * A host compositor (iOS Core Animation) draws layer_engine_scene() items
 * over the layer-free base. Blend those items here the way such a host would
 * (inverse affine, nearest texel, clip rect, opacity) and compare against the
 * software compositor fed the same frames: the scene must describe the same
 * picture. Edge texels may round differently between a 4x4 unproject and the
 * 2x3 affine, so a handful of boundary pixels is allowed. */

static void scene_blend(FrameBuffer* fb, const LayerSceneItem* it, int n) {
    for (int i = 0; i < n; i++) {
        const LayerSceneItem* s = &it[i];
        float det = s->a * s->d - s->b * s->c;
        if (fabsf(det) < 1e-9f) continue;
        for (int y = 0; y < fb->h; y++) for (int x = 0; x < fb->w; x++) {
            float X = x + .5f, Y = y + .5f;
            if (s->clipped && (X < s->clip[0] || Y < s->clip[1] ||
                               X >= s->clip[2] || Y >= s->clip[3])) continue;
            float dx = X - s->tx, dy = Y - s->ty;
            float lx = ( s->d * dx - s->c * dy) / det;
            float ly = (-s->b * dx + s->a * dy) / det;
            if (lx < 0 || ly < 0) continue;
            int sx = (int)lx, sy = (int)ly;
            if (sx >= s->tex_w || sy >= s->tex_h) continue;
            uint32_t src = s->pixels[sy * s->tex_w + sx];
            float a = ((src >> 24) & 0xff) / 255.0f * s->opacity;
            if (a <= 0) continue;
            if (a > 1) a = 1;
            uint32_t d = fb->pixels[y * fb->w + x];
            int r = (int)((src & 0xff) * a + (d & 0xff) * (1 - a) + .5f);
            int g = (int)(((src >> 8) & 0xff) * a + ((d >> 8) & 0xff) * (1 - a) + .5f);
            int b = (int)(((src >> 16) & 0xff) * a + ((d >> 16) & 0xff) * (1 - a) + .5f);
            fb->pixels[y * fb->w + x] = 0xff000000u | ((uint32_t)b << 16) | ((uint32_t)g << 8) | (uint32_t)r;
        }
    }
}

static int scene_edges;

static int scene_frame_diff(Rig* cpu, Rig* ext) {
    LayerSceneItem items[16];
    int n = layer_engine_scene(ext->e, items, 16);
    if (n < 0) return -1;
    FrameBuffer out = ext->fb;
    out.pixels = (uint32_t*)malloc(W * H * sizeof(uint32_t));
    memcpy(out.pixels, ext->fb.pixels, W * H * sizeof(uint32_t));
    scene_blend(&out, items, n);
    /* Count a mismatch only where it is not a lone boundary texel: a pixel
     * whose four neighbours all mismatch too means a wrong region (a layer
     * misplaced, a wrong opacity or clip), not edge rounding. */
    static unsigned char bad[W * H];
    int edges = 0, interior = 0;
    for (int i = 0; i < W * H; i++) bad[i] = out.pixels[i] != cpu->fb.pixels[i];
    for (int y = 0; y < H; y++) for (int x = 0; x < W; x++) {
        if (!bad[y * W + x]) continue;
        edges++;
        if (x > 0 && y > 0 && x < W - 1 && y < H - 1 &&
            bad[y * W + x - 1] && bad[y * W + x + 1] &&
            bad[(y - 1) * W + x] && bad[(y + 1) * W + x]) interior++;
    }
    free(out.pixels);
    scene_edges = edges > scene_edges ? edges : scene_edges;
    return interior;
}

static void scene_declare(Rig* r, uint32_t seed) {
    rig_base(r, seed);
    layer_engine_begin_render(r->e);
    rig_declare(r, 0, 12, 0, 1, 30, 30);
    rig_declare(r, 1, 16, 1, 2, 40, 36);   /* half-transparent fill */
    rig_declare(r, 2, 10, 2, 3, 70, 70);
    LayerNodeConfig c;
    memset(&c, 0, sizeof(c));
    c.anchor_x = c.anchor_y = .5f;
    c.clip_enabled = 1; c.clip_x = 0; c.clip_y = 0; c.clip_w = 6; c.clip_h = 13;
    layer_engine_configure_node(r->e, "r", KEYS[2], &c);   /* left half only */
    layer_engine_end_render(r->e);
}

static void scene_equivalence(void) {
    Rig cpu, ext;
    rig_init(&cpu, 1, LAYER_CADENCE_VSYNC);
    rig_init(&ext, 1, LAYER_CADENCE_VSYNC);
    scene_declare(&cpu, 7);
    scene_declare(&ext, 7);
    layer_engine_capture_and_composite(cpu.e, 1000);
    check("scene: capture reports the layers", layer_engine_capture(ext.e, 1000) == 3);
    int worst = scene_frame_diff(&cpu, &ext);
    check("scene: still frame == software composite", worst == 0 && scene_edges <= 4);
    LayerTarget to;
    memset(&to, 0, sizeof(to));
    to.cx = 62; to.cy = 20; to.scale = 1.5f; to.rotation = 30; to.opacity = .6f;
    to.mask = LAYER_CX | LAYER_CY | LAYER_SCALE | LAYER_ROTATION | LAYER_OPACITY;
    to.duration_ms = 200; to.ease = LAYER_EASE_LINEAR;
    layer_engine_to(cpu.e, "r", KEYS[0], &to, 1000);
    layer_engine_to(ext.e, "r", KEYS[0], &to, 1000);
    int frames = 0, changed = 0, bad = 0;
    worst = 0;
    for (int64_t t = 1016; t <= 1240; t += 16, frames++) {
        layer_engine_animate_and_composite(cpu.e, t);
        changed += layer_engine_advance(ext.e, t);
        int d = scene_frame_diff(&cpu, &ext);
        if (d < 0) bad++;
        if (d > worst) worst = d;
    }
    check("scene: animation advances the external scene", changed >= frames - 2);
    check("scene: every animated frame is expressible", bad == 0);
    printf("      scene: at most %d boundary texels differ per frame\n", scene_edges);
    check("scene: rotated/scaled frames == software composite (edges only)", worst == 0);
    LayerTarget p;
    layer_engine_present(ext.e, "r", KEYS[0], &p);
    check("scene: model settles on the target", fabsf(p.cx - 62) < .01f && fabsf(p.opacity - .6f) < .01f);
    layer_engine_destroy(cpu.e); free(cpu.fb.pixels);
    layer_engine_destroy(ext.e); free(ext.fb.pixels);
}

/* A page swipe over a layer-free page, presented as scene items (a backdrop
 * plus two moving pages) instead of a software fallback: every frame of the
 * drag and the settle must match the software swipe, the band must stay the
 * only part that moves, and the two textures must not change while they
 * slide (a presenter uploads each once). */
static void ext_render_page(Rig* r, uint32_t c, int64_t t) {
    layer_engine_begin_render(r->e);
    fill_page(&r->fb, c);
    layer_engine_end_render(r->e);
    layer_engine_capture(r->e, t);
}
static void scene_swipe(void) {
    Rig cpu, ext;
    rig_init(&cpu, 1, LAYER_CADENCE_VSYNC);
    rig_init(&ext, 1, LAYER_CADENCE_VSYNC);
    render_page(cpu.e, &cpu.fb, PAGE_A, 1000);
    ext_render_page(&ext, PAGE_A, 1000);
    Rig* both[2] = { &cpu, &ext };
    for (int i = 0; i < 2; i++) {
        layer_engine_swipe(both[i]->e, -30, 20, 60, 1010, -20, 1000);
        layer_engine_swipe_reveal(both[i]->e, 1);
    }
    render_page(cpu.e, &cpu.fb, PAGE_B, 1012);
    ext_render_page(&ext, PAGE_B, 1012);
    LayerSceneItem items[16];
    int n = layer_engine_scene(ext.e, items, 16);
    check("scene swipe: backdrop + outgoing + incoming", n == 3 &&
          items[0].slot < 0 && items[1].slot < 0 && items[2].slot < 0 &&
          items[1].clipped && items[1].clip[1] == 20 && items[1].clip[3] == 80);
    uint32_t out_serial = n == 3 ? items[1].texture_serial : 0;
    uint32_t in_version = n == 3 ? items[2].texture_version : 0;
    int worst = scene_frame_diff(&cpu, &ext), bad = worst < 0, stable = 1, frames = 0;
    for (int i = 1; i <= 4; i++) {
        int64_t t = 1012 + i * 16;
        for (int k = 0; k < 2; k++)
            layer_engine_swipe(both[k]->e, -30 - i * 10, 20, 60, t, -20 - i * 10, t - 8);
        layer_engine_animate_and_composite(cpu.e, t);
        layer_engine_advance(ext.e, t);
        int d = scene_frame_diff(&cpu, &ext);
        if (d < 0) bad++; else if (d > worst) worst = d;
        n = layer_engine_scene(ext.e, items, 16);
        if (n != 3 || items[1].texture_serial != out_serial || items[2].texture_version != in_version)
            stable = 0;
    }
    for (int k = 0; k < 2; k++) layer_engine_swipe_end(both[k]->e, 1, 1090);
    for (int64_t t = 1092; t <= 1700 && layer_engine_needs_frame(cpu.e); t += 16, frames++) {
        layer_engine_animate_and_composite(cpu.e, t);
        layer_engine_advance(ext.e, t);
        int d = scene_frame_diff(&cpu, &ext);
        if (d < 0) bad++; else if (d > worst) worst = d;
    }
    check("scene swipe: every frame is expressible", bad == 0);
    check("scene swipe: drag + settle == software swipe", worst == 0);
    check("scene swipe: textures stay put while they slide", stable);
    check("scene swipe: settle runs several frames", frames >= 5);
    check("scene swipe: settled scene is empty again",
          !layer_engine_settling(ext.e) && layer_engine_scene(ext.e, items, 16) == 0);
    layer_engine_destroy(cpu.e); free(cpu.fb.pixels);
    layer_engine_destroy(ext.e); free(ext.fb.pixels);
}

/* A nav slide over screens with a card inside the band (the home pager's
 * dot): the host bakes the cards before the snapshot (reveal_composited), so
 * the presenter draws them riding the incoming page, as the software swipe
 * does, instead of dropping every frame to software. A card across the band
 * edge still can't be split between page and chrome. */
static void page_with_card(Rig* r, uint32_t c, float card_cy, int64_t t, int ext);
static void scene_nav_cards(void) {
    Rig cpu, ext;
    rig_init(&cpu, 1, LAYER_CADENCE_VSYNC);
    rig_init(&ext, 1, LAYER_CADENCE_VSYNC);
    page_with_card(&cpu, PAGE_A, 50, 1000, 0);
    page_with_card(&ext, PAGE_A, 50, 1000, 1);
    Rig* both[2] = { &cpu, &ext };
    for (int i = 0; i < 2; i++)
        layer_engine_swipe(both[i]->e, 0, 20, 60, 1010, 0, 1010);
    layer_engine_capture_and_composite(ext.e, 1010);
    int ok = layer_engine_swipe_reveal(cpu.e, 1) &&
             layer_engine_swipe_reveal_composited(ext.e, 1);
    check("nav cards: reveal_composited", ok);
    for (int k = 0; k < 2; k++) layer_engine_swipe_end(both[k]->e, 1, 1011);
    page_with_card(&cpu, PAGE_B, 40, 1012, 0);
    page_with_card(&ext, PAGE_B, 40, 1012, 1);
    LayerSceneItem items[16];
    int n = layer_engine_scene(ext.e, items, 16);
    check("nav cards: pages + the card riding the incoming page",
          n == 4 && items[3].slot >= 0 && items[3].clipped &&
          items[3].clip[1] >= 20 && items[3].clip[3] <= 80);
    int worst = 0, bad = 0, frames = 0;
    for (int64_t t = 1014; t <= 1700 && layer_engine_needs_frame(cpu.e); t += 16, frames++) {
        layer_engine_animate_and_composite(cpu.e, t);
        layer_engine_advance(ext.e, t);
        int d = scene_frame_diff(&cpu, &ext);
        if (d < 0) bad++; else if (d > worst) worst = d;
    }
    check("nav cards: every frame is expressible", bad == 0 && frames >= 5);
    check("nav cards: slide == software slide", worst == 0);
    page_with_card(&ext, PAGE_A, 20, 2000, 1);
    layer_engine_swipe(ext.e, 0, 20, 60, 2010, 0, 2010);
    layer_engine_capture_and_composite(ext.e, 2010);
    layer_engine_swipe_reveal_composited(ext.e, 1);
    check("nav cards: a card across the band edge is not expressible",
          layer_engine_scene(ext.e, items, 16) == -1);
    layer_engine_destroy(cpu.e); free(cpu.fb.pixels);
    layer_engine_destroy(ext.e); free(ext.fb.pixels);
}

/* The same swipe started from a cached neighbor (reveal_band, an env.layer
 * page) with a chrome card below the band: no JS render until the page has
 * landed, the card rides on top of the presenter's pages, the settled pair
 * holds until that render, and a card inside the band falls back to
 * software. */
static void page_with_card(Rig* r, uint32_t c, float card_cy, int64_t t, int ext) {
    if (!ext) layer_engine_restore_base(r->e);
    layer_engine_begin_render(r->e);
    fill_page(&r->fb, c);
    rig_declare(r, 0, 6, 0, 1, 50, card_cy);
    layer_engine_end_render(r->e);
    if (ext) layer_engine_capture(r->e, t);
    else layer_engine_capture_and_composite(r->e, t);
}

static void scene_swipe_cached(void) {
    Rig cpu, ext, fresh;
    rig_init(&cpu, 1, LAYER_CADENCE_VSYNC);
    rig_init(&ext, 1, LAYER_CADENCE_VSYNC);
    rig_init(&fresh, 1, LAYER_CADENCE_VSYNC);
    page_with_card(&cpu, PAGE_A, 90, 1000, 0);
    page_with_card(&ext, PAGE_A, 90, 1000, 1);
    uint32_t* band = (uint32_t*)malloc(W * 60 * sizeof(uint32_t));
    for (int i = 0; i < W * 60; i++) band[i] = PAGE_B;
    Rig* both[2] = { &cpu, &ext };
    int ok = 1;
    for (int i = 0; i < 2; i++) {
        layer_engine_swipe(both[i]->e, -30, 20, 60, 1010, -20, 1000);
        ok &= layer_engine_swipe_reveal_band(both[i]->e, 1, band, W, 60);
    }
    check("cached swipe: reveal_band takes the neighbor", ok);
    check("cached swipe: no render asked for at the reveal",
          !layer_engine_take_repaint(cpu.e) && !layer_engine_take_repaint(ext.e));
    LayerSceneItem items[16];
    int n = layer_engine_scene(ext.e, items, 16);
    check("cached swipe: pages + the chrome card on top", n == 4 &&
          items[0].slot < 0 && items[1].slot < 0 && items[2].slot < 0 && items[3].slot >= 0);
    /* No render follows the reveal: the first frame is C's. */
    layer_engine_animate_and_composite(cpu.e, 1011);
    layer_engine_advance(ext.e, 1011);
    int worst = scene_frame_diff(&cpu, &ext), bad = worst < 0;
    for (int i = 1; i <= 4; i++) {
        int64_t t = 1012 + i * 16;
        for (int k = 0; k < 2; k++)
            layer_engine_swipe(both[k]->e, -30 - i * 10, 20, 60, t, -20 - i * 10, t - 8);
        layer_engine_animate_and_composite(cpu.e, t);
        layer_engine_advance(ext.e, t);
        int d = scene_frame_diff(&cpu, &ext);
        if (d < 0) bad++; else if (d > worst) worst = d;
    }
    for (int k = 0; k < 2; k++) layer_engine_swipe_end(both[k]->e, 1, 1090);
    int frames = 0;
    for (int64_t t = 1092; t <= 1700 && frames < 40; t += 16, frames++) {
        layer_engine_animate_and_composite(cpu.e, t);
        layer_engine_advance(ext.e, t);
        int d = scene_frame_diff(&cpu, &ext);
        if (d < 0) bad++; else if (d > worst) worst = d;
    }
    check("cached swipe: every frame is expressible", bad == 0);
    check("cached swipe: drag + settle == software swipe", worst == 0);
    check("cached swipe: landed page holds until a render",
          layer_engine_settling(ext.e) && px(&cpu.fb, 5, 50) == PAGE_B &&
          layer_engine_take_repaint(cpu.e) && layer_engine_take_repaint(ext.e));
    page_with_card(&cpu, PAGE_B, 90, 1720, 0);
    page_with_card(&ext, PAGE_B, 90, 1720, 1);
    page_with_card(&fresh, PAGE_B, 90, 1720, 0);
    check("cached swipe: the render ends it", !layer_engine_settling(ext.e) &&
          layer_engine_scene(ext.e, items, 16) == 1);
    check("cached swipe: landed == fresh page B", fb_equal(&cpu, &fresh));

    /* A card inside the band moves with nothing (the snapshot was taken
     * without it): software for that frame. */
    page_with_card(&ext, PAGE_A, 50, 2000, 1);
    layer_engine_swipe(ext.e, -30, 20, 60, 2010, -20, 2000);
    layer_engine_swipe_reveal_band(ext.e, 1, band, W, 60);
    check("cached swipe: a card in the band is not expressible",
          layer_engine_scene(ext.e, items, 16) == -1);
    free(band);
    layer_engine_destroy(cpu.e); free(cpu.fb.pixels);
    layer_engine_destroy(ext.e); free(ext.fb.pixels);
    layer_engine_destroy(fresh.e); free(fresh.fb.pixels);
}

/* ---- a parent owned by another widget (a host's scroll group) ---- */

static void owned_card(LayerEngine* e, const char* owner, const char* key, int w, int h,
                       uint32_t fill, const char* hit, float cx, float cy) {
    LayerCardSpec spec;
    memset(&spec, 0, sizeof(spec));
    spec.w = w; spec.h = h; spec.z = 1;
    spec.fill = spec.border = fill;
    spec.label = ""; spec.hit = hit; spec.route_owner = owner;
    LayerTarget init;
    memset(&init, 0, sizeof(init));
    init.cx = cx; init.cy = cy; init.scale = 1; init.opacity = 1;
    init.mask = init.seed_mask = LAYER_CX | LAYER_CY | LAYER_SCALE | LAYER_OPACITY;
    layer_engine_card(e, owner, key, &spec, &init);
}

/* ---- view tracker: two fingers move a declared group while JS is busy ----
 * JS declares the view while it renders and then says nothing: the host's
 * pinch samples alone must scale the body about the fingers and move the
 * label's anchor (keeping its size). A to() after a rebase sets the pose
 * at the rebased state, and the pinch carries on from there. */
static void view_cards(LayerEngine* e, FrameBuffer* fb, int declare_view, int64_t t) {
    layer_engine_restore_base(e);
    layer_engine_begin_render(e);
    base(fb);
    owned_card(e, "v", "body", 20, 20, RED, "body", 50, 50);
    owned_card(e, "v", "lbl", 10, 6, RED, "lbl", 70, 50);
    if (declare_view) {
        const char* keys[2] = { "body", "lbl" };
        int modes[2] = { 1, 2 };
        float offs[4] = { 0, 0, -2, 0 };
        layer_engine_view_declare(e, "v", 0, 0, W, H, 0, 0, keys, modes, offs, 2);
    }
    layer_engine_end_render(e);
    layer_engine_capture_and_composite(e, t);
}
static int near(float a, float b) { return fabsf(a - b) < 0.01f; }
static void view_track(void) {
    FrameBuffer fb;
    memset(&fb, 0, sizeof(fb));
    fb.w = W; fb.h = H;
    fb.pixels = (uint32_t*)calloc(W * H, sizeof(uint32_t));
    LayerEngine* e = layer_engine_create(&fb, NULL);
    layer_engine_set_cadence(e, LAYER_CADENCE_VSYNC);
    view_cards(e, &fb, 0, 1000);
    const char* keys[1] = { "body" };
    int modes[1] = { 1 };
    check("view: a host without the clock declines",
          !layer_engine_view_declare(e, "v", 0, 0, W, H, 0, 0, keys, modes, NULL, 1));
    layer_engine_set_view_track(e, 1);
    view_cards(e, &fb, 1, 1100);

    LayerTarget b, l;
    LayerViewState st;
    layer_pinch_post(0, 50, 50, 1, 1200);
    layer_pinch_post(1, 50, 50, 2, 1208);
    layer_engine_animate_and_composite(e, 1210);
    layer_engine_present(e, "v", "body", &b);
    layer_engine_present(e, "v", "lbl", &l);
    check("view: the body scales about the fingers with no JS", near(b.scale, 2) && near(b.cx, 50));
    /* Anchor point 68: 50 + 18 * 2 = 86, the centre 2 px right of it. */
    check("view: the label's anchor moves, its size stays", near(l.cx, 88) && near(l.scale, 1));
    layer_pinch_post(1, 60, 50, 2, 1216);
    layer_engine_animate_and_composite(e, 1218);
    layer_engine_present(e, "v", "body", &b);
    check("view: the midpoint pans", near(b.cx, 60) && near(b.cy, 50));
    check("view: JS sees it tracked", layer_engine_view_state(e, 1219, &st) && st.active && near(st.k, 2));

    /* JS publishes content for the state it saw (60, 50, 2) and sets the
     * label's pose there; nothing on screen jumps. */
    check("view: rebase", layer_engine_view_rebase(e, 60, 50, 2));
    layer_engine_animate_and_composite(e, 1220);
    layer_engine_present(e, "v", "body", &b);
    check("view: a rebase is continuous", near(b.cx, 60) && near(b.scale, 2));
    LayerTarget to;
    memset(&to, 0, sizeof(to));
    to.cx = 95; to.mask = LAYER_CX;
    layer_engine_to(e, "v", "lbl", &to, 1221);
    layer_engine_present(e, "v", "lbl", &l);
    check("view: a to() lands at the current state", near(l.cx, 95));
    layer_pinch_post(1, 60, 50, 4, 1230);
    layer_engine_animate_and_composite(e, 1232);
    layer_engine_present(e, "v", "body", &b);
    layer_engine_present(e, "v", "lbl", &l);
    check("view: the pinch carries on from the rebase", near(b.scale, 4) && near(b.cx, 60));
    /* Anchor 93: 60 + 33 * 2 = 126, centre 128. */
    check("view: and from JS's label pose", near(l.cx, 128));
    /* A JS render mid-pinch re-declares; the tracker keeps its bases. */
    view_cards(e, &fb, 1, 1240);
    layer_engine_animate_and_composite(e, 1242);
    layer_engine_present(e, "v", "body", &b);
    check("view: a render mid-pinch does not move it", near(b.scale, 4) && near(b.cx, 60));

    layer_pinch_post(2, 60, 50, 4, 1250);
    check("view: the end reaches JS first", layer_engine_view_state(e, 1251, &st) && !st.active &&
          near(st.k, 4) && near(st.x, 60) && st.samples >= 3);
    layer_engine_present(e, "v", "body", &b);
    check("view: the last pose stays for JS to rebase onto", near(b.scale, 4));
    check("view: then nothing more needs frames", !layer_engine_view_poll(e, 1260));

    /* INK never tracks. */
    layer_engine_set_cadence(e, LAYER_CADENCE_INK);
    view_cards(e, &fb, 1, 1400);
    LayerTarget rest;
    memset(&rest, 0, sizeof(rest));
    rest.cx = 50; rest.scale = 1; rest.mask = LAYER_CX | LAYER_SCALE;
    layer_engine_to(e, "v", "body", &rest, 1401);
    layer_pinch_post(0, 50, 50, 1, 1402);
    layer_pinch_post(1, 50, 50, 3, 1408);
    layer_engine_animate_and_composite(e, 1410);
    layer_engine_present(e, "v", "body", &b);
    check("view: INK never tracks", near(b.scale, 1) && !layer_engine_view_poll(e, 1411));
    layer_pinch_post(2, 50, 50, 3, 1420);
    layer_engine_destroy(e);
    free(fb.pixels);
}

static void parent_to(LayerEngine* e, const char* owner, const char* key,
                      const char* parent, const char* parent_owner, float ty) {
    LayerNodeConfig c;
    memset(&c, 0, sizeof(c));
    c.parent_key = parent; c.parent_owner = parent_owner;
    c.anchor_x = c.anchor_y = .5f;
    c.has_matrix = 1;
    c.matrix[0] = c.matrix[5] = c.matrix[10] = c.matrix[15] = 1;
    c.matrix[13] = ty;
    layer_engine_configure_node(e, owner, key, &c);
}

static void parent_across_owners(void) {
    Rig r;
    rig_init(&r, 1, LAYER_CADENCE_VSYNC);
    char hit[64] = "", owner[64] = "";
    /* host group: 40x40, top-left (20,20); kid card 10x10 at (10,10) in it */
    for (int i = 0; i < W * H; i++) r.fb.pixels[i] = WHITE;
    layer_engine_begin_render(r.e);
    owned_card(r.e, "host", "grp", 40, 40, 0, "", 40, 40);
    parent_to(r.e, "host", "grp", "", NULL, 0);
    owned_card(r.e, "kid", "c", 10, 10, RED, "kh", 10, 10);
    parent_to(r.e, "kid", "c", "grp", "host", 0);
    layer_engine_end_render(r.e);
    layer_engine_capture_and_composite(r.e, 1000);
    check("parent: kid card sits in the host group's space", px(&r.fb, 30, 30) == RED);
    check("parent: and is hit there, routed to the kid",
          layer_engine_hit_test(r.e, 30, 30, hit, sizeof hit, owner, sizeof owner) &&
          !strcmp(hit, "kh") && !strcmp(owner, "kid"));
    /* the host moves its group: the kid card and its hit follow */
    parent_to(r.e, "host", "grp", "", NULL, 15);
    layer_engine_animate_and_composite(r.e, 1016);
    check("parent: group matrix moves the kid card", px(&r.fb, 30, 45) == RED && px(&r.fb, 30, 30) == WHITE);
    check("parent: hit follows the moved group",
          layer_engine_hit_test(r.e, 30, 45, hit, sizeof hit, owner, sizeof owner) && !strcmp(hit, "kh"));
    /* without parentOwner the name is looked up among the kid's own layers */
    parent_to(r.e, "kid", "c", "grp", NULL, 0);
    layer_engine_animate_and_composite(r.e, 1032);
    check("parent: same-owner lookup leaves the card top level", px(&r.fb, 10, 10) == RED);
    /* the host drops its group: the kid must not ride whatever reuses the slot */
    parent_to(r.e, "kid", "c", "grp", "host", 0);
    layer_engine_begin_render(r.e);
    owned_card(r.e, "kid", "c", 10, 10, RED, "kh", 10, 10);
    layer_engine_end_render(r.e);
    layer_engine_begin_render(r.e);
    owned_card(r.e, "kid", "c", 10, 10, RED, "kh", 10, 10);
    owned_card(r.e, "host", "other", 20, 20, 0, "", 70, 70);
    parent_to(r.e, "host", "other", "", NULL, 0);
    layer_engine_end_render(r.e);
    layer_engine_animate_and_composite(r.e, 1048);
    check("parent: freeing the parent returns the kid to top level", px(&r.fb, 10, 10) == RED);
    layer_engine_destroy(r.e); free(r.fb.pixels);
}

/* ---- rotated textures: fixed-point stepping == per-pixel float ----
 * Textured cards at 800x600 under random rotation, scale, opacity and
 * position, with transparent, opaque and translucent texels. The software
 * compositor's rotated-layer path (composite_affine) must pick exactly the
 * texels the per-pixel float path picks. */
/* Blobs of opaque, clear and translucent texels, plus fully opaque rows, so
 * edges of every kind meet. */
static void texture_pattern(uint32_t* px, int w, int h, uint32_t* seed) {
    for (int y = 0; y < h; y++) for (int x = 0; x < w; x++) {
        *seed = *seed * 1103515245u + 12345u;
        int band = ((x / 7) + (y / 5) + (int)(*seed >> 30)) % 4;
        uint32_t al = band == 0 ? 0 : band == 3 ? (*seed >> 8) & 0xff : 255;
        if (y % 9 == 4 || (y % 13 == 2 && x > w / 3)) al = 255;
        px[y * w + x] = al << 24 | ((*seed >> 4) & 0xffffff);
    }
}

static void rotated_texture_equivalence(void) {
    enum { RW = 800, RH = 600, N = 5 };
    FrameBuffer fa, fb2;
    memset(&fa, 0, sizeof(fa)); memset(&fb2, 0, sizeof(fb2));
    fa.w = fb2.w = RW; fa.h = fb2.h = RH;
    fa.pixels = (uint32_t*)calloc(RW * RH, 4);
    fb2.pixels = (uint32_t*)calloc(RW * RH, 4);
    LayerEngine* a = layer_engine_create(&fa, NULL);
    LayerEngine* b = layer_engine_create(&fb2, NULL);
    layer_engine_set_cadence(a, LAYER_CADENCE_VSYNC);
    layer_engine_set_cadence(b, LAYER_CADENCE_VSYNC);
    layer_engine_set_cpu_fast_path(b, 0);
    rng = 4242;
    static const char* RK[N] = { "t0", "t1", "t2", "t3", "t4" };
    LayerEngine* es[2] = { a, b };
    FrameBuffer* fbs[2] = { &fa, &fb2 };
    int tw[N], th[N];
    for (int k = 0; k < N; k++) { tw[k] = 9 + rnd(200); th[k] = 9 + rnd(280); }
    for (int i = 0; i < 2; i++) {
        for (int q = 0; q < RW * RH; q++) fbs[i]->pixels[q] = 0xff000000u | ((uint32_t)q * 2654435761u >> 8);
        layer_engine_begin_render(es[i]);
        for (int k = 0; k < N; k++) {
            LayerCardSpec spec;
            memset(&spec, 0, sizeof(spec));
            spec.w = tw[k]; spec.h = th[k]; spec.z = k;
            spec.fill = spec.border = 0xff00ff00u;
            spec.label = ""; spec.hit = ""; spec.route_owner = "r";
            LayerTarget init;
            memset(&init, 0, sizeof(init));
            init.cx = 100.0f + k * 140; init.cy = 300; init.scale = 1; init.opacity = 1;
            init.mask = init.seed_mask = LAYER_CX | LAYER_CY | LAYER_SCALE | LAYER_OPACITY;
            layer_engine_card(es[i], "r", RK[k], &spec, &init);
        }
        layer_engine_end_render(es[i]);
    }
    /* Same texture content in both engines: blobs of opaque, clear and
     * translucent texels, so edges of every kind meet. */
    uint32_t seed = 99;
    int ids[2][N];
    for (int k = 0; k < N; k++) {
        uint32_t* px = (uint32_t*)malloc((size_t)tw[k] * th[k] * 4);
        texture_pattern(px, tw[k], th[k], &seed);
        for (int i = 0; i < 2; i++) {
            ids[i][k] = layer_engine_texture_rgba(es[i], tw[k], th[k], px, (size_t)tw[k] * th[k] * 4);
            layer_engine_set_texture(es[i], "r", RK[k], ids[i][k]);
        }
        free(px);
    }
    int64_t t = 1000;
    layer_engine_capture_and_composite(a, t);
    layer_engine_capture_and_composite(b, t);
    int mismatches = !!memcmp(fa.pixels, fb2.pixels, RW * RH * 4);
    for (int step = 0; step < 300; step++) {
        int k = rnd(N);
        LayerTarget to;
        memset(&to, 0, sizeof(to));
        to.cx = (float)(rnd(RW + 200) - 100) + rnd(1000) / 997.0f;
        to.cy = (float)(rnd(RH + 200) - 100) + rnd(1000) / 991.0f;
        int sk = rnd(4);
        to.scale = sk == 0 ? 1.0f : sk == 1 ? 0.25f + rnd(300) / 100.0f : 1.0f + rnd(7) / 1000.0f;
        if (step % 23 == 0) {
            /* Repaint a texture in place: cached per-row data must follow. */
            uint32_t* px = (uint32_t*)malloc((size_t)tw[k] * th[k] * 4);
            texture_pattern(px, tw[k], th[k], &seed);
            for (int i = 0; i < 2; i++)
                layer_engine_texture_update_rgba(es[i], ids[i][k], tw[k], th[k], px,
                                                 (size_t)tw[k] * th[k] * 4);
            free(px);
        }
        int rk = rnd(6);
        to.rotation = rk >= 4 ? 0.0f : rk == 0 ? (float)(rnd(9) * 45) : rk == 1 ? rnd(100) / 1000.0f - .05f
                    : rk == 2 ? (float)rnd(8) - 4.0f + rnd(1000) / 1000.0f : rnd(36000) / 100.0f;
        to.opacity = rnd(3) ? 1.0f : rnd(100) / 99.0f;
        to.mask = LAYER_CX | LAYER_CY | LAYER_SCALE | LAYER_ROTATION | LAYER_OPACITY;
        to.duration_ms = rnd(2) ? 0 : 50 + rnd(100);
        layer_engine_to(a, "r", RK[k], &to, t);
        layer_engine_to(b, "r", RK[k], &to, t);
        t += 7 + rnd(20);
        layer_engine_animate_and_composite(a, t);
        layer_engine_animate_and_composite(b, t);
        if (memcmp(fa.pixels, fb2.pixels, RW * RH * 4)) mismatches++;
    }
    printf("  rotated textures: %d mismatched frames of 301\n", mismatches);
    check("rotated-layer fast path matches the per-pixel float path", mismatches == 0);
    layer_engine_destroy(a); layer_engine_destroy(b);
    free(fa.pixels); free(fb2.pixels);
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
    texture_free_reuse();
    zero_layer_swipe(LAYER_CADENCE_VSYNC);
    zero_layer_swipe(LAYER_CADENCE_INK);
    native_swipe();
    band_swipe();
    view_track();
    scene_equivalence();
    rotated_texture_equivalence();
    parent_across_owners();
    scene_swipe();
    scene_nav_cards();
    scene_swipe_cached();
    for (uint32_t seed = 1; seed <= 4; seed++) {
        damage_equivalence(LAYER_CADENCE_VSYNC, seed * 7919u);
        damage_equivalence(LAYER_CADENCE_INK, seed * 104729u);
    }
    printf("%s (%d failure%s)\n", failures ? "FAILED" : "OK", failures, failures == 1 ? "" : "s");
    return failures ? 1 : 0;
}
