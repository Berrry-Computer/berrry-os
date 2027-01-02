/* engine/engine.h -- internal header of the Berrry widget engine.
 *
 * The engine is the host-neutral native core (QuickJS bindings for ctx/env,
 * raster + fonts + images, VT terminal, module loader, JSON state, input
 * dispatch, frame loop). Hosts (hosts/kindle/kindle.c, hosts/ios/Runtime.m)
 * include this header, fill a BerrryHost table (berrry_host.h) and drive the
 * engine through the functions declared below. Layering and the rule for what
 * belongs here vs in a host: docs/architecture.md.
 *
 * Nothing in the engine/ sources may test a platform macro for behavior; the host
 * table is the seam. */
#ifndef BERRRY_ENGINE_H
#define BERRRY_ENGINE_H

#include <pthread.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <math.h>
#include <poll.h>
#include <dirent.h>
#include <ctype.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

#include "quickjs.h"
#include "stb_truetype.h"
/* The retained-layer engine (engine/layers/, shared with Android). */
#include "layers/layer_engine.h"

typedef struct ModuleEntry {
    char *path;
    JSValue exports;
    struct ModuleEntry *next;
} ModuleEntry;

typedef struct PathCacheEntry {
    char *spec;
    char *filename;
    char *path;
    struct PathCacheEntry *next;
} PathCacheEntry;

#define MAX_HIT_ZONES 512
#define HIT_ID_LEN 128
#define DRAG_THRESHOLD_PX 24
#define TAP_DISPLACEMENT_PX 25
#define KEYBOARD_TAP_DISPLACEMENT_PX 80
#define FLING_MS 300
#define MAX_TERMINALS 16
#define INPUT_EVENT_BATCH_MAX 64
#define TERM_MAX_COLS 160
#define TERM_MAX_ROWS 80
#define TERM_HISTORY_ROWS 500
#define TERM_DEFAULT_COLS 80
#define TERM_DEFAULT_ROWS 36

#define ATTR_BOLD    (1 << 0)
#define ATTR_INVERSE (1 << 1)
#define ATTR_DIM     (1 << 2)

#define CELL_CONTINUATION (1 << 0)

#define TERM_PS_NORMAL 0
#define TERM_PS_ESC 1
#define TERM_PS_CSI 2
#define TERM_PS_OSC 3
#define TERM_PS_OSC_ESC 4
#define TERM_PS_DCS 5
#define TERM_PS_DCS_ESC 6
#define TERM_PS_CHARSET 7

#define REFRESH_NONE 0
#define REFRESH_BARE 1
#define REFRESH_PARTIAL 2
#define REFRESH_FULL 3
#define REFRESH_IOCTL 4

#define MAX_DIRTY_RECTS 8
/* Dirty tracking granularity. Growing one bounding box incrementally just
 * swallows the screen (drawing walks top to bottom, so every step looks like a
 * cheap extension), so mark coarse tiles instead and coalesce them into a few
 * rects at refresh time. 32px keeps the bitmap ~2K tiles on a 1236x1648 panel. */
#define DIRTY_TILE 32
#define MAX_DIRTY_TILES_X 64
#define MAX_DIRTY_TILES_Y 96
/* poll() has no portable child-process fd on the Kindle's old kernel. While an
 * asynchronous eips update is in flight, wake often enough to reap it and
 * submit any coalesced pixels without adding a visible quarter-second pause. */
#define REFRESH_CHILD_POLL_MS 20

typedef struct {
    int x0;
    int y0;
    int x1;
    int y1;
} DirtyRect;

/* Deepest env.render() nesting a zone's owner path records. The nav stack caps
 * at 8 and composition is much shallower in practice (modal_host -> child ->
 * control); anything past this keeps rendering, its zones just inherit the
 * deepest recorded owner. */
#define MAX_WIDGET_DEPTH 8
#define OWNER_ID_LEN 128

typedef struct {
    int x;
    int y;
    int w;
    int h;
    char id[HIT_ID_LEN];
    /* Which widget instance registered this zone -- the composition-stack top
     * at the time env.hitZone() was called, or "" for the nav-stack widget
     * itself. Recorded but not yet dispatched on: ids alone cannot distinguish
     * two embedded children that both use a stdlib id like "_page_next", and
     * addressed delivery needs a target it can name. See
     * docs/input-event-system.md, "Target-addressed dispatch". */
    char owner[OWNER_ID_LEN];
} HitZone;

typedef struct {
    int valid;
    int minimum;
    int maximum;
} AbsRange;

typedef struct {
    char kind[16];
    char hit[HIT_ID_LEN];
    char pressed[HIT_ID_LEN];
    char owner[OWNER_ID_LEN];
    int owner_valid;
    char touch_type[16];
    char swipe_dir[16];
    int touch_active;
    int touch_x;
    int touch_y;
    int start_x;
    int start_y;
    int end_x;
    int end_y;
    int drag_active;
    int drag_ended;
    int trace_id;
    long long trace_start_ms;
    char trace_hit[HIT_ID_LEN];
} QueuedInputEvent;

typedef struct {
    char hit[HIT_ID_LEN];
    char owner[OWNER_ID_LEN];
    int owner_valid;
} GestureTarget;

typedef struct {
    QueuedInputEvent items[INPUT_EVENT_BATCH_MAX];
    int count;
    int dropped;
} InputEventBatch;

typedef struct {
    long long newest_mtime_ns;
    unsigned long long size_sum;
    unsigned int file_count;
} JsTreeStamp;

/* One in-flight env.http request: a curl child whose stdout we poll. */
#define MAX_HTTP_REQS 8
#define HTTP_MAX_HEADERS 16

typedef struct {
    int active;
    int fd;
    pid_t pid;
    char *buf;
    size_t len;
    size_t cap;
    char *url;
    JSValue callback;
    int binary;     /* opts.binary: deliver res.bytes, not body/json */
} HttpReq;

typedef struct {
    uint32_t ch;
    uint8_t attr;
    uint8_t flags;
} TermCell;

typedef struct BerrryTerminal {
    int master_fd;
    pid_t child_pid;
    int alive;
    int cols;
    int rows;
    int cursor_row;
    int cursor_col;
    int cursor_visible;
    int scroll_offset;
    int history_count;
    int parse_state;
    int csi_len;
    int osc_len;
    int scroll_top;
    int scroll_bottom;
    int auto_wrap;
    int origin_mode;
    int insert_mode;
    int wrap_pending;
    int using_alt_screen;
    int sync_output_mode;
    long long sync_output_since_ms; /* when DEC 2026 began; bounds the hold */
    int bracketed_paste_mode;
    int mouse_mode;      /* DEC 1000/1002/1003 mouse reporting, 0 = off */
    int mouse_sgr;       /* DEC 1006: SGR mouse encoding */
    int dec_saved_row;
    int dec_saved_col;
    int dec_saved_wrap_pending;
    int csi_saved_row;
    int csi_saved_col;
    int csi_saved_wrap_pending;
    int utf8_remain;
    uint32_t utf8_codepoint;
    uint32_t last_printed_ch;
    uint8_t current_attr;
    uint8_t last_printed_attr;
    TermCell cells[TERM_MAX_ROWS][TERM_MAX_COLS];
    TermCell history[TERM_HISTORY_ROWS][TERM_MAX_COLS];
    TermCell alt_cells[TERM_MAX_ROWS][TERM_MAX_COLS];
    uint8_t history_wrapped[TERM_HISTORY_ROWS];
    uint8_t history_cols[TERM_HISTORY_ROWS];
    uint8_t row_wrapped[TERM_MAX_ROWS]; // Nonzero = columns continued onto the next row.
    uint8_t alt_row_wrapped[TERM_MAX_ROWS];
    char csi_buf[96];
    char osc_buf[1024];
    char pending_open_url[1024];
    int bell_pending;
    char pending_notify[256];   /* OSC 9 / 777 message of the last bell */
} BerrryTerminal;

typedef struct TtfFont {
    stbtt_fontinfo info;
    unsigned char *data;
    size_t len;
    int loaded;
    char path[512];
    /* Symbol fallback chain (build_fallback_chain in raster.c, every host): if
     * the primary face has no glyph for a codepoint, walk the chain before
     * giving up. Without it every arrow, check, star and suit drew as a blank
     * or a box on Kindle, which is why widgets had started degrading their
     * glyphs to ASCII and making the phone worse in the process. */
    struct TtfFont *fallback;
    /* A script face (CJK, Thai, ...) in the chain that is read from `path`
     * the first time a codepoint in one of its ranges (lo,hi pairs; 0,0 ends)
     * reaches it, so a 16MB CJK face costs nothing until a label needs it. */
    int lazy;
    uint32_t lazy_ranges[12];
    /* The HarfBuzz font over the same bytes (hb_font_t *), made on first
     * shape by engine/shape.c and destroyed with the face. */
    void *hb_font;
} TtfFont;

enum RenderProfilePhase {
    RENDER_PHASE_APP = 0,
    RENDER_PHASE_KEYBOARD,
    RENDER_PHASE_COUNT
};

