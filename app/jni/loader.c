/*
 * loader.c — Main loop owner + hot .so reload for Vibe OS.
 *
 * This is the only native code in the loader APK. It:
 *   1. Links android_native_app_glue (owns the thread + event dispatch)
 *   2. dlopen's libvibe_real.so and calls vibe_get_api()
 *   3. Runs the main loop, delegating to the API function table
 *   4. Watches for .so changes via inotify, hot-swaps on change
 *
 * The real .so is pushed to /sdcard/berry-os/vibe/lib/libvibe_real.so
 * (staging) and copied to /data/data/com.vibe.os/files/lib/ (private).
 *
 * Hot reload sequence:
 *   api->shutdown(app, preserve=1)   — save state, destroy JSC
 *   dlclose(old)                     — unmap old code
 *   copy staging .so if newer
 *   dlopen(new)                      — map new code
 *   api = dlsym("vibe_get_api")()    — get new function table
 *   api->startup(app, reload=1)      — restore state, recreate JSC
 */

#include <android_native_app_glue.h>
#include <android/log.h>
#include <android/native_window.h>

#include <dlfcn.h>
#include <android/dlext.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <sys/stat.h>
#include <sys/inotify.h>
#include <poll.h>
#include <errno.h>

#include "vibe_api.h"

#define TAG "VibeLoader"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

#define SO_PRIVATE_DIR "/data/data/com.vibe.os/files/lib"
#define SO_DEST        SO_PRIVATE_DIR "/libvibe_real.so"
#define SO_STAGING     "/sdcard/berry-os/vibe/lib/libvibe_real.so"

/* --- File helpers --- */

static int copy_file(const char* src, const char* dst) {
    FILE* in = fopen(src, "rb");
    if (!in) return -1;

    mkdir("/data/data/com.vibe.os/files", 0755);
    mkdir(SO_PRIVATE_DIR, 0755);

    FILE* out = fopen(dst, "wb");
    if (!out) { fclose(in); return -1; }

    char buf[65536];
    size_t n;
    while ((n = fread(buf, 1, sizeof(buf), in)) > 0) {
        if (fwrite(buf, 1, n, out) != n) {
            fclose(in); fclose(out);
            return -1;
        }
    }
    fclose(in);
    fclose(out);
    return 0;
}

static int is_newer(const char* src, const char* dst) {
    struct stat src_st, dst_st;
    if (stat(src, &src_st) != 0) return 0;
    if (stat(dst, &dst_st) != 0) return 1;
    return src_st.st_mtime > dst_st.st_mtime;
}

static void copy_staging_if_newer(void) {
    if (is_newer(SO_STAGING, SO_DEST)) {
        LOGI("Copying from staging: %s", SO_STAGING);
        if (copy_file(SO_STAGING, SO_DEST) == 0) {
            LOGI("Copy succeeded");
        } else {
            LOGE("Copy failed");
        }
    }
}

/* --- .so loading --- */

typedef struct {
    void* handle;
    VibeAPI* api;
} LoadedSO;

static LoadedSO load_real_so(void) {
    LoadedSO result = {NULL, NULL};

    copy_staging_if_newer();

    LOGI("Loading %s", SO_DEST);

    /* Use android_dlopen_ext with USE_LIBRARY_FD to load from the private dir
     * while keeping the caller's (loader's) linker namespace. This lets the
     * linker find WPE .so deps in the APK's lib dir transitively. */
    int fd = open(SO_DEST, O_RDONLY);
    if (fd < 0) {
        LOGE("open(%s) failed: %s", SO_DEST, strerror(errno));
        return result;
    }
    android_dlextinfo info = {
        .flags = ANDROID_DLEXT_USE_LIBRARY_FD,
        .library_fd = fd,
    };
    result.handle = android_dlopen_ext(SO_DEST, RTLD_NOW, &info);
    close(fd);
    if (!result.handle) {
        LOGE("dlopen failed: %s", dlerror());
        return result;
    }

    vibe_get_api_func get_api = (vibe_get_api_func)dlsym(result.handle, "vibe_get_api");
    if (!get_api) {
        LOGE("dlsym vibe_get_api failed: %s", dlerror());
        dlclose(result.handle);
        result.handle = NULL;
        return result;
    }

    result.api = get_api();
    if (!result.api) {
        LOGE("vibe_get_api() returned NULL");
        dlclose(result.handle);
        result.handle = NULL;
        return result;
    }

    LOGI("Loaded real .so, API ready");
    return result;
}

/* --- inotify watcher for .so changes --- */

typedef struct {
    int inotify_fd;
    int watch_fd;
    int64_t last_reload_ms;  /* debounce: ignore events within 1s of last reload */
} SOWatcher;

