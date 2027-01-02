#include "hotreload.h"
#include <stdio.h>
#include <stdlib.h>
#include <sys/inotify.h>
#include <sys/stat.h>
#include <dirent.h>
#include <poll.h>
#include <unistd.h>
#include <string.h>
#include <errno.h>
#include <android/log.h>

#define TAG "VibeHotReload"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

#define EVENT_BUF_SIZE 8192

/* Room for one more entry: the table doubles (from 256) up to
 * HOTRELOAD_MAX_WATCHES. 0 when it is full and cannot grow. */
static int reserve_watch(HotReloader* hr) {
    if (hr->watch_count < hr->watch_cap) return 1;
    int cap = hr->watch_cap ? hr->watch_cap * 2 : 256;
    if (cap > HOTRELOAD_MAX_WATCHES) cap = HOTRELOAD_MAX_WATCHES;
    if (cap <= hr->watch_count) return 0;
    WatchEntry* w = realloc(hr->watches, (size_t)cap * sizeof(WatchEntry));
    if (!w) return 0;
    hr->watches = w;
    hr->watch_cap = cap;
    return 1;
}

static void add_watch_recursive(HotReloader* hr, const char* dir) {
    if (!reserve_watch(hr)) {
        /* Cap hit or out of memory: dirs past this point (in readdir order)
         * get no watch and their edits become invisible to hot reload. Warn
         * once (loudly) so this doesn't silently break the _stdlib rescan
         * path again. */
        if (!hr->cap_warned) {
            hr->cap_warned = 1;
            LOGE("hotreload: watch cap reached at %d entries (ceiling %d, e.g. %s) — remaining dirs unwatched",
                 hr->watch_count, HOTRELOAD_MAX_WATCHES, dir);
        }
        return;
    }

    int wd = inotify_add_watch(hr->inotify_fd, dir,
                                IN_MODIFY | IN_CREATE | IN_MOVED_TO);
    if (wd < 0) {
        LOGE("inotify_add_watch failed for %s: %s", dir, strerror(errno));
        return;
    }
    /* inotify returns the SAME wd when a path is already watched. Re-adding
     * would burn a WatchEntry slot per call and eventually hit the cap, which
     * matters now that new dirs are watched on the fly. */
    for (int i = 0; i < hr->watch_count; i++) {
        if (hr->watches[i].wd == wd) return;
    }
    WatchEntry* we = &hr->watches[hr->watch_count++];
    we->wd = wd;
    strncpy(we->dir, dir, sizeof(we->dir) - 1);
    we->dir[sizeof(we->dir) - 1] = '\0';

    DIR* d = opendir(dir);
    if (!d) return;

    struct dirent* ent;
    while ((ent = readdir(d)) != NULL) {
        if (ent->d_name[0] == '.') continue;

        char child[512];
        snprintf(child, sizeof(child), "%s/%s", dir, ent->d_name);

        struct stat st;
        if (stat(child, &st) == 0 && S_ISDIR(st.st_mode)) {
            add_watch_recursive(hr, child);
        }
    }
    closedir(d);
}

/* Record a changed path for this drain (deduped, capped). */
static void record_change(HotReloader* hr, const char* path) {
    for (int k = 0; k < hr->changed_count; k++) {
        if (strcmp(hr->changed_files[k], path) == 0) return;
    }
    if (hr->changed_count >= HOTRELOAD_MAX_CHANGES) return;
    strncpy(hr->changed_files[hr->changed_count], path, 511);
    hr->changed_files[hr->changed_count][511] = '\0';
    hr->changed_count++;
    LOGI("File changed: %s", path);
}

/* Report every file already sitting in a newly-created subtree.
 *
 * Creating a widget is `mkdir foo@full/` then `write foo@full/index.js`. We
 * only learn about the directory from its own IN_CREATE, and installing a
 * watch on it is not instantaneous — an index.js written in between lands
 * before the watch exists and would generate no event ever. Walking the new
 * subtree once closes that race. */
static void record_existing_files(HotReloader* hr, const char* dir) {
    DIR* d = opendir(dir);
    if (!d) return;

    struct dirent* ent;
    while ((ent = readdir(d)) != NULL) {
        if (ent->d_name[0] == '.') continue;

        char child[512];
        snprintf(child, sizeof(child), "%s/%s", dir, ent->d_name);

        struct stat st;
        if (stat(child, &st) != 0) continue;
        if (S_ISDIR(st.st_mode)) record_existing_files(hr, child);
        else if (S_ISREG(st.st_mode)) record_change(hr, child);
    }
    closedir(d);
}

