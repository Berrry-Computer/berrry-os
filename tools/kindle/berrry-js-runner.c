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

#ifdef __linux__
#include <linux/fb.h>
#include <linux/input.h>
#include <pty.h>
#include <sys/inotify.h>
#elif defined(__APPLE__)
#include <util.h>
#endif

#if (defined(__linux__) || defined(__APPLE__)) && !defined(BERRRY_IOS)
#define BERRRY_HAVE_PTY 1
#else
#define BERRRY_HAVE_PTY 0
#endif

#include "quickjs.h"
#define STB_TRUETYPE_IMPLEMENTATION
#include "stb_truetype.h"
#define STB_IMAGE_IMPLEMENTATION
#define STBI_NO_SIMD
#define STBI_ONLY_PNG
#define STBI_ONLY_JPEG
#define STBI_ONLY_BMP
#define STBI_ONLY_GIF
#include "stb_image.h"
/* The env.jni fake used by --fakes, shared verbatim with the Android offscreen
 * testbed so one fixture file drives both engines. */
#include "../../app/testbed/fake_jni_prelude.h"

/* Service stop is SIGTERM. Keep the handler async-signal-safe and let the
 * interactive loop unwind through its normal persistence/cleanup path. */
static volatile sig_atomic_t g_stop_requested = 0;

static void request_stop_signal(int signo) {
    (void)signo;
    g_stop_requested = 1;
}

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

/* EPDC update, issued straight to /dev/fb0 instead of shelling out to eips.
 *
 * Writing the mmap is invisible on e-ink: the pixels only move when the panel
 * controller runs a waveform over a region. eips does that for us, but it costs
 * a fork+exec per frame (~10ms measured on a PW5).
 *
 * This device's framebuffer driver is hwtcon_v2 (MediaTek, MT8110 Bellatrix),
 * not the i.MX mxcfb everyone writes about. The layout below is FBInk's
 * mxcfb_update_data_mtk from eink/mtk-kindle.h; it is confirmed against the
 * device's own /usr/sbin/eips, which issues _IOW('F', 0x2E, 96) -- and the
 * struct is exactly 96 bytes.
 *
 * DANGER, and the reason this is opt-in behind --refresh ioctl rather than the
 * default: the first attempt to use it took the PW5 off the network mid-test
 * and the USB gadget did not come back, i.e. it very likely wedged or rebooted
 * the device. A size mismatch would have failed closed with ENOTTY, but a
 * correctly-sized struct is genuinely executed by the driver, so any wrong
 * field is a live call into the display controller. Do not enable this without
 * a way to power-cycle the device, and do not make it the default until an
 * update actually lands on the panel and the device survives it.
 */
struct berrry_epdc_rect {
    uint32_t top;
    uint32_t left;
    uint32_t width;
    uint32_t height;
};

struct berrry_epdc_alt_data {
    uint32_t phys_addr;
    uint32_t width;
    uint32_t height;
    struct berrry_epdc_rect alt_update_region;
};

struct berrry_epdc_swipe_data {
    uint32_t direction;
    uint32_t steps;
};

struct berrry_epdc_update_mtk {
    struct berrry_epdc_rect update_region;
    uint32_t waveform_mode;
    uint32_t update_mode;
    uint32_t update_marker;
    int temp;
    unsigned int flags;
    int dither_mode;
    int quant_bit;
    struct berrry_epdc_alt_data alt_buffer_data;
    struct berrry_epdc_swipe_data swipe_data;
    uint32_t hist_bw_waveform_mode;
    uint32_t hist_gray_waveform_mode;
    uint32_t ts_pxp;
    uint32_t ts_epdc;
};

#define BERRRY_EPDC_SEND_MTK _IOW('F', 0x2E, struct berrry_epdc_update_mtk)

/* MTK_WAVEFORM_MODE_*, fastest to cleanest. A2 is 2-level and ghosts, so it
 * suits a cursor or a pressed button; GC16 is the full 16-grey pass used for
 * photos and to periodically clear the ghosting A2 leaves behind. */
#define BERRRY_WAVEFORM_DU 1
#define BERRRY_WAVEFORM_GC16 2
#define BERRRY_WAVEFORM_A2 6
#define BERRRY_UPDATE_PARTIAL 0
#define BERRRY_UPDATE_FULL 1
#define BERRRY_TEMP_USE_AMBIENT 0x1000

#define BERRRY_EPDC_UNKNOWN 0
#define BERRRY_EPDC_MTK 2
#define BERRRY_EPDC_NONE -1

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
} HttpReq;

typedef struct {
    uint32_t ch;
    uint8_t attr;
    uint8_t flags;
} TermCell;

typedef struct {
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
    int bracketed_paste_mode;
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
} KindleTerminal;

typedef struct TtfFont {
    stbtt_fontinfo info;
    unsigned char *data;
    size_t len;
    int loaded;
    char path[512];
    /* Symbol fallback chain, mirroring app/jni/font.c on the Android side: if
     * the primary face has no glyph for a codepoint, walk the chain before
     * giving up. Without it every arrow, check, star and suit drew as a blank
     * or a box on Kindle, which is why widgets had started degrading their
     * glyphs to ASCII and making the phone worse in the process. */
    struct TtfFont *fallback;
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
    RENDER_OP_COUNT
};

typedef struct {
    unsigned char *base;
    unsigned char *owned;
    ModuleEntry *modules;
    PathCacheEntry *path_cache;
    TtfFont font;
    TtfFont mono_font;
    TtfFont *active_font;
    char *module_root;
    char *data_root;   /* --data-root: fixture data for VIBE_DATA */
    size_t map_len;
    int width;
    int height;
    int stride;
    int bpp;
    int xoffset;
    int yoffset;
    int fd;
    int has_fb;
    int gray;
    int line_width;
    int font_size;
    double alpha;
    int clip_enabled;
    int clip_x;
    int clip_y;
    int clip_w;
    int clip_h;
    int draw_offset_x;
    int draw_offset_y;
    int timer_ms;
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
    unsigned char *shadow;
    unsigned char *fb_map;   /* the mmap; r->base is a RAM backbuffer */
    int drew_anything;
    int profile_render;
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
    /* Mirrors Options.broadcast_input; js_env_render sees only the Runner. */
    int broadcast_input;
    /* Mirrors Options.dump_zones. */
    int dump_zones;
    /* One id per user-visible input event. The runtime renders more than once
     * per event, so with the pulse surviving the render pass a
     * child would be re-dispatched on every render. Pairing this counter with
     * the last id each child consumed makes delivery exactly-once. */
    unsigned input_seq;
    /* Set when an addressed child declined the event (handled === false), and
     * cleared by the first ancestor that claims it. Each enclosing
     * js_env_render frame checks it after its child's render returns -- by
     * then any deeper dispatch has already happened, so the flag reflects the
     * verdict from below. The chain is the C call stack: host.render ->
     * env.render -> mid.render -> env.render -> leaf. */
    int pending_bubble;
    struct { char owner[OWNER_ID_LEN]; unsigned seq; } consumed[32];
    int consumed_count;
    /* Owner of the zone the current event resolved to, captured at dispatch
     * from ABSOLUTE coordinates. js_env_render cannot recompute it: by the time
     * a child runs, env.input's touch coords have been translated into that
     * child's space. Ids cannot answer it either -- two children sharing a
     * stdlib control register the same id, which is the collision itself. */
    char current_hit_owner[OWNER_ID_LEN];
    int current_hit_owner_valid;
    /* KEYBOARD FOCUS (step 6), owned by the runtime, not by widgets. A key has
     * no zone to address it, so it goes to the focused owner if there is one
     * and to the nav top otherwise. Focus moves on a tap -- you type into what
     * you touched -- and is seeded by env.render({focus:true}) for a host whose
     * child owns the keyboard from the moment it appears (modal_host).
     *
     * Lifetime is a FRAME, not a lifetime: focus_seen is cleared before each
     * render and set when the focused owner renders, so focus that belongs to
     * a widget which stopped rendering (row scrolled off, tab switched, hot
     * reload dropped the instance) evaporates on its own. Nothing has to
     * remember to blur it -- which is precisely what the JS conventions this
     * replaces kept getting wrong. */
    char focus_owner[OWNER_ID_LEN];
    int focus_seen;
    /* Did the USER put focus here (a tap), or did a host seed it
     * ({focus:true})? Only user focus absorbs an Escape -- see
     * back_blurs_focus. */
    int focus_from_tap;
    /* Set for the current event when the key belongs to a focused child, so
     * the nav-top widget does not also get to consume it. */
    int focus_suppress_nav_top;
    int widget_index_built;
    KindleTerminal *terminals;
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
} Runner;

typedef struct {
    const char *widget_path;
    const char *stdlib_path;
    const char *module_root_path;
    const char *data_root_path;
    const char *params_json;
    const char *out_pgm_path;
    const char *font_path;
    const char *fonts_dir; // Optional explicit directory for bundled fallback/mono faces.
    const char *state_path;
    int no_restore;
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
     * while covering nothing. Same fixture format and the same prelude as the
     * Android offscreen testbed (app/testbed/testbed_main.c), deliberately: one
     * fixture file drives both runtimes. */
    const char *fakes_path;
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

static void die(const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    vfprintf(stderr, fmt, ap);
    va_end(ap);
    fputc('\n', stderr);
    exit(1);
}

static char *read_file(const char *path, size_t *len_out) {
    FILE *f = fopen(path, "rb");
    if (!f) {
        fprintf(stderr, "read %s failed: %s\n", path, strerror(errno));
        return NULL;
    }
    if (fseek(f, 0, SEEK_END) != 0) {
        fclose(f);
        return NULL;
    }
    long n = ftell(f);
    if (n < 0) {
        fclose(f);
        return NULL;
    }
    rewind(f);
    char *buf = (char *)malloc((size_t)n + 1);
    if (!buf) {
        fclose(f);
        return NULL;
    }
    size_t got = fread(buf, 1, (size_t)n, f);
    fclose(f);
    if (got != (size_t)n) {
        free(buf);
        return NULL;
    }
    buf[got] = '\0';
    if (len_out) {
        *len_out = got;
    }
    return buf;
}

static void hex_preview(const char *data, size_t len, char *out, size_t out_len) {
    static const char hex[] = "0123456789abcdef";
    if (!out || out_len == 0) {
        return;
    }
    out[0] = '\0';
    if (!data || len == 0 || out_len < 3) {
        return;
    }
    size_t max_bytes = len;
    size_t cap_bytes = (out_len - 1) / 2;
    if (max_bytes > cap_bytes) max_bytes = cap_bytes;
    if (max_bytes > 12) max_bytes = 12;
    for (size_t i = 0; i < max_bytes; i++) {
        unsigned char c = (unsigned char)data[i];
        out[i * 2] = hex[c >> 4];
        out[i * 2 + 1] = hex[c & 0x0f];
    }
    out[max_bytes * 2] = '\0';
}

static int file_exists(const char *path) {
    struct stat st;
    return path && stat(path, &st) == 0 && S_ISREG(st.st_mode);
}

static int path_exists(const char *path) {
    struct stat st;
    return path && stat(path, &st) == 0;
}

static char *realpath_or_dup(const char *path);
static char *join_path(const char *a, const char *b);
static void set_global_console(JSContext *ctx);
static char *js_object_string_prop(JSContext *ctx, JSValueConst obj, const char *name);
static int hot_reload_watch_arm(Runner *r, const Options *opts);
static int hot_reload_uses_inotify(const Runner *r);
static void hot_reload_watch_close(Runner *r);

static int ends_with(const char *s, const char *suffix) {
    size_t sl = strlen(s);
    size_t tl = strlen(suffix);
    return sl >= tl && strcmp(s + sl - tl, suffix) == 0;
}

static long long stat_mtime_ns(const struct stat *st) {
    if (!st) return 0;
#if defined(__APPLE__)
    return (long long)st->st_mtimespec.tv_sec * 1000000000LL + st->st_mtimespec.tv_nsec;
#elif defined(_GNU_SOURCE) || defined(__linux__)
    return (long long)st->st_mtim.tv_sec * 1000000000LL + st->st_mtim.tv_nsec;
#else
    return (long long)st->st_mtime * 1000000000LL;
#endif
}

static int js_tree_stamp_equal(JsTreeStamp a, JsTreeStamp b) {
    return a.newest_mtime_ns == b.newest_mtime_ns &&
           a.size_sum == b.size_sum &&
           a.file_count == b.file_count;
}

static void js_tree_stamp_add_file(JsTreeStamp *stamp, const struct stat *st) {
    if (!stamp || !st) return;
    long long mtime_ns = stat_mtime_ns(st);
    if (mtime_ns > stamp->newest_mtime_ns) {
        stamp->newest_mtime_ns = mtime_ns;
    }
    stamp->size_sum += (unsigned long long)st->st_size;
    stamp->file_count++;
}

static int is_js_path(const char *path) {
    return path && ends_with(path, ".js");
}

static int path_is_inside_dir(const char *path, const char *dir) {
    if (!path || !dir || !*dir) return 0;
    char *real_dir = realpath_or_dup(dir);
    char *real_path = realpath_or_dup(path);
    size_t dir_len = strlen(real_dir);
    int inside = strcmp(real_path, real_dir) == 0 ||
                 (strncmp(real_path, real_dir, dir_len) == 0 && real_path[dir_len] == '/');
    free(real_dir);
    free(real_path);
    return inside;
}

static void js_tree_stamp_visit(const char *path, JsTreeStamp *stamp, int depth) {
    if (!path || !*path || !stamp || depth > 48) return;
    struct stat st;
    if (stat(path, &st) != 0) {
        return;
    }
    if (S_ISREG(st.st_mode)) {
        if (is_js_path(path)) {
            js_tree_stamp_add_file(stamp, &st);
        }
        return;
    }
    if (!S_ISDIR(st.st_mode)) {
        return;
    }

    DIR *d = opendir(path);
    if (!d) {
        return;
    }
    struct dirent *ent;
    while ((ent = readdir(d)) != NULL) {
        if (ent->d_name[0] == '.') {
            continue;
        }
        char *child = join_path(path, ent->d_name);
        js_tree_stamp_visit(child, stamp, depth + 1);
        free(child);
    }
    closedir(d);
}

static JsTreeStamp js_tree_stamp_for(const Options *opts, const Runner *r) {
    JsTreeStamp stamp;
    memset(&stamp, 0, sizeof(stamp));
    const char *root = r && r->module_root ? r->module_root : NULL;
    if (root && *root) {
        js_tree_stamp_visit(root, &stamp, 0);
    }
    if (opts && opts->stdlib_path && *opts->stdlib_path &&
        (!root || !path_is_inside_dir(opts->stdlib_path, root))) {
        js_tree_stamp_visit(opts->stdlib_path, &stamp, 0);
    }
    return stamp;
}

static char *xstrdup(const char *s) {
    char *out = strdup(s ? s : "");
    if (!out) {
        die("out of memory");
    }
    return out;
}

static char *dirname_dup(const char *path) {
    const char *slash = path ? strrchr(path, '/') : NULL;
    if (!slash) {
        return xstrdup(".");
    }
    if (slash == path) {
        return xstrdup("/");
    }
    size_t n = (size_t)(slash - path);
    char *out = (char *)malloc(n + 1);
    if (!out) {
        die("out of memory");
    }
    memcpy(out, path, n);
    out[n] = '\0';
    return out;
}

static char *join_path(const char *a, const char *b) {
    if (!b || !*b) {
        return xstrdup(a);
    }
    if (b[0] == '/') {
        return xstrdup(b);
    }
    size_t al = strlen(a);
    size_t bl = strlen(b);
    int need_slash = al > 0 && a[al - 1] != '/';
    char *out = (char *)malloc(al + (size_t)need_slash + bl + 1);
    if (!out) {
        die("out of memory");
    }
    memcpy(out, a, al);
    if (need_slash) {
        out[al++] = '/';
    }
    memcpy(out + al, b, bl + 1);
    return out;
}

static char *realpath_or_dup(const char *path) {
    char *resolved = realpath(path, NULL);
    return resolved ? resolved : xstrdup(path);
}

static char *try_module_file(const char *base) {
    if (file_exists(base)) {
        return realpath_or_dup(base);
    }
    if (!ends_with(base, ".js")) {
        size_t n = strlen(base);
        char *with_js = (char *)malloc(n + 4);
        if (!with_js) {
            die("out of memory");
        }
        memcpy(with_js, base, n);
        memcpy(with_js + n, ".js", 4);
        if (file_exists(with_js)) {
            char *out = realpath_or_dup(with_js);
            free(with_js);
            return out;
        }
        free(with_js);
    }

    char *index_path = join_path(base, "index.js");
    if (file_exists(index_path)) {
        char *out = realpath_or_dup(index_path);
        free(index_path);
        return out;
    }
    free(index_path);
    return NULL;
}

static const char *fixup_name(const char *dir_name) {
    static const struct { const char *from; const char *to; } fixups[] = {
        {"notes_editor",    "notes.editor"},
        {"multi_counter",   "multi-counter"},
        {"home_launcher",   "home.launcher"},
        {"todos_checklist", "todos.checklist"},
        {"timer_pomodoro",  "timer.pomodoro"},
        {"egl_service",     "egl-service"},
        {"gl_iframe",       "gl-iframe"},
        {"kindle_unsupported", "kindle.unsupported"},
        {"sms_convo",       "sms.convo"},
        {"sms_compose",     "sms.compose"},
        {"gallery_image",   "gallery.image"},
        {"reader_book",     "reader.book"},
        {NULL, NULL}
    };
    for (int i = 0; fixups[i].from; i++) {
        if (strcmp(dir_name, fixups[i].from) == 0) {
            return fixups[i].to;
        }
    }
    return dir_name;
}

static void derive_spec(const char *rel_path, char *spec, size_t spec_size) {
    if (!rel_path || !*rel_path || !spec || spec_size == 0) {
        return;
    }
    char buf[512];
    snprintf(buf, sizeof(buf), "%s", rel_path);

    char *segments[16];
    int nseg = 0;
    char *save = NULL;
    char *tok = strtok_r(buf, "/", &save);
    while (tok && nseg < 16) {
        segments[nseg++] = tok;
        tok = strtok_r(NULL, "/", &save);
    }
    if (nseg < 2) {
        snprintf(spec, spec_size, "%s", rel_path);
        return;
    }

    const char *entity = segments[0];
    const char *leaf = segments[nseg - 1];
    const char *at = strchr(leaf, '@');
    char name_buf[128];
    if (at) {
        size_t n = (size_t)(at - leaf);
        if (n >= sizeof(name_buf)) n = sizeof(name_buf) - 1;
        memcpy(name_buf, leaf, n);
        name_buf[n] = '\0';
    } else {
        snprintf(name_buf, sizeof(name_buf), "%s", leaf);
    }
    const char *fixed_name = fixup_name(name_buf);

    char suffix[256] = "";
    if (at) {
        char at_buf[256];
        snprintf(at_buf, sizeof(at_buf), "%s", at);
        char *dunder = strstr(at_buf, "__");
        if (dunder) {
            *dunder = '(';
            memmove(dunder + 1, dunder + 2, strlen(dunder + 2) + 1);
            snprintf(suffix, sizeof(suffix), "%s)", at_buf);
        } else {
            snprintf(suffix, sizeof(suffix), "%s()", at_buf);
        }
    }

    if (strcmp(entity, "apps") == 0) {
        snprintf(spec, spec_size, "app.%s%s", fixed_name, suffix);
    } else if (strcmp(entity, "widgets") == 0 || strcmp(entity, "controls") == 0) {
        char prefix[256] = "";
        for (int i = 1; i < nseg - 1; i++) {
            if (prefix[0]) {
                strncat(prefix, ".", sizeof(prefix) - strlen(prefix) - 1);
            }
            strncat(prefix, segments[i], sizeof(prefix) - strlen(prefix) - 1);
        }
        snprintf(spec, spec_size, "%s.%s%s", prefix, fixed_name, suffix);
    } else if (strcmp(entity, "dev") == 0) {
        if (strcmp(name_buf, "egl_service") == 0 || strcmp(name_buf, "gl_iframe") == 0) {
            snprintf(spec, spec_size, "test.%s%s", fixed_name, suffix);
        } else if (strcmp(name_buf, "fonttest") == 0) {
            snprintf(spec, spec_size, "tool.%s%s", fixed_name, suffix);
        } else {
            snprintf(spec, spec_size, "app.%s%s", fixed_name, suffix);
        }
    } else {
        snprintf(spec, spec_size, "%s", leaf);
    }
}

static char *find_widget_file_rec(const char *base_dir, const char *rel_prefix,
                                  const char *target_spec, const char *filename) {
    char *dir_path = rel_prefix && *rel_prefix ? join_path(base_dir, rel_prefix) : xstrdup(base_dir);
    DIR *d = opendir(dir_path);
    if (!d) {
        free(dir_path);
        return NULL;
    }

    struct dirent *ent;
    while ((ent = readdir(d)) != NULL) {
        if (ent->d_name[0] == '.') {
            continue;
        }
        char child_rel[512];
        if (rel_prefix && *rel_prefix) {
            snprintf(child_rel, sizeof(child_rel), "%s/%s", rel_prefix, ent->d_name);
        } else {
            snprintf(child_rel, sizeof(child_rel), "%s", ent->d_name);
        }

        char *child_full = join_path(base_dir, child_rel);
        struct stat st;
        if (stat(child_full, &st) != 0) {
            free(child_full);
            continue;
        }

        if (S_ISDIR(st.st_mode)) {
            char *found = find_widget_file_rec(base_dir, child_rel, target_spec, filename);
            free(child_full);
            if (found) {
                closedir(d);
                free(dir_path);
                return found;
            }
        } else if (S_ISREG(st.st_mode) && strcmp(ent->d_name, filename) == 0) {
            char parent_rel[512];
            snprintf(parent_rel, sizeof(parent_rel), "%s", child_rel);
            char *slash = strrchr(parent_rel, '/');
            if (slash) {
                *slash = '\0';
                char spec[256] = "";
                derive_spec(parent_rel, spec, sizeof(spec));
                if (strcmp(spec, target_spec) == 0) {
                    char *out = realpath_or_dup(child_full);
                    free(child_full);
                    closedir(d);
                    free(dir_path);
                    return out;
                }
            }
            free(child_full);
        } else {
            free(child_full);
        }
    }

    closedir(d);
    free(dir_path);
    return NULL;
}

static PathCacheEntry *path_cache_find(Runner *r, const char *spec, const char *filename) {
    for (PathCacheEntry *e = r->path_cache; e; e = e->next) {
        if (strcmp(e->spec, spec) == 0 && strcmp(e->filename, filename) == 0) {
            return e;
        }
    }
    return NULL;
}

static void path_cache_add(Runner *r, const char *spec, const char *filename, const char *path) {
    if (!spec || !*spec || !filename || !*filename || !path || !*path) {
        return;
    }
    if (path_cache_find(r, spec, filename)) {
        return;
    }
    PathCacheEntry *e = (PathCacheEntry *)calloc(1, sizeof(*e));
    if (!e) {
        die("out of memory");
    }
    e->spec = xstrdup(spec);
    e->filename = xstrdup(filename);
    e->path = xstrdup(path);
    e->next = r->path_cache;
    r->path_cache = e;
}

static void build_widget_file_index_rec(Runner *r, const char *rel_prefix) {
    const char *base_dir = r->module_root;
    char *dir_path = rel_prefix && *rel_prefix ? join_path(base_dir, rel_prefix) : xstrdup(base_dir);
    DIR *d = opendir(dir_path);
    if (!d) {
        free(dir_path);
        return;
    }

    struct dirent *ent;
    while ((ent = readdir(d)) != NULL) {
        if (ent->d_name[0] == '.') {
            continue;
        }

        char child_rel[512];
        if (rel_prefix && *rel_prefix) {
            snprintf(child_rel, sizeof(child_rel), "%s/%s", rel_prefix, ent->d_name);
        } else {
            snprintf(child_rel, sizeof(child_rel), "%s", ent->d_name);
        }

        char *child_full = join_path(base_dir, child_rel);
        struct stat st;
        if (stat(child_full, &st) != 0) {
            free(child_full);
            continue;
        }

        if (S_ISDIR(st.st_mode)) {
            build_widget_file_index_rec(r, child_rel);
            free(child_full);
            continue;
        }

        if (S_ISREG(st.st_mode) &&
            (strcmp(ent->d_name, "icon.js") == 0 || strcmp(ent->d_name, "index.js") == 0)) {
            char parent_rel[512];
            snprintf(parent_rel, sizeof(parent_rel), "%s", child_rel);
            char *slash = strrchr(parent_rel, '/');
            if (slash) {
                *slash = '\0';
                char spec[256] = "";
                derive_spec(parent_rel, spec, sizeof(spec));
                char *path = realpath_or_dup(child_full);
                path_cache_add(r, spec, ent->d_name, path);
                free(path);
            }
        }
        free(child_full);
    }

    closedir(d);
    free(dir_path);
}

static void ensure_widget_file_index(Runner *r) {
    if (!r || r->widget_index_built || !r->module_root) {
        return;
    }
    build_widget_file_index_rec(r, "");
    r->widget_index_built = 1;
}

static char *find_widget_file_for_spec(Runner *r, const char *spec, const char *filename) {
    if (!r->module_root || !spec || !*spec) {
        return NULL;
    }
    ensure_widget_file_index(r);
    PathCacheEntry *e = path_cache_find(r, spec, filename);
    return e ? xstrdup(e->path) : NULL;
}

static char *find_icon_path_for_spec(Runner *r, const char *spec) {
    return find_widget_file_for_spec(r, spec, "icon.js");
}

static char *find_index_path_for_spec(Runner *r, const char *spec) {
    return find_widget_file_for_spec(r, spec, "index.js");
}

static char *spec_for_widget_path(Runner *r, const char *widget_path) {
    if (!r->module_root || !widget_path) {
        return xstrdup("widget");
    }
    char *root = realpath_or_dup(r->module_root);
    char *path = realpath_or_dup(widget_path);
    size_t root_len = strlen(root);
    char spec[256] = "widget";
    if (strncmp(path, root, root_len) == 0 && path[root_len] == '/') {
        const char *rel = path + root_len + 1;
        char rel_buf[512];
        snprintf(rel_buf, sizeof(rel_buf), "%s", rel);
        char *slash = strrchr(rel_buf, '/');
        if (slash && strcmp(slash + 1, "index.js") == 0) {
            *slash = '\0';
            derive_spec(rel_buf, spec, sizeof(spec));
        }
    }
    free(root);
    free(path);
    return xstrdup(spec);
}

static char *resolve_module_path(Runner *r, const char *base_dir, const char *raw_id) {
    if (!raw_id || !*raw_id) {
        return NULL;
    }

    char *candidate = NULL;
    char *resolved = NULL;
    int is_relative = raw_id[0] == '.' && (raw_id[1] == '/' || raw_id[1] == '.');
    int is_absolute = raw_id[0] == '/';

    if (is_absolute || is_relative) {
        candidate = is_absolute ? xstrdup(raw_id) : join_path(base_dir, raw_id);
        resolved = try_module_file(candidate);
        free(candidate);
        if (resolved) {
            return resolved;
        }
    }

    if (r->module_root) {
        if (strcmp(raw_id, "_android") == 0 || strcmp(raw_id, "_android.js") == 0 ||
            strcmp(raw_id, "./_android.js") == 0) {
            candidate = join_path(r->module_root, "lib/_android.js");
            resolved = try_module_file(candidate);
            free(candidate);
            if (resolved) return resolved;

            candidate = join_path(r->module_root, "_android.js");
            resolved = try_module_file(candidate);
            free(candidate);
            if (resolved) return resolved;
        }

        candidate = join_path(r->module_root, raw_id);
        resolved = try_module_file(candidate);
        free(candidate);
        if (resolved) return resolved;

        candidate = join_path(r->module_root, "lib");
        char *lib_candidate = join_path(candidate, raw_id);
        free(candidate);
        resolved = try_module_file(lib_candidate);
        free(lib_candidate);
        if (resolved) return resolved;

        candidate = join_path(r->module_root, "data/providers");
        char *provider_candidate = join_path(candidate, raw_id);
        free(candidate);
        resolved = try_module_file(provider_candidate);
        free(provider_candidate);
        if (resolved) return resolved;
    }

    if (!is_relative && base_dir) {
        candidate = join_path(base_dir, raw_id);
        resolved = try_module_file(candidate);
        free(candidate);
        if (resolved) return resolved;
    }
    return NULL;
}

static char *infer_module_root(const Options *opts) {
    if (opts->module_root_path) {
        return xstrdup(opts->module_root_path);
    }
    if (opts->stdlib_path) {
        char *dir = dirname_dup(opts->stdlib_path);
        const char *slash = strrchr(dir, '/');
        if (slash && strcmp(slash + 1, "lib") == 0) {
            char *root = dirname_dup(dir);
            free(dir);
            return root;
        }
        return dir;
    }
    return dirname_dup(opts->widget_path);
}

static void close_ttf_face(TtfFont *font) {
    if (!font) {
        return;
    }
    free(font->data);
    memset(font, 0, sizeof(*font));
}

static void close_ttf_fonts(Runner *r) {
    close_ttf_face(&r->font);
    close_ttf_face(&r->mono_font);
    r->active_font = NULL;
}

static int load_ttf_face(TtfFont *font, const char *path) {
    if (!path || !*path || !file_exists(path)) {
        return 0;
    }
    size_t len = 0;
    unsigned char *data = (unsigned char *)read_file(path, &len);
    if (!data) {
        return 0;
    }
    TtfFont next;
    memset(&next, 0, sizeof(next));
    int offset = stbtt_GetFontOffsetForIndex(data, 0);
    if (offset < 0 || !stbtt_InitFont(&next.info, data, offset)) {
        fprintf(stderr, "font init failed: %s\n", path);
        free(data);
        return 0;
    }
    close_ttf_face(font);
    next.data = data;
    next.len = len;
    next.loaded = 1;
    snprintf(next.path, sizeof(next.path), "%s", path);
    *font = next;
    return 1;
}

/* Symbol-fallback chain, mirroring build_fallback_chain() in app/jni/font.c.
 * Reads one font path per line from <fonts>/fallback.conf ('#' comments, blank
 * lines ignored; relative names resolve against the fonts dir), else uses the
 * bundled defaults. Built once and shared by every loaded face. */
static TtfFont *g_fallback_chain = NULL;
static int g_fallback_built = 0;

static TtfFont *append_fallback_face(TtfFont ***tailp, const char *path) {
    TtfFont *fb = (TtfFont *)calloc(1, sizeof(TtfFont));
    if (!fb) return NULL;
    if (!load_ttf_face(fb, path)) {
        free(fb);
        return NULL;
    }
    **tailp = fb;
    *tailp = &fb->fallback;
    return fb;
}

static TtfFont *build_fallback_chain(const char *fonts_dir) {
    if (g_fallback_built) return g_fallback_chain;
    g_fallback_built = 1;
    TtfFont *head = NULL;
    TtfFont **tail = &head;
    int n = 0;
    char conf_path[600];
    snprintf(conf_path, sizeof(conf_path), "%s/fallback.conf", fonts_dir);

    /* The config is optional; check first so read_file does not log a failure
     * for the ordinary case of "no fallback.conf, use the defaults". */
    size_t sz = 0;
    char *conf = file_exists(conf_path) ? read_file(conf_path, &sz) : NULL;
    if (conf && sz > 0) {
        char *p = conf, *end = conf + sz;
        while (p < end) {
            char *nl = (char *)memchr(p, '\n', (size_t)(end - p));
            char *line_end = nl ? nl : end;
            while (p < line_end && (*p == ' ' || *p == '\t' || *p == '\r')) p++;
            char *e = line_end;
            while (e > p && (e[-1] == ' ' || e[-1] == '\t' || e[-1] == '\r')) e--;
            if (e > p && *p != '#') {
                char path[512];
                int len = (int)(e - p);
                if (*p == '/') {
                    if (len < (int)sizeof(path)) { memcpy(path, p, (size_t)len); path[len] = 0; }
                    else path[0] = 0;
                } else {
                    snprintf(path, sizeof(path), "%s/%.*s", fonts_dir, len, p);
                }
                if (path[0] && append_fallback_face(&tail, path)) n++;
            }
            p = nl ? nl + 1 : end;
        }
        free(conf);
        if (n > 0) {
            g_fallback_chain = head;
            return head;
        }
    }

    const char *defaults[] = {
        /* Plain NotoSansSymbols.ttf first: it is the name used in vibe/fonts
         * and testbed/fonts, and it is the only face here that covers U+2691
         * (the flag minesweeper draws). Leaving it out meant a fonts dir with
         * no fallback.conf silently lost glyphs the device renders fine. The
         * -Subsetted names are Android's. */
        "NotoSansSymbols.ttf",
        "NotoSansSymbols2-Regular.ttf",
        "NotoEmoji.ttf",
        "NotoSansSymbols-Regular-Subsetted.ttf",
        "NotoSansSymbols-Regular-Subsetted2.ttf",
        NULL,
    };
    for (int i = 0; defaults[i]; i++) {
        char path[512];
        snprintf(path, sizeof(path), "%s/%s", fonts_dir, defaults[i]);
        append_fallback_face(&tail, path);
    }
    g_fallback_chain = head;
    return head;
}

static int load_joined_ttf_face(TtfFont *font, const char *dir, const char *name) {
    if (!dir || !name) {
        return 0;
    }
    char *path = join_path(dir, name);
    int ok = load_ttf_face(font, path);
    free(path);
    return ok;
}

static void init_ttf_fonts(Runner *r, const Options *opts) {
    const char *env_font = getenv("BERRRY_KINDLE_FONT");
    if (!(load_ttf_face(&r->font, opts->font_path) || load_ttf_face(&r->font, env_font))) {
        if (r->module_root) {
            if (!(load_joined_ttf_face(&r->font, r->module_root, "fonts/default.ttf") ||
                  load_joined_ttf_face(&r->font, r->module_root, "fonts/Amazon-Ember-Regular.ttf") ||
                  load_joined_ttf_face(&r->font, r->module_root, "default.ttf"))) {
                /* Keep searching the built-in defaults below. */
            }
        }
    }

    if (!r->font.loaded) {
        const char *defaults[] = {
            "/mnt/us/extensions/berrry-os/fonts/default.ttf",
            "/mnt/us/extensions/berrry-os/fonts/Amazon-Ember-Regular.ttf",
            "/usr/java/lib/fonts/Amazon-Ember-Regular.ttf",
            "/usr/java/lib/fonts/Bookerly-Regular.ttf",
            "/usr/java/lib/fonts/KindleBlackboxRegular.ttf",
            "testbed/fonts/default.ttf",
            NULL,
        };
        for (int i = 0; defaults[i]; i++) {
            if (load_ttf_face(&r->font, defaults[i])) {
                break;
            }
        }
    }
    r->active_font = r->font.loaded ? &r->font : NULL;

    /* Attach the shared symbol chain to the primary face so arrows, checks,
     * stars and suits render instead of falling back to '?'. */
    {
        char fonts_dir[600];
        const char *env_dir = getenv("BERRRY_KINDLE_FONTS_DIR");
        if (opts->fonts_dir && *opts->fonts_dir) {
            snprintf(fonts_dir, sizeof(fonts_dir), "%s", opts->fonts_dir);
        } else if (env_dir && *env_dir) {
            snprintf(fonts_dir, sizeof(fonts_dir), "%s", env_dir);
        } else if (r->module_root) {
            snprintf(fonts_dir, sizeof(fonts_dir), "%s/fonts", r->module_root);
        } else {
            snprintf(fonts_dir, sizeof(fonts_dir), "fonts");
        }
        TtfFont *chain = build_fallback_chain(fonts_dir);
        if (r->font.loaded) r->font.fallback = chain;
    }

    const char *env_mono_font = getenv("BERRRY_KINDLE_MONO_FONT");
    if (load_ttf_face(&r->mono_font, env_mono_font)) {
        r->mono_font.fallback = g_fallback_chain;
        return;
    }

    if (opts->fonts_dir &&
        (load_joined_ttf_face(&r->mono_font, opts->fonts_dir, "mono.ttf") ||
         load_joined_ttf_face(&r->mono_font, opts->fonts_dir, "DroidSansMono.ttf"))) {
        r->mono_font.fallback = g_fallback_chain;
        return;
    }

    if (r->module_root) {
        if (load_joined_ttf_face(&r->mono_font, r->module_root, "fonts/mono.ttf") ||
            load_joined_ttf_face(&r->mono_font, r->module_root, "fonts/DroidSansMono.ttf") ||
            load_joined_ttf_face(&r->mono_font, r->module_root, "fonts/Cadia-Mono.ttf")) {
            r->mono_font.fallback = g_fallback_chain;
            return;
        }
    }

    const char *mono_defaults[] = {
        "/mnt/us/extensions/berrry-os/fonts/mono.ttf",
        "/mnt/us/extensions/berrry-os/fonts/DroidSansMono.ttf",
        "/mnt/us/extensions/berrry-os/fonts/Cadia-Mono.ttf",
        "/usr/java/lib/fonts/Cadia-Mono.ttf",
        "/usr/java/lib/fonts/Florio-Mono.ttf",
        "/usr/java/lib/fonts/Sunroom-Mono.ttf",
        "/usr/java/lib/fonts/Notewright-Mono.ttf",
        "/usr/java/lib/fonts/Kindle_MonospacedSymbol.ttf",
        "testbed/fonts/DroidSansMono.ttf",
        "testbed/fonts/CutiveMono.ttf",
        NULL,
    };
    for (int i = 0; mono_defaults[i]; i++) {
        if (load_ttf_face(&r->mono_font, mono_defaults[i])) {
            r->mono_font.fallback = g_fallback_chain;
            return;
        }
    }
}

static double clamp_double(double v, double lo, double hi) {
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
}

static int clamp_int(int v, int lo, int hi) {
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
}

static int round_double(double v) {
    return (int)(v >= 0.0 ? v + 0.5 : v - 0.5);
}

static long long monotonic_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000LL + ts.tv_nsec / 1000000LL;
}

static long long monotonic_us(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000000LL + ts.tv_nsec / 1000LL;
}

static long long render_profile_start(Runner *r) {
    return r && r->profile_render ? monotonic_us() : 0;
}

static void render_profile_finish(Runner *r, enum RenderProfileOp op, long long started_us) {
    if (!r || !r->profile_render || started_us <= 0 ||
        r->profile_phase < 0 || r->profile_phase >= RENDER_PHASE_COUNT ||
        op < 0 || op >= RENDER_OP_COUNT) {
        return;
    }
    r->profile_us[r->profile_phase][op] += monotonic_us() - started_us;
    r->profile_calls[r->profile_phase][op]++;
}

static int parse_positive_int(const char *s) {
    if (!s || !*s) {
        return 0;
    }
    char *end = NULL;
    long v = strtol(s, &end, 10);
    if (end == s || v <= 0 || v > 1000) {
        return 0;
    }
    return (int)v;
}

static int parse_refresh_mode(const char *s, int fallback) {
    if (!s || !*s) {
        return fallback;
    }
    if (strcmp(s, "none") == 0 || strcmp(s, "off") == 0 || strcmp(s, "0") == 0) {
        return REFRESH_NONE;
    }
    if (strcmp(s, "bare") == 0 || strcmp(s, "fast") == 0 || strcmp(s, "eips") == 0) {
        return REFRESH_BARE;
    }
    if (strcmp(s, "partial") == 0 || strcmp(s, "auto") == 0) {
        return REFRESH_PARTIAL;
    }
    if (strcmp(s, "full") == 0 || strcmp(s, "gc16") == 0) {
        return REFRESH_FULL;
    }
    /* Opt-in: talk to the EPDC directly. Unverified on hardware -- it falls
     * back to eips per-frame if the driver rejects both struct layouts. */
    if (strcmp(s, "ioctl") == 0 || strcmp(s, "epdc") == 0 || strcmp(s, "region") == 0) {
        return REFRESH_IOCTL;
    }
    return -1;
}

static const char *refresh_mode_name(int mode) {
    switch (mode) {
        case REFRESH_NONE: return "none";
        case REFRESH_IOCTL: return "ioctl";
        case REFRESH_BARE: return "bare";
        case REFRESH_PARTIAL: return "partial";
        case REFRESH_FULL: return "full";
        default: return "unknown";
    }
}

static int term_clamp_int(int v, int lo, int hi) {
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
}

static void term_mark_blank(KindleTerminal *t, int row, int col) {
    if (!t || row < 0 || row >= TERM_MAX_ROWS || col < 0 || col >= TERM_MAX_COLS) return;
    t->cells[row][col].ch = ' ';
    t->cells[row][col].attr = 0;
    t->cells[row][col].flags = 0;
}

static void term_clear_row(KindleTerminal *t, int row) {
    if (!t || row < 0 || row >= TERM_MAX_ROWS) return;
    for (int c = 0; c < TERM_MAX_COLS; c++) {
        term_mark_blank(t, row, c);
    }
    t->row_wrapped[row] = 0;
}

static void term_clear_screen(KindleTerminal *t) {
    if (!t) return;
    for (int r = 0; r < TERM_MAX_ROWS; r++) {
        term_clear_row(t, r);
    }
    t->cursor_row = 0;
    t->cursor_col = 0;
    t->wrap_pending = 0;
}

static void term_init_grid(KindleTerminal *t, int cols, int rows) {
    if (!t) return;
    t->cols = term_clamp_int(cols > 0 ? cols : TERM_DEFAULT_COLS, 1, TERM_MAX_COLS);
    t->rows = term_clamp_int(rows > 0 ? rows : TERM_DEFAULT_ROWS, 1, TERM_MAX_ROWS);
    t->cursor_visible = 1;
    t->scroll_top = 0;
    t->scroll_bottom = t->rows - 1;
    t->auto_wrap = 1;
    t->origin_mode = 0;
    t->insert_mode = 0;
    t->current_attr = 0;
    t->last_printed_ch = 0;
    t->last_printed_attr = 0;
    term_clear_screen(t);
}

static void term_reset_parser(KindleTerminal *t) {
    if (!t) return;
    t->parse_state = TERM_PS_NORMAL;
    t->csi_len = 0;
    t->osc_len = 0;
    t->utf8_remain = 0;
    t->utf8_codepoint = 0;
    t->pending_open_url[0] = '\0';
    t->bell_pending = 0;
    t->bracketed_paste_mode = 0;
}

static void term_init(KindleTerminal *t) {
    if (!t) return;
    memset(t, 0, sizeof(*t));
    t->master_fd = -1;
    t->child_pid = -1;
    term_init_grid(t, TERM_DEFAULT_COLS, TERM_DEFAULT_ROWS);
    term_reset_parser(t);
}

static void term_push_history(KindleTerminal *t, const TermCell row[TERM_MAX_COLS], uint8_t wrapped) {
    if (!t || !row) return;
    int idx = t->history_count % TERM_HISTORY_ROWS;
    memcpy(t->history[idx], row, sizeof(TermCell) * TERM_MAX_COLS);
    t->history_wrapped[idx] = wrapped;
    t->history_cols[idx] = t->cols;
    t->history_count++;
}

static void term_scroll_region_up(KindleTerminal *t, int top, int bottom, int count) {
    if (!t || count <= 0) return;
    top = term_clamp_int(top, 0, t->rows - 1);
    bottom = term_clamp_int(bottom, 0, t->rows - 1);
    if (bottom < top) return;
    int height = bottom - top + 1;
    if (count > height) count = height;

    if (top == 0 && bottom == t->rows - 1 && !t->using_alt_screen) {
        for (int i = 0; i < count; i++) {
            term_push_history(t, t->cells[top + i], t->row_wrapped[top + i]);
        }
    }

    for (int r = top; r <= bottom - count; r++) {
        memcpy(t->cells[r], t->cells[r + count], sizeof(TermCell) * TERM_MAX_COLS);
        t->row_wrapped[r] = t->row_wrapped[r + count];
    }
    for (int r = bottom - count + 1; r <= bottom; r++) {
        term_clear_row(t, r);
    }
}

static void term_scroll_region_down(KindleTerminal *t, int top, int bottom, int count) {
    if (!t || count <= 0) return;
    top = term_clamp_int(top, 0, t->rows - 1);
    bottom = term_clamp_int(bottom, 0, t->rows - 1);
    if (bottom < top) return;
    int height = bottom - top + 1;
    if (count > height) count = height;

    for (int r = bottom; r >= top + count; r--) {
        memcpy(t->cells[r], t->cells[r - count], sizeof(TermCell) * TERM_MAX_COLS);
        t->row_wrapped[r] = t->row_wrapped[r - count];
    }
    for (int r = top; r < top + count; r++) {
        term_clear_row(t, r);
    }
}

static void term_scroll_live_up(KindleTerminal *t) {
    if (!t) return;
    term_scroll_region_up(t, 0, t->rows - 1, 1);
}

static void term_newline(KindleTerminal *t) {
    if (!t) return;
    t->scroll_offset = 0;
    t->wrap_pending = 0;
    if (t->cursor_row >= t->scroll_bottom) {
        t->cursor_row = t->scroll_bottom;
        term_scroll_region_up(t, t->scroll_top, t->scroll_bottom, 1);
    } else {
        t->cursor_row++;
    }
}

static int term_is_combining(uint32_t cp) {
    return (cp >= 0x0300 && cp <= 0x036F) ||
           (cp >= 0x1AB0 && cp <= 0x1AFF) ||
           (cp >= 0x1DC0 && cp <= 0x1DFF) ||
           (cp >= 0x20D0 && cp <= 0x20FF) ||
           (cp >= 0xFE20 && cp <= 0xFE2F);
}

static int term_is_wide(uint32_t cp) {
    return (cp >= 0x1100 && cp <= 0x115F) ||
           (cp >= 0x2329 && cp <= 0x232A) ||
           (cp >= 0x2E80 && cp <= 0xA4CF) ||
           (cp >= 0xAC00 && cp <= 0xD7A3) ||
           (cp >= 0xF900 && cp <= 0xFAFF) ||
           (cp >= 0xFE10 && cp <= 0xFE19) ||
           (cp >= 0xFE30 && cp <= 0xFE6F) ||
           (cp >= 0xFF00 && cp <= 0xFF60) ||
           (cp >= 0xFFE0 && cp <= 0xFFE6) ||
           (cp >= 0x1F300 && cp <= 0x1FAFF) ||
           (cp >= 0x20000 && cp <= 0x3FFFD);
}

static int term_cell_width(uint32_t cp) {
    if (cp == 0) return 1;
    if (cp < 32) return 0;
    if (term_is_combining(cp)) return 0;
    if (term_is_wide(cp)) return 2;
    return 1;
}

static void term_normalize_overwrite(KindleTerminal *t, int row, int col) {
    if (!t || row < 0 || row >= t->rows || col < 0 || col >= t->cols) return;
    if ((t->cells[row][col].flags & CELL_CONTINUATION) && col > 0) {
        term_mark_blank(t, row, col - 1);
        term_mark_blank(t, row, col);
    } else if (col + 1 < t->cols && (t->cells[row][col + 1].flags & CELL_CONTINUATION)) {
        term_mark_blank(t, row, col);
        term_mark_blank(t, row, col + 1);
    }
}

static void term_put_codepoint(KindleTerminal *t, uint32_t cp) {
    if (!t) return;
    t->scroll_offset = 0;
    if (cp == 0) cp = ' ';
    int width = term_cell_width(cp);
    if (width == 0) return;

    if (t->wrap_pending && t->auto_wrap) {
        t->row_wrapped[t->cursor_row] = t->cols;
        t->cursor_col = 0;
        term_newline(t);
    }
    if (width == 2 && t->cursor_col == t->cols - 1 && t->auto_wrap) {
        t->row_wrapped[t->cursor_row] = t->cursor_col;
        t->cursor_col = 0;
        term_newline(t);
    }
    if (t->cursor_col >= t->cols) {
        if (t->auto_wrap) {
            t->row_wrapped[t->cursor_row] = t->cols;
            t->cursor_col = 0;
            term_newline(t);
        } else {
            t->cursor_col = t->cols - 1;
            t->wrap_pending = 0;
        }
    }

    int row = term_clamp_int(t->cursor_row, 0, t->rows - 1);
    int col = term_clamp_int(t->cursor_col, 0, t->cols - 1);
    if (t->insert_mode && col < t->cols - 1) {
        for (int c = t->cols - 1; c > col; c--) {
            t->cells[row][c] = t->cells[row][c - 1];
        }
    }

    term_normalize_overwrite(t, row, col);
    t->cells[row][col].ch = cp;
    t->cells[row][col].attr = t->current_attr;
    t->cells[row][col].flags = 0;
    t->last_printed_ch = cp;
    t->last_printed_attr = t->current_attr;

    if (width == 2 && col + 1 < t->cols) {
        t->cells[row][col + 1].ch = ' ';
        t->cells[row][col + 1].attr = t->current_attr;
        t->cells[row][col + 1].flags = CELL_CONTINUATION;
    }

    if (width == 2) {
        if (col + 1 >= t->cols - 1) {
            t->cursor_col = t->cols - 1;
            t->wrap_pending = 1;
        } else {
            t->cursor_col = col + 2;
            t->wrap_pending = 0;
        }
    } else if (col >= t->cols - 1) {
        t->cursor_col = t->cols - 1;
        t->wrap_pending = 1;
    } else {
        t->cursor_col = col + 1;
        t->wrap_pending = 0;
    }
}

static int term_parse_csi_params(const char *buf, int *params, int max_params) {
    int count = 0;
    int value = 0;
    int have = 0;
    for (const char *p = buf; p && *p; p++) {
        if (*p == '?' || *p == '<' || *p == '>' || *p == '=') {
            continue;
        }
        if (*p >= '0' && *p <= '9') {
            value = value * 10 + (*p - '0');
            have = 1;
            continue;
        }
        if (*p == ';' || *p == ':') {
            if (count < max_params) {
                params[count++] = have ? value : 0;
            }
            value = 0;
            have = 0;
            continue;
        }
    }
    if ((have || count > 0) && count < max_params) {
        params[count++] = have ? value : 0;
    }
    return count;
}

static void term_clear_line_from(KindleTerminal *t, int row, int start_col, int end_col) {
    if (!t || row < 0 || row >= t->rows) return;
    start_col = term_clamp_int(start_col, 0, t->cols - 1);
    end_col = term_clamp_int(end_col, 0, t->cols - 1);
    if (end_col < start_col) return;
    for (int c = start_col; c <= end_col; c++) {
        term_mark_blank(t, row, c);
    }
}

static void term_enter_alt_screen(KindleTerminal *t) {
    if (!t || t->using_alt_screen) return;
    memcpy(t->alt_cells, t->cells, sizeof(t->cells));
    memcpy(t->alt_row_wrapped, t->row_wrapped, sizeof(t->row_wrapped));
    t->dec_saved_row = t->cursor_row;
    t->dec_saved_col = t->cursor_col;
    t->dec_saved_wrap_pending = t->wrap_pending;
    term_clear_screen(t);
    t->using_alt_screen = 1;
}

static void term_leave_alt_screen(KindleTerminal *t) {
    if (!t || !t->using_alt_screen) return;
    memcpy(t->cells, t->alt_cells, sizeof(t->cells));
    memcpy(t->row_wrapped, t->alt_row_wrapped, sizeof(t->row_wrapped));
    t->cursor_row = term_clamp_int(t->dec_saved_row, 0, t->rows - 1);
    t->cursor_col = term_clamp_int(t->dec_saved_col, 0, t->cols - 1);
    t->using_alt_screen = 0;
    t->wrap_pending = t->dec_saved_wrap_pending;
}

static int term_csi_private_prefix(const char *buf) {
    if (!buf || !buf[0]) return 0;
    return buf[0] == '?' || buf[0] == '<' || buf[0] == '>' || buf[0] == '=';
}

static void term_apply_private_csi(KindleTerminal *t, char final_ch, const int *params, int n) {
    if (!t || t->csi_buf[0] != '?') return;
    if (final_ch != 'h' && final_ch != 'l') return;
    int set = final_ch == 'h';
    for (int i = 0; i < n; i++) {
        switch (params[i]) {
            case 6:
                t->origin_mode = set ? 1 : 0;
                t->cursor_row = set ? t->scroll_top : 0;
                t->cursor_col = 0;
                t->wrap_pending = 0;
                break;
            case 7:
                t->auto_wrap = set ? 1 : 0;
                break;
            case 25:
                t->cursor_visible = set ? 1 : 0;
                break;
            case 47:
            case 1047:
            case 1049:
                if (set) term_enter_alt_screen(t);
                else term_leave_alt_screen(t);
                break;
            case 2004:
                t->bracketed_paste_mode = set ? 1 : 0;
                break;
            case 2026:
                t->sync_output_mode = set ? 1 : 0;
                break;
            default:
                break;
        }
    }
}

static void term_reply(KindleTerminal *t, const char *bytes, size_t length) {
    if (!t || t->master_fd < 0) return;
#ifdef BERRRY_IOS
    extern int berrry_ios_term_reply(int fd, const char *bytes, size_t length);
    (void)berrry_ios_term_reply(t->master_fd, bytes, length);
#else
    (void)write(t->master_fd, bytes, length);
#endif
}

static void term_apply_csi(KindleTerminal *t, char final_ch) {
    if (!t) return;
    int params[16] = {0};
    int nparam = term_parse_csi_params(t->csi_buf, params, 16);
    int n = nparam > 0 && params[0] > 0 ? params[0] : 1;

    if (term_csi_private_prefix(t->csi_buf)) {
        term_apply_private_csi(t, final_ch, params, nparam);
        return;
    }

    switch (final_ch) {
        case 'A':
            t->cursor_row = term_clamp_int(t->cursor_row - n, t->origin_mode ? t->scroll_top : 0, t->rows - 1);
            t->wrap_pending = 0;
            break;
        case 'B':
            t->cursor_row = term_clamp_int(t->cursor_row + n, t->origin_mode ? t->scroll_top : 0, t->rows - 1);
            t->wrap_pending = 0;
            break;
        case 'C':
        case 'a':
            t->cursor_col = term_clamp_int(t->cursor_col + n, 0, t->cols - 1);
            t->wrap_pending = 0;
            break;
        case 'D':
            t->cursor_col = term_clamp_int(t->cursor_col - n, 0, t->cols - 1);
            t->wrap_pending = 0;
            break;
        case 'E':
            t->cursor_row = term_clamp_int(t->cursor_row + n, 0, t->rows - 1);
            t->cursor_col = 0;
            t->wrap_pending = 0;
            break;
        case 'F':
            t->cursor_row = term_clamp_int(t->cursor_row - n, 0, t->rows - 1);
            t->cursor_col = 0;
            t->wrap_pending = 0;
            break;
        case 'G':
        case '`':
            t->cursor_col = term_clamp_int(n - 1, 0, t->cols - 1);
            t->wrap_pending = 0;
            break;
        case 'H':
        case 'f': {
            int row_base = t->origin_mode ? t->scroll_top : 0;
            int row = row_base + ((nparam > 0 && params[0] > 0 ? params[0] : 1) - 1);
            int col = (nparam > 1 && params[1] > 0 ? params[1] : 1) - 1;
            t->cursor_row = term_clamp_int(row, 0, t->rows - 1);
            t->cursor_col = term_clamp_int(col, 0, t->cols - 1);
            t->wrap_pending = 0;
            break;
        }
        case 'd':
            t->cursor_row = term_clamp_int((t->origin_mode ? t->scroll_top : 0) + n - 1, 0, t->rows - 1);
            t->wrap_pending = 0;
            break;
        case 'J':
            if (nparam == 0 || params[0] == 0) {
                term_clear_line_from(t, t->cursor_row, t->cursor_col, t->cols - 1);
                for (int r = t->cursor_row + 1; r < t->rows; r++) term_clear_row(t, r);
            } else if (params[0] == 1) {
                for (int r = 0; r < t->cursor_row; r++) term_clear_row(t, r);
                term_clear_line_from(t, t->cursor_row, 0, t->cursor_col);
            } else if (params[0] == 2 || params[0] == 3) {
                term_clear_screen(t);
            }
            break;
        case 'K':
            if (nparam == 0 || params[0] == 0) {
                term_clear_line_from(t, t->cursor_row, t->cursor_col, t->cols - 1);
            } else if (params[0] == 1) {
                term_clear_line_from(t, t->cursor_row, 0, t->cursor_col);
            } else if (params[0] == 2) {
                term_clear_line_from(t, t->cursor_row, 0, t->cols - 1);
            }
            break;
        case 'L':
            term_scroll_region_down(t, t->cursor_row, t->scroll_bottom, n);
            break;
        case 'M':
            term_scroll_region_up(t, t->cursor_row, t->scroll_bottom, n);
            break;
        case 'P':
            if (n > t->cols - t->cursor_col) n = t->cols - t->cursor_col;
            for (int c = t->cursor_col; c < t->cols - n; c++) t->cells[t->cursor_row][c] = t->cells[t->cursor_row][c + n];
            for (int c = t->cols - n; c < t->cols; c++) term_mark_blank(t, t->cursor_row, c);
            break;
        case '@':
            if (n > t->cols - t->cursor_col) n = t->cols - t->cursor_col;
            for (int c = t->cols - 1; c >= t->cursor_col + n; c--) t->cells[t->cursor_row][c] = t->cells[t->cursor_row][c - n];
            for (int c = t->cursor_col; c < t->cursor_col + n && c < t->cols; c++) term_mark_blank(t, t->cursor_row, c);
            break;
        case 'S':
            term_scroll_region_up(t, t->scroll_top, t->scroll_bottom, n);
            break;
        case 'T':
            term_scroll_region_down(t, t->scroll_top, t->scroll_bottom, n);
            break;
        case 'I':
            t->cursor_col = term_clamp_int(((t->cursor_col / 8) + n) * 8, 0, t->cols - 1);
            t->wrap_pending = 0;
            break;
        case 'Z':
            t->cursor_col = term_clamp_int(((t->cursor_col / 8) - n) * 8, 0, t->cols - 1);
            t->wrap_pending = 0;
            break;
        case 'X':
            for (int c = t->cursor_col; c < t->cursor_col + n && c < t->cols; c++) term_mark_blank(t, t->cursor_row, c);
            break;
        case 'b': {
            uint8_t saved_attr = t->current_attr;
            t->current_attr = t->last_printed_attr;
            for (int i = 0; i < n; i++) term_put_codepoint(t, t->last_printed_ch ? t->last_printed_ch : ' ');
            t->current_attr = saved_attr;
            break;
        }
        case 'm':
            if (nparam == 0) t->current_attr = 0;
            for (int i = 0; i < nparam; i++) {
                switch (params[i]) {
                    case 0: t->current_attr = 0; break;
                    case 1: t->current_attr |= ATTR_BOLD; break;
                    case 2: t->current_attr |= ATTR_DIM; break;
                    case 7: t->current_attr |= ATTR_INVERSE; break;
                    case 21:
                    case 22: t->current_attr &= (uint8_t)~(ATTR_BOLD | ATTR_DIM); break;
                    case 27: t->current_attr &= (uint8_t)~ATTR_INVERSE; break;
                    case 38:
                    case 48:
                        if (i + 1 < nparam && params[i + 1] == 2) i += 4;
                        else if (i + 1 < nparam && params[i + 1] == 5) i += 2;
                        break;
                    default:
                        break;
                }
            }
            break;
        case 'n':
            if (n == 6 && t->master_fd >= 0) {
                char reply[32];
                int len = snprintf(reply, sizeof(reply), "\x1b[%d;%dR", t->cursor_row + 1, t->cursor_col + 1);
                term_reply(t, reply, (size_t)len);
            }
            break;
        case 'r':
            t->scroll_top = (nparam > 0 && params[0] > 0) ? params[0] - 1 : 0;
            t->scroll_bottom = (nparam > 1 && params[1] > 0) ? params[1] - 1 : t->rows - 1;
            t->scroll_top = term_clamp_int(t->scroll_top, 0, t->rows - 1);
            t->scroll_bottom = term_clamp_int(t->scroll_bottom, 0, t->rows - 1);
            if (t->scroll_top > t->scroll_bottom) {
                t->scroll_top = 0;
                t->scroll_bottom = t->rows - 1;
            }
            t->cursor_row = t->origin_mode ? t->scroll_top : 0;
            t->cursor_col = 0;
            t->wrap_pending = 0;
            break;
        case 'h':
            for (int i = 0; i < nparam; i++) if (params[i] == 4) t->insert_mode = 1;
            break;
        case 'l':
            for (int i = 0; i < nparam; i++) if (params[i] == 4) t->insert_mode = 0;
            break;
        case 's':
            t->csi_saved_row = t->cursor_row;
            t->csi_saved_col = t->cursor_col;
            t->csi_saved_wrap_pending = t->wrap_pending;
            break;
        case 'u':
            t->cursor_row = term_clamp_int(t->csi_saved_row, 0, t->rows - 1);
            t->cursor_col = term_clamp_int(t->csi_saved_col, 0, t->cols - 1);
            t->wrap_pending = t->csi_saved_wrap_pending;
            break;
        case 'c':
            if (t->master_fd >= 0) {
                const char *reply = "\x1b[?1;2c";
                term_reply(t, reply, strlen(reply));
            }
            break;
        default:
            break;
    }
}

static void term_handle_osc(KindleTerminal *t) {
    if (!t) return;
    t->osc_buf[t->osc_len] = '\0';
    const char *prefix = "9;9;open-url=";
    size_t prefix_len = strlen(prefix);
    if (strncmp(t->osc_buf, prefix, prefix_len) == 0) {
        snprintf(t->pending_open_url, sizeof(t->pending_open_url), "%s", t->osc_buf + prefix_len);
    }
}

static void term_reset_escape_buffer(KindleTerminal *t) {
    if (!t) return;
    t->parse_state = TERM_PS_NORMAL;
    t->csi_len = 0;
    t->osc_len = 0;
}

static void term_feed_utf8_or_control(KindleTerminal *t, unsigned char ch) {
    if (t->utf8_remain > 0) {
        if (ch >= 0x80 && ch <= 0xbf) {
            t->utf8_codepoint = (t->utf8_codepoint << 6) | (uint32_t)(ch & 0x3f);
            t->utf8_remain--;
            if (t->utf8_remain == 0) term_put_codepoint(t, t->utf8_codepoint);
            return;
        }
        t->utf8_remain = 0;
        t->utf8_codepoint = 0;
    }

    if (ch == 0x1b) {
        t->parse_state = TERM_PS_ESC;
    } else if (ch == '\r') {
        t->cursor_col = 0;
        t->wrap_pending = 0;
    } else if (ch == '\n' || ch == '\v' || ch == '\f') {
        t->row_wrapped[t->cursor_row] = 0;
        term_newline(t);
    } else if (ch == '\b' || ch == 0x7f) {
        if (t->cursor_col > 0) t->cursor_col--;
        t->wrap_pending = 0;
    } else if (ch == '\t') {
        int next = ((t->cursor_col / 8) + 1) * 8;
        t->cursor_col = term_clamp_int(next, 0, t->cols - 1);
        t->wrap_pending = 0;
    } else if (ch == '\a') {
        t->bell_pending = 1;
    } else if (ch >= 32 && ch < 127) {
        term_put_codepoint(t, ch);
    } else if (ch >= 0xc2 && ch < 0xe0) {
        t->utf8_remain = 1;
        t->utf8_codepoint = (uint32_t)(ch & 0x1f);
    } else if (ch >= 0xe0 && ch < 0xf0) {
        t->utf8_remain = 2;
        t->utf8_codepoint = (uint32_t)(ch & 0x0f);
    } else if (ch >= 0xf0 && ch < 0xf5) {
        t->utf8_remain = 3;
        t->utf8_codepoint = (uint32_t)(ch & 0x07);
    } else {
        t->utf8_remain = 0;
        t->utf8_codepoint = 0;
    }
}

static void term_feed_byte(KindleTerminal *t, unsigned char ch) {
    if (!t) return;
    // CAN/SUB abort CSI, OSC and other incomplete sequences without printing.
    if (ch == 0x18 || ch == 0x1a) {
        term_reset_escape_buffer(t);
        t->utf8_remain = 0; t->utf8_codepoint = 0;
        return;
    }
    switch (t->parse_state) {
        case TERM_PS_NORMAL:
            term_feed_utf8_or_control(t, ch);
            break;
        case TERM_PS_ESC:
            if (ch == '[') {
                t->parse_state = TERM_PS_CSI;
                t->csi_len = 0;
                t->csi_buf[0] = '\0';
            } else if (ch == ']') {
                t->parse_state = TERM_PS_OSC;
                t->osc_len = 0;
                t->osc_buf[0] = '\0';
            } else if (ch == 'P' || ch == '^' || ch == '_') {
                t->parse_state = TERM_PS_DCS;
            } else if (ch == '7') {
                t->dec_saved_row = t->cursor_row;
                t->dec_saved_col = t->cursor_col;
                t->dec_saved_wrap_pending = t->wrap_pending;
                term_reset_escape_buffer(t);
            } else if (ch == '8') {
                t->cursor_row = term_clamp_int(t->dec_saved_row, 0, t->rows - 1);
                t->cursor_col = term_clamp_int(t->dec_saved_col, 0, t->cols - 1);
                t->wrap_pending = t->dec_saved_wrap_pending;
                term_reset_escape_buffer(t);
            } else if (ch == 'M') {
                if (t->cursor_row <= t->scroll_top) term_scroll_region_down(t, t->scroll_top, t->scroll_bottom, 1);
                else t->cursor_row--;
                term_reset_escape_buffer(t);
            } else if (ch == 'D') {
                t->row_wrapped[t->cursor_row] = 0;
                term_newline(t);
                term_reset_escape_buffer(t);
            } else if (ch == 'E') {
                t->row_wrapped[t->cursor_row] = 0;
                t->cursor_col = 0;
                term_newline(t);
                term_reset_escape_buffer(t);
            } else if (ch == 'c') {
                int cols = t->cols;
                int rows = t->rows;
                term_init_grid(t, cols, rows);
                term_reset_parser(t);
            } else if (ch == '(' || ch == ')' || ch == '*' || ch == '+') {
                t->parse_state = TERM_PS_CHARSET;
            } else {
                term_reset_escape_buffer(t);
            }
            break;
        case TERM_PS_CSI:
            if (ch >= 0x40 && ch <= 0x7e) {
                t->csi_buf[t->csi_len] = '\0';
                term_apply_csi(t, (char)ch);
                term_reset_escape_buffer(t);
            } else if (t->csi_len < (int)sizeof(t->csi_buf) - 1) {
                t->csi_buf[t->csi_len++] = (char)ch;
                t->csi_buf[t->csi_len] = '\0';
            }
            break;
        case TERM_PS_OSC:
            if (ch == '\a') {
                term_handle_osc(t);
                term_reset_escape_buffer(t);
            } else if (ch == 0x1b) {
                t->parse_state = TERM_PS_OSC_ESC;
            } else if (t->osc_len < (int)sizeof(t->osc_buf) - 1) {
                t->osc_buf[t->osc_len++] = (char)ch;
            }
            break;
        case TERM_PS_OSC_ESC:
            if (ch == '\\') term_handle_osc(t);
            term_reset_escape_buffer(t);
            break;
        case TERM_PS_DCS:
            if (ch == 0x1b) t->parse_state = TERM_PS_DCS_ESC;
            else if (ch == 0x9c) term_reset_escape_buffer(t);
            break;
        case TERM_PS_DCS_ESC:
            term_reset_escape_buffer(t);
            break;
        case TERM_PS_CHARSET:
            term_reset_escape_buffer(t);
            break;
        default:
            term_reset_escape_buffer(t);
            break;
    }
}

static int term_alive(KindleTerminal *t) {
#ifdef BERRRY_IOS
    extern int berrry_ios_term_alive(int fd);
    return t && t->alive && t->master_fd >= 0 && berrry_ios_term_alive(t->master_fd);
#else
    if (!t || !t->alive || t->child_pid <= 0) return 0;
    int status = 0;
    pid_t got = waitpid(t->child_pid, &status, WNOHANG);
    if (got == 0) return 1;
    if (got == t->child_pid || (got < 0 && errno == ECHILD)) {
        t->alive = 0;
        if (t->master_fd >= 0) {
            close(t->master_fd);
            t->master_fd = -1;
        }
        return 0;
    }
    return t->alive;
#endif
}

static void term_destroy(KindleTerminal *t) {
    if (!t) return;
#ifdef BERRRY_IOS
    extern void berrry_ios_term_stop(int fd);
    if (t->master_fd >= 0) berrry_ios_term_stop(t->master_fd);
#endif
    if (t->child_pid > 0 && t->alive) {
        pid_t pid = t->child_pid;
        kill(-pid, SIGHUP);
        kill(pid, SIGHUP);
        for (int i = 0; i < 20; i++) {
            int status = 0;
            pid_t got = waitpid(pid, &status, WNOHANG);
            if (got == t->child_pid || (got < 0 && errno == ECHILD)) break;
            usleep(10000);
        }
        if (term_alive(t)) {
            kill(-pid, SIGKILL);
            kill(pid, SIGKILL);
            for (int i = 0; i < 50; i++) {
                int status = 0;
                pid_t got = waitpid(pid, &status, WNOHANG);
                if (got == pid || (got < 0 && errno == ECHILD)) break;
                usleep(10000);
            }
        }
    }
    if (t->master_fd >= 0) {
        close(t->master_fd);
    }
    term_init(t);
}

static int term_shell_needs_sh_handoff(const char *shell) {
    const char *prefix = "/mnt/us/extensions/berrry-os/bin/";
    return shell && strncmp(shell, prefix, strlen(prefix)) == 0;
}

static const char *term_select_shell(const char *requested) {
    static const char *fallbacks[] = {
        "/mnt/us/extensions/berrry-os/bin/berrry-alpine-shell",
        "/bin/sh",
        "/usr/bin/sh",
        "/usr/bin/env",
        NULL
    };
    if (requested && *requested) {
        if (access(requested, X_OK) == 0 ||
            (term_shell_needs_sh_handoff(requested) && access(requested, R_OK) == 0)) {
            return requested;
        }
    }
    for (int i = 0; fallbacks[i]; i++) {
        if (access(fallbacks[i], X_OK) == 0 ||
            (term_shell_needs_sh_handoff(fallbacks[i]) && access(fallbacks[i], R_OK) == 0)) {
            return fallbacks[i];
        }
    }
    return requested && *requested ? requested : "/bin/sh";
}

static int term_start(KindleTerminal *t, const char *requested_shell) {
    if (!t) return -1;
    term_destroy(t);
#ifdef BERRRY_IOS
    extern int berrry_ios_term_start(void);
    t->master_fd = berrry_ios_term_start();
    t->alive = t->master_fd >= 0;
    extern void berrry_ios_term_resize(int fd, int columns, int rows);
    if (t->alive) berrry_ios_term_resize(t->master_fd, t->cols, t->rows);
    return t->alive ? 0 : -1;
#endif
    const char *shell = term_select_shell(requested_shell);
    int shell_on_noexec_mntus = term_shell_needs_sh_handoff(shell);

#if BERRRY_HAVE_PTY
    struct winsize ws;
    memset(&ws, 0, sizeof(ws));
    ws.ws_col = (unsigned short)t->cols;
    ws.ws_row = (unsigned short)t->rows;

    pid_t pid = forkpty(&t->master_fd, NULL, NULL, &ws);
    if (pid < 0) {
        t->master_fd = -1;
        return -1;
    }
    if (pid == 0) {
        setenv("TERM", "xterm-256color", 1);
        setenv("COLORTERM", "0", 1);
        setenv("HOME", "/mnt/us", 1);
        setenv("BERRRY_OS", "kindle", 1);
        setenv("PATH", "/mnt/us/extensions/berrry-os/bin:/bin:/usr/bin:/usr/sbin:/sbin", 1);
        if (shell_on_noexec_mntus) {
            execl("/bin/sh", "sh", shell, (char *)NULL);
        } else if (strcmp(shell, "/usr/bin/env") == 0) {
            execl(shell, "env", "sh", (char *)NULL);
        } else {
            execl(shell, shell, (char *)NULL);
        }
        _exit(127);
    }

    t->child_pid = pid;
    t->alive = 1;
    int flags = fcntl(t->master_fd, F_GETFL, 0);
    if (flags >= 0) {
        (void)fcntl(t->master_fd, F_SETFL, flags | O_NONBLOCK);
    }
    return 0;
#else
    errno = ENOSYS;
    (void)shell;
    (void)shell_on_noexec_mntus;
    return -1;
#endif
}

static int term_read_pending(KindleTerminal *t) {
    if (!t || t->master_fd < 0) return 0;
    int total = 0;
    unsigned char buf[4096];
    for (;;) {
        ssize_t n = read(t->master_fd, buf, sizeof(buf));
        if (n > 0) {
            total += (int)n;
            for (ssize_t i = 0; i < n; i++) {
                term_feed_byte(t, buf[i]);
            }
            continue;
        }
        if (n == 0) {
            t->alive = 0;
            break;
        }
        if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) {
            break;
        }
        if (errno == EIO) {
            t->alive = 0;
            break;
        }
        break;
    }
    (void)term_alive(t);
    return total;
}

static int drain_terminal_output(Runner *r) {
    if (!r || !r->terminals) return 0;
    int total = 0;
    for (int i = 0; i < MAX_TERMINALS; i++) {
        KindleTerminal *term = &r->terminals[i];
        if (!term || !term->alive || term->master_fd < 0) {
            continue;
        }
        int got = term_read_pending(term);
        if (got <= 0) {
            continue;
        }
        total += got;
        if (r->key_trace_write_id > 0) {
            printf("key_trace id=%d phase=pty_read tab=%d bytes=%d hit=%s dt=%lld\n",
                   r->key_trace_write_id, i, got,
                   r->key_trace_write_hit[0] ? r->key_trace_write_hit : "(none)",
                   monotonic_ms() - r->key_trace_write_start_ms);
        } else {
            printf("pty_read tab=%d bytes=%d\n", i, got);
        }
        fflush(stdout);
    }
    return total;
}

static int term_write_bytes(KindleTerminal *t, const char *data, size_t len) {
    if (!t || t->master_fd < 0 || !data) return 0;
#ifdef BERRRY_IOS
    extern int berrry_ios_term_write(int fd, const char *bytes, size_t length);
    return berrry_ios_term_write(t->master_fd, data, len);
#else
    size_t off = 0;
    while (off < len) {
        ssize_t n = write(t->master_fd, data + off, len - off);
        if (n > 0) {
            off += (size_t)n;
            continue;
        }
        if (n < 0 && errno == EINTR) continue;
        break;
    }
    return off == len;
#endif
}

static void term_send_key(KindleTerminal *t, const char *name) {
    if (!name) return;
    const char *seq = NULL;
    if (strcmp(name, "up") == 0) seq = "\x1b[A";
    else if (strcmp(name, "down") == 0) seq = "\x1b[B";
    else if (strcmp(name, "right") == 0) seq = "\x1b[C";
    else if (strcmp(name, "left") == 0) seq = "\x1b[D";
    else if (strcmp(name, "home") == 0) seq = "\x1b[H";
    else if (strcmp(name, "end") == 0) seq = "\x1b[F";
    else if (strcmp(name, "pgup") == 0 || strcmp(name, "pageup") == 0) seq = "\x1b[5~";
    else if (strcmp(name, "pgdown") == 0 || strcmp(name, "pagedown") == 0) seq = "\x1b[6~";
    else if (strcmp(name, "delete") == 0 || strcmp(name, "del") == 0) seq = "\x1b[3~";
    else if (strcmp(name, "tab") == 0) seq = "\t";
    if (seq) term_write_bytes(t, seq, strlen(seq));
}

static void term_send_ctrl(KindleTerminal *t, char ch) {
    if (!t || !ch) return;
    unsigned char lower = (unsigned char)tolower((unsigned char)ch);
    if (lower >= 'a' && lower <= 'z') {
        char out = (char)(lower - 'a' + 1);
#ifdef BERRRY_IOS
        extern void berrry_ios_term_control(int fd, unsigned char byte);
        berrry_ios_term_control(t->master_fd, (unsigned char)out);
#else
        term_write_bytes(t, &out, 1);
#endif
    }
}

static void term_resize(KindleTerminal *t, int cols, int rows) {
    if (!t) return;
    cols = term_clamp_int(cols, 1, TERM_MAX_COLS);
    rows = term_clamp_int(rows, 1, TERM_MAX_ROWS);
    if (cols == t->cols && rows == t->rows) return;
    t->cols = cols;
    t->rows = rows;
    t->cursor_row = term_clamp_int(t->cursor_row, 0, t->rows - 1);
    t->cursor_col = term_clamp_int(t->cursor_col, 0, t->cols - 1);
    t->scroll_top = term_clamp_int(t->scroll_top, 0, t->rows - 1);
    t->scroll_bottom = term_clamp_int(t->scroll_bottom, 0, t->rows - 1);
    if (t->scroll_top > t->scroll_bottom) {
        t->scroll_top = 0;
        t->scroll_bottom = t->rows - 1;
    }
#ifdef BERRRY_IOS
    extern void berrry_ios_term_resize(int fd, int columns, int rows);
    if (t->master_fd >= 0) berrry_ios_term_resize(t->master_fd, cols, rows);
#endif
#if BERRRY_HAVE_PTY
    if (t->master_fd >= 0) {
        struct winsize ws;
        memset(&ws, 0, sizeof(ws));
        ws.ws_col = (unsigned short)t->cols;
        ws.ws_row = (unsigned short)t->rows;
        (void)ioctl(t->master_fd, TIOCSWINSZ, &ws);
    }
#endif
}

static void term_scroll_up(KindleTerminal *t, int lines) {
    if (!t || lines <= 0) return;
    int max = t->history_count < TERM_HISTORY_ROWS ? t->history_count : TERM_HISTORY_ROWS;
    t->scroll_offset += lines;
    if (t->scroll_offset > max) t->scroll_offset = max;
}

static void term_scroll_down(KindleTerminal *t, int lines) {
    if (!t || lines <= 0) return;
    t->scroll_offset -= lines;
    if (t->scroll_offset < 0) t->scroll_offset = 0;
}

static int infer_screen_dpi(Runner *r, const Options *opts, char *source, size_t source_len) {
    if (opts->dpi_override > 0) {
        snprintf(source, source_len, "cli");
        return opts->dpi_override;
    }

    int env_dpi = parse_positive_int(getenv("BERRRY_KINDLE_DPI"));
    if (env_dpi > 0) {
        snprintf(source, source_len, "env");
        return env_dpi;
    }

    int min_px = r->width < r->height ? r->width : r->height;
    int max_px = r->width > r->height ? r->width : r->height;
    if ((min_px == 1236 && max_px == 1648) ||
        (min_px == 1072 && max_px == 1448) ||
        (min_px >= 1000 && max_px >= 1400)) {
        snprintf(source, source_len, "kindle-300");
        return 300;
    }
    if (min_px == 600 && max_px == 800) {
        snprintf(source, source_len, "kindle-167");
        return 167;
    }

    snprintf(source, source_len, "fallback");
    return 160;
}

static void init_screen_metrics(Runner *r, const Options *opts) {
    int dpi = infer_screen_dpi(r, opts, r->dpi_source, sizeof(r->dpi_source));
    double scale = (double)dpi / 160.0;

    if (opts->scale_override > 0.0) {
        scale = opts->scale_override;
        snprintf(r->dpi_source, sizeof(r->dpi_source), "scale");
    }

    r->ui_scale = clamp_double(scale, 0.5, 4.0);
    if (opts->scale_override > 0.0) {
        dpi = (int)(r->ui_scale * 160.0 + 0.5);
    }
    r->screen_dpi = dpi > 0 ? dpi : 160;
    r->screen_w_mm = r->screen_dpi > 0 ? round_double((double)r->width * 25.4 / (double)r->screen_dpi) : 0;
    r->screen_h_mm = r->screen_dpi > 0 ? round_double((double)r->height * 25.4 / (double)r->screen_dpi) : 0;
    r->screen_corner_radius = parse_positive_int(getenv("BERRRY_SCREEN_CORNER_RADIUS"));
    const char *safe = getenv("BERRRY_SCREEN_SAFE_INSETS");
    if (safe) {
        int left = 0, top = 0, right = 0, bottom = 0;
        if (sscanf(safe, "%d,%d,%d,%d", &left, &top, &right, &bottom) == 4) {
            r->screen_safe_left = left > 0 ? left : 0;
            r->screen_safe_top = top > 0 ? top : 0;
            r->screen_safe_right = right > 0 ? right : 0;
            r->screen_safe_bottom = bottom > 0 ? bottom : 0;
        }
    }
    const char *cutout = getenv("BERRRY_SCREEN_CUTOUT");
    if (cutout) {
        int left = 0, top = 0, right = 0, bottom = 0;
        if (sscanf(cutout, "%d,%d,%d,%d", &left, &top, &right, &bottom) == 4 &&
                left >= 0 && top >= 0 && right > left && bottom > top) {
            r->screen_cutout_left = left;
            r->screen_cutout_top = top;
            r->screen_cutout_right = right;
            r->screen_cutout_bottom = bottom;
        }
    }
}

static int write_pgm(Runner *r, const char *path) {
    if (!path || !*path) {
        return 0;
    }
    FILE *f = fopen(path, "wb");
    if (!f) {
        fprintf(stderr, "write %s failed: %s\n", path, strerror(errno));
        return -1;
    }
    fprintf(f, "P5\n%d %d\n255\n", r->width, r->height);
    for (int y = 0; y < r->height; y++) {
        const unsigned char *row = r->base + (size_t)(y + r->yoffset) * (size_t)r->stride + r->xoffset;
        fwrite(row, 1, (size_t)r->width, f);
    }
    fclose(f);
    return 0;
}

static int open_framebuffer(Runner *r, int fallback_w, int fallback_h) {
    memset(r, 0, sizeof(*r));
    r->fd = -1;
    r->gray = 0x00;
    r->line_width = 1;
    r->font_size = 18;
    r->alpha = 1.0;
    r->timer_ms = 0;
    r->terminals = (KindleTerminal *)calloc(MAX_TERMINALS, sizeof(*r->terminals));
    if (!r->terminals) {
        return -1;
    }
    for (int i = 0; i < MAX_TERMINALS; i++) {
        term_init(&r->terminals[i]);
    }

#ifdef __linux__
    int fd = open("/dev/fb0", O_RDWR);
    if (fd < 0) {
#endif
        r->width = fallback_w;
        r->height = fallback_h;
        r->stride = fallback_w;
        r->bpp = 8;
        r->map_len = (size_t)fallback_w * (size_t)fallback_h;
        r->owned = (unsigned char *)malloc(r->map_len);
        if (!r->owned) {
            free(r->terminals);
            r->terminals = NULL;
            return -1;
        }
        r->base = r->owned;
        memset(r->base, 0xff, r->map_len);
        return 0;
#ifdef __linux__
    }

    struct fb_fix_screeninfo fix;
    struct fb_var_screeninfo var;
    memset(&fix, 0, sizeof(fix));
    memset(&var, 0, sizeof(var));
    if (ioctl(fd, FBIOGET_FSCREENINFO, &fix) != 0 ||
        ioctl(fd, FBIOGET_VSCREENINFO, &var) != 0 ||
        var.bits_per_pixel != 8) {
        close(fd);
        free(r->terminals);
        r->terminals = NULL;
        return -1;
    }

    size_t map_len = fix.smem_len;
    if (map_len == 0) {
        map_len = (size_t)fix.line_length * (size_t)var.yres_virtual;
    }
    unsigned char *base = mmap(NULL, map_len, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (base == MAP_FAILED) {
        close(fd);
        free(r->terminals);
        r->terminals = NULL;
        return -1;
    }

    /* Draw into ordinary RAM, not straight into the mapped framebuffer. The
     * mapping is uncached device memory: reading it back for the dirty diff
     * measured ~8MB/s on device (519ms for one 2MB frame), and every pixel
     * write was paying the same penalty. We render to a backbuffer and copy
     * only the changed regions across at refresh time. */
    unsigned char *back = (unsigned char *)malloc(map_len);
    if (!back) {
        munmap(base, map_len);
        close(fd);
        free(r->terminals);
        r->terminals = NULL;
        return -1;
    }
    memset(back, 0xff, map_len);

    r->base = back;
    r->fb_map = base;
    r->map_len = map_len;
    r->width = (int)var.xres;
    r->height = (int)var.yres;
    r->stride = (int)fix.line_length;
    r->bpp = (int)var.bits_per_pixel;
    r->xoffset = (int)var.xoffset;
    r->yoffset = (int)var.yoffset;
    r->fd = fd;
    r->has_fb = 1;
    return 0;
#endif
}

static void close_framebuffer(Runner *r) {
    if (r->has_fb && r->fb_map) {
        msync(r->fb_map, r->map_len, MS_ASYNC);
        fsync(r->fd);
        munmap(r->fb_map, r->map_len);
        close(r->fd);
        free(r->base);
        r->base = NULL;
    }
    free(r->owned);
    free(r->shadow);
    r->shadow = NULL;
    close_ttf_fonts(r);
}

static int color_to_gray(const char *s) {
    if (!s) {
        return 0x00;
    }
    while (*s == ' ' || *s == '\t') {
        s++;
    }
    if (s[0] == '#') {
        unsigned int r = 0, g = 0, b = 0;
        if (strlen(s) >= 7 && sscanf(s + 1, "%02x%02x%02x", &r, &g, &b) == 3) {
            return (int)((r * 299 + g * 587 + b * 114) / 1000);
        }
        if (strlen(s) >= 4) {
            int rr = s[1], gg = s[2], bb = s[3];
            r = (unsigned int)((rr >= '0' && rr <= '9') ? rr - '0' : 10 + (rr | 32) - 'a');
            g = (unsigned int)((gg >= '0' && gg <= '9') ? gg - '0' : 10 + (gg | 32) - 'a');
            b = (unsigned int)((bb >= '0' && bb <= '9') ? bb - '0' : 10 + (bb | 32) - 'a');
            r = r * 17;
            g = g * 17;
            b = b * 17;
            return (int)((r * 299 + g * 587 + b * 114) / 1000);
        }
    }
    if (strcasecmp(s, "white") == 0) {
        return 0xff;
    }
    if (strcasecmp(s, "black") == 0) {
        return 0x00;
    }
    return 0x00;
}

static int in_clip(Runner *r, int x, int y) {
    if (!r->clip_enabled) {
        return 1;
    }
    return x >= r->clip_x && y >= r->clip_y &&
           x < r->clip_x + r->clip_w && y < r->clip_y + r->clip_h;
}

static int current_alpha_byte(Runner *r, int alpha) {
    if (alpha <= 0 || r->alpha <= 0.0) {
        return 0;
    }
    if (alpha > 255) {
        alpha = 255;
    }
    if (r->alpha >= 1.0) {
        return alpha;
    }
    int out = (int)((double)alpha * r->alpha + 0.5);
    if (out < 0) {
        return 0;
    }
    return out > 255 ? 255 : out;
}

static unsigned char alpha_blend_gray(int dst, int gray, int alpha) {
    return (unsigned char)((gray * alpha + dst * (255 - alpha) + 127) / 255);
}

static long dirty_area(const DirtyRect *d) {
    return (long)(d->x1 - d->x0) * (long)(d->y1 - d->y0);
}

static void dirty_init(Runner *r) {
    r->dirty_tiles_x = (r->width + DIRTY_TILE - 1) / DIRTY_TILE;
    r->dirty_tiles_y = (r->height + DIRTY_TILE - 1) / DIRTY_TILE;
    if (r->dirty_tiles_x > MAX_DIRTY_TILES_X) r->dirty_tiles_x = MAX_DIRTY_TILES_X;
    if (r->dirty_tiles_y > MAX_DIRTY_TILES_Y) r->dirty_tiles_y = MAX_DIRTY_TILES_Y;
}

static void clear_dirty(Runner *r) {
    if (r->dirty_any) {
        memset(r->dirty_tiles, 0, sizeof(r->dirty_tiles));
        r->dirty_any = 0;
    }
}

static void mark_dirty_all(Runner *r) {
    memset(r->dirty_tiles, 1, sizeof(r->dirty_tiles));
    r->dirty_any = 1;
}

/* Compare the framebuffer against the last-pushed copy, one tile at a time,
 * and record which tiles differ. memcmp per tile row bails on the first
 * mismatch, so a clean tile costs a scan and a dirty one stops early. */
static void diff_shadow(Runner *r) {
    if (!r->shadow) {
        mark_dirty_all(r);
        return;
    }
    /* One memcmp per row over the full width first. Comparing 32-byte tile
     * spans instead meant ~64k tiny memcmp calls per frame, which measured at
     * 675ms on the device -- an order of magnitude worse than the whole-panel
     * refresh it was supposed to avoid. Unchanged rows are the common case and
     * now cost a single wide compare that the libc routine vectorises. */
    size_t width = (size_t)r->width;
    for (int yy = 0; yy < r->height; yy++) {
        size_t off = (size_t)(yy + r->yoffset) * (size_t)r->stride + (size_t)r->xoffset;
        if (off + width > r->map_len) break;
        const unsigned char *b = r->base + off;
        const unsigned char *s = r->shadow + off;
        if (memcmp(b, s, width) == 0) {
            continue;
        }
        /* Only rows that actually differ pay for column granularity. */
        int ty = yy / DIRTY_TILE;
        if (ty >= r->dirty_tiles_y) break;
        for (int tx = 0; tx < r->dirty_tiles_x; tx++) {
            if (r->dirty_tiles[ty][tx]) {
                continue;
            }
            size_t x0 = (size_t)tx * DIRTY_TILE;
            size_t span = width - x0 < DIRTY_TILE ? width - x0 : DIRTY_TILE;
            if (memcmp(b + x0, s + x0, span) != 0) {
                r->dirty_tiles[ty][tx] = 1;
                r->dirty_any = 1;
            }
        }
    }
}

/* Copy the changed regions from the backbuffer into the mapped framebuffer and
 * into the shadow, so the next diff compares against what the panel shows. */
static void sync_shadow(Runner *r, const DirtyRect *regions, int count) {
    for (int i = 0; i < count; i++) {
        size_t span = (size_t)(regions[i].x1 - regions[i].x0);
        for (int yy = regions[i].y0; yy < regions[i].y1; yy++) {
            size_t off = (size_t)(yy + r->yoffset) * (size_t)r->stride + (size_t)(regions[i].x0 + r->xoffset);
            if (off + span > r->map_len) break;
            if (r->fb_map) {
                memcpy(r->fb_map + off, r->base + off, span);
            }
            if (r->shadow) {
                memcpy(r->shadow + off, r->base + off, span);
            }
        }
    }
}

/* Coalesce dirty tiles into at most MAX_DIRTY_RECTS rects: take each band of
 * tile rows, span it left to right, then merge bands whose spans overlap. When
 * that still overflows, fold the closest pair until it fits. */
static int dirty_regions(Runner *r, DirtyRect *out, int max) {
    int count = 0;
    for (int ty = 0; ty < r->dirty_tiles_y; ty++) {
        int lo = -1, hi = -1;
        for (int tx = 0; tx < r->dirty_tiles_x; tx++) {
            if (!r->dirty_tiles[ty][tx]) continue;
            if (lo < 0) lo = tx;
            hi = tx;
        }
        if (lo < 0) continue;

        int y0 = ty * DIRTY_TILE;
        int y1 = y0 + DIRTY_TILE;
        int x0 = lo * DIRTY_TILE;
        int x1 = (hi + 1) * DIRTY_TILE;
        if (x1 > r->width) x1 = r->width;
        if (y1 > r->height) y1 = r->height;

        /* Extend the previous rect when this row continues it vertically and
         * their horizontal spans overlap -- a paragraph of text stays one rect
         * instead of one rect per line. */
        if (count > 0) {
            DirtyRect *prev = &out[count - 1];
            if (prev->y1 == y0 && x0 < prev->x1 && x1 > prev->x0) {
                if (x0 < prev->x0) prev->x0 = x0;
                if (x1 > prev->x1) prev->x1 = x1;
                prev->y1 = y1;
                continue;
            }
        }
        if (count < max) {
            out[count].x0 = x0;
            out[count].y0 = y0;
            out[count].x1 = x1;
            out[count].y1 = y1;
            count++;
        } else {
            DirtyRect *prev = &out[count - 1];
            if (x0 < prev->x0) prev->x0 = x0;
            if (x1 > prev->x1) prev->x1 = x1;
            prev->y1 = y1;
        }
    }
    return count;
}

static void put_pixel(Runner *r, int x, int y, int gray) {
    if (x < 0 || y < 0 || x >= r->width || y >= r->height || !in_clip(r, x, y)) {
        return;
    }
    int alpha = current_alpha_byte(r, 255);
    if (alpha <= 0) {
        return;
    }
    size_t off = (size_t)(y + r->yoffset) * (size_t)r->stride + (size_t)(x + r->xoffset);
    if (off < r->map_len) {
        /* Compare, don't just write: nearly every widget opens with a
         * full-screen ctx.clear(), so tracking writes would mark the whole
         * panel dirty every frame and the region update would buy nothing. */
        r->base[off] = alpha >= 255 ? (unsigned char)gray
                                    : alpha_blend_gray(r->base[off], gray, alpha);
        r->drew_anything = 1;
    }
}

static void fill_rect(Runner *r, int x, int y, int w, int h, int gray) {
    if (w <= 0 || h <= 0) {
        return;
    }
    int x0 = x < 0 ? 0 : x;
    int y0 = y < 0 ? 0 : y;
    int x1 = x + w > r->width ? r->width : x + w;
    int y1 = y + h > r->height ? r->height : y + h;
    if (r->clip_enabled) {
        if (x0 < r->clip_x) x0 = r->clip_x;
        if (y0 < r->clip_y) y0 = r->clip_y;
        if (x1 > r->clip_x + r->clip_w) x1 = r->clip_x + r->clip_w;
        if (y1 > r->clip_y + r->clip_h) y1 = r->clip_y + r->clip_h;
    }
    int alpha = current_alpha_byte(r, 255);
    if (alpha <= 0) {
        return;
    }
    for (int yy = y0; yy < y1; yy++) {
        unsigned char *row = r->base + (size_t)(yy + r->yoffset) * (size_t)r->stride;
        for (int xx = x0; xx < x1; xx++) {
            size_t off = (size_t)(xx + r->xoffset);
            if (off < (size_t)r->stride) {
                row[off] = alpha >= 255 ? (unsigned char)gray : alpha_blend_gray(row[off], gray, alpha);
            }
        }
    }
    r->drew_anything = 1;
}

static void fill_round_rect(Runner *r, int x, int y, int w, int h, int radius, int gray) {
    if (w <= 0 || h <= 0) {
        return;
    }
    if (radius <= 0) {
        fill_rect(r, x, y, w, h, gray);
        return;
    }
    int max_radius = w < h ? w / 2 : h / 2;
    if (radius > max_radius) {
        radius = max_radius;
    }
    if (radius <= 0) {
        fill_rect(r, x, y, w, h, gray);
        return;
    }

    int rr = radius * radius;
    for (int yy = 0; yy < h; yy++) {
        int inset = 0;
        if (yy < radius) {
            int dy = radius - yy - 1;
            inset = radius - (int)(sqrt((double)(rr - dy * dy)) + 0.5);
        } else if (yy >= h - radius) {
            int dy = yy - (h - radius);
            inset = radius - (int)(sqrt((double)(rr - dy * dy)) + 0.5);
        }
        if (inset < 0) {
            inset = 0;
        }
        fill_rect(r, x + inset, y + yy, w - inset * 2, 1, gray);
    }
}

static void stroke_rect(Runner *r, int x, int y, int w, int h, int gray) {
    int t = r->line_width > 0 ? r->line_width : 1;
    fill_rect(r, x, y, w, t, gray);
    fill_rect(r, x, y + h - t, w, t, gray);
    fill_rect(r, x, y, t, h, gray);
    fill_rect(r, x + w - t, y, t, h, gray);
}

static void draw_line(Runner *r, int x0, int y0, int x1, int y1, int gray) {
    int dx = abs(x1 - x0);
    int sx = x0 < x1 ? 1 : -1;
    int dy = -abs(y1 - y0);
    int sy = y0 < y1 ? 1 : -1;
    int err = dx + dy;
    int t = r->line_width > 0 ? r->line_width : 1;
    int half = t / 2;
    for (;;) {
        fill_rect(r, x0 - half, y0 - half, t, t, gray);
        if (x0 == x1 && y0 == y1) {
            break;
        }
        int e2 = 2 * err;
        if (e2 >= dy) {
            err += dy;
            x0 += sx;
        }
        if (e2 <= dx) {
            err += dx;
            y0 += sy;
        }
    }
}

static void fill_circle(Runner *r, int cx, int cy, int radius, int gray) {
    if (radius <= 0) {
        return;
    }
    int rr = radius * radius;
    for (int y = -radius; y <= radius; y++) {
        for (int x = -radius; x <= radius; x++) {
            if (x * x + y * y <= rr) {
                put_pixel(r, cx + x, cy + y, gray);
            }
        }
    }
}

static void draw_circle(Runner *r, int cx, int cy, int radius, int gray) {
    if (radius <= 0) {
        return;
    }
    int t = r->line_width > 0 ? r->line_width : 1;
    int outer = radius * radius;
    int inner_r = radius - t;
    int inner = inner_r > 0 ? inner_r * inner_r : 0;
    for (int y = -radius; y <= radius; y++) {
        for (int x = -radius; x <= radius; x++) {
            int d = x * x + y * y;
            if (d <= outer && d >= inner) {
                put_pixel(r, cx + x, cy + y, gray);
            }
        }
    }
}

static void fill_polygon(Runner *r, int *pts, int n, int gray) {
    if (n < 3) {
        return;
    }
    int min_y = pts[1], max_y = pts[1];
    for (int i = 1; i < n; i++) {
        int y = pts[i * 2 + 1];
        if (y < min_y) min_y = y;
        if (y > max_y) max_y = y;
    }
    if (min_y < 0) min_y = 0;
    if (max_y >= r->height) max_y = r->height - 1;
    int *nodes = (int *)malloc((size_t)n * sizeof(int));
    if (!nodes) {
        return;
    }
    for (int y = min_y; y <= max_y; y++) {
        int count = 0;
        int j = n - 1;
        for (int i = 0; i < n; i++) {
            int yi = pts[i * 2 + 1];
            int yj = pts[j * 2 + 1];
            int xi = pts[i * 2];
            int xj = pts[j * 2];
            if ((yi < y && yj >= y) || (yj < y && yi >= y)) {
                nodes[count++] = xi + (y - yi) * (xj - xi) / ((yj - yi) ? (yj - yi) : 1);
            }
            j = i;
        }
        for (int i = 1; i < count; i++) {
            int v = nodes[i];
            int k = i - 1;
            while (k >= 0 && nodes[k] > v) {
                nodes[k + 1] = nodes[k];
                k--;
            }
            nodes[k + 1] = v;
        }
        for (int i = 0; i + 1 < count; i += 2) {
            fill_rect(r, nodes[i], y, nodes[i + 1] - nodes[i] + 1, 1, gray);
        }
    }
    free(nodes);
}

static int utf8_decode(const char **pp) {
    const unsigned char *p = (const unsigned char *)*pp;
    int cp = 0xfffd;
    int len = 1;
    if (p[0] < 0x80) {
        cp = p[0];
    } else if (p[0] >= 0xc2 && p[0] < 0xe0) {
        cp = p[0] & 0x1f;
        len = 2;
    } else if (p[0] >= 0xe0 && p[0] < 0xf0) {
        cp = p[0] & 0x0f;
        len = 3;
    } else if (p[0] >= 0xf0 && p[0] < 0xf5) {
        cp = p[0] & 0x07;
        len = 4;
    }
    for (int i = 1; i < len; i++) {
        if ((p[i] & 0xc0) != 0x80) {
            cp = 0xfffd;
            len = i;
            break;
        }
        cp = (cp << 6) | (p[i] & 0x3f);
    }
    *pp += len;
    return cp;
}

static void blend_pixel(Runner *r, int x, int y, int gray, int alpha) {
    alpha = current_alpha_byte(r, alpha);
    if (alpha <= 0 || x < 0 || y < 0 || x >= r->width || y >= r->height || !in_clip(r, x, y)) {
        return;
    }
    size_t off = (size_t)(y + r->yoffset) * (size_t)r->stride + (size_t)(x + r->xoffset);
    if (off < r->map_len) {
        r->base[off] = alpha >= 255 ? (unsigned char)gray
                                    : alpha_blend_gray(r->base[off], gray, alpha);
        r->drew_anything = 1;
    }
}

static TtfFont *current_ttf_font(Runner *r) {
    if (r->active_font && r->active_font->loaded) {
        return r->active_font;
    }
    if (r->font.loaded) {
        return &r->font;
    }
    return NULL;
}

static float ttf_scale(Runner *r, TtfFont *font) {
    if (!font || !font->loaded) {
        return 0.0f;
    }
    return stbtt_ScaleForPixelHeight(&font->info, (float)r->font_size);
}

/* Which face in the chain can draw cp: the primary if it has the glyph, else
 * the first fallback that does. NULL when nothing in the chain covers it. */
static TtfFont *ttf_face_for(TtfFont *font, int cp) {
    for (TtfFont *f = font; f; f = f->fallback) {
        if (f->loaded && stbtt_FindGlyphIndex(&f->info, cp) != 0) {
            return f;
        }
    }
    return NULL;
}

/* Resolve a codepoint to (face, codepoint). Falls back to '?' in the primary
 * face only when no face in the chain has the glyph. */
static TtfFont *ttf_resolve(TtfFont *font, int cp, int *out_cp) {
    *out_cp = 0;
    if (cp < 32) {
        return NULL;
    }
    TtfFont *face = ttf_face_for(font, cp);
    if (face) {
        *out_cp = cp;
        return face;
    }
    if (stbtt_FindGlyphIndex(&font->info, '?') != 0) {
        *out_cp = '?';
        return font;
    }
    *out_cp = cp;
    return font;
}

static int ttf_text_width(Runner *r, const char *s) {
    TtfFont *font = current_ttf_font(r);
    float scale = ttf_scale(r, font);
    if (!scale || !s) {
        return 0;
    }
    float cx = 0.0f;
    const char *p = s;
    int prev_cp = 0;
    while (*p) {
        int cp = 0;
        TtfFont *face = ttf_resolve(font, utf8_decode(&p), &cp);
        if (!cp || !face) {
            continue;
        }
        /* Each face has its own unitsPerEm, so the scale is per-face. */
        float fscale = stbtt_ScaleForPixelHeight(&face->info, (float)r->font_size);
        if (prev_cp && face == font) {
            cx += (float)stbtt_GetCodepointKernAdvance(&face->info, prev_cp, cp) * fscale;
        }
        int advance = 0, lsb = 0;
        stbtt_GetCodepointHMetrics(&face->info, cp, &advance, &lsb);
        cx += (float)advance * fscale;
        prev_cp = (face == font) ? cp : 0;
    }
    return (int)(cx + 0.5f);
}

static int ttf_text_height(Runner *r) {
    TtfFont *font = current_ttf_font(r);
    float scale = ttf_scale(r, font);
    if (!scale) {
        return 0;
    }
    int ascent = 0, descent = 0, line_gap = 0;
    stbtt_GetFontVMetrics(&font->info, &ascent, &descent, &line_gap);
    int h = (int)(((float)(ascent - descent) * scale) + 0.5f);
    return h > 0 ? h : r->font_size;
}

static void ttf_draw_text(Runner *r, int x, int y, const char *s, int gray) {
    TtfFont *font = current_ttf_font(r);
    float scale = ttf_scale(r, font);
    if (!scale || !s) {
        return;
    }
    int ascent = 0, descent = 0, line_gap = 0;
    stbtt_GetFontVMetrics(&font->info, &ascent, &descent, &line_gap);
    int baseline = y + (int)((float)ascent * scale);

    float cx = (float)x;
    const char *p = s;
    int prev_cp = 0;
    while (*p) {
        int cp = 0;
        TtfFont *face = ttf_resolve(font, utf8_decode(&p), &cp);
        if (!cp || !face) {
            continue;
        }
        float fscale = stbtt_ScaleForPixelHeight(&face->info, (float)r->font_size);
        if (prev_cp && face == font) {
            cx += (float)stbtt_GetCodepointKernAdvance(&face->info, prev_cp, cp) * fscale;
        }

        int w = 0, h = 0, xoff = 0, yoff = 0;
        unsigned char *bitmap = stbtt_GetCodepointBitmap(&face->info, fscale, fscale, cp, &w, &h, &xoff, &yoff);
        if (bitmap) {
            int gx = (int)cx + xoff;
            int gy = baseline + yoff;
            for (int yy = 0; yy < h; yy++) {
                for (int xx = 0; xx < w; xx++) {
                    blend_pixel(r, gx + xx, gy + yy, gray, bitmap[yy * w + xx]);
                }
            }
            stbtt_FreeBitmap(bitmap, NULL);
        }

        int advance = 0, lsb = 0;
        stbtt_GetCodepointHMetrics(&face->info, cp, &advance, &lsb);
        cx += (float)advance * fscale;
        prev_cp = (face == font) ? cp : 0;
    }
}

static const char *glyph_for(char ch) {
    if (ch >= 'a' && ch <= 'z') {
        ch = (char)(ch - 32);
    }
    switch (ch) {
    case '0': return "01110100011001110101110011000101110";
    case '1': return "00100011000010000100001000010001110";
    case '2': return "01110100010000100010001000100011111";
    case '3': return "11110000010000101110000010000111110";
    case '4': return "00010001100101010010111110001000010";
    case '5': return "11111100001111000001000011000101110";
    case '6': return "00110010001000011110100011000101110";
    case '7': return "11111000010001000100010001000010000";
    case '8': return "01110100011000101110100011000101110";
    case '9': return "01110100011000101111000010001001100";
    case 'A': return "01110100011000111111100011000110001";
    case 'B': return "11110100011000111110100011000111110";
    case 'C': return "01110100011000010000100001000101110";
    case 'D': return "11110100011000110001100011000111110";
    case 'E': return "11111100001000011110100001000011111";
    case 'F': return "11111100001000011110100001000010000";
    case 'G': return "01110100011000010111100011000101111";
    case 'H': return "10001100011000111111100011000110001";
    case 'I': return "01110001000010000100001000010001110";
    case 'J': return "00111000010000100001000011000101110";
    case 'K': return "10001100101010011000101001001010001";
    case 'L': return "10000100001000010000100001000011111";
    case 'M': return "10001110111010110101100011000110001";
    case 'N': return "10001110011010110011100011000110001";
    case 'O': return "01110100011000110001100011000101110";
    case 'P': return "11110100011000111110100001000010000";
    case 'Q': return "01110100011000110001101011001001101";
    case 'R': return "11110100011000111110101001001010001";
    case 'S': return "01111100001000001110000010000111110";
    case 'T': return "11111001000010000100001000010000100";
    case 'U': return "10001100011000110001100011000101110";
    case 'V': return "10001100011000110001100010101000100";
    case 'W': return "10001100011000110101101011010101010";
    case 'X': return "10001100010101000100010101000110001";
    case 'Y': return "10001100010101000100001000010000100";
    case 'Z': return "11111000010001000100010001000011111";
    case ':': return "00000001000010000000001000010000000";
    case ',': return "00000000000000000000001100001000100";
    case '.': return "00000000000000000000000000011000110";
    case '-': return "00000000000000011111000000000000000";
    case '_': return "00000000000000000000000000000011111";
    case '/': return "00001000010001000100010001000010000";
    case '+': return "00000001000010011111001000010000000";
    case '[': return "01110010000100001000010000100001110";
    case ']': return "01110000100001000010000100001001110";
    case '(': return "00010001000100001000010000010000010";
    case ')': return "01000001000001000010000100010001000";
    case '%': return "11001010010001000100010001001010011";
    case '!': return "00100001000010000100001000000000100";
    case '?': return "01110100010000100010001000000000100";
    default: return NULL;
    }
}

static int glyph_scale(Runner *r) {
    int scale = r->font_size / 7;
    return scale > 0 ? scale : 1;
}

static int text_width(Runner *r, const char *s) {
    if (current_ttf_font(r)) {
        return ttf_text_width(r, s);
    }
    int scale = glyph_scale(r);
    int w = 0;
    for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
        if (*p == ' ') {
            w += 3 * scale;
        } else {
            w += 6 * scale;
        }
    }
    return w > 0 ? w - scale : 0;
}

static int text_height(Runner *r) {
    if (current_ttf_font(r)) {
        return ttf_text_height(r);
    }
    return 7 * glyph_scale(r);
}

static void draw_text(Runner *r, int x, int y, const char *s, int gray) {
    if (current_ttf_font(r)) {
        ttf_draw_text(r, x, y, s, gray);
        return;
    }
    int scale = glyph_scale(r);
    int cx = x;
    for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
        if (*p == ' ') {
            cx += 3 * scale;
            continue;
        }
        const char *g = glyph_for((char)*p);
        if (g) {
            for (int row = 0; row < 7; row++) {
                for (int col = 0; col < 5; col++) {
                    if (g[row * 5 + col] == '1') {
                        fill_rect(r, cx + col * scale, y + row * scale, scale, scale, gray);
                    }
                }
            }
        }
        cx += 6 * scale;
    }
}

static Runner *runner(JSContext *ctx) {
    return (Runner *)JS_GetContextOpaque(ctx);
}

static JSValue js_print(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    for (int i = 0; i < argc; i++) {
        const char *s = JS_ToCString(ctx, argv[i]);
        if (s) {
            fputs(s, stdout);
            JS_FreeCString(ctx, s);
        }
        if (i + 1 < argc) {
            fputc(' ', stdout);
        }
    }
    fputc('\n', stdout);
    return JS_UNDEFINED;
}

static JSValue js_ctx_clear(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    int gray = 0xff;
    if (argc > 0) {
        const char *s = JS_ToCString(ctx, argv[0]);
        gray = color_to_gray(s);
        JS_FreeCString(ctx, s);
    }
    fill_rect(r, 0, 0, r->width, r->height, gray);
    render_profile_finish(r, RENDER_OP_CLEAR, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_ctx_set_color(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    if (argc > 0) {
        const char *s = JS_ToCString(ctx, argv[0]);
        r->gray = color_to_gray(s);
        JS_FreeCString(ctx, s);
    }
    render_profile_finish(r, RENDER_OP_SET_COLOR, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_ctx_set_alpha(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    if (argc > 0) {
        double alpha = 1.0;
        JS_ToFloat64(ctx, &alpha, argv[0]);
        r->alpha = clamp_double(alpha, 0.0, 1.0);
    }
    render_profile_finish(r, RENDER_OP_SET_ALPHA, profile_started);
    return JS_UNDEFINED;
}

static int js_int_arg(JSContext *ctx, JSValueConst *argv, int idx, int def) {
    int32_t v = def;
    JS_ToInt32(ctx, &v, argv[idx]);
    return (int)v;
}

static JSValue js_ctx_fill_rect(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 4) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    fill_rect(r, r->draw_offset_x + js_int_arg(ctx, argv, 0, 0),
              r->draw_offset_y + js_int_arg(ctx, argv, 1, 0),
              js_int_arg(ctx, argv, 2, 0), js_int_arg(ctx, argv, 3, 0), r->gray);
    render_profile_finish(r, RENDER_OP_FILL_RECT, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_ctx_fill_round_rect(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 5) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    fill_round_rect(r, r->draw_offset_x + js_int_arg(ctx, argv, 0, 0),
                    r->draw_offset_y + js_int_arg(ctx, argv, 1, 0),
                    js_int_arg(ctx, argv, 2, 0), js_int_arg(ctx, argv, 3, 0),
                    js_int_arg(ctx, argv, 4, 0), r->gray);
    render_profile_finish(r, RENDER_OP_FILL_ROUND_RECT, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_ctx_stroke_rect(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 4) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    stroke_rect(r, r->draw_offset_x + js_int_arg(ctx, argv, 0, 0),
                r->draw_offset_y + js_int_arg(ctx, argv, 1, 0),
                js_int_arg(ctx, argv, 2, 0), js_int_arg(ctx, argv, 3, 0), r->gray);
    render_profile_finish(r, RENDER_OP_STROKE_RECT, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_ctx_set_line_width(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    if (argc > 0) {
        r->line_width = js_int_arg(ctx, argv, 0, 1);
        if (r->line_width < 1) {
            r->line_width = 1;
        }
    }
    render_profile_finish(r, RENDER_OP_SET_LINE_WIDTH, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_ctx_draw_line(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 4) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    draw_line(r, r->draw_offset_x + js_int_arg(ctx, argv, 0, 0),
              r->draw_offset_y + js_int_arg(ctx, argv, 1, 0),
              r->draw_offset_x + js_int_arg(ctx, argv, 2, 0),
              r->draw_offset_y + js_int_arg(ctx, argv, 3, 0), r->gray);
    render_profile_finish(r, RENDER_OP_DRAW_LINE, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_ctx_fill_circle(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 3) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    fill_circle(r, r->draw_offset_x + js_int_arg(ctx, argv, 0, 0),
                r->draw_offset_y + js_int_arg(ctx, argv, 1, 0),
                js_int_arg(ctx, argv, 2, 0), r->gray);
    render_profile_finish(r, RENDER_OP_FILL_CIRCLE, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_ctx_draw_circle(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 3) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    draw_circle(r, r->draw_offset_x + js_int_arg(ctx, argv, 0, 0),
                r->draw_offset_y + js_int_arg(ctx, argv, 1, 0),
                js_int_arg(ctx, argv, 2, 0), r->gray);
    render_profile_finish(r, RENDER_OP_DRAW_CIRCLE, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_ctx_fill_polygon(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1 || !JS_IsArray(ctx, argv[0])) {
        return JS_UNDEFINED;
    }
    uint32_t len = 0;
    JSValue len_val = JS_GetPropertyStr(ctx, argv[0], "length");
    int32_t signed_len = 0;
    JS_ToInt32(ctx, &signed_len, len_val);
    JS_FreeValue(ctx, len_val);
    if (signed_len > 0) {
        len = (uint32_t)signed_len;
    }
    if (len < 6) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    int n = (int)(len / 2);
    int *pts = (int *)malloc((size_t)n * 2 * sizeof(int));
    if (!pts) {
        render_profile_finish(r, RENDER_OP_FILL_POLYGON, profile_started);
        return JS_EXCEPTION;
    }
    for (uint32_t i = 0; i < (uint32_t)n * 2; i++) {
        JSValue v = JS_GetPropertyUint32(ctx, argv[0], i);
        JS_ToInt32(ctx, &pts[i], v);
        pts[i] += (i % 2 == 0) ? r->draw_offset_x : r->draw_offset_y;
        JS_FreeValue(ctx, v);
    }
    fill_polygon(r, pts, n, r->gray);
    free(pts);
    render_profile_finish(r, RENDER_OP_FILL_POLYGON, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_ctx_set_font(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    if (argc > 0) {
        r->font_size = js_int_arg(ctx, argv, 0, 18);
        if (r->font_size < 7) {
            r->font_size = 7;
        }
    }
    r->active_font = r->font.loaded ? &r->font : NULL;
    if (argc > 1 && JS_IsString(argv[1])) {
        const char *name = JS_ToCString(ctx, argv[1]);
        if (name) {
            if ((strcmp(name, "mono") == 0 || strcmp(name, "monospace") == 0) &&
                r->mono_font.loaded) {
                r->active_font = &r->mono_font;
            }
            JS_FreeCString(ctx, name);
        }
    }
    render_profile_finish(r, RENDER_OP_SET_FONT, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_ctx_measure_text(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    const char *s = "";
    if (argc > 0) {
        s = JS_ToCString(ctx, argv[0]);
    }
    JSValue obj = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, obj, "width", JS_NewInt32(ctx, text_width(r, s ? s : "")));
    JS_SetPropertyStr(ctx, obj, "height", JS_NewInt32(ctx, text_height(r)));
    if (argc > 0 && s) {
        JS_FreeCString(ctx, s);
    }
    render_profile_finish(r, RENDER_OP_MEASURE_TEXT, profile_started);
    return obj;
}

static JSValue js_ctx_fill_text(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 3) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    const char *s = JS_ToCString(ctx, argv[0]);
    if (s) {
        draw_text(r, r->draw_offset_x + js_int_arg(ctx, argv, 1, 0),
                  r->draw_offset_y + js_int_arg(ctx, argv, 2, 0), s, r->gray);
        JS_FreeCString(ctx, s);
    }
    render_profile_finish(r, RENDER_OP_FILL_TEXT, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_ctx_fill_text_rotated(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 4) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    const char *s = JS_ToCString(ctx, argv[0]);
    if (s) {
        draw_text(r, r->draw_offset_x + js_int_arg(ctx, argv, 1, 0),
                  r->draw_offset_y + js_int_arg(ctx, argv, 2, 0), s, r->gray);
        JS_FreeCString(ctx, s);
    }
    render_profile_finish(r, RENDER_OP_FILL_TEXT_ROTATED, profile_started);
    return JS_UNDEFINED;
}

/* Dither modes match the Android renderer: 0 none, 1 atkinson, 2 bayer. */
#define DITHER_NONE 0
#define DITHER_ATKINSON 1
#define DITHER_BAYER 2

static int normalize_bayer_levels(int levels) {
    if (levels < 2) return 2;
    if (levels > 256) return 256;
    int p = 1;
    while ((p << 1) <= levels) p <<= 1;
    return p < 2 ? 2 : p;
}

/* Scale an 8-bit luma buffer into the framebuffer at absolute coords, with the
 * same dithering the Android renderer uses (fb_blit_luma). */
static void blit_luma_scaled(Runner *r, const uint8_t *src, int sw, int sh,
                             int dx, int dy, int dw, int dh,
                             int dither, int dither_levels) {
    if (!r || !src || sw <= 0 || sh <= 0 || dw <= 0 || dh <= 0) {
        return;
    }

    if (dither == DITHER_BAYER) {
        static const uint8_t BAYER8[64] = {
             0, 32,  8, 40,  2, 34, 10, 42,
            48, 16, 56, 24, 50, 18, 58, 26,
            12, 44,  4, 36, 14, 46,  6, 38,
            60, 28, 52, 20, 62, 30, 54, 22,
             3, 35, 11, 43,  1, 33,  9, 41,
            51, 19, 59, 27, 49, 17, 57, 25,
            15, 47,  7, 39, 13, 45,  5, 37,
            63, 31, 55, 23, 61, 29, 53, 21
        };
        int levels = normalize_bayer_levels(dither_levels);
        int max_q = levels - 1;
        for (int y = 0; y < dh; y++) {
            int sy = (int)((long long)y * sh / dh);
            if (sy >= sh) sy = sh - 1;
            const uint8_t *srow = src + (size_t)sy * (size_t)sw;
            for (int x = 0; x < dw; x++) {
                int sx = (int)((long long)x * sw / dw);
                if (sx >= sw) sx = sw - 1;
                int scaled = (int)srow[sx] * max_q;
                int q = scaled / 255;
                int rem = scaled - q * 255;
                int t = BAYER8[((dy + y) & 7) * 8 + ((dx + x) & 7)] * 4 + 2;
                if (q < max_q && rem > t) q++;
                put_pixel(r, dx + x, dy + y, (q * 255 + max_q / 2) / max_q);
            }
        }
        return;
    }

    if (dither != DITHER_ATKINSON) {
        for (int y = 0; y < dh; y++) {
            int sy = (int)((long long)y * sh / dh);
            if (sy >= sh) sy = sh - 1;
            const uint8_t *srow = src + (size_t)sy * (size_t)sw;
            for (int x = 0; x < dw; x++) {
                int sx = (int)((long long)x * sw / dw);
                if (sx >= sw) sx = sw - 1;
                put_pixel(r, dx + x, dy + y, srow[sx]);
            }
        }
        return;
    }

    /* Atkinson: 1/8 of the error to each of 6 forward pixels, 1/4 dropped. */
    size_t n = (size_t)dw * (size_t)dh;
    int *buf = (int *)malloc(n * sizeof(int));
    if (!buf) {
        blit_luma_scaled(r, src, sw, sh, dx, dy, dw, dh, DITHER_NONE, dither_levels);
        return;
    }
    for (int y = 0; y < dh; y++) {
        int sy = (int)((long long)y * sh / dh);
        if (sy >= sh) sy = sh - 1;
        const uint8_t *srow = src + (size_t)sy * (size_t)sw;
        for (int x = 0; x < dw; x++) {
            int sx = (int)((long long)x * sw / dw);
            if (sx >= sw) sx = sw - 1;
            buf[(size_t)y * dw + x] = srow[sx];
        }
    }
    for (int y = 0; y < dh; y++) {
        for (int x = 0; x < dw; x++) {
            size_t i = (size_t)y * dw + x;
            int old = buf[i];
            if (old < 0) old = 0; else if (old > 255) old = 255;
            int nv = old < 128 ? 0 : 255;
            int err = (old - nv) >> 3;
            buf[i] = nv;
            for (int k = 0; k < 6; k++) {
                static const int OX[6] = { 1, 2, -1, 0, 1, 0 };
                static const int OY[6] = { 0, 0,  1, 1, 1, 2 };
                int X = x + OX[k], Y = y + OY[k];
                if (X >= 0 && X < dw && Y >= 0 && Y < dh) {
                    buf[(size_t)Y * dw + X] += err;
                }
            }
        }
    }
    for (int y = 0; y < dh; y++) {
        for (int x = 0; x < dw; x++) {
            put_pixel(r, dx + x, dy + y, buf[(size_t)y * dw + x]);
        }
    }
    free(buf);
}

/* opts.dither: 'none' | 'atkinson' | 'bayer'/'ordered'; levels via
 * opts.levels / opts.ditherLevels / opts.grayLevels (same keys as Android). */
static void parse_dither_options(JSContext *ctx, JSValueConst opts, int *dither, int *levels) {
    if (!JS_IsObject(opts)) {
        return;
    }
    JSValue dv = JS_GetPropertyStr(ctx, opts, "dither");
    if (JS_IsString(dv)) {
        const char *s = JS_ToCString(ctx, dv);
        if (s) {
            if (strcmp(s, "atkinson") == 0) *dither = DITHER_ATKINSON;
            else if (strcmp(s, "bayer") == 0 || strcmp(s, "ordered") == 0) *dither = DITHER_BAYER;
            else if (strcmp(s, "none") == 0) *dither = DITHER_NONE;
            JS_FreeCString(ctx, s);
        }
    }
    JS_FreeValue(ctx, dv);
    static const char *level_keys[3] = { "levels", "ditherLevels", "grayLevels" };
    for (int i = 0; i < 3; i++) {
        JSValue lv = JS_GetPropertyStr(ctx, opts, level_keys[i]);
        if (JS_IsNumber(lv)) {
            int32_t v = 0;
            if (JS_ToInt32(ctx, &v, lv) == 0 && v > 0) {
                *levels = (int)v;
            }
        }
        JS_FreeValue(ctx, lv);
    }
}

static JSValue js_ctx_blit_luma(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 7) {
        return JS_UNDEFINED;
    }

    size_t offset = 0;
    size_t len = 0;
    size_t bpe = 0;
    size_t buffer_size = 0;
    JSValue array_buffer = JS_GetTypedArrayBuffer(ctx, argv[0], &offset, &len, &bpe);
    if (JS_IsException(array_buffer)) {
        JSValue ex = JS_GetException(ctx);
        JS_FreeValue(ctx, ex);
        return JS_UNDEFINED;
    }
    uint8_t *base = JS_GetArrayBuffer(ctx, &buffer_size, array_buffer);
    if (!base || offset > buffer_size || len > buffer_size - offset) {
        JSValue ex = JS_GetException(ctx);
        JS_FreeValue(ctx, ex);
        JS_FreeValue(ctx, array_buffer);
        return JS_UNDEFINED;
    }

    int sw = js_int_arg(ctx, argv, 1, 0);
    int sh = js_int_arg(ctx, argv, 2, 0);
    int dx = js_int_arg(ctx, argv, 3, 0);
    int dy = js_int_arg(ctx, argv, 4, 0);
    int dw = js_int_arg(ctx, argv, 5, 0);
    int dh = js_int_arg(ctx, argv, 6, 0);
    if (sw <= 0 || sh <= 0 || dw <= 0 || dh <= 0 || (size_t)sw * (size_t)sh > len) {
        JS_FreeValue(ctx, array_buffer);
        return JS_UNDEFINED;
    }

    int dither = DITHER_NONE;
    int dither_levels = 2;
    if (argc >= 8) {
        parse_dither_options(ctx, argv[7], &dither, &dither_levels);
    }

    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    blit_luma_scaled(r, base + offset, sw, sh,
                     r->draw_offset_x + dx, r->draw_offset_y + dy, dw, dh,
                     dither, dither_levels);
    JS_FreeValue(ctx, array_buffer);
    render_profile_finish(r, RENDER_OP_BLIT_LUMA, profile_started);
    return JS_UNDEFINED;
}

/* ---- images (stb_image, same JS surface as Android) ---- */

#define IMAGE_MAX_PIXELS (24 * 1024 * 1024)

static uint8_t *image_load_rgba(const char *path, int *out_w, int *out_h) {
    if (!path || !*path) return NULL;
    int w = 0, h = 0, channels = 0;
    uint8_t *rgba = stbi_load(path, &w, &h, &channels, 4);
    if (!rgba) return NULL;
    if ((long long)w * h > IMAGE_MAX_PIXELS) {
        stbi_image_free(rgba);
        return NULL;
    }
    if (out_w) *out_w = w;
    if (out_h) *out_h = h;
    return rgba;
}

static uint8_t *image_load_luma(const char *path, int *out_w, int *out_h) {
    int w = 0, h = 0;
    uint8_t *rgba = image_load_rgba(path, &w, &h);
    if (!rgba) return NULL;
    uint8_t *luma = (uint8_t *)malloc((size_t)w * (size_t)h);
    if (!luma) {
        stbi_image_free(rgba);
        return NULL;
    }
    for (size_t i = 0, n = (size_t)w * (size_t)h; i < n; i++) {
        const uint8_t *p = rgba + i * 4;
        /* Rec.601 luma, then flatten alpha onto white like the Android path. */
        int v = (p[0] * 77 + p[1] * 150 + p[2] * 29) >> 8;
        int a = p[3];
        luma[i] = (uint8_t)((v * a + 255 * (255 - a)) / 255);
    }
    stbi_image_free(rgba);
    if (out_w) *out_w = w;
    if (out_h) *out_h = h;
    return luma;
}

static char *resolve_env_fs_path(Runner *r, const char *arg, int prefer_existing);

/* Image paths need the same remapping env.fs does. Widgets address files with
 * Android-style paths (VIBE_DATA is the literal /sdcard/berry-os/vibe/data), so
 * without this every VIBE_DATA-derived image silently drew nothing on Kindle. */
static char *js_image_path(JSContext *ctx, JSValueConst v) {
    const char *arg = JS_ToCString(ctx, v);
    if (!arg) return NULL;
    char *path = resolve_env_fs_path(runner(ctx), arg, 1);
    JS_FreeCString(ctx, arg);
    return path;
}

static JSValue js_env_image_info(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_NULL;
    char *path = js_image_path(ctx, argv[0]);
    if (!path) return JS_NULL;
    int w = 0, h = 0, channels = 0;
    int ok = stbi_info(path, &w, &h, &channels);
    free(path);
    if (!ok) return JS_NULL;
    JSValue obj = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, obj, "width", JS_NewInt32(ctx, w));
    JS_SetPropertyStr(ctx, obj, "height", JS_NewInt32(ctx, h));
    return obj;
}

static JSValue make_image_pixels(JSContext *ctx, const char *path, const char *format) {
    int w = 0, h = 0;
    uint8_t *data = NULL;
    size_t len = 0;
    int bpp = 1;
    if (strcmp(format, "rgba") == 0) bpp = 4;
    else if (strcmp(format, "rgb") == 0) bpp = 3;

    if (bpp == 1) {
        data = image_load_luma(path, &w, &h);
        if (!data) return JS_NULL;
        len = (size_t)w * (size_t)h;
    } else {
        uint8_t *rgba = image_load_rgba(path, &w, &h);
        if (!rgba) return JS_NULL;
        len = (size_t)w * (size_t)h * (size_t)bpp;
        data = (uint8_t *)malloc(len);
        if (!data) {
            stbi_image_free(rgba);
            return JS_NULL;
        }
        if (bpp == 4) {
            memcpy(data, rgba, len);
        } else {
            for (size_t i = 0, n = (size_t)w * (size_t)h; i < n; i++) {
                data[i * 3 + 0] = rgba[i * 4 + 0];
                data[i * 3 + 1] = rgba[i * 4 + 1];
                data[i * 3 + 2] = rgba[i * 4 + 2];
            }
        }
        stbi_image_free(rgba);
    }

    JSValue buf = JS_NewArrayBufferCopy(ctx, data, len);
    free(data);
    if (JS_IsException(buf)) {
        return JS_NULL;
    }
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue ctor = JS_GetPropertyStr(ctx, global, "Uint8Array");
    JS_FreeValue(ctx, global);
    JSValue arr = JS_CallConstructor(ctx, ctor, 1, (JSValueConst *)&buf);
    JS_FreeValue(ctx, ctor);
    JS_FreeValue(ctx, buf);
    if (JS_IsException(arr)) {
        JS_FreeValue(ctx, arr);
        return JS_NULL;
    }

    JSValue obj = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, obj, "width", JS_NewInt32(ctx, w));
    JS_SetPropertyStr(ctx, obj, "height", JS_NewInt32(ctx, h));
    JS_SetPropertyStr(ctx, obj, "format", JS_NewString(ctx, format));
    JS_SetPropertyStr(ctx, obj, "data", arr);
    return obj;
}

static JSValue js_env_image_pixels(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_NULL;
    char *path = js_image_path(ctx, argv[0]);
    if (!path) return JS_NULL;
    char format[8] = "luma";
    if (argc >= 2 && JS_IsObject(argv[1])) {
        char *fmt = js_object_string_prop(ctx, argv[1], "format");
        if (fmt) {
            if (strcmp(fmt, "rgb") == 0 || strcmp(fmt, "rgba") == 0 || strcmp(fmt, "luma") == 0) {
                snprintf(format, sizeof(format), "%s", fmt);
            }
            free(fmt);
        }
    }
    JSValue out = make_image_pixels(ctx, path, format);
    free(path);
    return out;
}

static JSValue js_env_image_luma(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_NULL;
    char *path = js_image_path(ctx, argv[0]);
    if (!path) return JS_NULL;
    JSValue out = make_image_pixels(ctx, path, "luma");
    free(path);
    return out;
}

/* env.image(path, x, y, w, h, opts) — draw scaled to fit, aspect preserved. */
static JSValue js_env_image(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 5) return JS_NewBool(ctx, 0);
    char *path = js_image_path(ctx, argv[0]);
    if (!path) return JS_NewBool(ctx, 0);
    int dx = js_int_arg(ctx, argv, 1, 0);
    int dy = js_int_arg(ctx, argv, 2, 0);
    int dw = js_int_arg(ctx, argv, 3, 0);
    int dh = js_int_arg(ctx, argv, 4, 0);
    int dither = DITHER_NONE;
    int dither_levels = 2;
    if (argc >= 6) {
        parse_dither_options(ctx, argv[5], &dither, &dither_levels);
    }

    int sw = 0, sh = 0;
    uint8_t *luma = image_load_luma(path, &sw, &sh);
    free(path);
    if (!luma) return JS_NewBool(ctx, 0);
    if (dw <= 0 || dh <= 0) {
        free(luma);
        return JS_NewBool(ctx, 0);
    }

    /* Fit inside the box, preserving aspect, centered — matches image_draw. */
    int draw_w = dw;
    int draw_h = (int)((long long)sh * dw / sw);
    if (draw_h > dh) {
        draw_h = dh;
        draw_w = (int)((long long)sw * dh / sh);
    }
    if (draw_w <= 0) draw_w = 1;
    if (draw_h <= 0) draw_h = 1;
    int off_x = dx + (dw - draw_w) / 2;
    int off_y = dy + (dh - draw_h) / 2;

    Runner *r = runner(ctx);
    blit_luma_scaled(r, luma, sw, sh,
                     r->draw_offset_x + off_x, r->draw_offset_y + off_y,
                     draw_w, draw_h, dither, dither_levels);
    free(luma);
    return JS_NewBool(ctx, 1);
}

static JSValue js_ctx_clip(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 4) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    r->clip_enabled = 1;
    r->clip_x = r->draw_offset_x + js_int_arg(ctx, argv, 0, 0);
    r->clip_y = r->draw_offset_y + js_int_arg(ctx, argv, 1, 0);
    r->clip_w = js_int_arg(ctx, argv, 2, 0);
    r->clip_h = js_int_arg(ctx, argv, 3, 0);
    render_profile_finish(r, RENDER_OP_CLIP, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_ctx_unclip(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    (void)argc;
    (void)argv;
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    r->clip_enabled = 0;
    render_profile_finish(r, RENDER_OP_UNCLIP, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_env_timer(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    Runner *r = runner(ctx);
    if (argc > 0) {
        r->timer_ms = js_int_arg(ctx, argv, 0, 0);
        if (r->timer_ms < 0) {
            r->timer_ms = 0;
        }
    }
    return JS_UNDEFINED;
}

static JSValue js_env_cancel_timers(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    (void)argc;
    (void)argv;
    runner(ctx)->timer_ms = 0;
    return JS_UNDEFINED;
}

#ifdef BERRRY_IOS
extern int berrry_ios_keyboard_inset(void);
extern void berrry_ios_keyboard_request(int visible, const char *mode);
#endif
static int keyboard_overlay_inset(Runner *r) {
#ifdef BERRRY_IOS
    int native_inset = berrry_ios_keyboard_inset();
    if (native_inset >= 0) return native_inset;
#endif
    double scale = r->ui_scale > 0.0 ? r->ui_scale : 1.0;
    int pad = clamp_int(round_double(14.0 * scale), 10, 48);
    int keyboard_h = round_double((double)r->height * 0.32);
    int min_h = round_double(132.0 * scale);
    int max_h = round_double((double)r->height * 0.42);
    keyboard_h = clamp_int(keyboard_h, min_h, max_h);
    if (keyboard_h > r->height - pad * 2) {
        keyboard_h = r->height - pad * 2;
    }
    return keyboard_h > 0 ? keyboard_h + pad : 0;
}

static void set_system_keyboard_inset(JSContext *ctx, JSValueConst env_obj, int inset) {
    JSValue system = JS_GetPropertyStr(ctx, env_obj, "system");
    if (!JS_IsObject(system)) {
        JS_FreeValue(ctx, system);
        return;
    }
    JS_SetPropertyStr(ctx, system, "keyboardInset", JS_NewInt32(ctx, inset > 0 ? inset : 0));
    JS_FreeValue(ctx, system);
}

static JSValue js_env_show_keyboard(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    JSValue suppressed = JS_GetPropertyStr(ctx, this_val, "_keyboardSuppressed");
    int is_suppressed = JS_ToBool(ctx, suppressed);
    JS_FreeValue(ctx, suppressed);
    if (is_suppressed) {
        render_profile_finish(r, RENDER_OP_SHOW_KEYBOARD, profile_started);
        return JS_UNDEFINED;
    }
    const char *mode = argc > 0 ? JS_ToCString(ctx, argv[0]) : NULL;
    JS_SetPropertyStr(ctx, (JSValue)this_val, "keyboardVisible", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, (JSValue)this_val, "keyboardMode", JS_NewString(ctx, mode && *mode ? mode : "text"));
    set_system_keyboard_inset(ctx, this_val, keyboard_overlay_inset(r));
    if (mode) {
        JS_FreeCString(ctx, mode);
    }
    render_profile_finish(r, RENDER_OP_SHOW_KEYBOARD, profile_started);
    return JS_UNDEFINED;
}

static JSValue js_env_hide_keyboard(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)argc;
    (void)argv;
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    JS_SetPropertyStr(ctx, (JSValue)this_val, "keyboardVisible", JS_NewBool(ctx, 0));
    set_system_keyboard_inset(ctx, this_val, 0);
    render_profile_finish(r, RENDER_OP_HIDE_KEYBOARD, profile_started);
    return JS_UNDEFINED;
}

static void reset_hit_zones(Runner *r) {
    r->hit_zone_count = 0;
    r->hit_zone_dropped = 0;
    /* Zones and the ownership chain are rebuilt together each frame. Resetting
     * the depth here means a child that threw part-way through a render cannot
     * leak a stack entry into the next frame's owners. */
    r->widget_depth = 0;
}

/* Current composition-stack top: the widget any zone registered right now
 * belongs to. "" is the nav-stack widget drawing directly. */
/* Has this child already been handed the current event? Records it if not.
 * Returns 1 when the caller should dispatch. A full table degrades to "always
 * dispatch", i.e. today's behaviour, rather than silently dropping input. */
static int child_should_consume(Runner *r, const char *owner) {
    for (int i = 0; i < r->consumed_count; i++) {
        if (strcmp(r->consumed[i].owner, owner) == 0) {
            if (r->consumed[i].seq == r->input_seq) return 0;
            r->consumed[i].seq = r->input_seq;
            return 1;
        }
    }
    if (r->consumed_count >= (int)(sizeof(r->consumed) / sizeof(r->consumed[0]))) return 1;
    snprintf(r->consumed[r->consumed_count].owner, OWNER_ID_LEN, "%s", owner);
    r->consumed[r->consumed_count].seq = r->input_seq;
    r->consumed_count++;
    return 1;
}

/* An instance identity that fits in OWNER_ID_LEN no matter how long the real
 * key is. state_key is spec|params-JSON, and params can be arbitrarily large --
 * app.pager is handed its entire pages array, several hundred bytes. Truncating
 * that to 128 chars broke ownership two ways: the stored owner never compared
 * equal to the full key (so an addressed tap reached NOBODY), and two instances
 * sharing a 127-char prefix became the same owner in the consume guard.
 * Keep a readable spec prefix for traces; the hash is what makes it unique. */
static void owner_token(char *dst, size_t n, const char *full) {
    if (!full) full = "";
    unsigned long long h = 1469598103934665603ULL;  /* FNV-1a 64 */
    for (const unsigned char *p = (const unsigned char *)full; *p; p++) {
        h ^= (unsigned long long)*p;
        h *= 1099511628211ULL;
    }
    size_t plen = 0;
    while (full[plen] && full[plen] != '|' && plen < 48) plen++;
    snprintf(dst, n, "%.*s#%016llx", (int)plen, full, h);
}

static const char *widget_stack_top(Runner *r) {
    return r->widget_depth > 0 ? r->widget_stack[r->widget_depth - 1] : "";
}

/* Owner of the zone at a point, or NULL if none. Same backward scan as
 * hit_zone_at, so the two always agree on which zone wins. */
static const char *hit_zone_owner_at(Runner *r, int x, int y) {
    for (int i = r->hit_zone_count - 1; i >= 0; i--) {
        HitZone *z = &r->hit_zones[i];
        if (z->w <= 0 || z->h <= 0 || !z->id[0]) {
            continue;
        }
        if (x >= z->x && y >= z->y && x < z->x + z->w && y < z->y + z->h) {
            return z->owner;
        }
    }
    return NULL;
}

/* Owner of the first zone matching an id. Zone ids are not unique -- that is
 * the collision step 3 fixes -- so this reports the same zone the backward
 * scan would pick, and a trace showing two identical ids with different owners
 * is exactly the bug. */
static const char *hit_zone_owner_for_id(Runner *r, const char *id) {
    if (!id || !*id) return NULL;
    for (int i = r->hit_zone_count - 1; i >= 0; i--) {
        HitZone *z = &r->hit_zones[i];
        if (z->id[0] && strcmp(z->id, id) == 0) {
            return z->owner;
        }
    }
    return NULL;
}

static const char *hit_zone_at(Runner *r, int x, int y) {
    if (getenv("BERRRY_KINDLE_DUMP_ZONES")) {
        fprintf(stderr, "zones@(%d,%d) count=%d:", x, y, r->hit_zone_count);
        for (int i = 0; i < r->hit_zone_count; i++) {
            HitZone *z = &r->hit_zones[i];
            fprintf(stderr, " %s[%d,%d %dx%d]%s%s", z->id, z->x, z->y, z->w, z->h,
                    z->owner[0] ? "@" : "", z->owner);
        }
        fprintf(stderr, "\n");
    }
    for (int i = r->hit_zone_count - 1; i >= 0; i--) {
        HitZone *z = &r->hit_zones[i];
        if (z->w <= 0 || z->h <= 0 || !z->id[0]) {
            continue;
        }
        if (x >= z->x && y >= z->y && x < z->x + z->w && y < z->y + z->h) {
            return z->id;
        }
    }
    return NULL;
}

/* A press commits to the zone it landed on, at the moment it landed -- that is
 * the one instant we know the user's aim was correct, because they were
 * looking at the screen when they decided. If anything repainted while the
 * finger was down (a timer tick, arriving data, a nav push), the zone list has
 * moved on and the id under the start point is no longer what they aimed at.
 *
 * Comparing the down-time id against the up-time one covers all three ways
 * that goes wrong with a single test: the zone vanished, a different zone slid
 * under the start point, or a zone appeared under a press that began on bare
 * space. Any of them means "what you pressed is not what is under your finger
 * any more", and the answer is to cancel rather than to click something else.
 *
 * See docs/input-event-system.md, "Streams, not pulses". */
static void gesture_target_at(Runner *r, int x, int y, GestureTarget *target) {
    if (!target) return;
    memset(target, 0, sizeof(*target));
    const char *hit = hit_zone_at(r, x, y);
    const char *owner = hit ? hit_zone_owner_at(r, x, y) : NULL;
    snprintf(target->hit, sizeof(target->hit), "%s", hit ? hit : "");
    snprintf(target->owner, sizeof(target->owner), "%s", owner ? owner : "");
    /* A positional gesture always addresses something: empty owner is the nav
     * top, both for its own zones and for bare space. */
    target->owner_valid = 1;
}

static int touch_target_changed(const GestureTarget *pressed_at_down,
                                const GestureTarget *now) {
    if (!pressed_at_down || !now) return 0;
    if (strcmp(pressed_at_down->hit, now->hit) != 0) return 1;
    if (pressed_at_down->hit[0] &&
        strcmp(pressed_at_down->owner, now->owner) != 0) return 1;
    return 0;
}

/* env.hasFocus() -- does the keyboard point at ME right now? The nav top is the
 * implicit answer when nothing is focused, so a full-screen widget that never
 * heard of focus keeps behaving exactly as it always did. Widgets only ever ask
 * this to DRAW (a caret, a highlight); routing is the runtime's job, and a
 * widget that gets a key event may assume it was meant for it. */
static JSValue js_env_has_focus(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)argc; (void)argv;
    Runner *r = runner(ctx);
    const char *me = widget_stack_top(r);
    if (!r->focus_owner[0]) return JS_NewBool(ctx, me[0] == '\0');
    (void)this_val;
    return JS_NewBool(ctx, strcmp(r->focus_owner, me) == 0);
}

static JSValue js_env_hit_zone(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 5) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    const char *id = JS_ToCString(ctx, argv[4]);
    if (!id || !*id) {
        if (id) JS_FreeCString(ctx, id);
        render_profile_finish(r, RENDER_OP_HIT_ZONE, profile_started);
        return JS_UNDEFINED;
    }
    if (r->hit_zone_count >= MAX_HIT_ZONES) {
        r->hit_zone_dropped++;
        JS_FreeCString(ctx, id);
        render_profile_finish(r, RENDER_OP_HIT_ZONE, profile_started);
        return JS_UNDEFINED;
    }

    HitZone *z = &r->hit_zones[r->hit_zone_count++];
    z->x = r->draw_offset_x + js_int_arg(ctx, argv, 0, 0);
    z->y = r->draw_offset_y + js_int_arg(ctx, argv, 1, 0);
    z->w = js_int_arg(ctx, argv, 2, 0);
    z->h = js_int_arg(ctx, argv, 3, 0);
    snprintf(z->id, sizeof(z->id), "%s", id);
    snprintf(z->owner, sizeof(z->owner), "%s", widget_stack_top(r));
    JS_FreeCString(ctx, id);
    render_profile_finish(r, RENDER_OP_HIT_ZONE, profile_started);
    return JS_UNDEFINED;
}

/* Retained layers are an Android-native rendering feature for now. Keep the
 * host runner API-compatible so broad widget sweeps can execute layer-aware
 * apps; device/testbed passes remain the visual and motion proof. */
static JSValue js_env_layers_true(JSContext *ctx, JSValueConst this_val,
                                  int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    return JS_NewBool(ctx, 1);
}

static JSValue js_env_layers_clear(JSContext *ctx, JSValueConst this_val,
                                   int argc, JSValueConst *argv) {
    (void)ctx; (void)this_val; (void)argc; (void)argv;
    return JS_UNDEFINED;
}

static JSValue js_env_layers_present(JSContext *ctx, JSValueConst this_val,
                                     int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    return JS_NULL;
}

static JSValue js_env_layers_stats(JSContext *ctx, JSValueConst this_val,
                                   int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    JSValue out = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, out, "count", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, out, "capacity", JS_NewInt32(ctx, 16384));
    JS_SetPropertyStr(ctx, out, "animating", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, out, "fps", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, out, "p95Ms", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, out, "worstMs", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, out, "gpu", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, out, "drawCalls", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, out, "instanceBatches", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, out, "instances", JS_NewInt32(ctx, 0));
    return out;
}

static int is_keyboard_hit_id(const char *hit) {
    return hit && strncmp(hit, "kbd:", 4) == 0;
}

/* A key carries no position: either no hit id at all (hardware key) or a
 * "kbd:x" id belonging to the soft keyboard widget, which is not who the
 * character is for. Both are routed by focus, never by zone.
 *
 * touch_active is what separates a hardware key from a finger that landed on
 * empty space -- both arrive with no hit id, and only the second one should
 * blur. Reading the id alone made a tap on the terminal body look like a
 * keystroke, so focus survived a tap that was plainly meant to leave. */
static int event_is_key_only(const char *hit, int touch_active) {
    if (is_keyboard_hit_id(hit)) return 1;
    if (hit && *hit) return 0;
    return !touch_active;
}

/* A tap moves focus to whoever owns the zone under it -- including "nobody",
 * which blurs. Empty owner means a nav-top zone, and the nav top is the
 * implicit focus, so that blurs too. The soft keyboard never moves focus: its
 * zones are taps in the mechanism only, characters in intent. */
static void focus_update_from_touch(Runner *r, const char *hit, int touch_active, int x, int y,
                                    const GestureTarget *target) {
    if (event_is_key_only(hit, touch_active)) return;
    const char *owner = NULL;
    if (target && target->owner_valid) {
        owner = target->owner;
    } else {
        if (x || y) owner = hit_zone_owner_at(r, x, y);
        if (!owner) owner = hit_zone_owner_for_id(r, hit);
    }
    snprintf(r->focus_owner, sizeof(r->focus_owner), "%s", owner ? owner : "");
    r->focus_from_tap = r->focus_owner[0] ? 1 : 0;
}

/* Address a key to the focused owner. Reuses the addressed-delivery machinery
 * wholesale: current_hit_owner is the one thing js_env_render narrows on, so
 * focus is nothing more than a hit owner that outlives the touch that set it. */
static void focus_route_key(Runner *r, const char *hit, int touch_active) {
    r->focus_suppress_nav_top = 0;
    if (!event_is_key_only(hit, touch_active)) return;
    if (!r->focus_owner[0]) return;
    snprintf(r->current_hit_owner, sizeof(r->current_hit_owner), "%s", r->focus_owner);
    r->current_hit_owner_valid = 1;
    r->focus_suppress_nav_top = 1;
}

/* ESCAPE LEAVES THE FIELD BEFORE IT LEAVES THE SCREEN. When the USER put focus
 * somewhere -- tapped into an inline widget -- an unclaimed Back blurs instead
 * of popping: press it twice to leave. Without this, Escape in an inline text
 * field exits the terminal, which is the behaviour the terminal's own
 * inlineFocusRow/Escape special case existed to avoid.
 *
 * Focus a HOST seeded ({focus:true}) does not absorb anything. modal_host hands
 * its only child the keyboard the moment the modal opens; making Escape blur
 * that would cost the user a second press to close a modal they never focused
 * by hand. Returns 1 if focus absorbed the Back. */
static int back_blurs_focus(Runner *r) {
    if (!r->focus_owner[0] || !r->focus_from_tap) return 0;
    r->focus_owner[0] = '\0';
    printf("focus_blur=1\n");
    fflush(stdout);
    return 1;
}

static void runner_clear_pending_keyboard_input(Runner *r) {
    if (!r) return;
    r->pending_keyboard_input = 0;
    r->pending_keyboard_hit[0] = '\0';
    r->pending_keyboard_touch_active = 0;
    r->pending_keyboard_touch_x = 0;
    r->pending_keyboard_touch_y = 0;
    r->pending_keyboard_touch_type[0] = '\0';
}

static void runner_capture_pending_keyboard_input(Runner *r, const char *hit,
                                                  int touch_active, int touch_x, int touch_y,
                                                  const char *touch_type) {
    if (!r || !is_keyboard_hit_id(hit)) return;
#ifdef BERRRY_IOS
    /* UIKit owns the keyboard: no overlay frame will consume the capture, and
     * the forced frame for it would repaint every key the app ignored. */
    if (berrry_ios_keyboard_inset() >= 0) return;
#endif
    r->pending_keyboard_input = 1;
    snprintf(r->pending_keyboard_hit, sizeof(r->pending_keyboard_hit), "%s", hit);
    r->pending_keyboard_touch_active = touch_active ? 1 : 0;
    r->pending_keyboard_touch_x = touch_x;
    r->pending_keyboard_touch_y = touch_y;
    snprintf(r->pending_keyboard_touch_type, sizeof(r->pending_keyboard_touch_type), "%s",
             touch_type && *touch_type ? touch_type : "tap");
}

static void runner_capture_pending_keyboard_from_batch(Runner *r, const InputEventBatch *batch) {
    if (!r || !batch) return;
    for (int i = 0; i < batch->count; i++) {
        const QueuedInputEvent *ev = &batch->items[i];
        if (is_keyboard_hit_id(ev->hit)) {
            runner_capture_pending_keyboard_input(r, ev->hit, ev->touch_active,
                                                  ev->touch_x, ev->touch_y,
                                                  ev->touch_type[0] ? ev->touch_type : ev->kind);
        }
    }
}

static void set_env_input_kind(JSContext *ctx, JSValueConst env_obj, const char *hit,
                               int touch_active, int touch_x, int touch_y,
                               const char *touch_type) {
    JSValue input = JS_GetPropertyStr(ctx, env_obj, "input");
    if (!JS_IsObject(input)) {
        JS_FreeValue(ctx, input);
        return;
    }

    JSValue touch = JS_GetPropertyStr(ctx, input, "touch");
    if (!JS_IsObject(touch)) {
        JS_FreeValue(ctx, touch);
        touch = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, input, "touch", JS_DupValue(ctx, touch));
    }
    JSValue swipe = JS_GetPropertyStr(ctx, input, "swipe");
    if (!JS_IsObject(swipe)) {
        JS_FreeValue(ctx, swipe);
        swipe = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, input, "swipe", JS_DupValue(ctx, swipe));
    }
    JSValue drag = JS_GetPropertyStr(ctx, input, "drag");
    if (!JS_IsObject(drag)) {
        JS_FreeValue(ctx, drag);
        drag = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, input, "drag", JS_DupValue(ctx, drag));
    }

    JS_SetPropertyStr(ctx, touch, "active", JS_NewBool(ctx, touch_active));
    JS_SetPropertyStr(ctx, touch, "down", JS_NewBool(ctx, 0));
    /* A cancel is a terminal touch event: the finger is no longer active, but
     * the type still has to reach JS or a widget cannot tell a revoked press
     * from an ordinary idle frame and will never clear its press state. */
    int cancel_kind = touch_type && strcmp(touch_type, "cancel") == 0;
    JS_SetPropertyStr(ctx, touch, "type",
                      (touch_active || cancel_kind)
                          ? JS_NewString(ctx, touch_type && *touch_type ? touch_type : "tap")
                          : JS_UNDEFINED);
    JS_SetPropertyStr(ctx, touch, "x", JS_NewInt32(ctx, touch_x));
    JS_SetPropertyStr(ctx, touch, "y", JS_NewInt32(ctx, touch_y));
    JS_SetPropertyStr(ctx, touch, "downX", JS_NewInt32(ctx, touch_x));
    JS_SetPropertyStr(ctx, touch, "downY", JS_NewInt32(ctx, touch_y));
    JS_SetPropertyStr(ctx, swipe, "active", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, swipe, "dir", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, drag, "startX", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, drag, "startY", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, drag, "x", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, drag, "y", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, drag, "active", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, drag, "ended", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "hit", hit && *hit ? JS_NewString(ctx, hit) : JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "pressed", touch_active && hit && *hit ? JS_NewString(ctx, hit) : JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "events", JS_UNDEFINED);

    int keyboard_hit = is_keyboard_hit_id(hit);
    if (keyboard_hit && (strcmp(hit, "kbd:escape") == 0 || strcmp(hit, "kbd:hide") == 0)) {
        JS_SetPropertyStr(ctx, (JSValue)env_obj, "_keyboardSuppressed", JS_NewBool(ctx, 1));
    } else if (touch_active && !keyboard_hit) {
        JS_SetPropertyStr(ctx, (JSValue)env_obj, "_keyboardSuppressed", JS_NewBool(ctx, 0));
    }

    const char *key = NULL;
    const char *text = NULL;
    int key_code = 0;
    if (hit && strncmp(hit, "kbd:", 4) == 0) {
        const char *k = hit + 4;
        if (strcmp(k, "space") == 0) {
            text = " ";
            key_code = 62;
        } else if (strcmp(k, "copy") == 0) {
            key = "Copy";
        } else if (strcmp(k, "cut") == 0) {
            key = "Cut";
        } else if (strcmp(k, "paste") == 0) {
            key = "Paste";
        } else if (strcmp(k, "undo") == 0) {
            key = "Undo";
        } else if (strcmp(k, "redo") == 0) {
            key = "Redo";
        } else if (strcmp(k, "selectup") == 0) {
            key = "SelectUp";
        } else if (strcmp(k, "selectdown") == 0) {
            key = "SelectDown";
        } else if (strcmp(k, "selectleft") == 0) {
            key = "SelectLeft";
        } else if (strcmp(k, "selectright") == 0) {
            key = "SelectRight";
        } else if (strcmp(k, "selecthome") == 0) {
            key = "SelectHome";
        } else if (strcmp(k, "selectend") == 0) {
            key = "SelectEnd";
        } else if (strcmp(k, "selectall") == 0) {
            key = "SelectAll";
        } else if (strcmp(k, "backspace") == 0) {
            key = "Backspace";
            key_code = 67;
        } else if (strcmp(k, "enter") == 0) {
            key = "Enter";
            key_code = 66;
        } else if (strcmp(k, "escape") == 0) {
            key = "Escape";
            key_code = 111;
        } else if (strcmp(k, "left") == 0) {
            key = "ArrowLeft";
            key_code = 21;
        } else if (strcmp(k, "right") == 0) {
            key = "ArrowRight";
            key_code = 22;
        } else if (strcmp(k, "up") == 0) {
            key = "ArrowUp";
            key_code = 19;
        } else if (strcmp(k, "down") == 0) {
            key = "ArrowDown";
            key_code = 20;
        } else if (strcmp(k, "tab") == 0) {
            key = "Tab";
            key_code = 61;
        } else if (strcmp(k, "backtab") == 0) {
            key = "BackTab";
        } else if (strcmp(k, "pageup") == 0 || strcmp(k, "pgup") == 0) {
            key = "PageUp";
            key_code = 92;
        } else if (strcmp(k, "pagedown") == 0 || strcmp(k, "pgdown") == 0 || strcmp(k, "pgdn") == 0) {
            key = "PageDown";
            key_code = 93;
        } else if (strcmp(k, "back") == 0) {
            key = "Back";
            key_code = 4;
        } else if (strcmp(k, "delete") == 0 || strcmp(k, "del") == 0) {
            key = "Delete";
            key_code = 112;
        } else if (strcmp(k, "home") == 0) {
            key = "Home";
            key_code = 122;
        } else if (strcmp(k, "end") == 0) {
            key = "End";
            key_code = 123;
        } else if (strcmp(k, "hide") == 0) {
            key = NULL;
            text = NULL;
        } else if (strcmp(k, "shift") == 0 || strcmp(k, "ctrl") == 0 ||
                   strcmp(k, "symbols") == 0 || strcmp(k, "abc") == 0 ||
                   strcmp(k, "joy") == 0) {
            key = NULL;
            text = NULL;
        } else if (strncmp(k, "ctrl-", 5) == 0 && k[5]) {
            key = "Control";
        } else if (*k) {
            // JS_NewString copies the text below. A composed character can be
            // much longer than one UTF-8 scalar (skin tone + ZWJ emoji, etc.).
            text = k;
            if (k[0] >= 'a' && k[0] <= 'z' && k[1] == '\0') {
                key_code = 29 + (k[0] - 'a');
            } else if (k[0] >= 'A' && k[0] <= 'Z' && k[1] == '\0') {
                key_code = 29 + (k[0] - 'A');
            }
        }
    }
    JS_SetPropertyStr(ctx, input, "key", key ? JS_NewString(ctx, key) : JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "text", text ? JS_NewString(ctx, text) : JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "rawText", text ? JS_NewString(ctx, text) : JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "keyCode", key_code ? JS_NewInt32(ctx, key_code) : JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "rawKeyCode", key_code ? JS_NewInt32(ctx, key_code) : JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "sym", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "alt", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "ctrl", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "command", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "altLatched", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "symLatched", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "ctrlLatched", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "commandLatched", JS_NewBool(ctx, 0));

    /* A software key is a key event for its recipient, not a tap in the
     * editor at the keyboard's screen coordinates. Keep hit/pressed so the
     * keyboard itself can update modifiers and feedback. */
    if (keyboard_hit) {
        JS_SetPropertyStr(ctx, touch, "active", JS_NewBool(ctx, 0));
        JS_SetPropertyStr(ctx, touch, "type", JS_UNDEFINED);
    }
    JS_FreeValue(ctx, touch);
    JS_FreeValue(ctx, swipe);
    JS_FreeValue(ctx, drag);
    JS_FreeValue(ctx, input);
}

static void set_env_input(JSContext *ctx, JSValueConst env_obj, const char *hit,
                          int touch_active, int touch_x, int touch_y) {
    set_env_input_kind(ctx, env_obj, hit, touch_active, touch_x, touch_y, "tap");
}

static void set_env_swipe_input(JSContext *ctx, JSValueConst env_obj, const char *dir,
                                int start_x, int start_y, int end_x, int end_y) {
    set_env_input(ctx, env_obj, NULL, 1, end_x, end_y);

    JSValue input = JS_GetPropertyStr(ctx, env_obj, "input");
    if (!JS_IsObject(input)) {
        JS_FreeValue(ctx, input);
        return;
    }
    JSValue touch = JS_GetPropertyStr(ctx, input, "touch");
    if (JS_IsObject(touch)) {
        JS_SetPropertyStr(ctx, touch, "type", JS_NewString(ctx, "swipe"));
        JS_SetPropertyStr(ctx, touch, "startX", JS_NewInt32(ctx, start_x));
        JS_SetPropertyStr(ctx, touch, "startY", JS_NewInt32(ctx, start_y));
    }
    JSValue swipe = JS_GetPropertyStr(ctx, input, "swipe");
    if (!JS_IsObject(swipe)) {
        JS_FreeValue(ctx, swipe);
        swipe = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, input, "swipe", JS_DupValue(ctx, swipe));
    }
    JS_SetPropertyStr(ctx, swipe, "active", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, swipe, "dir", JS_NewString(ctx, dir ? dir : ""));
    JS_SetPropertyStr(ctx, swipe, "startX", JS_NewInt32(ctx, start_x));
    JS_SetPropertyStr(ctx, swipe, "startY", JS_NewInt32(ctx, start_y));
    JS_SetPropertyStr(ctx, swipe, "x", JS_NewInt32(ctx, end_x));
    JS_SetPropertyStr(ctx, swipe, "y", JS_NewInt32(ctx, end_y));
    JS_SetPropertyStr(ctx, swipe, "dx", JS_NewInt32(ctx, end_x - start_x));
    JS_SetPropertyStr(ctx, swipe, "dy", JS_NewInt32(ctx, end_y - start_y));
    if (dir && strcmp(dir, "down") == 0) {
        JSValue rendered = JS_GetPropertyStr(ctx, env_obj, "_keyboardRendered");
        if (JS_ToBool(ctx, rendered)) {
            JS_SetPropertyStr(ctx, (JSValue)env_obj, "_keyboardSuppressed", JS_NewBool(ctx, 1));
            JS_SetPropertyStr(ctx, (JSValue)env_obj, "keyboardVisible", JS_NewBool(ctx, 0));
        }
        JS_FreeValue(ctx, rendered);
    }
    JS_FreeValue(ctx, swipe);
    JS_FreeValue(ctx, touch);
    JS_FreeValue(ctx, input);
}

static void set_env_drag_input(JSContext *ctx, JSValueConst env_obj,
                               int start_x, int start_y, int x, int y,
                               int active, int ended, const char *pressed) {
    JSValue input = JS_GetPropertyStr(ctx, env_obj, "input");
    if (!JS_IsObject(input)) {
        JS_FreeValue(ctx, input);
        return;
    }

    JSValue touch = JS_GetPropertyStr(ctx, input, "touch");
    if (!JS_IsObject(touch)) {
        JS_FreeValue(ctx, touch);
        touch = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, input, "touch", JS_DupValue(ctx, touch));
    }
    JSValue swipe = JS_GetPropertyStr(ctx, input, "swipe");
    if (!JS_IsObject(swipe)) {
        JS_FreeValue(ctx, swipe);
        swipe = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, input, "swipe", JS_DupValue(ctx, swipe));
    }
    JSValue drag = JS_GetPropertyStr(ctx, input, "drag");
    if (!JS_IsObject(drag)) {
        JS_FreeValue(ctx, drag);
        drag = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, input, "drag", JS_DupValue(ctx, drag));
    }

    JS_SetPropertyStr(ctx, touch, "active", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, touch, "down", JS_NewBool(ctx, active));
    JS_SetPropertyStr(ctx, touch, "type", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, touch, "x", JS_NewInt32(ctx, x));
    JS_SetPropertyStr(ctx, touch, "y", JS_NewInt32(ctx, y));
    JS_SetPropertyStr(ctx, touch, "downX", JS_NewInt32(ctx, start_x));
    JS_SetPropertyStr(ctx, touch, "downY", JS_NewInt32(ctx, start_y));
    JS_SetPropertyStr(ctx, swipe, "active", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, swipe, "dir", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, drag, "startX", JS_NewInt32(ctx, start_x));
    JS_SetPropertyStr(ctx, drag, "startY", JS_NewInt32(ctx, start_y));
    JS_SetPropertyStr(ctx, drag, "x", JS_NewInt32(ctx, x));
    JS_SetPropertyStr(ctx, drag, "y", JS_NewInt32(ctx, y));
    JS_SetPropertyStr(ctx, drag, "active", JS_NewBool(ctx, active));
    JS_SetPropertyStr(ctx, drag, "ended", JS_NewBool(ctx, ended));
    JS_SetPropertyStr(ctx, input, "hit", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "pressed", pressed && *pressed ? JS_NewString(ctx, pressed) : JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "events", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "key", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "text", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "rawText", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "keyCode", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "rawKeyCode", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "sym", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "alt", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "ctrl", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "command", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "altLatched", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "symLatched", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "ctrlLatched", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "commandLatched", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "_keyboardSuppressed", JS_NewBool(ctx, 0));

    JS_FreeValue(ctx, drag);
    JS_FreeValue(ctx, swipe);
    JS_FreeValue(ctx, touch);
    JS_FreeValue(ctx, input);
}

static void set_env_press_feedback_input(JSContext *ctx, JSValueConst env_obj,
                                         int x, int y, const char *pressed) {
    JSValue input = JS_GetPropertyStr(ctx, env_obj, "input");
    if (!JS_IsObject(input)) {
        JS_FreeValue(ctx, input);
        return;
    }

    JSValue touch = JS_GetPropertyStr(ctx, input, "touch");
    if (!JS_IsObject(touch)) {
        JS_FreeValue(ctx, touch);
        touch = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, input, "touch", JS_DupValue(ctx, touch));
    }
    JSValue swipe = JS_GetPropertyStr(ctx, input, "swipe");
    if (!JS_IsObject(swipe)) {
        JS_FreeValue(ctx, swipe);
        swipe = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, input, "swipe", JS_DupValue(ctx, swipe));
    }
    JSValue drag = JS_GetPropertyStr(ctx, input, "drag");
    if (!JS_IsObject(drag)) {
        JS_FreeValue(ctx, drag);
        drag = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, input, "drag", JS_DupValue(ctx, drag));
    }

    JS_SetPropertyStr(ctx, touch, "active", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, touch, "down", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, touch, "type", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, touch, "x", JS_NewInt32(ctx, x));
    JS_SetPropertyStr(ctx, touch, "y", JS_NewInt32(ctx, y));
    JS_SetPropertyStr(ctx, touch, "downX", JS_NewInt32(ctx, x));
    JS_SetPropertyStr(ctx, touch, "downY", JS_NewInt32(ctx, y));
    JS_SetPropertyStr(ctx, swipe, "active", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, swipe, "dir", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, drag, "startX", JS_NewInt32(ctx, x));
    JS_SetPropertyStr(ctx, drag, "startY", JS_NewInt32(ctx, y));
    JS_SetPropertyStr(ctx, drag, "x", JS_NewInt32(ctx, x));
    JS_SetPropertyStr(ctx, drag, "y", JS_NewInt32(ctx, y));
    JS_SetPropertyStr(ctx, drag, "active", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, drag, "ended", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "hit", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "pressed", pressed && *pressed ? JS_NewString(ctx, pressed) : JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "events", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "key", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "text", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "rawText", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "keyCode", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "rawKeyCode", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "sym", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "alt", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "ctrl", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "command", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "altLatched", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "symLatched", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "ctrlLatched", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "commandLatched", JS_NewBool(ctx, 0));

    JS_FreeValue(ctx, drag);
    JS_FreeValue(ctx, swipe);
    JS_FreeValue(ctx, touch);
    JS_FreeValue(ctx, input);
}

static void js_copy_prop(JSContext *ctx, JSValueConst dst, JSValueConst src, const char *name) {
    JS_SetPropertyStr(ctx, (JSValue)dst, name, JS_GetPropertyStr(ctx, src, name));
}

static JSValue js_copy_object_props(JSContext *ctx, JSValueConst src, const char **names) {
    JSValue out = JS_NewObject(ctx);
    if (!JS_IsObject(src)) {
        return out;
    }
    for (int i = 0; names[i]; i++) {
        js_copy_prop(ctx, out, src, names[i]);
    }
    return out;
}

static JSValue js_input_event_from_env(JSContext *ctx, JSValueConst env_obj,
                                       const char *kind) {
    static const char *top_props[] = {
        "hit", "pressed", "key", "text", "rawText", "keyCode", "rawKeyCode",
        "sym", "alt", "ctrl", "command",
        "altLatched", "symLatched", "ctrlLatched", "commandLatched", NULL
    };
    static const char *touch_props[] = {
        "active", "down", "type", "x", "y", "downX", "downY", "startX", "startY", NULL
    };
    static const char *swipe_props[] = {
        "active", "dir", "startX", "startY", "x", "y", "dx", "dy", NULL
    };
    static const char *drag_props[] = {
        "startX", "startY", "x", "y", "active", "ended", NULL
    };

    JSValue ev = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, ev, "kind", JS_NewString(ctx, kind && *kind ? kind : "input"));

    JSValue input = JS_GetPropertyStr(ctx, env_obj, "input");
    if (!JS_IsObject(input)) {
        JS_FreeValue(ctx, input);
        return ev;
    }

    for (int i = 0; top_props[i]; i++) {
        js_copy_prop(ctx, ev, input, top_props[i]);
    }

    JSValue touch = JS_GetPropertyStr(ctx, input, "touch");
    JS_SetPropertyStr(ctx, ev, "touch", js_copy_object_props(ctx, touch, touch_props));
    JS_FreeValue(ctx, touch);

    JSValue swipe = JS_GetPropertyStr(ctx, input, "swipe");
    JS_SetPropertyStr(ctx, ev, "swipe", js_copy_object_props(ctx, swipe, swipe_props));
    JS_FreeValue(ctx, swipe);

    JSValue drag = JS_GetPropertyStr(ctx, input, "drag");
    JS_SetPropertyStr(ctx, ev, "drag", js_copy_object_props(ctx, drag, drag_props));
    JS_FreeValue(ctx, drag);

    JS_FreeValue(ctx, input);
    return ev;
}

static JSValue js_input_events_array_from_env(JSContext *ctx, JSValueConst env_obj,
                                              const char *kind) {
    JSValue events = JS_NewArray(ctx);
    JS_SetPropertyUint32(ctx, events, 0, js_input_event_from_env(ctx, env_obj, kind));

    JSValue input = JS_GetPropertyStr(ctx, env_obj, "input");
    if (JS_IsObject(input)) {
        JS_SetPropertyStr(ctx, input, "events", JS_DupValue(ctx, events));
    }
    JS_FreeValue(ctx, input);
    return events;
}

static void input_batch_reset(InputEventBatch *batch) {
    if (!batch) return;
    batch->count = 0;
    batch->dropped = 0;
}

static QueuedInputEvent *input_batch_append(InputEventBatch *batch, const char *kind) {
    if (!batch) return NULL;
    if (batch->count >= INPUT_EVENT_BATCH_MAX) {
        batch->dropped++;
        return NULL;
    }
    QueuedInputEvent *ev = &batch->items[batch->count++];
    memset(ev, 0, sizeof(*ev));
    snprintf(ev->kind, sizeof(ev->kind), "%s", kind && *kind ? kind : "input");
    return ev;
}

static void input_event_set_target(QueuedInputEvent *ev, const GestureTarget *target) {
    if (!ev || !target || !target->owner_valid) return;
    snprintf(ev->owner, sizeof(ev->owner), "%s", target->owner);
    ev->owner_valid = 1;
}

static void input_batch_push_hit(InputEventBatch *batch, const char *hit,
                                 int touch_active, int x, int y, const char *touch_type,
                                 int trace_id, long long trace_start_ms, const char *trace_hit,
                                 const GestureTarget *target) {
    QueuedInputEvent *ev = input_batch_append(batch, touch_type && *touch_type ? touch_type : "tap");
    if (!ev) return;
    if (hit && *hit) snprintf(ev->hit, sizeof(ev->hit), "%s", hit);
    if (hit && *hit && touch_active) snprintf(ev->pressed, sizeof(ev->pressed), "%s", hit);
    snprintf(ev->touch_type, sizeof(ev->touch_type), "%s",
             touch_type && *touch_type ? touch_type : "tap");
    ev->touch_active = touch_active;
    ev->touch_x = x;
    ev->touch_y = y;
    ev->start_x = x;
    ev->start_y = y;
    ev->end_x = x;
    ev->end_y = y;
    ev->trace_id = trace_id;
    ev->trace_start_ms = trace_start_ms;
    if (trace_hit && *trace_hit) snprintf(ev->trace_hit, sizeof(ev->trace_hit), "%s", trace_hit);
    input_event_set_target(ev, target);
}

/* A press that is being revoked rather than committed. Carries the position it
 * started at (so a widget can tell which of several presses died) but no hit
 * and no pressed id -- there is nothing to activate. See touch_target_changed. */
static void input_batch_push_cancel(InputEventBatch *batch, int x, int y,
                                    const GestureTarget *target) {
    QueuedInputEvent *ev = input_batch_append(batch, "cancel");
    if (!ev) return;
    snprintf(ev->touch_type, sizeof(ev->touch_type), "cancel");
    ev->touch_active = 0;
    ev->touch_x = x;
    ev->touch_y = y;
    ev->start_x = x;
    ev->start_y = y;
    ev->end_x = x;
    ev->end_y = y;
    input_event_set_target(ev, target);
}

static void input_batch_push_swipe(InputEventBatch *batch, const char *dir,
                                   int start_x, int start_y, int end_x, int end_y,
                                   const GestureTarget *target) {
    QueuedInputEvent *ev = input_batch_append(batch, "swipe");
    if (!ev) return;
    snprintf(ev->swipe_dir, sizeof(ev->swipe_dir), "%s", dir && *dir ? dir : "");
    ev->touch_active = 1;
    ev->touch_x = end_x;
    ev->touch_y = end_y;
    ev->start_x = start_x;
    ev->start_y = start_y;
    ev->end_x = end_x;
    ev->end_y = end_y;
    input_event_set_target(ev, target);
}

static void input_batch_push_drag(InputEventBatch *batch, int start_x, int start_y,
                                  int x, int y, int active, int ended,
                                  const char *pressed, const GestureTarget *target) {
    QueuedInputEvent *ev = input_batch_append(batch, ended ? "dragend" : "drag");
    if (!ev) return;
    if (pressed && *pressed) snprintf(ev->pressed, sizeof(ev->pressed), "%s", pressed);
    ev->touch_x = x;
    ev->touch_y = y;
    ev->start_x = start_x;
    ev->start_y = start_y;
    ev->end_x = x;
    ev->end_y = y;
    ev->drag_active = active;
    ev->drag_ended = ended;
    input_event_set_target(ev, target);
}

static void set_env_input_from_event(JSContext *ctx, JSValueConst env_obj,
                                     const QueuedInputEvent *ev) {
    if (!ev) {
        set_env_input(ctx, env_obj, NULL, 0, 0, 0);
        return;
    }
    if (strcmp(ev->kind, "swipe") == 0) {
        set_env_swipe_input(ctx, env_obj, ev->swipe_dir,
                            ev->start_x, ev->start_y, ev->end_x, ev->end_y);
    } else if (strcmp(ev->kind, "drag") == 0 || strcmp(ev->kind, "dragend") == 0) {
        set_env_drag_input(ctx, env_obj, ev->start_x, ev->start_y, ev->end_x, ev->end_y,
                           ev->drag_active, ev->drag_ended,
                           ev->pressed[0] ? ev->pressed : NULL);
    } else {
        set_env_input_kind(ctx, env_obj, ev->hit[0] ? ev->hit : NULL,
                           ev->touch_active, ev->touch_x, ev->touch_y,
                           ev->touch_type[0] ? ev->touch_type : ev->kind);
    }
}

static JSValue js_input_events_array_from_batch(JSContext *ctx, JSValueConst env_obj,
                                                const InputEventBatch *batch) {
    JSValue events = JS_NewArray(ctx);
    if (!batch) {
        return events;
    }
    for (int i = 0; i < batch->count; i++) {
        set_env_input_from_event(ctx, env_obj, &batch->items[i]);
        JS_SetPropertyUint32(ctx, events, (uint32_t)i,
                             js_input_event_from_env(ctx, env_obj, batch->items[i].kind));
    }

    JSValue input = JS_GetPropertyStr(ctx, env_obj, "input");
    if (JS_IsObject(input)) {
        JS_SetPropertyStr(ctx, input, "events", JS_DupValue(ctx, events));
    }
    JS_FreeValue(ctx, input);
    return events;
}

static JSValue js_env_false(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    (void)argc;
    (void)argv;
    return JS_NewBool(ctx, 0);
}

static int str_starts_with(const char *s, const char *prefix) {
    size_t n = strlen(prefix);
    return s && strncmp(s, prefix, n) == 0;
}

static char *resolve_env_fs_path(Runner *r, const char *arg, int prefer_existing) {
    if (!arg || !*arg) {
        return NULL;
    }

    const char *root = (r && r->module_root && *r->module_root) ? r->module_root : ".";
    const char *android_vibe_root = "/sdcard/berry-os/vibe";
    const char *android_vibe_data = "/sdcard/berry-os/vibe/data";

    /* --data-root points VIBE_DATA somewhere else so a widget can be reviewed
     * against fixture data. Most data-driven apps ship no data in the repo, so
     * a plain render only ever exercises their empty state. */
    if (r && r->data_root && *r->data_root) {
        if (strcmp(arg, android_vibe_data) == 0) {
            return xstrdup(r->data_root);
        }
        if (str_starts_with(arg, "/sdcard/berry-os/vibe/data/")) {
            return join_path(r->data_root, arg + strlen("/sdcard/berry-os/vibe/data/"));
        }
    }

    if (strcmp(arg, android_vibe_data) == 0) {
        return join_path(root, "data");
    }
    if (str_starts_with(arg, "/sdcard/berry-os/vibe/data/")) {
        char *data_root = join_path(root, "data");
        char *out = join_path(data_root, arg + strlen("/sdcard/berry-os/vibe/data/"));
        free(data_root);
        return out;
    }
    if (strcmp(arg, android_vibe_root) == 0) {
        return xstrdup(root);
    }
    if (str_starts_with(arg, "/sdcard/berry-os/vibe/")) {
        return join_path(root, arg + strlen("/sdcard/berry-os/vibe/"));
    }
    if (str_starts_with(arg, "/sdcard/berry-os/")) {
        return join_path("/mnt/us", arg + strlen("/sdcard/berry-os/"));
    }
    if (arg[0] == '/') {
        return xstrdup(arg);
    }

    /* Relative paths are the common case for data-driven widgets
     * (env.fs.read('summary/...')), so --data-root has to cover them too. */
    if (r && r->data_root && *r->data_root) {
        char *fixture = join_path(r->data_root, arg);
        if (!prefer_existing || path_exists(fixture)) {
            return fixture;
        }
        free(fixture);
    }

    char *data_root = join_path(root, "data");
    char *candidate = join_path(data_root, arg);
    free(data_root);
    if (!prefer_existing || path_exists(candidate)) {
        return candidate;
    }
    free(candidate);

    candidate = join_path(root, arg);
    if (path_exists(candidate)) {
        return candidate;
    }
    free(candidate);

    data_root = join_path(root, "data");
    candidate = join_path(data_root, arg);
    free(data_root);
    return candidate;
}

static int path_has_parent_ref(const char *path) {
    if (!path) {
        return 1;
    }
    const char *p = path;
    while (*p) {
        while (*p == '/') {
            p++;
        }
        const char *start = p;
        while (*p && *p != '/') {
            p++;
        }
        if ((size_t)(p - start) == 2 && start[0] == '.' && start[1] == '.') {
            return 1;
        }
    }
    return 0;
}

static char *resolve_env_fs_write_path(Runner *r, const char *arg) {
    if (!arg || !*arg || path_has_parent_ref(arg)) {
        return NULL;
    }

    const char *root = (r && r->module_root && *r->module_root) ? r->module_root : ".";
    const char *android_vibe_data = "/sdcard/berry-os/vibe/data";
    char *data_root = join_path(root, "data");
#ifdef BERRRY_IOS
    /* iOS bundles are read-only; the embedding host owns writable storage. */
    if (r && r->data_root) { free(data_root); data_root = xstrdup(r->data_root); }
#endif
    char *out = NULL;

    if (strcmp(arg, android_vibe_data) == 0) {
        out = xstrdup(data_root);
    } else if (str_starts_with(arg, "/sdcard/berry-os/vibe/data/")) {
        out = join_path(data_root, arg + strlen("/sdcard/berry-os/vibe/data/"));
    } else if (str_starts_with(arg, "/mnt/us/extensions/berrry-os/data/")) {
        out = join_path(data_root, arg + strlen("/mnt/us/extensions/berrry-os/data/"));
    } else if (arg[0] != '/') {
        out = join_path(data_root, arg);
    }

    free(data_root);
    return out;
}

static void ensure_parent_dir(const char *path) {
    if (!path || !*path) {
        return;
    }
    char tmp[1024];
    snprintf(tmp, sizeof(tmp), "%s", path);
    char *slash = strrchr(tmp, '/');
    if (!slash || slash == tmp) {
        return;
    }
    *slash = '\0';
    for (char *p = tmp + 1; *p; p++) {
        if (*p == '/') {
            *p = '\0';
            (void)mkdir(tmp, 0755);
            *p = '/';
        }
    }
    (void)mkdir(tmp, 0755);
}

static int fsync_parent_dir(const char *path) {
    char *dir = dirname_dup(path);
    int fd = open(dir, O_RDONLY);
    free(dir);
    if (fd < 0) {
        return 0;
    }
    (void)fsync(fd);
    close(fd);
    return 0;
}

static int write_file_atomic(const char *path, const char *data, size_t len, int trailing_newline) {
    if (!path || !*path || !data) {
        return -1;
    }
    ensure_parent_dir(path);

    char tmp[1200];
    if (snprintf(tmp, sizeof(tmp), "%s.tmp.%ld", path, (long)getpid()) >= (int)sizeof(tmp)) {
        errno = ENAMETOOLONG;
        return -1;
    }

    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd < 0) {
        return -1;
    }

    int ok = 1;
    size_t off = 0;
    while (off < len) {
        ssize_t n = write(fd, data + off, len - off);
        if (n < 0) {
            if (errno == EINTR) {
                continue;
            }
            ok = 0;
            break;
        }
        if (n == 0) {
            ok = 0;
            break;
        }
        off += (size_t)n;
    }
    if (ok && trailing_newline) {
        const char nl = '\n';
        int wrote_newline = 0;
        while (!wrote_newline) {
            ssize_t n = write(fd, &nl, 1);
            if (n == 1) {
                wrote_newline = 1;
                break;
            }
            if (n == 0) {
                ok = 0;
                break;
            }
            if (errno == EINTR) {
                continue;
            }
            ok = 0;
            break;
        }
    }
    if (ok && fsync(fd) != 0) {
        ok = 0;
    }
    if (close(fd) != 0) {
        ok = 0;
    }
    if (!ok) {
        unlink(tmp);
        return -1;
    }
    if (rename(tmp, path) != 0) {
        int saved = errno;
        unlink(tmp);
        errno = saved;
        return -1;
    }
    (void)fsync_parent_dir(path);
    return 0;
}

static char *state_sidecar_path(const char *state_path, const char *suffix) {
    if (!state_path || !*state_path || !suffix || !*suffix) {
        return NULL;
    }
    size_t path_len = strlen(state_path);
    size_t suffix_len = strlen(suffix);
    size_t base_len = path_len;
    if (path_len > 5 && strcmp(state_path + path_len - 5, ".json") == 0) {
        base_len = path_len - 5;
    }
    char *out = (char *)malloc(base_len + suffix_len + 1);
    if (!out) {
        die("out of memory");
    }
    memcpy(out, state_path, base_len);
    memcpy(out + base_len, suffix, suffix_len + 1);
    return out;
}

static char *child_state_path_for_state(const char *state_path) {
    return state_sidecar_path(state_path, ".children.json");
}

static char *route_session_path_for_state(const char *state_path) {
    return state_sidecar_path(state_path, ".routes.json");
}

static size_t utf8_trim_end(const unsigned char *buf, size_t len) {
    if (len == 0) {
        return 0;
    }

    size_t i = len - 1;
    while (i > 0 && (buf[i] & 0xc0) == 0x80) {
        i--;
    }

    unsigned char lead = buf[i];
    size_t need = 1;
    if (lead < 0x80) {
        need = 1;
    } else if ((lead & 0xe0) == 0xc0) {
        need = 2;
    } else if ((lead & 0xf0) == 0xe0) {
        need = 3;
    } else if ((lead & 0xf8) == 0xf0) {
        need = 4;
    } else {
        return i;
    }
    return len - i >= need ? len : i;
}

static JSValue js_env_fs_read(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) {
        return JS_NULL;
    }
    Runner *r = runner(ctx);
    const char *arg = JS_ToCString(ctx, argv[0]);
    if (!arg) {
        return JS_NULL;
    }
    char *path = resolve_env_fs_path(r, arg, 1);
    JS_FreeCString(ctx, arg);
    if (!path || !file_exists(path)) {
        free(path);
        return JS_NULL;
    }

    size_t len = 0;
    char *src = read_file(path, &len);
    free(path);
    if (!src) {
        return JS_NULL;
    }
    JSValue out = JS_NewStringLen(ctx, src, len);
    free(src);
    return out;
}

static JSValue js_env_fs_read_head(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 2) {
        return JS_NULL;
    }
    Runner *r = runner(ctx);
    const char *arg = JS_ToCString(ctx, argv[0]);
    if (!arg) {
        return JS_NULL;
    }
    int max_bytes = js_int_arg(ctx, argv, 1, 0);
    if (max_bytes <= 0) {
        JS_FreeCString(ctx, arg);
        return JS_NULL;
    }
    if (max_bytes > 1024 * 1024) {
        max_bytes = 1024 * 1024;
    }

    char *path = resolve_env_fs_path(r, arg, 1);
    JS_FreeCString(ctx, arg);
    if (!path || !file_exists(path)) {
        free(path);
        return JS_NULL;
    }

    FILE *f = fopen(path, "rb");
    free(path);
    if (!f) {
        return JS_NULL;
    }
    char *buf = (char *)malloc((size_t)max_bytes + 1);
    if (!buf) {
        fclose(f);
        return JS_NULL;
    }
    size_t got = fread(buf, 1, (size_t)max_bytes, f);
    fclose(f);
    got = utf8_trim_end((const unsigned char *)buf, got);
    buf[got] = '\0';
    JSValue out = JS_NewStringLen(ctx, buf, got);
    free(buf);
    return out;
}

static JSValue js_env_fs_read_tail(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 2) {
        return JS_NULL;
    }
    Runner *r = runner(ctx);
    const char *arg = JS_ToCString(ctx, argv[0]);
    if (!arg) {
        return JS_NULL;
    }
    int max_bytes = js_int_arg(ctx, argv, 1, 0);
    if (max_bytes <= 0) {
        JS_FreeCString(ctx, arg);
        return JS_NULL;
    }
    if (max_bytes > 1024 * 1024) {
        max_bytes = 1024 * 1024;
    }

    char *path = resolve_env_fs_path(r, arg, 1);
    JS_FreeCString(ctx, arg);
    if (!path || !file_exists(path)) {
        free(path);
        return JS_NULL;
    }

    FILE *f = fopen(path, "rb");
    free(path);
    if (!f) {
        return JS_NULL;
    }
    if (fseek(f, 0, SEEK_END) != 0) {
        fclose(f);
        return JS_NULL;
    }
    long size = ftell(f);
    if (size < 0) {
        fclose(f);
        return JS_NULL;
    }
    long read_n = size < max_bytes ? size : max_bytes;
    if (fseek(f, size - read_n, SEEK_SET) != 0) {
        fclose(f);
        return JS_NULL;
    }

    char *buf = (char *)malloc((size_t)read_n + 1);
    if (!buf) {
        fclose(f);
        return JS_NULL;
    }
    size_t got = fread(buf, 1, (size_t)read_n, f);
    fclose(f);
    buf[got] = '\0';

    char *startp = buf;
    if (read_n < size) {
        while (got > 0 && (((unsigned char)*startp) & 0xc0) == 0x80) {
            startp++;
            got--;
        }
    }
    JSValue out = JS_NewStringLen(ctx, startp, got);
    free(buf);
    return out;
}

static JSValue js_env_fs_stat(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) {
        return JS_NULL;
    }
    Runner *r = runner(ctx);
    const char *arg = JS_ToCString(ctx, argv[0]);
    if (!arg) {
        return JS_NULL;
    }
    char *path = resolve_env_fs_path(r, arg, 1);
    JS_FreeCString(ctx, arg);
    if (!path) {
        return JS_NULL;
    }

    struct stat st;
    if (stat(path, &st) != 0) {
        free(path);
        return JS_NULL;
    }
    free(path);

    JSValue obj = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, obj, "size", JS_NewFloat64(ctx, (double)st.st_size));
    JS_SetPropertyStr(ctx, obj, "mtime", JS_NewFloat64(ctx, (double)st.st_mtime * 1000.0));
    JS_SetPropertyStr(ctx, obj, "isDir", JS_NewBool(ctx, S_ISDIR(st.st_mode)));
    JS_SetPropertyStr(ctx, obj, "isFile", JS_NewBool(ctx, S_ISREG(st.st_mode)));
    return obj;
}

static JSValue js_env_fs_read_dir(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) {
        return JS_NULL;
    }
    Runner *r = runner(ctx);
    const char *arg = JS_ToCString(ctx, argv[0]);
    if (!arg) {
        return JS_NULL;
    }
    char *path = resolve_env_fs_path(r, arg, 1);
    JS_FreeCString(ctx, arg);
    if (!path) {
        return JS_NULL;
    }

    DIR *d = opendir(path);
    free(path);
    if (!d) {
        return JS_NULL;
    }

    JSValue arr = JS_NewArray(ctx);
    uint32_t count = 0;
    struct dirent *ent;
    while ((ent = readdir(d)) != NULL) {
        if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) {
            continue;
        }
        JS_SetPropertyUint32(ctx, arr, count++, JS_NewString(ctx, ent->d_name));
    }
    closedir(d);
    return arr;
}

static JSValue js_env_fs_read_dir_stat(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) {
        return JS_NULL;
    }
    Runner *r = runner(ctx);
    const char *arg = JS_ToCString(ctx, argv[0]);
    if (!arg) {
        return JS_NULL;
    }
    char *dirpath = resolve_env_fs_path(r, arg, 1);
    JS_FreeCString(ctx, arg);
    if (!dirpath) {
        return JS_NULL;
    }

    DIR *d = opendir(dirpath);
    if (!d) {
        free(dirpath);
        return JS_NULL;
    }

    JSValue arr = JS_NewArray(ctx);
    uint32_t count = 0;
    struct dirent *ent;
    while ((ent = readdir(d)) != NULL) {
        if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) {
            continue;
        }

        char *full = join_path(dirpath, ent->d_name);
        struct stat st;
        memset(&st, 0, sizeof(st));
        int ok = stat(full, &st) == 0;
        free(full);

        JSValue obj = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, obj, "name", JS_NewString(ctx, ent->d_name));
        JS_SetPropertyStr(ctx, obj, "size", JS_NewFloat64(ctx, ok ? (double)st.st_size : 0.0));
        JS_SetPropertyStr(ctx, obj, "mtime", JS_NewFloat64(ctx, ok ? (double)st.st_mtime * 1000.0 : 0.0));
        JS_SetPropertyStr(ctx, obj, "isDir", JS_NewBool(ctx, ok && S_ISDIR(st.st_mode)));
        JS_SetPropertyStr(ctx, obj, "isFile", JS_NewBool(ctx, ok && S_ISREG(st.st_mode)));
        JS_SetPropertyUint32(ctx, arr, count++, obj);
    }
    closedir(d);
    free(dirpath);
    return arr;
}

static JSValue js_env_fs_write(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 2) {
        return JS_NewBool(ctx, 0);
    }
    Runner *r = runner(ctx);
    const char *arg = JS_ToCString(ctx, argv[0]);
    if (!arg) {
        return JS_NewBool(ctx, 0);
    }
    char *path = resolve_env_fs_write_path(r, arg);
    JS_FreeCString(ctx, arg);
    if (!path) {
        return JS_NewBool(ctx, 0);
    }

    size_t len = 0;
    const char *data = JS_ToCStringLen(ctx, &len, argv[1]);
    if (!data) {
        free(path);
        return JS_NewBool(ctx, 0);
    }
    ensure_parent_dir(path);
    FILE *f = fopen(path, "wb");
    int ok = 0;
    if (f) {
        ok = fwrite(data, 1, len, f) == len;
        ok = fclose(f) == 0 && ok;
    }
    JS_FreeCString(ctx, data);
    free(path);
    return JS_NewBool(ctx, ok);
}

static JSValue js_env_fs_write_bytes(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 2) {
        return JS_NewInt32(ctx, -1);
    }
    Runner *r = runner(ctx);
    const char *arg = JS_ToCString(ctx, argv[0]);
    if (!arg) {
        return JS_NewInt32(ctx, -1);
    }
    char *path = resolve_env_fs_write_path(r, arg);
    JS_FreeCString(ctx, arg);
    if (!path) {
        return JS_NewInt32(ctx, -1);
    }

    size_t offset = 0;
    size_t len = 0;
    size_t bpe = 0;
    size_t buffer_size = 0;
    JSValue array_buffer = JS_GetTypedArrayBuffer(ctx, argv[1], &offset, &len, &bpe);
    if (JS_IsException(array_buffer)) {
        JSValue ex = JS_GetException(ctx);
        JS_FreeValue(ctx, ex);
        free(path);
        return JS_NewInt32(ctx, -1);
    }
    uint8_t *base = JS_GetArrayBuffer(ctx, &buffer_size, array_buffer);
    if (!base || offset > buffer_size || len > buffer_size - offset) {
        JSValue ex = JS_GetException(ctx);
        JS_FreeValue(ctx, ex);
        JS_FreeValue(ctx, array_buffer);
        free(path);
        return JS_NewInt32(ctx, -1);
    }

    ensure_parent_dir(path);
    FILE *f = fopen(path, "wb");
    int wrote = -1;
    if (f) {
        size_t n = fwrite(base + offset, 1, len, f);
        if (fclose(f) == 0 && n == len && n <= (size_t)INT32_MAX) {
            wrote = (int)n;
        }
    }
    JS_FreeValue(ctx, array_buffer);
    free(path);
    return JS_NewInt32(ctx, wrote);
}

static JSValue js_env_fs_unlink(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) {
        return JS_NewBool(ctx, 0);
    }
    Runner *r = runner(ctx);
    const char *arg = JS_ToCString(ctx, argv[0]);
    if (!arg) {
        return JS_NewBool(ctx, 0);
    }
    char *path = resolve_env_fs_write_path(r, arg);
    JS_FreeCString(ctx, arg);
    if (!path) {
        return JS_NewBool(ctx, 0);
    }
    int ok = unlink(path) == 0;
    free(path);
    return JS_NewBool(ctx, ok);
}

static JSValue js_env_file_exists(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) {
        return JS_NewBool(ctx, 0);
    }
    Runner *r = runner(ctx);
    const char *arg = JS_ToCString(ctx, argv[0]);
    if (!arg) {
        return JS_NewBool(ctx, 0);
    }
    char *path = resolve_env_fs_path(r, arg, 1);
    JS_FreeCString(ctx, arg);
    int ok = path_exists(path);
    free(path);
    return JS_NewBool(ctx, ok);
}

static JSValue js_env_store(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv, int magic) {
    const char *props[] = { "_cache", "_cacheShared", "_scratch" };
    const char *prop = props[magic >= 0 && magic < 3 ? magic : 0];
    if (argc < 1) {
        return JS_UNDEFINED;
    }
    const char *key = JS_ToCString(ctx, argv[0]);
    if (!key || !*key) {
        if (key) JS_FreeCString(ctx, key);
        return JS_UNDEFINED;
    }

    JSValue store = JS_GetPropertyStr(ctx, this_val, prop);
    if (!JS_IsObject(store)) {
        JS_FreeValue(ctx, store);
        store = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, (JSValue)this_val, prop, JS_DupValue(ctx, store));
    }

    JSValue out;
    if (argc >= 2) {
        JS_SetPropertyStr(ctx, store, key, JS_DupValue(ctx, argv[1]));
        out = JS_DupValue(ctx, argv[1]);
    } else {
        out = JS_GetPropertyStr(ctx, store, key);
    }

    JS_FreeValue(ctx, store);
    JS_FreeCString(ctx, key);
    return out;
}

static int term_id_from_args(JSContext *ctx, int argc, JSValueConst *argv, int index) {
    if (argc > index) {
        int32_t id = 0;
        JS_ToInt32(ctx, &id, argv[index]);
        if (id >= 0 && id < MAX_TERMINALS) return (int)id;
    }
    return 0;
}

static KindleTerminal *term_from_args(JSContext *ctx, int argc, JSValueConst *argv, int index) {
    Runner *r = runner(ctx);
    if (!r || !r->terminals) return NULL;
    int id = term_id_from_args(ctx, argc, argv, index);
    return &r->terminals[id];
}

static JSValue js_env_term_start(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    const char *shell = argc > 0 ? JS_ToCString(ctx, argv[0]) : NULL;
    char shell_log[256];
    snprintf(shell_log, sizeof(shell_log), "%s", shell ? shell : "(default)");
    KindleTerminal *t = term_from_args(ctx, argc, argv, 1);
    int ok = term_start(t, shell) == 0;
    if (shell) JS_FreeCString(ctx, shell);
    printf("term_start id=%d ok=%d pid=%ld shell=%s\n",
           term_id_from_args(ctx, argc, argv, 1), ok ? 1 : 0, (long)t->child_pid,
           shell_log);
    return JS_NewBool(ctx, ok);
}

#ifdef BERRRY_IOS
static JSValue js_env_term_execute(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1 || !JS_IsArray(ctx, argv[0])) return JS_ThrowTypeError(ctx, "termExecute requires argv");
    KindleTerminal *t = term_from_args(ctx, argc, argv, 1);
    JSValue encoded = JS_JSONStringify(ctx, argv[0], JS_UNDEFINED, JS_UNDEFINED);
    if (JS_IsException(encoded)) return encoded;
    const char *json = JS_ToCString(ctx, encoded);
    extern int berrry_ios_term_execute(int fd, const char *json);
    int ok = json && t && t->master_fd >= 0 ? berrry_ios_term_execute(t->master_fd, json) : 0;
    JS_FreeCString(ctx, json); JS_FreeValue(ctx, encoded);
    return JS_NewBool(ctx, ok);
}
#endif

static JSValue js_env_term_write(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_UNDEFINED;
    Runner *r = runner(ctx);
    KindleTerminal *t = term_from_args(ctx, argc, argv, 1);
    size_t len = 0;
    const char *data = JS_ToCStringLen(ctx, &len, argv[0]);
    if (data) {
        int tab_id = term_id_from_args(ctx, argc, argv, 1);
        char hex[32];
        hex_preview(data, len, hex, sizeof(hex));
        if (r && r->key_trace_active_id > 0) {
            r->key_trace_write_id = r->key_trace_active_id;
            r->key_trace_write_start_ms = r->key_trace_active_start_ms;
            snprintf(r->key_trace_write_hit, sizeof(r->key_trace_write_hit), "%s",
                     r->key_trace_active_hit);
            printf("key_trace id=%d phase=term_write tab=%d len=%zu hex=%s dt=%lld\n",
                   r->key_trace_active_id, tab_id, len, hex,
                   monotonic_ms() - r->key_trace_active_start_ms);
        } else {
            printf("term_write tab=%d len=%zu hex=%s\n", tab_id, len, hex);
        }
        fflush(stdout);
        int accepted = term_write_bytes(t, data, len);
        JS_FreeCString(ctx, data);
#ifdef BERRRY_IOS
        return JS_NewBool(ctx, accepted);
#else
        (void)accepted;
#endif
    }
    return JS_UNDEFINED;
}

static JSValue js_env_term_paste(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    KindleTerminal *t = term_from_args(ctx, argc, argv, 1);
    if (!t || !t->bracketed_paste_mode) return js_env_term_write(ctx, this_val, argc, argv);
    if (argc < 1) return JS_UNDEFINED;
    size_t length = 0;
    const char *text = JS_ToCStringLen(ctx, &length, argv[0]);
    if (!text) return JS_EXCEPTION;
    if (!length) { JS_FreeCString(ctx, text); return JS_TRUE; }
    if (length > SIZE_MAX - 12) { JS_FreeCString(ctx, text); return JS_ThrowOutOfMemory(ctx); }
    char *framed = malloc(length + 12);
    if (!framed) { JS_FreeCString(ctx, text); return JS_ThrowOutOfMemory(ctx); }
    memcpy(framed, "\x1b[200~", 6);
    memcpy(framed + 6, text, length);
    memcpy(framed + 6 + length, "\x1b[201~", 6);
    // One write keeps both markers and contents atomic in the iOS input queue.
#ifdef BERRRY_IOS
    extern int berrry_ios_term_paste(int fd, const char *bytes, size_t length);
    int accepted = berrry_ios_term_paste(t->master_fd, framed, length + 12);
#else
    int accepted = term_write_bytes(t, framed, length + 12);
#endif
    free(framed); JS_FreeCString(ctx, text);
    t->scroll_offset = 0;
    return JS_NewBool(ctx, accepted);
}

static JSValue js_env_term_key(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_UNDEFINED;
    KindleTerminal *t = term_from_args(ctx, argc, argv, 1);
    const char *name = JS_ToCString(ctx, argv[0]);
    if (name) {
        term_send_key(t, name);
        JS_FreeCString(ctx, name);
    }
    return JS_UNDEFINED;
}

static JSValue js_env_term_ctrl(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_UNDEFINED;
    KindleTerminal *t = term_from_args(ctx, argc, argv, 1);
    const char *name = JS_ToCString(ctx, argv[0]);
    if (name && name[0]) {
        term_send_ctrl(t, name[0]);
    }
    if (name) JS_FreeCString(ctx, name);
    return JS_UNDEFINED;
}

static JSValue js_env_term_alive(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    KindleTerminal *t = term_from_args(ctx, argc, argv, 0);
    return JS_NewBool(ctx, term_alive(t));
}

static JSValue js_env_term_kill(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    KindleTerminal *t = term_from_args(ctx, argc, argv, 0);
    term_destroy(t);
    return JS_UNDEFINED;
}

static JSValue js_env_term_scroll(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_UNDEFINED;
    KindleTerminal *t = term_from_args(ctx, argc, argv, 1);
    int32_t lines = 0;
    JS_ToInt32(ctx, &lines, argv[0]);
    if (lines > 0) term_scroll_up(t, lines);
    else if (lines < 0) term_scroll_down(t, -lines);
    return JS_UNDEFINED;
}

static JSValue js_env_term_resize(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 2) return JS_UNDEFINED;
    int32_t cols = 0;
    int32_t rows = 0;
    JS_ToInt32(ctx, &cols, argv[0]);
    JS_ToInt32(ctx, &rows, argv[1]);
    KindleTerminal *t = term_from_args(ctx, argc, argv, 2);
    term_resize(t, cols, rows);
    return JS_UNDEFINED;
}

static uint32_t term_display_codepoint(uint32_t cp) {
    if (cp >= 0x2500 && cp <= 0x257f) {
        switch (cp) {
            case 0x2500: case 0x2501: case 0x2550:
                return '-';
            case 0x2502: case 0x2503: case 0x2551:
                return '|';
            default:
                return '+';
        }
    }
    if (cp >= 0x2580 && cp <= 0x259f) return '#';
    return cp ? cp : ' ';
}

static int term_append_utf8(char *buf, int pos, size_t cap, uint32_t cp) {
    cp = term_display_codepoint(cp);
    if (cp < 0x80) {
        if ((size_t)pos + 1 >= cap) return pos;
        buf[pos++] = (char)cp;
    } else if (cp < 0x800) {
        if ((size_t)pos + 2 >= cap) return pos;
        buf[pos++] = (char)(0xc0 | (cp >> 6));
        buf[pos++] = (char)(0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
        if ((size_t)pos + 3 >= cap) return pos;
        buf[pos++] = (char)(0xe0 | (cp >> 12));
        buf[pos++] = (char)(0x80 | ((cp >> 6) & 0x3f));
        buf[pos++] = (char)(0x80 | (cp & 0x3f));
    } else {
        if ((size_t)pos + 4 >= cap) return pos;
        buf[pos++] = (char)(0xf0 | (cp >> 18));
        buf[pos++] = (char)(0x80 | ((cp >> 12) & 0x3f));
        buf[pos++] = (char)(0x80 | ((cp >> 6) & 0x3f));
        buf[pos++] = (char)(0x80 | (cp & 0x3f));
    }
    return pos;
}

static JSValue term_line_to_js(JSContext *ctx, const TermCell row[TERM_MAX_COLS], int cols, int copy_text) {
    char line[TERM_MAX_COLS * 4 + 1];
    int pos = 0;
    int last_non_space = 0;
    for (int c = 0; c < cols; c++) {
        if (copy_text && (row[c].flags & CELL_CONTINUATION)) continue;
        uint32_t cp = row[c].ch ? row[c].ch : ' ';
        int next = term_append_utf8(line, pos, sizeof(line), cp);
        if (next == pos) break;
        pos = next;
        if (cp != ' ') last_non_space = pos;
    }
    if (copy_text == 2) last_non_space = pos; // Spaces at a soft wrap belong to the logical line.
    line[last_non_space] = '\0';
    return JS_NewStringLen(ctx, line, (size_t)last_non_space);
}

/* Plain-text snapshot of retained primary history plus live rows. Alternate
 * screens copy only their own rows. Only explicit row breaks are preserved. */
static JSValue term_text_to_js(JSContext *ctx, KindleTerminal *t) {
    int history = t->using_alt_screen ? 0 : (t->history_count < TERM_HISTORY_ROWS ? t->history_count : TERM_HISTORY_ROWS);
    size_t capacity = (size_t)(history + t->rows) * (TERM_MAX_COLS * 4 + 1) + 1;
    char *text = malloc(capacity);
    if (!text) return JS_ThrowOutOfMemory(ctx);
    size_t used = 0;
    for (int r = 0; r < history + t->rows; r++) {
        const TermCell *row = r < history ? t->history[(t->history_count - history + r) % TERM_HISTORY_ROWS] : t->cells[r - history];
        int slot = (t->history_count - history + r) % TERM_HISTORY_ROWS;
        int wrapped = r < history ? t->history_wrapped[slot] : t->row_wrapped[r - history];
        int cols = r < history ? t->history_cols[slot] : t->cols;
        if (wrapped && wrapped < cols) cols = wrapped;
        JSValue line = term_line_to_js(ctx, row, cols, wrapped ? 2 : 1);
        size_t length = 0;
        const char *bytes = JS_ToCStringLen(ctx, &length, line);
        if (!bytes) { JS_FreeValue(ctx, line); free(text); return JS_EXCEPTION; }
        memcpy(text + used, bytes, length); used += length;
        if (!wrapped) text[used++] = '\n';
        JS_FreeCString(ctx, bytes); JS_FreeValue(ctx, line);
    }
    while (used && text[used - 1] == '\n') used--;
    JSValue result = JS_NewStringLen(ctx, text, used);
    free(text);
    return result;
}

static JSValue js_env_term_get_lines(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    KindleTerminal *t = term_from_args(ctx, argc, argv, 0);
    term_read_pending(t);

    JSValue lines = JS_NewArray(ctx);
    JSValue attrs = JS_NewArray(ctx);
    int scroll = t->scroll_offset;
    int history_available = t->history_count < TERM_HISTORY_ROWS ? t->history_count : TERM_HISTORY_ROWS;
    if (scroll > history_available) scroll = history_available;

    for (int r = 0; r < t->rows; r++) {
        const TermCell *row = NULL;
        if (scroll > 0 && r < scroll) {
            int logical = t->history_count - scroll + r;
            if (logical >= 0) {
                row = t->history[logical % TERM_HISTORY_ROWS];
            }
        } else {
            int live_row = r - scroll;
            if (live_row >= 0 && live_row < t->rows) {
                row = t->cells[live_row];
            }
        }
        TermCell blank[TERM_MAX_COLS];
        if (!row) {
            for (int c = 0; c < TERM_MAX_COLS; c++) {
                blank[c].ch = ' ';
                blank[c].attr = 0;
                blank[c].flags = 0;
            }
            row = blank;
        }
        JS_SetPropertyUint32(ctx, lines, (uint32_t)r, term_line_to_js(ctx, row, t->cols, 0));
        int has_attrs = 0;
        for (int c = 0; c < t->cols; c++) {
            if (row[c].attr) {
                has_attrs = 1;
                break;
            }
        }
        if (has_attrs) {
            JSValue row_attrs = JS_NewArray(ctx);
            for (int c = 0; c < t->cols; c++) {
                JS_SetPropertyUint32(ctx, row_attrs, (uint32_t)c, JS_NewInt32(ctx, row[c].attr));
            }
            JS_SetPropertyUint32(ctx, attrs, (uint32_t)r, row_attrs);
        } else {
            JS_SetPropertyUint32(ctx, attrs, (uint32_t)r, JS_NULL);
        }
    }

    JSValue obj = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, obj, "lines", lines);
    JS_SetPropertyStr(ctx, obj, "attrs", attrs);
    JS_SetPropertyStr(ctx, obj, "cursorRow", JS_NewInt32(ctx, scroll == 0 ? t->cursor_row : -1));
    JS_SetPropertyStr(ctx, obj, "cursorCol", JS_NewInt32(ctx, t->cursor_col));
    JS_SetPropertyStr(ctx, obj, "cursorVisible", JS_NewBool(ctx, t->cursor_visible));
    JS_SetPropertyStr(ctx, obj, "rows", JS_NewInt32(ctx, t->rows));
    JS_SetPropertyStr(ctx, obj, "cols", JS_NewInt32(ctx, t->cols));
    JS_SetPropertyStr(ctx, obj, "scrolled", JS_NewBool(ctx, scroll > 0));
    if (argc > 1 && JS_ToBool(ctx, argv[1])) JS_SetPropertyStr(ctx, obj, "text", term_text_to_js(ctx, t));
    return obj;
}

static JSValue js_env_term_consume_open_url(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    KindleTerminal *t = term_from_args(ctx, argc, argv, 0);
    term_read_pending(t);
    if (!t->pending_open_url[0]) return JS_UNDEFINED;
    JSValue out = JS_NewString(ctx, t->pending_open_url);
    t->pending_open_url[0] = '\0';
    return out;
}

static JSValue js_env_term_consume_bell(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    KindleTerminal *t = term_from_args(ctx, argc, argv, 0);
    term_read_pending(t);
    int out = t->bell_pending;
    t->bell_pending = 0;
    return JS_NewBool(ctx, out);
}

static int js_object_int_prop(JSContext *ctx, JSValueConst obj, const char *name, int def) {
    JSValue v = JS_GetPropertyStr(ctx, obj, name);
    if (JS_IsUndefined(v) || JS_IsNull(v)) {
        JS_FreeValue(ctx, v);
        return def;
    }
    double d = (double)def;
    JS_ToFloat64(ctx, &d, v);
    JS_FreeValue(ctx, v);
    return round_double(d);
}

static void spec_abbrev(const char *spec, char *out, size_t out_len) {
    if (!out || out_len == 0) {
        return;
    }
    out[0] = '\0';
    const char *end = spec ? strpbrk(spec, "@(") : NULL;
    if (!end) {
        end = spec ? spec + strlen(spec) : spec;
    }
    const char *start = spec ? spec : "";
    for (const char *p = start; p < end; p++) {
        if (*p == '.') {
            start = p + 1;
        }
    }

    size_t n = 0;
    for (const char *p = start; p && p < end && n + 1 < out_len; p++) {
        if ((*p >= 'A' && *p <= 'Z') || (*p >= 'a' && *p <= 'z') || (*p >= '0' && *p <= '9')) {
            char ch = *p;
            if (ch >= 'a' && ch <= 'z') {
                ch = (char)(ch - 32);
            }
            out[n++] = ch;
            if (n >= 2) {
                break;
            }
        }
    }
    if (n == 0 && out_len > 1) {
        out[n++] = '?';
    }
    out[n] = '\0';
}

static void draw_placeholder_icon(Runner *r, int x, int y, int w, int h, const char *spec) {
    if (w <= 0 || h <= 0) {
        return;
    }
    int old_gray = r->gray;
    int old_line_width = r->line_width;
    int old_font_size = r->font_size;
    double old_alpha = r->alpha;

    int radius = (w < h ? w : h) / 8;
    if (radius < 4) {
        radius = 4;
    }
    r->alpha = 1.0;
    r->line_width = 2;
    fill_round_rect(r, x, y, w, h, radius, 0xff);
    stroke_rect(r, x, y, w, h, 0x00);

    char label[8];
    spec_abbrev(spec, label, sizeof(label));
    r->font_size = w / 4;
    if (r->font_size < 14) r->font_size = 14;
    if (r->font_size > 30) r->font_size = 30;
    int tw = text_width(r, label);
    int th = text_height(r);
    draw_text(r, x + (w - tw) / 2, y + (h - th) / 2, label, 0x00);

    r->gray = old_gray;
    r->line_width = old_line_width;
    r->font_size = old_font_size;
    r->alpha = old_alpha;
}

static void dump_exception(JSContext *ctx);
static JSValue load_commonjs(JSContext *ctx, const char *path);
static int call_optional(JSContext *ctx, JSValueConst target, const char *name, JSValueConst arg);
static int module_has_on_input(JSContext *ctx, JSValueConst target);
static int call_on_input(JSContext *ctx, JSValueConst target, JSValueConst events,
                         JSValueConst env_obj, int *render_neededp);
/* Last onInput return's `handled`, or -1 when it returned a bare boolean and
 * said nothing about handling. Read straight after call_on_input; only
 * --trace-input consumes it today, and step 5's bubbling will. */
static int g_last_on_input_handled = -1;
/* Did ANY onInput this frame claim the event -- the nav-stack widget's own, or
 * any child dispatched during its render? g_last_on_input_handled only reports
 * the most recent call, so a later child returning handled=0 would erase an
 * earlier claim. Back/Escape needs the accumulated answer, because an
 * unconverted host renders its children before anyone can veto the pop. */
static int g_frame_claimed = 0;
static int call_render(JSContext *ctx, JSValueConst target, JSValueConst ctx_obj, JSValueConst env_obj);
static int render_frame(JSContext *ctx, Runner *r, JSValueConst mod, JSValueConst ctx_obj,
                        JSValueConst env_obj);

/* Is there an input pulse worth handing to an embedded child? Mirrors what a
 * widget would look at: a resolved hitZone, a key/text, or a live touch or
 * swipe. Returns 0 during ordinary repaints so children aren't re-fed a stale
 * event every frame. */
static int env_input_is_live(JSContext *ctx, JSValueConst env_obj) {
    JSValue input = JS_GetPropertyStr(ctx, env_obj, "input");
    if (!JS_IsObject(input)) { JS_FreeValue(ctx, input); return 0; }
    int live = 0;
    static const char *str_keys[] = { "hit", "pressed", "key", "text" };
    for (size_t i = 0; i < sizeof(str_keys) / sizeof(str_keys[0]) && !live; i++) {
        JSValue v = JS_GetPropertyStr(ctx, input, str_keys[i]);
        if (JS_IsString(v)) {
            const char *s = JS_ToCString(ctx, v);
            if (s && *s) live = 1;
            if (s) JS_FreeCString(ctx, s);
        }
        JS_FreeValue(ctx, v);
    }
    static const char *obj_keys[] = { "touch", "swipe", "drag" };
    for (size_t i = 0; i < sizeof(obj_keys) / sizeof(obj_keys[0]) && !live; i++) {
        JSValue o = JS_GetPropertyStr(ctx, input, obj_keys[i]);
        if (JS_IsObject(o)) {
            JSValue a = JS_GetPropertyStr(ctx, o, "active");
            if (JS_ToBool(ctx, a)) live = 1;
            JS_FreeValue(ctx, a);
        }
        JS_FreeValue(ctx, o);
    }
    if (!live) {
        JSValue touch = JS_GetPropertyStr(ctx, input, "touch");
        if (JS_IsObject(touch)) {
            JSValue type = JS_GetPropertyStr(ctx, touch, "type");
            if (JS_IsString(type)) {
                const char *s = JS_ToCString(ctx, type);
                if (s && strcmp(s, "cancel") == 0) live = 1;
                if (s) JS_FreeCString(ctx, s);
            }
            JS_FreeValue(ctx, type);
        }
        JS_FreeValue(ctx, touch);
    }
    JS_FreeValue(ctx, input);
    return live;
}

static JSValue js_env_render_icon(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 2 || !JS_IsObject(argv[1])) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    const char *spec = JS_ToCString(ctx, argv[0]);
    int x = js_object_int_prop(ctx, argv[1], "x", 0);
    int y = js_object_int_prop(ctx, argv[1], "y", 0);
    int w = js_object_int_prop(ctx, argv[1], "w", 64);
    int h = js_object_int_prop(ctx, argv[1], "h", 64);
    int rendered = 0;
    char *icon_path = find_icon_path_for_spec(r, spec ? spec : "");
    if (icon_path) {
        JSValue icon = load_commonjs(ctx, icon_path);
        if (!JS_IsException(icon) && JS_IsFunction(ctx, icon)) {
            JSValue ctx_obj = JS_GetPropertyStr(ctx, this_val, "_ctx");
            if (!JS_IsUndefined(ctx_obj)) {
                int old_clip_enabled = r->clip_enabled;
                int old_clip_x = r->clip_x;
                int old_clip_y = r->clip_y;
                int old_clip_w = r->clip_w;
                int old_clip_h = r->clip_h;
                int old_draw_offset_x = r->draw_offset_x;
                int old_draw_offset_y = r->draw_offset_y;

                int clip_x = x;
                int clip_y = y;
                int clip_w = w;
                int clip_h = h;
                if (old_clip_enabled) {
                    int x0 = clip_x > old_clip_x ? clip_x : old_clip_x;
                    int y0 = clip_y > old_clip_y ? clip_y : old_clip_y;
                    int x1 = clip_x + clip_w < old_clip_x + old_clip_w ? clip_x + clip_w : old_clip_x + old_clip_w;
                    int y1 = clip_y + clip_h < old_clip_y + old_clip_h ? clip_y + clip_h : old_clip_y + old_clip_h;
                    clip_x = x0;
                    clip_y = y0;
                    clip_w = x1 > x0 ? x1 - x0 : 0;
                    clip_h = y1 > y0 ? y1 - y0 : 0;
                }

                r->clip_enabled = 1;
                r->clip_x = clip_x;
                r->clip_y = clip_y;
                r->clip_w = clip_w;
                r->clip_h = clip_h;
                r->draw_offset_x = old_draw_offset_x + x;
                r->draw_offset_y = old_draw_offset_y + y;

                JSValue icon_env = JS_NewObject(ctx);
                JS_SetPropertyStr(ctx, icon_env, "w", JS_NewInt32(ctx, w));
                JS_SetPropertyStr(ctx, icon_env, "h", JS_NewInt32(ctx, h));
                JSValue args[2] = { ctx_obj, icon_env };
                JSValue ret = JS_Call(ctx, icon, JS_UNDEFINED, 2, args);
                if (JS_IsException(ret)) {
                    printf("icon_exception=%s\n", spec ? spec : "");
                    dump_exception(ctx);
                    JS_FreeValue(ctx, ret);
                } else {
                    rendered = 1;
                    JS_FreeValue(ctx, ret);
                }
                JS_FreeValue(ctx, icon_env);

                r->clip_enabled = old_clip_enabled;
                r->clip_x = old_clip_x;
                r->clip_y = old_clip_y;
                r->clip_w = old_clip_w;
                r->clip_h = old_clip_h;
                r->draw_offset_x = old_draw_offset_x;
                r->draw_offset_y = old_draw_offset_y;
            }
            JS_FreeValue(ctx, ctx_obj);
        } else if (JS_IsException(icon)) {
            printf("icon_load_exception=%s\n", spec ? spec : "");
            dump_exception(ctx);
        }
        JS_FreeValue(ctx, icon);
        free(icon_path);
    }
    if (!rendered) {
        draw_placeholder_icon(r, x, y, w, h, spec ? spec : "");
    }
    if (spec) {
        JS_FreeCString(ctx, spec);
    }
    return JS_UNDEFINED;
}

static JSValue js_env_render(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    if (argc < 1) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    const char *spec = JS_ToCString(ctx, argv[0]);
    int x = 0;
    int y = 0;
    int w = r->width;
    int h = r->height;
    int embedded = 0;
    int want_focus = 0;
    int persistent = 1;
    if (argc >= 2 && JS_IsObject(argv[1])) {
        x = js_object_int_prop(ctx, argv[1], "x", x);
        y = js_object_int_prop(ctx, argv[1], "y", y);
        w = js_object_int_prop(ctx, argv[1], "w", w);
        h = js_object_int_prop(ctx, argv[1], "h", h);
        JSValue e = JS_GetPropertyStr(ctx, argv[1], "embedded");
        embedded = JS_ToBool(ctx, e);
        JS_FreeValue(ctx, e);
        JSValue fo = JS_GetPropertyStr(ctx, argv[1], "focus");
        want_focus = JS_ToBool(ctx, fo);
        JS_FreeValue(ctx, fo);
        JSValue pv = JS_GetPropertyStr(ctx, argv[1], "persistent");
        if (!JS_IsUndefined(pv)) {
            persistent = JS_ToBool(ctx, pv);
        }
        JS_FreeValue(ctx, pv);
    }
    /* The keyboard is a runtime input device. Even if a caller forgets to
     * declare the scope, it can never acquire a durable child-state slot. */
    if (spec && strncmp(spec, "input.keyboard@", strlen("input.keyboard@")) == 0) {
        persistent = 0;
    }
    if (w <= 0 || h <= 0) {
        if (spec) JS_FreeCString(ctx, spec);
        return JS_UNDEFINED;
    }

    char *child_path = find_index_path_for_spec(r, spec ? spec : "");
    if (!child_path) {
        draw_placeholder_icon(r, r->draw_offset_x + x, r->draw_offset_y + y, w, h,
                              spec ? spec : "embedded widget");
        if (spec) JS_FreeCString(ctx, spec);
        return JS_UNDEFINED;
    }

    JSValue child = load_commonjs(ctx, child_path);
    free(child_path);
    if (JS_IsException(child)) {
        printf("render_child_load_exception=%s\n", spec ? spec : "");
        dump_exception(ctx);
        if (spec) JS_FreeCString(ctx, spec);
        return JS_ThrowInternalError(ctx, "embedded render load failed");
    }

    JSValue ctx_obj = JS_GetPropertyStr(ctx, this_val, "_ctx");
    if (JS_IsUndefined(ctx_obj)) {
        JS_FreeValue(ctx, child);
        if (spec) JS_FreeCString(ctx, spec);
        return JS_UNDEFINED;
    }

    JSValue params = JS_NewObject(ctx);
    if (argc >= 2 && JS_IsObject(argv[1])) {
        JSValue p = JS_GetPropertyStr(ctx, argv[1], "params");
        if (JS_IsObject(p)) {
            JS_FreeValue(ctx, params);
            params = JS_DupValue(ctx, p);
        }
        JS_FreeValue(ctx, p);
    }

    JSValue params_json = JS_JSONStringify(ctx, params, JS_UNDEFINED, JS_UNDEFINED);
    const char *params_s = NULL;
    if (!JS_IsException(params_json)) {
        params_s = JS_ToCString(ctx, params_json);
    } else {
        JSValue ex = JS_GetException(ctx);
        JS_FreeValue(ctx, ex);
    }
    char state_key[512];
    snprintf(state_key, sizeof(state_key), "%s|%s", spec ? spec : "widget", params_s ? params_s : "{}");
    if (params_s) JS_FreeCString(ctx, params_s);
    JS_FreeValue(ctx, params_json);

    const char *state_store_name = persistent ? "_embeddedState" : "_embeddedRuntimeState";
    const char *inited_store_name = persistent ? "_embeddedInited" : "_embeddedRuntimeInited";
    JSValue state_store = JS_GetPropertyStr(ctx, this_val, state_store_name);
    if (!JS_IsObject(state_store)) {
        JS_FreeValue(ctx, state_store);
        state_store = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, (JSValue)this_val, state_store_name, JS_DupValue(ctx, state_store));
    }
    JSValue inited_store = JS_GetPropertyStr(ctx, this_val, inited_store_name);
    if (!JS_IsObject(inited_store)) {
        JS_FreeValue(ctx, inited_store);
        inited_store = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, (JSValue)this_val, inited_store_name, JS_DupValue(ctx, inited_store));
    }

    JSValue child_state = JS_GetPropertyStr(ctx, state_store, state_key);
    if (!JS_IsObject(child_state)) {
        JS_FreeValue(ctx, child_state);
        child_state = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, state_store, state_key, JS_DupValue(ctx, child_state));
    }

    JSValue old_w = JS_GetPropertyStr(ctx, this_val, "w");
    JSValue old_h = JS_GetPropertyStr(ctx, this_val, "h");
    JSValue old_params = JS_GetPropertyStr(ctx, this_val, "params");
    JSValue old_state = JS_GetPropertyStr(ctx, this_val, "state");
    JSValue old_embedded = JS_GetPropertyStr(ctx, this_val, "embedded");

    JS_SetPropertyStr(ctx, (JSValue)this_val, "w", JS_NewInt32(ctx, w));
    JS_SetPropertyStr(ctx, (JSValue)this_val, "h", JS_NewInt32(ctx, h));
    JS_SetPropertyStr(ctx, (JSValue)this_val, "params", JS_DupValue(ctx, params));
    JS_SetPropertyStr(ctx, (JSValue)this_val, "state", JS_DupValue(ctx, child_state));
    JS_SetPropertyStr(ctx, (JSValue)this_val, "embedded", JS_NewBool(ctx, embedded));

    int old_clip_enabled = r->clip_enabled;
    int old_clip_x = r->clip_x;
    int old_clip_y = r->clip_y;
    int old_clip_w = r->clip_w;
    int old_clip_h = r->clip_h;
    int old_draw_offset_x = r->draw_offset_x;
    int old_draw_offset_y = r->draw_offset_y;

    int clip_x = old_draw_offset_x + x;
    int clip_y = old_draw_offset_y + y;
    int clip_w = w;
    int clip_h = h;
    if (old_clip_enabled) {
        int x0 = clip_x > old_clip_x ? clip_x : old_clip_x;
        int y0 = clip_y > old_clip_y ? clip_y : old_clip_y;
        int x1 = clip_x + clip_w < old_clip_x + old_clip_w ? clip_x + clip_w : old_clip_x + old_clip_w;
        int y1 = clip_y + clip_h < old_clip_y + old_clip_h ? clip_y + clip_h : old_clip_y + old_clip_h;
        clip_x = x0;
        clip_y = y0;
        clip_w = x1 > x0 ? x1 - x0 : 0;
        clip_h = y1 > y0 ? y1 - y0 : 0;
    }

    r->clip_enabled = 1;
    r->clip_x = clip_x;
    r->clip_y = clip_y;
    r->clip_w = clip_w;
    r->clip_h = clip_h;
    r->draw_offset_x = old_draw_offset_x + x;
    r->draw_offset_y = old_draw_offset_y + y;

    JSValue input_obj = JS_GetPropertyStr(ctx, this_val, "input");
    JSValue touch_obj = JS_IsObject(input_obj) ? JS_GetPropertyStr(ctx, input_obj, "touch") : JS_UNDEFINED;
    JSValue drag_obj = JS_IsObject(input_obj) ? JS_GetPropertyStr(ctx, input_obj, "drag") : JS_UNDEFINED;
    JSValue old_touch_x = JS_UNDEFINED;
    JSValue old_touch_y = JS_UNDEFINED;
    JSValue old_touch_down_x = JS_UNDEFINED;
    JSValue old_touch_down_y = JS_UNDEFINED;
    if (JS_IsObject(touch_obj)) {
        old_touch_x = JS_GetPropertyStr(ctx, touch_obj, "x");
        old_touch_y = JS_GetPropertyStr(ctx, touch_obj, "y");
        old_touch_down_x = JS_GetPropertyStr(ctx, touch_obj, "downX");
        old_touch_down_y = JS_GetPropertyStr(ctx, touch_obj, "downY");
        double tx = 0.0;
        double ty = 0.0;
        double tdx = 0.0;
        double tdy = 0.0;
        JS_ToFloat64(ctx, &tx, old_touch_x);
        JS_ToFloat64(ctx, &ty, old_touch_y);
        JS_ToFloat64(ctx, &tdx, old_touch_down_x);
        JS_ToFloat64(ctx, &tdy, old_touch_down_y);
        JS_SetPropertyStr(ctx, touch_obj, "x", JS_NewInt32(ctx, round_double(tx - r->draw_offset_x)));
        JS_SetPropertyStr(ctx, touch_obj, "y", JS_NewInt32(ctx, round_double(ty - r->draw_offset_y)));
        JS_SetPropertyStr(ctx, touch_obj, "downX", JS_NewInt32(ctx, round_double(tdx - r->draw_offset_x)));
        JS_SetPropertyStr(ctx, touch_obj, "downY", JS_NewInt32(ctx, round_double(tdy - r->draw_offset_y)));
    }
    JSValue old_drag_start_x = JS_UNDEFINED;
    JSValue old_drag_start_y = JS_UNDEFINED;
    JSValue old_drag_x = JS_UNDEFINED;
    JSValue old_drag_y = JS_UNDEFINED;
    if (JS_IsObject(drag_obj)) {
        old_drag_start_x = JS_GetPropertyStr(ctx, drag_obj, "startX");
        old_drag_start_y = JS_GetPropertyStr(ctx, drag_obj, "startY");
        old_drag_x = JS_GetPropertyStr(ctx, drag_obj, "x");
        old_drag_y = JS_GetPropertyStr(ctx, drag_obj, "y");
        double dsx = 0.0;
        double dsy = 0.0;
        double dx = 0.0;
        double dy = 0.0;
        JS_ToFloat64(ctx, &dsx, old_drag_start_x);
        JS_ToFloat64(ctx, &dsy, old_drag_start_y);
        JS_ToFloat64(ctx, &dx, old_drag_x);
        JS_ToFloat64(ctx, &dy, old_drag_y);
        JS_SetPropertyStr(ctx, drag_obj, "startX", JS_NewInt32(ctx, round_double(dsx - r->draw_offset_x)));
        JS_SetPropertyStr(ctx, drag_obj, "startY", JS_NewInt32(ctx, round_double(dsy - r->draw_offset_y)));
        JS_SetPropertyStr(ctx, drag_obj, "x", JS_NewInt32(ctx, round_double(dx - r->draw_offset_x)));
        JS_SetPropertyStr(ctx, drag_obj, "y", JS_NewInt32(ctx, round_double(dy - r->draw_offset_y)));
    }

    /* The child owns every zone registered until it returns. state_key is
     * spec|params, which is exactly the instance identity env.render() already
     * uses to key state -- so two instances of one spec with different params
     * are distinct owners, as they must be. Overflow past MAX_WIDGET_DEPTH
     * keeps rendering and inherits the deepest recorded owner rather than
     * corrupting the stack. */
    char owner_key[OWNER_ID_LEN];
    owner_token(owner_key, sizeof(owner_key), state_key);
    /* FOCUS SEED + LIVENESS (step 6). {focus:true} means "this child owns the
     * keyboard while it is up" -- modal_host's single child, which the user
     * never taps first because it appears already open. It only seeds: a later
     * tap is free to move focus elsewhere and does not get stomped on the next
     * frame. focus_seen is the liveness half; a focus whose owner stops
     * rendering is dropped after the frame. */
    if (want_focus && !r->focus_owner[0]) {
        snprintf(r->focus_owner, sizeof(r->focus_owner), "%s", owner_key);
        r->focus_from_tap = 0;
    }
    if (r->focus_owner[0] && strcmp(r->focus_owner, owner_key) == 0) r->focus_seen = 1;
    int pushed_owner = 0;
    if (r->widget_depth < MAX_WIDGET_DEPTH) {
        snprintf(r->widget_stack[r->widget_depth], OWNER_ID_LEN, "%s", owner_key);
        r->widget_depth++;
        pushed_owner = 1;
    }

    int rc = 0;
    JSValue did_init = JS_GetPropertyStr(ctx, inited_store, state_key);
    if (!JS_ToBool(ctx, did_init)) {
        if (call_optional(ctx, child, "init", this_val) != 0) {
            rc = -1;
        } else {
            JS_SetPropertyStr(ctx, inited_store, state_key, JS_NewBool(ctx, 1));
        }
    }
    JS_FreeValue(ctx, did_init);

    /* Dispatch the child's own onInput before drawing it. The top-level
     * onInput hook only ever fires for the nav-stack widget, so a child that
     * moved all its input handling into onInput -- app.ask@full and
     * app.pick@full, the canonical modal/inline children -- had no path to
     * receive anything: taps registered a hitZone and nothing consumed them.
     * Touch/drag coordinates were translated into the child's space above, so
     * this runs in the same frame of reference as its render. */
    /* ADDRESSED DELIVERY (step 3). A tap belongs to exactly one widget: the one
     * that registered the zone under the finger. Feeding it to every embedded
     * child and letting them filter by id string is why two children using the
     * same stdlib control both respond -- drawPageIndicator registers
     * "_page_next" in each, and a tap on one arrow pages both.
     *
     * Only location-addressed events are narrowed. Keys and swipes have no zone
     * to own them; those keep reaching every child until focus (step 6) and the
     * swipe rule give them a target of their own.
     *
     * --broadcast-input restores the old behaviour for a bisect. */
    int addressed_ok = 1;
    if (!r->broadcast_input && r->current_hit_owner_valid) {
        addressed_ok = strcmp(r->current_hit_owner, owner_key) == 0;
    }

    if (r->trace_input) {
        printf("input_gate owner=%s reached=1 rc=%d addressed=%d has_oninput=%d live=%d\n",
               state_key, rc, addressed_ok,
               module_has_on_input(ctx, child) ? 1 : 0,
               env_input_is_live(ctx, this_val) ? 1 : 0);
        fflush(stdout);
    }
    if (rc == 0 && addressed_ok && module_has_on_input(ctx, child) &&
        env_input_is_live(ctx, this_val) && child_should_consume(r, owner_key)) {
        JSValue events = js_input_events_array_from_env(ctx, this_val, "tap");
        int child_render_needed = 0;
        if (call_on_input(ctx, child, events, this_val, &child_render_needed) < 0) {
            rc = -1;
        }
        if (r->trace_input) {
            printf("input_trace target=child owner=%s repaint=%d handled=%s\n",
                   state_key, child_render_needed ? 1 : 0,
                   g_last_on_input_handled < 0 ? "?" : (g_last_on_input_handled ? "1" : "0"));
            fflush(stdout);
        }
        /* Only an explicit `handled: false` bubbles. A bare boolean says
         * nothing about handling (it means "repaint me"), so an unconverted
         * widget never starts a bubble it did not ask for. */
        if (g_last_on_input_handled == 0) r->pending_bubble = 1;
        else if (g_last_on_input_handled > 0) r->pending_bubble = 0;
        JS_FreeValue(ctx, events);
    }

    if (rc == 0 && call_render(ctx, child, ctx_obj, this_val) != 0) {
        rc = -1;
    }

    /* BUBBLING (step 5). This frame's child is an ancestor of whoever declined
     * below it, and the addressed gate deliberately skipped it -- it owns no
     * zone under the finger. Offer it the event now. Runs after call_render so
     * the whole subtree below has already had its say. */
    if (rc == 0 && r->pending_bubble && !addressed_ok &&
        module_has_on_input(ctx, child) && env_input_is_live(ctx, this_val) &&
        child_should_consume(r, owner_key)) {
        JSValue events = js_input_events_array_from_env(ctx, this_val, "tap");
        int bubbled_render = 0;
        if (call_on_input(ctx, child, events, this_val, &bubbled_render) < 0) rc = -1;
        if (r->trace_input) {
            printf("input_trace target=bubble owner=%s repaint=%d handled=%s\n",
                   state_key, bubbled_render ? 1 : 0,
                   g_last_on_input_handled < 0 ? "?" : (g_last_on_input_handled ? "1" : "0"));
            fflush(stdout);
        }
        if (g_last_on_input_handled > 0) r->pending_bubble = 0;
        JS_FreeValue(ctx, events);
    }

    if (pushed_owner && r->widget_depth > 0) {
        r->widget_depth--;
    }

    if (JS_IsObject(touch_obj)) {
        JS_SetPropertyStr(ctx, touch_obj, "x", old_touch_x);
        JS_SetPropertyStr(ctx, touch_obj, "y", old_touch_y);
        JS_SetPropertyStr(ctx, touch_obj, "downX", old_touch_down_x);
        JS_SetPropertyStr(ctx, touch_obj, "downY", old_touch_down_y);
    } else {
        JS_FreeValue(ctx, old_touch_x);
        JS_FreeValue(ctx, old_touch_y);
        JS_FreeValue(ctx, old_touch_down_x);
        JS_FreeValue(ctx, old_touch_down_y);
    }
    if (JS_IsObject(drag_obj)) {
        JS_SetPropertyStr(ctx, drag_obj, "startX", old_drag_start_x);
        JS_SetPropertyStr(ctx, drag_obj, "startY", old_drag_start_y);
        JS_SetPropertyStr(ctx, drag_obj, "x", old_drag_x);
        JS_SetPropertyStr(ctx, drag_obj, "y", old_drag_y);
    } else {
        JS_FreeValue(ctx, old_drag_start_x);
        JS_FreeValue(ctx, old_drag_start_y);
        JS_FreeValue(ctx, old_drag_x);
        JS_FreeValue(ctx, old_drag_y);
    }
    JS_FreeValue(ctx, drag_obj);
    JS_FreeValue(ctx, touch_obj);
    JS_FreeValue(ctx, input_obj);

    r->clip_enabled = old_clip_enabled;
    r->clip_x = old_clip_x;
    r->clip_y = old_clip_y;
    r->clip_w = old_clip_w;
    r->clip_h = old_clip_h;
    r->draw_offset_x = old_draw_offset_x;
    r->draw_offset_y = old_draw_offset_y;

    JS_SetPropertyStr(ctx, (JSValue)this_val, "w", old_w);
    JS_SetPropertyStr(ctx, (JSValue)this_val, "h", old_h);
    JS_SetPropertyStr(ctx, (JSValue)this_val, "params", old_params);
    JS_SetPropertyStr(ctx, (JSValue)this_val, "state", old_state);
    JS_SetPropertyStr(ctx, (JSValue)this_val, "embedded", old_embedded);

    JS_FreeValue(ctx, child_state);
    JS_FreeValue(ctx, state_store);
    JS_FreeValue(ctx, inited_store);
    JS_FreeValue(ctx, params);
    JS_FreeValue(ctx, ctx_obj);
    JS_FreeValue(ctx, child);
    if (spec) JS_FreeCString(ctx, spec);
    if (rc != 0) {
        return JS_ThrowInternalError(ctx, "embedded render failed");
    }
    return JS_UNDEFINED;
}

static JSValue js_env_navigate(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    if (argc > 0) {
        const char *spec = JS_ToCString(ctx, argv[0]);
        if (spec) {
            printf("navigate=%s\n", spec);
            JS_SetPropertyStr(ctx, (JSValue)this_val, "lastNavigation", JS_NewString(ctx, spec));
            JS_FreeCString(ctx, spec);
        }
    }
    if (argc > 1) {
        JS_SetPropertyStr(ctx, (JSValue)this_val, "lastNavigationParams", JS_DupValue(ctx, argv[1]));
    }
    return JS_UNDEFINED;
}

/* lastBack COUNTS pops, it is not a flag. A widget that both recognises Back
 * and calls env.back() itself pops twice on Android (its own nav_pop, plus the
 * runtime's pop of the unclaimed event) -- as a bool the two collapsed into
 * one here, so the host runner reported a clean single pop for every
 * detect-and-pop widget and back-double-pop-audit.sh could never fail. */
static void push_pending_back(JSContext *ctx, JSValueConst env_obj) {
    JSValue cur = JS_GetPropertyStr(ctx, env_obj, "lastBack");
    int32_t n = 0;
    JS_ToInt32(ctx, &n, cur);
    JS_FreeValue(ctx, cur);
    if (n < 0) n = 0;
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "lastBack", JS_NewInt32(ctx, n + 1));
}

static JSValue js_env_back(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)argc;
    (void)argv;
    printf("back=1\n");
    push_pending_back(ctx, this_val);
    return JS_UNDEFINED;
}

/* Was this event a request to go back? Escape, the Android/hardware Back key,
 * or a tap on the header's back zone. The three are one gesture as far as the
 * nav stack is concerned. */
static int is_back_event(JSContext *ctx, JSValueConst env_obj) {
    JSValue input = JS_GetPropertyStr(ctx, env_obj, "input");
    if (!JS_IsObject(input)) { JS_FreeValue(ctx, input); return 0; }
    int back = 0;
    JSValue k = JS_GetPropertyStr(ctx, input, "key");
    if (JS_IsString(k)) {
        const char *ks = JS_ToCString(ctx, k);
        if (ks && (strcmp(ks, "Escape") == 0 || strcmp(ks, "Back") == 0)) back = 1;
        if (ks) JS_FreeCString(ctx, ks);
    }
    JS_FreeValue(ctx, k);
    if (!back) {
        JSValue h = JS_GetPropertyStr(ctx, input, "hit");
        if (JS_IsString(h)) {
            const char *hs = JS_ToCString(ctx, h);
            if (hs && (strcmp(hs, "back_btn") == 0 || strcmp(hs, "_nav_back") == 0)) back = 1;
            if (hs) JS_FreeCString(ctx, hs);
        }
        JS_FreeValue(ctx, h);
    }
    JS_FreeValue(ctx, input);
    return back;
}

static JSValue js_env_close(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    if (argc < 1) {
        return JS_UNDEFINED;
    }
    const char *spec = JS_ToCString(ctx, argv[0]);
    if (!spec) {
        return JS_UNDEFINED;
    }

    JSValue params = JS_NewObject(ctx);
    if (argc >= 2 && JS_IsObject(argv[1])) {
        JS_FreeValue(ctx, params);
        params = JS_DupValue(ctx, argv[1]);
    }

    JSValue params_json = JS_JSONStringify(ctx, params, JS_UNDEFINED, JS_UNDEFINED);
    const char *params_s = NULL;
    if (!JS_IsException(params_json)) {
        params_s = JS_ToCString(ctx, params_json);
    } else {
        JSValue ex = JS_GetException(ctx);
        JS_FreeValue(ctx, ex);
    }

    char state_key[512];
    snprintf(state_key, sizeof(state_key), "%s|%s", spec, params_s ? params_s : "{}");
    JSAtom atom = JS_NewAtom(ctx, state_key);

    JSValue state_store = JS_GetPropertyStr(ctx, this_val, "_embeddedState");
    if (JS_IsObject(state_store)) {
        JS_DeleteProperty(ctx, state_store, atom, 0);
    }
    JS_FreeValue(ctx, state_store);

    JSValue runtime_state_store = JS_GetPropertyStr(ctx, this_val, "_embeddedRuntimeState");
    if (JS_IsObject(runtime_state_store)) {
        JS_DeleteProperty(ctx, runtime_state_store, atom, 0);
    }
    JS_FreeValue(ctx, runtime_state_store);

    JSValue inited_store = JS_GetPropertyStr(ctx, this_val, "_embeddedInited");
    if (JS_IsObject(inited_store)) {
        JS_DeleteProperty(ctx, inited_store, atom, 0);
    }
    JS_FreeValue(ctx, inited_store);

    JSValue runtime_inited_store = JS_GetPropertyStr(ctx, this_val, "_embeddedRuntimeInited");
    if (JS_IsObject(runtime_inited_store)) {
        JS_DeleteProperty(ctx, runtime_inited_store, atom, 0);
    }
    JS_FreeValue(ctx, runtime_inited_store);

    JS_FreeAtom(ctx, atom);
    if (params_s) JS_FreeCString(ctx, params_s);
    JS_FreeValue(ctx, params_json);
    JS_FreeValue(ctx, params);
    JS_FreeCString(ctx, spec);
    return JS_UNDEFINED;
}

static JSValue load_state(JSContext *ctx, const char *path) {
    if (!path || !*path) {
        return JS_NewObject(ctx);
    }
    if (!file_exists(path)) {
        return JS_NewObject(ctx);
    }

    size_t len = 0;
    char *src = read_file(path, &len);
    if (!src) {
        return JS_NewObject(ctx);
    }

    JSValue state = JS_ParseJSON(ctx, src, len, path);
    free(src);
    if (JS_IsException(state)) {
        fprintf(stderr, "state parse failed: %s\n", path);
        dump_exception(ctx);
        return JS_NewObject(ctx);
    }
    if (!JS_IsObject(state)) {
        JS_FreeValue(ctx, state);
        return JS_NewObject(ctx);
    }
    return state;
}

/* Accepts either inline JSON (starts with '{') or a path to a .json file, so a
 * test can seed one small value on the command line without a temp file, and a
 * fixture too big to quote can still live on disk. Anything unparseable is
 * reported and degrades to an empty object -- a seed failing silently would
 * look exactly like the widget ignoring the seed. */
static JSValue load_seed_object(JSContext *ctx, const char *arg, const char *label) {
    if (!arg || !*arg) {
        return JS_NewObject(ctx);
    }
    if (arg[0] != '{') {
        return load_state(ctx, arg);
    }
    JSValue parsed = JS_ParseJSON(ctx, arg, strlen(arg), label);
    if (JS_IsException(parsed)) {
        fprintf(stderr, "bad %s JSON\n", label);
        dump_exception(ctx);
        JS_FreeValue(ctx, parsed);
        return JS_NewObject(ctx);
    }
    if (!JS_IsObject(parsed)) {
        fprintf(stderr, "%s must be a JSON object\n", label);
        JS_FreeValue(ctx, parsed);
        return JS_NewObject(ctx);
    }
    return parsed;
}

static JSValue load_child_state(JSContext *ctx, const char *state_path) {
    char *path = child_state_path_for_state(state_path);
    JSValue out = load_state(ctx, path);
    free(path);

    /* One-time migration from builds where the overlay keyboard used the
     * durable embedded-widget store. Drop those entries in memory; the next
     * legitimate boundary save removes them from the sidecar on disk. */
    JSPropertyEnum *props = NULL;
    uint32_t count = 0;
    if (JS_IsObject(out) &&
        JS_GetOwnPropertyNames(ctx, &props, &count, out,
                               JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) == 0) {
        for (uint32_t i = 0; i < count; i++) {
            const char *key = JS_AtomToCString(ctx, props[i].atom);
            if (key && strncmp(key, "input.keyboard@", strlen("input.keyboard@")) == 0) {
                JS_DeleteProperty(ctx, out, props[i].atom, 0);
            }
            if (key) JS_FreeCString(ctx, key);
            JS_FreeAtom(ctx, props[i].atom);
        }
        js_free(ctx, props);
    }
    return out;
}

static int save_json_value(JSContext *ctx, JSValueConst value, const char *path, const char *label) {
    if (!path || !*path) {
        return 0;
    }
    JSValue space = JS_NewInt32(ctx, 2);
    JSValue json = JS_JSONStringify(ctx, value, JS_UNDEFINED, space);
    JS_FreeValue(ctx, space);
    if (JS_IsException(json)) {
        fprintf(stderr, "%s stringify failed: %s\n", label ? label : "json", path);
        dump_exception(ctx);
        JS_FreeValue(ctx, json);
        return -1;
    }

    size_t len = 0;
    const char *s = JS_ToCStringLen(ctx, &len, json);
    if (!s) {
        JS_FreeValue(ctx, json);
        return -1;
    }
    if (write_file_atomic(path, s, len, 1) != 0) {
        fprintf(stderr, "%s write failed: %s: %s\n", label ? label : "json", path, strerror(errno));
        JS_FreeCString(ctx, s);
        JS_FreeValue(ctx, json);
        return -1;
    }
    JS_FreeCString(ctx, s);
    JS_FreeValue(ctx, json);
    return 0;
}

static int save_child_state(JSContext *ctx, JSValueConst env_obj, const char *state_path) {
    char *path = child_state_path_for_state(state_path);
    if (!path) {
        return 0;
    }
    JSValue child_state = JS_GetPropertyStr(ctx, env_obj, "_embeddedState");
    int rc = save_json_value(ctx, child_state, path, "child state");
    JS_FreeValue(ctx, child_state);
    free(path);
    return rc;
}

/* The other half of --cache-shared. cacheShared is the only channel some
 * results ever travel on -- a modal child with no terminal tab replies into
 * '_result:<token>', and focus lives in '_inlineFocus' -- so without a dump
 * those runs have no observable outcome at all: the state file shows the
 * widget's own bookkeeping, never what it published for someone else. */
static int save_shared_cache(JSContext *ctx, JSValueConst env_obj, const char *state_path) {
    char *path = state_sidecar_path(state_path, ".shared.json");
    if (!path) {
        return 0;
    }
    JSValue shared = JS_GetPropertyStr(ctx, env_obj, "_cacheShared");
    int rc = save_json_value(ctx, shared, path, "shared cache");
    JS_FreeValue(ctx, shared);
    free(path);
    return rc;
}

static int save_state(JSContext *ctx, JSValueConst env_obj, const char *path) {
    if (!path || !*path) {
        return 0;
    }
    JSValue state = JS_GetPropertyStr(ctx, env_obj, "state");
    int rc = save_json_value(ctx, state, path, "state");
    JS_FreeValue(ctx, state);
    if (rc != 0) {
        return rc;
    }
    rc = save_child_state(ctx, env_obj, path);
    if (rc != 0) {
        return rc;
    }
    return save_shared_cache(ctx, env_obj, path);
}

static ModuleEntry *find_module(Runner *r, const char *path) {
    for (ModuleEntry *m = r->modules; m; m = m->next) {
        if (strcmp(m->path, path) == 0) {
            return m;
        }
    }
    return NULL;
}

static ModuleEntry *cache_module(Runner *r, const char *path, JSContext *ctx, JSValueConst exports) {
    ModuleEntry *m = find_module(r, path);
    if (m) {
        JS_FreeValue(ctx, m->exports);
    } else {
        m = (ModuleEntry *)calloc(1, sizeof(*m));
        if (!m) {
            die("out of memory");
        }
        m->path = xstrdup(path);
        m->next = r->modules;
        r->modules = m;
    }
    m->exports = JS_DupValue(ctx, exports);
    return m;
}

static void free_modules(JSContext *ctx, Runner *r) {
    ModuleEntry *m = r->modules;
    while (m) {
        ModuleEntry *next = m->next;
        JS_FreeValue(ctx, m->exports);
        free(m->path);
        free(m);
        m = next;
    }
    r->modules = NULL;
}

static void free_path_cache(Runner *r) {
    PathCacheEntry *e = r->path_cache;
    while (e) {
        PathCacheEntry *next = e->next;
        free(e->spec);
        free(e->filename);
        free(e->path);
        free(e);
        e = next;
    }
    r->path_cache = NULL;
    r->widget_index_built = 0;
}

static JSValue js_require_data(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv, int magic, JSValue *func_data) {
    (void)this_val;
    (void)magic;
    if (argc < 1) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    const char *raw_id = JS_ToCString(ctx, argv[0]);
    const char *base_dir = JS_ToCString(ctx, func_data[0]);
    if (!raw_id || !base_dir) {
        if (raw_id) JS_FreeCString(ctx, raw_id);
        if (base_dir) JS_FreeCString(ctx, base_dir);
        return JS_UNDEFINED;
    }
    char *path = resolve_module_path(r, base_dir, raw_id);
    if (!path) {
        printf("require missing: %s from %s\n", raw_id, base_dir);
        JS_FreeCString(ctx, raw_id);
        JS_FreeCString(ctx, base_dir);
        return JS_UNDEFINED;
    }

    ModuleEntry *cached = find_module(r, path);
    if (cached) {
        JSValue out = JS_DupValue(ctx, cached->exports);
        free(path);
        JS_FreeCString(ctx, raw_id);
        JS_FreeCString(ctx, base_dir);
        return out;
    }

    JSValue out = load_commonjs(ctx, path);
    if (JS_IsException(out)) {
        free(path);
        JS_FreeCString(ctx, raw_id);
        JS_FreeCString(ctx, base_dir);
        return out;
    }
    printf("required %s -> %s\n", raw_id, path);
    free(path);
    JS_FreeCString(ctx, raw_id);
    JS_FreeCString(ctx, base_dir);
    return out;
}

static JSValue make_ctx(JSContext *ctx) {
    JSValue obj = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, obj, "clear", JS_NewCFunction(ctx, js_ctx_clear, "clear", 1));
    JS_SetPropertyStr(ctx, obj, "setColor", JS_NewCFunction(ctx, js_ctx_set_color, "setColor", 1));
    JS_SetPropertyStr(ctx, obj, "setAlpha", JS_NewCFunction(ctx, js_ctx_set_alpha, "setAlpha", 1));
    JS_SetPropertyStr(ctx, obj, "fillRect", JS_NewCFunction(ctx, js_ctx_fill_rect, "fillRect", 4));
    JS_SetPropertyStr(ctx, obj, "fillRoundRect", JS_NewCFunction(ctx, js_ctx_fill_round_rect, "fillRoundRect", 5));
    JS_SetPropertyStr(ctx, obj, "strokeRect", JS_NewCFunction(ctx, js_ctx_stroke_rect, "strokeRect", 4));
    JS_SetPropertyStr(ctx, obj, "setLineWidth", JS_NewCFunction(ctx, js_ctx_set_line_width, "setLineWidth", 1));
    JS_SetPropertyStr(ctx, obj, "drawLine", JS_NewCFunction(ctx, js_ctx_draw_line, "drawLine", 4));
    JS_SetPropertyStr(ctx, obj, "fillCircle", JS_NewCFunction(ctx, js_ctx_fill_circle, "fillCircle", 3));
    JS_SetPropertyStr(ctx, obj, "drawCircle", JS_NewCFunction(ctx, js_ctx_draw_circle, "drawCircle", 3));
    JS_SetPropertyStr(ctx, obj, "fillPolygon", JS_NewCFunction(ctx, js_ctx_fill_polygon, "fillPolygon", 1));
    JS_SetPropertyStr(ctx, obj, "setFont", JS_NewCFunction(ctx, js_ctx_set_font, "setFont", 1));
    JS_SetPropertyStr(ctx, obj, "measureText", JS_NewCFunction(ctx, js_ctx_measure_text, "measureText", 1));
    JS_SetPropertyStr(ctx, obj, "fillText", JS_NewCFunction(ctx, js_ctx_fill_text, "fillText", 3));
    JS_SetPropertyStr(ctx, obj, "fillTextRotated", JS_NewCFunction(ctx, js_ctx_fill_text_rotated, "fillTextRotated", 4));
    JS_SetPropertyStr(ctx, obj, "blitLuma", JS_NewCFunction(ctx, js_ctx_blit_luma, "blitLuma", 8));
    JS_SetPropertyStr(ctx, obj, "clip", JS_NewCFunction(ctx, js_ctx_clip, "clip", 4));
    JS_SetPropertyStr(ctx, obj, "unclip", JS_NewCFunction(ctx, js_ctx_unclip, "unclip", 0));
    return obj;
}

/* ---- battery (sysfs power_supply, like Android's BatteryManager) ---- */

/* sysfs attributes report a bogus size, so read(2) directly instead of
 * going through read_file()'s fseek/ftell path. */
static int read_sysfs_int(const char *path, int *out) {
    int fd = open(path, O_RDONLY);
    if (fd < 0) {
        return 0;
    }
    char buf[32];
    ssize_t n = read(fd, buf, sizeof(buf) - 1);
    close(fd);
    if (n <= 0) {
        return 0;
    }
    buf[n] = '\0';
    char *end = NULL;
    long v = strtol(buf, &end, 10);
    if (end == buf) {
        return 0;
    }
    if (out) *out = (int)v;
    return 1;
}

static int read_battery_percent(void) {
    DIR *d = opendir("/sys/class/power_supply");
    if (!d) {
        return -1;  /* unknown: widgets show N/A rather than a made-up 100 */
    }
    int percent = -1;
    struct dirent *ent;
    while ((ent = readdir(d)) != NULL && percent < 0) {
        if (ent->d_name[0] == '.') continue;
        /* Skip AC/USB/wireless supplies — only a battery has a real capacity. */
        char type_path[512];
        snprintf(type_path, sizeof(type_path), "/sys/class/power_supply/%s/type", ent->d_name);
        int fd = open(type_path, O_RDONLY);
        if (fd >= 0) {
            char type[32];
            ssize_t tn = read(fd, type, sizeof(type) - 1);
            close(fd);
            if (tn > 0) {
                type[tn] = '\0';
                if (strncasecmp(type, "Battery", 7) != 0) {
                    continue;
                }
            }
        }
        char path[512];
        snprintf(path, sizeof(path), "/sys/class/power_supply/%s/capacity", ent->d_name);
        int v = 0;
        if (read_sysfs_int(path, &v) && v >= 0 && v <= 100) {
            percent = v;
        }
    }
    closedir(d);
    return percent;
}

/* ---- clipboard (file-backed; no system clipboard on Kindle) ---- */

static JSValue js_env_clipboard_set(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    Runner *r = runner(ctx);
    if (!r || !r->clipboard_path || argc < 1) {
        return JS_NewBool(ctx, 0);
    }
    const char *text = JS_ToCString(ctx, argv[0]);
    if (!text) {
        return JS_NewBool(ctx, 0);
    }
    int ok = write_file_atomic(r->clipboard_path, text, strlen(text), 0) == 0;
    JS_FreeCString(ctx, text);
    return JS_NewBool(ctx, ok);
}

static JSValue js_env_clipboard_get(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    (void)argc;
    (void)argv;
    Runner *r = runner(ctx);
    if (!r || !r->clipboard_path) {
        return JS_NULL;
    }
    size_t len = 0;
    char *data = read_file(r->clipboard_path, &len);
    if (!data) {
        return JS_NULL;
    }
    JSValue out = JS_NewStringLen(ctx, data, len);
    free(data);
    return out;
}

/* ---- env.http (async, backed by the device's curl binary) ---- */

#define HTTP_STATUS_MARKER "\n__BERRRY_HTTP_STATUS__"
#define HTTP_MAX_BODY (8 * 1024 * 1024)

/* Last occurrence of the status marker curl appends via -w. */
static char *find_status_marker(char *buf, size_t len) {
    size_t mlen = strlen(HTTP_STATUS_MARKER);
    if (!buf || len < mlen) return NULL;
    for (size_t i = len - mlen + 1; i-- > 0;) {
        if (memcmp(buf + i, HTTP_STATUS_MARKER, mlen) == 0) {
            return buf + i;
        }
    }
    return NULL;
}

/* Like js_object_string_prop, but only for real strings: a missing property
 * would otherwise stringify to "undefined" and end up on the curl command line. */
static char *js_object_opt_string(JSContext *ctx, JSValueConst obj, const char *name) {
    JSValue v = JS_GetPropertyStr(ctx, obj, name);
    char *out = NULL;
    if (JS_IsString(v)) {
        const char *s = JS_ToCString(ctx, v);
        if (s && *s) {
            out = xstrdup(s);
        }
        if (s) JS_FreeCString(ctx, s);
    }
    JS_FreeValue(ctx, v);
    return out;
}

static const char *resolve_curl(void) {
    static const char *cached = NULL;
    if (cached) return cached;
    static const char *candidates[] = {
        "/usr/bin/curl",
        "/mnt/us/extensions/berrry-os/bin/curl",
        "/usr/local/bin/curl",
        NULL
    };
    for (int i = 0; candidates[i]; i++) {
        if (access(candidates[i], X_OK) == 0) {
            cached = candidates[i];
            return cached;
        }
    }
    cached = "curl";
    return cached;
}

static void http_req_reset(HttpReq *req) {
    if (!req) return;
    if (req->fd >= 0) close(req->fd);
    free(req->buf);
    free(req->url);
    req->fd = -1;
    req->pid = -1;
    req->buf = NULL;
    req->url = NULL;
    req->len = 0;
    req->cap = 0;
    req->active = 0;
}

static void http_req_free(JSContext *ctx, HttpReq *req) {
    if (!req) return;
    if (ctx && !JS_IsUndefined(req->callback)) {
        JS_FreeValue(ctx, req->callback);
    }
    req->callback = JS_UNDEFINED;
    http_req_reset(req);
}

static void http_free_all(JSContext *ctx, Runner *r) {
    if (!r) return;
    for (int i = 0; i < MAX_HTTP_REQS; i++) {
        HttpReq *req = &r->http_reqs[i];
        if (req->pid > 0) {
            kill(req->pid, SIGKILL);
            waitpid(req->pid, NULL, 0);
        }
        http_req_free(ctx, req);
    }
}

/* Deliver {status, body, json, error} to the widget callback. */
static void http_dispatch(JSContext *ctx, Runner *r, HttpReq *req, int exit_code) {
    JSValue resp = JS_NewObject(ctx);
    int status = 0;
    const char *body = req->buf ? req->buf : "";
    size_t body_len = req->len;

    char *marker = find_status_marker(req->buf, req->len);
    if (marker) {
        status = atoi(marker + strlen(HTTP_STATUS_MARKER));
        body_len = (size_t)(marker - req->buf);
        /* JS_ParseJSON needs the slice NUL-terminated; the buffer is ours and
         * the marker tail is no longer needed. */
        *marker = '\0';
    }

    JS_SetPropertyStr(ctx, resp, "status", JS_NewInt32(ctx, status));
    JS_SetPropertyStr(ctx, resp, "body", JS_NewStringLen(ctx, body, body_len));
    if (exit_code != 0 && status == 0) {
        char err[128];
        snprintf(err, sizeof(err), "curl exit %d", exit_code);
        JS_SetPropertyStr(ctx, resp, "error", JS_NewString(ctx, err));
    } else {
        JS_SetPropertyStr(ctx, resp, "error", JS_NULL);
    }

    JSValue json = JS_ParseJSON(ctx, body, body_len, "<http>");
    if (JS_IsException(json)) {
        JS_FreeValue(ctx, JS_GetException(ctx));
        json = JS_NULL;
    }
    JS_SetPropertyStr(ctx, resp, "json", json);

    if (!JS_IsUndefined(req->callback) && JS_IsFunction(ctx, req->callback)) {
        JSValue ret = JS_Call(ctx, req->callback, JS_UNDEFINED, 1, (JSValueConst *)&resp);
        if (JS_IsException(ret)) {
            dump_exception(ctx);
        }
        JS_FreeValue(ctx, ret);
    }
    JS_FreeValue(ctx, resp);
    printf("http_done status=%d bytes=%d url=%s\n", status, (int)body_len,
           req->url ? req->url : "(none)");
    fflush(stdout);
    r->pending_render = 1;
}

/* Read whatever is ready; dispatch finished requests. Returns completions. */
static int http_pump(JSContext *ctx, Runner *r) {
    if (!r || r->http_active == 0) {
        return 0;
    }
    int completed = 0;
    for (int i = 0; i < MAX_HTTP_REQS; i++) {
        HttpReq *req = &r->http_reqs[i];
        if (!req->active) continue;
        for (;;) {
            if (req->len + 4096 > req->cap) {
                size_t next = req->cap ? req->cap * 2 : 8192;
                if (next > HTTP_MAX_BODY) next = HTTP_MAX_BODY;
                if (next <= req->len) break;
                char *grown = (char *)realloc(req->buf, next + 1);
                if (!grown) break;
                req->buf = grown;
                req->cap = next;
            }
            ssize_t n = read(req->fd, req->buf + req->len, req->cap - req->len);
            if (n > 0) {
                req->len += (size_t)n;
                req->buf[req->len] = '\0';
                continue;
            }
            if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
                break;
            }
            /* EOF or error: the child is done. */
            int stat_loc = 0;
            int exit_code = 0;
            if (req->pid > 0 && waitpid(req->pid, &stat_loc, 0) == req->pid) {
                exit_code = WIFEXITED(stat_loc) ? WEXITSTATUS(stat_loc) : -1;
            }
            req->pid = -1;
            http_dispatch(ctx, r, req, exit_code);
            http_req_free(ctx, req);
            r->http_active--;
            completed++;
            break;
        }
    }
    return completed;
}

#ifdef BERRRY_IOS
extern JSValue berrry_ios_http(JSContext *, int, JSValueConst *);
#endif
static JSValue js_env_http(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
#ifdef BERRRY_IOS
    return berrry_ios_http(ctx, argc, argv);
#else
    (void)this_val;
    Runner *r = runner(ctx);
    if (!r || argc < 1) {
        return JS_UNDEFINED;
    }
    const char *url = JS_ToCString(ctx, argv[0]);
    if (!url || !*url) {
        if (url) JS_FreeCString(ctx, url);
        return JS_UNDEFINED;
    }

    HttpReq *req = NULL;
    for (int i = 0; i < MAX_HTTP_REQS; i++) {
        if (!r->http_reqs[i].active) {
            req = &r->http_reqs[i];
            break;
        }
    }
    if (!req) {
        fprintf(stderr, "http: too many in-flight requests, dropping %s\n", url);
        JS_FreeCString(ctx, url);
        return JS_UNDEFINED;
    }

    char *method = NULL;
    char *body = NULL;
    char *headers[HTTP_MAX_HEADERS];
    int header_count = 0;
    /* A function in slot 1 is the callback, not options — and a missing
     * property must stay NULL, never the string "undefined". */
    if (argc >= 2 && JS_IsObject(argv[1]) && !JS_IsFunction(ctx, argv[1])) {
        method = js_object_opt_string(ctx, argv[1], "method");
        body = js_object_opt_string(ctx, argv[1], "body");
        JSValue h = JS_GetPropertyStr(ctx, argv[1], "headers");
        if (JS_IsObject(h)) {
            JSPropertyEnum *props = NULL;
            uint32_t count = 0;
            if (JS_GetOwnPropertyNames(ctx, &props, &count, h, JS_GPN_STRING_MASK) == 0) {
                for (uint32_t i = 0; i < count && header_count < HTTP_MAX_HEADERS; i++) {
                    const char *key = JS_AtomToCString(ctx, props[i].atom);
                    JSValue v = JS_GetProperty(ctx, h, props[i].atom);
                    const char *val = JS_ToCString(ctx, v);
                    if (key && val) {
                        size_t n = strlen(key) + strlen(val) + 3;
                        char *line = (char *)malloc(n);
                        if (line) {
                            snprintf(line, n, "%s: %s", key, val);
                            headers[header_count++] = line;
                        }
                    }
                    if (val) JS_FreeCString(ctx, val);
                    if (key) JS_FreeCString(ctx, key);
                    JS_FreeValue(ctx, v);
                    JS_FreeAtom(ctx, props[i].atom);
                }
                js_free(ctx, props);
            }
        }
        JS_FreeValue(ctx, h);
    }

    JSValue callback = JS_UNDEFINED;
    int cb_idx = (argc >= 3) ? 2 : 1;
    if (cb_idx < argc && JS_IsFunction(ctx, argv[cb_idx])) {
        callback = JS_DupValue(ctx, argv[cb_idx]);
    }

    const char *argvv[16 + HTTP_MAX_HEADERS * 2];
    int n = 0;
    argvv[n++] = resolve_curl();
    argvv[n++] = "-s";
    argvv[n++] = "-S";
    argvv[n++] = "-L";
    argvv[n++] = "--max-time";
    argvv[n++] = "30";
    argvv[n++] = "-w";
    argvv[n++] = HTTP_STATUS_MARKER "%{http_code}";
    if (method && *method) {
        argvv[n++] = "-X";
        argvv[n++] = method;
    }
    for (int i = 0; i < header_count; i++) {
        argvv[n++] = "-H";
        argvv[n++] = headers[i];
    }
    if (body) {
        argvv[n++] = "--data-binary";
        argvv[n++] = body;
    }
    argvv[n++] = url;
    argvv[n] = NULL;

    int pipefd[2];
    if (pipe(pipefd) != 0) {
        goto fail;
    }
    pid_t pid = fork();
    if (pid < 0) {
        close(pipefd[0]);
        close(pipefd[1]);
        goto fail;
    }
    if (pid == 0) {
        dup2(pipefd[1], STDOUT_FILENO);
        close(pipefd[0]);
        close(pipefd[1]);
        int devnull = open("/dev/null", O_WRONLY);
        if (devnull >= 0) {
            dup2(devnull, STDERR_FILENO);
            close(devnull);
        }
        execv(argvv[0], (char *const *)argvv);
        execvp("curl", (char *const *)argvv);
        _exit(127);
    }

    close(pipefd[1]);
    fcntl(pipefd[0], F_SETFL, fcntl(pipefd[0], F_GETFL, 0) | O_NONBLOCK);
    req->active = 1;
    req->fd = pipefd[0];
    req->pid = pid;
    req->buf = NULL;
    req->len = 0;
    req->cap = 0;
    req->callback = callback;
    req->url = xstrdup(url);
    r->http_active++;
    printf("http_start pid=%d url=%s\n", (int)pid, url);
    fflush(stdout);

    for (int i = 0; i < header_count; i++) free(headers[i]);
    free(method);
    free(body);
    JS_FreeCString(ctx, url);
    return JS_UNDEFINED;

fail:
    for (int i = 0; i < header_count; i++) free(headers[i]);
    free(method);
    free(body);
    if (!JS_IsUndefined(callback)) JS_FreeValue(ctx, callback);
    JS_FreeCString(ctx, url);
    return JS_UNDEFINED;
#endif
}

/* Call globalThis.<factory>(env) and hang the result off env.<prop>, if the
 * factory is there at all. Mirrors what the testbed's jni_bridge_register()
 * does per env build, and does nothing when --fakes was not passed. */
static void install_fake_env_prop(JSContext *ctx, JSValue env,
                                  const char *factory, const char *prop) {
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue mk = JS_GetPropertyStr(ctx, global, factory);
    if (JS_IsFunction(ctx, mk)) {
        JSValue arg = JS_DupValue(ctx, env);
        JSValue made = JS_Call(ctx, mk, JS_UNDEFINED, 1, &arg);
        JS_FreeValue(ctx, arg);
        if (JS_IsException(made)) {
            dump_exception(ctx);
            JS_FreeValue(ctx, made);
        } else if (JS_IsObject(made)) {
            JS_SetPropertyStr(ctx, env, prop, made);
        } else {
            JS_FreeValue(ctx, made);
        }
    }
    JS_FreeValue(ctx, mk);
    JS_FreeValue(ctx, global);
}

static void update_env_geometry(JSContext *ctx, Runner *r, JSValue env) {
    JS_SetPropertyStr(ctx, env, "w", JS_NewInt32(ctx, r->width));
    JS_SetPropertyStr(ctx, env, "h", JS_NewInt32(ctx, r->height));
    JS_SetPropertyStr(ctx, env, "scale", JS_NewFloat64(ctx, r->ui_scale));

    JSValue screen = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, screen, "w", JS_NewInt32(ctx, r->width));
    JS_SetPropertyStr(ctx, screen, "h", JS_NewInt32(ctx, r->height));
    JS_SetPropertyStr(ctx, screen, "dpi", JS_NewInt32(ctx, r->screen_dpi));
    JS_SetPropertyStr(ctx, screen, "scale", JS_NewFloat64(ctx, r->ui_scale));
    JS_SetPropertyStr(ctx, screen, "physicalWidthMm", JS_NewInt32(ctx, r->screen_w_mm));
    JS_SetPropertyStr(ctx, screen, "physicalHeightMm", JS_NewInt32(ctx, r->screen_h_mm));
    JS_SetPropertyStr(ctx, screen, "dpiSource", JS_NewString(ctx, r->dpi_source));
    JS_SetPropertyStr(ctx, screen, "safeInsetLeft", JS_NewInt32(ctx, r->screen_safe_left));
    JS_SetPropertyStr(ctx, screen, "safeInsetTop", JS_NewInt32(ctx, r->screen_safe_top));
    JS_SetPropertyStr(ctx, screen, "safeInsetRight", JS_NewInt32(ctx, r->screen_safe_right));
    JS_SetPropertyStr(ctx, screen, "safeInsetBottom", JS_NewInt32(ctx, r->screen_safe_bottom));
    JS_SetPropertyStr(ctx, screen, "cutoutLeft", JS_NewInt32(ctx, r->screen_cutout_left));
    JS_SetPropertyStr(ctx, screen, "cutoutTop", JS_NewInt32(ctx, r->screen_cutout_top));
    JS_SetPropertyStr(ctx, screen, "cutoutRight", JS_NewInt32(ctx, r->screen_cutout_right));
    JS_SetPropertyStr(ctx, screen, "cutoutBottom", JS_NewInt32(ctx, r->screen_cutout_bottom));
    JS_SetPropertyStr(ctx, screen, "cornerRadius", JS_NewInt32(ctx, r->screen_corner_radius));
    JS_SetPropertyStr(ctx, screen, "cornerRadiusTopLeft", JS_NewInt32(ctx, r->screen_corner_radius));
    JS_SetPropertyStr(ctx, screen, "cornerRadiusTopRight", JS_NewInt32(ctx, r->screen_corner_radius));
    JS_SetPropertyStr(ctx, screen, "cornerRadiusBottomRight", JS_NewInt32(ctx, r->screen_corner_radius));
    JS_SetPropertyStr(ctx, screen, "cornerRadiusBottomLeft", JS_NewInt32(ctx, r->screen_corner_radius));
    JS_SetPropertyStr(ctx, screen, "roundedCorners", JS_NewBool(ctx, r->screen_corner_radius > 0));
    JS_SetPropertyStr(ctx, env, "screen", screen);

    JSValue metrics = JS_NewObject(ctx);
    double px_per_mm_x = r->screen_w_mm > 0 ? (double)r->width / (double)r->screen_w_mm : (double)r->screen_dpi / 25.4;
    double px_per_mm_y = r->screen_h_mm > 0 ? (double)r->height / (double)r->screen_h_mm : (double)r->screen_dpi / 25.4;
    double px_per_mm = (px_per_mm_x + px_per_mm_y) * 0.5;
    JS_SetPropertyStr(ctx, metrics, "pxPerMm", JS_NewFloat64(ctx, px_per_mm));
    JS_SetPropertyStr(ctx, metrics, "pxPerMmX", JS_NewFloat64(ctx, px_per_mm_x));
    JS_SetPropertyStr(ctx, metrics, "pxPerMmY", JS_NewFloat64(ctx, px_per_mm_y));
    JS_SetPropertyStr(ctx, metrics, "minTouchPx", JS_NewInt32(ctx, round_double(px_per_mm * 7.0)));
    JS_SetPropertyStr(ctx, metrics, "comfortableTouchPx", JS_NewInt32(ctx, round_double(px_per_mm * 9.0)));
    JS_SetPropertyStr(ctx, metrics, "hairlinePx", JS_NewInt32(ctx, r->screen_dpi >= 250 ? 2 : 1));
    JS_SetPropertyStr(ctx, metrics, "densityScale", JS_NewFloat64(ctx, r->ui_scale));
    JS_SetPropertyStr(ctx, metrics, "fontScale", JS_NewFloat64(ctx, r->ui_scale));
    JS_SetPropertyStr(ctx, env, "metrics", metrics);

}

static JSValue make_env(JSContext *ctx, Runner *r, const Options *opts) {
    JSValue env = JS_NewObject(ctx);
    update_env_geometry(ctx, r, env);

    JSValue params = JS_NewObject(ctx);
    if (opts->param_format) {
        JS_SetPropertyStr(ctx, params, "format", JS_NewString(ctx, opts->param_format));
    }
    /* --params '{"k":"v"}': params-driven widgets (ask, pick, venue detail) are
     * otherwise unreachable off-device -- they render only their empty default
     * because nothing supplies the params a caller would pass. */
    if (opts->params_json && *opts->params_json) {
        JSValue parsed = JS_ParseJSON(ctx, opts->params_json, strlen(opts->params_json), "<params>");
        if (JS_IsException(parsed)) {
            JSValue ex = JS_GetException(ctx);
            const char *msg = JS_ToCString(ctx, ex);
            fprintf(stderr, "bad --params JSON: %s\n", msg ? msg : "?");
            if (msg) JS_FreeCString(ctx, msg);
            JS_FreeValue(ctx, ex);
            JS_FreeValue(ctx, parsed);
        } else if (JS_IsObject(parsed)) {
            JSPropertyEnum *tab = NULL;
            uint32_t n = 0;
            if (JS_GetOwnPropertyNames(ctx, &tab, &n, parsed, JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) == 0) {
                for (uint32_t i = 0; i < n; i++) {
                    JSValue v = JS_GetProperty(ctx, parsed, tab[i].atom);
                    const char *k = JS_AtomToCString(ctx, tab[i].atom);
                    if (k) {
                        JS_SetPropertyStr(ctx, params, k, JS_DupValue(ctx, v));
                        JS_FreeCString(ctx, k);
                    }
                    JS_FreeValue(ctx, v);
                    JS_FreeAtom(ctx, tab[i].atom);
                }
                js_free(ctx, tab);
            }
            JS_FreeValue(ctx, parsed);
        } else {
            JS_FreeValue(ctx, parsed);
        }
    }
    JS_SetPropertyStr(ctx, env, "params", params);
    JS_SetPropertyStr(ctx, env, "state", load_state(ctx, opts->state_path));

    JSValue touch = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, touch, "active", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, touch, "down", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, touch, "x", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, touch, "y", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, touch, "downX", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, touch, "downY", JS_NewInt32(ctx, 0));
    JSValue input = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, input, "touch", touch);
    JS_SetPropertyStr(ctx, input, "hit", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "pressed", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "key", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "text", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "rawText", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "keyCode", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "rawKeyCode", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "sym", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "alt", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "ctrl", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "command", JS_NewBool(ctx, 0));
    JSValue swipe = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, swipe, "active", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, swipe, "dir", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, input, "swipe", swipe);
    JSValue drag = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, drag, "startX", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, drag, "startY", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, drag, "x", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, drag, "y", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, drag, "active", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, drag, "ended", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, input, "drag", drag);
    JS_SetPropertyStr(ctx, env, "input", input);

    JSValue system = JS_NewObject(ctx);
    JSValue now = JS_Eval(ctx, "new Date()", strlen("new Date()"), "<date>", JS_EVAL_TYPE_GLOBAL);
    JS_SetPropertyStr(ctx, system, "time", now);
    JS_SetPropertyStr(ctx, system, "battery", JS_NewInt32(ctx, read_battery_percent()));
    JS_SetPropertyStr(ctx, system, "platform", JS_NewString(ctx, "kindle"));
    const char *terminal_profile = getenv("BERRRY_TERMINAL_PROFILE");
    if (terminal_profile && *terminal_profile) {
        JS_SetPropertyStr(ctx, system, "terminalProfile", JS_NewString(ctx, terminal_profile));
    }
    JS_SetPropertyStr(ctx, env, "system", system);

    JSValue caps = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, caps, "kindle", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, caps, "android", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "androidJni", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "contentProvider", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "contactsProvider", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "calendarProvider", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "localContentDb", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "fsRead", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, caps, "fsWrite", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, caps, "timers", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, caps, "childRender", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, caps, "routeStack", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, caps, "touch", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, caps, "hardwareKeyboard", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "overlayKeyboard", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, caps, "framebuffer", JS_NewBool(ctx, r->has_fb ? 1 : 0));
    JS_SetPropertyStr(ctx, caps, "eink", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, caps, "audio", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "audioCapture", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "bluetoothAudio", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "camera", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "flashlight", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "gps", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "telephony", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "sms", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "emailAccount", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "network", JS_NewBool(ctx, access(resolve_curl(), X_OK) == 0));
    JS_SetPropertyStr(ctx, caps, "webview", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "browser", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "maps", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "wifiControl", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "bluetoothControl", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "pty", JS_NewBool(ctx, BERRRY_HAVE_PTY ? 1 : 0));
    JS_SetPropertyStr(ctx, caps, "terminal", JS_NewBool(ctx, BERRRY_HAVE_PTY ? 1 : 0));
    JS_SetPropertyStr(ctx, caps, "opengl", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "haptics", JS_NewBool(ctx, 0));
    /* Handing off to other apps: a host sets these true when it can. */
    JS_SetPropertyStr(ctx, caps, "share", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "openUrl", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "appLaunch", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "appList", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "deepLink", JS_NewBool(ctx, 0));
#ifdef BERRRY_IOS
    JS_SetPropertyStr(ctx, system, "platform", JS_NewString(ctx, "ios"));
    JS_SetPropertyStr(ctx, caps, "ios", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, caps, "kindle", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "eink", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, caps, "framebuffer", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, caps, "network", JS_NewBool(ctx, 1));
#endif
    JS_SetPropertyStr(ctx, env, "capabilities", caps);

    JS_SetPropertyStr(ctx, env, "_cache", JS_NewObject(ctx));
    JS_SetPropertyStr(ctx, env, "_cacheShared",
                      load_seed_object(ctx, opts->cache_shared_json, "--cache-shared"));
    JS_SetPropertyStr(ctx, env, "_scratch", JS_NewObject(ctx));
    JS_SetPropertyStr(ctx, env, "_embeddedState", load_child_state(ctx, opts->state_path));
    JS_SetPropertyStr(ctx, env, "_embeddedInited", JS_NewObject(ctx));
    JS_SetPropertyStr(ctx, env, "_embeddedRuntimeState", JS_NewObject(ctx));
    JS_SetPropertyStr(ctx, env, "_embeddedRuntimeInited", JS_NewObject(ctx));
    JS_SetPropertyStr(ctx, env, "keyboardVisible", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, env, "keyboardMode", JS_NewString(ctx, "text"));
    JS_SetPropertyStr(ctx, env, "_keyboardSuppressed", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, env, "_keyboardRendered", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, env, "cache",
                      JS_NewCFunctionMagic(ctx, js_env_store, "cache", 2, JS_CFUNC_generic_magic, 0));
    JS_SetPropertyStr(ctx, env, "cacheShared",
                      JS_NewCFunctionMagic(ctx, js_env_store, "cacheShared", 2, JS_CFUNC_generic_magic, 1));
    JS_SetPropertyStr(ctx, env, "scratch",
                      JS_NewCFunctionMagic(ctx, js_env_store, "scratch", 2, JS_CFUNC_generic_magic, 2));

    JSValue fs = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, fs, "read", JS_NewCFunction(ctx, js_env_fs_read, "read", 1));
    JS_SetPropertyStr(ctx, fs, "readAbs", JS_NewCFunction(ctx, js_env_fs_read, "readAbs", 1));
    JS_SetPropertyStr(ctx, fs, "readHead", JS_NewCFunction(ctx, js_env_fs_read_head, "readHead", 2));
    JS_SetPropertyStr(ctx, fs, "readTail", JS_NewCFunction(ctx, js_env_fs_read_tail, "readTail", 2));
    JS_SetPropertyStr(ctx, fs, "stat", JS_NewCFunction(ctx, js_env_fs_stat, "stat", 1));
    JS_SetPropertyStr(ctx, fs, "readDir", JS_NewCFunction(ctx, js_env_fs_read_dir, "readDir", 1));
    JS_SetPropertyStr(ctx, fs, "readDirStat", JS_NewCFunction(ctx, js_env_fs_read_dir_stat, "readDirStat", 1));
    JS_SetPropertyStr(ctx, fs, "write", JS_NewCFunction(ctx, js_env_fs_write, "write", 2));
    JS_SetPropertyStr(ctx, fs, "writeBytes", JS_NewCFunction(ctx, js_env_fs_write_bytes, "writeBytes", 2));
    JS_SetPropertyStr(ctx, fs, "unlink", JS_NewCFunction(ctx, js_env_fs_unlink, "unlink", 1));
    JS_SetPropertyStr(ctx, env, "fs", fs);

    JSValue clipboard = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, clipboard, "set", JS_NewCFunction(ctx, js_env_clipboard_set, "set", 1));
    JS_SetPropertyStr(ctx, clipboard, "get", JS_NewCFunction(ctx, js_env_clipboard_get, "get", 0));
    JS_SetPropertyStr(ctx, env, "clipboard", clipboard);

    JS_SetPropertyStr(ctx, env, "http", JS_NewCFunction(ctx, js_env_http, "http", 3));
    JS_SetPropertyStr(ctx, env, "image", JS_NewCFunction(ctx, js_env_image, "image", 6));
    JS_SetPropertyStr(ctx, env, "imageInfo", JS_NewCFunction(ctx, js_env_image_info, "imageInfo", 1));
    JS_SetPropertyStr(ctx, env, "imageLuma", JS_NewCFunction(ctx, js_env_image_luma, "imageLuma", 1));
    JS_SetPropertyStr(ctx, env, "imagePixels", JS_NewCFunction(ctx, js_env_image_pixels, "imagePixels", 2));

    JS_SetPropertyStr(ctx, env, "timer", JS_NewCFunction(ctx, js_env_timer, "timer", 1));
    JS_SetPropertyStr(ctx, env, "timeout", JS_NewCFunction(ctx, js_env_timer, "timeout", 1));
    JS_SetPropertyStr(ctx, env, "cancelTimers", JS_NewCFunction(ctx, js_env_cancel_timers, "cancelTimers", 0));
    JS_SetPropertyStr(ctx, env, "showKeyboard", JS_NewCFunction(ctx, js_env_show_keyboard, "showKeyboard", 1));
    JS_SetPropertyStr(ctx, env, "hideKeyboard", JS_NewCFunction(ctx, js_env_hide_keyboard, "hideKeyboard", 0));
    JS_SetPropertyStr(ctx, env, "fileExists", JS_NewCFunction(ctx, js_env_file_exists, "fileExists", 1));
    JS_SetPropertyStr(ctx, env, "hitZone", JS_NewCFunction(ctx, js_env_hit_zone, "hitZone", 5));
    JS_SetPropertyStr(ctx, env, "hasFocus", JS_NewCFunction(ctx, js_env_has_focus, "hasFocus", 0));
    JS_SetPropertyStr(ctx, env, "back", JS_NewCFunction(ctx, js_env_back, "back", 0));
    JS_SetPropertyStr(ctx, env, "navigate", JS_NewCFunction(ctx, js_env_navigate, "navigate", 2));
    JS_SetPropertyStr(ctx, env, "close", JS_NewCFunction(ctx, js_env_close, "close", 2));
    JS_SetPropertyStr(ctx, env, "render", JS_NewCFunction(ctx, js_env_render, "render", 2));
    JS_SetPropertyStr(ctx, env, "renderIcon", JS_NewCFunction(ctx, js_env_render_icon, "renderIcon", 2));
    JS_SetPropertyStr(ctx, env, "termStart", JS_NewCFunction(ctx, js_env_term_start, "termStart", 2));
#ifdef BERRRY_IOS
    JS_SetPropertyStr(ctx, env, "termExecute", JS_NewCFunction(ctx, js_env_term_execute, "termExecute", 2));
#endif
    JS_SetPropertyStr(ctx, env, "termWrite", JS_NewCFunction(ctx, js_env_term_write, "termWrite", 2));
    JS_SetPropertyStr(ctx, env, "termPaste", JS_NewCFunction(ctx, js_env_term_paste, "termPaste", 2));
    JS_SetPropertyStr(ctx, env, "termKey", JS_NewCFunction(ctx, js_env_term_key, "termKey", 2));
    JS_SetPropertyStr(ctx, env, "termCtrl", JS_NewCFunction(ctx, js_env_term_ctrl, "termCtrl", 2));
    JS_SetPropertyStr(ctx, env, "termGetLines", JS_NewCFunction(ctx, js_env_term_get_lines, "termGetLines", 1));
    JS_SetPropertyStr(ctx, env, "termConsumeOpenUrl", JS_NewCFunction(ctx, js_env_term_consume_open_url, "termConsumeOpenUrl", 1));
    JS_SetPropertyStr(ctx, env, "termConsumeBell", JS_NewCFunction(ctx, js_env_term_consume_bell, "termConsumeBell", 1));
    JS_SetPropertyStr(ctx, env, "termResize", JS_NewCFunction(ctx, js_env_term_resize, "termResize", 3));
    JS_SetPropertyStr(ctx, env, "termAlive", JS_NewCFunction(ctx, js_env_term_alive, "termAlive", 1));
    JS_SetPropertyStr(ctx, env, "termKill", JS_NewCFunction(ctx, js_env_term_kill, "termKill", 1));
    JS_SetPropertyStr(ctx, env, "termScroll", JS_NewCFunction(ctx, js_env_term_scroll, "termScroll", 2));
    JS_SetPropertyStr(ctx, env, "log", JS_NewCFunction(ctx, js_print, "log", 1));

    // iOS has a fast display but no retained compositor. Leave layers absent
    // so widgets draw their static fallback (including the selected pager dot).
#ifndef BERRRY_IOS
    JSValue layers = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, layers, "card", JS_NewCFunction(ctx, js_env_layers_true, "card", 2));
    JS_SetPropertyStr(ctx, layers, "to", JS_NewCFunction(ctx, js_env_layers_true, "to", 2));
    JS_SetPropertyStr(ctx, layers, "present", JS_NewCFunction(ctx, js_env_layers_present, "present", 1));
    JS_SetPropertyStr(ctx, layers, "discard", JS_NewCFunction(ctx, js_env_layers_clear, "discard", 1));
    JS_SetPropertyStr(ctx, layers, "clear", JS_NewCFunction(ctx, js_env_layers_clear, "clear", 0));
    JS_SetPropertyStr(ctx, layers, "stats", JS_NewCFunction(ctx, js_env_layers_stats, "stats", 0));
    JS_SetPropertyStr(ctx, env, "layers", layers);
#endif

    /* env.jni / env.web exist only under --fakes. Left undefined otherwise, on
     * purpose: a widget that reaches for a content provider on a host that has
     * none should fail loudly rather than read an empty table and render an
     * "everything is fine, you have no contacts" screen. */
    install_fake_env_prop(ctx, env, "__tbMakeJni", "jni");
    install_fake_env_prop(ctx, env, "__tbMakeWeb", "web");
#ifdef BERRRY_IOS
    extern void berrry_ios_install_services(JSContext *, JSValue);
    berrry_ios_install_services(ctx, env);
#endif
    return env;
}

static void dump_exception(JSContext *ctx) {
    JSValue ex = JS_GetException(ctx);
    const char *s = JS_ToCString(ctx, ex);
    fprintf(stderr, "JS exception: %s\n", s ? s : "(unprintable)");
    JS_FreeCString(ctx, s);
    JSValue stack = JS_GetPropertyStr(ctx, ex, "stack");
    if (!JS_IsUndefined(stack)) {
        const char *st = JS_ToCString(ctx, stack);
        if (st) {
            fprintf(stderr, "%s\n", st);
            JS_FreeCString(ctx, st);
        }
    }
    JS_FreeValue(ctx, stack);
    JS_FreeValue(ctx, ex);
}

static int apply_stdlib_scale(JSContext *ctx, Runner *r) {
    double scale = r->ui_scale > 0.0 ? r->ui_scale : 1.0;
    if (scale > 0.999 && scale < 1.001) {
        return 0;
    }
    char buf[768];
    snprintf(buf, sizeof(buf),
             "(function(s){"
             "if(typeof _scaleApplied!=='undefined')return;"
             "_scaleApplied=true;"
             "if(typeof PAD!=='undefined')PAD=Math.round(PAD*s);"
             "if(typeof GAP!=='undefined')GAP=Math.round(GAP*s);"
             "if(typeof RULE!=='undefined')RULE=Math.max(2,Math.round(RULE*s));"
             "if(typeof FONT==='object')for(var k in FONT)FONT[k]=Math.round(FONT[k]*s);"
             "})(%.12g);", scale);
    JSValue v = JS_Eval(ctx, buf, strlen(buf), "<scale>", JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(v)) {
        dump_exception(ctx);
        JS_FreeValue(ctx, v);
        return -1;
    }
    JS_FreeValue(ctx, v);
    return 0;
}

static int eval_file(JSContext *ctx, const char *path, int required) {
    if (!path || !*path) {
        return 0;
    }
    size_t len = 0;
    char *src = read_file(path, &len);
    if (!src) {
        return required ? -1 : 0;
    }
    JSValue v = JS_Eval(ctx, src, len, path, JS_EVAL_TYPE_GLOBAL);
    free(src);
    if (JS_IsException(v)) {
        dump_exception(ctx);
        JS_FreeValue(ctx, v);
        return -1;
    }
    JS_FreeValue(ctx, v);
    return 0;
}

static JSValue load_commonjs(JSContext *ctx, const char *path) {
    Runner *r = runner(ctx);
    char *resolved_path = realpath_or_dup(path);
    ModuleEntry *cached = find_module(r, resolved_path);
    if (cached) {
        JSValue out = JS_DupValue(ctx, cached->exports);
        free(resolved_path);
        return out;
    }

    size_t len = 0;
    char *src = read_file(resolved_path, &len);
    if (!src) {
        free(resolved_path);
        return JS_EXCEPTION;
    }
    const char *pre = "(function(module, exports, require) {\n";
    const char *post = "\n})";
    size_t wrapped_len = strlen(pre) + len + strlen(post);
    char *wrapped = (char *)malloc(wrapped_len + 1);
    if (!wrapped) {
        free(src);
        return JS_EXCEPTION;
    }
    memcpy(wrapped, pre, strlen(pre));
    memcpy(wrapped + strlen(pre), src, len);
    memcpy(wrapped + strlen(pre) + len, post, strlen(post) + 1);
    free(src);

    JSValue fun = JS_Eval(ctx, wrapped, wrapped_len, resolved_path, JS_EVAL_TYPE_GLOBAL);
    free(wrapped);
    if (JS_IsException(fun)) {
        free(resolved_path);
        return fun;
    }

    JSValue module = JS_NewObject(ctx);
    JSValue exports = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, module, "exports", JS_DupValue(ctx, exports));
    cache_module(r, resolved_path, ctx, exports);

    char *base_dir = dirname_dup(resolved_path);
    JSValue require_data[1] = { JS_NewString(ctx, base_dir) };
    JSValue require = JS_NewCFunctionData(ctx, js_require_data, 1, 0, 1, require_data);
    JS_FreeValue(ctx, require_data[0]);
    free(base_dir);

    JSValue args[3] = { module, exports, require };
    JSValue ret = JS_Call(ctx, fun, JS_UNDEFINED, 3, args);
    JS_FreeValue(ctx, fun);
    JS_FreeValue(ctx, exports);
    JS_FreeValue(ctx, require);
    if (JS_IsException(ret)) {
        JS_FreeValue(ctx, module);
        free(resolved_path);
        return ret;
    }
    JS_FreeValue(ctx, ret);
    JSValue module_exports = JS_GetPropertyStr(ctx, module, "exports");
    cache_module(r, resolved_path, ctx, module_exports);
    JS_FreeValue(ctx, module);
    free(resolved_path);
    return module_exports;
}

static int call_optional(JSContext *ctx, JSValueConst target, const char *name, JSValueConst arg) {
    JSValue fn = JS_GetPropertyStr(ctx, target, name);
    if (JS_IsUndefined(fn) || !JS_IsFunction(ctx, fn)) {
        JS_FreeValue(ctx, fn);
        return 0;
    }
    JSValue ret = JS_Call(ctx, fn, target, 1, &arg);
    JS_FreeValue(ctx, fn);
    if (JS_IsException(ret)) {
        dump_exception(ctx);
        JS_FreeValue(ctx, ret);
        return -1;
    }
    JS_FreeValue(ctx, ret);
    return 0;
}

static int module_has_on_input(JSContext *ctx, JSValueConst target) {
    JSValue fn = JS_GetPropertyStr(ctx, target, "onInput");
    int ok = JS_IsFunction(ctx, fn);
    JS_FreeValue(ctx, fn);
    return ok;
}

static int call_on_input(JSContext *ctx, JSValueConst target, JSValueConst events,
                         JSValueConst env_obj, int *render_neededp) {
    if (render_neededp) {
        *render_neededp = 0;
    }
    JSValue fn = JS_GetPropertyStr(ctx, target, "onInput");
    if (!JS_IsFunction(ctx, fn)) {
        JS_FreeValue(ctx, fn);
        return 0;
    }
    JSValue args[2] = { (JSValue)events, (JSValue)env_obj };
    JSValue ret = JS_Call(ctx, fn, target, 2, args);
    JS_FreeValue(ctx, fn);
    if (JS_IsException(ret)) {
        dump_exception(ctx);
        JS_FreeValue(ctx, ret);
        return -1;
    }
    if (render_neededp) {
        /* Two questions, historically one value. A boolean still answers only
         * "repaint me", which is what every existing widget means. An object
         * answers both: .repaint drives rendering, .handled will stop bubbling
         * once dispatch walks a chain (step 5).
         *
         * They must stay separable because on e-ink a repaint is not free -- a
         * full-screen GC16 is ~200ms and flashes. Collapsing them ("handled
         * implies repaint") would make an end-of-list swipe, which is handled
         * but changes nothing, pay for a refresh it does not need.
         * See docs/input-event-system.md, "Return-value semantics". */
        if (JS_IsObject(ret)) {
            JSValue rp = JS_GetPropertyStr(ctx, ret, "repaint");
            if (JS_IsUndefined(rp)) {
                JS_FreeValue(ctx, rp);
                rp = JS_GetPropertyStr(ctx, ret, "changed");
            }
            *render_neededp = JS_ToBool(ctx, rp) ? 1 : 0;
            JS_FreeValue(ctx, rp);
            JSValue hv = JS_GetPropertyStr(ctx, ret, "handled");
            g_last_on_input_handled = JS_IsUndefined(hv) ? -1 : (JS_ToBool(ctx, hv) ? 1 : 0);
            if (g_last_on_input_handled > 0) g_frame_claimed = 1;
            JS_FreeValue(ctx, hv);
        } else {
            *render_neededp = JS_ToBool(ctx, ret) ? 1 : 0;
            g_last_on_input_handled = -1;
        }
    }
    JS_FreeValue(ctx, ret);
    return 1;
}

static int call_render(JSContext *ctx, JSValueConst target, JSValueConst ctx_obj, JSValueConst env_obj) {
    JSValue fn = JS_GetPropertyStr(ctx, target, "render");
    if (!JS_IsFunction(ctx, fn)) {
        JS_FreeValue(ctx, fn);
        fprintf(stderr, "module exports.render is not a function\n");
        return -1;
    }
    JSValue args[2] = { (JSValue)ctx_obj, (JSValue)env_obj };
    JSValue ret = JS_Call(ctx, fn, target, 2, args);
    JS_FreeValue(ctx, fn);
    if (JS_IsException(ret)) {
        dump_exception(ctx);
        JS_FreeValue(ctx, ret);
        return -1;
    }
    JS_FreeValue(ctx, ret);
    return 0;
}

static void state_key_for_spec(const char *spec, char *out, size_t out_len) {
    if (!out || out_len == 0) {
        return;
    }
    if (!spec || !*spec || strncmp(spec, "app.home.launcher@", 18) == 0) {
        snprintf(out, out_len, "home");
        return;
    }
    if (strncmp(spec, "app.clock@full", 14) == 0) {
        snprintf(out, out_len, "clock-app");
        return;
    }
    if (strncmp(spec, "app.stopwatch@full", 18) == 0) {
        snprintf(out, out_len, "stopwatch");
        return;
    }
    if (strncmp(spec, "display.clock@", 14) == 0) {
        snprintf(out, out_len, "clock");
        return;
    }
    if (strncmp(spec, "display.date@", 13) == 0) {
        snprintf(out, out_len, "date");
        return;
    }

    size_t n = 0;
    for (const char *p = spec; *p && n + 1 < out_len; p++) {
        char ch = *p;
        if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')) {
            if (ch >= 'A' && ch <= 'Z') ch = (char)(ch - 'A' + 'a');
            out[n++] = ch;
        } else if (n > 0 && out[n - 1] != '-') {
            out[n++] = '-';
        }
    }
    while (n > 0 && out[n - 1] == '-') {
        n--;
    }
    if (n == 0) {
        snprintf(out, out_len, "route");
    } else {
        out[n] = '\0';
    }
}

static char *state_path_for_spec(const char *base_state_path, const char *spec) {
    char *dir = dirname_dup(base_state_path);
    char key[160];
    state_key_for_spec(spec, key, sizeof(key));
    char file[192];
    snprintf(file, sizeof(file), "%s.json", key);
    char *out = join_path(dir, file);
    free(dir);
    return out;
}

static char *json_stringify_or_empty(JSContext *ctx, JSValueConst value) {
    JSValue json = JS_JSONStringify(ctx, value, JS_UNDEFINED, JS_UNDEFINED);
    if (JS_IsException(json)) {
        JSValue ex = JS_GetException(ctx);
        JS_FreeValue(ctx, ex);
        return xstrdup("{}");
    }
    const char *s = JS_ToCString(ctx, json);
    char *out = xstrdup(s && *s ? s : "{}");
    if (s) JS_FreeCString(ctx, s);
    JS_FreeValue(ctx, json);
    return out;
}

static JSValue parse_json_object_or_empty(JSContext *ctx, const char *json) {
    if (!json || !*json) {
        return JS_NewObject(ctx);
    }
    JSValue value = JS_ParseJSON(ctx, json, strlen(json), "<route-params>");
    if (JS_IsException(value)) {
        JSValue ex = JS_GetException(ctx);
        JS_FreeValue(ctx, ex);
        return JS_NewObject(ctx);
    }
    if (!JS_IsObject(value)) {
        JS_FreeValue(ctx, value);
        return JS_NewObject(ctx);
    }
    return value;
}

static char *env_params_json(JSContext *ctx, JSValueConst env_obj) {
    JSValue params = JS_GetPropertyStr(ctx, env_obj, "params");
    char *out = JS_IsUndefined(params) || JS_IsNull(params) ? xstrdup("{}") : json_stringify_or_empty(ctx, params);
    JS_FreeValue(ctx, params);
    return out;
}

static char *fallback_params_json(JSContext *ctx, const char *spec, const char *reason) {
    JSValue params = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, params, "spec", JS_NewString(ctx, spec && *spec ? spec : "unknown"));
    JS_SetPropertyStr(ctx, params, "reason", JS_NewString(ctx, reason && *reason ? reason : "not available"));
    char *out = json_stringify_or_empty(ctx, params);
    JS_FreeValue(ctx, params);
    return out;
}

static void route_frame_clear(RouteFrame *frame) {
    if (!frame) {
        return;
    }
    free(frame->spec);
    free(frame->widget_path);
    free(frame->state_path);
    free(frame->params_json);
    memset(frame, 0, sizeof(*frame));
}

static void route_stack_free(RouteStack *stack) {
    if (!stack) {
        return;
    }
    for (int i = 0; i < stack->count; i++) {
        route_frame_clear(&stack->frames[i]);
    }
    stack->count = 0;
}

static void route_stack_push(RouteStack *stack, const char *spec, const char *widget_path, const char *state_path,
                             const char *params_json) {
    if (!stack || !spec || !widget_path || !state_path) {
        return;
    }
    if (stack->count >= MAX_ROUTE_STACK) {
        route_frame_clear(&stack->frames[0]);
        memmove(&stack->frames[0], &stack->frames[1], sizeof(RouteFrame) * (MAX_ROUTE_STACK - 1));
        memset(&stack->frames[MAX_ROUTE_STACK - 1], 0, sizeof(RouteFrame));
        stack->count = MAX_ROUTE_STACK - 1;
    }
    RouteFrame *frame = &stack->frames[stack->count++];
    frame->spec = xstrdup(spec);
    frame->widget_path = xstrdup(widget_path);
    frame->state_path = xstrdup(state_path);
    frame->params_json = xstrdup(params_json && *params_json ? params_json : "{}");
}

static int route_stack_pop(RouteStack *stack, RouteFrame *out) {
    if (!stack || !out || stack->count <= 0) {
        return 0;
    }
    stack->count--;
    *out = stack->frames[stack->count];
    memset(&stack->frames[stack->count], 0, sizeof(RouteFrame));
    return 1;
}

static char *take_pending_navigation(JSContext *ctx, JSValueConst env_obj, char **params_json_out) {
    if (params_json_out) {
        *params_json_out = xstrdup("{}");
    }
    JSValue nav = JS_GetPropertyStr(ctx, env_obj, "lastNavigation");
    if (JS_IsUndefined(nav) || JS_IsNull(nav)) {
        JS_FreeValue(ctx, nav);
        return NULL;
    }
    const char *s = JS_ToCString(ctx, nav);
    char *out = s && *s ? xstrdup(s) : NULL;
    if (s) {
        JS_FreeCString(ctx, s);
    }
    JS_FreeValue(ctx, nav);
    if (params_json_out) {
        JSValue params = JS_GetPropertyStr(ctx, env_obj, "lastNavigationParams");
        if (!JS_IsUndefined(params) && !JS_IsNull(params)) {
            free(*params_json_out);
            *params_json_out = json_stringify_or_empty(ctx, params);
        }
        JS_FreeValue(ctx, params);
    }
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "lastNavigation", JS_UNDEFINED);
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "lastNavigationParams", JS_UNDEFINED);
    return out;
}

/* Returns HOW MANY pops are pending, not whether any is. See
 * push_pending_back: two pops in one frame is the double-pop bug, and the
 * count is the only place it is visible. */
static int take_pending_back(JSContext *ctx, JSValueConst env_obj) {
    JSValue back = JS_GetPropertyStr(ctx, env_obj, "lastBack");
    int32_t pending = 0;
    JS_ToInt32(ctx, &pending, back);
    JS_FreeValue(ctx, back);
    if (pending < 0) pending = 0;
    if (pending) {
        JS_SetPropertyStr(ctx, (JSValue)env_obj, "lastBack", JS_NewInt32(ctx, 0));
    }
    return pending;
}

static void replace_env_state(JSContext *ctx, JSValueConst env_obj, const char *state_path,
                              const char *params_json, const char *spec) {
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "spec", JS_NewString(ctx, spec && *spec ? spec : ""));
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "state", load_state(ctx, state_path));
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "_embeddedState", load_child_state(ctx, state_path));
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "_embeddedInited", JS_NewObject(ctx));
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "params", parse_json_object_or_empty(ctx, params_json));
}

static JSValue route_frame_to_js(JSContext *ctx, const char *spec, const char *params_json) {
    JSValue obj = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, obj, "spec", JS_NewString(ctx, spec && *spec ? spec : ""));
    JS_SetPropertyStr(ctx, obj, "params", parse_json_object_or_empty(ctx, params_json));
    return obj;
}

static char *js_object_string_prop(JSContext *ctx, JSValueConst obj, const char *name) {
    JSValue v = JS_GetPropertyStr(ctx, obj, name);
    const char *s = JS_ToCString(ctx, v);
    char *out = s && *s ? xstrdup(s) : NULL;
    if (s) {
        JS_FreeCString(ctx, s);
    }
    JS_FreeValue(ctx, v);
    return out;
}

static char *js_object_params_json(JSContext *ctx, JSValueConst obj) {
    JSValue params = JS_GetPropertyStr(ctx, obj, "params");
    char *out = JS_IsObject(params) ? json_stringify_or_empty(ctx, params) : xstrdup("{}");
    JS_FreeValue(ctx, params);
    return out;
}

static int save_route_session(JSContext *ctx, JSValueConst env_obj, const Options *opts,
                              const char *active_spec, const RouteStack *route_stack) {
    if (!opts || !opts->state_path || !*opts->state_path || !active_spec || !*active_spec) {
        return 0;
    }

    char *path = route_session_path_for_state(opts->state_path);
    if (!path) {
        return 0;
    }

    char *active_params = env_params_json(ctx, env_obj);
    JSValue root = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, root, "version", JS_NewInt32(ctx, 1));
    JS_SetPropertyStr(ctx, root, "active", route_frame_to_js(ctx, active_spec, active_params));
    free(active_params);

    JSValue stack = JS_NewArray(ctx);
    uint32_t count = 0;
    if (route_stack) {
        for (int i = 0; i < route_stack->count; i++) {
            const RouteFrame *frame = &route_stack->frames[i];
            if (!frame->spec || !*frame->spec) {
                continue;
            }
            JS_SetPropertyUint32(ctx, stack, count++,
                                 route_frame_to_js(ctx, frame->spec, frame->params_json));
        }
    }
    JS_SetPropertyStr(ctx, root, "stack", stack);

    int rc = save_json_value(ctx, root, path, "route session");
    JS_FreeValue(ctx, root);
    free(path);
    return rc;
}

static void restore_route_stack_from_js(JSContext *ctx, Runner *r, const Options *opts,
                                        JSValueConst stack_obj, RouteStack *route_stack) {
    if (!route_stack || !JS_IsObject(stack_obj)) {
        return;
    }
    JSValue len_v = JS_GetPropertyStr(ctx, stack_obj, "length");
    int32_t len = 0;
    JS_ToInt32(ctx, &len, len_v);
    JS_FreeValue(ctx, len_v);
    if (len < 0) {
        len = 0;
    }
    if (len > MAX_ROUTE_STACK) {
        len = MAX_ROUTE_STACK;
    }

    route_stack_free(route_stack);
    for (int32_t i = 0; i < len; i++) {
        JSValue item = JS_GetPropertyUint32(ctx, stack_obj, (uint32_t)i);
        if (!JS_IsObject(item)) {
            JS_FreeValue(ctx, item);
            continue;
        }
        char *spec = js_object_string_prop(ctx, item, "spec");
        char *params = js_object_params_json(ctx, item);
        char *widget_path = spec ? find_index_path_for_spec(r, spec) : NULL;
        char *state_path = spec ? state_path_for_spec(opts->state_path, spec) : NULL;
        if (spec && widget_path && state_path) {
            route_stack_push(route_stack, spec, widget_path, state_path, params);
        } else if (spec) {
            printf("route_restore_stack_missing=%s\n", spec);
        }
        free(spec);
        free(params);
        free(widget_path);
        free(state_path);
        JS_FreeValue(ctx, item);
    }
}

static int restore_route_session(JSContext *ctx, Runner *r, const Options *opts, JSValue *modp,
                                 JSValueConst env_obj, char **active_specp,
                                 char **active_widget_pathp, char **state_pathp,
                                 RouteStack *route_stack) {
    if (!opts || !opts->state_path || !*opts->state_path) {
        return 0;
    }
    // --no-restore: load exactly the --state file given, ignoring any route
    // left beside it. Restoring a route swaps state_path to a spec-derived
    // name, so an explicitly seeded state was being silently discarded and the
    // widget rendered its empty screen instead. That is right for an
    // interactive session resuming itself and wrong for a one-shot render.
    if (opts->no_restore) {
        return 0;
    }
    char *path = route_session_path_for_state(opts->state_path);
    if (!path || !file_exists(path)) {
        free(path);
        return 0;
    }

    JSValue root = load_state(ctx, path);
    JSValue active = JS_GetPropertyStr(ctx, root, "active");
    if (!JS_IsObject(active)) {
        JS_FreeValue(ctx, active);
        JS_FreeValue(ctx, root);
        free(path);
        return 0;
    }

    char *spec = js_object_string_prop(ctx, active, "spec");
    char *params = js_object_params_json(ctx, active);
    char *widget_path = spec ? find_index_path_for_spec(r, spec) : NULL;
    char *state_path = spec ? state_path_for_spec(opts->state_path, spec) : NULL;
    if (!spec || !widget_path || !state_path) {
        if (spec) {
            printf("route_restore_missing=%s\n", spec);
        }
        free(spec);
        free(params);
        free(widget_path);
        free(state_path);
        JS_FreeValue(ctx, active);
        JS_FreeValue(ctx, root);
        free(path);
        return 0;
    }

    JSValue next_mod = load_commonjs(ctx, widget_path);
    if (JS_IsException(next_mod)) {
        printf("route_restore_load_failed=%s\n", spec);
        dump_exception(ctx);
        free(spec);
        free(params);
        free(widget_path);
        free(state_path);
        JS_FreeValue(ctx, active);
        JS_FreeValue(ctx, root);
        free(path);
        return 0;
    }

    JSValue stack_obj = JS_GetPropertyStr(ctx, root, "stack");
    restore_route_stack_from_js(ctx, r, opts, stack_obj, route_stack);
    JS_FreeValue(ctx, stack_obj);

    JS_FreeValue(ctx, *modp);
    *modp = next_mod;
    replace_env_state(ctx, env_obj, state_path, params, spec);
    free(*active_specp);
    free(*active_widget_pathp);
    free(*state_pathp);
    *active_specp = xstrdup(spec);
    *active_widget_pathp = xstrdup(widget_path);
    *state_pathp = xstrdup(state_path);
    printf("route_restore=%s stack=%d\n", spec, route_stack ? route_stack->count : 0);

    free(spec);
    free(params);
    free(widget_path);
    free(state_path);
    JS_FreeValue(ctx, active);
    JS_FreeValue(ctx, root);
    free(path);
    return 1;
}

static int switch_route(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst env_obj,
                        const char *label, const char *next_spec, const char *next_widget_path,
                        const char *next_state_path, const char *next_params_json, char **active_specp,
                        char **active_widget_pathp, char **state_pathp) {
    printf("%s_path=%s state=%s\n", label, next_widget_path, next_state_path);
    /* A screen change blurs. The liveness check would catch this a frame later
     * anyway, but "a frame later" is long enough for a key to be addressed to a
     * widget that is no longer on screen, and dropped. */
    r->focus_owner[0] = '\0';

    JSValue next_mod = load_commonjs(ctx, next_widget_path);
    if (JS_IsException(next_mod)) {
        dump_exception(ctx);
        return -1;
    }

    if (save_state(ctx, env_obj, *state_pathp) != 0) {
        JS_FreeValue(ctx, next_mod);
        return -1;
    }
    if (call_optional(ctx, *modp, "destroy", env_obj) != 0) {
        printf("%s_destroy_failed=%s\n", label, *active_specp ? *active_specp : "");
    }

    JSValue old_state = JS_GetPropertyStr(ctx, env_obj, "state");
    JSValue old_params = JS_GetPropertyStr(ctx, env_obj, "params");
    JSValue old_embedded_state = JS_GetPropertyStr(ctx, env_obj, "_embeddedState");
    JSValue old_embedded_inited = JS_GetPropertyStr(ctx, env_obj, "_embeddedInited");
    replace_env_state(ctx, env_obj, next_state_path, next_params_json, next_spec);
    set_env_input(ctx, env_obj, NULL, 0, 0, 0);
    if (call_optional(ctx, next_mod, "init", env_obj) != 0) {
        JS_SetPropertyStr(ctx, (JSValue)env_obj, "state", old_state);
        JS_SetPropertyStr(ctx, (JSValue)env_obj, "params", old_params);
        JS_SetPropertyStr(ctx, (JSValue)env_obj, "_embeddedState", old_embedded_state);
        JS_SetPropertyStr(ctx, (JSValue)env_obj, "_embeddedInited", old_embedded_inited);
        JS_FreeValue(ctx, next_mod);
        return -1;
    }
    JS_FreeValue(ctx, old_state);
    JS_FreeValue(ctx, old_params);
    JS_FreeValue(ctx, old_embedded_state);
    JS_FreeValue(ctx, old_embedded_inited);
    JS_FreeValue(ctx, *modp);
    *modp = next_mod;

    free(*active_specp);
    free(*active_widget_pathp);
    free(*state_pathp);
    *active_specp = xstrdup(next_spec);
    *active_widget_pathp = xstrdup(next_widget_path);
    *state_pathp = xstrdup(next_state_path);
    return 1;
}

static int switch_to_fallback(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst env_obj,
                              const Options *opts, char **state_pathp,
                              char **active_specp, char **active_widget_pathp,
                              RouteStack *route_stack, const char *requested_spec,
                              const char *reason, int push_current) {
    const char *fallback_spec_name = "app.kindle.unsupported@full()";
    if (requested_spec && strcmp(requested_spec, fallback_spec_name) == 0) {
        return -1;
    }

    char *fallback_path = find_index_path_for_spec(r, fallback_spec_name);
    if (!fallback_path) {
        printf("fallback_missing=%s requested=%s reason=%s\n",
               fallback_spec_name, requested_spec ? requested_spec : "", reason ? reason : "");
        return -1;
    }

    char *fallback_state = state_path_for_spec(opts->state_path, fallback_spec_name);
    char *fallback_params = fallback_params_json(ctx, requested_spec, reason);
    char *prev_spec = xstrdup(*active_specp);
    char *prev_widget_path = xstrdup(*active_widget_pathp);
    char *prev_state_path = xstrdup(*state_pathp);
    char *prev_params = env_params_json(ctx, env_obj);

    int rc = switch_route(ctx, r, modp, env_obj, "fallback", fallback_spec_name,
                          fallback_path, fallback_state, fallback_params,
                          active_specp, active_widget_pathp, state_pathp);
    if (rc > 0 && push_current) {
        route_stack_push(route_stack, prev_spec, prev_widget_path, prev_state_path, prev_params);
    }

    free(prev_spec);
    free(prev_widget_path);
    free(prev_state_path);
    free(prev_params);
    free(fallback_path);
    free(fallback_state);
    free(fallback_params);
    return rc;
}

static int handle_pending_navigation(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                                     JSValueConst env_obj, const Options *opts, char **state_pathp,
                                     char **active_specp, char **active_widget_pathp,
                                     RouteStack *route_stack) {
    int pending_back = take_pending_back(ctx, env_obj);
    if (pending_back > 0) {
        int rc = 0;
        /* One switch_route per pending pop. A detect-and-pop widget queues two,
         * and each is reported -- at the nav root that reads as back_empty=1
         * twice, which is what the double-pop audit counts. */
        for (int i = 0; i < pending_back; i++) {
            RouteFrame prev;
            memset(&prev, 0, sizeof(prev));
            if (!route_stack_pop(route_stack, &prev)) {
                printf("back_empty=1\n");
                continue;
            }
            rc = switch_route(ctx, r, modp, env_obj, "back", prev.spec, prev.widget_path,
                              prev.state_path, prev.params_json,
                              active_specp, active_widget_pathp, state_pathp);
            route_frame_clear(&prev);
        }
        if (rc > 0 && save_route_session(ctx, env_obj, opts,
                                         active_specp ? *active_specp : NULL,
                                         route_stack) != 0) {
            return -1;
        }
        return rc;
    }

    char *params_json = NULL;
    char *spec = take_pending_navigation(ctx, env_obj, &params_json);
    if (!spec) {
        free(params_json);
        return 0;
    }

    char *widget_path = find_index_path_for_spec(r, spec);
    if (!widget_path) {
        printf("navigate_missing=%s\n", spec);
        int rc = switch_to_fallback(ctx, r, modp, env_obj, opts, state_pathp,
                                    active_specp, active_widget_pathp, route_stack,
                                    spec, "route is not staged on this device", 1);
        if (rc > 0 && save_route_session(ctx, env_obj, opts,
                                         active_specp ? *active_specp : NULL,
                                         route_stack) != 0) {
            rc = -1;
        }
        free(spec);
        free(params_json);
        return rc;
    }

    char *next_state_path = state_path_for_spec(opts->state_path, spec);
    char *prev_spec = xstrdup(*active_specp);
    char *prev_widget_path = xstrdup(*active_widget_pathp);
    char *prev_state_path = xstrdup(*state_pathp);
    char *prev_params = env_params_json(ctx, env_obj);

    int rc = switch_route(ctx, r, modp, env_obj, "navigate", spec, widget_path,
                          next_state_path, params_json,
                          active_specp, active_widget_pathp, state_pathp);
    if (rc > 0) {
        route_stack_push(route_stack, prev_spec, prev_widget_path, prev_state_path, prev_params);
        if (render_frame(ctx, r, *modp, ctx_obj, env_obj) != 0) {
            printf("navigate_render_failed=%s\n", spec);
            rc = switch_to_fallback(ctx, r, modp, env_obj, opts, state_pathp,
                                    active_specp, active_widget_pathp, route_stack,
                                    spec, "route failed to render on this device", 0);
        }
    } else {
        printf("navigate_failed=%s\n", spec);
        rc = switch_to_fallback(ctx, r, modp, env_obj, opts, state_pathp,
                                active_specp, active_widget_pathp, route_stack,
                                spec, "route failed to initialize on this device", 1);
    }

    free(prev_spec);
    free(prev_widget_path);
    free(prev_state_path);
    free(prev_params);
    free(widget_path);
    free(next_state_path);
    free(spec);
    free(params_json);
    if (rc > 0 && save_route_session(ctx, env_obj, opts,
                                     active_specp ? *active_specp : NULL,
                                     route_stack) != 0) {
        return -1;
    }
    return rc;
}

/* Keep the Back default in one place. A widget may claim Escape to stay on its
 * screen; otherwise user focus consumes the first press, then the nav stack
 * consumes it. `saw_back` is needed by the real-finger batch path because
 * env.input contains only that batch's final event. */
static int apply_default_back(JSContext *ctx, Runner *r, JSValue *modp,
                              JSValueConst ctx_obj, JSValueConst env_obj,
                              const Options *opts, char **state_pathp,
                              char **active_specp, char **active_widget_pathp,
                              RouteStack *route_stack, int saw_back) {
    if ((saw_back || is_back_event(ctx, env_obj)) && !g_frame_claimed) {
        if (!back_blurs_focus(r)) {
            push_pending_back(ctx, env_obj);
        }
    }
    return handle_pending_navigation(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                     active_specp, active_widget_pathp, route_stack);
}

/* Ask the EPDC to push one region. Returns 0 when the driver accepted it.
 * Probes the i.MX layout then the MTK one, remembers which answered, and
 * reports BERRRY_EPDC_NONE if neither does so we stop trying. */
static int epdc_send_update(Runner *r, int x0, int y0, int x1, int y1, int full) {
#ifdef __linux__
    if (r->epdc_kind == BERRRY_EPDC_NONE || r->fd < 0) {
        return -1;
    }

    struct berrry_epdc_rect region;
    region.left = (uint32_t)x0;
    region.top = (uint32_t)y0;
    region.width = (uint32_t)(x1 - x0);
    region.height = (uint32_t)(y1 - y0);

    /* A2 ghosts, so reserve it for small touch-ups and let anything large --
     * or a periodic cleanup pass -- go through the full 16-grey waveform. */
    long area = (long)region.width * (long)region.height;
    long screen = (long)r->width * (long)r->height;
    uint32_t waveform = BERRRY_WAVEFORM_GC16;
    uint32_t update_mode = BERRRY_UPDATE_FULL;
    if (!full) {
        update_mode = BERRRY_UPDATE_PARTIAL;
        waveform = area * 8 < screen ? BERRRY_WAVEFORM_A2 : BERRRY_WAVEFORM_DU;
    }

    r->epdc_marker++;
    if (r->epdc_marker == 0) r->epdc_marker = 1;

    struct berrry_epdc_update_mtk up;
    memset(&up, 0, sizeof(up));
    up.update_region = region;
    up.waveform_mode = waveform;
    up.update_mode = update_mode;
    up.update_marker = r->epdc_marker;
    up.temp = BERRRY_TEMP_USE_AMBIENT;
    /* eips sets these two on every update; the driver reads them for its
     * histogram analysis, so mirror what the vendor tool does. */
    up.hist_bw_waveform_mode = BERRRY_WAVEFORM_DU;
    up.hist_gray_waveform_mode = BERRRY_WAVEFORM_GC16;
    if (ioctl(r->fd, BERRRY_EPDC_SEND_MTK, &up) == 0) {
        r->epdc_kind = BERRRY_EPDC_MTK;
        return 0;
    }

    r->epdc_kind = BERRRY_EPDC_NONE;
    printf("epdc probe failed (errno=%d); falling back to eips\n", errno);
    fflush(stdout);
    return -1;
#else
    (void)r; (void)x0; (void)y0; (void)x1; (void)y1; (void)full;
    return -1;
#endif
}

/* Reap the one asynchronous eips worker. A successful reap only means eips has
 * finished its panel request; pixels rendered since that request remain in the
 * dirty accumulator and are submitted separately by refresh_display(). */
static int reap_refresh_child(Runner *r, int block) {
#ifdef __linux__
    if (!r || r->refresh_pid <= 0) return 1;
    int status = 0;
    pid_t got;
    do {
        got = waitpid(r->refresh_pid, &status, block ? 0 : WNOHANG);
    } while (got < 0 && errno == EINTR);
    if (got == 0) return 0;
    if (got == r->refresh_pid || (got < 0 && errno == ECHILD)) {
        if (r->report_dirty) {
            int ok = got == r->refresh_pid && WIFEXITED(status) && WEXITSTATUS(status) == 0;
            printf("refresh_complete pid=%ld ok=%d elapsed_ms=%lld pending=%d\n",
                   (long)r->refresh_pid, ok ? 1 : 0,
                   monotonic_ms() - r->refresh_started_ms, r->dirty_any ? 1 : 0);
            fflush(stdout);
        }
        r->refresh_pid = -1;
        r->refresh_started_ms = 0;
        return 1;
    }
#else
    (void)r;
    (void)block;
#endif
    return 1;
}

/* eips, without a shell in the way. system() forks /bin/sh only to exec one
 * binary, and that doubles the per-frame process cost on a slow SoC. In live
 * mode the parent returns immediately and the scheduler reaps this child. */
static int eips_refresh(Runner *r, int full) {
#ifdef __linux__
    pid_t pid = fork();
    if (pid < 0) {
        return -1;
    }
    if (pid == 0) {
        int devnull = open("/dev/null", O_WRONLY);
        if (devnull >= 0) {
            dup2(devnull, STDOUT_FILENO);
            dup2(devnull, STDERR_FILENO);
            if (devnull > STDERR_FILENO) close(devnull);
        }
        if (full) {
            execl("/usr/sbin/eips", "eips", "-f", "", (char *)NULL);
            execlp("eips", "eips", "-f", "", (char *)NULL);
        } else {
            execl("/usr/sbin/eips", "eips", "", (char *)NULL);
            execlp("eips", "eips", "", (char *)NULL);
        }
        _exit(127);
    }
    if (r->refresh_async) {
        r->refresh_pid = pid;
        r->refresh_started_ms = monotonic_ms();
        return 0;
    }
    int status = 0;
    while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {
        /* retry */
    }
#else
    (void)r;
    (void)full;
#endif
    return 0;
}

static void refresh_display(Runner *r) {
    if (r->refresh_mode == REFRESH_NONE) {
        return;
    }

    if (r->refresh_async && r->refresh_pid > 0) {
        (void)reap_refresh_child(r, 0);
    }

    if (!r->drew_anything && !r->dirty_any) {
        return;
    }
    r->drew_anything = 0;
    long long t_diff0 = r->report_dirty ? monotonic_ms() : 0;
    diff_shadow(r);
    long long t_diff = r->report_dirty ? monotonic_ms() : 0;

    /* Nothing moved -- an e-ink update here would be a visible flash for no
     * reason, which is exactly what made idle repaints look expensive. */
    if (!r->dirty_any) {
        return;
    }

    /* Keep rendering into r->base while the panel worker owns the mapped
     * framebuffer. dirty_tiles is deliberately sticky here: every newer frame
     * merges into one pending update, and no historical pixel snapshot queues. */
    if (r->refresh_async && r->refresh_pid > 0) {
        if (r->report_dirty) {
            printf("refresh_pending in_flight=%ld\n", (long)r->refresh_pid);
            fflush(stdout);
        }
        return;
    }

    r->refresh_count++;
    int full = 0;
    if (r->refresh_mode == REFRESH_FULL) {
        full = 1;
    } else if (r->full_refresh_first && r->refresh_count == 1) {
        full = 1;
    } else if (r->full_refresh_every > 0 && r->refresh_count % r->full_refresh_every == 0) {
        full = 1;
    }

    DirtyRect regions[MAX_DIRTY_RECTS];
    int count = dirty_regions(r, regions, MAX_DIRTY_RECTS);
    if (count == 0) {
        clear_dirty(r);
        return;
    }
    if (full) {
        count = 1;
        regions[0].x0 = 0;
        regions[0].y0 = 0;
        regions[0].x1 = r->width;
        regions[0].y1 = r->height;
    }
    if (r->report_dirty) {
        long screen = (long)r->width * (long)r->height;
        long total = 0;
        for (int i = 0; i < count; i++) total += dirty_area(&regions[i]);
        printf("refresh_regions n=%d pct=%ld full=%d", count, screen ? (total * 100 / screen) : 0, full);
        for (int i = 0; i < count; i++) {
            printf(" [%d,%d %dx%d]", regions[i].x0, regions[i].y0,
                   regions[i].x1 - regions[i].x0, regions[i].y1 - regions[i].y0);
        }
        printf("\n");
        if (r->report_dirty > 1) {
            for (int ty = 0; ty < r->dirty_tiles_y; ty++) {
                int lo = -1, hi = -1;
                for (int tx = 0; tx < r->dirty_tiles_x; tx++) {
                    if (!r->dirty_tiles[ty][tx]) continue;
                    if (lo < 0) lo = tx;
                    hi = tx;
                }
                if (lo >= 0) printf("  dirty_row y=%d px=%d..%d\n", ty * DIRTY_TILE,
                                    lo * DIRTY_TILE, (hi + 1) * DIRTY_TILE);
            }
        }
        fflush(stdout);
    }
    clear_dirty(r);
    long long t_sync0 = r->report_dirty ? monotonic_ms() : 0;
    sync_shadow(r, regions, count);
    long long t_sync = r->report_dirty ? monotonic_ms() : 0;

    if (!r->has_fb) {
        return;   /* host build: measurement only, no panel to push to */
    }

    msync(r->fb_map ? r->fb_map : r->base, r->map_len, MS_ASYNC);
    if (r->report_dirty) {
        printf("  refresh_phase diff_ms=%lld sync_ms=%lld msync_ms=%lld\n",
               t_diff - t_diff0, t_sync - t_sync0, monotonic_ms() - t_sync);
        fflush(stdout);
    }

    if (r->refresh_mode == REFRESH_IOCTL) {
        int pushed = 0;
        for (int i = 0; i < count; i++) {
            if (epdc_send_update(r, regions[i].x0, regions[i].y0,
                                 regions[i].x1, regions[i].y1, full) != 0) {
                pushed = 0;
                break;
            }
            pushed = 1;
        }
        if (pushed) {
            return;
        }
    }

    /* eips has no region argument, so this always costs a whole-panel pass. */
    if (eips_refresh(r, full || r->refresh_mode == REFRESH_FULL) != 0) {
        /* The framebuffer copy was made but no panel request was launched.
         * Keep a retry pending rather than silently treating it as displayed. */
        mark_dirty_all(r);
    }
}

/* Normal interactive shutdown should leave the latest RAM frame visible, not
 * abandon the one coalesced update that happened to arrive while eips was
 * busy. This wait is outside the input loop, so it cannot add typing latency. */
static void flush_refresh_display(Runner *r) {
    if (!r || !r->refresh_async) return;
    if (r->refresh_pid > 0) (void)reap_refresh_child(r, 1);
    refresh_display(r);
    if (r->refresh_pid > 0) (void)reap_refresh_child(r, 1);
}

static void update_env_time(JSContext *ctx, JSValueConst env_obj) {
    JSValue system = JS_GetPropertyStr(ctx, env_obj, "system");
    if (!JS_IsObject(system)) {
        JS_FreeValue(ctx, system);
        return;
    }
    JSValue now = JS_Eval(ctx, "new Date()", strlen("new Date()"), "<date>", JS_EVAL_TYPE_GLOBAL);
    if (!JS_IsException(now)) {
        JS_SetPropertyStr(ctx, system, "time", now);
    } else {
        JS_FreeValue(ctx, now);
    }
    JS_FreeValue(ctx, system);
}

static int render_keyboard_overlay(JSContext *ctx, Runner *r, JSValueConst env_obj) {
#ifdef BERRRY_IOS
    if (berrry_ios_keyboard_inset() >= 0) {
        JSValue visible = JS_GetPropertyStr(ctx, env_obj, "keyboardVisible");
        JSValue mode = JS_GetPropertyStr(ctx, env_obj, "keyboardMode");
        const char *name = JS_ToCString(ctx, mode);
        berrry_ios_keyboard_request(JS_ToBool(ctx, visible), name);
        if (name) JS_FreeCString(ctx, name);
        JS_FreeValue(ctx, visible); JS_FreeValue(ctx, mode);
        JS_SetPropertyStr(ctx, (JSValue)env_obj, "_keyboardRendered", JS_NewBool(ctx, 0));
        return 0;
    }
#endif
    JSValue visible = JS_GetPropertyStr(ctx, env_obj, "keyboardVisible");
    int should_show = JS_ToBool(ctx, visible);
    JS_FreeValue(ctx, visible);
    if (!should_show) {
        runner_clear_pending_keyboard_input(r);
        JS_SetPropertyStr(ctx, (JSValue)env_obj, "_keyboardRendered", JS_NewBool(ctx, 0));
        return 0;
    }

    JSValue render_fn = JS_GetPropertyStr(ctx, env_obj, "render");
    if (!JS_IsFunction(ctx, render_fn)) {
        JS_FreeValue(ctx, render_fn);
        runner_clear_pending_keyboard_input(r);
        JS_SetPropertyStr(ctx, (JSValue)env_obj, "_keyboardRendered", JS_NewBool(ctx, 0));
        return 0;
    }

    double scale = r->ui_scale > 0.0 ? r->ui_scale : 1.0;
    int pad = clamp_int(round_double(14.0 * scale), 10, 48);
    int keyboard_h = round_double((double)r->height * 0.32);
    int min_h = round_double(132.0 * scale);
    int max_h = round_double((double)r->height * 0.42);
    keyboard_h = clamp_int(keyboard_h, min_h, max_h);
    if (keyboard_h > r->height - pad * 2) {
        keyboard_h = r->height - pad * 2;
    }
    int keyboard_w = r->width - pad * 2;
    if (keyboard_w <= 0 || keyboard_h <= 0) {
        JS_FreeValue(ctx, render_fn);
        runner_clear_pending_keyboard_input(r);
        JS_SetPropertyStr(ctx, (JSValue)env_obj, "_keyboardRendered", JS_NewBool(ctx, 0));
        return 0;
    }

    JSValue mode_v = JS_GetPropertyStr(ctx, env_obj, "keyboardMode");
    const char *mode = NULL;
    if (!JS_IsUndefined(mode_v) && !JS_IsNull(mode_v)) {
        mode = JS_ToCString(ctx, mode_v);
    }

    JSValue params = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, params, "mode", JS_NewString(ctx, mode && *mode ? mode : "text"));
    JSValue opts = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, opts, "x", JS_NewInt32(ctx, pad));
    JS_SetPropertyStr(ctx, opts, "y", JS_NewInt32(ctx, r->height - keyboard_h - pad));
    JS_SetPropertyStr(ctx, opts, "w", JS_NewInt32(ctx, keyboard_w));
    JS_SetPropertyStr(ctx, opts, "h", JS_NewInt32(ctx, keyboard_h));
    JS_SetPropertyStr(ctx, opts, "embedded", JS_NewBool(ctx, 1));
    /* Keyboard modifiers and visual state exist only for this runtime. They
     * must never enter the durable embedded-widget state sidecar. */
    JS_SetPropertyStr(ctx, opts, "persistent", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, opts, "params", params);

    int had_pending_keyboard = r->pending_keyboard_input;
    if (had_pending_keyboard) {
        set_env_input_kind(ctx, env_obj, r->pending_keyboard_hit,
                           r->pending_keyboard_touch_active,
                           r->pending_keyboard_touch_x,
                           r->pending_keyboard_touch_y,
                           r->pending_keyboard_touch_type[0] ? r->pending_keyboard_touch_type : "tap");
    }

    JSValue spec = JS_NewString(ctx, "input.keyboard@medium()");
    JSValue args[2] = { spec, opts };
    /* The keyboard is the input DEVICE, not a reader of input: it needs its own
     * kbd: tap to latch shift, switch layer and draw press feedback, while the
     * character the tap produced goes to the focused widget. Focus narrowing
     * would address that tap away from it, so it is lifted for this one child --
     * the runtime rendered it, and the runtime knows what it is.
     *
     * render_fn is env.render, so the keyboard goes through the SAME child
     * dispatch as every other embedded widget (js_env_render): with the owner
     * gate lifted and env.input live, its onInput(events, env) is called once
     * per event batch (child_should_consume) before its render, and the render
     * is draw-only. The keyboard emits no key of its own -- set_env_input_kind
     * already turned the kbd:x hit into key/text for the focused widget -- so
     * a bare boolean from its onInput neither claims nor bubbles anything. */
    int saved_owner_valid = r->current_hit_owner_valid;
    r->current_hit_owner_valid = 0;
    JSValue ret = JS_Call(ctx, render_fn, env_obj, 2, args);
    r->current_hit_owner_valid = saved_owner_valid;
    if (had_pending_keyboard) {
        set_env_input(ctx, env_obj, NULL, 0, 0, 0);
        runner_clear_pending_keyboard_input(r);
    }
    JS_FreeValue(ctx, spec);
    JS_FreeValue(ctx, opts);
    JS_FreeValue(ctx, render_fn);
    if (mode) JS_FreeCString(ctx, mode);
    JS_FreeValue(ctx, mode_v);

    if (JS_IsException(ret)) {
        dump_exception(ctx);
        JS_FreeValue(ctx, ret);
        JS_SetPropertyStr(ctx, (JSValue)env_obj, "_keyboardRendered", JS_NewBool(ctx, 0));
        return -1;
    }
    JS_FreeValue(ctx, ret);
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "_keyboardRendered", JS_NewBool(ctx, 1));
    return 0;
}

/* Run QuickJS's pending-job queue to empty. Nothing else in this process does,
 * and QuickJS never drains it on its own -- so before this existed, a Promise
 * in a widget simply never settled here. Every provider under data/providers/
 * is Promise-based (_content.js wraps each env.jni.content call in one), which
 * meant a widget could hold a resolved fixture and still render its empty
 * state forever, with no error to show for it. Called after every render, so
 * a callback that lands has its state change painted by the next frame. */
static void drain_jobs(JSContext *ctx) {
    JSRuntime *rt = JS_GetRuntime(ctx);
    JSContext *jctx = NULL;
    for (int i = 0; i < 4096; i++) {
        int n = JS_ExecutePendingJob(rt, &jctx);
        if (n == 0) return;
        if (n < 0) { dump_exception(jctx ? jctx : ctx); return; }
    }
}

static const char *const render_profile_op_names[RENDER_OP_COUNT] = {
    "clear", "setColor", "setAlpha", "fillRect", "fillRoundRect", "strokeRect",
    "setLineWidth", "drawLine", "fillCircle", "drawCircle", "fillPolygon", "setFont",
    "measureText", "fillText", "fillTextRotated", "blitLuma", "clip", "unclip",
    "hitZone", "showKeyboard", "hideKeyboard"
};

static void print_render_profile_phase(Runner *r, int phase, const char *name,
                                       long long phase_us) {
    long long calls_us = 0;
    unsigned int calls = 0;
    for (int op = 0; op < RENDER_OP_COUNT; op++) {
        calls_us += r->profile_us[phase][op];
        calls += r->profile_calls[phase][op];
    }
    long long other_us = phase_us > calls_us ? phase_us - calls_us : 0;
    printf("render_profile_calls phase=%s total_us=%lld calls_us=%lld other_us=%lld calls=%u",
           name, phase_us, calls_us, other_us, calls);
    for (int op = 0; op < RENDER_OP_COUNT; op++) {
        if (r->profile_calls[phase][op] == 0) continue;
        printf(" %s=%u/%lld", render_profile_op_names[op],
               r->profile_calls[phase][op], r->profile_us[phase][op]);
    }
    printf("\n");
}

static int render_frame_contents(JSContext *ctx, Runner *r, JSValueConst mod, JSValueConst ctx_obj,
                        JSValueConst env_obj) {
    long long frame_started_us = r->profile_render ? monotonic_us() : 0;
    long long phase_started_us = frame_started_us;
    long long setup_us = 0;
    long long app_us = 0;
    long long keyboard_us = 0;
    long long jobs_us = 0;
    if (r->profile_render) {
        memset(r->profile_us, 0, sizeof(r->profile_us));
        memset(r->profile_calls, 0, sizeof(r->profile_calls));
        r->profile_phase = -1;
    }
    update_env_time(ctx, env_obj);
    JS_SetPropertyStr(ctx, (JSValue)env_obj, "keyboardVisible", JS_NewBool(ctx, 0));
#ifdef BERRRY_IOS
    set_system_keyboard_inset(ctx, env_obj, berrry_ios_keyboard_inset());
#else
    set_system_keyboard_inset(ctx, env_obj, 0);
#endif
    reset_hit_zones(r);
    r->focus_seen = 0;
    if (r->profile_render) {
        setup_us = monotonic_us() - phase_started_us;
        r->profile_phase = RENDER_PHASE_APP;
        phase_started_us = monotonic_us();
    }
    if (call_render(ctx, mod, ctx_obj, env_obj) != 0) {
        return -1;
    }
    if (r->profile_render) {
        app_us = monotonic_us() - phase_started_us;
        r->profile_phase = -1;
    }
    /* Focus expires with the widget that held it. Nothing blurs an inline
     * widget whose row scrolled off, a tab that was switched away from, or an
     * instance a hot reload dropped -- so the runtime does it, by noticing that
     * the owner did not render this frame. */
    if (r->focus_owner[0] && !r->focus_seen) {
        r->focus_owner[0] = '\0';
        if (r->trace_input) { printf("focus_expired=1\n"); fflush(stdout); }
    }
    if (r->profile_render) {
        r->profile_phase = RENDER_PHASE_KEYBOARD;
        phase_started_us = monotonic_us();
    }
    int rc = render_keyboard_overlay(ctx, r, env_obj);
    if (r->profile_render) {
        keyboard_us = monotonic_us() - phase_started_us;
        r->profile_phase = -1;
    }
    /* --dump-zones: the zone list is the only record of who claimed what, and
     * asserting addressed delivery from the outside means knowing the rect and
     * the owner before aiming a tap at it. Printed per frame so a repaint that
     * moves a zone is visible too. */
    if (rc == 0 && r->dump_zones) {
        /* Focus rides along with the zone dump because it is the same question
         * from the other side -- who gets addressed -- and it is otherwise
         * invisible from outside the process now that no JS state holds it. */
        printf("zones=%d dropped=%d focus=%s%s\n", r->hit_zone_count, r->hit_zone_dropped,
               r->focus_owner[0] ? r->focus_owner : "(none)",
               r->focus_owner[0] ? (r->focus_from_tap ? " src=tap" : " src=seed") : "");
        for (int i = 0; i < r->hit_zone_count; i++) {
            HitZone *z = &r->hit_zones[i];
            printf("zone id=%s rect=%d,%d,%d,%d owner=%s\n",
                   z->id, z->x, z->y, z->w, z->h, z->owner[0] ? z->owner : "(top)");
        }
        fflush(stdout);
    }
    if (r->profile_render) phase_started_us = monotonic_us();
    drain_jobs(ctx);
    if (r->profile_render) {
        jobs_us = monotonic_us() - phase_started_us;
        long long total_us = monotonic_us() - frame_started_us;
        long long runtime_us = total_us - setup_us - app_us - keyboard_us - jobs_us;
        if (runtime_us < 0) runtime_us = 0;
        printf("render_profile total_us=%lld setup_us=%lld app_us=%lld keyboard_us=%lld jobs_us=%lld runtime_us=%lld\n",
               total_us, setup_us, app_us, keyboard_us, jobs_us, runtime_us);
        print_render_profile_phase(r, RENDER_PHASE_APP, "app", app_us);
        print_render_profile_phase(r, RENDER_PHASE_KEYBOARD, "keyboard", keyboard_us);
        fflush(stdout);
    }
    return rc;
}

/* Persist + present the frame that is ALREADY in the framebuffer: PGM report,
 * state, route session, e-ink refresh. Split out of the render+persist pair
 * because the legacy (render-time input) dispatch path draws its frame first
 * -- to let render() queue navigation -- and then used to call the pair, which
 * rendered a SECOND time with env.input still live. Every widget that reads
 * env.input.hit in render() (handleBack, drawButton hit checks, unmanaged
 * pageList) therefore fired twice per tap on the Kindle and once on Android.
 * Reproduced with a counting probe on the PW5: render=2 hit=btn, render=3
 * hit=btn. Persisting the frame that was drawn is the Android behaviour. */
static int render_frame(JSContext *ctx, Runner *r, JSValueConst mod, JSValueConst ctx_obj,
                        JSValueConst env_obj) {
#ifdef BERRRY_IOS
    extern void berrry_ios_frame_boundary(int beginning);
    berrry_ios_frame_boundary(1);
#endif
    int result = render_frame_contents(ctx, r, mod, ctx_obj, env_obj);
#ifdef BERRRY_IOS
    berrry_ios_frame_boundary(0);
#endif
    return result;
}

static int persist_frame_to_state_report(JSContext *ctx, Runner *r, JSValueConst env_obj,
                                         const Options *opts, const char *state_path,
                                         int write_report, const char *active_spec,
                                         const RouteStack *route_stack, long long t0,
                                         long long t_render) {
    if (write_report && write_pgm(r, opts->out_pgm_path) != 0) {
        return -1;
    }
    long long t_pgm = monotonic_ms();
    /* Interactive state is persisted at lifecycle boundaries, never in the
     * input/render hot path. One-shot host probes retain immediate persistence
     * because their state files are the observable test result. */
    if (!opts || !opts->interactive) {
        if (save_state(ctx, env_obj, state_path) != 0) {
            return -1;
        }
        if (save_route_session(ctx, env_obj, opts, active_spec, route_stack) != 0) {
            return -1;
        }
    }
    long long t_state = monotonic_ms();
    refresh_display(r);
    long long t_refresh = monotonic_ms();
    printf("frame_timing render_ms=%lld pgm_ms=%lld state_ms=%lld refresh_ms=%lld total_ms=%lld report=%d\n",
           t_render - t0, t_pgm - t_render, t_state - t_pgm, t_refresh - t_state,
           t_refresh - t0, write_report ? 1 : 0);
    fflush(stdout);
    return 0;
}

static int render_persist_frame_to_state_report(JSContext *ctx, Runner *r, JSValueConst mod, JSValueConst ctx_obj,
                                                JSValueConst env_obj, const Options *opts, const char *state_path,
                                                int write_report, const char *active_spec,
                                                const RouteStack *route_stack) {
    long long t0 = monotonic_ms();
    if (render_frame(ctx, r, mod, ctx_obj, env_obj) != 0) {
        return -1;
    }
    return persist_frame_to_state_report(ctx, r, env_obj, opts, state_path, write_report,
                                         active_spec, route_stack, t0, monotonic_ms());
}

static int render_persist_frame_to_state(JSContext *ctx, Runner *r, JSValueConst mod, JSValueConst ctx_obj,
                                         JSValueConst env_obj, const Options *opts, const char *state_path,
                                         const char *active_spec, const RouteStack *route_stack) {
    return render_persist_frame_to_state_report(ctx, r, mod, ctx_obj, env_obj, opts, state_path, 1,
                                                active_spec, route_stack);
}

static int render_persist_frame(JSContext *ctx, Runner *r, JSValueConst mod, JSValueConst ctx_obj,
                                JSValueConst env_obj, const Options *opts) {
    return render_persist_frame_to_state(ctx, r, mod, ctx_obj, env_obj, opts, opts->state_path,
                                         NULL, NULL);
}

static int create_js_context(Runner *r, JSRuntime **rtp, JSContext **ctxp) {
    JSRuntime *rt = JS_NewRuntime();
    if (!rt) {
        fprintf(stderr, "JS_NewRuntime failed\n");
        return -1;
    }
    JS_SetMemoryLimit(rt, 16 * 1024 * 1024);
    JS_SetMaxStackSize(rt, 1024 * 1024);
    JSContext *ctx = JS_NewContext(rt);
    if (!ctx) {
        JS_FreeRuntime(rt);
        fprintf(stderr, "JS_NewContext failed\n");
        return -1;
    }
    JS_SetContextOpaque(ctx, r);
    set_global_console(ctx);
    *rtp = rt;
    *ctxp = ctx;
    return 0;
}

static void free_js_context(Runner *r, JSRuntime **rtp, JSContext **ctxp,
                            JSValue *modp, JSValue *ctx_objp, JSValue *env_objp) {
    JSContext *ctx = ctxp ? *ctxp : NULL;
    if (ctx) {
        if (modp) {
            JS_FreeValue(ctx, *modp);
            *modp = JS_UNDEFINED;
        }
        if (ctx_objp) {
            JS_FreeValue(ctx, *ctx_objp);
            *ctx_objp = JS_UNDEFINED;
        }
        if (env_objp) {
            JS_FreeValue(ctx, *env_objp);
            *env_objp = JS_UNDEFINED;
        }
        free_modules(ctx, r);
        JS_FreeContext(ctx);
        *ctxp = NULL;
    }
    if (rtp && *rtp) {
        JS_FreeRuntime(*rtp);
        *rtp = NULL;
    }
    free_path_cache(r);
}

// Pin the clock when BERRRY_KINDLE_FAKE_TIME=<epoch-ms> is set.
//
// Replay comparisons are otherwise not reproducible: a widget that stores
// elapsed wall time in state (minesweeper's s.time, and every other game with a
// clock) writes a different number whenever two runs straddle a second
// boundary. That is what made the same replay command look like it returned
// different answers depending on how it was invoked -- nothing to do with
// shells or loops, just a 1Hz field ticking underneath. Freezing Date makes the
// whole state diffable, which is the only reason the replay tool exists.
//
// Date is replaced wholesale (not just Date.now) because env.system.time is
// built from `new Date()` and widgets use both. Static members pass through the
// proxy, so Date.parse/Date.UTC keep working.
static int install_fake_clock(JSContext *ctx) {
    const char *ms = getenv("BERRRY_KINDLE_FAKE_TIME");
    if (!ms || !*ms) return 0;
    char src[512];
    snprintf(src, sizeof(src),
             "(function(){var T=%s,R=Date;"
             "var F=new Proxy(R,{"
             "construct:function(t,a){return a.length?Reflect.construct(t,a)"
             ":Reflect.construct(t,[T]);},"
             "apply:function(){return new R(T).toString();}});"
             "F.now=function(){return T;};"
             "globalThis.Date=F;})();",
             ms);
    JSValue v = JS_Eval(ctx, src, strlen(src), "<fake-clock>", JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(v)) {
        JS_FreeValue(ctx, v);
        fprintf(stderr, "fake clock install failed\n");
        return -1;
    }
    JS_FreeValue(ctx, v);
    return 0;
}

/* The web half of --fakes. The Android testbed gets an inert env.web from
 * testbed_stubs.c's webview_* no-ops, which the JSC bridge turns into a real
 * env.web object; this runner has no webview.c at all, so browser@full dies on
 * `env.web.consumeChromeAction` before its first frame. The tab model is real
 * (create/switch/close/list) rather than a stub returning [] because the tab
 * OVERVIEW is one of the two sub-views whose Back had to start claiming -- a
 * fake with no tabs in it cannot tell whether that Back works. */
static const char *FAKE_WEB_PRELUDE =
"globalThis.__tbMakeWeb = function(env){\n"
"  var S = globalThis.__tbWebState || (globalThis.__tbWebState = {\n"
"    tabs: [], next: 1, active: 0, url: '', title: '', shown: false });\n"
"  function find(id){ for (var i=0;i<S.tabs.length;i++) if (S.tabs[i].id===id) return i; return -1; }\n"
"  var noop = function(){};\n"
"  return {\n"
"    load: function(u){ S.url = String(u||''); S.title = S.url;\n"
"      var i = find(S.active); if (i>=0) { S.tabs[i].url = S.url; S.tabs[i].title = S.title; } },\n"
"    show: function(){ S.shown = true; }, hide: function(){ S.shown = false; },\n"
"    ready: function(){ return true; }, loading: function(){ return false; },\n"
"    url: function(){ return S.url; }, title: function(){ return S.title; },\n"
"    setRect: noop, setViewHeight: noop, setChromeRects: noop,\n"
"    scrollBy: noop, scrollToPage: noop, sendKey: noop, commitText: noop,\n"
"    deleteSurrounding: noop, injectJs: noop, tap: noop,\n"
"    back: noop, forward: noop,\n"
"    consumeChromeAction: function(){ var a = S.chrome|0; S.chrome = 0; return a; },\n"
"    tabs: {\n"
"      create: function(u){ var t = { id: S.next++, url: String(u||''), title: '', loading: false };\n"
"        S.tabs.push(t); S.active = t.id; return t.id; },\n"
"      'switch': function(id){ if (find(id) >= 0) S.active = id; },\n"
"      close: function(id){ var i = find(id); if (i < 0) return;\n"
"        S.tabs.splice(i,1); if (S.active === id) S.active = S.tabs.length ? S.tabs[0].id : 0; },\n"
"      active: function(){ return S.active; },\n"
"      count: function(){ return S.tabs.length; },\n"
"      list: function(){ return S.tabs.map(function(t){\n"
"        return { id: t.id, url: t.url, title: t.title, loading: t.loading }; }); }\n"
"    }\n"
"  };\n"
"};\n";

/* --fakes: evaluate the fixture (valid JSON, so it embeds as a JS expression)
 * and the shared prelude, leaving globalThis.__tbMakeJni behind. Nothing is
 * installed on env yet -- make_env calls the factory per env build, exactly as
 * the testbed's jni_bridge_register() does. */
static int install_fake_jni(JSContext *ctx, const char *path) {
    size_t len = 0;
    char *json = read_file(path, &len);
    if (!json) {
        fprintf(stderr, "warn: cannot read --fakes %s\n", path);
        return -1;
    }
    size_t need = len + 64;
    char *setter = (char *)malloc(need);
    if (!setter) { free(json); return -1; }
    snprintf(setter, need, "globalThis.__tbFakes = %s;", json);
    JSValue v = JS_Eval(ctx, setter, strlen(setter), "<fakes>", JS_EVAL_TYPE_GLOBAL);
    int rc = 0;
    if (JS_IsException(v)) {
        fprintf(stderr, "warn: --fakes JSON failed to eval\n");
        rc = -1;
    }
    JS_FreeValue(ctx, v);
    free(setter);
    free(json);
    if (rc != 0) return rc;
    v = JS_Eval(ctx, FAKE_JNI_PRELUDE, strlen(FAKE_JNI_PRELUDE),
                "<fake-jni>", JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(v)) {
        fprintf(stderr, "warn: fake-jni prelude failed to eval\n");
        rc = -1;
    }
    JS_FreeValue(ctx, v);
    v = JS_Eval(ctx, FAKE_WEB_PRELUDE, strlen(FAKE_WEB_PRELUDE),
                "<fake-web>", JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(v)) {
        fprintf(stderr, "warn: fake-web prelude failed to eval\n");
        rc = -1;
    }
    JS_FreeValue(ctx, v);
    return rc;
}

static int load_js_app(JSContext *ctx, Runner *r, const Options *opts,
                       JSValue *modp, JSValue *ctx_objp, JSValue *env_objp,
                       char **active_state_pathp, char **active_specp,
                       char **active_widget_pathp, RouteStack *route_stack) {
    JSValue mod = JS_UNDEFINED;
    JSValue ctx_obj = JS_UNDEFINED;
    JSValue env_obj = JS_UNDEFINED;
    char *active_state_path = NULL;
    char *active_spec = NULL;
    char *active_widget_path = NULL;

    if (route_stack) {
        route_stack_free(route_stack);
    }
    if (install_fake_clock(ctx) != 0) {
        goto fail;
    }
    if (opts->fakes_path) {
        install_fake_jni(ctx, opts->fakes_path);  /* warn-only: a bad fixture
                                                   * should read as "the widget
                                                   * threw", not as a runner
                                                   * that refuses to start */
    }
    if (eval_file(ctx, opts->stdlib_path, opts->stdlib_path != NULL) != 0) {
        goto fail;
    }
    if (apply_stdlib_scale(ctx, r) != 0) {
        goto fail;
    }

    mod = load_commonjs(ctx, opts->widget_path);
    if (JS_IsException(mod)) {
        dump_exception(ctx);
        goto fail;
    }
    ctx_obj = make_ctx(ctx);
    env_obj = make_env(ctx, r, opts);
    JS_SetPropertyStr(ctx, env_obj, "_ctx", JS_DupValue(ctx, ctx_obj));
    active_state_path = xstrdup(opts->state_path ? opts->state_path : "");
    active_widget_path = realpath_or_dup(opts->widget_path);
    active_spec = spec_for_widget_path(r, opts->widget_path);
    printf("route=%s\n", active_spec);

    restore_route_session(ctx, r, opts, &mod, env_obj, &active_spec,
                          &active_widget_path, &active_state_path, route_stack);
    JS_SetPropertyStr(ctx, env_obj, "spec", JS_NewString(ctx, active_spec ? active_spec : ""));

    if (call_optional(ctx, mod, "init", env_obj) != 0) {
        goto fail;
    }

    *modp = mod;
    *ctx_objp = ctx_obj;
    *env_objp = env_obj;
    free(*active_state_pathp);
    free(*active_specp);
    free(*active_widget_pathp);
    *active_state_pathp = active_state_path;
    *active_specp = active_spec;
    *active_widget_pathp = active_widget_path;
    return 0;

fail:
    JS_FreeValue(ctx, mod);
    JS_FreeValue(ctx, ctx_obj);
    JS_FreeValue(ctx, env_obj);
    free(active_state_path);
    free(active_spec);
    free(active_widget_path);
    if (route_stack) {
        route_stack_free(route_stack);
    }
    return -1;
}

static int reload_js_app(JSRuntime **rtp, JSContext **ctxp, Runner *r,
                         JSValue *modp, JSValue *ctx_objp, JSValue *env_objp,
                         const Options *opts, char **active_state_pathp,
                         char **active_specp, char **active_widget_pathp,
                         RouteStack *route_stack) {
    JSContext *old_ctx = ctxp ? *ctxp : NULL;
    if (old_ctx && env_objp && !JS_IsUndefined(*env_objp)) {
        set_env_input(old_ctx, *env_objp, NULL, 0, 0, 0);
        if (save_state(old_ctx, *env_objp, *active_state_pathp) != 0) {
            return -1;
        }
        if (save_route_session(old_ctx, *env_objp, opts,
                               active_specp ? *active_specp : NULL, route_stack) != 0) {
            return -1;
        }
        if (modp && !JS_IsUndefined(*modp)) {
            (void)call_optional(old_ctx, *modp, "destroy", *env_objp);
        }
    }

    free_js_context(r, rtp, ctxp, modp, ctx_objp, env_objp);
    r->timer_ms = 0;
    r->pending_render = 0;
    runner_clear_pending_keyboard_input(r);
    if (create_js_context(r, rtp, ctxp) != 0) {
        return -1;
    }
    if (load_js_app(*ctxp, r, opts, modp, ctx_objp, env_objp,
                    active_state_pathp, active_specp, active_widget_pathp,
                    route_stack) != 0) {
        return -1;
    }
    r->hot_reload_stamp = js_tree_stamp_for(opts, r);
    r->hot_reload_stamp_ready = 1;
    r->hot_reload_dirty = 0;
    r->hot_reload_dirty_at_ms = 0;
    if (hot_reload_uses_inotify(r)) {
        /* The edit may have added or moved directories; rebuild the watch set. */
        if (!hot_reload_watch_arm(r, opts)) {
            r->hot_reload_next_check_ms = monotonic_ms() + r->hot_reload_interval_ms;
        }
    } else {
        r->hot_reload_next_check_ms = monotonic_ms() + r->hot_reload_interval_ms;
    }
    printf("hot_reload ok files=%u newest_ns=%lld size_sum=%llu\n",
           r->hot_reload_stamp.file_count,
           r->hot_reload_stamp.newest_mtime_ns,
           r->hot_reload_stamp.size_sum);
    fflush(stdout);
    return 0;
}

/* Debounce so a multi-file deploy (scp/rsync) collapses into one reload. */
#define HOT_RELOAD_DEBOUNCE_MS 120
#define HOT_RELOAD_MAX_WATCHES 1024

static void hot_reload_watch_close(Runner *r) {
    if (!r) {
        return;
    }
    if (r->hot_reload_inotify_fd >= 0) {
        close(r->hot_reload_inotify_fd);
    }
    r->hot_reload_inotify_fd = -1;
    r->hot_reload_watch_count = 0;
    r->hot_reload_rearm = 0;
}

#ifdef __linux__
/* IN_ATTRIB is needed because a bare `touch` on an existing file emits nothing else. */
#define HOT_RELOAD_INOTIFY_MASK (IN_CLOSE_WRITE | IN_CREATE | IN_DELETE | IN_MOVED_TO | \
                                 IN_MOVED_FROM | IN_MOVE_SELF | IN_DELETE_SELF | IN_ATTRIB)

static void hot_reload_watch_dir_tree(Runner *r, const char *path, int depth, int *okp) {
    if (!r || r->hot_reload_inotify_fd < 0 || !path || !*path || depth > 48 || !okp || !*okp) {
        return;
    }
    struct stat st;
    if (stat(path, &st) != 0 || !S_ISDIR(st.st_mode)) {
        return;
    }
    if (r->hot_reload_watch_count >= HOT_RELOAD_MAX_WATCHES) {
        *okp = 0;
        return;
    }
    if (inotify_add_watch(r->hot_reload_inotify_fd, path, HOT_RELOAD_INOTIFY_MASK) < 0) {
        fprintf(stderr, "hot_reload inotify_add_watch %s failed: %s\n", path, strerror(errno));
        *okp = 0;
        return;
    }
    r->hot_reload_watch_count++;

    DIR *d = opendir(path);
    if (!d) {
        return;
    }
    struct dirent *ent;
    while ((ent = readdir(d)) != NULL && *okp) {
        if (ent->d_name[0] == '.') {
            continue;
        }
        char *child = join_path(path, ent->d_name);
        struct stat cst;
        if (stat(child, &cst) == 0 && S_ISDIR(cst.st_mode)) {
            hot_reload_watch_dir_tree(r, child, depth + 1, okp);
        }
        free(child);
    }
    closedir(d);
}
#endif

/* Returns 1 when inotify is armed, 0 when the caller should poll mtimes instead. */
static int hot_reload_watch_arm(Runner *r, const Options *opts) {
    hot_reload_watch_close(r);
    if (!r || !opts || opts->hot_reload_force_poll) {
        return 0;
    }
#ifdef __linux__
    r->hot_reload_inotify_fd = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
    if (r->hot_reload_inotify_fd < 0) {
        fprintf(stderr, "hot_reload inotify_init1 failed: %s\n", strerror(errno));
        return 0;
    }
    int ok = 1;
    const char *root = r->module_root;
    if (root && *root) {
        hot_reload_watch_dir_tree(r, root, 0, &ok);
    }
    if (ok && opts->stdlib_path && *opts->stdlib_path &&
        (!root || !*root || !path_is_inside_dir(opts->stdlib_path, root))) {
        char *stdlib_dir = dirname_dup(opts->stdlib_path);
        hot_reload_watch_dir_tree(r, stdlib_dir, 0, &ok);
        free(stdlib_dir);
    }
    if (!ok || r->hot_reload_watch_count == 0) {
        /* A partial watch set would silently miss edits; fall back to polling. */
        fprintf(stderr, "hot_reload inotify unavailable (watches=%d), falling back to mtime polling\n",
                r->hot_reload_watch_count);
        hot_reload_watch_close(r);
        return 0;
    }
    return 1;
#else
    return 0;
#endif
}

/* Returns 1 when at least one filesystem event was seen. */
static int hot_reload_drain_events(Runner *r) {
#ifdef __linux__
    if (!r || r->hot_reload_inotify_fd < 0) {
        return 0;
    }
    char buf[4096] __attribute__((aligned(8)));
    int saw = 0;
    for (;;) {
        ssize_t n = read(r->hot_reload_inotify_fd, buf, sizeof(buf));
        if (n <= 0) {
            if (n < 0 && errno == EINTR) {
                continue;
            }
            break;
        }
        for (char *p = buf; p + (ssize_t)sizeof(struct inotify_event) <= buf + n;) {
            struct inotify_event *ev = (struct inotify_event *)p;
            p += sizeof(struct inotify_event) + ev->len;
            /* New/renamed/removed directories change the watch set. */
            if (ev->mask & (IN_ISDIR | IN_MOVE_SELF | IN_DELETE_SELF | IN_IGNORED)) {
                r->hot_reload_rearm = 1;
                continue;
            }
            if (ev->mask & IN_Q_OVERFLOW) {
                r->hot_reload_rearm = 1;
                saw = 1;
                continue;
            }
            /* Ignore non-JS churn (state sidecars, reports, the live log). */
            if (ev->len == 0 || !is_js_path(ev->name)) {
                continue;
            }
            saw = 1;
        }
    }
    return saw;
#else
    (void)r;
    return 0;
#endif
}

static int hot_reload_uses_inotify(const Runner *r) {
    return r && r->hot_reload_inotify_fd >= 0;
}

static void init_hot_reload_watch(Runner *r, const Options *opts) {
    if (!r || !opts || !opts->hot_reload) {
        if (r) {
            r->hot_reload_inotify_fd = -1;
        }
        return;
    }
    r->hot_reload_enabled = 1;
    r->hot_reload_interval_ms = opts->hot_reload_interval_ms > 0 ? opts->hot_reload_interval_ms : 1000;
    r->hot_reload_stamp = js_tree_stamp_for(opts, r);
    r->hot_reload_stamp_ready = 1;
    r->hot_reload_dirty = 0;
    r->hot_reload_dirty_at_ms = 0;
    int armed = hot_reload_watch_arm(r, opts);
    r->hot_reload_next_check_ms = armed ? 0 : monotonic_ms() + r->hot_reload_interval_ms;
    printf("hot_reload_watch=1 mode=%s watches=%d interval_ms=%d files=%u newest_ns=%lld size_sum=%llu\n",
           armed ? "inotify" : "poll",
           r->hot_reload_watch_count,
           armed ? 0 : r->hot_reload_interval_ms,
           r->hot_reload_stamp.file_count,
           r->hot_reload_stamp.newest_mtime_ns,
           r->hot_reload_stamp.size_sum);
    fflush(stdout);
}

static int maybe_hot_reload_js(JSRuntime **rtp, JSContext **ctxp, Runner *r,
                               JSValue *modp, JSValue *ctx_objp, JSValue *env_objp,
                               const Options *opts, char **active_state_pathp,
                               char **active_specp, char **active_widget_pathp,
                               RouteStack *route_stack, int *reloadedp) {
    if (reloadedp) {
        *reloadedp = 0;
    }
    if (!r || !opts || !r->hot_reload_enabled) {
        return 0;
    }
    long long now = monotonic_ms();
    if (hot_reload_uses_inotify(r)) {
        if (hot_reload_drain_events(r)) {
            r->hot_reload_dirty = 1;
            r->hot_reload_dirty_at_ms = now;
        }
        if (!r->hot_reload_dirty) {
            if (r->hot_reload_rearm) {
                /* Directory layout changed without a JS edit: re-arm the watch set. */
                (void)hot_reload_watch_arm(r, opts);
            }
            return 0;
        }
        if (now - r->hot_reload_dirty_at_ms < HOT_RELOAD_DEBOUNCE_MS) {
            return 0;
        }
        r->hot_reload_dirty = 0;
    } else {
        if (r->hot_reload_next_check_ms > 0 && now < r->hot_reload_next_check_ms) {
            return 0;
        }
        r->hot_reload_next_check_ms = now + r->hot_reload_interval_ms;
    }

    JsTreeStamp stamp = js_tree_stamp_for(opts, r);
    if (!r->hot_reload_stamp_ready) {
        r->hot_reload_stamp = stamp;
        r->hot_reload_stamp_ready = 1;
        return 0;
    }
    if (js_tree_stamp_equal(stamp, r->hot_reload_stamp)) {
        if (r->hot_reload_rearm) {
            (void)hot_reload_watch_arm(r, opts);
        }
        return 0;
    }

    printf("hot_reload changed files=%u newest_ns=%lld size_sum=%llu prev_files=%u prev_newest_ns=%lld prev_size_sum=%llu\n",
           stamp.file_count, stamp.newest_mtime_ns, stamp.size_sum,
           r->hot_reload_stamp.file_count,
           r->hot_reload_stamp.newest_mtime_ns,
           r->hot_reload_stamp.size_sum);
    fflush(stdout);

    if (reload_js_app(rtp, ctxp, r, modp, ctx_objp, env_objp, opts,
                      active_state_pathp, active_specp, active_widget_pathp,
                      route_stack) != 0) {
        return -1;
    }
    if (render_persist_frame_to_state_report(*ctxp, r, *modp, *ctx_objp, *env_objp,
                                             opts, *active_state_pathp,
                                             opts->report_each_frame,
                                             active_specp ? *active_specp : NULL,
                                             route_stack) != 0) {
        return -1;
    }
    if (reloadedp) {
        *reloadedp = 1;
    }
    printf("hot_reload_frame=1\n");
    fflush(stdout);
    return 0;
}

static int render_feedback_frame(JSContext *ctx, Runner *r, JSValueConst mod, JSValueConst ctx_obj,
                                 JSValueConst env_obj, int report_timing,
                                 long long *render_ms_out, long long *refresh_ms_out) {
    long long t0 = monotonic_ms();
    if (render_frame(ctx, r, mod, ctx_obj, env_obj) != 0) {
        return -1;
    }
    long long t_render = monotonic_ms();
    refresh_display(r);
    long long t_refresh = monotonic_ms();
    if (render_ms_out) *render_ms_out = t_render - t0;
    if (refresh_ms_out) *refresh_ms_out = t_refresh - t_render;
    if (report_timing) {
        printf("frame_timing render_ms=%lld pgm_ms=0 state_ms=0 refresh_ms=%lld total_ms=%lld report=0 feedback=1\n",
               t_render - t0, t_refresh - t_render, t_refresh - t0);
        fflush(stdout);
    }
    return 0;
}

static void begin_input_dispatch(Runner *r, const char *hit,
                                 const GestureTarget *target, const char *kind);

static int dispatch_synthetic_press(JSContext *ctx, Runner *r, JSValueConst mod,
                                    JSValueConst ctx_obj, JSValueConst env_obj,
                                    int x, int y) {
    GestureTarget target;
    memset(&target, 0, sizeof(target));
    set_env_input(ctx, env_obj, NULL, 0, 0, 0);
    if (render_frame(ctx, r, mod, ctx_obj, env_obj) != 0) {
        return -1;
    }
    gesture_target_at(r, x, y, &target);
    begin_input_dispatch(r, target.hit[0] ? target.hit : NULL, &target, "press");
    set_env_press_feedback_input(ctx, env_obj, x, y,
                                 target.hit[0] ? target.hit : NULL);
    printf("input_press=%d,%d hit=%s\n", x, y,
           target.hit[0] ? target.hit : "(none)");
    return 0;
}

static void begin_input_dispatch(Runner *r, const char *hit,
                                 const GestureTarget *target, const char *kind) {
    r->input_seq++;
    r->pending_bubble = 0;
    g_frame_claimed = 0;
    r->current_hit_owner_valid = 0;
    r->current_hit_owner[0] = '\0';
    r->focus_suppress_nav_top = 0;
    if ((!is_keyboard_hit_id(hit) ||
         (kind && (strcmp(kind, "cancel") == 0 || strcmp(kind, "press") == 0))) &&
        target && target->owner_valid) {
        snprintf(r->current_hit_owner, sizeof(r->current_hit_owner), "%s", target->owner);
        r->current_hit_owner_valid = 1;
    }
}

static int dispatch_hit_input_kind(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                                   JSValueConst env_obj, const Options *opts, char **state_pathp,
                                   char **active_specp, char **active_widget_pathp,
                              RouteStack *route_stack, const char *hit, int touch_active,
                              int touch_x, int touch_y, const GestureTarget *target,
                              const char *touch_type,
                              int render_cleanup) {
    int key_trace = is_keyboard_hit_id(hit);
    int trace_id = 0;
    long long trace_start_ms = 0;
    if (key_trace) {
        if (r->key_trace_active_id <= 0) {
            r->key_trace_active_id = ++r->key_trace_next_id;
            r->key_trace_active_start_ms = monotonic_ms();
        }
        trace_id = r->key_trace_active_id;
        trace_start_ms = r->key_trace_active_start_ms;
        snprintf(r->key_trace_active_hit, sizeof(r->key_trace_active_hit), "%s", hit);
        printf("key_trace id=%d phase=dispatch hit=%s type=%s dt=%lld\n",
               trace_id, hit,
               touch_type && *touch_type ? touch_type : "tap",
               monotonic_ms() - trace_start_ms);
        fflush(stdout);
    }

    /* Resolve the owner from where the finger actually is. Falls back to an id
     * lookup for injected --hit, which carries no coordinates. */
    begin_input_dispatch(r, hit, target, touch_type);
    /* A KEYSTROKE IS NEVER ADDRESSED BY POSITION, however it was produced.
     * Only location-addressed events get narrowed to one owner; keys have no
     * zone that owns them, which is the whole reason focus (step 6) has to
     * exist. On this panel the on-screen keyboard is itself a widget, so a
     * typed character arrives as a tap on a "kbd:x" zone owned by
     * input.keyboard -- and narrowing on that zone addresses the letter to the
     * KEYBOARD, not to whatever the user is typing into. It cut every embedded
     * child off from the keyboard: with an inline ask@full focused, its text
     * field could not receive a single character (verified in the host runner:
     * addressed=0, draft stayed empty). A hardware key has no hit id at all and
     * was never affected, which is why this hid. */
    if (!r->current_hit_owner_valid && hit && *hit && !is_keyboard_hit_id(hit)) {
        const char *owner = NULL;
        if (touch_x || touch_y) owner = hit_zone_owner_at(r, touch_x, touch_y);
        if (!owner) owner = hit_zone_owner_for_id(r, hit);
        if (owner) {
            snprintf(r->current_hit_owner, sizeof(r->current_hit_owner), "%s", owner);
            r->current_hit_owner_valid = 1;
        }
    }
    /* FOCUS (step 6). A touch decides where the keyboard points from now on; a
     * key follows wherever it points. Both in that order, so a tap that lands
     * on a text field also delivers to it. */
    if (!touch_type || strcmp(touch_type, "cancel") != 0) {
        focus_update_from_touch(r, hit, touch_active, touch_x, touch_y, target);
    }
    focus_route_key(r, hit, touch_active);

    runner_capture_pending_keyboard_input(r, hit && *hit ? hit : NULL,
                                          touch_active, touch_x, touch_y, touch_type);
    set_env_input_kind(ctx, env_obj, hit && *hit ? hit : NULL, touch_active, touch_x, touch_y,
                       touch_type);
    /* A key addressed to a focused child does not stop at the nav top on the
     * way down. The nav top runs BEFORE its children (it is what renders them),
     * so leaving it in the path would let the terminal swallow every character
     * meant for the inline widget the user is typing into -- which is exactly
     * what its inlineFocusRow bookkeeping existed to prevent, one widget at a
     * time. It still gets the event by bubbling if the child declines. */
    if (module_has_on_input(ctx, *modp) && !r->focus_suppress_nav_top) {
        JSValue events = js_input_events_array_from_env(ctx, env_obj,
                                                        touch_type && *touch_type ? touch_type : "tap");
        int render_needed = 0;
        long long input_start = monotonic_ms();
        int input_rc = call_on_input(ctx, *modp, events, env_obj, &render_needed);
        JS_FreeValue(ctx, events);
        if (input_rc < 0) {
            return -1;
        }
        if (key_trace) {
            printf("key_trace id=%d phase=on_input render=%d call_ms=%lld dt=%lld\n",
                   trace_id, render_needed ? 1 : 0,
                   monotonic_ms() - input_start,
                   monotonic_ms() - trace_start_ms);
            fflush(stdout);
        } else {
            printf("on_input render=%d\n", render_needed ? 1 : 0);
            fflush(stdout);
        }
        if (opts && opts->trace_input) {
            /* zone_owner is who REGISTERED the zone; target is who was
             * DELIVERED to. They disagree whenever the zone belongs to an
             * embedded child, because delivery is nav-top-only -- which is the
             * whole of step 3 visible in one line. */
            const char *owner = hit_zone_owner_for_id(r, hit);
            printf("input_trace target=nav_top kind=%s hit=%s zone_owner=%s repaint=%d handled=%s\n",
                   touch_type && *touch_type ? touch_type : "tap",
                   hit && *hit ? hit : "(none)",
                   owner && *owner ? owner : "(self)", render_needed ? 1 : 0,
                   g_last_on_input_handled < 0 ? "?" : (g_last_on_input_handled ? "1" : "0"));
            fflush(stdout);
        }
        int nav_rc = apply_default_back(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                        active_specp, active_widget_pathp, route_stack, 0);
        if (nav_rc < 0) {
            return -1;
        }
        if (nav_rc > 0) {
            render_needed = 1;
        }
        /* A kbd: tap the app did not repaint for must still reach the keyboard
         * overlay. It is dispatched only from a frame (js_env_render under
         * render_keyboard_overlay), and the next tap overwrites the pending
         * capture -- so without a frame here a Shift/Ctrl/123 tap on an app
         * that ignores the key never latches. */
        if (!render_needed && r->pending_keyboard_input) {
            render_needed = 1;
        }
        if (key_trace) {
            r->key_trace_active_id = 0;
            r->key_trace_active_start_ms = 0;
            r->key_trace_active_hit[0] = '\0';
        }
        if (!render_needed) {
            set_env_input(ctx, env_obj, NULL, 0, 0, 0);
            return 0;
        }
        if (!render_cleanup) {
            r->pending_render = 1;
            return 0;
        }
        long long cleanup_start = monotonic_ms();
        if (render_persist_frame_to_state_report(ctx, r, *modp, ctx_obj, env_obj, opts, *state_pathp,
                                                 opts->report_each_frame,
                                                 active_specp ? *active_specp : NULL, route_stack) != 0) {
            return -1;
        }
        set_env_input(ctx, env_obj, NULL, 0, 0, 0);
        if (key_trace) {
            printf("key_trace id=%d phase=on_input_frame frame_ms=%lld dt=%lld\n",
                   trace_id, monotonic_ms() - cleanup_start,
                   monotonic_ms() - trace_start_ms);
            fflush(stdout);
        }
        return 0;
    }
    /* Resolve default Back before the frame so the screen being left is never
     * painted for one extra e-ink refresh. */
    if (is_back_event(ctx, env_obj) &&
        apply_default_back(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                           active_specp, active_widget_pathp, route_stack, 0) < 0) {
        return -1;
    }
    /* Legacy widgets (no onInput) consume env.input inside render(), so this is
     * the ONE render that may see the live event -- exactly as on Android. The
     * frame is then persisted as drawn; it is re-rendered only when render()
     * queued a navigation, and then for the new screen with input cleared. */
    long long render_start = monotonic_ms();
    if (render_frame(ctx, r, *modp, ctx_obj, env_obj) != 0) {
        return -1;
    }
    long long render_end = monotonic_ms();
    if (key_trace) {
        printf("key_trace id=%d phase=dispatch_render render_ms=%lld dt=%lld\n",
               trace_id, render_end - render_start,
               monotonic_ms() - trace_start_ms);
        fflush(stdout);
    }
    int navigated = handle_pending_navigation(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                              active_specp, active_widget_pathp, route_stack);
    if (navigated < 0) {
        return -1;
    }
    /* The event has been delivered; nothing rendered from here on may see it. */
    set_env_input(ctx, env_obj, NULL, 0, 0, 0);
    if (navigated > 0) {
        render_start = monotonic_ms();
        if (render_frame(ctx, r, *modp, ctx_obj, env_obj) != 0) {
            return -1;
        }
        render_end = monotonic_ms();
    }
    if (key_trace) {
        r->key_trace_active_id = 0;
        r->key_trace_active_start_ms = 0;
        r->key_trace_active_hit[0] = '\0';
    }
    if (!render_cleanup) {
        r->pending_render = 1;
        return 0;
    }
    long long cleanup_start = monotonic_ms();
    if (persist_frame_to_state_report(ctx, r, env_obj, opts, *state_pathp,
                                      opts->report_each_frame,
                                      active_specp ? *active_specp : NULL, route_stack,
                                      render_start, render_end) != 0) {
        return -1;
    }
    if (key_trace) {
        printf("key_trace id=%d phase=cleanup frame_ms=%lld dt=%lld\n",
               trace_id, monotonic_ms() - cleanup_start,
               monotonic_ms() - trace_start_ms);
        fflush(stdout);
    }
    return 0;
}

static int dispatch_hit_input(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                              JSValueConst env_obj, const Options *opts, char **state_pathp,
                              char **active_specp, char **active_widget_pathp,
                              RouteStack *route_stack, const char *hit, int touch_active,
                              int touch_x, int touch_y) {
    return dispatch_hit_input_kind(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                   active_specp, active_widget_pathp, route_stack, hit,
                                   touch_active, touch_x, touch_y, NULL, "tap", 1);
}

static int parse_tap_arg(const char *s, int *x, int *y);

/* One step of a --hit-seq. A bare id is dispatched as an id-only hit, exactly
 * as before. A step written "x,y" is a POSITIONAL tap: the zone under the point
 * is resolved from the current frame and delivered with a live touch.
 *
 * Both are needed in one sequence, because some state can only be reached by a
 * real touch and then exercised by a key -- terminal inline focus is set from
 * env.input.touch, so "tap the field, then type" is untestable with id-only
 * steps. Steps split on ';' when the string contains one, so an "x,y" step is
 * unambiguous; a sequence with no ';' keeps splitting on ',' as it always did.
 */
static int dispatch_hit_seq_step(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                                 JSValueConst env_obj, const Options *opts, char **state_pathp,
                                 char **active_specp, char **active_widget_pathp,
                                 RouteStack *route_stack, const char *step_str, int step) {
    int px = 0, py = 0;
    if (parse_tap_arg(step_str, &px, &py) == 0) {
        set_env_input(ctx, env_obj, NULL, 0, 0, 0);
        if (render_frame(ctx, r, *modp, ctx_obj, env_obj) != 0) {
            return -1;
        }
        GestureTarget target;
        gesture_target_at(r, px, py, &target);
        printf("input_hit_seq_step=%d tap=%d,%d hit=%s\n", step, px, py,
               target.hit[0] ? target.hit : "(none)");
        return dispatch_hit_input_kind(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                       active_specp, active_widget_pathp, route_stack,
                                       target.hit[0] ? target.hit : NULL, 1, px, py,
                                       &target, "tap", 1);
    }
    printf("input_hit_seq_step=%d hit=%s\n", step, step_str);
    return dispatch_hit_input(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                              active_specp, active_widget_pathp, route_stack,
                              step_str, 0, 0, 0);
}

static int dispatch_hit_sequence(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                                 JSValueConst env_obj, const Options *opts, char **state_pathp,
                                 char **active_specp, char **active_widget_pathp,
                                 RouteStack *route_stack, const char *seq) {
    char *copy = xstrdup(seq ? seq : "");
    int step = 0;
    char sep = strchr(copy, ';') ? ';' : ',';
    char *cursor = copy;
    while (cursor && *cursor) {
        char *split = strchr(cursor, sep);
        if (split) {
            *split = '\0';
        }
        if (*cursor) {
            step++;
            if (dispatch_hit_seq_step(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                      active_specp, active_widget_pathp, route_stack,
                                      cursor, step) != 0) {
                free(copy);
                return -1;
            }
        }
        cursor = split ? split + 1 : NULL;
    }
    free(copy);
    printf("input_hit_seq_count=%d\n", step);
    return 0;
}

static int dispatch_input_batch(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                                JSValueConst env_obj, const Options *opts, char **state_pathp,
                                char **active_specp, char **active_widget_pathp,
                                RouteStack *route_stack, InputEventBatch *batch,
                                int render_cleanup) {
    if (!batch || batch->count <= 0) {
        return 0;
    }
    if (!module_has_on_input(ctx, *modp)) {
        input_batch_reset(batch);
        return 0;
    }

    /* Per-frame claim/consume state, reset here for the same reason the single-event
     * path resets it: a claim left over from an earlier frame would silently
     * veto this frame's Back. */
    r->input_seq++;
    r->pending_bubble = 0;
    g_frame_claimed = 0;

    /* Was any event in this batch a Back? Read from the batch, not from
     * env.input afterwards: env.input holds only the LAST event the handler
     * applied, so a Back followed by anything else in the same batch would
     * read as "not a Back". Key-produced Backs (soft keyboard Escape) are
     * caught by is_back_event on env_obj below. */
    int saw_back = 0;
    for (int i = 0; i < batch->count; i++) {
        const char *h = batch->items[i].hit;
        if (h && (strcmp(h, "back_btn") == 0 || strcmp(h, "_nav_back") == 0)) {
            saw_back = 1;
            break;
        }
    }

    int trace_id = 0;
    long long trace_start_ms = 0;
    const char *trace_hit = NULL;
    for (int i = 0; i < batch->count; i++) {
        if (batch->items[i].trace_id > 0) {
            trace_id = batch->items[i].trace_id;
            trace_start_ms = batch->items[i].trace_start_ms;
            trace_hit = batch->items[i].trace_hit;
            r->key_trace_active_id = trace_id;
            r->key_trace_active_start_ms = trace_start_ms;
            snprintf(r->key_trace_active_hit, sizeof(r->key_trace_active_hit), "%s",
                     trace_hit && *trace_hit ? trace_hit : batch->items[i].hit);
            break;
        }
    }

    /* Address the real-finger batch to the owner captured at DOWN. The final
     * event controls the render-time pulse, so the final positional event's
     * locked owner is the one embedded delivery narrows on. A keyboard tap is
     * a keystroke in intent and follows focus instead of its keyboard zone. */
    r->current_hit_owner_valid = 0;
    r->current_hit_owner[0] = '\0';
    r->focus_suppress_nav_top = 0;
    int batch_positional = 0;
    for (int i = 0; i < batch->count; i++) {
        const QueuedInputEvent *ev = &batch->items[i];
        if (is_keyboard_hit_id(ev->hit)) {
            focus_route_key(r, ev->hit, ev->touch_active);
            continue;
        }
        if (!ev->owner_valid && event_is_key_only(ev->hit, ev->touch_active)) continue;
        batch_positional = 1;
        GestureTarget target;
        memset(&target, 0, sizeof(target));
        snprintf(target.hit, sizeof(target.hit), "%s", ev->hit);
        snprintf(target.owner, sizeof(target.owner), "%s", ev->owner);
        target.owner_valid = ev->owner_valid;
        if (target.owner_valid) {
            snprintf(r->current_hit_owner, sizeof(r->current_hit_owner), "%s", target.owner);
            r->current_hit_owner_valid = 1;
        }
        if (strcmp(ev->kind, "tap") == 0 || strcmp(ev->kind, "hold") == 0) {
            focus_update_from_touch(r, ev->hit, ev->touch_active,
                                    ev->touch_x, ev->touch_y, &target);
        }
    }
    if (!batch_positional) focus_route_key(r, NULL, 0);

    runner_capture_pending_keyboard_from_batch(r, batch);
    JSValue events = js_input_events_array_from_batch(ctx, env_obj, batch);
    int render_needed = 0;
    long long input_start = monotonic_ms();
    int input_rc = 0;
    if (r->focus_suppress_nav_top) {
        /* Focused child owns these keys; the nav top only sees them if the
         * child declines. The child is dispatched during the render below. */
        render_needed = 1;
    } else {
        input_rc = call_on_input(ctx, *modp, events, env_obj, &render_needed);
    }
    JS_FreeValue(ctx, events);
    if (input_rc < 0) {
        input_batch_reset(batch);
        return -1;
    }

    if (trace_id > 0) {
        printf("key_trace id=%d phase=on_input_batch count=%d render=%d call_ms=%lld dt=%lld\n",
               trace_id, batch->count, render_needed ? 1 : 0,
               monotonic_ms() - input_start, monotonic_ms() - trace_start_ms);
    } else {
        printf("on_input_batch count=%d render=%d dropped=%d call_ms=%lld\n",
               batch->count, render_needed ? 1 : 0, batch->dropped,
               monotonic_ms() - input_start);
    }
    fflush(stdout);

    int nav_rc = apply_default_back(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                    active_specp, active_widget_pathp, route_stack, saw_back);
    if (nav_rc < 0) {
        input_batch_reset(batch);
        return -1;
    }
    if (nav_rc > 0) {
        render_needed = 1;
    }
    /* Same as dispatch_hit_input_kind: a batch carrying a kbd: tap needs a
     * frame for the keyboard overlay to latch it, whatever the app said. */
    if (!render_needed && r->pending_keyboard_input) {
        render_needed = 1;
    }

    r->key_trace_active_id = 0;
    r->key_trace_active_start_ms = 0;
    r->key_trace_active_hit[0] = '\0';
    int had_dropped = batch->dropped;
    input_batch_reset(batch);
    if (had_dropped > 0) {
        printf("on_input_batch_dropped=%d\n", had_dropped);
        fflush(stdout);
    }

    if (!render_needed) {
        set_env_input(ctx, env_obj, NULL, 0, 0, 0);
        return 0;
    }
    if (!render_cleanup) {
        r->pending_render = 1;
        return 0;
    }

    long long frame_start = monotonic_ms();
    if (render_persist_frame_to_state_report(ctx, r, *modp, ctx_obj, env_obj, opts, *state_pathp,
                                             opts->report_each_frame,
                                             active_specp ? *active_specp : NULL, route_stack) != 0) {
        return -1;
    }
    set_env_input(ctx, env_obj, NULL, 0, 0, 0);
    if (trace_id > 0) {
        printf("key_trace id=%d phase=on_input_batch_frame frame_ms=%lld dt=%lld\n",
               trace_id, monotonic_ms() - frame_start, monotonic_ms() - trace_start_ms);
        fflush(stdout);
    }
    return 0;
}

/* Process whatever is currently set on env.input and leave the framebuffer up
 * to date. A module exporting onInput never sees a render-time input pulse on
 * device, so the swipe/drag dispatchers must route through onInput too --
 * otherwise a converted widget silently ignores every synthetic gesture. */
static int deliver_env_input(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                             JSValueConst env_obj, const Options *opts, char **state_pathp,
                             char **active_specp, char **active_widget_pathp,
                             RouteStack *route_stack, const char *kind) {
    /* Embedded gesture owners receive input during render, even when the nav
     * top would not repaint. Do not let parent page gestures consume it first. */
    int child_addressed = r->current_hit_owner_valid && r->current_hit_owner[0];
    if (module_has_on_input(ctx, *modp) && !child_addressed) {
        JSValue events = js_input_events_array_from_env(ctx, env_obj, kind);
        int render_needed = 0;
        int rc = call_on_input(ctx, *modp, events, env_obj, &render_needed);
        JS_FreeValue(ctx, events);
        if (rc < 0) {
            return -1;
        }
        printf("on_input render=%d\n", render_needed ? 1 : 0);
        if (opts && opts->trace_input) {
            /* zone_owner is who REGISTERED the zone; target is who was
             * DELIVERED to. Today they disagree whenever the zone belongs to an
             * embedded child, because delivery is nav-top-only -- which is the
             * whole of step 3 in one line of output. */
            JSValue input = JS_GetPropertyStr(ctx, env_obj, "input");
            const char *hit_s = NULL;
            JSValue hit_v = JS_UNDEFINED;
            if (JS_IsObject(input)) {
                hit_v = JS_GetPropertyStr(ctx, input, "hit");
                if (JS_IsString(hit_v)) hit_s = JS_ToCString(ctx, hit_v);
            }
            const char *owner = hit_zone_owner_for_id(r, hit_s);
            printf("input_trace target=nav_top kind=%s hit=%s zone_owner=%s repaint=%d handled=%s\n",
                   kind ? kind : "?", hit_s && *hit_s ? hit_s : "(none)",
                   owner && *owner ? owner : "(self)", render_needed ? 1 : 0,
                   g_last_on_input_handled < 0 ? "?" : (g_last_on_input_handled ? "1" : "0"));
            if (hit_s) JS_FreeCString(ctx, hit_s);
            JS_FreeValue(ctx, hit_v);
            JS_FreeValue(ctx, input);
        }
        fflush(stdout);
        int nav_rc = handle_pending_navigation(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                               active_specp, active_widget_pathp, route_stack);
        if (nav_rc < 0) {
            return -1;
        }
        if (nav_rc > 0) {
            render_needed = 1;
        }
        if (!render_needed) {
            set_env_input(ctx, env_obj, NULL, 0, 0, 0);
            return 0;
        }
        int frame_rc = render_frame(ctx, r, *modp, ctx_obj, env_obj);
        set_env_input(ctx, env_obj, NULL, 0, 0, 0);
        return frame_rc;
    }

    if (render_frame(ctx, r, *modp, ctx_obj, env_obj) != 0) {
        set_env_input(ctx, env_obj, NULL, 0, 0, 0);
        return -1;
    }
    if (child_addressed && r->pending_bubble && module_has_on_input(ctx, *modp)) {
        r->pending_bubble = 0;
        JSValue events = js_input_events_array_from_env(ctx, env_obj, kind);
        int render_needed = 0;
        int rc = call_on_input(ctx, *modp, events, env_obj, &render_needed);
        JS_FreeValue(ctx, events);
        if (rc < 0 || (render_needed && render_frame(ctx, r, *modp, ctx_obj, env_obj) != 0)) return -1;
    }
    int nav_rc = handle_pending_navigation(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                           active_specp, active_widget_pathp, route_stack);
    set_env_input(ctx, env_obj, NULL, 0, 0, 0);
    return nav_rc < 0 ? -1 : 0;
}

static int dispatch_touch_drag(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                               JSValueConst env_obj, const Options *opts, char **state_pathp,
                               char **active_specp, char **active_widget_pathp,
                               RouteStack *route_stack, int start_x, int start_y,
                               int x, int y, int ended, int *drag_count,
                               const GestureTarget *target) {
    const char *pressed = target && target->hit[0] ? target->hit : NULL;
    if (ended && drag_count) {
        (*drag_count)++;
    }
    printf("interactive_drag_%s start=%d,%d end=%d,%d dx=%d dy=%d pressed=%s\n",
           ended ? "end" : "active",
           start_x, start_y, x, y, x - start_x, y - start_y,
           pressed ? pressed : "(none)");
    fflush(stdout);

    begin_input_dispatch(r, NULL, target, ended ? "dragend" : "drag");
    set_env_drag_input(ctx, env_obj, start_x, start_y, x, y, !ended, ended, pressed);
    return deliver_env_input(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                             active_specp, active_widget_pathp, route_stack, "drag");
}

static int dispatch_synthetic_drag(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                                   JSValueConst env_obj, const Options *opts, char **state_pathp,
                                   char **active_specp, char **active_widget_pathp,
                                   RouteStack *route_stack, int start_x, int start_y,
                                   int end_x, int end_y) {
    int count = 0;
    GestureTarget target;
    gesture_target_at(r, start_x, start_y, &target);
    if (dispatch_touch_drag(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                            active_specp, active_widget_pathp, route_stack,
                            start_x, start_y, end_x, end_y, 0, NULL, &target) != 0) {
        return -1;
    }
    if (dispatch_touch_drag(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                            active_specp, active_widget_pathp, route_stack,
                            start_x, start_y, end_x, end_y, 1, &count, &target) != 0) {
        return -1;
    }
    set_env_input(ctx, env_obj, NULL, 0, 0, 0);
    if (render_persist_frame_to_state_report(ctx, r, *modp, ctx_obj, env_obj, opts, *state_pathp,
                                             opts->report_each_frame,
                                             active_specp ? *active_specp : NULL, route_stack) != 0) {
        return -1;
    }
    printf("input_drag=%d,%d:%d,%d\n", start_x, start_y, end_x, end_y);
    return 0;
}

#ifdef __linux__
static AbsRange query_abs_range(int fd, int code, const char *name) {
    struct input_absinfo info;
    memset(&info, 0, sizeof(info));
    AbsRange range = {0, 0, 0};
    if (ioctl(fd, EVIOCGABS(code), &info) == 0) {
        range.valid = 1;
        range.minimum = info.minimum;
        range.maximum = info.maximum;
        printf("abs %s min=%d max=%d\n", name, info.minimum, info.maximum);
    }
    return range;
}

static void close_input_fd(int fd, int grabbed) {
    if (grabbed) {
        (void)ioctl(fd, EVIOCGRAB, 0);
    }
    close(fd);
}

static int map_abs_value(int value, AbsRange range, int out_max) {
    if (out_max <= 1) {
        return 0;
    }
    if (!range.valid || range.maximum <= range.minimum) {
        if (value < 0) return 0;
        if (value >= out_max) return out_max - 1;
        return value;
    }
    if (value < range.minimum) value = range.minimum;
    if (value > range.maximum) value = range.maximum;

    long long numerator = (long long)(value - range.minimum) * (long long)(out_max - 1);
    long long denominator = range.maximum - range.minimum;
    return (int)(numerator / denominator);
}

static int dispatch_touch_tap(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                              JSValueConst env_obj, const Options *opts, char **state_pathp,
                              char **active_specp, char **active_widget_pathp,
                              RouteStack *route_stack, int x, int y, int *tap_count,
                              const char *touch_type, const GestureTarget *pressed_at_down) {
    GestureTarget now;
    gesture_target_at(r, x, y, &now);

    /* pressed_at_down is NULL on the paths that never observed a down (replay
     * injection, --tap): nothing repainted under the finger there, so there is
     * no target change to detect and the compare is skipped. */
    if (pressed_at_down && touch_target_changed(pressed_at_down, &now)) {
        printf("interactive_cancel=%d,%d was=%s now=%s\n", x, y,
               pressed_at_down->hit[0] ? pressed_at_down->hit : "(none)",
               now.hit[0] ? now.hit : "(none)");
        fflush(stdout);
        return dispatch_hit_input_kind(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                       active_specp, active_widget_pathp, route_stack,
                                       NULL, 0, x, y, pressed_at_down, "cancel", 0);
    }

    (*tap_count)++;
    printf("interactive_%s=%d,%d hit=%s\n",
           touch_type && strcmp(touch_type, "hold") == 0 ? "hold" : "tap",
           x, y, now.hit[0] ? now.hit : "(none)");
    fflush(stdout);

    return dispatch_hit_input_kind(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                   active_specp, active_widget_pathp, route_stack,
                                   now.hit[0] ? now.hit : NULL, 1, x, y,
                                   pressed_at_down ? pressed_at_down : &now,
                                   touch_type && *touch_type ? touch_type : "tap", 0);
}

static int dispatch_touch_hit(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                              JSValueConst env_obj, const Options *opts, char **state_pathp,
                              char **active_specp, char **active_widget_pathp,
                              RouteStack *route_stack, int x, int y, const char *hit,
                              int *tap_count, const char *touch_type,
                              const GestureTarget *target) {
    (*tap_count)++;
    printf("interactive_%s=%d,%d hit=%s source=press\n",
           touch_type && strcmp(touch_type, "hold") == 0 ? "hold" : "tap",
           x, y, hit && *hit ? hit : "(none)");
    fflush(stdout);

    return dispatch_hit_input_kind(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                   active_specp, active_widget_pathp, route_stack,
                                   hit && *hit ? hit : NULL, 1, x, y,
                                   target,
                                   touch_type && *touch_type ? touch_type : "tap", 0);
}

static int dispatch_touch_swipe(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                                JSValueConst env_obj, const Options *opts, char **state_pathp,
                                char **active_specp, char **active_widget_pathp,
                                RouteStack *route_stack, const char *dir,
                                int start_x, int start_y, int end_x, int end_y,
                                int *swipe_count, const GestureTarget *target) {
    (*swipe_count)++;
    printf("interactive_swipe=%s start=%d,%d end=%d,%d dx=%d dy=%d\n",
           dir, start_x, start_y, end_x, end_y, end_x - start_x, end_y - start_y);
    fflush(stdout);

    begin_input_dispatch(r, NULL, target, "swipe");
    set_env_swipe_input(ctx, env_obj, dir, start_x, start_y, end_x, end_y);
    if (deliver_env_input(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                          active_specp, active_widget_pathp, route_stack, "swipe") != 0) {
        return -1;
    }
    set_env_input(ctx, env_obj, NULL, 0, 0, 0);
    if (render_persist_frame_to_state_report(ctx, r, *modp, ctx_obj, env_obj, opts, *state_pathp,
                                             opts->report_each_frame,
                                             active_specp ? *active_specp : NULL, route_stack) != 0) {
        return -1;
    }
    return 0;
}

static const char *swipe_dir_for_delta(int dx, int dy, int threshold) {
    int adx = abs(dx);
    int ady = abs(dy);
    if (adx < threshold && ady < threshold) {
        return NULL;
    }
    if (adx >= ady && adx >= threshold) {
        return dx < 0 ? "left" : "right";
    }
    if (ady >= threshold) {
        return dy < 0 ? "up" : "down";
    }
    return NULL;
}

static int dispatch_synthetic_swipe(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                                    JSValueConst env_obj, const Options *opts, char **state_pathp,
                                    char **active_specp, char **active_widget_pathp,
                                    RouteStack *route_stack, const char *dir) {
    int margin_x = r->width / 4;
    int margin_y = r->height / 4;
    int cx = r->width / 2;
    int cy = r->height / 2;
    int sx = cx, sy = cy, ex = cx, ey = cy;
    if (strcmp(dir, "left") == 0) {
        sx = r->width - margin_x;
        ex = margin_x;
    } else if (strcmp(dir, "right") == 0) {
        sx = margin_x;
        ex = r->width - margin_x;
    } else if (strcmp(dir, "up") == 0) {
        sy = r->height - margin_y;
        ey = margin_y;
    } else if (strcmp(dir, "down") == 0) {
        sy = margin_y;
        ey = r->height - margin_y;
    } else {
        fprintf(stderr, "invalid swipe dir: %s\n", dir);
        return -1;
    }
    int count = 0;
    GestureTarget target;
    gesture_target_at(r, sx, sy, &target);
    return dispatch_touch_swipe(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                active_specp, active_widget_pathp, route_stack,
                                dir, sx, sy, ex, ey, &count, &target);
}

static int interactive_loop(JSRuntime **rtp, JSContext **ctxp, Runner *r, JSValue *modp,
                            JSValue *ctx_objp, JSValue *env_objp,
                            const Options *opts, char **state_pathp,
                            char **active_specp, char **active_widget_pathp,
                            RouteStack *route_stack) {
    JSContext *ctx = *ctxp;
    JSValue ctx_obj = *ctx_objp;
    JSValue env_obj = *env_objp;
    const char *path = opts->input_path ? opts->input_path : "/dev/input/event1";
    int fd = open(path, O_RDONLY | O_NONBLOCK);
    if (fd < 0) {
        fprintf(stderr, "input open failed: %s: %s\n", path, strerror(errno));
        return -1;
    }
    int grabbed = 0;
    if (ioctl(fd, EVIOCGRAB, 1) == 0) {
        grabbed = 1;
        printf("interactive_grab=1\n");
    } else {
        printf("interactive_grab=0 error=%s\n", strerror(errno));
    }

    printf("interactive_input=%s\n", path);
    printf("interactive_duration_ms=%d\n", opts->duration_ms);
    char name[256] = {0};
    if (ioctl(fd, EVIOCGNAME(sizeof(name)), name) == 0) {
        printf("input_name=%s\n", name);
    }

    AbsRange abs_x = query_abs_range(fd, ABS_X, "ABS_X");
    AbsRange abs_y = query_abs_range(fd, ABS_Y, "ABS_Y");
    AbsRange mt_x = query_abs_range(fd, ABS_MT_POSITION_X, "ABS_MT_POSITION_X");
    AbsRange mt_y = query_abs_range(fd, ABS_MT_POSITION_Y, "ABS_MT_POSITION_Y");
    fflush(stdout);

    int raw_x = 0;
    int raw_y = 0;
    int have_x = 0;
    int have_y = 0;
    int touching = 0;
    int touch_was_down = 0;
    int tracking = -1;
    int events = 0;
    int taps = 0;
    int holds = 0;
    int swipes = 0;
    int drags = 0;
    int touch_start_x = 0;
    int touch_start_y = 0;
    int touch_last_x = 0;
    int touch_last_y = 0;
    int touch_started = 0;
    int drag_started = 0;
    int drag_report_x = 0;
    int drag_report_y = 0;
    char touch_pressed_hit[HIT_ID_LEN];
    touch_pressed_hit[0] = '\0';
    GestureTarget touch_target;
    memset(&touch_target, 0, sizeof(touch_target));
    long long touch_start_ms = 0;
    long long start = monotonic_ms();
    long long deadline = opts->duration_ms > 0 ? start + opts->duration_ms : 0;
    long long next_timer = r->timer_ms > 0 ? start + r->timer_ms : 0;
    InputEventBatch input_batch;
    input_batch_reset(&input_batch);

    for (;;) {
        if (g_stop_requested) {
            printf("interactive_stop_requested=1\n");
            fflush(stdout);
            break;
        }
        /* Reap/advance the display worker at an idle-loop boundary. This may
         * copy and submit the latest coalesced dirty regions, but never renders
         * JS and never waits for the child. */
        refresh_display(r);
        if (!touch_started && input_batch.count == 0) {
            int reloaded = 0;
            if (maybe_hot_reload_js(rtp, ctxp, r, modp, ctx_objp, env_objp, opts,
                                    state_pathp, active_specp, active_widget_pathp,
                                    route_stack, &reloaded) != 0) {
                close_input_fd(fd, grabbed);
                return -1;
            }
            if (reloaded) {
                ctx = *ctxp;
                ctx_obj = *ctx_objp;
                env_obj = *env_objp;
                touch_was_down = 0;
                touching = 0;
                tracking = -1;
                drag_started = 0;
                touch_pressed_hit[0] = '\0';
                memset(&touch_target, 0, sizeof(touch_target));
                next_timer = r->timer_ms > 0 ? monotonic_ms() + r->timer_ms : 0;
                continue;
            }
        }
        long long now = monotonic_ms();
        if (deadline > 0 && now >= deadline) {
            break;
        }
        int timeout = 250;
        if (deadline > 0) {
            long long remain = deadline - now;
            if (remain < timeout) {
                timeout = remain > 0 ? (int)remain : 0;
            }
        }
        if (next_timer > 0) {
            long long remain = next_timer - now;
            if (remain < timeout) {
                timeout = remain > 0 ? (int)remain : 0;
            }
        }
        if (hot_reload_uses_inotify(r) && r->hot_reload_dirty) {
            long long remain = r->hot_reload_dirty_at_ms + HOT_RELOAD_DEBOUNCE_MS - now;
            if (remain < timeout) {
                timeout = remain > 0 ? (int)remain : 0;
            }
        }
        if (r->refresh_async && r->refresh_pid > 0 && timeout > REFRESH_CHILD_POLL_MS) {
            timeout = REFRESH_CHILD_POLL_MS;
        }

        struct pollfd pfds[2 + MAX_TERMINALS + MAX_HTTP_REQS];
        int pty_ids[MAX_TERMINALS];
        memset(pfds, 0, sizeof(pfds));
        pfds[0].fd = fd;
        pfds[0].events = POLLIN;
        int poll_count = 1;
        for (int i = 0; i < MAX_TERMINALS; i++) {
            KindleTerminal *term = r->terminals ? &r->terminals[i] : NULL;
            if (!term || !term->alive || term->master_fd < 0) {
                continue;
            }
            pfds[poll_count].fd = term->master_fd;
            pfds[poll_count].events = POLLIN | POLLHUP | POLLERR;
            pty_ids[poll_count - 1] = i;
            poll_count++;
        }
        int pty_poll_count = poll_count;
        for (int i = 0; i < MAX_HTTP_REQS; i++) {
            HttpReq *req = &r->http_reqs[i];
            if (!req->active || req->fd < 0) continue;
            pfds[poll_count].fd = req->fd;
            pfds[poll_count].events = POLLIN | POLLHUP | POLLERR;
            poll_count++;
        }
        if (hot_reload_uses_inotify(r)) {
            pfds[poll_count].fd = r->hot_reload_inotify_fd;
            pfds[poll_count].events = POLLIN;
            poll_count++;
        }

        int pr = poll(pfds, (nfds_t)poll_count, timeout);
        if (pr < 0) {
            if (errno == EINTR) {
                continue;
            }
            fprintf(stderr, "poll failed: %s\n", strerror(errno));
            close_input_fd(fd, grabbed);
            return -1;
        }

        /* Finished HTTP requests run their widget callback, then repaint. */
        if (http_pump(ctx, r) > 0) {
            r->pending_render = 0;
            set_env_input(ctx, env_obj, NULL, 0, 0, 0);
            if (render_persist_frame_to_state_report(ctx, r, *modp, ctx_obj, env_obj,
                                                     opts, *state_pathp,
                                                     opts->report_each_frame,
                                                     active_specp ? *active_specp : NULL,
                                                     route_stack) != 0) {
                close_input_fd(fd, grabbed);
                return -1;
            }
            next_timer = r->timer_ms > 0 ? monotonic_ms() + r->timer_ms : 0;
        }
        if (pr == 0) {
            now = monotonic_ms();
            if (next_timer > 0 && now >= next_timer) {
                set_env_input(ctx, env_obj, NULL, 0, 0, 0);
                if (render_persist_frame_to_state_report(ctx, r, *modp, ctx_obj, env_obj,
                                                         opts, *state_pathp,
                                                         opts->report_each_frame,
                                                         active_specp ? *active_specp : NULL,
                                                         route_stack) != 0) {
                    close_input_fd(fd, grabbed);
                    return -1;
                }
                printf("interactive_timer interval_ms=%d\n", r->timer_ms);
                fflush(stdout);
                next_timer = r->timer_ms > 0 ? monotonic_ms() + r->timer_ms : 0;
            }
            continue;
        }

        int pty_ready = 0;
        for (int i = 1; i < pty_poll_count; i++) {
            if (pfds[i].revents & (POLLIN | POLLHUP | POLLERR)) {
                KindleTerminal *term = r->terminals ? &r->terminals[pty_ids[i - 1]] : NULL;
                int got = term_read_pending(term);
                if (got > 0) {
                    if (r->key_trace_write_id > 0) {
                        printf("key_trace id=%d phase=pty_read tab=%d bytes=%d hit=%s dt=%lld\n",
                               r->key_trace_write_id, pty_ids[i - 1], got,
                               r->key_trace_write_hit[0] ? r->key_trace_write_hit : "(none)",
                               monotonic_ms() - r->key_trace_write_start_ms);
                    } else {
                        printf("pty_read tab=%d bytes=%d\n", pty_ids[i - 1], got);
                    }
                    fflush(stdout);
                    pty_ready = 1;
                } else if (pfds[i].revents & (POLLHUP | POLLERR)) {
                    pty_ready = 1;
                }
            }
        }
        if (pty_ready) {
            set_env_input(ctx, env_obj, NULL, 0, 0, 0);
            long long pty_frame_start = monotonic_ms();
            if (render_persist_frame_to_state_report(ctx, r, *modp, ctx_obj, env_obj,
                                                     opts, *state_pathp,
                                                     opts->report_each_frame,
                                                     active_specp ? *active_specp : NULL,
                                                     route_stack) != 0) {
                close_input_fd(fd, grabbed);
                return -1;
            }
            if (r->key_trace_write_id > 0) {
                printf("key_trace id=%d phase=pty_frame frame_ms=%lld dt=%lld\n",
                       r->key_trace_write_id,
                       monotonic_ms() - pty_frame_start,
                       monotonic_ms() - r->key_trace_write_start_ms);
                fflush(stdout);
                r->key_trace_write_id = 0;
                r->key_trace_write_start_ms = 0;
                r->key_trace_write_hit[0] = '\0';
            }
            if (opts->report_each_frame) {
                printf("interactive_pty");
                for (int i = 1; i < pty_poll_count; i++) {
                    if (pfds[i].revents & (POLLIN | POLLHUP | POLLERR)) {
                        printf(" id=%d revents=0x%x", pty_ids[i - 1], pfds[i].revents);
                    }
                }
                printf("\n");
                fflush(stdout);
            }
            next_timer = r->timer_ms > 0 ? monotonic_ms() + r->timer_ms : 0;
        }

        if (!(pfds[0].revents & POLLIN)) {
            continue;
        }

        for (;;) {
            struct input_event ev;
            ssize_t n = read(fd, &ev, sizeof(ev));
            if (n < 0) {
                if (errno == EAGAIN || errno == EWOULDBLOCK) {
                    break;
                }
                fprintf(stderr, "input read failed: %s\n", strerror(errno));
                close_input_fd(fd, grabbed);
                return -1;
            }
            if (n == 0) {
                break;
            }
            if (n != (ssize_t)sizeof(ev)) {
                continue;
            }

            events++;
            if (ev.type == EV_KEY && ev.code == BTN_TOUCH) {
                touching = ev.value;
            } else if (ev.type == EV_ABS) {
                if (ev.code == ABS_X || ev.code == ABS_MT_POSITION_X) {
                    raw_x = ev.value;
                    have_x = 1;
                } else if (ev.code == ABS_Y || ev.code == ABS_MT_POSITION_Y) {
                    raw_y = ev.value;
                    have_y = 1;
                } else if (ev.code == ABS_MT_TRACKING_ID) {
                    tracking = ev.value;
                    touching = ev.value >= 0;
                }
            } else if (ev.type == EV_SYN && ev.code == SYN_REPORT && have_x && have_y) {
                AbsRange x_range = mt_x.valid ? mt_x : abs_x;
                AbsRange y_range = mt_y.valid ? mt_y : abs_y;
                int sx = map_abs_value(raw_x, x_range, r->width);
                int sy = map_abs_value(raw_y, y_range, r->height);
                if (touching && !touch_was_down) {
                    touch_start_x = sx;
                    touch_start_y = sy;
                    touch_last_x = sx;
                    touch_last_y = sy;
                    touch_started = 1;
                    drag_started = 0;
                    drag_report_x = sx;
                    drag_report_y = sy;
                    touch_pressed_hit[0] = '\0';
                    /* A fast typist can release A and press B before the evdev
                     * drain reaches its boundary. Deliver A before rendering
                     * B's press feedback: keys are ordered/lossless, feedback
                     * frames are allowed to coalesce behind them. */
                    if (input_batch.count > 0 &&
                        dispatch_input_batch(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                             active_specp, active_widget_pathp, route_stack,
                                             &input_batch, 0) != 0) {
                        close_input_fd(fd, grabbed);
                        return -1;
                    }
                    touch_start_ms = monotonic_ms();
                    gesture_target_at(r, sx, sy, &touch_target);
                    snprintf(touch_pressed_hit, sizeof(touch_pressed_hit), "%s",
                             touch_target.hit);
                    if (str_starts_with(touch_pressed_hit, "kbd:")) {
                        r->key_trace_active_id = ++r->key_trace_next_id;
                        r->key_trace_active_start_ms = touch_start_ms;
                        snprintf(r->key_trace_active_hit, sizeof(r->key_trace_active_hit), "%s",
                                 touch_pressed_hit);
                        printf("key_trace id=%d phase=down t=%lld x=%d y=%d hit=%s\n",
                               r->key_trace_active_id, touch_start_ms, sx, sy,
                               touch_pressed_hit);
                        printf("key_trace id=%d phase=press hit=%s dt=%lld\n",
                               r->key_trace_active_id, touch_pressed_hit,
                               monotonic_ms() - r->key_trace_active_start_ms);
                        fflush(stdout);
                    } else {
                        r->key_trace_active_id = 0;
                        r->key_trace_active_start_ms = 0;
                        r->key_trace_active_hit[0] = '\0';
                    }
                    begin_input_dispatch(r,
                                         touch_pressed_hit[0] ? touch_pressed_hit : NULL,
                                         &touch_target, "press");
                    set_env_press_feedback_input(ctx, env_obj, sx, sy,
                                                 touch_pressed_hit[0] ? touch_pressed_hit : NULL);
                    long long feedback_render_ms = 0;
                    long long feedback_refresh_ms = 0;
                    if (render_feedback_frame(ctx, r, *modp, ctx_obj, env_obj,
                                              opts->report_each_frame,
                                              &feedback_render_ms, &feedback_refresh_ms) != 0) {
                        close_input_fd(fd, grabbed);
                        return -1;
                    }
                    if (r->key_trace_active_id > 0) {
                        printf("key_trace id=%d phase=feedback render_ms=%lld refresh_ms=%lld dt=%lld\n",
                               r->key_trace_active_id, feedback_render_ms, feedback_refresh_ms,
                               monotonic_ms() - r->key_trace_active_start_ms);
                        fflush(stdout);
                    }
                    if (opts->report_each_frame) {
                        printf("interactive_press=%d,%d pressed=%s\n",
                               sx, sy, touch_pressed_hit[0] ? touch_pressed_hit : "(none)");
                        fflush(stdout);
                    }
                } else if (touching && touch_was_down && touch_started) {
                    touch_last_x = sx;
                    touch_last_y = sy;
                    int dx = sx - touch_start_x;
                    int dy = sy - touch_start_y;
                    int adx = abs(dx);
                    int ady = abs(dy);
                    int keyboard_touch = str_starts_with(touch_pressed_hit, "kbd:");
                    int keyboard_joy = strcmp(touch_pressed_hit, "kbd:joy") == 0;
                    if ((!keyboard_touch || keyboard_joy) &&
                        !drag_started && (adx > DRAG_THRESHOLD_PX || ady > DRAG_THRESHOLD_PX)) {
                        drag_started = 1;
                        drag_report_x = touch_start_x;
                        drag_report_y = touch_start_y;
                    }
                    if (drag_started &&
                        (abs(sx - drag_report_x) > DRAG_THRESHOLD_PX ||
                         abs(sy - drag_report_y) > DRAG_THRESHOLD_PX)) {
                        if (module_has_on_input(ctx, *modp)) {
                            const char *pressed = touch_target.hit[0] ? touch_target.hit : NULL;
                            printf("interactive_drag_active start=%d,%d end=%d,%d dx=%d dy=%d pressed=%s\n",
                                   touch_start_x, touch_start_y, sx, sy,
                                   sx - touch_start_x, sy - touch_start_y,
                                   pressed ? pressed : "(none)");
                            fflush(stdout);
                            input_batch_push_drag(&input_batch, touch_start_x, touch_start_y, sx, sy,
                                                  1, 0, pressed, &touch_target);
                            if (input_batch.count >= INPUT_EVENT_BATCH_MAX &&
                                dispatch_input_batch(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                                     active_specp, active_widget_pathp, route_stack,
                                                     &input_batch, 0) != 0) {
                                close_input_fd(fd, grabbed);
                                return -1;
                            }
                        } else {
                            if (dispatch_touch_drag(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                                    active_specp, active_widget_pathp, route_stack,
                                                    touch_start_x, touch_start_y, sx, sy, 0, NULL,
                                                    &touch_target) != 0) {
                                close_input_fd(fd, grabbed);
                                return -1;
                            }
                        }
                        drag_report_x = sx;
                        drag_report_y = sy;
                    }
                } else if (!touching && touch_was_down && touch_started) {
                    touch_last_x = sx;
                    touch_last_y = sy;
                    int dx = touch_last_x - touch_start_x;
                    int dy = touch_last_y - touch_start_y;
                    int threshold = r->width < r->height ? r->width / 8 : r->height / 8;
                    if (threshold < 70) threshold = 70;
                    long long touch_ms = touch_start_ms > 0 ? monotonic_ms() - touch_start_ms : 0;
                    const char *dir = swipe_dir_for_delta(dx, dy, threshold);
                    int keyboard_joy = strcmp(touch_pressed_hit, "kbd:joy") == 0;
                    int is_fling = dir && touch_ms < FLING_MS && !keyboard_joy;
                    int small_displacement = abs(dx) < TAP_DISPLACEMENT_PX && abs(dy) < TAP_DISPLACEMENT_PX;
                    int keyboard_touch = str_starts_with(touch_pressed_hit, "kbd:");
                    int keyboard_displacement = abs(dx) < KEYBOARD_TAP_DISPLACEMENT_PX &&
                                                abs(dy) < KEYBOARD_TAP_DISPLACEMENT_PX;
                    if (r->key_trace_active_id > 0) {
                        printf("key_trace id=%d phase=up x=%d y=%d dx=%d dy=%d touch_ms=%lld keyboard=%d drag_started=%d dt=%lld\n",
                               r->key_trace_active_id, touch_last_x, touch_last_y, dx, dy,
                               touch_ms, keyboard_touch ? 1 : 0, drag_started,
                               monotonic_ms() - r->key_trace_active_start_ms);
                        fflush(stdout);
                    }
                    int batch_input = module_has_on_input(ctx, *modp);
                    if (is_fling) {
                        if (batch_input) {
                            swipes++;
                            printf("interactive_swipe=%s start=%d,%d end=%d,%d dx=%d dy=%d\n",
                                   dir, touch_start_x, touch_start_y, touch_last_x, touch_last_y,
                                   touch_last_x - touch_start_x, touch_last_y - touch_start_y);
                            fflush(stdout);
                            input_batch_push_swipe(&input_batch, dir, touch_start_x, touch_start_y,
                                                   touch_last_x, touch_last_y, &touch_target);
                        } else if (dispatch_touch_swipe(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                                        active_specp, active_widget_pathp, route_stack, dir,
                                                        touch_start_x, touch_start_y, touch_last_x, touch_last_y,
                                                        &swipes, &touch_target) != 0) {
                            close_input_fd(fd, grabbed);
                            return -1;
                        }
                    } else if (keyboard_touch && keyboard_displacement) {
                        const char *kind = touch_ms >= opts->hold_ms ? "hold" : "tap";
                        int *countp = strcmp(kind, "hold") == 0 ? &holds : &taps;
                        if (batch_input) {
                            (*countp)++;
                            printf("interactive_%s=%d,%d hit=%s source=press\n",
                                   strcmp(kind, "hold") == 0 ? "hold" : "tap",
                                   touch_start_x, touch_start_y,
                                   touch_pressed_hit[0] ? touch_pressed_hit : "(none)");
                            fflush(stdout);
                            input_batch_push_hit(&input_batch, touch_pressed_hit, 1,
                                                 touch_start_x, touch_start_y, kind,
                                                 r->key_trace_active_id,
                                                 r->key_trace_active_start_ms,
                                                 r->key_trace_active_hit, &touch_target);
                        } else if (dispatch_touch_hit(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                                      active_specp, active_widget_pathp, route_stack,
                                                      touch_start_x, touch_start_y, touch_pressed_hit,
                                                      countp, kind, &touch_target) != 0) {
                            close_input_fd(fd, grabbed);
                            return -1;
                        }
                    } else if (drag_started || !small_displacement) {
                        if (batch_input) {
                            drags++;
                            const char *pressed = touch_target.hit[0] ? touch_target.hit : NULL;
                            printf("interactive_drag_end start=%d,%d end=%d,%d dx=%d dy=%d pressed=%s\n",
                                   touch_start_x, touch_start_y, touch_last_x, touch_last_y,
                                   touch_last_x - touch_start_x, touch_last_y - touch_start_y,
                                   pressed ? pressed : "(none)");
                            fflush(stdout);
                            input_batch_push_drag(&input_batch, touch_start_x, touch_start_y,
                                                  touch_last_x, touch_last_y, 0, 1, pressed,
                                                  &touch_target);
                        } else {
                            if (dispatch_touch_drag(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                                    active_specp, active_widget_pathp, route_stack,
                                                    touch_start_x, touch_start_y, touch_last_x, touch_last_y,
                                                    1, &drags, &touch_target) != 0) {
                                close_input_fd(fd, grabbed);
                                return -1;
                            }
                            set_env_input(ctx, env_obj, NULL, 0, 0, 0);
                            if (render_persist_frame_to_state_report(ctx, r, *modp, ctx_obj, env_obj,
                                                                     opts, *state_pathp,
                                                                     opts->report_each_frame,
                                                                     active_specp ? *active_specp : NULL,
                                                                     route_stack) != 0) {
                                close_input_fd(fd, grabbed);
                                return -1;
                            }
                        }
                    } else {
                        const char *kind = touch_ms >= opts->hold_ms ? "hold" : "tap";
                        int *countp = strcmp(kind, "hold") == 0 ? &holds : &taps;
                        if (batch_input) {
                            GestureTarget now_target;
                            gesture_target_at(r, touch_start_x, touch_start_y, &now_target);
                            if (touch_target_changed(&touch_target, &now_target)) {
                                printf("interactive_cancel=%d,%d was=%s now=%s\n",
                                       touch_start_x, touch_start_y,
                                       touch_pressed_hit[0] ? touch_pressed_hit : "(none)",
                                       now_target.hit[0] ? now_target.hit : "(none)");
                                fflush(stdout);
                                input_batch_push_cancel(&input_batch, touch_start_x, touch_start_y,
                                                        &touch_target);
                            } else {
                                (*countp)++;
                                printf("interactive_%s=%d,%d hit=%s\n",
                                       strcmp(kind, "hold") == 0 ? "hold" : "tap",
                                       touch_start_x, touch_start_y,
                                       touch_target.hit[0] ? touch_target.hit : "(none)");
                                fflush(stdout);
                                input_batch_push_hit(&input_batch,
                                                     touch_target.hit[0] ? touch_target.hit : NULL, 1,
                                                     touch_start_x, touch_start_y, kind,
                                                     r->key_trace_active_id,
                                                     r->key_trace_active_start_ms,
                                                     r->key_trace_active_hit, &touch_target);
                            }
                        } else if (dispatch_touch_tap(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                                      active_specp, active_widget_pathp, route_stack,
                                                      touch_start_x, touch_start_y, countp, kind,
                                                      &touch_target) != 0) {
                            close_input_fd(fd, grabbed);
                            return -1;
                        }
                    }
                    if (input_batch.count >= INPUT_EVENT_BATCH_MAX &&
                        dispatch_input_batch(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                             active_specp, active_widget_pathp, route_stack,
                                             &input_batch, 0) != 0) {
                        close_input_fd(fd, grabbed);
                        return -1;
                    }
                    touch_started = 0;
                    drag_started = 0;
                    touch_pressed_hit[0] = '\0';
                    memset(&touch_target, 0, sizeof(touch_target));
                    next_timer = r->timer_ms > 0 ? monotonic_ms() + r->timer_ms : 0;
                }
                touch_was_down = touching;
                if (!touching && tracking < 0) {
                    touch_was_down = 0;
                    touch_started = 0;
                    drag_started = 0;
                    touch_pressed_hit[0] = '\0';
                    memset(&touch_target, 0, sizeof(touch_target));
                }
            }
        }
        if (input_batch.count > 0 &&
            dispatch_input_batch(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                 active_specp, active_widget_pathp, route_stack,
                                 &input_batch, 0) != 0) {
            close_input_fd(fd, grabbed);
            return -1;
        }
        if (r->pending_render) {
            r->pending_render = 0;
            int drained = drain_terminal_output(r);
            long long pending_frame_start = monotonic_ms();
            if (render_persist_frame_to_state_report(ctx, r, *modp, ctx_obj, env_obj,
                                                     opts, *state_pathp,
                                                     opts->report_each_frame,
                                                     active_specp ? *active_specp : NULL,
                                                     route_stack) != 0) {
                close_input_fd(fd, grabbed);
                return -1;
            }
            set_env_input(ctx, env_obj, NULL, 0, 0, 0);
            if (r->key_trace_write_id > 0) {
                printf("key_trace id=%d phase=pending_frame frame_ms=%lld dt=%lld\n",
                       r->key_trace_write_id,
                       monotonic_ms() - pending_frame_start,
                       monotonic_ms() - r->key_trace_write_start_ms);
                fflush(stdout);
                if (drained > 0) {
                    r->key_trace_write_id = 0;
                    r->key_trace_write_start_ms = 0;
                    r->key_trace_write_hit[0] = '\0';
                }
            } else {
                printf("pending_frame frame_ms=%lld\n", monotonic_ms() - pending_frame_start);
                fflush(stdout);
            }
            next_timer = r->timer_ms > 0 ? monotonic_ms() + r->timer_ms : 0;
        }
    }

    close_input_fd(fd, grabbed);
    /* Persist on the way out. Every other path writes state as part of its
     * render/dispatch cycle, but interactive mode just falls out of its loop --
     * so a device run reported its results only in the log, and any fixture
     * asserting on the state file read nothing. That made the whole probe suite
     * unusable on hardware, which is where it matters most. */
    if (state_pathp && *state_pathp) {
        if (save_state(ctx, env_obj, *state_pathp) != 0) {
            fprintf(stderr, "interactive: failed to save state to %s\n", *state_pathp);
        }
    }
    if (save_route_session(ctx, env_obj, opts,
                           active_specp ? *active_specp : NULL, route_stack) != 0) {
        fprintf(stderr, "interactive: failed to save route session\n");
    }
    printf("interactive_done events=%d taps=%d holds=%d swipes=%d drags=%d duration_ms=%lld\n",
           events, taps, holds, swipes, drags, monotonic_ms() - start);
    return 0;
}
#else
static int dispatch_touch_swipe(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                                JSValueConst env_obj, const Options *opts, char **state_pathp,
                                char **active_specp, char **active_widget_pathp,
                                RouteStack *route_stack, const char *dir,
                                int start_x, int start_y, int end_x, int end_y,
                                int *swipe_count, const GestureTarget *target) {
    (*swipe_count)++;
    printf("interactive_swipe=%s start=%d,%d end=%d,%d dx=%d dy=%d\n",
           dir, start_x, start_y, end_x, end_y, end_x - start_x, end_y - start_y);
    fflush(stdout);

    begin_input_dispatch(r, NULL, target, "swipe");
    set_env_swipe_input(ctx, env_obj, dir, start_x, start_y, end_x, end_y);
    if (deliver_env_input(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                          active_specp, active_widget_pathp, route_stack, "swipe") != 0) {
        return -1;
    }
    set_env_input(ctx, env_obj, NULL, 0, 0, 0);
    if (render_persist_frame_to_state_report(ctx, r, *modp, ctx_obj, env_obj, opts, *state_pathp,
                                             opts->report_each_frame,
                                             active_specp ? *active_specp : NULL, route_stack) != 0) {
        return -1;
    }
    return 0;
}

static int dispatch_synthetic_swipe(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                                    JSValueConst env_obj, const Options *opts, char **state_pathp,
                                    char **active_specp, char **active_widget_pathp,
                                    RouteStack *route_stack, const char *dir) {
    int margin_x = r->width / 4;
    int margin_y = r->height / 4;
    int cx = r->width / 2;
    int cy = r->height / 2;
    int sx = cx, sy = cy, ex = cx, ey = cy;
    if (strcmp(dir, "left") == 0) {
        sx = r->width - margin_x;
        ex = margin_x;
    } else if (strcmp(dir, "right") == 0) {
        sx = margin_x;
        ex = r->width - margin_x;
    } else if (strcmp(dir, "up") == 0) {
        sy = r->height - margin_y;
        ey = margin_y;
    } else if (strcmp(dir, "down") == 0) {
        sy = margin_y;
        ey = r->height - margin_y;
    } else {
        fprintf(stderr, "invalid swipe dir: %s\n", dir);
        return -1;
    }
    int count = 0;
    GestureTarget target;
    gesture_target_at(r, sx, sy, &target);
    return dispatch_touch_swipe(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                active_specp, active_widget_pathp, route_stack,
                                dir, sx, sy, ex, ey, &count, &target);
}

static int interactive_loop(JSRuntime **rtp, JSContext **ctxp, Runner *r, JSValue *modp,
                            JSValue *ctx_objp, JSValue *env_objp,
                            const Options *opts, char **state_pathp,
                            char **active_specp, char **active_widget_pathp,
                            RouteStack *route_stack) {
    (void)rtp;
    (void)ctxp;
    (void)r;
    (void)modp;
    (void)ctx_objp;
    (void)env_objp;
    (void)opts;
    (void)state_pathp;
    (void)active_specp;
    (void)active_widget_pathp;
    (void)route_stack;
    fprintf(stderr, "interactive input requires Linux evdev\n");
    return -1;
}
#endif

static void set_global_console(JSContext *ctx) {
    JSValue global = JS_GetGlobalObject(ctx);
    JS_SetPropertyStr(ctx, global, "print", JS_NewCFunction(ctx, js_print, "print", 1));
    JSValue console = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, console, "log", JS_NewCFunction(ctx, js_print, "log", 1));
    JS_SetPropertyStr(ctx, console, "error", JS_NewCFunction(ctx, js_print, "error", 1));
    JS_SetPropertyStr(ctx, global, "console", console);
    JS_FreeValue(ctx, global);
}

static void usage(const char *argv0) {
    fprintf(stderr,
            "Usage: %s [--stdlib path] [--module-root path] [--data-root path] [--params json] [--out-pgm path] [--font path] [--state path] [--scale n|--dpi n] [--hit id|--hit-seq id,id|--batch-hit id,id|--hit-seq 'x,y;id'|--press x,y|--tap x,y|--hold x,y|--swipe dir|--drag x1,y1:x2,y2|--interactive] [--hold-ms n] [--input /dev/input/eventN] [--trace-input] [--dump-zones] [--settle-ms n] [--cache-shared json|file.json] [--duration-ms n] [--no-frame-report] [--hot-reload-ms n|--hot-reload-poll|--no-hot-reload] [--refresh bare|partial|full|none] [--full-refresh-first] [--full-refresh-every n] [--w px] [--h px] [--format 12h|24h|long|short] widget.js\n",
            argv0);
}

static int parse_tap_arg(const char *s, int *x, int *y) {
    if (!s || !*s) {
        return -1;
    }
    int tx = 0;
    int ty = 0;
    char tail = 0;
    if (sscanf(s, "%d,%d%c", &tx, &ty, &tail) != 2) {
        return -1;
    }
    if (tx < 0 || ty < 0) {
        return -1;
    }
    *x = tx;
    *y = ty;
    return 0;
}

static int parse_drag_arg(const char *s, int *start_x, int *start_y, int *end_x, int *end_y) {
    if (!s || !*s) {
        return -1;
    }
    int sx = 0;
    int sy = 0;
    int ex = 0;
    int ey = 0;
    char tail = 0;
    if (sscanf(s, "%d,%d:%d,%d%c", &sx, &sy, &ex, &ey, &tail) != 4 &&
        sscanf(s, "%d,%d,%d,%d%c", &sx, &sy, &ex, &ey, &tail) != 4) {
        return -1;
    }
    if (sx < 0 || sy < 0 || ex < 0 || ey < 0) {
        return -1;
    }
    *start_x = sx;
    *start_y = sy;
    *end_x = ex;
    *end_y = ey;
    return 0;
}

static Options parse_options(int argc, char **argv) {
    Options opts;
    memset(&opts, 0, sizeof(opts));
    opts.fallback_w = 600;
    opts.fallback_h = 800;
    opts.param_format = NULL;
    opts.input_path = "/dev/input/event1";
    opts.report_each_frame = 1;
    opts.hold_ms = 650;
    opts.refresh_mode = parse_refresh_mode(getenv("BERRRY_KINDLE_REFRESH"), REFRESH_BARE);
    if (opts.refresh_mode < 0) {
        opts.refresh_mode = REFRESH_BARE;
    }
    opts.full_refresh_every = parse_positive_int(getenv("BERRRY_KINDLE_FULL_REFRESH_EVERY"));
    opts.full_refresh_first = parse_positive_int(getenv("BERRRY_KINDLE_FULL_REFRESH_FIRST")) > 0;
    opts.hot_reload = 1;
    const char *hot_reload_env = getenv("BERRRY_HOT_RELOAD");
    if (hot_reload_env && (strcmp(hot_reload_env, "0") == 0 ||
                           strcmp(hot_reload_env, "off") == 0 ||
                           strcmp(hot_reload_env, "false") == 0)) {
        opts.hot_reload = 0;
    }
    opts.hot_reload_force_poll = parse_positive_int(getenv("BERRRY_HOT_RELOAD_POLL")) > 0;
    opts.hot_reload_interval_ms = 1000;
    const char *hot_reload_ms_env = getenv("BERRRY_HOT_RELOAD_MS");
    if (hot_reload_ms_env && *hot_reload_ms_env) {
        int ms = atoi(hot_reload_ms_env);
        if (ms > 0) {
            opts.hot_reload_interval_ms = clamp_int(ms, 250, 5000);
        }
    }
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--stdlib") == 0 && i + 1 < argc) {
            opts.stdlib_path = argv[++i];
        } else if (strcmp(argv[i], "--module-root") == 0 && i + 1 < argc) {
            opts.module_root_path = argv[++i];
        } else if (strcmp(argv[i], "--data-root") == 0 && i + 1 < argc) {
            opts.data_root_path = argv[++i];
        } else if (strcmp(argv[i], "--params") == 0 && i + 1 < argc) {
            opts.params_json = argv[++i];
        } else if (strcmp(argv[i], "--out-pgm") == 0 && i + 1 < argc) {
            opts.out_pgm_path = argv[++i];
        } else if (strcmp(argv[i], "--font") == 0 && i + 1 < argc) {
            opts.font_path = argv[++i];
        } else if (strcmp(argv[i], "--state") == 0 && i + 1 < argc) {
            opts.state_path = argv[++i];
        } else if (strcmp(argv[i], "--no-restore") == 0) {
            opts.no_restore = 1;
        } else if (strcmp(argv[i], "--hit") == 0 && i + 1 < argc) {
            opts.input_hit = argv[++i];
        } else if (strcmp(argv[i], "--batch-hit") == 0 && i + 1 < argc) {
            opts.input_batch_hit = argv[++i];
        } else if (strcmp(argv[i], "--hit-seq") == 0 && i + 1 < argc) {
            opts.input_hit_seq = argv[++i];
        } else if (strcmp(argv[i], "--swipe") == 0 && i + 1 < argc) {
            opts.input_swipe = argv[++i];
        } else if (strcmp(argv[i], "--drag") == 0 && i + 1 < argc) {
            opts.input_drag = argv[++i];
            if (parse_drag_arg(opts.input_drag, &opts.drag_start_x, &opts.drag_start_y,
                               &opts.drag_end_x, &opts.drag_end_y) != 0) {
                usage(argv[0]);
                exit(2);
            }
            opts.drag_enabled = 1;
        } else if (strcmp(argv[i], "--press") == 0 && i + 1 < argc) {
            opts.input_press = argv[++i];
            if (parse_tap_arg(opts.input_press, &opts.press_x, &opts.press_y) != 0) {
                usage(argv[0]);
                exit(2);
            }
            opts.press_enabled = 1;
        } else if (strcmp(argv[i], "--tap") == 0 && i + 1 < argc) {
            if (parse_tap_arg(argv[++i], &opts.tap_x, &opts.tap_y) != 0) {
                usage(argv[0]);
                exit(2);
            }
            opts.tap_enabled = 1;
        } else if (strcmp(argv[i], "--tap-repaint") == 0) {
            opts.tap_repaint = 1;
        } else if (strcmp(argv[i], "--trace-input") == 0) {
            opts.trace_input = 1;
        } else if (strcmp(argv[i], "--dump-zones") == 0) {
            opts.dump_zones = 1;
        } else if (strcmp(argv[i], "--broadcast-input") == 0) {
            opts.broadcast_input = 1;
        } else if (strcmp(argv[i], "--hold") == 0 && i + 1 < argc) {
            if (parse_tap_arg(argv[++i], &opts.hold_x, &opts.hold_y) != 0) {
                usage(argv[0]);
                exit(2);
            }
            opts.hold_enabled = 1;
        } else if (strcmp(argv[i], "--interactive") == 0) {
            opts.interactive = 1;
        } else if (strcmp(argv[i], "--hold-ms") == 0 && i + 1 < argc) {
            opts.hold_ms = atoi(argv[++i]);
            if (opts.hold_ms < 0) {
                opts.hold_ms = 0;
            }
        } else if (strcmp(argv[i], "--input") == 0 && i + 1 < argc) {
            opts.input_path = argv[++i];
        } else if (strcmp(argv[i], "--settle-ms") == 0 && i + 1 < argc) {
            opts.settle_ms = atoi(argv[++i]);
            if (opts.settle_ms < 0) {
                opts.settle_ms = 0;
            }
        } else if (strcmp(argv[i], "--cache-shared") == 0 && i + 1 < argc) {
            opts.cache_shared_json = argv[++i];
        } else if (strcmp(argv[i], "--fakes") == 0 && i + 1 < argc) {
            opts.fakes_path = argv[++i];
        } else if (strcmp(argv[i], "--duration-ms") == 0 && i + 1 < argc) {
            opts.duration_ms = atoi(argv[++i]);
            if (opts.duration_ms < 0) {
                opts.duration_ms = 0;
            }
        } else if (strcmp(argv[i], "--no-frame-report") == 0) {
            opts.report_each_frame = 0;
        } else if (strcmp(argv[i], "--no-hot-reload") == 0) {
            opts.hot_reload = 0;
        } else if (strcmp(argv[i], "--hot-reload-poll") == 0) {
            opts.hot_reload_force_poll = 1;
        } else if (strcmp(argv[i], "--hot-reload-ms") == 0 && i + 1 < argc) {
            int ms = atoi(argv[++i]);
            if (ms <= 0) {
                usage(argv[0]);
                exit(2);
            }
            opts.hot_reload_interval_ms = clamp_int(ms, 250, 5000);
        } else if (strcmp(argv[i], "--refresh") == 0 && i + 1 < argc) {
            opts.refresh_mode = parse_refresh_mode(argv[++i], -1);
            if (opts.refresh_mode < 0) {
                usage(argv[0]);
                exit(2);
            }
        } else if (strcmp(argv[i], "--no-refresh") == 0) {
            opts.refresh_mode = REFRESH_NONE;
        } else if (strcmp(argv[i], "--full-refresh-first") == 0) {
            opts.full_refresh_first = 1;
        } else if (strcmp(argv[i], "--full-refresh-every") == 0 && i + 1 < argc) {
            opts.full_refresh_every = atoi(argv[++i]);
            if (opts.full_refresh_every < 0) {
                opts.full_refresh_every = 0;
            }
        } else if (strcmp(argv[i], "--scale") == 0 && i + 1 < argc) {
            opts.scale_override = strtod(argv[++i], NULL);
        } else if (strcmp(argv[i], "--dpi") == 0 && i + 1 < argc) {
            opts.dpi_override = atoi(argv[++i]);
        } else if (strcmp(argv[i], "--w") == 0 && i + 1 < argc) {
            opts.fallback_w = atoi(argv[++i]);
        } else if (strcmp(argv[i], "--h") == 0 && i + 1 < argc) {
            opts.fallback_h = atoi(argv[++i]);
        } else if (strcmp(argv[i], "--format") == 0 && i + 1 < argc) {
            opts.param_format = argv[++i];
        } else if (argv[i][0] == '-') {
            usage(argv[0]);
            exit(2);
        } else {
            opts.widget_path = argv[i];
        }
    }
    if (!opts.widget_path) {
        usage(argv[0]);
        exit(2);
    }
    return opts;
}

static int initialize_runner(Runner *r, const Options *opts) {
    if (open_framebuffer(r, opts->fallback_w, opts->fallback_h) != 0) {
        return -1;
    }
    r->module_root = infer_module_root(opts);
    r->data_root = opts->data_root_path ? xstrdup(opts->data_root_path) : NULL;
    r->refresh_mode = opts->refresh_mode;
    r->trace_input = opts->trace_input;
    r->dump_zones = opts->dump_zones;
    r->broadcast_input = opts->broadcast_input;
    r->full_refresh_every = opts->full_refresh_every;
    r->full_refresh_first = opts->full_refresh_first;
    r->epdc_kind = BERRRY_EPDC_UNKNOWN;
    r->epdc_marker = 0;
    r->refresh_async = opts->interactive ? 1 : 0;
    r->refresh_pid = -1;
    r->refresh_started_ms = 0;
    { const char *rd = getenv("BERRRY_KINDLE_REPORT_DIRTY"); r->report_dirty = rd ? atoi(rd) : 0; }
    { const char *rp = getenv("BERRRY_KINDLE_PROFILE_RENDER"); r->profile_render = rp ? atoi(rp) : 0; }
    r->profile_phase = -1;
    dirty_init(r);
    r->shadow = (unsigned char *)malloc(r->map_len);
    if (r->shadow) {
        /* Seed with the inverse of the current buffer so the first diff reports
         * everything: the panel is showing whatever was there before us. */
        memcpy(r->shadow, r->base, r->map_len);
        for (size_t i = 0; i < r->map_len; i++) r->shadow[i] = (unsigned char)~r->shadow[i];
    }
    mark_dirty_all(r);
    r->hot_reload_enabled = opts->hot_reload;
    r->hot_reload_interval_ms = opts->hot_reload_interval_ms;
    r->hot_reload_inotify_fd = -1;
    r->hot_reload_watch_count = 0;
    r->http_active = 0;
    memset(r->http_reqs, 0, sizeof(r->http_reqs));
    for (int i = 0; i < MAX_HTTP_REQS; i++) {
        r->http_reqs[i].fd = -1;
        r->http_reqs[i].pid = -1;
        r->http_reqs[i].callback = JS_UNDEFINED;
    }
    if (opts->state_path && *opts->state_path) {
        char *state_dir = dirname_dup(opts->state_path);
        r->clipboard_path = join_path(state_dir, "clipboard.txt");
        free(state_dir);
    } else if (r->module_root && *r->module_root) {
        char *state_dir = join_path(r->module_root, "state");
        r->clipboard_path = join_path(state_dir, "clipboard.txt");
        free(state_dir);
    } else {
        r->clipboard_path = xstrdup("/tmp/berrry-clipboard.txt");
    }
    r->hot_reload_dirty = 0;
    r->hot_reload_rearm = 0;
    r->hot_reload_dirty_at_ms = 0;
    init_screen_metrics(r, opts);
    init_ttf_fonts(r, opts);

    return 0;
}

#ifndef BERRRY_EMBEDDED
int main(int argc, char **argv) {
    setvbuf(stdout, NULL, _IOLBF, 0);
    Options opts = parse_options(argc, argv);

    Runner r;
    if (initialize_runner(&r, &opts) != 0) return 1;

    printf("berrry-js-runner\n");
    printf("widget=%s\n", opts.widget_path);
    printf("stdlib=%s\n", opts.stdlib_path ? opts.stdlib_path : "(none)");
    printf("module_root=%s\n", r.module_root ? r.module_root : "(none)");
    printf("surface=%dx%d stride=%d bpp=%d fb=%s\n",
           r.width, r.height, r.stride, r.bpp, r.has_fb ? "yes" : "no");
    printf("screen_dpi=%d scale=%.3f source=%s physical=%dx%dmm\n",
           r.screen_dpi, r.ui_scale, r.dpi_source, r.screen_w_mm, r.screen_h_mm);
    printf("screen_geometry=corner:%d safe:%d,%d,%d,%d cutout:%d,%d,%d,%d\n",
           r.screen_corner_radius, r.screen_safe_left, r.screen_safe_top,
           r.screen_safe_right, r.screen_safe_bottom,
           r.screen_cutout_left, r.screen_cutout_top,
           r.screen_cutout_right, r.screen_cutout_bottom);
    printf("refresh=%s full_first=%d full_every=%d scheduler=%s\n",
           refresh_mode_name(r.refresh_mode), r.full_refresh_first, r.full_refresh_every,
           r.refresh_async ? "async-coalesced" : "synchronous");
    printf("hot_reload=%d interval_ms=%d force_poll=%d\n",
           r.hot_reload_enabled, r.hot_reload_interval_ms, opts.hot_reload_force_poll);
    printf("render_profile=%d\n", r.profile_render ? 1 : 0);
    printf("font=%s\n", r.font.loaded ? r.font.path : "bitmap fallback");
    printf("mono_font=%s\n", r.mono_font.loaded ? r.mono_font.path : "default fallback");
    printf("state=%s\n", opts.state_path ? opts.state_path : "(memory)");
    if (opts.fakes_path) printf("fakes=%s\n", opts.fakes_path);

    JSRuntime *rt = NULL;
    JSContext *ctx = NULL;
    int status = 1;
    JSValue ctx_obj = JS_UNDEFINED;
    JSValue env_obj = JS_UNDEFINED;
    JSValue mod = JS_UNDEFINED;
    GestureTarget tap_target;
    memset(&tap_target, 0, sizeof(tap_target));
    int tap_cancelled = 0;
    GestureTarget hold_target;
    memset(&hold_target, 0, sizeof(hold_target));
    char *active_state_path = NULL;
    char *active_spec = NULL;
    char *active_widget_path = NULL;
    RouteStack route_stack;
    memset(&route_stack, 0, sizeof(route_stack));

    if (create_js_context(&r, &rt, &ctx) != 0) {
        goto done;
    }
    if (load_js_app(ctx, &r, &opts, &mod, &ctx_obj, &env_obj,
                    &active_state_path, &active_spec, &active_widget_path,
                    &route_stack) != 0) {
        goto done;
    }

    if (opts.interactive) {
        struct sigaction stop_action;
        memset(&stop_action, 0, sizeof(stop_action));
        stop_action.sa_handler = request_stop_signal;
        sigemptyset(&stop_action.sa_mask);
        sigaction(SIGTERM, &stop_action, NULL);
        sigaction(SIGINT, &stop_action, NULL);
        g_stop_requested = 0;
        init_hot_reload_watch(&r, &opts);
        set_env_input(ctx, env_obj, NULL, 0, 0, 0);
        if (render_persist_frame_to_state_report(ctx, &r, mod, ctx_obj, env_obj, &opts,
                                                 active_state_path, opts.report_each_frame,
                                                 active_spec, &route_stack) != 0) {
            goto done;
        }
        printf("render ok\n");
        printf("interactive=1\n");
        printf("hit_zones=%d dropped=%d\n", r.hit_zone_count, r.hit_zone_dropped);
        if (interactive_loop(&rt, &ctx, &r, &mod, &ctx_obj, &env_obj, &opts, &active_state_path,
                             &active_spec, &active_widget_path, &route_stack) != 0) {
            goto done;
        }
        flush_refresh_display(&r);
        printf("timer_ms=%d\n", r.timer_ms);
        if (opts.out_pgm_path) {
            printf("pgm=%s\n", opts.out_pgm_path);
        }
        status = 0;
        goto done;
    }

    /* Settle before any input resolves. One render to get the widget's async
     * machinery started (termStart, first http), then wait, then a second so
     * whatever arrived is on screen and in the zone list. */
    if (opts.settle_ms > 0) {
        set_env_input(ctx, env_obj, NULL, 0, 0, 0);
        if (render_frame(ctx, &r, mod, ctx_obj, env_obj) != 0) {
            goto done;
        }
        long long settle_deadline = monotonic_ms() + opts.settle_ms;
        while (monotonic_ms() < settle_deadline) {
            usleep(20000);
            http_pump(ctx, &r);
            /* A fixture-backed provider (--fakes) answers with no I/O at all,
             * so its whole chain lives in the job queue and http_pump has
             * nothing to report. Drain here too or the settle window passes
             * with the data still one microtask hop away. */
            drain_jobs(ctx);
        }
        set_env_input(ctx, env_obj, NULL, 0, 0, 0);
        if (render_frame(ctx, &r, mod, ctx_obj, env_obj) != 0) {
            goto done;
        }
        printf("settled_ms=%d hit_zones=%d\n", opts.settle_ms, r.hit_zone_count);
        fflush(stdout);
    }

    if (opts.input_batch_hit) {
        /* Synthetic entry into the BATCH dispatch path, which is otherwise
         * reachable only from a real evdev stream. Every other injected input
         * (--hit, --tap, --hit-seq) goes through the single-event path, so
         * anything the batch path does differently -- as the missing
         * back-by-default rule did -- is invisible to a host gate without
         * this. Comma-separated ids, all delivered in ONE batch, the way a
         * burst of taps arrives from the panel. */
        set_env_input(ctx, env_obj, NULL, 0, 0, 0);
        if (render_frame(ctx, &r, mod, ctx_obj, env_obj) != 0) {
            goto done;
        }
        InputEventBatch synth;
        memset(&synth, 0, sizeof(synth));
        char *copy = xstrdup(opts.input_batch_hit);
        for (char *cur = copy; cur && *cur; ) {
            char *comma = strchr(cur, ',');
            if (comma) *comma = '\0';
            if (*cur) input_batch_push_hit(&synth, cur, 0, 0, 0, "tap", 0, 0, NULL, NULL);
            cur = comma ? comma + 1 : NULL;
        }
        free(copy);
        printf("input_batch_hit=%s count=%d\n", opts.input_batch_hit, synth.count);
        fflush(stdout);
        if (dispatch_input_batch(ctx, &r, &mod, ctx_obj, env_obj, &opts, &active_state_path,
                                 &active_spec, &active_widget_path, &route_stack, &synth, 1) != 0) {
            goto done;
        }
    } else if (opts.input_hit_seq) {
        /* Same reason --hit renders first: without a frame on screen the very
         * first id in the sequence resolves against empty caches, so a row tap
         * that depends on render-published targets silently does nothing
         * (files row:0 returned render=0 on device before this). */
        set_env_input(ctx, env_obj, NULL, 0, 0, 0);
        if (render_frame(ctx, &r, mod, ctx_obj, env_obj) != 0) {
            goto done;
        }
        if (dispatch_hit_sequence(ctx, &r, &mod, ctx_obj, env_obj, &opts, &active_state_path,
                                  &active_spec, &active_widget_path, &route_stack,
                                  opts.input_hit_seq) != 0) {
            goto done;
        }
    } else if (opts.input_swipe) {
        if (dispatch_synthetic_swipe(ctx, &r, &mod, ctx_obj, env_obj, &opts, &active_state_path,
                                     &active_spec, &active_widget_path, &route_stack,
                                     opts.input_swipe) != 0) {
            goto done;
        }
    } else if (opts.press_enabled) {
        if (dispatch_synthetic_press(ctx, &r, mod, ctx_obj, env_obj,
                                     opts.press_x, opts.press_y) != 0) {
            goto done;
        }
    } else if (opts.drag_enabled) {
        if (dispatch_synthetic_drag(ctx, &r, &mod, ctx_obj, env_obj, &opts, &active_state_path,
                                    &active_spec, &active_widget_path, &route_stack,
                                    opts.drag_start_x, opts.drag_start_y,
                                    opts.drag_end_x, opts.drag_end_y) != 0) {
            goto done;
        }
    } else {
        /* On device a frame is always on screen before a tap can land, so a
         * widget may legitimately rely on state its render published (hit-zone
         * targets, page counts). --hit injects an id with no such frame, so
         * render one first to match; --tap/--hold already do. */
        if (opts.input_hit && !opts.tap_enabled && !opts.hold_enabled) {
            set_env_input(ctx, env_obj, NULL, 0, 0, 0);
            if (render_frame(ctx, &r, mod, ctx_obj, env_obj) != 0) {
                goto done;
            }
        }
        if (opts.tap_enabled && !opts.input_hit) {
            set_env_input(ctx, env_obj, NULL, 0, 0, 0);
            if (render_frame(ctx, &r, mod, ctx_obj, env_obj) != 0) {
                goto done;
            }
            gesture_target_at(&r, opts.tap_x, opts.tap_y, &tap_target);
            /* The finger is notionally still down here. Repaint, then re-resolve:
             * if the zone under the start point changed, the press no longer
             * refers to what the user aimed at and must cancel rather than
             * activate whatever slid underneath. */
            if (opts.tap_repaint) {
                set_env_input(ctx, env_obj, NULL, 0, 0, 0);
                if (render_frame(ctx, &r, mod, ctx_obj, env_obj) != 0) {
                    goto done;
                }
                GestureTarget now;
                gesture_target_at(&r, opts.tap_x, opts.tap_y, &now);
                if (touch_target_changed(&tap_target, &now)) {
                    printf("tap_cancel=%d,%d was=%s now=%s\n", opts.tap_x, opts.tap_y,
                           tap_target.hit[0] ? tap_target.hit : "(none)",
                           now.hit[0] ? now.hit : "(none)");
                    fflush(stdout);
                    tap_cancelled = 1;
                }
            }
        }
        if (opts.hold_enabled && !opts.input_hit) {
            set_env_input(ctx, env_obj, NULL, 0, 0, 0);
            if (render_frame(ctx, &r, mod, ctx_obj, env_obj) != 0) {
                goto done;
            }
            gesture_target_at(&r, opts.hold_x, opts.hold_y, &hold_target);
        }

        int has_input = opts.input_hit || opts.tap_enabled || opts.hold_enabled;
        if (has_input) {
            const char *hit = opts.input_hit ? opts.input_hit :
                              (tap_target.hit[0] ? tap_target.hit : NULL);
            const GestureTarget *target = opts.input_hit ? NULL : &tap_target;
            int touch_active = opts.tap_enabled || opts.hold_enabled;
            int tx = opts.tap_enabled ? opts.tap_x : opts.hold_x;
            int ty = opts.tap_enabled ? opts.tap_y : opts.hold_y;
            const char *touch_type = opts.hold_enabled && !opts.tap_enabled ? "hold" : "tap";
            if (opts.hold_enabled && !opts.tap_enabled && !opts.input_hit) {
                hit = hold_target.hit[0] ? hold_target.hit : NULL;
                target = &hold_target;
            }
            if (tap_cancelled) {
                hit = NULL;
                touch_active = 0;
                touch_type = "cancel";
            }
            if (dispatch_hit_input_kind(ctx, &r, &mod, ctx_obj, env_obj, &opts, &active_state_path,
                                        &active_spec, &active_widget_path, &route_stack,
                                        hit, touch_active, tx, ty, target, touch_type, 1) != 0) {
                goto done;
            }
        }
    }

    if (render_persist_frame_to_state(ctx, &r, mod, ctx_obj, env_obj, &opts, active_state_path,
                                      active_spec, &route_stack) != 0) {
        goto done;
    }

    /* One-shot mode: let in-flight env.http requests land, then repaint once. */
    if (r.http_active > 0) {
        long long http_deadline = monotonic_ms() + 15000;
        int settled = 0;
        while (r.http_active > 0 && monotonic_ms() < http_deadline) {
            struct pollfd hfds[MAX_HTTP_REQS];
            int hn = 0;
            for (int i = 0; i < MAX_HTTP_REQS; i++) {
                if (!r.http_reqs[i].active || r.http_reqs[i].fd < 0) continue;
                hfds[hn].fd = r.http_reqs[i].fd;
                hfds[hn].events = POLLIN | POLLHUP | POLLERR;
                hfds[hn].revents = 0;
                hn++;
            }
            if (hn == 0) break;
            if (poll(hfds, (nfds_t)hn, 250) < 0 && errno != EINTR) break;
            settled += http_pump(ctx, &r);
        }
        if (settled > 0 &&
            render_persist_frame_to_state(ctx, &r, mod, ctx_obj, env_obj, &opts, active_state_path,
                                          active_spec, &route_stack) != 0) {
            goto done;
        }
        printf("http_settled=%d pending=%d\n", settled, r.http_active);
    }

    printf("render ok\n");
    if (opts.input_hit) {
        printf("input_hit=%s\n", opts.input_hit);
    }
    if (opts.input_hit_seq) {
        printf("input_hit_seq=%s\n", opts.input_hit_seq);
    }
    if (opts.input_swipe) {
        printf("input_swipe=%s\n", opts.input_swipe);
    }
    if (opts.press_enabled) {
        printf("press=%d,%d\n", opts.press_x, opts.press_y);
    }
    if (opts.drag_enabled) {
        printf("drag=%d,%d:%d,%d\n",
               opts.drag_start_x, opts.drag_start_y, opts.drag_end_x, opts.drag_end_y);
    }
    if (opts.tap_enabled) {
        printf("tap=%d,%d hit=%s\n", opts.tap_x, opts.tap_y,
               tap_target.hit[0] ? tap_target.hit : "(none)");
    }
    if (opts.hold_enabled) {
        printf("hold=%d,%d hit=%s\n", opts.hold_x, opts.hold_y,
               hold_target.hit[0] ? hold_target.hit : "(none)");
    }
    printf("hit_zones=%d dropped=%d\n", r.hit_zone_count, r.hit_zone_dropped);
    printf("timer_ms=%d\n", r.timer_ms);
    if (opts.out_pgm_path) {
        printf("pgm=%s\n", opts.out_pgm_path);
    }
    status = 0;

done:
    /* Error exits may still have one eips child using the mapped framebuffer.
     * Reap it before unmapping; unlike flush_refresh_display(), do not submit a
     * possibly half-rendered pending frame after an error. */
    if (r.refresh_pid > 0) {
        (void)reap_refresh_child(&r, 1);
    }
    if (ctx) {
        http_free_all(ctx, &r);
    }
    free(r.clipboard_path);
    r.clipboard_path = NULL;
    hot_reload_watch_close(&r);
    free_js_context(&r, &rt, &ctx, &mod, &ctx_obj, &env_obj);
    if (r.terminals) {
        for (int i = 0; i < MAX_TERMINALS; i++) {
            term_destroy(&r.terminals[i]);
        }
        free(r.terminals);
        r.terminals = NULL;
    }
    free(active_state_path);
    free(active_spec);
    free(active_widget_path);
    route_stack_free(&route_stack);
    free(r.module_root);
    close_framebuffer(&r);
    return status;
}

#endif /* BERRRY_EMBEDDED */