enum RenderProfileOp {
    RENDER_OP_CLEAR = 0,
    RENDER_OP_SET_COLOR,
    RENDER_OP_SET_ALPHA,
    RENDER_OP_FILL_RECT,
    RENDER_OP_FILL_ROUND_RECT,
    RENDER_OP_STROKE_RECT,
    RENDER_OP_SET_LINE_WIDTH,
    RENDER_OP_DRAW_LINE,
    RENDER_OP_FILL_CIRCLE,
    RENDER_OP_DRAW_CIRCLE,
    RENDER_OP_FILL_POLYGON,
    RENDER_OP_SET_FONT,
    RENDER_OP_MEASURE_TEXT,
    RENDER_OP_FILL_TEXT,
    RENDER_OP_FILL_TEXT_ROTATED,
    RENDER_OP_BLIT_LUMA,
    RENDER_OP_CLIP,
    RENDER_OP_UNCLIP,
    RENDER_OP_HIT_ZONE,
    RENDER_OP_SHOW_KEYBOARD,
    RENDER_OP_HIDE_KEYBOARD,
    RENDER_OP_PATH,          /* path fill/stroke, strokePolyline */
    RENDER_OP_DRAW_IMAGE,
    RENDER_OP_COUNT
};

/* A key as a host with real key events knows it (Android: keycode, scancode,
 * meta state, the Alt layer). The engine's own key path is a "kbd:<name>"
 * hit, which derives key/text/keyCode from the name alone and has no
 * modifiers; a host that has them sets this before dispatching the hit
 * (runner_set_key_event) and the fields below replace the derived ones in
 * env.input and in the onInput event. Absent fields stay derived. */
typedef struct {
    char key[48];        /* env.input.key ("Enter", "a", "VolumeUp"); "" = none */
    char text[1024];     /* env.input.text, the resolved character(s); an IME commit can be a paste */
    char raw_text[1024]; /* env.input.rawText; "" = same as text */
    int key_code;        /* env.input.keyCode; 0 = undefined */
    int raw_key_code;    /* env.input.rawKeyCode; 0 = undefined */
    int alt, sym, ctrl, command;
    int alt_latched, sym_latched, ctrl_latched, command_latched;
} BerrryKeyEvent;

/* ctx.translate/scale: widget-local -> slot-local, applied before the draw
 * offset. Axis-aligned only (no rotation), so rects stay rects and the clip
 * stays a rectangle. */
typedef struct {
    double sx, sy, tx, ty;
} CtxTransform;

#define CTX_SAVE_MAX 32
#define CTX_DASH_MAX 16

enum { CTX_CAP_BUTT, CTX_CAP_ROUND, CTX_CAP_SQUARE };
enum { CTX_JOIN_MITER, CTX_JOIN_ROUND, CTX_JOIN_BEVEL };
enum { CTX_ALIGN_LEFT, CTX_ALIGN_CENTER, CTX_ALIGN_RIGHT };
enum { CTX_BASE_TOP, CTX_BASE_MIDDLE, CTX_BASE_ALPHABETIC, CTX_BASE_BOTTOM };

/* Stroke, text and image settings (setLineCap, setTextAlign, ...). Dash
 * lengths are pixels, like the line width: neither scales with the
 * transform. */
typedef struct {
    int line_cap, line_join;
    double miter_limit;
    int dash_n;
    double dash[CTX_DASH_MAX];
    double dash_offset;
    int text_align, text_baseline;
    int image_smoothing;
} CtxStyle;

/* What ctx.save() pushes and ctx.restore() pops, as in canvas 2D. */
typedef struct {
    CtxTransform tf;
    CtxStyle style;
    uint32_t color;
    double alpha;
    int line_width, font_size, antialias;
    struct TtfFont *active_font;
    int clip_enabled, clip_x, clip_y, clip_w, clip_h;
} CtxSave;

typedef struct Runner {
    /* The raster: width x height RGBA32 pixels, row stride == width, in the
     * Android FrameBuffer word layout (0xAABBGGRR: bytes R,G,B,A in memory on
     * a little-endian CPU) so the layer compositor writes straight into it
     * and iOS wraps it as an RGBX CGImage. A gray host (Kindle) converts to
     * 8-bit at present time; see raster_gray(). owned == base unless a host
     * swaps buffers itself. */
    uint32_t *base;
    uint32_t *owned;
    ModuleEntry *modules;
    PathCacheEntry *path_cache;
    TtfFont font;
    TtfFont mono_font;
    /* The bold weight of the UI face, for ctx.setFont(size, 'bold'). Loaded
     * from BERRRY_BOLD_FONT or the "-Bold" sibling of a "-Regular" primary
     * (Inter-Regular.ttf -> Inter-Bold.ttf); absent = bold draws regular. */
    TtfFont bold_font;
    TtfFont *active_font;
    char *module_root;
    char *data_root;   /* --data-root: fixture data for VIBE_DATA */
    /* The panel's framebuffer, when a host maps one (Kindle fb0): fb_map is
     * the mapping, map_len/stride/bpp/xoffset/yoffset describe it. They do
     * not describe base, which is always width x height x 4. */
    size_t map_len;
    int width;
    int height;
    int stride;
    int bpp;
    int xoffset;
    int yoffset;
    int fd;
    int has_fb;
    uint32_t color;   /* current ctx color, RGBA32 (see base) */
    int line_width;
    int font_size;
    double alpha;
    int clip_enabled;
    int clip_x;
    int clip_y;
    int clip_w;
    int clip_h;
    int draw_offset_x;
    /* Screen origin of the layer a retained child's cards hang under (0 at
     * top level); layers_env.c LAYER_OX. Set per child by env.render. */
    int layer_origin_x, layer_origin_y;
    int draw_offset_y;
    CtxTransform tf;        /* identity at each widget render; see ctx_tf_* */
    CtxSave ctx_saves[CTX_SAVE_MAX];
    int ctx_save_depth;
    int ctx_save_base;      /* restore() stops here: a child cannot pop its parent's saves */
    CtxStyle style;
    struct CtxPath *path;   /* beginPath ... fill/stroke, in absolute pixels (path.c) */
    int timer_ms;
    /* env.timeout: timer_ms is dropped by the first frame at or after
     * timer_due_ms (hosts re-arm from timer_ms after every frame). */
    int timer_once;
    long long timer_due_ms;
    int refresh_mode;
    int full_refresh_every;
    int full_refresh_first;
    int refresh_count;
    /* Dirty regions in screen coords, [x0,x1) x [y0,y1). A single bounding box
     * is too coarse: typing changes the text line and inverts the pressed key,
     * and one box around both covers ~90% of the panel. Keeping a handful of
     * disjoint rects turns that into two small updates. */
    unsigned char dirty_tiles[MAX_DIRTY_TILES_Y][MAX_DIRTY_TILES_X];
    int dirty_any;
    int dirty_tiles_x;
    int dirty_tiles_y;
    /* Last-pushed pixels. Per-write change detection cannot work: every widget
     * opens with ctx.clear(), so each frame wipes the previous content white
     * and redraws it, and both transitions look like changes even when the
     * frame ends up identical. Diffing against what the panel is actually
     * showing is the only way to get a truthful region. */
    uint32_t *shadow;        /* width x height, same layout as base */
    unsigned char *fb_map;   /* the mmap; r->base is a RAM backbuffer */
    int drew_anything;
    int profile_render;
    int antialias;        /* AA edges on polygons, lines, circles (ctx.setAntialias) */
    int antialias_default; /* BERRRY_ANTIALIAS=1; each frame starts from it */
    int paper;            /* grays drawn as warm paper/ink (ctx.setPaper) */
    int paper_default;    /* LCD panels, unless BERRRY_PAPER=0; each frame starts from it */
    int profile_phase;
    long long profile_us[RENDER_PHASE_COUNT][RENDER_OP_COUNT];
    unsigned int profile_calls[RENDER_PHASE_COUNT][RENDER_OP_COUNT];
    int epdc_kind;        /* BERRRY_EPDC_*; probed lazily on first update */
    uint32_t epdc_marker;
    /* eips is a display worker, not part of the input/render critical path.
     * Interactive mode keeps at most one child in flight; renders that finish
     * meanwhile leave their changed tiles in dirty_tiles for the next submit. */
    int refresh_async;
    pid_t refresh_pid;
    long long refresh_started_ms;
    int report_dirty;     /* print the region we would push, for measurement */
    int hot_reload_enabled;
    int hot_reload_interval_ms;
    JsTreeStamp hot_reload_stamp;
    int hot_reload_stamp_ready;
    long long hot_reload_next_check_ms;
    int hot_reload_inotify_fd;
    int hot_reload_watch_count;
    int hot_reload_dirty;
    int hot_reload_rearm;
    long long hot_reload_dirty_at_ms;
    HttpReq http_reqs[MAX_HTTP_REQS];
    int http_active;
    char *clipboard_path;
    double ui_scale;
    int screen_dpi;
    int screen_w_mm;
    int screen_h_mm;
    int screen_corner_radius;
    int screen_safe_left;
    int screen_safe_top;
    int screen_safe_right;
    int screen_safe_bottom;
    int screen_cutout_left;
    int screen_cutout_top;
    int screen_cutout_right;
    int screen_cutout_bottom;
    char dpi_source[32];
    HitZone hit_zones[MAX_HIT_ZONES];
    int hit_zone_count;
    int hit_zone_dropped;
    /* Live composition chain, pushed/popped around each env.render() child.
     * Empty means the nav-stack widget is drawing directly. */
    char widget_stack[MAX_WIDGET_DEPTH][OWNER_ID_LEN];
    int widget_depth;
    /* Mirror of Options.trace_input: js_env_render sees the Runner, not the
     * Options, and the child dispatch has to be traceable from there. */
    int trace_input;
    /* Mirrors Options.dump_zones. */
    int dump_zones;
    /* Who an event is for, keyboard focus, bubbling, claims and the
     * exactly-once guard used to live here as C state. They are policy, so they
     * live in the input kernel now (lib/_runtime.js); see kernel_* in input.c. */
    int widget_index_built;
    BerrryTerminal *terminals;
    int key_trace_next_id;
    int key_trace_active_id;
    long long key_trace_active_start_ms;
    char key_trace_active_hit[HIT_ID_LEN];
    int key_trace_write_id;
    long long key_trace_write_start_ms;
    char key_trace_write_hit[HIT_ID_LEN];
    int pending_render;
    int pending_keyboard_input;
    char pending_keyboard_hit[HIT_ID_LEN];
    int pending_keyboard_touch_active;
    int pending_keyboard_touch_x;
    int pending_keyboard_touch_y;
    char pending_keyboard_touch_type[16];
    /* Retained layers (engine/layers_env.c), created on the first env.layers
     * call so an app that never uses them pays nothing. layer_fb is the layer
     * engine's view of base (re-pointed every frame: iOS resizes the raster).
     * layers_external: the last frame's layers were drawn by the host's own
     * compositor (BerrryHost.layers_present), so base holds no layer pixels. */
    struct LayerEngine *layers;
    /* env.layer page cache (layers_env.c), allocated on first use. */
    struct PageStore *page_store;
    FrameBuffer layer_fb;
    struct FontRenderer *layer_font;
    LayerSceneItem *layer_items;
    int layer_items_cap;
    int layers_external;
    int layers_ink_ms;
    long long layers_last_frame_ms;
    /* Set by a layer-only frame: the screen rect (x0, y0, x1, y1) it changed.
     * The next diff_shadow() scans only that rect, so an e-ink settle refreshes
     * just the region the layers touched. Consumed (cleared) by the diff. */
    int damage_hint_valid;
    int damage_hint[4];
    /* runner_set_key_event(): the host's description of the "kbd:" hit being
     * dispatched. Applied only to keyboard hits, cleared by the host. */
    int key_event_active;
    BerrryKeyEvent key_event;
    /* env.render() calls so far: env.layer() tells a page that holds child
     * widgets (whose repaints it can't see) from one it may replay. */
    unsigned child_renders;
    /* The overlay keyboard's rect this frame (render_keyboard_overlay): its
     * pixels are lifted above the retained cards, and a tap inside it goes to
     * its kbd: zones, never to a layer hit underneath. */
    int kbd_overlay_valid;
    int status_bar_sent;      /* light + 1 last given to host->status_bar; 0 = none yet */
    /* The screen background (THEME.bg through the paper palette, ABGR) last
     * given to host->background and to which layer engine; 0 = none yet. */
    uint32_t background_sent;
    struct LayerEngine *background_layers;
    int kbd_overlay[4];
    /* Bumped by every screen change (switch_route), wherever the navigation
     * was drained: a host that drops per-screen UI (the IME, a web overlay)
     * on navigation compares it instead of trusting its own drain call. */
    unsigned nav_gen;
    /* globalThis.Date as it was when the first frame of this context ran,
     * for env.system.time (update_env_time in runtime.c): one constructor
     * call a frame instead of parsing "new Date()". Owned by date_ctx;
     * dropped by load_js_app (the fake clock swaps Date) and
     * free_js_context. */
    JSContext *date_ctx;
    JSValue date_ctor;
} Runner;

