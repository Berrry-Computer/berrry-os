#pragma once
/* The Mac host's agent support (docs/mac-berrry-os.md section 6, M4a):
 *
 *  - the login-shell environment probe: a GUI app gets launchd's minimal
 *    PATH, so `$SHELL -l -i -c` runs once (5 s cap, parsed after a
 *    sentinel) and its environment becomes every terminal's and
 *    terminal.run's, and finds the user's own claude / codex;
 *  - terminal hooks: paste with a longer write budget, control bytes that
 *    still interrupt a child that stopped reading, and term_execute (a fresh
 *    login shell running argv, then a normal shell in the same tab);
 *  - the project of this window (one process per project), recents, the
 *    folder picker, and Codex's thread list (state_5.sqlite, read only).
 *
 * C entry points are for Runtime.m (JS thread); the ObjC operations are
 * MacServices.m's native handler (main thread). */
#include <stddef.h>
struct BerrryTerminal;

/* Start the probe (idempotent; force = run it again: Settings, Re-detect). */
void berrry_mac_probe_start(int force);
/* Wait up to ms for the probe; 1 when it has finished (ok or not). */
int berrry_mac_probe_wait(int ms);
/* The environment for a terminal or command child: the probed login
 * environment (else this process's), TERM, COLORTERM, BERRRY_OS, LANG set,
 * the test driver's variables removed. Owned here; valid until the next
 * probe finishes (callers fork right after reading it). */
char *const *berrry_mac_child_envp(const char *term);

int berrry_mac_term_paste(struct BerrryTerminal *t, const char *data, size_t len);
void berrry_mac_term_control(struct BerrryTerminal *t, unsigned char byte);
/* Replace the tab's process with `shell -l -i -c '<argv>; exec shell -l'`
 * in dir. 1 on success. */
int berrry_mac_term_execute(struct BerrryTerminal *t, const char *argv_json,
                            const char *shell, const char *dir);

#ifdef __OBJC__
#import <Foundation/Foundation.h>
/* agents.* / projects.* operations, or nil when op is not one of them. */
id BerrryMacAgentsPerform(NSString *operation, NSArray *arguments);
/* The window's project (canonical path) or nil. Set once at launch. */
NSString *BerrryMacProject(void);
/* Launch: claim path as this process's project. Returns NO (and activates
 * the process that holds it) when another window has it open. lockDir is
 * where the per-project lock files live (the app's Application Support). */
BOOL BerrryMacClaimProject(NSString *path, NSString *lockDir);
/* Open a project: activate the window that has it, else a new process
 * (open -n ... --args --project path). */
BOOL BerrryMacOpenProject(NSString *path);
NSString *BerrryMacProjectSlug(NSString *path);
#endif
