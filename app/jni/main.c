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

    /* Last launcher-alias spec we deep-linked to (see read_intent_spec). Lets
     * us re-read the intent on resume for the singleTask warm-launch case
     * without re-navigating on ordinary resumes. Empty = none consumed yet. */
    char last_intent_spec[256];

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
    }
}

static void render_nav_widget_entry(VibeApp* vibe, const NavEntry* entry) {
    const char* spec = entry->spec;
    char wid[256];

    if (entry->params_hash[0]) {
        snprintf(wid, sizeof(wid), "%s/%s", spec, entry->params_hash);
    } else {
        strncpy(wid, spec, 255);
        wid[255] = '\0';
    }

    if (!jsc_has_widget(vibe->jsc, wid)) {
        char* js = widget_load_js(spec);
        if (js) {
            if (entry->params_json[0]) {
                jsc_load_widget_with_params(vibe->jsc, spec, js, entry->params_json);
            } else {
                jsc_load_widget(vibe->jsc, spec, js);
            }
            free(js);
        }
    }
    int rw = vibe->fb.w ? vibe->fb.w : DEFAULT_SCREEN_W;
    int rh = vibe->fb.h ? vibe->fb.h : DEFAULT_SCREEN_H;
    jsc_set_rect(vibe->jsc, wid, 0, 0, rw, rh);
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

    NavEntry nav_entry;
    if (jsc_nav_top_entry(vibe->jsc, &nav_entry)) {
        render_nav_widget_entry(vibe, &nav_entry);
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

    vibe->fb.dirty = 1;
}

/*
 * Read the "vibe.spec" meta-data off the component that launched us (the
 * activity-alias the user tapped in the drawer). NativeActivity reports the
 * launched component via getIntent().getComponent(); the alias declares both
 * android.app.lib_name (so the .so loads) and vibe.spec in its <meta-data>.
 * Returns 1 and fills out[] when a non-empty spec is present, else 0.
 */
static int read_intent_spec(struct android_app* app, char* out, int cap) {
    if (!app || !app->activity || !app->activity->clazz) return 0;
    JNIEnv* env;
    (*app->activity->vm)->AttachCurrentThread(app->activity->vm, &env, NULL);
    jobject activity = app->activity->clazz;
    int found = 0;

    jclass acls = (*env)->GetObjectClass(env, activity);
    jmethodID mGetIntent = (*env)->GetMethodID(env, acls, "getIntent",
        "()Landroid/content/Intent;");
    jobject intent = mGetIntent ? (*env)->CallObjectMethod(env, activity, mGetIntent) : NULL;
    if (intent) {
        jclass icls = (*env)->GetObjectClass(env, intent);
        jmethodID mGetComp = (*env)->GetMethodID(env, icls, "getComponent",
            "()Landroid/content/ComponentName;");
        jobject comp = mGetComp ? (*env)->CallObjectMethod(env, intent, mGetComp) : NULL;

        jmethodID mGetPM = (*env)->GetMethodID(env, acls, "getPackageManager",
            "()Landroid/content/pm/PackageManager;");
        jobject pm = mGetPM ? (*env)->CallObjectMethod(env, activity, mGetPM) : NULL;

        if (comp && pm) {
            jclass pmcls = (*env)->GetObjectClass(env, pm);
            jmethodID mGAI = (*env)->GetMethodID(env, pmcls, "getActivityInfo",
                "(Landroid/content/ComponentName;I)Landroid/content/pm/ActivityInfo;");
            /* PackageManager.GET_META_DATA = 128 */
            jobject ai = mGAI ? (*env)->CallObjectMethod(env, pm, mGAI, comp, 128) : NULL;
            if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
            if (ai) {
                jclass aicls = (*env)->GetObjectClass(env, ai);
                jfieldID fMeta = (*env)->GetFieldID(env, aicls, "metaData",
                    "Landroid/os/Bundle;");
                jobject bundle = fMeta ? (*env)->GetObjectField(env, ai, fMeta) : NULL;
                if (bundle) {
                    jclass bcls = (*env)->GetObjectClass(env, bundle);
                    jmethodID mGetString = (*env)->GetMethodID(env, bcls, "getString",
                        "(Ljava/lang/String;)Ljava/lang/String;");
                    jstring key = (*env)->NewStringUTF(env, "vibe.spec");
                    jstring val = mGetString ?
                        (jstring)(*env)->CallObjectMethod(env, bundle, mGetString, key) : NULL;
                    if (val) {
                        const char* s = (*env)->GetStringUTFChars(env, val, NULL);
                        if (s && s[0]) { strncpy(out, s, cap - 1); out[cap - 1] = '\0'; found = 1; }
                        if (s) (*env)->ReleaseStringUTFChars(env, val, s);
                        (*env)->DeleteLocalRef(env, val);
                    }
                    (*env)->DeleteLocalRef(env, key);
                    (*env)->DeleteLocalRef(env, bundle);
                    (*env)->DeleteLocalRef(env, bcls);
                }
                (*env)->DeleteLocalRef(env, ai);
                (*env)->DeleteLocalRef(env, aicls);
            }
            (*env)->DeleteLocalRef(env, pmcls);
        }
        if (comp) (*env)->DeleteLocalRef(env, comp);
        if (pm) (*env)->DeleteLocalRef(env, pm);
        (*env)->DeleteLocalRef(env, icls);
        (*env)->DeleteLocalRef(env, intent);
    }
    (*env)->DeleteLocalRef(env, acls);
    return found;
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
            strncpy(v->last_intent_spec, spec, sizeof(v->last_intent_spec) - 1);
            (*env)->ReleaseStringUTFChars(env, val, spec);
        }
        (*env)->DeleteLocalRef(env, key);

        /* No explicit --es navigate? Fall back to the launcher-alias spec, so
         * cold-launching a per-app drawer icon opens straight into that app. */
        if (!val) {
            char spec[256] = {0};
            if (read_intent_spec(app, spec, sizeof(spec))) {
                LOGI("Alias launch spec: %s", spec);
                jsc_nav_push(v->jsc, spec);
                strncpy(v->last_intent_spec, spec, sizeof(v->last_intent_spec) - 1);
            }
        }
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
        const char* changed = v->hotreload.changed_file;
        LOGI("Hot reload triggered: %s", changed);

        /* Resolve full path to spec via widget map */
        const char* basename = strrchr(changed, '/');
        basename = basename ? basename + 1 : changed;

        /* Check for stdlib change */
        int is_stdlib = (strcmp(basename, "_stdlib.js") == 0);

        /* Rescan widget map in case new files were added */
        widget_rescan();

        const char* spec = widget_path_to_spec(changed);
        int rc;
        if (is_stdlib) {
            rc = -2;
        } else if (spec) {
            /* Check if it's an icon file */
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

        if (rc == -1) {
            LOGE("Hot reload failed for: %s", changed);
        } else if (rc == -2) {
            /* _stdlib.js changed — full JSC reload required */
            LOGI("stdlib changed, full reload");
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
            /* Warm launch: with singleTask, tapping a per-app drawer icon while
             * Vibe is already alive delivers onNewIntent (which calls
             * setIntent) rather than onCreate. Re-read the intent's alias spec
             * and navigate if it changed since we last consumed one. */
            if (vibe->jsc) {
                char spec[256] = {0};
                if (read_intent_spec(app, spec, sizeof(spec)) &&
                    strcmp(spec, vibe->last_intent_spec) != 0) {
                    LOGI("Alias resume spec: %s", spec);
                    jsc_nav_push(vibe->jsc, spec);
                    strncpy(vibe->last_intent_spec, spec, sizeof(vibe->last_intent_spec) - 1);
                    vibe->needs_render = 1;
                }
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
        /* Don't consume volume keys — return 0 so the framework's default
         * handling adjusts the system media volume. */
        if (keycode == AKEYCODE_VOLUME_UP || keycode == AKEYCODE_VOLUME_DOWN ||
            keycode == AKEYCODE_VOLUME_MUTE) {
            return 0;
        }
        int32_t scancode = AKeyEvent_getScanCode(event);
        int32_t action = AKeyEvent_getAction(event);
        int32_t repeat = AKeyEvent_getRepeatCount(event);
        int32_t meta = AKeyEvent_getMetaState(event);
        if (repeat == 0) {
            input_handle_key(&vibe->input, keycode, scancode, action, meta);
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
