#include "jsc_bridge.h"
#include "renderer.h"
#include "font.h"
#include "input.h"
#include "widget.h"
#include "terminal.h"

#include <JavaScriptCore/JavaScript.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <sys/stat.h>
#include <unistd.h>
#include <dirent.h>
#include <android/keycodes.h>
#include <android/log.h>
#include <sys/system_properties.h>
#include "net.h"
#include "webview.h"
#include "paths.h"
#include "jni_bridge.h"
#include "image.h"
#include "layer_engine.h"

#define TAG "VibeJSC"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

#define MAX_WIDGETS 32
#define MAX_ICONS   64
/* Storage for the nav stack (screens above the boot widget). How deep it may
 * go is the kernel's navMax (lib/_runtime.js (d)); this is only the array. */
#define NAV_SLOTS   8

/* ---- per-widget data ---- */
typedef struct {
    char id[256];              /* compound key: "spec" or "spec/HASH" */
    char spec[256];            /* just the spec (for JS loading, hot reload) */
    char params_hash[12];      /* "" for singleton, "a1b2c3d4" for instances */
    int alive;                 /* 1=active, 0=evicted/dead slot */
    int64_t last_render_time;  /* LRU stamp; the kernel's victim() decides, this is the fallback */
    JSObjectRef widget_obj;    /* the {init, render, destroy} object */
    int rect_x, rect_y, rect_w, rect_h;
    int64_t timer_interval_ms;
    int64_t timeout_ms;
    int64_t last_timer_tick;
    int64_t timeout_set_time;
    int timer_active;
    int last_call_truthy;      /* last call_widget_func return, coerced to bool (service tick) */
    int timeout_active;
    char navigate_target[256];
    int back_flag;
    char child_render_spec[256];
    int has_child_render;
    JSValueRef override_params;  /* params passed by parent via env.render() */
    JSValueRef state;            /* in-memory state (GC-protected) */
    int state_dirty;             /* unsaved changes in memory; WHEN they are written is
                                  * lib/_runtime.js (f) (stateDirty/stateDue/stateFlush) */
    int inited;                  /* init() has been called */
    JSObjectRef scratch;         /* transient in-memory state (not persisted) */
    int embedded;                /* 1 = parent rendered us via env.render({embedded:true}) */
} WidgetData;

struct JSCBridge {
    JSGlobalContextRef ctx;
    JSClassRef bridge_class;

    FrameBuffer* fb;
    FontRenderer* font;
    FontRenderer* active_font;   /* currently selected font */
    FontRenderer term_font;      /* monospace font for terminal */
    int term_font_loaded;

    /* Dynamic font cache */
    #define MAX_CACHED_FONTS 8
    struct {
        char name[64];           /* lookup key (e.g. "mono", "DroidSans", "/system/fonts/X.ttf") */
        FontRenderer fr;
        int loaded;
    } font_cache[MAX_CACHED_FONTS];
    int font_cache_count;
    InputState* input;
    InputManager* input_mgr;
    KVCache* kv;                 /* process-lifetime k/v store; backs env.cache */
    LayerEngine* layers;         /* retained MODEL/PRESENT nodes */
    int screen_dpi;              /* 160 = mdpi baseline; defaults to 160 (scale=1.0) */

    /* drawing state */
    uint32_t current_color;
    float current_alpha;
    int line_width;
    int draw_offset_x;
    int draw_offset_y;

    WidgetData widgets[MAX_WIDGETS];
    int widget_count;

    /* currently rendering widget index */
    int active_widget;
    int call_depth;
    int processing_pending_closes;
    int pending_close[MAX_WIDGETS];
    int pending_destroy[MAX_WIDGETS]; /* popped while executing: destroy when the call returns */
    int destroying_slot[MAX_WIDGETS];

    /* navigation stack */
    struct {
        char spec[256];
        char params_hash[12];     /* "" for singleton */
        char params_json[1024];   /* serialized JSON for persistence */
    } nav_stack[NAV_SLOTS];
    int nav_depth;
    int nav_draining;  /* inside nav_drain(): a nested request only queues */
    int nav_dirty;  /* flag: navigation changed, needs re-render */

    /* icon cache — separate from widgets[], LRU eviction */
    struct {
        char spec[256];
        JSObjectRef func;   /* the icon render function, NULL = cached miss */
        int64_t last_use;
    } icons[MAX_ICONS];
    int icon_count;

    /* terminal emulators (heap-allocated, NULL when not active) */
    Terminal* terminals[MAX_TERMINALS];

    /* CommonJS module cache */
    #define MAX_MODULES 128  /* step 3 added ~8 platform libs (lib/_camera.js ...) */
    struct {
        char id[512];
        JSValueRef exports;  /* GC-protected */
    } modules[MAX_MODULES];
    int module_count;
    char current_module_id[512];
};

/* ---- helpers ---- */

static int64_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static char* jsstring_to_cstring(JSContextRef ctx, JSStringRef str) {
    size_t len = JSStringGetMaximumUTF8CStringSize(str);
    char* buf = (char*)malloc(len);
    JSStringGetUTF8CString(str, buf, len);
    return buf;
}

static char* jsvalue_to_cstring(JSContextRef ctx, JSValueRef val) {
    JSStringRef str = JSValueToStringCopy(ctx, val, NULL);
    if (!str) return strdup("");
    char* result = jsstring_to_cstring(ctx, str);
    JSStringRelease(str);
    return result;
}

static int utf8_cont(unsigned char c) {
    return (c & 0xC0) == 0x80;
}

static char* sanitize_utf8_cstring(const char* s) {
    if (!s) return strdup("");
    size_t len = strlen(s);
    char* out = (char*)malloc(len + 1);
    if (!out) return strdup("");

    size_t i = 0;
    size_t o = 0;
    while (i < len) {
        unsigned char c = (unsigned char)s[i];
        if (c < 0x80) {
            out[o++] = (char)c;
            i++;
        } else if (c >= 0xC2 && c <= 0xDF && i + 1 < len && utf8_cont((unsigned char)s[i + 1])) {
            out[o++] = s[i++];
            out[o++] = s[i++];
        } else if (c == 0xE0 && i + 2 < len &&
                   (unsigned char)s[i + 1] >= 0xA0 && (unsigned char)s[i + 1] <= 0xBF &&
                   utf8_cont((unsigned char)s[i + 2])) {
            out[o++] = s[i++];
            out[o++] = s[i++];
            out[o++] = s[i++];
        } else if (c >= 0xE1 && c <= 0xEC && i + 2 < len &&
                   utf8_cont((unsigned char)s[i + 1]) && utf8_cont((unsigned char)s[i + 2])) {
            out[o++] = s[i++];
            out[o++] = s[i++];
            out[o++] = s[i++];
        } else if (c == 0xED && i + 2 < len &&
                   (unsigned char)s[i + 1] >= 0x80 && (unsigned char)s[i + 1] <= 0x9F &&
                   utf8_cont((unsigned char)s[i + 2])) {
            out[o++] = s[i++];
            out[o++] = s[i++];
            out[o++] = s[i++];
        } else if (c >= 0xEE && c <= 0xEF && i + 2 < len &&
                   utf8_cont((unsigned char)s[i + 1]) && utf8_cont((unsigned char)s[i + 2])) {
            out[o++] = s[i++];
            out[o++] = s[i++];
            out[o++] = s[i++];
        } else if (c == 0xF0 && i + 3 < len &&
                   (unsigned char)s[i + 1] >= 0x90 && (unsigned char)s[i + 1] <= 0xBF &&
                   utf8_cont((unsigned char)s[i + 2]) && utf8_cont((unsigned char)s[i + 3])) {
            out[o++] = s[i++];
            out[o++] = s[i++];
            out[o++] = s[i++];
            out[o++] = s[i++];
        } else if (c >= 0xF1 && c <= 0xF3 && i + 3 < len &&
                   utf8_cont((unsigned char)s[i + 1]) && utf8_cont((unsigned char)s[i + 2]) &&
                   utf8_cont((unsigned char)s[i + 3])) {
            out[o++] = s[i++];
            out[o++] = s[i++];
            out[o++] = s[i++];
            out[o++] = s[i++];
        } else if (c == 0xF4 && i + 3 < len &&
                   (unsigned char)s[i + 1] >= 0x80 && (unsigned char)s[i + 1] <= 0x8F &&
                   utf8_cont((unsigned char)s[i + 2]) && utf8_cont((unsigned char)s[i + 3])) {
            out[o++] = s[i++];
            out[o++] = s[i++];
            out[o++] = s[i++];
            out[o++] = s[i++];
        } else {
            out[o++] = '?';
            i++;
        }
    }
    out[o] = '\0';
    return out;
}

static JSValueRef make_jsstring(JSContextRef ctx, const char* s) {
    char* safe = sanitize_utf8_cstring(s);
    JSStringRef str = JSStringCreateWithUTF8CString(safe);
    free(safe);
    JSValueRef val = JSValueMakeString(ctx, str);
    JSStringRelease(str);
    return val;
}

static int append_utf8_codepoint(char* out, int pos, size_t cap, uint32_t cp) {
    if (cp < 32) cp = ' ';
    /*
     * PTY output is untrusted: malformed UTF-8 can decode to surrogates or
     * impossible scalar values. JavaScriptCore has crashed in JSValueMakeString
     * on bad terminal strings, so replace anything non-scalar before encoding.
     */
    if ((cp >= 0xD800 && cp <= 0xDFFF) || cp > 0x10FFFF) cp = 0xFFFD;

    int need = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    if (pos < 0 || (size_t)pos + (size_t)need >= cap) return pos;

    if (cp < 0x80) {
        out[pos++] = (char)cp;
    } else if (cp < 0x800) {
        out[pos++] = (char)(0xC0 | (cp >> 6));
        out[pos++] = (char)(0x80 | (cp & 0x3F));
    } else if (cp < 0x10000) {
        out[pos++] = (char)(0xE0 | (cp >> 12));
        out[pos++] = (char)(0x80 | ((cp >> 6) & 0x3F));
        out[pos++] = (char)(0x80 | (cp & 0x3F));
    } else {
        out[pos++] = (char)(0xF0 | (cp >> 18));
        out[pos++] = (char)(0x80 | ((cp >> 12) & 0x3F));
        out[pos++] = (char)(0x80 | ((cp >> 6) & 0x3F));
        out[pos++] = (char)(0x80 | (cp & 0x3F));
    }
    return pos;
}

static void set_prop_string(JSContextRef ctx, JSObjectRef obj, const char* name, const char* val) {
    JSStringRef key = JSStringCreateWithUTF8CString(name);
    JSObjectSetProperty(ctx, obj, key, make_jsstring(ctx, val), kJSPropertyAttributeNone, NULL);
    JSStringRelease(key);
}

static void set_prop_number(JSContextRef ctx, JSObjectRef obj, const char* name, double val) {
    JSStringRef key = JSStringCreateWithUTF8CString(name);
    JSObjectSetProperty(ctx, obj, key, JSValueMakeNumber(ctx, val), kJSPropertyAttributeNone, NULL);
    JSStringRelease(key);
}

static void set_prop_bool(JSContextRef ctx, JSObjectRef obj, const char* name, int val) {
    JSStringRef key = JSStringCreateWithUTF8CString(name);
    JSObjectSetProperty(ctx, obj, key, JSValueMakeBoolean(ctx, val), kJSPropertyAttributeNone, NULL);
    JSStringRelease(key);
}

static void set_prop_value(JSContextRef ctx, JSObjectRef obj, const char* name, JSValueRef val) {
    JSStringRef key = JSStringCreateWithUTF8CString(name);
    JSObjectSetProperty(ctx, obj, key, val, kJSPropertyAttributeNone, NULL);
    JSStringRelease(key);
}

static JSValueRef get_prop(JSContextRef ctx, JSObjectRef obj, const char* name) {
    JSStringRef key = JSStringCreateWithUTF8CString(name);
    JSValueRef val = JSObjectGetProperty(ctx, obj, key, NULL);
    JSStringRelease(key);
    return val;
}

/* Forward declarations */
static const char* platform_rel_path(const char* path);
static JSValueRef eval_as_module(JSCBridge* b, const char* source, const char* module_id, JSValueRef* exception);

/* Global bridge pointer - only one bridge at a time */
static JSCBridge* g_bridge = NULL;

/* Pending alarm handoff: set from main.c when an alarm PendingIntent launched
 * or foregrounded us (the "alarm"="HH:MM" intent extra). Drained once by the
 * clock widget via env.consumeAlarmFire(). */
static char g_pending_alarm[16] = {0};
void jsc_set_pending_alarm(const char* hm) {
    if (!hm) { g_pending_alarm[0] = '\0'; return; }
    snprintf(g_pending_alarm, sizeof(g_pending_alarm), "%s", hm);
}

/* Testbed harness: when > 0, env.system.time (and a redefined JS Date.now)
 * report this virtual epoch-ms instead of the wall clock, so scripted renders
 * are deterministic. Set via env._tbTime(); 0 disables. */
static int64_t g_tb_virtual_ms = 0;

static JSCBridge* get_bridge(JSContextRef ctx) {
    (void)ctx;
    return g_bridge;
}

static int layers_input_hit_test(void* context, int x, int y,
                                 char* hit, size_t hit_size,
                                 char* owner, size_t owner_size) {
    JSCBridge* b = (JSCBridge*)context;
    return b && b->layers && layer_engine_hit_test(b->layers, x, y,
                                                   hit, hit_size, owner, owner_size);
}

static WidgetData* get_active_widget(JSCBridge* bridge) {
    if (bridge->active_widget >= 0 && bridge->active_widget < bridge->widget_count) {
        return &bridge->widgets[bridge->active_widget];
    }
    return NULL;
}

static int find_widget(JSCBridge* bridge, const char* id) {
    for (int i = 0; i < bridge->widget_count; i++) {
        if (bridge->widgets[i].alive && strcmp(bridge->widgets[i].id, id) == 0) return i;
    }
    return -1;
}

static void ensure_dir(const char* dir) {
    mkdir(dir, 0755);
}

/* ---- params-as-identity helpers ---- */

static uint32_t fnv1a(const char* data, size_t len) {
    uint32_t h = 0x811c9dc5;
    for (size_t i = 0; i < len; i++) {
        h ^= (uint8_t)data[i];
        h *= 0x01000193;
    }
    return h;
}

/* Hash a JS params object to 8-char hex string. Returns "" if params is NULL/undefined/empty. */
static void hash_params(JSContextRef ctx, JSValueRef params, char out[12]) {
    out[0] = '\0';
    if (!params || JSValueIsUndefined(ctx, params) || JSValueIsNull(ctx, params)) return;
    if (!JSValueIsObject(ctx, params)) return;
    /* Check if empty object */
    JSObjectRef obj = JSValueToObject(ctx, params, NULL);
    if (!obj) return;
    JSPropertyNameArrayRef names = JSObjectCopyPropertyNames(ctx, obj);
    size_t count = JSPropertyNameArrayGetCount(names);
    JSPropertyNameArrayRelease(names);
    if (count == 0) return;
    /* Serialize and hash */
    JSStringRef json = JSValueCreateJSONString(ctx, params, 0, NULL);
    if (!json) return;
    size_t len = JSStringGetMaximumUTF8CStringSize(json);
    char* s = (char*)malloc(len);
    JSStringGetUTF8CString(json, s, len);
    JSStringRelease(json);
    uint32_t h = fnv1a(s, strlen(s));
    snprintf(out, 12, "%08x", h);
    free(s);
}

/* Build compound ID: "spec" if no hash, "spec/HASH" if parameterized */
static void make_widget_id(char out[256], const char* spec, const char* params_hash) {
    if (params_hash[0]) {
        snprintf(out, 256, "%s/%s", spec, params_hash);
    } else {
        strncpy(out, spec, 255);
        out[255] = '\0';
    }
}

/* Build state file path */
static void state_path(char out[512], const char* spec, const char* params_hash) {
    ensure_dir(STATE_DIR);
    if (params_hash[0]) {
        char dir[512];
        snprintf(dir, sizeof(dir), "%s%s", STATE_DIR, spec);
        ensure_dir(dir);
        snprintf(out, 512, "%s/%s.json", dir, params_hash);
    } else {
        snprintf(out, 512, "%s%s.json", STATE_DIR, spec);
    }
}

/* ---- state persistence ---- */

static void state_save(JSCBridge* bridge, WidgetData* wd, JSValueRef state_val) {
    if (!state_val || JSValueIsUndefined(bridge->ctx, state_val) || JSValueIsNull(bridge->ctx, state_val)) return;

    unsigned indent = 0;
    JSStringRef json = JSValueCreateJSONString(bridge->ctx, state_val, indent, NULL);
    if (!json) return;

    char* json_str = jsstring_to_cstring(bridge->ctx, json);
    JSStringRelease(json);

    char path[512];
    state_path(path, wd->spec, wd->params_hash);

    FILE* f = fopen(path, "w");
    if (f) {
        fputs(json_str, f);
        fclose(f);
    }
    free(json_str);
}

static JSValueRef state_load(JSCBridge* bridge, const char* spec, const char* params_hash) {
    char path[512];
    state_path(path, spec, params_hash);

    FILE* f = fopen(path, "r");
    if (!f) return JSValueMakeNull(bridge->ctx);

    fseek(f, 0, SEEK_END);
    long size = ftell(f);
    fseek(f, 0, SEEK_SET);

    char* data = (char*)malloc(size + 1);
    fread(data, 1, size, f);
    data[size] = '\0';
    fclose(f);

    JSStringRef str = JSStringCreateWithUTF8CString(data);
    JSValueRef val = JSValueMakeFromJSONString(bridge->ctx, str);
    JSStringRelease(str);
    free(data);

    return val ? val : JSValueMakeNull(bridge->ctx);
}

/* forward declarations */
static void call_widget_func(JSCBridge* bridge, int idx, const char* func_name);
static void process_pending_closes(JSCBridge* bridge);
static int call_widget_on_input(JSCBridge* bridge, int idx, int role);
static JSObjectRef widget_func_object(JSCBridge* bridge, WidgetData* wd, const char* func_name);

/* ---- lib/_runtime.js: the input kernel ------------------------------------
 * Who an event is for, keyboard focus, bubbling, claims, the exactly-once
 * guard and the Back default used to be C state here (g_focus_owner,
 * g_pending_bubble, g_frame_claimed, g_consumed...), mirrored by hand in the
 * QuickJS engine. They are policy, so both engines now ask the same JS file,
 * loaded right after _stdlib.js. See docs/architecture.md, layer 3.
 *
 * Looked up by name on every call (the global __runtime), so a full JS reload
 * that re-evaluates the kernel needs no re-binding. A few calls per input
 * event and one pair per render pass -- never per draw call. */
static JSValueRef kernel_call(JSCBridge* b, const char* name, size_t argc, const JSValueRef* argv) {
    if (!b || !b->ctx) return NULL;
    JSContextRef ctx = b->ctx;
    JSObjectRef global = JSContextGetGlobalObject(ctx);
    JSValueRef k = get_prop(ctx, global, "__runtime");
    if (!k || !JSValueIsObject(ctx, k)) {
        static int warned = 0;
        if (!warned) { LOGE("kernel: __runtime missing (lib/_runtime.js not loaded)"); warned = 1; }
        return NULL;
    }
    JSObjectRef kobj = JSValueToObject(ctx, k, NULL);
    JSValueRef fv = get_prop(ctx, kobj, name);
    if (!fv || !JSValueIsObject(ctx, fv)) {
        LOGE("kernel: __runtime.%s missing", name);
        return NULL;
    }
    JSObjectRef fn = JSValueToObject(ctx, fv, NULL);
    JSValueRef exc = NULL;
    JSValueRef ret = JSObjectCallAsFunction(ctx, fn, kobj, argc, argv, &exc);
    if (exc) {
        char* err = jsvalue_to_cstring(ctx, exc);
        LOGE("kernel: __runtime.%s threw: %s", name, err ? err : "?");
        free(err);
        return NULL;
    }
    return ret;
}

static int kernel_int(JSCBridge* b, const char* name, size_t argc, const JSValueRef* argv) {
    JSValueRef v = kernel_call(b, name, argc, argv);
    if (!v) return 0;
    if (JSValueIsBoolean(b->ctx, v)) return JSValueToBoolean(b->ctx, v) ? 1 : 0;
    if (JSValueIsNumber(b->ctx, v)) return (int)JSValueToNumber(b->ctx, v, NULL);
    return 0;
}

static JSValueRef kernel_str_value(JSCBridge* b, const char* s, int empty_is_null) {
    if (!s || (empty_is_null && !*s)) return JSValueMakeNull(b->ctx);
    JSStringRef js = JSStringCreateWithUTF8CString(s);
    JSValueRef v = JSValueMakeString(b->ctx, js);
    JSStringRelease(js);
    return v;
}

/* env.render / onInput roles, as lib/_runtime.js result() numbers them. */
enum { KROLE_TOP = 0, KROLE_CHILD = 1, KROLE_BUBBLE = 2, KROLE_TOP_BUBBLE = 3 };

/* The widget of the current dispatch the kernel last decided about. */
static int kernel_last_handled(JSCBridge* b) { return kernel_int(b, "lastHandled", 0, NULL); }

int jsc_kernel_skip_top(JSCBridge* b) { return kernel_int(b, "skipTop", 0, NULL); }
int jsc_kernel_need_frame(JSCBridge* b) { return kernel_int(b, "needFrame", 0, NULL); }
int jsc_kernel_back(JSCBridge* b) { return kernel_int(b, "back", 0, NULL); }

static void kernel_navigated(JSCBridge* b) { (void)kernel_call(b, "navigated", 0, NULL); }

/* Account for the event currently in InputState: classify it (mechanism: what
 * the C input layer produced) and hand it to the kernel, which decides
 * addressing, focus and key routing. */
static void kernel_input_event(JSCBridge* b, const InputState* in) {
    const char* kind = "tap";
    if (in->touch.type && strcmp(in->touch.type, "cancel") == 0) kind = "cancel";
    else if (in->touch.down && !in->touch.active) kind = "press";
    else if (in->swipe.active) kind = "swipe";
    else if (in->drag.active) kind = "drag";
    else if (in->drag.ended) kind = "dragend";
    else if (in->touch.type && strcmp(in->touch.type, "hold") == 0) kind = "hold";
    JSValueRef args[5] = {
        kernel_str_value(b, kind, 0),
        kernel_str_value(b, in->hit, 1),
        kernel_str_value(b, in->key, 1),
        JSValueMakeBoolean(b->ctx, in->touch.active ? 1 : 0),
        in->hit_owner_valid ? kernel_str_value(b, in->hit_owner, 0) : JSValueMakeNull(b->ctx),
    };
    (void)kernel_call(b, "event", 5, args);
}

/* Interpret an onInput return value (the kernel owns the contract). Returns
 * the repaint bit. */
static int kernel_result(JSCBridge* b, JSValueRef ret, int role) {
    JSValueRef args[2] = { ret ? ret : JSValueMakeUndefined(b->ctx),
                           JSValueMakeNumber(b->ctx, role) };
    return kernel_int(b, "result", 2, args) & 1;
}

static int kernel_enter(JSCBridge* b, const char* owner, int want_focus, int can_dispatch) {
    JSValueRef args[3] = { kernel_str_value(b, owner, 0),
                           JSValueMakeBoolean(b->ctx, want_focus ? 1 : 0),
                           JSValueMakeBoolean(b->ctx, can_dispatch ? 1 : 0) };
    return kernel_int(b, "enter", 3, args);
}

static int kernel_leave(JSCBridge* b, const char* owner, int can_dispatch) {
    JSValueRef args[2] = { kernel_str_value(b, owner, 0),
                           JSValueMakeBoolean(b->ctx, can_dispatch ? 1 : 0) };
    return kernel_int(b, "leave", 2, args);
}

static int kernel_load(JSCBridge* b) {
    char* js = widget_load_js("_runtime");
    if (!js) {
        LOGE("kernel: lib/_runtime.js not found -- input cannot be dispatched");
        return -1;
    }
    JSStringRef script = JSStringCreateWithUTF8CString(js);
    JSStringRef url = JSStringCreateWithUTF8CString("_runtime.js");
    JSValueRef exc = NULL;
    JSEvaluateScript(b->ctx, script, NULL, url, 1, &exc);
    JSStringRelease(script);
    JSStringRelease(url);
    free(js);
    if (exc) {
        char* err = jsvalue_to_cstring(b->ctx, exc);
        LOGE("kernel load error: %s", err ? err : "?");
        free(err);
        return -1;
    }
    LOGI("Loaded _runtime.js");
    /* This host's gesture calibration (phone pixels, the documented 500ms
     * hold and 50px swipe). The rules are the kernel's; only numbers here. */
    static const char* k_android_gestures =
        "__runtime.configure({dragStart: 10, dragStep: 0, tapSlop: 25, keySlop: 25,"
        " swipeMin: 50, flingMs: 300, holdMs: 500, holdSlop: 20, holdOnMove: true});";
    JSStringRef cs = JSStringCreateWithUTF8CString(k_android_gestures);
    JSEvaluateScript(b->ctx, cs, NULL, NULL, 1, NULL);
    JSStringRelease(cs);
    return 0;
}

/* lib/_runtime.js touch(): the gesture classifier the input layer reports raw
 * finger phases to (input_set_gesture_kernel). */
static int kernel_gesture_cb(void* context, int phase, int x, int y, int64_t t_ms,
                             const char* hit) {
    JSCBridge* b = (JSCBridge*)context;
    if (!b || !b->ctx) return 0;
    JSValueRef args[5] = {
        JSValueMakeNumber(b->ctx, phase),
        JSValueMakeNumber(b->ctx, x),
        JSValueMakeNumber(b->ctx, y),
        JSValueMakeNumber(b->ctx, (double)t_ms),
        kernel_str_value(b, hit, 1),
    };
    return kernel_int(b, "touch", 5, args);
}

/* ---- lib/_runtime.js (d)-(f): navigation, instances, state saves ----------
 * Step 2b: the nav stack, the widget table and the state files stay here
 * (mechanism); how deep the stack goes, what a pop destroys, who the pool
 * evicts and when state is written are the kernel's (policy). */
static JSValueRef kernel_now(JSCBridge* b) { return JSValueMakeNumber(b->ctx, (double)now_ms()); }

/* 1 = new to the kernel (create it / run init), 0 = alive. Also the LRU stamp. */
static int kernel_instance(JSCBridge* b, const char* id, int service) {
    JSValueRef args[3] = { kernel_str_value(b, id, 0), JSValueMakeBoolean(b->ctx, service),
                           kernel_now(b) };
    return kernel_int(b, "instance", 3, args);
}
static void kernel_id_call(JSCBridge* b, const char* name, const char* id) {
    JSValueRef arg = kernel_str_value(b, id, 0);
    (void)kernel_call(b, name, 1, &arg);
}
static int is_service_id(const char* id) { return id && strncmp(id, "service.", 8) == 0; }
static void kernel_state_dirty(JSCBridge* b, const char* id) {
    JSValueRef args[2] = { kernel_str_value(b, id, 0), kernel_now(b) };
    (void)kernel_call(b, "stateDirty", 2, args);
}
/* env.state may have changed: remember it, and start the kernel's save clock
 * on the first change since the last write. */
static void mark_state_dirty(JSCBridge* b, WidgetData* wd) {
    if (wd->state_dirty) return;
    wd->state_dirty = 1;
    kernel_state_dirty(b, wd->id);
}
/* A destroy (rule 2): the kernel forgets the pending save, the slot writes
 * what it has. */
static void flush_before_destroy(JSCBridge* b, WidgetData* wd) {
    kernel_id_call(b, "stateFlush", wd->id);
    if (wd->state_dirty) state_save(b, wd, wd->state);
    wd->state_dirty = 0;
}

/* ---- slot management ---- */

static void destroy_widget_slot(JSCBridge* bridge, int idx) {
    WidgetData* wd = &bridge->widgets[idx];
    if (!wd->alive) return;
    bridge->pending_close[idx] = 0;
    bridge->pending_destroy[idx] = 0;
    bridge->destroying_slot[idx] = 1;
    if (wd->inited) call_widget_func(bridge, idx, "destroy");
    flush_before_destroy(bridge, wd);
    kernel_id_call(bridge, "instGone", wd->id);
    if (wd->state) JSValueUnprotect(bridge->ctx, wd->state);
    if (wd->widget_obj) JSValueUnprotect(bridge->ctx, wd->widget_obj);
    if (wd->scratch) JSValueUnprotect(bridge->ctx, wd->scratch);
    if (wd->override_params) JSValueUnprotect(bridge->ctx, wd->override_params);
    memset(wd, 0, sizeof(WidgetData));
    bridge->destroying_slot[idx] = 0;
    bridge->pending_close[idx] = 0;
    bridge->pending_destroy[idx] = 0;
    /* alive is now 0 from memset */
}

/* Never evicted: everything on the nav stack and the widget running now. The
 * kernel adds services and pinned ids (the boot widgets) itself. */
static int kernel_victim(JSCBridge* b) {
    char protect[NAV_SLOTS * 260 + 260];
    size_t n = 0;
    protect[0] = '\0';
    if (b->active_widget >= 0 && b->active_widget < b->widget_count &&
        b->widgets[b->active_widget].alive) {
        n += (size_t)snprintf(protect + n, sizeof(protect) - n, "%s\n",
                              b->widgets[b->active_widget].id);
    }
    for (int i = 0; i < b->nav_depth && n < sizeof(protect); i++) {
        char wid[256];
        make_widget_id(wid, b->nav_stack[i].spec, b->nav_stack[i].params_hash);
        n += (size_t)snprintf(protect + n, sizeof(protect) - n, "%s\n", wid);
    }
    JSValueRef arg = kernel_str_value(b, protect, 0);
    JSValueRef v = kernel_call(b, "victim", 1, &arg);
    if (!v) return -2;  /* no kernel: caller falls back */
    if (!JSValueIsString(b->ctx, v)) return -1;
    char* id = jsvalue_to_cstring(b->ctx, v);
    int idx = (id && *id) ? find_widget(b, id) : -1;
    free(id);
    return idx;
}

static int alloc_widget_slot(JSCBridge* bridge) {
    /* Reuse dead slot */
    for (int i = 0; i < bridge->widget_count; i++) {
        if (!bridge->widgets[i].alive) return i;
    }
    /* Append if room */
    if (bridge->widget_count < MAX_WIDGETS) {
        return bridge->widget_count++;
    }
    /* The pool is full: who goes is the kernel's call (lib/_runtime.js
     * victim(): least recently used, never a service, a pinned boot widget,
     * a nav-stack entry or the widget running now). */
    int victim = kernel_victim(bridge);
    if (victim >= 0) {
        LOGI("Pool full: evicting %s", bridge->widgets[victim].id);
        destroy_widget_slot(bridge, victim);
        return victim;
    }
    if (victim == -1) return -1;
    /* No kernel loaded: the old C rule, oldest stamp, skip the active one. */
    int64_t oldest = INT64_MAX;
    for (int i = 0; i < bridge->widget_count; i++) {
        if (i == bridge->active_widget) continue;
        if (!bridge->widgets[i].alive) continue;
        if (bridge->widgets[i].last_render_time < oldest) {
            oldest = bridge->widgets[i].last_render_time;
            victim = i;
        }
    }
    if (victim >= 0) {
        destroy_widget_slot(bridge, victim);
    }
    return victim;
}

/* Create a widget instance with given spec and params_hash.
   Returns slot index or -1 on failure. */
