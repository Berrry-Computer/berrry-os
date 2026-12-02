/* The iOS boot guard + rescue policy (hosts/ios/RescueHost.m) on the Mac, against
 * the real engine pieces (engine/boot.c): crash loop, clean background, JS
 * errors, healthy + last good, load failure + retry, reset to shipped, logs.
 * Each case runs in its own forked process (RescueHost keeps process state).
 * Run: bash tools/ios/test-rescue-host.sh */
#import <Foundation/Foundation.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

#include "boot.h"
#include "../../hosts/ios/RescueHost.h"

static char root[1024], priv[1100], docs[1100], shipped[1100], repo[1100], code[1200];
static int failures;

#define CHECK(cond) do { if (!(cond)) { fprintf(stderr, "  FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); exit(1); } } while (0)

static void sh(const char *fmt, ...) {
    char cmd[4096];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(cmd, sizeof(cmd), fmt, ap);
    va_end(ap);
    if (system(cmd) != 0) { fprintf(stderr, "  command failed: %s\n", cmd); exit(1); }
}

static int exists(const char *p) { struct stat st; return stat(p, &st) == 0; }

static char *slurp(const char *p) {
    FILE *f = fopen(p, "rb");
    if (!f) return NULL;
    static char buf[1 << 16];
    size_t n = fread(buf, 1, sizeof(buf) - 1, f);
    buf[n] = 0;
    fclose(f);
    return buf;
}

static int pending_starts(void) {
    BerrryBootInfo bi;
    berrry_boot_read(priv, &bi);
    return bi.starts;
}

/* A fresh world per case: private dir, Documents with a git checkout whose
 * code tree is .../vibe/android/eink/minimal_phone, and a shipped copy. */
static void fresh(void) {
    sh("rm -rf '%s' && mkdir -p '%s' '%s' '%s'", root, priv, docs, shipped);
    sh("mkdir -p '%s/lib' && echo good > '%s/lib/_stdlib.js'", code, code);
    sh("cd '%s' && git init -q && git -c user.name=t -c user.email=t@t add -A && "
       "git -c user.name=t -c user.email=t@t commit -qm good", repo);
    sh("mkdir -p '%s/lib' && echo shipped > '%s/lib/_stdlib.js' && echo s > '%s/README'", shipped, shipped, shipped);
    irh_init(priv, docs, shipped);
    irh_set_code_root(code, 1, 1);
}

static void run(const char *name, void (*fn)(void)) {
    fflush(stdout);
    pid_t pid = fork();
    if (pid == 0) { fresh(); fn(); exit(0); }
    int status = 0;
    waitpid(pid, &status, 0);
    int ok = WIFEXITED(status) && WEXITSTATUS(status) == 0;
    printf("%s %s\n", ok ? "PASS" : "FAIL", name);
    if (!ok) failures++;
}

/* ---- cases -------------------------------------------------------------------- */
static void crash_loop(void) {
    long long t = 1000000;
    CHECK(irh_cold_start(t) == 0);
    CHECK(irh_cold_start(t + 5) == 0);
    CHECK(irh_cold_start(t + 10) == 0);
    CHECK(irh_screen() == IRH_CODE);
    CHECK(irh_cold_start(t + 15) == 1);
    CHECK(irh_screen() == IRH_RESCUE);
    CHECK(!strcmp(irh_reason(), "crash-loop"));
    Options o = {0};
    irh_apply_options(&o);
    CHECK(o.rescue == 1);
    CHECK(strstr(o.rescue_info, "\"reason\":\"crash-loop\""));
    CHECK(strstr(o.rescue_info, "\"canSwitch\":0"));
    CHECK(strstr(o.rescue_info, "\"canReset\":1"));
    CHECK(strstr(o.rescue_info, "\"rollbackBackup\":\""));
    CHECK(strstr(o.rescue_info, "\"codeSubdir\":\"vibe/android/eink/minimal_phone\""));
    CHECK(strstr(o.rescue_info, "\"lastGood\":null"));   /* never healthy yet */
}

static void window_expires(void) {
    long long t = 1000000;
    for (int i = 0; i < 3; i++) CHECK(irh_cold_start(t + i) == 0);
    CHECK(irh_cold_start(t + BERRRY_BOOT_WINDOW_S + 10) == 0);   /* the old starts aged out */
}

static void clean_background_does_not_count(void) {
    long long t = 1000000;
    CHECK(irh_cold_start(t) == 0);
    irh_loaded(1, 5000);
    irh_backgrounded();               /* iOS may now kill it: not a crash */
    CHECK(pending_starts() == 0);
    for (int i = 1; i <= 3; i++) CHECK(irh_cold_start(t + i) == 0);
    CHECK(irh_cold_start(t + 4) == 1);  /* foreground deaths still count */
}

