/* Private to the layer engine. Shared by its three parts:
 *   layer_model.c  the retained scene: slots, fields, patches, animation,
 *                  liveness, hit testing, page swipes. Portable C.
 *   layer_cpu.c    the software compositor into the FrameBuffer. Portable C.
 *   layer_gpu.c    the GLES compositor and its Choreographer worker (Android).
 *                  Hosts without GLES link layer_gpu_none.c instead.
 * Nothing here may name an Android or EGL/GLES type: GL objects are stored as
 * unsigned int / int / float, which is what GLuint / GLint / GLfloat are. */
#ifndef LAYER_INTERNAL_H
#define LAYER_INTERNAL_H

#include "layer_engine.h"
#include "layer_log.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <pthread.h>
#include <time.h>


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
    _Alignas(8) double start_ms; /* 8 on every ABI (i386 aligns double to 4) */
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
    unsigned int gpu_texture;
    int gpu_dirty;
    /* What the GPU copy holds (its size), and while rows_partial, the only
     * rows a repaint changed: the upload sends rows [up_y0, up_y1), not the
     * whole texture (a full-screen overlay whose scale bar moved). */
    int gpu_w, gpu_h;
    int rows_partial, up_y0, up_y1;
    int want_upload;
    int refs;
    int gl_surface_handle;
    /* Bumped when the pixels change in place, so damage can tell a repaint of
     * the same texture from no change at all. */
    uint32_t version;
    /* Process-unique identity, never reused: an external presenter (iOS Core
     * Animation) keys its uploaded contents on (serial, version), so a texture
     * freed and reallocated at the same address is never mistaken for the
     * old one. */
    uint32_t serial;
    /* Software compositor (layer_cpu.c opaque_runs): per row, the longest
     * run [lo,hi) of fully opaque texels, for these pixels at this version. */
    int32_t* opaque_runs;
    const uint32_t* opaque_runs_pixels;
    uint32_t opaque_runs_version;
    int opaque_runs_w, opaque_runs_h;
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
    /* Origin (child offset) of the last declaration; a change moves the layer. */
    float origin_x, origin_y;
    uint8_t has_origin;
    uint32_t soa_owned_mask;
    /* Legacy cx/cy/scale/rotation/opacity + w/h changed outside the animation
     * tick and still owe the SoA arrays a copy. */
    uint8_t legacy_dirty;
    int active_index;
    int map_index;
    int parent_slot;
    int child_count;        /* layers whose parent_slot is this one */
    int clip_enabled;
    float clip_x, clip_y, clip_w, clip_h;
    /* What this layer looked like on the last frame damage was collected for:
     * a signature of everything that decides its pixels, and the screen box
     * it covered. damage_force marks a change the signature can't see. */
    uint32_t damage_sig;
    int damage_box[4];      /* x0, y0, x1, y1 */
    uint8_t damage_valid;
    uint8_t damage_force;
} Layer;

/* A layer a view tracker moves (layer_engine_view_declare). mode 1 scale:
 * the layer's centre and scale follow the pinch (a map body, a photo). mode 2
 * anchor: only its anchor point (centre + dx, dy) follows, the layer keeps
 * its size (a map label). base: the pose (cx, cy, scale) at the tracker's
 * reference gesture state; slot: where it was found last (-1 not yet). */
typedef struct {
    char key[KEY_LEN];
    int mode;
    float dx, dy;
    int slot;
    int has_base;
    float base[3];
} ViewTarget;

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
    float* values;          /* vertex data (count floats), or NULL ... */
    uint16_t* indices;      /* ... index data (count uint16) for DRAW_ELEMENTS */
    size_t count;
    unsigned int gpu_buffer;
    int gpu_dirty;
} AppGLBuffer;

typedef struct {
    char owner[OWNER_LEN];
    char* vertex_source;
    char* fragment_source;
    unsigned int gpu_program;
    int gpu_dirty;
    int failed;
} AppGLProgram;

typedef struct {
    char owner[OWNER_LEN];
    int w, h;
    int texture_handle;
    unsigned int framebuffer;
    int depth;                  /* asked for a depth buffer */
    unsigned int depth_rb;      /* executor-owned, depth_w x depth_h */
    int depth_w, depth_h;
} AppGLSurface;

typedef struct {
    char owner[OWNER_LEN];
    int program_handle;
    char name[64];
    int location;
    int resolved;
    int attrib;                 /* 1 = a vertex attribute (gl.attrib), not a uniform */
} AppGLUniform;

