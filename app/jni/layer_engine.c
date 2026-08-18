#include "layer_engine.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <android/log.h>
#include <android/choreographer.h>
#include <android/looper.h>
#include <android/native_window.h>
#include <sys/system_properties.h>
#include <EGL/egl.h>
#include <GLES3/gl3.h>
#include <pthread.h>
#include <time.h>

#ifndef EGL_OPENGL_ES3_BIT_KHR
#define EGL_OPENGL_ES3_BIT_KHR 0x0040
#endif

#define TAG "VibeLayers"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

#define MAX_LAYERS ((int)LAYER_MAX_LAYERS)
#define LAYER_MAP_CAP 32768
#define MAP_EMPTY (-1)
#define MAP_TOMBSTONE (-2)
#define MAX_FRAME_SAMPLES 128
#define KEY_LEN 64
#define HIT_LEN 64
#define OWNER_LEN 256
#define MAX_SWIPE_LINKS 8
#define INSTANCE_FLOATS 8
#define GL_RESOURCE_CAP 256
#define GL_COMMAND_CAP 8192
/* A repeating batch is a scene declaration, not a stream: a few hundred
 * commands is already an elaborate one. */
#define GL_REPEAT_CAP 512
#define GL_UNIFORM_FLOAT_CAP 32768
/* The last four floats of the uniform array belong to the engine: a repeating
 * batch points its time uniform here and the worker fills it in per frame.
 * [0]=seconds since repeat began, [1]=frame parity, [2],[3] reserved. */
#define GL_TIME_SLOT (GL_UNIFORM_FLOAT_CAP - 4)

typedef struct {
    uint16_t slot;
    uint16_t field;
    float from, to;
    double start_ms;
    float duration_ms;
    uint8_t ease;
    uint8_t _pad[3];
} FieldAnim;

_Static_assert(sizeof(LayerPatch) == 16, "PATCH ABI must remain 16 bytes");
_Static_assert(sizeof(FieldAnim) == 32, "animation records must remain 32 bytes");

typedef struct {
    float from, to;
    int64_t start_ms;
    int duration_ms;
    int ease;
    int active;
} LayerAnim;

typedef struct LayerTexture {
    int handle;
    uint32_t signature;
    int w, h;
    int radius, font_size, icon;
    uint32_t fill, border, label_color;
    char label[96];
    uint32_t* pixels;
    GLuint gpu_texture;
    int gpu_dirty;
    int want_upload;
    int refs;
    int gl_surface_handle;
    struct LayerTexture* next;
} LayerTexture;

