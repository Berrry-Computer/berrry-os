/* host_android.c -- the Android host of the shared widget engine (engine/).
 *
 * Built by `make ndk` as libvibe.so. Like hosts/kindle/kindle.c and hosts/ios/Runtime.m, this fills the
 * engine's BerrryHost table (android_host() near the bottom) and drives the
 * engine from the platform's loop. Everything specific to Android stays here
 * or in the Android modules it calls; the engine sources have no Android code:
 *
 *   display     ANativeWindow (RGBA_8888, same word layout as the raster),
 *               or the GLES layer worker (layer_gpu.c) compositing env.layers
 *               on its own thread (BerrryHost.layers_native)
 *   input       AInputQueue motion -> lib/_runtime.js touch() phases (holds
 *               fire on MOVE);
 *               hardware keys and the soft keyboard -> input.c's resolver
 *               (host_android_keys.c) -> one "kbd:" dispatch per key with the
 *               full key description (runner_set_key_event)
 *   env         env.jni (jni_bridge_qjs.c), env.web (WebView overlay),
 *               env.clipboard (ClipboardManager), env.http (net.c), env.cache
 *               / cacheShared (KVCache on the loader-preserved block, so they
 *               survive hot reload and .so swaps), env.timeout (one-shot),
 *               env.invalidate, env.consumeAlarmFire, env.ui, env.log,
 *               env._tb* (testbed_runner harness primitives)
 *   services    services/<name>/index.js, headless, own env + state + timer
 *   files       claude-query.json bridge, testbed.json, term_dump_req
 *   reload      inotify on the widget tree -> full context reload (state,
 *               nav stack, terminals and env.cache survive); loader .so swap
 *
 * env.capabilities stays unset (BerrryHost.omit_capabilities): absent means
 * "the Android reference runtime" (docs/porting.md). */
#include <android_native_app_glue.h>
#include <android/log.h>
#include <android/input.h>
#include <android/native_window.h>
#include <jni.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/system_properties.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

#include "engine.h"
#include "host_android.h"
#include "deeplink.h"
#include "hotreload.h"
#include "kvcache.h"
#include "net.h"
#include "pcm_android.h"
#include <stdatomic.h>
#include <stddef.h>
#include "paths.h"
#include "boot.h"
#include "host_android_boot.h"
#include "pty_android.h"
#include "vibe_api.h"
#include "cond_clock.h"
#include "glue_guard.h"
#include "webview.h"

#include "stb_image_write.h"   /* implementation lives in engine/raster.c */

#define TAG "VibeOS"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

/* ---- the loader-preserved block -----------------------------------------
 * The loader (loader.c) keeps app->userData across a .so swap and reads the
 * header below (magic, struct_size, version, app, running, window_ready).
 * The magic differs from the removed JavaScriptCore runtime's VIBE_APP_MAGIC
 * on purpose: swapping in this .so over an old JSC one must cold-start, not
 * reinterpret that runtime's block. */
#define BQJS_MAGIC   0x42514A53u  /* "BQJS" */
#define BQJS_VERSION 1

typedef struct {
    uint32_t magic;
    uint32_t struct_size;
    uint32_t version;
    struct android_app *app;
    int running;
    int window_ready;
    /* ---- ours ---- */
    KVCache kv;                  /* env.cache / cacheShared: process lifetime */
    BerrryTerminal *saved_terms; /* PTYs carried across a .so swap */
    size_t saved_term_size;      /* sizeof(BerrryTerminal) of the saver */
    int window_w, window_h;
} HostBlock;
/* The loader reads the head through VibeAppHeader (vibe_api.h). */
#define HB_SAME_FIELD(f) \
    _Static_assert(offsetof(HostBlock, f) == offsetof(VibeAppHeader, f) && \
                   sizeof(((HostBlock *)0)->f) == sizeof(((VibeAppHeader *)0)->f), \
                   "HostBlock." #f " does not match VibeAppHeader")
HB_SAME_FIELD(magic);
HB_SAME_FIELD(struct_size);
HB_SAME_FIELD(version);
HB_SAME_FIELD(app);
HB_SAME_FIELD(running);
HB_SAME_FIELD(window_ready);
#undef HB_SAME_FIELD

/* ---- engine state (lives in this .so; rebuilt on every startup) ---------- */
static struct android_app *g_app;
static HostBlock *g_blk;
static Runner engine;
static Options options;
static JSRuntime *g_rt;
static JSContext *g_ctx;
static JSValue g_module = JS_UNDEFINED, g_drawing = JS_UNDEFINED, g_env = JS_UNDEFINED;
static char *g_state_path, *g_spec, *g_widget_path;
static RouteStack g_routes;
static int g_loaded;              /* load_js_app succeeded for g_ctx */
static long long g_next_tick;     /* env.timer: next interval frame */
static long long g_timeout_at;    /* env.timeout: one-shot frame */
static HotReloader g_hr;
static int g_dpi = 160;

/* touch */
static GestureTarget g_touch_target;
static int g_down_x, g_down_y, g_touching;
/* Press feedback waits this long for the finger to hold still, as on iOS
 * (Runtime.m PRESS_DELAY_MS): a swipe never paints the row it started on
 * pressed, which on e-ink is a whole panel refresh. js_tick fires it. */
#define PRESS_DELAY_MS 80
static long long g_press_at;

/* launch intents (written on the UI thread by onNewIntent, read by JS) */
static pthread_mutex_t g_link_mutex = PTHREAD_MUTEX_INITIALIZER;
static char g_pending_link[256];
static char g_pending_link_url[512];   /* the whole berrry:// link, for its ?query */
static char g_pending_alarm[32];

/* ---- threads (docs/threading.md) -------------------------------------------
 * The glue thread (android_main / loader.c) answers the looper: lifecycle
 * commands, which the Java UI thread waits on, and input. It never runs JS.
 * Everything that touches QuickJS -- input dispatch, timers, services, hot
 * reload, renders, saves, PTY draining -- runs on one JS thread, so a slow
 * render or a runaway widget cannot hold the UI thread inside onPause,
 * surfaceDestroyed or onSaveInstanceState (ANR). BERRRY_JS_THREAD=0 runs it
 * all on the glue thread as before (A/B, and the Mac harness's sync mode).
 *
 * g_win_mutex owns the window: the JS thread holds it only while presenting
 * or (re)attaching the GL worker, never across JS; TERM_WINDOW takes it to
 * drop the window. Lock order: engine layers lock, then g_win_mutex. */
static int g_threaded;
static pthread_t g_js_thread;
static int g_js_thread_up;
static pthread_mutex_t g_q_mutex = PTHREAD_MUTEX_INITIALIZER;
/* Timed on CLOCK_MONOTONIC (cond_clock.h): a wall-clock step must not
 * stall the JS thread's idle wait. */
static pthread_cond_t g_q_cond = BERRRY_COND_INITIALIZER;     /* work for JS */
static pthread_cond_t g_done_cond = BERRRY_COND_INITIALIZER;  /* JS -> glue */
static pthread_mutex_t g_win_mutex = PTHREAD_MUTEX_INITIALIZER;
/* GL stopped between PAUSE and RESUME: set on the glue thread, read and
 * cleared on the JS thread. */
static _Atomic int g_gl_paused;
enum { Q_WINDOW = 1, Q_RESUME = 2, Q_REPAINT = 4, Q_PAUSE = 8, Q_SAVE = 16, Q_SHAKE = 32 };
static unsigned g_q_cmds;            /* under g_q_mutex */
/* Which of Q_PAUSE / Q_RESUME was posted last (under g_q_mutex). An
 * `am start` on the running activity is onPause -> onNewIntent -> onResume in
 * a few ms, so both bits can land in one batch while JS is busy; the bitmask
 * alone loses their order, and emitting resume before pause left JS believing
 * the app was paused (lib/_camera.js tore the camera down mid-open and never
 * re-opened it: a black preview). */
static int g_q_resumed_last;
static int g_q_stop;                 /* glue asks the JS thread to exit */
static int g_js_idle;                /* JS thread is waiting with nothing due */
/* phase 0-3: one finger (down/move/up/cancel); 4-7: a pinch's 0-3, with scale. */
typedef struct { int phase, x, y; long long t; double scale; int gesture; } QTouch;
#define QTOUCH_MAX 256
static QTouch g_q_touch[QTOUCH_MAX];
static int g_q_touch_n;
/* QuickJS interrupt: set to stop a runaway script when the glue thread wants
 * the JS thread back (shutdown), or past a deadline for the exit-time save. */
static _Atomic int g_js_abort;
static _Atomic long long g_js_deadline;
static _Atomic int g_exit_skip_js;   /* exit: free the context without JS */
static int js_interrupt(void);
static int js_thread_start(void);
static void js_thread_stop(int skip_js);

/* option strings (Options holds const char*) */
static char g_opt_widget[1024], g_opt_state[1024];
/* The active root's paths (paths.h): rebuilt by setup_paths() at startup and
 * after a rescue mode switch. */
static char g_opt_stdlib[1024], g_opt_font[1024], g_opt_fonts_dir[1024], g_opt_data[1024];

static const BerrryHost *android_host(void);
static int android_touches(BerrryTouch *out, int max);
static void emit_event(const char *event, const char *data_json);

/* ---- debug properties ----------------------------------------------------- */
static int prop_get(const char *name, char *out, size_t n) {
    char value[PROP_VALUE_MAX] = {0};
    int len = __system_property_get(name, value);
    if (len <= 0) return 0;
    snprintf(out, n, "%s", value);
    return 1;
}

static int debug_force_software_layers(void) {
    char v[PROP_VALUE_MAX];
    if (!prop_get("debug.vibe.layers_software", v, sizeof(v))) return 0;
    return v[0] && strcmp(v, "0") != 0 && strcmp(v, "false") != 0;
}

/* The panel decides the layer cadence, not the window size: an e-ink panel
 * gets INK (one frame per change, no animation intermediates), an LCD gets
 * VSYNC. The Minimal Phone ships the minimalrefreshservice library and its
 * MiniEink app; Onyx/Boox readers name themselves in the build props.
 * debug.vibe.layer_cadence still overrides (apply_debug_props). */
static int ascii_has(const char *hay, const char *needle) {
    size_t n = strlen(needle);
    for (; *hay; hay++) {
        size_t i = 0;
        while (i < n && hay[i] && tolower((unsigned char)hay[i]) == needle[i]) i++;
        if (i == n) return 1;
    }
    return 0;
}

static int android_panel_is_eink(const char **why) {
    static const char *const files[] = {
        "/system/etc/permissions/com.minimalcompany.minimalrefreshservice.xml",
        "/system/app/MiniEink",
    };
    for (size_t i = 0; i < sizeof(files) / sizeof(files[0]); i++)
        if (access(files[i], F_OK) == 0) { *why = files[i]; return 1; }
    static const char *const props[] = {
        "ro.product.manufacturer", "ro.product.brand", "ro.product.model", "ro.product.device",
    };
    static const char *const vendors[] = { "minimal", "onyx", "boox", "hisense e-ink" };
    char v[PROP_VALUE_MAX];
    for (size_t i = 0; i < sizeof(props) / sizeof(props[0]); i++) {
        if (!prop_get(props[i], v, sizeof(v))) continue;
        for (size_t j = 0; j < sizeof(vendors) / sizeof(vendors[0]); j++)
            if (ascii_has(v, vendors[j])) { *why = props[i]; return 1; }
    }
    *why = "no e-ink marker";
    return 0;
}

static int android_layer_cadence(void) {
    static int cadence = -1;
    if (cadence < 0) {
        const char *why = "";
        cadence = android_panel_is_eink(&why) ? LAYER_CADENCE_INK : LAYER_CADENCE_VSYNC;
        LOGI("Layer cadence: %s (%s)", cadence == LAYER_CADENCE_INK ? "ink" : "vsync", why);
    }
    return cadence;
}

/* debug.vibe.layer_cadence / layer_damage / ink_frame_ms / antialias / paper: the
 * engine reads the same switches as BERRRY_* env vars when it creates the
 * runner and the layer engine. */
static void apply_debug_props(void) {
    char v[PROP_VALUE_MAX];
    if (prop_get("debug.vibe.layer_cadence", v, sizeof(v))) setenv("BERRRY_LAYER_CADENCE", v, 1);
    if (prop_get("debug.vibe.layer_damage", v, sizeof(v))) setenv("BERRRY_LAYER_DAMAGE", v, 1);
    if (prop_get("debug.vibe.ink_frame_ms", v, sizeof(v))) setenv("BERRRY_INK_FRAME_MS", v, 1);
    if (prop_get("debug.vibe.antialias", v, sizeof(v))) setenv("BERRRY_ANTIALIAS", v, 1);
    if (prop_get("debug.vibe.paper", v, sizeof(v))) setenv("BERRRY_PAPER", v, 1);
    if (prop_get("debug.vibe.js_thread", v, sizeof(v))) setenv("BERRRY_JS_THREAD", v, 1);
    if (prop_get("debug.vibe.term_log", v, sizeof(v))) setenv("BERRRY_TERM_LOG", v, 1);
    /* The vibe-data network bridge (engine/bridge_net.c): only a prop turns
     * it on here (adb shell setprop; no app can), never a file on /sdcard. */
    if (prop_get("debug.vibe.bridge_port", v, sizeof(v))) setenv("BERRRY_BRIDGE_PORT", v, 1);
    else unsetenv("BERRRY_BRIDGE_PORT");
    if (prop_get("debug.vibe.bridge_bind", v, sizeof(v))) setenv("BERRRY_BRIDGE_BIND", v, 1);
    else unsetenv("BERRRY_BRIDGE_BIND");
    /* The old /sdcard trigger files (berrry_legacy_triggers, engine/bcp.c):
     * on for one release; setprop debug.vibe.legacy_triggers 0 turns them off. */
    if (prop_get("debug.vibe.legacy_triggers", v, sizeof(v))) setenv("BERRRY_LEGACY_TRIGGERS", v, 1);
    else unsetenv("BERRRY_LEGACY_TRIGGERS");
    /* terminal.run over the control socket (engine/bcp.c; Dev mode only):
     * setprop debug.vibe.bcp_run 0 turns it off. */
    if (prop_get("debug.vibe.bcp_run", v, sizeof(v))) setenv("BERRRY_BCP_RUN", v, 1);
    else unsetenv("BERRRY_BCP_RUN");
}

/* ---- stdout/stderr -> logcat ---------------------------------------------
 * The engine prints diagnostics (route changes, exceptions) to stdio, which
 * Android discards. A pipe + reader thread turns them into log lines. Per-frame
 * noise (frame_timing, pty_read) is dropped. The thread must be gone before a
 * .so swap unmaps its code, so stop() restores stdio, which EOFs the pipe. */
static int g_log_pipe[2] = {-1, -1};
static int g_saved_stdout = -1, g_saved_stderr = -1;
static pthread_t g_log_thread;
static int g_log_running;

/* Named so top -H / /proc show which thread is which (the Mac harness has
 * the one-argument Darwin call). */
static void name_this_thread(const char *name) {
#ifdef __APPLE__
    pthread_setname_np(name);
#else
    pthread_setname_np(pthread_self(), name);
#endif
}

static void *log_thread_main(void *arg) {
    (void)arg;
    name_this_thread("berrry.log");
    char buf[2048];
    size_t used = 0;
    for (;;) {
        ssize_t n = read(g_log_pipe[0], buf + used, sizeof(buf) - 1 - used);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) break;
        used += (size_t)n;
        buf[used] = '\0';
        char *line = buf;
        char *nl;
        while ((nl = strchr(line, '\n')) != NULL) {
            *nl = '\0';
            if (*line && strncmp(line, "frame_timing", 12) != 0 &&
                strncmp(line, "pty_read", 8) != 0) {
                int prio = strstr(line, "xception") || strstr(line, "rror") ?
                           ANDROID_LOG_ERROR : ANDROID_LOG_INFO;
                __android_log_print(prio, "VibeQJS", "%s", line);
            }
            line = nl + 1;
        }
        used = strlen(line);
        if (used == sizeof(buf) - 1) {          /* an overlong line: flush it */
            __android_log_print(ANDROID_LOG_INFO, "VibeQJS", "%s", line);
            used = 0;
        } else if (line != buf) {
            memmove(buf, line, used + 1);
        }
    }
    return NULL;
}

static void log_redirect_start(void) {
    if (g_log_running) return;
    if (pipe2(g_log_pipe, O_CLOEXEC) != 0) return;
    fflush(stdout);
    fflush(stderr);
    g_saved_stdout = dup(1);
    g_saved_stderr = dup(2);
    /* Start the reader before stdio points at the pipe: with no reader the
     * first 64 KB of output would block whichever thread wrote it. */
    int rc = g_saved_stdout < 0 || g_saved_stderr < 0 ? errno
           : pthread_create(&g_log_thread, NULL, log_thread_main, NULL);
    if (rc != 0) {
        LOGE("stdout/stderr -> logcat unavailable (%s); stdio left as is", strerror(rc));
        if (g_saved_stdout >= 0) close(g_saved_stdout);
        if (g_saved_stderr >= 0) close(g_saved_stderr);
        g_saved_stdout = g_saved_stderr = -1;
        close(g_log_pipe[0]);
        close(g_log_pipe[1]);
        g_log_pipe[0] = g_log_pipe[1] = -1;
        return;
    }
    dup2(g_log_pipe[1], 1);
    dup2(g_log_pipe[1], 2);
    setvbuf(stdout, NULL, _IOLBF, 0);
    setvbuf(stderr, NULL, _IONBF, 0);
    g_log_running = 1;
}

static void log_redirect_stop(void) {
    if (!g_log_running) return;
    fflush(stdout);
    fflush(stderr);
    if (g_saved_stdout >= 0) { dup2(g_saved_stdout, 1); close(g_saved_stdout); g_saved_stdout = -1; }
    if (g_saved_stderr >= 0) { dup2(g_saved_stderr, 2); close(g_saved_stderr); g_saved_stderr = -1; }
    close(g_log_pipe[1]);
    g_log_pipe[1] = -1;
    pthread_join(g_log_thread, NULL);
    close(g_log_pipe[0]);
    g_log_pipe[0] = -1;
    g_log_running = 0;
}

/* ---- small JS helpers ------------------------------------------------------ */
static char *js_cstr_dup(JSContext *ctx, JSValueConst v) {
    const char *s = JS_ToCString(ctx, v);
    if (!s) return NULL;
    char *out = strdup(s);
    JS_FreeCString(ctx, s);
    return out;
}

static int js_arg_int(JSContext *ctx, int argc, JSValueConst *argv, int i, int def) {
    if (i >= argc) return def;
    double d = 0;
    if (JS_ToFloat64(ctx, &d, argv[i]) != 0 || d != d) return def;
    return (int)d;
}

static void set_int(JSContext *ctx, JSValueConst obj, const char *name, int v) {
    JS_SetPropertyStr(ctx, obj, name, JS_NewInt32(ctx, v));
}

static void set_fn(JSContext *ctx, JSValueConst obj, const char *name, JSCFunction *fn, int len) {
    JS_SetPropertyStr(ctx, obj, name, JS_NewCFunction(ctx, fn, name, len));
}

/* __bus.dispatch(event, data). data is JSON text (or NULL), parsed as data,
 * never evaluated: claude-query.json comes from shared storage. Bad JSON is
 * dropped. */
static void emit_event(const char *event, const char *data_json) {
    if (!g_ctx || !g_loaded || !event) return;
    JSContext *ctx = g_ctx;
    JSValue data = JS_NULL;
    if (data_json && *data_json) {
        data = JS_ParseJSON(ctx, data_json, strlen(data_json), "<emit>");
        if (JS_IsException(data)) {
            JSValue exc = JS_GetException(ctx);
            JS_FreeValue(ctx, exc);
            LOGI("emit %s: payload is not JSON, dropped", event);
            return;
        }
    }
    if (!strcmp(event, "claude_query") && JS_IsObject(data)) {
        /* The file transport answers in claude-reply.json: a writer of the
         * query file does not get to pick the reply path or a net connection. */
        static const char *const strip[] = { "_reply", "_net" };
        for (int i = 0; i < 2; i++) {
            JSAtom a = JS_NewAtom(ctx, strip[i]);
            JS_DeleteProperty(ctx, data, a, 0);
            JS_FreeAtom(ctx, a);
        }
    }
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue bus = JS_GetPropertyStr(ctx, global, "__bus");
    JSValue fn = JS_IsObject(bus) ? JS_GetPropertyStr(ctx, bus, "dispatch") : JS_UNDEFINED;
    if (JS_IsFunction(ctx, fn)) {
        JSValue args[2] = { JS_NewString(ctx, event), data };
        JSValue v = JS_Call(ctx, fn, bus, 2, args);
        if (JS_IsException(v)) dump_exception(ctx);
        JS_FreeValue(ctx, v);
        JS_FreeValue(ctx, args[0]);
    }
    JS_FreeValue(ctx, fn);
    JS_FreeValue(ctx, bus);
    JS_FreeValue(ctx, global);
    JS_FreeValue(ctx, data);
    drain_jobs(ctx);
}

