/* RescueHost.m -- see RescueHost.h and docs/security-modes.md ("iOS"). JS
 * thread only (Runtime.m calls everything from start_impl/tick_impl and the
 * BerrryHost hooks), so the state below needs no lock. */
#import <Foundation/Foundation.h>
#include <TargetConditionals.h>
#if TARGET_OS_IPHONE
#import <OSLog/OSLog.h>
#endif
#include "RescueHost.h"

#include <errno.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "boot.h"
/* The Mac-side builds of Runtime.m (scripts/build-mac.sh, tools/ios/app-sweep,
 * http-smoke) have neither the virtual path namespace nor OSLog linked. */
#if TARGET_OS_IPHONE
#import "VirtualPaths.h"
#endif

static char g_private[PATH_MAX], g_documents[PATH_MAX], g_shipped[PATH_MAX];
/* Where boot-guard lives: g_private, or g_private/guard-test under the
 * BERRRY_BOOT_GUARD_TEST hook (a UI test drives a real crash loop through
 * relaunches without touching the user's guard; the value "reset" empties
 * that test guard first). */
static char g_guard[PATH_MAX];
static char g_code_root[PATH_MAX];
static int g_editable;                 /* an edit can fix the code root (a checkout) */
static int g_resettable;               /* "Reset to shipped" may replace it */
static int g_screen = IRH_CODE;
static char g_reason[32] = "manual";
static int g_retry;                    /* rescue after a failed load of an editable tree */
static int g_starts;
static int g_restart;
static long long g_loaded_at;          /* monotonic ms of the last code-tree load, 0: none */
static char g_err_seen[64];            /* berrry_last_error() prefix at that point */
static int g_healthy_done;
static char *g_info_json;

static int exists(const char *path) { struct stat st; return stat(path, &st) == 0; }

static void join(char *out, size_t n, const char *a, const char *b) { snprintf(out, n, "%s/%s", a, b); }

/* What the terminal and the rescue screen show: /Documents/..., not the
 * container path whose UUID changes per install (VirtualPaths.h). */
static void shown(const char *real, char *out, size_t n) {
    if (!real || !*real) { if (n) out[0] = 0; return; }
#if TARGET_OS_IPHONE
    if (BerrryVirtualPathsActive()) {
        NSString *v = BerrryVirtualPath([NSString stringWithUTF8String:real]);
        if (v.length) { snprintf(out, n, "%s", v.UTF8String); return; }
    }
#endif
    snprintf(out, n, "%s", real);
}

void irh_init(const char *private_dir, const char *documents, const char *shipped_root) {
    snprintf(g_private, sizeof(g_private), "%s", private_dir ? private_dir : "");
    snprintf(g_documents, sizeof(g_documents), "%s", documents ? documents : "");
    snprintf(g_shipped, sizeof(g_shipped), "%s", shipped_root ? shipped_root : "");
    if (g_private[0]) mkdir(g_private, 0700);
    const char *hook = getenv("BERRRY_BOOT_GUARD_TEST");
    if (g_private[0] && hook && *hook) {
        snprintf(g_guard, sizeof(g_guard), "%s/guard-test", g_private);
        mkdir(g_guard, 0700);
        if (!strcmp(hook, "reset")) berrry_boot_clear(g_guard);   /* a test's clean slate */
    } else {
        snprintf(g_guard, sizeof(g_guard), "%s", g_private);
    }
}

/* XCTest hosts (NativeTests) and the UI tests (BERRRY_TEST_RUN) launch and
 * kill the app far faster than once a minute; they are not crash loops. */
static int under_test(void) {
    const char *hook = getenv("BERRRY_BOOT_GUARD_TEST");
    if (hook && *hook) return 0;
    return getenv("BERRRY_TEST_RUN") || getenv("XCTestConfigurationFilePath") ||
           getenv("XCTestBundlePath") || getenv("XCTestSessionIdentifier");
}

int irh_cold_start(long long now_s) {
    if (!g_guard[0] || under_test()) return 0;
    BerrryBootInfo bi;
    int rescue = berrry_boot_begin(g_guard, now_s, &bi);
    g_starts = bi.starts;
    if (rescue) {
        g_screen = IRH_RESCUE;
        g_retry = 0;
        snprintf(g_reason, sizeof(g_reason), "crash-loop");
        NSLog(@"berrry: boot guard: %d starts without a healthy run in %ds -> rescue",
              bi.starts, BERRRY_BOOT_WINDOW_S);
    }
    return rescue;
}

