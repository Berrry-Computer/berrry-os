#include <android_native_app_glue.h>
#include <android/log.h>
#include <android/input.h>
#include <android/native_window.h>
#include <jni.h>
#include <string.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#include <time.h>
#include <signal.h>
#include <sys/system_properties.h>

#include "deeplink.h"
#include "vibe_api.h"
#include "renderer.h"
#include "font.h"
#include "input.h"
#include "widget.h"
#include "hotreload.h"
#include "jsc_bridge.h"
#include "kvcache.h"
#include "net.h"
#include "paths.h"
#include "webview.h"
#include "jni_bridge.h"
#include "image.h"

#define TAG "VibeOS"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

static volatile sig_atomic_t g_dump_requested = 0;
static void sigusr1_handler(int sig) { (void)sig; g_dump_requested = 1; }

/* Set at startup so the Java onNewIntent JNI callback can re-read the intent. */
static struct android_app* g_app = NULL;
#define MAX_BOOT_WIDGETS 16

/*
 * VibeApp — the main application state struct.
 *
 * MEMORY LAYOUT: Allocated as a fixed VIBE_APP_ALLOC_SIZE (4MB) block.
 * The first 3 fields (magic, struct_size, version) form a header that
 * the loader checks on hot reload to detect struct compatibility.
 *
 * HOT RELOAD RULES:
 *   - ADD new fields at the end (before the closing brace), and they
 *     will be zero-initialized automatically (padding is pre-zeroed).
 *     No version bump needed.
 *   - REORDER or REMOVE fields: bump VIBE_APP_VERSION in vibe_api.h.
 *     This forces a cold re-init on next reload.
 *   - NEVER exceed VIBE_APP_ALLOC_SIZE total. If you do, bump the
 *     alloc size and do a cold restart (loader-install).
 */
typedef struct {
    /* === Header — must stay at offset 0, in this order === */
    uint32_t magic;             /* VIBE_APP_MAGIC ("VIBE") */
    uint32_t struct_size;       /* sizeof(VibeApp) at time of creation */
    uint32_t version;           /* VIBE_APP_VERSION at time of creation */

    /* === Core (stable, rarely changes) === */
    struct android_app* app;
    int running;
    int window_ready;

    FrameBuffer fb;             /* ~1.92MB inline pixel buffer */
    FontRenderer font;          /* loaded TTF data + stbtt info */
    InputState input;
    InputManager input_mgr;
    HotReloader hotreload;
    JSCBridge* jsc;             /* destroyed + recreated on .so reload */

    char boot_specs[MAX_BOOT_WIDGETS][256];
    int boot_spec_count;
    int needs_render;
    int window_w;
    int window_h;
    int screen_dpi;            /* last DPI pushed to JSC; re-applied after stdlib full reload */

    /* === Reload state (used during .so hot reload transition) === */
    NavEntry saved_nav[8];
    int saved_nav_depth;
    Terminal* saved_terms[MAX_TERMINALS];

    /*
     * === ADD NEW FIELDS HERE ===
     *
     * Fields added here will be zero/NULL on first use after a hot reload
     * from an older .so (because the padding is pre-zeroed). This means:
     *   - Pointers will be NULL  → check before use
     *   - Ints will be 0        → use 0 as "uninitialized" sentinel
     *   - Bools will be false
     *
     * No need to bump VIBE_APP_VERSION when adding fields here.
     * The loader detects the new struct_size and knows the extra bytes
     * are valid (they were zeroed padding before).
     */

    KVCache kv;                 /* env.cache backing store; process-lifetime */
    int layer_frame_due;        /* native PRESENT frame; does not run JS */
    int64_t layer_last_frame_ms;

} VibeApp;

/* --- Helpers --- */

static int64_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

/* Opt-in device test hook. Zero/unset preserves native swap cadence.
 * Example: adb shell setprop debug.vibe.layer_fps 15 */
static int debug_layer_frame_interval_ms(void) {
    char value[PROP_VALUE_MAX] = {0};
    if (__system_property_get("debug.vibe.layer_fps", value) <= 0) return 0;
    char* end = NULL;
    long fps = strtol(value, &end, 10);
    if (end == value || fps <= 0) return 0;
    if (fps > 240) fps = 240;
    int interval = (int)(1000 / fps);
    return interval > 0 ? interval : 1;
}

/* Restart the activity after changing this property so INIT_WINDOW selects
 * the requested backend. Kept debug-only: production defaults to GLES. */
static int debug_force_software_layers(void) {
    char value[PROP_VALUE_MAX] = {0};
    if (__system_property_get("debug.vibe.layers_software", value) <= 0) return 0;
    return value[0] != '\0' && strcmp(value, "0") != 0 && strcmp(value, "false") != 0;
}

static int load_boot_spec(VibeApp* vibe) {
    FILE* f = fopen(BOOT_SPEC_PATH, "r");
    if (!f) {
        LOGE("Could not open boot spec: %s", BOOT_SPEC_PATH);
        return -1;
    }

    vibe->boot_spec_count = 0;
    char line[256];
    while (fgets(line, sizeof(line), f) && vibe->boot_spec_count < MAX_BOOT_WIDGETS) {
        size_t len = strlen(line);
        while (len > 0 && (line[len - 1] == '\n' || line[len - 1] == '\r')) {
            line[--len] = '\0';
        }
        if (len == 0 || line[0] == '#') continue;

        strncpy(vibe->boot_specs[vibe->boot_spec_count], line, 255);
        vibe->boot_spec_count++;
    }
    fclose(f);

    LOGI("Loaded %d boot specs", vibe->boot_spec_count);
    return 0;
}

static void load_and_init_widgets(VibeApp* vibe) {
    int rw = vibe->fb.w ? vibe->fb.w : DEFAULT_SCREEN_W;
    int rh = vibe->fb.h ? vibe->fb.h : DEFAULT_SCREEN_H;

    for (int i = 0; i < vibe->boot_spec_count; i++) {
        const char* spec = vibe->boot_specs[i];

        char* js = widget_load_js(spec);
        if (!js) {
            LOGE("Failed to load JS for: %s", spec);
            continue;
        }

        if (jsc_load_widget(vibe->jsc, spec, js) < 0) {
            LOGE("Failed to load widget: %s", spec);
            free(js);
            continue;
        }
        free(js);

        jsc_set_rect(vibe->jsc, spec, 0, 0, rw, rh);
        jsc_call_init(vibe->jsc, spec);
        /* The boot widget is the screen at nav depth 0: never evicted. */
        jsc_pin_widget(vibe->jsc, spec);
    }
}