/* ---- env.cache / env.cacheShared: KVCache --------------------------------
 * The engine's own env.cache is one plain object on env, gone with the
 * context. Android's lives in C on the preserved block so a
 * terminal's tab map survives a hot reload, and it is per widget: the widget
 * being drawn (env.render child), a service (its _cacheNs), else the route. */
static void cache_ns_fit(const char *in, char *out, size_t n) {
    size_t len = strlen(in);
    if (len < n) { memcpy(out, in, len + 1); return; }
    uint32_t h = 0x811c9dc5u;
    for (size_t i = 0; i < len; i++) { h ^= (unsigned char)in[i]; h *= 0x01000193u; }
    snprintf(out, n, "%.*s#%08x", (int)(n - 10), in, h);
}

static void cache_ns_for(JSContext *ctx, JSValueConst this_val, char *out, size_t n) {
    char raw[512] = "";
    JSValue own = JS_UNDEFINED;
    JSPropertyDescriptor desc;
    JSAtom atom = JS_NewAtom(ctx, "_cacheNs");
    int has = JS_IsObject(this_val) ? JS_GetOwnProperty(ctx, &desc, this_val, atom) : 0;
    JS_FreeAtom(ctx, atom);
    if (has > 0) {
        own = desc.value;
        JS_FreeValue(ctx, desc.getter);
        JS_FreeValue(ctx, desc.setter);
    }
    if (JS_IsString(own)) {
        const char *s = JS_ToCString(ctx, own);
        snprintf(raw, sizeof(raw), "%s", s ? s : "");
        if (s) JS_FreeCString(ctx, s);
    } else if (engine.widget_depth > 0) {
        snprintf(raw, sizeof(raw), "%s", engine.widget_stack[engine.widget_depth - 1]);
    } else {
        JSValue id = JS_GetPropertyStr(ctx, this_val, "_routeId");
        const char *s = JS_ToCString(ctx, id);
        snprintf(raw, sizeof(raw), "%s", s && *s ? s : (g_spec ? g_spec : "route"));
        if (s) JS_FreeCString(ctx, s);
        JS_FreeValue(ctx, id);
    }
    JS_FreeValue(ctx, own);
    cache_ns_fit(raw, out, n);
}

static JSValue parse_json_or_undefined(JSContext *ctx, const char *json) {
    if (!json) return JS_UNDEFINED;
    JSValue v = JS_ParseJSON(ctx, json, strlen(json), "<cache>");
    if (JS_IsException(v)) {
        JS_FreeValue(ctx, JS_GetException(ctx));
        return JS_UNDEFINED;
    }
    return v;
}

static JSValue cache_impl(JSContext *ctx, const char *ns, int argc, JSValueConst *argv) {
    if (!g_blk) return JS_UNDEFINED;
    KVCache *kv = &g_blk->kv;
    if (argc == 0) {
        JSValue out = JS_NewObject(ctx);
        for (int i = 0; i < KVCACHE_MAX_ENTRIES; i++) {
            KVEntry *e = &kv->entries[i];
            if (!e->value_json || strcmp(e->ns, ns) != 0) continue;
            JS_SetPropertyStr(ctx, out, e->key, parse_json_or_undefined(ctx, e->value_json));
        }
        return out;
    }
    const char *key = JS_ToCString(ctx, argv[0]);
    if (!key) return JS_UNDEFINED;
    JSValue result = JS_UNDEFINED;
    if (argc >= 2) {
        if (JS_IsNull(argv[1]) || JS_IsUndefined(argv[1])) {
            kvcache_del(kv, ns, key);
        } else {
            JSValue json = JS_JSONStringify(ctx, argv[1], JS_UNDEFINED, JS_UNDEFINED);
            if (JS_IsException(json)) {
                JS_FreeValue(ctx, JS_GetException(ctx));
            } else if (JS_IsString(json)) {
                const char *s = JS_ToCString(ctx, json);
                if (s && kvcache_set(kv, ns, key, s) != 0) {
                    /* Loud, not silent: a dropped key reads back as undefined
                     * and looks like a widget bug. */
                    LOGE("env.cache: set failed (table full %d/%d?) ns=%s key=%s",
                         kv->count, KVCACHE_MAX_ENTRIES, ns, key);
                }
                if (s) JS_FreeCString(ctx, s);
            }
            JS_FreeValue(ctx, json);
        }
        result = JS_DupValue(ctx, argv[1]);
    } else {
        result = parse_json_or_undefined(ctx, kvcache_get(kv, ns, key));
    }
    JS_FreeCString(ctx, key);
    return result;
}

static JSValue js_host_cache(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    char ns[KVCACHE_MAX_NS];
    cache_ns_for(ctx, this_val, ns, sizeof(ns));
    return cache_impl(ctx, ns, argc, argv);
}

static JSValue js_host_cache_shared(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    return cache_impl(ctx, "__shared__", argc, argv);
}

/* ---- timers, invalidate, alarm, log --------------------------------------- */
/* env.timeout(ms): one frame after ms (the Android contract), not the engine's
 * recurring timer. */
static JSValue js_host_timeout(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    int ms = js_arg_int(ctx, argc, argv, 0, 0);
    g_timeout_at = monotonic_ms() + (ms > 0 ? ms : 0);
    return JS_UNDEFINED;
}

static JSValue js_host_cancel_timers(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)ctx; (void)this_val; (void)argc; (void)argv;
    engine.timer_ms = 0;
    g_timeout_at = 0;
    return JS_UNDEFINED;
}

static JSValue js_host_invalidate(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)ctx; (void)this_val; (void)argc; (void)argv;
    engine.pending_render = 1;
    return JS_UNDEFINED;
}

static JSValue js_host_consume_alarm(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    char alarm[sizeof(g_pending_alarm)];
    berrry_host_lock(&g_link_mutex);
    memcpy(alarm, g_pending_alarm, sizeof(alarm));
    g_pending_alarm[0] = '\0';
    berrry_host_unlock(&g_link_mutex);
    if (!alarm[0]) return JS_UNDEFINED;
    return JS_NewString(ctx, alarm);
}

static JSValue js_host_log(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_UNDEFINED;
    const char *s = JS_ToCString(ctx, argv[0]);
    LOGI("JS: %s", s ? s : "");
    if (s) JS_FreeCString(ctx, s);
    return JS_UNDEFINED;
}

/* ---- keyboard ------------------------------------------------------------- */
/* The IME is raised/lowered by the call itself, as on the old JSC runtime (the
 * Java side latches repeated show requests until a touch re-arms them); the
 * env props mirror what the engine's own showKeyboard sets. */
static JSValue js_host_show_keyboard(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    char *mode = NULL;
    if (argc > 0 && !JS_IsUndefined(argv[0]) && !JS_IsNull(argv[0])) mode = js_cstr_dup(ctx, argv[0]);
    JS_SetPropertyStr(ctx, (JSValue)this_val, "keyboardVisible", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, (JSValue)this_val, "keyboardMode",
                      JS_NewString(ctx, mode && *mode ? mode : "text"));
    set_system_keyboard_inset(ctx, this_val, jni_bridge_keyboard_inset());
    jni_bridge_show_keyboard(mode && *mode ? mode : "text");
    free(mode);
    return JS_UNDEFINED;
}

static JSValue js_host_hide_keyboard(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)argc; (void)argv;
    JS_SetPropertyStr(ctx, (JSValue)this_val, "keyboardVisible", JS_NewBool(ctx, 0));
    jni_bridge_hide_keyboard();
    return JS_UNDEFINED;
}

/* ---- env.clipboard: ClipboardManager ------------------------------------- */
static jobject clipboard_manager(JNIEnv *env, jobject activity) {
    jclass cls = (*env)->GetObjectClass(env, activity);
    jmethodID gss = cls ? (*env)->GetMethodID(env, cls, "getSystemService",
                                              "(Ljava/lang/String;)Ljava/lang/Object;") : NULL;
    jstring name = gss ? (*env)->NewStringUTF(env, "clipboard") : NULL;
    jobject cm = name ? (*env)->CallObjectMethod(env, activity, gss, name) : NULL;
    if (name) (*env)->DeleteLocalRef(env, name);
    if (cls) (*env)->DeleteLocalRef(env, cls);
    return cm;
}

static void jni_clear_exception(JNIEnv *env) {
    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionDescribe(env);
        (*env)->ExceptionClear(env);
    }
}

static JSValue js_host_clipboard_set(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_UNDEFINED;
    int attached = 0;
    JNIEnv *env = jni_bridge_get_env(&attached);
    jobject activity = jni_bridge_get_activity();
    char *text = js_cstr_dup(ctx, argv[0]);
    if (env && activity && text) {
        jobject cm = clipboard_manager(env, activity);
        jclass clip_cls = cm ? (*env)->FindClass(env, "android/content/ClipData") : NULL;
        jmethodID plain = clip_cls ? (*env)->GetStaticMethodID(env, clip_cls, "newPlainText",
            "(Ljava/lang/CharSequence;Ljava/lang/CharSequence;)Landroid/content/ClipData;") : NULL;
        jstring label = plain ? (*env)->NewStringUTF(env, "") : NULL;
        jstring jtext = plain ? (*env)->NewStringUTF(env, text) : NULL;
        jobject clip = (label && jtext) ?
            (*env)->CallStaticObjectMethod(env, clip_cls, plain, label, jtext) : NULL;
        if (clip) {
            jclass cm_cls = (*env)->GetObjectClass(env, cm);
            jmethodID set = cm_cls ? (*env)->GetMethodID(env, cm_cls, "setPrimaryClip",
                                                         "(Landroid/content/ClipData;)V") : NULL;
            if (set) (*env)->CallVoidMethod(env, cm, set, clip);
            if (cm_cls) (*env)->DeleteLocalRef(env, cm_cls);
            (*env)->DeleteLocalRef(env, clip);
        }
        if (jtext) (*env)->DeleteLocalRef(env, jtext);
        if (label) (*env)->DeleteLocalRef(env, label);
        if (clip_cls) (*env)->DeleteLocalRef(env, clip_cls);
        if (cm) (*env)->DeleteLocalRef(env, cm);
        jni_clear_exception(env);
    }
    free(text);
    jni_bridge_release_env(attached);
    return JS_UNDEFINED;
}

static JSValue js_host_clipboard_get(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    int attached = 0;
    JNIEnv *env = jni_bridge_get_env(&attached);
    jobject activity = jni_bridge_get_activity();
    JSValue out = JS_NULL;
    if (env && activity) {
        jobject cm = clipboard_manager(env, activity);
        jclass cm_cls = cm ? (*env)->GetObjectClass(env, cm) : NULL;
        jmethodID get = cm_cls ? (*env)->GetMethodID(env, cm_cls, "getPrimaryClip",
                                                     "()Landroid/content/ClipData;") : NULL;
        jobject clip = get ? (*env)->CallObjectMethod(env, cm, get) : NULL;
        jni_clear_exception(env);
        if (clip) {
            jclass clip_cls = (*env)->GetObjectClass(env, clip);
            jmethodID count = (*env)->GetMethodID(env, clip_cls, "getItemCount", "()I");
            jmethodID item_at = (*env)->GetMethodID(env, clip_cls, "getItemAt",
                                                    "(I)Landroid/content/ClipData$Item;");
            if (count && item_at && (*env)->CallIntMethod(env, clip, count) > 0) {
                jobject item = (*env)->CallObjectMethod(env, clip, item_at, 0);
                if (item) {
                    jclass item_cls = (*env)->GetObjectClass(env, item);
                    jmethodID coerce = (*env)->GetMethodID(env, item_cls, "coerceToText",
                        "(Landroid/content/Context;)Ljava/lang/CharSequence;");
                    jobject cs = coerce ? (*env)->CallObjectMethod(env, item, coerce, activity) : NULL;
                    jni_clear_exception(env);
                    if (cs) {
                        jclass obj_cls = (*env)->FindClass(env, "java/lang/Object");
                        jmethodID to_string = (*env)->GetMethodID(env, obj_cls, "toString",
                                                                  "()Ljava/lang/String;");
                        jstring js = (jstring)(*env)->CallObjectMethod(env, cs, to_string);
                        if (js) {
                            const char *utf = (*env)->GetStringUTFChars(env, js, NULL);
                            if (utf) {
                                out = JS_NewString(ctx, utf);
                                (*env)->ReleaseStringUTFChars(env, js, utf);
                            }
                            (*env)->DeleteLocalRef(env, js);
                        }
                        (*env)->DeleteLocalRef(env, obj_cls);
                        (*env)->DeleteLocalRef(env, cs);
                    }
                    (*env)->DeleteLocalRef(env, item_cls);
                    (*env)->DeleteLocalRef(env, item);
                }
            }
            (*env)->DeleteLocalRef(env, clip_cls);
            (*env)->DeleteLocalRef(env, clip);
        }
        if (cm_cls) (*env)->DeleteLocalRef(env, cm_cls);
        if (cm) (*env)->DeleteLocalRef(env, cm);
        jni_clear_exception(env);
    }
    jni_bridge_release_env(attached);
    return out;
}

/* ---- env.web: the WebView overlay (webview.c) ----------------------------- */
#define WEB_ARGS JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv
#define WEB_UNUSED (void)ctx; (void)this_val; (void)argc; (void)argv

static JSValue js_web_set_view_height(WEB_ARGS) {
    (void)this_val;
    if (argc >= 1) webview_set_view_height(js_arg_int(ctx, argc, argv, 0, 0));
    return JS_UNDEFINED;
}
static JSValue js_web_set_rect(WEB_ARGS) {
    (void)this_val;
    if (argc >= 4) webview_set_rect(js_arg_int(ctx, argc, argv, 0, 0), js_arg_int(ctx, argc, argv, 1, 0),
                                     js_arg_int(ctx, argc, argv, 2, 0), js_arg_int(ctx, argc, argv, 3, 0));
    return JS_UNDEFINED;
}
static JSValue js_web_show(WEB_ARGS) { WEB_UNUSED; webview_show(); return JS_UNDEFINED; }
static JSValue js_web_hide(WEB_ARGS) { WEB_UNUSED; webview_hide(); return JS_UNDEFINED; }
static JSValue js_web_load(WEB_ARGS) {
    (void)this_val;
    if (argc < 1) return JS_UNDEFINED;
    char *url = js_cstr_dup(ctx, argv[0]);
    if (url) {
        webview_ensure_started();
        webview_load(url);
        free(url);
    }
    return JS_UNDEFINED;
}
static JSValue js_web_ready(WEB_ARGS) { WEB_UNUSED; return JS_NewBool(ctx, webview_is_ready()); }
static JSValue js_web_loading(WEB_ARGS) { WEB_UNUSED; return JS_NewBool(ctx, webview_is_loading()); }
static JSValue js_web_draw(WEB_ARGS) { WEB_UNUSED; return JS_NewBool(ctx, 0); }
static JSValue js_web_scroll(WEB_ARGS) {
    (void)this_val;
    if (argc >= 1) webview_scroll_to_page(js_arg_int(ctx, argc, argv, 0, 0));
    return JS_UNDEFINED;
}
static JSValue js_web_scroll_by(WEB_ARGS) {
    (void)this_val;
    if (argc >= 1) webview_scroll_by(js_arg_int(ctx, argc, argv, 0, 0));
    return JS_UNDEFINED;
}
static JSValue js_web_page(WEB_ARGS) {
    WEB_UNUSED;
    JSValue o = JS_NewObject(ctx);
    set_int(ctx, o, "current", webview_get_page());
    set_int(ctx, o, "total", webview_get_total_pages());
    return o;
}
static JSValue js_web_title(WEB_ARGS) {
    WEB_UNUSED;
    const char *t = webview_get_title();
    return JS_NewString(ctx, t ? t : "");
}
static JSValue js_web_url(WEB_ARGS) {
    WEB_UNUSED;
    const char *u = webview_get_url();
    return JS_NewString(ctx, u ? u : "");
}
static JSValue js_web_back(WEB_ARGS) { WEB_UNUSED; webview_go_back(); return JS_UNDEFINED; }
static JSValue js_web_forward(WEB_ARGS) { WEB_UNUSED; webview_go_forward(); return JS_UNDEFINED; }
static JSValue js_web_inject(WEB_ARGS) {
    (void)this_val;
    if (argc < 1) return JS_UNDEFINED;
    char *js = js_cstr_dup(ctx, argv[0]);
    if (js) { webview_inject_js(js); free(js); }
    return JS_UNDEFINED;
}
static JSValue js_web_tap(WEB_ARGS) {
    (void)this_val;
    if (argc >= 2) webview_tap(js_arg_int(ctx, argc, argv, 0, 0), js_arg_int(ctx, argc, argv, 1, 0));
    return JS_UNDEFINED;
}
static JSValue js_web_send_key(WEB_ARGS) {
    (void)this_val;
    if (argc < 2) return JS_UNDEFINED;
    webview_send_key((uint32_t)js_arg_int(ctx, argc, argv, 0, 0), js_arg_int(ctx, argc, argv, 1, 0),
                     (uint32_t)js_arg_int(ctx, argc, argv, 2, 0));
    return JS_UNDEFINED;
}
static JSValue js_web_commit_text(WEB_ARGS) {
    (void)this_val;
    if (argc < 1) return JS_UNDEFINED;
    char *t = js_cstr_dup(ctx, argv[0]);
    if (t) { webview_commit_text(t); free(t); }
    return JS_UNDEFINED;
}
static JSValue js_web_delete_surrounding(WEB_ARGS) {
    (void)this_val;
    if (argc < 1) return JS_UNDEFINED;
    webview_delete_surrounding(js_arg_int(ctx, argc, argv, 0, 0),
                               (uint32_t)js_arg_int(ctx, argc, argv, 1, 1));
    return JS_UNDEFINED;
}
static JSValue js_web_dirty(WEB_ARGS) { WEB_UNUSED; return JS_NewBool(ctx, webview_pixels_dirty()); }
static JSValue js_web_capture(WEB_ARGS) { WEB_UNUSED; webview_capture(); return JS_UNDEFINED; }
static JSValue js_web_set_chrome_rects(WEB_ARGS) {
    (void)this_val;
    if (argc < 12) return JS_UNDEFINED;
    int v[12];
    for (int i = 0; i < 12; i++) v[i] = js_arg_int(ctx, argc, argv, i, 0);
    webview_set_chrome_rects(v[0], v[1], v[2], v[3], v[4], v[5], v[6], v[7],
                             v[8], v[9], v[10], v[11]);
    return JS_UNDEFINED;
}
static JSValue js_web_consume_chrome_action(WEB_ARGS) {
    WEB_UNUSED;
    return JS_NewInt32(ctx, webview_consume_chrome_action());
}
static JSValue js_web_tabs_create(WEB_ARGS) {
    (void)this_val;
    char *url = NULL;
    if (argc >= 1 && !JS_IsUndefined(argv[0]) && !JS_IsNull(argv[0])) url = js_cstr_dup(ctx, argv[0]);
    int id = webview_tab_create(url ? url : "");
    free(url);
    return JS_NewInt32(ctx, id);
}
static JSValue js_web_tabs_switch(WEB_ARGS) {
    (void)this_val;
    if (argc >= 1) webview_tab_switch(js_arg_int(ctx, argc, argv, 0, 0));
    return JS_UNDEFINED;
}
static JSValue js_web_tabs_close(WEB_ARGS) {
    (void)this_val;
    if (argc >= 1) webview_tab_close(js_arg_int(ctx, argc, argv, 0, 0));
    return JS_UNDEFINED;
}
static JSValue js_web_tabs_active(WEB_ARGS) { WEB_UNUSED; return JS_NewInt32(ctx, webview_tab_active()); }
static JSValue js_web_tabs_list(WEB_ARGS) {
    WEB_UNUSED;
    int count = webview_tab_count();
    if (count < 0) count = 0;
    if (count > 32) count = 32;
    int active = webview_tab_active();
    JSValue arr = JS_NewArray(ctx);
    for (int i = 0; i < count; i++) {
        JSValue tab = JS_NewObject(ctx);
        int id = webview_tab_id_at(i);
        const char *title = webview_tab_title_at(i);
        const char *url = webview_tab_url_at(i);
        set_int(ctx, tab, "id", id);
        JS_SetPropertyStr(ctx, tab, "title", JS_NewString(ctx, title ? title : ""));
        JS_SetPropertyStr(ctx, tab, "url", JS_NewString(ctx, url ? url : ""));
        JS_SetPropertyStr(ctx, tab, "loading", JS_NewBool(ctx, webview_tab_loading_at(i)));
        JS_SetPropertyStr(ctx, tab, "active", JS_NewBool(ctx, id == active));
        JS_SetPropertyUint32(ctx, arr, (uint32_t)i, tab);
    }
    return arr;
}

