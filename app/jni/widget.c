#include "widget.h"
#include "paths.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <dirent.h>
#include <sys/stat.h>
#include <android/log.h>

#define TAG "VibeWidget"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

#define MAX_WIDGET_ENTRIES 256

typedef struct {
    char spec[256];
    char index_path[512];
    char icon_path[512];
} WidgetEntry;

static WidgetEntry g_widget_map[MAX_WIDGET_ENTRIES];
static int g_widget_count = 0;
static int g_widget_map_ready = 0;

/*
 * Derive spec string from a directory path relative to the platform root.
 *
 * Path structure: {entity}/{categories...}/{name@size+features[__params]}/
 * Entity mapping:
 *   apps/.../{name@...}   → app.{name}@...
 *   widgets/{cat}/{name@...} → {cat}.{name}@...
 *   controls/{cat}/{name@...} → {cat}.{name}@...
 *   dev/{name@...}        → uses original prefix from dir name mapping
 *   lib/                  → filename directly (e.g. _stdlib)
 *
 * DSL conversion:
 *   __params  → (params)
 *   no __     → ()
 *   _         → . in multi-word names (via name_fixup table)
 */

/* Map directory names back to original spec name segments */
static const char* fixup_name(const char* dir_name) {
    /* Table of underscore→original mappings */
    static const struct { const char* from; const char* to; } fixups[] = {
        {"notes_editor",    "notes.editor"},
        {"multi_counter",   "multi-counter"},
        {"home_launcher",   "home.launcher"},
        {"todos_checklist", "todos.checklist"},
        {"timer_pomodoro",  "timer.pomodoro"},
        {"egl_service",     "egl-service"},
        {"gl_iframe",       "gl-iframe"},
        {"sms_convo",       "sms.convo"},
        {"sms_compose",     "sms.compose"},
        {"gallery_image",   "gallery.image"},
        {"reader_book",     "reader.book"},
        {NULL, NULL}
    };
    for (int i = 0; fixups[i].from; i++) {
        if (strcmp(dir_name, fixups[i].from) == 0)
            return fixups[i].to;
    }
    return dir_name;
}

static void derive_spec(const char* rel_path, char* spec, int spec_size) {
    /* rel_path is like: apps/communication/phone@full
     *                   widgets/display/clock@small__format~str
     *                   controls/input/radio@full
     *                   dev/keydebug@full
     *                   lib/_stdlib
     */
    char buf[512];
    strncpy(buf, rel_path, sizeof(buf)-1);
    buf[sizeof(buf)-1] = '\0';

    /* Split into segments */
    char* segments[16];
    int nseg = 0;
    char* tok = strtok(buf, "/");
    while (tok && nseg < 16) {
        segments[nseg++] = tok;
        tok = strtok(NULL, "/");
    }
    if (nseg < 2) {
        /* lib files: just use the name */
        snprintf(spec, spec_size, "%s", rel_path);
        return;
    }

    const char* entity = segments[0]; /* apps, widgets, controls, dev, lib */
    const char* leaf = segments[nseg - 1]; /* name@size+features[__params] */

    /* Extract name part (before @) */
    char name_buf[128];
    const char* at = strchr(leaf, '@');
    if (at) {
        int nlen = (int)(at - leaf);
        if (nlen >= (int)sizeof(name_buf)) nlen = sizeof(name_buf) - 1;
        strncpy(name_buf, leaf, nlen);
        name_buf[nlen] = '\0';
    } else {
        strncpy(name_buf, leaf, sizeof(name_buf)-1);
        name_buf[sizeof(name_buf)-1] = '\0';
    }

    const char* fixed_name = fixup_name(name_buf);

    /* Build the suffix: @size+features(__params) */
    char suffix[256] = "";
    if (at) {
        /* at points to "@size+features[__params]" */
        char at_buf[256];
        strncpy(at_buf, at, sizeof(at_buf)-1);
        at_buf[sizeof(at_buf)-1] = '\0';

        /* Convert __ to ( and append ) */
        char* dunder = strstr(at_buf, "__");
        if (dunder) {
            *dunder = '(';
            memmove(dunder + 1, dunder + 2, strlen(dunder + 2) + 1);
            snprintf(suffix, sizeof(suffix), "%s)", at_buf);
        } else {
            snprintf(suffix, sizeof(suffix), "%s()", at_buf);
        }
    }

    if (strcmp(entity, "apps") == 0) {
        snprintf(spec, spec_size, "app.%s%s", fixed_name, suffix);
    } else if (strcmp(entity, "widgets") == 0 || strcmp(entity, "controls") == 0) {
        /* Build prefix from category segments (between entity and leaf) */
        char prefix[256] = "";
        for (int i = 1; i < nseg - 1; i++) {
            if (prefix[0]) {
                strncat(prefix, ".", sizeof(prefix) - strlen(prefix) - 1);
            }
            strncat(prefix, segments[i], sizeof(prefix) - strlen(prefix) - 1);
        }
        snprintf(spec, spec_size, "%s.%s%s", prefix, fixed_name, suffix);
    } else if (strcmp(entity, "services") == 0) {
        /* services/{name}/index.js → spec "service.{name}"
         * Services are headless: no size, no params, no nav.
         * Name fixup table still applies for multi-word service names. */
        snprintf(spec, spec_size, "service.%s", fixed_name);
    } else if (strcmp(entity, "dev") == 0) {
        /* Dev items: map to their original prefixes */
        if (strcmp(name_buf, "egl_service") == 0 || strcmp(name_buf, "gl_iframe") == 0) {
            snprintf(spec, spec_size, "test.%s%s", fixed_name, suffix);
        } else if (strcmp(name_buf, "fonttest") == 0) {
            snprintf(spec, spec_size, "tool.%s%s", fixed_name, suffix);
        } else {
            snprintf(spec, spec_size, "app.%s%s", fixed_name, suffix);
        }
    } else {
        /* lib or unknown */
        snprintf(spec, spec_size, "%s", leaf);
    }
}

