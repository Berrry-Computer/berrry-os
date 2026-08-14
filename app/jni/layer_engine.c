#include "layer_engine.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <android/log.h>
#include <EGL/egl.h>
#include <GLES2/gl2.h>

#define TAG "VibeLayers"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

#define MAX_LAYERS 64
#define MAX_FRAME_SAMPLES 128
#define KEY_LEN 64
#define HIT_LEN 64
#define OWNER_LEN 256
#define MAX_SWIPE_LINKS 8

typedef struct {
    float from, to;
    int64_t start_ms;
    int duration_ms;
    int ease;
    int active;
} LayerAnim;

typedef struct {
    char owner[OWNER_LEN];
    char route_owner[OWNER_LEN];
    char key[KEY_LEN];
    char hit[HIT_LEN];
    char label[96];
    int w, h, radius, font_size, z, metric, icon, filter;
    uint32_t fill, border, label_color;
    uint32_t content_hash;
    uint32_t* texture;
    GLuint gpu_texture;
    int gpu_dirty;
    int seen_generation;
    float model[5];
    float present[5];
    LayerAnim anim[5];
} Layer;

typedef struct {
    char owner[OWNER_LEN];
    char from_key[KEY_LEN];
    char to_key[KEY_LEN];
    float from_cx, from_cy, to_cx, to_cy, lift;
    float from_scale, to_scale, from_opacity, to_opacity;
    int direction;
    int move_one;
} SwipeLink;

struct LayerEngine {
    FrameBuffer* fb;
    FontRenderer* font;
    Layer layers[MAX_LAYERS];
    int count;
    int generation;
    int in_render;
    int dirty;
    uint32_t* base;
    int base_w, base_h;
    int base_valid;
    int64_t fps_window_start_ms;
    int64_t fps_last_frame_ms;
    int fps_window_frames;
    float fps;
    int fps_label;
    int frame_samples[MAX_FRAME_SAMPLES];
    int frame_sample_count;
    float frame_p95_ms;
    float frame_worst_ms;
    int frame_p95_label;
    int frame_worst_label;
    int metric_count_label;
    ANativeWindow* gpu_window;
    EGLDisplay egl_display;
    EGLSurface egl_surface;
    EGLContext egl_context;
    GLuint gpu_program;
    GLuint gpu_base_texture;
    GLuint gpu_swipe_texture;
    GLint gpu_pos;
    GLint gpu_uv;
    GLint gpu_sampler;
    GLint gpu_opacity;
    GLint gpu_filter;
    GLint gpu_texel;
    int gpu_base_w, gpu_base_h;
    int gpu_ready;
    float swipe_x;
    float swipe_sample_x;
    float swipe_velocity_x;
    int64_t swipe_sample_ms;
    int swipe_has_sample;
    LayerAnim swipe_anim;
    int swipe_dragging;
    int swipe_snapshot_valid;
    int swipe_commit_pending;
    int swipe_transition_active;
    int swipe_direction;
    int swipe_y, swipe_h;
    int swipe_cancel_repaint;
    int repaint_requested;
    int swipe_cleanup_on_render;
    uint32_t* swipe_snapshot_cpu;
    uint32_t* swipe_incoming_cpu;
    int swipe_cpu_w, swipe_cpu_h;
    SwipeLink swipe_links[MAX_SWIPE_LINKS];
    int swipe_link_count;
};

static void advance_swipe(LayerEngine* e, int64_t now_ms);

static void gpu_delete_layer_texture(LayerEngine* e, Layer* l) {
    if (e && e->gpu_ready && l && l->gpu_texture) glDeleteTextures(1, &l->gpu_texture);
    if (l) l->gpu_texture = 0;
}

static uint32_t hash_bytes(uint32_t h, const void* data, size_t n) {
    const unsigned char* p = (const unsigned char*)data;
    while (n--) { h ^= *p++; h *= 16777619u; }
    return h;
}

static uint32_t card_hash(const LayerCardSpec* c) {
    uint32_t h = 2166136261u;
    h = hash_bytes(h, &c->w, sizeof(c->w));
    h = hash_bytes(h, &c->h, sizeof(c->h));
    h = hash_bytes(h, &c->radius, sizeof(c->radius));
    h = hash_bytes(h, &c->font_size, sizeof(c->font_size));
    h = hash_bytes(h, &c->metric, sizeof(c->metric));
    h = hash_bytes(h, &c->icon, sizeof(c->icon));
    h = hash_bytes(h, &c->filter, sizeof(c->filter));
    h = hash_bytes(h, &c->fill, sizeof(c->fill));
    h = hash_bytes(h, &c->border, sizeof(c->border));
    h = hash_bytes(h, &c->label_color, sizeof(c->label_color));
    if (c->label) h = hash_bytes(h, c->label, strlen(c->label));
    return h;
}

static int find_layer(LayerEngine* e, const char* owner, const char* key) {
    for (int i = 0; i < e->count; i++) {
        if (!strcmp(e->layers[i].owner, owner) && !strcmp(e->layers[i].key, key)) return i;
    }
    return -1;
}

static float eased(float t, int ease) {
    if (t <= 0) return 0;
    if (t >= 1) return 1;
    if (ease == LAYER_EASE_IN_OUT) return t * t * (3.0f - 2.0f * t);
    if (ease == LAYER_EASE_SPRING) {
        float v = 1.0f - expf(-6.5f * t) * cosf(10.0f * t);
        return v;
    }
    return t;
}

static int advance_layer(Layer* l, int64_t now_ms) {
    int changed = 0;
    for (int f = 0; f < 5; f++) {
        LayerAnim* a = &l->anim[f];
        if (!a->active) continue;
        float t = a->duration_ms > 0 ? (float)(now_ms - a->start_ms) / a->duration_ms : 1.0f;
        if (t >= 1.0f) {
            l->present[f] = a->to;
            a->active = 0;
        } else {
            l->present[f] = a->from + (a->to - a->from) * eased(t, a->ease);
        }
        changed = 1;
    }
    return changed;
}

static int any_active(const LayerEngine* e) {
    if (e->swipe_dragging || e->swipe_anim.active || e->swipe_commit_pending ||
        e->swipe_transition_active)
        return 1;
    for (int i = 0; i < e->count; i++)
        for (int f = 0; f < 5; f++) if (e->layers[i].anim[f].active) return 1;
    return 0;
}

static void fill_chevron(FrameBuffer* fb, int right, uint32_t color) {
    int cx = fb->w / 2, cy = fb->h / 2;
    int s = fb->w < fb->h ? fb->w : fb->h;
    int r = s / 2;
    int lw = (int)roundf(s / 12.0f);
    if (lw < 2) lw = 2;
    float ihw = lw / 2.0f;
    int vy = (int)floorf(r * 0.8f), hx = (int)floorf(r * 0.45f);
    float x1 = (float)(cx + hx), y1 = (float)(cy - vy);
    float x2 = (float)(cx - hx), y2 = (float)cy;
    float dx = x2 - x1, dy = y2 - y1;
    float len = sqrtf(dx * dx + dy * dy);
    if (len < 1.0f) len = 1.0f;
    float nx = -dy / len * ihw, ny = dx / len * ihw;
    int q[8] = {
        (int)roundf(x1 + nx), (int)roundf(y1 + ny),
        (int)roundf(x2 + nx), (int)roundf(y2 + ny),
        (int)roundf(x2 - nx), (int)roundf(y2 - ny),
        (int)roundf(x1 - nx), (int)roundf(y1 - ny)
    };
    int top[8], bottom[8];
    for (int i = 0; i < 4; i++) {
        int x = q[i * 2], y = q[i * 2 + 1];
        top[i * 2] = right ? 2 * cx - x : x;
        top[i * 2 + 1] = y;
        bottom[i * 2] = top[i * 2];
        bottom[i * 2 + 1] = 2 * cy - y;
    }
    fb_fill_polygon(fb, top, 4, color);
    fb_fill_polygon(fb, bottom, 4, color);
    fb_fill_circle(fb, cx + (right ? hx : -hx), cy,
                   (int)ceilf(ihw), color);
}