void irh_set_code_root(const char *root, int editable, int resettable) {
    snprintf(g_code_root, sizeof(g_code_root), "%s", root ? root : "");
    g_editable = editable;
    g_resettable = resettable;
}

int irh_screen(void) { return g_screen; }
const char *irh_reason(void) { return g_reason; }
int irh_dev_mode(void) { return 1; }   /* iOS has one mode: see the doc */

void irh_request_rescue(const char *reason) {
    g_screen = IRH_RESCUE;
    g_retry = 0;
    snprintf(g_reason, sizeof(g_reason), "%s", reason && *reason ? reason : "manual");
    g_restart = 1;
}

int irh_take_restart(void) {
    if (!g_restart) return 0;
    g_restart = 0;
    return 1;
}

int irh_retry_on_edit(void) {
    if (g_screen != IRH_RESCUE || !g_retry) return 0;
    g_screen = IRH_CODE;
    g_retry = 0;
    return 1;
}

/* ---- rescue info ------------------------------------------------------------ */
static void home_dir(char *out, size_t n) {
    char checkout[PATH_MAX], git[PATH_MAX];
    join(checkout, sizeof(checkout), g_documents, "berry-os");
    join(git, sizeof(git), checkout, ".git");
    snprintf(out, n, "%s", exists(git) ? checkout : g_documents);
}

static const char *rescue_info(void) {
    free(g_info_json);
    BerrryBootInfo bi;
    berrry_boot_read(g_guard, &bi);
    char sha[48] = "", repo[PATH_MAX] = "", sub[PATH_MAX] = "";
    if (g_editable && berrry_git_head(g_code_root, sha, sizeof(sha), repo, sizeof(repo))) {
        char real[PATH_MAX];
        const char *c = realpath(g_code_root, real) ? real : g_code_root;
        size_t rl = strlen(repo);
        if (!strncmp(c, repo, rl) && c[rl] == '/') snprintf(sub, sizeof(sub), "%s", c + rl + 1);
    }
    /* Last good only means something for the repo this code tree is in. */
    int good = bi.last_good[0] && repo[0] && sub[0] && !strcmp(bi.last_good_repo, repo);
    char home[PATH_MAX], logs[PATH_MAX], backup[PATH_MAX];
    char home_v[PATH_MAX], code_v[PATH_MAX], repo_v[PATH_MAX], logs_v[PATH_MAX], backup_v[PATH_MAX];
    home_dir(home, sizeof(home));
    join(logs, sizeof(logs), g_documents, "logs");
    join(backup, sizeof(backup), g_documents, "rescue-backup");
    shown(home, home_v, sizeof(home_v));
    shown(g_code_root, code_v, sizeof(code_v));
    shown(repo, repo_v, sizeof(repo_v));
    shown(logs, logs_v, sizeof(logs_v));
    shown(backup, backup_v, sizeof(backup_v));
    BerrryRescueInfo info = {
        .screen = "rescue",
        .reason = g_reason,
        .error = berrry_last_error(),
        .mode = BERRRY_MODE_DEV,
        .can_switch = 0,                       /* one mode on iOS */
        .can_reset = g_resettable && g_shipped[0] && exists(g_shipped),
        .retry = g_retry,
        .starts = g_starts,
        .home = home_v,
        .code_root = code_v,
        .other_home = NULL,
        .repo = repo[0] ? repo_v : NULL,
        .code_subdir = sub[0] ? sub : NULL,
        .last_good = good ? bi.last_good : NULL,
        .last_good_s = good ? bi.last_good_s : 0,
        .shipped = "the copy inside this app",
        .shell = "sh",                         /* the ios_system shell; no rc files */
        .logs_dir = logs_v,
        /* lg2 has no path-limited stash: move the subdir aside instead. */
        .rollback_backup = backup_v,
    };
    g_info_json = berrry_rescue_info_json(&info);
    return g_info_json;
}

void irh_apply_options(Options *opts) {
    opts->rescue = g_screen != IRH_CODE;
    opts->rescue_info = opts->rescue ? rescue_info() : NULL;
    /* Rescue keeps no route session: neither reads nor writes it. */
}

