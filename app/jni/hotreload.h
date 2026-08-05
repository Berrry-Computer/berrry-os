#ifndef HOTRELOAD_H
#define HOTRELOAD_H

/* Recursive inotify watch cap. Must exceed the number of directories under the
 * platform widget tree or dirs past the cap get no watch and their edits are
 * invisible to hot reload (notably lib/, which broke the _stdlib rescan path).
 * Tree was ~165 dirs when this was raised from 128 -> 512. */
#define HOTRELOAD_MAX_WATCHES 512

typedef struct {
    int wd;
    char dir[512];
} WatchEntry;

typedef struct {
    int inotify_fd;
    WatchEntry watches[HOTRELOAD_MAX_WATCHES];
    int watch_count;
    int cap_warned;          /* one-shot: logged that the watch cap was hit */
    int changed;
    char changed_file[512];  /* full path of the changed file */
} HotReloader;

int hotreload_init(HotReloader* hr, const char* watch_dir);
int hotreload_check(HotReloader* hr);
void hotreload_destroy(HotReloader* hr);

#endif