static void rebuild_texture(LayerEngine* e, Layer* l) {
    free(l->texture);
    l->texture = (uint32_t*)calloc((size_t)l->w * l->h, sizeof(uint32_t));
    if (!l->texture) return;
    FrameBuffer tex = {0};
    tex.pixels = l->texture; tex.w = l->w; tex.h = l->h;
    if (l->icon == LAYER_ICON_CHEVRON_LEFT ||
        l->icon == LAYER_ICON_CHEVRON_RIGHT) {
        fill_chevron(&tex, l->icon == LAYER_ICON_CHEVRON_RIGHT,
                     l->label_color);
    } else {
        int r = l->radius;
        if (r < 0) r = 0;
        if (r * 2 > l->w) r = l->w / 2;
        if (r * 2 > l->h) r = l->h / 2;
        fb_fill_round_rect(&tex, 0, 0, l->w, l->h, r, l->border);
        if (l->w > 6 && l->h > 6)
            fb_fill_round_rect(&tex, 3, 3, l->w - 6, l->h - 6,
                               r > 3 ? r - 3 : 0, l->fill);
    }
    if (!l->icon && e->font && l->label[0]) {
        float old_size = e->font->current_size;
        font_set_size(e->font, (float)l->font_size);
        TextMetrics m = font_measure_text(e->font, l->label);
        font_render_text(e->font, &tex, l->label,
                         (l->w - m.w) / 2, (l->h - m.h) / 2,
                         l->label_color, 1.0f);
        if (old_size > 0) font_set_size(e->font, old_size);
    }
    l->gpu_dirty = 1;
}

LayerEngine* layer_engine_create(FrameBuffer* fb, FontRenderer* font) {
    LayerEngine* e = (LayerEngine*)calloc(1, sizeof(*e));
    if (!e) return NULL;
    e->fb = fb; e->font = font;
    return e;
}

void layer_engine_destroy(LayerEngine* e) {
    if (!e) return;
    layer_engine_gpu_detach(e);
    for (int i = 0; i < e->count; i++) free(e->layers[i].texture);
    free(e->base);
    free(e->swipe_snapshot_cpu);
    free(e->swipe_incoming_cpu);
    free(e);
}

void layer_engine_begin_render(LayerEngine* e) {
    if (!e) return;
    if (e->swipe_cleanup_on_render) {
        e->swipe_cleanup_on_render = 0;
        e->swipe_transition_active = 0;
        e->swipe_snapshot_valid = 0;
        e->swipe_x = 0;
        e->swipe_link_count = 0;
    }
    e->generation++;
    if (e->generation <= 0) e->generation = 1;
    e->in_render = 1;
}

void layer_engine_end_render(LayerEngine* e) {
    if (!e) return;
    for (int i = e->count - 1; i >= 0; i--) {
        if (e->layers[i].seen_generation == e->generation) continue;
        gpu_delete_layer_texture(e, &e->layers[i]);
        free(e->layers[i].texture);
        if (i + 1 < e->count) memmove(&e->layers[i], &e->layers[i + 1],
                                      (size_t)(e->count - i - 1) * sizeof(Layer));
        e->count--;
        e->dirty = 1;
    }
    e->in_render = 0;
    if (!e->count) {
        /* This was a full JS render, so the framebuffer already contains the
         * layer-free result. No follow-up native clear frame is required. */
        e->base_valid = 0;
        e->dirty = 0;
    }
}

int layer_engine_card(LayerEngine* e, const char* owner, const char* key,
                      const LayerCardSpec* c, const LayerTarget* initial) {
    if (!e || !owner || !key || !*key || !c || c->w <= 0 || c->h <= 0) return 0;
    int idx = find_layer(e, owner, key);
    int created = idx < 0;
    if (created) {
        if (e->count >= MAX_LAYERS) return 0;
        idx = e->count++;
        memset(&e->layers[idx], 0, sizeof(Layer));
        snprintf(e->layers[idx].owner, OWNER_LEN, "%s", owner);
        snprintf(e->layers[idx].key, KEY_LEN, "%s", key);
        e->layers[idx].model[2] = e->layers[idx].present[2] = 1.0f;
        e->layers[idx].model[4] = e->layers[idx].present[4] = 1.0f;
    }
    Layer* l = &e->layers[idx];
    l->seen_generation = e->generation;
    snprintf(l->hit, sizeof(l->hit), "%s", c->hit ? c->hit : "");
    snprintf(l->route_owner, sizeof(l->route_owner), "%s",
             c->route_owner ? c->route_owner : "");
    l->z = c->z;
    uint32_t h = card_hash(c);
    if (created || h != l->content_hash) {
        l->w = c->w; l->h = c->h; l->radius = c->radius;
        l->font_size = c->font_size > 0 ? c->font_size : 24;
        l->metric = c->metric; l->icon = c->icon; l->filter = c->filter;
        l->fill = c->fill; l->border = c->border; l->label_color = c->label_color;
        snprintf(l->label, sizeof(l->label), "%s", c->label ? c->label : "");
        if (l->metric == LAYER_METRIC_FPS && e->fps_label > 0)
            snprintf(l->label, sizeof(l->label), "%d FPS", e->fps_label);
        else if (l->metric == LAYER_METRIC_PERF && e->fps_label > 0)
            snprintf(l->label, sizeof(l->label), "%dL  %d FPS  P95 %dms",
                     e->count, e->fps_label, e->frame_p95_label);
        l->content_hash = h;
        rebuild_texture(e, l);
        e->dirty = 1;
    }
    if (created && initial) {
        float vals[5] = { initial->cx, initial->cy, initial->scale,
                          initial->rotation, initial->opacity };
        for (int f = 0; f < 5; f++) {
            if (initial->mask & (1u << f)) l->model[f] = l->present[f] = vals[f];
        }
    }
    return 1;
}

int layer_engine_to(LayerEngine* e, const char* owner, const char* key,
                    const LayerTarget* t, int64_t now_ms) {
    if (!e || !t) return 0;
    int idx = find_layer(e, owner ? owner : "", key ? key : "");
    if (idx < 0) return 0;
    Layer* l = &e->layers[idx];
    advance_layer(l, now_ms);
    float vals[5] = { t->cx, t->cy, t->scale, t->rotation, t->opacity };
    for (int f = 0; f < 5; f++) {
        if (!(t->mask & (1u << f))) continue;
        l->model[f] = vals[f];
        LayerAnim* a = &l->anim[f];
        if (t->duration_ms <= 0) {
            l->present[f] = vals[f]; a->active = 0;
        } else {
            a->from = l->present[f]; a->to = vals[f]; a->start_ms = now_ms;
            a->duration_ms = t->duration_ms; a->ease = t->ease; a->active = 1;
        }
    }
    e->dirty = 1;
    return 1;
}

