/*
 * loader.c — Main loop owner + hot .so reload for Berrry OS.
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
 *   api->shutdown(app, preserve=1)   — save state, destroy the JS context
 *   dlclose(old)                     — unmap old code
 *   copy staging .so if newer
 *   dlopen(new)                      — map new code
 *   api = dlsym("vibe_get_api")()    — get new function table
 *   api->startup(app, reload=1)      — restore state, recreate the JS context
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
#include "glue_guard.h"

#define TAG "VibeLoader"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

#define SO_PRIVATE_DIR "/data/data/com.vibe.os/files/lib"
#define SO_DEST        SO_PRIVATE_DIR "/libvibe_real.so"
#define SO_STAGING     "/sdcard/berry-os/vibe/lib/libvibe_real.so"

/* --- File helpers --- */

/* Copy into dst ".tmp", fsync, then rename over dst: a kill or crash
 * mid-copy leaves the old .so (or a stray .tmp, which the watcher ignores),
 * never a half-written libvibe_real.so that fails dlopen on every launch. */
static int copy_file(const char* src, const char* dst) {
    int in = open(src, O_RDONLY | O_CLOEXEC);
    if (in < 0) return -1;

    mkdir("/data/data/com.vibe.os/files", 0755);
    mkdir(SO_PRIVATE_DIR, 0755);

    char tmp[512];
    snprintf(tmp, sizeof(tmp), "%s.tmp", dst);
    int out = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (out < 0) { close(in); return -1; }

    char buf[65536];
    int ok = 1;
    for (;;) {
        ssize_t n = read(in, buf, sizeof(buf));
        if (n < 0 && errno == EINTR) continue;
        if (n < 0) { ok = 0; break; }
        if (n == 0) break;
        for (ssize_t off = 0; off < n; ) {
            ssize_t w = write(out, buf + off, (size_t)(n - off));
            if (w < 0 && errno == EINTR) continue;
            if (w <= 0) { ok = 0; break; }
            off += w;
        }
        if (!ok) break;
    }
    close(in);
    if (ok && fsync(out) != 0) ok = 0;
    if (close(out) != 0) ok = 0;
    if (ok && rename(tmp, dst) != 0) ok = 0;
    if (!ok) {
        LOGE("copy %s -> %s failed: %s", src, dst, strerror(errno));
        unlink(tmp);
        return -1;
    }
    return 0;
}

static int is_newer(const char* src, const char* dst) {
    struct stat src_st, dst_st;
    if (stat(src, &src_st) != 0) return 0;
    if (stat(dst, &dst_st) != 0) return 1;
    return src_st.st_mtime > dst_st.st_mtime;
}

/* Normal mode (docs/security-modes.md; the mode file engine/boot.c writes):
 * native code is never taken from shared storage, where any app with
 * storage access could plant it. The private copy keeps loading. */
static int normal_mode(void) {
    FILE *f = fopen("/data/data/com.vibe.os/files/mode", "r");
    char m[16] = "";
    if (f) { if (!fgets(m, sizeof(m), f)) m[0] = '\0'; fclose(f); }
    return strncmp(m, "normal", 6) == 0;
}

static void copy_staging_if_newer(void) {
    if (normal_mode()) {
        if (is_newer(SO_STAGING, SO_DEST)) LOGI("Normal mode: ignoring staged %s", SO_STAGING);
        return;
    }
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
    /* How long the glue loop may wait for an event when nothing needs a
     * render. A .so whose JS runs on its own thread does no work in tick(),
     * so it can let the loop sleep (250 ms: ~4 wakeups a second instead of
     * ~60). Older .so files do not export it and keep the 16 ms poll. */
    int (*glue_wait_ms)(void);
} LoadedSO;

static LoadedSO load_real_so(void) {
    LoadedSO result = {NULL, NULL, NULL};

    copy_staging_if_newer();

    LOGI("Loading %s", SO_DEST);

    /* Use android_dlopen_ext with USE_LIBRARY_FD to load from the private dir
     * while keeping the caller's (loader's) linker namespace. */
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

    result.glue_wait_ms = (int (*)(void))dlsym(result.handle, "vibe_glue_wait_ms");
    LOGI("Loaded real .so, API ready");
    return result;
}

/* --- inotify watcher for .so changes --- */

typedef struct {
    int inotify_fd;
    int watch_fd;
    int64_t last_reload_ms;  /* debounce: ignore events within 1s of last reload */
    ALooper* looper;         /* inotify_fd is on it (LOOPER_ID_SO), or NULL */
} SOWatcher;

/* The watcher's fd on the glue looper: a .so change wakes the loop, so it
 * can block instead of waking on a timer to look. */
