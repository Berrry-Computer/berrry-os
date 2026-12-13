#ifndef LAYER_ENGINE_H
#define LAYER_ENGINE_H

#include <stdint.h>
#include <stddef.h>
#include "layer_surface.h"
#include "layer_schema.h"

typedef struct LayerEngine LayerEngine;
struct ANativeWindow;

enum {
    LAYER_CX       = 1u << 0,
    LAYER_CY       = 1u << 1,
    LAYER_SCALE    = 1u << 2,
    LAYER_ROTATION = 1u << 3,
    LAYER_OPACITY  = 1u << 4,
};

enum {
    LAYER_EASE_LINEAR = 0,
    LAYER_EASE_IN_OUT = 1,
    LAYER_EASE_SPRING = 2,
    LAYER_EASE_OUT = 3,     /* decelerate only: a release that keeps the finger's speed */
};

typedef struct {
    float cx, cy, scale, rotation, opacity;
    unsigned mask;
    /* card() only: which of the masked fields the caller actually wrote, as
     * opposed to defaulted. A card's initial is a *declared* value — changing
     * it re-seeds an existing layer — so defaults must not participate, or
     * every declaration would fight the layer's own animations. Ignored by
     * to(); leave 0. */
    unsigned seed_mask;
    int duration_ms;
    int ease;
} LayerTarget;

typedef struct {
    int w, h, radius, font_size, z;
    int metric;
    int icon;
    int filter;
    uint32_t fill, border, label_color;
    const char* label;
    const char* hit;
    const char* route_owner;
    /* card() only: the caller's layer origin (the child offset the cx/cy of
     * `initial` were made absolute with). When it changes for a live root
     * layer, the layer shifts by the difference (see card_impl). */
    float origin_x, origin_y;
    int has_origin;
} LayerCardSpec;

typedef struct {
    const char* parent_key;
    /* Owner of the parent layer; NULL = the configuring owner ("" is a real
     * owner: the nav-top widget's). A retained child widget hangs its cards
     * off its host's group this way. */
    const char* parent_owner;
    float anchor_x, anchor_y;
    float matrix[16];
    int has_matrix;
    int clip_enabled;
    float clip_x, clip_y, clip_w, clip_h;
} LayerNodeConfig;

enum {
    LAYER_METRIC_NONE = 0,
    LAYER_METRIC_FPS = 1,
    LAYER_METRIC_PERF = 2,
};

enum {
    LAYER_ICON_NONE = 0,
    LAYER_ICON_CHEVRON_LEFT = 1,
    LAYER_ICON_CHEVRON_RIGHT = 2,
};

enum {
    LAYER_FILTER_NONE = 0,
    LAYER_FILTER_BLUR = 1,
};

/* App-authored GLES command stream. JS writes fixed 16-byte commands into
 * C-owned memory; the render worker is the only code that touches GL. */
enum {
    LAYER_GL_CLEAR = 1,
    LAYER_GL_USE_PROGRAM = 2,
    LAYER_GL_BIND_BUFFER = 3,
    LAYER_GL_UNIFORM1 = 4,
    LAYER_GL_UNIFORM2 = 5,
    LAYER_GL_UNIFORM4 = 6,
    LAYER_GL_DRAW = 7,
    /* 3D (docs/gpu-layer-engine.md, "App GL: 3D"). Every batch starts with
     * depth test, cull and blend off; a surface switch resets them too. */
    LAYER_GL_ENABLE = 8,          /* a = LAYER_GL_CAP_*, b = cap argument */
    LAYER_GL_DISABLE = 9,         /* a = LAYER_GL_CAP_* */
    LAYER_GL_UNIFORM_MAT4 = 10,   /* a = uniform, b = offset of 16 floats (column-major) */
    LAYER_GL_ATTRIB = 11,         /* a = buffer | attrib << 16,
                                   * b = size | stride << 8 | offset << 16 (floats) */
    LAYER_GL_BIND_INDEX = 12,     /* a = index buffer (createIndexBuffer) */
    LAYER_GL_DRAW_ELEMENTS = 13,  /* a = mode << 24 | first index, b = count (uint16) */
    LAYER_GL_TEXTURE = 14,        /* a = texture id (paint/texture),
                                   * b = sampler uniform | unit << 16 | flags << 24 */
    LAYER_GL_UNIFORM3 = 15,       /* a = uniform, b = offset of 3 floats */
};