static void nav_widget_id(char out[256], const NavEntry* entry) {
    const char* spec = entry->spec;
    if (entry->params_hash[0]) {
        snprintf(out, 256, "%s/%s", spec, entry->params_hash);
    } else {
        strncpy(out, spec, 255);
        out[255] = '\0';
    }
}

static int ensure_nav_widget_entry_loaded(VibeApp* vibe, const NavEntry* entry,
                                          char out_widget_id[256]) {
    nav_widget_id(out_widget_id, entry);

    if (!jsc_has_widget(vibe->jsc, out_widget_id)) {
        char* js = widget_load_js(entry->spec);
        if (js) {
            if (entry->params_json[0]) {
                jsc_load_widget_with_params(vibe->jsc, entry->spec, js, entry->params_json);
            } else {
                jsc_load_widget(vibe->jsc, entry->spec, js);
            }
            free(js);
        }
    }

    if (!jsc_has_widget(vibe->jsc, out_widget_id)) return 0;
    int rw = vibe->fb.w ? vibe->fb.w : DEFAULT_SCREEN_W;
    int rh = vibe->fb.h ? vibe->fb.h : DEFAULT_SCREEN_H;
    jsc_set_rect(vibe->jsc, out_widget_id, 0, 0, rw, rh);
    return 1;
}

static void render_nav_widget_entry(VibeApp* vibe, const NavEntry* entry) {
    char wid[256];
    if (!ensure_nav_widget_entry_loaded(vibe, entry, wid)) return;
    jsc_call_render(vibe->jsc, wid);
}

static void render_nav_widget(VibeApp* vibe, const char* spec) {
    NavEntry entry;
    strncpy(entry.spec, spec, 255);
    entry.spec[255] = '\0';
    entry.params_hash[0] = '\0';
    entry.params_json[0] = '\0';
    render_nav_widget_entry(vibe, &entry);
}

static void render_all_widgets(VibeApp* vibe) {
    input_clear_hit_zones(&vibe->input_mgr);
    jsc_begin_render_pass(vibe->jsc);

    NavEntry nav_entry;
    if (jsc_nav_top_entry(vibe->jsc, &nav_entry)) {
        render_nav_widget_entry(vibe, &nav_entry);
        /* A key the nav top stepped aside for (a focused child held it) and
         * the child declined: the nav top gets it now, after the whole tree
         * had its say (lib/_runtime.js topBubble(), once per dispatch).
         * Repaint again only if it asks. */
        char wid[256];
        if (ensure_nav_widget_entry_loaded(vibe, &nav_entry, wid) &&
            jsc_kernel_top_bubble(vibe->jsc, wid)) {
            jsc_end_render_pass(vibe->jsc);
            input_clear_hit_zones(&vibe->input_mgr);
            jsc_begin_render_pass(vibe->jsc);
            render_nav_widget_entry(vibe, &nav_entry);
        }
    } else {
        int rw = vibe->fb.w ? vibe->fb.w : DEFAULT_SCREEN_W;
        int rh = vibe->fb.h ? vibe->fb.h : DEFAULT_SCREEN_H;
        for (int i = 0; i < vibe->boot_spec_count; i++) {
            const char* spec = vibe->boot_specs[i];
            if (!jsc_has_widget(vibe->jsc, spec)) {
                char* js = widget_load_js(spec);
                if (js) {
                    jsc_load_widget(vibe->jsc, spec, js);
                    free(js);
                    jsc_set_rect(vibe->jsc, spec, 0, 0, rw, rh);
                }
            }
            jsc_call_render(vibe->jsc, spec);
        }
    }

    jsc_end_render_pass(vibe->jsc);
    vibe->fb.dirty = 1;
}

/* --- API functions (called by loader or by android_main) --- */

/*
 * Allocate + init VibeApp, or re-init after hot reload.
 * reload=0: first boot. reload=1: .so was swapped.
 */
/*
 * Read launch/relaunch intent extras and route them:
 *   navigate="spec"  → push spec onto the nav stack
 *   alarm="HH:MM"    → hand off to env.consumeAlarmFire() so the clock rings
 * Used on cold start and from the Java onNewIntent callback (singleTask).
 */
static void apply_launch_intent(VibeApp* v, struct android_app* app) {
    JNIEnv* env;
    (*app->activity->vm)->AttachCurrentThread(app->activity->vm, &env, NULL);
    jclass cls = (*env)->GetObjectClass(env, app->activity->clazz);
    jmethodID getIntent = (*env)->GetMethodID(env, cls, "getIntent",
        "()Landroid/content/Intent;");
    jobject intent_obj = (*env)->CallObjectMethod(env, app->activity->clazz, getIntent);
    if (!intent_obj) return;
    jclass intentCls = (*env)->GetObjectClass(env, intent_obj);
    jmethodID getExtra = (*env)->GetMethodID(env, intentCls, "getStringExtra",
        "(Ljava/lang/String;)Ljava/lang/String;");

    jstring navKey = (*env)->NewStringUTF(env, "navigate");
    jstring navVal = (jstring)(*env)->CallObjectMethod(env, intent_obj, getExtra, navKey);
    if (navVal) {
        const char* spec = (*env)->GetStringUTFChars(env, navVal, NULL);
        LOGI("Intent navigate: %s", spec);
        jsc_nav_reset(v->jsc);
        jsc_nav_push(v->jsc, spec);
        (*env)->ReleaseStringUTFChars(env, navVal, spec);
        (*env)->DeleteLocalRef(env, navVal);
    }
    (*env)->DeleteLocalRef(env, navKey);

    /* berrry://app.foo@full from another app, a browser or a QR code. */
    jmethodID getData = (*env)->GetMethodID(env, intentCls, "getDataString", "()Ljava/lang/String;");
    jstring dataVal = (jstring)(*env)->CallObjectMethod(env, intent_obj, getData);
    if (dataVal) {
        const char* url = (*env)->GetStringUTFChars(env, dataVal, NULL);
        char link[128];
        /* Any app can fire a link: ignore apps this build does not have
         * rather than leave an unrenderable screen on the stack. */
        if (url && berrry_deeplink_spec(url, link, sizeof(link)) && widget_find_js_path(link)) {
            LOGI("Intent deep link: %s", link);
            jsc_nav_reset(v->jsc);
            jsc_nav_push(v->jsc, link);
        }
        if (url) (*env)->ReleaseStringUTFChars(env, dataVal, url);
        (*env)->DeleteLocalRef(env, dataVal);
    }

    jstring almKey = (*env)->NewStringUTF(env, "alarm");
    jstring almVal = (jstring)(*env)->CallObjectMethod(env, intent_obj, getExtra, almKey);
    if (almVal) {
        const char* hm = (*env)->GetStringUTFChars(env, almVal, NULL);
        LOGI("Intent alarm fire: %s", hm);
        jsc_set_pending_alarm(hm);
        (*env)->ReleaseStringUTFChars(env, almVal, hm);
        (*env)->DeleteLocalRef(env, almVal);
    }
    (*env)->DeleteLocalRef(env, almKey);
}