static int64_t loader_now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static void so_watcher_init(SOWatcher* w) {
    w->inotify_fd = -1;
    w->watch_fd = -1;
    w->last_reload_ms = 0;

    w->inotify_fd = inotify_init1(IN_NONBLOCK);
    if (w->inotify_fd < 0) {
        LOGE("inotify_init failed for .so watcher: %s", strerror(errno));
        return;
    }

    /* Watch the private lib dir for writes to the .so */
    mkdir(SO_PRIVATE_DIR, 0755);
    w->watch_fd = inotify_add_watch(w->inotify_fd, SO_PRIVATE_DIR,
                                     IN_CLOSE_WRITE | IN_MOVED_TO);
    if (w->watch_fd < 0) {
        LOGE("inotify_add_watch failed for %s: %s", SO_PRIVATE_DIR, strerror(errno));
        close(w->inotify_fd);
        w->inotify_fd = -1;
        return;
    }

    LOGI("Watching for .so changes: %s", SO_PRIVATE_DIR);
}

/* Also watch the staging dir so we detect adb push */
static void so_watcher_add_staging(SOWatcher* w) {
    if (w->inotify_fd < 0) return;
    /* Watch staging dir — separate watch fd, same inotify instance */
    int wd = inotify_add_watch(w->inotify_fd, "/sdcard/berry-os/vibe/lib",
                                IN_CLOSE_WRITE | IN_MOVED_TO);
    if (wd < 0) {
        LOGI("Staging watch not available (dir may not exist yet)");
    } else {
        LOGI("Also watching staging dir for .so changes");
    }
}

/* Drain all pending inotify events without acting on them */
static void so_watcher_drain(SOWatcher* w) {
    if (w->inotify_fd < 0) return;
    char buf[1024];
    while (read(w->inotify_fd, buf, sizeof(buf)) > 0) {}
}

static int so_watcher_check(SOWatcher* w) {
    if (w->inotify_fd < 0) return 0;

    /* Debounce: ignore events within 1s of last reload */
    int64_t now = loader_now_ms();
    if (w->last_reload_ms > 0 && (now - w->last_reload_ms) < 1000) {
        so_watcher_drain(w);
        return 0;
    }

    struct pollfd pfd = { .fd = w->inotify_fd, .events = POLLIN };
    if (poll(&pfd, 1, 0) <= 0) return 0;

    char buf[1024];
    int len = read(w->inotify_fd, buf, sizeof(buf));
    if (len <= 0) return 0;

    /* Check if any event is for our .so file */
    int found = 0;
    int i = 0;
    while (i < len) {
        struct inotify_event* event = (struct inotify_event*)&buf[i];
        if (event->len > 0) {
            /* Exact match only — ignore temp files like .so.tmp */
            if (strcmp(event->name, "libvibe_real.so") == 0 ||
                strcmp(event->name, "libvibe.so") == 0) {
                LOGI(".so change detected: %s", event->name);
                found = 1;
            }
        }
        i += sizeof(struct inotify_event) + event->len;
    }

    if (found) {
        w->last_reload_ms = now;
    }
    return found;
}

static void so_watcher_destroy(SOWatcher* w) {
    if (w->watch_fd >= 0) {
        inotify_rm_watch(w->inotify_fd, w->watch_fd);
        w->watch_fd = -1;
    }
    if (w->inotify_fd >= 0) {
        close(w->inotify_fd);
        w->inotify_fd = -1;
    }
}

/* --- WPE library loading --- */

/* Load order matters: dependencies before dependents */
static const char* wpe_lib_order[] = {
    /* Low-level */
    "libffi.so", "libz.so", "libintl.so", "libbz2.so",
    "libpcre2-8.so", "libexpat.so",
    /* ICU */
    "libicudata.so", "libicuuc.so", "libicui18n.so",
    /* Crypto */
    "libgpg-error.so", "libgcrypt.so", "libtasn1.so",
    /* GLib stack */
    "libglib-2.0.so", "libgthread-2.0.so", "libgobject-2.0.so", "libgmodule-2.0.so", "libgio-2.0.so",
    /* Media foundations */
    "liborc-0.4.so",
    /* Graphics/fonts */
    "libpng16.so", "libjpeg.so", "libpixman-1.so",
    "libfreetype.so", "libharfbuzz.so", "libharfbuzz-icu.so",
    "libfontconfig.so", "libfribidi.so",
    "libcairo.so", "libcairo-gobject.so",
    "libpango-1.0.so", "libpangoft2-1.0.so", "libpangocairo-1.0.so",
    "libwebp.so", "libwebpmux.so", "libwebpdemux.so",
    "libepoxy.so", "libxkbcommon.so",
    /* XML/DB */
    "libxml2.so", "libxslt.so", "libsqlite3.so",
    /* Network */
    "libpsl.so", "libnghttp2.so", "libsoup-3.0.so",
    /* GStreamer (needed by WebKit) — order matters */
    "libgstreamer-1.0.so", "libgstbase-1.0.so", "libgstallocators-1.0.so",
    "libgsttag-1.0.so", "libgstapp-1.0.so", "libgstaudio-1.0.so",
    "libgstfft-1.0.so", "libgstvideo-1.0.so", "libgstgl-1.0.so",
    "libgstpbutils-1.0.so",
    /* WPE platform */
    "libwpe-1.0.so", "libWPEBackend-android.so",
    /* WebKit */
    "libWPEWebKit-2.0.so",
    NULL
};

