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

#include "vibe_api.h"
#include "renderer.h"
#include "font.h"
#include "input.h"
#include "widget.h"
#include "hotreload.h"
#include "jsc_bridge.h"
#include "haptics.h"
#include "net.h"
#include "radio.h"
#include "intent.h"
#include "location.h"
#include "paths.h"
#include "webview.h"
#include "jni_bridge.h"

#define TAG "VibeOS"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

static volatile sig_atomic_t g_dump_requested = 0;
static void sigusr1_handler(int sig) { (void)sig; g_dump_requested = 1; }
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

    /* === Reload state (used during .so hot reload transition) === */
    char saved_nav[8][256];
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

} VibeApp;

/* --- Helpers --- */

static int64_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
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
    int y_offset = 0;

    for (int i = 0; i < vibe->boot_spec_count; i++) {
        WidgetSpec ws;
        if (widget_parse_spec(vibe->boot_specs[i], &ws) != 0) {
            LOGE("Failed to parse spec: %s", vibe->boot_specs[i]);
            continue;
        }

        char* js = widget_load_js(ws.filename);
        if (!js) {
            LOGE("Failed to load JS for: %s", ws.filename);
            continue;
        }

        if (jsc_load_widget(vibe->jsc, ws.filename, js) < 0) {
            LOGE("Failed to load widget: %s", ws.filename);
            free(js);
            continue;
        }
        free(js);

        int h = widget_size_to_height(ws.size);
        int max_h = (vibe->window_h ? vibe->window_h : SCREEN_H) - y_offset;
        if (max_h <= 0) break;
        if (h > max_h) h = max_h;
        jsc_set_rect(vibe->jsc, ws.filename, 0, y_offset, SCREEN_W, h);
        jsc_call_init(vibe->jsc, ws.filename);
        y_offset += h;
    }
}

static void render_nav_widget(VibeApp* vibe, const char* spec) {
    if (!jsc_has_widget(vibe->jsc, spec)) {
        char* js = widget_load_js(spec);
        if (js) {
            jsc_load_widget(vibe->jsc, spec, js);
            free(js);
        }
    }
    int rw = vibe->window_w ? vibe->window_w : SCREEN_W;
    int rh = vibe->window_h ? vibe->window_h : SCREEN_H;
    jsc_set_rect(vibe->jsc, spec, 0, 0, rw, rh);
    jsc_call_render(vibe->jsc, spec);
}

static void render_all_widgets(VibeApp* vibe) {
    input_clear_hit_zones(&vibe->input_mgr);

    const char* nav = jsc_nav_top(vibe->jsc);
    if (nav) {
        render_nav_widget(vibe, nav);
    } else {
        int y_offset = 0;
        for (int i = 0; i < vibe->boot_spec_count; i++) {
            WidgetSpec ws;
            if (widget_parse_spec(vibe->boot_specs[i], &ws) != 0) continue;

            int h = widget_size_to_height(ws.size);
            int rw = vibe->window_w ? vibe->window_w : SCREEN_W;
            int rh = vibe->window_h ? vibe->window_h : SCREEN_H;
            int max_h = rh - y_offset;
            if (max_h <= 0) break;
            if (h > max_h) h = max_h;

            if (!jsc_has_widget(vibe->jsc, ws.filename)) {
                char* js = widget_load_js(ws.filename);
                if (js) {
                    jsc_load_widget(vibe->jsc, ws.filename, js);
                    free(js);
                    jsc_set_rect(vibe->jsc, ws.filename, 0, y_offset, rw, h);
                }
            }
            jsc_call_render(vibe->jsc, ws.filename);
            y_offset += h;
        }
    }

    vibe->fb.dirty = 1;
}

/* --- API functions (called by loader or by android_main) --- */

/*
 * Allocate + init VibeApp, or re-init after hot reload.
 * reload=0: first boot. reload=1: .so was swapped.
 */