/*
 * Called from Java VibeNativeActivity.onNewIntent (via JNI) when an alarm
 * PendingIntent re-launches us while alive. Re-read the intent and request a
 * render so the clock picks up the handoff.
 */
void vibe_handle_new_intent(void) {
    if (!g_app) return;
    VibeApp* v = (VibeApp*)g_app->userData;
    if (!v || v->magic != VIBE_APP_MAGIC || !v->jsc) return;
    apply_launch_intent(v, g_app);
    v->needs_render = 1;
}

static void vibe_startup(struct android_app* app, int reload) {
    VibeApp* v;
    g_app = app;

    if (reload) {
        v = (VibeApp*)app->userData;
        if (!v || v->magic != VIBE_APP_MAGIC) {
            LOGE("Hot reload: invalid VibeApp, falling back to cold start");
            reload = 0;
        } else if (v->version != VIBE_APP_VERSION) {
            LOGI("Hot reload: version mismatch (%u vs %u), cold re-init",
                 v->version, VIBE_APP_VERSION);
            /* Free the old block, re-init from scratch */
            free(v);
            app->userData = NULL;
            reload = 0;
        } else {
            /* Compatible — update struct_size for any new fields */
            LOGI("Hot reload: VibeApp compatible (size %u -> %zu)",
                 v->struct_size, sizeof(VibeApp));
            v->struct_size = sizeof(VibeApp);
        }
    }

    if (!reload) {
        /* Fresh allocation — fixed size with zeroed padding */
        v = (VibeApp*)calloc(1, VIBE_APP_ALLOC_SIZE);
        if (!v) {
            LOGE("Failed to allocate VibeApp (%d bytes)", VIBE_APP_ALLOC_SIZE);
            return;
        }
        v->magic = VIBE_APP_MAGIC;
        v->struct_size = sizeof(VibeApp);
        v->version = VIBE_APP_VERSION;
        v->app = app;
        v->running = 1;
        app->userData = v;
        LOGI("VibeApp allocated (%zu bytes used of %d)",
             sizeof(VibeApp), VIBE_APP_ALLOC_SIZE);
    }

    /* Register SIGUSR1 for terminal dump */
    signal(SIGUSR1, sigusr1_handler);

    /* Init JNI subsystems (always, since statics are in .so and reset on reload) */
    net_init(app);
    jni_bridge_init(app);
    jni_bridge_set_input(&v->input, &v->needs_render);
    webview_init(app);
    webview_set_app(app);

    if (!reload) {
        /* Font only on first boot (pure data, survives reload) */
        if (font_init(&v->font, NULL) != 0) {
            LOGE("Font init failed, continuing anyway");
        }
        /* Default framebuffer — resized on APP_CMD_INIT_WINDOW to physical dims */
        fb_init(&v->fb, DEFAULT_SCREEN_W, DEFAULT_SCREEN_H);
    } else if (!v->fb.pixels) {
        /* Hot reload from an older .so that didn't have a heap fb */
        fb_init(&v->fb, DEFAULT_SCREEN_W, DEFAULT_SCREEN_H);
    }

    /* Image cache */
    image_init();

    /* JSC bridge — always recreated (has function pointers into .so) */
    v->jsc = jsc_init(&v->fb, &v->font, &v->input, &v->input_mgr, &v->kv);
    if (!v->jsc) {
        LOGE("JSC init failed!");
        if (!reload) { free(v); app->userData = NULL; }
        return;
    }

    /* Reattach terminals that survived reload */
    if (reload) {
        jsc_terminals_attach(v->jsc, v->saved_terms);
        memset(v->saved_terms, 0, sizeof(v->saved_terms));
    }

    /* Scan directory tree for widget spec→path mapping */
    widget_scan_init();

    /* Hot reload watcher for JS widgets */
    hotreload_init(&v->hotreload, PLATFORM_DIR);

    /* Load boot spec and widgets */
    if (load_boot_spec(v) == 0) {
        load_and_init_widgets(v);
    }

    /* Restore full nav stack after reload */
    if (reload && v->saved_nav_depth > 0) {
        for (int i = 0; i < v->saved_nav_depth; i++) {
            jsc_nav_push_with_params(v->jsc, v->saved_nav[i].spec,
                                      v->saved_nav[i].params_hash,
                                      v->saved_nav[i].params_json);
        }
        jsc_nav_clear(v->jsc);
        LOGI("Hot reload: nav restored %d entries, top: %s",
             v->saved_nav_depth, v->saved_nav[v->saved_nav_depth - 1].spec);
        v->saved_nav_depth = 0;
    }

    if (!reload) {
        /* Route launch-intent extras: navigate="spec", alarm="HH:MM" */
        apply_launch_intent(v, app);
    }

    /* Clear to white (e-ink) */
    fb_clear(&v->fb, color_from_hex("#ffffff"));
    v->needs_render = 1;

    LOGI("%s complete (api v%d, struct %zu/%d bytes)",
         reload ? "Hot reload" : "Startup",
         VIBE_APP_VERSION, sizeof(VibeApp), VIBE_APP_ALLOC_SIZE);
}