void layer_engine_clear_owner(LayerEngine* e, const char* owner) {
    if (!e) return;
    for (int i = e->count - 1; i >= 0; i--) {
        if (owner && strcmp(e->layers[i].owner, owner)) continue;
        free(e->layers[i].texture);
        gpu_delete_layer_texture(e, &e->layers[i]);
        if (i + 1 < e->count) memmove(&e->layers[i], &e->layers[i + 1],
                                      (size_t)(e->count - i - 1) * sizeof(Layer));
        e->count--; e->dirty = 1;
    }
    /* Keep base_valid when the last layer is removed outside a full render:
     * the next native-only frame must restore that background to erase it. */
    /* The swipe viewport is a scene-level operation, not a layer owned by one
     * widget. Any owner teardown can invalidate its live scene, so cancel it
     * unconditionally instead of letting a captured page leak into the next
     * screen while unrelated chrome layers keep e->count nonzero. */
    e->swipe_x = 0;
    e->swipe_sample_x = 0;
    e->swipe_velocity_x = 0;
    e->swipe_sample_ms = 0;
    e->swipe_has_sample = 0;
    e->swipe_anim.active = 0;
    e->swipe_dragging = 0;
    e->swipe_commit_pending = 0;
    e->swipe_transition_active = 0;
    e->swipe_snapshot_valid = 0;
    e->swipe_y = e->swipe_h = 0;
    e->swipe_cancel_repaint = 0;
    e->repaint_requested = 0;
    e->swipe_cleanup_on_render = 0;
    e->swipe_link_count = 0;
}

/* Drop a subset of one widget's retained nodes without disturbing a captured
 * page-swipe snapshot. A heavy outgoing scene can release its body textures
 * after reveal(), leaving capacity for the incoming page while the snapshot
 * continues to represent those pixels through settle or cancellation. */
int layer_engine_discard_prefix(LayerEngine* e, const char* owner,
                                const char* prefix) {
    if (!e || !owner || !prefix || !*prefix) return 0;
    size_t prefix_len = strlen(prefix);
    int removed = 0;
    for (int i = e->count - 1; i >= 0; i--) {
        Layer* l = &e->layers[i];
        if (strcmp(l->owner, owner) || strncmp(l->key, prefix, prefix_len)) continue;
        gpu_delete_layer_texture(e, l);
        free(l->texture);
        if (i + 1 < e->count) memmove(&e->layers[i], &e->layers[i + 1],
                                      (size_t)(e->count - i - 1) * sizeof(Layer));
        e->count--;
        removed++;
    }
    if (removed) e->dirty = 1;
    return removed;
}

int layer_engine_needs_frame(const LayerEngine* e) {
    return e && (e->dirty || any_active(e));
}

static int ensure_base(LayerEngine* e) {
    if (!e || !e->fb || !e->fb->pixels || e->fb->w <= 0 || e->fb->h <= 0) return 0;
    if (e->base && e->base_w == e->fb->w && e->base_h == e->fb->h) return 1;
    free(e->base);
    e->base = (uint32_t*)malloc((size_t)e->fb->w * e->fb->h * sizeof(uint32_t));
    e->base_w = e->fb->w; e->base_h = e->fb->h; e->base_valid = 0;
    return e->base != NULL;
}

void layer_engine_restore_base(LayerEngine* e) {
    if (!e || !ensure_base(e) || !e->base_valid) return;
    memcpy(e->fb->pixels, e->base, (size_t)e->fb->w * e->fb->h * sizeof(uint32_t));
}

static int layer_order(const LayerEngine* e, int* out) {
    int n = e->count;
    for (int i = 0; i < n; i++) {
        int j = i;
        while (j > 0 && e->layers[out[j - 1]].z > e->layers[i].z) {
            out[j] = out[j - 1]; j--;
        }
        out[j] = i;
    }
    return n;
}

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

static void composite_layer(LayerEngine* e, Layer* l) {
    if (!l->texture || l->present[2] <= .001f || l->present[4] <= .001f) return;
    float cx = l->present[0], cy = l->present[1], scale = l->present[2];
    float angle = l->present[3] * (float)M_PI / 180.0f;
    float c = cosf(angle), s = sinf(angle);
    float hx = l->w * scale * .5f, hy = l->h * scale * .5f;
    float ax = fabsf(c) * hx + fabsf(s) * hy;
    float ay = fabsf(s) * hx + fabsf(c) * hy;
    int x0 = (int)floorf(cx - ax), x1 = (int)ceilf(cx + ax);
    int y0 = (int)floorf(cy - ay), y1 = (int)ceilf(cy + ay);
    if (x0 < 0) x0 = 0; if (y0 < 0) y0 = 0;
    if (x1 > e->fb->w) x1 = e->fb->w; if (y1 > e->fb->h) y1 = e->fb->h;
    for (int y = y0; y < y1; y++) for (int x = x0; x < x1; x++) {
        float dx = x + .5f - cx, dy = y + .5f - cy;
        float lx = (c * dx + s * dy) / scale + l->w * .5f;
        float ly = (-s * dx + c * dy) / scale + l->h * .5f;
        int sx = (int)lx, sy = (int)ly;
        if (sx >= 0 && sx < l->w && sy >= 0 && sy < l->h)
            blend(&e->fb->pixels[y * e->fb->w + x], l->texture[sy * l->w + sx], l->present[4]);
    }
}

/* Sample the frames the layer compositor actually produces. A long idle gap
 * starts a fresh window instead of reporting the event-driven renderer as
 * near-zero FPS. Metric layers rebuild their tiny cached texture only when the
 * rounded value changes; JavaScript never polls and never drives this meter. */
static int sample_fps(LayerEngine* e, int64_t now_ms) {
    int64_t interval = e->fps_last_frame_ms ? now_ms - e->fps_last_frame_ms : 0;
    if (interval > 500) {
        e->fps_window_start_ms = now_ms;
        e->fps_window_frames = 0;
        e->frame_sample_count = 0;
        interval = 0;
    }
    if (interval > 0 && e->frame_sample_count < MAX_FRAME_SAMPLES)
        e->frame_samples[e->frame_sample_count++] = (int)interval;
    e->fps_last_frame_ms = now_ms;
    if (!e->fps_window_start_ms) e->fps_window_start_ms = now_ms;
    e->fps_window_frames++;
    int64_t elapsed = now_ms - e->fps_window_start_ms;
    if (elapsed < 500) return 0;

    int ordered[MAX_FRAME_SAMPLES];
    int sample_count = e->frame_sample_count;
    /* These are actual intervals since fps_window_start_ms. The first window
     * begins without one, while every reset leaves the current frame as the
     * next window's boundary. Using frame count minus one therefore
     * under-reports all later windows. */
    e->fps = elapsed > 0 ? (float)sample_count * 1000.0f / (float)elapsed : 0.0f;
    if (sample_count > 0) {
        memcpy(ordered, e->frame_samples, (size_t)sample_count * sizeof(int));
        for (int i = 1; i < sample_count; i++) {
            int value = ordered[i], j = i - 1;
            while (j >= 0 && ordered[j] > value) {
                ordered[j + 1] = ordered[j];
                j--;
            }
            ordered[j + 1] = value;
        }
        int p95_i = (sample_count * 95 + 99) / 100 - 1;
        if (p95_i < 0) p95_i = 0;
        if (p95_i >= sample_count) p95_i = sample_count - 1;
        e->frame_p95_ms = (float)ordered[p95_i];
        e->frame_worst_ms = (float)ordered[sample_count - 1];
    }
    e->fps_window_start_ms = now_ms;
    e->fps_window_frames = 0;
    e->frame_sample_count = 0;
    int rounded = (int)floorf(e->fps + 0.5f);
    int p95_rounded = (int)floorf(e->frame_p95_ms + 0.5f);
    int worst_rounded = (int)floorf(e->frame_worst_ms + 0.5f);
    if (rounded == e->fps_label && p95_rounded == e->frame_p95_label &&
        worst_rounded == e->frame_worst_label && e->count == e->metric_count_label)
        return 0;
    e->fps_label = rounded;
    e->frame_p95_label = p95_rounded;
    e->frame_worst_label = worst_rounded;
    e->metric_count_label = e->count;

    int changed = 0;
    for (int i = 0; i < e->count; i++) {
        Layer* l = &e->layers[i];
        if (l->metric == LAYER_METRIC_FPS)
            snprintf(l->label, sizeof(l->label), "%d FPS", rounded);
        else if (l->metric == LAYER_METRIC_PERF)
            snprintf(l->label, sizeof(l->label), "%dL  %d FPS  P95 %dms",
                     e->count, rounded, p95_rounded);
        else continue;
        rebuild_texture(e, l);
        changed = 1;
    }
    return changed;
}