/* (int)floor(v) and (int)ceil(v) without the libm call: on the i586
 * bare-metal build floor/ceil are compiler-rt functions, and the polygon
 * fill calls them per span (7.5% of a game frame there). Exact for every
 * value that fits an int; anything else takes the libm path as before. */
static inline int ifloor(double v) {
    if (!(v > -2147483648.0 && v < 2147483647.0)) return (int)floor(v);
    int i = (int)v;
    return (double)i > v ? i - 1 : i;
}
static inline int iceil(double v) {
    if (!(v > -2147483648.0 && v < 2147483647.0)) return (int)ceil(v);
    int i = (int)v;
    return (double)i < v ? i + 1 : i;
}

/* Widget-local point -> absolute pixel coords: ctx transform, then the
 * child's draw offset. */
static inline double ctx_tf_x(const Runner *r, double x) { return r->draw_offset_x + r->tf.tx + x * r->tf.sx; }
static inline double ctx_tf_y(const Runner *r, double y) { return r->draw_offset_y + r->tf.ty + y * r->tf.sy; }

/* Unit scale and a whole-pixel translation (identity included): integer
 * args stay exact, so fractional ones truncate as an untransformed frame
 * does. A retained canvas draws under translate(-x, -y) and must match the
 * frame it replaces pixel for pixel. */
static inline int ctx_tf_identity(const Runner *r) {
    /* Range first, so the int casts are defined; then whole = floor(v) == v. */
    return r->tf.sx == 1.0 && r->tf.sy == 1.0 &&
           fabs(r->tf.tx) < 1e9 && fabs(r->tf.ty) < 1e9 &&
           r->tf.tx == (double)(int)r->tf.tx && r->tf.ty == (double)(int)r->tf.ty;
}

/* Truncate toward zero like JS ToInt32 (what the int-taking ops always did
 * with fractional args); NaN and out-of-range values become 0. */
static inline int ctx_trunc(double v) {
    return v > -2147483648.0 && v < 2147483648.0 ? (int)v : 0;
}

/* A widget-local rect in absolute pixels. Under identity or a whole-pixel
 * translation the args truncate as before; otherwise edges round, so rects that share an
 * edge before the transform still share it after. */
static inline void ctx_tf_rect(const Runner *r, double x, double y, double w, double h,
                               int *ox, int *oy, int *ow, int *oh) {
    if (ctx_tf_identity(r)) {
        *ox = r->draw_offset_x + (int)r->tf.tx + ctx_trunc(x);
        *oy = r->draw_offset_y + (int)r->tf.ty + ctx_trunc(y);
        *ow = ctx_trunc(w); *oh = ctx_trunc(h);
        return;
    }
    double x0 = ctx_tf_x(r, x), x1 = ctx_tf_x(r, x + w);
    double y0 = ctx_tf_y(r, y), y1 = ctx_tf_y(r, y + h);
    if (x1 < x0) { double t = x0; x0 = x1; x1 = t; }
    if (y1 < y0) { double t = y0; y0 = y1; y1 = t; }
    int ix0 = (int)floor(x0 + 0.5), iy0 = (int)floor(y0 + 0.5);
    *ox = ix0; *oy = iy0;
    *ow = (int)floor(x1 + 0.5) - ix0; *oh = (int)floor(y1 + 0.5) - iy0;
}

/* A length (radius) under the transform: the geometric mean of the scales. */
static inline double ctx_tf_len(const Runner *r, double d) {
    return r->tf.sx == r->tf.sy ? d * fabs(r->tf.sx) : d * sqrt(fabs(r->tf.sx * r->tf.sy));
}

static inline void ctx_tf_reset(Runner *r) {
    r->tf.sx = r->tf.sy = 1.0;
    r->tf.tx = r->tf.ty = 0.0;
}

static inline void ctx_style_reset(Runner *r) {
    memset(&r->style, 0, sizeof(r->style));
    r->style.miter_limit = 10.0;
    r->style.image_smoothing = 1;
}

/* A child draw (env.render, renderIcon, a layer texture) starts at identity
 * with its own save stack; leaving drops its unrestored saves and puts the
 * parent's transform back. */
typedef struct {
    CtxTransform tf;
    CtxStyle style;
    int base, depth;
} CtxScope;

static inline void ctx_scope_enter(Runner *r, CtxScope *s) {
    s->tf = r->tf;
    s->style = r->style;
    ctx_style_reset(r);
    s->base = r->ctx_save_base;
    s->depth = r->ctx_save_depth;
    r->ctx_save_base = r->ctx_save_depth;
    ctx_tf_reset(r);
}

static inline void ctx_scope_leave(Runner *r, const CtxScope *s) {
    r->tf = s->tf;
    r->style = s->style;
    r->ctx_save_base = s->base;
    r->ctx_save_depth = s->depth;
}