static void install_web(JSContext *ctx, JSValue env) {
    JSValue web = JS_NewObject(ctx);
    set_fn(ctx, web, "setViewHeight", js_web_set_view_height, 1);
    set_fn(ctx, web, "setRect", js_web_set_rect, 4);
    set_fn(ctx, web, "show", js_web_show, 0);
    set_fn(ctx, web, "hide", js_web_hide, 0);
    set_fn(ctx, web, "load", js_web_load, 1);
    set_fn(ctx, web, "ready", js_web_ready, 0);
    set_fn(ctx, web, "loading", js_web_loading, 0);
    set_fn(ctx, web, "draw", js_web_draw, 0);
    set_fn(ctx, web, "scroll", js_web_scroll, 1);
    set_fn(ctx, web, "scrollBy", js_web_scroll_by, 1);
    set_fn(ctx, web, "page", js_web_page, 0);
    set_fn(ctx, web, "title", js_web_title, 0);
    set_fn(ctx, web, "url", js_web_url, 0);
    set_fn(ctx, web, "back", js_web_back, 0);
    set_fn(ctx, web, "forward", js_web_forward, 0);
    set_fn(ctx, web, "inject", js_web_inject, 1);
    set_fn(ctx, web, "tap", js_web_tap, 2);
    set_fn(ctx, web, "sendKey", js_web_send_key, 3);
    set_fn(ctx, web, "commitText", js_web_commit_text, 1);
    set_fn(ctx, web, "deleteSurrounding", js_web_delete_surrounding, 2);
    set_fn(ctx, web, "dirty", js_web_dirty, 0);
    set_fn(ctx, web, "capture", js_web_capture, 0);
    set_fn(ctx, web, "setChromeRects", js_web_set_chrome_rects, 12);
    set_fn(ctx, web, "consumeChromeAction", js_web_consume_chrome_action, 0);
    JSValue tabs = JS_NewObject(ctx);
    set_fn(ctx, tabs, "create", js_web_tabs_create, 1);
    set_fn(ctx, tabs, "switch", js_web_tabs_switch, 1);
    set_fn(ctx, tabs, "close", js_web_tabs_close, 1);
    set_fn(ctx, tabs, "active", js_web_tabs_active, 0);
    set_fn(ctx, tabs, "list", js_web_tabs_list, 0);
    JS_SetPropertyStr(ctx, web, "tabs", tabs);
    JS_SetPropertyStr(ctx, env, "web", web);
}

/* ---- env.http: net.c ------------------------------------------------------
 * A request outlives nothing it should not: before a context is freed every
 * outstanding box is marked dead (its callback released), and the response,
 * when it lands, is dropped. */
typedef struct HttpBox {
    struct HttpBox *next;
    JSContext *ctx;
    JSValue cb;
    int dead;
    int binary;     /* opts.binary: res.bytes instead of body/json */
} HttpBox;
static HttpBox *g_http;

static void http_unlink(HttpBox *b) {
    for (HttpBox **p = &g_http; *p; p = &(*p)->next) {
        if (*p == b) { *p = b->next; return; }
    }
}

static void http_done(NetResponse *resp, void *ud) {
    HttpBox *b = (HttpBox *)ud;
    http_unlink(b);
    if (!b->dead && b->ctx == g_ctx && g_ctx) {
        JSContext *ctx = b->ctx;
        JSValue res = JS_NewObject(ctx);
        set_int(ctx, res, "status", resp ? resp->status : 0);
        const char *body = resp && resp->body ? resp->body : "";
        size_t len = resp && resp->body && resp->body_len > 0 ? (size_t)resp->body_len : strlen(body);
        JS_SetPropertyStr(ctx, res, "body", b->binary ? JS_NewString(ctx, "") : JS_NewStringLen(ctx, body, len));
        if (b->binary) JS_SetPropertyStr(ctx, res, "bytes", js_new_uint8array(ctx, body, len));
        JSValue json = JS_NULL;
        if (len > 0 && !b->binary) {
            char *copy = (char *)malloc(len + 1);
            if (copy) {
                memcpy(copy, body, len);
                copy[len] = '\0';
                json = JS_ParseJSON(ctx, copy, len, "<http>");
                if (JS_IsException(json)) {
                    JS_FreeValue(ctx, JS_GetException(ctx));
                    json = JS_NULL;
                }
                free(copy);
            }
        }
        JS_SetPropertyStr(ctx, res, "json", json);
        JS_SetPropertyStr(ctx, res, "error", resp && resp->error ? JS_NewString(ctx, resp->error) : JS_NULL);
        if (JS_IsFunction(ctx, b->cb)) {
            JSValue ret = JS_Call(ctx, b->cb, JS_UNDEFINED, 1, (JSValueConst *)&res);
            if (JS_IsException(ret)) dump_exception(ctx);
            JS_FreeValue(ctx, ret);
            engine.pending_render = 1;
        }
        JS_FreeValue(ctx, res);
        JS_FreeValue(ctx, b->cb);
    }
    free(b);
}

static void http_forget_all(void) {
    for (HttpBox *b = g_http; b; b = b->next) {
        if (!b->dead && b->ctx) JS_FreeValue(b->ctx, b->cb);
        b->dead = 1;
        b->cb = JS_UNDEFINED;
    }
}

static JSValue android_http(JSContext *ctx, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_UNDEFINED;
    /* The callback is optional (fire-and-forget, as on Kindle and iOS), and
     * env.http(url, opts) without one still reads opts. */
    JSValueConst cb = argc > 2 ? argv[2] : argc > 1 ? argv[1] : JS_UNDEFINED;
    char *url = js_cstr_dup(ctx, argv[0]);
    if (!url) return JS_UNDEFINED;
    char *method = NULL, *body = NULL, *headers = NULL;
    if (argc > 1 && JS_IsObject(argv[1]) && !JS_IsFunction(ctx, argv[1])) {
        JSValue m = JS_GetPropertyStr(ctx, argv[1], "method");
        if (JS_IsString(m)) method = js_cstr_dup(ctx, m);
        JS_FreeValue(ctx, m);
        JSValue bd = JS_GetPropertyStr(ctx, argv[1], "body");
        if (!JS_IsUndefined(bd) && !JS_IsNull(bd)) {
            if (JS_IsString(bd)) {
                body = js_cstr_dup(ctx, bd);
            } else {
                JSValue j = JS_JSONStringify(ctx, bd, JS_UNDEFINED, JS_UNDEFINED);
                if (JS_IsString(j)) body = js_cstr_dup(ctx, j);
                else if (JS_IsException(j)) JS_FreeValue(ctx, JS_GetException(ctx));
                JS_FreeValue(ctx, j);
            }
        }
        JS_FreeValue(ctx, bd);
        JSValue hs = JS_GetPropertyStr(ctx, argv[1], "headers");
        if (JS_IsObject(hs)) {
            JSPropertyEnum *props = NULL;
            uint32_t count = 0;
            if (JS_GetOwnPropertyNames(ctx, &props, &count, hs, JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) == 0) {
                size_t cap = 256, used = 0;
                headers = (char *)malloc(cap);
                if (headers) headers[0] = '\0';
                for (uint32_t i = 0; i < count && headers; i++) {
                    const char *k = JS_AtomToCString(ctx, props[i].atom);
                    JSValue v = JS_GetProperty(ctx, hs, props[i].atom);
                    const char *vs = JS_ToCString(ctx, v);
                    if (k && vs) {
                        size_t need = used + strlen(k) + strlen(vs) + 4;
                        if (need > cap) {
                            while (cap < need) cap *= 2;
                            char *grown = (char *)realloc(headers, cap);
                            if (!grown) { free(headers); headers = NULL; }
                            else headers = grown;
                        }
                        if (headers) used += (size_t)sprintf(headers + used, "%s: %s\n", k, vs);
                    }
                    if (vs) JS_FreeCString(ctx, vs);
                    if (k) JS_FreeCString(ctx, k);
                    JS_FreeValue(ctx, v);
                }
                for (uint32_t i = 0; i < count; i++) JS_FreeAtom(ctx, props[i].atom);
                js_free(ctx, props);
            }
        }
        JS_FreeValue(ctx, hs);
    }
    HttpBox *b = (HttpBox *)calloc(1, sizeof(*b));
    if (b) {
        b->ctx = ctx;
        b->cb = JS_IsFunction(ctx, cb) ? JS_DupValue(ctx, cb) : JS_UNDEFINED;
        b->binary = js_http_opts_binary(ctx, argc, argv);
        b->next = g_http;
        g_http = b;
        net_request(url, method ? method : "GET", headers, body, b->binary, http_done, b);
    }
    free(url);
    free(method);
    free(body);
    free(headers);
    return JS_UNDEFINED;
}

/* ---- services: engine/services.c --------------------------------------- */

/* ---- BerrryHost hooks ------------------------------------------------------ */
static int g_battery = 100;
static long long g_battery_checked;
static int g_geom[12];
static int g_geom_valid;

static int read_battery(void) {
    long long now = monotonic_ms();
    if (g_battery_checked && now - g_battery_checked < 30000) return g_battery;
    g_battery_checked = now;
    FILE *f = fopen("/sys/class/power_supply/battery/capacity", "r");
    int v = 100;
    if (f) {
        if (fscanf(f, "%d", &v) != 1) v = 100;
        fclose(f);
    }
    g_battery = v < 0 ? 0 : v > 100 ? 100 : v;
    return g_battery;
}

static int android_battery(void) { return read_battery(); }

static void apply_geometry(JSContext *ctx, JSValue env, int force) {
    int g[12];
    hak_screen_geometry(g);
    if (!force && g_geom_valid && memcmp(g, g_geom, sizeof(g)) == 0) return;
    memcpy(g_geom, g, sizeof(g));
    g_geom_valid = 1;
    engine.screen_safe_left = g[0];
    engine.screen_safe_top = g[1];
    engine.screen_safe_right = g[2];
    engine.screen_safe_bottom = g[3];
    engine.screen_cutout_left = g[4];
    engine.screen_cutout_top = g[5];
    engine.screen_cutout_right = g[6];
    engine.screen_cutout_bottom = g[7];
    int corner = 0;
    for (int i = 8; i < 12; i++) if (g[i] > corner) corner = g[i];
    engine.screen_corner_radius = corner;
    if (!ctx || JS_IsUndefined(env)) return;
    update_env_geometry(ctx, &engine, env);
    JSValue screen = JS_GetPropertyStr(ctx, env, "screen");
    if (JS_IsObject(screen)) {
        set_int(ctx, screen, "cornerRadiusTopLeft", g[8]);
        set_int(ctx, screen, "cornerRadiusTopRight", g[9]);
        set_int(ctx, screen, "cornerRadiusBottomRight", g[10]);
        set_int(ctx, screen, "cornerRadiusBottomLeft", g[11]);
    }
    JS_FreeValue(ctx, screen);
}

static void android_frame_begin(Runner *r) {
    r->pending_render = 0;
    if (!g_ctx || JS_IsUndefined(g_env)) return;
    JSValue sys = JS_GetPropertyStr(g_ctx, g_env, "system");
    if (JS_IsObject(sys)) {
        int inset = jni_bridge_keyboard_inset();
        set_int(g_ctx, sys, "battery", read_battery());
        set_int(g_ctx, sys, "keyboardInset", inset > 0 ? inset : 0);
        JS_SetPropertyStr(g_ctx, sys, "keyboardVisible", JS_NewBool(g_ctx, inset > 0));
        JS_SetPropertyStr(g_ctx, sys, "hardwareKeyboard",
                          JS_NewBool(g_ctx, jni_bridge_has_hardware_keyboard()));
    }
    JS_FreeValue(g_ctx, sys);
    apply_geometry(g_ctx, g_env, 0);
}

static void android_frame_end(Runner *r) {
    g_next_tick = r->timer_ms > 0 ? monotonic_ms() + r->timer_ms : 0;
}

static int android_keyboard_inset(void) {
    int inset = jni_bridge_keyboard_inset();
    return inset > 0 ? inset : 0;
}

/* lib/_runtime.js touch() numbers the old JSC runtime configured: holds fire on
 * MOVE (a long press is visible while the finger is still down). */
static void android_gestures(Runner *r, JSContext *ctx, JSValue cfg) {
    (void)r;
    set_int(ctx, cfg, "dragStart", 10);
    set_int(ctx, cfg, "dragStep", 0);
    set_int(ctx, cfg, "tapSlop", 25);
    set_int(ctx, cfg, "keySlop", 25);
    set_int(ctx, cfg, "swipeMin", 50);
    set_int(ctx, cfg, "flingMs", 300);
    set_int(ctx, cfg, "holdMs", 500);
    set_int(ctx, cfg, "holdSlop", 20);
    JS_SetPropertyStr(ctx, cfg, "holdOnMove", JS_NewBool(ctx, 1));
}

/* ---- testbed harness primitives -------------------------------------------
 * env._tbTime / _tbInput / _tbClearZones / _tbSavePng / _tbOnInput: what
 * dev/testbed_runner@full (scripts/test-gestures.sh) can't reach from JS. Only Android runs that runner, so
 * they are bound here, not in engine/. The runner and its target share one env
 * object (env.render swaps w/h/params/state on it), so an event injected into
 * this_val.input is what the target sees. */

/* env._tbTime(ms): pin the virtual clock (0 restores the wall clock). Sets
 * env.system.time now (the engine refreshes it only per frame, and a run is
 * one frame) and redefines Date.now; the original is kept as Date.__realNow. */
static JSValue js_tb_time(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    double ms = 0;
    if (argc >= 1) (void)JS_ToFloat64(ctx, &ms, argv[0]);
    long long vms = ms > 0 ? (long long)ms : 0;
    char js[256];
    if (vms > 0) {
        snprintf(js, sizeof(js),
            "if(!Date.__realNow)Date.__realNow=Date.now;Date.now=function(){return %lld;};"
            "new Date(%lld)", vms, vms);
    } else {
        snprintf(js, sizeof(js), "if(Date.__realNow)Date.now=Date.__realNow;new Date()");
    }
    JSValue now = JS_Eval(ctx, js, strlen(js), "<tbTime>", JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(now)) { dump_exception(ctx); return JS_UNDEFINED; }
    JSValue sys = JS_GetPropertyStr(ctx, this_val, "system");
    if (JS_IsObject(sys)) JS_SetPropertyStr(ctx, sys, "time", now);
    else JS_FreeValue(ctx, now);
    JS_FreeValue(ctx, sys);
    return JS_UNDEFINED;
}

/* touch.gestureId of injected events. Sticky, like the JSC InputState's: a
 * fling scripted after a drag keeps the drag's finger unless told otherwise.
 * 0 = never set, keep the kernel's. */
static int g_tb_gesture;

static int tb_index_int(JSContext *ctx, JSValueConst arr, uint32_t i) {
    JSValue v = JS_GetPropertyUint32(ctx, arr, i);
    double d = 0;
    if (JS_ToFloat64(ctx, &d, v) != 0 || d != d) d = 0;
    JS_FreeValue(ctx, v);
    return (int)d;
}

static int tb_int_prop(JSContext *ctx, JSValueConst o, const char *name, int def) {
    JSValue v = JS_GetPropertyStr(ctx, o, name);
    double d = def;
    if (!JS_IsUndefined(v) && !JS_IsNull(v) && (JS_ToFloat64(ctx, &d, v) != 0 || d != d)) d = def;
    JS_FreeValue(ctx, v);
    return (int)(d < 0 ? d - 0.5 : d + 0.5);
}

static char *tb_str_prop(JSContext *ctx, JSValueConst o, const char *name) {
    JSValue v = JS_GetPropertyStr(ctx, o, name);
    char *s = JS_IsString(v) ? js_cstr_dup(ctx, v) : NULL;
    JS_FreeValue(ctx, v);
    return s;
}

/* env._tbInput({tap:"id"} | {tapAt:[x,y]} | {key:"Name", text:"t"} |
 * {swipe:"left"} | {drag:[sx,sy,x,y], dragEnd:true} | {gesture:n}): replace
 * env.input with that one event, resolved against the hit zones of the
 * previous render, and open a kernel dispatch for it. {} = no input. */
static JSValue js_tb_input(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    char hit[HIT_ID_LEN] = "";
    char *key = NULL, *text = NULL, *swipe = NULL;
    int touch_active = 0, touch_down = 0, x = 0, y = 0, down_x = 0, down_y = 0;
    const char *type = "tap";
    int drag = 0, sx = 0, sy = 0, drag_end = 0;
    JSValueConst o = argc >= 1 && JS_IsObject(argv[0]) ? argv[0] : JS_UNDEFINED;

    if (JS_IsObject(o)) {
        char *tap = tb_str_prop(ctx, o, "tap");
        if (tap) {
            /* Land on the matching zone so touch.x/y point at it. */
            int found = 0;
            for (int i = engine.hit_zone_count - 1; i >= 0; i--) {
                HitZone *z = &engine.hit_zones[i];
                if (strcmp(z->id, tap) == 0) { x = z->x + z->w / 2; y = z->y + z->h / 2; found = 1; break; }
            }
            /* A retained tree's targets are layers, not zone-table entries. */
            static LayerHit hits[256];
            int nh = found || !engine.layers ? 0 : layer_engine_hit_layers(engine.layers, hits, 256);
            for (int i = nh - 1; i >= 0; i--)
                if (strcmp(hits[i].hit, tap) == 0) { x = hits[i].x + hits[i].w / 2; y = hits[i].y + hits[i].h / 2; break; }
            snprintf(hit, sizeof(hit), "%s", tap);
            touch_active = 1;
            free(tap);
        }
        JSValue at = JS_GetPropertyStr(ctx, o, "tapAt");
        if (JS_IsObject(at)) {
            x = tb_index_int(ctx, at, 0);
            y = tb_index_int(ctx, at, 1);
            touch_active = 1;
            GestureTarget t;
            gesture_target_at(&engine, x, y, &t);
            snprintf(hit, sizeof(hit), "%s", t.hit);
        }
        JS_FreeValue(ctx, at);
        key = tb_str_prop(ctx, o, "key");
        text = tb_str_prop(ctx, o, "text");
        JSValue g = JS_GetPropertyStr(ctx, o, "gesture");
        if (JS_IsNumber(g)) {
            double d = 0;
            if (JS_ToFloat64(ctx, &d, g) == 0) g_tb_gesture = (int)d;
        }
        JS_FreeValue(ctx, g);
        JSValue dv = JS_GetPropertyStr(ctx, o, "drag");
        if (JS_IsObject(dv)) {
            JSValue ev = JS_GetPropertyStr(ctx, o, "dragEnd");
            drag = 1;
            drag_end = JS_ToBool(ctx, ev);
            JS_FreeValue(ctx, ev);
            sx = tb_index_int(ctx, dv, 0);
            sy = tb_index_int(ctx, dv, 1);
            x = tb_index_int(ctx, dv, 2);
            y = tb_index_int(ctx, dv, 3);
            down_x = sx;
            down_y = sy;
            touch_down = !drag_end;
            touch_active = 1;
            type = drag_end ? "up" : "move";
        }
        JS_FreeValue(ctx, dv);
        swipe = tb_str_prop(ctx, o, "swipe");
    }

    set_env_input_kind(ctx, this_val, hit[0] ? hit : NULL, touch_active, x, y, type);
    JSValue input = JS_GetPropertyStr(ctx, this_val, "input");
    if (JS_IsObject(input)) {
        JSValue touch = JS_GetPropertyStr(ctx, input, "touch");
        if (JS_IsObject(touch)) {
            JS_SetPropertyStr(ctx, touch, "down", JS_NewBool(ctx, touch_down));
            if (drag) {
                set_int(ctx, touch, "downX", down_x);
                set_int(ctx, touch, "downY", down_y);
            }
            if (g_tb_gesture) set_int(ctx, touch, "gestureId", g_tb_gesture);
        }
        JS_FreeValue(ctx, touch);
        if (key) JS_SetPropertyStr(ctx, input, "key", JS_NewString(ctx, key));
        if (text) JS_SetPropertyStr(ctx, input, "text", JS_NewString(ctx, text));
        if (drag) {
            JSValue d = JS_GetPropertyStr(ctx, input, "drag");
            if (JS_IsObject(d)) {
                set_int(ctx, d, "startX", sx);
                set_int(ctx, d, "startY", sy);
                set_int(ctx, d, "x", x);
                set_int(ctx, d, "y", y);
                JS_SetPropertyStr(ctx, d, "active", JS_NewBool(ctx, !drag_end));
                JS_SetPropertyStr(ctx, d, "ended", JS_NewBool(ctx, drag_end));
            }
            JS_FreeValue(ctx, d);
        }
        if (swipe) {
            static const char *dirs[] = { "left", "right", "up", "down" };
            JSValue s = JS_GetPropertyStr(ctx, input, "swipe");
            if (JS_IsObject(s)) {
                JS_SetPropertyStr(ctx, s, "active", JS_NewBool(ctx, 1));
                for (size_t i = 0; i < sizeof(dirs) / sizeof(dirs[0]); i++)
                    if (!strcmp(swipe, dirs[i])) JS_SetPropertyStr(ctx, s, "dir", JS_NewString(ctx, dirs[i]));
            }
            JS_FreeValue(ctx, s);
        }
    }
    JS_FreeValue(ctx, input);

    /* Each injected event is its own dispatch, exactly like a real one. Kind
     * as the old JSC runtime classifies it; no owner, so it is unaddressed (the
     * JSC InputState of an injected event has none either). */
    const char *kind = "tap";
    if (touch_down && !touch_active) kind = "press";
    else if (swipe) kind = "swipe";
    else if (drag && !drag_end) kind = "drag";
    else if (drag) kind = "dragend";
    kernel_begin(ctx, kind, hit, key, touch_active, NULL);
    free(key);
    free(text);
    free(swipe);
    return JS_UNDEFINED;
}