static int create_widget_instance(JSCBridge* bridge, const char* spec,
                                   const char* js_source, const char* params_hash,
                                   JSValueRef params_val) {
    char wid[256];
    make_widget_id(wid, spec, params_hash);

    /* Already exists? */
    int existing = find_widget(bridge, wid);
    if (existing >= 0) return existing;

    int idx = alloc_widget_slot(bridge);
    if (idx < 0) {
        LOGE("Cannot allocate widget slot for %s", wid);
        return -1;
    }

    /* Evaluate JS (each instance gets own widget_obj for closure isolation) */
    JSValueRef exception = NULL;
    const char* widget_path = widget_find_js_path(spec);
    const char* module_id = widget_path ? platform_rel_path(widget_path) : spec;
    JSValueRef result = eval_as_module(bridge, js_source, module_id, &exception);

    if (exception) {
        char* err = jsvalue_to_cstring(bridge->ctx, exception);
        LOGE("JS load error for %s: %s", wid, err);
        free(err);
        return -1;
    }

    if (!result || !JSValueIsObject(bridge->ctx, result)) {
        LOGE("Widget %s did not return an object", wid);
        return -1;
    }

    JSObjectRef widget_obj = JSValueToObject(bridge->ctx, result, NULL);
    JSValueProtect(bridge->ctx, widget_obj);

    WidgetData* wd = &bridge->widgets[idx];
    memset(wd, 0, sizeof(WidgetData));
    strncpy(wd->id, wid, 255);
    strncpy(wd->spec, spec, 255);
    strncpy(wd->params_hash, params_hash, 11);
    wd->widget_obj = widget_obj;
    wd->alive = 1;
    wd->last_render_time = now_ms();
    /* A fresh slot is a new instance to the kernel even if an old record
     * lingered (e.g. a slot cleared by hot reload). */
    kernel_id_call(bridge, "instGone", wid);
    (void)kernel_instance(bridge, wid, is_service_id(wid));
    /* Protect override_params: like state/widget_obj, once this ref lives in a
     * heap WidgetData field rather than a C-stack slot, the concurrent JSC
     * HeapHelper can collect it, leaving a dangling ref that crashes the next
     * render's env build (JSObjectGetProperty on a freed cell). */
    wd->override_params = params_val;
    if (wd->override_params) JSValueProtect(bridge->ctx, wd->override_params);

    /* Load persisted state from disk. Protect into a C local before
     * publishing to wd->state — once the ref leaves a C-stack slot for a
     * heap-resident WidgetData field, the concurrent JSC HeapHelper can
     * collect it before JSValueProtect runs. */
    JSValueRef loaded = state_load(bridge, spec, params_hash);
    JSValueRef state_val;
    if (loaded && !JSValueIsNull(bridge->ctx, loaded) &&
        !JSValueIsUndefined(bridge->ctx, loaded)) {
        state_val = loaded;
    } else {
        state_val = (JSValueRef)JSObjectMake(bridge->ctx, NULL, NULL);
    }
    JSValueProtect(bridge->ctx, state_val);
    wd->state = state_val;

    LOGI("Created widget instance: %s (index %d)", wid, idx);
    return idx;
}

/* ---- ctx (drawing) callbacks ---- */

static JSValueRef js_ctx_clear(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || !b->fb) {
        LOGE("ctx.clear: bridge=%p fb=%p", (void*)b, b ? (void*)b->fb : NULL);
        return JSValueMakeUndefined(ctx);
    }
    uint32_t color = 0xFF000000;
    if (argc > 0) {
        char* hex = jsvalue_to_cstring(ctx, args[0]);
        color = color_from_hex(hex);
        free(hex);
    }
    fb_clear(b->fb, color);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_ctx_setColor(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 1) return JSValueMakeUndefined(ctx);
    char* hex = jsvalue_to_cstring(ctx, args[0]);
    b->current_color = color_from_hex(hex);
    free(hex);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_ctx_setAlpha(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 1) return JSValueMakeUndefined(ctx);
    b->current_alpha = (float)JSValueToNumber(ctx, args[0], NULL);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_ctx_fillRect(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 4) return JSValueMakeUndefined(ctx);
    int x = (int)JSValueToNumber(ctx, args[0], NULL) + b->draw_offset_x;
    int y = (int)JSValueToNumber(ctx, args[1], NULL) + b->draw_offset_y;
    int w = (int)JSValueToNumber(ctx, args[2], NULL);
    int h = (int)JSValueToNumber(ctx, args[3], NULL);
    fb_fill_rect(b->fb, x, y, w, h, b->current_color);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_ctx_strokeRect(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 4) return JSValueMakeUndefined(ctx);
    int x = (int)JSValueToNumber(ctx, args[0], NULL) + b->draw_offset_x;
    int y = (int)JSValueToNumber(ctx, args[1], NULL) + b->draw_offset_y;
    int w = (int)JSValueToNumber(ctx, args[2], NULL);
    int h = (int)JSValueToNumber(ctx, args[3], NULL);
    if (b->line_width > 1)
        fb_stroke_rect_thick(b->fb, x, y, w, h, b->line_width, b->current_color);
    else
        fb_stroke_rect(b->fb, x, y, w, h, b->current_color);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_ctx_drawLine(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 4) return JSValueMakeUndefined(ctx);
    int x1 = (int)JSValueToNumber(ctx, args[0], NULL) + b->draw_offset_x;
    int y1 = (int)JSValueToNumber(ctx, args[1], NULL) + b->draw_offset_y;
    int x2 = (int)JSValueToNumber(ctx, args[2], NULL) + b->draw_offset_x;
    int y2 = (int)JSValueToNumber(ctx, args[3], NULL) + b->draw_offset_y;
    if (b->line_width > 1)
        fb_draw_line_thick(b->fb, x1, y1, x2, y2, b->line_width, b->current_color);
    else
        fb_draw_line(b->fb, x1, y1, x2, y2, b->current_color);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_ctx_drawCircle(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 3) return JSValueMakeUndefined(ctx);
    int cx_ = (int)JSValueToNumber(ctx, args[0], NULL) + b->draw_offset_x;
    int cy_ = (int)JSValueToNumber(ctx, args[1], NULL) + b->draw_offset_y;
    int r = (int)JSValueToNumber(ctx, args[2], NULL);
    if (b->line_width > 1)
        fb_draw_circle_thick(b->fb, cx_, cy_, r, b->line_width, b->current_color);
    else
        fb_draw_circle(b->fb, cx_, cy_, r, b->current_color);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_ctx_fillCircle(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 3) return JSValueMakeUndefined(ctx);
    int cx_ = (int)JSValueToNumber(ctx, args[0], NULL) + b->draw_offset_x;
    int cy_ = (int)JSValueToNumber(ctx, args[1], NULL) + b->draw_offset_y;
    int r = (int)JSValueToNumber(ctx, args[2], NULL);
    fb_fill_circle(b->fb, cx_, cy_, r, b->current_color);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_ctx_fillPolygon(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 1) return JSValueMakeUndefined(ctx);
    JSObjectRef arr = JSValueToObject(ctx, args[0], NULL);
    if (!arr) return JSValueMakeUndefined(ctx);
    JSStringRef lenStr = JSStringCreateWithUTF8CString("length");
    int len = (int)JSValueToNumber(ctx, JSObjectGetProperty(ctx, arr, lenStr, NULL), NULL);
    JSStringRelease(lenStr);
    if (len < 6 || len % 2 != 0) return JSValueMakeUndefined(ctx);
    int npts = len / 2;
    int* pts = (int*)malloc(len * sizeof(int));
    if (!pts) return JSValueMakeUndefined(ctx);
    for (int i = 0; i < len; i++) {
        pts[i] = (int)JSValueToNumber(ctx, JSObjectGetPropertyAtIndex(ctx, arr, i, NULL), NULL);
        pts[i] += (i % 2 == 0) ? b->draw_offset_x : b->draw_offset_y;
    }
    fb_fill_polygon(b->fb, pts, npts, b->current_color);
    free(pts);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_ctx_setLineWidth(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 1) return JSValueMakeUndefined(ctx);
    int w = (int)JSValueToNumber(ctx, args[0], NULL);
    b->line_width = w < 1 ? 1 : w;
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_ctx_fillRoundRect(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 5) return JSValueMakeUndefined(ctx);
    int x = (int)JSValueToNumber(ctx, args[0], NULL) + b->draw_offset_x;
    int y = (int)JSValueToNumber(ctx, args[1], NULL) + b->draw_offset_y;
    int w = (int)JSValueToNumber(ctx, args[2], NULL);
    int h = (int)JSValueToNumber(ctx, args[3], NULL);
    int r = (int)JSValueToNumber(ctx, args[4], NULL);
    fb_fill_round_rect(b->fb, x, y, w, h, r, b->current_color);
    return JSValueMakeUndefined(ctx);
}

/* Try to find or load a font by name. Returns FontRenderer* or NULL. */
static FontRenderer* resolve_font(JSCBridge* b, const char* name) {
    /* Alias: "mono" → term_font */
    if (strcmp(name, "mono") == 0) {
        return b->term_font_loaded ? &b->term_font : NULL;
    }
    /* Alias: "default" → main font */
    if (strcmp(name, "default") == 0) {
        return b->font;
    }

    /* Check cache */
    for (int i = 0; i < b->font_cache_count; i++) {
        if (strcmp(b->font_cache[i].name, name) == 0) {
            return b->font_cache[i].loaded ? &b->font_cache[i].fr : NULL;
        }
    }

    /* Try to load */
    if (b->font_cache_count >= MAX_CACHED_FONTS) return NULL;

    int idx = b->font_cache_count;
    strncpy(b->font_cache[idx].name, name, sizeof(b->font_cache[idx].name) - 1);

    /* Build candidate paths: absolute path, FONTS_DIR/{name}.ttf, /system/fonts/{name}.ttf */
    const char* try_paths[4];
    char buf1[128], buf2[128];
    int n = 0;

    if (strcmp(name, "bold") == 0) {
        /* ctx.setFont(size, 'bold'): the bold weight of the UI face. Missing
         * = not cached as loaded, so setFont falls back to the regular face. */
        try_paths[n++] = FONTS_DIR "Inter-Bold.ttf";
    } else if (name[0] == '/') {
        try_paths[n++] = name;
    } else {
        snprintf(buf1, sizeof(buf1), FONTS_DIR "%s.ttf", name);
        snprintf(buf2, sizeof(buf2), "/system/fonts/%s.ttf", name);
        try_paths[n++] = buf1;
        try_paths[n++] = buf2;
    }

    for (int i = 0; i < n; i++) {
        if (access(try_paths[i], R_OK) != 0) continue;
        if (font_init(&b->font_cache[idx].fr, try_paths[i]) == 0) {
            b->font_cache[idx].loaded = 1;
            b->font_cache_count++;
            LOGI("Font cached: '%s' → %s", name, try_paths[i]);
            return &b->font_cache[idx].fr;
        }
    }

    /* Mark as failed so we don't retry */
    b->font_cache[idx].loaded = 0;
    b->font_cache_count++;
    LOGI("Font not found: '%s'", name);
    return NULL;
}

static JSValueRef js_ctx_setFont(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 1) return JSValueMakeUndefined(ctx);
    float size = (float)JSValueToNumber(ctx, args[0], NULL);

    /* Optional second arg: font name */
    if (argc >= 2 && JSValueIsString(ctx, args[1])) {
        char name[64];
        JSStringRef sref = JSValueToStringCopy(ctx, args[1], NULL);
        JSStringGetUTF8CString(sref, name, sizeof(name));
        JSStringRelease(sref);

        FontRenderer* fr = resolve_font(b, name);
        if (fr) {
            b->active_font = fr;
            font_set_size(fr, size);
            return JSValueMakeUndefined(ctx);
        }
    }

    b->active_font = b->font;
    font_set_size(b->font, size);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_ctx_fillText(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 3) return JSValueMakeUndefined(ctx);
    char* text = jsvalue_to_cstring(ctx, args[0]);
    int x = (int)JSValueToNumber(ctx, args[1], NULL) + b->draw_offset_x;
    int y = (int)JSValueToNumber(ctx, args[2], NULL) + b->draw_offset_y;
    FontRenderer* f = b->active_font ? b->active_font : b->font;
    font_render_text(f, b->fb, text, x, y, b->current_color, b->current_alpha);
    free(text);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_ctx_fillTextRotated(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 4) return JSValueMakeUndefined(ctx);
    char* text = jsvalue_to_cstring(ctx, args[0]);
    int x = (int)JSValueToNumber(ctx, args[1], NULL) + b->draw_offset_x;
    int y = (int)JSValueToNumber(ctx, args[2], NULL) + b->draw_offset_y;
    float angle = (float)JSValueToNumber(ctx, args[3], NULL);
    FontRenderer* f = b->active_font ? b->active_font : b->font;
    font_render_text_rotated(f, b->fb, text, x, y, angle, b->current_color, b->current_alpha);
    free(text);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_ctx_measureText(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 1) return JSValueMakeUndefined(ctx);
    char* text = jsvalue_to_cstring(ctx, args[0]);
    FontRenderer* f = b->active_font ? b->active_font : b->font;
    TextMetrics m = font_measure_text(f, text);
    free(text);

    JSObjectRef obj = JSObjectMake(ctx, NULL, NULL);
    set_prop_number(ctx, obj, "width", m.w);
    set_prop_number(ctx, obj, "height", m.h);
    return obj;
}

static JSValueRef js_ctx_clip(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 4) return JSValueMakeUndefined(ctx);
    int x = (int)JSValueToNumber(ctx, args[0], NULL) + b->draw_offset_x;
    int y = (int)JSValueToNumber(ctx, args[1], NULL) + b->draw_offset_y;
    int w = (int)JSValueToNumber(ctx, args[2], NULL);
    int h = (int)JSValueToNumber(ctx, args[3], NULL);
    fb_clip(b->fb, x, y, w, h);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_ctx_unclip(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (b) fb_unclip(b->fb);
    return JSValueMakeUndefined(ctx);
}

static int option_int(JSContextRef ctx, JSObjectRef obj, const char* name, int fallback) {
    JSValueRef v = get_prop(ctx, obj, name);
    if (JSValueIsUndefined(ctx, v) || JSValueIsNull(ctx, v)) return fallback;
    double n = JSValueToNumber(ctx, v, NULL);
    if (n != n) return fallback;
    return (int)n;
}

static void parse_dither_options(JSContextRef ctx, JSObjectRef opts, int* dither, int* levels) {
    if (!opts) return;
    JSValueRef dv = get_prop(ctx, opts, "dither");
    if (JSValueIsString(ctx, dv)) {
        char* s = jsvalue_to_cstring(ctx, dv);
        if (s) {
            if (strcmp(s, "atkinson") == 0) *dither = 1;
            else if (strcmp(s, "bayer") == 0 || strcmp(s, "ordered") == 0) *dither = 2;
            else if (strcmp(s, "none") == 0) *dither = 0;
            free(s);
        }
    }
    *levels = option_int(ctx, opts, "levels", *levels);
    *levels = option_int(ctx, opts, "ditherLevels", *levels);
    *levels = option_int(ctx, opts, "grayLevels", *levels);
}

/* ctx.blitLuma(uint8array, srcW, srcH, dstX, dstY, dstW, dstH, opts)
 * Fast push of an 8-bit grayscale buffer to the widget's slot of the fb.
 * Honors draw_offset/clip like fillRect. opts.dither: 'none' (default),
 * 'atkinson' (error-diffusion, prettier but temporally chaotic on live
 * input), or 'bayer' (8x8 ordered, stable frame-to-frame).
 * opts.levels sets Bayer gray levels; native normalizes to a power of two. */
static JSValueRef js_ctx_blitLuma(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || !b->fb || argc < 7) return JSValueMakeUndefined(ctx);
    if (!JSValueIsObject(ctx, args[0])) return JSValueMakeUndefined(ctx);
    JSObjectRef ua = JSValueToObject(ctx, args[0], NULL);
    JSTypedArrayType t = JSValueGetTypedArrayType(ctx, ua, NULL);
    if (t != kJSTypedArrayTypeUint8Array && t != kJSTypedArrayTypeUint8ClampedArray)
        return JSValueMakeUndefined(ctx);
    uint8_t* data = (uint8_t*)JSObjectGetTypedArrayBytesPtr(ctx, ua, NULL);
    size_t dlen = JSObjectGetTypedArrayLength(ctx, ua, NULL);
    int sw = (int)JSValueToNumber(ctx, args[1], NULL);
    int sh = (int)JSValueToNumber(ctx, args[2], NULL);
    int dx = (int)JSValueToNumber(ctx, args[3], NULL) + b->draw_offset_x;
    int dy = (int)JSValueToNumber(ctx, args[4], NULL) + b->draw_offset_y;
    int dw = (int)JSValueToNumber(ctx, args[5], NULL);
    int dh = (int)JSValueToNumber(ctx, args[6], NULL);
    if (!data || sw <= 0 || sh <= 0 || (size_t)sw * sh > dlen)
        return JSValueMakeUndefined(ctx);

    int dither = 0;
    int dither_levels = 2;
    if (argc >= 8 && JSValueIsObject(ctx, args[7])) {
        parse_dither_options(ctx, JSValueToObject(ctx, args[7], NULL), &dither, &dither_levels);
    }
    fb_blit_luma(b->fb, data, sw, sh, dx, dy, dw, dh, dither, dither_levels);
    return JSValueMakeUndefined(ctx);
}

/* ---- env callbacks ---- */

static JSValueRef js_env_timer(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 1) return JSValueMakeUndefined(ctx);
    WidgetData* wd = get_active_widget(b);
    if (wd) {
        wd->timer_interval_ms = (int64_t)JSValueToNumber(ctx, args[0], NULL);
        wd->last_timer_tick = now_ms();
        wd->timer_active = 1;
    }
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_timeout(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 1) return JSValueMakeUndefined(ctx);
    WidgetData* wd = get_active_widget(b);
    if (wd) {
        wd->timeout_ms = (int64_t)JSValueToNumber(ctx, args[0], NULL);
        wd->timeout_set_time = now_ms();
        wd->timeout_active = 1;
    }
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_invalidate(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function;(void)thisObject;(void)argc;(void)args;(void)exc;
    JSCBridge* b=get_bridge(ctx);WidgetData* wd=b?get_active_widget(b):NULL;
    if(wd){wd->timeout_ms=0;wd->timeout_set_time=now_ms();wd->timeout_active=1;}
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_cancelTimers(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b) return JSValueMakeUndefined(ctx);
    WidgetData* wd = get_active_widget(b);
    if (wd) {
        wd->timer_active = 0;
        wd->timeout_active = 0;
    }
    return JSValueMakeUndefined(ctx);
}

/* The nav stack itself (mechanism). Every push lands here: a request the
 * kernel allowed, or a stack restored after a reload. */
static int nav_store_push(JSCBridge* b, const char* spec, const char* params_hash,
                          const char* params_json) {
    if (!b || !spec || b->nav_depth >= NAV_SLOTS) return 0;
    jni_bridge_hide_keyboard();
    /* The hide belongs to the screen being covered. The destination may own
     * an editor and request its keyboard in the first frame (for example
     * Home's quick-add Notes flow). */
    jni_bridge_rearm_keyboard();
    webview_hide();
    strncpy(b->nav_stack[b->nav_depth].spec, spec, 255);
    b->nav_stack[b->nav_depth].spec[255] = '\0';
    if (params_hash) {
        strncpy(b->nav_stack[b->nav_depth].params_hash, params_hash, 11);
        b->nav_stack[b->nav_depth].params_hash[11] = '\0';
    } else {
        b->nav_stack[b->nav_depth].params_hash[0] = '\0';
    }
    if (params_json) {
        strncpy(b->nav_stack[b->nav_depth].params_json, params_json, 1023);
        b->nav_stack[b->nav_depth].params_json[1023] = '\0';
    } else {
        b->nav_stack[b->nav_depth].params_json[0] = '\0';
    }
    b->nav_depth++;
    b->nav_dirty = 1;
    kernel_navigated(b);
    LOGI("Navigate push: %s (hash=%s, depth=%d)", spec,
         b->nav_stack[b->nav_depth - 1].params_hash, b->nav_depth);
    return 1;
}

/* A push the kernel allowed: params arrive as the JSON the request carried. */
static int nav_apply_push(JSCBridge* b, const char* spec, const char* params_json) {
    char ph[12] = "";
    if (params_json && *params_json) {
        JSStringRef js = JSStringCreateWithUTF8CString(params_json);
        JSValueRef v = JSValueMakeFromJSONString(b->ctx, js);
        JSStringRelease(js);
        if (v) hash_params(b->ctx, v, ph);
    }
    return nav_store_push(b, spec, ph, ph[0] ? params_json : NULL);
}

static int nav_pop(JSCBridge* b);

static char* nav_str(JSContextRef ctx, JSObjectRef obj, const char* name) {
    JSValueRef v = get_prop(ctx, obj, name);
    if (!v || !JSValueIsString(ctx, v)) return NULL;
    return jsvalue_to_cstring(ctx, v);
}

/* Apply what the kernel allows of its queue, in request order, each checked
 * against the depth at that moment (lib/_runtime.js navNext). Android drains
 * right after every request, so env.navigate/env.back take effect when they
 * return, as they always did. Returns how many requests were applied. */
static int nav_drain(JSCBridge* b) {
    if (!b || b->nav_draining) return 0;
    b->nav_draining = 1;
    int applied = 0;
    for (;;) {
        JSValueRef arg = JSValueMakeNumber(b->ctx, (double)(b->nav_depth + 1));
        JSValueRef r = kernel_call(b, "navNext", 1, &arg);
        if (!r || !JSValueIsObject(b->ctx, r)) break;
        JSObjectRef ro = JSValueToObject(b->ctx, r, NULL);
        char* op = nav_str(b->ctx, ro, "op");
        char* spec = nav_str(b->ctx, ro, "spec");
        char* params = nav_str(b->ctx, ro, "params");
        char* why = nav_str(b->ctx, ro, "why");
        JSValueRef okv = get_prop(b->ctx, ro, "ok");
        int ok = okv && JSValueToBoolean(b->ctx, okv);
        if (op && strcmp(op, "pop") == 0) {
            if (ok) applied += nav_pop(b);
            else LOGI("Navigate back refused: %s (depth=%d)", why ? why : "?", b->nav_depth);
        } else if (ok) {
            applied += nav_apply_push(b, spec ? spec : "", params);
        } else {
            LOGI("Navigate push refused: %s why=%s (depth=%d)", spec ? spec : "",
                 why ? why : "?", b->nav_depth);
        }
        free(op); free(spec); free(params); free(why);
    }
    b->nav_draining = 0;
    return applied;
}

/* env.navigate / env.back / a deep link / an unclaimed Back: a request to the
 * kernel, then drained. Without a kernel the stack still works: apply it. */
static int nav_request(JSCBridge* b, const char* op, const char* spec, const char* params_json) {
    if (!b) return 0;
    JSValueRef args[3] = { kernel_str_value(b, op, 0), kernel_str_value(b, spec, 1),
                           kernel_str_value(b, params_json, 1) };
    if (!kernel_call(b, "navRequest", 3, args)) {
        if (strcmp(op, "pop") == 0) return nav_pop(b);
        return spec ? nav_apply_push(b, spec, params_json) : 0;
    }
    return nav_drain(b);
}

static JSValueRef js_env_navigate(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 1) return JSValueMakeUndefined(ctx);
    char* spec = jsvalue_to_cstring(ctx, args[0]);
    char* params = NULL;
    /* Optional second arg: params object */
    if (argc >= 2 && JSValueIsObject(ctx, args[1])) {
        JSStringRef json = JSValueCreateJSONString(ctx, args[1], 0, NULL);
        if (json) {
            size_t len = JSStringGetMaximumUTF8CStringSize(json);
            params = (char*)malloc(len);
            if (params) JSStringGetUTF8CString(json, params, len);
            JSStringRelease(json);
        }
    }
    (void)nav_request(b, "push", spec, params);
    free(params);
    free(spec);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_log(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 1) return JSValueMakeUndefined(ctx);
    char* msg = jsvalue_to_cstring(ctx, args[0]);
    LOGI("JS: %s", msg);
    free(msg);
    return JSValueMakeUndefined(ctx);
}

/* One pop off the stack (mechanism). Whether the popped instance dies with
 * its entry is lib/_runtime.js screenLeave(): a parameterized (document)
 * screen does, an app singleton stays in the pool. */
static int nav_pop(JSCBridge* b) {
    if (!b || b->nav_depth <= 0) return 0;
    jni_bridge_hide_keyboard();
    webview_hide();
    int top = b->nav_depth - 1;
    char wid[256];
    make_widget_id(wid, b->nav_stack[top].spec, b->nav_stack[top].params_hash);
    JSValueRef largs[3] = { kernel_str_value(b, wid, 0), kernel_str_value(b, "pop", 0),
                            JSValueMakeBoolean(b->ctx, b->nav_stack[top].params_hash[0] != 0) };
    JSValueRef lv = kernel_call(b, "screenLeave", 3, largs);
    int destroy = lv ? JSValueToBoolean(b->ctx, lv)
                     : (b->nav_stack[top].params_hash[0] != 0);  /* no kernel: the old rule */
    int idx = destroy ? find_widget(b, wid) : -1;
    if (idx >= 0) {
        if (b->call_depth > 0) {
            /* It may be the widget calling env.back() right now: destroying
             * its slot under it left the rest of that call writing into a
             * zeroed slot. Destroy it when the call returns. */
            b->pending_destroy[idx] = 1;
            LOGI("Navigate back: destroy deferred for %s", wid);
        } else {
            destroy_widget_slot(b, idx);
            LOGI("Navigate back: destroyed instance %s", wid);
        }
    }
    b->nav_depth--;
    b->nav_dirty = 1;
    kernel_navigated(b);
    LOGI("Navigate back (depth=%d)", b->nav_depth);
    return 1;
}

int jsc_nav_back(JSCBridge* bridge) { return nav_request(bridge, "pop", NULL, NULL); }

/* Unwind to the home screen. An `--es navigate` intent is an arrival from
 * outside, not a step in the user's current journey, so it starts from home:
 * without this, repeated deep-links stack up and the 7-deep cap silently
 * swallows every push past the seventh (an app sweep would then screenshot
 * the same screen 46 times). */
void jsc_nav_reset(JSCBridge* bridge) {
    if (!bridge) return;
    (void)kernel_call(bridge, "navClear", 0, NULL);
    while (nav_pop(bridge)) {}
}

static JSValueRef js_env_back(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b) return JSValueMakeUndefined(ctx);
    (void)nav_request(b, "pop", NULL, NULL);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_hitZone(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 5) return JSValueMakeUndefined(ctx);
    int x = (int)JSValueToNumber(ctx, args[0], NULL) + b->draw_offset_x;
    int y = (int)JSValueToNumber(ctx, args[1], NULL) + b->draw_offset_y;
    int w = (int)JSValueToNumber(ctx, args[2], NULL);
    int h = (int)JSValueToNumber(ctx, args[3], NULL);
    char* id = jsvalue_to_cstring(ctx, args[4]);
    input_add_hit_zone(b->input_mgr, x, y, w, h, id);
    free(id);
    return JSValueMakeUndefined(ctx);
}

static double object_number(JSContextRef ctx, JSObjectRef obj, const char* name,
                            double fallback, int* present) {
    JSValueRef v = get_prop(ctx, obj, name);
    int has = v && JSValueIsNumber(ctx, v);
    if (present) *present = has;
    return has ? JSValueToNumber(ctx, v, NULL) : fallback;
}

static char* object_string(JSContextRef ctx, JSObjectRef obj, const char* name) {
    JSValueRef v = get_prop(ctx, obj, name);
    if (!v || JSValueIsUndefined(ctx, v) || JSValueIsNull(ctx, v)) return NULL;
    return jsvalue_to_cstring(ctx, v);
}

static uint32_t object_color(JSContextRef ctx, JSObjectRef obj, const char* name,
                             uint32_t fallback) {
    JSValueRef v = get_prop(ctx, obj, name);
    if (!v || JSValueIsUndefined(ctx, v) || JSValueIsNull(ctx, v)) return fallback;
    if (JSValueIsNumber(ctx, v)) return (uint32_t)JSValueToNumber(ctx, v, NULL);
    char* s = jsvalue_to_cstring(ctx, v);
    uint32_t color = s ? color_from_hex(s) : fallback;
    free(s);
    return color;
}

static const char* active_layer_owner(JSCBridge* b) {
    WidgetData* wd = get_active_widget(b);
    return wd ? wd->id : "";
}

static void typed_array_noop(void* bytes, void* context) {
    (void)bytes; (void)context;
}

static JSObjectRef make_shared_typed_array(JSContextRef ctx, JSTypedArrayType type,
                                            void* bytes, size_t byte_len) {
    return JSObjectMakeTypedArrayWithBytesNoCopy(ctx, type, bytes, byte_len,
                                                 typed_array_noop, NULL, NULL);
}

/* env.layers.buffer(): views over C-owned memory. JS writes PATCH as u32/f32,
 * increments control[0], then commit(). No patch objects or copies are made. */
static JSValueRef js_layers_buffer(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function; (void)thisObject; (void)argc; (void)args; (void)exc;
    JSCBridge* b = get_bridge(ctx);
    if (!b || !b->layers) return JSValueMakeNull(ctx);
    size_t patch_words = 0, present_floats = 0, control_words = 0;
    uint32_t* patch = layer_engine_patch_words(b->layers, &patch_words);
    float* present = layer_engine_present_fields(b->layers, &present_floats);
    uint32_t* control = layer_engine_shared_control(b->layers, &control_words);
    JSObjectRef result = JSObjectMake(ctx, NULL, NULL);
    set_prop_value(ctx, result, "patches", make_shared_typed_array(
        ctx, kJSTypedArrayTypeUint32Array, patch, patch_words * sizeof(uint32_t)));
    set_prop_value(ctx, result, "present", make_shared_typed_array(
        ctx, kJSTypedArrayTypeFloat32Array, present, present_floats * sizeof(float)));
    set_prop_value(ctx, result, "control", make_shared_typed_array(
        ctx, kJSTypedArrayTypeUint32Array, control, control_words * sizeof(uint32_t)));
    set_prop_number(ctx, result, "capacity", LAYER_MAX_LAYERS);
    set_prop_number(ctx, result, "fieldCount", LAYER_FIELD_COUNT);
    set_prop_number(ctx, result, "patchCapacity", LAYER_PATCH_CAPACITY);
    JSObjectRef fields = JSObjectMake(ctx, NULL, NULL);
    static const char* names[LAYER_FIELD_COUNT] = {
        "posX","posY","boundsW","boundsH","anchorX","anchorY",
        "mat0","mat1","mat2","mat3","mat4","mat5","mat6","mat7",
        "mat8","mat9","mat10","mat11","mat12","mat13","mat14","mat15",
        "opacity","texId"
    };
    for (int i = 0; i < (int)LAYER_FIELD_COUNT; i++) set_prop_number(ctx, fields, names[i], i);
    set_prop_value(ctx, result, "fields", fields);
    return result;
}

static JSValueRef js_layers_slot(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function; (void)thisObject; (void)exc;
    JSCBridge* b = get_bridge(ctx);
    if (!b || !b->layers || argc < 1) return JSValueMakeNumber(ctx, -1);
    char* key = jsvalue_to_cstring(ctx, args[0]);
    layer_engine_app_lock(b->layers);
    int slot = layer_engine_slot(b->layers, active_layer_owner(b), key);
    layer_engine_app_unlock(b->layers);
    free(key);
    return JSValueMakeNumber(ctx, slot);
}

static JSValueRef js_layers_commit(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function; (void)thisObject; (void)exc;
    JSCBridge* b = get_bridge(ctx);
    if (!b || !b->layers) return JSValueMakeNumber(ctx, 0);
    size_t n = 0;
    uint32_t* control = layer_engine_shared_control(b->layers, &n);
    uint32_t head = argc > 0 && JSValueIsNumber(ctx, args[0])
                  ? (uint32_t)JSValueToNumber(ctx, args[0], NULL)
                  : control[0];
    control[0] = head;
    /* No engine lock: publishing a batch is an atomic release store of the ring
     * head (the render worker is the sole PRESENT writer and drains from it).
     * Taking the lock here meant every commit -- one per drag sample on a live
     * gesture -- could block behind a whole composite; an 18ms wait was
     * measured on the 16K page. */
    int committed = layer_engine_commit(b->layers, head, now_ms());
    return JSValueMakeNumber(ctx, committed);
}

static JSValueRef js_layers_configure(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function; (void)thisObject; (void)exc;
    JSCBridge* b=get_bridge(ctx);
    if(!b||!b->layers||argc<2||!JSValueIsObject(ctx,args[1])) return JSValueMakeBoolean(ctx,0);
    char* key=jsvalue_to_cstring(ctx,args[0]);
    JSObjectRef o=JSValueToObject(ctx,args[1],NULL);
    char* parent=object_string(ctx,o,"parent");
    LayerNodeConfig c={0}; c.parent_key=parent;
    c.anchor_x=(float)object_number(ctx,o,"anchorX",.5,NULL);
    c.anchor_y=(float)object_number(ctx,o,"anchorY",.5,NULL);
    JSValueRef mv=get_prop(ctx,o,"matrix");
    if(mv&&JSValueIsObject(ctx,mv)){
        JSObjectRef ma=JSValueToObject(ctx,mv,NULL); c.has_matrix=1;
        for(unsigned i=0;i<16;i++) c.matrix[i]=(float)JSValueToNumber(
            ctx,JSObjectGetPropertyAtIndex(ctx,ma,i,NULL),NULL);
    }
    JSValueRef cv=get_prop(ctx,o,"clip");
    if(cv&&JSValueIsObject(ctx,cv)){
        JSObjectRef co=JSValueToObject(ctx,cv,NULL); c.clip_enabled=1;
        c.clip_x=(float)object_number(ctx,co,"x",0,NULL);
        c.clip_y=(float)object_number(ctx,co,"y",0,NULL);
        c.clip_w=(float)object_number(ctx,co,"w",0,NULL);
        c.clip_h=(float)object_number(ctx,co,"h",0,NULL);
    }
    layer_engine_app_lock(b->layers);
    int ok=layer_engine_configure_node(b->layers,active_layer_owner(b),key,&c);
    layer_engine_app_unlock(b->layers);
    free(parent);free(key);return JSValueMakeBoolean(ctx,ok);
}