typedef struct {
    char owner[OWNER_LEN];
    char route_owner[OWNER_LEN];
    char key[KEY_LEN];
    char hit[HIT_LEN];
    char label[96];
    int w, h, radius, font_size, z, metric, icon, filter;
    uint32_t fill, border, label_color;
    uint32_t content_hash;
    LayerTexture* content;
    int seen_generation;
    float model[5];
    float present[5];
    LayerAnim anim[5];
    /* Last initial the layer was declared with, so a re-declaration can tell a
     * changed seed (re-seed) from the same one repeated every frame (ignore). */
    float seed[5];
    uint8_t seeded_mask;
    /* Fields an explicit to() has taken over; a declaration no longer seeds
     * them (see card_impl). */
    uint8_t moved_mask;
    uint32_t soa_owned_mask;
    /* Legacy cx/cy/scale/rotation/opacity + w/h changed outside the animation
     * tick and still owe the SoA arrays a copy. */
    uint8_t legacy_dirty;
    int active_index;
    int map_index;
    int parent_slot;
    int clip_enabled;
    float clip_x, clip_y, clip_w, clip_h;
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

typedef struct {
    char owner[OWNER_LEN];
    float* values;
    size_t count;
    GLuint gpu_buffer;
    int gpu_dirty;
} AppGLBuffer;

typedef struct {
    char owner[OWNER_LEN];
    char* vertex_source;
    char* fragment_source;
    GLuint gpu_program;
    int gpu_dirty;
    int failed;
} AppGLProgram;

typedef struct {
    char owner[OWNER_LEN];
    int w, h;
    int texture_handle;
    GLuint framebuffer;
} AppGLSurface;

typedef struct {
    char owner[OWNER_LEN];
    int program_handle;
    char name[64];
    GLint location;
    int resolved;
} AppGLUniform;

struct LayerEngine {
    FrameBuffer* fb;
    FontRenderer* font;
    Layer* layers;
    int* active_slots;
    int* free_slots;
    int free_count;
    int* map_slots;
    int map_tombstones;
    int* order;
    uint64_t* sort_keys;
    GLfloat* instance_data;
    float* model_fields;
    float* present_fields;
    float* present_spare;
    LayerPatch* patches;
    uint32_t* shared_control;
    uint32_t patch_tail;
    FieldAnim* field_anims;
    int* field_anim_index;
    int field_anim_count;
    LayerTexture* textures;
    LayerTexture** texture_handles;
    int texture_handle_count;
    GLuint* gpu_delete_queue;
    int gpu_delete_count;
    AppGLBuffer* gl_buffers;
    AppGLProgram* gl_programs;
    AppGLSurface* gl_surfaces;
    AppGLUniform* gl_uniform_handles;
    int gl_buffer_count;
    int gl_program_count;
    int gl_surface_count;
    int gl_uniform_count;
    uint32_t* gl_commands;
    float* gl_uniform_values;
    uint32_t* gl_control_words;
    uint32_t gl_command_tail;
    /* A retained copy of the last committed GL batch. An app that declares its
     * scene once and asks for repeat gets it re-executed every vsync with the
     * engine's own clock in the time slot -- so a shader animates at panel
     * rate without waking JS at all. Without this, "dynamic" content is only
     * as dynamic as the app's update rate, which on a touch-driven page is
     * about 36Hz and on an idle page is zero. */
    uint32_t* gl_repeat_cmds;
    int gl_repeat_count;
    int gl_repeat_enabled;
    int64_t gl_time_origin_ms;
    int gl_dirty;
    int order_dirty;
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
    /* Three different questions, one number used to answer all of them:
     *   present  frames that actually reached the panel
     *   animate  frames C composited from live animation, with no new input
     *   update   changes the app asked for (patch commits + JS renders)
     * A page can present at 90 while the app updates 30 times a second, and
     * the old meter -- which counted only frames that changed -- reported the
     * update rate as if it were the frame rate. */
    int64_t rate_window_ms;
    int present_frames;
    int animate_frames;
    int update_events;
    int present_label;
    int animate_label;
    int update_label;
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
    GLuint gpu_instance_program;
    GLuint gpu_regular_vbo;
    /* The per-quad path used to hand the driver a fresh glBufferData for every
     * quad it drew: 64 bytes, reallocated 237 times a frame on a page with 237
     * separately-textured cards. That reallocation is the frame. The buffer is
     * now a stream: orphaned once per frame, written with glBufferSubData at a
     * rolling offset, and drawn from that offset. */
    int gpu_stream_offset;
    int gpu_regular_bound;
    GLuint gpu_corner_vbo;
    GLuint gpu_instance_vbo;
    GLint gpu_instance_sampler;
    GLint gpu_instance_filter;
    GLint gpu_instance_texel;
    GLint gpu_instance_viewport;
    GLint gpu_instance_offset_x;
    int gpu_instancing;
    int gpu_draw_calls;
    int pending_uploads;
    int gpu_instance_batches;
    int gpu_instances;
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
    /* A widget asked to be rendered once the page transition finishes. */
    int render_when_idle;
    int swipe_cleanup_on_render;
    uint32_t* swipe_snapshot_cpu;
    uint32_t* swipe_incoming_cpu;
    int swipe_cpu_w, swipe_cpu_h;
    SwipeLink swipe_links[MAX_SWIPE_LINKS];
    int swipe_link_count;
    pthread_mutex_t mutex;
    pthread_cond_t render_cond;
    int mutex_initialized;
    pthread_t render_thread;
    int render_thread_started;
    int render_thread_running;
    int render_init_done;
    int render_init_ok;
    ALooper* render_looper;
    AChoreographer* choreographer;
    ANativeWindow* requested_window;
    int gpu_base_pending;
    /* Shadow of the GL scissor state. This file is the only writer inside a
     * frame, so the driver never has to be asked -- and asking is the point:
     * glIsEnabled/glGetIntegerv are synchronous queries, and the per-layer
     * draw path ran two of them for EVERY layer it drew. */
    int gpu_scissor_on;
    GLint gpu_scissor_box[4];
    int64_t probe_prepare_us; /* gpu_prepare_draw: context + base upload */
    int64_t probe_gl_us;      /* issue time for the frame's GL commands */
    int64_t probe_swap_us;    /* time blocked in eglSwapBuffers */
    int gpu_present_base_pending;
    int gpu_capture_swipe_pending;
    uint32_t gpu_capture_serial;
    uint32_t gpu_capture_done;
};

#define SOA(array, field, slot) ((array)[(size_t)(field) * LAYER_MAX_LAYERS + (slot)])

/* A slot's field storage is zero on arrival — calloc'd at startup, and wiped
 * again by release_layer_slot — so a fresh layer only has to write the
 * diagonal. That is 4 scattered writes instead of 16 at a 64KB stride, three
 * arrays deep, on every one of a bulk declaration's layers. */
/* snprintf("%s") costs about half a microsecond per call; a bulk declaration
 * does four per card (owner, key, hit, route_owner) and 16K cards turned that
 * into most of the declaration cost. */
static void copy_str(char* dst, size_t size, const char* src) {
    if (!dst || !size) return;
    if (!src) { dst[0] = 0; return; }
    size_t n = strnlen(src, size - 1);
    memcpy(dst, src, n);
    dst[n] = 0;
}

static void set_identity_fields_zeroed(float* fields, int slot) {
    SOA(fields, LAYER_FIELD_MAT_0, slot) = 1.0f;
    SOA(fields, LAYER_FIELD_MAT_5, slot) = 1.0f;
    SOA(fields, LAYER_FIELD_MAT_10, slot) = 1.0f;
    SOA(fields, LAYER_FIELD_MAT_15, slot) = 1.0f;
}

static void set_identity_fields(float* fields, int slot) {
    for (int f = LAYER_FIELD_MAT_0; f <= LAYER_FIELD_MAT_15; f++)
        SOA(fields, f, slot) = 0.0f;
    SOA(fields, LAYER_FIELD_MAT_0, slot) = 1.0f;
    SOA(fields, LAYER_FIELD_MAT_5, slot) = 1.0f;
    SOA(fields, LAYER_FIELD_MAT_10, slot) = 1.0f;
    SOA(fields, LAYER_FIELD_MAT_15, slot) = 1.0f;
}

static void sync_legacy_fields(LayerEngine* e, int slot) {
    Layer* l = &e->layers[slot];
    float* p = e->present_fields;
    float* m = e->model_fields;
    if (!(l->soa_owned_mask & (1u << LAYER_FIELD_POS_X)))
        SOA(p, LAYER_FIELD_POS_X, slot) = SOA(m, LAYER_FIELD_POS_X, slot) = l->present[0];
    if (!(l->soa_owned_mask & (1u << LAYER_FIELD_POS_Y)))
        SOA(p, LAYER_FIELD_POS_Y, slot) = SOA(m, LAYER_FIELD_POS_Y, slot) = l->present[1];
    SOA(p, LAYER_FIELD_BOUNDS_W, slot) = SOA(m, LAYER_FIELD_BOUNDS_W, slot) = l->w;
    SOA(p, LAYER_FIELD_BOUNDS_H, slot) = SOA(m, LAYER_FIELD_BOUNDS_H, slot) = l->h;
    if (!SOA(p, LAYER_FIELD_ANCHOR_X, slot) && !SOA(p, LAYER_FIELD_ANCHOR_Y, slot)) {
        SOA(p, LAYER_FIELD_ANCHOR_X, slot) = SOA(m, LAYER_FIELD_ANCHOR_X, slot) = .5f;
        SOA(p, LAYER_FIELD_ANCHOR_Y, slot) = SOA(m, LAYER_FIELD_ANCHOR_Y, slot) = .5f;
    }
    uint32_t matrix_mask = 0xffffu << LAYER_FIELD_MAT_0;
    if (!(l->soa_owned_mask & matrix_mask)) {
        float a = l->present[3] * (float)M_PI / 180.0f;
        float c = cosf(a) * l->present[2], s = sinf(a) * l->present[2];
        set_identity_fields(p, slot);
        set_identity_fields(m, slot);
        SOA(p, LAYER_FIELD_MAT_0, slot) = SOA(m, LAYER_FIELD_MAT_0, slot) = c;
        SOA(p, LAYER_FIELD_MAT_1, slot) = SOA(m, LAYER_FIELD_MAT_1, slot) = s;
        SOA(p, LAYER_FIELD_MAT_4, slot) = SOA(m, LAYER_FIELD_MAT_4, slot) = -s;
        SOA(p, LAYER_FIELD_MAT_5, slot) = SOA(m, LAYER_FIELD_MAT_5, slot) = c;
    }
    if (!(l->soa_owned_mask & (1u << LAYER_FIELD_OPACITY)))
        SOA(p, LAYER_FIELD_OPACITY, slot) = SOA(m, LAYER_FIELD_OPACITY, slot) = l->present[4];
}

static void advance_swipe(LayerEngine* e, int64_t now_ms);
static int request_gpu_swipe_capture(LayerEngine* e);

static void release_texture(LayerEngine* e, LayerTexture* texture) {
    if (!e || !texture || --texture->refs > 0) return;
    LayerTexture** link = &e->textures;
    while (*link && *link != texture) link = &(*link)->next;
    if (*link == texture) *link = texture->next;
    if (texture->gpu_texture && e->gpu_delete_queue && e->gpu_delete_count < MAX_LAYERS)
        e->gpu_delete_queue[e->gpu_delete_count++] = texture->gpu_texture;
    free(texture->pixels);
    free(texture);
}

static uint32_t hash_bytes(uint32_t h, const void* data, size_t n) {
    const unsigned char* p = (const unsigned char*)data;
    while (n--) { h ^= *p++; h *= 16777619u; }
    return h;
}

static uint32_t layer_key_hash(const char* owner, const char* key) {
    uint32_t h = 2166136261u;
    size_t owner_n = owner ? strnlen(owner, OWNER_LEN - 1) : 0;
    size_t key_n = key ? strnlen(key, KEY_LEN - 1) : 0;
    h = hash_bytes(h, owner ? owner : "", owner_n);
    const unsigned char separator = 0xff;
    h = hash_bytes(h, &separator, 1);
    h = hash_bytes(h, key ? key : "", key_n);
    return h ? h : 1;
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
    if (!e || !e->map_slots || !owner || !key) return -1;
    uint32_t hash = layer_key_hash(owner, key);
    int mask = LAYER_MAP_CAP - 1;
    for (int probe = 0; probe < LAYER_MAP_CAP; probe++) {
        int map_i = (int)((hash + (uint32_t)probe) & (uint32_t)mask);
        int slot = e->map_slots[map_i];
        if (slot == MAP_EMPTY) return -1;
        if (slot >= 0 && !strcmp(e->layers[slot].owner, owner) &&
            !strcmp(e->layers[slot].key, key)) return slot;
    }
    return -1;
}

static int layer_map_insert(LayerEngine* e, int slot) {
    if (!e || !e->map_slots || slot < 0 || slot >= MAX_LAYERS) return 0;
    Layer* l = &e->layers[slot];
    uint32_t hash = layer_key_hash(l->owner, l->key);
    int mask = LAYER_MAP_CAP - 1;
    int first_tombstone = -1;
    for (int probe = 0; probe < LAYER_MAP_CAP; probe++) {
        int map_i = (int)((hash + (uint32_t)probe) & (uint32_t)mask);
        int found = e->map_slots[map_i];
        if (found == MAP_TOMBSTONE && first_tombstone < 0) first_tombstone = map_i;
        if (found != MAP_EMPTY) continue;
        if (first_tombstone >= 0) {
            map_i = first_tombstone;
            e->map_tombstones--;
        }
        e->map_slots[map_i] = slot;
        l->map_index = map_i;
        return 1;
    }
    if (first_tombstone >= 0) {
        e->map_slots[first_tombstone] = slot;
        e->map_tombstones--;
        l->map_index = first_tombstone;
        return 1;
    }
    return 0;
}

static void layer_map_rebuild(LayerEngine* e) {
    if (!e || !e->map_slots) return;
    for (int i = 0; i < LAYER_MAP_CAP; i++) e->map_slots[i] = MAP_EMPTY;
    e->map_tombstones = 0;
    for (int i = 0; i < e->count; i++) layer_map_insert(e, e->active_slots[i]);
}

static void layer_map_remove(LayerEngine* e, Layer* l) {
    if (!e || !l || !e->map_slots) return;
    int map_i = l->map_index;
    if (map_i >= 0 && map_i < LAYER_MAP_CAP && e->map_slots[map_i] >= 0) {
        e->map_slots[map_i] = MAP_TOMBSTONE;
        e->map_tombstones++;
    }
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
    if (e->field_anim_count > 0) return 1;
    if (e->shared_control &&
        __atomic_load_n(&e->shared_control[1], __ATOMIC_ACQUIRE) != e->patch_tail) return 1;
    for (int i = 0; i < e->count; i++) {
        Layer* l = &e->layers[e->active_slots[i]];
        for (int f = 0; f < 5; f++) if (l->anim[f].active) return 1;
    }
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

static uint32_t texture_signature(const Layer* l) {
    uint32_t h = 2166136261u;
    h = hash_bytes(h, &l->w, sizeof(l->w));
    h = hash_bytes(h, &l->h, sizeof(l->h));
    h = hash_bytes(h, &l->radius, sizeof(l->radius));
    h = hash_bytes(h, &l->font_size, sizeof(l->font_size));
    h = hash_bytes(h, &l->icon, sizeof(l->icon));
    h = hash_bytes(h, &l->fill, sizeof(l->fill));
    h = hash_bytes(h, &l->border, sizeof(l->border));
    h = hash_bytes(h, &l->label_color, sizeof(l->label_color));
    h = hash_bytes(h, l->label, strnlen(l->label, sizeof(l->label)));
    return h ? h : 1;
}

static void rebuild_texture(LayerEngine* e, Layer* l) {
    uint32_t signature = texture_signature(l);
    for (LayerTexture* cached = e->textures; cached; cached = cached->next) {
        if (cached->signature != signature || cached->w != l->w || cached->h != l->h ||
            cached->radius != l->radius || cached->font_size != l->font_size ||
            cached->icon != l->icon || cached->fill != l->fill ||
            cached->border != l->border || cached->label_color != l->label_color ||
            strcmp(cached->label, l->label))
            continue;
        cached->refs++;
        release_texture(e, l->content);
        l->content = cached;
        return;
    }
    LayerTexture* content = (LayerTexture*)calloc(1, sizeof(*content));
    if (!content) {
        release_texture(e, l->content);
        l->content = NULL;
        return;
    }
    content->pixels = (uint32_t*)calloc((size_t)l->w * l->h, sizeof(uint32_t));
    if (!content->pixels) {
        free(content);
        release_texture(e, l->content);
        l->content = NULL;
        return;
    }
    content->signature = signature;
    content->w = l->w;
    content->h = l->h;
    content->radius = l->radius;
    content->font_size = l->font_size;
    content->icon = l->icon;
    content->fill = l->fill;
    content->border = l->border;
    content->label_color = l->label_color;
    snprintf(content->label, sizeof(content->label), "%s", l->label);
    content->gpu_dirty = 1;
    content->refs = 1;
    content->next = e->textures;
    e->textures = content;
    FrameBuffer tex = {0};
    tex.pixels = content->pixels; tex.w = l->w; tex.h = l->h;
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
    release_texture(e, l->content);
    l->content = content;
}

LayerEngine* layer_engine_create(FrameBuffer* fb, FontRenderer* font) {
    LayerEngine* e = (LayerEngine*)calloc(1, sizeof(*e));
    if (!e) return NULL;
    pthread_mutexattr_t mutex_attr;
    pthread_mutexattr_init(&mutex_attr);
    pthread_mutexattr_settype(&mutex_attr, PTHREAD_MUTEX_RECURSIVE);
    if (pthread_mutex_init(&e->mutex, &mutex_attr) == 0) e->mutex_initialized = 1;
    pthread_mutexattr_destroy(&mutex_attr);
    if (e->mutex_initialized) pthread_cond_init(&e->render_cond, NULL);
    e->layers = (Layer*)calloc(MAX_LAYERS, sizeof(Layer));
    e->active_slots = (int*)malloc(MAX_LAYERS * sizeof(int));
    e->free_slots = (int*)malloc(MAX_LAYERS * sizeof(int));
    e->map_slots = (int*)malloc(LAYER_MAP_CAP * sizeof(int));
    e->order = (int*)malloc(MAX_LAYERS * sizeof(int));
    e->sort_keys = (uint64_t*)malloc(MAX_LAYERS * sizeof(uint64_t));
    e->instance_data = (GLfloat*)malloc((size_t)MAX_LAYERS * INSTANCE_FLOATS *
                                       sizeof(GLfloat));
    size_t field_values = (size_t)LAYER_FIELD_COUNT * LAYER_MAX_LAYERS;
    e->model_fields = (float*)calloc(field_values, sizeof(float));
    e->present_fields = (float*)calloc(field_values, sizeof(float));
    e->present_spare = (float*)calloc(field_values, sizeof(float));
    e->patches = (LayerPatch*)calloc(LAYER_PATCH_CAPACITY, sizeof(LayerPatch));
    e->shared_control = (uint32_t*)calloc(8, sizeof(uint32_t));
    e->field_anims = (FieldAnim*)calloc(LAYER_ANIM_CAPACITY, sizeof(FieldAnim));
    e->field_anim_index = (int*)malloc(field_values * sizeof(int));
    e->texture_handles = (LayerTexture**)calloc(MAX_LAYERS, sizeof(LayerTexture*));
    e->gpu_delete_queue = (GLuint*)calloc(MAX_LAYERS, sizeof(GLuint));
    e->gl_buffers = (AppGLBuffer*)calloc(GL_RESOURCE_CAP, sizeof(AppGLBuffer));
    e->gl_programs = (AppGLProgram*)calloc(GL_RESOURCE_CAP, sizeof(AppGLProgram));
    e->gl_surfaces = (AppGLSurface*)calloc(GL_RESOURCE_CAP, sizeof(AppGLSurface));
    e->gl_uniform_handles = (AppGLUniform*)calloc(GL_RESOURCE_CAP, sizeof(AppGLUniform));
    e->gl_commands = (uint32_t*)calloc((size_t)GL_COMMAND_CAP * 4, sizeof(uint32_t));
    e->gl_repeat_cmds = (uint32_t*)calloc((size_t)GL_REPEAT_CAP * 4, sizeof(uint32_t));
    e->gl_uniform_values = (float*)calloc(GL_UNIFORM_FLOAT_CAP, sizeof(float));
    e->gl_control_words = (uint32_t*)calloc(8, sizeof(uint32_t));
    if (!e->layers || !e->active_slots || !e->free_slots || !e->map_slots ||
        !e->order || !e->sort_keys || !e->instance_data || !e->model_fields ||
        !e->present_fields || !e->present_spare || !e->patches ||
        !e->shared_control || !e->field_anims || !e->field_anim_index ||
        !e->texture_handles || !e->gpu_delete_queue || !e->gl_buffers ||
        !e->gl_programs || !e->gl_surfaces || !e->gl_uniform_handles ||
        !e->gl_commands || !e->gl_uniform_values || !e->gl_control_words ||
        !e->gl_repeat_cmds) {
        layer_engine_destroy(e);
        return NULL;
    }
    for (size_t i = 0; i < field_values; i++) e->field_anim_index[i] = -1;
    for (int i = 0; i < LAYER_MAP_CAP; i++) e->map_slots[i] = MAP_EMPTY;
    for (int i = 0; i < MAX_LAYERS; i++) e->free_slots[i] = MAX_LAYERS - 1 - i;
    e->free_count = MAX_LAYERS;
    e->order_dirty = 1;
    e->fb = fb; e->font = font;
    return e;
}

void layer_engine_destroy(LayerEngine* e) {
    if (!e) return;
    layer_engine_gpu_detach(e);
    while (e->textures) {
        LayerTexture* next = e->textures->next;
        free(e->textures->pixels);
        free(e->textures);
        e->textures = next;
    }
    for (int i = 0; i < e->gl_buffer_count; i++) free(e->gl_buffers[i].values);
    for (int i = 0; i < e->gl_program_count; i++) {
        free(e->gl_programs[i].vertex_source);
        free(e->gl_programs[i].fragment_source);
    }
    free(e->layers);
    free(e->active_slots);
    free(e->free_slots);
    free(e->map_slots);
    free(e->order);
    free(e->sort_keys);
    free(e->instance_data);
    free(e->model_fields);
    free(e->present_fields);
    free(e->present_spare);
    free(e->patches);
    free(e->shared_control);
    free(e->field_anims);
    free(e->field_anim_index);
    free(e->texture_handles);
    free(e->gpu_delete_queue);
    free(e->gl_buffers);
    free(e->gl_programs);
    free(e->gl_surfaces);
    free(e->gl_uniform_handles);
    free(e->gl_commands);
    free(e->gl_uniform_values);
    free(e->gl_control_words);
    free(e->gl_repeat_cmds);
    free(e->base);
    free(e->swipe_snapshot_cpu);
    free(e->swipe_incoming_cpu);
    if (e->mutex_initialized) {
        pthread_cond_destroy(&e->render_cond);
        pthread_mutex_destroy(&e->mutex);
    }
    free(e);
}

void layer_engine_app_lock(LayerEngine* e) {
    if (e && e->mutex_initialized) pthread_mutex_lock(&e->mutex);
}

void layer_engine_app_unlock(LayerEngine* e) {
    if (e && e->mutex_initialized) pthread_mutex_unlock(&e->mutex);
}

static void release_layer_slot(LayerEngine* e, int slot) {
    if (!e || slot < 0 || slot >= MAX_LAYERS) return;
    Layer* l = &e->layers[slot];
    int active_i = l->active_index;
    if (active_i < 0 || active_i >= e->count || e->active_slots[active_i] != slot)
        return;
    layer_map_remove(e, l);
    /* Drop this slot's animations through the field index, not by scanning the
     * whole record array: releasing a 16K-layer scene while tens of thousands
     * of field animations are live is O(layers x anims) that way, which is
     * seconds of frozen UI thread on a page change. */
    for (int f = 0; f < (int)LAYER_FIELD_COUNT; f++) {
        size_t fi = (size_t)f * LAYER_MAX_LAYERS + slot;
        int ai = e->field_anim_index[fi];
        if (ai >= 0 && ai < e->field_anim_count) {
            e->field_anim_index[fi] = -1;
            FieldAnim moved = e->field_anims[--e->field_anim_count];
            if (ai < e->field_anim_count) {
                e->field_anims[ai] = moved;
                e->field_anim_index[(size_t)moved.field * LAYER_MAX_LAYERS +
                                    moved.slot] = ai;
            }
        }
        e->field_anim_index[fi] = -1;
        e->model_fields[fi] = e->present_fields[fi] = e->present_spare[fi] = 0;
    }
    release_texture(e, l->content);
    int last_slot = e->active_slots[e->count - 1];
    e->active_slots[active_i] = last_slot;
    e->layers[last_slot].active_index = active_i;
    e->count--;
    e->free_slots[e->free_count++] = slot;
    memset(l, 0, sizeof(*l));
    l->active_index = -1;
    l->map_index = -1;
    e->order_dirty = 1;
    e->dirty = 1;
    if (e->map_tombstones > LAYER_MAP_CAP / 4) layer_map_rebuild(e);
}

void layer_engine_begin_render(LayerEngine* e) {
    if (!e) return;
    layer_engine_app_lock(e);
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
        int slot = e->active_slots[i];
        if (e->layers[slot].seen_generation == e->generation) continue;
        release_layer_slot(e, slot);
    }
    e->in_render = 0;
    if (!e->count) {
        /* This was a full JS render, so the framebuffer already contains the
         * layer-free result. No follow-up native clear frame is required. */
        e->base_valid = 0;
        e->dirty = 0;
    }
    layer_engine_app_unlock(e);
}

/* The SoA bits behind each of the five legacy cx/cy/scale/rotation/opacity
 * fields, so a legacy write can take ownership back from a patch batch. */
static uint32_t soa_bits_for_legacy_field(int f) {
    if (f == 0) return 1u << LAYER_FIELD_POS_X;
    if (f == 1) return 1u << LAYER_FIELD_POS_Y;
    if (f == 2 || f == 3) return 0xffffu << LAYER_FIELD_MAT_0;
    if (f == 4) return 1u << LAYER_FIELD_OPACITY;
    return 0;
}

static void clear_soa_owner(Layer* l, int f) {
    l->soa_owned_mask &= ~soa_bits_for_legacy_field(f);
}

/* content_hash is the same for every card in a bulk declaration, and hashing a
 * spec (including its label) per layer is a measurable slice of a 16K grid.
 * Pass 0 to hash here, or a precomputed value from a caller that knows the
 * spec is identical across the run. */
static int card_impl(LayerEngine* e, const char* owner, const char* key,
                     const LayerCardSpec* c, const LayerTarget* initial,
                     uint32_t precomputed_hash) {
    if (!e || !owner || !key || !*key || !c || c->w <= 0 || c->h <= 0) return 0;
    int idx = find_layer(e, owner, key);
    int created = idx < 0;
    if (created) {
        if (e->free_count <= 0 || e->count >= MAX_LAYERS) return 0;
        idx = e->free_slots[--e->free_count];
        memset(&e->layers[idx], 0, sizeof(Layer));
        copy_str(e->layers[idx].owner, OWNER_LEN, owner);
        copy_str(e->layers[idx].key, KEY_LEN, key);
        e->layers[idx].model[2] = e->layers[idx].present[2] = 1.0f;
        e->layers[idx].model[4] = e->layers[idx].present[4] = 1.0f;
        e->layers[idx].active_index = e->count;
        e->layers[idx].map_index = -1;
        e->layers[idx].parent_slot = -1;
        e->active_slots[e->count++] = idx;
        if (!layer_map_insert(e, idx)) {
            e->count--;
            e->free_slots[e->free_count++] = idx;
            memset(&e->layers[idx], 0, sizeof(Layer));
            return 0;
        }
        e->order_dirty = 1;
        e->layers[idx].legacy_dirty = 1;
        set_identity_fields_zeroed(e->model_fields, idx);
        set_identity_fields_zeroed(e->present_fields, idx);
        set_identity_fields_zeroed(e->present_spare, idx);
    }
    Layer* l = &e->layers[idx];
    l->seen_generation = e->generation;
    copy_str(l->hit, sizeof(l->hit), c->hit);
    copy_str(l->route_owner, sizeof(l->route_owner), c->route_owner);
    if (l->z != c->z) e->order_dirty = 1;
    l->z = c->z;
    uint32_t h = precomputed_hash ? precomputed_hash : card_hash(c);
    if (created || h != l->content_hash) {
        l->w = c->w; l->h = c->h; l->radius = c->radius;
        l->font_size = c->font_size > 0 ? c->font_size : 24;
        l->metric = c->metric; l->icon = c->icon; l->filter = c->filter;
        l->fill = c->fill; l->border = c->border; l->label_color = c->label_color;
        copy_str(l->label, sizeof(l->label), c->label);
        if (l->metric == LAYER_METRIC_FPS && e->fps_label > 0)
            snprintf(l->label, sizeof(l->label), "%d FPS  %d UPD",
                     e->present_label ? e->present_label : e->fps_label,
                     e->update_label);
        else if (l->metric == LAYER_METRIC_PERF && e->fps_label > 0)
            snprintf(l->label, sizeof(l->label), "%dL  %d FPS  %d UPD  P95 %dms",
                     e->count, e->present_label ? e->present_label : e->fps_label,
                     e->update_label, e->frame_p95_label);
        l->content_hash = h;
        l->legacy_dirty = 1;
        rebuild_texture(e, l);
        e->dirty = 1;
    }
    /* The initial is a declared value, not a one-shot creation argument: a key
     * re-declared with a *different* initial re-seeds. That is what makes two
     * call sites sharing one key (a badge, a header title) behave — the newest
     * declaration wins, instead of the layer silently keeping wherever the
     * first caller happened to put it, which reads as "my card() was ignored".
     *
     * Three limits keep this from stomping animation. Only fields the caller
     * actually wrote count (seed_mask), so a defaulted cx never re-seeds.
     * Only a *changed* value counts, so re-declaring the same layout every
     * frame is inert. And once anything else drives the field — to(), or a
     * patch batch owning the SoA slot — the declaration stops seeding it for
     * good: card() declares content, and whoever moves the layer keeps it.
     * The declarative layout in _stdlib depends on that last rule: it
     * re-declares each card at its new center and lets to() animate there. */
    if (initial) {
        float vals[5] = { initial->cx, initial->cy, initial->scale,
                          initial->rotation, initial->opacity };
        for (int f = 0; f < 5; f++) {
            if (!(initial->mask & (1u << f))) continue;
            int declared = (initial->seed_mask & (1u << f)) != 0;
            int changed = !(l->seeded_mask & (1u << f)) || l->seed[f] != vals[f];
            int driven = (l->moved_mask & (1u << f)) ||
                         (l->soa_owned_mask & soa_bits_for_legacy_field(f));
            l->seed[f] = vals[f];
            l->seeded_mask |= (uint8_t)(1u << f);
            if (!created && !(declared && changed && !driven)) continue;
            l->model[f] = l->present[f] = vals[f];
            l->anim[f].active = 0;
            if (!created) { l->legacy_dirty = 1; e->dirty = 1; }
        }
    }
    sync_legacy_fields(e, idx);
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
        clear_soa_owner(l, f);
        /* This field now belongs to whoever calls to(); card() declarations
         * stop re-seeding it. */
        l->moved_mask |= (uint8_t)(1u << f);
        l->model[f] = vals[f];
        LayerAnim* a = &l->anim[f];
        if (t->duration_ms <= 0) {
            l->present[f] = vals[f]; a->active = 0;
        } else {
            a->from = l->present[f]; a->to = vals[f]; a->start_ms = now_ms;
            a->duration_ms = t->duration_ms; a->ease = t->ease; a->active = 1;
        }
    }
    sync_legacy_fields(e, idx);
    e->dirty = 1;
    return 1;
}