/*
 * Shutdown: preserve=1 keeps VibeApp for hot reload, preserve=0 frees all.
 */
static void vibe_shutdown(struct android_app* app, int preserve) {
    VibeApp* v = (VibeApp*)app->userData;
    if (!v) return;

    if (preserve) {
        LOGI("Shutdown (preserve for hot reload)");

        /* Save full nav stack */
        v->saved_nav_depth = jsc_nav_depth(v->jsc);
        for (int i = 0; i < v->saved_nav_depth; i++) {
            jsc_nav_get_entry(v->jsc, i, &v->saved_nav[i]);
        }

        /* Detach terminals so PTY fds survive */
        jsc_terminals_detach(v->jsc, v->saved_terms);

        /* Destroy boot widgets */
        for (int i = 0; i < v->boot_spec_count; i++) {
            jsc_call_destroy(v->jsc, v->boot_specs[i]);
        }

        /* Flush state + destroy JSC (can't survive dlclose — has fn ptrs) */
        jsc_flush_state(v->jsc);
        jsc_destroy(v->jsc);
        v->jsc = NULL;

        image_destroy();

        /* Destroy hot reload watcher (re-created on startup) */
        hotreload_destroy(&v->hotreload);

        /* JNI subsystem statics live in the .so being unloaded.
         * Call destroy to clean up Java-side resources.
         * They'll be re-inited in the new .so's startup(). */
        net_destroy();
        jni_bridge_destroy();
        webview_destroy();

        /* Reset signal handler (old handler points into .so being unloaded) */
        signal(SIGUSR1, SIG_DFL);

        /* VibeApp stays allocated — fb, font, input, boot_specs all survive */
    } else {
        LOGI("Shutdown (full exit)");

        for (int i = 0; i < v->boot_spec_count; i++) {
            jsc_call_destroy(v->jsc, v->boot_specs[i]);
        }
        jsc_destroy(v->jsc);
        image_destroy();
        hotreload_destroy(&v->hotreload);
        net_destroy();
        jni_bridge_destroy();
        font_destroy(&v->font);
        fb_free(&v->fb);
        free(v);
        app->userData = NULL;
    }
}

/*
 * One tick of the main loop: timers, HTTP pump, hot reload, testbed, etc.
 * Returns the needs_render flag.
 */
static void update_render_after_input(VibeApp* vibe, int default_needs_render);