static void vibe_startup(struct android_app* app, int reload) {
    VibeApp* v;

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
    haptics_init(app);
    net_init(app);
    radio_init(app);
    intent_init(app);
    location_init(app);
    jni_bridge_init(app);
    webview_init(app);
    webview_set_app(app);

    if (!reload) {
        /* Font only on first boot (pure data, survives reload) */
        if (font_init(&v->font, NULL) != 0) {
            LOGE("Font init failed, continuing anyway");
        }
    }

    /* JSC bridge — always recreated (has function pointers into .so) */
    v->jsc = jsc_init(&v->fb, &v->font, &v->input, &v->input_mgr);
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

    /* Hot reload watcher for JS widgets */
    hotreload_init(&v->hotreload, APPS_DIR);

    /* Load boot spec and widgets */
    if (load_boot_spec(v) == 0) {
        load_and_init_widgets(v);
    }

    /* Restore nav stack after reload */
    if (reload && v->saved_nav_depth > 0) {
        jsc_nav_push(v->jsc, v->saved_nav[0]);
        jsc_nav_clear(v->jsc);
        LOGI("Hot reload: nav restored: %s", v->saved_nav[0]);
        v->saved_nav_depth = 0;
    }

    if (!reload) {
        /* Check intent for --es navigate "spec" */
        JNIEnv* env;
        (*app->activity->vm)->AttachCurrentThread(app->activity->vm, &env, NULL);
        jclass cls = (*env)->GetObjectClass(env, app->activity->clazz);
        jmethodID getIntent = (*env)->GetMethodID(env, cls, "getIntent",
            "()Landroid/content/Intent;");
        jobject intent_obj = (*env)->CallObjectMethod(env, app->activity->clazz, getIntent);
        jclass intentCls = (*env)->GetObjectClass(env, intent_obj);
        jmethodID getExtra = (*env)->GetMethodID(env, intentCls, "getStringExtra",
            "(Ljava/lang/String;)Ljava/lang/String;");
        jstring key = (*env)->NewStringUTF(env, "navigate");
        jstring val = (jstring)(*env)->CallObjectMethod(env, intent_obj, getExtra, key);
        if (val) {
            const char* spec = (*env)->GetStringUTFChars(env, val, NULL);
            LOGI("Intent navigate: %s", spec);
            jsc_nav_push(v->jsc, spec);
            (*env)->ReleaseStringUTFChars(env, val, spec);
        }
        (*env)->DeleteLocalRef(env, key);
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

        /* Save nav stack */
        v->saved_nav_depth = 0;
        const char* nav = jsc_nav_top(v->jsc);
        if (nav) {
            strncpy(v->saved_nav[0], nav, 255);
            v->saved_nav[0][255] = '\0';
            v->saved_nav_depth = 1;
        }

        /* Detach terminals so PTY fds survive */
        jsc_terminals_detach(v->jsc, v->saved_terms);

        /* Destroy boot widgets */
        for (int i = 0; i < v->boot_spec_count; i++) {
            WidgetSpec ws;
            if (widget_parse_spec(v->boot_specs[i], &ws) == 0) {
                jsc_call_destroy(v->jsc, ws.filename);
            }
        }

        /* Flush state + destroy JSC (can't survive dlclose — has fn ptrs) */
        jsc_flush_state(v->jsc);
        jsc_destroy(v->jsc);
        v->jsc = NULL;

        /* Destroy hot reload watcher (re-created on startup) */
        hotreload_destroy(&v->hotreload);

        /* JNI subsystem statics live in the .so being unloaded.
         * Call destroy to clean up Java-side resources.
         * They'll be re-inited in the new .so's startup(). */
        net_destroy();
        radio_destroy();
        haptics_destroy();
        intent_destroy();
        location_destroy();
        jni_bridge_destroy();
        webview_destroy();

        /* Reset signal handler (old handler points into .so being unloaded) */
        signal(SIGUSR1, SIG_DFL);

        /* VibeApp stays allocated — fb, font, input, boot_specs all survive */
    } else {
        LOGI("Shutdown (full exit)");

        for (int i = 0; i < v->boot_spec_count; i++) {
            WidgetSpec ws;
            if (widget_parse_spec(v->boot_specs[i], &ws) == 0) {
                jsc_call_destroy(v->jsc, ws.filename);
            }
        }
        jsc_destroy(v->jsc);
        hotreload_destroy(&v->hotreload);
        net_destroy();
        radio_destroy();
        haptics_destroy();
        intent_destroy();
        location_destroy();
        jni_bridge_destroy();
        font_destroy(&v->font);
        free(v);
        app->userData = NULL;
    }
}

/*
 * One tick of the main loop: timers, HTTP pump, hot reload, testbed, etc.
 * Returns the needs_render flag.
 */
