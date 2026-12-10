/* engine/boot.h -- Normal/Dev mode, the boot guard and the built-in rescue
 * screen (docs/security-modes.md).
 *
 * Host-neutral: every host calls the same helpers with its own private
 * directory (Android /data/data/com.vibe.os/files, iOS Library/), a place no
 * other app can write. A host without one (Kindle, the host runner) leaves
 * BerrryHost.dev_mode NULL and is always Dev.
 *
 * Files in the private dir (text, one per concern):
 *   mode        "normal" or "dev". Absent: the host has not asked yet.
 *   boot-guard  "start <epoch s>" per start that has not yet been healthy,
 *               and "good <sha> <epoch s> <repo>" for the last healthy start.
 */
#ifndef BERRRY_BOOT_H
#define BERRRY_BOOT_H

#include <stddef.h>
#include "quickjs.h"

enum { BERRRY_MODE_UNSET = -1, BERRRY_MODE_NORMAL = 0, BERRRY_MODE_DEV = 1 };

/* The process-wide answer: BerrryHost.dev_mode(), or 1 (Dev) when the host
 * has no such hook. Gate dev-only behaviour on it (dev/ widgets, the testbed,
 * verbose key/clipboard logging, the legacy /sdcard trigger files, the LAN
 * bridge). Cheap: the host caches its answer. */
int berrry_host_dev_mode(void);

/* For C logging that can leak what the user types or reads (key events,
 * terminal bytes, clipboard): log it only when this is non-zero. Today it is
 * berrry_host_dev_mode(); BERRRY_VERBOSE_LOGS=0|1 overrides it either way.
 * JS has the same switch as the stdlib's verboseLogs(env). */
int berrry_verbose_logs(void);

int berrry_mode_read(const char *private_dir);
int berrry_mode_write(const char *private_dir, int mode);
const char *berrry_mode_name(int mode);

/* ---- boot guard ------------------------------------------------------- */
#define BERRRY_BOOT_FAILS     3      /* starts that never became healthy ... */
#define BERRRY_BOOT_WINDOW_S  120    /* ... within this many seconds -> rescue */
#define BERRRY_BOOT_HEALTHY_MS 60000 /* running this long with the code tree loaded = healthy */

typedef struct BerrryBootInfo {
    int starts;               /* unhealthy starts inside the window, this one included */
    char last_good[48];       /* commit of the last healthy start, "" if none */
    long long last_good_s;
    char last_good_repo[512]; /* the repo that commit belongs to */
} BerrryBootInfo;

/* Count this start. Returns 1 when BERRRY_BOOT_FAILS earlier starts died
 * within BERRRY_BOOT_WINDOW_S of now without becoming healthy: boot the
 * rescue screen instead of the code tree (that start is not counted).
 * BERRRY_BOOT_GUARD=0 turns the guard off (always 0). */
int berrry_boot_begin(const char *private_dir, long long now_s, BerrryBootInfo *out);
/* Read without counting. */
int berrry_boot_read(const char *private_dir, BerrryBootInfo *out);
/* Healthy: forget the pending starts and record the code tree's git commit
 * (when code_root is inside a git checkout) as the last good one. */
void berrry_boot_healthy(const char *private_dir, const char *code_root, long long now_s);
/* Forget the pending starts, keep last-good (leaving rescue on purpose). */
void berrry_boot_clear(const char *private_dir);
/* BERRRY_BOOT_HEALTHY_MS env override (tests), else BERRRY_BOOT_HEALTHY_MS. */
int berrry_boot_healthy_ms(void);

/* The commit checked out in the git repo that contains dir (walking up;
 * a .git dir or a worktree's "gitdir:" file; loose or packed refs). Writes
 * the 40-hex sha and the repo's top dir. 1 on success. */
int berrry_git_head(const char *dir, char *sha, size_t sha_len, char *repo, size_t repo_len);

/* ---- build info (hello.build, env.system.build) -------------------------- */
/* The source the native library was built from: BERRRY_GIT_SHA, a short sha
 * with "-dirty" when the tree had changes, baked in by the build
 * (scripts/git-sha.sh); "unknown" when it was not built from a checkout. */
const char *berrry_build_native(void);
/* {native, js, mode, platform}: js is the 12-hex HEAD of the checkout
 * holding code_root (read from .git, no process; null when it is not one),
 * mode "dev"|"normal", platform the host name (android, ios, kindle, mac). */