static int vibe_tick(struct android_app* app) {
    VibeApp* v = (VibeApp*)app->userData;
    if (!v || !v->jsc) return 0;

    /* Soft-keyboard text/keys arrived on the UI thread since the last tick.
     * Run the same onInput dispatch the AInputQueue callback runs, or widgets
     * that handle typing in onInput() never see it. */
    if (jni_bridge_take_ime_pulse()) update_render_after_input(v, 1);

    /* Check navigation */
    if (jsc_check_nav(v->jsc)) {
        jsc_nav_clear(v->jsc);
        v->needs_render = 1;
    }

    /* Check widget timers */
    if (jsc_check_timers(v->jsc)) {
        v->needs_render = 1;
    }

    /* Pump completed HTTP responses */
    if (net_pump() > 0) {
        v->needs_render = 1;
    }

    /* Pump completed async JNI calls */
    if (jni_bridge_pump() > 0) {
        v->needs_render = 1;
    }

    /* Pump WebView state changes */
    if (webview_pump() > 0) {
        v->needs_render = 1;
    }

    /* Flush dirty widget state to disk (debounced) */
    jsc_flush_state(v->jsc);

    /* Terminal dump: triggered by touching term_dump_req */
    {
        static int64_t last_dump_check = 0;
        int64_t now = now_ms();
        if (now - last_dump_check > 500) {
            last_dump_check = now;
            if (access(VIBE_ROOT "/term_dump_req", F_OK) == 0) {
                unlink(VIBE_ROOT "/term_dump_req");
                for (int t = 0; t < MAX_TERMINALS; t++) {
                    Terminal* term = jsc_terminal_get_id(v->jsc, t);
                    if (!term) continue;
                    char dump_path[256];
                    snprintf(dump_path, sizeof(dump_path), VIBE_ROOT "/term_dump_%d.txt", t);
                    terminal_dump(term, dump_path);
                    if (t == 0) terminal_dump(term, VIBE_ROOT "/term_dump.txt");
                }
            }
        }
    }

    /* Testbed: render widget to PNG, triggered by testbed.json */
    {
        static int64_t last_tb_check = 0;
        int64_t now2 = now_ms();
        if (now2 - last_tb_check > 500) {
            last_tb_check = now2;
            if (access(VIBE_ROOT "/testbed.json", F_OK) == 0) {
                FILE* tf = fopen(VIBE_ROOT "/testbed.json", "r");
                if (tf) {
                    char tbuf[2048];
                    int tlen = fread(tbuf, 1, sizeof(tbuf) - 1, tf);
                    tbuf[tlen] = '\0';
                    fclose(tf);
                    unlink(VIBE_ROOT "/testbed.json");

                    char tb_spec[256] = {0}, tb_state[512] = {0}, tb_output[512] = {0};
                    #define TB_EXTRACT(key, dst) do { \
                        const char* _k = strstr(tbuf, "\"" key "\""); \
                        if (_k) { \
                            const char* _v = strchr(_k + strlen(key) + 2, '"'); \
                            if (_v) { _v++; const char* _e = strchr(_v, '"'); \
                                if (_e && (_e - _v) < (int)sizeof(dst)) { \
                                    memcpy(dst, _v, _e - _v); dst[_e - _v] = '\0'; \
                                } \
                            } \
                        } \
                    } while(0)
                    TB_EXTRACT("spec", tb_spec);
                    TB_EXTRACT("state", tb_state);
                    TB_EXTRACT("output", tb_output);
                    #undef TB_EXTRACT

                    if (!tb_output[0]) strcpy(tb_output, VIBE_ROOT "/testbed-output.png");

                    if (tb_spec[0]) {
                        LOGI("Testbed: rendering %s -> %s", tb_spec, tb_output);

                        if (tb_state[0]) {
                            char dst_path[512];
                            snprintf(dst_path, sizeof(dst_path), "%s%s.json", STATE_DIR, tb_spec);
                            FILE* sf = fopen(tb_state, "r");
                            if (sf) {
                                char sbuf[8192];
                                int slen = fread(sbuf, 1, sizeof(sbuf) - 1, sf);
                                sbuf[slen] = '\0';
                                fclose(sf);
                                FILE* df = fopen(dst_path, "w");
                                if (df) { fputs(sbuf, df); fclose(df); }
                            }
                        }

                        fb_clear(&v->fb, color_from_hex("#ffffff"));
                        if (jsc_has_widget(v->jsc, tb_spec)) {
                            jsc_reload_widget(v->jsc, tb_spec);
                        }
                        render_nav_widget(v, tb_spec);

                        /* Settle async-gated widgets (provider / permission /
                         * http): pump the same async deliverers the main loop
                         * uses and re-render until two consecutive quiet ticks,
                         * capped at ~3s. Without this the first frame is empty
                         * for anything behind an async API (e.g. the calendar
                         * permission + ContentResolver query). */
                        {
                            int quiet = 0;
                            for (int it = 0; it < 60 && quiet < 2; it++) {
                                usleep(50 * 1000);
                                int busy = 0;
                                if (jsc_check_timers(v->jsc)) busy = 1;
                                if (net_pump() > 0) busy = 1;
                                if (jni_bridge_pump() > 0) busy = 1;
                                fb_clear(&v->fb, color_from_hex("#ffffff"));
                                render_nav_widget(v, tb_spec);
                                quiet = busy ? 0 : (quiet + 1);
                            }
                        }

                        if (fb_save_png(&v->fb, tb_output) == 0) {
                            LOGI("Testbed: saved %s", tb_output);
                        } else {
                            LOGE("Testbed: failed to save %s", tb_output);
                        }

                        if (v->window_ready && app->window) {
                            if (jsc_layers_gpu_ready(v->jsc)) {
                                if (!jsc_layers_gpu_present_base(v->jsc)) {
                                    jsc_layers_gpu_detach(v->jsc);
                                    fb_present(&v->fb, app->window);
                                }
                            } else {
                                fb_present(&v->fb, app->window);
                            }
                        }
                    }
                }
            }
        }
    }

    /* Claude bridge: emit "claude_query" event when claude-query.json
     * appears. Mirrors testbed pattern. The JS-side service is responsible
     * for parsing args, dispatching to providers, and writing a reply file. */
    {
        static int64_t last_cq_check = 0;
        int64_t now3 = now_ms();
        if (now3 - last_cq_check > 100) {
            last_cq_check = now3;
            const char* cq_path = VIBE_ROOT "/claude-query.json";
            if (access(cq_path, F_OK) == 0) {
                FILE* qf = fopen(cq_path, "r");
                if (qf) {
                    /* Read whole file (cap at 64KB; query payloads are small). */
                    char* qbuf = (char*)malloc(65536);
                    if (qbuf) {
                        int qlen = (int)fread(qbuf, 1, 65535, qf);
                        qbuf[qlen] = '\0';
                        fclose(qf);
                        unlink(cq_path);
                        if (qlen > 0) {
                            jsc_emit(v->jsc, "claude_query", qbuf);
                            v->needs_render = 1;
                        }
                        free(qbuf);
                    } else {
                        fclose(qf);
                    }
                }
            }
        }
    }

    /* Check terminal PTY output */
    if (jsc_terminal_read(v->jsc) > 0) {
        v->needs_render = 1;
    }

    /* Check JS hot reload */
    if (hotreload_check(&v->hotreload)) {
        int changed_count = v->hotreload.changed_count;

        /* Rescan widget map once in case new files/dirs were added. */
        widget_rescan();

        /* If _stdlib.js is anywhere in the batch, a full JSC reload re-evaluates
         * stdlib + every widget, so it subsumes the individual reloads. */
        int stdlib_changed = 0;
        for (int c = 0; c < changed_count; c++) {
            const char* ch = v->hotreload.changed_files[c];
            const char* bn = strrchr(ch, '/');
            bn = bn ? bn + 1 : ch;
            if (strcmp(bn, "_stdlib.js") == 0 || strcmp(bn, "_runtime.js") == 0) { stdlib_changed = 1; break; }
        }

        if (!stdlib_changed) {
            /* Reload every changed widget/icon — NOT just the last one. A burst
             * of simultaneous saves reports many files; drop any and that widget
             * keeps running stale code on device. */
            for (int c = 0; c < changed_count; c++) {
                const char* changed = v->hotreload.changed_files[c];
                LOGI("Hot reload triggered: %s", changed);

                const char* basename = strrchr(changed, '/');
                basename = basename ? basename + 1 : changed;

                const char* spec = widget_path_to_spec(changed);
                int rc;
                if (spec) {
                    if (strcmp(basename, "icon.js") == 0) {
                        char icon_filename[512];
                        snprintf(icon_filename, sizeof(icon_filename), "%s.icon.js", spec);
                        rc = jsc_reload_widget(v->jsc, icon_filename);
                    } else {
                        char spec_filename[512];
                        snprintf(spec_filename, sizeof(spec_filename), "%s.js", spec);
                        rc = jsc_reload_widget(v->jsc, spec_filename);
                    }
                } else {
                    LOGI("Hot reload: no spec found for %s, skipping", changed);
                    rc = 0;
                }
                if (rc == -1) LOGE("Hot reload failed for: %s", changed);
            }
        } else {
            /* _stdlib.js changed — full JSC reload required */
            LOGI("Hot reload triggered: _stdlib.js (full reload)");
            NavEntry saved_nav[8];
            int saved_depth = jsc_nav_depth(v->jsc);
            for (int n = 0; n < saved_depth; n++) {
                jsc_nav_get_entry(v->jsc, n, &saved_nav[n]);
            }
            Terminal* saved_terms[MAX_TERMINALS];
            jsc_terminals_detach(v->jsc, saved_terms);

            for (int i = 0; i < v->boot_spec_count; i++) {
                jsc_call_destroy(v->jsc, v->boot_specs[i]);
            }
            jsc_destroy(v->jsc);
            v->jsc = jsc_init(&v->fb, &v->font, &v->input, &v->input_mgr, &v->kv);
            if (v->jsc) {
                /* Re-apply DPI scale: jsc_init resets stdlib FONT/PAD/GAP to
                 * unscaled base values, so without this everything shrinks on
                 * high-dpi displays after every _stdlib.js reload. */
                if (v->screen_dpi > 0) jsc_set_screen_dpi(v->jsc, v->screen_dpi);
                if (v->window_ready && app->window && !debug_force_software_layers())
                    jsc_layers_gpu_attach(v->jsc, app->window);
                jsc_terminals_attach(v->jsc, saved_terms);
                load_and_init_widgets(v);
                for (int n = 0; n < saved_depth; n++) {
                    jsc_nav_push_with_params(v->jsc, saved_nav[n].spec,
                                              saved_nav[n].params_hash,
                                              saved_nav[n].params_json);
                }
                if (saved_depth > 0) jsc_nav_clear(v->jsc);
                LOGI("Full reload complete, nav restored %d entries: %s",
                     saved_depth, saved_depth > 0 ? saved_nav[saved_depth - 1].spec : "(none)");
            } else {
                LOGE("Full reload: jsc_init failed!");
                for (int t = 0; t < MAX_TERMINALS; t++) {
                    if (saved_terms[t]) {
                        terminal_destroy(saved_terms[t]);
                        free(saved_terms[t]);
                    }
                }
            }
        }
        v->needs_render = 1;
    }

    /* Retained layers advance without waking JS. Do not normally impose a
     * 16ms clock:
     * this device is 90Hz, where a 60Hz timer produces alternating 11/22ms
     * presentation gaps. The GLES path's eglSwapInterval(1) is the display
     * clock for both direct and loader loops. debug.vibe.layer_fps is an
     * explicit low-FPS test mode: frames are skipped, but PRESENT still uses
     * absolute time and must therefore remain at the correct motion position. */
    if (jsc_layers_take_repaint(v->jsc)) v->needs_render = 1;
    if (!jsc_layers_gpu_ready(v->jsc) && jsc_layers_needs_frame(v->jsc)) {
        int debug_interval = debug_layer_frame_interval_ms();
        int64_t layer_now = now_ms();
        if (debug_interval == 0 || v->layer_last_frame_ms == 0 ||
            layer_now - v->layer_last_frame_ms >= debug_interval) {
            v->layer_frame_due = 1;
        }
    }

    return v->needs_render || v->layer_frame_due;
}