enum {
    LAYER_GL_TRIANGLES = 0,
    LAYER_GL_TRIANGLE_STRIP = 1,
    LAYER_GL_LINES = 2,
};

/* LAYER_GL_ENABLE / DISABLE capabilities and their argument (b). */
enum {
    LAYER_GL_CAP_DEPTH_TEST = 1,  /* b bit 0: test only, do not write depth */
    LAYER_GL_CAP_CULL_FACE = 2,   /* b: 0 cull back faces (CCW front), 1 cull front */
    LAYER_GL_CAP_BLEND = 3,       /* b: LAYER_GL_BLEND_* */
};

enum {
    LAYER_GL_BLEND_ALPHA = 0,         /* src*a + dst*(1-a) */
    LAYER_GL_BLEND_ADDITIVE = 1,      /* src*a + dst */
    LAYER_GL_BLEND_PREMULTIPLIED = 2, /* src + dst*(1-a) */
};

/* LAYER_GL_TEXTURE flags (b >> 24). */
enum {
    LAYER_GL_TEX_NEAREST = 1,
    LAYER_GL_TEX_REPEAT = 2,
};

/* How many texture units a batch may bind (LAYER_GL_TEXTURE unit 0..N-1). */
#define LAYER_GL_TEXTURE_UNITS 8

/* How the scene reaches the panel. The model is the same either way; only
 * the clock changes.
 *   VSYNC  fast panels: animations interpolate, a drag tracks the finger, a
 *          repeating GL batch re-runs every frame.
 *   INK    e-ink: every animation lands on its target in one frame, a drag
 *          leaves the page where it is until release and then snaps, GL
 *          repeat is off, and frames C makes on its own are throttled.
 *   AUTO   INK on a 600x800 panel (the Minimal Phone, as isEinkSlow() in
 *          the stdlib decides), VSYNC otherwise. A host that knows its panel
 *          sets it explicitly. */
enum {
    LAYER_CADENCE_AUTO = 0,
    LAYER_CADENCE_VSYNC = 1,
    LAYER_CADENCE_INK = 2,
};

LayerEngine* layer_engine_create(FrameBuffer* fb, FontRenderer* font);
void layer_engine_destroy(LayerEngine* engine);
void layer_engine_begin_render(LayerEngine* engine);
void layer_engine_end_render(LayerEngine* engine);
int layer_engine_card(LayerEngine* engine, const char* owner, const char* key,
                      const LayerCardSpec* card, const LayerTarget* initial);
int layer_engine_to(LayerEngine* engine, const char* owner, const char* key,
                    const LayerTarget* target, int64_t now_ms);
void layer_engine_clear_owner(LayerEngine* engine, const char* owner);
int layer_engine_discard_prefix(LayerEngine* engine, const char* owner,
                                const char* prefix);
int layer_engine_needs_frame(const LayerEngine* engine);
/* A frame clock has something to do: a JS frame or patch to upload, an
 * animation, a swipe in flight, app GL. Lock held. A clock that parks when
 * this is 0 is woken through LayerEngine.frame_kick and layer_touch_kick. */
int layer_engine_wants_frames(const LayerEngine* engine);
/* Bumped whenever the layer-free base copy changes (capture, a cached reveal). */
uint32_t layer_engine_base_version(const LayerEngine* engine);
/* A scene item with this slot shows the base's own band (framebuffer rows
 * ty .. ty + tex_h): a swipe's incoming page. A host presenting on another
 * thread reads those rows from its own committed copy of the framebuffer. */
#define LAYER_SCENE_SLOT_BASE (-3)
/* Is C mid-page-transition (drag, settle, or a retained outgoing snapshot)?
 * Not "is anything animating" -- a card easing to its target is not this. A
 * widget with an expensive scene uses it to stay off the gesture's frames. */