/* env._tbClearZones(): drop the hit zones so the next render starts clean.
 * Only the zones: the owner stack (widget_depth) belongs to the render that is
 * running -- the runner's own -- and reset_hit_zones() would clear it too. */
static JSValue js_tb_clear_zones(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)ctx; (void)this_val; (void)argc; (void)argv;
    engine.hit_zone_count = 0;
    engine.hit_zone_dropped = 0;
    return JS_UNDEFINED;
}

/* env._tbSavePng(path): the raster as drawn so far, as a PNG. */
static JSValue js_tb_save_png(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1 || !engine.base) return JS_NewBool(ctx, 0);
    const char *path = JS_ToCString(ctx, argv[0]);
    if (!path) return JS_NewBool(ctx, 0);
    int ok = stbi_write_png(path, engine.width, engine.height, 4, engine.base, engine.width * 4) != 0;
    JS_FreeCString(ctx, path);
    return JS_NewBool(ctx, ok);
}

/* env._tbOnInput(spec, opts): hand the injected event to the target's onInput
 * as env.render(spec, opts) would set the target up (its w/h/params/state, its
 * owner on the stack, touch in its coordinates), without drawing it. null when
 * it has no onInput, or is not live yet (no earlier render); the runner then
 * leaves the event for env.render to deliver. Otherwise the repaint answer. */
static JSValue js_tb_on_input(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_NULL;
    const char *spec = JS_ToCString(ctx, argv[0]);
    if (!spec) return JS_NULL;
    JSValueConst opts = argc >= 2 && JS_IsObject(argv[1]) ? argv[1] : JS_UNDEFINED;
    JSValue out = JS_NULL;
    JSValue mod = JS_UNDEFINED, params = JS_UNDEFINED, store = JS_UNDEFINED, state = JS_UNDEFINED;
    char *path = find_index_path_for_spec(&engine, spec);
    if (!path) goto done;
    mod = load_commonjs(ctx, path);
    free(path);
    if (JS_IsException(mod)) { dump_exception(ctx); goto done; }
    if (!module_has_on_input(ctx, mod)) goto done;

    int x = 0, y = 0, w = engine.width, h = engine.height, embedded = 0;
    if (JS_IsObject(opts)) {
        x = tb_int_prop(ctx, opts, "x", x);
        y = tb_int_prop(ctx, opts, "y", y);
        w = tb_int_prop(ctx, opts, "w", w);
        h = tb_int_prop(ctx, opts, "h", h);
        JSValue e = JS_GetPropertyStr(ctx, opts, "embedded");
        embedded = JS_ToBool(ctx, e);
        JS_FreeValue(ctx, e);
        params = JS_GetPropertyStr(ctx, opts, "params");
    }
    if (!JS_IsObject(params)) { JS_FreeValue(ctx, params); params = JS_NewObject(ctx); }
    /* The instance key env.render() uses: spec|JSON(params). */
    char *pj = json_stringify_or_empty(ctx, params);
    char state_key[512];
    snprintf(state_key, sizeof(state_key), "%s|%s", spec, pj && *pj ? pj : "{}");
    free(pj);
    store = JS_GetPropertyStr(ctx, this_val, "_embeddedState");
    if (JS_IsObject(store)) state = JS_GetPropertyStr(ctx, store, state_key);
    if (!JS_IsObject(state)) goto done;

    static const char *swapped[] = { "w", "h", "params", "state", "embedded" };
    JSValue old[5];
    for (int i = 0; i < 5; i++) old[i] = JS_GetPropertyStr(ctx, this_val, swapped[i]);
    JS_SetPropertyStr(ctx, this_val, "w", JS_NewInt32(ctx, w));
    JS_SetPropertyStr(ctx, this_val, "h", JS_NewInt32(ctx, h));
    JS_SetPropertyStr(ctx, this_val, "params", JS_DupValue(ctx, params));
    JS_SetPropertyStr(ctx, this_val, "state", JS_DupValue(ctx, state));
    JS_SetPropertyStr(ctx, this_val, "embedded", JS_NewBool(ctx, embedded));
    int ox = engine.draw_offset_x, oy = engine.draw_offset_y;
    engine.draw_offset_x = ox + x;
    engine.draw_offset_y = oy + y;
    int pushed = 0;
    if (engine.widget_depth < MAX_WIDGET_DEPTH) {
        owner_token(engine.widget_stack[engine.widget_depth], OWNER_ID_LEN, state_key);
        engine.widget_depth++;
        pushed = 1;
    }
    /* Touch/drag into the target's frame, as env.render() does. */
    static const char *pts[][3] = { { "touch", "x", "y" }, { "touch", "downX", "downY" },
                                    { "drag", "startX", "startY" }, { "drag", "x", "y" } };
    JSValue input = JS_GetPropertyStr(ctx, this_val, "input");
    int saved[4][2] = { { 0 } };
    for (int i = 0; i < 4 && JS_IsObject(input); i++) {
        JSValue o = JS_GetPropertyStr(ctx, input, pts[i][0]);
        if (JS_IsObject(o)) {
            saved[i][0] = tb_int_prop(ctx, o, pts[i][1], 0);
            saved[i][1] = tb_int_prop(ctx, o, pts[i][2], 0);
            set_int(ctx, o, pts[i][1], saved[i][0] - engine.draw_offset_x);
            set_int(ctx, o, pts[i][2], saved[i][1] - engine.draw_offset_y);
        }
        JS_FreeValue(ctx, o);
    }

    JSValue events = js_input_events_array_from_env(ctx, this_val, "tap");
    int repaint = 0;
    int rc = call_on_input(ctx, mod, events, this_val, &repaint, KERNEL_ROLE_TOP);
    JS_FreeValue(ctx, events);

    for (int i = 0; i < 4 && JS_IsObject(input); i++) {
        JSValue o = JS_GetPropertyStr(ctx, input, pts[i][0]);
        if (JS_IsObject(o)) {
            set_int(ctx, o, pts[i][1], saved[i][0]);
            set_int(ctx, o, pts[i][2], saved[i][1]);
        }
        JS_FreeValue(ctx, o);
    }
    JS_FreeValue(ctx, input);
    if (pushed && engine.widget_depth > 0) engine.widget_depth--;
    engine.draw_offset_x = ox;
    engine.draw_offset_y = oy;
    for (int i = 0; i < 5; i++) JS_SetPropertyStr(ctx, this_val, swapped[i], old[i]);
    if (rc >= 0) out = JS_NewBool(ctx, repaint);
done:
    JS_FreeValue(ctx, state);
    JS_FreeValue(ctx, store);
    JS_FreeValue(ctx, params);
    JS_FreeValue(ctx, mod);
    JS_FreeCString(ctx, spec);
    return out;
}

/* env.wine (engine/wine/wine_env.c, docs/berrry-wine.md): a BERRRY_WINE=1
 * build links the guest and a strong berrry_wine_install; otherwise this
 * no-op leaves env.wine absent and the launcher hides the Windows tile. */
__attribute__((weak)) void berrry_wine_install(JSContext *ctx, JSValue env) {
    (void)ctx; (void)env;
}

/* env.motion.shake (BerrryHost.shake_config): shake_android.c's native
 * detector. The Mac harness links no sensor API, so these no-ops stand in
 * and env.motion.shake() reports no sensor. */
__attribute__((weak)) int shake_android_attach(void (*fire)(double g)) { (void)fire; return 0; }
__attribute__((weak)) void shake_android_detach(void) {}
__attribute__((weak)) int shake_android_config(int on, double g, int count, int window_ms, int cooldown_ms) {
    (void)on; (void)g; (void)count; (void)window_ms; (void)cooldown_ms;
    return 0;
}
__attribute__((weak)) void shake_android_pause(int paused) { (void)paused; }
__attribute__((weak)) int camera_android_install(JSContext *ctx, JSValue env) { (void)ctx; (void)env; return 0; }
__attribute__((weak)) void camera_android_stop(void) {}
__attribute__((weak)) void camera_android_frame_end(void) {}
__attribute__((weak)) void jni_bridge_status_bar(int light) { (void)light; }
__attribute__((weak)) void jni_bridge_background(uint32_t abgr) { (void)abgr; }

/* env.camera (camera_android.c, CameraOverlay.java): a color preview the
 * host draws, like iOS. Off on e-ink, where lib/_camera.js keeps the luma
 * path; debug.vibe.native_camera 0|1 overrides (force-stop to apply). */
static void install_camera(JSContext *ctx, JSValue env) {
    char v[PROP_VALUE_MAX];
    int want = android_layer_cadence() == LAYER_CADENCE_VSYNC;
    if (prop_get("debug.vibe.native_camera", v, sizeof(v)) && (v[0] == '0' || v[0] == '1')) want = v[0] == '1';
    if (want && camera_android_install(ctx, env)) LOGI("camera: native preview (env.camera)");
}

static void android_install_env(JSContext *ctx, JSValue env) {
    berrry_wine_install(ctx, env);
    jni_bridge_register(ctx, env);
    pcm_install(ctx, env);
    install_web(ctx, env);
    install_camera(ctx, env);
    JSValue clip = JS_NewObject(ctx);
    set_fn(ctx, clip, "set", js_host_clipboard_set, 1);
    set_fn(ctx, clip, "get", js_host_clipboard_get, 0);
    JS_SetPropertyStr(ctx, env, "clipboard", clip);
    set_fn(ctx, env, "cache", js_host_cache, 2);
    set_fn(ctx, env, "cacheShared", js_host_cache_shared, 2);
    set_fn(ctx, env, "timeout", js_host_timeout, 1);
    set_fn(ctx, env, "cancelTimers", js_host_cancel_timers, 0);
    set_fn(ctx, env, "invalidate", js_host_invalidate, 0);
    set_fn(ctx, env, "consumeAlarmFire", js_host_consume_alarm, 0);
    set_fn(ctx, env, "showKeyboard", js_host_show_keyboard, 1);
    set_fn(ctx, env, "hideKeyboard", js_host_hide_keyboard, 0);
    set_fn(ctx, env, "log", js_host_log, 1);
    /* testbed harness primitives (see js_tb_* above): Dev mode only, they
     * fake time and input for whatever widget asks (docs/security-modes.md). */
    if (berrry_host_dev_mode()) {
        set_fn(ctx, env, "_tbTime", js_tb_time, 1);
        set_fn(ctx, env, "_tbInput", js_tb_input, 1);
        set_fn(ctx, env, "_tbClearZones", js_tb_clear_zones, 0);
        set_fn(ctx, env, "_tbSavePng", js_tb_save_png, 1);
        set_fn(ctx, env, "_tbOnInput", js_tb_on_input, 2);
    }
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue ui = JS_GetPropertyStr(ctx, global, "ui");
    if (JS_IsObject(ui)) JS_SetPropertyStr(ctx, env, "ui", ui);
    else JS_FreeValue(ctx, ui);
    JS_FreeValue(ctx, global);
}

static void android_describe(JSContext *ctx, Runner *r, JSValue system, JSValue caps) {
    (void)r;
    /* The files keys (docs/porting.md). Android ships omit_capabilities, so
     * this object is dropped and env.capabilities stays absent ("assume the
     * Android reference runtime", every key true); they are set here so the
     * host states what it has: photoLibrary = MediaStore through
     * com.vibe.os.PhotosBridge (lib/_photos.js), openIn = the share / VIEW
     * intents InboxIntake.java turns into inbox entries (lib/_inbox.js).
     * folderAccess stays unset: all-files access already reaches shared
     * storage (lib/_folders.js). */
    JS_SetPropertyStr(ctx, caps, "photoLibrary", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, caps, "openIn", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, system, "hardwareKeyboard", JS_NewBool(ctx, jni_bridge_has_hardware_keyboard()));
    long long code = 0;
    const char *name = jni_bridge_app_version(&code);
    berrry_set_version(ctx, system, name, code);
}

/* STATE_DIR/{spec}.json, or STATE_DIR/{spec}/{fnv1a(params)}.json: where the
 * JSC runtime always kept them, so switching engines keeps every app's data. */
static int android_state_file(const char *spec, const char *params_json, char *out, size_t n) {
    if (!spec || !*spec || strchr(spec, '/')) return 0;
    int has_params = params_json && *params_json && strcmp(params_json, "{}") != 0 &&
                     strcmp(params_json, "null") != 0;
    if (!has_params) {
        snprintf(out, n, "%s%s.json", STATE_DIR, spec);
        return 1;
    }
    uint32_t h = 0x811c9dc5u;
    for (const unsigned char *p = (const unsigned char *)params_json; *p; p++) {
        h ^= *p;
        h *= 0x01000193u;
    }
    char dir[512];
    snprintf(dir, sizeof(dir), "%s%s", STATE_DIR, spec);
    mkdir(dir, 0775);
    snprintf(out, n, "%s/%08x.json", dir, h);
    return 1;
}

/* env.fs paths, the old JSC runtime's rule: absolute as-is, relative under
 * <root>/data/. Widgets that spell absolute paths with the old literal
 * /sdcard/berry-os/vibe land in the active root (Normal mode's private copy,
 * the Mac harness's scratch root). */
static char *android_fs_resolve(const char *arg, int for_write) {
    (void)for_write;
    static const char lit[] = "/sdcard/berry-os/vibe";
    size_t n = sizeof(lit) - 1;
    char buf[2048];
    if (arg[0] == '/') {
        if (strcmp(lit, vibe_root()) != 0 && strncmp(arg, lit, n) == 0 && (arg[n] == '/' || !arg[n])) {
            snprintf(buf, sizeof(buf), "%s%s", vibe_root(), arg + n);
            return strdup(buf);
        }
        return strdup(arg);
    }
    snprintf(buf, sizeof(buf), "%s%s", DATA_DIR, arg);
    return strdup(buf);
}

/* ---- display --------------------------------------------------------------- */
static int android_layers_native(Runner *r) {
    return r->layers && layer_engine_gpu_ready(r->layers);
}

static void cpu_present(Runner *r) {
    ANativeWindow *win = g_app && g_blk && g_blk->window_ready ? g_app->window : NULL;
    if (!win || !r->base) return;
    ANativeWindow_Buffer buf;
    if (ANativeWindow_lock(win, &buf, NULL) != 0) return;
    int w = buf.width < r->width ? buf.width : r->width;
    int h = buf.height < r->height ? buf.height : r->height;
    uint32_t *dst = (uint32_t *)buf.bits;
    for (int y = 0; y < h; y++) {
        memcpy(dst + (size_t)y * buf.stride, r->base + (size_t)y * r->width, (size_t)w * 4);
    }
    ANativeWindow_unlockAndPost(win);
}

static void present_held(Runner *r);
static void android_present(Runner *r) {
    berrry_layers_lock();
    berrry_host_lock(&g_win_mutex);
    present_held(r);
    berrry_host_unlock(&g_win_mutex);
    berrry_layers_unlock();
}

static void present_held(Runner *r) {
    if (!g_blk || !g_blk->window_ready || !g_app || !g_app->window) return;
    if (atomic_load(&g_gl_paused)) return;   /* repainted on resume */
    if (android_layers_native(r)) {
        struct LayerEngine *e = berrry_layers_engine(r);   /* re-points it at base */
        if (e && layer_engine_gpu_capture_and_present(e, monotonic_ms())) return;
        /* The GL worker failed: software from here on. This frame's base
         * holds no layers, so draw it once more through the CPU compositor. */
        if (e) layer_engine_gpu_detach(e);
        LOGE("Layer GPU present failed; software compositor from now on");
        mark_dirty_all(r);
        r->pending_render = 1;
    }
    cpu_present(r);
}

static void attach_held(void) {
    if (!g_blk || !g_blk->window_ready || !g_app || !g_app->window || !g_ctx) return;
    if (debug_force_software_layers()) {
        LOGI("Layer backend: forced software compositor");
        return;
    }
    struct LayerEngine *e = berrry_layers_engine(&engine);
    if (!e) return;
    if (layer_engine_gpu_ready(e)) layer_engine_gpu_detach(e);
    if (!layer_engine_gpu_attach(e, g_app->window)) LOGI("Layer backend: software (GL attach failed)");
}

static void layers_attach_window(void) {
    berrry_layers_lock();
    berrry_host_lock(&g_win_mutex);
    attach_held();
    berrry_host_unlock(&g_win_mutex);
    berrry_layers_unlock();
}

/* Glue thread, TERM_WINDOW: after this returns Android destroys the surface,
 * so nothing may draw into it. Bounded: the JS thread holds these locks only
 * per env.layers call, per present and per GL attach, never across JS. */
static void window_drop(void) {
    berrry_layers_lock();
    berrry_host_lock(&g_win_mutex);
    /* Stop, never join: see layer_engine_gpu_stop. */
    if (engine.layers && layer_engine_gpu_ready(engine.layers)) layer_engine_gpu_stop(engine.layers);
    if (g_blk) g_blk->window_ready = 0;
    berrry_host_unlock(&g_win_mutex);
    berrry_layers_unlock();
}

/* Glue thread, PAUSE: stop GL frames while the window is still visible.
 * Rendering on into a window that is about to be hidden can leave the GL
 * render thread blocked on a buffer, and window_drop would then wait on it
 * while the UI thread waits in surfaceDestroyed. Presents are skipped until
 * resume (or a new window) re-attaches. */
static void gl_pause(void) {
    atomic_store(&g_gl_paused, 1);
    berrry_layers_lock();
    if (engine.layers) layer_engine_gpu_stop(engine.layers);
    berrry_layers_unlock();
}

/* JS thread (glue when not threaded), RESUME. */
static void gl_resume(void) {
    if (!atomic_exchange(&g_gl_paused, 0)) return;
    layers_attach_window();
}

/* ---- terminals (pty_android.c: the same shell the old JSC runtime starts) ---- */
static int android_term_start(BerrryTerminal *t, const char *shell) {
    int cell_w = t->cols > 0 && engine.width > 0 ? engine.width / t->cols : 0;
    int cell_h = t->rows > 0 && engine.height > 0 ? engine.height / t->rows : 0;
    int master = -1;
    pid_t pid = pty_android_spawn(shell && *shell ? shell : NULL, t->cols, t->rows, cell_w, cell_h, &master);
    if (pid <= 0 || master < 0) {
        t->master_fd = -1;
        return -1;
    }
    t->master_fd = master;
    t->child_pid = pid;
    t->alive = 1;
    return 0;
}

static int android_term_alive(BerrryTerminal *t) {
    if (!t->alive || t->child_pid <= 0) return t->alive;
    int status = 0;
    pid_t got = waitpid(t->child_pid, &status, WNOHANG);
    if (got == t->child_pid || (got < 0 && errno == ECHILD)) {
        t->alive = 0;
        t->child_pid = -1;
    }
    return t->alive;
}

static void android_term_stop(BerrryTerminal *t) {
    if (t->child_pid > 0) {
        kill(-t->child_pid, SIGHUP);
        kill(t->child_pid, SIGHUP);
        int status = 0;
        for (int i = 0; i < 20; i++) {
            if (waitpid(t->child_pid, &status, WNOHANG) == t->child_pid) { t->child_pid = -1; break; }
            usleep(5000);
        }
        if (t->child_pid > 0) {
            kill(-t->child_pid, SIGKILL);
            kill(t->child_pid, SIGKILL);
            waitpid(t->child_pid, &status, 0);
            t->child_pid = -1;
        }
    }
    t->alive = 0;
}

static int android_term_write(BerrryTerminal *t, const char *data, size_t len) {
    size_t off = 0;
    int spins = 0;
    while (off < len) {
        ssize_t n = write(t->master_fd, data + off, len - off);
        if (n > 0) { off += (size_t)n; continue; }
        if (n < 0 && errno == EINTR) continue;
        if (n < 0 && errno == EAGAIN && spins++ < 200) { usleep(1000); continue; }
        break;
    }
    return off == len;
}

static void android_term_reply(BerrryTerminal *t, const char *data, size_t len) {
    (void)android_term_write(t, data, len);
}

static void android_term_resize(BerrryTerminal *t, int cols, int rows) {
    struct winsize ws;
    memset(&ws, 0, sizeof(ws));
    ws.ws_col = (unsigned short)cols;
    ws.ws_row = (unsigned short)rows;
    if (cols > 0) ws.ws_xpixel = (unsigned short)engine.width;
    if (rows > 0) ws.ws_ypixel = (unsigned short)engine.height;
    (void)ioctl(t->master_fd, TIOCSWINSZ, &ws);
}

/* The Java UI thread (NativeActivity's main) never runs JS: threaded, JS is
 * on berrry.js; unthreaded (debug.vibe.js_thread 0), on the glue thread. */
static int android_on_main_thread(void) {
#ifdef __APPLE__
    return pthread_main_np();   /* Mac harness */
#else
    return gettid() == getpid();
#endif
}

/* gl_worker_egl.c: the wine guest's GPU stream executor's GL thread. */
void gl_worker_egl_post(void (*fn)(void *), void *arg);
void gl_worker_egl_stop(void);

/* A network vibe-data query is queued: end the JS thread's 16 ms sleep. */
static int android_bcp_method(JSContext *ctx, const char *method, JSValueConst params,
                              JSValue *result, char *err, size_t err_len);