static int wpe_libs_loaded = 0;

static void preload_wpe_libs(void) {
    /* Try loading one WPE lib to detect if they're bundled in the APK */
    void* test = dlopen("libwpe-1.0.so", RTLD_NOW | RTLD_GLOBAL);
    if (!test) {
        LOGI("WPE libs not available, skipping preload");
        return;
    }
    dlclose(test);

    LOGI("Pre-loading WPE libraries...");
    int loaded = 0, failed = 0;

    for (int i = 0; wpe_lib_order[i] != NULL; i++) {
        void* h = dlopen(wpe_lib_order[i], RTLD_NOW | RTLD_GLOBAL);
        if (h) {
            loaded++;
        } else {
            LOGE("WPE dlopen failed: %s: %s", wpe_lib_order[i], dlerror());
            failed++;
        }
    }

    LOGI("WPE pre-load: %d loaded, %d failed", loaded, failed);
    wpe_libs_loaded = (failed == 0 && loaded > 0);
}

/* --- Main loop (owned by loader, never reloaded) --- */

void android_main(struct android_app* app) {
    LOGI("Loader android_main starting");

    /* Pre-load libjsc.so with RTLD_GLOBAL so the real .so can resolve JSC symbols */
    void* jsc = dlopen("libjsc.so", RTLD_NOW | RTLD_GLOBAL);
    if (!jsc) {
        LOGE("libjsc.so pre-load: %s", dlerror());
    }

    /* Pre-load WPE backend with RTLD_GLOBAL from the loader's namespace (APK).
     * This is needed because wpe_loader_init() calls dlopen("libWPEBackend-android.so")
     * from inside libvibe_real.so, which is in a different namespace (data dir). */
    void* wpe_backend = dlopen("libWPEBackend-android.so", RTLD_NOW | RTLD_GLOBAL);
    if (wpe_backend) {
        LOGI("WPE backend pre-loaded from APK");
    }

    /* Load the real .so */
    LoadedSO so = load_real_so();
    if (!so.api) {
        LOGE("Failed to load real .so, exiting");
        return;
    }

    /* Start the app */
    so.api->startup(app, 0);

    /* Set up event callbacks to delegate to the real .so */
    app->onAppCmd = so.api->handle_cmd;
    app->onInputEvent = so.api->handle_input;

    /* Init .so file watcher */
    SOWatcher watcher;
    so_watcher_init(&watcher);
    so_watcher_add_staging(&watcher);

    /* Access VibeApp for running/needs_render flags */
    typedef struct { uint32_t magic, struct_size, version; void* app_ptr; int running; int window_ready; } VibeAppHeader;
    VibeAppHeader* hdr = (VibeAppHeader*)app->userData;

    LOGI("Entering main loop");

    int so_reload_pending = 0;

    int needs_render = 0;

    while (hdr && hdr->running) {
        int events;
        struct android_poll_source* source;

        /* Process events first (matches android_main ordering).
         * APP_CMD_INIT_WINDOW sets window_ready during event processing. */
        while (ALooper_pollOnce(needs_render ? 0 : 16, NULL, &events, (void**)&source) >= 0) {
            if (source) {
                source->process(app, source);
            }
            if (app->destroyRequested) {
                hdr->running = 0;
                break;
            }
        }

        if (!hdr->running) break;

        /* Tick after events so window_ready is current */
        needs_render = so.api->tick(app);

        /* Check for .so hot reload (debounced) */
        if (!so_reload_pending && so_watcher_check(&watcher)) {
            so_reload_pending = 1;
        }

        if (so_reload_pending) {
            so_reload_pending = 0;
            LOGI("=== .so hot reload starting ===");

            /* Shutdown old .so (preserve state) */
            so.api->shutdown(app, 1);

            /* Close old .so */
            dlclose(so.handle);
            so.handle = NULL;
            so.api = NULL;

            /* Small delay for file write to complete */
            usleep(100000); /* 100ms */

            /* Copy staging if newer, then load new .so */
            so = load_real_so();
            if (so.api) {
                /* Start up with preserved state */
                so.api->startup(app, 1);

                /* Update callbacks to point to new .so */
                app->onAppCmd = so.api->handle_cmd;
                app->onInputEvent = so.api->handle_input;

                /* Re-read header (same pointer, but be safe) */
                hdr = (VibeAppHeader*)app->userData;

                /* Drain any queued inotify events from the copy */
                so_watcher_drain(&watcher);
                watcher.last_reload_ms = loader_now_ms();

                LOGI("=== .so hot reload complete ===");
            } else {
                LOGE("=== .so hot reload FAILED, app will exit ===");
                break;
            }
            continue;
        }

        /* Render if needed */
        if (needs_render && hdr->window_ready && app->window) {
            so.api->render(app);
        }
    }

    /* Full shutdown */
    if (so.api) {
        so.api->shutdown(app, 0);
        dlclose(so.handle);
    }
    so_watcher_destroy(&watcher);

    LOGI("Loader main loop exited");
}