static int advance_field_anims(LayerEngine* e, int64_t now_ms) {
    int changed = 0;
    for (int i = e->field_anim_count - 1; i >= 0; i--) {
        FieldAnim* a = &e->field_anims[i];
        size_t fi = (size_t)a->field * LAYER_MAX_LAYERS + a->slot;
        float t = a->duration_ms > 0
                ? (float)((double)now_ms - a->start_ms) / a->duration_ms : 1.0f;
        int done = t >= 1.0f;
        e->present_fields[fi] = done ? a->to
            : a->from + (a->to - a->from) * eased(t, a->ease);
        changed = 1;
        if (!done) continue;
        e->field_anim_index[fi] = -1;
        FieldAnim moved = e->field_anims[--e->field_anim_count];
        if (i < e->field_anim_count) {
            e->field_anims[i] = moved;
            e->field_anim_index[(size_t)moved.field * LAYER_MAX_LAYERS + moved.slot] = i;
        }
    }
    return changed;
}

static void apply_field_patch(LayerEngine* e, const LayerPatch* patch, int64_t now_ms) {
    unsigned slot = patch->slot_field & 0xffffu;
    unsigned field = (patch->slot_field >> 16) & 0xffu;
    if (slot >= LAYER_MAX_LAYERS || field >= LAYER_FIELD_COUNT) return;
    Layer* l = &e->layers[slot];
    if (l->active_index < 0 || l->active_index >= e->count ||
        e->active_slots[l->active_index] != (int)slot) return;
    size_t fi = (size_t)field * LAYER_MAX_LAYERS + slot;
    e->model_fields[fi] = patch->to;
    l->soa_owned_mask |= 1u << field;
    int ai = e->field_anim_index[fi];
    if (patch->duration_ms <= 0) {
        e->present_fields[fi] = patch->to;
        if (ai >= 0) {
            e->field_anim_index[fi] = -1;
            FieldAnim moved = e->field_anims[--e->field_anim_count];
            if (ai < e->field_anim_count) {
                e->field_anims[ai] = moved;
                e->field_anim_index[(size_t)moved.field * LAYER_MAX_LAYERS + moved.slot] = ai;
            }
        }
        return;
    }
    if (ai < 0) {
        if (e->field_anim_count >= (int)LAYER_ANIM_CAPACITY) {
            LOGE("animation capacity exhausted; snapping slot=%u field=%u", slot, field);
            e->present_fields[fi] = patch->to;
            return;
        }
        ai = e->field_anim_count++;
        e->field_anim_index[fi] = ai;
    }
    FieldAnim* a = &e->field_anims[ai];
    a->slot = (uint16_t)slot;
    a->field = (uint16_t)field;
    a->from = e->present_fields[fi];
    a->to = patch->to;
    a->start_ms = (double)now_ms;
    a->duration_ms = patch->duration_ms;
    a->ease = (uint8_t)(patch->ease <= LAYER_EASE_SPRING
                       ? patch->ease : LAYER_EASE_IN_OUT);
}

uint32_t* layer_engine_patch_words(LayerEngine* e, size_t* word_count) {
    if (word_count) *word_count = e ? LAYER_PATCH_CAPACITY * 4u : 0;
    return e ? (uint32_t*)e->patches : NULL;
}

float* layer_engine_present_fields(LayerEngine* e, size_t* float_count) {
    if (float_count) *float_count = e ? LAYER_FIELD_COUNT * LAYER_MAX_LAYERS : 0;
    return e ? e->present_fields : NULL;
}

uint32_t* layer_engine_shared_control(LayerEngine* e, size_t* word_count) {
    if (word_count) *word_count = e ? 8 : 0;
    return e ? e->shared_control : NULL;
}

int layer_engine_slot(LayerEngine* e, const char* owner, const char* key) {
    return find_layer(e, owner ? owner : "", key ? key : "");
}

static int drain_field_patches(LayerEngine* e, int64_t now_ms) {
    uint32_t head = __atomic_load_n(&e->shared_control[1], __ATOMIC_ACQUIRE);
    uint32_t pending = head - e->patch_tail;
    if (pending > LAYER_PATCH_CAPACITY) {
        e->shared_control[3] += pending - LAYER_PATCH_CAPACITY;
        e->patch_tail = head - LAYER_PATCH_CAPACITY;
        pending = LAYER_PATCH_CAPACITY;
        LOGE("patch ring overflow; retained newest %u entries", pending);
    }
    while (e->patch_tail != head) {
        apply_field_patch(e, &e->patches[e->patch_tail & (LAYER_PATCH_CAPACITY - 1u)],
                          now_ms);
        e->patch_tail++;
    }
    e->shared_control[2] = e->patch_tail;
    return (int)pending;
}

int layer_engine_commit(LayerEngine* e, uint32_t head, int64_t now_ms) {
    (void)now_ms;
    if (!e) return 0;
    uint32_t pending = head - e->patch_tail;
    if (pending > LAYER_PATCH_CAPACITY) pending = LAYER_PATCH_CAPACITY;
    /* Release publication point. The render worker is the sole PRESENT/ANIM
     * writer; software drains at the same point in its frame function. */
    __atomic_store_n(&e->shared_control[1], head, __ATOMIC_RELEASE);
    /* Called without the engine lock (see js_layers_commit): a relaxed store,
     * because the flag only has to become visible, and the release above
     * already orders the patch payload. */
    if (pending > 0) {
        __atomic_store_n(&e->dirty, 1, __ATOMIC_RELAXED);
        /* One app-driven update, whatever it carries: this is the number the
         * loupe throttle and the JS render loop actually control. */
        __atomic_fetch_add(&e->update_events, 1, __ATOMIC_RELAXED);
    }
    return (int)pending;
}

int layer_engine_active_anims(const LayerEngine* e) {
    return e ? e->field_anim_count : 0;
}

int layer_engine_configure_node(LayerEngine* e, const char* owner,
                                const char* key, const LayerNodeConfig* c) {
    if (!e || !c) return 0;
    int slot = find_layer(e, owner ? owner : "", key ? key : "");
    if (slot < 0) return 0;
    Layer* l = &e->layers[slot];
    int parent = -1;
    if (c->parent_key && c->parent_key[0]) {
        parent = find_layer(e, owner ? owner : "", c->parent_key);
        if (parent == slot) return 0;
        for (int p = parent, depth = 0; p >= 0 && depth < 64; depth++) {
            if (p == slot) return 0;
            p = e->layers[p].parent_slot;
        }
    }
    l->parent_slot = parent;
    SOA(e->model_fields, LAYER_FIELD_ANCHOR_X, slot) =
        SOA(e->present_fields, LAYER_FIELD_ANCHOR_X, slot) = c->anchor_x;
    SOA(e->model_fields, LAYER_FIELD_ANCHOR_Y, slot) =
        SOA(e->present_fields, LAYER_FIELD_ANCHOR_Y, slot) = c->anchor_y;
    l->soa_owned_mask |= (1u << LAYER_FIELD_ANCHOR_X) |
                         (1u << LAYER_FIELD_ANCHOR_Y);
    if (c->has_matrix) {
        for (int i = 0; i < 16; i++) {
            int field = LAYER_FIELD_MAT_0 + i;
            SOA(e->model_fields, field, slot) =
                SOA(e->present_fields, field, slot) = c->matrix[i];
            l->soa_owned_mask |= 1u << field;
        }
    }
    l->clip_enabled = c->clip_enabled;
    l->clip_x = c->clip_x; l->clip_y = c->clip_y;
    l->clip_w = c->clip_w; l->clip_h = c->clip_h;
    e->dirty = 1;
    return 1;
}

int layer_engine_texture_rgba(LayerEngine* e, int w, int h,
                              const void* pixels, size_t byte_length) {
    if (!e || !pixels || w <= 0 || h <= 0 ||
        byte_length < (size_t)w * h * 4 || e->texture_handle_count >= MAX_LAYERS)
        return 0;
    LayerTexture* t = (LayerTexture*)calloc(1, sizeof(*t));
    if (!t) return 0;
    t->pixels = (uint32_t*)malloc((size_t)w * h * 4);
    if (!t->pixels) { free(t); return 0; }
    memcpy(t->pixels, pixels, (size_t)w * h * 4);
    t->w = w; t->h = h; t->gpu_dirty = 1; t->refs = 1;
    t->handle = ++e->texture_handle_count;
    t->signature = 0x80000000u | (uint32_t)t->handle;
    t->next = e->textures; e->textures = t;
    e->texture_handles[t->handle - 1] = t;
    return t->handle;
}

int layer_engine_texture_update_rgba(LayerEngine* e, int texture_id,
                                     int w, int h, const void* pixels,
                                     size_t byte_length) {
    if (!e || texture_id <= 0 || texture_id > e->texture_handle_count ||
        !pixels || w <= 0 || h <= 0 || byte_length < (size_t)w*h*4) return 0;
    LayerTexture* t = e->texture_handles[texture_id-1];
    if (!t || t->gl_surface_handle) return 0;
    size_t bytes = (size_t)w*h*4;
    uint32_t* next = (uint32_t*)realloc(t->pixels, bytes);
    if (!next) return 0;
    memcpy(next, pixels, bytes);
    t->pixels = next; t->w = w; t->h = h; t->gpu_dirty = 1;
    e->dirty = 1;
    return texture_id;
}