static int advance_and_composite(LayerEngine* e, int64_t now_ms) {
    int changed = e->dirty | sample_fps(e, now_ms);
    for (int i = 0; i < e->count; i++) changed |= advance_layer(&e->layers[i], now_ms);
    int order[MAX_LAYERS] = {0};
    int n = layer_order(e, order);
    for (int i = 0; i < n; i++) composite_layer(e, &e->layers[order[i]]);
    e->dirty = 0;
    if (changed) e->fb->dirty = 1;
    return changed;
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
    e->swipe_snapshot_cpu = snapshot;
    e->swipe_incoming_cpu = incoming;
    e->swipe_cpu_w = e->fb->w;
    e->swipe_cpu_h = e->swipe_h;
    return 1;
}

static int cpu_capture_swipe_snapshot(LayerEngine* e) {
    if (!ensure_cpu_swipe_buffers(e)) return 0;
    for (int row = 0; row < e->swipe_h; row++) {
        memcpy(e->swipe_snapshot_cpu + (size_t)row * e->fb->w,
               e->fb->pixels + (size_t)(e->swipe_y + row) * e->fb->w,
               (size_t)e->fb->w * sizeof(uint32_t));
    }
    e->swipe_snapshot_valid = 1;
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
    if (!e || !e->count || !ensure_base(e)) return;
    memcpy(e->base, e->fb->pixels, (size_t)e->fb->w * e->fb->h * sizeof(uint32_t));
    e->base_valid = 1;
    if (e->swipe_commit_pending) {
        e->swipe_commit_pending = 0;
        e->swipe_transition_active = 1;
    }
    advance_swipe(e, now_ms);
    advance_and_composite(e, now_ms);
    cpu_compose_swipe(e);
}

int layer_engine_animate_and_composite(LayerEngine* e, int64_t now_ms) {
    if (!e || !e->base_valid) return 0;
    layer_engine_restore_base(e);
    if (!e->count) {
        int changed = e->dirty;
        e->dirty = 0;
        advance_swipe(e, now_ms);
        changed |= cpu_compose_swipe(e);
        if (changed) e->fb->dirty = 1;
        return changed;
    }
    advance_swipe(e, now_ms);
    int changed = advance_and_composite(e, now_ms);
    changed |= cpu_compose_swipe(e);
    return changed;
}

static int point_in_layer(const Layer* l, int x, int y) {
    if (!l->hit[0] || l->present[2] <= .001f || l->present[4] <= .02f) return 0;
    float angle = l->present[3] * (float)M_PI / 180.0f;
    float c = cosf(angle), s = sinf(angle), scale = l->present[2];
    float dx = x - l->present[0], dy = y - l->present[1];
    float lx = (c * dx + s * dy) / scale + l->w * .5f;
    float ly = (-s * dx + c * dy) / scale + l->h * .5f;
    return lx >= 0 && lx < l->w && ly >= 0 && ly < l->h;
}

int layer_engine_hit_test(LayerEngine* e, int x, int y, char* hit, size_t hit_size,
                          char* owner, size_t owner_size) {
    if (!e) return 0;
    int best = -1;
    for (int i = 0; i < e->count; i++)
        if (point_in_layer(&e->layers[i], x, y) &&
            (best < 0 || e->layers[i].z >= e->layers[best].z)) best = i;
    if (best < 0) return 0;
    snprintf(hit, hit_size, "%s", e->layers[best].hit);
    snprintf(owner, owner_size, "%s", e->layers[best].route_owner);
    return 1;
}

int layer_engine_present(LayerEngine* e, const char* owner, const char* key, LayerTarget* out) {
    if (!e || !out) return 0;
    int i = find_layer(e, owner ? owner : "", key ? key : "");
    if (i < 0) return 0;
    out->cx = e->layers[i].present[0]; out->cy = e->layers[i].present[1];
    out->scale = e->layers[i].present[2]; out->rotation = e->layers[i].present[3];
    out->opacity = e->layers[i].present[4]; out->mask = 31;
    return 1;
}

int layer_engine_count(const LayerEngine* e) { return e ? e->count : 0; }

float layer_engine_fps(const LayerEngine* e) { return e ? e->fps : 0.0f; }

float layer_engine_p95_ms(const LayerEngine* e) { return e ? e->frame_p95_ms : 0.0f; }

float layer_engine_worst_ms(const LayerEngine* e) { return e ? e->frame_worst_ms : 0.0f; }

int layer_engine_capacity(void) { return MAX_LAYERS; }

static GLuint compile_shader(GLenum type, const char* source) {
    GLuint shader = glCreateShader(type);
    glShaderSource(shader, 1, &source, NULL);
    glCompileShader(shader);
    GLint ok = 0;
    glGetShaderiv(shader, GL_COMPILE_STATUS, &ok);
    if (!ok) {
        char log[512] = {0};
        glGetShaderInfoLog(shader, sizeof(log), NULL, log);
        LOGE("GL shader compile failed: %s", log);
        glDeleteShader(shader);
        return 0;
    }
    return shader;
}

