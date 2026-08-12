#ifndef HOTRELOAD_H
#define HOTRELOAD_H

/* Recursive inotify watch cap. Must exceed the number of directories under the
 * platform widget tree or dirs past the cap get no watch and their edits are
 * invisible to hot reload (notably lib/, which broke the _stdlib rescan path).
 * Tree was ~165 dirs when this was raised from 128 -> 512. */
#define HOTRELOAD_MAX_WATCHES 512

/* Max distinct files reported by a single hotreload_check() drain. A burst of
 * simultaneous saves (e.g. a script rewriting many widgets) must all be
 * reloaded, not just the last one. */
#define HOTRELOAD_MAX_CHANGES 128

typedef struct {
    int wd;
    char dir[512];
} WatchEntry;

typedef struct {
    int inotify_fd;
    WatchEntry watches[HOTRELOAD_MAX_WATCHES];
    int watch_count;
    int cap_warned;          /* one-shot: logged that the watch cap was hit */
    int changed_count;       /* number of distinct changed files this drain */
    char changed_files[HOTRELOAD_MAX_CHANGES][512]; /* full paths, deduped */
} HotReloader;

int hotreload_init(HotReloader* hr, const char* watch_dir);
int hotreload_check(HotReloader* hr);
void hotreload_destroy(HotReloader* hr);

#endif
