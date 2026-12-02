/* hosts/android/jni/paths.c -- the active Berrry home (paths.h). Set once at startup
 * from the mode file, before any widget, PTY or service runs, and again by
 * host_restart() after a rescue mode switch, between two contexts. */
#include "paths.h"

#include <stdio.h>
#include <string.h>
#include <sys/stat.h>

static int g_dev = 1;
static char g_dev_home[512], g_home[512], g_root[560], g_platform[640];
static char g_state[600], g_data[600], g_fonts[600];

static void fill(void) {
    if (!g_dev_home[0]) {
        snprintf(g_dev_home, sizeof(g_dev_home), "%s", VIBE_ROOT);
        char *slash = strrchr(g_dev_home, '/');
        if (slash && slash != g_dev_home) *slash = '\0';
    }
    snprintf(g_home, sizeof(g_home), "%s", g_dev ? g_dev_home : VIBE_NORMAL_HOME);
    snprintf(g_root, sizeof(g_root), "%s/vibe", g_home);
    /* The code tree is <home>/os. A checkout from before the move (or a
     * rescue rollback to one) still has it at vibe/android/eink/minimal_phone. */
    struct stat st;
    char probe[700];
    snprintf(g_platform, sizeof(g_platform), "%s/os", g_home);
    snprintf(probe, sizeof(probe), "%s/lib/_stdlib.js", g_platform);
    if (stat(probe, &st) != 0) {
        snprintf(probe, sizeof(probe), "%s/android/eink/minimal_phone/lib/_stdlib.js", g_root);
        if (stat(probe, &st) == 0)
            snprintf(g_platform, sizeof(g_platform), "%s/android/eink/minimal_phone", g_root);
    }
    snprintf(g_state, sizeof(g_state), "%s/state/", g_root);
    snprintf(g_data, sizeof(g_data), "%s/data/", g_root);
    snprintf(g_fonts, sizeof(g_fonts), "%s/fonts/", g_root);
}

void vibe_paths_init(int dev) {
    g_dev = dev ? 1 : 0;
    fill();
}

int vibe_paths_dev(void) { return g_dev; }
const char *vibe_dev_home(void) { if (!g_home[0]) fill(); return g_dev_home; }
const char *vibe_home(void) { if (!g_home[0]) fill(); return g_home; }
const char *vibe_root(void) { if (!g_home[0]) fill(); return g_root; }
const char *vibe_platform_dir(void) { if (!g_home[0]) fill(); return g_platform; }
const char *vibe_state_dir(void) { if (!g_home[0]) fill(); return g_state; }
const char *vibe_data_dir(void) { if (!g_home[0]) fill(); return g_data; }
const char *vibe_fonts_dir(void) { if (!g_home[0]) fill(); return g_fonts; }