static int create_gpu_program(LayerEngine* e) {
    static const char* vertex_source =
        "attribute vec2 a_pos;\n"
        "attribute vec2 a_uv;\n"
        "varying vec2 v_uv;\n"
        "void main(){ v_uv=a_uv; gl_Position=vec4(a_pos,0.0,1.0); }\n";
    static const char* fragment_source =
        "precision mediump float;\n"
        "uniform sampler2D u_tex;\n"
        "uniform float u_opacity;\n"
        "uniform float u_filter;\n"
        "uniform vec2 u_texel;\n"
        "varying vec2 v_uv;\n"
        "void main(){\n"
        " vec4 c=texture2D(u_tex,v_uv);\n"
        " if(u_filter>0.5){\n"
        "  c=vec4(0.0);\n"
        "  for(int iy=-2;iy<=2;iy++){\n"
        "   for(int ix=-2;ix<=2;ix++){\n"
        "    c+=texture2D(u_tex,v_uv+vec2(float(ix),float(iy))*u_texel*1.5)*0.04;\n"
        "   }\n"
        "  }\n"
        " }\n"
        " gl_FragColor=vec4(c.rgb,c.a*u_opacity);\n"
        "}\n";
    GLuint vs = compile_shader(GL_VERTEX_SHADER, vertex_source);
    GLuint fs = compile_shader(GL_FRAGMENT_SHADER, fragment_source);
    if (!vs || !fs) { if (vs) glDeleteShader(vs); if (fs) glDeleteShader(fs); return 0; }
    e->gpu_program = glCreateProgram();
    glAttachShader(e->gpu_program, vs);
    glAttachShader(e->gpu_program, fs);
    glLinkProgram(e->gpu_program);
    glDeleteShader(vs); glDeleteShader(fs);
    GLint ok = 0;
    glGetProgramiv(e->gpu_program, GL_LINK_STATUS, &ok);
    if (!ok) {
        char log[512] = {0};
        glGetProgramInfoLog(e->gpu_program, sizeof(log), NULL, log);
        LOGE("GL program link failed: %s", log);
        glDeleteProgram(e->gpu_program); e->gpu_program = 0;
        return 0;
    }
    e->gpu_pos = glGetAttribLocation(e->gpu_program, "a_pos");
    e->gpu_uv = glGetAttribLocation(e->gpu_program, "a_uv");
    e->gpu_sampler = glGetUniformLocation(e->gpu_program, "u_tex");
    e->gpu_opacity = glGetUniformLocation(e->gpu_program, "u_opacity");
    e->gpu_filter = glGetUniformLocation(e->gpu_program, "u_filter");
    e->gpu_texel = glGetUniformLocation(e->gpu_program, "u_texel");
    return 1;
}

void layer_engine_gpu_detach(LayerEngine* e) {
    if (!e) return;
    if (e->egl_display != EGL_NO_DISPLAY) {
        eglMakeCurrent(e->egl_display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
        if (e->egl_context != EGL_NO_CONTEXT) {
            /* Make it current once more while deleting objects. Some drivers
             * tolerate deletes after unbind, but GLES does not promise it. */
            if (e->egl_surface != EGL_NO_SURFACE)
                eglMakeCurrent(e->egl_display, e->egl_surface, e->egl_surface, e->egl_context);
            for (int i = 0; i < e->count; i++) {
                if (e->layers[i].gpu_texture) glDeleteTextures(1, &e->layers[i].gpu_texture);
                e->layers[i].gpu_texture = 0;
                e->layers[i].gpu_dirty = 1;
            }
            if (e->gpu_base_texture) glDeleteTextures(1, &e->gpu_base_texture);
            if (e->gpu_swipe_texture) glDeleteTextures(1, &e->gpu_swipe_texture);
            if (e->gpu_program) glDeleteProgram(e->gpu_program);
            eglMakeCurrent(e->egl_display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
        }
        if (e->egl_surface != EGL_NO_SURFACE) eglDestroySurface(e->egl_display, e->egl_surface);
        if (e->egl_context != EGL_NO_CONTEXT) eglDestroyContext(e->egl_display, e->egl_context);
        eglTerminate(e->egl_display);
    }
    e->gpu_window = NULL;
    e->egl_display = EGL_NO_DISPLAY;
    e->egl_surface = EGL_NO_SURFACE;
    e->egl_context = EGL_NO_CONTEXT;
    e->gpu_program = 0;
    e->gpu_base_texture = 0;
    e->gpu_swipe_texture = 0;
    e->gpu_base_w = e->gpu_base_h = 0;
    e->gpu_ready = 0;
    e->swipe_x = 0;
    e->swipe_sample_x = 0;
    e->swipe_velocity_x = 0;
    e->swipe_sample_ms = 0;
    e->swipe_has_sample = 0;
    e->swipe_anim.active = 0;
    e->swipe_dragging = 0;
    e->swipe_snapshot_valid = 0;
    e->swipe_commit_pending = 0;
    e->swipe_transition_active = 0;
    e->swipe_y = e->swipe_h = 0;
    e->swipe_cancel_repaint = 0;
    e->repaint_requested = 0;
    e->swipe_cleanup_on_render = 0;
    e->swipe_link_count = 0;
}

int layer_engine_gpu_attach(LayerEngine* e, ANativeWindow* window) {
    if (!e || !window) return 0;
    if (e->gpu_ready && e->gpu_window == window) return 1;
    layer_engine_gpu_detach(e);
    e->egl_display = eglGetDisplay(EGL_DEFAULT_DISPLAY);
    if (e->egl_display == EGL_NO_DISPLAY || !eglInitialize(e->egl_display, NULL, NULL)) goto fail;
    const EGLint config_attrs[] = {
        EGL_SURFACE_TYPE, EGL_WINDOW_BIT,
        EGL_RENDERABLE_TYPE, EGL_OPENGL_ES2_BIT,
        EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8, EGL_ALPHA_SIZE, 8,
        EGL_NONE
    };
    EGLConfig config = NULL;
    EGLint count = 0;
    if (!eglChooseConfig(e->egl_display, config_attrs, &config, 1, &count) || count < 1) goto fail;
    const EGLint context_attrs[] = { EGL_CONTEXT_CLIENT_VERSION, 2, EGL_NONE };
    e->egl_context = eglCreateContext(e->egl_display, config, EGL_NO_CONTEXT, context_attrs);
    if (e->egl_context == EGL_NO_CONTEXT) goto fail;
    e->egl_surface = eglCreateWindowSurface(e->egl_display, config, window, NULL);
    if (e->egl_surface == EGL_NO_SURFACE) goto fail;
    if (!eglMakeCurrent(e->egl_display, e->egl_surface, e->egl_surface, e->egl_context)) goto fail;
    if (!create_gpu_program(e)) goto fail;
    glGenTextures(1, &e->gpu_base_texture);
    if (!e->gpu_base_texture) goto fail;
    e->gpu_window = window;
    e->gpu_ready = 1;
    eglSwapInterval(e->egl_display, 1);
    for (int i = 0; i < e->count; i++) e->layers[i].gpu_dirty = 1;
    LOGI("GPU compositor ready: GLES %s", glGetString(GL_VERSION));
    return 1;
fail:
    LOGE("GPU compositor unavailable (EGL 0x%x), using software", eglGetError());
    layer_engine_gpu_detach(e);
    return 0;
}

int layer_engine_gpu_ready(const LayerEngine* e) { return e && e->gpu_ready; }

static int upload_base(LayerEngine* e) {
    if (!e || !e->gpu_ready || !e->fb || !e->fb->pixels) return 0;
    glBindTexture(GL_TEXTURE_2D, e->gpu_base_texture);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
    glPixelStorei(GL_UNPACK_ALIGNMENT, 4);
    glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, e->fb->w, e->fb->h, 0,
                 GL_RGBA, GL_UNSIGNED_BYTE, e->fb->pixels);
    e->gpu_base_w = e->fb->w; e->gpu_base_h = e->fb->h;
    return glGetError() == GL_NO_ERROR;
}

static int upload_layer(Layer* l) {
    if (!l || !l->texture) return 0;
    if (!l->gpu_texture) glGenTextures(1, &l->gpu_texture);
    glBindTexture(GL_TEXTURE_2D, l->gpu_texture);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
    glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, l->w, l->h, 0,
                 GL_RGBA, GL_UNSIGNED_BYTE, l->texture);
    l->gpu_dirty = 0;
    return glGetError() == GL_NO_ERROR;
}