static void bridge_wake_js(void) {
    pthread_mutex_lock(&g_q_mutex);
    pthread_cond_signal(&g_q_cond);
    pthread_mutex_unlock(&g_q_mutex);
}

void android_wake_js(void) { bridge_wake_js(); }

static const BerrryHost *android_host(void) {
    static BerrryHost host = {
        .name = "android",
        .present = android_present,
        .raster_color = 1,        /* the A142 is color; the e-ink panel takes gray itself */
        .frame_begin = android_frame_begin,
        .frame_end = android_frame_end,
        .battery_percent = android_battery,
        .describe = android_describe,
        .install_env = android_install_env,
        .env_layers = 1,
        .layer_cadence = 0,       /* set below from the panel, not the size */
        .layers_native = android_layers_native,
        .keyboard_inset = android_keyboard_inset,
        .status_bar = jni_bridge_status_bar,
        .background = jni_bridge_background,
        .gestures = android_gestures,
        .touches = android_touches,
        .http = android_http,
        .term_start = android_term_start,
        .term_alive = android_term_alive,
        .term_stop = android_term_stop,
        .term_write = android_term_write,
        .term_reply = android_term_reply,
        .term_resize = android_term_resize,
        .state_file = android_state_file,
        .fs_resolve = android_fs_resolve,
        .js_memory_limit = (size_t)256 * 1024 * 1024,
        .omit_capabilities = 1,
        .on_main_thread = android_on_main_thread,
        .gl_worker_post = gl_worker_egl_post,
        .pcm_open = pcm_native_open,       /* the wine guest's C mixer (pcm_android.c) */
        .pcm_write = pcm_native_write,
        .pcm_status = pcm_native_status,
        .pcm_close = pcm_native_close,
        .pcm_thread_begin = pcm_native_thread_begin,
        .bridge_wake = bridge_wake_js,
        .shake_config = shake_android_config,
        .bcp_method = android_bcp_method,
        .run_command = pty_android_run,       /* terminal.run, Dev mode only (engine/bcp.c) */
        .dev_mode = hab_dev_mode,             /* host_android_boot.c */
        .rescue_action = hab_rescue_action,
    };
    if (!host.layer_cadence) host.layer_cadence = android_layer_cadence();
    /* The GL thread moves a pinched view (env.layers.track); the property
     * puts the map back on its JS-fed pinch for A/B. */
    static int view_track_read;
    if (!view_track_read) {
        char v[PROP_VALUE_MAX];
        view_track_read = 1;
        host.layers_view_track = !(prop_get("debug.vibe.view_track", v, sizeof(v)) && !strcmp(v, "0"));
    }
    return &host;
}

/* ---- context lifecycle ------------------------------------------------------ */
static void draw_load_error(const char *why) {
    if (!engine.base) return;
    fill_rect(&engine, 0, 0, engine.width, engine.height, 0xffffffffu);
    engine.font_size = 22;
    draw_text(&engine, 20, 40, "Berrry: JS failed to load", 0xff000000u);
    engine.font_size = 16;
    draw_text(&engine, 20, 80, why ? why : "", 0xff000000u);
    draw_text(&engine, 20, 110, "Fix the file; hot reload retries.", 0xff000000u);
    mark_dirty_all(&engine);
    android_present(&engine);
}

static int js_interrupt(void) {
    if (atomic_load_explicit(&g_js_abort, memory_order_relaxed)) return 1;
    long long deadline = atomic_load_explicit(&g_js_deadline, memory_order_relaxed);
    return deadline && monotonic_ms() > deadline;
}

static int start_context(void) {
    if (create_js_context(&engine, &g_rt, &g_ctx) != 0) {
        LOGE("create_js_context failed");
        return -1;
    }
    g_loaded = load_js_app(g_ctx, &engine, &options, &g_module, &g_drawing, &g_env,
                           &g_state_path, &g_spec, &g_widget_path, &g_routes) == 0;
    /* A code tree that does not load hands over to the built-in rescue
     * screen (host_android_boot.c asks js_tick for the restart). */
    if (!options.rescue) hab_loaded(g_loaded);
    if (!g_loaded) {
        LOGE("load_js_app failed (see VibeQJS for the exception)");
        if (options.rescue) draw_load_error("the built-in rescue screen threw");
        return -1;
    }
    apply_geometry(g_ctx, g_env, 1);
    if (!options.rescue) services_start(g_ctx, g_env, PLATFORM_DIR, STATE_DIR);
    layers_attach_window();
    g_next_tick = 0;
    engine.pending_render = 1;
    return 0;
}

/* run_js 0: free the context without calling into it (no save, no widget
 * destroy()): the activity-exit path, where Android's UI thread is waiting
 * in onDestroy and the last save already ran at PAUSE. */
static void stop_context_ex(int run_js) {
    if (g_ctx && g_loaded && run_js) {
        set_env_input(g_ctx, g_env, NULL, 0, 0, 0);
        save_state(g_ctx, g_env, g_state_path);
        save_route_session(g_ctx, g_env, &options, g_spec, &g_routes);
        (void)call_optional(g_ctx, g_module, "destroy", g_env);
        services_stop(g_ctx, 1);
    } else if (g_ctx && g_loaded) {
        services_stop(g_ctx, 0);
    }
    http_forget_all();
    /* env.jni holds JSValues (async callbacks, proxies) against this context. */
    jni_bridge_forget_js();
    pcm_forget_js(g_ctx);
    free_js_context(&engine, &g_rt, &g_ctx, &g_module, &g_drawing, &g_env);
    layers_reset(&engine);
    engine.timer_ms = 0;
    engine.pending_render = 0;
    runner_clear_pending_keyboard_input(&engine);
    g_timeout_at = 0;
    g_next_tick = 0;
    g_loaded = 0;
    g_touching = 0;
}

static void stop_context(void) { stop_context_ex(1); }

/* Hot reload: any JS under the widget tree. One full context reload: the
 * stdlib, the kernel and every widget re-evaluate; env.state is on disk, the
 * nav stack is the route session, terminals live in the Runner and env.cache
 * in the preserved block, so all of them survive. */
static void reload_context(const char *why) {
    LOGI("Hot reload (%s): full QuickJS context reload", why ? why : "?");
    stop_context();
    if (start_context() == 0) {
        LOGI("Hot reload complete: route %s, %d routes", g_spec ? g_spec : "?", g_routes.count);
    }
}

/* ---- window --------------------------------------------------------------- */
static void window_setup(struct android_app *app) {
    /* The window itself only under g_win_mutex: TERM_WINDOW may be dropping
     * it on the glue thread. The resize below runs JS, so outside the lock. */
    berrry_host_lock(&g_win_mutex);
    int w = 0, h = 0;
    if (app->window) {
        w = ANativeWindow_getWidth(app->window);
        h = ANativeWindow_getHeight(app->window);
    }
    if (w > 0 && h > 0) {
        ANativeWindow_setBuffersGeometry(app->window, w, h, WINDOW_FORMAT_RGBA_8888);
        g_blk->window_w = w;
        g_blk->window_h = h;
        g_blk->window_ready = 1;
    }
    berrry_host_unlock(&g_win_mutex);
    if (w <= 0 || h <= 0) return;
    if (w != engine.width || h != engine.height) {
        /* A finger down in the old geometry must not land in a moved zone. */
        g_touching = 0;
        if (raster_alloc(&engine, w, h) != 0) {
            LOGE("raster_alloc %dx%d failed", w, h);
            return;
        }
        options.fallback_w = w;
        options.fallback_h = h;
        init_screen_metrics(&engine, &options);
        engine.clip_enabled = 0;
        engine.draw_offset_x = engine.draw_offset_y = 0;
        dirty_init(&engine);
        mark_dirty_all(&engine);
        if (g_ctx && g_loaded) {
            kernel_configure_gestures(g_ctx, &engine, &options);
            apply_geometry(g_ctx, g_env, 1);
            set_env_input(g_ctx, g_env, NULL, 0, 0, 0);
        }
    }
    LOGI("Window %dx%d @ %ddpi (scale %.2f)", w, h, g_dpi, engine.ui_scale);
    atomic_store(&g_gl_paused, 0);
    layers_attach_window();
    engine.pending_render = 1;
}

/* ---- input ----------------------------------------------------------------- */
#define DISPATCH_ARGS g_ctx, &engine, &g_module, g_drawing, g_env, &options, \
                      &g_state_path, &g_spec, &g_widget_path, &g_routes

static void touch_event(int phase, int x, int y, long long t) {
    if (!g_ctx || !g_loaded) return;
    int dispatched = 0;
    if (phase == 0) {
        g_touching = 1;
        g_down_x = x;
        g_down_y = y;
        gesture_target_at(&engine, x, y, &g_touch_target);
        (void)kernel_touch(g_ctx, 0, x, y, t, g_touch_target.hit);
        g_press_at = t + PRESS_DELAY_MS;
        dispatched = 1;
    } else if (!g_touching) {
        return;
    } else if (phase == 3) {
        (void)kernel_touch(g_ctx, 3, x, y, t, NULL);
        dispatch_hit_input_kind(DISPATCH_ARGS, g_touch_target.hit, 0, x, y, &g_touch_target, "cancel", 1);
        g_touching = 0;
        g_press_at = 0;
        dispatched = 1;
    } else if (phase == 1) {
        int bits = kernel_touch(g_ctx, 1, x, y, t, NULL);
        if (bits & KERNEL_MOVE_HOLD) {
            /* holdOnMove: the long press lands while the finger is down, at
             * the point it went down; the release then only clears. */
            dispatch_hit_input_kind(DISPATCH_ARGS, g_touch_target.hit, 1, g_down_x, g_down_y,
                                    &g_touch_target, "hold", 1);
            dispatched = 1;
        }
        if (bits & KERNEL_MOVE_DRAG) {
            g_press_at = 0;
            dispatch_touch_drag(DISPATCH_ARGS, g_down_x, g_down_y, x, y, 0, NULL, &g_touch_target);
            dispatched = 1;
        }
    } else if (phase == 2) {
        g_touching = 0;
        g_press_at = 0;
        int gesture = kernel_touch(g_ctx, 2, x, y, t, NULL);
        int code = gesture & 15;
        int count = 0;
        if (code == KERNEL_GESTURE_SWIPE) {
            dispatch_touch_swipe(DISPATCH_ARGS, kernel_swipe_dir(gesture),
                                 g_down_x, g_down_y, x, y, &count, &g_touch_target);
        } else if (code == KERNEL_GESTURE_DRAGEND) {
            dispatch_touch_drag(DISPATCH_ARGS, g_down_x, g_down_y, x, y, 1, &count, &g_touch_target);
        } else if (code == KERNEL_GESTURE_TAP || code == KERNEL_GESTURE_HOLD) {
            int cancelled = 0;
            if (gesture & KERNEL_GESTURE_CHECK_TARGET) {
                GestureTarget current;
                gesture_target_at(&engine, g_down_x, g_down_y, &current);
                cancelled = touch_target_changed(&g_touch_target, &current);
            }
            dispatch_hit_input_kind(DISPATCH_ARGS, g_touch_target.hit, !cancelled, x, y, &g_touch_target,
                                    cancelled ? "cancel" : code == KERNEL_GESTURE_HOLD ? "hold" : "tap", 1);
        }
        /* KERNEL_GESTURE_RELEASE: a hold already fired on MOVE. */
        dispatched = 1;
    }
    if (dispatched) {
        set_env_input(g_ctx, g_env, NULL, 0, 0, 0);
        drain_jobs(g_ctx);
        /* A move renders only what its dispatch asked for (onInput -> true);
         * forcing a frame per MOVE re-ran the whole page under a compositor
         * page slide on every vsync. A DOWN renders nothing: its press
         * feedback comes from js_tick once g_press_at passes. */
        if (phase >= 2) engine.pending_render = 1;
    }
}

/* Two fingers: a pinch, scaled by their spread around their midpoint. The
 * second finger ends the one-finger gesture, as UIKit's recognizer does. */
static GestureTarget g_pinch_target;
static void pinch_event(int phase, double scale, int x, int y) {
    if (!g_ctx || !g_loaded) return;
    if (phase == 0) {
        if (g_touching) touch_event(3, g_down_x, g_down_y, monotonic_ms());
        gesture_target_at(&engine, x, y, &g_pinch_target);
    }
    dispatch_pinch(DISPATCH_ARGS, phase, scale, x, y, &g_pinch_target);
    set_env_input(g_ctx, g_env, NULL, 0, 0, 0);
    drain_jobs(g_ctx);
    if (phase >= 2) engine.pending_render = 1;
}

static void dispatch_key(const HakKey *k) {
    BerrryKeyEvent kev;
    memset(&kev, 0, sizeof(kev));
    snprintf(kev.key, sizeof(kev.key), "%s", k->key);
    snprintf(kev.text, sizeof(kev.text), "%s", k->text);
    snprintf(kev.raw_text, sizeof(kev.raw_text), "%s", k->raw_text);
    kev.key_code = k->key_code;
    kev.raw_key_code = k->raw_key_code;
    kev.alt = k->alt;
    kev.sym = k->sym;
    kev.ctrl = k->ctrl;
    kev.command = k->command;
    kev.alt_latched = k->alt_latched;
    kev.sym_latched = k->sym_latched;
    kev.ctrl_latched = k->ctrl_latched;
    kev.command_latched = k->command_latched;
    /* The hit name only has to say "a key" (kbd:) and spell Back/Escape for
     * the kernel's default-Back rule; the event itself comes from kev. */
    char hit[HIT_ID_LEN];
    if (!k->key[0]) {
        snprintf(hit, sizeof(hit), "kbd:text");
    } else {
        char lower[48];
        size_t i = 0;
        for (; k->key[i] && i < sizeof(lower) - 1; i++) {
            char c = k->key[i];
            lower[i] = (char)(c >= 'A' && c <= 'Z' ? c - 'A' + 'a' : c);
        }
        lower[i] = '\0';
        if (!strcmp(lower, " ")) snprintf(lower, sizeof(lower), "space");
        snprintf(hit, sizeof(hit), "kbd:%s", lower);
    }
    runner_set_key_event(&engine, &kev);
    dispatch_hit_input(DISPATCH_ARGS, hit, 0, 0, 0);
    runner_set_key_event(&engine, NULL);
    set_env_input(g_ctx, g_env, NULL, 0, 0, 0);
    drain_jobs(g_ctx);
    engine.pending_render = 1;
}

/* The JS thread's busy clock (js_idle_wait_ms): input, terminal output or a
 * screen change in the last JS_BUSY_MS. A render alone does not count, or a
 * 1 s env.timer would keep the thread polling at 60Hz forever. */
#define JS_BUSY_MS 1000
#define JS_IDLE_MAX_MS 100
static long long g_js_active_at;
static void js_mark_active(void) { g_js_active_at = monotonic_ms(); }

static void process_keys(void) {
    if (!g_ctx || !g_loaded) {
        HakKey drop;
        while (hak_take_key(&drop)) {}
        return;
    }
    HakKey k;
    for (int guard = 0; guard < 32 && hak_take_key(&k); guard++) { dispatch_key(&k); js_mark_active(); }
}

/* ---- glue -> JS thread --------------------------------------------------- */
static void q_post(unsigned cmds) {
    if (!g_threaded) {
        if (cmds & (Q_REPAINT | Q_RESUME)) engine.pending_render = 1;
        return;
    }
    berrry_host_lock(&g_q_mutex);
    g_q_cmds |= cmds;
    if (cmds & Q_RESUME) g_q_resumed_last = 1;
    else if (cmds & Q_PAUSE) g_q_resumed_last = 0;
    pthread_cond_signal(&g_q_cond);
    berrry_host_unlock(&g_q_mutex);
}

void android_request_repaint(void) { q_post(Q_REPAINT); }

/* One touch, stamped now (the gesture kernel times holds and flings from
 * it, not from when a busy JS thread gets to it). Moves still queued behind
 * a busy render collapse into the newest. */
static void q_touch_ex(int phase, int x, int y, double scale, int gesture) {
    berrry_host_lock(&g_q_mutex);
    QTouch t = { phase, x, y, monotonic_ms(), scale, gesture };
    if ((phase == 1 || phase == 5) && g_q_touch_n && g_q_touch[g_q_touch_n - 1].phase == phase)
        g_q_touch[g_q_touch_n - 1] = t;
    else if (g_q_touch_n < QTOUCH_MAX)
        g_q_touch[g_q_touch_n++] = t;
    else
        LOGE("touch queue full: dropped phase %d", phase);
    pthread_cond_signal(&g_q_cond);
    berrry_host_unlock(&g_q_mutex);
}

static void q_touch(int phase, int x, int y, int gesture) { q_touch_ex(phase, x, y, 1, gesture); }

/* An accessibility click (TalkBack double tap, Switch Access select,
 * uiautomator click on a virtual node): a DOWN and an UP at the target's
 * center, framebuffer px, through the path a finger takes -- the layer
 * engine sees it first, then the gesture kernel reads a still, instant touch
 * as a tap on whatever is drawn there. Any thread (the Java UI thread). */
static int g_a11y_tap_pending, g_a11y_tap_x, g_a11y_tap_y;
__attribute__((visibility("default")))
void vibe_a11y_tap(int x, int y) {
    if (!g_blk || g_blk->magic != BQJS_MAGIC) return;
    if (g_threaded) {
        q_touch(0, x, y, berrry_layers_touch(0, x, y));
        q_touch(2, x, y, berrry_layers_touch(2, x, y));
        return;
    }
    /* One thread: the glue's next tick runs it (a_tick). */
    g_a11y_tap_x = x;
    g_a11y_tap_y = y;
    __atomic_store_n(&g_a11y_tap_pending, 1, __ATOMIC_RELEASE);
}

/* Glue thread, one-thread mode: the queued accessibility tap. */
static void a11y_take_tap(void) {
    if (!__atomic_exchange_n(&g_a11y_tap_pending, 0, __ATOMIC_ACQ_REL)) return;
    int x = g_a11y_tap_x, y = g_a11y_tap_y;
    long long t = monotonic_ms();
    (void)berrry_layers_touch(0, x, y);
    touch_event(0, x, y, t);
    int gesture = berrry_layers_touch(2, x, y);
    jni_bridge_rearm_keyboard();
    touch_event(2, x, y, t);
    berrry_layers_touch_handled(gesture);
}

/* shake_android.c's drain thread: one shake -> __bus "shake" on the JS
 * thread (sync mode: on the glue thread's next tick). */
static double g_shake_g;
static int g_shake_pending;
static void shake_emit(void) {
    char payload[48];
    snprintf(payload, sizeof(payload), "{\"g\":%.2f}", g_shake_g);
    emit_event("shake", payload);
}
static void shake_fire(double g) {
    g_shake_g = g;
    if (g_threaded) q_post(Q_SHAKE);
    else __atomic_store_n(&g_shake_pending, 1, __ATOMIC_RELEASE);
}