/* Queue a painted texture for upload on the next frame, whether or not any
 * layer draws it. Called from the JS thread under the app lock; the worker
 * drains the flags in gpu_draw. */
int layer_engine_texture_upload(LayerEngine* e, int texture_id) {
    if (!e || texture_id <= 0 || texture_id > e->texture_handle_count) return 0;
    LayerTexture* t = e->texture_handles[texture_id - 1];
    if (!t || t->gl_surface_handle) return 0;
    if (!t->want_upload) { t->want_upload = 1; e->pending_uploads++; }
    e->dirty = 1;
    return 1;
}

int layer_engine_set_texture(LayerEngine* e, const char* owner,
                             const char* key, int texture_id) {
    if (!e || texture_id <= 0 || texture_id > e->texture_handle_count) return 0;
    int slot = find_layer(e, owner ? owner : "", key ? key : "");
    LayerTexture* texture = e->texture_handles[texture_id - 1];
    if (slot < 0 || !texture) return 0;
    Layer* l = &e->layers[slot];
    if (l->content != texture) {
        release_texture(e, l->content);
        l->content = texture;
        texture->refs++;
    }
    SOA(e->model_fields, LAYER_FIELD_TEX_ID, slot) =
        SOA(e->present_fields, LAYER_FIELD_TEX_ID, slot) = (float)texture_id;
    e->dirty = 1;
    return 1;
}

int layer_engine_gl_create_buffer(LayerEngine* e, const char* owner,
                                  const float* values, size_t count) {
    if (!e || !values || !count || e->gl_buffer_count >= GL_RESOURCE_CAP) return 0;
    AppGLBuffer* b = &e->gl_buffers[e->gl_buffer_count];
    b->values = (float*)malloc(count * sizeof(float));
    if (!b->values) return 0;
    memcpy(b->values, values, count * sizeof(float));
    snprintf(b->owner, sizeof(b->owner), "%s", owner ? owner : "");
    b->count = count;
    b->gpu_dirty = 1;
    e->gl_dirty = e->dirty = 1;
    return ++e->gl_buffer_count;
}

int layer_engine_gl_create_program(LayerEngine* e, const char* owner,
                                   const char* vertex_source,
                                   const char* fragment_source) {
    if (!e || !vertex_source || !fragment_source ||
        e->gl_program_count >= GL_RESOURCE_CAP) return 0;
    AppGLProgram* p = &e->gl_programs[e->gl_program_count];
    p->vertex_source = strdup(vertex_source);
    p->fragment_source = strdup(fragment_source);
    if (!p->vertex_source || !p->fragment_source) {
        free(p->vertex_source); free(p->fragment_source);
        memset(p, 0, sizeof(*p));
        return 0;
    }
    snprintf(p->owner, sizeof(p->owner), "%s", owner ? owner : "");
    p->gpu_dirty = 1;
    e->gl_dirty = e->dirty = 1;
    return ++e->gl_program_count;
}

int layer_engine_gl_create_surface(LayerEngine* e, const char* owner,
                                   int w, int h, int* texture_id) {
    if (!e || w <= 0 || h <= 0 || e->gl_surface_count >= GL_RESOURCE_CAP ||
        e->texture_handle_count >= MAX_LAYERS) return 0;
    LayerTexture* t = (LayerTexture*)calloc(1, sizeof(*t));
    if (!t) return 0;
    t->w = w; t->h = h; t->refs = 1;
    t->handle = ++e->texture_handle_count;
    t->signature = 0xc0000000u | (uint32_t)t->handle;
    t->next = e->textures; e->textures = t;
    e->texture_handles[t->handle - 1] = t;

    AppGLSurface* s = &e->gl_surfaces[e->gl_surface_count];
    snprintf(s->owner, sizeof(s->owner), "%s", owner ? owner : "");
    s->w = w; s->h = h; s->texture_handle = t->handle;
    int handle = ++e->gl_surface_count;
    t->gl_surface_handle = handle;
    if (texture_id) *texture_id = t->handle;
    e->gl_dirty = e->dirty = 1;
    return handle;
}

int layer_engine_gl_uniform(LayerEngine* e, const char* owner,
                            int program_id, const char* name) {
    if (!e || program_id <= 0 || program_id > e->gl_program_count ||
        !name || !*name || e->gl_uniform_count >= GL_RESOURCE_CAP) return 0;
    AppGLUniform* u = &e->gl_uniform_handles[e->gl_uniform_count];
    snprintf(u->owner, sizeof(u->owner), "%s", owner ? owner : "");
    snprintf(u->name, sizeof(u->name), "%s", name);
    u->program_handle = program_id;
    u->location = -1;
    return ++e->gl_uniform_count;
}

uint32_t* layer_engine_gl_command_words(LayerEngine* e, size_t* word_count) {
    if (word_count) *word_count = e ? (size_t)GL_COMMAND_CAP * 4 : 0;
    return e ? e->gl_commands : NULL;
}

float* layer_engine_gl_uniform_values(LayerEngine* e, size_t* float_count) {
    if (float_count) *float_count = e ? GL_UNIFORM_FLOAT_CAP : 0;
    return e ? e->gl_uniform_values : NULL;
}

uint32_t* layer_engine_gl_control(LayerEngine* e, size_t* word_count) {
    if (word_count) *word_count = e ? 8 : 0;
    return e ? e->gl_control_words : NULL;
}

int layer_engine_gl_commit(LayerEngine* e, uint32_t head) {
    if (!e) return 0;
    uint32_t pending = head - e->gl_command_tail;
    if (pending > GL_COMMAND_CAP) pending = GL_COMMAND_CAP;
    __atomic_store_n(&e->gl_control_words[1], head, __ATOMIC_RELEASE);
    e->gl_dirty = e->dirty = pending > 0 ? 1 : e->dirty;
    return (int)pending;
}

int layer_engine_card(LayerEngine* e, const char* owner, const char* key,
                      const LayerCardSpec* c, const LayerTarget* initial) {
    return card_impl(e, owner, key, c, initial, 0);
}

/* Descending, so popping from the tail of the free list yields ascending slots. */
static int compare_slot_desc(const void* a, const void* b) {
    int av = *(const int*)a, bv = *(const int*)b;
    return av < bv ? 1 : av > bv ? -1 : 0;
}

/* Renew liveness for a whole prefix without re-declaring its cards.
 *
 * Render liveness frees anything a full JS render did not declare, so a widget
 * with a 16K retained scene has to re-declare all of it on every repaint —
 * measured at 13ms just to find and update layers whose contents never
 * changed, which is a dropped frame during a page swipe. When the caller knows
 * the cards are unchanged, this stamps the current generation over the run
 * instead: one prefix compare per live layer, no hashing and no spec copy. */
int layer_engine_keep_prefix(LayerEngine* e, const char* owner,
                             const char* prefix) {
    if (!e || !owner || !prefix || !*prefix) return 0;
    size_t prefix_len = strlen(prefix);
    int kept = 0;
    for (int i = 0; i < e->count; i++) {
        Layer* l = &e->layers[e->active_slots[i]];
        if (strcmp(l->owner, owner) || strncmp(l->key, prefix, prefix_len))
            continue;
        l->seen_generation = e->generation;
        kept++;
    }
    return kept;
}

int layer_engine_card_grid(LayerEngine* e, const char* owner,
                           const char* key_prefix, const char* hit_prefix,
                           int count, int columns, float x, float y,
                           float cell_w, float cell_h,
                           const LayerCardSpec* card, const LayerTarget* initial) {
    if (!e || !owner || !key_prefix || !card || count < 0 || columns < 1) return 0;
    if (count > MAX_LAYERS) count = MAX_LAYERS;
    int made = 0;
    /* snprintf twice per layer plus a spec hash per layer dominated this loop:
     * 16,368 cards cost 26ms, which lands as a dropped frame when the grid is
     * declared during a page swipe. The suffix is an ascending integer and the
     * spec never changes, so write the digits directly and hash once. */
    uint32_t shared_hash = card_hash(card);
    /* Hand the run ascending slots. The free list is LIFO, so after a page's
     * worth of layers is discarded the next bulk declaration gets them back in
     * release order — a permutation that scatters the field across the SoA
     * arrays and denies callers the "one contiguous run" assumption that lets
     * them address particles by arithmetic instead of by key lookup. Sorting
     * the window we are about to consume costs ~1ms at 16K and pays for itself
     * in cache locality alone. */
    if (count > 64 && count <= e->free_count) {
        int* window = e->free_slots + (e->free_count - count);
        qsort(window, (size_t)count, sizeof(int), compare_slot_desc);
    }
    char key[KEY_LEN], hit[HIT_LEN];
    size_t key_len = strlen(key_prefix);
    if (key_len > KEY_LEN - 12) key_len = KEY_LEN - 12;
    memcpy(key, key_prefix, key_len);
    size_t hit_len = 0;
    if (hit_prefix) {
        hit_len = strlen(hit_prefix);
        if (hit_len > HIT_LEN - 12) hit_len = HIT_LEN - 12;
        memcpy(hit, hit_prefix, hit_len);
    }
    for (int i = 0; i < count; i++) {
        char digits[12];
        int n = 0, v = i;
        do { digits[n++] = (char)('0' + v % 10); v /= 10; } while (v);
        for (int d = 0; d < n; d++) {
            key[key_len + d] = digits[n - 1 - d];
            if (hit_prefix) hit[hit_len + d] = digits[n - 1 - d];
        }
        key[key_len + n] = 0;
        if (hit_prefix) hit[hit_len + n] = 0;
        LayerCardSpec c = *card;
        c.hit = hit_prefix ? hit : card->hit;
        LayerTarget at = initial ? *initial : (LayerTarget){0};
        at.cx = x + (i % columns + .5f) * cell_w;
        at.cy = y + (i / columns + .5f) * cell_h;
        at.mask |= LAYER_CX | LAYER_CY;
        c.z = card->z + i;
        if (!card_impl(e, owner, key, &c, &at, shared_hash)) break;
        made++;
    }
    return made;
}