static JSValueRef js_layers_texture(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function;(void)thisObject;(void)exc;JSCBridge* b=get_bridge(ctx);
    if(!b||!b->layers||argc<3||!JSValueIsObject(ctx,args[2])) return JSValueMakeNumber(ctx,0);
    int w=(int)JSValueToNumber(ctx,args[0],NULL),h=(int)JSValueToNumber(ctx,args[1],NULL);
    JSObjectRef a=JSValueToObject(ctx,args[2],NULL);
    void* bytes=JSObjectGetTypedArrayBytesPtr(ctx,a,NULL);
    size_t len=JSObjectGetTypedArrayByteLength(ctx,a,NULL);
    layer_engine_app_lock(b->layers);
    int id=layer_engine_texture_rgba(b->layers,w,h,bytes,len);
    layer_engine_app_unlock(b->layers);
    return JSValueMakeNumber(ctx,id);
}

static JSValueRef js_layers_use_texture(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function;(void)thisObject;(void)exc;JSCBridge* b=get_bridge(ctx);
    if(!b||!b->layers||argc<2)return JSValueMakeBoolean(ctx,0);
    char* key=jsvalue_to_cstring(ctx,args[0]);int id=(int)JSValueToNumber(ctx,args[1],NULL);
    layer_engine_app_lock(b->layers);
    int ok=layer_engine_set_texture(b->layers,active_layer_owner(b),key,id);
    layer_engine_app_unlock(b->layers);free(key);return JSValueMakeBoolean(ctx,ok);
}

/* Paint one CPU content texture on logical changes. The ordinary ctx object
 * targets a temporary framebuffer only for the duration of the callback;
 * geometry animation later reuses the uploaded pixels without invoking JS. */
/* env.layers.upload(textureId) -- hand a painted texture to the GPU on an idle
 * frame. Without it the upload lands on the first frame that draws the texture,
 * which is exactly the frame a prewarmed page arrives on. */
static JSValueRef js_layers_upload(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function;(void)thisObject;(void)exc;JSCBridge* b=get_bridge(ctx);
    if(!b||!b->layers||argc<1)return JSValueMakeBoolean(ctx,0);
    int id=(int)JSValueToNumber(ctx,args[0],NULL);
    layer_engine_app_lock(b->layers);
    int ok=layer_engine_texture_upload(b->layers,id);
    layer_engine_app_unlock(b->layers);
    return JSValueMakeBoolean(ctx,ok);
}

static JSValueRef js_layers_paint(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function;(void)thisObject;JSCBridge* b=get_bridge(ctx);
    if(!b||!b->layers||argc<3||!JSValueIsObject(ctx,args[2]))return JSValueMakeNumber(ctx,0);
    int w=(int)JSValueToNumber(ctx,args[0],NULL),h=(int)JSValueToNumber(ctx,args[1],NULL);
    int prior_id=argc>3?(int)JSValueToNumber(ctx,args[3],NULL):0;
    JSObjectRef callback=JSValueToObject(ctx,args[2],NULL);
    if(w<=0||h<=0||!callback||!JSObjectIsFunction(ctx,callback))return JSValueMakeNumber(ctx,0);
    FrameBuffer temp={0};if(fb_init(&temp,w,h)!=0)return JSValueMakeNumber(ctx,0);
    fb_clear(&temp,0x00000000u);
    FrameBuffer* saved_fb=b->fb;int saved_x=b->draw_offset_x,saved_y=b->draw_offset_y;
    uint32_t saved_color=b->current_color;float saved_alpha=b->current_alpha;
    int saved_line=b->line_width;FontRenderer* saved_font=b->active_font;
    b->fb=&temp;b->draw_offset_x=b->draw_offset_y=0;b->line_width=1;
    JSObjectRef global=JSContextGetGlobalObject(ctx);
    JSObjectRef ctx_obj=JSValueToObject(ctx,get_prop(ctx,global,"ctx"),NULL);
    JSValueRef call_args[1]={(JSValueRef)ctx_obj},exception=NULL;
    JSObjectCallAsFunction(ctx,callback,NULL,1,call_args,&exception);
    b->fb=saved_fb;b->draw_offset_x=saved_x;b->draw_offset_y=saved_y;
    b->current_color=saved_color;b->current_alpha=saved_alpha;
    b->line_width=saved_line;b->active_font=saved_font;
    layer_engine_app_lock(b->layers);
    int id=prior_id?layer_engine_texture_update_rgba(b->layers,prior_id,w,h,temp.pixels,
                  (size_t)w*h*4):layer_engine_texture_rgba(b->layers,w,h,temp.pixels,(size_t)w*h*4);
    layer_engine_app_unlock(b->layers);fb_free(&temp);
    if(exception&&exc)*exc=exception;
    return JSValueMakeNumber(ctx,id);
}

static JSValueRef js_layer_gl_create_buffer(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function;(void)thisObject;(void)exc;JSCBridge* b=get_bridge(ctx);
    if(!b||!b->layers||argc<1||!JSValueIsObject(ctx,args[0]))return JSValueMakeNumber(ctx,0);
    JSObjectRef a=JSValueToObject(ctx,args[0],NULL);
    void* bytes=JSObjectGetTypedArrayBytesPtr(ctx,a,NULL);
    size_t len=JSObjectGetTypedArrayByteLength(ctx,a,NULL);
    if(!bytes||len<sizeof(float)||len%sizeof(float))return JSValueMakeNumber(ctx,0);
    layer_engine_app_lock(b->layers);
    int id=layer_engine_gl_create_buffer(b->layers,active_layer_owner(b),
                                         (const float*)bytes,len/sizeof(float));
    layer_engine_app_unlock(b->layers);return JSValueMakeNumber(ctx,id);
}

static JSValueRef js_layer_gl_create_program(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function;(void)thisObject;(void)exc;JSCBridge* b=get_bridge(ctx);
    if(!b||!b->layers||argc<2)return JSValueMakeNumber(ctx,0);
    char* vs=jsvalue_to_cstring(ctx,args[0]);char* fs=jsvalue_to_cstring(ctx,args[1]);
    layer_engine_app_lock(b->layers);
    int id=layer_engine_gl_create_program(b->layers,active_layer_owner(b),vs,fs);
    layer_engine_app_unlock(b->layers);free(vs);free(fs);return JSValueMakeNumber(ctx,id);
}

static JSValueRef js_layer_gl_create_surface(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function;(void)thisObject;(void)exc;JSCBridge* b=get_bridge(ctx);
    if(!b||!b->layers||argc<2)return JSValueMakeNull(ctx);
    int w=(int)JSValueToNumber(ctx,args[0],NULL),h=(int)JSValueToNumber(ctx,args[1],NULL),tex=0;
    layer_engine_app_lock(b->layers);
    int id=layer_engine_gl_create_surface(b->layers,active_layer_owner(b),w,h,&tex);
    layer_engine_app_unlock(b->layers);
    if(!id)return JSValueMakeNull(ctx);
    JSObjectRef out=JSObjectMake(ctx,NULL,NULL);set_prop_number(ctx,out,"surface",id);
    set_prop_number(ctx,out,"texture",tex);set_prop_number(ctx,out,"w",w);set_prop_number(ctx,out,"h",h);
    return out;
}

static JSValueRef js_layer_gl_uniform(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function;(void)thisObject;(void)exc;JSCBridge* b=get_bridge(ctx);
    if(!b||!b->layers||argc<2)return JSValueMakeNumber(ctx,0);
    int program=(int)JSValueToNumber(ctx,args[0],NULL);char* name=jsvalue_to_cstring(ctx,args[1]);
    layer_engine_app_lock(b->layers);
    int id=layer_engine_gl_uniform(b->layers,active_layer_owner(b),program,name);
    layer_engine_app_unlock(b->layers);free(name);return JSValueMakeNumber(ctx,id);
}

static JSValueRef js_layer_gl_buffer(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function;(void)thisObject;(void)argc;(void)args;(void)exc;JSCBridge* b=get_bridge(ctx);
    if(!b||!b->layers)return JSValueMakeNull(ctx);
    size_t cw=0,uf=0,ctl=0;uint32_t* commands=layer_engine_gl_command_words(b->layers,&cw);
    float* uniforms=layer_engine_gl_uniform_values(b->layers,&uf);
    uint32_t* control=layer_engine_gl_control(b->layers,&ctl);
    JSObjectRef out=JSObjectMake(ctx,NULL,NULL);
    set_prop_value(ctx,out,"commands",make_shared_typed_array(ctx,kJSTypedArrayTypeUint32Array,
                   commands,cw*sizeof(uint32_t)));
    set_prop_value(ctx,out,"uniforms",make_shared_typed_array(ctx,kJSTypedArrayTypeFloat32Array,
                   uniforms,uf*sizeof(float)));
    set_prop_value(ctx,out,"control",make_shared_typed_array(ctx,kJSTypedArrayTypeUint32Array,
                   control,ctl*sizeof(uint32_t)));
    set_prop_number(ctx,out,"commandCapacity",cw/4);set_prop_number(ctx,out,"uniformCapacity",uf);
    /* The engine owns these floats and refills them per frame while repeating:
     * [0] seconds, [1] frame parity. A batch aims a uniform at them. */
    set_prop_number(ctx,out,"timeSlot",(double)(uf-4));
    JSObjectRef ops=JSObjectMake(ctx,NULL,NULL);
    set_prop_number(ctx,ops,"CLEAR",LAYER_GL_CLEAR);set_prop_number(ctx,ops,"USE_PROGRAM",LAYER_GL_USE_PROGRAM);
    set_prop_number(ctx,ops,"BIND_BUFFER",LAYER_GL_BIND_BUFFER);set_prop_number(ctx,ops,"UNIFORM1",LAYER_GL_UNIFORM1);
    set_prop_number(ctx,ops,"UNIFORM2",LAYER_GL_UNIFORM2);set_prop_number(ctx,ops,"UNIFORM4",LAYER_GL_UNIFORM4);
    set_prop_number(ctx,ops,"DRAW",LAYER_GL_DRAW);set_prop_value(ctx,out,"ops",ops);
    JSObjectRef modes=JSObjectMake(ctx,NULL,NULL);
    set_prop_number(ctx,modes,"TRIANGLES",LAYER_GL_TRIANGLES);
    set_prop_number(ctx,modes,"TRIANGLE_STRIP",LAYER_GL_TRIANGLE_STRIP);
    set_prop_number(ctx,modes,"LINES",LAYER_GL_LINES);set_prop_value(ctx,out,"modes",modes);
    return out;
}

/* gl.repeat(on): keep re-running the committed batch every vsync with engine
 * time, so a shader is live without the app waking up to say so. */
static JSValueRef js_layer_gl_repeat(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function;(void)thisObject;(void)exc;JSCBridge* b=get_bridge(ctx);
    if(!b||!b->layers)return JSValueMakeBoolean(ctx,0);
    int on = argc ? JSValueToBoolean(ctx,args[0]) : 1;
    layer_engine_app_lock(b->layers);
    int ok = layer_engine_gl_repeat(b->layers,on);
    layer_engine_app_unlock(b->layers);
    return JSValueMakeBoolean(ctx,ok);
}

static JSValueRef js_layer_gl_commit(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function;(void)thisObject;(void)exc;JSCBridge* b=get_bridge(ctx);
    if(!b||!b->layers)return JSValueMakeNumber(ctx,0);size_t n=0;
    uint32_t* control=layer_engine_gl_control(b->layers,&n);
    uint32_t head=argc&&JSValueIsNumber(ctx,args[0])?(uint32_t)JSValueToNumber(ctx,args[0],NULL):control[0];
    control[0]=head;layer_engine_app_lock(b->layers);
    int committed=layer_engine_gl_commit(b->layers,head);
    layer_engine_app_unlock(b->layers);return JSValueMakeNumber(ctx,committed);
}

/* env.layers.card(key, options): cache card pixels, then retain only its
 * transform/opacity. cx/cy are widget-local centers. */
static JSValueRef js_layers_card(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || !b->layers || argc < 2 || !JSValueIsObject(ctx, args[1]))
        return JSValueMakeBoolean(ctx, 0);
    char* key = jsvalue_to_cstring(ctx, args[0]);
    JSObjectRef o = JSValueToObject(ctx, args[1], NULL);
    char* label = object_string(ctx, o, "label");
    char* hit = object_string(ctx, o, "hit");
    char* metric = object_string(ctx, o, "metric");
    char* icon = object_string(ctx, o, "icon");
    char* filter = object_string(ctx, o, "filter");
    LayerCardSpec card = {
        .w = (int)object_number(ctx, o, "w", 120, NULL),
        .h = (int)object_number(ctx, o, "h", 72, NULL),
        .radius = (int)object_number(ctx, o, "radius", 16, NULL),
        .font_size = (int)object_number(ctx, o, "fontSize", 24, NULL),
        .z = (int)object_number(ctx, o, "z", 0, NULL),
        .metric = metric && !strcmp(metric, "fps") ? LAYER_METRIC_FPS :
                  metric && !strcmp(metric, "perf") ? LAYER_METRIC_PERF :
                  LAYER_METRIC_NONE,
        .icon = icon && !strcmp(icon, "chevron_left") ? LAYER_ICON_CHEVRON_LEFT
              : icon && !strcmp(icon, "chevron_right") ? LAYER_ICON_CHEVRON_RIGHT
              : LAYER_ICON_NONE,
        .filter = filter && !strcmp(filter, "blur") ? LAYER_FILTER_BLUR
                                                    : LAYER_FILTER_NONE,
        .fill = object_color(ctx, o, "fill", color_from_hex("#ffffff")),
        .border = object_color(ctx, o, "border", color_from_hex("#111111")),
        .label_color = object_color(ctx, o, "labelColor", color_from_hex("#111111")),
        .label = label, .hit = hit,
        .route_owner = (b->input_mgr && b->input_mgr->widget_depth > 0)
                     ? b->input_mgr->widget_stack[b->input_mgr->widget_depth - 1] : "",
    };
    LayerTarget initial = {0};
    /* mask = "seed this field on creation" (defaults included); seed_mask =
     * "the caller wrote this", which is what lets a *changed* declaration
     * re-seed an existing layer without a defaulted field doing the same. */
    int has_cx = 0, has_cy = 0, has_scale = 0, has_rot = 0, has_op = 0;
    initial.cx = (float)object_number(ctx, o, "cx", card.w * .5, &has_cx) + b->draw_offset_x;
    initial.cy = (float)object_number(ctx, o, "cy", card.h * .5, &has_cy) + b->draw_offset_y;
    initial.scale = (float)object_number(ctx, o, "scale", 1, &has_scale);
    initial.rotation = (float)object_number(ctx, o, "rotation", 0, &has_rot);
    initial.opacity = (float)object_number(ctx, o, "opacity", 1, &has_op);
    initial.mask = LAYER_CX | LAYER_CY | LAYER_SCALE | LAYER_ROTATION | LAYER_OPACITY;
    initial.seed_mask = (has_cx ? LAYER_CX : 0) | (has_cy ? LAYER_CY : 0)
                      | (has_scale ? LAYER_SCALE : 0) | (has_rot ? LAYER_ROTATION : 0)
                      | (has_op ? LAYER_OPACITY : 0);
    layer_engine_app_lock(b->layers);
    int ok = layer_engine_card(b->layers, active_layer_owner(b), key, &card, &initial);
    layer_engine_app_unlock(b->layers);
    free(key); free(label); free(hit); free(metric); free(icon); free(filter);
    return JSValueMakeBoolean(ctx, ok);
}

/* Declare a dense run of identical retained cards in one bridge crossing.
 * Keys/hits are prefix+index; C performs allocation/hash insertion and shares
 * the one generated texture across every slot. */
static JSValueRef js_layers_grid(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function;(void)thisObject;(void)exc;JSCBridge* b=get_bridge(ctx);
    if(!b||!b->layers||argc<3||!JSValueIsObject(ctx,args[2]))return JSValueMakeNumber(ctx,0);
    char* prefix=jsvalue_to_cstring(ctx,args[0]);int count=(int)JSValueToNumber(ctx,args[1],NULL);
    JSObjectRef o=JSValueToObject(ctx,args[2],NULL);char* hit=object_string(ctx,o,"hitPrefix");
    char* label=object_string(ctx,o,"label");char* filter=object_string(ctx,o,"filter");
    LayerCardSpec card={
      .w=(int)object_number(ctx,o,"w",8,NULL),.h=(int)object_number(ctx,o,"h",8,NULL),
      .radius=(int)object_number(ctx,o,"radius",0,NULL),
      .font_size=(int)object_number(ctx,o,"fontSize",24,NULL),
      .z=(int)object_number(ctx,o,"z",0,NULL),
      .filter=filter&&!strcmp(filter,"blur")?LAYER_FILTER_BLUR:LAYER_FILTER_NONE,
      .fill=object_color(ctx,o,"fill",color_from_hex("#ffffff")),
      .border=object_color(ctx,o,"border",color_from_hex("#111111")),
      .label_color=object_color(ctx,o,"labelColor",color_from_hex("#111111")),
      .label=label,.route_owner=(b->input_mgr&&b->input_mgr->widget_depth>0)
        ?b->input_mgr->widget_stack[b->input_mgr->widget_depth-1]:""
    };
    LayerTarget initial={.scale=(float)object_number(ctx,o,"scale",1,NULL),
      .rotation=(float)object_number(ctx,o,"rotation",0,NULL),
      .opacity=(float)object_number(ctx,o,"opacity",1,NULL),
      .mask=LAYER_SCALE|LAYER_ROTATION|LAYER_OPACITY};
    int columns=(int)object_number(ctx,o,"columns",1,NULL);
    float x=(float)object_number(ctx,o,"x",0,NULL)+b->draw_offset_x;
    float y=(float)object_number(ctx,o,"y",0,NULL)+b->draw_offset_y;
    float cw=(float)object_number(ctx,o,"cellW",card.w,NULL);
    float ch=(float)object_number(ctx,o,"cellH",card.h,NULL);
    layer_engine_app_lock(b->layers);
    int made=layer_engine_card_grid(b->layers,active_layer_owner(b),prefix,hit,count,
                                    columns,x,y,cw,ch,&card,&initial);
    layer_engine_app_unlock(b->layers);
    free(prefix);free(hit);free(label);free(filter);return JSValueMakeNumber(ctx,made);
}

static JSValueRef js_layers_to(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || !b->layers || argc < 2 || !JSValueIsObject(ctx, args[1]))
        return JSValueMakeBoolean(ctx, 0);
    char* key = jsvalue_to_cstring(ctx, args[0]);
    JSObjectRef o = JSValueToObject(ctx, args[1], NULL);
    LayerTarget target = {0};
    int has = 0;
    target.cx = (float)object_number(ctx, o, "cx", 0, &has) + b->draw_offset_x;
    if (has) target.mask |= LAYER_CX;
    target.cy = (float)object_number(ctx, o, "cy", 0, &has) + b->draw_offset_y;
    if (has) target.mask |= LAYER_CY;
    target.scale = (float)object_number(ctx, o, "scale", 1, &has);
    if (has) target.mask |= LAYER_SCALE;
    target.rotation = (float)object_number(ctx, o, "rotation", 0, &has);
    if (has) target.mask |= LAYER_ROTATION;
    target.opacity = (float)object_number(ctx, o, "opacity", 1, &has);
    if (has) target.mask |= LAYER_OPACITY;
    target.duration_ms = (int)object_number(ctx, o, "duration", 300, NULL);
    char* ease = object_string(ctx, o, "ease");
    target.ease = ease && !strcmp(ease, "spring") ? LAYER_EASE_SPRING
                : ease && !strcmp(ease, "linear") ? LAYER_EASE_LINEAR
                : LAYER_EASE_IN_OUT;
    layer_engine_app_lock(b->layers);
    int ok = layer_engine_to(b->layers, active_layer_owner(b), key, &target, now_ms());
    layer_engine_app_unlock(b->layers);
    free(ease); free(key);
    return JSValueMakeBoolean(ctx, ok);
}

static JSValueRef js_layers_present(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || !b->layers || argc < 1) return JSValueMakeNull(ctx);
    char* key = jsvalue_to_cstring(ctx, args[0]);
    LayerTarget p = {0};
    layer_engine_app_lock(b->layers);
    int ok = layer_engine_present(b->layers, active_layer_owner(b), key, &p);
    layer_engine_app_unlock(b->layers);
    free(key);
    if (!ok) return JSValueMakeNull(ctx);
    JSObjectRef result = JSObjectMake(ctx, NULL, NULL);
    set_prop_number(ctx, result, "cx", p.cx - b->draw_offset_x);
    set_prop_number(ctx, result, "cy", p.cy - b->draw_offset_y);
    set_prop_number(ctx, result, "scale", p.scale);
    set_prop_number(ctx, result, "rotation", p.rotation);
    set_prop_number(ctx, result, "opacity", p.opacity);
    return result;
}

/* env.layers.swipe(dx, y, h, timeMs, prevDx, prevTimeMs) / reveal() / end():
 * translate a clipped page viewport under the finger, retain the outgoing
 * scene when the neighbor is first rendered, then settle without JS frames.
 * Timestamps are optional so existing widgets and host fakes keep working. */
static JSValueRef js_layers_swipe(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || !b->layers || argc < 1) return JSValueMakeBoolean(ctx, 0);
    float dx = (float)JSValueToNumber(ctx, args[0], NULL);
    int y = argc >= 2 ? (int)JSValueToNumber(ctx, args[1], NULL) + b->draw_offset_y : 0;
    int h = argc >= 3 ? (int)JSValueToNumber(ctx, args[2], NULL) : b->fb->h;
    int64_t frame_now = now_ms();
    int64_t sample_ms = argc >= 4 && JSValueIsNumber(ctx, args[3])
                      ? (int64_t)JSValueToNumber(ctx, args[3], NULL) : frame_now;
    float prev_dx = argc >= 5 && JSValueIsNumber(ctx, args[4])
                  ? (float)JSValueToNumber(ctx, args[4], NULL) : dx;
    int64_t prev_ms = argc >= 6 && JSValueIsNumber(ctx, args[5])
                    ? (int64_t)JSValueToNumber(ctx, args[5], NULL) : sample_ms;
    /* Android eventTime and CLOCK_MONOTONIC share the uptime clock. Reject an
     * absent or foreign clock instead of projecting from a meaningless age. */
    if (sample_ms <= 0 || llabs(frame_now - sample_ms) > 10000) {
        sample_ms = frame_now;
        prev_ms = frame_now;
        prev_dx = dx;
    }
    layer_engine_app_lock(b->layers);
    int ok = layer_engine_swipe(b->layers, dx, y, h, sample_ms, prev_dx, prev_ms);
    layer_engine_app_unlock(b->layers);
    return JSValueMakeBoolean(ctx, ok);
}

static JSValueRef js_layers_swipe_reveal(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || !b->layers || argc < 1) return JSValueMakeBoolean(ctx, 0);
    int direction = (int)JSValueToNumber(ctx, args[0], NULL);
    if (direction < -1) direction = -1;
    if (direction > 1) direction = 1;
    layer_engine_app_lock(b->layers);
    int ok = layer_engine_swipe_reveal(b->layers, direction);
    layer_engine_app_unlock(b->layers);
    return JSValueMakeBoolean(ctx, ok);
}

static JSValueRef js_layers_swipe_end(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || !b->layers || argc < 1) return JSValueMakeBoolean(ctx, 0);
    int direction = (int)JSValueToNumber(ctx, args[0], NULL);
    if (direction < -1) direction = -1;
    if (direction > 1) direction = 1;
    layer_engine_app_lock(b->layers);
    int ok = layer_engine_swipe_end(b->layers, direction, now_ms());
    layer_engine_app_unlock(b->layers);
    return JSValueMakeBoolean(ctx, ok);
}

/* Bind two retained header layers to the native swipe timeline. The navbar
 * stays fixed; only its page-specific action crossfades/slides as the page
 * follows the finger and as the native settle completes or reverses. */
static JSValueRef js_layers_swipe_header(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || !b->layers || argc < 4) return JSValueMakeBoolean(ctx, 0);
    char* from_key = jsvalue_to_cstring(ctx, args[0]);
    char* to_key = jsvalue_to_cstring(ctx, args[1]);
    int direction = (int)JSValueToNumber(ctx, args[2], NULL);
    float lift = (float)JSValueToNumber(ctx, args[3], NULL);
    layer_engine_app_lock(b->layers);
    int ok = layer_engine_swipe_header(b->layers, active_layer_owner(b),
                                       from_key, to_key, direction, lift);
    layer_engine_app_unlock(b->layers);
    free(from_key);
    free(to_key);
    return JSValueMakeBoolean(ctx, ok);
}

/* Bind one retained chrome layer's position/style to native page-swipe progress.
 * This is for stable content whose layout target moves between pages (for
 * example, a centered navbar title beside actions of different widths). */
static JSValueRef js_layers_swipe_move(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || !b->layers || argc < 5) return JSValueMakeBoolean(ctx, 0);
    char* key = jsvalue_to_cstring(ctx, args[0]);
    float from_cx = (float)JSValueToNumber(ctx, args[1], NULL) + b->draw_offset_x;
    float from_cy = (float)JSValueToNumber(ctx, args[2], NULL) + b->draw_offset_y;
    float to_cx = (float)JSValueToNumber(ctx, args[3], NULL) + b->draw_offset_x;
    float to_cy = (float)JSValueToNumber(ctx, args[4], NULL) + b->draw_offset_y;
    float from_opacity = argc >= 6 ? (float)JSValueToNumber(ctx, args[5], NULL) : 1.0f;
    float to_opacity = argc >= 7 ? (float)JSValueToNumber(ctx, args[6], NULL) : 1.0f;
    float from_scale = argc >= 8 ? (float)JSValueToNumber(ctx, args[7], NULL) : 1.0f;
    float to_scale = argc >= 9 ? (float)JSValueToNumber(ctx, args[8], NULL) : 1.0f;
    layer_engine_app_lock(b->layers);
    int ok = layer_engine_swipe_move(b->layers, active_layer_owner(b), key,
                                     from_cx, from_cy, to_cx, to_cy,
                                     from_opacity, to_opacity,
                                     from_scale, to_scale);
    layer_engine_app_unlock(b->layers);
    free(key);
    return JSValueMakeBoolean(ctx, ok);
}

static JSValueRef js_layers_clear(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (b && b->layers) {
        layer_engine_app_lock(b->layers);
        layer_engine_clear_owner(b->layers, active_layer_owner(b));
        layer_engine_app_unlock(b->layers);
    }
    return JSValueMakeUndefined(ctx);
}

/* env.layers.keep(prefix) -> number of layers whose liveness was renewed.
 * For a widget whose retained scene is unchanged since its last full render:
 * far cheaper than re-declaring every card just to survive the liveness sweep. */
static JSValueRef js_layers_keep(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || !b->layers || argc < 1) return JSValueMakeNumber(ctx, 0);
    char* prefix = jsvalue_to_cstring(ctx, args[0]);
    layer_engine_app_lock(b->layers);
    int kept = layer_engine_keep_prefix(b->layers, active_layer_owner(b), prefix);
    layer_engine_app_unlock(b->layers);
    free(prefix);
    return JSValueMakeNumber(ctx, kept);
}

static JSValueRef js_layers_discard(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || !b->layers || argc < 1) return JSValueMakeNumber(ctx, 0);
    char* prefix = jsvalue_to_cstring(ctx, args[0]);
    layer_engine_app_lock(b->layers);
    int removed = layer_engine_discard_prefix(b->layers, active_layer_owner(b), prefix);
    layer_engine_app_unlock(b->layers);
    free(prefix);
    return JSValueMakeNumber(ctx, removed);
}

/* env.layers.settling() — is C mid-page-transition right now? A widget whose
 * scene is expensive to declare (16K cards is ~15ms of JS) uses this to keep
 * off the frames a gesture needs, then declares once it reads false. */
static JSValueRef js_layers_settling(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function; (void)thisObject; (void)argc; (void)args; (void)exc;
    JSCBridge* b = get_bridge(ctx);
    return JSValueMakeBoolean(ctx, b && b->layers ? layer_engine_settling(b->layers) : 0);
}

/* env.layers.whenIdle() — render me once that transition ends. */
static JSValueRef js_layers_when_idle(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function; (void)thisObject; (void)argc; (void)args; (void)exc;
    JSCBridge* b = get_bridge(ctx);
    if (b && b->layers) layer_engine_render_when_idle(b->layers);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_layers_stats(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    JSObjectRef result = JSObjectMake(ctx, NULL, NULL);
    /* Deliberately unlocked. Every field below is a scalar the render worker
     * publishes as it goes, and these are diagnostics -- a widget reading a
     * counter one frame stale is invisible, whereas waiting for the composite
     * to finish put a whole frame of latency in front of a render that only
     * wanted to know the backend and the capacity. */
    set_prop_number(ctx, result, "count", b && b->layers ? layer_engine_count(b->layers) : 0);
    set_prop_number(ctx, result, "capacity", layer_engine_capacity());
    set_prop_bool(ctx, result, "animating", b && b->layers ? layer_engine_needs_frame(b->layers) : 0);
    set_prop_number(ctx, result, "fps", b && b->layers ? layer_engine_fps(b->layers) : 0);
    set_prop_number(ctx, result, "p95Ms", b && b->layers ? layer_engine_p95_ms(b->layers) : 0);
    set_prop_number(ctx, result, "worstMs", b && b->layers ? layer_engine_worst_ms(b->layers) : 0);
    set_prop_bool(ctx, result, "gpu", b && b->layers ? layer_engine_gpu_ready(b->layers) : 0);
    set_prop_number(ctx, result, "activeAnimations",
                    b && b->layers ? layer_engine_active_anims(b->layers) : 0);
    set_prop_number(ctx, result, "drawCalls",
                    b && b->layers ? layer_engine_draw_calls(b->layers) : 0);
    set_prop_number(ctx, result, "instanceBatches",
                    b && b->layers ? layer_engine_instance_batches(b->layers) : 0);
    set_prop_number(ctx, result, "instances",
                    b && b->layers ? layer_engine_instances(b->layers) : 0);
    /* `fps` counts frames that CHANGED, which is the app's update rate wearing
     * a frame-rate costume. These three are the honest split. */
    set_prop_number(ctx, result, "presentFps",
                    b && b->layers ? layer_engine_present_fps(b->layers) : 0);
    set_prop_number(ctx, result, "animateFps",
                    b && b->layers ? layer_engine_animate_fps(b->layers) : 0);
    set_prop_number(ctx, result, "updateHz",
                    b && b->layers ? layer_engine_update_hz(b->layers) : 0);
    set_prop_string(ctx, result, "cadence",
                    b && b->layers && layer_engine_cadence(b->layers) == LAYER_CADENCE_INK
                    ? "ink" : "vsync");
    int damage[4];
    if (b && b->layers && layer_engine_damage(b->layers, damage)) {
        JSObjectRef rect = JSObjectMake(ctx, NULL, NULL);
        set_prop_number(ctx, rect, "x", damage[0]);
        set_prop_number(ctx, rect, "y", damage[1]);
        set_prop_number(ctx, rect, "w", damage[2]);
        set_prop_number(ctx, rect, "h", damage[3]);
        JSStringRef name = JSStringCreateWithUTF8CString("damage");
        JSObjectSetProperty(ctx, result, name, rect, kJSPropertyAttributeNone, NULL);
        JSStringRelease(name);
    } else {
        JSStringRef name = JSStringCreateWithUTF8CString("damage");
        JSObjectSetProperty(ctx, result, name, JSValueMakeNull(ctx),
                            kJSPropertyAttributeNone, NULL);
        JSStringRelease(name);
    }
    return result;
}

/* env.hasFocus() -- does the keyboard point at ME right now? The nav top is the
 * implicit answer when nothing is focused, so a full-screen widget that never
 * heard of focus behaves exactly as it always did. Widgets ask this only to
 * DRAW (a caret, a highlight): routing is the runtime's job, and a widget handed
 * a key event may assume the key was meant for it. */
static JSValueRef js_env_hasFocus(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b) return JSValueMakeBoolean(ctx, 1);
    /* The active widget is the one whose render is on the C stack right now,
     * which is exactly who is asking. */
    const char* me = (b->active_widget >= 0) ? b->widgets[b->active_widget].id : "";
    int is_child = b->input_mgr && b->input_mgr->widget_depth > 0;
    JSValueRef kargs[2] = { kernel_str_value(b, me, 0), JSValueMakeBoolean(ctx, is_child) };
    return JSValueMakeBoolean(ctx, kernel_int(b, "hasFocus", 2, kargs));
}