static void background_after_js_error_counts(void) {
    CHECK(irh_cold_start(1000000) == 0);
    irh_loaded(1, 5000);
    berrry_note_error("TypeError: home widget threw", NULL);
    irh_backgrounded();
    CHECK(pending_starts() == 1);
}

static void background_before_load_counts(void) {
    CHECK(irh_cold_start(1000000) == 0);
    irh_backgrounded();               /* never loaded the code tree */
    CHECK(pending_starts() == 1);
}

static void healthy_records_last_good(void) {
    setenv("BERRRY_BOOT_HEALTHY_MS", "50", 1);
    CHECK(irh_cold_start(1000000) == 0);
    CHECK(irh_cold_start(1000001) == 0);
    irh_loaded(1, 10000);
    irh_tick(10040);
    CHECK(pending_starts() == 2);
    berrry_note_error("ReferenceError: x", NULL);   /* restarts the clean clock */
    irh_tick(10045);
    irh_tick(10080);
    CHECK(pending_starts() == 2);
    irh_tick(10100);
    CHECK(pending_starts() == 0);
    BerrryBootInfo bi;
    berrry_boot_read(priv, &bi);
    char head[64] = "";
    FILE *p = popen([[NSString stringWithFormat:@"git -C '%s' rev-parse HEAD", repo] UTF8String], "r");
    CHECK(p && fgets(head, sizeof(head), p));
    pclose(p);
    head[strcspn(head, "\n")] = 0;
    CHECK(!strcmp(bi.last_good, head));
    Options o = {0};
    irh_request_rescue("manual");
    CHECK(irh_take_restart() == 1);
    CHECK(irh_take_restart() == 0);
    irh_apply_options(&o);
    char want[128];
    snprintf(want, sizeof(want), "\"lastGood\":\"%s\"", head);
    CHECK(strstr(o.rescue_info, want));
    CHECK(strstr(o.rescue_info, "\"reason\":\"manual\""));
}

static void load_failure_retries_on_edit(void) {
    CHECK(irh_cold_start(1000000) == 0);
    irh_loaded(0, 5000);
    CHECK(irh_screen() == IRH_RESCUE);
    CHECK(!strcmp(irh_reason(), "load-failed"));
    CHECK(irh_take_restart() == 1);
    Options o = {0};
    irh_apply_options(&o);
    CHECK(strstr(o.rescue_info, "\"retry\":1"));
    CHECK(irh_retry_on_edit() == 1);
    CHECK(irh_screen() == IRH_CODE);
    CHECK(irh_retry_on_edit() == 0);
}

static void bundled_load_failure_has_nothing_to_retry(void) {
    irh_set_code_root(shipped, 0, 0);
    irh_loaded(0, 5000);
    CHECK(irh_screen() == IRH_RESCUE);
    CHECK(irh_retry_on_edit() == 0);
    Options o = {0};
    irh_apply_options(&o);
    CHECK(strstr(o.rescue_info, "\"canReset\":0"));
    CHECK(strstr(o.rescue_info, "\"repo\":null"));
    char msg[256];
    CHECK(irh_rescue_action("reset", NULL, msg, sizeof(msg)) == 0);
}

static void reset_to_shipped(void) {
    sh("echo broken > '%s/lib/_stdlib.js' && echo mine > '%s/untracked.js'", code, code);
    char msg[512];
    CHECK(irh_rescue_action("reset", NULL, msg, sizeof(msg)) == 1);
    CHECK(irh_take_restart() == 1);
    CHECK(irh_screen() == IRH_CODE);
    char p[1400];
    snprintf(p, sizeof(p), "%s/lib/_stdlib.js", code);
    CHECK(!strcmp(slurp(p), "shipped\n"));
    snprintf(p, sizeof(p), "%s/README", code);
    CHECK(exists(p));
    /* The old tree, untracked file included, is in Documents/rescue-backup. */
    char cmd[1400];
    snprintf(cmd, sizeof(cmd), "ls '%s/rescue-backup'/*-minimal_phone/untracked.js >/dev/null 2>&1", docs);
    CHECK(system(cmd) == 0);
    CHECK(strstr(msg, "old tree in"));
}