int layer_engine_settling(const LayerEngine* engine);
/* A frame reached the screen without going through the scene: an app GL
 * surface drawn by a host thread of its own. Counts it in stats().fps. */
void layer_engine_count_frame(LayerEngine* engine, int64_t now_ms);
/* Request one JS render when settling() goes false (immediately if it already
 * is). Replaces polling on a guessed timeout. */
void layer_engine_render_when_idle(LayerEngine* engine);
void layer_engine_restore_base(LayerEngine* engine);
void layer_engine_capture_and_composite(LayerEngine* engine, int64_t now_ms);
int layer_engine_animate_and_composite(LayerEngine* engine, int64_t now_ms);
typedef struct LayerHit {
    char hit[128];
    char owner[128];
    int x, y, w, h;   /* screen box */
} LayerHit;
int layer_engine_hit_layers(LayerEngine* engine, LayerHit* out, int max);
int layer_engine_hit_test(LayerEngine* engine, int x, int y,
                          char* hit, size_t hit_size,
                          char* owner, size_t owner_size);
int layer_engine_debug_hit(LayerEngine* engine, const char* hit, int x, int y,
                           char* out, size_t n);
int layer_engine_present(LayerEngine* engine, const char* owner, const char* key,
                         LayerTarget* out);
/* Interactive paging inside a clipped viewport. swipe() tracks a horizontal
 * drag without a JS repaint; reveal() preserves the outgoing pixels before JS
 * renders the neighbor; end() settles or cancels the already-visible pair.
 * GLES and software backends share the same gesture behavior. */
int layer_engine_swipe(LayerEngine* engine, float dx, int y, int h,
                       int64_t sample_ms, float prev_dx, int64_t prev_ms);
int layer_engine_swipe_reveal(LayerEngine* engine, int direction);
/* reveal() with the incoming page already in hand (a cached page layer):
 * `band` is the neighbor's pixels for the swipe band, fb width x swipe_h. It
 * goes straight into the framebuffer and base, so the transition starts with
 * no JS render; one render follows the settle (nav dots, hit zones). 0 when
 * this compositor can't take it (GL, or layers of its own): use reveal(). */
int layer_engine_swipe_reveal_band(LayerEngine* engine, int direction,
                                   const uint32_t* band, int w, int h);
/* reveal() over a framebuffer that holds the composited frame (cards baked
 * in, as a nav slide makes it): the snapshot shows the outgoing cards, so a
 * host compositor can draw the cards inside the band riding the incoming
 * page instead of falling back to software. */
int layer_engine_swipe_reveal_composited(LayerEngine* engine, int direction);
/* Blend every card into the framebuffer at rest, after saving the layer-free
 * frame as base: what a host compositor shows, as pixels a swipe snapshot can
 * keep. A GL surface has no pixels here: gl_read (BerrryHost.app_gl_read)
 * supplies its last frame, and without it the surface is left out. */
typedef int (*LayerGLRead)(int surface, uint32_t serial, uint32_t* dst, int w, int h);
int layer_engine_bake_cards(LayerEngine* engine, LayerGLRead gl_read);
int layer_engine_swipe_end(LayerEngine* engine, int direction, int64_t now_ms);
/* Native tracking ("Never block on JS", docs/gpu-layer-engine.md). The host
 * posts every touch from its input thread (phase 0 down, 1 move, 2 up,
 * 3 cancel; a second finger is a cancel) into one process-wide mailbox; it
 * never waits on the engine. arm() hands the live swipe to it: from then on
 * each frame moves the page to the finger's latest sample (its capture
 * time), and the finger's UP settles it, committing `direction` when the drag
 * went that way past far_px or was a fling. arm() only takes the finger that
 * went down at (start_x, start_y) and is still down. result(): 0 not native,
 * 1 cancelled, 2 committed; reading it ends the gesture for JS. */
/* Returns the gesture the touch belongs to (it counts DOWNs). */
int layer_touch_post(int phase, int x, int y, int64_t ms);
/* JS's input pass finished this gesture's UP or cancel: a page the engine
 * started for it and JS never took goes back (layer_engine_swipe_poll). */
