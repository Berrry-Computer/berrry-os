#ifndef HOTRELOAD_H
#define HOTRELOAD_H

#define HOTRELOAD_MAX_WATCHES 128

typedef struct {
    int wd;
    char dir[512];
} WatchEntry;

typedef struct {
    int inotify_fd;
    WatchEntry watches[HOTRELOAD_MAX_WATCHES];
    int watch_count;
    int changed;
    char changed_file[512];  /* full path of the changed file */
} HotReloader;

int hotreload_init(HotReloader* hr, const char* watch_dir);
int hotreload_check(HotReloader* hr);
void hotreload_destroy(HotReloader* hr);

#endif