typedef struct {
    const char *widget_path;
    const char *stdlib_path;
    const char *module_root_path;
    const char *data_root_path;
    const char *params_json;
    const char *out_pgm_path;
    const char *out_ppm_path;   /* --out-ppm: the RGBA raster as color P6 */
    const char *out_png_path;   /* --out-png: the RGBA raster as PNG */
    const char *font_path;
    const char *fonts_dir; // Optional explicit directory for bundled fallback/mono faces.
    const char *state_path;
    int no_restore;
    int no_route_save;          /* leave the saved route session as it is */
    const char *param_format;
    const char *input_hit;
    const char *input_hit_seq;
    /* --batch-hit: deliver ids through the batch dispatch path (see main). */
    const char *input_batch_hit;
    const char *input_swipe;
    const char *input_drag;
    const char *input_press;
    const char *input_path;
    double scale_override;
    int dpi_override;
    int press_enabled;
    int press_x;
    int press_y;
    int tap_enabled;
    int tap_x;
    int tap_y;
    /* --tap-repaint: render an extra frame between resolving the zone under
     * the finger (down) and committing the tap (up). Reproduces the case the
     * device hits constantly and the host otherwise cannot -- a timer tick or
     * arriving data repainting under a held finger -- so the cancel logic is
     * testable off-device. See docs/input-event-system.md. */
    int tap_repaint;
    /* --trace-input: print one line per delivered input event naming the
     * widget that received it and what it returned. Routing is otherwise
     * invisible -- state diffs show side effects, not decisions -- which makes
     * addressed delivery and bubbling impossible to assert off-device. */
    int trace_input;
    /* --broadcast-input: restore pre-step-3 delivery, where every embedded
     * child with onInput sees every event and filters by id itself. Kept for
     * bisecting a widget that stops responding under addressed delivery. */
    int broadcast_input;
    /* --dump-zones: print the resolved hit-zone list (id, rect, owner) after
     * every render. Owner tagging is invisible otherwise, so a test cannot aim
     * a tap at a specific widget's zone or prove which widget owns it. */
    int dump_zones;
    int hold_enabled;
    int hold_x;
    int hold_y;
    int hold_ms;
    int drag_enabled;
    int drag_start_x;
    int drag_start_y;
    int drag_end_x;
    int drag_end_y;
    /* --drag-steps N: deliver the --drag as N move samples, --step-ms apart,
     * composing layer frames between them; --after-ms keeps composing after
     * the release. Tests count panel refreshes of a live page drag with it. */
    int drag_steps;
    int drag_step_ms;
    int after_ms;
    int interactive;
    /* --settle-ms: render, wait, and let the widget's async sources land before
     * the input path resolves anything. A PTY-backed widget publishes nothing
     * useful on its first frame -- terminal@full only starts the shell during
     * that render, so the screen is still empty and any inline widget the shell
     * prints does not exist yet when hit_zone_at() runs. Without this, a tap
     * aimed at an inline widget resolves against a screen that has not been
     * written to. http already has its own settle loop after the fact; this is
     * the equivalent before it, and it is the only way to drive terminal inline
     * widgets in the host runner. */
    int settle_ms;
    /* --cache-shared '{"k":v}' or a path to a .json file: seed the shared
     * cache before the first render. Some widgets are only reachable through
     * it -- modal_host reads its child spec from cacheShared('_modalData')
     * rather than from params, because a nav push carries only a key -- so
     * without seeding, the entire modal path (modal_host, pick@full, any
     * fullscreen inline widget) renders its "nothing to show" branch and
     * cannot be tested off-device. It is also how a test puts a widget into a
     * state the runtime would normally establish over several interactions,
     * e.g. an inline widget already holding focus. */
    const char *cache_shared_json;
    /* --fakes fx.json: a fixture-backed fake of env.jni, so widgets that read
     * Android content providers or ask for a permission (contacts, email, map,
     * eventedit, calendar, the browser's chrome) can be driven off-device at
     * all. Without it they throw on the first `env.jni.getActivity()` and every
     * Back/claim gate that names them silently SKIPs -- the gate reads green
     * while covering nothing. Fixtures live in testbed/fixtures/; the
     * prelude is engine/fake_jni_prelude.h. */
    const char *fakes_path;
    /* --caps file.json: env.capabilities is exactly this object (a
     * conformance profile, hosts/web/conform/caps/), replacing what the host's
     * describe() computed. env.system is left alone. */
    const char *caps_path;
    /* --timeline file.json: a conformance timeline (hosts/web/conform/README.md)
     * the host runner plays on the virtual clock. Hosts without a timeline
     * loop ignore it. */
    const char *timeline_path;
    int duration_ms;
    int report_each_frame;
    int refresh_mode;
    int full_refresh_every;
    int full_refresh_first;
    int hot_reload;
    int hot_reload_interval_ms;
    int hot_reload_force_poll;
    int fallback_w;
    int fallback_h;
    /* Boot the built-in rescue screen (engine/boot.h) instead of the code
     * tree: no stdlib, the kernel snapshot compiled into the binary, no
     * route session. rescue_info is the JSON env.rescue is built from. */
    int rescue;
    const char *rescue_info;
    /* The host's active vibe root and $HOME when they are not the stdlib's
     * /sdcard/berry-os literals (Android Normal mode): published to JS as
     * the globals __berrryVibeRoot / __berrryHome before the stdlib runs,
     * which reads VIBE_ROOT / VIBE_HOME from them. NULL: the literals. */
    const char *vibe_root;
    const char *vibe_home;
} Options;

#define MAX_ROUTE_STACK 16

typedef struct {
    char *spec;
    char *widget_path;
    char *state_path;
    char *params_json;
} RouteFrame;

typedef struct {
    RouteFrame frames[MAX_ROUTE_STACK];
    int count;
} RouteStack;

#include "berrry_host.h"

/* lib/_runtime.js -- the input kernel (docs/architecture.md, layer 3). The
 * engine keeps the mechanism (raw events, hit zones, the nav stack, calling
 * widgets); every decision about where an event goes and what a widget's
 * answer means is a call into the kernel. Implemented in input.c. */
enum {
    KERNEL_ROLE_TOP = 0,      /* the nav-stack widget, first */
    KERNEL_ROLE_CHILD = 1,    /* an addressed embedded child */
    KERNEL_ROLE_BUBBLE = 2,   /* an ancestor offered a declined event */
    KERNEL_ROLE_TOP_BUBBLE = 3 /* the nav top, after a focused child declined */
};
int kernel_load(JSContext *ctx, const Options *opts);
JSValue kernel_call(JSContext *ctx, const char *name, int argc, JSValueConst *argv);
int kernel_int(JSContext *ctx, const char *name, int argc, JSValueConst *argv);
int kernel_str(JSContext *ctx, const char *name, char *buf, size_t n);
void kernel_begin(JSContext *ctx, const char *kind, const char *hit, const char *key,
                  int touch_active, const char *owner);
void kernel_event(JSContext *ctx, const char *kind, const char *hit, const char *key,
                  int touch_active, const char *owner);
int kernel_result(JSContext *ctx, JSValueConst ret, int role);
int kernel_last_handled(JSContext *ctx);
int kernel_enter(JSContext *ctx, const char *owner, int want_focus, int can_dispatch);
int kernel_leave(JSContext *ctx, const char *owner, int can_dispatch);
int kernel_back(JSContext *ctx);
void kernel_overlay(JSContext *ctx, int on);
/* Gestures: lib/_runtime.js touch(). phase 0 DOWN (hit = zone at DOWN) ->
 * gestureId; 1 MOVE -> KERNEL_MOVE_* bits; 2 UP -> KERNEL_GESTURE_* code |
 * dir << 4 | KERNEL_GESTURE_CHECK_TARGET; 3 CANCEL. */
enum {
    KERNEL_MOVE_DRAG = 1, KERNEL_MOVE_DRAG_START = 2, KERNEL_MOVE_HOLD = 4
};
enum {
    KERNEL_GESTURE_NONE = 0, KERNEL_GESTURE_TAP = 1, KERNEL_GESTURE_HOLD = 2,
    KERNEL_GESTURE_DRAGEND = 3, KERNEL_GESTURE_SWIPE = 4, KERNEL_GESTURE_RELEASE = 5,
    KERNEL_GESTURE_CHECK_TARGET = 256
};
int kernel_touch(JSContext *ctx, int phase, int x, int y, long long t_ms, const char *hit);
int kernel_gesture_id(JSContext *ctx);
const char *kernel_swipe_dir(int code);
void kernel_configure_gestures(JSContext *ctx, const Runner *r, const Options *opts);
/* Step 2b: navigation, instance lifetime and state-save scheduling are kernel
 * policy too (lib/_runtime.js (d)-(f)). The route stack, the instance stores
 * and the file writes stay here. */
void kernel_nav_request(JSContext *ctx, const char *op, const char *spec,
                        const char *params_json);