void layer_touch_handled(int gesture);
/* Called after every layer_touch_post (any thread, no engine lock): a parked
 * frame clock must run once to see the finger (layer_engine_swipe_poll). */
void layer_touch_set_kick(void (*kick)(void* arg), void* arg);
int layer_engine_swipe_arm(LayerEngine* engine, int direction,
                           int start_x, int start_y, int far_px);
/* After swipe_arm: the page trails the finger by slop_px (the |dx| at which
 * JS recognised the drag), so it starts from rest instead of jumping there.
 * Ignored over a drag the engine started itself (it keeps the travel it
 * started at, ~10 px). */
void layer_engine_swipe_slop(LayerEngine* engine, int slop_px);
/* The host presents the scene itself (iOS): a band drag starts on the frame
 * clock only when that scene is expressible (layer_engine_scene >= 0). */
void layer_engine_swipe_needs_scene(LayerEngine* engine, int on);
int layer_engine_swipe_tracking(LayerEngine* engine);
/* The pager band this frame draws (fb rows y..y+h), dirs bit 1 = a next page
 * (finger moving left), bit 2 = a previous one, far = the commit distance.
 * Lapses at the end of a render that does not declare it again. */
void layer_engine_swipe_band(LayerEngine* engine, int y, int h, int dirs, int far_px);
/* The frame clock, each tick before deciding to draw: may start a drag in the
 * band (and gives up on a page JS never claimed). Returns swipe dragging. */
int layer_engine_swipe_poll(LayerEngine* engine, int64_t now_ms);
/* Debug: a line for why a band drag did or did not start (once per gesture
 * and reason). NULL (the default) = off. */
void layer_engine_set_trace(void (*trace)(const char* msg));
int layer_engine_swipe_result(LayerEngine* engine, int64_t now_ms);
/* View tracker: native pan/pinch of a declared layer group (the "view" mode
 * of docs/gpu-layer-engine.md, "Never block on JS"). The host posts every
 * two-finger pinch sample from its input thread, before JS hears of it
 * (phase 0 began, 1 move, 2 end, 3 cancel; x, y the midpoint on screen,
 * scale the finger spread relative to the began one). Never waits on the
 * engine. Shares the touch kick (layer_touch_set_kick). */
void layer_pinch_post(int phase, int x, int y, float scale, int64_t ms);
/* The host's frame clock runs off the JS thread and it posts pinches: only
 * then does declare() arm anything (Android's GLES worker). VSYNC only. */
void layer_engine_set_view_track(LayerEngine* engine, int on);
int layer_engine_view_supported(const LayerEngine* engine);
/* Declare, during a render, the tracker for the next pinch: a pinch whose
 * first midpoint is in screen rect (x, y, w, h) moves the n layers keys[] of
 * owner, all children of one parent whose origin is at screen (ox, oy):
 * modes[i] 1 = centre and scale follow the fingers, 2 = only the anchor point
 * (centre + offs[2i], offs[2i+1]) follows and the size stays. Lapses at the
 * end of a render that does not declare it again (an active pinch keeps its
 * targets until it ends). n = 0 clears it. Returns 1 when armed. */
int layer_engine_view_declare(LayerEngine* engine, const char* owner,
                              int x, int y, int w, int h, float ox, float oy,
                              const char* const* keys, const int* modes,
                              const float* offs, int n);
/* The frame clock, each tick (also mid-render): claims a pinch that began in
 * the declared rect and moves the targets to its latest sample. Returns 1
 * while a pinch is tracked. JS calls it through view_state too. */
int layer_engine_view_poll(LayerEngine* engine, int64_t now_ms);
/* JS published content drawn for gesture state (fx, fy screen, k): from now
 * on the targets' poses JS sets with to() are taken as poses at that state
 * (the tracker keeps scaling them from there). Continuous: what is on screen
 * does not move. 0 when no pinch is tracked. */