/* ---- launch intents ---------------------------------------------------------- */
static void apply_launch_intent(struct android_app *app) {
    if (!app || !app->activity) return;
    JNIEnv *env = NULL;
    (*app->activity->vm)->AttachCurrentThread(app->activity->vm, &env, NULL);
    if (!env) return;
    jobject act = app->activity->clazz;
    jclass cls = (*env)->GetObjectClass(env, act);
    jmethodID get_intent = (*env)->GetMethodID(env, cls, "getIntent", "()Landroid/content/Intent;");
    jobject intent = get_intent ? (*env)->CallObjectMethod(env, act, get_intent) : NULL;
    (*env)->DeleteLocalRef(env, cls);
    if (!intent) { jni_clear_exception(env); return; }
    jclass icls = (*env)->GetObjectClass(env, intent);
    jmethodID get_extra = (*env)->GetMethodID(env, icls, "getStringExtra",
                                              "(Ljava/lang/String;)Ljava/lang/String;");
    jmethodID get_data = (*env)->GetMethodID(env, icls, "getDataString", "()Ljava/lang/String;");

    /* HOME has no navigate extra. Route it through the existing root-unwind
     * path so pressing Home leaves any Berrry screen, including Terminal.
     * The Home button reaches us through HomeActivity, which marks the
     * forward with the com.vibe.os.HOME extra; a bare HOME intent (an older
     * manifest) still counts. */
    jmethodID get_action = (*env)->GetMethodID(env, icls, "getAction", "()Ljava/lang/String;");
    jmethodID has_category = (*env)->GetMethodID(env, icls, "hasCategory", "(Ljava/lang/String;)Z");
    jstring action = get_action ? (jstring)(*env)->CallObjectMethod(env, intent, get_action) : NULL;
    jstring home_category = (*env)->NewStringUTF(env, "android.intent.category.HOME");
    const char *action_text = action ? (*env)->GetStringUTFChars(env, action, NULL) : NULL;
    int is_home = action_text && strcmp(action_text, "android.intent.action.MAIN") == 0 &&
        has_category && (*env)->CallBooleanMethod(env, intent, has_category, home_category);
    if (!is_home) {
        jmethodID get_bool = (*env)->GetMethodID(env, icls, "getBooleanExtra", "(Ljava/lang/String;Z)Z");
        jstring home_extra = (*env)->NewStringUTF(env, "com.vibe.os.HOME");
        is_home = get_bool && (*env)->CallBooleanMethod(env, intent, get_bool, home_extra, JNI_FALSE);
        (*env)->DeleteLocalRef(env, home_extra);
        jni_clear_exception(env);
    }
    if (action_text) (*env)->ReleaseStringUTFChars(env, action, action_text);
    if (action) (*env)->DeleteLocalRef(env, action);
    (*env)->DeleteLocalRef(env, home_category);
    if (is_home) {
        berrry_host_lock(&g_link_mutex);
        snprintf(g_pending_link, sizeof(g_pending_link), "app.home.launcher@full+scroll(columns~int)");
        g_pending_link_url[0] = '\0';
        berrry_host_unlock(&g_link_mutex);
        (*env)->DeleteLocalRef(env, icls);
        (*env)->DeleteLocalRef(env, intent);
        jni_clear_exception(env);
        return;
    }

    jstring k = (*env)->NewStringUTF(env, "navigate");
    jstring v = (jstring)(*env)->CallObjectMethod(env, intent, get_extra, k);
    if (v) {
        const char *s = (*env)->GetStringUTFChars(env, v, NULL);
        /* Any app can send this Intent: the extra gets exactly the reach of a
         * berrry:// link (app.* specs only, deeplink.h), not any widget. */
        char spec[128];
        if (s && berrry_deeplink_nav_spec(s, spec, sizeof(spec))) {
            LOGI("Intent navigate: %s", spec);
            berrry_host_lock(&g_link_mutex);
            snprintf(g_pending_link, sizeof(g_pending_link), "%s", spec);
            g_pending_link_url[0] = '\0';
            berrry_host_unlock(&g_link_mutex);
        } else if (s) {
            LOGE("Intent navigate refused (not an app spec): %.120s", s);
        }
        if (s) (*env)->ReleaseStringUTFChars(env, v, s);
        (*env)->DeleteLocalRef(env, v);
    }
    (*env)->DeleteLocalRef(env, k);

    /* berrry://app.foo@full from another app, a browser or a QR code. */
    jstring data = get_data ? (jstring)(*env)->CallObjectMethod(env, intent, get_data) : NULL;
    if (data) {
        const char *url = (*env)->GetStringUTFChars(env, data, NULL);
        char link[128];
        if (url && berrry_deeplink_spec(url, link, sizeof(link))) {
            LOGI("Intent deep link: %s", link);
            berrry_host_lock(&g_link_mutex);
            snprintf(g_pending_link, sizeof(g_pending_link), "%s", link);
            snprintf(g_pending_link_url, sizeof(g_pending_link_url), "%s", url);
            berrry_host_unlock(&g_link_mutex);
        }
        if (url) (*env)->ReleaseStringUTFChars(env, data, url);
        (*env)->DeleteLocalRef(env, data);
    }

    k = (*env)->NewStringUTF(env, "alarm");
    v = (jstring)(*env)->CallObjectMethod(env, intent, get_extra, k);
    if (v) {
        const char *s = (*env)->GetStringUTFChars(env, v, NULL);
        if (s) {
            LOGI("Intent alarm fire: %s", s);
            berrry_host_lock(&g_link_mutex);
            snprintf(g_pending_alarm, sizeof(g_pending_alarm), "%s", s);
            berrry_host_unlock(&g_link_mutex);
            (*env)->ReleaseStringUTFChars(env, v, s);
        }
        (*env)->DeleteLocalRef(env, v);
    }
    (*env)->DeleteLocalRef(env, k);
    (*env)->DeleteLocalRef(env, icls);
    (*env)->DeleteLocalRef(env, intent);
    jni_clear_exception(env);
}

/* Java VibeNativeActivity.onNewIntent (singleTask relaunch, alarm handoff),
 * on the UI thread. a_shutdown frees g_blk on the glue thread, so the engine
 * is only touched while g_intent_live says it is up, under g_intent_mutex,
 * which a_shutdown takes to clear it before tearing anything down. A rescue
 * request is handed to the JS thread (js_tick) rather than flipping the boot
 * guard's screen from here. */
static pthread_mutex_t g_intent_mutex = PTHREAD_MUTEX_INITIALIZER;
static int g_intent_live;              /* under g_intent_mutex */
static _Atomic int g_rescue_intent;    /* UI -> JS: the intent asked for rescue */

__attribute__((visibility("default")))
void vibe_handle_new_intent(void) {
    pthread_mutex_lock(&g_intent_mutex);
    if (g_intent_live && g_app && g_blk && g_blk->magic == BQJS_MAGIC) {
        if (hab_intent_wants_rescue(g_app)) atomic_store(&g_rescue_intent, 1);   /* restart on the next tick */
        apply_launch_intent(g_app);
        q_post(Q_REPAINT);
    }
    pthread_mutex_unlock(&g_intent_mutex);
}

static void intent_live_set(int live) {
    pthread_mutex_lock(&g_intent_mutex);
    g_intent_live = live;
    pthread_mutex_unlock(&g_intent_mutex);
}

/* An arrival from outside starts from the root: reset the nav stack, then push. */
static char *read_small_file(const char *path, size_t cap);
static void apply_pending_link(void) {
    if (!g_ctx || !g_loaded) return;
    char link[sizeof(g_pending_link)], url[sizeof(g_pending_link_url)];
    berrry_host_lock(&g_link_mutex);
    memcpy(link, g_pending_link, sizeof(link));
    memcpy(url, g_pending_link_url, sizeof(url));
    g_pending_link[0] = '\0';
    g_pending_link_url[0] = '\0';
    berrry_host_unlock(&g_link_mutex);
    if (!link[0]) return;
    char *target = find_widget_file_for_spec(&engine, link, "index.js");
    if (!target) {
        LOGI("Link to %s ignored: no such widget in this build", link);
        return;
    }
    free(target);
    /* Only the params the app names in its link-params file (deeplink.h). */
    char params[512] = "{}";
    char *allow_path = strchr(url, '?') ? find_widget_file_for_spec(&engine, link, "link-params") : NULL;
    if (allow_path) {
        char *allowed = read_small_file(allow_path, 256);
        if (allowed) berrry_deeplink_params(url, allowed, params, sizeof(params));
        free(allowed);
        free(allow_path);
    }
    /* Params name another instance: push even when that app is on screen. */
    int has_params = strcmp(params, "{}") != 0;
    if (has_params || !g_spec || strcmp(g_spec, link) != 0) {
        if (unwind_route_to_root(g_ctx, &engine, &g_module, g_env, &g_state_path,
                                 &g_spec, &g_widget_path, &g_routes) >= 0 &&
            (has_params || !g_spec || strcmp(g_spec, link) != 0)) {
            kernel_nav_request(g_ctx, "push", link, params);
        }
    }
    g_touching = 0;
    engine.pending_render = 1;
}

/* ---- file triggers ------------------------------------------------------------ */
static char *read_small_file(const char *path, size_t cap) {
    FILE *f = fopen(path, "r");
    if (!f) return NULL;
    char *buf = (char *)malloc(cap);
    if (!buf) { fclose(f); return NULL; }
    size_t n = fread(buf, 1, cap - 1, f);
    buf[n] = '\0';
    fclose(f);
    return buf;
}

/* claude-query.json -> __bus "claude_query" (services/claude_bridge). */
static void check_claude_query(void) {
    static long long last;
    long long now = monotonic_ms();
    if (now - last < 1000) return;
    last = now;
    const char *path = VIBE_ROOT "/claude-query.json";
    if (access(path, F_OK) != 0) return;
    char *q = read_small_file(path, 65536);
    unlink(path);
    if (q && q[0]) {
        emit_event("claude_query", q);
        engine.pending_render = 1;
    }
    free(q);
}

static void dump_terminal(const BerrryTerminal *t, const char *path) {
    FILE *f = fopen(path, "w");
    if (!f) return;
    for (int y = 0; y < t->rows && y < TERM_MAX_ROWS; y++) {
        char line[TERM_MAX_COLS * 4 + 1];
        size_t used = 0, keep = 0;
        for (int x = 0; x < t->cols && x < TERM_MAX_COLS; x++) {
            uint32_t c = t->cells[y][x].ch;
            if (c == 0) c = ' ';
            if (c < 0x80) line[used++] = (char)c;
            else if (c < 0x800) { line[used++] = (char)(0xc0 | (c >> 6)); line[used++] = (char)(0x80 | (c & 0x3f)); }
            else if (c < 0x10000) {
                line[used++] = (char)(0xe0 | (c >> 12));
                line[used++] = (char)(0x80 | ((c >> 6) & 0x3f));
                line[used++] = (char)(0x80 | (c & 0x3f));
            } else {
                line[used++] = (char)(0xf0 | (c >> 18));
                line[used++] = (char)(0x80 | ((c >> 12) & 0x3f));
                line[used++] = (char)(0x80 | ((c >> 6) & 0x3f));
                line[used++] = (char)(0x80 | (c & 0x3f));
            }
            if (c != ' ') keep = used;
        }
        line[keep] = '\0';
        fprintf(f, "%s\n", line);
    }
    fclose(f);
}

static void check_term_dump(void) {
    static long long last;
    long long now = monotonic_ms();
    if (now - last < 1000) return;
    last = now;
    const char *req = VIBE_ROOT "/term_dump_req";
    if (access(req, F_OK) != 0) return;
    unlink(req);
    if (!engine.terminals) return;
    for (int i = 0; i < MAX_TERMINALS; i++) {
        BerrryTerminal *t = &engine.terminals[i];
        if (t->master_fd < 0 && !t->alive) continue;
        char path[256];
        snprintf(path, sizeof(path), VIBE_ROOT "/term_dump_%d.txt", i);
        dump_terminal(t, path);
        if (i == 0) dump_terminal(t, VIBE_ROOT "/term_dump.txt");
    }
}

/* One full-screen frame of `spec` as an embedded-free child of a throwaway
 * module, through the real render path (frame hooks, layers bracket). */
static void testbed_render_frame(const char *spec) {
    JSValue fn = JS_Eval(g_ctx,
        "(function(spec){return {render:function(ctx,env){ctx.clear('#ffffff');"
        "env.render(spec,{x:0,y:0,w:env.w,h:env.h});}};})",
        strlen("(function(spec){return {render:function(ctx,env){ctx.clear('#ffffff');"
               "env.render(spec,{x:0,y:0,w:env.w,h:env.h});}};})"),
        "<testbed>", JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(fn)) { dump_exception(g_ctx); return; }
    JSValue arg = JS_NewString(g_ctx, spec);
    JSValue mod = JS_Call(g_ctx, fn, JS_UNDEFINED, 1, (JSValueConst *)&arg);
    JS_FreeValue(g_ctx, arg);
    JS_FreeValue(g_ctx, fn);
    if (JS_IsException(mod)) { dump_exception(g_ctx); return; }
    set_env_input(g_ctx, g_env, NULL, 0, 0, 0);
    (void)render_frame(g_ctx, &engine, mod, g_drawing, g_env);
    JS_FreeValue(g_ctx, mod);
}

/* Testbed paths stay under VIBE_ROOT: a request (a file any app could write
 * while the legacy triggers are on, or a BCP peer) must not make the app read
 * or write its own private files on someone else's behalf. */
static int testbed_path_ok(const char *p) {
    size_t n = strlen(VIBE_ROOT);
    return p && strncmp(p, VIBE_ROOT "/", n + 1) == 0 && !strstr(p, "/../") &&
           !strstr(p, "/./") && !(strlen(p) >= 3 && !strcmp(p + strlen(p) - 3, "/.."));
}

/* Render `spec` full screen into a PNG at `out`. Seed: the instance's state,
 * from a file (state_path) or inline JSON (state_json); either may be NULL.
 * 0 ok, -1 failed (err says why). */
static int testbed_run(const char *spec, const char *state_path, const char *state_json,
                       const char *out, char *err, size_t err_len) {
    if (!spec || !spec[0]) { snprintf(err, err_len, "spec is required"); return -1; }
    if (!g_ctx || !g_loaded) { snprintf(err, err_len, "the app is not loaded"); return -1; }
    if (!testbed_path_ok(out)) { snprintf(err, err_len, "output must be under %s", VIBE_ROOT); return -1; }
    if (state_path && state_path[0] && !testbed_path_ok(state_path)) {
        snprintf(err, err_len, "state must be under %s", VIBE_ROOT);
        return -1;
    }
    LOGI("Testbed: rendering %s -> %s", spec, out);
    if ((state_path && state_path[0]) || state_json) {
        /* A live instance would ignore the seed: close it, then seed its file. */
        JSValue closer = JS_Eval(g_ctx, "(function(e,s){try{e.close(s);}catch(x){}})",
                                 strlen("(function(e,s){try{e.close(s);}catch(x){}})"),
                                 "<testbed>", JS_EVAL_TYPE_GLOBAL);
        if (!JS_IsException(closer)) {
            JSValue args[2] = { JS_DupValue(g_ctx, g_env), JS_NewString(g_ctx, spec) };
            JSValue r = JS_Call(g_ctx, closer, JS_UNDEFINED, 2, (JSValueConst *)args);
            JS_FreeValue(g_ctx, r);
            JS_FreeValue(g_ctx, args[0]);
            JS_FreeValue(g_ctx, args[1]);
        }
        JS_FreeValue(g_ctx, closer);
        size_t len = 0;
        char *seed = state_json ? strdup(state_json) : read_file(state_path, &len);
        if (state_json && seed) len = strlen(seed);
        char dst[1024];
        if (seed && android_state_file(spec, NULL, dst, sizeof(dst))) {
            (void)write_file_atomic(dst, seed, len, 0);
        }
        free(seed);
    }
    testbed_render_frame(spec);
    /* Settle async-gated widgets (providers, permissions, http): pump what the
     * main loop pumps and redraw until two quiet passes, ~3s at most. */
    int quiet = 0;
    for (int i = 0; i < 60 && quiet < 2; i++) {
        usleep(50 * 1000);
        int busy = 0;
        if (net_pump() > 0) busy = 1;
        if (jni_bridge_pump() > 0) busy = 1;
        drain_jobs(g_ctx);
        testbed_render_frame(spec);
        quiet = busy ? 0 : quiet + 1;
    }
    int ok = engine.base && stbi_write_png(out, engine.width, engine.height, 4, engine.base, engine.width * 4);
    if (ok) {
        LOGI("Testbed: saved %s", out);
    } else {
        LOGE("Testbed: failed to save %s", out);
        snprintf(err, err_len, "cannot write %s", out);
    }
    engine.pending_render = 1;
    return ok ? 0 : -1;
}

/* Legacy: VIBE_ROOT/testbed.json (berrry_legacy_triggers), parsed as JSON
 * by QuickJS: {spec, state?: path, output?}. Runs from js_tick with the
 * context loaded. */
static char *js_str_prop(JSContext *ctx, JSValueConst obj, const char *name);
static void check_testbed(void) {
    static long long last;
    long long now = monotonic_ms();
    if (now - last < 1000) return;
    last = now;
    const char *req = VIBE_ROOT "/testbed.json";
    if (access(req, F_OK) != 0) return;
    char *buf = read_small_file(req, 2048);
    unlink(req);
    if (!buf || !g_ctx) { free(buf); return; }
    JSValue o = JS_ParseJSON(g_ctx, buf, strlen(buf), "testbed.json");
    free(buf);
    if (JS_IsException(o)) {
        LOGE("Testbed: testbed.json is not valid JSON");
        JS_FreeValue(g_ctx, JS_GetException(g_ctx));
        return;
    }
    char *spec = NULL, *state = NULL, *out = NULL, err[256] = "";
    if (JS_IsObject(o)) {
        spec = js_str_prop(g_ctx, o, "spec");
        state = js_str_prop(g_ctx, o, "state");
        out = js_str_prop(g_ctx, o, "output");
    }
    JS_FreeValue(g_ctx, o);
    const char *dst = out && out[0] ? out : VIBE_ROOT "/testbed-output.png";
    if (testbed_run(spec, state, NULL, dst, err, sizeof(err)) != 0 && err[0])
        LOGE("Testbed: %s", err);
    free(spec); free(state); free(out);
}

static char *js_str_prop(JSContext *ctx, JSValueConst obj, const char *name) {
    JSValue v = JS_GetPropertyStr(ctx, obj, name);
    char *out = NULL;
    if (JS_IsString(v)) {
        const char *s = JS_ToCString(ctx, v);
        if (s) { out = strdup(s); JS_FreeCString(ctx, s); }
    }
    JS_FreeValue(ctx, v);
    return out;
}

/* Control-protocol methods this host answers itself (engine/bcp.c).
 *   testbed.render {spec, state?: path | object, output?} -> {path, width, height} */
static int android_bcp_method(JSContext *ctx, const char *method, JSValueConst params,
                              JSValue *result, char *err, size_t err_len) {
    if (strcmp(method, "testbed.render") != 0) return 0;
    char *spec = js_str_prop(ctx, params, "spec");
    char *out = js_str_prop(ctx, params, "output");
    char *state_path = js_str_prop(ctx, params, "state");
    char *state_json = NULL;
    if (!state_path) {
        JSValue sv = JS_GetPropertyStr(ctx, params, "state");
        if (JS_IsObject(sv)) {
            JSValue s = JS_JSONStringify(ctx, sv, JS_UNDEFINED, JS_UNDEFINED);
            const char *c = JS_IsString(s) ? JS_ToCString(ctx, s) : NULL;
            if (c) { state_json = strdup(c); JS_FreeCString(ctx, c); }
            JS_FreeValue(ctx, s);
        }
        JS_FreeValue(ctx, sv);
    }
    const char *dst = out ? out : VIBE_ROOT "/testbed-output.png";
    int rc = testbed_run(spec, state_path, state_json, dst, err, err_len);
    if (rc == 0) {
        JSValue o = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, o, "path", JS_NewString(ctx, dst));
        JS_SetPropertyStr(ctx, o, "width", JS_NewInt32(ctx, engine.width));
        JS_SetPropertyStr(ctx, o, "height", JS_NewInt32(ctx, engine.height));
        *result = o;
    }
    free(spec); free(out); free(state_path); free(state_json);
    return rc == 0 ? 1 : -1;
}

static int changed_is_js(void) {
    for (int i = 0; i < g_hr.changed_count; i++) {
        const char *f = g_hr.changed_files[i];
        size_t n = strlen(f);
        if (n > 3 && strcmp(f + n - 3, ".js") == 0) return 1;
    }
    return 0;
}

/* ---- the VibeAPI ---------------------------------------------------------- */
static void sigusr1_noop(int sig) { (void)sig; }

static int read_boot_spec(char *out, size_t n) {
    char boot_path[1024];
    snprintf(boot_path, sizeof(boot_path), "%s/boot", vibe_root());
    FILE *f = fopen(boot_path, "r");
    if (!f) return 0;
    char line[256];
    int found = 0;
    while (!found && fgets(line, sizeof(line), f)) {
        size_t len = strlen(line);
        while (len && (line[len - 1] == '\n' || line[len - 1] == '\r' || line[len - 1] == ' ')) line[--len] = '\0';
        if (!len || line[0] == '#') continue;
        snprintf(out, n, "%s", line);
        found = 1;
    }
    fclose(f);
    return found;
}

/* Point options at the active root (paths.h: Dev /sdcard, Normal private). */
static void setup_paths(void) {
    options.module_root_path = PLATFORM_DIR;
    snprintf(g_opt_stdlib, sizeof(g_opt_stdlib), "%s/lib/_stdlib.js", PLATFORM_DIR);
    options.stdlib_path = g_opt_stdlib;
    /* Inter is the UI face; without it the engine falls back to
     * fonts_dir/default.ttf. Its -Bold sibling backs setFont(n, "bold").
     * A root with no fonts yet (first launch, before any code is installed)
     * borrows the system face so the chooser and rescue can still print. */
    snprintf(g_opt_font, sizeof(g_opt_font), "%sInter-Regular.ttf", FONTS_DIR);
    if (access(g_opt_font, R_OK) != 0 && access(VIBE_ROOT "/fonts/Inter-Regular.ttf", R_OK) == 0)
        snprintf(g_opt_font, sizeof(g_opt_font), "%s", VIBE_ROOT "/fonts/Inter-Regular.ttf");
    if (access(g_opt_font, R_OK) != 0 && access("/system/fonts/Roboto-Regular.ttf", R_OK) == 0)
        snprintf(g_opt_font, sizeof(g_opt_font), "/system/fonts/Roboto-Regular.ttf");
    options.font_path = g_opt_font;
    snprintf(g_opt_fonts_dir, sizeof(g_opt_fonts_dir), "%s/fonts", vibe_root());
    options.fonts_dir = g_opt_fonts_dir;
    snprintf(g_opt_data, sizeof(g_opt_data), "%s/data", vibe_root());
    options.data_root_path = g_opt_data;
    snprintf(g_opt_widget, sizeof(g_opt_widget),
             "%s/apps/system/home_launcher@full+scroll__columns~int/index.js", PLATFORM_DIR);
    options.widget_path = g_opt_widget;
    /* Dev keeps the stdlib's /sdcard literals (unchanged since before modes). */
    options.vibe_root = vibe_paths_dev() ? NULL : vibe_root();
    options.vibe_home = vibe_paths_dev() ? NULL : vibe_home();
}