int kernel_instance(JSContext *ctx, const char *id, int service);
void kernel_inst_inited(JSContext *ctx, const char *id);
void kernel_inst_gone(JSContext *ctx, const char *id, int scoped);
int kernel_screen_leave(JSContext *ctx, const char *id, const char *how, int has_params);
int kernel_close(JSContext *ctx, const char *id);
void kernel_state_dirty(JSContext *ctx, const char *id);
int kernel_state_due(JSContext *ctx, const char *id);
int kernel_state_flush(JSContext *ctx, const char *id);
/* The QuickJS engine saves one unit: the visible route's env.state, its
 * children's state and the shared cache, all written by save_state(). */
#define ROUTE_STATE_ID "route"
int persist_state_if_due(JSContext *ctx, JSValueConst env_obj, const Options *opts,
                         const char *state_path, const char *active_spec,
                         const RouteStack *route_stack);

/* services.c */
void services_start(JSContext *ctx, JSValueConst env_proto, const char *module_root, const char *state_dir);
int services_tick(JSContext *ctx);
long long services_next_due_ms(void);
int services_configured(void);
void services_restart(JSContext *ctx, JSValueConst env_proto);
void services_save_all(JSContext *ctx);
void services_stop(JSContext *ctx, int run_js);

/* util.c */
void die(const char *fmt, ...);
char *read_file(const char *path, size_t *len_out);
void hex_preview(const char *data, size_t len, char *out, size_t out_len);
int file_exists(const char *path);
int path_exists(const char *path);
int ends_with(const char *s, const char *suffix);
long long stat_mtime_ns(const struct stat *st);
char *xstrdup(const char *s);
char *dirname_dup(const char *path);
char *join_path(const char *a, const char *b);
char *realpath_or_dup(const char *path);
int berrry_ensure_git_identity(const char *config_path, const char *device_label);
double clamp_double(double v, double lo, double hi);
int clamp_int(int v, int lo, int hi);
int round_double(double v);
long long monotonic_ms(void);
long long monotonic_us(void);
long long render_profile_start(Runner *r);
void render_profile_finish(Runner *r, enum RenderProfileOp op, long long started_us);
int parse_positive_int(const char *s);
int parse_refresh_mode(const char *s, int fallback);
const char *refresh_mode_name(int mode);
int parse_tap_arg(const char *s, int *x, int *y);

/* modules.c */
char *find_widget_file_for_spec(Runner *r, const char *spec, const char *filename);
char *find_icon_path_for_spec(Runner *r, const char *spec);
char *find_index_path_for_spec(Runner *r, const char *spec);
char *spec_for_widget_path(Runner *r, const char *widget_path);
char *infer_module_root(const Options *opts);
void free_modules(JSContext *ctx, Runner *r);
void free_path_cache(Runner *r);
void dump_exception(JSContext *ctx);
int apply_stdlib_scale(JSContext *ctx, Runner *r);
int eval_file(JSContext *ctx, const char *path, int required);
JSValue load_commonjs(JSContext *ctx, const char *path);
int call_optional(JSContext *ctx, JSValueConst target, const char *name, JSValueConst arg);
int module_has_on_input(JSContext *ctx, JSValueConst target);
/* role: KERNEL_ROLE_* -- who is being asked, for lib/_runtime.js result(). */
int call_on_input(JSContext *ctx, JSValueConst target, JSValueConst events,
                         JSValueConst env_obj, int *render_neededp, int role);
int call_render(JSContext *ctx, JSValueConst target, JSValueConst ctx_obj, JSValueConst env_obj);

/* raster.c */
void init_ttf_fonts(Runner *r, const Options *opts);
int write_pgm(Runner *r, const char *path);
int write_png(Runner *r, const char *path);
int open_framebuffer(Runner *r, int fallback_w, int fallback_h);
void close_framebuffer(Runner *r);
/* Parse "#rgb"/"#rrggbb"/"white"/"black" into an RGBA32 pixel. On a gray
 * host (BerrryHost.raster_color == 0) the color is reduced to its luma first
 * (r*299+g*587+b*114)/1000, so every pixel stays r==g==b and the gray panel
 * gets exactly the bytes the 8-bit raster used to produce. */
uint32_t color_parse(const char *s);
/* The panel is e-ink: host table, else the old 600x800 guess (not the
 * BERRRY_LAYER_CADENCE override, so forcing VSYNC on e-ink keeps its look). */
int runner_panel_eink(const Runner *r);
/* Grays drawn as paper/ink: a color LCD, unless BERRRY_PAPER=0. */
int runner_paper(const Runner *r);
int color_to_gray(const char *s);
/* (Re)allocate base + shadow at w x h, white, shadow inverted (so the first
 * diff reports everything). Returns 0 on success; on failure the old buffers
 * are kept. */
int raster_alloc(Runner *r, int w, int h);
static inline uint32_t raster_pack_gray(int v) {
    uint32_t g = (uint32_t)(v < 0 ? 0 : v > 255 ? 255 : v);
    return 0xff000000u | (g << 16) | (g << 8) | g;
}
static inline uint32_t raster_pack_rgb(int r, int g, int b) {
    return 0xff000000u | ((uint32_t)b << 16) | ((uint32_t)g << 8) | (uint32_t)r;
}
/* Paper: on an LCD the e-ink palette (pure black on pure white) is harsh, so
 * a neutral gray v is drawn between warm ink (v=0) and warm paper (v=255).
 * Hues pass through, so photos, maps and app colors stay as they are. */
#define PAPER_RGB 0xf5, 0xf0, 0xe6
#define INK_RGB   0x2e, 0x2a, 0x25
static inline uint32_t paper_color(int on, uint32_t c) {
    unsigned r = c & 0xff, g = (c >> 8) & 0xff, b = (c >> 16) & 0xff;
    if (!on || r != g || g != b) return c;
    static const int P[3] = { PAPER_RGB }, I[3] = { INK_RGB };
    return (c & 0xff000000u) | ((uint32_t)(I[2] + (P[2] - I[2]) * (int)r / 255) << 16) |
           ((uint32_t)(I[1] + (P[1] - I[1]) * (int)r / 255) << 8) |
           (uint32_t)(I[0] + (P[0] - I[0]) * (int)r / 255);
}
/* RGBA32 -> 8-bit gray with the same weights color_to_gray uses; exact
 * (returns v) for a gray pixel. */
static inline unsigned char raster_gray(uint32_t px) {
    unsigned r = px & 0xff, g = (px >> 8) & 0xff, b = (px >> 16) & 0xff;
    if (r == g && g == b) return (unsigned char)r;
    return (unsigned char)((r * 299 + g * 587 + b * 114) / 1000);
}
/* Write rows [y0,y1) x [x0,x1) of base as 8-bit gray into dst (dst_stride
 * bytes per row, dst already offset to the raster's (0,0)). */
void raster_to_gray(const Runner *r, unsigned char *dst, int dst_stride,
                    int x0, int y0, int x1, int y1);
int write_ppm(Runner *r, const char *path);
/* Draw into a straight-alpha texture instead of the opaque screen: blends
 * keep the destination's alpha (out = a + dst_a * (1 - a)), so text painted
 * onto a transparent env.layers.paint() texture gets clean edges. Returns the
 * previous setting. Only layers_env.c turns it on, around texture drawing. */
int raster_straight_alpha(int on);
long dirty_area(const DirtyRect *d);
void dirty_init(Runner *r);
void clear_dirty(Runner *r);
void mark_dirty_all(Runner *r);
void diff_shadow(Runner *r);
void sync_shadow(Runner *r, const DirtyRect *regions, int count);
int dirty_regions(Runner *r, DirtyRect *out, int max);
void fill_rect(Runner *r, int x, int y, int w, int h, uint32_t color);
void fill_round_rect(Runner *r, int x, int y, int w, int h, int radius, uint32_t color);
void stroke_rect(Runner *r, int x, int y, int w, int h, uint32_t color);
void draw_line(Runner *r, int x0, int y0, int x1, int y1, uint32_t color);
void draw_line_f(Runner *r, double x0, double y0, double x1, double y1, uint32_t color);
void fill_circle(Runner *r, int cx, int cy, int radius, uint32_t color);
void draw_circle(Runner *r, int cx, int cy, int radius, uint32_t color);
void fill_polygon(Runner *r, int *pts, int n, uint32_t color);
void fill_polygon_f(Runner *r, const double *pts, int n, uint32_t color);
int text_width(Runner *r, const char *s);
int text_height(Runner *r);
void draw_text(Runner *r, int x, int y, const char *s, uint32_t color);
int text_ascent(Runner *r);
/* Text turned by angle (radians, clockwise on screen) about (ax, ay); the
 * text cell's top-left sits at (ox, oy) from the anchor before turning. */
void draw_text_rotated(Runner *r, double ax, double ay, double ox, double oy,
                       double angle, const char *s, uint32_t color);
/* One pixel at coverage alpha (0-255), honoring clip and ctx alpha. */
void blend_pixel(Runner *r, int x, int y, uint32_t color, int alpha);
/* path.c: contours (absolute pixels, implicitly closed) filled by the
 * nonzero or even-odd rule, anti-aliased when r->antialias. */