int layer_engine_view_rebase(LayerEngine* engine, float fx, float fy, float k);
typedef struct {
    int gesture;        /* the last pinch the tracker claimed, 0 none */
    int active;         /* still down */
    int cancelled;
    float k, x, y;      /* its latest state: scale, midpoint (screen) */
    float x0, y0;       /* where it began */
    int frames, samples, max_gap_ms, ms;
} LayerViewState;
int layer_engine_view_state(LayerEngine* engine, int64_t now_ms, LayerViewState* out);
int layer_engine_swipe_header(LayerEngine* engine, const char* owner,
                              const char* from_key, const char* to_key,
                              int direction, float lift);
int layer_engine_swipe_move(LayerEngine* engine, const char* owner,
                            const char* key, float from_cx, float from_cy,
                            float to_cx, float to_cy,
                            float from_opacity, float to_opacity,
                            float from_scale, float to_scale);
int layer_engine_take_repaint(LayerEngine* engine);
void layer_engine_set_cadence(LayerEngine* engine, int cadence);
/* The resolved cadence: LAYER_CADENCE_VSYNC or LAYER_CADENCE_INK. */
int layer_engine_cadence(const LayerEngine* engine);
/* Minimum gap between frames C composes on its own under INK (animation
 * ticks, patch commits). JS renders are never held back. Default 100ms. */
void layer_engine_set_ink_frame_ms(LayerEngine* engine, int ms);
/* The screen background (ABGR, as the raster packs it): what the GPU clears
 * to and what a swipe or slide uncovers before the neighbour is drawn. The
 * engine sets it from THEME.bg through the paper palette (runtime.c), so an
 * LCD shows paper there, not white. 0 = white. */
void layer_engine_set_background(LayerEngine* engine, uint32_t abgr);
/* Damage: the screen rect the last composed frame actually changed, so a
 * host can refresh only that region (an e-ink partial update, a dirty rect
 * for the window). The software compositor also uses it to redraw only that
 * rect. Tracked whenever the software compositor or INK is in use; the VSYNC
 * GPU path doesn't need it and doesn't pay for it. */
int layer_engine_damage(const LayerEngine* engine, int out_xywh[4]);
/* Debug/A-B: 0 = treat every frame as fully damaged (the old behaviour). */
void layer_engine_set_damage_tracking(LayerEngine* engine, int enabled);
/* Software compositor: on (default), layers with no rotation, skew or
 * perspective in their transform chain blend through per-column/per-row texel
 * maps; off, every layer takes the per-pixel unproject path. Same pixels
 * either way (scripts/test-layer-model.sh checks it); off is for A/B.
 * BERRRY_LAYER_FAST=0 turns it off on the QuickJS hosts. */
void layer_engine_set_cpu_fast_path(LayerEngine* engine, int enabled);
/* Test hook: after every software frame, redraw it in full on the per-pixel
 * path and compare. layer_engine_cpu_verify returns the frames checked and
 * stores the mismatching ones. BERRRY_LAYER_VERIFY=1 on the QuickJS hosts. */
void layer_engine_set_cpu_verify(LayerEngine* engine, int enabled);
int layer_engine_cpu_verify(const LayerEngine* engine, int* mismatches);
int layer_engine_count(const LayerEngine* engine);
float layer_engine_fps(const LayerEngine* engine);
float layer_engine_p95_ms(const LayerEngine* engine);
float layer_engine_worst_ms(const LayerEngine* engine);
int layer_engine_capacity(void);
int layer_engine_draw_calls(const LayerEngine* engine);
int layer_engine_instance_batches(const LayerEngine* engine);
int layer_engine_instances(const LayerEngine* engine);
/* Zero-copy binary animation API. JS writes four words per patch, then calls
 * commit(head). PRESENT is a read-only convention on the JS side. */
uint32_t* layer_engine_patch_words(LayerEngine* engine, size_t* word_count);
float* layer_engine_present_fields(LayerEngine* engine, size_t* float_count);
uint32_t* layer_engine_shared_control(LayerEngine* engine, size_t* word_count);
int layer_engine_slot(LayerEngine* engine, const char* owner, const char* key);
int layer_engine_commit(LayerEngine* engine, uint32_t head, int64_t now_ms);
int layer_engine_active_anims(const LayerEngine* engine);
void layer_engine_app_lock(LayerEngine* engine);
void layer_engine_app_unlock(LayerEngine* engine);
int layer_engine_configure_node(LayerEngine* engine, const char* owner,
                                const char* key, const LayerNodeConfig* config);
