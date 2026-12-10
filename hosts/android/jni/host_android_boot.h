/* host_android_boot.h -- Normal/Dev mode, boot guard and rescue for the
 * Android host (docs/security-modes.md). The portable half is engine/boot.c;
 * this is the Android policy: where the mode file and the shipped code live,
 * when a start counts, what each rescue action does on disk. host_android.c
 * calls these at fixed points and does the context restart itself. */
#ifndef HOST_ANDROID_BOOT_H
#define HOST_ANDROID_BOOT_H

#include <stddef.h>

struct android_app;
#include "engine.h"

enum { HAB_CODE = 0, HAB_RESCUE = 1, HAB_CHOOSE = 2 };

/* Startup (glue thread, before setup_options): read the mode (an existing
 * install with no mode file becomes Dev), pick the active paths, and on a
 * cold start count it against the boot guard and read the launch intent's
 * rescue request. */
void hab_startup(struct android_app *app, int cold);
/* What the next context boots: HAB_CODE, HAB_RESCUE or HAB_CHOOSE. */
int hab_screen(void);
/* BerrryHost.dev_mode. */
int hab_dev_mode(void);
/* Fill opts->rescue / rescue_info for the next context. */
void hab_apply_options(Options *opts);
/* After load_js_app: ok or not. A failed code-tree load switches the next
 * context to rescue ("load-failed") and asks for a restart. */
void hab_loaded(int ok);
/* Every JS tick: marks a code-tree run healthy after 60 s without a JS
 * error (records the last-good commit). */
void hab_tick(long long now_ms);
/* 1 once: the host must restart the context (stop, re-read paths, start). */
int hab_take_restart(void);
/* A code-tree file changed while in rescue: 1 = leave rescue and retry. */
int hab_retry_on_edit(void);
/* Rescue requested from outside (launch extra "rescue", berrry://rescue). */
void hab_request_rescue(const char *reason);
/* 1 when the activity's intent asks for rescue. Needs a JNI-attached thread. */
int hab_intent_wants_rescue(struct android_app *app);
/* Java's answer to a storage request (VibeNativeActivity, UI thread):
 * reopens the chooser/rescue screen, which then goes on to Dev or says why
 * not. */
void hab_storage_result(int granted);
/* BerrryHost.rescue_action. */
int hab_rescue_action(const char *action, const char *arg, char *msg, size_t n);

#endif