void fill_contours(Runner *r, const double *pts, const int *starts, int nc, int npts,
                   int evenodd, uint32_t color);
void stroke_polyline_abs(Runner *r, const double *pts, int n, int closed, uint32_t color);
/* A round-joined, round-capped solid stroke (absolute pixels, r->line_width)
 * as the union of its segments' capsules: each pixel's coverage is the
 * largest any segment gives it, blended once (raster.c). */
void stroke_round_poly(Runner *r, const double *pts, int n, int closed, uint32_t color);
void make_ctx_ext(JSContext *ctx, JSValue obj);   /* canvas_ext.c */
JSValue js_ctx_blit_luma(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_image_info(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_image_pixels(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_capture_screen(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_image_luma(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_ink_tune(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
void ink_tune_load(JSContext *ctx, Runner *r);
/* RGB stays in the raster: a color host, or a gray one in a hue-aware ink mode. */
int raster_keeps_color(void);
JSValue js_env_image(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);

/* canvas.c */
Runner *runner(JSContext *ctx);
JSValue js_print(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
int js_int_arg(JSContext *ctx, JSValueConst *argv, int idx, int def);
/* A Uint8Array holding a copy of data (JS_NULL on failure). */
JSValue js_new_uint8array(JSContext *ctx, const void *data, size_t len);
/* env.http(url, opts, cb): opts.binary === true (hosts deliver res.bytes). */
int js_http_opts_binary(JSContext *ctx, int argc, JSValueConst *argv);
/* env.c: the env.http request check (engine/http_check.h) over the JS args;
 * NULL = ok, else the reason. js_env_http runs it before BerrryHost.http. */
const char *berrry_http_check_js(JSContext *ctx, int argc, JSValueConst *argv);
JSValue make_ctx(JSContext *ctx);

/* terminal.c */
void term_init(BerrryTerminal *t);
/* BERRRY_TERM_LOG=1 (Android debug.vibe.term_log): log terminal input. */
int berrry_term_log_enabled(void);
void term_destroy(BerrryTerminal *t);
int term_read_pending(BerrryTerminal *t);
int drain_terminal_output(Runner *r);
JSValue js_env_term_start(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_term_execute(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv);
JSValue js_env_term_write(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_term_paste(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_term_key(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_term_ctrl(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_term_alive(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_term_kill(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_term_scroll(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_term_resize(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_term_get_lines(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_term_consume_open_url(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_term_consume_bell(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_term_consume_notify(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);

/* input.c */
void reset_hit_zones(Runner *r);
void owner_token(char *dst, size_t n, const char *full);
void gesture_target_at(Runner *r, int x, int y, GestureTarget *target);
int touch_target_changed(const GestureTarget *pressed_at_down,
                                const GestureTarget *now);
JSValue js_env_has_focus(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_hit_zone(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
/* Accessibility (VoiceOver, TalkBack): the zones then the retained tree's
 * layer targets, on-screen, later = on top; and what one reads as. JS thread. */
int runner_tap_targets(Runner *r, HitZone *out, int max);
void tap_target_label(JSContext *ctx, JSValueConst env_obj, const char *id, char *label, size_t size);
void runner_clear_pending_keyboard_input(Runner *r);
/* Describe the key behind the next "kbd:" dispatch (NULL: back to the fields
 * derived from the hit name). See BerrryKeyEvent. */
void runner_set_key_event(Runner *r, const BerrryKeyEvent *ev);
void set_env_input_kind(JSContext *ctx, JSValueConst env_obj, const char *hit,
                               int touch_active, int touch_x, int touch_y,
                               const char *touch_type);
void set_env_input(JSContext *ctx, JSValueConst env_obj, const char *hit,
                          int touch_active, int touch_x, int touch_y);
void set_env_press_feedback_input(JSContext *ctx, JSValueConst env_obj,
                                         int x, int y, const char *pressed);
JSValue js_input_events_array_from_env(JSContext *ctx, JSValueConst env_obj,
                                              const char *kind);
void input_batch_reset(InputEventBatch *batch);
void input_batch_push_hit(InputEventBatch *batch, const char *hit,
                                 int touch_active, int x, int y, const char *touch_type,
                                 int trace_id, long long trace_start_ms, const char *trace_hit,
                                 const GestureTarget *target);
void input_batch_push_cancel(InputEventBatch *batch, int x, int y,
                                    const GestureTarget *target);
void input_batch_push_swipe(InputEventBatch *batch, const char *dir,
                                   int start_x, int start_y, int end_x, int end_y,
                                   const GestureTarget *target);
void input_batch_push_drag(InputEventBatch *batch, int start_x, int start_y,
                                  int x, int y, int active, int ended,
                                  const char *pressed, const GestureTarget *target);
int render_feedback_frame(JSContext *ctx, Runner *r, JSValueConst mod, JSValueConst ctx_obj,
                                 JSValueConst env_obj, int report_timing,
                                 long long *render_ms_out, long long *refresh_ms_out);
int dispatch_synthetic_press(JSContext *ctx, Runner *r, JSValueConst mod,
                                    JSValueConst ctx_obj, JSValueConst env_obj,
                                    int x, int y);
void dispatch_press_feedback(JSContext *ctx, Runner *r, JSValueConst env_obj, int x, int y);
void begin_input_dispatch(JSContext *ctx, Runner *r, const char *hit, int touch_active,
                          int x, int y, const GestureTarget *target, const char *kind);
int dispatch_hit_input_kind(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                                   JSValueConst env_obj, const Options *opts, char **state_pathp,
                                   char **active_specp, char **active_widget_pathp,
                              RouteStack *route_stack, const char *hit, int touch_active,
                              int touch_x, int touch_y, const GestureTarget *target,
                              const char *touch_type,
                              int render_cleanup);
int dispatch_pinch(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                   JSValueConst env_obj, const Options *opts, char **state_pathp,
                   char **active_specp, char **active_widget_pathp,
                   RouteStack *route_stack, int phase, double scale, int x, int y,
                   const GestureTarget *target);
int dispatch_hit_input(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                              JSValueConst env_obj, const Options *opts, char **state_pathp,
                              char **active_specp, char **active_widget_pathp,
                              RouteStack *route_stack, const char *hit, int touch_active,
                              int touch_x, int touch_y);
int dispatch_hit_sequence(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                                 JSValueConst env_obj, const Options *opts, char **state_pathp,
                                 char **active_specp, char **active_widget_pathp,
                                 RouteStack *route_stack, const char *seq);
int dispatch_input_batch(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                                JSValueConst env_obj, const Options *opts, char **state_pathp,
                                char **active_specp, char **active_widget_pathp,
                                RouteStack *route_stack, InputEventBatch *batch,
                                int render_cleanup);
int dispatch_touch_drag(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                               JSValueConst env_obj, const Options *opts, char **state_pathp,
                               char **active_specp, char **active_widget_pathp,
                               RouteStack *route_stack, int start_x, int start_y,
                               int x, int y, int ended, int *drag_count,
                               const GestureTarget *target);
int dispatch_synthetic_drag(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                                   JSValueConst env_obj, const Options *opts, char **state_pathp,
                                   char **active_specp, char **active_widget_pathp,
                                   RouteStack *route_stack, int start_x, int start_y,
                                   int end_x, int end_y);
int dispatch_touch_swipe(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                                JSValueConst env_obj, const Options *opts, char **state_pathp,
                                char **active_specp, char **active_widget_pathp,
                                RouteStack *route_stack, const char *dir,
                                int start_x, int start_y, int end_x, int end_y,
                                int *swipe_count, const GestureTarget *target);
int dispatch_synthetic_swipe(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                                    JSValueConst env_obj, const Options *opts, char **state_pathp,
                                    char **active_specp, char **active_widget_pathp,
                                    RouteStack *route_stack, const char *dir);

/* bridge_net.c: the TCP side of the control protocol (docs/control-protocol.md,
 * docs/architecture.md "The vibe-data bridge over the network"). Off unless
 * BERRRY_BRIDGE_PORT (or, when the host allows it, conf_dir/bridge.conf)
 * names a port; binds 127.0.0.1 unless bind=lan (or an address) says
 * otherwise. A connection whose first byte is '{' is handed to BCP (bcp.c);
 * "POST /query" is the old HTTP form, kept for one release. start: 1
 * listening, 0 not enabled, <0 failed; idempotent; the token goes to
 * info_dir/bridge.json (keep it in private storage). Any thread may
 * start/stop; drain runs on the JS thread (each host tick): it drains BCP
 * too, dispatches queued HTTP queries as __bus "claude_query" with q._net
 * set and returns how many. wake_fd: readable when anything waits for the JS
 * thread (-1 when neither transport runs), for a host that sleeps in poll().
 * service: subscribe services/claude_bridge when nothing listens to
 * claude_query yet (hosts without services). */
int berrry_bridge_net_start(const char *conf_dir, const char *info_dir, int allow_conf_file);
void berrry_bridge_net_stop(void);
int berrry_bridge_net_wake_fd(void);
int berrry_bridge_net_pending(void);
int berrry_bridge_net_drain(JSContext *ctx, JSValueConst env_proto, const char *module_root);
int berrry_bridge_net_token_ok(const char *got, size_t len);
int berrry_bridge_service(JSContext *ctx, JSValueConst env_proto, const char *module_root);
int berrry_bridge_subscribed(JSContext *ctx);
int berrry_bridge_dispatch(JSContext *ctx, JSValue query);

/* bcp.c: the Berrry Control Protocol (docs/control-protocol.md). NDJSON
 * requests {id, method, params} -> {id, result} | {id, error}, push events
 * {event, data} after subscribe. listen_unix: "@name" is an abstract socket
 * (Linux), anything else a filesystem path; only peers whose uid is in uids
 * get in. adopt: take over an accepted TCP connection that must "auth" with
 * the bridge token first (local: a loopback peer on a loopback-only
 * listener, the only TCP peer terminal.run answers). drain: on the JS thread (berrry_bridge_net_drain
 * calls it). legacy_triggers: whether the old /sdcard trigger files are
 * still honoured (one switch; Normal/Dev modes will own it). */
int berrry_bcp_listen_unix(const char *name, const unsigned *uids, int n_uids);
int berrry_bcp_adopt(int fd, int local);
void berrry_bcp_stop(void);
int berrry_bcp_running(void);
int berrry_bcp_drain(JSContext *ctx, JSValueConst env_proto, const char *module_root);
int berrry_bcp_send(unsigned conn, const char *json, size_t len, int done);
int berrry_bcp_uid_allowed(unsigned uid);
void berrry_bcp_install_globals(JSContext *ctx);
int berrry_legacy_triggers(void);
/* terminal.run (bcp.c): the switch (BERRRY_BCP_RUN=0 turns it off), and
 * whether it is offered at all (BerrryHost.run_command + switch + Dev mode). */
int berrry_bcp_run_enabled(void);
int berrry_bcp_run_available(void);
void berrry_bridge_wake(void);
int berrry_bridge_wake_fd(void);
void berrry_bridge_wake_clear(void);

/* env.c */
void set_system_keyboard_inset(JSContext *ctx, JSValueConst env_obj, int inset);
void update_env_geometry(JSContext *ctx, Runner *r, JSValue env);
JSValue make_env(JSContext *ctx, Runner *r, const Options *opts);

/* fs.c */
int str_starts_with(const char *s, const char *prefix);
char *resolve_env_fs_path(Runner *r, const char *arg, int prefer_existing);
int write_file_atomic(const char *path, const char *data, size_t len, int trailing_newline);
char *state_sidecar_path(const char *state_path, const char *suffix);
char *child_state_path_for_state(const char *state_path);
char *route_session_path_for_state(const char *state_path);
JSValue js_env_fs_read(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_fs_read_head(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_fs_read_tail(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_fs_stat(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_fs_read_dir(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_fs_read_dir_stat(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_fs_write(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_fs_write_bytes(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_fs_unlink(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_fs_read_bytes(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_file_exists(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_store(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv, int magic);

/* widgets.c */
JSValue js_env_render_icon(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_render(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_navigate(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
JSValue js_env_back(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
int apply_back_decision(JSContext *ctx, JSValueConst env_obj);
JSValue js_env_close(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
void route_stack_free(RouteStack *stack);
char *js_object_string_prop(JSContext *ctx, JSValueConst obj, const char *name);
int save_route_session(JSContext *ctx, JSValueConst env_obj, const Options *opts,
                              const char *active_spec, const RouteStack *route_stack);
int restore_route_session(JSContext *ctx, Runner *r, const Options *opts, JSValue *modp,
                                 JSValueConst env_obj, char **active_specp,
                                 char **active_widget_pathp, char **state_pathp,
                                 RouteStack *route_stack);
int handle_pending_navigation(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                                     JSValueConst env_obj, const Options *opts, char **state_pathp,
                                     char **active_specp, char **active_widget_pathp,
                                     RouteStack *route_stack);
void parked_timers_clear(void);
/* An arrival from outside (a deep link) starts from the root on every host
 * (Android: apply_pending_link in host_android.c): drop the stack and show
 * its root. >0 if switched. */
int unwind_route_to_root(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst env_obj,
                         char **state_pathp, char **active_specp, char **active_widget_pathp,
                         RouteStack *route_stack);
void set_route_id(JSContext *ctx, JSValueConst env_obj, const char *spec,
                  const char *params_json);
int apply_default_back(JSContext *ctx, Runner *r, JSValue *modp,
                              JSValueConst ctx_obj, JSValueConst env_obj,
                              const Options *opts, char **state_pathp,
                              char **active_specp, char **active_widget_pathp,
                              RouteStack *route_stack);

/* state.c */
JSValue load_state(JSContext *ctx, const char *path);
JSValue load_seed_object(JSContext *ctx, const char *arg, const char *label);
JSValue load_child_state(JSContext *ctx, const char *state_path);
int save_json_value(JSContext *ctx, JSValueConst value, const char *path, const char *label);
int save_state(JSContext *ctx, JSValueConst env_obj, const char *path);
char *state_path_for_spec(const char *base_state_path, const char *spec);
/* The state file of one instance: BerrryHost.state_file when the host has a
 * layout of its own, else state_path_for_spec(). Malloc'd. */
char *state_path_for_route(const char *base_state_path, const char *spec, const char *params_json);
/* A persistent child's state ("spec|params" key) from its own file, when the
 * host lays state out per instance (BerrryHost.state_file). Otherwise, or when
 * there is no such file, an empty object. */
JSValue load_instance_state(JSContext *ctx, const char *state_key);
/* env.close(): forget the closed child's own file (BerrryHost.state_file). */
void forget_instance_state(const char *state_key);
char *json_stringify_or_empty(JSContext *ctx, JSValueConst value);
JSValue parse_json_object_or_empty(JSContext *ctx, const char *json);
char *env_params_json(JSContext *ctx, JSValueConst env_obj);
char *fallback_params_json(JSContext *ctx, const char *spec, const char *reason);

/* runtime.c */
void init_screen_metrics(Runner *r, const Options *opts);
void drain_jobs(JSContext *ctx);
int render_frame(JSContext *ctx, Runner *r, JSValueConst mod, JSValueConst ctx_obj,
                        JSValueConst env_obj);
int persist_frame_to_state_report(JSContext *ctx, Runner *r, JSValueConst env_obj,
                                         const Options *opts, const char *state_path,
                                         int write_report, const char *active_spec,
                                         const RouteStack *route_stack, long long t0,
                                         long long t_render);
int render_persist_frame_to_state_report(JSContext *ctx, Runner *r, JSValueConst mod, JSValueConst ctx_obj,
                                                JSValueConst env_obj, const Options *opts, const char *state_path,
                                                int write_report, const char *active_spec,
                                                const RouteStack *route_stack);
int render_persist_frame_to_state(JSContext *ctx, Runner *r, JSValueConst mod, JSValueConst ctx_obj,
                                         JSValueConst env_obj, const Options *opts, const char *state_path,
                                         const char *active_spec, const RouteStack *route_stack);
int create_js_context(Runner *r, JSRuntime **rtp, JSContext **ctxp);
void free_js_context(Runner *r, JSRuntime **rtp, JSContext **ctxp,
                            JSValue *modp, JSValue *ctx_objp, JSValue *env_objp);
int load_js_app(JSContext *ctx, Runner *r, const Options *opts,
                       JSValue *modp, JSValue *ctx_objp, JSValue *env_objp,
                       char **active_state_pathp, char **active_specp,
                       char **active_widget_pathp, RouteStack *route_stack);
int js_tree_stamp_equal(JsTreeStamp a, JsTreeStamp b);
JsTreeStamp js_tree_stamp_for(const Options *opts, const Runner *r);
int is_js_path(const char *path);
int path_is_inside_dir(const char *path, const char *dir);
int reload_js_app(JSRuntime **rtp, JSContext **ctxp, Runner *r,
                         JSValue *modp, JSValue *ctx_objp, JSValue *env_objp,
                         const Options *opts, char **active_state_pathp,
                         char **active_specp, char **active_widget_pathp,
                         RouteStack *route_stack);
int initialize_runner(Runner *r, const Options *opts);

/* host seam helpers (runtime.c, env.c) */
void berrry_present(Runner *r);

/* ---- General MIDI synth (midi.c) ------------------------------------- */
/* env.midi: TinySoundFont on an .sf2, mixed into a JS Float32Array. */
void install_env_midi(JSContext *ctx, JSValue env);

/* ---- retained layers (layers_env.c) ---------------------------------- */
/* env.layers on `env` (the Android API: card, grid, to, present, paint,
 * swipe*, buffer/commit, configure, stats...). */
void install_env_layers(JSContext *ctx, Runner *r, JSValue env);
void install_env_layer(JSContext *ctx, Runner *r, JSValue env);
/* Give env.layers.paint() the drawing ctx it hands its callback. */
void layers_bind_ctx(JSContext *ctx, JSValueConst env_obj, JSValueConst ctx_obj);
/* Bracket a JS frame (render_frame calls these). */
void layers_frame_begin(Runner *r);
void layers_frame_end(Runner *r);
/* Is a top-of-stack layer under (x, y)? Its hit id and route owner. */
int layers_hit(Runner *r, int x, int y, const char **hit, const char **owner);
/* Show the base's rect (x, y, w, h) as a card above every retained layer
 * this frame: the overlay keyboard. No-op without retained layers. */
void layers_lift_base_rect(Runner *r, int x, int y, int w, int h);
/* Drop every layer (JS context reload) / free the engine (shutdown). */
void layers_reset(Runner *r);
void layers_shutdown(Runner *r);
/* For a host's frame loop. wait_ms: -1 no layer frame wanted, 0 one is due
 * now, >0 due in that many ms (INK throttles C-made frames to ink_frame_ms).
 * Also turns a layer repaint request (swipe cancel, whenIdle) into
 * r->pending_render. frame: compose one frame without JS; returns 1 when
 * base changed and the host should present it (0 when nothing moved, or the
 * host's own compositor showed the change). */
int berrry_layers_wait_ms(Runner *r);
int berrry_layers_frame(Runner *r);
/* The host's input thread, for every primary-finger touch (0 down, 1 move,
 * 2 up, 3 cancel; a second finger is a cancel), before it queues the touch
 * for JS: an armed page swipe follows these samples on the frame clock and
 * settles on the UP without JS (env.layers.swipeArm). Never blocks. */
int berrry_layers_touch(int phase, int x, int y);
void berrry_layers_touch_handled(int gesture);
/* Debug: why a pager band drag did or did not start on the frame clock, one
 * line per gesture and reason (NULL = off). */
void berrry_layers_set_trace(void (*trace)(const char *msg));
/* The host's input thread, for every two-finger pinch sample (0 began, 1 move,
 * 2 end, 3 cancel; midpoint on screen, scale relative to the began spread),
 * the same values it queues for JS, before it queues them: a view JS declared
 * with env.layers.track follows them on the frame clock. Never blocks. Only
 * hosts with BerrryHost.layers_view_track call it. */
void berrry_layers_pinch(int phase, int x, int y, double scale);
/* Threaded hosts (JS on its own thread, docs/threading.md): set before the
 * first env.layers call. The JS thread then never presents; the host's display
 * thread calls berrry_layers_host_frame() each vsync to advance the clock and
 * present (1 shown, 0 nothing or the JS thread holds the lock, -1 software
 * frame needed, done on the JS thread's next tick), and *animating says
 * whether to call again next vsync. It never blocks on the JS thread.
 * base_version: what the presenter's base-backed items will be stamped with. */
void berrry_layers_set_threaded(int on);
/* Hosts whose JS thread is not the thread that owns the window (Android:
 * the glue thread detaches the GL worker on TERM_WINDOW): the engine lock
 * without the deferred presenting above. lock/unlock: hold it around host
 * code that reads r->layers from another thread (lock order: this lock,
 * then any host window lock). */
void berrry_layers_set_locking(int on);
/* JS must never run on the host's main thread, nor under the layers lock
 * that main waits on (docs/threading.md): logs the first offence per
 * process; BERRRY_ASSERT_OFF_MAIN=1 aborts instead. */
void berrry_check_off_main(const char *where);
/* The same rule for terminal work: PTY reads, command and WASI threads. */
void berrry_check_terminal_off_main(const char *where);
int berrry_layers_held(void);
/* A host lock main may wait on (window, queue, frame snapshot): hosts take it
 * with berrry_host_lock/unlock so berrry_check_off_main sees JS run under it. */
void berrry_host_lock(pthread_mutex_t *m);
void berrry_host_unlock(pthread_mutex_t *m);
void berrry_layers_lock(void);
void berrry_layers_unlock(void);
int berrry_layers_host_frame(Runner *r, int (*present)(const LayerSceneItem *items, int count),
                             int *animating);
unsigned berrry_layers_base_version(Runner *r);
/* The Runner's LayerEngine, created now if the framebuffer exists (a host
 * whose own compositor must attach before the first frame: Android GLES). */
struct LayerEngine *berrry_layers_engine(Runner *r);
/* LAYER_CADENCE_INK or _VSYNC for this runner's panel (host table, then the
 * BERRRY_LAYER_CADENCE override); never creates the engine. */
int berrry_layers_cadence(Runner *r);
/* Kernel nav policy (navNext().slide): slide the next screen in, 1 from the
 * right (push) or -1 from the left (pop). A no-op off VSYNC, while another
 * transition runs, or with BERRRY_NAV_SLIDE=0. */
/* 1 = a slide started: the next presented frame is its incoming screen. */
int layers_nav_transition(Runner *r, int direction);
/* Snapshot the displayed screen into a newly allocated ABGR buffer (caller
 * frees *out_pixels). Bakes external layers via the CPU compositor if needed. */
int berrry_capture_screen_pixels(Runner *r, uint32_t **out_pixels, int *out_w, int *out_h);
/* Also used by the iOS host tests (tools/ios/http-smoke.m). */
int render_keyboard_overlay(JSContext *ctx, Runner *r, JSValueConst env_obj);
/* env.system.version = {name, code} for a host's describe(): the build the
 * user is running (Settings shows it). Skipped when the host knows neither. */
void berrry_set_version(JSContext *ctx, JSValue system, const char *name, long long code);
TtfFont *ttf_face_for(TtfFont *font, int cp);
TtfFont *ttf_resolve(TtfFont *font, int cp, int *out_cp);
/* The stbtt scale a face in primary's chain draws at (raster.c, face_scale). */
float ttf_face_scale(TtfFont *primary, TtfFont *face, float primary_scale);

/* engine/shape.c: one line of text laid out for drawing. Glyphs come in
 * visual order (left to right on screen, after bidi reordering), each with
 * the face that has it, that face's stbtt scale and its pen position in
 * pixels from the text origin: x right, y down from the baseline. width is
 * the sum of the advances: what text_width reports and fillText draws. */
typedef struct ShapedGlyph {
    TtfFont *face;
    float scale;
    float x, y;
    int gid;
} ShapedGlyph;
typedef struct ShapedText {
    int count;
    float width;
    /* 1: positions are fractional (HarfBuzz) and drawn at quarter-pixel
     * phases; 0: the legacy layout, drawn at truncated whole pixels. */
    int subpixel;
    ShapedGlyph *glyphs;
} ShapedText;
/* s laid out in font (its fallback chain included) at the primary scale.
 * The result is owned by a per-thread cache: valid until the next call on
 * this thread. NULL only for no font / out of memory. BERRRY_SHAPING=0
 * selects the legacy per-codepoint layout (stbtt advances + 'kern' table, no
 * bidi) for A/B. */
const ShapedText *text_shape(TtfFont *font, float scale, const char *s);
/* Drop the face's HarfBuzz font; close_ttf_face calls it. */
void text_shape_face_closed(TtfFont *face);
/* Bumped whenever a face closes: cached layouts and glyphs carry it. */
int text_glyph_generation(void);
void term_init_grid(BerrryTerminal *t, int cols, int rows);
void term_feed_byte(BerrryTerminal *t, unsigned char ch);
void term_resize(BerrryTerminal *t, int cols, int rows);
int host_keyboard_inset(void);

/* engine/trace.c: conformance switches (docs/web-conformance.md). Every one
 * is an env var read once (berrry_trace_init); off, each hook is one branch.
 * The virtual clock is on only while a host's timeline loop drives it:
 * monotonic_ms() then returns g_berrry_vclock_ms. */
extern volatile long long g_berrry_vclock_ms;
void berrry_vclock_start(void);
void berrry_vclock_set(long long rel_ms);
long long berrry_vclock_rel(void);
void berrry_trace_init(void);
void berrry_trace_close(void);
/* BERRRY_CONFORM: the determinism prelude; BERRRY_TRACE_CALLS: the trace
 * line formatter. Called before the stdlib is evaluated. */
int berrry_conform_install(JSContext *ctx);
/* BERRRY_CONFORM is on: env.fs reports what a browser host can know too
 * (sorted listings, a directory as size 0 / mtime 0, file mtimes from the
 * virtual clock) and writes land under --data-root. */
int berrry_conform_on(void);
long long berrry_conform_now_ms(void);
/* BERRRY_TRACE_CALLS: wrap the functions of ctx and env (after make_env). */
void berrry_trace_wrap(JSContext *ctx, JSValueConst ctx_obj, JSValueConst env_obj);
void berrry_trace_frame_begin(Runner *r);
void berrry_trace_frame_end(JSContext *ctx, Runner *r);
int berrry_trace_frame(void);
/* Calls made while suspended are not traced (the engine's overlay keyboard). */
void berrry_trace_suspend(int on);
void berrry_trace_mark(const char *label);
/* BERRRY_TRACE_FILES: op "read"/"write", the widget's argument, the host path. */
void berrry_trace_file(const char *op, const char *arg, const char *path);

#endif /* BERRRY_ENGINE_H */