int layer_engine_texture_rgba(LayerEngine* engine, int w, int h,
                              const void* pixels, size_t byte_length);
/* Upload a painted texture to the GPU on the next frame even if no layer draws
 * it, so a widget can pay that cost while idle instead of on the frame a page
 * arrives. */
int layer_engine_texture_upload(LayerEngine* engine, int texture_id);
/* Free a texture id from layer_engine_texture_rgba / env.layers.paint.
 * Returns 0 for an unknown, already freed or GL-surface id. The id is dead at
 * once (every call taking it returns 0) and its slot is reused by a later
 * texture under a new id (next generation), so a stale id never reaches the
 * new texture. The pixels (and the GL texture, deleted by the GL worker on its
 * next frame) go when the last user lets go: a layer bound to it with
 * useTexture keeps showing it until it is rebound to another id, re-declared
 * with other content, or released. */
int layer_engine_free_texture(LayerEngine* engine, int texture_id);
/* Textures alive (engine-wide, card textures included); *live_ids gets the
 * ids currently allocated. */
int layer_engine_texture_count(const LayerEngine* engine, int* live_ids);
/* 1 when texture_id names a live texture. */
int layer_engine_texture_valid(const LayerEngine* engine, int texture_id);
#define LAYER_TEXTURE_GENERATIONS 1024
int layer_engine_texture_update_rgba(LayerEngine* engine, int texture_id,
                                     int w, int h, const void* pixels,
                                     size_t byte_length);
int layer_engine_set_texture(LayerEngine* engine, const char* owner,
                             const char* key, int texture_id);
/* Renew liveness for every layer of `owner` whose key starts with `prefix`,
 * for callers whose cards are unchanged since the last full render. */
int layer_engine_keep_prefix(LayerEngine* e, const char* owner,
                             const char* prefix);

int layer_engine_card_grid(LayerEngine* engine, const char* owner,
                           const char* key_prefix, const char* hit_prefix,
                           int count, int columns, float x, float y,
                           float cell_w, float cell_h,
                           const LayerCardSpec* card, const LayerTarget* initial);
int layer_engine_gl_create_buffer(LayerEngine* engine, const char* owner,
                                  const float* values, size_t count);
/* Replace a buffer's contents: `count` elements of `elem_size` bytes, which
 * must match its kind (4 = vertex floats, 2 = uint16 indices); the size may
 * change. The executor re-uploads it before its next use. Call under the
 * engine's app lock. 0 = unknown id or the wrong kind. */
int layer_engine_gl_update_buffer(LayerEngine* engine, int buffer_id,
                                  const void* data, size_t count, int elem_size);
/* uint16 indices for LAYER_GL_DRAW_ELEMENTS; same id space as buffers. */
int layer_engine_gl_create_index_buffer(LayerEngine* engine, const char* owner,
                                        const uint16_t* indices, size_t count);
int layer_engine_gl_create_program(LayerEngine* engine, const char* owner,
                                   const char* vertex_source,
                                   const char* fragment_source);
/* Returns a surface handle and writes the compositor texture handle. */
int layer_engine_gl_create_surface(LayerEngine* engine, const char* owner,
                                   int w, int h, int* texture_id);
/* The same with a depth renderbuffer (depth != 0), cleared with the colour. */
int layer_engine_gl_create_surface_ex(LayerEngine* engine, const char* owner,
                                      int w, int h, int depth, int* texture_id);
int layer_engine_gl_uniform(LayerEngine* engine, const char* owner,
                            int program_id, const char* name);
/* A named vertex attribute of a program, for LAYER_GL_ATTRIB. Shares the
 * uniform handle table (and its cap); an attribute id is not a uniform id. */
int layer_engine_gl_attrib(LayerEngine* engine, const char* owner,
                           int program_id, const char* name);
