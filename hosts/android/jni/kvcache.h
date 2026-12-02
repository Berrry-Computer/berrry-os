#ifndef KVCACHE_H
#define KVCACHE_H

/*
 * KVCache — process-lifetime key-value store.
 *
 * Holds JSON-string values keyed by (namespace, key). Survives JS hot
 * reload and .so hot reload because the storage lives on the
 * loader-preserved block, not in the JS context or per-widget data. Dies on
 * process restart.
 *
 * Used by env.cache(...) in host_android.c. Each widget's namespace
 * is its spec, so the API is per-widget by default (same shape as
 * env.scratch).
 */

/* One table for the whole process, no eviction, and a destroyed instance
 * keeps its entries -- so a long-running app used to fill 128 slots and then
 * drop every new key silently (schedule paging / event taps inside a modal
 * broke only on-device). 1024 x ~390B lives on the heap-allocated VibeApp.
 * Changing this changes VibeApp's layout: fine across an APK install, not
 * across a loader .so swap into a running process. */
#define KVCACHE_MAX_ENTRIES 1024
#define KVCACHE_MAX_NS      256
#define KVCACHE_MAX_KEY     128

typedef struct {
    char ns[KVCACHE_MAX_NS];
    char key[KVCACHE_MAX_KEY];
    char* value_json;  /* malloc'd; NULL = unused slot */
} KVEntry;

typedef struct {
    KVEntry entries[KVCACHE_MAX_ENTRIES];
    int count;
} KVCache;

/* Look up a value. Returns NULL if not set. Pointer is owned by the
 * cache and remains valid until the next set/del on the same key. */
const char* kvcache_get(KVCache* kv, const char* ns, const char* key);

/* Set (or replace) a value. value_json is copied. Returns 0 on success,
 * -1 if the table is full or args are invalid. */
int kvcache_set(KVCache* kv, const char* ns, const char* key, const char* value_json);

/* Delete a single entry. Returns 1 if deleted, 0 if not found. */
int kvcache_del(KVCache* kv, const char* ns, const char* key);

/* Iterate all keys in a namespace. cb returns 0 to continue, non-zero
 * to stop. Returns the count visited. */
int kvcache_foreach(KVCache* kv, const char* ns,
                    int (*cb)(const char* key, const char* value_json, void* user),
                    void* user);

#endif
