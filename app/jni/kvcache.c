#include "kvcache.h"
#include <stdlib.h>
#include <string.h>

static int find_slot(KVCache* kv, const char* ns, const char* key) {
    for (int i = 0; i < KVCACHE_MAX_ENTRIES; i++) {
        KVEntry* e = &kv->entries[i];
        if (!e->value_json) continue;
        if (strcmp(e->ns, ns) == 0 && strcmp(e->key, key) == 0) return i;
    }
    return -1;
}

static int find_free(KVCache* kv) {
    for (int i = 0; i < KVCACHE_MAX_ENTRIES; i++) {
        if (!kv->entries[i].value_json) return i;
    }
    return -1;
}

const char* kvcache_get(KVCache* kv, const char* ns, const char* key) {
    if (!kv || !ns || !key) return NULL;
    int idx = find_slot(kv, ns, key);
    return idx < 0 ? NULL : kv->entries[idx].value_json;
}

int kvcache_set(KVCache* kv, const char* ns, const char* key, const char* value_json) {
    if (!kv || !ns || !key || !value_json) return -1;
    if (strlen(ns) >= KVCACHE_MAX_NS) return -1;
    if (strlen(key) >= KVCACHE_MAX_KEY) return -1;

    int idx = find_slot(kv, ns, key);
    if (idx < 0) {
        idx = find_free(kv);
        if (idx < 0) return -1;  /* table full */
        KVEntry* e = &kv->entries[idx];
        strncpy(e->ns, ns, KVCACHE_MAX_NS - 1);
        e->ns[KVCACHE_MAX_NS - 1] = '\0';
        strncpy(e->key, key, KVCACHE_MAX_KEY - 1);
        e->key[KVCACHE_MAX_KEY - 1] = '\0';
        kv->count++;
    } else {
        free(kv->entries[idx].value_json);
    }
    kv->entries[idx].value_json = strdup(value_json);
    return kv->entries[idx].value_json ? 0 : -1;
}

int kvcache_del(KVCache* kv, const char* ns, const char* key) {
    if (!kv || !ns || !key) return 0;
    int idx = find_slot(kv, ns, key);
    if (idx < 0) return 0;
    free(kv->entries[idx].value_json);
    kv->entries[idx].value_json = NULL;
    kv->entries[idx].ns[0] = '\0';
    kv->entries[idx].key[0] = '\0';
    if (kv->count > 0) kv->count--;
    return 1;
}

int kvcache_foreach(KVCache* kv, const char* ns,
                    int (*cb)(const char* key, const char* value_json, void* user),
                    void* user) {
    if (!kv || !ns || !cb) return 0;
    int visited = 0;
    for (int i = 0; i < KVCACHE_MAX_ENTRIES; i++) {
        KVEntry* e = &kv->entries[i];
        if (!e->value_json) continue;
        if (strcmp(e->ns, ns) != 0) continue;
        visited++;
        if (cb(e->key, e->value_json, user)) break;
    }
    return visited;
}