/* Resolve an fs path: absolute (leading /) is used as-is, relative is
 * sandboxed under DATA_DIR. Same rule as readDir/stat/etc. */
static void resolve_fs_path(const char* path_arg, char* out, size_t outsz) {
    if (path_arg[0] == '/') snprintf(out, outsz, "%s", path_arg);
    else snprintf(out, outsz, "%s%s", DATA_DIR, path_arg);
}

static JSValueRef js_env_fs_read(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 1) return JSValueMakeNull(ctx);
    char* path_arg = jsvalue_to_cstring(ctx, args[0]);
    char path[512];
    resolve_fs_path(path_arg, path, sizeof(path));
    free(path_arg);

    FILE* f = fopen(path, "r");
    if (!f) return JSValueMakeNull(ctx);

    fseek(f, 0, SEEK_END);
    long size = ftell(f);
    fseek(f, 0, SEEK_SET);
    if (size < 0) { fclose(f); return JSValueMakeNull(ctx); }

    char* data = (char*)malloc(size + 1);
    if (!data) { fclose(f); return JSValueMakeNull(ctx); }
    size_t n = fread(data, 1, size, f);
    data[n] = '\0';
    fclose(f);

    JSValueRef val = make_jsstring(ctx, data);
    free(data);
    return val;
}

/* mkdir -p the parent directory of `path`. Best-effort; ignores EEXIST. */
static void ensure_parent_dir(const char* path) {
    char tmp[512];
    snprintf(tmp, sizeof(tmp), "%s", path);
    char* slash = strrchr(tmp, '/');
    if (!slash || slash == tmp) return;
    *slash = '\0';
    /* Walk components, creating each. */
    for (char* p = tmp + 1; *p; p++) {
        if (*p == '/') { *p = '\0'; mkdir(tmp, 0755); *p = '/'; }
    }
    mkdir(tmp, 0755);
}

static JSValueRef js_env_fs_write(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 2) return JSValueMakeBoolean(ctx, 0);
    char* path_arg = jsvalue_to_cstring(ctx, args[0]);
    JSStringRef data_str = JSValueToStringCopy(ctx, args[1], NULL);

    char path[512];
    resolve_fs_path(path_arg, path, sizeof(path));
    free(path_arg);
    ensure_parent_dir(path);

    int ok = 0;
    if (data_str) {
        size_t maxlen = JSStringGetMaximumUTF8CStringSize(data_str);
        char* data = (char*)malloc(maxlen);
        if (data) {
            size_t n = JSStringGetUTF8CString(data_str, data, maxlen);
            /* n includes the NUL terminator; write n-1 actual bytes via
             * fwrite (not fputs) so any embedded NULs survive. */
            FILE* f = fopen(path, "wb");
            if (f) {
                if (n > 0) fwrite(data, 1, n - 1, f);
                fclose(f);
                ok = 1;
            }
            free(data);
        }
        JSStringRelease(data_str);
    }
    return JSValueMakeBoolean(ctx, ok);
}

/* env.fs.writeBytes(path, uint8array) — binary-safe write. Absolute path
 * used as-is, relative sandboxed under DATA_DIR. Returns bytes written, or
 * -1 on error. */
static JSValueRef js_env_fs_writeBytes(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 2) return JSValueMakeNumber(ctx, -1);
    if (!JSValueIsObject(ctx, args[1])) return JSValueMakeNumber(ctx, -1);
    JSObjectRef ua = JSValueToObject(ctx, args[1], NULL);
    JSTypedArrayType t = JSValueGetTypedArrayType(ctx, ua, NULL);
    if (t != kJSTypedArrayTypeUint8Array && t != kJSTypedArrayTypeUint8ClampedArray)
        return JSValueMakeNumber(ctx, -1);
    uint8_t* bytes = (uint8_t*)JSObjectGetTypedArrayBytesPtr(ctx, ua, NULL);
    size_t len = JSObjectGetTypedArrayLength(ctx, ua, NULL);
    if (!bytes) return JSValueMakeNumber(ctx, -1);

    char* path_arg = jsvalue_to_cstring(ctx, args[0]);
    char path[512];
    resolve_fs_path(path_arg, path, sizeof(path));
    free(path_arg);
    ensure_parent_dir(path);

    FILE* f = fopen(path, "wb");
    if (!f) return JSValueMakeNumber(ctx, -1);
    size_t wrote = fwrite(bytes, 1, len, f);
    fclose(f);
    return JSValueMakeNumber(ctx, (double)wrote);
}

/* env.fs.readDir(path) — returns array of filenames (excluding . and ..) or null on error.
 * Absolute path (begins with /) is used as-is; relative path is sandboxed under DATA_DIR. */
static JSValueRef js_env_fs_readDir(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 1) return JSValueMakeNull(ctx);
    char* path_arg = jsvalue_to_cstring(ctx, args[0]);
    char path[512];
    if (path_arg[0] == '/') {
        snprintf(path, sizeof(path), "%s", path_arg);
    } else {
        snprintf(path, sizeof(path), "%s%s", DATA_DIR, path_arg);
    }
    free(path_arg);

    DIR* d = opendir(path);
    if (!d) return JSValueMakeNull(ctx);

    /* Collect entries — grow dynamically */
    int cap = 32, count = 0;
    JSValueRef* vals = (JSValueRef*)malloc(sizeof(JSValueRef) * cap);
    struct dirent* ent;
    while ((ent = readdir(d)) != NULL) {
        if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
        if (count >= cap) {
            cap *= 2;
            vals = (JSValueRef*)realloc(vals, sizeof(JSValueRef) * cap);
        }
        JSStringRef s = JSStringCreateWithUTF8CString(ent->d_name);
        vals[count++] = JSValueMakeString(ctx, s);
        JSStringRelease(s);
    }
    closedir(d);

    JSObjectRef arr = JSObjectMakeArray(ctx, count, vals, NULL);
    free(vals);
    return arr;
}

/* env.fs.readAbs(absolutePath) — read file at absolute path. No sandboxing. */
static JSValueRef js_env_fs_readAbs(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 1) return JSValueMakeNull(ctx);
    char* path = jsvalue_to_cstring(ctx, args[0]);

    FILE* f = fopen(path, "r");
    free(path);
    if (!f) return JSValueMakeNull(ctx);

    fseek(f, 0, SEEK_END);
    long size = ftell(f);
    fseek(f, 0, SEEK_SET);
    if (size < 0) { fclose(f); return JSValueMakeNull(ctx); }

    char* data = (char*)malloc(size + 1);
    if (!data) { fclose(f); return JSValueMakeNull(ctx); }
    size_t n = fread(data, 1, size, f);
    data[n] = '\0';
    fclose(f);

    JSValueRef val = make_jsstring(ctx, data);
    free(data);
    return val;
}

/* Resolve an fs path arg the same way readDir does: an absolute path (leading
 * '/') is used as-is, a relative path is sandboxed under DATA_DIR. */
static void fs_resolve_path(char* out, size_t outsz, const char* arg) {
    if (arg[0] == '/') {
        snprintf(out, outsz, "%s", arg);
    } else {
        snprintf(out, outsz, "%s%s", DATA_DIR, arg);
    }
}

/* Return the byte length of buf truncated so it ends on a UTF-8 codepoint
 * boundary — drops a trailing incomplete multi-byte sequence. */
static size_t utf8_trim_end(const unsigned char* buf, size_t len) {
    if (len == 0) return 0;
    /* Walk back over continuation bytes (10xxxxxx) to find the last lead byte */
    size_t i = len - 1;
    while (i > 0 && (buf[i] & 0xC0) == 0x80) i--;
    unsigned char lead = buf[i];
    size_t need;
    if (lead < 0x80) need = 1;
    else if ((lead & 0xE0) == 0xC0) need = 2;
    else if ((lead & 0xF0) == 0xE0) need = 3;
    else if ((lead & 0xF8) == 0xF0) need = 4;
    else return i;  /* stray continuation byte at i — drop it */
    /* Complete sequence present? keep it, else truncate before the lead byte */
    return (len - i >= need) ? len : i;
}

/* env.fs.stat(path) — {size, mtime (epoch ms), isDir} or null. */
static JSValueRef js_env_fs_stat(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 1) return JSValueMakeNull(ctx);
    char* arg = jsvalue_to_cstring(ctx, args[0]);
    char path[512];
    fs_resolve_path(path, sizeof(path), arg);
    free(arg);

    struct stat st;
    if (stat(path, &st) != 0) return JSValueMakeNull(ctx);

    JSObjectRef obj = JSObjectMake(ctx, NULL, NULL);
    set_prop_number(ctx, obj, "size", (double)st.st_size);
    set_prop_number(ctx, obj, "mtime", (double)st.st_mtime * 1000.0);
    set_prop_bool(ctx, obj, "isDir", S_ISDIR(st.st_mode));
    return obj;
}

/* env.fs.readDirStat(path) — [{name, size, mtime (epoch ms), isDir}, …] or null.
 * One readdir pass + a stat per entry, so callers avoid a readDir + per-file
 * readAbs loop just to sort by mtime or skip directories. */
static JSValueRef js_env_fs_readDirStat(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 1) return JSValueMakeNull(ctx);
    char* arg = jsvalue_to_cstring(ctx, args[0]);
    char dirpath[512];
    fs_resolve_path(dirpath, sizeof(dirpath), arg);
    free(arg);

    DIR* d = opendir(dirpath);
    if (!d) return JSValueMakeNull(ctx);

    int cap = 32, count = 0;
    JSValueRef* vals = (JSValueRef*)malloc(sizeof(JSValueRef) * cap);
    struct dirent* ent;
    while ((ent = readdir(d)) != NULL) {
        if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
        if (count >= cap) {
            cap *= 2;
            vals = (JSValueRef*)realloc(vals, sizeof(JSValueRef) * cap);
        }
        char full[768];
        snprintf(full, sizeof(full), "%s/%s", dirpath, ent->d_name);
        struct stat st;
        JSObjectRef obj = JSObjectMake(ctx, NULL, NULL);
        set_prop_string(ctx, obj, "name", ent->d_name);
        if (stat(full, &st) == 0) {
            set_prop_number(ctx, obj, "size", (double)st.st_size);
            set_prop_number(ctx, obj, "mtime", (double)st.st_mtime * 1000.0);
            set_prop_bool(ctx, obj, "isDir", S_ISDIR(st.st_mode));
        } else {
            set_prop_number(ctx, obj, "size", 0);
            set_prop_number(ctx, obj, "mtime", 0);
            set_prop_bool(ctx, obj, "isDir", 0);
        }
        vals[count++] = obj;
    }
    closedir(d);

    JSObjectRef arr = JSObjectMakeArray(ctx, count, vals, NULL);
    free(vals);
    return arr;
}

/* env.fs.readHead(path, maxBytes) — first up-to-maxBytes bytes, truncated to a
 * UTF-8 boundary, or null. For pulling a title out of a huge jsonl cheaply. */
static JSValueRef js_env_fs_readHead(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 2) return JSValueMakeNull(ctx);
    char* arg = jsvalue_to_cstring(ctx, args[0]);
    char path[512];
    fs_resolve_path(path, sizeof(path), arg);
    free(arg);
    long maxBytes = (long)JSValueToNumber(ctx, args[1], NULL);
    if (maxBytes <= 0) return JSValueMakeNull(ctx);

    FILE* f = fopen(path, "rb");
    if (!f) return JSValueMakeNull(ctx);
    char* data = (char*)malloc(maxBytes + 1);
    if (!data) { fclose(f); return JSValueMakeNull(ctx); }
    size_t n = fread(data, 1, maxBytes, f);
    fclose(f);
    n = utf8_trim_end((unsigned char*)data, n);
    data[n] = '\0';

    JSValueRef val = make_jsstring(ctx, data);
    free(data);
    return val;
}

/* env.fs.readTail(path, maxBytes) — last up-to-maxBytes bytes, trimmed of a
 * leading partial UTF-8 sequence, or null. For grabbing the latest timestamp. */
static JSValueRef js_env_fs_readTail(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 2) return JSValueMakeNull(ctx);
    char* arg = jsvalue_to_cstring(ctx, args[0]);
    char path[512];
    fs_resolve_path(path, sizeof(path), arg);
    free(arg);
    long maxBytes = (long)JSValueToNumber(ctx, args[1], NULL);
    if (maxBytes <= 0) return JSValueMakeNull(ctx);

    FILE* f = fopen(path, "rb");
    if (!f) return JSValueMakeNull(ctx);
    if (fseek(f, 0, SEEK_END) != 0) { fclose(f); return JSValueMakeNull(ctx); }
    long size = ftell(f);
    if (size < 0) { fclose(f); return JSValueMakeNull(ctx); }
    long readN = (size < maxBytes) ? size : maxBytes;
    fseek(f, size - readN, SEEK_SET);

    char* data = (char*)malloc(readN + 1);
    if (!data) { fclose(f); return JSValueMakeNull(ctx); }
    size_t n = fread(data, 1, readN, f);
    fclose(f);
    data[n] = '\0';

    /* If we cut into the middle of a multi-byte sequence, skip leading
     * continuation bytes so the string is valid UTF-8 from byte 0. */
    char* start = data;
    if (readN < size) {
        while (n > 0 && ((unsigned char)*start & 0xC0) == 0x80) { start++; n--; }
    }
    JSValueRef val = make_jsstring(ctx, start);
    free(data);
    return val;
}

/* env.fs.unlink(path) — delete a file. Returns true on success. Mirrors readAbs:
 * absolute paths are honored unsandboxed (relative ones resolve under DATA_DIR). */
static JSValueRef js_env_fs_unlink(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 1) return JSValueMakeBoolean(ctx, 0);
    char* arg = jsvalue_to_cstring(ctx, args[0]);
    char path[512];
    fs_resolve_path(path, sizeof(path), arg);
    free(arg);
    int ok = (unlink(path) == 0);
    return JSValueMakeBoolean(ctx, ok);
}

static int prepare_child_widget(JSCBridge* b, JSValueRef spec_arg, JSValueRef opts_arg,
                                char out_widget_id[256]) {
    JSContextRef ctx = b->ctx;
    char* spec = jsvalue_to_cstring(ctx, spec_arg);
    /* Parse opts {x, y, w, h} from second arg - in parent's local coords */
    int cx = 0, cy = 0, cw = b->fb ? b->fb->w : DEFAULT_SCREEN_W, ch = 160;
    if (opts_arg && JSValueIsObject(ctx, opts_arg)) {
        JSObjectRef opts = JSValueToObject(ctx, opts_arg, NULL);
        JSValueRef vx = get_prop(ctx, opts, "x");
        JSValueRef vy = get_prop(ctx, opts, "y");
        JSValueRef vw = get_prop(ctx, opts, "w");
        JSValueRef vh = get_prop(ctx, opts, "h");
        if (JSValueIsNumber(ctx, vx)) cx = (int)JSValueToNumber(ctx, vx, NULL);
        if (JSValueIsNumber(ctx, vy)) cy = (int)JSValueToNumber(ctx, vy, NULL);
        if (JSValueIsNumber(ctx, vw)) cw = (int)JSValueToNumber(ctx, vw, NULL);
        if (JSValueIsNumber(ctx, vh)) ch = (int)JSValueToNumber(ctx, vh, NULL);
    }

    /* Extract params from opts if provided */
    JSValueRef child_params = NULL;
    int embedded_flag = 0;
    if (opts_arg && JSValueIsObject(ctx, opts_arg)) {
        JSObjectRef opts = JSValueToObject(ctx, opts_arg, NULL);
        JSValueRef vp = get_prop(ctx, opts, "params");
        if (vp && JSValueIsObject(ctx, vp)) child_params = vp;
        JSValueRef ve = get_prop(ctx, opts, "embedded");
        if (ve && JSValueIsBoolean(ctx, ve)) {
            embedded_flag = JSValueToBoolean(ctx, ve) ? 1 : 0;
        }
    }

    /* Convert from parent's local coords to absolute screen coords */
    cx += b->draw_offset_x;
    cy += b->draw_offset_y;

    /* Compute params hash for identity: different params = different instance */
    char ph[12] = "";
    hash_params(ctx, child_params, ph);
    char wid[256];
    make_widget_id(wid, spec, ph);
    if (out_widget_id) {
        strncpy(out_widget_id, wid, 255);
        out_widget_id[255] = '\0';
    }

    /* Find or create child widget instance */
    int idx = find_widget(b, wid);
    if (idx < 0) {
        /* Load the child widget JS */
        char* js = widget_load_js(spec);
        if (js) {
            idx = create_widget_instance(b, spec, js, ph, child_params);
            if (idx >= 0) {
                WidgetData* child = &b->widgets[idx];
                child->rect_x = cx;
                child->rect_y = cy;
                child->rect_w = cw;
                child->rect_h = ch;
                child->embedded = embedded_flag;
                /* Init if widget has init() */
                JSValueRef init_fn = get_prop(b->ctx, child->widget_obj, "init");
                if (init_fn && JSValueIsObject(b->ctx, init_fn) &&
                    JSObjectIsFunction(b->ctx, JSValueToObject(b->ctx, init_fn, NULL))) {
                    int parent = b->active_widget;
                    call_widget_func(b, idx, "init");
                    b->active_widget = parent;
                }
                child->inited = 1;
                kernel_id_call(b, "instInited", child->id);
            }
            free(js);
        }
    }

    if (idx >= 0) {
        WidgetData* child = &b->widgets[idx];
        child->rect_x = cx;
        child->rect_y = cy;
        child->rect_w = cw;
        child->rect_h = ch;
        child->embedded = embedded_flag;
        /* Reassigned every render (opts is rebuilt each call, so child_params is
         * normally a fresh ref). Protect the new ref before dropping the old so
         * the concurrent HeapHelper never sees override_params unprotected.
         * Skip when unchanged to keep the protect count balanced (the create
         * path above already protected it). */
        if (child->override_params != child_params) {
            if (child_params) JSValueProtect(b->ctx, child_params);
            if (child->override_params) JSValueUnprotect(b->ctx, child->override_params);
            child->override_params = child_params;
        }
        child->last_render_time = now_ms();
        (void)kernel_instance(b, child->id, is_service_id(child->id));
    }

    free(spec);
    return idx;
}

/* Is there an input pulse worth handing to an embedded child? Mirrors what a
 * widget would look at: a resolved hitZone, a key/text, or a live touch, swipe
 * or drag. Returns 0 during ordinary repaints so children aren't re-fed a
 * stale event every frame. Counterpart of env_input_is_live() in the Kindle
 * runner. */
static int input_pulse_is_live(JSCBridge* b) {
    InputState* in = b ? b->input : NULL;
    if (!in) return 0;
    if (in->hit && in->hit[0]) return 1;
    if (in->pressed && in->pressed[0]) return 1;
    if (in->key && in->key[0]) return 1;
    if (in->text_len > 0) return 1;
    if (in->touch.active) return 1;
    if (in->touch.type && strcmp(in->touch.type, "cancel") == 0) return 1;
    if (in->swipe.active) return 1;
    if (in->drag.active || in->drag.ended) return 1;
    return 0;
}

static JSValueRef js_env_render(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 1) return JSValueMakeUndefined(ctx);

    int idx = prepare_child_widget(b, args[0], argc >= 2 ? args[1] : NULL, NULL);

    if (idx >= 0) {
        WidgetData* child = &b->widgets[idx];
        /* Set clip to child rect */
        fb_clip(b->fb, child->rect_x, child->rect_y, child->rect_w, child->rect_h);

        /* Save parent active_widget, render child */
        int parent = b->active_widget;

        /* The child owns every zone registered until it returns. wd->id is the
         * instance identity (spec + params), so two instances of one spec are
         * distinct owners. Mirrors the runner's widget_stack (bdcf20d). */
        input_push_widget(b->input_mgr, child->id);

        /* ADDRESSED DELIVERY, FOCUS, BUBBLING -- decided by the kernel
         * (lib/_runtime.js enter/leave/result), the same file the QuickJS
         * engine asks. enter() also seeds focus for {focus:true} and records
         * that the focus holder rendered this pass, so it runs for every
         * child, input or not. A child is dispatched before it draws:
         * jsc_call_on_input only ever fires for the nav-stack widget, so a
         * child that moved its input handling into onInput -- app.ask@full,
         * app.pick@full -- has no other path to receive anything. */
        int want_focus = 0;
        if (argc >= 2 && JSValueIsObject(ctx, args[1])) {
            JSObjectRef opts = JSValueToObject(ctx, args[1], NULL);
            JSValueRef vf = get_prop(ctx, opts, "focus");
            want_focus = vf && JSValueToBoolean(ctx, vf);
        }
        int can_dispatch = input_pulse_is_live(b) && widget_func_object(b, child, "onInput") != NULL;
        if (kernel_enter(b, child->id, want_focus, can_dispatch) & 1) {
            call_widget_on_input(b, idx, KROLE_CHILD);
            b->active_widget = parent;
        }

        /* Retained widgets declare geometry/targets on logical invalidation;
         * render remains the optional one-shot CPU content paint. */
        call_widget_func(b, idx, "layout");
        call_widget_func(b, idx, "render");
        b->active_widget = parent;

        /* BUBBLING. This child is an ancestor of whoever declined below it;
         * the kernel offers it the event now that the subtree has had its
         * say. The chain is the C call stack of nested env.render frames. */
        if (kernel_leave(b, child->id, can_dispatch && input_pulse_is_live(b))) {
            call_widget_on_input(b, idx, KROLE_BUBBLE);
            b->active_widget = parent;
        }

        input_pop_widget(b->input_mgr);

        fb_unclip(b->fb);
    }

    return JSValueMakeUndefined(ctx);
}

static int icon_cache_slot(JSCBridge* b) {
    if (b->icon_count < MAX_ICONS) return b->icon_count++;
    /* Evict LRU entry */
    int victim = 0;
    int64_t oldest = INT64_MAX;
    for (int i = 0; i < b->icon_count; i++) {
        if (b->icons[i].last_use < oldest) {
            oldest = b->icons[i].last_use;
            victim = i;
        }
    }
    if (b->icons[victim].func)
        JSValueUnprotect(b->ctx, b->icons[victim].func);
    return victim;
}

static JSObjectRef find_or_load_icon(JSCBridge* b, const char* spec) {
    int64_t now = now_ms();
    /* Check cache */
    for (int i = 0; i < b->icon_count; i++) {
        if (strcmp(b->icons[i].spec, spec) == 0) {
            b->icons[i].last_use = now;
            return b->icons[i].func;
        }
    }

    int slot = icon_cache_slot(b);

    /* Load icon JS from widget map or fallback to old spec+".icon" path */
    const char* icon_path = widget_find_icon_path(spec);
    char* js = NULL;
    char icon_spec[512];
    if (icon_path) {
        FILE* f = fopen(icon_path, "r");
        if (f) {
            fseek(f, 0, SEEK_END);
            long sz = ftell(f);
            fseek(f, 0, SEEK_SET);
            js = (char*)malloc(sz + 1);
            if (js) { fread(js, 1, sz, f); js[sz] = '\0'; }
            fclose(f);
        }
        snprintf(icon_spec, sizeof(icon_spec), "%s.icon", spec);
    } else {
        snprintf(icon_spec, sizeof(icon_spec), "%s.icon", spec);
        js = widget_load_js(icon_spec);
    }
    if (!js) {
        /* Cache the miss so we don't re-read every frame */
        strncpy(b->icons[slot].spec, spec, 255);
        b->icons[slot].spec[255] = '\0';
        b->icons[slot].func = NULL;
        b->icons[slot].last_use = now;
        return NULL;
    }

    /* Evaluate as CommonJS module — expects module.exports = function(ctx, env) { ... } */
    JSValueRef exception = NULL;
    JSValueRef result = eval_as_module(b, js, icon_spec, &exception);
    free(js);

    if (exception || !result) {
        if (exception) {
            char* err = jsvalue_to_cstring(b->ctx, exception);
            LOGE("Icon load error for %s: %s", spec, err);
            free(err);
        }
        return NULL;
    }

    if (!JSValueIsObject(b->ctx, result)) return NULL;
    JSObjectRef func = JSValueToObject(b->ctx, result, NULL);
    if (!func || !JSObjectIsFunction(b->ctx, func)) return NULL;

    /* Cache it */
    JSValueProtect(b->ctx, func);
    strncpy(b->icons[slot].spec, spec, 255);
    b->icons[slot].spec[255] = '\0';
    b->icons[slot].func = func;
    b->icons[slot].last_use = now;

    LOGI("Loaded icon: %s", spec);
    return func;
}

static JSValueRef js_env_renderIcon(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 1) return JSValueMakeUndefined(ctx);

    char* spec = jsvalue_to_cstring(ctx, args[0]);

    int cx = 0, cy = 0, cw = 80, ch = 80;
    if (argc >= 2 && JSValueIsObject(ctx, args[1])) {
        JSObjectRef opts = JSValueToObject(ctx, args[1], NULL);
        JSValueRef vx = get_prop(ctx, opts, "x");
        JSValueRef vy = get_prop(ctx, opts, "y");
        JSValueRef vw = get_prop(ctx, opts, "w");
        JSValueRef vh = get_prop(ctx, opts, "h");
        if (JSValueIsNumber(ctx, vx)) cx = (int)JSValueToNumber(ctx, vx, NULL);
        if (JSValueIsNumber(ctx, vy)) cy = (int)JSValueToNumber(ctx, vy, NULL);
        if (JSValueIsNumber(ctx, vw)) cw = (int)JSValueToNumber(ctx, vw, NULL);
        if (JSValueIsNumber(ctx, vh)) ch = (int)JSValueToNumber(ctx, vh, NULL);
    }

    cx += b->draw_offset_x;
    cy += b->draw_offset_y;

    JSObjectRef icon_func = find_or_load_icon(b, spec);
    if (icon_func) {
        fb_clip(b->fb, cx, cy, cw, ch);

        /* Set draw offset for icon rendering */
        int saved_ox = b->draw_offset_x, saved_oy = b->draw_offset_y;
        b->draw_offset_x = cx;
        b->draw_offset_y = cy;

        /* Build minimal env: {w, h} */
        JSObjectRef env = JSObjectMake(b->ctx, NULL, NULL);
        set_prop_number(b->ctx, env, "w", cw);
        set_prop_number(b->ctx, env, "h", ch);

        /* Get ctx object */
        JSObjectRef global = JSContextGetGlobalObject(b->ctx);
        JSObjectRef ctx_obj = JSValueToObject(b->ctx, get_prop(b->ctx, global, "ctx"), NULL);

        JSValueRef call_args[2] = { ctx_obj, env };
        JSValueRef exception = NULL;
        JSObjectCallAsFunction(b->ctx, icon_func, NULL, 2, call_args, &exception);

        if (exception) {
            char* err = jsvalue_to_cstring(b->ctx, exception);
            LOGE("Icon render error for %s: %s", spec, err);
            free(err);
        }

        b->draw_offset_x = saved_ox;
        b->draw_offset_y = saved_oy;
        fb_unclip(b->fb);
    }

    free(spec);
    return JSValueMakeUndefined(ctx);
}

/* ---- env.http callback ---- */

/* Userdata for async HTTP: stores JSC callback ref + widget id */
typedef struct {
    JSObjectRef js_callback;
    char widget_id[256];
} HttpCallbackData;

static void http_response_handler(NetResponse* resp, void* userdata) {
    HttpCallbackData* cbd = (HttpCallbackData*)userdata;
    JSCBridge* b = g_bridge;
    if (!b || !b->ctx) {
        free(cbd);
        return;
    }

    JSContextRef ctx = b->ctx;

    /* Build response object: { status, body, json, error } */
    JSObjectRef res_obj = JSObjectMake(ctx, NULL, NULL);
    set_prop_number(ctx, res_obj, "status", resp->status);
    set_prop_string(ctx, res_obj, "body", resp->body ? resp->body : "");

    if (resp->error) {
        set_prop_string(ctx, res_obj, "error", resp->error);
    } else {
        set_prop_value(ctx, res_obj, "error", JSValueMakeNull(ctx));
    }

    /* Try to parse body as JSON */
    if (resp->body) {
        JSStringRef json_str = JSStringCreateWithUTF8CString(resp->body);
        JSValueRef json_val = JSValueMakeFromJSONString(ctx, json_str);
        JSStringRelease(json_str);
        if (json_val) {
            set_prop_value(ctx, res_obj, "json", json_val);
        } else {
            set_prop_value(ctx, res_obj, "json", JSValueMakeNull(ctx));
        }
    } else {
        set_prop_value(ctx, res_obj, "json", JSValueMakeNull(ctx));
    }

    /* Find the widget and set it as active so state saves work */
    int idx = find_widget(b, cbd->widget_id);
    if (idx >= 0) {
        b->active_widget = idx;
    }

    /* Call the JS callback */
    if (cbd->js_callback && JSObjectIsFunction(ctx, cbd->js_callback)) {
        JSValueRef call_args[1] = { res_obj };
        JSValueRef exc = NULL;
        JSObjectCallAsFunction(ctx, cbd->js_callback, NULL, 1, call_args, &exc);
        if (exc) {
            char* err = jsvalue_to_cstring(ctx, exc);
            LOGE("HTTP callback error: %s", err);
            free(err);
        }
    }

    /* Save state after callback */
    if (idx >= 0) {
        JSObjectRef global = JSContextGetGlobalObject(ctx);
        JSValueRef env_val = get_prop(ctx, global, "env");
        if (env_val && JSValueIsObject(ctx, env_val)) {
            JSObjectRef env_obj = JSValueToObject(ctx, env_val, NULL);
            JSValueRef state_val = get_prop(ctx, env_obj, "state");
            state_save(b, &b->widgets[idx], state_val);
        }
    }

    b->active_widget = -1;

    JSValueUnprotect(ctx, cbd->js_callback);
    free(cbd);
}

static JSValueRef js_env_http(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 1) return JSValueMakeUndefined(ctx);

    char* url = jsvalue_to_cstring(ctx, args[0]);
    char* method = NULL;
    char* headers = NULL;
    char* post_body = NULL;
    JSObjectRef js_callback = NULL;

    /* Parse options object (arg 1) */
    if (argc >= 2 && JSValueIsObject(ctx, args[1])) {
        JSObjectRef opts = JSValueToObject(ctx, args[1], NULL);
        JSValueRef v_method = get_prop(ctx, opts, "method");
        if (v_method && JSValueIsString(ctx, v_method)) {
            method = jsvalue_to_cstring(ctx, v_method);
        }
        JSValueRef v_body = get_prop(ctx, opts, "body");
        if (v_body && JSValueIsString(ctx, v_body)) {
            post_body = jsvalue_to_cstring(ctx, v_body);
        }
        /* Build headers string from headers object */
        JSValueRef v_headers = get_prop(ctx, opts, "headers");
        if (v_headers && JSValueIsObject(ctx, v_headers)) {
            JSObjectRef h_obj = JSValueToObject(ctx, v_headers, NULL);
            JSPropertyNameArrayRef names = JSObjectCopyPropertyNames(ctx, h_obj);
            size_t count = JSPropertyNameArrayGetCount(names);
            /* Build "Key: Val\nKey2: Val2" string */
            size_t buf_size = 2048;
            headers = (char*)calloc(1, buf_size);
            int pos = 0;
            for (size_t i = 0; i < count && pos < (int)buf_size - 256; i++) {
                JSStringRef name = JSPropertyNameArrayGetNameAtIndex(names, i);
                char* key = jsstring_to_cstring(ctx, name);
                JSValueRef val = JSObjectGetProperty(ctx, h_obj, name, NULL);
                char* val_str = jsvalue_to_cstring(ctx, val);
                pos += snprintf(headers + pos, buf_size - pos, "%s: %s\n", key, val_str);
                free(key);
                free(val_str);
            }
            JSPropertyNameArrayRelease(names);
        }
    }

    /* Callback is arg 2 (or arg 1 if no options) */
    int cb_idx = (argc >= 3) ? 2 : 1;
    if (cb_idx < (int)argc && JSValueIsObject(ctx, args[cb_idx])) {
        JSObjectRef maybe_func = JSValueToObject(ctx, args[cb_idx], NULL);
        if (maybe_func && JSObjectIsFunction(ctx, maybe_func)) {
            js_callback = maybe_func;
            JSValueProtect(ctx, js_callback);
        }
    }

    /* Build callback data */
    HttpCallbackData* cbd = (HttpCallbackData*)calloc(1, sizeof(HttpCallbackData));
    cbd->js_callback = js_callback;
    WidgetData* wd = get_active_widget(b);
    if (wd) strncpy(cbd->widget_id, wd->id, 255);

    net_request(url, method, headers, post_body, http_response_handler, cbd);

    free(url);
    free(method);
    free(headers);
    free(post_body);
    return JSValueMakeUndefined(ctx);
}

