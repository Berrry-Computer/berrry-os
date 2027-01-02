/* Host/device harness for hotreload.c — reproduces the "new widget directory
 * is invisible" bug and checks the fix. Not part of the app build. */
#include "hotreload.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/stat.h>

static HotReloader hr;
static int failures = 0;

/* inotify delivery is async; poll briefly for the expected path. */
static int saw(const char* needle, int tries) {
    for (int t = 0; t < tries; t++) {
        usleep(50000);
        if (hotreload_check(&hr) > 0) {
            for (int i = 0; i < hr.changed_count; i++) {
                if (strstr(hr.changed_files[i], needle)) return 1;
            }
        }
    }
    return 0;
}

static void check(const char* name, int ok) {
    printf("%s: %s\n", ok ? "PASS" : "FAIL", name);
    if (!ok) failures++;
}

int main(int argc, char** argv) {
    const char* root = argc > 1 ? argv[1] : "/data/local/tmp/hrtest";
    char cmd[1024], path[1024];

    snprintf(cmd, sizeof(cmd), "rm -rf %s && mkdir -p %s/apps/tools", root, root);
    if (system(cmd) != 0) { printf("setup failed\n"); return 2; }

    if (hotreload_init(&hr, root) != 0) { printf("init failed\n"); return 2; }
    printf("watching %d dirs under %s\n", hr.watch_count, root);

    /* Baseline: editing a file in a directory that existed at init. */
    snprintf(path, sizeof(path), "%s/apps/tools/existing.js", root);
    snprintf(cmd, sizeof(cmd), "echo x > %s", path);
    system(cmd);
    check("existing dir: file create is seen", saw("existing.js", 20));

    /* The bug: create a NEW widget dir, then write index.js inside it.
     * Pre-fix this reports nothing — the new dir was never watched. */
    snprintf(cmd, sizeof(cmd),
             "mkdir -p %s/apps/tools/counter@full && echo m > %s/apps/tools/counter@full/index.js",
             root, root);
    system(cmd);
    check("new widget dir: index.js is seen", saw("counter@full/index.js", 20));

    /* And the new dir must be watched from then on, for later edits. */
    snprintf(cmd, sizeof(cmd),
             "echo m2 > %s/apps/tools/counter@full/index.js", root);
    system(cmd);
    check("new widget dir: later edit is seen", saw("counter@full/index.js", 20));

    /* Nested creation (apps/<cat>/<name>@full/) in one shot. */
    snprintf(cmd, sizeof(cmd),
             "mkdir -p %s/apps/newcat/deep@full && echo d > %s/apps/newcat/deep@full/index.js",
             root, root);
    system(cmd);
    check("nested new dirs: index.js is seen", saw("deep@full/index.js", 20));

    /* Repeated create/delete must not leak watch slots. */
    int before = hr.watch_count;
    for (int i = 0; i < 5; i++) {
        snprintf(cmd, sizeof(cmd), "rm -rf %s/apps/tools/churn && mkdir -p %s/apps/tools/churn", root, root);
        system(cmd);
        saw("__never__", 4);
    }
    printf("watch_count %d -> %d after 5 create/delete cycles\n", before, hr.watch_count);
    check("watch slots do not leak per cycle", hr.watch_count - before <= 2);

    hotreload_destroy(&hr);
    snprintf(cmd, sizeof(cmd), "rm -rf %s", root);
    system(cmd);

    /* More directories than the old fixed 512-entry table: every one is
     * watched, and an edit in the last one is seen. */
    snprintf(cmd, sizeof(cmd), "rm -rf %s && mkdir -p %s/big", root, root);
    system(cmd);
    const int NDIRS = 700;
    for (int i = 0; i < NDIRS; i++) {
        snprintf(path, sizeof(path), "%s/big/d%03d", root, i);
        mkdir(path, 0755);
    }
    if (hotreload_init(&hr, root) != 0) { printf("init failed\n"); return 2; }
    printf("watching %d dirs (cap %d) under %s\n", hr.watch_count, hr.watch_cap, root);
    check("700+ dirs: all watched", hr.watch_count >= NDIRS + 2 && !hr.cap_warned);
    snprintf(cmd, sizeof(cmd), "echo z > %s/big/d%03d/index.js", root, NDIRS - 1);
    system(cmd);
    snprintf(path, sizeof(path), "d%03d/index.js", NDIRS - 1);
    check("700+ dirs: edit in the last dir is seen", saw(path, 20));
    hotreload_destroy(&hr);
    check("destroy frees the table", hr.watches == NULL && hr.watch_cap == 0);
    snprintf(cmd, sizeof(cmd), "rm -rf %s", root);
    system(cmd);

    printf(failures ? "\n%d FAILURE(S)\n" : "\nALL PASS\n", failures);
    return failures ? 1 : 0;
}