/* A painted texture (env.layers.paint/texture) an app shader samples
 * (LAYER_GL_TEXTURE). The executor owns the GL name in its own context and
 * re-uploads when the texture's (serial, version) moves; an entry whose id
 * died is deleted on the next batch. */
#define GL_SAMPLED_CAP 64
typedef struct {
    int handle;
    uint32_t serial, version;
    int w, h, flags;
    unsigned int gl;
} AppGLSampled;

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
    float* instance_data;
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
    /* Texture ids: slot index + 1 + generation * LAYER_MAX_LAYERS. A freed
     * slot (layer_engine_free_texture) goes on texture_free and comes back
     * with the next generation, so a stale id never names the new texture.
     * texture_handle_count is the high-water mark of slots ever used. */
    LayerTexture** texture_handles;
    int texture_handle_count;
    int* texture_free;
    int texture_free_count;
    uint16_t* texture_gen;
    int texture_live;          /* handles currently bound to a texture */
    unsigned int* gpu_delete_queue;
    int gpu_delete_count;
    int gpu_delete_cap;
    AppGLBuffer* gl_buffers;
    AppGLProgram* gl_programs;
    AppGLSurface* gl_surfaces;
    AppGLUniform* gl_uniform_handles;
    int gl_buffer_count;
    int gl_program_count;
    int gl_surface_count;
    int gl_uniform_count;
    AppGLSampled gl_sampled[GL_SAMPLED_CAP];
    int gl_sampled_count;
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
    struct ANativeWindow* gpu_window;
    void* egl_display;
    void* egl_surface;
    void* egl_context;
    unsigned int gpu_program;
    unsigned int gpu_base_texture;
    unsigned int gpu_swipe_texture;
    int gpu_pos;
    int gpu_uv;
    int gpu_sampler;
    int gpu_opacity;
    int gpu_filter;
    int gpu_texel;
    unsigned int gpu_instance_program;
    unsigned int gpu_regular_vbo;
    /* The per-quad path used to hand the driver a fresh glBufferData for every
     * quad it drew: 64 bytes, reallocated 237 times a frame on a page with 237
     * separately-textured cards. That reallocation is the frame. The buffer is
     * now a stream: orphaned once per frame, written with glBufferSubData at a
     * rolling offset, and drawn from that offset. */
    int gpu_stream_offset;
    int gpu_regular_bound;
    unsigned int gpu_corner_vbo;
    unsigned int gpu_instance_vbo;
    int gpu_instance_sampler;
    int gpu_instance_filter;
    int gpu_instance_texel;
    int gpu_instance_viewport;
    int gpu_instance_offset_x;
    int gpu_instancing;
    int gpu_draw_calls;
    int pending_uploads;
    int gpu_instance_batches;
    int gpu_instances;
    int gpu_base_w, gpu_base_h;
    /* Rows of `base` that changed since the GL texture last took it
     * ([y0, y1), empty when y0 >= y1): a JS render that redraws a clock
     * uploads those rows, not 8 MB (layer_gpu.c upload_base). */
    int gpu_base_dirty_y0, gpu_base_dirty_y1;
    int gpu_swipe_w, gpu_swipe_h;   /* storage of gpu_swipe_texture */
    /* What shows where nothing is drawn (GL clear, a swipe's uncovered
     * strip): the screen background, ABGR; 0 = white
     * (layer_engine_set_background). */
    uint32_t background_abgr;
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
    /* GL: a JS render after the reveal has handed over the incoming page's
     * base. Until then the neighbor would be the outgoing page again. */
    int swipe_base_ready;
    int swipe_transition_active;
    int swipe_direction;
    int swipe_y, swipe_h;
    int swipe_cancel_repaint;
    int repaint_requested;
    /* A widget asked to be rendered once the page transition finishes. */
    int render_when_idle;
    int swipe_cleanup_on_render;
    /* The incoming page came from reveal_band(), not a JS render: the base on
     * a host compositor still shows the outgoing page, so the settled scene
     * stays up until the next render replaces it. */
    int swipe_incoming_cached;
    /* The snapshot came from a composited frame: layer_scene.c may draw the
     * cards in the band over the incoming page (reveal_composited). */
    int swipe_snapshot_cards;
    uint32_t* swipe_snapshot_cpu;
    uint32_t* swipe_incoming_cpu;
    int swipe_cpu_w, swipe_cpu_h;
    /* External presenters (layer_scene.c): the snapshot's texture identity,
     * and a version bumped by every JS render (the incoming page is the base). */
    uint32_t swipe_snapshot_serial;
    uint32_t base_version;
    SwipeLink swipe_links[MAX_SWIPE_LINKS];
    int swipe_link_count;
    /* Native tracking (layer_engine_swipe_arm): the finger's own samples
     * move the page and its UP settles it, read from the host's touch
     * mailbox on the frame clock, so a busy JS thread neither freezes the
     * page nor holds the release. result: 0 none, 1 cancelled, 2 committed,
     * kept until JS reads it (swipeResult) for that finger. */
    int swipe_native;
    int swipe_native_gesture;
    int swipe_native_dir;
    int swipe_native_far;
    int swipe_native_result;
    int64_t swipe_native_ms;
    /* The drag start's slop (layer_engine_swipe_slop): JS starts a drag
     * once the finger is dragStart px out (48 on an iPad), so the page would
     * jump that far on its first frame; it trails the finger by this much
     * instead (a dead zone around the down point). 0 for a drag the engine
     * started on the band itself (10 px). joined: armed over such a drag. */
    int swipe_native_slop;
    int swipe_native_joined;
    /* Set by a host whose presenter draws the scene (iOS): a band drag the
     * engine would start must be expressible as presenter layers, or it is
     * left to JS (whose reveal bakes the cards). */
    int swipe_needs_scene;
    /* The pager band JS declared this frame (layer_engine_swipe_band): a
     * finger that lands in it and moves sideways starts the drag on the frame
     * clock before JS has seen it. pre: started that way, JS not armed yet.
     * orphan_ms: lifted before JS armed, the page waits where the finger left
     * it for JS to reveal the neighbour and settle (or the timeout). */
    int swipe_band_y, swipe_band_h, swipe_band_dirs, swipe_band_far;
    int swipe_band_generation;
    int swipe_band_seen;
    int swipe_native_pre;
    int swipe_native_dropped;
    /* View tracker ("Never block on JS", docs/gpu-layer-engine.md): a pinch
     * that begins in the declared rect moves the targets on the frame clock
     * from the host's pinch mailbox (layer_pinch_post). Declared per render
     * like the pager band; claimed and stepped by layer_engine_view_poll.
     * Points are in the targets' parent space (screen minus origin); ref is
     * the gesture state the targets' bases belong to. */
    int view_ok;                 /* the host's frame clock runs off JS */
    char view_owner[OWNER_LEN];
    ViewTarget* view_targets;
    int view_count, view_cap;
    int view_rect[4];            /* screen x, y, w, h a pinch must begin in */
    float view_ox, view_oy;      /* screen origin of the targets' parent */
    int view_generation;
    int view_active, view_gesture, view_seen, view_claimed;
    float view_rfx, view_rfy, view_rk;
    float view_fx, view_fy, view_k;
    int view_phase;
    /* Pacing, for the log at release and stats(): poses applied, distinct
     * samples, the longest wait between two new poses. */
    int view_frames, view_samples, view_seq;
    int64_t view_start_ms, view_last_ms, view_max_gap_ms;
    int64_t view_poll_ms, view_max_poll_gap_ms;
    int64_t swipe_orphan_ms;
    pthread_mutex_t mutex;
    pthread_cond_t render_cond;
    int mutex_initialized;
    pthread_t render_thread;
    int render_thread_started;
    int render_thread_running;
    int render_init_done;
    int render_init_ok;
    struct ALooper* render_looper;
    struct AChoreographer* choreographer;
    /* A host frame clock that parks when nothing changes (Android GL: no
     * frame callback posted). frame_kick runs from layer_engine_app_unlock,
     * lock held, when another thread left work while it was parked
     * (layer_engine_wants_frames); touch_kick from layer_touch_post. */
    int frame_parked;
    int touch_kicked;        /* atomic: a touch arrived since the frame began */
    void (*frame_kick)(struct LayerEngine* e);
    struct ANativeWindow* requested_window;
    int gpu_base_pending;
    /* Shadow of the GL scissor state. This file is the only writer inside a
     * frame, so the driver never has to be asked -- and asking is the point:
     * glIsEnabled/glGetIntegerv are synchronous queries, and the per-layer
     * draw path ran two of them for EVERY layer it drew. */
    int gpu_scissor_on;
    int gpu_scissor_box[4];
    int64_t probe_prepare_us; /* gpu_prepare_draw: context + base upload */
    int64_t probe_gl_us;      /* issue time for the frame's GL commands */
    int64_t probe_swap_us;    /* time blocked in eglSwapBuffers */
    int64_t probe_upload_us;  /* layer texture uploads this frame */
    int probe_uploads;        /* how many, and their pixels */
    int64_t probe_upload_px;
    int64_t probe_base_us;    /* upload_base (the JS frame's rows) this frame */
    int64_t probe_base_rows;
    int64_t probe_capture_us; /* swipe/nav snapshot copied this frame */
    int gpu_present_base_pending;
    int gpu_capture_swipe_pending;
    uint32_t gpu_capture_serial;
    uint32_t gpu_capture_done;
    int cadence;             /* LAYER_CADENCE_*, possibly AUTO */
    int ink_min_frame_ms;
    int64_t ink_last_present_ms;
    /* Damage accumulates here until a compositor takes it. */
    int damage_enabled;
    int damage_stale;        /* frames went by uncollected: next one is full */
    int damage_full;
    int damage_any;
    int damage_box[4];       /* x0, y0, x1, y1 */
    int last_damage_any;
    int last_damage[4];      /* x0, y0, x1, y1 of the last composed frame */
    int gl_frame_ran;        /* app GL drew this frame: GL-surface layers changed */
    uint32_t swipe_damage_sig;
    int swipe_damage_box[4];
    /* Software compositor scratch (layer_cpu.c): per-column / per-row texel
     * maps for separable layers, and a switch back to the per-pixel path
     * (layer_engine_set_cpu_fast_path, for A/B and the pixel-identity test). */
    int* axis_cols;
    int* axis_rows;
    int axis_cap;
    int cpu_general_only;
    /* The last frame the software compositor produced (same size as base),
     * valid once a full frame has been composed. A JS render whose base only
     * changed in a rect restores everything outside the damage from here
     * instead of re-blending every card (layer_engine_capture_and_composite). */
    uint32_t* front;
    int front_valid;
    /* BERRRY_LAYER_VERIFY=1: after every software frame, redraw it in full on
     * the per-pixel path and count frames that differ (a test hook). */
    int cpu_verify;
    int cpu_verify_frames;
    int cpu_verify_mismatches;
};