#define LOOPER_ID_SO LOOPER_ID_USER

static int64_t loader_now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static void so_watcher_init(SOWatcher* w, ALooper* looper) {
    w->inotify_fd = -1;
    w->watch_fd = -1;
    w->last_reload_ms = 0;
    w->looper = NULL;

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
    if (looper && ALooper_addFd(looper, w->inotify_fd, LOOPER_ID_SO,
                                ALOOPER_EVENT_INPUT, NULL, NULL) == 1) {
        w->looper = looper;
    } else {
        LOGE("ALooper_addFd failed for the .so watcher: polling it instead");
    }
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
    char buf[1024] __attribute__((aligned(__alignof__(struct inotify_event))));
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

    char buf[1024] __attribute__((aligned(__alignof__(struct inotify_event))));
    ssize_t len = read(w->inotify_fd, buf, sizeof(buf));
    if (len <= 0) return 0;

    /* Check if any event is for our .so file. Each record is bounds-checked
     * against what read() returned before its name is touched. */
    int found = 0;
    size_t i = 0;
    while (i + sizeof(struct inotify_event) <= (size_t)len) {
        struct inotify_event* event = (struct inotify_event*)&buf[i];
        size_t rec = sizeof(struct inotify_event) + event->len;
        if (rec > (size_t)len - i) break;
        if (event->len > 0) {
            /* Exact match only — ignore temp files like .so.tmp */
            if (strcmp(event->name, "libvibe_real.so") == 0 ||
                strcmp(event->name, "libvibe.so") == 0) {
                LOGI(".so change detected: %s", event->name);
                found = 1;
            }
        }
        i += rec;
    }

    if (found) {
        w->last_reload_ms = now;
    }
    return found;
}

static void so_watcher_destroy(SOWatcher* w) {
    if (w->looper) {
        ALooper_removeFd(w->looper, w->inotify_fd);
        w->looper = NULL;
    }
    if (w->watch_fd >= 0) {
        inotify_rm_watch(w->inotify_fd, w->watch_fd);
        w->watch_fd = -1;
    }
    if (w->inotify_fd >= 0) {
        close(w->inotify_fd);
        w->inotify_fd = -1;
    }
}

/* --- Main loop (owned by loader, never reloaded) --- */

void android_main(struct android_app* app) {
    LOGI("Loader android_main starting");

    /* One engine per process: a second activity never loads or starts it
     * (glue_guard.h). Before load_real_so, which may copy over the .so the
     * live engine is running. */
    if (!glue_guard_enter(app, TAG)) return;

    /* Load the real .so */
    LoadedSO so = load_real_so();
    if (!so.api) {
        LOGE("Failed to load real .so, exiting");
        glue_guard_leave(app);
        return;
    }

    /* Start the app */
    so.api->startup(app, 0);

    /* Set up event callbacks to delegate to the real .so */
    app->onAppCmd = so.api->handle_cmd;
    app->onInputEvent = so.api->handle_input;

    /* Init .so file watcher */
    SOWatcher watcher;
    so_watcher_init(&watcher, app->looper);
    so_watcher_add_staging(&watcher);

    /* The block's shared head (vibe_api.h): running, window_ready */
    VibeAppHeader* hdr = (VibeAppHeader*)app->userData;

    LOGI("Entering main loop");

    int so_reload_pending = 0;

    int needs_render = 0;

    while (hdr && hdr->running) {
        int events;
        struct android_poll_source* source;

        /* Process events first (matches android_main ordering).
         * APP_CMD_INIT_WINDOW sets window_ready during event processing.
         *
         * How long to wait: 0 while a render is owed; else the .so's
         * vibe_glue_wait_ms (16 ms for an old .so or a sync one, whose tick
         * does the work). Over one frame means the .so runs JS on its own
         * thread and tick() does nothing, so the only other reason to wake
         * is a .so change, and with the watcher's fd on the looper that
         * wakes it too: block. Only the first poll waits; the rest drain
         * what is queued, then the loop ticks. */
        int idle_ms = so.glue_wait_ms ? so.glue_wait_ms() : 16;
        if (idle_ms > 16 && watcher.looper) idle_ms = -1;
        int timeout = needs_render ? 0 : idle_ms;
        int ident;
        while ((ident = ALooper_pollOnce(timeout, NULL, &events, (void**)&source)) >= 0) {
            timeout = 0;
            if (source) {
                source->process(app, source);
            }
            if (app->destroyRequested) {
                hdr->running = 0;
                break;
            }
            /* Level-triggered: leave it readable for so_watcher_check below
             * rather than spin on it here. */
            if (ident == LOOPER_ID_SO) break;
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
    glue_guard_leave(app);

    LOGI("Loader main loop exited");
}
