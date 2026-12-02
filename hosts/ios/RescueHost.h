/* RescueHost.h -- the boot guard and the built-in rescue screen for the
 * Apple runtime (Runtime.m; docs/security-modes.md, "iOS"). The portable half
 * is engine/boot.c; this is the iOS policy, as hosts/android/jni/host_android_boot.c is
 * Android's: where the guard file lives, when a start counts, what each
 * rescue action does on disk. Runtime.m calls these at fixed points on the
 * JS thread and replaces the JS context itself.
 *
 * iOS has one mode (Dev, see the doc): the whole container is this app's, so
 * there is no shared-storage tree to move away from. Rescue offers no mode
 * switch. */
#ifndef BERRRY_RESCUE_HOST_H
#define BERRRY_RESCUE_HOST_H

#include <stddef.h>
#include "engine.h"

enum { IRH_CODE = 0, IRH_RESCUE = 1 };

/* Once, before the first context: the private dir (Library/Application
 * Support/berrry: the guard file), Documents (logs, rescue backups) and the
 * shipped copy of the code (the bundle's widgets/). */
void irh_init(const char *private_dir, const char *documents, const char *shipped_root);
/* A cold start (process launch; never a hot reload, a context restart or a
 * return from the background). Counts it against the guard and returns 1
 * when the guard sends this start to rescue ("crash-loop"). Not counted, and
 * 0, under XCTest / UI tests (BERRRY_TEST_RUN) or with BERRRY_BOOT_GUARD=0. */
int irh_cold_start(long long now_s);
/* The code tree the next context loads: editable (a checkout an edit can
 * fix: a failed load retries on the next change) or the bundle's read-only
 * copy; resettable when "Reset to shipped" may replace it (the Documents
 * checkout, never a tree the Mac host points at). */
void irh_set_code_root(const char *root, int editable, int resettable);
/* What the next context boots: IRH_CODE or IRH_RESCUE. */
int irh_screen(void);
/* opts->rescue / rescue_info for the next context. */
void irh_apply_options(Options *opts);
/* After load_js_app of the code tree. A failed load switches the next
 * context to rescue ("load-failed"; an edit to an editable tree retries) and
 * asks for a restart. */
void irh_loaded(int ok, long long now_ms);
/* Every tick: a code-tree run 60 s past its load with no new top-level JS
 * error is healthy (guard cleared, last-good commit recorded). */
void irh_tick(long long now_ms);
/* The app went to the background. iOS may kill a backgrounded app at any
 * time without that being a crash, so a run that reached the background with
 * the code tree loaded and no JS error since is not left pending: its start
 * stops counting (last-good is not recorded; that still needs 60 s). */
void irh_backgrounded(void);
/* 1 once: the host must replace the context (stop, pick the root, boot). */
int irh_take_restart(void);
/* A code-tree file changed while in rescue: 1 = leave rescue and retry. */
int irh_retry_on_edit(void);
/* berrry://rescue, env.system.rescue(): open rescue on the next tick. */
void irh_request_rescue(const char *reason);
/* BerrryHost.rescue_action and .dev_mode. */
int irh_rescue_action(const char *action, const char *arg, char *msg, size_t n);
int irh_dev_mode(void);
/* For tests and the logs: the reason rescue was opened with. */
const char *irh_reason(void);

#endif
