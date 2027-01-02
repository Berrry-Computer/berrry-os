#ifndef HOTRELOAD_H
#define HOTRELOAD_H

/* The watch table grows as the widget tree does (it doubled past the old
 * fixed 512-entry table's reach). This is only a sanity ceiling: past it, or
 * when the table cannot grow, directories get no watch and their edits are
 * invisible to hot reload, which is logged loudly once. The kernel's own
 * limit is fs.inotify.max_user_watches (inotify_add_watch ENOSPC, logged). */
#define HOTRELOAD_MAX_WATCHES 16384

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
    WatchEntry* watches;     /* malloc'd, watch_cap entries; freed by destroy */
    int watch_count;
    int watch_cap;
    int cap_warned;          /* one-shot: logged that the watch cap was hit */
    int changed_count;       /* number of distinct changed files this drain */
    char changed_files[HOTRELOAD_MAX_CHANGES][512]; /* full paths, deduped */
} HotReloader;

int hotreload_init(HotReloader* hr, const char* watch_dir);
int hotreload_check(HotReloader* hr);
void hotreload_destroy(HotReloader* hr);

#endif