void layer_engine_clear_owner(LayerEngine* e, const char* owner) {
    if (!e) return;
    for (int i = e->count - 1; i >= 0; i--) {
        int slot = e->active_slots[i];
        if (owner && strcmp(e->layers[slot].owner, owner)) continue;
        release_layer_slot(e, slot);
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
    e->render_when_idle = 0;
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
        int slot = e->active_slots[i];
        Layer* l = &e->layers[slot];
        if (strcmp(l->owner, owner) || strncmp(l->key, prefix, prefix_len)) continue;
        release_layer_slot(e, slot);
        removed++;
    }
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

static int compare_sort_key(const void* a, const void* b) {
    uint64_t av = *(const uint64_t*)a, bv = *(const uint64_t*)b;
    return av < bv ? -1 : av > bv ? 1 : 0;
}

static int layer_order(LayerEngine* e) {
    if (!e || !e->order || !e->sort_keys) return 0;
    if (!e->order_dirty) return e->count;
    for (int i = 0; i < e->count; i++) {
        int slot = e->active_slots[i];
        uint32_t z_order = (uint32_t)e->layers[slot].z ^ 0x80000000u;
        e->sort_keys[i] = ((uint64_t)z_order << 32) | (uint32_t)slot;
    }
    qsort(e->sort_keys, (size_t)e->count, sizeof(uint64_t), compare_sort_key);
    for (int i = 0; i < e->count; i++) e->order[i] = (int)e->sort_keys[i];
    e->order_dirty = 0;
    return e->count;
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

static void project_layer_point_depth(const LayerEngine* e, int slot, float lx, float ly,
                                      float* out_x, float* out_y, int depth) {
    const float* p = e->present_fields;
    float ax = SOA(p, LAYER_FIELD_ANCHOR_X, slot);
    float ay = SOA(p, LAYER_FIELD_ANCHOR_Y, slot);
    float w = SOA(p, LAYER_FIELD_BOUNDS_W, slot);
    float h = SOA(p, LAYER_FIELD_BOUNDS_H, slot);
    float x = lx - ax * w, y = ly - ay * h;
    const float* m = p + (size_t)LAYER_FIELD_MAT_0 * LAYER_MAX_LAYERS + slot;
    #define MF(i) m[(size_t)(i) * LAYER_MAX_LAYERS]
    float qx = MF(0) * x + MF(4) * y + MF(12);
    float qy = MF(1) * x + MF(5) * y + MF(13);
    float qw = MF(3) * x + MF(7) * y + MF(15);
    if (fabsf(qw) < 1e-6f) qw = qw < 0 ? -1e-6f : 1e-6f;
    float px = SOA(p, LAYER_FIELD_POS_X, slot) + qx / qw;
    float py = SOA(p, LAYER_FIELD_POS_Y, slot) + qy / qw;
    #undef MF
    int parent = e->layers[slot].parent_slot;
    if (parent >= 0 && depth < 64)
        project_layer_point_depth(e, parent, px, py, out_x, out_y, depth + 1);
    else { *out_x = px; *out_y = py; }
}

static void project_layer_point(const LayerEngine* e, int slot, float lx, float ly,
                                float* out_x, float* out_y) {
    project_layer_point_depth(e, slot, lx, ly, out_x, out_y, 0);
}

static int unproject_layer_point_depth(const LayerEngine* e, int slot, float sx, float sy,
                                        float* out_lx, float* out_ly, int depth) {
    int parent = e->layers[slot].parent_slot;
    if (parent >= 0 && depth < 64) {
        float px, py;
        if (!unproject_layer_point_depth(e, parent, sx, sy, &px, &py, depth + 1)) return 0;
        sx = px; sy = py;
    }
    const float* p = e->present_fields;
    const float* m = p + (size_t)LAYER_FIELD_MAT_0 * LAYER_MAX_LAYERS + slot;
    #define MF(i) m[(size_t)(i) * LAYER_MAX_LAYERS]
    float a = MF(0), b = MF(4), c = MF(12);
    float d = MF(1), f = MF(5), g = MF(13);
    float h = MF(3), i = MF(7), j = MF(15);
    float A = f*j-g*i, B = c*i-b*j, C = b*g-c*f;
    float D = g*h-d*j, E = a*j-c*h, F = c*d-a*g;
    float G = d*i-f*h, H = b*h-a*i, I = a*f-b*d;
    float det = a*A+b*D+c*G;
    #undef MF
    if (fabsf(det) < 1e-8f) return 0;
    float x = sx - SOA(p, LAYER_FIELD_POS_X, slot);
    float y = sy - SOA(p, LAYER_FIELD_POS_Y, slot);
    float qx = A*x+B*y+C, qy = D*x+E*y+F, qw = G*x+H*y+I;
    if (fabsf(qw) < 1e-8f) return 0;
    float w = SOA(p, LAYER_FIELD_BOUNDS_W, slot);
    float hh = SOA(p, LAYER_FIELD_BOUNDS_H, slot);
    *out_lx = qx / qw + SOA(p, LAYER_FIELD_ANCHOR_X, slot) * w;
    *out_ly = qy / qw + SOA(p, LAYER_FIELD_ANCHOR_Y, slot) * hh;
    return 1;
}

static int unproject_layer_point(const LayerEngine* e, int slot, float sx, float sy,
                                  float* out_lx, float* out_ly) {
    return unproject_layer_point_depth(e, slot, sx, sy, out_lx, out_ly, 0);
}

static int point_inside_clips(const LayerEngine* e, int slot, float sx, float sy) {
    for (int p = slot, depth = 0; p >= 0 && depth < 64;
         p = e->layers[p].parent_slot, depth++) {
        const Layer* l = &e->layers[p];
        if (!l->clip_enabled) continue;
        float x, y;
        if (!unproject_layer_point(e, p, sx, sy, &x, &y)) return 0;
        if (x < l->clip_x || y < l->clip_y ||
            x >= l->clip_x + l->clip_w || y >= l->clip_y + l->clip_h) return 0;
    }
    return 1;
}

static void composite_layer(LayerEngine* e, Layer* l) {
    int slot = (int)(l - e->layers);
    float opacity = SOA(e->present_fields, LAYER_FIELD_OPACITY, slot);
    if (!l->content || !l->content->pixels || opacity <= .001f) return;
    float qx[4], qy[4];
    project_layer_point(e, slot, 0, 0, &qx[0], &qy[0]);
    project_layer_point(e, slot, 0, l->h, &qx[1], &qy[1]);
    project_layer_point(e, slot, l->w, 0, &qx[2], &qy[2]);
    project_layer_point(e, slot, l->w, l->h, &qx[3], &qy[3]);
    float minx=qx[0], maxx=qx[0], miny=qy[0], maxy=qy[0];
    for (int q=1;q<4;q++){ if(qx[q]<minx)minx=qx[q]; if(qx[q]>maxx)maxx=qx[q];
                           if(qy[q]<miny)miny=qy[q]; if(qy[q]>maxy)maxy=qy[q]; }
    int x0 = (int)floorf(minx), x1 = (int)ceilf(maxx);
    int y0 = (int)floorf(miny), y1 = (int)ceilf(maxy);
    if (x0 < 0) x0 = 0; if (y0 < 0) y0 = 0;
    if (x1 > e->fb->w) x1 = e->fb->w; if (y1 > e->fb->h) y1 = e->fb->h;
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

/* Sample the frames the layer compositor actually produces. A long idle gap
 * starts a fresh window instead of reporting the event-driven renderer as
 * near-zero FPS. Metric layers rebuild their tiny cached texture only when the
 * rounded value changes; JavaScript never polls and never drives this meter. */
/* Rolling 500ms window over the three counters. Runs every worker frame,
 * including the ones that decide there is nothing to draw. */
static void sample_rates(LayerEngine* e, int64_t now_ms) {
    if (!e->rate_window_ms) { e->rate_window_ms = now_ms; return; }
    int64_t elapsed = now_ms - e->rate_window_ms;
    if (elapsed < 500) return;
    int present = (int)((float)e->present_frames * 1000.0f / (float)elapsed + .5f);
    int animate = (int)((float)e->animate_frames * 1000.0f / (float)elapsed + .5f);
    int update  = (int)((float)e->update_events  * 1000.0f / (float)elapsed + .5f);
    /* A meter that stops when the scene stops reads as "still 88 FPS" forever,
     * which is the opposite of what an idle page is doing. Refresh it exactly
     * once, on the transition to idle: repainting for every change would mean
     * recompositing a 16K scene twice a second to redraw a number, and P95
     * went to 345ms doing precisely that. */
    if ((present == 0 && e->present_label != 0) ||
        (update == 0 && e->update_label != 0)) e->dirty = 1;
    e->present_label = present;
    e->animate_label = animate;
    e->update_label = update;
    e->present_frames = e->animate_frames = e->update_events = 0;
    e->rate_window_ms = now_ms;
}

static int sample_fps(LayerEngine* e, int64_t now_ms) {
    (void)0;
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
        Layer* l = &e->layers[e->active_slots[i]];
        /* FPS means frames the panel got. The app's update rate is a separate
         * number and gets its own slot, because a page presenting at 90 off a
         * single commit and a page committing 90 times a second look identical
         * in one figure and are opposite claims. */
        if (l->metric == LAYER_METRIC_FPS)
            snprintf(l->label, sizeof(l->label), "%d FPS  %d UPD",
                     e->present_label ? e->present_label : rounded,
                     e->update_label);
        else if (l->metric == LAYER_METRIC_PERF)
            snprintf(l->label, sizeof(l->label), "%dL  %d FPS  %d UPD  P95 %dms",
                     e->count, e->present_label ? e->present_label : rounded,
                     e->update_label, p95_rounded);
        else continue;
        rebuild_texture(e, l);
        changed = 1;
    }
    return changed;
}

static int advance_and_composite(LayerEngine* e, int64_t now_ms) {
    int changed = e->dirty | sample_fps(e, now_ms);
    changed |= drain_field_patches(e, now_ms) > 0;
    changed |= advance_field_anims(e, now_ms);
    for (int i = 0; i < e->count; i++) {
        int slot = e->active_slots[i];
        changed |= advance_layer(&e->layers[slot], now_ms);
        sync_legacy_fields(e, slot);
    }
    int n = layer_order(e);
    for (int i = 0; i < n; i++) composite_layer(e, &e->layers[e->order[i]]);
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

static int point_in_layer(const LayerEngine* e, const Layer* l, int x, int y) {
    int slot = (int)(l - e->layers);
    if (!l->hit[0] || SOA(e->present_fields, LAYER_FIELD_OPACITY, slot) <= .02f)
        return 0;
    if (!point_inside_clips(e, slot, x, y)) return 0;
    float lx, ly;
    if (!unproject_layer_point(e, slot, x, y, &lx, &ly)) return 0;
    return lx >= 0 && lx < l->w && ly >= 0 && ly < l->h;
}

int layer_engine_hit_test(LayerEngine* e, int x, int y, char* hit, size_t hit_size,
                          char* owner, size_t owner_size) {
    if (!e) return 0;
    layer_engine_app_lock(e);
    int n = layer_order(e);
    for (int i = n - 1; i >= 0; i--) {
        Layer* l = &e->layers[e->order[i]];
        if (!point_in_layer(e, l, x, y)) continue;
        snprintf(hit, hit_size, "%s", l->hit);
        snprintf(owner, owner_size, "%s", l->route_owner);
        layer_engine_app_unlock(e);
        return 1;
    }
    layer_engine_app_unlock(e);
    return 0;
}

int layer_engine_present(LayerEngine* e, const char* owner, const char* key, LayerTarget* out) {
    if (!e || !out) return 0;
    int i = find_layer(e, owner ? owner : "", key ? key : "");
    if (i < 0) return 0;
    out->cx = SOA(e->present_fields, LAYER_FIELD_POS_X, i);
    out->cy = SOA(e->present_fields, LAYER_FIELD_POS_Y, i);
    float m0 = SOA(e->present_fields, LAYER_FIELD_MAT_0, i);
    float m1 = SOA(e->present_fields, LAYER_FIELD_MAT_1, i);
    out->scale = sqrtf(m0*m0 + m1*m1);
    out->rotation = atan2f(m1, m0) * 180.0f / (float)M_PI;
    out->opacity = SOA(e->present_fields, LAYER_FIELD_OPACITY, i);
    out->mask = 31;
    return 1;
}

int layer_engine_count(const LayerEngine* e) { return e ? e->count : 0; }

float layer_engine_fps(const LayerEngine* e) { return e ? e->fps : 0.0f; }

float layer_engine_p95_ms(const LayerEngine* e) { return e ? e->frame_p95_ms : 0.0f; }

float layer_engine_worst_ms(const LayerEngine* e) { return e ? e->frame_worst_ms : 0.0f; }

int layer_engine_capacity(void) { return MAX_LAYERS; }

int layer_engine_draw_calls(const LayerEngine* e) { return e ? e->gpu_draw_calls : 0; }

int layer_engine_instance_batches(const LayerEngine* e) {
    return e ? e->gpu_instance_batches : 0;
}

int layer_engine_instances(const LayerEngine* e) { return e ? e->gpu_instances : 0; }
int layer_engine_present_fps(const LayerEngine* e) { return e ? e->present_label : 0; }
int layer_engine_animate_fps(const LayerEngine* e) { return e ? e->animate_label : 0; }
int layer_engine_update_hz(const LayerEngine* e) { return e ? e->update_label : 0; }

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

static int ensure_app_gl_program(AppGLProgram* p) {
    if (!p || p->failed) return 0;
    if (p->gpu_program && !p->gpu_dirty) return 1;
    if (p->gpu_program) glDeleteProgram(p->gpu_program);
    p->gpu_program = 0;
    GLuint vs = compile_shader(GL_VERTEX_SHADER, p->vertex_source);
    GLuint fs = compile_shader(GL_FRAGMENT_SHADER, p->fragment_source);
    if (!vs || !fs) {
        if (vs) glDeleteShader(vs);
        if (fs) glDeleteShader(fs);
        p->failed = 1;
        return 0;
    }
    GLuint program = glCreateProgram();
    glAttachShader(program, vs); glAttachShader(program, fs);
    glLinkProgram(program);
    glDeleteShader(vs); glDeleteShader(fs);
    GLint ok = 0; glGetProgramiv(program, GL_LINK_STATUS, &ok);
    if (!ok) {
        char log[512] = {0};
        glGetProgramInfoLog(program, sizeof(log), NULL, log);
        LOGE("app GL program link failed: %s", log);
        glDeleteProgram(program); p->failed = 1;
        return 0;
    }
    p->gpu_program = program;
    p->gpu_dirty = 0;
    return 1;
}

static int ensure_app_gl_buffer(AppGLBuffer* b) {
    if (!b || !b->values || !b->count) return 0;
    if (!b->gpu_buffer) glGenBuffers(1, &b->gpu_buffer);
    if (!b->gpu_buffer) return 0;
    if (b->gpu_dirty) {
        glBindBuffer(GL_ARRAY_BUFFER, b->gpu_buffer);
        glBufferData(GL_ARRAY_BUFFER, (GLsizeiptr)(b->count * sizeof(float)),
                     b->values, GL_STATIC_DRAW);
        b->gpu_dirty = 0;
    }
    return glGetError() == GL_NO_ERROR;
}

static int begin_app_gl_surface(LayerEngine* e, int surface_id) {
    if (!e || surface_id <= 0 || surface_id > e->gl_surface_count) return 0;
    AppGLSurface* s = &e->gl_surfaces[surface_id - 1];
    if (s->texture_handle <= 0 || s->texture_handle > e->texture_handle_count) return 0;
    LayerTexture* t = e->texture_handles[s->texture_handle - 1];
    if (!t) return 0;
    if (!t->gpu_texture) {
        glGenTextures(1, &t->gpu_texture);
        glBindTexture(GL_TEXTURE_2D, t->gpu_texture);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
        glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, s->w, s->h, 0,
                     GL_RGBA, GL_UNSIGNED_BYTE, NULL);
        t->gpu_dirty = 0;
    }
    if (!s->framebuffer) glGenFramebuffers(1, &s->framebuffer);
    glBindFramebuffer(GL_FRAMEBUFFER, s->framebuffer);
    glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0,
                           GL_TEXTURE_2D, t->gpu_texture, 0);
    if (glCheckFramebufferStatus(GL_FRAMEBUFFER) != GL_FRAMEBUFFER_COMPLETE) {
        LOGE("app GL surface %d framebuffer incomplete", surface_id);
        glBindFramebuffer(GL_FRAMEBUFFER, 0);
        return 0;
    }
    glViewport(0, 0, s->w, s->h);
    /* App GL surfaces draw before the scene and share the context, so the
     * shadow has to learn about this too or the scene will trust a stale one. */
    glDisable(GL_SCISSOR_TEST);
    e->gpu_scissor_on = 0;
    return 1;
}

static GLenum app_gl_mode(uint32_t id) {
    if (id == LAYER_GL_TRIANGLE_STRIP) return GL_TRIANGLE_STRIP;
    if (id == LAYER_GL_LINES) return GL_LINES;
    return GL_TRIANGLES;
}

/* Replay newly published commands with EGL current on the render worker.
 * State is deliberately explicit in the stream, so a batch is self-contained
 * and no JS-visible object ever owns live GL state. */
/* Execute `count` four-word commands. `retain` copies them into the repeat
 * buffer as they run, so the batch that just drew can be drawn again. */
static int exec_app_gl_commands(LayerEngine* e, const uint32_t* cmds, int count,
                                int retain) {
    int current_surface = 0, current_program = 0;
    int changed = 0;
    if (retain) e->gl_repeat_count = 0;
    for (int ci = 0; ci < count; ci++) {
        const uint32_t* c = cmds + (size_t)ci * 4;
        if (retain && e->gl_repeat_count < GL_REPEAT_CAP) {
            memcpy(e->gl_repeat_cmds + (size_t)e->gl_repeat_count * 4, c,
                   4 * sizeof(uint32_t));
            e->gl_repeat_count++;
        }
        uint32_t op = c[0], surface = c[1];
        if ((int)surface != current_surface) {
            if (!begin_app_gl_surface(e, (int)surface)) {
                e->gl_command_tail++;
                continue;
            }
            current_surface = (int)surface;
            current_program = 0;
        }
        if (op == LAYER_GL_CLEAR) {
            uint32_t off = c[2];
            if (off + 3 < GL_UNIFORM_FLOAT_CAP) {
                glClearColor(e->gl_uniform_values[off], e->gl_uniform_values[off+1],
                             e->gl_uniform_values[off+2], e->gl_uniform_values[off+3]);
                glClear(GL_COLOR_BUFFER_BIT);
            }
        } else if (op == LAYER_GL_USE_PROGRAM) {
            int id = (int)c[2];
            if (id > 0 && id <= e->gl_program_count &&
                ensure_app_gl_program(&e->gl_programs[id-1])) {
                glUseProgram(e->gl_programs[id-1].gpu_program);
                current_program = id;
            }
        } else if (op == LAYER_GL_BIND_BUFFER) {
            int id = (int)c[2];
            int size = (int)(c[3] & 0xffffu);
            int stride = (int)(c[3] >> 16);
            if (id > 0 && id <= e->gl_buffer_count && current_program > 0 &&
                size >= 1 && size <= 4 && ensure_app_gl_buffer(&e->gl_buffers[id-1])) {
                AppGLProgram* p = &e->gl_programs[current_program-1];
                GLint loc = glGetAttribLocation(p->gpu_program, "a_position");
                if (loc >= 0) {
                    glBindBuffer(GL_ARRAY_BUFFER, e->gl_buffers[id-1].gpu_buffer);
                    glEnableVertexAttribArray((GLuint)loc);
                    glVertexAttribPointer((GLuint)loc, size, GL_FLOAT, GL_FALSE,
                        stride > 0 ? stride * (int)sizeof(float) : 0, (const void*)0);
                }
            }
        } else if (op == LAYER_GL_UNIFORM1 || op == LAYER_GL_UNIFORM2 ||
                   op == LAYER_GL_UNIFORM4) {
            int id = (int)c[2]; uint32_t off = c[3];
            int n = op == LAYER_GL_UNIFORM1 ? 1 : op == LAYER_GL_UNIFORM2 ? 2 : 4;
            if (id > 0 && id <= e->gl_uniform_count && off + (uint32_t)n <= GL_UNIFORM_FLOAT_CAP) {
                AppGLUniform* u = &e->gl_uniform_handles[id-1];
                int pid = u->program_handle;
                if (pid > 0 && pid <= e->gl_program_count &&
                    ensure_app_gl_program(&e->gl_programs[pid-1])) {
                    AppGLProgram* p = &e->gl_programs[pid-1];
                    if (!u->resolved) {
                        u->location = glGetUniformLocation(p->gpu_program, u->name);
                        u->resolved = 1;
                    }
                    if (current_program != pid) { glUseProgram(p->gpu_program); current_program = pid; }
                    if (u->location >= 0) {
                        const float* v = e->gl_uniform_values + off;
                        if (n == 1) glUniform1fv(u->location, 1, v);
                        else if (n == 2) glUniform2fv(u->location, 1, v);
                        else glUniform4fv(u->location, 1, v);
                    }
                }
            }
        } else if (op == LAYER_GL_DRAW && current_program > 0) {
            uint32_t mode = c[2] >> 24;
            uint32_t first = c[2] & 0x00ffffffu;
            glDrawArrays(app_gl_mode(mode), (GLint)first, (GLsizei)c[3]);
        }
        changed = 1;
    }
    glBindFramebuffer(GL_FRAMEBUFFER, 0);
    glBindBuffer(GL_ARRAY_BUFFER, 0);
    if (e->fb) glViewport(0, 0, e->fb->w, e->fb->h);
    return changed;
}

static int drain_app_gl_commands(LayerEngine* e) {
    if (!e || !e->gpu_ready) return 0;
    uint32_t head = __atomic_load_n(&e->gl_control_words[1], __ATOMIC_ACQUIRE);
    uint32_t pending = head - e->gl_command_tail;
    if (pending > GL_COMMAND_CAP) {
        e->gl_command_tail = head - GL_COMMAND_CAP;
        pending = GL_COMMAND_CAP;
        LOGE("app GL command ring overflow; retained newest %u entries", pending);
    }
    /* The ring is circular and the executor wants a flat run, so linearise the
     * pending window first. It is the same memory either way. */
    static uint32_t linear[GL_COMMAND_CAP * 4];
    int n = 0;
    while (e->gl_command_tail != head && n < GL_COMMAND_CAP) {
        memcpy(linear + (size_t)n * 4,
               e->gl_commands + (size_t)(e->gl_command_tail & (GL_COMMAND_CAP - 1u)) * 4,
               4 * sizeof(uint32_t));
        e->gl_command_tail++;
        n++;
    }
    int changed = exec_app_gl_commands(e, linear, n, e->gl_repeat_enabled);
    e->gl_control_words[2] = e->gl_command_tail;
    e->gl_dirty = 0;
    return changed;
}

/* Re-run the retained batch with the engine's clock in the time slot. Called
 * every vsync while repeat is on: no JS, no commit, no input required. */
static int replay_app_gl_commands(LayerEngine* e, int64_t now_ms) {
    if (!e || !e->gpu_ready || !e->gl_repeat_enabled || e->gl_repeat_count <= 0)
        return 0;
    if (!e->gl_time_origin_ms) e->gl_time_origin_ms = now_ms;
    e->gl_uniform_values[GL_TIME_SLOT] =
        (float)(now_ms - e->gl_time_origin_ms) / 1000.0f;
    e->gl_uniform_values[GL_TIME_SLOT + 1] =
        (float)((now_ms / 16) & 1);
    return exec_app_gl_commands(e, e->gl_repeat_cmds, e->gl_repeat_count, 0);
}

int layer_engine_gl_repeat(LayerEngine* e, int enable) {
    if (!e) return 0;
    e->gl_repeat_enabled = enable ? 1 : 0;
    if (!enable) { e->gl_repeat_count = 0; e->gl_time_origin_ms = 0; }
    return 1;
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

static int create_instance_program(LayerEngine* e) {
    const char* version = (const char*)glGetString(GL_VERSION);
    if (!version || !strstr(version, "OpenGL ES 3.")) return 0;
    static const char* vertex_source =
        "#version 300 es\n"
        "layout(location=0) in vec2 a_corner;\n"
        "layout(location=1) in vec4 a_center_axis_x;\n"
        "layout(location=2) in vec4 a_axis_y_opacity;\n"
        "uniform vec2 u_viewport;\n"
        "uniform float u_offset_x;\n"
        "out vec2 v_uv;\n"
        "out float v_opacity;\n"
        "void main(){\n"
        " vec2 center=a_center_axis_x.xy+vec2(u_offset_x,0.0);\n"
        " vec2 p=center+a_corner.x*a_center_axis_x.zw+a_corner.y*a_axis_y_opacity.xy;\n"
        " gl_Position=vec4(p.x*2.0/u_viewport.x-1.0,1.0-p.y*2.0/u_viewport.y,0.0,1.0);\n"
        " v_uv=a_corner*0.5+0.5; v_opacity=a_axis_y_opacity.z;\n"
        "}\n";
    static const char* fragment_source =
        "#version 300 es\n"
        "precision mediump float;\n"
        "uniform sampler2D u_tex;\n"
        "uniform float u_filter;\n"
        "uniform vec2 u_texel;\n"
        "in vec2 v_uv;\n"
        "in float v_opacity;\n"
        "out vec4 frag_color;\n"
        "void main(){\n"
        " vec4 c=texture(u_tex,v_uv);\n"
        " if(u_filter>0.5){\n"
        "  c=vec4(0.0);\n"
        "  for(int iy=-2;iy<=2;iy++){\n"
        "   for(int ix=-2;ix<=2;ix++){\n"
        "    c+=texture(u_tex,v_uv+vec2(float(ix),float(iy))*u_texel*1.5)*0.04;\n"
        "   }\n"
        "  }\n"
        " }\n"
        " frag_color=vec4(c.rgb,c.a*v_opacity);\n"
        "}\n";
    GLuint vs = compile_shader(GL_VERTEX_SHADER, vertex_source);
    GLuint fs = compile_shader(GL_FRAGMENT_SHADER, fragment_source);
    if (!vs || !fs) {
        if (vs) glDeleteShader(vs);
        if (fs) glDeleteShader(fs);
        return 0;
    }
    e->gpu_instance_program = glCreateProgram();
    glAttachShader(e->gpu_instance_program, vs);
    glAttachShader(e->gpu_instance_program, fs);
    glLinkProgram(e->gpu_instance_program);
    glDeleteShader(vs);
    glDeleteShader(fs);
    GLint ok = 0;
    glGetProgramiv(e->gpu_instance_program, GL_LINK_STATUS, &ok);
    if (!ok) {
        char log[512] = {0};
        glGetProgramInfoLog(e->gpu_instance_program, sizeof(log), NULL, log);
        LOGE("GL instance program link failed: %s", log);
        glDeleteProgram(e->gpu_instance_program);
        e->gpu_instance_program = 0;
        return 0;
    }
    e->gpu_instance_sampler = glGetUniformLocation(e->gpu_instance_program, "u_tex");
    e->gpu_instance_filter = glGetUniformLocation(e->gpu_instance_program, "u_filter");
    e->gpu_instance_texel = glGetUniformLocation(e->gpu_instance_program, "u_texel");
    e->gpu_instance_viewport = glGetUniformLocation(e->gpu_instance_program, "u_viewport");
    e->gpu_instance_offset_x = glGetUniformLocation(e->gpu_instance_program, "u_offset_x");
    static const GLfloat corners[8] = { -1,-1, -1,1, 1,-1, 1,1 };
    glGenBuffers(1, &e->gpu_corner_vbo);
    glBindBuffer(GL_ARRAY_BUFFER, e->gpu_corner_vbo);
    glBufferData(GL_ARRAY_BUFFER, sizeof(corners), corners, GL_STATIC_DRAW);
    glGenBuffers(1, &e->gpu_instance_vbo);
    glBindBuffer(GL_ARRAY_BUFFER, 0);
    if (!e->gpu_corner_vbo || !e->gpu_instance_vbo || glGetError() != GL_NO_ERROR)
        return 0;
    e->gpu_instancing = 1;
    return 1;
}

static void gpu_detach_current(LayerEngine* e) {
    if (!e) return;
    if (e->egl_display != EGL_NO_DISPLAY) {
        eglMakeCurrent(e->egl_display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
        if (e->egl_context != EGL_NO_CONTEXT) {
            /* Make it current once more while deleting objects. Some drivers
             * tolerate deletes after unbind, but GLES does not promise it. */
            if (e->egl_surface != EGL_NO_SURFACE)
                eglMakeCurrent(e->egl_display, e->egl_surface, e->egl_surface, e->egl_context);
            for (LayerTexture* texture = e->textures; texture; texture = texture->next) {
                if (texture->gpu_texture) glDeleteTextures(1, &texture->gpu_texture);
                texture->gpu_texture = 0;
                texture->gpu_dirty = 1;
            }
            for (int i = 0; i < e->gl_surface_count; i++) {
                if (e->gl_surfaces[i].framebuffer)
                    glDeleteFramebuffers(1, &e->gl_surfaces[i].framebuffer);
                e->gl_surfaces[i].framebuffer = 0;
            }
            for (int i = 0; i < e->gl_buffer_count; i++) {
                if (e->gl_buffers[i].gpu_buffer)
                    glDeleteBuffers(1, &e->gl_buffers[i].gpu_buffer);
                e->gl_buffers[i].gpu_buffer = 0;
                e->gl_buffers[i].gpu_dirty = 1;
            }
            for (int i = 0; i < e->gl_program_count; i++) {
                if (e->gl_programs[i].gpu_program)
                    glDeleteProgram(e->gl_programs[i].gpu_program);
                e->gl_programs[i].gpu_program = 0;
                e->gl_programs[i].gpu_dirty = 1;
                e->gl_programs[i].failed = 0;
            }
            for (int i = 0; i < e->gl_uniform_count; i++) {
                e->gl_uniform_handles[i].resolved = 0;
                e->gl_uniform_handles[i].location = -1;
            }
            if (e->gpu_delete_count > 0)
                glDeleteTextures(e->gpu_delete_count, e->gpu_delete_queue);
            e->gpu_delete_count = 0;
            if (e->gpu_base_texture) glDeleteTextures(1, &e->gpu_base_texture);
            if (e->gpu_swipe_texture) glDeleteTextures(1, &e->gpu_swipe_texture);
            if (e->gpu_corner_vbo) glDeleteBuffers(1, &e->gpu_corner_vbo);
            if (e->gpu_regular_vbo) glDeleteBuffers(1, &e->gpu_regular_vbo);
            if (e->gpu_instance_vbo) glDeleteBuffers(1, &e->gpu_instance_vbo);
            if (e->gpu_instance_program) glDeleteProgram(e->gpu_instance_program);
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
    e->gpu_instance_program = 0;
    e->gpu_corner_vbo = 0;
    e->gpu_regular_vbo = 0;
    e->gpu_instance_vbo = 0;
    e->gpu_instancing = 0;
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
    e->render_when_idle = 0;
    e->swipe_cleanup_on_render = 0;
    e->swipe_link_count = 0;
}

static int gpu_attach_current(LayerEngine* e, ANativeWindow* window) {
    if (!e || !window) return 0;
    if (e->gpu_ready && e->gpu_window == window) return 1;
    gpu_detach_current(e);
    e->egl_display = eglGetDisplay(EGL_DEFAULT_DISPLAY);
    if (e->egl_display == EGL_NO_DISPLAY || !eglInitialize(e->egl_display, NULL, NULL)) goto fail;
    const EGLint config_attrs3[] = {
        EGL_SURFACE_TYPE, EGL_WINDOW_BIT,
        EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT_KHR,
        EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8, EGL_ALPHA_SIZE, 8,
        EGL_NONE
    };
    const EGLint config_attrs2[] = {
        EGL_SURFACE_TYPE, EGL_WINDOW_BIT,
        EGL_RENDERABLE_TYPE, EGL_OPENGL_ES2_BIT,
        EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8, EGL_ALPHA_SIZE, 8,
        EGL_NONE
    };
    EGLConfig config = NULL;
    EGLint count = 0;
    int es_version = 3;
    if (!eglChooseConfig(e->egl_display, config_attrs3, &config, 1, &count) || count < 1) {
        count = 0; es_version = 2;
        if (!eglChooseConfig(e->egl_display, config_attrs2, &config, 1, &count) || count < 1)
            goto fail;
    }
    EGLint context_attrs[] = { EGL_CONTEXT_CLIENT_VERSION, es_version, EGL_NONE };
    e->egl_context = eglCreateContext(e->egl_display, config, EGL_NO_CONTEXT, context_attrs);
    if (e->egl_context == EGL_NO_CONTEXT) goto fail;
    e->egl_surface = eglCreateWindowSurface(e->egl_display, config, window, NULL);
    if (e->egl_surface == EGL_NO_SURFACE) goto fail;
    if (!eglMakeCurrent(e->egl_display, e->egl_surface, e->egl_surface, e->egl_context)) goto fail;
    if (!create_gpu_program(e)) goto fail;
    glGenBuffers(1, &e->gpu_regular_vbo);
    if (!e->gpu_regular_vbo) goto fail;
    if (!create_instance_program(e))
        LOGI("GPU instancing unavailable; using one quad per layer");
    glGenTextures(1, &e->gpu_base_texture);
    if (!e->gpu_base_texture) goto fail;
    e->gpu_window = window;
    e->gpu_ready = 1;
    eglSwapInterval(e->egl_display, 1);
    for (LayerTexture* texture = e->textures; texture; texture = texture->next)
        texture->gpu_dirty = 1;
    LOGI("GPU compositor ready: GLES %s, instancing=%d",
         glGetString(GL_VERSION), e->gpu_instancing);
    return 1;
fail:
    LOGE("GPU compositor unavailable (EGL 0x%x), using software", eglGetError());
    gpu_detach_current(e);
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

static int upload_texture(LayerTexture* texture) {
    if (!texture) return 0;
    if (!texture->pixels) return texture->gpu_texture != 0;
    if (!texture->gpu_texture) glGenTextures(1, &texture->gpu_texture);
    glBindTexture(GL_TEXTURE_2D, texture->gpu_texture);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
    glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, texture->w, texture->h, 0,
                 GL_RGBA, GL_UNSIGNED_BYTE, texture->pixels);
    texture->gpu_dirty = 0;
    return glGetError() == GL_NO_ERROR;
}

#define GPU_STREAM_QUADS 2048
#define GPU_QUAD_BYTES ((int)(16 * sizeof(GLfloat)))
#define GPU_STREAM_BYTES (GPU_STREAM_QUADS * GPU_QUAD_BYTES)

/* Program/buffer/attrib setup is per-STATE, not per-draw. Only an instanced
 * group in between can invalidate it, and that group says so. */
static void gpu_use_regular(LayerEngine* e) {
    if (e->gpu_regular_bound) return;
    glUseProgram(e->gpu_program);
    glBindBuffer(GL_ARRAY_BUFFER, e->gpu_regular_vbo);
    if (e->gpu_instancing) {
        glVertexAttribDivisor(0, 0);
        glVertexAttribDivisor(1, 0);
        glVertexAttribDivisor(2, 0);
        glDisableVertexAttribArray(2);
    }
    glEnableVertexAttribArray((GLuint)e->gpu_pos);
    glEnableVertexAttribArray((GLuint)e->gpu_uv);
    glActiveTexture(GL_TEXTURE0);
    glUniform1i(e->gpu_sampler, 0);
    e->gpu_regular_bound = 1;
}

static void draw_texture_uv(LayerEngine* e, GLuint texture, const GLfloat pos[8],
                            const GLfloat uv[8], float opacity, int blend,
                            int filter, int texture_w, int texture_h) {
    gpu_use_regular(e);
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
    GLfloat vertices[16];
    for (int i = 0; i < 4; i++) {
        vertices[i*4] = pos[i*2]; vertices[i*4+1] = pos[i*2+1];
        vertices[i*4+2] = uv[i*2]; vertices[i*4+3] = uv[i*2+1];
    }
    /* Measured, and the obvious optimisation is the wrong one: writing quads
     * into one streamed buffer with glBufferSubData took the frame from 12ms
     * to 185ms. Each write has to sync against quads the GPU is still reading.
     * A fresh glBufferData per quad lets the driver orphan the storage instead,
     * which is exactly what it wants to do. Leave it alone. */
    glBufferData(GL_ARRAY_BUFFER, sizeof(vertices), vertices, GL_STREAM_DRAW);
    glVertexAttribPointer((GLuint)e->gpu_pos, 2, GL_FLOAT, GL_FALSE,
                          4 * sizeof(GLfloat), (const void*)0);
    glVertexAttribPointer((GLuint)e->gpu_uv, 2, GL_FLOAT, GL_FALSE,
                          4 * sizeof(GLfloat), (const void*)(2 * sizeof(GLfloat)));
    glDrawArrays(GL_TRIANGLE_STRIP, 0, 4);
    e->gpu_draw_calls++;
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
    int slot = (int)(l - e->layers);
    const float local[8] = { 0,0, 0,(float)l->h, (float)l->w,0,
                             (float)l->w,(float)l->h };
    for (int i = 0; i < 4; i++) {
        float x, y;
        project_layer_point(e, slot, local[i*2], local[i*2+1], &x, &y);
        x += offset_x;
        out[i*2] = x * 2.0f / e->fb->w - 1.0f;
        out[i*2+1] = 1.0f - y * 2.0f / e->fb->h;
    }
}

static int layer_is_affine(const LayerEngine* e, int slot) {
    const float* p = e->present_fields;
    if (e->layers[slot].parent_slot >= 0) return 0;
    for (int q = slot, depth = 0; q >= 0 && depth < 64;
         q = e->layers[q].parent_slot, depth++) if (e->layers[q].clip_enabled) return 0;
    return fabsf(SOA(p, LAYER_FIELD_MAT_3, slot)) < 1e-6f &&
           fabsf(SOA(p, LAYER_FIELD_MAT_7, slot)) < 1e-6f &&
           fabsf(SOA(p, LAYER_FIELD_MAT_15, slot) - 1.0f) < 1e-6f;
}

static int layer_screen_clip(const LayerEngine* e, int slot, int out[4]) {
    int have = 0;
    float left=0, top=0, right=(float)e->fb->w, bottom=(float)e->fb->h;
    for (int p=slot,depth=0;p>=0&&depth<64;p=e->layers[p].parent_slot,depth++) {
        const Layer* l=&e->layers[p]; if(!l->clip_enabled) continue;
        float xs[4],ys[4];
        project_layer_point(e,p,l->clip_x,l->clip_y,&xs[0],&ys[0]);
        project_layer_point(e,p,l->clip_x+l->clip_w,l->clip_y,&xs[1],&ys[1]);
        project_layer_point(e,p,l->clip_x,l->clip_y+l->clip_h,&xs[2],&ys[2]);
        project_layer_point(e,p,l->clip_x+l->clip_w,l->clip_y+l->clip_h,&xs[3],&ys[3]);
        float a=xs[0],b=xs[0],c=ys[0],d=ys[0];
        for(int i=1;i<4;i++){if(xs[i]<a)a=xs[i];if(xs[i]>b)b=xs[i];
                             if(ys[i]<c)c=ys[i];if(ys[i]>d)d=ys[i];}
        if(a>left)left=a;if(b<right)right=b;if(c>top)top=c;if(d<bottom)bottom=d;
        have=1;
    }
    out[0]=(int)floorf(left);out[1]=(int)floorf(top);
    out[2]=(int)ceilf(right);out[3]=(int)ceilf(bottom);
    if (!have) return 0;
    return out[2]>out[0] && out[3]>out[1] ? 1 : -1;
}

static void gpu_set_scissor(LayerEngine* e, int on, GLint x, GLint y,
                            GLint w, GLint h) {
    if (on) {
        glEnable(GL_SCISSOR_TEST);
        glScissor(x, y, w, h);
        e->gpu_scissor_on = 1;
        e->gpu_scissor_box[0] = x; e->gpu_scissor_box[1] = y;
        e->gpu_scissor_box[2] = w; e->gpu_scissor_box[3] = h;
    } else {
        glDisable(GL_SCISSOR_TEST);
        e->gpu_scissor_on = 0;
    }
}

static int gpu_prepare_draw(LayerEngine* e) {
    if (!e || !e->gpu_ready) return 0;
    if (!eglMakeCurrent(e->egl_display, e->egl_surface, e->egl_surface, e->egl_context))
        return 0;
    glViewport(0, 0, e->fb->w, e->fb->h);
    e->gpu_regular_bound = 0;
    gpu_use_regular(e);
    e->gpu_draw_calls = 0;
    e->gpu_instance_batches = 0;
    e->gpu_instances = 0;
    return 1;
}

static int draw_instanced_group(LayerEngine* e, int first, int end,
                                float offset_x) {
    if (!e->gpu_instancing || first >= end) return 0;
    Layer* source = &e->layers[e->order[first]];
    LayerTexture* texture = source->content;
    if (!texture) return 0;
    if ((texture->gpu_dirty || !texture->gpu_texture) &&
        !upload_texture(texture)) return 0;
    int count = 0;
    for (int oi = first; oi < end; oi++) {
        Layer* l = &e->layers[e->order[oi]];
        int slot = e->order[oi];
        float opacity = SOA(e->present_fields, LAYER_FIELD_OPACITY, slot);
        if (opacity <= .001f) continue;
        if (!layer_is_affine(e, slot)) return 0;
        float x0,y0,xx,yx,xy,yy;
        project_layer_point(e, slot, 0, 0, &x0, &y0);
        project_layer_point(e, slot, l->w, 0, &xx, &yx);
        project_layer_point(e, slot, 0, l->h, &xy, &yy);
        GLfloat* d = e->instance_data + (size_t)count * INSTANCE_FLOATS;
        d[2] = (xx-x0)*.5f; d[3] = (yx-y0)*.5f;
        d[4] = (xy-x0)*.5f; d[5] = (yy-y0)*.5f;
        d[0] = x0+d[2]+d[4]; d[1] = y0+d[3]+d[5];
        d[6] = opacity;
        d[7] = 0;
        count++;
    }
    if (count < 2) return 0;

    glUseProgram(e->gpu_instance_program);
    e->gpu_regular_bound = 0;
    glActiveTexture(GL_TEXTURE0);
    glBindTexture(GL_TEXTURE_2D, texture->gpu_texture);
    glUniform1i(e->gpu_instance_sampler, 0);
    glUniform1f(e->gpu_instance_filter,
                source->filter == LAYER_FILTER_BLUR ? 1.0f : 0.0f);
    glUniform2f(e->gpu_instance_texel, 1.0f / texture->w, 1.0f / texture->h);
    glUniform2f(e->gpu_instance_viewport, (float)e->fb->w, (float)e->fb->h);
    glUniform1f(e->gpu_instance_offset_x, offset_x);
    glEnable(GL_BLEND);
    glBlendFunc(GL_SRC_ALPHA, GL_ONE_MINUS_SRC_ALPHA);

    glBindBuffer(GL_ARRAY_BUFFER, e->gpu_corner_vbo);
    glEnableVertexAttribArray(0);
    glVertexAttribPointer(0, 2, GL_FLOAT, GL_FALSE, 0, (const void*)0);
    glVertexAttribDivisor(0, 0);
    glBindBuffer(GL_ARRAY_BUFFER, e->gpu_instance_vbo);
    glBufferData(GL_ARRAY_BUFFER, (GLsizeiptr)((size_t)count * INSTANCE_FLOATS *
                 sizeof(GLfloat)), e->instance_data, GL_STREAM_DRAW);
    glEnableVertexAttribArray(1);
    glEnableVertexAttribArray(2);
    glVertexAttribPointer(1, 4, GL_FLOAT, GL_FALSE,
                          INSTANCE_FLOATS * sizeof(GLfloat), (const void*)0);
    glVertexAttribPointer(2, 4, GL_FLOAT, GL_FALSE,
                          INSTANCE_FLOATS * sizeof(GLfloat),
                          (const void*)(4 * sizeof(GLfloat)));
    glVertexAttribDivisor(1, 1);
    glVertexAttribDivisor(2, 1);
    glDrawArraysInstanced(GL_TRIANGLE_STRIP, 0, 4, count);
    e->gpu_draw_calls++;
    e->gpu_instance_batches++;
    e->gpu_instances += count;
    return 1;
}

static int gl_query_scissor_enabled(void);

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
        int n = layer_order(e);
        for (int oi = 0; oi < n;) {
            Layer* first = &e->layers[e->order[oi]];
            int end = oi + 1;
            while (end < n) {
                Layer* candidate = &e->layers[e->order[end]];
                if (candidate->content != first->content ||
                    candidate->filter != first->filter) break;
                end++;
            }
            if (end - oi > 1 && draw_instanced_group(e, oi, end, offset_x)) {
                oi = end;
                continue;
            }
            for (; oi < end; oi++) {
                Layer* l = &e->layers[e->order[oi]];
                int slot = e->order[oi];
                float opacity = SOA(e->present_fields, LAYER_FIELD_OPACITY,
                                    slot);
                if (opacity <= .001f) continue;
                LayerTexture* texture = l->content;
                if (!texture) continue;
                if ((texture->gpu_dirty || !texture->gpu_texture) &&
                    !upload_texture(texture)) continue;
                GLfloat pos[8];
                layer_vertices(e, l, offset_x, pos);
                static const GLfloat layer_uv[8] = { 0,0, 0,1, 1,0, 1,1 };
                static const GLfloat fbo_uv[8] = { 0,1, 0,0, 1,1, 1,0 };
                int prior_scissor;
                GLint prior_box[4] = {0,0,e->fb->w,e->fb->h};
                if (gl_query_scissor_enabled()) {
                    prior_scissor = glIsEnabled(GL_SCISSOR_TEST);
                    if (prior_scissor) glGetIntegerv(GL_SCISSOR_BOX, prior_box);
                } else
                prior_scissor = e->gpu_scissor_on;
                if (prior_scissor && !gl_query_scissor_enabled()) {
                    prior_box[0]=e->gpu_scissor_box[0]; prior_box[1]=e->gpu_scissor_box[1];
                    prior_box[2]=e->gpu_scissor_box[2]; prior_box[3]=e->gpu_scissor_box[3];
                }
                int clip[4];
                int clip_state = layer_screen_clip(e, slot, clip);
                if (clip_state < 0) continue;
                if (clip_state > 0) {
                    int sx=clip[0], sy=e->fb->h-clip[3], sw=clip[2]-clip[0], sh=clip[3]-clip[1];
                    if(prior_scissor){int px=prior_box[0],py=prior_box[1],pr=px+prior_box[2],pt=py+prior_box[3];
                        if(sx<px){sw-=px-sx;sx=px;}if(sy<py){sh-=py-sy;sy=py;}
                        if(sx+sw>pr)sw=pr-sx;if(sy+sh>pt)sh=pt-sy;}
                    gpu_set_scissor(e, 1, sx, sy, sw>0?sw:0, sh>0?sh:0);
                }
                draw_texture_uv(e, texture->gpu_texture, pos,
                                texture->gl_surface_handle ? fbo_uv : layer_uv,
                                opacity, 1, l->filter, l->w, l->h);
                /* Only restore when this layer actually changed the state. */
                if (clip_state > 0) {
                    if (prior_scissor)
                        gpu_set_scissor(e, 1, prior_box[0], prior_box[1],
                                        prior_box[2], prior_box[3]);
                    else gpu_set_scissor(e, 0, 0, 0, 0, 0);
                }
            }
        }
    }
}

static void gpu_finish_draw(LayerEngine* e) {
    if (e->gpu_instancing) {
        glVertexAttribDivisor(0, 0);
        glVertexAttribDivisor(1, 0);
        glVertexAttribDivisor(2, 0);
        glDisableVertexAttribArray(2);
    }
    glDisableVertexAttribArray((GLuint)e->gpu_pos);
    glDisableVertexAttribArray((GLuint)e->gpu_uv);
    glBindBuffer(GL_ARRAY_BUFFER, 0);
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

static int64_t probe_us(void);
static int frame_probe_enabled(void);

/* A/B switch for the fix below: `setprop debug.vibe.glquery 1` restores the
 * old per-layer glIsEnabled/glGetIntegerv, so the two paths can be measured on
 * the same scene instead of across builds. */
static int gl_query_scissor_enabled(void) {
    static int cached = -1;
    if (cached < 0) {
        char value[PROP_VALUE_MAX] = {0};
        cached = __system_property_get("debug.vibe.glquery", value) > 0 &&
                 value[0] && value[0] != '0';
    }
    return cached;
}

static int gpu_draw(LayerEngine* e, int include_layers) {
    int probe0 = frame_probe_enabled();
    int64_t t_p0 = probe0 ? probe_us() : 0;
    if (!gpu_prepare_draw(e)) return 0;
    /* A texture reaches the GPU the first time a layer draws it, which puts the
     * whole upload cost on the frame a page arrives. A widget that painted
     * ahead of time can ask for the upload to happen on an idle frame instead;
     * this is where that request is paid. */
    if (e->pending_uploads) {
        for (LayerTexture* t = e->textures; t; t = t->next) {
            if (!t->want_upload) continue;
            t->want_upload = 0;
            if (t->pixels && (t->gpu_dirty || !t->gpu_texture)) upload_texture(t);
        }
        e->pending_uploads = 0;
    }
    if (probe0) e->probe_prepare_us = probe_us() - t_p0;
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
        gpu_set_scissor(e, 1, 0, sy, e->fb->w, sh);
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
    if (swipe_visible) gpu_set_scissor(e, 0, 0, 0, 0, 0);
    int probe = frame_probe_enabled();
    int64_t t_gl = probe ? probe_us() : 0;
    gpu_finish_draw(e);
    /* Swap blocks on the display's back pressure — most of a frame interval at
     * cadence. The JS/UI thread takes this same mutex for every card(), slot(),
     * present() and commit(), so holding it here makes ordinary widget calls
     * wait on vsync and turns a busy JS render into visible jank. Nothing the
     * swap touches is shared: the EGL context belongs to this thread, and
     * detach joins it rather than tearing EGL down underneath. */
    layer_engine_app_unlock(e);
    int64_t t_swap0 = probe ? probe_us() : 0;
    EGLBoolean swapped = eglSwapBuffers(e->egl_display, e->egl_surface);
    if (swapped) e->present_frames++;
    if (probe) {
        int64_t t_swap1 = probe_us();
        e->probe_gl_us = t_gl ? t_swap0 - t_gl : 0;
        e->probe_swap_us = t_swap1 - t_swap0;
    }
    layer_engine_app_lock(e);
    if (!swapped) return 0;
    e->fb->dirty = 0;
    return 1;
}

static int render_debug_interval_ms(void) {
    char value[PROP_VALUE_MAX] = {0};
    if (__system_property_get("debug.vibe.layer_fps", value) <= 0) return 0;
    long fps = strtol(value, NULL, 10);
    if (fps <= 0) return 0;
    if (fps > 240) fps = 240;
    return (int)(1000 / fps);
}

/* Frame-cost probe. Enabled with `setprop debug.vibe.frameprobe 1`; logs a
 * breakdown for any worker frame over the threshold, so a slow frame can be
 * attributed to lock wait, patch drain, layer advance or the draw itself
 * instead of guessed at from FPS. */
static int64_t probe_us(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000 + ts.tv_nsec / 1000;
}

static int frame_probe_enabled(void) {
    static int cached = -1;
    if (cached < 0) {
        char value[PROP_VALUE_MAX] = {0};
        cached = __system_property_get("debug.vibe.frameprobe", value) > 0 &&
                 value[0] && value[0] != '0';
    }
    return cached;
}

static void render_frame(long frame_time_nanos, void* data) {
    LayerEngine* e = (LayerEngine*)data;
    int probe = frame_probe_enabled();
    int64_t t_enter = probe ? probe_us() : 0;
    layer_engine_app_lock(e);
    int64_t t_locked = probe ? probe_us() : 0;
    int64_t t_patches = t_locked, t_advance = t_locked;
    if (!e->render_thread_running) {
        layer_engine_app_unlock(e);
        return;
    }
    int64_t now_ms = frame_time_nanos / 1000000;
    sample_rates(e, now_ms);
    int interval = render_debug_interval_ms();
    int skip = interval > 0 && e->fps_last_frame_ms > 0 &&
               now_ms - e->fps_last_frame_ms < interval;

    if (e->gpu_capture_swipe_pending) {
        gpu_capture_swipe_snapshot(e);
        e->gpu_capture_swipe_pending = 0;
        e->gpu_capture_done = e->gpu_capture_serial;
        pthread_cond_broadcast(&e->render_cond);
    }
    if (e->gpu_ready && e->gpu_delete_count > 0) {
        glDeleteTextures(e->gpu_delete_count, e->gpu_delete_queue);
        e->gpu_delete_count = 0;
    }
    if (!skip && e->gpu_ready && e->gl_dirty) {
        if (drain_app_gl_commands(e)) e->dirty = 1;
    } else if (!skip && e->gpu_ready && e->gl_repeat_enabled) {
        /* Nothing new from the app: draw the same scene again at the next
         * instant of engine time. This is the frame the app never asked for. */
        if (replay_app_gl_commands(e, now_ms)) e->dirty = 1;
    }
    if (!skip && e->gpu_base_pending) {
        if (!upload_base(e)) {
            e->gpu_ready = 0;
            e->render_thread_running = 0;
        }
        e->gpu_base_pending = 0;
    }
    if (!skip && e->gpu_ready && e->gpu_present_base_pending) {
        e->gpu_present_base_pending = 0;
        gpu_draw(e, 0);
    } else if (!skip && e->gpu_ready && e->gpu_base_texture &&
               (e->dirty || any_active(e))) {
        /* No pending app change means this frame exists purely to advance
         * animation in C -- the case the engine is for. */
        if (!e->dirty) e->animate_frames++;
        e->dirty |= sample_fps(e, now_ms);
        drain_field_patches(e, now_ms);
        advance_field_anims(e, now_ms);
        if (probe) t_patches = probe_us();
        /* Copying legacy state into the SoA arrays costs ~8 scattered writes
         * per layer, at a 64KB stride. Doing that for every layer every frame
         * was 3.5ms of an 11ms budget in a 16K scene, nearly all of it for
         * layers that had not moved. Sync only what the tick changed or what
         * JS just redeclared. */
        for (int i = 0; i < e->count; i++) {
            int slot = e->active_slots[i];
            Layer* l = &e->layers[slot];
            if (advance_layer(l, now_ms) || l->legacy_dirty) {
                sync_legacy_fields(e, slot);
                l->legacy_dirty = 0;
            }
        }
        if (e->swipe_commit_pending) {
            e->swipe_commit_pending = 0;
            e->swipe_transition_active = 1;
        }
        advance_swipe(e, now_ms);
        e->dirty = 0;
        if (probe) t_advance = probe_us();
        if (!gpu_draw(e, 1)) {
            e->gpu_ready = 0;
            e->render_thread_running = 0;
        }
        if (probe) {
            int64_t t_end = probe_us();
            if (t_end - t_enter > 12000)
                LOGI("frameprobe total=%lldus lock=%lldus patch=%lldus adv=%lldus draw=%lldus (prep=%lldus swap=%lldus) layers=%d swipe=%d",
                     (long long)(t_end - t_enter), (long long)(t_locked - t_enter),
                     (long long)(t_patches - t_locked), (long long)(t_advance - t_patches),
                     (long long)(t_end - t_advance), (long long)e->probe_prepare_us,
                     (long long)e->probe_swap_us, e->count,
                     e->swipe_dragging || e->swipe_transition_active);
        }
    }
    int running = e->render_thread_running;
    AChoreographer* choreographer = e->choreographer;
    layer_engine_app_unlock(e);
    if (running && choreographer)
        AChoreographer_postFrameCallback(choreographer, render_frame, e);
}

static void* render_thread_main(void* data) {
    LayerEngine* e = (LayerEngine*)data;
    ALooper* looper = ALooper_prepare(ALOOPER_PREPARE_ALLOW_NON_CALLBACKS);
    AChoreographer* choreographer = AChoreographer_getInstance();
    layer_engine_app_lock(e);
    e->render_looper = looper;
    e->choreographer = choreographer;
    e->render_init_ok = choreographer && gpu_attach_current(e, e->requested_window);
    e->render_init_done = 1;
    pthread_cond_broadcast(&e->render_cond);
    int running = e->render_thread_running && e->render_init_ok;
    layer_engine_app_unlock(e);
    if (running) AChoreographer_postFrameCallback(choreographer, render_frame, e);
    while (running) {
        ALooper_pollOnce(-1, NULL, NULL, NULL);
        layer_engine_app_lock(e);
        running = e->render_thread_running;
        layer_engine_app_unlock(e);
    }
    layer_engine_app_lock(e);
    gpu_detach_current(e);
    e->render_looper = NULL;
    e->choreographer = NULL;
    layer_engine_app_unlock(e);
    return NULL;
}

int layer_engine_gpu_attach(LayerEngine* e, ANativeWindow* window) {
    if (!e || !window) return 0;
    layer_engine_app_lock(e);
    if (e->render_thread_started) {
        int ready = e->gpu_ready && e->gpu_window == window;
        layer_engine_app_unlock(e);
        if (ready) return 1;
        layer_engine_gpu_detach(e);
        return layer_engine_gpu_attach(e, window);
    }
    ANativeWindow_acquire(window);
    e->requested_window = window;
    e->render_thread_running = 1;
    e->render_init_done = e->render_init_ok = 0;
    if (pthread_create(&e->render_thread, NULL, render_thread_main, e) != 0) {
        e->render_thread_running = 0;
        e->requested_window = NULL;
        ANativeWindow_release(window);
        layer_engine_app_unlock(e);
        return 0;
    }
    e->render_thread_started = 1;
    while (!e->render_init_done) pthread_cond_wait(&e->render_cond, &e->mutex);
    int ok = e->render_init_ok;
    layer_engine_app_unlock(e);
    if (!ok) layer_engine_gpu_detach(e);
    return ok;
}

void layer_engine_gpu_detach(LayerEngine* e) {
    if (!e) return;
    layer_engine_app_lock(e);
    if (!e->render_thread_started) {
        gpu_detach_current(e);
        layer_engine_app_unlock(e);
        return;
    }
    e->render_thread_running = 0;
    ALooper* looper = e->render_looper;
    layer_engine_app_unlock(e);
    if (looper) ALooper_wake(looper);
    pthread_join(e->render_thread, NULL);
    layer_engine_app_lock(e);
    e->render_thread_started = 0;
    ANativeWindow* window = e->requested_window;
    e->requested_window = NULL;
    layer_engine_app_unlock(e);
    if (window) ANativeWindow_release(window);
}

static int request_gpu_swipe_capture(LayerEngine* e) {
    if (!e) return 0;
    if (!e->gpu_ready || !e->render_thread_started) {
        return 0;
    }
    uint32_t serial = ++e->gpu_capture_serial;
    e->gpu_capture_swipe_pending = 1;
    while (e->render_thread_running && e->gpu_capture_done != serial)
        pthread_cond_wait(&e->render_cond, &e->mutex);
    int ok = e->gpu_capture_done == serial && e->swipe_snapshot_valid;
    return ok;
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
            sync_legacy_fields(e, layer_i);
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
        sync_legacy_fields(e, from_i);
        sync_legacy_fields(e, to_i);
    }
    e->dirty = 1;
}

static void apply_swipe_header_at_x(LayerEngine* e) {
    float w = e && e->fb ? (float)e->fb->w : 0.0f;
    apply_swipe_header(e, w > 0 ? fabsf(e->swipe_x) / w : 0.0f);
}

/* "C currently owns pixels a JS repaint would fight." Only the page-transition
 * states count: a card easing toward its target is the engine's normal
 * condition and JS may repaint straight over it. */
static int settling_now(const LayerEngine* e) {
    return e && (e->swipe_dragging || e->swipe_anim.active ||
                 e->swipe_commit_pending || e->swipe_transition_active);
}

int layer_engine_settling(const LayerEngine* e) { return settling_now(e); }

/* Ask for one JS render at the moment the transition ends. The engine cannot be
 * wrong about its own transition, which is why this replaces a widget polling
 * on a guessed timer with a bounded retry count. */
void layer_engine_render_when_idle(LayerEngine* e) {
    if (!e) return;
    if (!settling_now(e)) { e->repaint_requested = 1; return; }
    e->render_when_idle = 1;
}

static void advance_swipe_inner(LayerEngine* e, int64_t now_ms);

static void advance_swipe(LayerEngine* e, int64_t now_ms) {
    advance_swipe_inner(e, now_ms);
    if (e->render_when_idle && !settling_now(e)) {
        e->render_when_idle = 0;
        e->repaint_requested = 1;
    }
}

static void advance_swipe_inner(LayerEngine* e, int64_t now_ms) {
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
    (void)now_ms;
    if (!e) return 0;
    layer_engine_app_lock(e);
    if (!e->gpu_ready) { layer_engine_app_unlock(e); return 0; }
    /* A context can still be lost at any swap. Retain the immediate base only
     * on JS renders so software fallback can take over without a blank frame. */
    if (ensure_base(e)) {
        memcpy(e->base, e->fb->pixels, (size_t)e->fb->w * e->fb->h * sizeof(uint32_t));
        e->base_valid = 1;
    }
    e->gpu_base_pending = 1;
    e->dirty = 1;
    e->update_events++;
    layer_engine_app_unlock(e);
    return 1;
}

int layer_engine_gpu_animate_and_present(LayerEngine* e, int64_t now_ms) {
    (void)now_ms;
    return e && e->gpu_ready;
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
    if (e->gpu_ready ? !request_gpu_swipe_capture(e) : !cpu_capture_swipe_snapshot(e))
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
        int captured = e->gpu_ready ? request_gpu_swipe_capture(e)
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
    if (!e) return 0;
    layer_engine_app_lock(e);
    int ok = e->gpu_ready;
    if (ok) {
        e->gpu_base_pending = 1;
        e->gpu_present_base_pending = 1;
    }
    layer_engine_app_unlock(e);
    return ok;
}