/* Recursively scan directory tree for index.js and icon.js files */
static void scan_dir(const char* base_dir, const char* rel_prefix) {
    char full_path[512];
    snprintf(full_path, sizeof(full_path), "%s/%s", base_dir, rel_prefix);

    DIR* d = opendir(full_path);
    if (!d) return;

    struct dirent* ent;
    while ((ent = readdir(d)) != NULL) {
        if (ent->d_name[0] == '.') continue;
        if (strcmp(ent->d_name, "CLAUDE.md") == 0) continue;
        if (strcmp(ent->d_name, "spec.md") == 0) continue;

        char child_rel[512];
        if (rel_prefix[0]) {
            snprintf(child_rel, sizeof(child_rel), "%s/%s", rel_prefix, ent->d_name);
        } else {
            snprintf(child_rel, sizeof(child_rel), "%s", ent->d_name);
        }

        char child_full[512];
        snprintf(child_full, sizeof(child_full), "%s/%s", base_dir, child_rel);

        struct stat st;
        if (stat(child_full, &st) != 0) continue;

        if (S_ISDIR(st.st_mode)) {
            scan_dir(base_dir, child_rel);
        } else if (S_ISREG(st.st_mode)) {
            if (strcmp(ent->d_name, "index.js") != 0 &&
                strcmp(ent->d_name, "icon.js") != 0 &&
                ent->d_name[0] != '_') continue;

            /* For lib files like _stdlib.js, _android.js */
            if (ent->d_name[0] == '_') {
                if (g_widget_count >= MAX_WIDGET_ENTRIES) continue;
                WidgetEntry* e = &g_widget_map[g_widget_count];
                /* Strip .js extension for spec */
                strncpy(e->spec, ent->d_name, sizeof(e->spec)-1);
                char* dot = strstr(e->spec, ".js");
                if (dot) *dot = '\0';
                strncpy(e->index_path, child_full, sizeof(e->index_path)-1);
                e->icon_path[0] = '\0';
                g_widget_count++;
                LOGI("Mapped lib: %s -> %s", e->spec, e->index_path);
                continue;
            }

            /* Get the parent directory's relative path (without the filename) */
            char parent_rel[512];
            strncpy(parent_rel, child_rel, sizeof(parent_rel)-1);
            parent_rel[sizeof(parent_rel)-1] = '\0';
            char* last_slash = strrchr(parent_rel, '/');
            if (last_slash) *last_slash = '\0';
            else continue;

            /* Derive spec from parent directory path */
            char spec[256];
            derive_spec(parent_rel, spec, sizeof(spec));

            /* Find or create entry */
            int idx = -1;
            for (int i = 0; i < g_widget_count; i++) {
                if (strcmp(g_widget_map[i].spec, spec) == 0) {
                    idx = i;
                    break;
                }
            }
            if (idx < 0) {
                if (g_widget_count >= MAX_WIDGET_ENTRIES) continue;
                idx = g_widget_count++;
                memset(&g_widget_map[idx], 0, sizeof(WidgetEntry));
                strncpy(g_widget_map[idx].spec, spec, sizeof(g_widget_map[idx].spec)-1);
            }

            if (strcmp(ent->d_name, "index.js") == 0) {
                strncpy(g_widget_map[idx].index_path, child_full, sizeof(g_widget_map[idx].index_path)-1);
            } else if (strcmp(ent->d_name, "icon.js") == 0) {
                strncpy(g_widget_map[idx].icon_path, child_full, sizeof(g_widget_map[idx].icon_path)-1);
            }
        }
    }
    closedir(d);
}