/*
 * Render + present + reset input.
 */
static void vibe_render(struct android_app* app) {
    VibeApp* v = (VibeApp*)app->userData;
    if (!v || !v->jsc) return;

    jni_bridge_lock_input();
    int64_t frame_now = now_ms();
    if (v->layer_frame_due && !v->needs_render) {
        if (jsc_layers_gpu_ready(v->jsc)) {
            if (!jsc_layers_gpu_animate_and_present(v->jsc, frame_now)) {
                jsc_layers_gpu_detach(v->jsc);
                jsc_layers_animate_and_composite(v->jsc, frame_now);
            }
        } else {
            jsc_layers_animate_and_composite(v->jsc, frame_now);
        }
    } else {
        if (!jsc_layers_gpu_ready(v->jsc)) jsc_layers_restore_base(v->jsc);
        render_all_widgets(v);
        if (jsc_layers_gpu_ready(v->jsc)) {
            if (!jsc_layers_gpu_capture_and_present(v->jsc, frame_now)) {
                jsc_layers_gpu_detach(v->jsc);
                jsc_layers_capture_and_composite(v->jsc, frame_now);
            }
        } else {
            jsc_layers_capture_and_composite(v->jsc, frame_now);
        }
    }
    if (!jsc_layers_gpu_ready(v->jsc) && v->fb.dirty && v->window_ready && app->window) {
        fb_present(&v->fb, app->window);
    }
    input_reset_event(&v->input);
    v->needs_render = 0;
    v->layer_frame_due = 0;
    v->layer_last_frame_ms = frame_now;
    jni_bridge_unlock_input();
}

/* BACK/ESCAPE BY DEFAULT. A widget claims this event only to KEEP the screen --
 * close its own menu, leave a sub-view, blur a field. Unclaimed, it belongs to
 * the nav stack. Whether this dispatch was a Back, whether anything claimed it
 * and whether user focus absorbs it is the kernel's decision
 * (lib/_runtime.js back(), shared with the QuickJS engine); popping is ours.
 * At the root the pop is a no-op, which is the intended "go home".
 * See docs/input-event-system.md, "Back / Escape: opt-out". */
static int apply_default_back(VibeApp* vibe) {
    if (!vibe || !vibe->jsc) return 0;
    if (vibe->input.back_consumed) return 0;
    int d = jsc_kernel_back(vibe->jsc);
    if (d == 0) return 0;
    LOGI("default_back: hit=%s key=%s decision=%s",
         vibe->input.hit ? vibe->input.hit : "-",
         vibe->input.key ? vibe->input.key : "-",
         d == 2 ? "blur" : "pop");
    if (d == 2) { vibe->input.back_consumed = 1; return 1; }
    if (!jsc_nav_back(vibe->jsc)) return 0;
    vibe->input.back_consumed = 1;
    return 1;
}