static const char* find_dir_for_wd(HotReloader* hr, int wd) {
    for (int i = 0; i < hr->watch_count; i++) {
        if (hr->watches[i].wd == wd) return hr->watches[i].dir;
    }
    return NULL;
}

/* Drop the entry for a watch the kernel has retired (IN_IGNORED: the directory
 * was deleted or moved away). Without this, deleting and recreating a widget
 * directory leaks a slot per cycle and marches toward HOTRELOAD_MAX_WATCHES —
 * which regenerating a widget does routinely. */
static void remove_watch_by_wd(HotReloader* hr, int wd) {
    for (int i = 0; i < hr->watch_count; i++) {
        if (hr->watches[i].wd != wd) continue;
        hr->watches[i] = hr->watches[hr->watch_count - 1];  /* order is irrelevant */
        hr->watch_count--;
        return;
    }
}

int hotreload_init(HotReloader* hr, const char* watch_dir) {
    memset(hr, 0, sizeof(HotReloader));
    hr->inotify_fd = -1;

    hr->inotify_fd = inotify_init1(IN_NONBLOCK);
    if (hr->inotify_fd < 0) {
        LOGE("inotify_init failed: %s", strerror(errno));
        return -1;
    }

    add_watch_recursive(hr, watch_dir);
    LOGI("Watching %d directories under: %s", hr->watch_count, watch_dir);
    return 0;
}

int hotreload_check(HotReloader* hr) {
    if (hr->inotify_fd < 0) return 0;

    struct pollfd pfd;
    pfd.fd = hr->inotify_fd;
    pfd.events = POLLIN;

    int ret = poll(&pfd, 1, 0);
    if (ret <= 0) return 0;

    hr->changed_count = 0;

    /* Drain every pending event across as many reads as it takes. A single
     * read() only returns one buffer's worth, so a burst of simultaneous
     * saves used to be truncated — and because we kept only the LAST path,
     * all but one file silently failed to reload. Now we collect them all
     * (deduped) so the caller can reload each. */
    for (;;) {
        /* Aligned for struct inotify_event; every record is checked to lie
         * inside what read() returned before it is used. */
        char buf[EVENT_BUF_SIZE] __attribute__((aligned(__alignof__(struct inotify_event))));
        ssize_t len = read(hr->inotify_fd, buf, sizeof(buf));
        if (len <= 0) break;  /* EAGAIN on the non-blocking fd = drained */

        size_t i = 0;
        while (i + sizeof(struct inotify_event) <= (size_t)len) {
            struct inotify_event* event = (struct inotify_event*)&buf[i];
            size_t rec = sizeof(struct inotify_event) + event->len;
            if (rec > (size_t)len - i) break;   /* truncated record */
            /* IN_IGNORED carries no name (len == 0), so it has to be handled
             * before the name-based path below. */
            if (event->mask & IN_IGNORED) {
                remove_watch_by_wd(hr, event->wd);
            } else if (event->len > 0) {
                char path[512];
                const char* dir = find_dir_for_wd(hr, event->wd);
                if (dir) {
                    snprintf(path, sizeof(path), "%s/%s", dir, event->name);
                } else {
                    strncpy(path, event->name, sizeof(path) - 1);
                    path[sizeof(path) - 1] = '\0';
                }

                /* A directory created (or moved) into a watched dir is NOT
                 * watched by inotify — watches are per-directory and never
                 * inherited. Without this, `mkdir apps/x/foo@full/` followed by
                 * writing index.js inside it produced no event at all and the
                 * widget stayed invisible until some unrelated file was
                 * touched. Watch the new subtree, then report what's already
                 * in it. */
                if ((event->mask & IN_ISDIR) &&
                    (event->mask & (IN_CREATE | IN_MOVED_TO))) {
                    LOGI("New directory: %s (adding watch)", path);
                    add_watch_recursive(hr, path);
                    record_existing_files(hr, path);
                } else {
                    record_change(hr, path);
                }
            }
            i += rec;
        }
    }

    return hr->changed_count;
}

void hotreload_destroy(HotReloader* hr) {
    for (int i = 0; i < hr->watch_count; i++) {
        if (hr->watches[i].wd >= 0) {
            inotify_rm_watch(hr->inotify_fd, hr->watches[i].wd);
        }
    }
    hr->watch_count = 0;
    free(hr->watches);
    hr->watches = NULL;
    hr->watch_cap = 0;
    if (hr->inotify_fd >= 0) {
        close(hr->inotify_fd);
        hr->inotify_fd = -1;
    }
}