JSValue berrry_build_info(JSContext *ctx, const char *code_root);

/* ---- the last JS error (engine/modules.c dump_exception) ---------------- */
void berrry_note_error(const char *msg, const char *stack);
const char *berrry_last_error(void);

/* ---- file tree helpers for mode switch and reset ------------------------- */
/* Copy src into dst (created), recursively. Regular files keep their mode
 * bits; symlinks are recreated where the filesystem allows it (FAT/FUSE
 * /sdcard does not: they are skipped and counted). Returns the number of
 * entries that failed or were skipped, -1 if src cannot be read. */
int berrry_copy_tree(const char *src, const char *dst, int *files_copied);
/* Move path to <backup_dir>/<stamp>-<basename> with rename(2): same
 * filesystem, O(1). 0 on success or when path does not exist (*moved_to ""). */
int berrry_move_aside(const char *path, const char *backup_dir, char *moved_to, size_t n);
/* Remove a tree (rescue cleanup of a half-extracted dir only). */
int berrry_remove_tree(const char *path);

/* Extract a tar stream (ustar / pax, as `git archive` writes it). Only
 * entries whose name starts with `strip` are written, at dst + name[strlen(strip):].
 * Absolute names and ".." are refused. *commit gets the pax "comment"
 * (git archive's commit id) when there is one. Returns files written, -1 on a
 * broken stream. */
typedef long (*BerrryReadFn)(void *ctx, void *buf, size_t n);
int berrry_untar(BerrryReadFn rd, void *rctx, const char *dst, const char *strip,
                 char *commit, size_t commit_len);

/* berrry://rescue (any case, optional trailing slash). */
int berrry_is_rescue_link(const char *url);

/* ---- the rescue screen ---------------------------------------------------- */
/* What the host tells the built-in rescue/chooser screen (env.rescue). */
typedef struct BerrryRescueInfo {
    const char *screen;      /* "rescue" or "choose" */
    const char *reason;      /* crash-loop | manual | load-failed | first-launch */
    const char *error;       /* last JS error, or NULL */
    int mode;                /* BERRRY_MODE_* */
    int can_switch;          /* the host can move the code tree between modes */
    int can_reset;           /* a shipped copy of the code is available */
    int retry;               /* a code-tree edit retries the load (hot reload) */
    int starts;
    const char *home;        /* the active root: Dev /sdcard/berry-os, Normal private */
    const char *code_root;   /* <home>/os */
    const char *other_home;  /* where a switch would move it, or NULL */
    const char *repo;        /* git repo holding code_root, or NULL */
    const char *code_subdir; /* code_root relative to repo */
    const char *last_good;   /* sha or NULL */
    long long last_good_s;
    const char *shipped;     /* shipped version label, or NULL */
    const char *shell;       /* shell for the rescue terminal */
    const char *logs_dir;    /* where "Save logs" writes */
    const char *rollback_backup; /* NULL: rollback stashes (git stash push -u -- <subdir>).
                                  * Set: the host's git has no path-limited stash
                                  * (iOS lg2), so rollback moves <subdir> into this
                                  * dir first, then restores it. */
    const char *storage;     /* NULL: not needed or not known. "ok" | "missing":
                              * the Dev home needs the host's storage permission
                              * (Android) and it is (not) granted. */
    const char *notice;      /* one line for the footer (a refused request), or NULL */
    const char *auto_action; /* run on open as if tapped: "dev" = choose Dev
                              * (storage was just granted), or NULL */
} BerrryRescueInfo;

/* Malloc'd JSON for Options.rescue_info. */
char *berrry_rescue_info_json(const BerrryRescueInfo *info);

/* env.rescue = JSON.parse(info) + env.rescue.act(action, arg) -> {ok, message}
 * through BerrryHost.rescue_action. Only in rescue mode. */
void berrry_rescue_install(JSContext *ctx, JSValue env, const char *info_json);
/* env.system.devMode, and env.system.rescue() (open the rescue screen) when
 * the host has rescue_action. Every env. */
void berrry_mode_install(JSContext *ctx, JSValue env, JSValue system);

/* The built-in rescue widget and the input kernel snapshot it runs on
 * (engine/rescue_js.h, generated by scripts/gen-rescue.sh). */
extern const char *const berrry_rescue_js;
extern const char *const berrry_rescue_kernel_js;

#endif