static void setup_options(void) {
    memset(&options, 0, sizeof(options));
    setup_paths();
    options.interactive = 1;
    options.refresh_mode = REFRESH_NONE;
    options.dpi_override = g_dpi;
    options.fallback_w = g_blk->window_w > 0 ? g_blk->window_w : 600;
    options.fallback_h = g_blk->window_h > 0 ? g_blk->window_h : 800;
    options.state_path = g_opt_state;
}

/* After initialize_runner: the boot spec (vibe/boot) names the root screen. */
static void resolve_boot(void) {
    char boot[256] = "app.home.launcher@full+scroll(columns~int)";
    (void)read_boot_spec(boot, sizeof(boot));
    char *path = find_index_path_for_spec(&engine, boot);
    if (path) {
        snprintf(g_opt_widget, sizeof(g_opt_widget), "%s", path);
        free(path);
    } else {
        LOGE("Boot spec %s not found; using the home launcher", boot);
        snprintf(boot, sizeof(boot), "app.home.launcher@full+scroll(columns~int)");
    }
    char *spec = spec_for_widget_path(&engine, g_opt_widget);
    char *sp = state_path_for_route(NULL, spec ? spec : boot, NULL);
    if (sp) snprintf(g_opt_state, sizeof(g_opt_state), "%s", sp);
    else snprintf(g_opt_state, sizeof(g_opt_state), "%shome.json", STATE_DIR);
    free(sp);
    free(spec);
}

/* Replace the context: after leaving or entering rescue, or a mode switch
 * that moved the active root (host_android_boot.c decides; this does it). */
static void host_restart(void) {
    LOGI("Restart: %s", hab_screen() == HAB_CODE ? "code tree" : "built-in rescue");
    stop_context();
    setup_paths();
    options.state_path = g_opt_state;
    free(engine.module_root);
    engine.module_root = strdup(PLATFORM_DIR);
    free(engine.data_root);
    engine.data_root = strdup(options.data_root_path);
    free_path_cache(&engine);
    resolve_boot();
    hab_apply_options(&options);
    hotreload_destroy(&g_hr);
    hotreload_init(&g_hr, PLATFORM_DIR);
    jni_bridge_hide_keyboard();
    webview_hide();
    camera_android_stop();
    g_touching = 0;
    if (start_context() == 0) engine.pending_render = 1;
}

static void a_startup(struct android_app *app, int reload) {
    /* A second activity in this process (an older loader without
     * glue_guard.h): touch no global, the live engine owns them all. */
    if (!reload && g_blk && g_blk->app != app) {
        LOGE("startup: second activity while the engine runs for another; refused");
        if (app->activity) gg_yield(app);
        return;
    }
    g_app = app;
    HostBlock *b = reload ? (HostBlock *)app->userData : NULL;
    if (b && (b->magic != BQJS_MAGIC || b->version != BQJS_VERSION ||
              b->struct_size > VIBE_APP_ALLOC_SIZE)) {
        /* Another runtime's block (or an older layout): leave it alone and
         * cold-start. Its PTYs, if any, are orphaned. */
        LOGI("Hot reload: block %08x v%u is not ours, cold start", b->magic, b->version);
        b = NULL;
        reload = 0;
    }
    if (!b) {
        _Static_assert(sizeof(HostBlock) <= VIBE_APP_ALLOC_SIZE, "HostBlock exceeds the loader block");
        b = (HostBlock *)calloc(1, VIBE_APP_ALLOC_SIZE);
        if (!b) { LOGE("HostBlock alloc failed"); return; }
        b->magic = BQJS_MAGIC;
        b->version = BQJS_VERSION;
        b->app = app;
        b->running = 1;
        app->userData = b;
    }
    b->struct_size = (uint32_t)sizeof(HostBlock);
    b->app = app;
    g_blk = b;

    signal(SIGUSR1, sigusr1_noop);
    log_redirect_start();
    apply_debug_props();

    net_init(app);
    jni_bridge_init(app);
    hak_attach();
    (void)shake_android_attach(shake_fire);
    webview_init(app);
    webview_set_app(app);

    int dpi = app->config ? AConfiguration_getDensity(app->config) : 0;
    if (dpi == ACONFIGURATION_DENSITY_DEFAULT || dpi == ACONFIGURATION_DENSITY_NONE || dpi <= 0) dpi = 160;
    g_dpi = dpi;

    /* Mode, paths and the boot guard before anything reads a path
     * (host_android_boot.c). A cold start counts against the guard; a .so
     * swap does not. The launch intent can ask for rescue directly. */
    hab_startup(app, !reload);
    if (!reload && hab_intent_wants_rescue(app)) {
        hab_request_rescue("manual");
        (void)hab_take_restart();   /* nothing to restart yet */
    }
    setup_options();
    berrry_engine_set_host(android_host());
    if (initialize_runner(&engine, &options) != 0) {
        LOGE("initialize_runner failed");
        return;
    }
    /* The control protocol (engine/bcp.c, docs/control-protocol.md): an
     * abstract socket only this app, adb shell (2000) and root may use. */
    {
        unsigned uids[3] = { (unsigned)getuid(), 2000u, 0u };
        if (berrry_bcp_listen_unix(BCP_SOCKET_NAME, uids, 3) > 0)
            LOGI("control socket %s", BCP_SOCKET_NAME);
        else
            LOGE("control socket %s: not listening (another copy of the app holds it?)", BCP_SOCKET_NAME);
    }
    /* TCP: off unless setprop debug.vibe.bridge_port N; loopback unless
     * debug.vibe.bridge_bind lan; token in app-private files/bridge.json. */
    /* Normal mode never listens beyond loopback (docs/security-modes.md). */
    if (!berrry_host_dev_mode()) setenv("BERRRY_BRIDGE_BIND", "local", 1);
    if (berrry_bridge_net_start(NULL, APP_PRIVATE_DIR, 0) > 0)
        LOGI("vibe-data bridge on port %s", getenv("BERRRY_BRIDGE_PORT"));
    if (reload && b->saved_terms) {
        if (b->saved_term_size == sizeof(BerrryTerminal)) {
            free(engine.terminals);
            engine.terminals = b->saved_terms;
        } else {
            LOGE("Terminal layout changed across the swap; shells orphaned");
        }
        b->saved_terms = NULL;
    }
    resolve_boot();
    if (!reload) {
        /* A cold start opens at the root, as the old JSC runtime does; a reload
         * restores the route stack it saved on the way out. */
        char *routes = route_session_path_for_state(g_opt_state);
        if (routes) { unlink(routes); free(routes); }
        apply_launch_intent(app);
    }
    hab_apply_options(&options);
    hotreload_init(&g_hr, PLATFORM_DIR);
    const char *js_thread = getenv("BERRRY_JS_THREAD");
    g_threaded = !(js_thread && !strcmp(js_thread, "0"));
    berrry_layers_set_locking(g_threaded);
    if (g_threaded) {
        /* a .so swap gets no INIT_WINDOW */
        if (app->window) g_q_cmds |= Q_WINDOW;
        if (!js_thread_start()) {
            LOGE("JS thread failed to start; running JS on the glue thread");
            g_threaded = 0;
            berrry_layers_set_locking(0);
        }
    }
    if (!g_threaded) {
        (void)start_context();
        if (app->window) window_setup(app);
    }
    intent_live_set(1);
    LOGI("%s complete: QuickJS engine (%s), %ddpi", reload ? "Hot reload" : "Startup",
         g_threaded ? "JS thread" : "glue thread", g_dpi);
}

static unsigned g_nav_gen_seen;   /* engine.nav_gen js_tick last acted on */
static int g_nav_depth_seen;       /* g_routes.count then */

static int js_tick(void) {
    if (!g_blk) return 0;
    if (hak_take_ime_pulse() || hak_take_needs_render()) {
        process_keys();
        engine.pending_render = 1;
        js_mark_active();
    }
    if (hotreload_check(&g_hr) && changed_is_js()) {
        /* In rescue the code tree is not running: only a rescue that a
         * failed load opened retries it on an edit. */
        if (!options.rescue) reload_context(g_hr.changed_files[0]);
        else if (hab_retry_on_edit()) host_restart();
    }
    if (atomic_exchange(&g_rescue_intent, 0)) hab_request_rescue("manual");
    if (hab_take_restart()) host_restart();
    hab_tick(monotonic_ms());
    if (!g_ctx || !g_loaded) return 0;

    if (drain_terminal_output(&engine)) { engine.pending_render = 1; js_mark_active(); }
    if (engine.terminals) {
        for (int i = 0; i < MAX_TERMINALS; i++) {
            if (!engine.terminals[i].bell_pending) continue;
            engine.terminals[i].bell_pending = 0;
            char payload[32];
            snprintf(payload, sizeof(payload), "{\"tab\":%d}", i);
            emit_event("terminal_bell", payload);
        }
    }
    if (net_pump() > 0) engine.pending_render = 1;
    (void)pcm_pump(g_ctx);   /* settles env.pcm.write promises; no repaint */
    if (jni_bridge_pump() > 0) engine.pending_render = 1;
    if (webview_pump() > 0) engine.pending_render = 1;
    drain_jobs(g_ctx);
    if (services_tick(g_ctx)) engine.pending_render = 1;
    drain_jobs(g_ctx);
    /* The old /sdcard trigger files, for one more release and Dev mode only
     * (berrry_legacy_triggers: in Normal any app with storage access could
     * write them). Rescue answers neither them nor the control protocol.
     * Each is checked once a second: a stat on /sdcard (FUSE) costs ~1.5 ms
     * on the MP01, and the CLI only falls back to them without a socket. */
    if (!options.rescue && berrry_bridge_net_drain(g_ctx, g_env, PLATFORM_DIR) > 0) engine.pending_render = 1;
    if (berrry_legacy_triggers() && !options.rescue) {
        check_claude_query();
        check_term_dump();
        check_testbed();
    }
    if (!options.rescue) apply_pending_link();

    int navigated = handle_pending_navigation(g_ctx, &engine, &g_module, g_drawing, g_env, &options,
                                              &g_state_path, &g_spec, &g_widget_path, &g_routes);
    if (navigated > 0) g_touching = 0;
    /* The keyboard and the web overlay belong to the screen that left. A
     * navigation also drains inside input dispatch (engine/input.c: a tap on
     * a search result pops the search screen), which this call never sees, so
     * go by the engine's screen-change count: the IME stayed up over the map.
     * A push re-arms the IME: the destination may raise it at once. */
    if (engine.nav_gen != g_nav_gen_seen) {
        jni_bridge_hide_keyboard();
        if (g_routes.count > g_nav_depth_seen) jni_bridge_rearm_keyboard();
        webview_hide();
        engine.pending_render = 1;
        js_mark_active();
    }
    g_nav_gen_seen = engine.nav_gen;
    g_nav_depth_seen = g_routes.count;
    long long now = monotonic_ms();
    if (g_touching && g_press_at && now >= g_press_at) {
        g_press_at = 0;
        dispatch_press_feedback(g_ctx, &engine, g_env, g_down_x, g_down_y);
        set_env_input(g_ctx, g_env, NULL, 0, 0, 0);
        drain_jobs(g_ctx);
        engine.pending_render = 1;
    }
    if (g_timeout_at && now >= g_timeout_at) {
        g_timeout_at = 0;
        engine.pending_render = 1;
    }
    if (g_next_tick && now >= g_next_tick) engine.pending_render = 1;
    {
        static long long last_svc_save;
        if (now - last_svc_save > 1000) { last_svc_save = now; services_save_all(g_ctx); }
    }
    int layers_due = berrry_layers_wait_ms(&engine) == 0;
    if (!engine.pending_render && !layers_due) {
        (void)persist_state_if_due(g_ctx, g_env, &options, g_state_path, g_spec, &g_routes);
        return 0;
    }
    return g_blk->window_ready && g_app && g_app->window;
}

/* ---- accessibility ----------------------------------------------------------
 * While a service is on (TalkBack, Switch Access, uiautomator), every frame
 * hands the tap targets (engine/input.c runner_tap_targets: zones, then the
 * retained tree's layer targets) with their labels to VibeNativeActivity's
 * AccessibilityView, which exposes them as virtual nodes; only when the list
 * changed, since labels need JS. Off: one atomic load per frame. ACTION_CLICK
 * comes back as vibe_a11y_tap. docs/architecture.md, "Accessibility". */
static HitZone g_a11y_sent[MAX_HIT_ZONES];
static int g_a11y_sent_n = -1, g_a11y_sent_gen, g_a11y_sent_w, g_a11y_sent_h;

/* JS thread, after a frame. */
static void a11y_publish(void) {
    int gen = jni_bridge_a11y_generation();
    if (!gen) { g_a11y_sent_n = -1; return; }
    static HitZone zones[MAX_HIT_ZONES];
    static char labels[MAX_HIT_ZONES][128];
    static const char *idp[MAX_HIT_ZONES], *labelp[MAX_HIT_ZONES];
    static int rects[MAX_HIT_ZONES * 4];
    int n = runner_tap_targets(&engine, zones, MAX_HIT_ZONES);
    if (gen == g_a11y_sent_gen && n == g_a11y_sent_n && engine.width == g_a11y_sent_w &&
        engine.height == g_a11y_sent_h && !memcmp(zones, g_a11y_sent, sizeof(HitZone) * (size_t)n))
        return;
    for (int i = 0; i < n; i++) {
        tap_target_label(g_ctx, g_env, zones[i].id, labels[i], sizeof(labels[i]));
        idp[i] = zones[i].id;
        labelp[i] = labels[i];
        rects[i * 4] = zones[i].x; rects[i * 4 + 1] = zones[i].y;
        rects[i * 4 + 2] = zones[i].w; rects[i * 4 + 3] = zones[i].h;
    }
    jni_bridge_a11y_publish(engine.width, engine.height, n, idp, labelp, rects);
    memcpy(g_a11y_sent, zones, sizeof(HitZone) * (size_t)n);
    g_a11y_sent_n = n;
    g_a11y_sent_gen = gen;
    g_a11y_sent_w = engine.width;
    g_a11y_sent_h = engine.height;
}

static void js_render(void) {
    if (!g_ctx || !g_loaded || !g_blk || !g_blk->window_ready) return;
    if (engine.pending_render || (g_next_tick && monotonic_ms() >= g_next_tick)) {
        set_env_input(g_ctx, g_env, NULL, 0, 0, 0);
        (void)render_persist_frame_to_state_report(g_ctx, &engine, g_module, g_drawing, g_env,
                                                    &options, g_state_path, 0, g_spec, &g_routes);
        camera_android_frame_end();
        drain_jobs(g_ctx);
        a11y_publish();
        return;
    }
    /* A layer-only frame (software compositor): no JS. Its layers may have
     * moved (a page settled), so the targets are checked all the same. */
    if (berrry_layers_wait_ms(&engine) == 0 && berrry_layers_frame(&engine)) android_present(&engine);
    a11y_publish();
}

static void js_save_all(void) {
    if (!g_ctx || !g_loaded) return;
    save_state(g_ctx, g_env, g_state_path);
    save_route_session(g_ctx, g_env, &options, g_spec, &g_routes);
    services_save_all(g_ctx);
}

/* How long the JS thread may sleep with nothing queued. Busy (a render,
 * touch, key or command in the last second): one 60Hz slot, so the polled
 * sources (PTY output, inotify, file triggers) stay prompt. Idle: until the
 * next env timer, timeout, service tick or software layer frame, at most
 * JS_IDLE_MAX_MS; producers on other threads end it early (android_wake_js:
 * JNI/proxy/net results, IME keys, GL repaints; the glue's q_post/q_touch;
 * berrry_bridge_wake for BCP). */

static int js_idle_wait_ms(void) {
    long long now = monotonic_ms();
    if (now - g_js_active_at < JS_BUSY_MS) return 16;
    long long due = now + JS_IDLE_MAX_MS;
    long long svc = services_next_due_ms();
    if (svc && svc < due) due = svc;
    /* Without a window nothing draws, so a due timer or frame stays due:
     * only services count then, and an overdue one waits a 60Hz slot. */
    int can_draw = g_blk && g_blk->window_ready && g_app && g_app->window;
    if (can_draw) {
        if (g_next_tick && g_next_tick < due) due = g_next_tick;
        if (g_timeout_at && g_timeout_at < due) due = g_timeout_at;
        if (g_touching && g_press_at && g_press_at < due) due = g_press_at;
        int lw = berrry_layers_wait_ms(&engine);   /* may raise pending_render */
        if (lw >= 0 && now + lw < due) due = now + lw;
        if (engine.pending_render) return 0;
    }
    if (due > now) return (int)(due - now);
    return can_draw ? 0 : 16;
}

/* `setprop debug.vibe.frameprobe 2`: one line per JS-thread pass that did
 * work, so a transition's timeline shows JS (input, tick, render) next to
 * the GL thread's frameprobe lines. */
static int js_probe_on(void) {
    static int cached = -1;
    if (cached < 0) {
        char v[8] = {0};
        cached = prop_get("debug.vibe.frameprobe", v, sizeof(v)) && v[0] == '2';
    }
    return cached;
}

static void *js_thread_main(void *arg) {
    (void)arg;
    name_this_thread("berrry.js");
    /* Attached for the thread's life, so every env.jni call skips the attach.
     * The name goes in the attach args too: ART renames an unnamed attach
     * to "Thread-N". */
    JavaVM *vm = g_app && g_app->activity ? g_app->activity->vm : NULL;
    JNIEnv *jenv = NULL;
    JavaVMAttachArgs attach = { JNI_VERSION_1_6, "berrry.js", NULL };
    if (vm) (*vm)->AttachCurrentThread(vm, &jenv, &attach);
    (void)start_context();
    static QTouch touches[QTOUCH_MAX];
    int want = 0;
    for (;;) {
        int wait = want ? 0 : js_idle_wait_ms();
        berrry_host_lock(&g_q_mutex);
        if (wait > 0 && !g_q_stop && !g_q_cmds && !g_q_touch_n) {
            /* Nothing due: sleep until something is (js_idle_wait_ms), or
             * until another thread posts work. */
            g_js_idle = 1;
            pthread_cond_broadcast(&g_done_cond);
            struct timespec ts;
            berrry_cond_deadline(&ts, wait);
            pthread_cond_timedwait(&g_q_cond, &g_q_mutex, &ts);
            g_js_idle = 0;
        }
        if (g_q_stop) { berrry_host_unlock(&g_q_mutex); break; }
        unsigned cmds = g_q_cmds;
        int resumed_last = g_q_resumed_last;
        g_q_cmds = 0;
        int n = g_q_touch_n;
        memcpy(touches, g_q_touch, (size_t)n * sizeof(QTouch));
        g_q_touch_n = 0;
        berrry_host_unlock(&g_q_mutex);

        if (cmds & Q_WINDOW) window_setup(g_app);
        /* Both in one batch: replay them in the order they happened, so JS
         * ends in the state the activity is actually in. */
        int pause_first = (cmds & Q_PAUSE) && (cmds & Q_RESUME) && resumed_last;
        if (pause_first) { emit_event("app_pause", NULL); js_save_all(); }
        if (cmds & Q_RESUME) {
            /* Resume then pause: the glue thread already ran gl_pause(). */
            if (!(cmds & Q_PAUSE) || resumed_last) gl_resume();
            emit_event("app_resume", NULL);
        }
        if (cmds & (Q_RESUME | Q_REPAINT)) engine.pending_render = 1;
        if ((cmds & Q_PAUSE) && !pause_first) { emit_event("app_pause", NULL); js_save_all(); }
        if (cmds & Q_SAVE) js_save_all();
        if (cmds & Q_SHAKE) shake_emit();
        int probe = js_probe_on();
        long long p0 = probe ? monotonic_us() : 0;
        for (int i = 0; i < n; i++) {
            /* Hit zones commit on UP; a hide during the DOWN feedback frame
             * must not suppress the destination's keyboard. */
            if (touches[i].phase >= 4) {
                pinch_event(touches[i].phase - 4, touches[i].scale, touches[i].x, touches[i].y);
                continue;
            }
            if (touches[i].phase == 2) jni_bridge_rearm_keyboard();
            touch_event(touches[i].phase, touches[i].x, touches[i].y, touches[i].t);
            if (touches[i].phase >= 2) berrry_layers_touch_handled(touches[i].gesture);
        }
        process_keys();
        long long p1 = probe ? monotonic_us() : 0;
        unsigned nav0 = engine.nav_gen;
        want = js_tick();
        long long p2 = probe ? monotonic_us() : 0;
        if (n || cmds) js_mark_active();
        if (want) js_render();
        if (probe && (want || n || nav0 != engine.nav_gen || p2 - p1 > 4000)) {
            long long p3 = monotonic_us();
            LOGI("jsprobe in=%lldus tick=%lldus render=%lldus touches=%d nav=%u",
                 p1 - p0, p2 - p1, want ? p3 - p2 : 0, n, engine.nav_gen);
        }
        /* Poll again at once only for a render JS still owes. A software
         * layer animation (no JS) waits out its 60Hz slot like idle does:
         * looping straight back here spun the thread at 100% until it
         * settled. */
        want = want && engine.pending_render;
    }
    if (atomic_load(&g_exit_skip_js)) {
        /* Activity exit: Android's UI thread waits in onDestroy until
         * android_main returns, so no JS here at all (abort stays raised).
         * PAUSE, which always precedes destroy, already saved. */
        stop_context_ex(0);
    } else {
        /* .so swap: nothing waits on us, so the save and destroy() run, with
         * the runaway abort lifted and half a second's deadline. */
        atomic_store(&g_js_abort, 0);
        atomic_store(&g_js_deadline, monotonic_ms() + 500);
        stop_context();
        atomic_store(&g_js_deadline, 0);
    }
    if (vm) (*vm)->DetachCurrentThread(vm);
    return NULL;
}

