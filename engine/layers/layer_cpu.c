/* Software compositor: blends each layer into the FrameBuffer on the calling
 * thread. Used when there is no GPU path, and the only compositor on hosts
 * that have no GLES. */
#include "layer_internal.h"

static void blend(uint32_t* dst, uint32_t src, float opacity) {
    float a = ((src >> 24) & 0xff) / 255.0f * opacity;
    if (a <= 0) return;
    if (a > 1) a = 1;
    float ia = 1.0f - a;
    int sr = src & 0xff, sg = (src >> 8) & 0xff, sb = (src >> 16) & 0xff;
    uint32_t d = *dst;
    int dr = d & 0xff, dg = (d >> 8) & 0xff, db = (d >> 16) & 0xff;
    int r = (int)(sr * a + dr * ia + .5f);
    int g = (int)(sg * a + dg * ia + .5f);
    int b = (int)(sb * a + db * ia + .5f);
    *dst = 0xff000000u | ((uint32_t)b << 16) | ((uint32_t)g << 8) | (uint32_t)r;
}

/* Blend one layer into fb, touching only pixels inside `rect` (x0,y0,x1,y1). */
static void composite_layer(LayerEngine* e, Layer* l, const int rect[4]) {
    int slot = (int)(l - e->layers);
    float opacity = SOA(e->present_fields, LAYER_FIELD_OPACITY, slot);
    if (!l->content || !l->content->pixels || opacity <= .001f) return;
    int box[4];
    if (!layer_screen_box(e, slot, box)) return;
    int x0 = box[0] > rect[0] ? box[0] : rect[0];
    int y0 = box[1] > rect[1] ? box[1] : rect[1];
    int x1 = box[2] < rect[2] ? box[2] : rect[2];
    int y1 = box[3] < rect[3] ? box[3] : rect[3];
    for (int y = y0; y < y1; y++) for (int x = x0; x < x1; x++) {
        float lx, ly;
        if (!point_inside_clips(e, slot, x + .5f, y + .5f)) continue;
        if (!unproject_layer_point(e, slot, x + .5f, y + .5f, &lx, &ly)) continue;
        int sx = (int)lx, sy = (int)ly;
        if (sx >= 0 && sx < l->w && sy >= 0 && sy < l->h)
            blend(&e->fb->pixels[y * e->fb->w + x],
                  l->content->pixels[sy * l->w + sx], opacity);
    }
}

void layer_advance_model(LayerEngine* e, int64_t now_ms) {
    sample_fps(e, now_ms);
    drain_field_patches(e, now_ms);
    advance_field_anims(e, now_ms);
    for (int i = 0; i < e->count; i++) {
        int slot = e->active_slots[i];
        advance_layer(&e->layers[slot], now_ms);
        sync_legacy_fields(e, slot);
    }
    e->dirty = 0;
}

static int cpu_compose_swipe(LayerEngine* e);

/* Redraw only what changed: put the base back inside the damage rect and
 * blend the layers that reach into it. Pixels outside the rect are already
 * right, since nothing covering them changed. */
static int compose_damage(LayerEngine* e, int base_in_fb) {
    collect_damage(e);
    int rect[4];
    if (!take_damage(e, rect)) return 0;
    int w = e->fb->w;
    if (!base_in_fb && e->base_valid) {
        for (int y = rect[1]; y < rect[3]; y++)
            memcpy(e->fb->pixels + (size_t)y * w + rect[0],
                   e->base + (size_t)y * w + rect[0],
                   (size_t)(rect[2] - rect[0]) * sizeof(uint32_t));
    }
    int n = layer_order(e);
    for (int i = 0; i < n; i++) {
        Layer* l = &e->layers[e->order[i]];
        const int* b = l->damage_box;
        if (b[2] <= rect[0] || b[0] >= rect[2] || b[3] <= rect[1] || b[1] >= rect[3])
            continue;
        composite_layer(e, l, rect);
    }
    cpu_compose_swipe(e);
    e->fb->dirty = 1;
    return 1;
}

static int ensure_cpu_swipe_buffers(LayerEngine* e) {
    if (!e || !e->fb || e->fb->w <= 0 || e->swipe_h <= 0) return 0;
    if (e->swipe_snapshot_cpu && e->swipe_incoming_cpu &&
        e->swipe_cpu_w == e->fb->w && e->swipe_cpu_h == e->swipe_h) return 1;
    size_t pixels = (size_t)e->fb->w * e->swipe_h;
    uint32_t* snapshot = (uint32_t*)malloc(pixels * sizeof(uint32_t));
    uint32_t* incoming = (uint32_t*)malloc(pixels * sizeof(uint32_t));
    if (!snapshot || !incoming) {
        free(snapshot);
        free(incoming);
        return 0;
    }
    free(e->swipe_snapshot_cpu);
    free(e->swipe_incoming_cpu);
    /* The new buffers hold nothing yet: a viewport resized mid-transition must
     * not blit uninitialized memory as the outgoing page. */
    e->swipe_snapshot_valid = 0;
    e->swipe_snapshot_cpu = snapshot;
    e->swipe_incoming_cpu = incoming;
    e->swipe_cpu_w = e->fb->w;
    e->swipe_cpu_h = e->swipe_h;
    return 1;
}