/* ---- health ------------------------------------------------------------------ */
void irh_loaded(int ok, long long now_ms) {
    if (g_screen != IRH_CODE) { g_loaded_at = 0; return; }
    if (ok) {
        g_loaded_at = now_ms > 0 ? now_ms : 1;
        g_healthy_done = 0;
        snprintf(g_err_seen, sizeof(g_err_seen), "%s", berrry_last_error());
        return;
    }
    g_loaded_at = 0;
    g_screen = IRH_RESCUE;
    g_retry = g_editable;   /* the bundle cannot be edited: nothing to retry on */
    snprintf(g_reason, sizeof(g_reason), "load-failed");
    g_restart = 1;
    NSLog(@"berrry: the code tree failed to load -> rescue (%s)", g_code_root);
}

static int error_since_load(void) {
    return strncmp(g_err_seen, berrry_last_error(), sizeof(g_err_seen) - 1) != 0;
}

void irh_tick(long long now_ms) {
    if (!g_loaded_at || g_healthy_done || g_screen != IRH_CODE) return;
    /* A JS error restarts the healthy clock: 60 s clean, not 60 s alive. */
    if (error_since_load()) {
        snprintf(g_err_seen, sizeof(g_err_seen), "%s", berrry_last_error());
        g_loaded_at = now_ms;
        return;
    }
    if (now_ms - g_loaded_at < berrry_boot_healthy_ms()) return;
    g_healthy_done = 1;
    if (!g_guard[0] || under_test()) return;
    berrry_boot_healthy(g_guard, g_code_root, (long long)time(NULL));
    BerrryBootInfo bi;
    berrry_boot_read(g_guard, &bi);
    NSLog(@"berrry: healthy start: boot guard cleared, last good %s",
          bi.last_good[0] ? bi.last_good : "(not a git checkout)");
}

void irh_backgrounded(void) {
    if (!g_loaded_at || g_healthy_done || g_screen != IRH_CODE || !g_guard[0] || under_test()) return;
    if (error_since_load()) return;   /* a broken tree that still runs stays counted */
    berrry_boot_clear(g_guard);
}

/* ---- actions ------------------------------------------------------------------ */
/* The bundle's widgets/ over the Documents checkout's code tree, via a fresh
 * sibling; the old tree goes to Documents/rescue-backup/<stamp>-<name>. */
static int install_shipped(char *msg, size_t n) {
    if (!g_resettable) { snprintf(msg, n, g_editable ? "this code tree is not the app's own checkout"
                                                     : "the code tree is already the copy inside this app"); return 0; }
    if (!g_shipped[0] || !exists(g_shipped)) { snprintf(msg, n, "this build carries no shipped code"); return 0; }
    char fresh[PATH_MAX], backup[PATH_MAX], moved[PATH_MAX] = "";
    snprintf(fresh, sizeof(fresh), "%s.shipped-new", g_code_root);
    join(backup, sizeof(backup), g_documents, "rescue-backup");
    berrry_remove_tree(fresh);
    int files = 0;
    int bad = berrry_copy_tree(g_shipped, fresh, &files);
    if (bad < 0 || files == 0) {
        berrry_remove_tree(fresh);
        snprintf(msg, n, "could not copy the shipped code (%d)", bad);
        return 0;
    }
    if (berrry_move_aside(g_code_root, backup, moved, sizeof(moved)) != 0) {
        berrry_remove_tree(fresh);
        snprintf(msg, n, "could not move the code tree aside: %s", strerror(errno));
        return 0;
    }
    if (rename(fresh, g_code_root) != 0) {
        snprintf(msg, n, "could not install the shipped tree: %s", strerror(errno));
        if (moved[0]) rename(moved, g_code_root);
        return 0;
    }
    char moved_v[PATH_MAX] = "";
    if (moved[0]) shown(moved, moved_v, sizeof(moved_v));
    snprintf(msg, n, "Shipped code installed (%d files)%s%s", files,
             moved[0] ? "; old tree in " : "", moved_v);
    NSLog(@"berrry: rescue: %s", msg);
    return 1;
}

static void copy_file_into(FILE *out, const char *path, long max_tail) {
    FILE *f = fopen(path, "rb");
    if (!f) { fputs("(none)\n", out); return; }
    if (max_tail > 0 && fseek(f, 0, SEEK_END) == 0) {
        long len = ftell(f);
        fseek(f, len > max_tail ? len - max_tail : 0, SEEK_SET);
    }
    char buf[4096];
    size_t got;
    while ((got = fread(buf, 1, sizeof(buf), f)) > 0) fwrite(buf, 1, got, out);
    fclose(f);
}