static int vibe_tick(struct android_app* app) {
    VibeApp* v = (VibeApp*)app->userData;
    if (!v || !v->jsc) return 0;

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
                    if (term) { terminal_dump(term, VIBE_ROOT "/term_dump.txt"); break; }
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

                        if (fb_save_png(&v->fb, tb_output) == 0) {
                            LOGI("Testbed: saved %s", tb_output);
                        } else {
                            LOGE("Testbed: failed to save %s", tb_output);
                        }

                        if (v->window_ready && app->window) {
                            fb_present(&v->fb, app->window);
                        }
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
        LOGI("Hot reload triggered: %s", v->hotreload.changed_file);
        int rc = jsc_reload_widget(v->jsc, v->hotreload.changed_file);
        if (rc == -1) {
            LOGE("Hot reload failed for: %s", v->hotreload.changed_file);
        } else if (rc == -2) {
            /* _stdlib.js changed — full JSC reload required */
            LOGI("stdlib changed, full reload");
            char saved_nav[8][256];
            int saved_depth = 0;
            const char* nav = jsc_nav_top(v->jsc);
            if (nav) {
                strncpy(saved_nav[0], nav, 255);
                saved_nav[0][255] = '\0';
                saved_depth = 1;
            }
            Terminal* saved_terms[MAX_TERMINALS];
            jsc_terminals_detach(v->jsc, saved_terms);

            for (int i = 0; i < v->boot_spec_count; i++) {
                WidgetSpec ws;
                if (widget_parse_spec(v->boot_specs[i], &ws) == 0) {
                    jsc_call_destroy(v->jsc, ws.filename);
                }
            }
            jsc_destroy(v->jsc);
            v->jsc = jsc_init(&v->fb, &v->font, &v->input, &v->input_mgr);
            if (v->jsc) {
                jsc_terminals_attach(v->jsc, saved_terms);
                load_and_init_widgets(v);
                if (saved_depth > 0) {
                    jsc_nav_push(v->jsc, saved_nav[0]);
                    jsc_nav_clear(v->jsc);
                }
                LOGI("Full reload complete, nav restored: %s",
                     saved_depth > 0 ? saved_nav[0] : "(none)");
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

    return v->needs_render;
}

/*
 * Render + present + reset input.
 */
static void vibe_render(struct android_app* app) {
    VibeApp* v = (VibeApp*)app->userData;
    if (!v || !v->jsc) return;

    render_all_widgets(v);
    if (v->window_ready && app->window) {
        fb_present(&v->fb, app->window);
    }
    input_reset_event(&v->input);
    v->needs_render = 0;
}

static void vibe_handle_cmd(struct android_app* app, int32_t cmd) {
    VibeApp* vibe = (VibeApp*)app->userData;
    if (!vibe) return;

    switch (cmd) {
        case APP_CMD_INIT_WINDOW:
            if (app->window) {
                vibe->window_w = ANativeWindow_getWidth(app->window);
                vibe->window_h = ANativeWindow_getHeight(app->window);
                if (vibe->window_w > SCREEN_W) vibe->window_w = SCREEN_W;
                if (vibe->window_h > SCREEN_H) vibe->window_h = SCREEN_H;
                LOGI("Window initialized: %dx%d (fb=%dx%d)",
                     vibe->window_w, vibe->window_h, SCREEN_W, SCREEN_H);
                ANativeWindow_setBuffersGeometry(app->window, SCREEN_W, SCREEN_H,
                                                  WINDOW_FORMAT_RGBA_8888);
                vibe->window_ready = 1;
                vibe->needs_render = 1;
            }
            break;

        case APP_CMD_TERM_WINDOW:
            LOGI("Window terminated");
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
        int32_t action = AKeyEvent_getAction(event);
        int32_t repeat = AKeyEvent_getRepeatCount(event);
        int32_t meta = AKeyEvent_getMetaState(event);
        if (repeat == 0) {
            input_handle_key(&vibe->input, keycode, action, meta);
            vibe->needs_render = 1;
        }
        return 1;
    }

    if (type == AINPUT_EVENT_TYPE_MOTION) {
        int32_t action = AMotionEvent_getAction(event) & AMOTION_EVENT_ACTION_MASK;
        float x = AMotionEvent_getX(event, 0);
        float y = AMotionEvent_getY(event, 0);
        input_handle_touch(&vibe->input, &vibe->input_mgr, action, x, y);
        if (action == AMOTION_EVENT_ACTION_DOWN || action == AMOTION_EVENT_ACTION_UP) {
            vibe->needs_render = 1;
        }
        if (action == AMOTION_EVENT_ACTION_MOVE && (vibe->input.drag.active || vibe->input.touch.active)) {
            vibe->needs_render = 1;
        }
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

        while (ALooper_pollOnce(v->needs_render ? 0 : 16, NULL, &events, (void**)&source) >= 0) {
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

        if (v->needs_render && v->window_ready && app->window) {
            vibe_render(app);
        }
    }

    vibe_shutdown(app, 0);
}