void widget_scan_init(void) {
    g_widget_count = 0;
    scan_dir(PLATFORM_DIR, "");
    g_widget_map_ready = 1;
    LOGI("Widget map: %d entries scanned from %s", g_widget_count, PLATFORM_DIR);
    for (int i = 0; i < g_widget_count; i++) {
        LOGI("  [%d] %s -> %s", i, g_widget_map[i].spec, g_widget_map[i].index_path);
    }
}

static const char* find_path_for_spec(const char* spec) {
    for (int i = 0; i < g_widget_count; i++) {
        if (strcmp(g_widget_map[i].spec, spec) == 0)
            return g_widget_map[i].index_path;
    }
    return NULL;
}

const char* widget_find_js_path(const char* spec) {
    if (!g_widget_map_ready) widget_scan_init();
    return find_path_for_spec(spec);
}

const char* widget_find_icon_path(const char* spec) {
    for (int i = 0; i < g_widget_count; i++) {
        if (strcmp(g_widget_map[i].spec, spec) == 0)
            return g_widget_map[i].icon_path[0] ? g_widget_map[i].icon_path : NULL;
    }
    return NULL;
}

const char* widget_path_to_spec(const char* full_path) {
    for (int i = 0; i < g_widget_count; i++) {
        if (strcmp(g_widget_map[i].index_path, full_path) == 0 ||
            strcmp(g_widget_map[i].icon_path, full_path) == 0)
            return g_widget_map[i].spec;
    }
    return NULL;
}

void widget_rescan(void) {
    widget_scan_init();
}

int widget_get_service_specs(char out_specs[][256], int cap) {
    if (!g_widget_map_ready) widget_scan_init();
    int n = 0;
    for (int i = 0; i < g_widget_count && n < cap; i++) {
        if (strncmp(g_widget_map[i].spec, "service.", 8) == 0) {
            strncpy(out_specs[n], g_widget_map[i].spec, 255);
            out_specs[n][255] = '\0';
            n++;
        }
    }
    return n;
}

char* widget_load_js(const char* spec) {
    if (!g_widget_map_ready) widget_scan_init();

    const char* path = find_path_for_spec(spec);
    if (!path) {
        /* Fallback: try old-style flat path for compatibility */
        char flat_path[512];
        snprintf(flat_path, sizeof(flat_path), APPS_DIR "%s.js", spec);
        FILE* f = fopen(flat_path, "r");
        if (!f) {
            LOGE("Widget not found in map or flat: %s", spec);
            return NULL;
        }
        fseek(f, 0, SEEK_END);
        long size = ftell(f);
        fseek(f, 0, SEEK_SET);
        char* data = (char*)malloc(size + 1);
        if (!data) { fclose(f); return NULL; }
        fread(data, 1, size, f);
        data[size] = '\0';
        fclose(f);
        LOGI("Loaded widget JS (flat fallback): %s (%ld bytes)", flat_path, size);
        return data;
    }

    FILE* f = fopen(path, "r");
    if (!f) {
        LOGE("Failed to open widget JS: %s", path);
        return NULL;
    }

    fseek(f, 0, SEEK_END);
    long size = ftell(f);
    fseek(f, 0, SEEK_SET);

    char* data = (char*)malloc(size + 1);
    if (!data) {
        fclose(f);
        return NULL;
    }

    fread(data, 1, size, f);
    data[size] = '\0';
    fclose(f);

    LOGI("Loaded widget JS: %s (%ld bytes)", path, size);
    return data;
}