int cpu_capture_swipe_snapshot(LayerEngine* e) {
    if (!ensure_cpu_swipe_buffers(e)) return 0;
    for (int row = 0; row < e->swipe_h; row++) {
        memcpy(e->swipe_snapshot_cpu + (size_t)row * e->fb->w,
               e->fb->pixels + (size_t)(e->swipe_y + row) * e->fb->w,
               (size_t)e->fb->w * sizeof(uint32_t));
    }
    e->swipe_snapshot_valid = 1;
    e->swipe_snapshot_serial = layer_texture_serial();
    return 1;
}

static void cpu_blit_swipe_row(uint32_t* dst, const uint32_t* src, int w, int offset) {
    int dst_x = offset > 0 ? offset : 0;
    int src_x = offset < 0 ? -offset : 0;
    int count = w - dst_x;
    if (w - src_x < count) count = w - src_x;
    if (count > 0) memcpy(dst + dst_x, src + src_x, (size_t)count * sizeof(uint32_t));
}

/* CPU equivalent of the GLES scissored two-scene draw. The live incoming
 * scene has already been composed at rest in fb; preserve that viewport, then
 * replace only it with translated outgoing/incoming rows. Chrome outside the
 * viewport therefore stays fixed in both backends. */
static int cpu_compose_swipe(LayerEngine* e) {
    int visible = e && (e->swipe_dragging || e->swipe_anim.active ||
                        e->swipe_commit_pending || e->swipe_transition_active);
    if (!visible || !ensure_cpu_swipe_buffers(e)) return 0;
    int w = e->fb->w;
    for (int row = 0; row < e->swipe_h; row++) {
        memcpy(e->swipe_incoming_cpu + (size_t)row * w,
               e->fb->pixels + (size_t)(e->swipe_y + row) * w,
               (size_t)w * sizeof(uint32_t));
    }
    int outgoing_x = (int)lrintf(e->swipe_x);
    int incoming_x = outgoing_x + e->swipe_direction * w;
    for (int row = 0; row < e->swipe_h; row++) {
        uint32_t* dst = e->fb->pixels + (size_t)(e->swipe_y + row) * w;
        const uint32_t* incoming = e->swipe_incoming_cpu + (size_t)row * w;
        for (int x = 0; x < w; x++) dst[x] = 0xffffffffu;
        if (e->swipe_transition_active && e->swipe_snapshot_valid &&
            e->swipe_snapshot_cpu) {
            const uint32_t* outgoing = e->swipe_snapshot_cpu + (size_t)row * w;
            cpu_blit_swipe_row(dst, outgoing, w, outgoing_x);
            cpu_blit_swipe_row(dst, incoming, w, incoming_x);
        } else {
            cpu_blit_swipe_row(dst, incoming, w, outgoing_x);
        }
    }
    e->fb->dirty = 1;
    return 1;
}

void layer_engine_capture_and_composite(LayerEngine* e, int64_t now_ms) {
    if (!e || (!e->count && !layer_swipe_visible(e)) || !ensure_base(e)) return;
    memcpy(e->base, e->fb->pixels, (size_t)e->fb->w * e->fb->h * sizeof(uint32_t));
    e->base_valid = 1;
    if (e->swipe_commit_pending) {
        e->swipe_commit_pending = 0;
        e->swipe_transition_active = 1;
    }
    advance_swipe(e, now_ms);
    layer_advance_model(e, now_ms);
    layer_damage_full(e);
    compose_damage(e, 1);
}

int layer_engine_bake_cards(LayerEngine* e, LayerGLRead gl_read) {
    if (!e || !e->fb || !ensure_base(e)) return 0;
    int w = e->fb->w, h = e->fb->h;
    memcpy(e->base, e->fb->pixels, (size_t)w * h * sizeof(uint32_t));
    e->base_valid = 1;
    int rect[4] = { 0, 0, w, h };
    int n = layer_order(e);
    for (int i = 0; i < n; i++) {
        Layer* l = &e->layers[e->order[i]];
        LayerTexture* t = l->content;
        if (!t || t->pixels || !t->gl_surface_handle || !gl_read || l->w <= 0 || l->h <= 0) {
            composite_layer(e, l, rect);
            continue;
        }
        /* The host's last frame stands in as pixels for this one blend. */
        uint32_t* frame = malloc((size_t)l->w * l->h * sizeof(uint32_t));
        if (frame && gl_read(t->gl_surface_handle, t->serial, frame, l->w, l->h)) {
            t->pixels = frame;
            composite_layer(e, l, rect);
            t->pixels = NULL;
        }
        free(frame);
    }
    e->fb->dirty = 1;
    return 1;
}

int layer_engine_animate_and_composite(LayerEngine* e, int64_t now_ms) {
    if (!e || !e->base_valid) return 0;
    advance_swipe(e, now_ms);
    layer_advance_model(e, now_ms);
    return compose_damage(e, 0);
}
