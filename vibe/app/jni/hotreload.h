#ifndef HOTRELOAD_H
#define HOTRELOAD_H

typedef struct {
    int inotify_fd;
    int watch_fd;
    int changed;
    char changed_file[256];
} HotReloader;

int hotreload_init(HotReloader* hr, const char* watch_dir);
int hotreload_check(HotReloader* hr);
void hotreload_destroy(HotReloader* hr);

#endif