static int js_thread_start(void) {
    g_q_stop = 0;
    g_q_cmds = 0;
    g_q_touch_n = 0;
    atomic_store(&g_js_abort, 0);
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setstacksize(&attr, 8 << 20);   /* QuickJS + recursive widgets */
    int ok = pthread_create(&g_js_thread, &attr, js_thread_main, NULL) == 0;
    pthread_attr_destroy(&attr);
    g_js_thread_up = ok;
    return ok;
}

/* Glue: take the JS thread back (shutdown, .so swap). A runaway script is
 * interrupted; the join then waits only for native work in flight. */
static void js_thread_stop(int skip_js) {
    if (!g_js_thread_up) return;
    atomic_store(&g_exit_skip_js, skip_js);
    berrry_host_lock(&g_q_mutex);
    g_q_stop = 1;
    atomic_store(&g_js_abort, 1);
    pthread_cond_signal(&g_q_cond);
    berrry_host_unlock(&g_q_mutex);
    pthread_join(g_js_thread, NULL);
    g_js_thread_up = 0;
}

/* Mac harness (tools/android-host-harness): wait until the JS thread has
 * run everything posted so far and is idle; 0 on timeout. */
__attribute__((visibility("default")))
int host_android_quiesce(int timeout_ms) {
    if (!g_threaded || !g_js_thread_up) return 1;
    struct timespec ts;
    berrry_cond_deadline(&ts, timeout_ms);
    berrry_host_lock(&g_q_mutex);
    int ok = 1;
    while (!(g_js_idle && !g_q_cmds && !g_q_touch_n)) {
        if (pthread_cond_timedwait(&g_done_cond, &g_q_mutex, &ts) != 0) { ok = 0; break; }
    }
    berrry_host_unlock(&g_q_mutex);
    return ok;
}

/* Glue thread: with the JS thread, nothing to tick or render here; the
 * looper just keeps answering lifecycle commands and input. */
static int a_tick(struct android_app *app) {
    (void)app;
    if (g_threaded) return 0;
    if (__atomic_exchange_n(&g_shake_pending, 0, __ATOMIC_ACQ_REL)) shake_emit();
    a11y_take_tap();
    return js_tick();
}

static void a_render(struct android_app *app) {
    (void)app;
    if (!g_threaded) js_render();
}

static void handle_cmd_inner(struct android_app *app, int32_t cmd) {
    if (!g_blk) return;
    switch (cmd) {
    case APP_CMD_INIT_WINDOW:
        if (g_threaded) q_post(Q_WINDOW);
        else window_setup(app);
        break;
    case APP_CMD_TERM_WINDOW:
        LOGI("Window terminated");
        berrry_host_lock(&g_q_mutex);
        g_q_cmds &= ~(unsigned)Q_WINDOW;
        berrry_host_unlock(&g_q_mutex);
        window_drop();
        break;
    case APP_CMD_GAINED_FOCUS:
    case APP_CMD_RESUME:
        /* Before the repaint: a widget that let go of hardware on pause
         * (lib/_camera.js) re-acquires it from that render. */
        if (!g_threaded && cmd == APP_CMD_RESUME) { gl_resume(); emit_event("app_resume", NULL); }
        if (cmd == APP_CMD_RESUME) shake_android_pause(0);
        if (app->window) {
            berrry_host_lock(&g_win_mutex);
            g_blk->window_ready = 1;
            berrry_host_unlock(&g_win_mutex);
        }
        q_post((cmd == APP_CMD_RESUME ? Q_RESUME : 0) | (app->window ? Q_REPAINT : 0));
        break;
    case APP_CMD_PAUSE:
    case APP_CMD_SAVE_STATE:
        if (cmd == APP_CMD_PAUSE) { gl_pause(); shake_android_pause(1); }
        /* Home / app switch / screen-off: the widget is not destroyed, so
         * tell JS to release what it holds (the camera, docs/camera-todo.md).
         * Nothing subscribes unless a camera session is open. */
        if (!g_threaded) {
            if (cmd == APP_CMD_PAUSE) emit_event("app_pause", NULL);
            js_save_all();
        } else if (cmd == APP_CMD_PAUSE) {
            q_post(Q_PAUSE);
        } else {
            /* onSaveInstanceState holds the UI thread until we return, so
             * never wait for JS here: queue the save and go back to the
             * looper. PAUSE, which always comes first, already queued one. */
            q_post(Q_SAVE);
        }
        break;
    case APP_CMD_DESTROY:
        LOGI("App destroy");
        g_blk->running = 0;
        break;
    default:
        break;
    }
}

/* Glue thread: a second finger turns the gesture into a pinch until a finger
 * lifts; what the last finger does after that belongs to no gesture. */
static int g_pinching, g_pinch_rest;
static double g_pinch_d0 = 1, g_pinch_scale = 1;
static int g_pinch_x, g_pinch_y;

static void post_pinch(int phase) {
    if (phase == 0) berrry_layers_touch(3, g_pinch_x, g_pinch_y);  /* a second finger ends a page drag */
    /* Before JS hears of it: a declared view (env.layers.track) follows the
     * pinch on the GL thread. */
    berrry_layers_pinch(phase, g_pinch_x, g_pinch_y, g_pinch_scale);
    if (g_threaded) {
        q_touch_ex(4 + phase, g_pinch_x, g_pinch_y, g_pinch_scale, 0);
    } else {
        pinch_event(phase, g_pinch_scale, g_pinch_x, g_pinch_y);
    }
}

/* env.touches(): the glue thread keeps every finger here; the JS thread reads
 * it. While a widget reads it (g_fingers_read under a second old) a second
 * finger is a finger, not a pinch, and the one-finger gesture follows the
 * first finger to land until it lifts. */
static pthread_mutex_t g_fingers_mutex = PTHREAD_MUTEX_INITIALIZER;
static BerrryTouch g_fingers[10];
static int g_finger_count;
static _Atomic long long g_fingers_read = -100000;
static int g_primary_id = -1;

static int fingers_wanted(void) { return monotonic_ms() - g_fingers_read < 1000; }

static void fingers_update(const AInputEvent *event, int32_t action) {
    size_t n = AMotionEvent_getPointerCount(event);
    int gone = -1;
    if (action == AMOTION_EVENT_ACTION_UP || action == AMOTION_EVENT_ACTION_CANCEL) gone = -2;
    else if (action == AMOTION_EVENT_ACTION_POINTER_UP)
        gone = AMotionEvent_getPointerId(event, (AMotionEvent_getAction(event) & AMOTION_EVENT_ACTION_POINTER_INDEX_MASK)
                                                     >> AMOTION_EVENT_ACTION_POINTER_INDEX_SHIFT);
    BerrryTouch next[10];
    int m = 0;
    pthread_mutex_lock(&g_fingers_mutex);
    for (size_t i = 0; gone != -2 && i < n && m < 10; i++) {
        int id = AMotionEvent_getPointerId(event, i);
        if (id == gone) continue;
        BerrryTouch t = { id, (int)AMotionEvent_getX(event, i), (int)AMotionEvent_getY(event, i), 0, 0 };
        t.x0 = t.x; t.y0 = t.y;
        for (int j = 0; j < g_finger_count; j++)
            if (g_fingers[j].id == id) { t.x0 = g_fingers[j].x0; t.y0 = g_fingers[j].y0; break; }
        next[m++] = t;
    }
    memcpy(g_fingers, next, sizeof(BerrryTouch) * (size_t)m);
    g_finger_count = m;
    pthread_mutex_unlock(&g_fingers_mutex);
}

static int android_touches(BerrryTouch *out, int max) {
    g_fingers_read = monotonic_ms();
    pthread_mutex_lock(&g_fingers_mutex);
    int n = g_finger_count < max ? g_finger_count : max;
    memcpy(out, g_fingers, sizeof(BerrryTouch) * (size_t)n);
    pthread_mutex_unlock(&g_fingers_mutex);
    return n;
}

/* 1 when the event belongs to a pinch (or its leftover finger). */
static int pinch_motion(const AInputEvent *event, int32_t action) {
    size_t n = AMotionEvent_getPointerCount(event);
    if (action == AMOTION_EVENT_ACTION_DOWN) g_pinching = g_pinch_rest = 0;
    if (n >= 2 && (action == AMOTION_EVENT_ACTION_POINTER_DOWN || action == AMOTION_EVENT_ACTION_MOVE)) {
        float x0 = AMotionEvent_getX(event, 0), y0 = AMotionEvent_getY(event, 0);
        float x1 = AMotionEvent_getX(event, 1), y1 = AMotionEvent_getY(event, 1);
        double d = sqrt((double)(x1 - x0) * (x1 - x0) + (double)(y1 - y0) * (y1 - y0));
        g_pinch_x = (int)((x0 + x1) / 2);
        g_pinch_y = (int)((y0 + y1) / 2);
        if (!g_pinching) {
            if (action != AMOTION_EVENT_ACTION_POINTER_DOWN) return 0;
            g_pinching = 1;
            g_pinch_d0 = d > 1 ? d : 1;
            g_pinch_scale = 1;
            post_pinch(0);
        } else {
            g_pinch_scale = d / g_pinch_d0;
            post_pinch(1);
        }
        return 1;
    }
    if (g_pinching && (action == AMOTION_EVENT_ACTION_POINTER_UP || action == AMOTION_EVENT_ACTION_UP ||
                       action == AMOTION_EVENT_ACTION_CANCEL)) {
        g_pinching = 0;
        g_pinch_rest = action == AMOTION_EVENT_ACTION_POINTER_UP;
        post_pinch(action == AMOTION_EVENT_ACTION_CANCEL ? 3 : 2);
        return 1;
    }
    if (g_pinch_rest) {
        if (action == AMOTION_EVENT_ACTION_UP || action == AMOTION_EVENT_ACTION_CANCEL) g_pinch_rest = 0;
        return 1;
    }
    return g_pinching;
}

static int32_t handle_input_inner(struct android_app *app, AInputEvent *event) {
    (void)app;
    if (!g_blk) return 0;
    int32_t type = AInputEvent_getType(event);
    if (type == AINPUT_EVENT_TYPE_KEY) {
        int32_t keycode = AKeyEvent_getKeyCode(event);
        int32_t action = AKeyEvent_getAction(event);
        int32_t repeat = AKeyEvent_getRepeatCount(event);
        int volume = keycode == AKEYCODE_VOLUME_UP || keycode == AKEYCODE_VOLUME_DOWN ||
                     keycode == AKEYCODE_VOLUME_MUTE;
        /* DOWN only, first press only: UP would replay the DOWN against state
         * its first delivery already changed. */
        if (repeat == 0 && action == AKEY_EVENT_ACTION_DOWN) {
            hak_handle_key(keycode, AKeyEvent_getScanCode(event), action, AKeyEvent_getMetaState(event));
            if (g_threaded) q_post(0);
            else process_keys();
        } else if (action == AKEY_EVENT_ACTION_UP && keycode == AKEYCODE_SHIFT_RIGHT) {
            /* Only updates input.c's held-Ctrl state; nothing to dispatch. */
            hak_handle_key(keycode, AKeyEvent_getScanCode(event), action, AKeyEvent_getMetaState(event));
        }
        /* Volume keys reach JS (camera shutter) and still change the volume. */
        return volume ? 0 : 1;
    }
    if (type == AINPUT_EVENT_TYPE_MOTION) {
        int32_t action = AMotionEvent_getAction(event) & AMOTION_EVENT_ACTION_MASK;
        int x = (int)AMotionEvent_getX(event, 0);
        int y = (int)AMotionEvent_getY(event, 0);
        /* Explore-by-touch arrives as hover: with a service on, hand it on to
         * the view tree, where AccessibilityView finds the target under it. */
        if ((action == AMOTION_EVENT_ACTION_HOVER_ENTER || action == AMOTION_EVENT_ACTION_HOVER_MOVE ||
             action == AMOTION_EVENT_ACTION_HOVER_EXIT) && jni_bridge_a11y_generation())
            return 0;
        fingers_update(event, action);
        if (action == AMOTION_EVENT_ACTION_DOWN) g_primary_id = AMotionEvent_getPointerId(event, 0);
        if (fingers_wanted() && !g_pinching) {
            /* The gesture is the first finger's: others only reach env.touches. */
            if (g_primary_id < 0) {
                if (action == AMOTION_EVENT_ACTION_UP || action == AMOTION_EVENT_ACTION_CANCEL) g_pinch_rest = 0;
                return 1;
            }
            for (size_t i = 0; i < AMotionEvent_getPointerCount(event); i++)
                if (AMotionEvent_getPointerId(event, i) == g_primary_id) {
                    x = (int)AMotionEvent_getX(event, i);
                    y = (int)AMotionEvent_getY(event, i);
                }
            if (action == AMOTION_EVENT_ACTION_POINTER_DOWN) return 1;
            if (action == AMOTION_EVENT_ACTION_POINTER_UP) {
                int idx = (AMotionEvent_getAction(event) & AMOTION_EVENT_ACTION_POINTER_INDEX_MASK)
                          >> AMOTION_EVENT_ACTION_POINTER_INDEX_SHIFT;
                if (AMotionEvent_getPointerId(event, idx) != g_primary_id) return 1;
                action = AMOTION_EVENT_ACTION_UP;
            }
            if (action == AMOTION_EVENT_ACTION_UP || action == AMOTION_EVENT_ACTION_CANCEL) g_primary_id = -1;
        } else if (pinch_motion(event, action)) {
            return 1;
        }
        int phase = action == AMOTION_EVENT_ACTION_DOWN ? 0 :
                    action == AMOTION_EVENT_ACTION_MOVE ? 1 :
                    action == AMOTION_EVENT_ACTION_UP ? 2 :
                    action == AMOTION_EVENT_ACTION_CANCEL ? 3 : -1;
        if (phase < 0) return 1;
        /* Before JS hears of it: an armed page swipe follows these samples on
         * the GL thread and settles on the UP without waiting for JS. */
        int gesture = berrry_layers_touch(phase, x, y);
        if (g_threaded) {
            q_touch(phase, x, y, gesture);
        } else {
            /* Hit zones commit on UP; a hide during the DOWN feedback frame
             * must not suppress the destination's keyboard. */
            if (phase == 2) jni_bridge_rearm_keyboard();
            touch_event(phase, x, y, monotonic_ms());
            if (phase >= 2) berrry_layers_touch_handled(gesture);
        }
        return 1;
    }
    return 0;
}

static void a_shutdown(struct android_app *app, int preserve) {
    if (!g_blk || g_blk->app != app) return;   /* not the engine's activity */
    intent_live_set(0);   /* waits out a vibe_handle_new_intent in flight */
    LOGI("Shutdown (%s)", preserve ? "preserve for .so swap" : "exit");
    /* Exit: the JS thread frees the context without running JS (the UI thread
     * is waiting in onDestroy); a .so swap still saves and calls destroy(). */
    if (g_threaded) js_thread_stop(!preserve);
    else stop_context();
    /* Its threads run this .so's code: gone before a swap unloads it. */
    berrry_bridge_net_stop();
    berrry_bcp_stop();
    /* After the guest (it posts its last GPU work while it is destroyed):
     * the GL thread runs this .so's code. */
    gl_worker_egl_stop();
    hotreload_destroy(&g_hr);
    if (preserve) {
        /* PTYs keep running; the next .so adopts them. */
        g_blk->saved_terms = engine.terminals;
        g_blk->saved_term_size = sizeof(BerrryTerminal);
        engine.terminals = NULL;
    } else if (engine.terminals) {
        for (int i = 0; i < MAX_TERMINALS; i++) term_destroy(&engine.terminals[i]);
        free(engine.terminals);
        engine.terminals = NULL;
    }
    close_framebuffer(&engine);
    free(engine.module_root);
    free(engine.data_root);
    free(engine.clipboard_path);
    engine.module_root = engine.data_root = engine.clipboard_path = NULL;
    route_stack_free(&g_routes);
    free(g_state_path); free(g_spec); free(g_widget_path);
    g_state_path = g_spec = g_widget_path = NULL;
    net_destroy();
    jni_bridge_destroy();
    webview_destroy();
    shake_android_detach();
    hak_detach();
    signal(SIGUSR1, SIG_DFL);
    log_redirect_stop();
    if (!preserve) {
        for (int i = 0; i < KVCACHE_MAX_ENTRIES; i++) free(g_blk->kv.entries[i].value_json);
        free(g_blk);
        app->userData = NULL;
    }
    g_blk = NULL;
}

/* Glue meter: how long the glue thread spends in each handler, and how old
 * an input event is when it gets here (kernel timestamp -> glue, so a
 * stalled UI thread, which forwards the InputQueue, shows up as age). Any
 * handler over 100ms is logged; debug.vibe.glue_meter=1 also reports the
 * 5s maxima (force-stop to apply). */
static int g_glue_meter = -1;
static long long g_gm_start, g_gm_handler_max, g_gm_age_max;
static int g_gm_events;

static long long mono_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000000000LL + ts.tv_nsec;
}

static void glue_meter(const char *what, long long t0, long long event_ns) {
    long long t1 = mono_ns(), took = t1 - t0;
    if (g_glue_meter < 0) {
        char v[8];
        g_glue_meter = prop_get("debug.vibe.glue_meter", v, sizeof(v)) && v[0] == '1';
        g_gm_start = t1;
    }
    if (took > 100000000LL) LOGE("glue: %s took %lld ms", what, took / 1000000);
    if (!g_glue_meter) return;
    if (took > g_gm_handler_max) g_gm_handler_max = took;
    if (event_ns > 0 && t0 - event_ns > g_gm_age_max) g_gm_age_max = t0 - event_ns;
    g_gm_events++;
    if (t1 - g_gm_start >= 5000000000LL) {
        LOGI("glue meter: %d events, handler max %.1f ms, input age max %.1f ms",
             g_gm_events, g_gm_handler_max / 1e6, g_gm_age_max / 1e6);
        g_gm_start = t1;
        g_gm_handler_max = g_gm_age_max = 0;
        g_gm_events = 0;
    }
}

static void a_handle_cmd(struct android_app *app, int32_t cmd) {
    long long t0 = mono_ns();
    handle_cmd_inner(app, cmd);
    glue_meter("cmd", t0, 0);
}

static int32_t a_handle_input(struct android_app *app, AInputEvent *event) {
    long long t0 = mono_ns();
    int32_t type = AInputEvent_getType(event);
    long long ev = type == AINPUT_EVENT_TYPE_MOTION ? AMotionEvent_getEventTime(event)
                 : type == AINPUT_EVENT_TYPE_KEY ? AKeyEvent_getEventTime(event) : 0;
    int32_t r = handle_input_inner(app, event);
    glue_meter("input", t0, ev);
    return r;
}

static VibeAPI g_api = {
    .startup = a_startup,
    .tick = a_tick,
    .render = a_render,
    .handle_cmd = a_handle_cmd,
    .handle_input = a_handle_input,
    .shutdown = a_shutdown,
};

/* The loader's glue loop timeout when idle (loader.c, dlsym'd). Threaded,
 * tick() does nothing and every source the glue thread serves (input,
 * lifecycle) wakes its looper. A loader that put its .so watcher on the
 * looper takes any value over 16 as "block" (-1); an older loader polls
 * every 250 ms, which bounds its .so swap check. Sync: one 60Hz slot. */
__attribute__((visibility("default"), used))
int vibe_glue_wait_ms(void) {
    return g_threaded ? 250 : 16;
}

__attribute__((visibility("default"), used))
VibeAPI *vibe_get_api(void) {
    return &g_api;
}

/* Direct build (no loader): the same loop the loader runs. */
void android_main(struct android_app *app) {
    if (!glue_guard_enter(app, TAG)) return;
    a_startup(app, 0);
    HostBlock *b = (HostBlock *)app->userData;
    if (!b) { glue_guard_leave(app); return; }
    app->onAppCmd = a_handle_cmd;
    app->onInputEvent = a_handle_input;
    int want = 0;
    while (b->running) {
        int events;
        struct android_poll_source *source;
        /* Threaded, a_tick has nothing to do: block until an event (no .so
         * to watch in the direct build). Sync: one 60Hz slot. Only the first
         * poll waits; the rest drain what is queued before the tick. */
        int timeout = want ? 0 : g_threaded ? -1 : 16;
        while (ALooper_pollOnce(timeout, NULL, &events, (void **)&source) >= 0) {
            timeout = 0;
            if (source) source->process(app, source);
            if (app->destroyRequested) { b->running = 0; break; }
        }
        if (!b->running) break;
        want = a_tick(app);
        if (want && b->window_ready && app->window) a_render(app);
    }
    a_shutdown(app, 0);
    glue_guard_leave(app);
}