static void draw_texture_uv(LayerEngine* e, GLuint texture, const GLfloat pos[8],
                            const GLfloat uv[8], float opacity, int blend,
                            int filter, int texture_w, int texture_h) {
    if (blend) {
        glEnable(GL_BLEND);
        glBlendFunc(GL_SRC_ALPHA, GL_ONE_MINUS_SRC_ALPHA);
    } else glDisable(GL_BLEND);
    glBindTexture(GL_TEXTURE_2D, texture);
    glUniform1f(e->gpu_opacity, opacity);
    glUniform1f(e->gpu_filter, filter == LAYER_FILTER_BLUR ? 1.0f : 0.0f);
    glUniform2f(e->gpu_texel,
                texture_w > 0 ? 1.0f / texture_w : 0.0f,
                texture_h > 0 ? 1.0f / texture_h : 0.0f);
    glVertexAttribPointer((GLuint)e->gpu_pos, 2, GL_FLOAT, GL_FALSE, 0, pos);
    glVertexAttribPointer((GLuint)e->gpu_uv, 2, GL_FLOAT, GL_FALSE, 0, uv);
    glDrawArrays(GL_TRIANGLE_STRIP, 0, 4);
}

static void draw_texture(LayerEngine* e, GLuint texture, const GLfloat pos[8],
                         float opacity, int blend) {
    static const GLfloat uv[8] = { 0,0, 0,1, 1,0, 1,1 };
    draw_texture_uv(e, texture, pos, uv, opacity, blend,
                    LAYER_FILTER_NONE, 0, 0);
}

static void full_scene_vertices(const LayerEngine* e, float offset_x, GLfloat out[8]) {
    float dx = offset_x * 2.0f / e->fb->w;
    const GLfloat p[8] = { -1,1, -1,-1, 1,1, 1,-1 };
    for (int i = 0; i < 4; i++) {
        out[i * 2] = p[i * 2] + dx;
        out[i * 2 + 1] = p[i * 2 + 1];
    }
}

static void layer_vertices(const LayerEngine* e, const Layer* l, float offset_x,
                           GLfloat out[8]) {
    float angle = l->present[3] * (float)M_PI / 180.0f;
    float c = cosf(angle), s = sinf(angle), scale = l->present[2];
    const float local[8] = {
        -l->w*.5f, -l->h*.5f, -l->w*.5f, l->h*.5f,
         l->w*.5f, -l->h*.5f,  l->w*.5f, l->h*.5f
    };
    for (int i = 0; i < 4; i++) {
        float lx = local[i*2] * scale, ly = local[i*2+1] * scale;
        float x = l->present[0] + offset_x + c*lx - s*ly;
        float y = l->present[1] + s*lx + c*ly;
        out[i*2] = x * 2.0f / e->fb->w - 1.0f;
        out[i*2+1] = 1.0f - y * 2.0f / e->fb->h;
    }
}

static int gpu_prepare_draw(LayerEngine* e) {
    if (!e || !e->gpu_ready) return 0;
    if (!eglMakeCurrent(e->egl_display, e->egl_surface, e->egl_surface, e->egl_context))
        return 0;
    glViewport(0, 0, e->fb->w, e->fb->h);
    glUseProgram(e->gpu_program);
    glActiveTexture(GL_TEXTURE0);
    glUniform1i(e->gpu_sampler, 0);
    glEnableVertexAttribArray((GLuint)e->gpu_pos);
    glEnableVertexAttribArray((GLuint)e->gpu_uv);
    return 1;
}

static void gpu_draw_scene(LayerEngine* e, float offset_x, int include_layers,
                           int clear) {
    if (clear) {
        glClearColor(1, 1, 1, 1);
        glClear(GL_COLOR_BUFFER_BIT);
    }
    GLfloat base_pos[8];
    full_scene_vertices(e, offset_x, base_pos);
    draw_texture(e, e->gpu_base_texture, base_pos, 1.0f, 0);
    if (include_layers) {
        int order[MAX_LAYERS] = {0};
        int n = layer_order(e, order);
        for (int oi = 0; oi < n; oi++) {
            Layer* l = &e->layers[order[oi]];
            if (l->present[2] <= .001f || l->present[4] <= .001f) continue;
            if ((l->gpu_dirty || !l->gpu_texture) && !upload_layer(l)) continue;
            GLfloat pos[8];
            layer_vertices(e, l, offset_x, pos);
            static const GLfloat layer_uv[8] = { 0,0, 0,1, 1,0, 1,1 };
            draw_texture_uv(e, l->gpu_texture, pos, layer_uv,
                            l->present[4], 1, l->filter, l->w, l->h);
        }
    }
}

static void gpu_finish_draw(LayerEngine* e) {
    glDisableVertexAttribArray((GLuint)e->gpu_pos);
    glDisableVertexAttribArray((GLuint)e->gpu_uv);
}

static int gpu_capture_swipe_snapshot(LayerEngine* e) {
    if (!gpu_prepare_draw(e) || !e->gpu_base_texture) return 0;
    gpu_draw_scene(e, 0, 1, 1);
    if (!e->gpu_swipe_texture) glGenTextures(1, &e->gpu_swipe_texture);
    glBindTexture(GL_TEXTURE_2D, e->gpu_swipe_texture);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
    /* Drain stale errors without risking an unbounded loop on a lost context. */
    for (int i = 0; i < 8 && glGetError() != GL_NO_ERROR; i++) {}
    glCopyTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, 0, 0, e->fb->w, e->fb->h, 0);
    gpu_finish_draw(e);
    e->swipe_snapshot_valid = glGetError() == GL_NO_ERROR;
    return e->swipe_snapshot_valid;
}

static int gpu_draw(LayerEngine* e, int include_layers) {
    if (!gpu_prepare_draw(e)) return 0;
    int swipe_visible = e->swipe_dragging || e->swipe_anim.active ||
                        e->swipe_commit_pending || e->swipe_transition_active;
    if (swipe_visible) {
        /* Chrome is always drawn from the live scene at rest. Only the page
         * viewport below the header and above the pager is replaced by the
         * interactive pair. GL scissor uses a bottom-left origin. */
        gpu_draw_scene(e, 0, include_layers, 1);
        int sy = e->fb->h - (e->swipe_y + e->swipe_h);
        if (sy < 0) sy = 0;
        int sh = e->swipe_h;
        if (e->swipe_y < 0) sh += e->swipe_y;
        if (sy + sh > e->fb->h) sh = e->fb->h - sy;
        if (sh < 0) sh = 0;
        glEnable(GL_SCISSOR_TEST);
        glScissor(0, sy, e->fb->w, sh);
        glClearColor(1, 1, 1, 1);
        glClear(GL_COLOR_BUFFER_BIT);
    }
    if (e->swipe_transition_active && e->swipe_snapshot_valid) {
        GLfloat old_pos[8];
        full_scene_vertices(e, e->swipe_x, old_pos);
        /* glCopyTexImage2D stores framebuffer row zero at texture v=0, while
         * CPU-uploaded textures store the visual top there. Flip only the
         * copied outgoing scene when drawing it back. */
        static const GLfloat copied_uv[8] = { 0,1, 0,0, 1,1, 1,0 };
        draw_texture_uv(e, e->gpu_swipe_texture, old_pos, copied_uv, 1.0f, 0,
                        LAYER_FILTER_NONE, 0, 0);
        float incoming_x = e->swipe_x + e->swipe_direction * e->fb->w;
        gpu_draw_scene(e, incoming_x, include_layers, 0);
    } else if (swipe_visible) {
        gpu_draw_scene(e, e->swipe_x, include_layers, 0);
    } else {
        gpu_draw_scene(e, e->swipe_x, include_layers, 1);
    }
    if (swipe_visible) glDisable(GL_SCISSOR_TEST);
    gpu_finish_draw(e);
    if (!eglSwapBuffers(e->egl_display, e->egl_surface)) return 0;
    e->fb->dirty = 0;
    return 1;
}