static void restart_clears_guard(void) {
    for (int i = 0; i < 3; i++) irh_cold_start(1000000 + i);
    CHECK(irh_cold_start(1000003) == 1);
    char msg[256];
    CHECK(irh_rescue_action("restart", NULL, msg, sizeof(msg)) == 1);
    CHECK(irh_screen() == IRH_CODE);
    CHECK(irh_take_restart() == 1);
    CHECK(pending_starts() == 0);
}

static void logs_and_unsupported(void) {
    berrry_note_error("Error: last one", NULL);
    char msg[1024];
    CHECK(irh_rescue_action("logs", NULL, msg, sizeof(msg)) == 1);
    CHECK(!strncmp(msg, "Saved ", 6));
    char cmd[1400];
    snprintf(cmd, sizeof(cmd), "grep -q 'Error: last one' '%s'/logs/rescue-*.txt", docs);
    CHECK(system(cmd) == 0);
    CHECK(irh_rescue_action("mode", "normal", msg, sizeof(msg)) == 0);
    CHECK(strstr(msg, "one mode"));
    CHECK(irh_rescue_action("choose", "dev", msg, sizeof(msg)) == 0);
    CHECK(irh_rescue_action("enter", "settings", msg, sizeof(msg)) == 1);
    CHECK(irh_screen() == IRH_RESCUE && !strcmp(irh_reason(), "settings"));
    CHECK(irh_dev_mode() == 1);
}

static void tests_do_not_count(void) {
    setenv("XCTestConfigurationFilePath", "/x", 1);
    for (int i = 0; i < 6; i++) CHECK(irh_cold_start(1000000 + i) == 0);
    CHECK(pending_starts() == 0);
}

static void test_hook_counts_in_its_own_file(void) {
    setenv("XCTestConfigurationFilePath", "/x", 1);
    setenv("BERRRY_BOOT_GUARD_TEST", "1", 1);
    irh_init(priv, docs, shipped);
    for (int i = 0; i < 3; i++) CHECK(irh_cold_start(1000000 + i) == 0);
    CHECK(irh_cold_start(1000003) == 1);
    CHECK(pending_starts() == 0);              /* the real guard is untouched */
    char p[1300];
    snprintf(p, sizeof(p), "%s/guard-test/boot-guard", priv);
    CHECK(exists(p));
    setenv("BERRRY_BOOT_GUARD_TEST", "reset", 1);
    irh_init(priv, docs, shipped);             /* the next launch, with reset */
    CHECK(irh_cold_start(1000004) == 0);
}

static void guard_off(void) {
    setenv("BERRRY_BOOT_GUARD", "0", 1);
    for (int i = 0; i < 6; i++) CHECK(irh_cold_start(1000000 + i) == 0);
}

int main(int argc, char **argv) {
    (void)argc;
    unsetenv("BERRRY_TEST_RUN");
    unsetenv("XCTestConfigurationFilePath");
    unsetenv("BERRRY_BOOT_GUARD");
    unsetenv("BERRRY_BOOT_HEALTHY_MS");
    unsetenv("BERRRY_BOOT_GUARD_TEST");
    snprintf(root, sizeof(root), "%s", argv[1] ? argv[1] : "/tmp/berrry-rescue-host-test");
    snprintf(priv, sizeof(priv), "%s/Library/berrry", root);
    snprintf(docs, sizeof(docs), "%s/Documents", root);
    snprintf(shipped, sizeof(shipped), "%s/App.app/widgets", root);
    snprintf(repo, sizeof(repo), "%s/berry-os", docs);
    snprintf(code, sizeof(code), "%s/vibe/android/eink/minimal_phone", repo);
    run("crash loop: 3 unhealthy starts in 120 s -> rescue", crash_loop);
    run("starts older than the window age out", window_expires);
    run("a clean background does not count", clean_background_does_not_count);
    run("a background after a JS error still counts", background_after_js_error_counts);
    run("a background before the code tree loaded still counts", background_before_load_counts);
    run("60 s clean -> healthy, last good recorded", healthy_records_last_good);
    run("load failure -> rescue, an edit retries", load_failure_retries_on_edit);
    run("bundled tree: no retry, no reset", bundled_load_failure_has_nothing_to_retry);
    run("reset to shipped moves the old tree aside", reset_to_shipped);
    run("Start clears the guard", restart_clears_guard);
    run("logs, mode/choose refused, enter, devMode", logs_and_unsupported);
    run("XCTest launches do not count", tests_do_not_count);
    run("BERRRY_BOOT_GUARD_TEST: counts under test, separate file, reset", test_hook_counts_in_its_own_file);
    run("BERRRY_BOOT_GUARD=0", guard_off);
    printf("%d failed\n", failures);
    return failures ? 1 : 0;
}