/* This process's own log (NSLog / os_log), the iOS stand-in for logcat. */
static void write_process_log(FILE *out) {
#if TARGET_OS_IPHONE
    if (@available(iOS 15.0, *)) {
        NSError *error = nil;
        OSLogStore *store = [OSLogStore storeWithScope:OSLogStoreCurrentProcessIdentifier error:&error];
        if (!store) { fprintf(out, "(log store unavailable: %s)\n", error.localizedDescription.UTF8String ?: "?"); return; }
        OSLogEnumerator *entries = [store entriesEnumeratorWithOptions:0
                                                              position:nil
                                                             predicate:nil error:&error];
        NSMutableArray<NSString *> *lines = [NSMutableArray array];
        NSDateFormatter *fmt = [NSDateFormatter new];
        fmt.dateFormat = @"HH:mm:ss.SSS";
        for (OSLogEntry *e in entries) {
            [lines addObject:[NSString stringWithFormat:@"%@ %@", [fmt stringFromDate:e.date], e.composedMessage]];
            if (lines.count > 3000) [lines removeObjectAtIndex:0];
        }
        for (NSString *line in lines) fprintf(out, "%s\n", line.UTF8String);
    } else {
        fputs("(needs iOS 15)\n", out);
    }
#else
    fputs("(not on this host)\n", out);
#endif
}

static int save_logs(char *msg, size_t n) {
    char dir[PATH_MAX], path[PATH_MAX], guard[PATH_MAX], stall[PATH_MAX];
    join(dir, sizeof(dir), g_documents, "logs");
    mkdir(dir, 0755);
    time_t t = time(NULL);
    struct tm tm;
    localtime_r(&t, &tm);
    snprintf(path, sizeof(path), "%s/rescue-%04d%02d%02d-%02d%02d%02d.txt", dir, tm.tm_year + 1900,
             tm.tm_mon + 1, tm.tm_mday, tm.tm_hour, tm.tm_min, tm.tm_sec);
    FILE *f = fopen(path, "w");
    if (!f) { snprintf(msg, n, "cannot write %s: %s", path, strerror(errno)); return 0; }
    fprintf(f, "Berrry OS rescue report (iOS)\nmode: dev\ncode: %s (%s)\nreason: %s\n\nlast JS error:\n%s\n\n",
            g_code_root, g_editable ? "Documents checkout" : "bundled copy", g_reason, berrry_last_error());
    fprintf(f, "rescue info:\n%s\n\nboot guard:\n", g_info_json ? g_info_json : "{}");
    join(guard, sizeof(guard), g_guard, "boot-guard");
    copy_file_into(f, guard, 0);
    fputs("\nstall.log (tail):\n", f);
    join(stall, sizeof(stall), g_documents, "stall.log");
    copy_file_into(f, stall, 16384);
    fputs("\nprocess log (last 3000 entries):\n", f);
    fflush(f);
    @autoreleasepool { write_process_log(f); }
    fclose(f);
    char shown_path[PATH_MAX];
    shown(path, shown_path, sizeof(shown_path));
    snprintf(msg, n, "Saved %s", shown_path);
    return 1;
}

int irh_rescue_action(const char *action, const char *arg, char *msg, size_t n) {
    if (!action) return 0;
    if (!strcmp(action, "restart")) {
        if (g_guard[0]) berrry_boot_clear(g_guard);
        g_screen = IRH_CODE;
        g_retry = 0;
        g_restart = 1;
        snprintf(msg, n, "Starting");
        return 1;
    }
    if (!strcmp(action, "enter")) {
        irh_request_rescue(arg && *arg ? arg : "manual");
        snprintf(msg, n, "Opening rescue");
        return 1;
    }
    if (!strcmp(action, "reset")) {
        if (!install_shipped(msg, n)) return 0;
        if (g_guard[0]) berrry_boot_clear(g_guard);
        g_screen = IRH_CODE;
        g_restart = 1;
        return 1;
    }
    if (!strcmp(action, "logs")) return save_logs(msg, n);
    if (!strcmp(action, "mode") || !strcmp(action, "choose")) {
        snprintf(msg, n, "iOS has one mode: the code already lives in this app's own container");
        return 0;
    }
    snprintf(msg, n, "unknown action %s", action);
    return 0;
}