/* ---- terminal env callbacks ---- */

/* Helper: extract terminal ID from first arg, defaulting to 0 */
static int term_id_from_args(JSContextRef ctx, size_t argc, const JSValueRef args[], int arg_idx) {
    if (argc > (size_t)arg_idx) {
        int id = (int)JSValueToNumber(ctx, args[arg_idx], NULL);
        if (id >= 0 && id < MAX_TERMINALS) return id;
    }
    return 0;
}

static JSValueRef js_env_termStart(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b) return JSValueMakeBoolean(ctx, 0);

    /* args: shell, [id] */
    int id = term_id_from_args(ctx, argc, args, 1);

    /* Clean up existing terminal if any */
    if (b->terminals[id]) {
        terminal_destroy(b->terminals[id]);
        free(b->terminals[id]);
    }

    b->terminals[id] = (Terminal*)calloc(1, sizeof(Terminal));
    if (!b->terminals[id]) return JSValueMakeBoolean(ctx, 0);

    const char* shell = "/system/bin/sh";
    if (argc > 0) {
        char* s = jsvalue_to_cstring(ctx, args[0]);
        if (access(s, X_OK) == 0) {
            int ret = terminal_start(b->terminals[id], s);
            free(s);
            return JSValueMakeBoolean(ctx, ret == 0);
        }
        free(s);
    }

    int ret = terminal_start(b->terminals[id], shell);
    return JSValueMakeBoolean(ctx, ret == 0);
}

static JSValueRef js_env_termWrite(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 1) return JSValueMakeUndefined(ctx);
    int id = term_id_from_args(ctx, argc, args, 1);
    if (!b->terminals[id]) return JSValueMakeUndefined(ctx);
    char* data = jsvalue_to_cstring(ctx, args[0]);
    terminal_write(b->terminals[id], data, strlen(data));
    free(data);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_termPaste(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 1) return JSValueMakeUndefined(ctx);
    int id = term_id_from_args(ctx, argc, args, 1);
    if (!b->terminals[id]) return JSValueMakeUndefined(ctx);
    char* data = jsvalue_to_cstring(ctx, args[0]);
    terminal_paste(b->terminals[id], data, strlen(data));
    free(data);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_termKey(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 1) return JSValueMakeUndefined(ctx);
    int id = term_id_from_args(ctx, argc, args, 1);
    if (!b->terminals[id]) return JSValueMakeUndefined(ctx);
    char* name = jsvalue_to_cstring(ctx, args[0]);
    terminal_send_key(b->terminals[id], name);
    free(name);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_termCtrl(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 1) return JSValueMakeUndefined(ctx);
    int id = term_id_from_args(ctx, argc, args, 1);
    if (!b->terminals[id]) return JSValueMakeUndefined(ctx);
    char* ch = jsvalue_to_cstring(ctx, args[0]);
    if (ch && ch[0]) terminal_send_ctrl(b->terminals[id], ch[0]);
    free(ch);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_termAlive(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b) return JSValueMakeBoolean(ctx, 0);
    int id = term_id_from_args(ctx, argc, args, 0);
    if (!b->terminals[id]) return JSValueMakeBoolean(ctx, 0);
    return JSValueMakeBoolean(ctx, terminal_alive(b->terminals[id]));
}

static JSValueRef js_env_termKill(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b) return JSValueMakeUndefined(ctx);
    int id = term_id_from_args(ctx, argc, args, 0);
    if (!b->terminals[id]) return JSValueMakeUndefined(ctx);
    terminal_destroy(b->terminals[id]);
    free(b->terminals[id]);
    b->terminals[id] = NULL;
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_termScroll(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 1) return JSValueMakeUndefined(ctx);
    int id = term_id_from_args(ctx, argc, args, 1);
    if (!b->terminals[id]) return JSValueMakeUndefined(ctx);
    int lines = (int)JSValueToNumber(ctx, args[0], NULL);
    if (lines > 0) terminal_scroll_up(b->terminals[id], lines);
    else if (lines < 0) terminal_scroll_down(b->terminals[id], -lines);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_termConsumeOpenUrl(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b) return JSValueMakeUndefined(ctx);
    int id = term_id_from_args(ctx, argc, args, 0);
    if (!b->terminals[id]) return JSValueMakeUndefined(ctx);

    terminal_read(b->terminals[id]);
    const char* url = terminal_consume_open_url(b->terminals[id]);
    if (!url || !url[0]) return JSValueMakeUndefined(ctx);

    JSStringRef str = JSStringCreateWithUTF8CString(url);
    JSValueRef val = JSValueMakeString(ctx, str);
    JSStringRelease(str);
    return val;
}

/* env.consumeAlarmFire() — returns "HH:MM" once if an alarm intent fired us,
 * else undefined. Drains the handoff so it only triggers a ring one time. */
static JSValueRef js_env_consumeAlarmFire(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function; (void)thisObject; (void)argc; (void)args; (void)exc;
    if (!g_pending_alarm[0]) return JSValueMakeUndefined(ctx);
    JSStringRef str = JSStringCreateWithUTF8CString(g_pending_alarm);
    JSValueRef val = JSValueMakeString(ctx, str);
    JSStringRelease(str);
    g_pending_alarm[0] = '\0';
    return val;
}

static JSValueRef js_env_termConsumeBell(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b) return JSValueMakeBoolean(ctx, false);
    int id = term_id_from_args(ctx, argc, args, 0);
    if (!b->terminals[id]) return JSValueMakeBoolean(ctx, false);

    terminal_read(b->terminals[id]);
    return JSValueMakeBoolean(ctx, terminal_consume_bell(b->terminals[id]) ? true : false);
}

/* Optional complete copy snapshot, independent of the viewport scroll offset. */
static JSValueRef terminal_copy_text(JSContextRef ctx, Terminal *term) {
    int history = term->using_alt_screen ? 0 : (term->scrollback_count < TERM_SCROLLBACK ? term->scrollback_count : TERM_SCROLLBACK);
    int rows = term->rows < TERM_MAX_ROWS ? term->rows : TERM_MAX_ROWS;
    int cols = term->cols < TERM_MAX_COLS ? term->cols : TERM_MAX_COLS;
    size_t capacity = (size_t)(history + rows) * (TERM_MAX_COLS * 4 + 1) + 1;
    char *text = malloc(capacity);
    if (!text) return JSValueMakeUndefined(ctx);
    size_t used = 0;
    for (int r = 0; r < history + rows; r++) {
        TermCell *row = r < history ? term->scrollback[(term->scrollback_count - history + r) % TERM_SCROLLBACK] : term->cells[r - history];
        int slot = (term->scrollback_count - history + r) % TERM_SCROLLBACK;
        int wrapped = r < history ? term->scrollback_wrapped[slot] : term->row_wrapped[r - history];
        int width = r < history ? term->scrollback_cols[slot] : cols;
        if (wrapped && wrapped < width) width = wrapped;
        char line[TERM_MAX_COLS * 4 + 1];
        int pos = 0, end = 0;
        for (int c = 0; c < width; c++) {
            if (row[c].flags & CELL_CONTINUATION) continue;
            uint32_t cp = row[c].ch < 32 ? ' ' : row[c].ch;
            pos = append_utf8_codepoint(line, pos, sizeof(line), cp);
            if (cp != ' ') end = pos;
        }
        if (wrapped) end = pos;
        memcpy(text + used, line, end); used += end;
        if (!wrapped) text[used++] = '\n';
    }
    while (used && text[used - 1] == '\n') used--;
    text[used] = 0;
    JSValueRef result = make_jsstring(ctx, text);
    free(text);
    return result;
}

/* ---- termGetLines: return screen content as JS object ---- */
static JSValueRef js_env_termGetLines(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b) return JSValueMakeUndefined(ctx);
    int id = term_id_from_args(ctx, argc, args, 0);
    if (!b->terminals[id]) return JSValueMakeUndefined(ctx);

    Terminal* term = b->terminals[id];

    /* Read pending PTY output */
    terminal_read(term);

    int scroll = term->scroll_offset;
    int sync_mode = term->sync_output_mode;

    int tcols = term->cols;
    int trows = term->rows;
    if (tcols < 1) tcols = 1;
    if (tcols > TERM_MAX_COLS) tcols = TERM_MAX_COLS;
    if (trows < 1) trows = 1;
    if (trows > TERM_MAX_ROWS) trows = TERM_MAX_ROWS;

    /* Build array of line strings and per-row attribute arrays */
    JSValueRef lineVals[TERM_MAX_ROWS];
    JSValueRef attrVals[TERM_MAX_ROWS];
    char linebuf[TERM_MAX_COLS * 4 + 1]; /* up to 4 bytes per codepoint */
    JSValueRef colAttrs[TERM_MAX_COLS];

    for (int r = 0; r < trows; r++) {
        TermCell* row;
        if (scroll > 0 && r < scroll) {
            int sb_idx = (term->scrollback_count - scroll + r) % TERM_SCROLLBACK;
            if (sb_idx < 0) sb_idx += TERM_SCROLLBACK;
            row = term->scrollback[sb_idx];
        } else {
            int src = r - scroll;
            if (src < 0 || src >= trows) {
                row = NULL;
            } else {
                /*
                 * Codex/rust TUI output uses DEC synchronized output
                 * (?2026h/?2026l) around frequent small frames. Freezing the
                 * app-facing buffer at ?2026h makes the e-ink terminal repaint
                 * the previous frame while bytes are still arriving, which
                 * looks like repeated/stuck rows. The parser still tracks the
                 * mode, but the widget should render the latest parsed cells.
                 */
                row = term->cells[src];
            }
        }

        int has_attrs = 0;
        if (row) {
            /* Build UTF-8 string, trimming trailing spaces */
            int pos = 0;
            int last_non_space = -1; /* byte position after last non-space char */
            for (int c = 0; c < tcols; c++) {
                colAttrs[c] = JSValueMakeNumber(ctx, 0);
            }
            for (int c = 0; c < tcols; c++) {
                uint32_t cp = row[c].ch;
                if (cp < 32) cp = ' ';
                int next_pos = append_utf8_codepoint(linebuf, pos, sizeof(linebuf), cp);
                if (next_pos == pos) break;
                pos = next_pos;
                if (cp != ' ') last_non_space = pos;
                uint8_t a = row[c].attr;
                colAttrs[c] = JSValueMakeNumber(ctx, a);
                if (a) has_attrs = 1;
            }
            linebuf[last_non_space > 0 ? last_non_space : 0] = '\0';
        } else {
            linebuf[0] = '\0';
        }

        lineVals[r] = make_jsstring(ctx, linebuf);

        /* Only create attrs array for rows that have non-zero attributes */
        if (has_attrs) {
            attrVals[r] = JSObjectMakeArray(ctx, tcols, colAttrs, NULL);
        } else {
            attrVals[r] = JSValueMakeNull(ctx);
        }
    }

    JSObjectRef lines = JSObjectMakeArray(ctx, trows, lineVals, NULL);
    JSObjectRef attrs = JSObjectMakeArray(ctx, trows, attrVals, NULL);

    /* Build result object: {lines, attrs, cursorRow, cursorCol, rows, cols, scrolled} */
    int cursor_row = term->cursor_row;
    int cursor_col = term->cursor_col;
    int cursor_visible = term->cursor_visible;
    JSObjectRef result = JSObjectMake(ctx, NULL, NULL);
    set_prop_value(ctx, result, "lines", lines);
    set_prop_value(ctx, result, "attrs", attrs);
    set_prop_number(ctx, result, "cursorRow", scroll == 0 ? cursor_row : -1);
    set_prop_number(ctx, result, "cursorCol", cursor_col);
    set_prop_number(ctx, result, "cursorVisible", cursor_visible);
    set_prop_number(ctx, result, "rows", trows);
    set_prop_number(ctx, result, "cols", tcols);
    set_prop_number(ctx, result, "scrolled", scroll > 0 ? 1 : 0);
    if (argc > 1 && JSValueToBoolean(ctx, args[1])) set_prop_value(ctx, result, "text", terminal_copy_text(ctx, term));

    return result;
}

/* ---- termResize: resize terminal from JS ---- */
static JSValueRef js_env_termResize(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 2) return JSValueMakeUndefined(ctx);
    int cols = (int)JSValueToNumber(ctx, args[0], NULL);
    int rows = (int)JSValueToNumber(ctx, args[1], NULL);
    int id = term_id_from_args(ctx, argc, args, 2);
    if (!b->terminals[id]) return JSValueMakeUndefined(ctx);
    terminal_resize(b->terminals[id], cols, rows);
    return JSValueMakeUndefined(ctx);
}

/* ---- filesystem helpers ---- */

/* ---- image rendering ---- */

static JSValueRef js_env_image(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 5) return JSValueMakeBoolean(ctx, 0);
    char path[512];
    JSStringRef sref = JSValueToStringCopy(ctx, args[0], NULL);
    JSStringGetUTF8CString(sref, path, sizeof(path));
    JSStringRelease(sref);
    int x = (int)JSValueToNumber(ctx, args[1], NULL) + b->draw_offset_x;
    int y = (int)JSValueToNumber(ctx, args[2], NULL) + b->draw_offset_y;
    int w = (int)JSValueToNumber(ctx, args[3], NULL);
    int h = (int)JSValueToNumber(ctx, args[4], NULL);
    int dither = 0;
    int dither_levels = 2;
    if (argc >= 6 && JSValueIsObject(ctx, args[5])) {
        parse_dither_options(ctx, JSValueToObject(ctx, args[5], NULL), &dither, &dither_levels);
    }
    int ok = image_draw_dither_levels(b->fb, path, x, y, w, h, dither, dither_levels);
    return JSValueMakeBoolean(ctx, ok);
}

static JSValueRef js_env_imageInfo(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 1) return JSValueMakeNull(ctx);
    char path[512];
    JSStringRef sref = JSValueToStringCopy(ctx, args[0], NULL);
    JSStringGetUTF8CString(sref, path, sizeof(path));
    JSStringRelease(sref);
    int w, h;
    if (!image_info(path, &w, &h)) return JSValueMakeNull(ctx);
    JSObjectRef obj = JSObjectMake(ctx, NULL, NULL);
    JSStringRef wKey = JSStringCreateWithUTF8CString("width");
    JSStringRef hKey = JSStringCreateWithUTF8CString("height");
    JSObjectSetProperty(ctx, obj, wKey, JSValueMakeNumber(ctx, w), 0, NULL);
    JSObjectSetProperty(ctx, obj, hKey, JSValueMakeNumber(ctx, h), 0, NULL);
    JSStringRelease(wKey);
    JSStringRelease(hKey);
    return obj;
}

static void typed_array_free(void* bytes, void* deallocatorContext) {
    (void)deallocatorContext;
    free(bytes);
}

static JSValueRef make_image_pixels(JSContextRef ctx, const char* path, const char* format) {
    int w = 0, h = 0;
    uint8_t* data = NULL;
    size_t len = 0;
    if (!image_pixels(path, format, &w, &h, &data, &len)) return JSValueMakeNull(ctx);

    JSObjectRef arr = JSObjectMakeTypedArrayWithBytesNoCopy(
        ctx, kJSTypedArrayTypeUint8Array, data, len, typed_array_free, NULL, NULL);
    if (!arr) {
        free(data);
        return JSValueMakeNull(ctx);
    }

    JSObjectRef obj = JSObjectMake(ctx, NULL, NULL);
    JSStringRef widthKey = JSStringCreateWithUTF8CString("width");
    JSStringRef heightKey = JSStringCreateWithUTF8CString("height");
    JSStringRef formatKey = JSStringCreateWithUTF8CString("format");
    JSStringRef dataKey = JSStringCreateWithUTF8CString("data");
    JSStringRef formatStr = JSStringCreateWithUTF8CString(format && *format ? format : "luma");

    JSObjectSetProperty(ctx, obj, widthKey, JSValueMakeNumber(ctx, w), 0, NULL);
    JSObjectSetProperty(ctx, obj, heightKey, JSValueMakeNumber(ctx, h), 0, NULL);
    JSObjectSetProperty(ctx, obj, formatKey, JSValueMakeString(ctx, formatStr), 0, NULL);
    JSObjectSetProperty(ctx, obj, dataKey, arr, 0, NULL);

    JSStringRelease(widthKey);
    JSStringRelease(heightKey);
    JSStringRelease(formatKey);
    JSStringRelease(dataKey);
    JSStringRelease(formatStr);
    return obj;
}

static JSValueRef js_env_imagePixels(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 1) return JSValueMakeNull(ctx);
    char path[512];
    JSStringRef sref = JSValueToStringCopy(ctx, args[0], NULL);
    JSStringGetUTF8CString(sref, path, sizeof(path));
    JSStringRelease(sref);

    const char* format = "luma";
    char fmt[16] = "luma";
    if (argc >= 2 && JSValueIsObject(ctx, args[1])) {
        JSValueRef fv = get_prop(ctx, JSValueToObject(ctx, args[1], NULL), "format");
        if (JSValueIsString(ctx, fv)) {
            char* fs = jsvalue_to_cstring(ctx, fv);
            if (fs) {
                if (strcmp(fs, "rgb") == 0 || strcmp(fs, "rgba") == 0 || strcmp(fs, "luma") == 0) {
                    strncpy(fmt, fs, sizeof(fmt) - 1);
                    fmt[sizeof(fmt) - 1] = '\0';
                    format = fmt;
                }
                free(fs);
            }
        }
    }
    return make_image_pixels(ctx, path, format);
}

static JSValueRef js_env_imageLuma(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 1) return JSValueMakeNull(ctx);
    char path[512];
    JSStringRef sref = JSValueToStringCopy(ctx, args[0], NULL);
    JSStringGetUTF8CString(sref, path, sizeof(path));
    JSStringRelease(sref);
    return make_image_pixels(ctx, path, "luma");
}

static JSValueRef js_env_fileExists(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 1) return JSValueMakeBoolean(ctx, 0);
    char path[512];
    JSStringRef sref = JSValueToStringCopy(ctx, args[0], NULL);
    JSStringGetUTF8CString(sref, path, sizeof(path));
    JSStringRelease(sref);
    return JSValueMakeBoolean(ctx, access(path, F_OK) == 0);
}

/* ---- CommonJS module system ---- */

static const char* platform_rel_path(const char* path) {
    size_t root_len = strlen(PLATFORM_DIR);
    if (strncmp(path, PLATFORM_DIR, root_len) == 0 && path[root_len] == '/')
        return path + root_len + 1;
    return path;
}

static int file_exists(const char* path) {
    return access(path, F_OK) == 0;
}

static char* read_js_file(const char* path) {
    FILE* f = fopen(path, "r");
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    long size = ftell(f);
    fseek(f, 0, SEEK_SET);
    char* data = (char*)malloc(size + 1);
    if (!data) { fclose(f); return NULL; }
    fread(data, 1, size, f);
    data[size] = '\0';
    fclose(f);
    LOGI("Loaded module JS: %s (%ld bytes)", path, size);
    return data;
}

static void normalize_module_id(char* s) {
    char out[512];
    int oi = 0;
    for (int i = 0; s[i] && oi < (int)sizeof(out) - 1; ) {
        if (s[i] == '/' && s[i + 1] == '.' && s[i + 2] == '/') {
            out[oi++] = '/';
            i += 3;
        } else if (s[i] == '.' && s[i + 1] == '/') {
            i += 2;
        } else {
            out[oi++] = s[i++];
        }
    }
    out[oi] = '\0';
    strncpy(s, out, 511);
    s[511] = '\0';
}

static void module_spec_from_id(const char* id, char* out, size_t out_sz) {
    const char* base = strrchr(id, '/');
    base = base ? base + 1 : id;
    snprintf(out, out_sz, "%s", base);
    size_t len = strlen(out);
    if (len > 3 && strcmp(out + len - 3, ".js") == 0) out[len - 3] = '\0';
}

static void resolve_require_id(JSCBridge* b, const char* raw_id, char* resolved, size_t resolved_sz) {
    const char* id = raw_id;
    if (id[0] == '.' && id[1] == '/') id += 2;

    char with_ext[512];
    snprintf(with_ext, sizeof(with_ext), "%s%s", id, strstr(id, ".js") ? "" : ".js");

    if (raw_id[0] == '.' && raw_id[1] == '/' && b->current_module_id[0]) {
        char dir[512];
        strncpy(dir, b->current_module_id, sizeof(dir) - 1);
        dir[sizeof(dir) - 1] = '\0';
        char* slash = strrchr(dir, '/');
        if (slash) {
            *slash = '\0';
            snprintf(resolved, resolved_sz, "%s/%s", dir, with_ext);
            normalize_module_id(resolved);
            char full[768];
            snprintf(full, sizeof(full), "%s/%s", PLATFORM_DIR, resolved);
            if (file_exists(full)) return;
        }
    }

    char spec[256];
    module_spec_from_id(with_ext, spec, sizeof(spec));
    const char* mapped = widget_find_js_path(spec);
    if (mapped) {
        snprintf(resolved, resolved_sz, "%s", platform_rel_path(mapped));
        return;
    }

    snprintf(resolved, resolved_sz, "%s", with_ext);
}

static char* load_module_source(const char* resolved) {
    if (strchr(resolved, '/')) {
        char full[768];
        snprintf(full, sizeof(full), "%s/%s", PLATFORM_DIR, resolved);
        return read_js_file(full);
    }

    char spec[512];
    snprintf(spec, sizeof(spec), "%s", resolved);
    size_t slen = strlen(spec);
    if (slen > 3 && strcmp(spec + slen - 3, ".js") == 0) spec[slen - 3] = '\0';
    return widget_load_js(spec);
}

static int invalidate_module(JSCBridge* bridge, const char* id) {
    for (int i = 0; i < bridge->module_count; i++) {
        if (strcmp(bridge->modules[i].id, id) != 0) continue;
        JSValueRef stale = bridge->modules[i].exports;
        if (stale && !JSValueIsUndefined(bridge->ctx, stale))
            JSValueUnprotect(bridge->ctx, stale);
        bridge->modules[i] = bridge->modules[bridge->module_count - 1];
        bridge->module_count--;
        LOGI("Reload: dropped stale module cache entry %s", id);
        return 1;
    }
    return 0;
}

/* Evaluate JS source as a CommonJS module, return module.exports */
static JSValueRef eval_as_module(JSCBridge* b, const char* source, const char* module_id, JSValueRef* exception) {
    /* Wrap: (function(module, exports, require) { <source> \n;return module.exports;}) */
    size_t src_len = strlen(source);
    size_t wrap_len = src_len + 256;
    char* wrapped = (char*)malloc(wrap_len);
    if (!wrapped) return NULL;

    snprintf(wrapped, wrap_len,
        "(function(module, exports, require) {\n%s\n;return module.exports;})",
        source);

    JSStringRef script = JSStringCreateWithUTF8CString(wrapped);
    JSStringRef url = JSStringCreateWithUTF8CString(module_id);
    JSValueRef exc = NULL;
    JSValueRef fn_val = JSEvaluateScript(b->ctx, script, NULL, url, 0, &exc);
    JSStringRelease(script);
    JSStringRelease(url);
    free(wrapped);

    if (exc || !fn_val) {
        if (exception) *exception = exc;
        return NULL;
    }

    /* Call the wrapper function with (module, exports, require) */
    JSObjectRef fn = JSValueToObject(b->ctx, fn_val, NULL);
    if (!fn || !JSObjectIsFunction(b->ctx, fn)) return NULL;

    /* Create module = { exports: {} } */
    JSObjectRef mod_obj = JSObjectMake(b->ctx, NULL, NULL);
    JSObjectRef exports_obj = JSObjectMake(b->ctx, NULL, NULL);
    set_prop_value(b->ctx, mod_obj, "exports", exports_obj);

    /* Get the global require function */
    JSObjectRef global = JSContextGetGlobalObject(b->ctx);
    JSValueRef require_fn = get_prop(b->ctx, global, "require");

    char prev_module_id[512];
    strncpy(prev_module_id, b->current_module_id, sizeof(prev_module_id) - 1);
    prev_module_id[sizeof(prev_module_id) - 1] = '\0';
    strncpy(b->current_module_id, module_id, sizeof(b->current_module_id) - 1);
    b->current_module_id[sizeof(b->current_module_id) - 1] = '\0';

    JSValueRef args[3] = { mod_obj, exports_obj, require_fn };
    exc = NULL;
    JSValueRef result = JSObjectCallAsFunction(b->ctx, fn, NULL, 3, args, &exc);
    strncpy(b->current_module_id, prev_module_id, sizeof(b->current_module_id) - 1);
    b->current_module_id[sizeof(b->current_module_id) - 1] = '\0';

    if (exc) {
        if (exception) *exception = exc;
        return NULL;
    }

    return result;
}

/* require() callback — loads and caches CommonJS modules */
static JSValueRef js_require(JSContextRef ctx, JSObjectRef function,
    JSObjectRef thisObject, size_t argc, const JSValueRef arguments[],
    JSValueRef* exception)
{
    (void)function; (void)thisObject;
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 1) return JSValueMakeUndefined(ctx);

    char* raw_id = jsvalue_to_cstring(ctx, arguments[0]);
    if (!raw_id) return JSValueMakeUndefined(ctx);

    char resolved[512];
    resolve_require_id(b, raw_id, resolved, sizeof(resolved));

    /* Check cache */
    for (int i = 0; i < b->module_count; i++) {
        if (strcmp(b->modules[i].id, resolved) == 0) {
            free(raw_id);
            return b->modules[i].exports;
        }
    }

    if (b->module_count >= MAX_MODULES) {
        LOGE("require: max modules reached");
        free(raw_id);
        return JSValueMakeUndefined(ctx);
    }

    char* source = load_module_source(resolved);
    if (!source) {
        LOGE("require: cannot find module '%s'", resolved);
        free(raw_id);
        return JSValueMakeUndefined(ctx);
    }

    /* Reserve cache slot early (for circular require — partial exports visible) */
    int slot = b->module_count++;
    strncpy(b->modules[slot].id, resolved, 511);
    b->modules[slot].exports = JSValueMakeUndefined(ctx);

    JSValueRef exc = NULL;
    JSValueRef exports = eval_as_module(b, source, resolved, &exc);
    free(source);

    if (exc || !exports) {
        if (exc) {
            char* err = jsvalue_to_cstring(ctx, exc);
            LOGE("require error for '%s': %s", resolved, err);
            free(err);
        }
        free(raw_id);
        return JSValueMakeUndefined(ctx);
    }

    /* Cache and protect */
    JSValueProtect(ctx, exports);
    b->modules[slot].exports = exports;

    free(raw_id);
    return exports;
}