static int dispatch_input_to_on_input_widgets(VibeApp* vibe, int default_needs_render) {
    if (!vibe || !vibe->jsc) return default_needs_render;

    jsc_begin_input_frame(vibe->jsc);

    int handled = 0;
    int needs_render = 0;
    NavEntry nav_entry;

    if (jsc_nav_top_entry(vibe->jsc, &nav_entry)) {
        char wid[256];
        if (!ensure_nav_widget_entry_loaded(vibe, &nav_entry, wid)) {
            return default_needs_render;
        }
        /* A key addressed to a focused child does not stop at the nav top on
         * the way down: the nav top runs BEFORE the children it renders, so
         * leaving it in the path lets the terminal swallow every character
         * meant for the inline widget the user is typing into. It still gets
         * the event by bubbling if the child declines. */
        int skip_top = jsc_kernel_skip_top(vibe->jsc);
        if (jsc_widget_has_on_input(vibe->jsc, wid) && !skip_top) {
            handled = 1;
            if (jsc_call_on_input(vibe->jsc, wid) > 0) needs_render = 1;
        }
        /* An event addressed to a child is only reachable from the render pass
         * (children are dispatched by env.render), so it needs a frame even
         * when the nav top asked for none. Otherwise a child owning the
         * finger silently missed the event whenever its parent declined. */
        if (jsc_kernel_need_frame(vibe->jsc)) {
            needs_render = 1;
            handled = 1;
        }
    } else {
        int rw = vibe->fb.w ? vibe->fb.w : DEFAULT_SCREEN_W;
        int rh = vibe->fb.h ? vibe->fb.h : DEFAULT_SCREEN_H;
        for (int i = 0; i < vibe->boot_spec_count; i++) {
            const char* spec = vibe->boot_specs[i];
            if (!jsc_has_widget(vibe->jsc, spec)) continue;
            if (!jsc_widget_has_on_input(vibe->jsc, spec)) continue;
            jsc_set_rect(vibe->jsc, spec, 0, 0, rw, rh);
            handled = 1;
            if (jsc_call_on_input(vibe->jsc, spec) > 0) needs_render = 1;
        }
    }

    /* Runs for the unconverted path too (handled == 0): a widget with no
     * onInput can no longer pop for itself, since handleBack() stopped calling
     * env.back(). Before the render, not after -- popping afterwards would
     * paint the screen we are leaving and cost a whole extra e-ink refresh. */
    if (apply_default_back(vibe)) {
        vibe->needs_render = 1;
        needs_render = 1;
        default_needs_render = 1;
    }

    if (!handled) return default_needs_render;

    if (jsc_check_nav(vibe->jsc)) needs_render = 1;
    /* Deliberately NOT resetting the input here. This runs between the
     * nav-stack widget's onInput and the render pass, and the render pass is
     * where embedded children are discovered -- clearing here leaves
     * env.render's child dispatch with an empty pulse, so a converted host
     * blinds every child it renders. vibe_render() already resets after the
     * frame is presented, which is the correct point. Exactly-once delivery is
     * enforced per child by the consume guard in jsc_bridge.
     * See docs/input-event-system.md, step 3.5. */
    return needs_render;
}

static void update_render_after_input(VibeApp* vibe, int default_needs_render) {
    if (dispatch_input_to_on_input_widgets(vibe, default_needs_render)) {
        vibe->needs_render = 1;
    }
    /* The next dispatch pulse starts where this one's text ends. Children
     * rendered later in this pulse keep the current *_start (see input.h). */
    vibe->input.event_text_next_start = vibe->input.text_len;
    vibe->input.event_raw_text_next_start = vibe->input.raw_text_len;
}

static void vibe_handle_cmd(struct android_app* app, int32_t cmd) {
    VibeApp* vibe = (VibeApp*)app->userData;
    if (!vibe) return;

    switch (cmd) {
        case APP_CMD_INIT_WINDOW:
            if (app->window) {
                int pw = ANativeWindow_getWidth(app->window);
                int ph = ANativeWindow_getHeight(app->window);
                vibe->window_w = pw;
                vibe->window_h = ph;
                LOGI("Window initialized: %dx%d (was fb=%dx%d)",
                     pw, ph, vibe->fb.w, vibe->fb.h);
                ANativeWindow_setBuffersGeometry(app->window, pw, ph,
                                                  WINDOW_FORMAT_RGBA_8888);
                /* Resize the framebuffer to match physical surface */
                if (fb_resize(&vibe->fb, pw, ph) == 0) {
                    /* Push display density to JSC so env.scale is meaningful */
                    int dpi = app->config ? AConfiguration_getDensity(app->config) : 0;
                    if (dpi == ACONFIGURATION_DENSITY_DEFAULT || dpi == ACONFIGURATION_DENSITY_NONE || dpi <= 0) {
                        dpi = 160;
                    }
                    LOGI("Display: %dx%d @ %ddpi (scale=%.2f)", pw, ph, dpi, dpi / 160.0);
                    vibe->screen_dpi = dpi;
                    jsc_set_screen_dpi(vibe->jsc, dpi);
                    if (debug_force_software_layers()) {
                        jsc_layers_gpu_detach(vibe->jsc);
                        LOGI("Layer backend: forced software compositor");
                    } else {
                        jsc_layers_gpu_attach(vibe->jsc, app->window);
                    }

                    /* Update boot widget rects to fill new surface */
                    for (int i = 0; i < vibe->boot_spec_count; i++) {
                        jsc_set_rect(vibe->jsc, vibe->boot_specs[i], 0, 0, pw, ph);
                    }
                }
                vibe->window_ready = 1;
                vibe->needs_render = 1;
            }
            break;

        case APP_CMD_TERM_WINDOW:
            LOGI("Window terminated");
            jsc_layers_gpu_detach(vibe->jsc);
            vibe->window_ready = 0;
            break;

        case APP_CMD_GAINED_FOCUS:
            LOGI("Gained focus");
            if (app->window) {
                vibe->window_ready = 1;
                vibe->needs_render = 1;
            }
            break;

        case APP_CMD_RESUME:
            LOGI("Resumed");
            if (app->window) {
                vibe->window_ready = 1;
                vibe->needs_render = 1;
            }
            break;

        case APP_CMD_DESTROY:
            LOGI("App destroy");
            vibe->running = 0;
            break;
    }
}