#define SOA(array, field, slot) ((array)[(size_t)(field) * LAYER_MAX_LAYERS + (slot)])

/* Cross-part internals. Everything else stays static in its own file. Hidden,
 * so splitting the engine into three files exports nothing new from the .so. */
#pragma GCC visibility push(hidden)

/* layer_model.c */
int layer_ink(const LayerEngine* e);
int layer_swipe_visible(const LayerEngine* e);
void layer_damage_full(LayerEngine* e);
void damage_add(LayerEngine* e, const int box[4]);
int layer_screen_box(const LayerEngine* e, int slot, int box[4]);
void collect_damage(LayerEngine* e);
int take_damage(LayerEngine* e, int out_box[4]);
void sync_legacy_fields(LayerEngine* e, int slot);
int advance_layer(Layer* l, int64_t now_ms);
int any_active(const LayerEngine* e);
int advance_field_anims(LayerEngine* e, int64_t now_ms);
int drain_field_patches(LayerEngine* e, int64_t now_ms);
int ensure_base(LayerEngine* e);
int layer_order(LayerEngine* e);
void sample_rates(LayerEngine* e, int64_t now_ms);
int sample_fps(LayerEngine* e, int64_t now_ms);
void advance_swipe(LayerEngine* e, int64_t now_ms);

/* layer_model.c: the next LayerTexture.serial. */
uint32_t layer_texture_serial(void);
/* layer_model.c: the texture a JS-visible id names, or NULL (freed, stale). */
LayerTexture* layer_texture_by_id(const LayerEngine* e, int id);

/* layer_cpu.c */
int cpu_capture_swipe_snapshot(LayerEngine* e);
/* Drain patches, step animations and copy MODEL -> PRESENT for one frame. */
void layer_advance_model(LayerEngine* e, int64_t now_ms);

/* layer_gpu.c */
int request_gpu_swipe_capture(LayerEngine* e);

#pragma GCC visibility pop

#include "layer_geom.h"

#endif