static void apply_swipe_header(LayerEngine* e, float progress) {
    if (!e || e->swipe_link_count <= 0) return;
    if (progress < 0) progress = 0;
    if (progress > 1) progress = 1;
    for (int i = 0; i < e->swipe_link_count; i++) {
        SwipeLink* link = &e->swipe_links[i];
        if (link->move_one) {
            int layer_i = find_layer(e, link->owner, link->to_key);
            if (layer_i < 0) continue;
            Layer* layer = &e->layers[layer_i];
            layer->anim[0].active = layer->anim[1].active = 0;
            layer->anim[2].active = layer->anim[4].active = 0;
            layer->present[0] = link->from_cx +
                                (link->to_cx - link->from_cx) * progress;
            layer->present[1] = link->from_cy +
                                (link->to_cy - link->from_cy) * progress;
            layer->present[2] = link->from_scale +
                                (link->to_scale - link->from_scale) * progress;
            layer->present[4] = link->from_opacity +
                                (link->to_opacity - link->from_opacity) * progress;
            continue;
        }
        int from_i = find_layer(e, link->owner, link->from_key);
        int to_i = find_layer(e, link->owner, link->to_key);
        if (from_i < 0 || to_i < 0) continue;
        Layer* from = &e->layers[from_i];
        Layer* to = &e->layers[to_i];
        from->anim[1].active = from->anim[4].active = 0;
        to->anim[1].active = to->anim[4].active = 0;
        from->present[1] = link->from_cy - link->lift * link->direction * progress;
        from->present[4] = 1.0f - progress;
        to->present[1] = link->to_cy + link->lift * link->direction * (1.0f - progress);
        to->present[4] = progress;
    }
    e->dirty = 1;
}

static void apply_swipe_header_at_x(LayerEngine* e) {
    float w = e && e->fb ? (float)e->fb->w : 0.0f;
    apply_swipe_header(e, w > 0 ? fabsf(e->swipe_x) / w : 0.0f);
}

static void advance_swipe(LayerEngine* e, int64_t now_ms) {
    if (e->swipe_dragging && e->swipe_has_sample) {
        /* Input callbacks and display frames are independent clocks. Project
         * the latest timestamped sample to the frame being drawn instead of
         * holding one raw coordinate until the next callback. Four ms covers
         * part of the upcoming scanout; the 12ms/6%-screen bounds prevent a
         * delayed callback or noisy velocity from running away from the finger. */
        int64_t age_ms = now_ms - e->swipe_sample_ms;
        float lead_ms = 0.0f;
        if (age_ms >= 0 && age_ms <= 40) {
            lead_ms = (float)age_ms + 4.0f;
            if (lead_ms > 12.0f) lead_ms = 12.0f;
        }
        float prediction = e->swipe_velocity_x * lead_ms;
        float max_prediction = e->fb ? e->fb->w * 0.06f : 0.0f;
        if (prediction < -max_prediction) prediction = -max_prediction;
        if (prediction > max_prediction) prediction = max_prediction;
        float x = e->swipe_sample_x + prediction;
        float limit = e->fb ? (float)e->fb->w : 0.0f;
        if (x < -limit) x = -limit;
        if (x > limit) x = limit;
        e->swipe_x = x;
        apply_swipe_header_at_x(e);
        return;
    }
    if (!e->swipe_anim.active) return;
    float t = e->swipe_anim.duration_ms > 0
            ? (float)(now_ms - e->swipe_anim.start_ms) / e->swipe_anim.duration_ms : 1.0f;
    if (t >= 1.0f) {
        e->swipe_x = e->swipe_anim.to;
        apply_swipe_header_at_x(e);
        e->swipe_link_count = 0;
        e->swipe_anim.active = 0;
        if (e->swipe_transition_active && !e->swipe_cancel_repaint) {
            e->swipe_transition_active = 0;
            e->swipe_snapshot_valid = 0;
            e->swipe_x = 0;
        }
        if (e->swipe_cancel_repaint) {
            e->swipe_cancel_repaint = 0;
            e->repaint_requested = 1;
            e->swipe_cleanup_on_render = 1;
        }
        return;
    }
    e->swipe_x = e->swipe_anim.from +
        (e->swipe_anim.to - e->swipe_anim.from) * eased(t, e->swipe_anim.ease);
    apply_swipe_header_at_x(e);
}

int layer_engine_gpu_capture_and_present(LayerEngine* e, int64_t now_ms) {
    if (!e || !e->gpu_ready || !upload_base(e)) return 0;
    /* A context can still be lost at any swap. Retain the immediate base only
     * on JS renders so software fallback can take over without a blank frame. */
    if (ensure_base(e)) {
        memcpy(e->base, e->fb->pixels, (size_t)e->fb->w * e->fb->h * sizeof(uint32_t));
        e->base_valid = 1;
    }
    e->dirty |= sample_fps(e, now_ms);
    for (int i = 0; i < e->count; i++) advance_layer(&e->layers[i], now_ms);
    if (e->swipe_commit_pending) {
        e->swipe_commit_pending = 0;
        e->swipe_transition_active = 1;
    }
    advance_swipe(e, now_ms);
    e->dirty = 0;
    return gpu_draw(e, 1);
}

int layer_engine_gpu_animate_and_present(LayerEngine* e, int64_t now_ms) {
    if (!e || !e->gpu_ready || !e->gpu_base_texture) return 0;
    e->dirty |= sample_fps(e, now_ms);
    for (int i = 0; i < e->count; i++) advance_layer(&e->layers[i], now_ms);
    advance_swipe(e, now_ms);
    e->dirty = 0;
    return gpu_draw(e, 1);
}

int layer_engine_swipe(LayerEngine* e, float dx, int y, int h,
                       int64_t sample_ms, float prev_dx, int64_t prev_ms) {
    if (!e || (e->swipe_transition_active && !e->swipe_dragging))
        return 0;
    float limit = e->fb ? (float)e->fb->w : 0;
    if (dx < -limit) dx = -limit;
    if (dx > limit) dx = limit;
    e->swipe_anim.active = 0;
    if (!e->swipe_dragging) e->swipe_link_count = 0;
    float raw_velocity = 0.0f;
    int64_t sample_dt = sample_ms - prev_ms;
    if (sample_dt > 0 && sample_dt <= 50) {
        raw_velocity = (dx - prev_dx) / (float)sample_dt;
        float max_velocity = limit > 0 ? limit / 24.0f : 0.0f;
        if (raw_velocity < -max_velocity) raw_velocity = -max_velocity;
        if (raw_velocity > max_velocity) raw_velocity = max_velocity;
    } else if (e->swipe_has_sample && sample_ms > e->swipe_sample_ms &&
               sample_ms - e->swipe_sample_ms <= 50) {
        raw_velocity = (dx - e->swipe_sample_x) /
                       (float)(sample_ms - e->swipe_sample_ms);
    }
    if (!e->swipe_has_sample || raw_velocity * e->swipe_velocity_x <= 0.0f) {
        e->swipe_velocity_x = raw_velocity;
    } else {
        /* Low-pass same-direction sensor noise. Direction reversals are kept
         * immediate so the page never feels attached through a rubber band. */
        e->swipe_velocity_x = e->swipe_velocity_x * 0.60f + raw_velocity * 0.40f;
    }
    e->swipe_sample_x = dx;
    e->swipe_sample_ms = sample_ms;
    if (!e->swipe_has_sample) e->swipe_x = dx;
    e->swipe_has_sample = 1;
    e->swipe_dragging = 1;
    if (y < 0) y = 0;
    if (h < 1) h = e->fb->h;
    if (y + h > e->fb->h) h = e->fb->h - y;
    e->swipe_y = y;
    e->swipe_h = h;
    e->dirty = 1;
    return 1;
}

