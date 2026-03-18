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

#define TAG "VibeOS"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

static volatile sig_atomic_t g_dump_requested = 0;
static void sigusr1_handler(int sig) { (void)sig; g_dump_requested = 1; }
#define MAX_BOOT_WIDGETS 16

typedef struct {
    struct android_app* app;
    int running;
    int window_ready;

    FrameBuffer fb;
    FontRenderer font;
    InputState input;
    InputManager input_mgr;
    HotReloader hotreload;
    JSCBridge* jsc;

    char boot_specs[MAX_BOOT_WIDGETS][256];
    int boot_spec_count;
    int needs_render;
    int window_w;   /* actual window dimensions (may differ from SCREEN_W/H) */
    int window_h;
} VibeApp;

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
        /* Trim newline */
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
    /* Load JS if not already in memory (icon render may have loaded it) */
    if (!jsc_has_widget(vibe->jsc, spec)) {
        char* js = widget_load_js(spec);
        if (js) {
            jsc_load_widget(vibe->jsc, spec, js);
            free(js);
        }
    }
    /* jsc_call_render auto-inits if widget has init() but hasn't been inited */
    int rw = vibe->window_w ? vibe->window_w : SCREEN_W;
    int rh = vibe->window_h ? vibe->window_h : SCREEN_H;
    jsc_set_rect(vibe->jsc, spec, 0, 0, rw, rh);
    jsc_call_render(vibe->jsc, spec);
}

static void render_all_widgets(VibeApp* vibe) {
    input_clear_hit_zones(&vibe->input_mgr);

    const char* nav = jsc_nav_top(vibe->jsc);
    if (nav) {
        /* Render navigated full-screen widget */
        render_nav_widget(vibe, nav);
    } else {
        /* Render boot widgets */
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

            /* Reload from disk if evicted by hot reload */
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

static void handle_cmd(struct android_app* app, int32_t cmd) {
    VibeApp* vibe = (VibeApp*)app->userData;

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

static int32_t handle_input(struct android_app* app, AInputEvent* event) {
    VibeApp* vibe = (VibeApp*)app->userData;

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
        /* Re-render during drag or hold detection */
        if (action == AMOTION_EVENT_ACTION_MOVE && (vibe->input.drag.active || vibe->input.touch.active)) {
            vibe->needs_render = 1;
        }
        return 1;
    }

    return 0;
}

void android_main(struct android_app* app) {
    VibeApp* v = (VibeApp*)calloc(1, sizeof(VibeApp));
    if (!v) {
        LOGE("Failed to allocate VibeApp");
        return;
    }

    v->app = app;
    v->running = 1;
    app->userData = v;
    app->onAppCmd = handle_cmd;
    app->onInputEvent = handle_input;

    LOGI("VibeApp allocated (%zu bytes)", sizeof(VibeApp));

    /* Register SIGUSR1 for terminal dump */
    signal(SIGUSR1, sigusr1_handler);

    /* Init haptics and networking */
    haptics_init(app);
    net_init(app);
    radio_init(app);
    intent_init(app);
    location_init(app);

    /* Init font */
    if (font_init(&v->font, NULL) != 0) {
        LOGE("Font init failed, continuing anyway");
    }

    /* Init JSC bridge */
    v->jsc = jsc_init(&v->fb, &v->font, &v->input, &v->input_mgr);
    if (!v->jsc) {
        LOGE("JSC init failed!");
        free(v);
        return;
    }

    /* Init hot reload watcher */
    hotreload_init(&v->hotreload, APPS_DIR);

    /* Load boot spec and widgets */
    if (load_boot_spec(v) == 0) {
        load_and_init_widgets(v);
    }

    /* Check intent for --es navigate "spec" */
    {
        JNIEnv* env;
        (*app->activity->vm)->AttachCurrentThread(app->activity->vm, &env, NULL);
        jclass cls = (*env)->GetObjectClass(env, app->activity->clazz);
        jmethodID getIntent = (*env)->GetMethodID(env, cls, "getIntent", "()Landroid/content/Intent;");
        jobject intent = (*env)->CallObjectMethod(env, app->activity->clazz, getIntent);
        jclass intentCls = (*env)->GetObjectClass(env, intent);
        jmethodID getExtra = (*env)->GetMethodID(env, intentCls, "getStringExtra",
            "(Ljava/lang/String;)Ljava/lang/String;");
        jstring key = (*env)->NewStringUTF(env, "navigate");
        jstring val = (jstring)(*env)->CallObjectMethod(env, intent, getExtra, key);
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

    LOGI("Entering main loop");

    while (v->running) {
        int events;
        struct android_poll_source* source;

        /* Process all pending events, wait up to 16ms */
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

                        /* Parse spec, state, output from JSON (simple extraction) */
                        char tb_spec[256] = {0}, tb_state[512] = {0}, tb_output[512] = {0};
                        /* Helper: extract "key":"value" from JSON */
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

                            /* Copy custom state file to widget state dir if provided */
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

                            /* Clear, reload (to pick up new state), render full-screen */
                            fb_clear(&v->fb, color_from_hex("#ffffff"));
                            if (jsc_has_widget(v->jsc, tb_spec)) {
                                /* Force reload to pick up new state file */
                                jsc_reload_widget(v->jsc, tb_spec);
                            }
                            render_nav_widget(v, tb_spec);

                            /* Save PNG */
                            if (fb_save_png(&v->fb, tb_output) == 0) {
                                LOGI("Testbed: saved %s", tb_output);
                            } else {
                                LOGE("Testbed: failed to save %s", tb_output);
                            }

                            /* Also present to screen */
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

        /* Check hot reload */
        if (hotreload_check(&v->hotreload)) {
            LOGI("Hot reload triggered: %s", v->hotreload.changed_file);
            int rc = jsc_reload_widget(v->jsc, v->hotreload.changed_file);
            if (rc == -1) {
                LOGE("Hot reload failed for: %s", v->hotreload.changed_file);
            } else if (rc == -2) {
                /* _stdlib.js changed — full reload required */
                LOGI("stdlib changed, full reload");
                /* Save nav stack */
                char saved_nav[8][256];
                int saved_depth = 0;
                const char* nav = jsc_nav_top(v->jsc);
                /* Copy nav stack from bridge internals isn't exposed,
                   but we can save current nav target and restore */
                if (nav) {
                    strncpy(saved_nav[0], nav, 255);
                    saved_nav[0][255] = '\0';
                    saved_depth = 1;
                }
                /* Detach terminals so they survive destroy */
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
                    /* Reattach terminals */
                    jsc_terminals_attach(v->jsc, saved_terms);
                    load_and_init_widgets(v);
                    /* Restore nav stack */
                    if (saved_depth > 0) {
                        jsc_nav_push(v->jsc, saved_nav[0]);
                        jsc_nav_clear(v->jsc);
                    }
                    LOGI("Full reload complete, nav restored: %s",
                         saved_depth > 0 ? saved_nav[0] : "(none)");
                } else {
                    LOGE("Full reload: jsc_init failed!");
                    /* Init failed, clean up terminals */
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

        /* Render if needed */
        if (v->needs_render && v->window_ready && app->window) {
            render_all_widgets(v);
            fb_present(&v->fb, app->window);
            input_reset_event(&v->input);
            v->needs_render = 0;
        }
    }

    /* Cleanup */
    LOGI("Shutting down");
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
    font_destroy(&v->font);
    free(v);
}