uint32_t* layer_engine_gl_command_words(LayerEngine* engine, size_t* word_count);
float* layer_engine_gl_uniform_values(LayerEngine* engine, size_t* float_count);
uint32_t* layer_engine_gl_control(LayerEngine* engine, size_t* word_count);
int layer_engine_gl_commit(LayerEngine* engine, uint32_t head);
/* Android fast-refresh backend. The CPU framebuffer remains the immediate
 * base; GL uploads it after a JS render and transforms cached layer textures
 * until the next one. All functions fall back cleanly when EGL is unavailable. */
/* Presented frames/s, animation-only frames/s, and app updates/s. Separate
 * because they answer separate questions -- see the note in layer_internal.h. */
int layer_engine_present_fps(const LayerEngine* engine);
int layer_engine_animate_fps(const LayerEngine* engine);
int layer_engine_update_hz(const LayerEngine* engine);

/* Keep re-running the last committed GL batch every frame, with engine time in
 * the shared time slot. Turns a committed scene into a live one. */
int layer_engine_gl_repeat(LayerEngine* engine, int enable);

/* ---- External presenter (layer_scene.c) -------------------------------
 * For a host whose own compositor draws the layers (iOS: one CALayer per
 * layer). The framebuffer then keeps only the layer-free base; the host shows
 * it under the scene. Same model, clock and damage as the software path, so
 * stats(), hit tests and present() agree with what is on screen. */
typedef struct {
    int slot;                    /* stable while the layer lives */
    uint32_t texture_serial;     /* contents identity; 0 = no pixels */
    uint32_t texture_version;    /* bumped when those pixels change */
    const uint32_t* pixels;      /* tex_w x tex_h, 0xAABBGGRR straight alpha */
    int tex_w, tex_h;
    /* Layer pixel (lx, ly) lands on screen at
     *   x = a*lx + c*ly + tx,  y = b*lx + d*ly + ty */
    float a, b, c, d, tx, ty;
    float opacity;
    int clipped;                 /* clip: screen rect x0, y0, x1, y1 */
    int clip[4];
    /* An app GL surface (env.layers.gl.createSurface): pixels is NULL and the
     * host's GL backend holds the contents, keyed by (gl_surface,
     * texture_serial). tex_w x tex_h is the surface; the host stretches it
     * over layer_w x layer_h (the layer's own size, which a, b, c, d map).
     * Rows run bottom-up, as GL renders them. 0 = an ordinary texture. */
    int gl_surface;
    int layer_w, layer_h;
} LayerSceneItem;

/* After a JS render: keep the layer-free framebuffer as the base, advance
 * the model, collect damage. No pixels are blended. Returns the layer count. */
int layer_engine_capture(LayerEngine* engine, int64_t now_ms);
/* A frame without JS: advance the model, collect damage. Returns 1 when the
 * scene changed. */
int layer_engine_advance(LayerEngine* engine, int64_t now_ms);
/* The scene back to front. Returns the item count (<= max; with items NULL,
 * the count to allocate for), or -1 when it
 * cannot be expressed as affine 2D layers (a perspective matrix, or a page
 * swipe over a page that has layers of its own): composite it in software
 * that frame instead. A swipe over a layer-free page comes back as a white
 * backdrop plus the outgoing and incoming pages (negative slots), clipped to
 * the band and translated by the swipe. */
int layer_engine_scene(LayerEngine* engine, LayerSceneItem* items, int max);
/* Make the next software composite repaint everything: the framebuffer holds
 * only the base after frames an external presenter drew. */
void layer_engine_damage_all(LayerEngine* engine);

int layer_engine_gpu_attach(LayerEngine* engine, struct ANativeWindow* window);
void layer_engine_gpu_detach(LayerEngine* engine);
/* Stop the render thread without waiting for it (window teardown). */
void layer_engine_gpu_stop(LayerEngine* engine);
int layer_engine_gpu_ready(const LayerEngine* engine);
int layer_engine_gpu_capture_and_present(LayerEngine* engine, int64_t now_ms);
int layer_engine_gpu_animate_and_present(LayerEngine* engine, int64_t now_ms);
int layer_engine_gpu_present_base(LayerEngine* engine);

#endif