int layer_engine_swipe_reveal(LayerEngine* e, int direction) {
    if (!e || !e->swipe_dragging || !direction) return 0;
    if (e->swipe_transition_active || e->swipe_commit_pending) return 1;
    if (e->gpu_ready ? !gpu_capture_swipe_snapshot(e) : !cpu_capture_swipe_snapshot(e))
        return 0;
    e->swipe_direction = direction < 0 ? -1 : 1;
    e->swipe_commit_pending = 1;
    e->dirty = 1;
    return 1;
}

int layer_engine_swipe_header(LayerEngine* e, const char* owner,
                              const char* from_key, const char* to_key,
                              int direction, float lift) {
    if (!e || !owner || !from_key || !to_key || !direction) return 0;
    int from_i = find_layer(e, owner, from_key);
    int to_i = find_layer(e, owner, to_key);
    if (from_i < 0 || to_i < 0) return 0;
    int link_i = -1;
    for (int i = 0; i < e->swipe_link_count; i++) {
        if (!strcmp(e->swipe_links[i].owner, owner) &&
            !strcmp(e->swipe_links[i].from_key, from_key) &&
            !strcmp(e->swipe_links[i].to_key, to_key)) link_i = i;
    }
    if (link_i < 0) {
        if (e->swipe_link_count >= MAX_SWIPE_LINKS) return 0;
        link_i = e->swipe_link_count++;
    }
    SwipeLink* link = &e->swipe_links[link_i];
    snprintf(link->owner, sizeof(link->owner), "%s", owner);
    snprintf(link->from_key, sizeof(link->from_key), "%s", from_key);
    snprintf(link->to_key, sizeof(link->to_key), "%s", to_key);
    link->from_cy = e->layers[from_i].model[1];
    link->to_cy = e->layers[to_i].model[1];
    link->lift = lift < 0 ? -lift : lift;
    link->direction = direction < 0 ? -1 : 1;
    link->move_one = 0;
    apply_swipe_header_at_x(e);
    return 1;
}

int layer_engine_swipe_move(LayerEngine* e, const char* owner, const char* key,
                            float from_cx, float from_cy,
                            float to_cx, float to_cy,
                            float from_opacity, float to_opacity,
                            float from_scale, float to_scale) {
    if (!e || !owner || !key) return 0;
    int layer_i = find_layer(e, owner, key);
    if (layer_i < 0) return 0;
    int link_i = -1;
    for (int i = 0; i < e->swipe_link_count; i++) {
        if (e->swipe_links[i].move_one &&
            !strcmp(e->swipe_links[i].owner, owner) &&
            !strcmp(e->swipe_links[i].to_key, key)) link_i = i;
    }
    if (link_i < 0) {
        if (e->swipe_link_count >= MAX_SWIPE_LINKS) return 0;
        link_i = e->swipe_link_count++;
    }
    SwipeLink* link = &e->swipe_links[link_i];
    memset(link, 0, sizeof(*link));
    snprintf(link->owner, sizeof(link->owner), "%s", owner);
    snprintf(link->to_key, sizeof(link->to_key), "%s", key);
    link->from_cx = from_cx;
    link->from_cy = from_cy;
    link->to_cx = to_cx;
    link->to_cy = to_cy;
    link->from_opacity = from_opacity;
    link->to_opacity = to_opacity;
    link->from_scale = from_scale;
    link->to_scale = to_scale;
    link->move_one = 1;
    Layer* layer = &e->layers[layer_i];
    layer->model[0] = to_cx;
    layer->model[1] = to_cy;
    layer->model[2] = to_scale;
    layer->model[4] = to_opacity;
    apply_swipe_header_at_x(e);
    return 1;
}

int layer_engine_swipe_end(LayerEngine* e, int direction, int64_t now_ms) {
    if (!e) return 0;
    if (direction && !e->swipe_snapshot_valid) {
        int captured = e->gpu_ready ? gpu_capture_swipe_snapshot(e)
                                    : cpu_capture_swipe_snapshot(e);
        if (!captured) direction = 0;
    }
    /* Start the settle at the position intended for this display frame, not
     * at the last raw callback coordinate. This avoids a one-frame release
     * discontinuity when MOVE and UP land between vsyncs. */
    advance_swipe(e, now_ms);
    e->swipe_dragging = 0;
    e->swipe_has_sample = 0;
    e->swipe_velocity_x = 0;
    e->swipe_cancel_repaint = direction == 0 && e->swipe_transition_active;
    if (!direction && e->swipe_commit_pending && !e->swipe_transition_active) {
        /* MOVE and UP can share one input batch. No neighbor frame was ever
         * presented, so discard the prepared snapshot and let the already-
         * requested JS render draw the rolled-back state directly. */
        e->swipe_commit_pending = 0;
        e->swipe_snapshot_valid = 0;
    }
    if (direction) e->swipe_direction = direction;
    e->swipe_anim.from = e->swipe_x;
    e->swipe_anim.to = direction ? (float)(-direction * e->fb->w) : 0.0f;
    e->swipe_anim.start_ms = now_ms;
    /* A short, distance-aware settle keeps a nearly completed drag from
     * feeling artificially slow while preserving enough motion for a fling. */
    float remaining = fabsf(e->swipe_anim.to - e->swipe_anim.from);
    float fraction = e->fb->w > 0 ? remaining / e->fb->w : 1.0f;
    int duration = (int)(150.0f + 150.0f * fraction);
    if (duration < 150) duration = 150;
    if (duration > 300) duration = 300;
    e->swipe_anim.duration_ms = duration;
    e->swipe_anim.ease = LAYER_EASE_IN_OUT;
    e->swipe_anim.active = fabsf(e->swipe_anim.to - e->swipe_anim.from) > .5f;
    if (direction && !e->swipe_transition_active) e->swipe_commit_pending = 1;
    if (!e->swipe_anim.active && !direction) {
        e->swipe_x = 0;
        if (e->swipe_cancel_repaint) {
            e->swipe_cancel_repaint = 0;
            e->repaint_requested = 1;
        }
    }
    e->dirty = 1;
    return 1;
}

int layer_engine_take_repaint(LayerEngine* e) {
    if (!e || !e->repaint_requested) return 0;
    e->repaint_requested = 0;
    return 1;
}

int layer_engine_gpu_present_base(LayerEngine* e) {
    return e && e->gpu_ready && upload_base(e) ? gpu_draw(e, 0) : 0;
}
