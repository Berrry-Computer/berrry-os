/*
 * vibe_api.h — Interface between loader and hot-reloadable .so
 *
 * The loader (libvibe_loader.so) owns the main loop and android_native_app_glue.
 * The real .so (libvibe_real.so) exports vibe_get_api() returning a function
 * table. On .so change, the loader calls shutdown(preserve=1), dlclose, dlopen
 * the new .so, and calls startup(reload=1) to resume with preserved state.
 *
 * VibeApp is heap-allocated in a fixed-size block (VIBE_APP_ALLOC_SIZE).
 * New fields can be added at the end of the struct without breaking hot reload —
 * the padding is pre-zeroed, so new fields start as 0/NULL automatically.
 */

#ifndef VIBE_API_H
#define VIBE_API_H

#include <stdint.h>
#include <android/input.h>

struct android_app;  /* forward decl — full definition in android_native_app_glue.h */

/* Fixed allocation size for VibeApp block. Must be >= sizeof(VibeApp).
 * Generous padding means adding fields to VibeApp won't require realloc.
 * If sizeof(VibeApp) ever exceeds this, bump it and do a cold restart. */
#define VIBE_APP_ALLOC_SIZE (4 * 1024 * 1024)  /* 4MB */

#define VIBE_APP_MAGIC 0x56494245  /* "VIBE" */

/* Bump this when you reorder/remove/resize existing fields in VibeApp.
 * Adding new fields at the end does NOT require a version bump. */
#define VIBE_APP_VERSION 2

/* The head of the block at app->userData, the part the loader reads
 * (running, window_ready) to drive its loop. The .so's own block (HostBlock
 * in host_android.c) starts with exactly these fields; it static-asserts the
 * layout against this struct, so the two cannot drift apart. */
typedef struct {
    uint32_t magic;
    uint32_t struct_size;
    uint32_t version;
    struct android_app *app;
    int running;
    int window_ready;
} VibeAppHeader;

/* Function table exported by libvibe_real.so */
typedef struct {
    /* Called after dlopen.
     * reload=0: first boot, app->userData is uninitialized
     * reload=1: hot reload, app->userData has preserved VibeApp */
    void (*startup)(struct android_app* app, int reload);

    /* One main-loop iteration: check timers, pump HTTP, check hot reload, etc.
     * Returns nonzero if needs_render. */
    int (*tick)(struct android_app* app);

    /* Render all widgets + present to window + reset input */
    void (*render)(struct android_app* app);

    /* App command handler (APP_CMD_INIT_WINDOW, etc.) */
    void (*handle_cmd)(struct android_app* app, int32_t cmd);

    /* Input event handler (key + touch) */
    int32_t (*handle_input)(struct android_app* app, AInputEvent* event);

    /* Called before dlclose.
     * preserve=0: full shutdown (app exit), free everything
     * preserve=1: hot reload, keep VibeApp allocation + fb/font/input */
    void (*shutdown)(struct android_app* app, int preserve);
} VibeAPI;

/* The single symbol dlsym'd from libvibe_real.so */
typedef VibeAPI* (*vibe_get_api_func)(void);

#endif /* VIBE_API_H */
