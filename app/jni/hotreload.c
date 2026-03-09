#include "hotreload.h"
#include <sys/inotify.h>
#include <poll.h>
#include <unistd.h>
#include <string.h>
#include <errno.h>
#include <android/log.h>

#define TAG "VibeHotReload"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

#define EVENT_BUF_SIZE 1024

int hotreload_init(HotReloader* hr, const char* watch_dir) {
    memset(hr, 0, sizeof(HotReloader));
    hr->inotify_fd = -1;
    hr->watch_fd = -1;

    hr->inotify_fd = inotify_init1(IN_NONBLOCK);
    if (hr->inotify_fd < 0) {
        LOGE("inotify_init failed: %s", strerror(errno));
        return -1;
    }

    hr->watch_fd = inotify_add_watch(hr->inotify_fd, watch_dir,
                                      IN_MODIFY | IN_CREATE | IN_MOVED_TO);
    if (hr->watch_fd < 0) {
        LOGE("inotify_add_watch failed for %s: %s", watch_dir, strerror(errno));
        close(hr->inotify_fd);
        hr->inotify_fd = -1;
        return -1;
    }

    LOGI("Watching directory: %s", watch_dir);
    return 0;
}

int hotreload_check(HotReloader* hr) {
    if (hr->inotify_fd < 0) return 0;

    struct pollfd pfd;
    pfd.fd = hr->inotify_fd;
    pfd.events = POLLIN;

    int ret = poll(&pfd, 1, 0);
    if (ret <= 0) return 0;

    char buf[EVENT_BUF_SIZE];
    int len = read(hr->inotify_fd, buf, sizeof(buf));
    if (len <= 0) return 0;

    hr->changed = 0;
    int i = 0;
    while (i < len) {
        struct inotify_event* event = (struct inotify_event*)&buf[i];
        if (event->len > 0) {
            strncpy(hr->changed_file, event->name, 255);
            hr->changed_file[255] = '\0';
            hr->changed = 1;
            LOGI("File changed: %s", event->name);
        }
        i += sizeof(struct inotify_event) + event->len;
    }

    return hr->changed;
}

void hotreload_destroy(HotReloader* hr) {
    if (hr->watch_fd >= 0) {
        inotify_rm_watch(hr->inotify_fd, hr->watch_fd);
        hr->watch_fd = -1;
    }
    if (hr->inotify_fd >= 0) {
        close(hr->inotify_fd);
        hr->inotify_fd = -1;
    }
}