static int32_t vibe_handle_input(struct android_app* app, AInputEvent* event) {
    VibeApp* vibe = (VibeApp*)app->userData;
    if (!vibe) return 0;

    int32_t type = AInputEvent_getType(event);

    if (type == AINPUT_EVENT_TYPE_KEY) {
        int32_t keycode = AKeyEvent_getKeyCode(event);
        /* Volume keys: forward to JS (so widgets like Camera can use them as a
         * shutter via env.input.key === "VolumeUp"/"VolumeDown") but return 0
         * so the framework still adjusts the system media volume. No other
         * widget listens for those key names, so this is transparent elsewhere. */
        if (keycode == AKEYCODE_VOLUME_UP || keycode == AKEYCODE_VOLUME_DOWN ||
            keycode == AKEYCODE_VOLUME_MUTE) {
            if (AKeyEvent_getRepeatCount(event) == 0 &&
                AKeyEvent_getAction(event) == AKEY_EVENT_ACTION_DOWN) {
                input_handle_key(&vibe->input, keycode, AKeyEvent_getScanCode(event),
                                 AKeyEvent_getAction(event), AKeyEvent_getMetaState(event));
                update_render_after_input(vibe, 1);
            }
            return 0;
        }
        int32_t scancode = AKeyEvent_getScanCode(event);
        int32_t action = AKeyEvent_getAction(event);
        int32_t repeat = AKeyEvent_getRepeatCount(event);
        int32_t meta = AKeyEvent_getMetaState(event);
        /* input_handle_key() intentionally ignores ACTION_UP. Do not dispatch
         * after that no-op: DOWN and UP can both arrive before the render loop
         * clears the pulse, so dispatching UP would replay the DOWN event
         * against state already changed by its first delivery. A claimed Back
         * could close a sub-view on DOWN, then pop the screen on UP. */
        if (repeat == 0 && action == AKEY_EVENT_ACTION_DOWN) {
            input_handle_key(&vibe->input, keycode, scancode, action, meta);
            update_render_after_input(vibe, 1);
        }
        return 1;
    }

    if (type == AINPUT_EVENT_TYPE_MOTION) {
        int32_t action = AMotionEvent_getAction(event) & AMOTION_EVENT_ACTION_MASK;
        float x = AMotionEvent_getX(event, 0);
        float y = AMotionEvent_getY(event, 0);
        /* Keep the hardware clock and the last coalesced sample with the drag.
         * The compositor resamples these at display time; using callback
         * arrival time would turn input-thread jitter into visible motion. */
        int64_t event_time_ms = AMotionEvent_getEventTime(event) / 1000000;
        int prev_x = (int)x;
        int prev_y = (int)y;
        int64_t prev_time_ms = event_time_ms;
        size_t history_size = AMotionEvent_getHistorySize(event);
        if (action != AMOTION_EVENT_ACTION_DOWN && history_size > 0) {
            size_t hi = history_size - 1;
            prev_x = (int)AMotionEvent_getHistoricalX(event, 0, hi);
            prev_y = (int)AMotionEvent_getHistoricalY(event, 0, hi);
            prev_time_ms = AMotionEvent_getHistoricalEventTime(event, hi) / 1000000;
        } else if (action != AMOTION_EVENT_ACTION_DOWN && vibe->input.drag.time_ms > 0) {
            prev_x = vibe->input.drag.x;
            prev_y = vibe->input.drag.y;
            prev_time_ms = vibe->input.drag.time_ms;
        }
        vibe->input.drag.prev_x = prev_x;
        vibe->input.drag.prev_y = prev_y;
        vibe->input.drag.prev_time_ms = prev_time_ms;
        vibe->input.drag.x = (int)x;
        vibe->input.drag.y = (int)y;
        vibe->input.drag.time_ms = event_time_ms;
        /* Hit zones commit on UP. Re-arming there also means a hide during the
         * DOWN press-feedback frame cannot suppress the destination widget. */
        if (action == AMOTION_EVENT_ACTION_UP) {
            jni_bridge_rearm_keyboard();
        }
        input_handle_touch(&vibe->input, &vibe->input_mgr, action, x, y);
        int default_needs_render = 0;
        if (action == AMOTION_EVENT_ACTION_DOWN || action == AMOTION_EVENT_ACTION_UP ||
            action == AMOTION_EVENT_ACTION_CANCEL) {
            default_needs_render = 1;
        }
        if (action == AMOTION_EVENT_ACTION_MOVE && (vibe->input.drag.active || vibe->input.touch.active)) {
            default_needs_render = 1;
        }
        if (default_needs_render) update_render_after_input(vibe, default_needs_render);
        return 1;
    }

    return 0;
}

/* --- Exported API for loader --- */

static VibeAPI g_api = {
    .startup      = vibe_startup,
    .tick         = vibe_tick,
    .render       = vibe_render,
    .handle_cmd   = vibe_handle_cmd,
    .handle_input = vibe_handle_input,
    .shutdown     = vibe_shutdown,
};

__attribute__((visibility("default"), used))
VibeAPI* vibe_get_api(void) {
    return &g_api;
}

/* --- Direct build: android_main (used when not going through loader) --- */

void android_main(struct android_app* app) {
    vibe_startup(app, 0);
    VibeApp* v = (VibeApp*)app->userData;
    if (!v) return;

    app->onAppCmd = vibe_handle_cmd;
    app->onInputEvent = vibe_handle_input;

    LOGI("Entering main loop");

    while (v->running) {
        int events;
        struct android_poll_source* source;

        /* EGL swap is already vsynced. Poll immediately while C owns live
         * animation, then let eglSwapBuffers pace at the panel's native rate
         * (90Hz on the current LCD). Idle/event-driven screens keep the bounded
         * wait. The loader loop already carries the previous tick's render
         * result and therefore has the same behavior. */
        int poll_ms = (v->needs_render || v->layer_frame_due ||
                       (!jsc_layers_gpu_ready(v->jsc) &&
                        jsc_layers_needs_frame(v->jsc))) ? 0 : 16;
        while (ALooper_pollOnce(poll_ms, NULL, &events, (void**)&source) >= 0) {
            if (source) {
                source->process(app, source);
            }
            if (app->destroyRequested) {
                v->running = 0;
                break;
            }
        }

        if (!v->running) break;

        vibe_tick(app);

        if ((v->needs_render || v->layer_frame_due) && v->window_ready && app->window) {
            vibe_render(app);
        }
    }

    vibe_shutdown(app, 0);
}