static JSValueRef js_env_showKeyboard(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* ex) {
    (void)function; (void)thisObject; (void)ex;
    char* mode = NULL;
    if (argc > 0 && !JSValueIsUndefined(ctx, args[0]) && !JSValueIsNull(ctx, args[0])) {
        mode = jsvalue_to_cstring(ctx, args[0]);
    }
    jni_bridge_show_keyboard(mode ? mode : "text");
    free(mode);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_hideKeyboard(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* ex) {
    (void)function; (void)thisObject; (void)argc; (void)args; (void)ex;
    jni_bridge_hide_keyboard();
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_clipboard_set(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function; (void)thisObject; (void)exc;
    if (argc < 1) return JSValueMakeUndefined(ctx);

    int was_attached = 0;
    JNIEnv* env = jni_bridge_get_env(&was_attached);
    jobject activity = jni_bridge_get_activity();
    if (!env || !activity) {
        jni_bridge_release_env(was_attached);
        return JSValueMakeUndefined(ctx);
    }

    char* text = jsvalue_to_cstring(ctx, args[0]);
    if (!text) {
        jni_bridge_release_env(was_attached);
        return JSValueMakeUndefined(ctx);
    }

    jclass ctx_class = (*env)->GetObjectClass(env, activity);
    jmethodID getSystemService = ctx_class
        ? (*env)->GetMethodID(env, ctx_class, "getSystemService", "(Ljava/lang/String;)Ljava/lang/Object;")
        : NULL;
    jstring svc_name = getSystemService ? (*env)->NewStringUTF(env, "clipboard") : NULL;
    jobject cm = (svc_name && getSystemService)
        ? (*env)->CallObjectMethod(env, activity, getSystemService, svc_name)
        : NULL;

    if (cm) {
        jclass clipdata_class = (*env)->FindClass(env, "android/content/ClipData");
        jmethodID newPlainText = clipdata_class
            ? (*env)->GetStaticMethodID(env, clipdata_class, "newPlainText",
                "(Ljava/lang/CharSequence;Ljava/lang/CharSequence;)Landroid/content/ClipData;")
            : NULL;
        jstring label = newPlainText ? (*env)->NewStringUTF(env, "") : NULL;
        jstring jtext = newPlainText ? (*env)->NewStringUTF(env, text) : NULL;
        jobject clip = (newPlainText && label && jtext)
            ? (*env)->CallStaticObjectMethod(env, clipdata_class, newPlainText, label, jtext)
            : NULL;

        if (clip) {
            jclass cm_class = (*env)->GetObjectClass(env, cm);
            jmethodID setPrimaryClip = cm_class
                ? (*env)->GetMethodID(env, cm_class, "setPrimaryClip", "(Landroid/content/ClipData;)V")
                : NULL;
            if (setPrimaryClip) {
                (*env)->CallVoidMethod(env, cm, setPrimaryClip, clip);
            }
            if (cm_class) (*env)->DeleteLocalRef(env, cm_class);
            (*env)->DeleteLocalRef(env, clip);
        }

        if (jtext) (*env)->DeleteLocalRef(env, jtext);
        if (label) (*env)->DeleteLocalRef(env, label);
        if (clipdata_class) (*env)->DeleteLocalRef(env, clipdata_class);
        (*env)->DeleteLocalRef(env, cm);
    }

    if (svc_name) (*env)->DeleteLocalRef(env, svc_name);
    if (ctx_class) (*env)->DeleteLocalRef(env, ctx_class);
    free(text);

    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionDescribe(env);
        (*env)->ExceptionClear(env);
    }
    jni_bridge_release_env(was_attached);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_clipboard_get(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function; (void)thisObject; (void)argc; (void)args; (void)exc;

    int was_attached = 0;
    JNIEnv* env = jni_bridge_get_env(&was_attached);
    jobject activity = jni_bridge_get_activity();
    if (!env || !activity) {
        jni_bridge_release_env(was_attached);
        return JSValueMakeNull(ctx);
    }

    char* result = NULL;
    jclass ctx_class = (*env)->GetObjectClass(env, activity);
    jmethodID getSystemService = ctx_class
        ? (*env)->GetMethodID(env, ctx_class, "getSystemService", "(Ljava/lang/String;)Ljava/lang/Object;")
        : NULL;
    jstring svc_name = getSystemService ? (*env)->NewStringUTF(env, "clipboard") : NULL;
    jobject cm = (svc_name && getSystemService)
        ? (*env)->CallObjectMethod(env, activity, getSystemService, svc_name)
        : NULL;

    if (cm) {
        jclass cm_class = (*env)->GetObjectClass(env, cm);
        jmethodID getPrimaryClip = cm_class
            ? (*env)->GetMethodID(env, cm_class, "getPrimaryClip", "()Landroid/content/ClipData;")
            : NULL;
        jobject clip = getPrimaryClip ? (*env)->CallObjectMethod(env, cm, getPrimaryClip) : NULL;

        if (clip) {
            jclass clip_class = (*env)->GetObjectClass(env, clip);
            jmethodID getItemCount = clip_class
                ? (*env)->GetMethodID(env, clip_class, "getItemCount", "()I")
                : NULL;
            jint count = getItemCount ? (*env)->CallIntMethod(env, clip, getItemCount) : 0;

            if (count > 0) {
                jmethodID getItemAt = (*env)->GetMethodID(env, clip_class, "getItemAt",
                    "(I)Landroid/content/ClipData$Item;");
                jobject item = getItemAt ? (*env)->CallObjectMethod(env, clip, getItemAt, 0) : NULL;
                if (item) {
                    jclass item_class = (*env)->GetObjectClass(env, item);
                    jmethodID coerceToText = item_class
                        ? (*env)->GetMethodID(env, item_class, "coerceToText",
                            "(Landroid/content/Context;)Ljava/lang/CharSequence;")
                        : NULL;
                    jobject cs = coerceToText ? (*env)->CallObjectMethod(env, item, coerceToText, activity) : NULL;
                    if (cs) {
                        jclass cs_class = (*env)->GetObjectClass(env, cs);
                        jmethodID toString = cs_class
                            ? (*env)->GetMethodID(env, cs_class, "toString", "()Ljava/lang/String;")
                            : NULL;
                        jstring jstr = toString ? (jstring)(*env)->CallObjectMethod(env, cs, toString) : NULL;
                        if (jstr) {
                            const char* cstr = (*env)->GetStringUTFChars(env, jstr, NULL);
                            if (cstr) {
                                result = strdup(cstr);
                                (*env)->ReleaseStringUTFChars(env, jstr, cstr);
                            }
                            (*env)->DeleteLocalRef(env, jstr);
                        }
                        if (cs_class) (*env)->DeleteLocalRef(env, cs_class);
                        (*env)->DeleteLocalRef(env, cs);
                    }
                    if (item_class) (*env)->DeleteLocalRef(env, item_class);
                    (*env)->DeleteLocalRef(env, item);
                }
            }

            if (clip_class) (*env)->DeleteLocalRef(env, clip_class);
            (*env)->DeleteLocalRef(env, clip);
        }

        if (cm_class) (*env)->DeleteLocalRef(env, cm_class);
        (*env)->DeleteLocalRef(env, cm);
    }

    if (svc_name) (*env)->DeleteLocalRef(env, svc_name);
    if (ctx_class) (*env)->DeleteLocalRef(env, ctx_class);

    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionDescribe(env);
        (*env)->ExceptionClear(env);
    }
    jni_bridge_release_env(was_attached);

    if (!result) {
        LOGI("clipboard.get -> null");
        return JSValueMakeNull(ctx);
    }
    LOGI("clipboard.get -> len=%zu prefix='%.24s'", strlen(result), result);
    JSStringRef jstr = JSStringCreateWithUTF8CString(result);
    JSValueRef val = JSValueMakeString(ctx, jstr);
    JSStringRelease(jstr);
    free(result);
    return val;
}

/* ---- register a JS function on an object ---- */
static void register_func(JSContextRef ctx, JSObjectRef obj, const char* name, JSObjectCallAsFunctionCallback cb) {
    JSStringRef fname = JSStringCreateWithUTF8CString(name);
    JSObjectRef func = JSObjectMakeFunctionWithCallback(ctx, fname, cb);
    JSObjectSetProperty(ctx, obj, fname, func, kJSPropertyAttributeNone, NULL);
    JSStringRelease(fname);
}

/* ---- build the ctx object ---- */
static JSObjectRef build_ctx_object(JSCBridge* bridge) {
    JSContextRef ctx = bridge->ctx;
    JSObjectRef obj = JSObjectMake(ctx, NULL, NULL);

    register_func(ctx, obj, "clear", js_ctx_clear);
    register_func(ctx, obj, "setColor", js_ctx_setColor);
    register_func(ctx, obj, "setAlpha", js_ctx_setAlpha);
    register_func(ctx, obj, "fillRect", js_ctx_fillRect);
    register_func(ctx, obj, "strokeRect", js_ctx_strokeRect);
    register_func(ctx, obj, "drawLine", js_ctx_drawLine);
    register_func(ctx, obj, "drawCircle", js_ctx_drawCircle);
    register_func(ctx, obj, "fillCircle", js_ctx_fillCircle);
    register_func(ctx, obj, "fillPolygon", js_ctx_fillPolygon);
    register_func(ctx, obj, "fillRoundRect", js_ctx_fillRoundRect);
    register_func(ctx, obj, "setLineWidth", js_ctx_setLineWidth);
    register_func(ctx, obj, "setFont", js_ctx_setFont);
    register_func(ctx, obj, "fillText", js_ctx_fillText);
    register_func(ctx, obj, "fillTextRotated", js_ctx_fillTextRotated);
    register_func(ctx, obj, "measureText", js_ctx_measureText);
    register_func(ctx, obj, "clip", js_ctx_clip);
    register_func(ctx, obj, "unclip", js_ctx_unclip);
    register_func(ctx, obj, "blitLuma", js_ctx_blitLuma);

    return obj;
}


/* ---- env.web callbacks ---- */

static JSValueRef js_env_web_set_view_height(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                   size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 1) return JSValueMakeUndefined(ctx);
    int h = (int)JSValueToNumber(ctx, args[0], exc);
    webview_set_view_height(h);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_web_set_rect(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                   size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 4) return JSValueMakeUndefined(ctx);
    int x = (int)JSValueToNumber(ctx, args[0], exc);
    int y = (int)JSValueToNumber(ctx, args[1], exc);
    int w = (int)JSValueToNumber(ctx, args[2], exc);
    int h = (int)JSValueToNumber(ctx, args[3], exc);
    webview_set_rect(x, y, w, h);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_web_show(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                   size_t argc, const JSValueRef args[], JSValueRef* exc) {
    webview_show();
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_web_hide(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                   size_t argc, const JSValueRef args[], JSValueRef* exc) {
    webview_hide();
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_web_load(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                   size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 1) return JSValueMakeUndefined(ctx);
    JSStringRef str = JSValueToStringCopy(ctx, args[0], exc);
    char url[1024];
    JSStringGetUTF8CString(str, url, sizeof(url));
    JSStringRelease(str);
    webview_ensure_started();
    webview_load(url);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_web_ready(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                    size_t argc, const JSValueRef args[], JSValueRef* exc) {
    return JSValueMakeBoolean(ctx, webview_is_ready());
}

static JSValueRef js_env_web_loading(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                      size_t argc, const JSValueRef args[], JSValueRef* exc) {
    return JSValueMakeBoolean(ctx, webview_is_loading());
}

static JSValueRef js_env_web_draw(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                   size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function; (void)thisObject; (void)argc; (void)args; (void)exc;
    return JSValueMakeBoolean(ctx, 0);
}

static JSValueRef js_env_web_scroll(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                     size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 1) return JSValueMakeUndefined(ctx);
    int page = (int)JSValueToNumber(ctx, args[0], exc);
    webview_scroll_to_page(page);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_web_scroll_by(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                     size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 1) return JSValueMakeUndefined(ctx);
    int dy = (int)JSValueToNumber(ctx, args[0], exc);
    webview_scroll_by(dy);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_web_page(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                   size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSObjectRef obj = JSObjectMake(ctx, NULL, NULL);
    set_prop_number(ctx, obj, "current", webview_get_page());
    set_prop_number(ctx, obj, "total", webview_get_total_pages());
    return obj;
}

static JSValueRef js_env_web_title(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                    size_t argc, const JSValueRef args[], JSValueRef* exc) {
    const char* t = webview_get_title();
    JSStringRef str = JSStringCreateWithUTF8CString(t);
    JSValueRef val = JSValueMakeString(ctx, str);
    JSStringRelease(str);
    return val;
}

static JSValueRef js_env_web_url(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                  size_t argc, const JSValueRef args[], JSValueRef* exc) {
    const char* u = webview_get_url();
    JSStringRef str = JSStringCreateWithUTF8CString(u);
    JSValueRef val = JSValueMakeString(ctx, str);
    JSStringRelease(str);
    return val;
}

static JSValueRef js_env_web_back(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                   size_t argc, const JSValueRef args[], JSValueRef* exc) {
    webview_go_back();
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_web_forward(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                      size_t argc, const JSValueRef args[], JSValueRef* exc) {
    webview_go_forward();
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_web_inject(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                     size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 1) return JSValueMakeUndefined(ctx);
    JSStringRef str = JSValueToStringCopy(ctx, args[0], exc);
    char js[1024];
    JSStringGetUTF8CString(str, js, sizeof(js));
    JSStringRelease(str);
    webview_inject_js(js);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_web_tap(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                  size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 2) return JSValueMakeUndefined(ctx);
    int x = (int)JSValueToNumber(ctx, args[0], exc);
    int y = (int)JSValueToNumber(ctx, args[1], exc);
    webview_tap(x, y);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_web_sendkey(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                      size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 2) return JSValueMakeUndefined(ctx);
    uint32_t keysym = (uint32_t)JSValueToNumber(ctx, args[0], exc);
    int pressed = (int)JSValueToNumber(ctx, args[1], exc);
    uint32_t modifiers = (argc >= 3) ? (uint32_t)JSValueToNumber(ctx, args[2], exc) : 0;
    webview_send_key(keysym, pressed, modifiers);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_web_committext(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                         size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 1) return JSValueMakeUndefined(ctx);
    JSStringRef str = JSValueToStringCopy(ctx, args[0], exc);
    size_t len = JSStringGetMaximumUTF8CStringSize(str);
    char* text = (char*)malloc(len);
    if (text) {
        JSStringGetUTF8CString(str, text, len);
        webview_commit_text(text);
        free(text);
    }
    JSStringRelease(str);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_web_deletesurrounding(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                                size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 1) return JSValueMakeUndefined(ctx);
    int offset = (int)JSValueToNumber(ctx, args[0], exc);
    uint32_t n_chars = (argc >= 2) ? (uint32_t)JSValueToNumber(ctx, args[1], exc) : 1;
    webview_delete_surrounding(offset, n_chars);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_web_dirty(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                    size_t argc, const JSValueRef args[], JSValueRef* exc) {
    return JSValueMakeBoolean(ctx, webview_pixels_dirty());
}

static JSValueRef js_env_web_capture(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                      size_t argc, const JSValueRef args[], JSValueRef* exc) {
    webview_capture();
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_web_tabs_create(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                          size_t argc, const JSValueRef args[], JSValueRef* exc) {
    char* url = NULL;
    if (argc >= 1 && !JSValueIsUndefined(ctx, args[0]) && !JSValueIsNull(ctx, args[0])) {
        url = jsvalue_to_cstring(ctx, args[0]);
    }
    int id = webview_tab_create(url ? url : "");
    if (url) free(url);
    return JSValueMakeNumber(ctx, id);
}

static JSValueRef js_env_web_tabs_switch(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                          size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 1) return JSValueMakeUndefined(ctx);
    int id = (int)JSValueToNumber(ctx, args[0], exc);
    webview_tab_switch(id);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_web_tabs_close(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                         size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 1) return JSValueMakeUndefined(ctx);
    int id = (int)JSValueToNumber(ctx, args[0], exc);
    webview_tab_close(id);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_web_tabs_active(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                          size_t argc, const JSValueRef args[], JSValueRef* exc) {
    return JSValueMakeNumber(ctx, webview_tab_active());
}

static JSValueRef js_env_web_tabs_list(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    int count = webview_tab_count();
    if (count < 0) count = 0;
    if (count > 32) count = 32;
    JSValueRef* vals = NULL;
    if (count > 0) vals = (JSValueRef*)calloc((size_t)count, sizeof(JSValueRef));
    int active = webview_tab_active();
    for (int i = 0; i < count; i++) {
        JSObjectRef tab = JSObjectMake(ctx, NULL, NULL);
        int id = webview_tab_id_at(i);
        set_prop_number(ctx, tab, "id", id);
        set_prop_string(ctx, tab, "title", webview_tab_title_at(i));
        set_prop_string(ctx, tab, "url", webview_tab_url_at(i));
        set_prop_bool(ctx, tab, "loading", webview_tab_loading_at(i));
        set_prop_bool(ctx, tab, "active", id == active);
        vals[i] = tab;
    }
    JSObjectRef arr = JSObjectMakeArray(ctx, count, vals, NULL);
    if (vals) free(vals);
    return arr;
}

static JSValueRef js_env_web_set_chrome_rects(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                              size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 12) return JSValueMakeUndefined(ctx);
    int v[12];
    for (int i = 0; i < 12; i++) v[i] = (int)JSValueToNumber(ctx, args[i], exc);
    webview_set_chrome_rects(v[0], v[1], v[2], v[3],
                             v[4], v[5], v[6], v[7],
                             v[8], v[9], v[10], v[11]);
    return JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_web_consume_chrome_action(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
                                                   size_t argc, const JSValueRef args[], JSValueRef* exc) {
    return JSValueMakeNumber(ctx, webview_consume_chrome_action());
}

/* ---- env.close(spec, params) — destroy instance and delete state ---- */
static JSValueRef js_env_close(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 1) return JSValueMakeUndefined(ctx);

    char* spec = jsvalue_to_cstring(ctx, args[0]);
    char ph[12] = "";
    if (argc >= 2 && JSValueIsObject(ctx, args[1])) {
        hash_params(ctx, args[1], ph);
    }

    char wid[256];
    make_widget_id(wid, spec, ph);
    int idx = find_widget(b, wid);
    if (idx >= 0) {
        WidgetData* wd = &b->widgets[idx];
        char path[512];
        state_path(path, wd->spec, wd->params_hash);
        /* lib/_runtime.js close(): the pending save is dropped first. The
         * destroy used to write the dirty state AFTER the unlink and bring the
         * file straight back. */
        kernel_id_call(b, "close", wid);
        wd->state_dirty = 0;
        if (b->call_depth > 0) {
            b->pending_close[idx] = 1;
            LOGI("Deferred close for widget instance: %s", wid);
        } else {
            destroy_widget_slot(b, idx);
            process_pending_closes(b);
            LOGI("Closed widget instance: %s", wid);
        }
        unlink(path);
    }
    free(spec);
    return JSValueMakeUndefined(ctx);
}

/* ---- env.cache / env.cacheShared — process-lifetime k/v ----
 * Values are JSON-serialized into a C-side KVCache that survives JS/.so
 * hot reload and dies on process restart.
 *
 * env.cache()           -> object with all keys for THIS widget
 * env.cache(key)        -> value (parsed) or undefined
 * env.cache(key, value) -> set; null/undefined value deletes the key
 *
 * env.cacheShared(...) takes the same shape but reads/writes a single
 * cross-widget namespace ("__shared__"). Use for state another widget
 * needs to see (e.g. terminal publishes sessionTabs, claude widget reads).
 */
static JSValueRef cache_impl(JSContextRef ctx, JSCBridge* b, const char* ns,
        size_t argc, const JSValueRef args[]) {
    if (!b->kv) return JSValueMakeUndefined(ctx);

    if (argc == 0) {
        JSObjectRef out = JSObjectMake(ctx, NULL, NULL);
        for (int i = 0; i < KVCACHE_MAX_ENTRIES; i++) {
            KVEntry* e = &b->kv->entries[i];
            if (!e->value_json) continue;
            if (strcmp(e->ns, ns) != 0) continue;
            JSStringRef vstr = JSStringCreateWithUTF8CString(e->value_json);
            JSValueRef val = JSValueMakeFromJSONString(ctx, vstr);
            JSStringRelease(vstr);
            if (val) set_prop_value(ctx, out, e->key, val);
        }
        return (JSValueRef)out;
    }

    char* key = jsvalue_to_cstring(ctx, args[0]);
    if (!key) return JSValueMakeUndefined(ctx);

    if (argc >= 2) {
        if (JSValueIsNull(ctx, args[1]) || JSValueIsUndefined(ctx, args[1])) {
            kvcache_del(b->kv, ns, key);
            free(key);
            return JSValueMakeUndefined(ctx);
        }
        JSStringRef json = JSValueCreateJSONString(ctx, args[1], 0, NULL);
        if (json) {
            size_t need = JSStringGetMaximumUTF8CStringSize(json);
            char* buf = (char*)malloc(need);
            if (buf) {
                JSStringGetUTF8CString(json, buf, need);
                if (kvcache_set(b->kv, ns, key, buf) != 0) {
                    /* Loud, not silent: a dropped key reads back as undefined
                     * and looks like a widget bug. */
                    LOGE("env.cache: set failed (table full %d/%d?) ns=%s key=%s",
                         b->kv->count, KVCACHE_MAX_ENTRIES, ns, key);
                }
                free(buf);
            }
            JSStringRelease(json);
        }
        free(key);
        return args[1];
    }

    const char* stored = kvcache_get(b->kv, ns, key);
    free(key);
    if (!stored) return JSValueMakeUndefined(ctx);
    JSStringRef vstr = JSStringCreateWithUTF8CString(stored);
    JSValueRef val = JSValueMakeFromJSONString(ctx, vstr);
    JSStringRelease(vstr);
    return val ? val : JSValueMakeUndefined(ctx);
}

static JSValueRef js_env_cache(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    WidgetData* wd = get_active_widget(b);
    if (!wd) return JSValueMakeUndefined(ctx);
    const char* ns = wd->id[0] ? wd->id : wd->spec;
    return cache_impl(ctx, b, ns, argc, args);
}

static JSValueRef js_env_cache_shared(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    return cache_impl(ctx, b, "__shared__", argc, args);
}

/* ============================================================
 * Testbed harness primitives. These are the only native pieces the JS
 * testbed runner can't reach: the virtual clock, synthetic input injection,
 * hit-zone clearing, and PNG capture. Everything else (parsing the request,
 * seeding cacheShared/state, sequencing events, calling env.render of the
 * target) lives in the hot-reloadable runner widget.
 * ============================================================ */

/* env._tbTime(ms) — pin the virtual clock (0 restores the wall clock). Also
 * redefines JS Date.now so widgets that call it (not just env.system.time)
 * see virtual time. The original is stashed once as Date.__realNow. */
static JSValueRef js_env_tb_time(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function; (void)thisObject; (void)exc;
    g_tb_virtual_ms = (argc >= 1) ? (int64_t)JSValueToNumber(ctx, args[0], NULL) : 0;
    char js[256];
    if (g_tb_virtual_ms > 0) {
        snprintf(js, sizeof(js),
            "if(!Date.__realNow)Date.__realNow=Date.now;Date.now=function(){return %lld;};",
            (long long)g_tb_virtual_ms);
    } else {
        snprintf(js, sizeof(js), "if(Date.__realNow)Date.now=Date.__realNow;");
    }
    JSStringRef s = JSStringCreateWithUTF8CString(js);
    JSEvaluateScript(ctx, s, NULL, NULL, 0, NULL);
    JSStringRelease(s);
    return JSValueMakeUndefined(ctx);
}

/* Stable storage for an injected key name / hit id (env.input.hit normally
 * points into a live hit zone; injected ones need somewhere to live). */
static char g_tb_key[64];
static char g_tb_hit[64];

/* env._tbInput({tap:"id"} | {tapAt:[x,y]} | {key:"Name", text:"t"} | {swipe:"left"})
 * Sets the synthetic input the next env.render(target) will expose as env.input.
 * Resolves taps against the hit zones registered by the previous render. */
static JSValueRef js_env_tb_input(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function; (void)thisObject; (void)exc;
    JSCBridge* b = get_bridge(ctx);
    if (!b) return JSValueMakeUndefined(ctx);
    input_reset_event(b->input);
    if (argc < 1 || !JSValueIsObject(ctx, args[0])) return JSValueMakeUndefined(ctx);
    JSObjectRef o = JSValueToObject(ctx, args[0], NULL);

    JSValueRef tap = get_prop(ctx, o, "tap");
    if (tap && JSValueIsString(ctx, tap)) {
        char* id = jsvalue_to_cstring(ctx, tap);
        /* Find the matching zone so touch.x/y land on it (for pressed/center). */
        for (int i = b->input_mgr->count - 1; i >= 0; i--) {
            if (strcmp(b->input_mgr->zones[i].id, id) == 0) {
                b->input->touch.x = b->input_mgr->zones[i].x + b->input_mgr->zones[i].w / 2;
                b->input->touch.y = b->input_mgr->zones[i].y + b->input_mgr->zones[i].h / 2;
                break;
            }
        }
        strncpy(g_tb_hit, id, sizeof(g_tb_hit) - 1); g_tb_hit[sizeof(g_tb_hit) - 1] = '\0';
        b->input->hit = g_tb_hit;
        strncpy(b->input->pressed_id, id, sizeof(b->input->pressed_id) - 1);
        b->input->pressed_id[sizeof(b->input->pressed_id) - 1] = '\0';
        b->input->pressed = b->input->pressed_id;
        b->input->touch.active = 1; b->input->touch.type = "tap";
        free(id);
    }

    JSValueRef tapAt = get_prop(ctx, o, "tapAt");
    if (tapAt && JSValueIsObject(ctx, tapAt)) {
        JSObjectRef arr = JSValueToObject(ctx, tapAt, NULL);
        int x = (int)JSValueToNumber(ctx, JSObjectGetPropertyAtIndex(ctx, arr, 0, NULL), NULL);
        int y = (int)JSValueToNumber(ctx, JSObjectGetPropertyAtIndex(ctx, arr, 1, NULL), NULL);
        b->input->touch.x = x; b->input->touch.y = y;
        b->input->touch.active = 1; b->input->touch.type = "tap";
        const char* hit = input_test_hit(b->input_mgr, x, y);
        if (hit) {
            strncpy(g_tb_hit, hit, sizeof(g_tb_hit) - 1); g_tb_hit[sizeof(g_tb_hit) - 1] = '\0';
            b->input->hit = g_tb_hit;
            strncpy(b->input->pressed_id, hit, sizeof(b->input->pressed_id) - 1);
            b->input->pressed_id[sizeof(b->input->pressed_id) - 1] = '\0';
            b->input->pressed = b->input->pressed_id;
        }
    }

    JSValueRef key = get_prop(ctx, o, "key");
    if (key && JSValueIsString(ctx, key)) {
        char* k = jsvalue_to_cstring(ctx, key);
        strncpy(g_tb_key, k, sizeof(g_tb_key) - 1); g_tb_key[sizeof(g_tb_key) - 1] = '\0';
        b->input->key = g_tb_key;
        free(k);
    }
    JSValueRef text = get_prop(ctx, o, "text");
    if (text && JSValueIsString(ctx, text)) {
        char* tx = jsvalue_to_cstring(ctx, text);
        strncpy(b->input->text, tx, sizeof(b->input->text) - 1);
        b->input->text[sizeof(b->input->text) - 1] = '\0';
        b->input->text_len = (int)strlen(b->input->text);
        free(tx);
    }

    /* {gesture: n} — the finger this event belongs to. Sticky: a fling pulse
     * scripted after a drag keeps the drag's id unless the script says
     * otherwise, which is exactly the case a gesture test has to reproduce (the
     * runtime reports the end of one drag as a drag event AND a swipe). */
    JSValueRef gesture = get_prop(ctx, o, "gesture");
    if (gesture && JSValueIsNumber(ctx, gesture))
        b->input->touch.gesture_id = (int)JSValueToNumber(ctx, gesture, NULL);

    /* {drag: [startX, startY, x, y], dragEnd: true} */
    JSValueRef dragv = get_prop(ctx, o, "drag");
    if (dragv && JSValueIsObject(ctx, dragv)) {
        JSObjectRef arr = JSValueToObject(ctx, dragv, NULL);
        int sx = (int)JSValueToNumber(ctx, JSObjectGetPropertyAtIndex(ctx, arr, 0, NULL), NULL);
        int sy = (int)JSValueToNumber(ctx, JSObjectGetPropertyAtIndex(ctx, arr, 1, NULL), NULL);
        int cx = (int)JSValueToNumber(ctx, JSObjectGetPropertyAtIndex(ctx, arr, 2, NULL), NULL);
        int cy = (int)JSValueToNumber(ctx, JSObjectGetPropertyAtIndex(ctx, arr, 3, NULL), NULL);
        JSValueRef ended = get_prop(ctx, o, "dragEnd");
        int is_end = ended && JSValueToBoolean(ctx, ended);
        b->input->drag.start_x = sx; b->input->drag.start_y = sy;
        b->input->drag.prev_x = b->input->drag.x;
        b->input->drag.prev_y = b->input->drag.y;
        b->input->drag.x = cx; b->input->drag.y = cy;
        b->input->drag.active = !is_end;
        b->input->drag.ended = is_end;
        b->input->touch.x = cx; b->input->touch.y = cy;
        b->input->touch.down_x = sx; b->input->touch.down_y = sy;
        b->input->touch.down = !is_end;
        b->input->touch.active = 1;
        b->input->touch.type = is_end ? "up" : "move";
    }

    JSValueRef swipe = get_prop(ctx, o, "swipe");
    if (swipe && JSValueIsString(ctx, swipe)) {
        char* d = jsvalue_to_cstring(ctx, swipe);
        b->input->swipe.active = 1;
        if (!strcmp(d, "left")) b->input->swipe.dir = "left";
        else if (!strcmp(d, "right")) b->input->swipe.dir = "right";
        else if (!strcmp(d, "up")) b->input->swipe.dir = "up";
        else if (!strcmp(d, "down")) b->input->swipe.dir = "down";
        free(d);
    }
    /* Each injected event is its own dispatch, exactly like a real one: the
     * kernel classifies it now that everything above has been set. */
    jsc_begin_input_frame(b);
    return JSValueMakeUndefined(ctx);
}

/* env._tbClearZones() — drop hit zones so the next render starts clean (nested
 * env.render calls otherwise accumulate zones in the shared InputManager). */
static JSValueRef js_env_tb_clear_zones(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function; (void)thisObject; (void)argc; (void)args; (void)exc;
    JSCBridge* b = get_bridge(ctx);
    if (b) input_clear_hit_zones(b->input_mgr);
    return JSValueMakeUndefined(ctx);
}

/* env._tbSavePng(path) — capture the current framebuffer to a PNG. */
static JSValueRef js_env_tb_save_png(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function; (void)thisObject; (void)exc;
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 1) return JSValueMakeBoolean(ctx, 0);
    char* path = jsvalue_to_cstring(ctx, args[0]);
    int ok = (fb_save_png(b->fb, path) == 0);
    free(path);
    return JSValueMakeBoolean(ctx, ok);
}

/* env._tbOnInput(spec, opts) — apply the currently injected _tbInput() event to a
 * target widget that exports onInput(). Returns null when the target has no
 * hook, otherwise the hook's boolean render-needed result. */
static JSValueRef js_env_tb_on_input(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    (void)function; (void)thisObject; (void)exc;
    JSCBridge* b = get_bridge(ctx);
    if (!b || argc < 1) return JSValueMakeNull(ctx);
    int idx = prepare_child_widget(b, args[0], argc >= 2 ? args[1] : NULL, NULL);
    if (idx < 0) return JSValueMakeNull(ctx);
    int rc = call_widget_on_input(b, idx, 0);
    if (rc < 0) return JSValueMakeNull(ctx);
    return JSValueMakeBoolean(ctx, rc > 0);
}

/* ---- env.scratch([key], [value]) — per-widget transient state ---- */
static JSValueRef js_env_scratch(JSContextRef ctx, JSObjectRef function, JSObjectRef thisObject,
        size_t argc, const JSValueRef args[], JSValueRef* exc) {
    JSCBridge* b = get_bridge(ctx);
    WidgetData* wd = get_active_widget(b);
    if (!wd) return JSValueMakeUndefined(ctx);

    /* Lazy-init scratch object */
    if (!wd->scratch) {
        wd->scratch = JSObjectMake(ctx, NULL, NULL);
        JSValueProtect(ctx, (JSValueRef)wd->scratch);
    }

    if (argc == 0) {
        /* env.scratch() -> whole scratch object */
        return (JSValueRef)wd->scratch;
    }

    char* key = jsvalue_to_cstring(ctx, args[0]);
    if (argc >= 2) {
        /* env.scratch("key", value) -> set */
        set_prop_value(ctx, wd->scratch, key, args[1]);
        free(key);
        return args[1];
    }
    /* env.scratch("key") -> get */
    JSValueRef val = get_prop(ctx, wd->scratch, key);
    free(key);
    return val ? val : JSValueMakeUndefined(ctx);
}

/* ---- build the env object for a given widget ---- */
static const char* input_kind_from_state(InputState* input) {
    if (!input) return "input";
    if (input->key || input->text_len > 0 || input->raw_text_len > 0) return "key";
    if (input->swipe.active) return "swipe";
    if (input->drag.ended) return "dragend";
    if (input->drag.active) return "drag";
    if (input->touch.type) return input->touch.type;
    if (input->pressed) return "press";
    if (input->touch.down) return "touch";
    return "input";
}

static int soft_keyboard_keycode(const char* text) {
    if (!text || text[0] == '\0' || text[1] != '\0') return 0;
    char c = text[0];
    if (c >= 'a' && c <= 'z') return AKEYCODE_A + (c - 'a');
    if (c >= 'A' && c <= 'Z') return AKEYCODE_A + (c - 'A');
    if (c >= '1' && c <= '9') return AKEYCODE_1 + (c - '1');
    if (c == '0') return AKEYCODE_0;
    return 0;
}

static void resolve_soft_keyboard_hit(const char* hit,
        const char** key, const char** text, const char** raw_text,
        int* key_code, int* ctrl,
        char* text_buf, size_t text_buf_len) {
    if (!hit || strncmp(hit, "kbd:", 4) != 0) return;
    const char* k = hit + 4;

    if (strcmp(k, "space") == 0) {
        *text = " ";
        *raw_text = " ";
        *key_code = AKEYCODE_SPACE;
    } else if (strcmp(k, "backspace") == 0) {
        *key = "Backspace";
        *key_code = AKEYCODE_DEL;
    } else if (strcmp(k, "enter") == 0) {
        *key = "Enter";
        *key_code = AKEYCODE_ENTER;
    } else if (strcmp(k, "escape") == 0) {
        *key = "Escape";
        *key_code = AKEYCODE_ESCAPE;
    } else if (strcmp(k, "tab") == 0) {
        *key = "Tab";
        *key_code = AKEYCODE_TAB;
    } else if (strcmp(k, "left") == 0) {
        *key = "ArrowLeft";
        *key_code = AKEYCODE_DPAD_LEFT;
    } else if (strcmp(k, "right") == 0) {
        *key = "ArrowRight";
        *key_code = AKEYCODE_DPAD_RIGHT;
    } else if (strcmp(k, "up") == 0) {
        *key = "ArrowUp";
        *key_code = AKEYCODE_DPAD_UP;
    } else if (strcmp(k, "down") == 0) {
        *key = "ArrowDown";
        *key_code = AKEYCODE_DPAD_DOWN;
    } else if (strcmp(k, "delete") == 0 || strcmp(k, "del") == 0) {
        *key = "Delete";
        *key_code = AKEYCODE_FORWARD_DEL;
    } else if (strcmp(k, "hide") == 0 || strcmp(k, "shift") == 0 ||
               strcmp(k, "ctrl") == 0 || strcmp(k, "symbols") == 0 ||
               strcmp(k, "abc") == 0 || strcmp(k, "joy") == 0) {
        *key = NULL;
        *text = NULL;
        *raw_text = NULL;
    } else if (strncmp(k, "ctrl-", 5) == 0 && k[5]) {
        *key = "Control";
        *ctrl = 1;
    } else if (strlen(k) < text_buf_len) {
        snprintf(text_buf, text_buf_len, "%s", k);
        *text = text_buf;
        *raw_text = text_buf;
        *key_code = soft_keyboard_keycode(text_buf);
    }
}

static JSObjectRef build_input_object(JSCBridge* bridge, WidgetData* wd) {
    JSContextRef ctx = bridge->ctx;
    JSObjectRef input_obj = JSObjectMake(ctx, NULL, NULL);
    const char* key = bridge->input->key;
    const char* text = bridge->input->text;
    const char* raw_text = bridge->input->raw_text;
    int key_code = bridge->input->key_code;
    int ctrl = bridge->input->ctrl;
    char soft_text[8];
    soft_text[0] = '\0';
    resolve_soft_keyboard_hit(bridge->input->hit, &key, &text, &raw_text,
                              &key_code, &ctrl, soft_text, sizeof(soft_text));
    set_prop_string(ctx, input_obj, "key", key);
    set_prop_number(ctx, input_obj, "keyCode", key_code);
    set_prop_number(ctx, input_obj, "rawKeyCode", bridge->input->raw_key_code);
    set_prop_bool(ctx, input_obj, "alt", bridge->input->alt);
    set_prop_bool(ctx, input_obj, "sym", bridge->input->sym);
    set_prop_bool(ctx, input_obj, "command", bridge->input->command);
    set_prop_bool(ctx, input_obj, "ctrl", ctrl);
    set_prop_bool(ctx, input_obj, "altLatched", bridge->input->alt_latched);
    set_prop_bool(ctx, input_obj, "symLatched", bridge->input->sym_latched);
    set_prop_bool(ctx, input_obj, "commandLatched", bridge->input->command_latched);
    set_prop_bool(ctx, input_obj, "ctrlLatched", bridge->input->ctrl_latched);

    /* touch — convert to widget-local coordinates */
    int ox = wd->rect_x, oy = wd->rect_y;
    JSObjectRef touch_obj = JSObjectMake(ctx, NULL, NULL);
    set_prop_number(ctx, touch_obj, "x", bridge->input->touch.x - ox);
    set_prop_number(ctx, touch_obj, "y", bridge->input->touch.y - oy);
    set_prop_string(ctx, touch_obj, "type", bridge->input->touch.type);
    set_prop_bool(ctx, touch_obj, "active", bridge->input->touch.active);
    set_prop_bool(ctx, touch_obj, "down", bridge->input->touch.down);
    set_prop_number(ctx, touch_obj, "downX", bridge->input->touch.down_x - ox);
    set_prop_number(ctx, touch_obj, "downY", bridge->input->touch.down_y - oy);
    set_prop_number(ctx, touch_obj, "gestureId", bridge->input->touch.gesture_id);
    set_prop_value(ctx, input_obj, "touch", touch_obj);

    JSObjectRef swipe_obj = JSObjectMake(ctx, NULL, NULL);
    set_prop_string(ctx, swipe_obj, "dir", bridge->input->swipe.dir);
    set_prop_bool(ctx, swipe_obj, "active", bridge->input->swipe.active);
    set_prop_value(ctx, input_obj, "swipe", swipe_obj);

    /* drag — convert to widget-local coordinates */
    JSObjectRef drag_obj = JSObjectMake(ctx, NULL, NULL);
    set_prop_number(ctx, drag_obj, "startX", bridge->input->drag.start_x - ox);
    set_prop_number(ctx, drag_obj, "startY", bridge->input->drag.start_y - oy);
    set_prop_number(ctx, drag_obj, "x", bridge->input->drag.x - ox);
    set_prop_number(ctx, drag_obj, "y", bridge->input->drag.y - oy);
    set_prop_number(ctx, drag_obj, "prevX", bridge->input->drag.prev_x - ox);
    set_prop_number(ctx, drag_obj, "prevY", bridge->input->drag.prev_y - oy);
    set_prop_number(ctx, drag_obj, "timeMs", (double)bridge->input->drag.time_ms);
    set_prop_number(ctx, drag_obj, "prevTimeMs", (double)bridge->input->drag.prev_time_ms);
    set_prop_bool(ctx, drag_obj, "active", bridge->input->drag.active);
    set_prop_bool(ctx, drag_obj, "ended", bridge->input->drag.ended);
    set_prop_value(ctx, input_obj, "drag", drag_obj);

    set_prop_string(ctx, input_obj, "text", text);
    set_prop_string(ctx, input_obj, "rawText", raw_text);
    set_prop_string(ctx, input_obj, "hit", bridge->input->hit);
    set_prop_string(ctx, input_obj, "pressed", bridge->input->pressed);
    set_prop_value(ctx, input_obj, "events", JSValueMakeUndefined(ctx));
    return input_obj;
}

static JSObjectRef build_input_event_object(JSCBridge* bridge, WidgetData* wd) {
    JSObjectRef event_obj = build_input_object(bridge, wd);
    InputState* in = bridge->input;
    /* Per-dispatch text: only what arrived since the previous onInput pulse.
     * A soft-keyboard hit already resolved its own text above and never goes
     * through the accumulating buffer, so leave that case alone. */
    if (!(in->hit && strncmp(in->hit, "kbd:", 4) == 0)) {
        int ts = in->event_text_start;
        int rs = in->event_raw_text_start;
        if (ts < 0 || ts > in->text_len) ts = in->text_len;
        if (rs < 0 || rs > in->raw_text_len) rs = in->raw_text_len;
        set_prop_string(bridge->ctx, event_obj, "text", in->text + ts);
        set_prop_string(bridge->ctx, event_obj, "rawText", in->raw_text + rs);
    }
    set_prop_string(bridge->ctx, event_obj, "kind", input_kind_from_state(bridge->input));
    return event_obj;
}

static JSObjectRef make_input_events_array(JSCBridge* bridge, WidgetData* wd) {
    JSContextRef ctx = bridge->ctx;
    JSObjectRef event_obj = build_input_event_object(bridge, wd);
    JSValueRef event_vals[1] = { (JSValueRef)event_obj };
    JSValueRef exception = NULL;
    JSObjectRef events = JSObjectMakeArray(ctx, 1, event_vals, &exception);
    if (exception || !events) {
        if (exception) {
            char* err = jsvalue_to_cstring(ctx, exception);
            LOGE("Failed to build input events array: %s", err ? err : "?");
            free(err);
        }
        events = JSObjectMake(ctx, NULL, NULL);
        JSObjectSetPropertyAtIndex(ctx, events, 0, (JSValueRef)event_obj, NULL);
        set_prop_number(ctx, events, "length", 1);
    }
    return events;
}

static JSObjectRef build_env_object(JSCBridge* bridge, WidgetData* wd) {
    JSContextRef ctx = bridge->ctx;
    JSObjectRef env = JSObjectMake(ctx, NULL, NULL);

    /* rect - widgets see local coordinates (0,0 is their top-left) */
    set_prop_number(ctx, env, "x", 0);
    set_prop_number(ctx, env, "y", 0);
    set_prop_number(ctx, env, "w", wd->rect_w);
    set_prop_number(ctx, env, "h", wd->rect_h);

    /* identity */
    set_prop_string(ctx, env, "spec", wd->spec);
    if (wd->params_hash[0]) {
        set_prop_string(ctx, env, "instanceId", wd->params_hash);
    }
    if (wd->embedded) set_prop_bool(ctx, env, "embedded", 1);

    /* input */
    set_prop_value(ctx, env, "input", build_input_object(bridge, wd));

    /* state - use in-memory state (loaded from disk once at widget load time) */
    JSValueRef state_val = wd->state;
    if (!state_val || JSValueIsNull(ctx, state_val) || JSValueIsUndefined(ctx, state_val)) {
        state_val = (JSValueRef)JSObjectMake(ctx, NULL, NULL);
    }
    set_prop_value(ctx, env, "state", state_val);

    /* params - start with widget defaults, overlay parent overrides */
    JSObjectRef params_obj = JSObjectMake(ctx, NULL, NULL);
    JSValueRef widget_params = get_prop(ctx, wd->widget_obj, "params");
    if (widget_params && JSValueIsObject(ctx, widget_params)) {
        /* Copy default params */
        JSObjectRef defaults = JSValueToObject(ctx, widget_params, NULL);
        JSPropertyNameArrayRef names = JSObjectCopyPropertyNames(ctx, defaults);
        size_t count = JSPropertyNameArrayGetCount(names);
        for (size_t i = 0; i < count; i++) {
            JSStringRef name = JSPropertyNameArrayGetNameAtIndex(names, i);
            JSValueRef val = JSObjectGetProperty(ctx, defaults, name, NULL);
            JSObjectSetProperty(ctx, params_obj, name, val, kJSPropertyAttributeNone, NULL);
        }
        JSPropertyNameArrayRelease(names);
    }
    if (wd->override_params && JSValueIsObject(ctx, wd->override_params)) {
        /* Overlay parent-provided params */
        JSObjectRef overrides = JSValueToObject(ctx, wd->override_params, NULL);
        JSPropertyNameArrayRef names = JSObjectCopyPropertyNames(ctx, overrides);
        size_t count = JSPropertyNameArrayGetCount(names);
        for (size_t i = 0; i < count; i++) {
            JSStringRef name = JSPropertyNameArrayGetNameAtIndex(names, i);
            JSValueRef val = JSObjectGetProperty(ctx, overrides, name, NULL);
            JSObjectSetProperty(ctx, params_obj, name, val, kJSPropertyAttributeNone, NULL);
        }
        JSPropertyNameArrayRelease(names);
    }
    set_prop_value(ctx, env, "params", params_obj);

    /* system */
    JSObjectRef sys = JSObjectMake(ctx, NULL, NULL);
    /* Create a JS Date object for env.system.time. The testbed harness can
     * pin this to a virtual clock for deterministic scripted renders. */
    double epoch_ms = g_tb_virtual_ms > 0 ? (double)g_tb_virtual_ms
                                          : (double)time(NULL) * 1000.0;
    JSValueRef date_args[1] = { JSValueMakeNumber(ctx, epoch_ms) };
    JSObjectRef date_ctor = (JSObjectRef)get_prop(ctx, JSContextGetGlobalObject(ctx), "Date");
    JSObjectRef date_obj = JSObjectCallAsConstructor(ctx, date_ctor, 1, date_args, NULL);
    if (date_obj) {
        set_prop_value(ctx, sys, "time", (JSValueRef)date_obj);
    } else {
        set_prop_number(ctx, sys, "time", epoch_ms);
    }

    /* battery */
    int battery = 100;
    FILE* bf = fopen("/sys/class/power_supply/battery/capacity", "r");
    if (bf) {
        fscanf(bf, "%d", &battery);
        fclose(bf);
    }
    set_prop_number(ctx, sys, "battery", battery);
    int keyboard_inset = jni_bridge_keyboard_inset();
    set_prop_number(ctx, sys, "keyboardInset", keyboard_inset);
    set_prop_bool(ctx, sys, "keyboardVisible", keyboard_inset > 0);
    /* Touch-only phones report NOKEYS: widgets with a text field must raise the
     * IME themselves there, while the Minimal Phone's QWERTY needs no IME. */
    set_prop_bool(ctx, sys, "hardwareKeyboard", jni_bridge_has_hardware_keyboard());
    set_prop_value(ctx, env, "system", sys);

    /* screen + scale (responsive layout) */
    int sw = bridge->fb ? bridge->fb->w : DEFAULT_SCREEN_W;
    int sh = bridge->fb ? bridge->fb->h : DEFAULT_SCREEN_H;
    int dpi = bridge->screen_dpi > 0 ? bridge->screen_dpi : 160;
    double scale = (double)dpi / 160.0;
    JSObjectRef screen = JSObjectMake(ctx, NULL, NULL);
    set_prop_number(ctx, screen, "w", sw);
    set_prop_number(ctx, screen, "h", sh);
    set_prop_number(ctx, screen, "dpi", dpi);
    JNIScreenGeometry geometry = {0};
    jni_bridge_screen_geometry(&geometry);
    int corner_radius = geometry.radius_top_left;
    if (geometry.radius_top_right > corner_radius) corner_radius = geometry.radius_top_right;
    if (geometry.radius_bottom_right > corner_radius) corner_radius = geometry.radius_bottom_right;
    if (geometry.radius_bottom_left > corner_radius) corner_radius = geometry.radius_bottom_left;
    set_prop_number(ctx, screen, "safeInsetLeft", geometry.safe_left);
    set_prop_number(ctx, screen, "safeInsetTop", geometry.safe_top);
    set_prop_number(ctx, screen, "safeInsetRight", geometry.safe_right);
    set_prop_number(ctx, screen, "safeInsetBottom", geometry.safe_bottom);
    set_prop_number(ctx, screen, "cutoutLeft", geometry.cutout_left);
    set_prop_number(ctx, screen, "cutoutTop", geometry.cutout_top);
    set_prop_number(ctx, screen, "cutoutRight", geometry.cutout_right);
    set_prop_number(ctx, screen, "cutoutBottom", geometry.cutout_bottom);
    set_prop_number(ctx, screen, "cornerRadius", corner_radius);
    set_prop_number(ctx, screen, "cornerRadiusTopLeft", geometry.radius_top_left);
    set_prop_number(ctx, screen, "cornerRadiusTopRight", geometry.radius_top_right);
    set_prop_number(ctx, screen, "cornerRadiusBottomRight", geometry.radius_bottom_right);
    set_prop_number(ctx, screen, "cornerRadiusBottomLeft", geometry.radius_bottom_left);
    set_prop_bool(ctx, screen, "roundedCorners", corner_radius > 0);
    set_prop_value(ctx, env, "screen", screen);
    set_prop_number(ctx, env, "scale", scale);

    /* functions */
    register_func(ctx, env, "timer", js_env_timer);
    register_func(ctx, env, "timeout", js_env_timeout);
    register_func(ctx, env, "invalidate", js_env_invalidate);
    register_func(ctx, env, "cancelTimers", js_env_cancelTimers);
    register_func(ctx, env, "navigate", js_env_navigate);
    register_func(ctx, env, "back", js_env_back);
    register_func(ctx, env, "log", js_env_log);
    register_func(ctx, env, "hitZone", js_env_hitZone);
    register_func(ctx, env, "hasFocus", js_env_hasFocus);
    register_func(ctx, env, "render", js_env_render);
    register_func(ctx, env, "renderIcon", js_env_renderIcon);
    register_func(ctx, env, "close", js_env_close);
    register_func(ctx, env, "scratch", js_env_scratch);
    register_func(ctx, env, "cache", js_env_cache);
    register_func(ctx, env, "cacheShared", js_env_cache_shared);
    register_func(ctx, env, "http", js_env_http);
    register_func(ctx, env, "consumeAlarmFire", js_env_consumeAlarmFire);

    JSObjectRef layers = JSObjectMake(ctx, NULL, NULL);
    register_func(ctx, layers, "buffer", js_layers_buffer);
    register_func(ctx, layers, "slot", js_layers_slot);
    register_func(ctx, layers, "commit", js_layers_commit);
    register_func(ctx, layers, "configure", js_layers_configure);
    register_func(ctx, layers, "texture", js_layers_texture);
    register_func(ctx, layers, "useTexture", js_layers_use_texture);
    register_func(ctx, layers, "paint", js_layers_paint);
    register_func(ctx, layers, "upload", js_layers_upload);
    register_func(ctx, layers, "card", js_layers_card);
    register_func(ctx, layers, "grid", js_layers_grid);
    register_func(ctx, layers, "to", js_layers_to);
    register_func(ctx, layers, "present", js_layers_present);
    register_func(ctx, layers, "swipe", js_layers_swipe);
    register_func(ctx, layers, "swipeReveal", js_layers_swipe_reveal);
    register_func(ctx, layers, "swipeEnd", js_layers_swipe_end);
    register_func(ctx, layers, "swipeHeader", js_layers_swipe_header);
    register_func(ctx, layers, "swipeMove", js_layers_swipe_move);
    register_func(ctx, layers, "discard", js_layers_discard);
    register_func(ctx, layers, "keep", js_layers_keep);
    register_func(ctx, layers, "clear", js_layers_clear);
    register_func(ctx, layers, "stats", js_layers_stats);
    register_func(ctx, layers, "settling", js_layers_settling);
    register_func(ctx, layers, "whenIdle", js_layers_when_idle);
    JSObjectRef layer_gl = JSObjectMake(ctx, NULL, NULL);
    register_func(ctx, layer_gl, "createBuffer", js_layer_gl_create_buffer);
    register_func(ctx, layer_gl, "createProgram", js_layer_gl_create_program);
    register_func(ctx, layer_gl, "createSurface", js_layer_gl_create_surface);
    register_func(ctx, layer_gl, "uniform", js_layer_gl_uniform);
    register_func(ctx, layer_gl, "buffer", js_layer_gl_buffer);
    register_func(ctx, layer_gl, "commit", js_layer_gl_commit);
    register_func(ctx, layer_gl, "repeat", js_layer_gl_repeat);
    set_prop_value(ctx, layers, "gl", layer_gl);
    set_prop_value(ctx, env, "layers", layers);
    JSValueRef ui_helpers = get_prop(ctx, JSContextGetGlobalObject(ctx), "ui");
    if (ui_helpers && JSValueIsObject(ctx, ui_helpers))
        set_prop_value(ctx, env, "ui", ui_helpers);

    /* testbed harness primitives (see js_env_tb_* above) */
    register_func(ctx, env, "_tbTime", js_env_tb_time);
    register_func(ctx, env, "_tbInput", js_env_tb_input);
    register_func(ctx, env, "_tbClearZones", js_env_tb_clear_zones);
    register_func(ctx, env, "_tbSavePng", js_env_tb_save_png);
    register_func(ctx, env, "_tbOnInput", js_env_tb_on_input);

    /* fs */
    JSObjectRef fs = JSObjectMake(ctx, NULL, NULL);
    register_func(ctx, fs, "read", js_env_fs_read);
    register_func(ctx, fs, "write", js_env_fs_write);
    register_func(ctx, fs, "writeBytes", js_env_fs_writeBytes);
    register_func(ctx, fs, "readDir", js_env_fs_readDir);
    register_func(ctx, fs, "readAbs", js_env_fs_readAbs);
    register_func(ctx, fs, "stat", js_env_fs_stat);
    register_func(ctx, fs, "readDirStat", js_env_fs_readDirStat);
    register_func(ctx, fs, "readHead", js_env_fs_readHead);
    register_func(ctx, fs, "readTail", js_env_fs_readTail);
    register_func(ctx, fs, "unlink", js_env_fs_unlink);
    set_prop_value(ctx, env, "fs", fs);

    JSObjectRef clipboard = JSObjectMake(ctx, NULL, NULL);
    register_func(ctx, clipboard, "set", js_env_clipboard_set);
    register_func(ctx, clipboard, "get", js_env_clipboard_get);
    set_prop_value(ctx, env, "clipboard", clipboard);

    register_func(ctx, env, "showKeyboard", js_env_showKeyboard);
    register_func(ctx, env, "hideKeyboard", js_env_hideKeyboard);

    /* terminal */
    register_func(ctx, env, "termStart", js_env_termStart);
    register_func(ctx, env, "termWrite", js_env_termWrite);
    register_func(ctx, env, "termPaste", js_env_termPaste);
    register_func(ctx, env, "termKey", js_env_termKey);
    register_func(ctx, env, "termCtrl", js_env_termCtrl);
    register_func(ctx, env, "termGetLines", js_env_termGetLines);
    register_func(ctx, env, "termConsumeOpenUrl", js_env_termConsumeOpenUrl);
    register_func(ctx, env, "termConsumeBell", js_env_termConsumeBell);
    register_func(ctx, env, "termResize", js_env_termResize);
    register_func(ctx, env, "termAlive", js_env_termAlive);
    register_func(ctx, env, "termKill", js_env_termKill);
    register_func(ctx, env, "termScroll", js_env_termScroll);
    register_func(ctx, env, "fileExists", js_env_fileExists);
    register_func(ctx, env, "image", js_env_image);
    register_func(ctx, env, "imageInfo", js_env_imageInfo);
    register_func(ctx, env, "imagePixels", js_env_imagePixels);
    register_func(ctx, env, "imageLuma", js_env_imageLuma);

    /* web (Android WebView overlay) */
    JSObjectRef web = JSObjectMake(ctx, NULL, NULL);
    register_func(ctx, web, "setViewHeight", js_env_web_set_view_height);
    register_func(ctx, web, "setRect", js_env_web_set_rect);
    register_func(ctx, web, "show", js_env_web_show);
    register_func(ctx, web, "hide", js_env_web_hide);
    register_func(ctx, web, "load", js_env_web_load);
    register_func(ctx, web, "ready", js_env_web_ready);
    register_func(ctx, web, "loading", js_env_web_loading);
    register_func(ctx, web, "draw", js_env_web_draw);
    register_func(ctx, web, "scroll", js_env_web_scroll);
    register_func(ctx, web, "scrollBy", js_env_web_scroll_by);
    register_func(ctx, web, "page", js_env_web_page);
    register_func(ctx, web, "title", js_env_web_title);
    register_func(ctx, web, "url", js_env_web_url);
    register_func(ctx, web, "back", js_env_web_back);
    register_func(ctx, web, "forward", js_env_web_forward);
    register_func(ctx, web, "inject", js_env_web_inject);
    register_func(ctx, web, "tap", js_env_web_tap);
    register_func(ctx, web, "sendKey", js_env_web_sendkey);
    register_func(ctx, web, "commitText", js_env_web_committext);
    register_func(ctx, web, "deleteSurrounding", js_env_web_deletesurrounding);
    register_func(ctx, web, "dirty", js_env_web_dirty);
    register_func(ctx, web, "capture", js_env_web_capture);
    register_func(ctx, web, "setChromeRects", js_env_web_set_chrome_rects);
    register_func(ctx, web, "consumeChromeAction", js_env_web_consume_chrome_action);

    JSObjectRef tabs = JSObjectMake(ctx, NULL, NULL);
    register_func(ctx, tabs, "create", js_env_web_tabs_create);
    register_func(ctx, tabs, "switch", js_env_web_tabs_switch);
    register_func(ctx, tabs, "close", js_env_web_tabs_close);
    register_func(ctx, tabs, "active", js_env_web_tabs_active);
    register_func(ctx, tabs, "list", js_env_web_tabs_list);
    set_prop_value(ctx, web, "tabs", tabs);

    set_prop_value(ctx, env, "web", web);

    /* universal JNI bridge */
    jni_bridge_register(ctx, env);

    return env;
}

/* ---- public API ---- */

void jsc_set_screen_dpi(JSCBridge* bridge, int dpi) {
    if (!bridge) return;
    bridge->screen_dpi = dpi > 0 ? dpi : 160;

    /* Apply scale to stdlib constants once (idempotent via _scaleApplied flag).
     * Stdlib defines PAD/GAP/RULE/FONT as raw values; this scales them in place
     * so existing widgets read sensible physical sizes on high-dpi displays. */
    if (!bridge->ctx) return;
    double scale = bridge->screen_dpi / 160.0;
    if (scale < 1.001 && scale > 0.999) return;  /* nothing to do at mdpi */
    char buf[512];
    snprintf(buf, sizeof(buf),
        "(function(s){"
        "if(typeof _scaleApplied!=='undefined')return;"
        "_scaleApplied=true;"
        "if(typeof PAD!=='undefined')PAD=Math.round(PAD*s);"
        "if(typeof GAP!=='undefined')GAP=Math.round(GAP*s);"
        "if(typeof RULE!=='undefined')RULE=Math.max(2,Math.round(RULE*s));"
        "if(typeof FONT==='object')for(var k in FONT)FONT[k]=Math.round(FONT[k]*s);"
        "})(%f);", scale);
    JSStringRef src = JSStringCreateWithUTF8CString(buf);
    JSEvaluateScript(bridge->ctx, src, NULL, NULL, 0, NULL);
    JSStringRelease(src);
}

JSCBridge* jsc_init(FrameBuffer* fb, FontRenderer* font, InputState* input, InputManager* input_mgr, KVCache* kv) {
    JSCBridge* bridge = (JSCBridge*)calloc(1, sizeof(JSCBridge));
    if (!bridge) return NULL;

    bridge->fb = fb;
    bridge->font = font;
    bridge->active_font = font;
    bridge->input = input;
    bridge->kv = kv;
    bridge->layers = layer_engine_create(fb, font);
    if (bridge->layers) {
        /* Debug overrides, read once per bridge: force a cadence on a panel
         * AUTO would guess wrong for, or turn damage off for an A/B. */
        char prop[PROP_VALUE_MAX] = "";
        if (__system_property_get("debug.vibe.layer_cadence", prop) > 0) {
            if (!strcmp(prop, "ink"))
                layer_engine_set_cadence(bridge->layers, LAYER_CADENCE_INK);
            else if (!strcmp(prop, "vsync"))
                layer_engine_set_cadence(bridge->layers, LAYER_CADENCE_VSYNC);
        }
        if (__system_property_get("debug.vibe.layer_damage", prop) > 0 &&
            !strcmp(prop, "0"))
            layer_engine_set_damage_tracking(bridge->layers, 0);
        if (__system_property_get("debug.vibe.ink_frame_ms", prop) > 0)
            layer_engine_set_ink_frame_ms(bridge->layers, atoi(prop));
    }
    bridge->screen_dpi = 160;  /* default mdpi; overwritten by jsc_set_screen_dpi */

    /* Load monospace font for terminal */
    static const char* mono_paths[] = {
        FONTS_DIR "Hack-Regular.ttf",
        FONTS_DIR "mono.ttf",
        "/system/fonts/DroidSansMono.ttf",
        "/system/fonts/CutiveMono.ttf",
        FONTS_DIR "default.ttf",   /* Droid Sans Mono, the pre-Inter UI face */
        NULL
    };
    for (int i = 0; mono_paths[i]; i++) {
        /* font_init falls back to the UI face for a missing path, which would
         * make "mono" proportional; only try files that exist. */
        if (access(mono_paths[i], R_OK) != 0) continue;
        if (font_init(&bridge->term_font, mono_paths[i]) == 0) {
            bridge->term_font_loaded = 1;
            LOGI("Terminal font: %s", mono_paths[i]);
            break;
        }
    }
    bridge->input_mgr = input_mgr;
    bridge->current_color = 0xFFFFFFFF;
    bridge->current_alpha = 1.0f;
    bridge->line_width = 1;
    bridge->active_widget = -1;

    if (!bridge->layers) {
        free(bridge);
        return NULL;
    }
    input_set_present_hit_test(input_mgr, layers_input_hit_test, bridge);

    bridge->ctx = JSGlobalContextCreate(NULL);
    if (!bridge->ctx) {
        LOGE("Failed to create JSC context");
        input_set_present_hit_test(input_mgr, NULL, NULL);
        layer_engine_destroy(bridge->layers);
        free(bridge);
        return NULL;
    }

    g_bridge = bridge;

    /* Set ctx as global */
    JSObjectRef global = JSContextGetGlobalObject(bridge->ctx);
    JSObjectRef ctx_obj = build_ctx_object(bridge);
    JSStringRef ctx_key = JSStringCreateWithUTF8CString("ctx");
    JSObjectSetProperty(bridge->ctx, global, ctx_key, ctx_obj, kJSPropertyAttributeNone, NULL);
    JSStringRelease(ctx_key);

    /* Register require() global */
    register_func(bridge->ctx, global, "require", js_require);

    /* Load stdlib */
    char* stdlib_js = widget_load_js("_stdlib");
    if (stdlib_js) {
        JSStringRef stdlib_script = JSStringCreateWithUTF8CString(stdlib_js);
        JSStringRef stdlib_url = JSStringCreateWithUTF8CString("_stdlib.js");
        JSValueRef stdlib_exc = NULL;
        JSEvaluateScript(bridge->ctx, stdlib_script, NULL, stdlib_url, 1, &stdlib_exc);
        JSStringRelease(stdlib_script);
        JSStringRelease(stdlib_url);
        free(stdlib_js);
        if (stdlib_exc) {
            char* err = jsvalue_to_cstring(bridge->ctx, stdlib_exc);
            LOGE("stdlib load error: %s", err);
            free(err);
        } else {
            LOGI("Loaded _stdlib.js");
        }
    }
    /* The input kernel loads right after the stdlib, before any widget. */
    kernel_load(bridge);
    input_set_gesture_kernel(kernel_gesture_cb, bridge);

    /* Auto-load services discovered under services/<name>/index.js.
     * Each one is loaded as a singleton widget and its init() is called
     * immediately. Timers keep firing via jsc_check_timers regardless of
     * nav state, so services run headlessly. */
    {
        char service_specs[16][256];
        int nsvc = widget_get_service_specs(service_specs, 16);
        for (int i = 0; i < nsvc; i++) {
            char* svc_js = widget_load_js(service_specs[i]);
            if (!svc_js) { LOGE("Service %s: source not found", service_specs[i]); continue; }
            int rc = jsc_load_widget(bridge, service_specs[i], svc_js);
            free(svc_js);
            if (rc < 0) { LOGE("Service %s: load failed", service_specs[i]); continue; }
            jsc_call_init(bridge, service_specs[i]);
            jsc_pin_widget(bridge, service_specs[i]);
            LOGI("Service started: %s", service_specs[i]);
        }
    }

    LOGI("JSC bridge initialized: bridge=%p fb=%p font=%p", (void*)bridge, (void*)bridge->fb, (void*)bridge->font);
    return bridge;
}

void jsc_emit(JSCBridge* bridge, const char* event, const char* data_json) {
    if (!bridge || !bridge->ctx || !event) return;

    /* Build a call into __bus.dispatch(event, data). We construct a small
     * JS expression: __bus && __bus.dispatch("event", <data>) where <data>
     * is either valid JSON inlined or "null". */
    const char* payload = (data_json && *data_json) ? data_json : "null";
    size_t cap = strlen(event) + strlen(payload) + 128;
    char* code = (char*)malloc(cap);
    if (!code) return;

    /* event is allowed to contain only [a-zA-Z0-9_.-]; we trust callers
     * (event names are compiled in or come from filenames). */
    snprintf(code, cap,
        "(function(){try{if(typeof __bus!=='undefined')__bus.dispatch(\"%s\",%s);}"
        "catch(e){}})()",
        event, payload);

    JSStringRef script = JSStringCreateWithUTF8CString(code);
    JSValueRef exc = NULL;
    JSEvaluateScript(bridge->ctx, script, NULL, NULL, 1, &exc);
    JSStringRelease(script);
    if (exc) {
        char* err = jsvalue_to_cstring(bridge->ctx, exc);
        LOGE("jsc_emit(%s) error: %s", event, err ? err : "?");
        free(err);
    }
    free(code);
}

int jsc_has_widget(JSCBridge* bridge, const char* spec) {
    if (!bridge || !spec) return 0;
    return find_widget(bridge, spec) >= 0;
}

int jsc_load_widget(JSCBridge* bridge, const char* spec, const char* js_source) {
    if (!bridge || !spec || !js_source) return -1;
    /* Skip if singleton already loaded (return 1 = already existed) */
    if (find_widget(bridge, spec) >= 0) return 1;
    int idx = create_widget_instance(bridge, spec, js_source, "", NULL);
    return (idx >= 0) ? 0 : -1;
}

static JSObjectRef widget_func_object(JSCBridge* bridge, WidgetData* wd, const char* func_name) {
    if (!bridge || !wd || !wd->alive || !func_name) return NULL;
    JSValueRef func_val = get_prop(bridge->ctx, wd->widget_obj, func_name);
    if (!func_val || !JSValueIsObject(bridge->ctx, func_val)) return NULL;
    JSObjectRef func = JSValueToObject(bridge->ctx, func_val, NULL);
    if (!func || !JSObjectIsFunction(bridge->ctx, func)) return NULL;
    return func;
}

static void call_widget_func(JSCBridge* bridge, int idx, const char* func_name) {
    WidgetData* wd = &bridge->widgets[idx];
    if (!wd->alive) return;
    JSObjectRef func = widget_func_object(bridge, wd, func_name);
    if (!func) return;
    layer_engine_app_lock(bridge->layers);

    /* Save the caller's render context so a nested env.render() restores it on
     * return — otherwise a parent that draws AFTER rendering a child would use a
     * zeroed offset (its footer/pager would land at the wrong y). */
    int prev_active = bridge->active_widget;
    int prev_off_x = bridge->draw_offset_x;
    int prev_off_y = bridge->draw_offset_y;
    bridge->call_depth++;

    bridge->active_widget = idx;
    bridge->draw_offset_x = wd->rect_x;
    bridge->draw_offset_y = wd->rect_y;
    bridge->line_width = 1;

    /* Build env for this widget */
    JSObjectRef env = build_env_object(bridge, wd);
    JSObjectRef global = JSContextGetGlobalObject(bridge->ctx);
    JSStringRef env_key = JSStringCreateWithUTF8CString("env");
    JSObjectSetProperty(bridge->ctx, global, env_key, env, kJSPropertyAttributeNone, NULL);
    JSStringRelease(env_key);

    /* Call: render(ctx, env) or init(env) / destroy(env) */
    JSValueRef exception = NULL;
    JSValueRef return_value = NULL;
    if (strcmp(func_name, "render") == 0 || strcmp(func_name, "icon") == 0) {
        JSObjectRef ctx_obj = JSValueToObject(bridge->ctx, get_prop(bridge->ctx, global, "ctx"), NULL);
        JSValueRef call_args[2] = { ctx_obj, env };
        return_value = JSObjectCallAsFunction(bridge->ctx, func, wd->widget_obj,
                                              2, call_args, &exception);
    } else {
        JSValueRef call_args[1] = { env };
        return_value = JSObjectCallAsFunction(bridge->ctx, func, wd->widget_obj,
                                              1, call_args, &exception);
    }

    if (exception) {
        char* err = jsvalue_to_cstring(bridge->ctx, exception);
        LOGE("JS %s error for %s: %s", func_name, wd->id, err);
        free(err);
    }
    wd->last_call_truthy = (!exception && return_value &&
                            JSValueToBoolean(bridge->ctx, return_value)) ? 1 : 0;

    /* A declarative layout may simply return an env.ui tree. Reconciliation
     * lives in _stdlib.js so containers/components remain plain testable JS;
     * its leaves compile to the same native slots and binary target stream. */
    if (!exception && !strcmp(func_name, "layout") && return_value &&
        JSValueIsObject(bridge->ctx, return_value)) {
        JSValueRef reconcile_value = get_prop(bridge->ctx, global, "_reconcileLayerTree");
        if (reconcile_value && JSValueIsObject(bridge->ctx, reconcile_value)) {
            JSObjectRef reconcile = JSValueToObject(bridge->ctx, reconcile_value, NULL);
            if (reconcile && JSObjectIsFunction(bridge->ctx, reconcile)) {
                JSValueRef reconcile_args[2] = { return_value, env };
                JSValueRef reconcile_exc = NULL;
                JSObjectCallAsFunction(bridge->ctx, reconcile, global, 2,
                                       reconcile_args, &reconcile_exc);
                if (reconcile_exc) {
                    char* err = jsvalue_to_cstring(bridge->ctx, reconcile_exc);
                    LOGE("JS layout reconcile error for %s: %s", wd->id, err);
                    free(err);
                }
            }
        }
    }

    /* Capture state back into memory after logical/content work. */
    if (!bridge->pending_close[idx] &&
        (strcmp(func_name, "render") == 0 || strcmp(func_name, "layout") == 0 ||
         strcmp(func_name, "init") == 0)) {
        JSValueRef new_state = get_prop(bridge->ctx, env, "state");
        if (new_state && !JSValueIsUndefined(bridge->ctx, new_state) &&
            !JSValueIsNull(bridge->ctx, new_state)) {
            /* Unprotect old state */
            if (wd->state) JSValueUnprotect(bridge->ctx, wd->state);
            wd->state = new_state;
            JSValueProtect(bridge->ctx, wd->state);
            /* Changed: the kernel schedules the write (lib/_runtime.js (f)). */
            mark_state_dirty(bridge, wd);
        }
    }

    bridge->active_widget = prev_active;
    bridge->draw_offset_x = prev_off_x;
    bridge->draw_offset_y = prev_off_y;
    if (bridge->call_depth > 0) bridge->call_depth--;
    if (bridge->call_depth == 0) process_pending_closes(bridge);
    layer_engine_app_unlock(bridge->layers);
}

static void ensure_widget_inited(JSCBridge* bridge, int idx) {
    if (!bridge || idx < 0 || idx >= bridge->widget_count) return;
    WidgetData* wd = &bridge->widgets[idx];
    if (!wd->alive || wd->inited) return;
    if (widget_func_object(bridge, wd, "init")) {
        call_widget_func(bridge, idx, "init");
    }
    wd->inited = 1;
    kernel_id_call(bridge, "instInited", wd->id);
}

static void process_pending_closes(JSCBridge* bridge) {
    if (!bridge || bridge->call_depth > 0 || bridge->processing_pending_closes) return;
    bridge->processing_pending_closes = 1;
    for (int i = 0; i < bridge->widget_count; i++) {
        if (!bridge->pending_close[i] && !bridge->pending_destroy[i]) continue;
        if (bridge->destroying_slot[i]) continue;
        bridge->pending_close[i] = 0;
        bridge->pending_destroy[i] = 0;
        if (bridge->widgets[i].alive) {
            LOGI("Closed deferred widget instance: %s", bridge->widgets[i].id);
            destroy_widget_slot(bridge, i);
        }
    }
    bridge->processing_pending_closes = 0;
}

void jsc_call_init(JSCBridge* bridge, const char* widget_id) {
    int idx = find_widget(bridge, widget_id);
    if (idx < 0) return;
    call_widget_func(bridge, idx, "init");
    bridge->widgets[idx].inited = 1;
    kernel_id_call(bridge, "instInited", bridge->widgets[idx].id);
}

/* Never the pool's LRU victim (lib/_runtime.js pin): the boot widgets, which
 * main.c draws at nav depth 0, and services. */
void jsc_pin_widget(JSCBridge* bridge, const char* widget_id) {
    if (bridge && widget_id) kernel_id_call(bridge, "pin", widget_id);
}

void jsc_call_render(JSCBridge* bridge, const char* widget_id) {
    int idx = find_widget(bridge, widget_id);
    if (idx < 0) return;
    /* Top-of-nav-stack render: this widget owns the screen, so clear any
       lingering embedded flag set by a previous parent render(). */
    bridge->widgets[idx].embedded = 0;
    ensure_widget_inited(bridge, idx);
    bridge->widgets[idx].last_render_time = now_ms();
    (void)kernel_instance(bridge, bridge->widgets[idx].id, is_service_id(bridge->widgets[idx].id));
    call_widget_func(bridge, idx, "layout");
    call_widget_func(bridge, idx, "render");
}

int jsc_widget_has_on_input(JSCBridge* bridge, const char* widget_id) {
    int idx = find_widget(bridge, widget_id);
    if (idx < 0) return 0;
    return widget_func_object(bridge, &bridge->widgets[idx], "onInput") != NULL;
}

static int call_widget_on_input(JSCBridge* bridge, int idx, int role) {
    if (!bridge || idx < 0 || idx >= bridge->widget_count) return -1;
    WidgetData* wd = &bridge->widgets[idx];
    if (!wd->alive) return -1;
    JSObjectRef func = widget_func_object(bridge, wd, "onInput");
    if (!func) return -1;

    int top_level = role == KROLE_TOP || role == KROLE_TOP_BUBBLE;
    if (top_level) bridge->widgets[idx].embedded = 0;
    ensure_widget_inited(bridge, idx);
    func = widget_func_object(bridge, wd, "onInput");
    if (!func) return -1;
    int prev_active = bridge->active_widget;
    int prev_off_x = bridge->draw_offset_x;
    int prev_off_y = bridge->draw_offset_y;
    bridge->call_depth++;

    bridge->active_widget = idx;
    bridge->draw_offset_x = wd->rect_x;
    bridge->draw_offset_y = wd->rect_y;
    bridge->line_width = 1;

    JSObjectRef env = build_env_object(bridge, wd);
    JSObjectRef events = make_input_events_array(bridge, wd);
    JSValueRef input_val = get_prop(bridge->ctx, env, "input");
    if (input_val && JSValueIsObject(bridge->ctx, input_val)) {
        JSObjectRef input_obj = JSValueToObject(bridge->ctx, input_val, NULL);
        if (input_obj) set_prop_value(bridge->ctx, input_obj, "events", (JSValueRef)events);
    }

    JSObjectRef global = JSContextGetGlobalObject(bridge->ctx);
    JSStringRef env_key = JSStringCreateWithUTF8CString("env");
    JSObjectSetProperty(bridge->ctx, global, env_key, env, kJSPropertyAttributeNone, NULL);
    JSStringRelease(env_key);

    JSValueRef call_args[2] = { (JSValueRef)events, (JSValueRef)env };
    JSValueRef exception = NULL;
    JSValueRef ret = JSObjectCallAsFunction(bridge->ctx, func, wd->widget_obj, 2, call_args, &exception);
    int needs_render = 0;

    if (exception) {
        char* err = jsvalue_to_cstring(bridge->ctx, exception);
        LOGE("JS onInput error for %s: %s", wd->id, err ? err : "?");
        free(err);
        needs_render = 1;
    } else if (ret) {
        /* What the value MEANS -- repaint vs handled, claims, bubbling -- is
         * the kernel's call (lib/_runtime.js result()). */
        needs_render = kernel_result(bridge, ret, role);
    }

    if (!bridge->pending_close[idx]) {
        JSValueRef new_state = get_prop(bridge->ctx, env, "state");
        if (new_state && !JSValueIsUndefined(bridge->ctx, new_state) &&
            !JSValueIsNull(bridge->ctx, new_state)) {
            if (wd->state) JSValueUnprotect(bridge->ctx, wd->state);
            wd->state = new_state;
            JSValueProtect(bridge->ctx, wd->state);
            mark_state_dirty(bridge, wd);
        }
    }

    bridge->active_widget = prev_active;
    bridge->draw_offset_x = prev_off_x;
    bridge->draw_offset_y = prev_off_y;
    if (bridge->call_depth > 0) bridge->call_depth--;
    if (bridge->call_depth == 0) process_pending_closes(bridge);
    return needs_render;
}

/* A new user-visible event begins here: this is the top-level dispatch, called
 * once per event by main.c. */
int jsc_call_on_input(JSCBridge* bridge, const char* widget_id) {
    int idx = find_widget(bridge, widget_id);
    return call_widget_on_input(bridge, idx, KROLE_TOP);
}

/* The nav top stepped aside for a focused child that then declined the key:
 * offer it now (lib/_runtime.js topBubble()). Returns 1 if it asked for a
 * repaint. Called by main.c after the render pass. */
int jsc_kernel_top_bubble(JSCBridge* bridge, const char* widget_id) {
    if (!kernel_int(bridge, "topBubble", 0, NULL)) return 0;
    int idx = find_widget(bridge, widget_id);
    if (idx < 0 || !widget_func_object(bridge, &bridge->widgets[idx], "onInput")) return 0;
    return call_widget_on_input(bridge, idx, KROLE_TOP_BUBBLE) > 0;
}

void jsc_begin_input_frame(JSCBridge* bridge) {
    InputState* in = bridge ? bridge->input : NULL;
    (void)kernel_call(bridge, "begin", 0, NULL);
    if (!in) return;

    in->event_text_start = in->event_text_next_start;
    in->event_raw_text_start = in->event_raw_text_next_start;

    /* Addressing, focus and key routing are the kernel's. A key -- including
     * a "kbd:x" soft-key tap -- follows focus; a committed tap moves it; a
     * press, drag, swipe or cancel keeps the owner locked at DOWN and leaves
     * focus alone. See lib/_runtime.js event(). */
    kernel_input_event(bridge, in);
}

/* Bracket the render pass: focus expires with the widget that held it. A row
 * that scrolled off, a tab switched away from, an instance a hot reload
 * dropped -- the kernel notices the owner did not render. */
void jsc_begin_render_pass(JSCBridge* bridge) {
    (void)kernel_call(bridge, "frameBegin", 0, NULL);
    if (bridge && bridge->layers) layer_engine_begin_render(bridge->layers);
}

void jsc_end_render_pass(JSCBridge* bridge) {
    (void)kernel_call(bridge, "frameEnd", 0, NULL);
    if (bridge && bridge->layers) layer_engine_end_render(bridge->layers);
}

int jsc_layers_needs_frame(JSCBridge* bridge) {
    return bridge && bridge->layers && layer_engine_needs_frame(bridge->layers);
}

int jsc_layers_take_repaint(JSCBridge* bridge) {
    return bridge && bridge->layers && layer_engine_take_repaint(bridge->layers);
}

void jsc_layers_restore_base(JSCBridge* bridge) {
    if (bridge && bridge->layers) layer_engine_restore_base(bridge->layers);
}

void jsc_layers_capture_and_composite(JSCBridge* bridge, int64_t timestamp_ms) {
    if (bridge && bridge->layers)
        layer_engine_capture_and_composite(bridge->layers, timestamp_ms);
}

int jsc_layers_animate_and_composite(JSCBridge* bridge, int64_t timestamp_ms) {
    return bridge && bridge->layers
         ? layer_engine_animate_and_composite(bridge->layers, timestamp_ms) : 0;
}

int jsc_layers_gpu_attach(JSCBridge* bridge, ANativeWindow* window) {
    return bridge && bridge->layers ? layer_engine_gpu_attach(bridge->layers, window) : 0;
}

void jsc_layers_gpu_detach(JSCBridge* bridge) {
    if (bridge && bridge->layers) layer_engine_gpu_detach(bridge->layers);
}

int jsc_layers_gpu_ready(JSCBridge* bridge) {
    return bridge && bridge->layers && layer_engine_gpu_ready(bridge->layers);
}

int jsc_layers_gpu_capture_and_present(JSCBridge* bridge, int64_t timestamp_ms) {
    return bridge && bridge->layers
         ? layer_engine_gpu_capture_and_present(bridge->layers, timestamp_ms) : 0;
}

int jsc_layers_gpu_animate_and_present(JSCBridge* bridge, int64_t timestamp_ms) {
    return bridge && bridge->layers
         ? layer_engine_gpu_animate_and_present(bridge->layers, timestamp_ms) : 0;
}

int jsc_layers_gpu_present_base(JSCBridge* bridge) {
    return bridge && bridge->layers ? layer_engine_gpu_present_base(bridge->layers) : 0;
}

int jsc_eval(JSCBridge* bridge, const char* code) {
    if (!bridge || !bridge->ctx || !code) return -1;
    JSStringRef src = JSStringCreateWithUTF8CString(code);
    JSValueRef exc = NULL;
    JSEvaluateScript(bridge->ctx, src, NULL, NULL, 0, &exc);
    JSStringRelease(src);
    if (exc) {
        char* msg = jsvalue_to_cstring(bridge->ctx, exc);
        LOGE("jsc_eval exception: %s", msg ? msg : "(unknown)");
        free(msg);
        return -1;
    }
    return 0;
}

void jsc_call_destroy(JSCBridge* bridge, const char* widget_id) {
    int idx = find_widget(bridge, widget_id);
    if (idx < 0) return;
    call_widget_func(bridge, idx, "destroy");
}

void jsc_set_rect(JSCBridge* bridge, const char* widget_id, int x, int y, int w, int h) {
    int idx = find_widget(bridge, widget_id);
    if (idx < 0) return;
    WidgetData* wd = &bridge->widgets[idx];
    wd->rect_x = x;
    wd->rect_y = y;
    wd->rect_w = w;
    wd->rect_h = h;
}

void jsc_set_params(JSCBridge* bridge, const char* widget_id, const char* params_json) {
    int idx = find_widget(bridge, widget_id);
    if (idx < 0 || !params_json) return;

    JSStringRef str = JSStringCreateWithUTF8CString(params_json);
    JSValueRef val = JSValueMakeFromJSONString(bridge->ctx, str);
    JSStringRelease(str);

    if (!val) {
        LOGE("Failed to parse params JSON for %s", widget_id);
        return;
    }

    /* Will be set on next env build */
    LOGI("Params set for %s", widget_id);
}

int jsc_check_timers(JSCBridge* bridge) {
    if (!bridge) return 0;
    int fired = 0;
    int64_t t = now_ms();
    for (int i = 0; i < bridge->widget_count; i++) {
        WidgetData* wd = &bridge->widgets[i];
        if (!wd->alive) continue;
        int this_fired = 0;
        if (wd->timer_active && wd->timer_interval_ms > 0) {
            if (t - wd->last_timer_tick >= wd->timer_interval_ms) {
                wd->last_timer_tick = t;
                this_fired = 1;
            }
        }
        if (wd->timeout_active && wd->timeout_ms > 0) {
            if (t - wd->timeout_set_time >= wd->timeout_ms) {
                wd->timeout_active = 0;
                this_fired = 1;
            }
        }
        if (!this_fired) continue;
        /* A headless service is never on the nav stack, so a timer alone would
         * only repaint the nav top. Give the service its own beat: tick(env)
         * runs here, outside any render pass, so a service can poll a player,
         * advance a queue, or drive keepalive while some other app is up. A
         * tick repaints the screen only when it returns true (something a
         * visible widget might show changed), so an idle beat costs no frame. */
        if (strncmp(wd->id, "service.", 8) == 0 && wd->inited) {
            call_widget_func(bridge, i, "tick");
            if (wd->last_call_truthy) fired = 1;
            continue;
        }
        fired = 1;
    }
    return fired;
}

int jsc_check_nav(JSCBridge* bridge) {
    return bridge && bridge->nav_dirty;
}

const char* jsc_nav_top(JSCBridge* bridge) {
    if (!bridge || bridge->nav_depth <= 0) return NULL;
    return bridge->nav_stack[bridge->nav_depth - 1].spec;
}

void jsc_nav_clear(JSCBridge* bridge) {
    if (bridge) bridge->nav_dirty = 0;
}

/* An arrival from outside (intent, deep link): a push request like any other. */
void jsc_nav_push(JSCBridge* bridge, const char* spec) {
    if (!bridge || !spec) return;
    (void)nav_request(bridge, "push", spec, NULL);
}

int jsc_nav_top_entry(JSCBridge* bridge, NavEntry* out) {
    if (!bridge || bridge->nav_depth <= 0) return 0;
    int top = bridge->nav_depth - 1;
    strncpy(out->spec, bridge->nav_stack[top].spec, 255);
    out->spec[255] = '\0';
    strncpy(out->params_hash, bridge->nav_stack[top].params_hash, 11);
    out->params_hash[11] = '\0';
    strncpy(out->params_json, bridge->nav_stack[top].params_json, 1023);
    out->params_json[1023] = '\0';
    return 1;
}

/* Restoring a stack the user already had (reload): mechanism, not a request. */
void jsc_nav_push_with_params(JSCBridge* bridge, const char* spec,
                              const char* params_hash, const char* params_json) {
    (void)nav_store_push(bridge, spec, params_hash, params_json);
}

int jsc_nav_depth(JSCBridge* bridge) {
    return bridge ? bridge->nav_depth : 0;
}

int jsc_nav_get_entry(JSCBridge* bridge, int index, NavEntry* out) {
    if (!bridge || index < 0 || index >= bridge->nav_depth) return 0;
    strncpy(out->spec, bridge->nav_stack[index].spec, 255);
    out->spec[255] = '\0';
    strncpy(out->params_hash, bridge->nav_stack[index].params_hash, 11);
    out->params_hash[11] = '\0';
    strncpy(out->params_json, bridge->nav_stack[index].params_json, 1023);
    out->params_json[1023] = '\0';
    return 1;
}

int jsc_load_widget_with_params(JSCBridge* bridge, const char* spec,
                                 const char* js_source, const char* params_json) {
    if (!bridge || !spec || !js_source) return -1;

    char wid[256];
    return jsc_load_widget_with_params_id(bridge, spec, js_source, params_json, wid, sizeof(wid));
}

int jsc_load_widget_with_params_id(JSCBridge* bridge, const char* spec,
                                   const char* js_source, const char* params_json,
                                   char* out_widget_id, int out_size) {
    if (!bridge || !spec || !js_source) return -1;

    char ph[12] = "";
    if (params_json && params_json[0]) {
        JSStringRef str = JSStringCreateWithUTF8CString(params_json);
        JSValueRef val = JSValueMakeFromJSONString(bridge->ctx, str);
        JSStringRelease(str);
        if (val && JSValueIsObject(bridge->ctx, val)) {
            hash_params(bridge->ctx, val, ph);
            int idx = create_widget_instance(bridge, spec, js_source, ph, val);
            if (idx >= 0 && out_widget_id && out_size > 0) {
                strncpy(out_widget_id, bridge->widgets[idx].id, out_size - 1);
                out_widget_id[out_size - 1] = '\0';
            }
            return (idx >= 0) ? 0 : -1;
        }
    }

    /* No params or invalid JSON — load as singleton */
    if (find_widget(bridge, spec) >= 0) {
        if (out_widget_id && out_size > 0) {
            strncpy(out_widget_id, spec, out_size - 1);
            out_widget_id[out_size - 1] = '\0';
        }
        return 1;
    }
    int idx = create_widget_instance(bridge, spec, js_source, "", NULL);
    if (idx >= 0 && out_widget_id && out_size > 0) {
        strncpy(out_widget_id, bridge->widgets[idx].id, out_size - 1);
        out_widget_id[out_size - 1] = '\0';
    }
    return (idx >= 0) ? 0 : -1;
}

int jsc_params_hash_json(JSCBridge* bridge, const char* params_json,
                         char out_hash[12]) {
    if (!out_hash) return -1;
    out_hash[0] = '\0';
    if (!bridge || !params_json || !params_json[0]) return 0;

    JSStringRef str = JSStringCreateWithUTF8CString(params_json);
    JSValueRef val = JSValueMakeFromJSONString(bridge->ctx, str);
    JSStringRelease(str);
    if (!val || !JSValueIsObject(bridge->ctx, val)) return -1;

    hash_params(bridge->ctx, val, out_hash);
    return 0;
}

/* Seed the env.cache namespace `ns` from a JSON object string. Each top-level
 * key becomes a cache entry whose value is that property's JSON serialization —
 * exactly what cache_impl would store on env.cache(key, value). Used by the
 * testbed's --cache flag to inject process-lifetime state (e.g. a location fix)
 * that a widget would normally obtain from an async source. Returns 0 on
 * success, -1 on bad args / non-object JSON. */
int jsc_seed_cache(JSCBridge* bridge, const char* ns, const char* json_obj) {
    if (!bridge || !bridge->kv || !ns || !json_obj || !json_obj[0]) return -1;
    JSContextRef ctx = bridge->ctx;
    JSStringRef str = JSStringCreateWithUTF8CString(json_obj);
    JSValueRef val = JSValueMakeFromJSONString(ctx, str);
    JSStringRelease(str);
    if (!val || !JSValueIsObject(ctx, val)) return -1;
    JSObjectRef obj = JSValueToObject(ctx, val, NULL);
    if (!obj) return -1;

    JSPropertyNameArrayRef names = JSObjectCopyPropertyNames(ctx, obj);
    size_t n = JSPropertyNameArrayGetCount(names);
    for (size_t i = 0; i < n; i++) {
        JSStringRef nameRef = JSPropertyNameArrayGetNameAtIndex(names, i);
        size_t kneed = JSStringGetMaximumUTF8CStringSize(nameRef);
        char* key = (char*)malloc(kneed);
        if (!key) continue;
        JSStringGetUTF8CString(nameRef, key, kneed);

        JSValueRef pv = JSObjectGetProperty(ctx, obj, nameRef, NULL);
        JSStringRef json = JSValueCreateJSONString(ctx, pv, 0, NULL);
        if (json) {
            size_t vneed = JSStringGetMaximumUTF8CStringSize(json);
            char* buf = (char*)malloc(vneed);
            if (buf) {
                JSStringGetUTF8CString(json, buf, vneed);
                kvcache_set(bridge->kv, ns, key, buf);
                free(buf);
            }
            JSStringRelease(json);
        }
        free(key);
    }
    JSPropertyNameArrayRelease(names);
    return 0;
}

Terminal* jsc_terminal_get(JSCBridge* bridge) {
    if (!bridge) return NULL;
    for (int i = 0; i < MAX_TERMINALS; i++)
        if (bridge->terminals[i]) return bridge->terminals[i];
    return NULL;
}

Terminal* jsc_terminal_get_id(JSCBridge* bridge, int id) {
    if (!bridge || id < 0 || id >= MAX_TERMINALS) return NULL;
    return bridge->terminals[id];
}

int jsc_terminal_fd(JSCBridge* bridge) {
    if (!bridge) return -1;
    for (int i = 0; i < MAX_TERMINALS; i++)
        if (bridge->terminals[i] && bridge->terminals[i]->alive)
            return bridge->terminals[i]->master_fd;
    return -1;
}

int jsc_terminal_read(JSCBridge* bridge) {
    if (!bridge) return 0;
    int total = 0;
    for (int i = 0; i < MAX_TERMINALS; i++) {
        if (!bridge->terminals[i]) continue;
        total += terminal_read(bridge->terminals[i]);
        if (terminal_consume_bell(bridge->terminals[i])) {
            char payload[32];
            snprintf(payload, sizeof(payload), "{\"tab\":%d}", i);
            jsc_emit(bridge, "terminal_bell", payload);
        }
    }
    return total;
}

/* Main-loop tick: write what the kernel says is due (lib/_runtime.js
 * stateDue: saveDebounceMs after the first change). No kernel: write every
 * dirty slot -- losing state is worse than writing it twice. */
int jsc_flush_state(JSCBridge* bridge) {
    if (!bridge) return 0;
    int flushed = 0;
    JSValueRef now = kernel_now(bridge);
    JSValueRef due = kernel_call(bridge, "stateDue", 1, &now);
    if (!due) {
        for (int i = 0; i < bridge->widget_count; i++) {
            WidgetData* wd = &bridge->widgets[i];
            if (!wd->alive || !wd->state_dirty) continue;
            state_save(bridge, wd, wd->state);
            wd->state_dirty = 0;
            flushed++;
        }
        return flushed;
    }
    if (!JSValueIsObject(bridge->ctx, due)) return 0;
    JSObjectRef arr = JSValueToObject(bridge->ctx, due, NULL);
    JSValueRef lenv = get_prop(bridge->ctx, arr, "length");
    int len = lenv ? (int)JSValueToNumber(bridge->ctx, lenv, NULL) : 0;
    for (int k = 0; k < len; k++) {
        JSValueRef item = JSObjectGetPropertyAtIndex(bridge->ctx, arr, (unsigned)k, NULL);
        char* id = item ? jsvalue_to_cstring(bridge->ctx, item) : NULL;
        int i = id ? find_widget(bridge, id) : -1;
        free(id);
        if (i < 0) continue;
        WidgetData* wd = &bridge->widgets[i];
        if (!wd->state_dirty) continue;
        state_save(bridge, wd, wd->state);
        wd->state_dirty = 0;
        flushed++;
    }
    return flushed;
}

static void flush_all_state(JSCBridge* bridge) {
    for (int i = 0; i < bridge->widget_count; i++) {
        WidgetData* wd = &bridge->widgets[i];
        if (!wd->alive) continue;
        if (wd->state_dirty) {
            state_save(bridge, wd, wd->state);
            wd->state_dirty = 0;
        }
    }
}

int jsc_reload_widget(JSCBridge* bridge, const char* filename) {
    if (!bridge || !filename) return -1;

    /* If _stdlib.js changed, we need a full reload — caller handles that */
    if (strcmp(filename, "_stdlib.js") == 0 || strcmp(filename, "_runtime.js") == 0) return -2;

    /* Strip .js extension — widget IDs are stored without it */
    char spec[256];
    strncpy(spec, filename, 255);
    spec[255] = '\0';
    size_t len = strlen(spec);
    if (len > 3 && strcmp(spec + len - 3, ".js") == 0)
        spec[len - 3] = '\0';

    /* Destroy ALL instances of this spec (singletons + parameterized) */
    int found = 0;
    int active_singleton_idx = -1;
    int rx = 0, ry = 0, rw = bridge->fb ? bridge->fb->w : DEFAULT_SCREEN_W,
        rh = bridge->fb ? bridge->fb->h : DEFAULT_SCREEN_H;
    for (int i = 0; i < bridge->widget_count; i++) {
        WidgetData* wd = &bridge->widgets[i];
        if (!wd->alive || strcmp(wd->spec, spec) != 0) continue;
        found = 1;
        /* Save rect of singleton (nav-stack top) for re-creation */
        if (!wd->params_hash[0]) {
            rx = wd->rect_x; ry = wd->rect_y;
            rw = wd->rect_w; rh = wd->rect_h;
            active_singleton_idx = i;
        }
        /* Flush state and destroy */
        flush_before_destroy(bridge, wd);
        kernel_id_call(bridge, "instGone", wd->id);
        if (wd->inited) call_widget_func(bridge, i, "destroy");
        if (wd->state) JSValueUnprotect(bridge->ctx, wd->state);
        if (wd->widget_obj) JSValueUnprotect(bridge->ctx, wd->widget_obj);
        if (wd->scratch) JSValueUnprotect(bridge->ctx, (JSValueRef)wd->scratch);
        if (wd->override_params) JSValueUnprotect(bridge->ctx, wd->override_params);
        memset(wd, 0, sizeof(WidgetData));
    }

    /* Invalidate require() cache for both legacy basename ids and the newer
     * platform-relative path ids used by scoped relative require(). */
    invalidate_module(bridge, filename);
    const char* js_path = widget_find_js_path(spec);
    if (js_path) invalidate_module(bridge, platform_rel_path(js_path));

    /* If this is an .icon.js file, clear its icon cache entry and re-render */
    char* icon_suffix = strstr(spec, ".icon");
    if (icon_suffix) {
        char base_spec[256];
        int base_len = (int)(icon_suffix - spec);
        strncpy(base_spec, spec, base_len);
        base_spec[base_len] = '\0';
        for (int i = 0; i < bridge->icon_count; i++) {
            if (strcmp(bridge->icons[i].spec, base_spec) == 0) {
                if (bridge->icons[i].func)
                    JSValueUnprotect(bridge->ctx, bridge->icons[i].func);
                bridge->icons[i] = bridge->icons[bridge->icon_count - 1];
                bridge->icon_count--;
                break;
            }
        }
        LOGI("Icon cache cleared for: %s", base_spec);
        return 0;
    }

    if (!found) {
        LOGI("Reload: widget %s not loaded, skipping", filename);
        return 0;
    }

    /* Clear icon cache entries for this spec */
    for (int i = 0; i < bridge->icon_count; i++) {
        if (strcmp(bridge->icons[i].spec, spec) == 0) {
            if (bridge->icons[i].func)
                JSValueUnprotect(bridge->ctx, bridge->icons[i].func);
            bridge->icons[i] = bridge->icons[bridge->icon_count - 1];
            bridge->icon_count--;
            break;
        }
    }
    char icon_spec[256];
    snprintf(icon_spec, sizeof(icon_spec), "%s.icon.js", spec);
    for (int i = 0; i < bridge->icon_count; i++) {
        if (strcmp(bridge->icons[i].spec, icon_spec) == 0) {
            if (bridge->icons[i].func)
                JSValueUnprotect(bridge->ctx, bridge->icons[i].func);
            bridge->icons[i] = bridge->icons[bridge->icon_count - 1];
            bridge->icon_count--;
            break;
        }
    }

    /* Re-create the singleton if it was the active (nav-stack top) widget,
     * or if it's a headless service (which is never on the nav stack but
     * must keep running across hot reloads). */
    int is_active = 0;
    if (bridge->nav_depth > 0) {
        const char* top = bridge->nav_stack[bridge->nav_depth - 1].spec;
        if (strcmp(top, spec) == 0) is_active = 1;
    }
    int is_service = (strncmp(spec, "service.", 8) == 0);
    if (is_active || is_service) {
        char* js = widget_load_js(spec);
        if (!js) {
            LOGE("Reload: failed to read %s from disk", spec);
            return -1;
        }
        int idx = create_widget_instance(bridge, spec, js, "", NULL);
        free(js);
        if (idx >= 0) {
            WidgetData* wd = &bridge->widgets[idx];
            wd->rect_x = rx; wd->rect_y = ry;
            wd->rect_w = rw; wd->rect_h = rh;
            call_widget_func(bridge, idx, "init");
            wd->inited = 1;
            kernel_id_call(bridge, "instInited", wd->id);
            LOGI("Surgically reloaded widget: %s (index %d)", spec, idx);
        }
    } else {
        LOGI("Reload: evicted all instances of %s", spec);
    }

    /* Parameterized instances will be lazily recreated on next env.render() */
    return found ? 1 : 0;
}

void jsc_terminals_detach(JSCBridge* bridge, Terminal* out[MAX_TERMINALS]) {
    for (int i = 0; i < MAX_TERMINALS; i++) {
        out[i] = bridge ? bridge->terminals[i] : NULL;
        if (bridge) bridge->terminals[i] = NULL;
    }
}

void jsc_terminals_attach(JSCBridge* bridge, Terminal* in[MAX_TERMINALS]) {
    if (!bridge) return;
    for (int i = 0; i < MAX_TERMINALS; i++)
        bridge->terminals[i] = in[i];
}

void jsc_destroy(JSCBridge* bridge) {
    if (!bridge) return;
    g_bridge = NULL;
    if (bridge->input_mgr) input_set_present_hit_test(bridge->input_mgr, NULL, NULL);
    input_set_gesture_kernel(NULL, NULL);

    /* Flush all dirty state to disk before destroying */
    flush_all_state(bridge);

    for (int t = 0; t < MAX_TERMINALS; t++) {
        if (bridge->terminals[t]) {
            terminal_destroy(bridge->terminals[t]);
            free(bridge->terminals[t]);
            bridge->terminals[t] = NULL;
        }
    }

    for (int i = 0; i < bridge->widget_count; i++) {
        if (!bridge->widgets[i].alive) continue;
        if (bridge->widgets[i].state) {
            JSValueUnprotect(bridge->ctx, bridge->widgets[i].state);
        }
        if (bridge->widgets[i].widget_obj) {
            JSValueUnprotect(bridge->ctx, bridge->widgets[i].widget_obj);
        }
        if (bridge->widgets[i].scratch) {
            JSValueUnprotect(bridge->ctx, (JSValueRef)bridge->widgets[i].scratch);
        }
        if (bridge->widgets[i].override_params) {
            JSValueUnprotect(bridge->ctx, bridge->widgets[i].override_params);
        }
    }

    for (int i = 0; i < bridge->icon_count; i++) {
        if (bridge->icons[i].func) {
            JSValueUnprotect(bridge->ctx, bridge->icons[i].func);
        }
    }

    /* Free module cache */
    for (int i = 0; i < bridge->module_count; i++) {
        if (bridge->modules[i].exports) {
            JSValueUnprotect(bridge->ctx, bridge->modules[i].exports);
        }
    }
    bridge->module_count = 0;

    /* Free cached fonts */
    for (int i = 0; i < bridge->font_cache_count; i++) {
        if (bridge->font_cache[i].loaded) {
            font_destroy(&bridge->font_cache[i].fr);
        }
    }

    if (bridge->ctx) {
        JSGlobalContextRelease(bridge->ctx);
    }

    layer_engine_destroy(bridge->layers);

    free(bridge);
    LOGI("JSC bridge destroyed");
}
