/* The Mac host's agent support: see MacAgents.h and docs/mac-berrry-os.md
 * section 6. Nothing here reads or writes the agents' credentials: the
 * login check runs the CLI's own status command and keeps one boolean. */
#import <AppKit/AppKit.h>
#import <sqlite3.h>
#include <errno.h>
#include <fcntl.h>
#include <pwd.h>
#include <signal.h>
#include <spawn.h>
#include <sys/file.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>
#import "MacAgents.h"
#include "../pty_posix.h"
#include "engine.h"

extern char **environ;

/* ---- the login-shell probe -------------------------------------------- */

static pthread_mutex_t probe_mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t probe_cond = PTHREAD_COND_INITIALIZER;
static int probe_running, probe_done;
static NSDictionary<NSString *, NSString *> *probe_env;   // nil: the probe failed
static NSDictionary<NSString *, NSString *> *probe_bins;  // claude/codex -> path
static char **child_envp[2];                             // [0] terminal, [1] dumb
static NSMutableDictionary *login_state;                 // provider -> @"in"|@"out"|@"checking"|@"unknown"

static NSString *login_shell(void) {
    struct passwd *pw = getpwuid(getuid());
    NSString *sh = pw && pw->pw_shell && *pw->pw_shell ? @(pw->pw_shell) : nil;
    if (!sh || access(sh.fileSystemRepresentation, X_OK) != 0) sh = NSProcessInfo.processInfo.environment[@"SHELL"];
    if (!sh.length || access(sh.fileSystemRepresentation, X_OK) != 0) sh = @"/bin/zsh";
    return sh;
}

static NSString *real_home(void) {
    struct passwd *pw = getpwuid(getuid());
    return pw && pw->pw_dir ? @(pw->pw_dir) : NSHomeDirectory();
}

/* Run argv with stdin /dev/null, stdout captured, stderr dropped; kill the
 * process group after timeout_ms. Returns the output (nil on spawn failure)
 * and the exit status in *status (-1 when killed). */
static NSData *run_capture(NSArray<NSString *> *argv, char *const *envp, NSString *dir, int timeout_ms, int *status) {
    int out[2];
    if (pipe(out) != 0) return nil;
    posix_spawn_file_actions_t fa;
    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_addopen(&fa, 0, "/dev/null", O_RDONLY, 0);
    posix_spawn_file_actions_adddup2(&fa, out[1], 1);
    posix_spawn_file_actions_addopen(&fa, 2, "/dev/null", O_WRONLY, 0);
    posix_spawn_file_actions_addclose(&fa, out[0]);
    posix_spawn_file_actions_addclose(&fa, out[1]);
    if (dir.length) posix_spawn_file_actions_addchdir_np(&fa, dir.fileSystemRepresentation);
    posix_spawnattr_t at;
    posix_spawnattr_init(&at);
    // Its own session: no controlling tty, so an interactive rc never stops
    // on job control, and the whole group can be killed at the deadline.
    posix_spawnattr_setflags(&at, POSIX_SPAWN_SETSID | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_CLOEXEC_DEFAULT);
    sigset_t none; sigemptyset(&none);
    posix_spawnattr_setsigmask(&at, &none);
    char **cargv = calloc(argv.count + 1, sizeof(char *));
    for (NSUInteger i = 0; i < argv.count; i++) cargv[i] = strdup(argv[i].UTF8String);
    pid_t pid = 0;
    int rc = posix_spawn(&pid, cargv[0], &fa, &at, cargv, envp ? envp : environ);
    for (NSUInteger i = 0; i < argv.count; i++) free(cargv[i]);
    free(cargv);
    posix_spawn_file_actions_destroy(&fa);
    posix_spawnattr_destroy(&at);
    close(out[1]);
    if (rc != 0) { close(out[0]); return nil; }
    fcntl(out[0], F_SETFL, fcntl(out[0], F_GETFL) | O_NONBLOCK);
    NSMutableData *data = [NSMutableData data];
    long long deadline = monotonic_ms() + timeout_ms;
    int killed = 0, st = 0, reaped = 0;
    char buf[16384];
    for (;;) {
        ssize_t n = read(out[0], buf, sizeof(buf));
        if (n > 0) { if (data.length < (8u << 20)) [data appendBytes:buf length:(NSUInteger)n]; continue; }
        if (n == 0) break;   // EOF: every writer is gone
        if (errno != EAGAIN && errno != EINTR) break;
        if (waitpid(pid, &st, WNOHANG) == pid) { reaped = 1; }
        if (monotonic_ms() > deadline) { kill(-pid, SIGKILL); kill(pid, SIGKILL); killed = 1; break; }
        usleep(5000);
    }
    close(out[0]);
    if (!reaped) {
        // A grandchild may hold the pipe after the shell exited; give it the rest of the budget.
        while (waitpid(pid, &st, WNOHANG) == 0) {
            if (monotonic_ms() > deadline + 200) { kill(-pid, SIGKILL); kill(pid, SIGKILL); killed = 1; waitpid(pid, &st, 0); break; }
            usleep(5000);
        }
    }
    if (status) *status = killed ? -1 : (WIFEXITED(st) ? WEXITSTATUS(st) : -1);
    return data;
}

/* PATH search in a probed PATH, for `command -v` answers that are aliases
 * or functions rather than files. */
static NSString *search_path(NSString *name, NSString *path) {
    for (NSString *dir in [path componentsSeparatedByString:@":"]) {
        if (!dir.length) continue;
        NSString *p = [dir stringByAppendingPathComponent:name];
        if (access(p.fileSystemRepresentation, X_OK) == 0) return p;
    }
    return nil;
}

/* Where the installers put them when the probe found nothing
 * (docs/mac-berrry-os.md, "Finding them"). */
static NSString *known_path(NSString *name) {
    NSString *home = real_home();
    NSArray *dirs = @[[home stringByAppendingPathComponent:@".local/bin"],
                      [home stringByAppendingPathComponent:@".claude/local"],
                      @"/opt/homebrew/bin", @"/usr/local/bin",
                      [home stringByAppendingPathComponent:@".npm-global/bin"],
                      [home stringByAppendingPathComponent:@".bun/bin"]];
    for (NSString *dir in dirs) {
        NSString *p = [dir stringByAppendingPathComponent:name];
        if (access(p.fileSystemRepresentation, X_OK) == 0) return p;
    }
    return nil;
}

/* `grok` is also the name of an unrelated Homebrew log-pattern tool, so a
 * grok on PATH counts only when `grok --version` says it is xAI's Grok Build.
 * That build prints "Grok Build - v1.0.116" or clap's "grok 1.0.116
 * (d45bc0d81417)" (a version plus a commit hash); anything else is rejected. */
static int grok_is_xai(NSString *path) {
    if (!path.length) return 0;
    int status = 0;
    NSData *out = run_capture(@[path, @"--version"], NULL, real_home(), 3000, &status);
    if (!out || status != 0) return 0;
    NSString *s = [[NSString alloc] initWithData:out encoding:NSUTF8StringEncoding];
    if (!s) return 0;
    NSRegularExpression *re = [NSRegularExpression
        regularExpressionWithPattern:@"(Grok Build - v[0-9]+\\.[0-9]+\\.[0-9]+|^grok [0-9]+\\.[0-9]+\\.[0-9]+ \\([0-9a-f]{7,40}\\))"
                             options:NSRegularExpressionAnchorsMatchLines error:NULL];
    return [re firstMatchInString:s options:0 range:NSMakeRange(0, s.length)] != nil;
}

static char **make_envp(NSDictionary<NSString *, NSString *> *base, NSDictionary<NSString *, NSString *> *set) {
    NSMutableDictionary *all = [NSMutableDictionary dictionary];
    if (base) [all addEntriesFromDictionary:base];
    else for (char **e = environ; *e; e++) {
        NSString *kv = @(*e);
        NSRange eq = [kv rangeOfString:@"="];
        if (kv && eq.location != NSNotFound) all[[kv substringToIndex:eq.location]] = [kv substringFromIndex:eq.location + 1];
    }
    // This process's own variables are not the child's.
    for (NSString *k in all.allKeys)
        if ([k hasPrefix:@"BERRRY_MAC_DRIVE"] || [k isEqual:@"BERRRY_WINDOW"] || [k hasPrefix:@"__CF"] ||
            [k isEqual:@"XPC_SERVICE_NAME"] || [k isEqual:@"SHLVL"] || [k isEqual:@"_"] || [k isEqual:@"OLDPWD"] ||
            [k isEqual:@"PWD"])
            [all removeObjectForKey:k];
    [all addEntriesFromDictionary:set];
    if (!all[@"LANG"]) all[@"LANG"] = @"en_US.UTF-8";
    if (!all[@"HOME"]) all[@"HOME"] = real_home();
    char **envp = calloc(all.count + 1, sizeof(char *));
    NSUInteger i = 0;
    for (NSString *k in all) envp[i++] = strdup([NSString stringWithFormat:@"%@=%@", k, all[k]].UTF8String);
    return envp;
}

static void rebuild_child_envps(void) {
    NSDictionary *term = @{@"TERM": @"xterm-256color", @"COLORTERM": @"truecolor", @"BERRRY_OS": @"mac"};
    NSDictionary *dumb = @{@"TERM": @"dumb", @"PAGER": @"cat", @"BERRRY_OS": @"mac"};
    // The old arrays are leaked on purpose: a fork on another thread may be reading them.
    child_envp[0] = make_envp(probe_env, term);
    child_envp[1] = make_envp(probe_env, dumb);
}

#define SENTINEL "__BERRRY_PROBE_7f3a__"

static void probe_run(void) {
    NSString *shell = login_shell();
    // Print a sentinel first: rc files print banners, prompts and junk.
    NSString *script = @"printf '\\n%s\\n' '" SENTINEL "'; /usr/bin/env -0; printf '\\n%s\\n' '" SENTINEL "';"
                        " for c in claude codex grok; do printf '%s=%s\\n' \"$c\" \"$(command -v \"$c\" 2>/dev/null)\"; done";
    int status = 0;
    long long t0 = monotonic_ms();
    NSData *out = run_capture(@[shell, @"-l", @"-i", @"-c", script], NULL, real_home(), 5000, &status);
    NSMutableDictionary *env = nil, *bins = [NSMutableDictionary dictionary];
    NSData *mark = [@"\n" SENTINEL "\n" dataUsingEncoding:NSUTF8StringEncoding];
    NSRange a = out ? [out rangeOfData:mark options:0 range:NSMakeRange(0, out.length)] : NSMakeRange(NSNotFound, 0);
    NSRange b = a.location != NSNotFound
        ? [out rangeOfData:mark options:0 range:NSMakeRange(NSMaxRange(a), out.length - NSMaxRange(a))]
        : NSMakeRange(NSNotFound, 0);
    if (b.location != NSNotFound) {
        env = [NSMutableDictionary dictionary];
        NSData *block = [out subdataWithRange:NSMakeRange(NSMaxRange(a), b.location - NSMaxRange(a))];
        const char *p = block.bytes, *end = p + block.length;
        while (p < end) {
            const char *z = memchr(p, 0, (size_t)(end - p));
            if (!z) z = end;
            NSString *kv = [[NSString alloc] initWithBytes:p length:(NSUInteger)(z - p) encoding:NSUTF8StringEncoding];
            NSRange eq = kv ? [kv rangeOfString:@"="] : NSMakeRange(NSNotFound, 0);
            if (eq.location != NSNotFound && eq.location > 0)
                env[[kv substringToIndex:eq.location]] = [kv substringFromIndex:eq.location + 1];
            p = z + 1;
        }
        NSString *tail = [[NSString alloc] initWithData:[out subdataWithRange:NSMakeRange(NSMaxRange(b), out.length - NSMaxRange(b))]
                                               encoding:NSUTF8StringEncoding];
        for (NSString *line in [tail componentsSeparatedByString:@"\n"]) {
            NSRange eq = [line rangeOfString:@"="];
            if (eq.location == NSNotFound) continue;
            NSString *name = [line substringToIndex:eq.location], *val = [line substringFromIndex:eq.location + 1];
            if (![name isEqual:@"claude"] && ![name isEqual:@"codex"] && ![name isEqual:@"grok"]) continue;
            if (![val hasPrefix:@"/"] || access(val.fileSystemRepresentation, X_OK) != 0) continue;
            if ([name isEqual:@"grok"] && !grok_is_xai(val)) continue;
            bins[name] = val;
        }
        // The interactive shell's own state is not an environment to pass on.
        for (NSString *k in @[@"PS1", @"PS2", @"PROMPT", @"RPROMPT", @"SHLVL", @"_", @"OLDPWD", @"PWD", @"TERM", @"TERM_PROGRAM"])
            [env removeObjectForKey:k];
    }
    for (NSString *name in @[@"claude", @"codex", @"grok"]) {
        if (bins[name]) continue;
        NSString *p = env[@"PATH"] ? search_path(name, env[@"PATH"]) : nil;
        if (!p) p = known_path(name);
        if ([name isEqual:@"grok"]) {
            // The first grok found may be the Homebrew one: try the installer's own paths too.
            NSString *home = real_home();
            NSArray *cands = @[p ?: @"", known_path(name) ?: @"",
                               [home stringByAppendingPathComponent:@".grok/bin/grok"],
                               [home stringByAppendingPathComponent:@".local/bin/grok"]];
            p = nil;
            for (NSString *c in cands) {
                if (c.length && access(c.fileSystemRepresentation, X_OK) == 0 && grok_is_xai(c)) { p = c; break; }
            }
        }
        if (p) bins[name] = p;
    }
    printf("mac agents: login-shell probe %s in %lld ms (%s), claude=%s codex=%s\n",
           env ? "ok" : "failed", monotonic_ms() - t0, shell.UTF8String,
           bins[@"claude"] ? "found" : "missing", bins[@"codex"] ? "found" : "missing");
    pthread_mutex_lock(&probe_mutex);
    probe_env = env;
    probe_bins = bins;
    rebuild_child_envps();
    probe_running = 0;
    probe_done = 1;
    pthread_cond_broadcast(&probe_cond);
    pthread_mutex_unlock(&probe_mutex);
}

void berrry_mac_probe_start(int force) {
    pthread_mutex_lock(&probe_mutex);
    if (!child_envp[0]) rebuild_child_envps();   // this process's env until the probe answers
    if (probe_running || (probe_done && !force)) { pthread_mutex_unlock(&probe_mutex); return; }
    probe_running = 1;
    if (!login_state) login_state = [NSMutableDictionary dictionary];
    if (force) @synchronized (login_state) { [login_state removeAllObjects]; }
    pthread_mutex_unlock(&probe_mutex);
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{ probe_run(); });
}

int berrry_mac_probe_wait(int ms) {
    berrry_mac_probe_start(0);
    struct timespec until;
    clock_gettime(CLOCK_REALTIME, &until);
    until.tv_sec += ms / 1000;
    until.tv_nsec += (long)(ms % 1000) * 1000000L;
    if (until.tv_nsec >= 1000000000L) { until.tv_sec++; until.tv_nsec -= 1000000000L; }
    pthread_mutex_lock(&probe_mutex);
    while (!probe_done) if (pthread_cond_timedwait(&probe_cond, &probe_mutex, &until) != 0) break;
    int done = probe_done;
    pthread_mutex_unlock(&probe_mutex);
    return done;
}

char *const *berrry_mac_child_envp(const char *term) {
    pthread_mutex_lock(&probe_mutex);
    if (!child_envp[0]) rebuild_child_envps();
    char **e = child_envp[term && !strcmp(term, "dumb") ? 1 : 0];
    pthread_mutex_unlock(&probe_mutex);
    return e;
}

/* ---- terminal hooks ----------------------------------------------------- */

static int pty_write_budget(BerrryTerminal *t, const char *data, size_t len, int budget_ms) {
    size_t off = 0;
    long long deadline = monotonic_ms() + budget_ms;
    while (off < len) {
        ssize_t n = write(t->master_fd, data + off, len - off);
        if (n > 0) { off += (size_t)n; continue; }
        if (n < 0 && errno == EINTR) continue;
        if (n < 0 && errno == EAGAIN && monotonic_ms() < deadline) { usleep(1000); continue; }
        break;
    }
    return off == len;
}

/* A paste is one framed write; a big one into an agent that reads in
 * chunks needs more than the 200 ms a keystroke gets. */
int berrry_mac_term_paste(BerrryTerminal *t, const char *data, size_t len) {
    if (!t || t->master_fd < 0) return 0;
    return pty_write_budget(t, data, len, 3000);
}

/* Ctrl-letter. The byte goes to the tty as typed (the line discipline turns
 * ^C into SIGINT itself, a raw-mode TUI reads it). If the child stopped
 * reading and the input queue is full, the byte cannot get in: then a
 * signal key still signals the foreground job, as long as the tty would
 * have (ISIG). */
void berrry_mac_term_control(BerrryTerminal *t, unsigned char byte) {
    if (!t || t->master_fd < 0) return;
    char c = (char)byte;
    if (pty_write_budget(t, &c, 1, 50)) return;
    struct termios tio;
    if (tcgetattr(t->master_fd, &tio) != 0 || !(tio.c_lflag & ISIG)) return;
    int sig = 0;
    if (byte == tio.c_cc[VINTR]) sig = SIGINT;
    else if (byte == tio.c_cc[VQUIT]) sig = SIGQUIT;
    else if (byte == tio.c_cc[VSUSP]) sig = SIGTSTP;
    pid_t pg = sig ? tcgetpgrp(t->master_fd) : -1;
    if (pg > 0) kill(-pg, sig);
}

static NSString *sh_quote(NSString *s) {
    return [NSString stringWithFormat:@"'%@'", [s stringByReplacingOccurrencesOfString:@"'" withString:@"'\\''"]];
}

int berrry_mac_term_execute(BerrryTerminal *t, const char *argv_json, const char *shell, const char *dir) {
    if (!t || !argv_json) return 0;
    NSData *data = [@(argv_json) dataUsingEncoding:NSUTF8StringEncoding];
    NSArray *args = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
    if (![args isKindOfClass:NSArray.class] || !args.count || args.count > 256) return 0;
    NSMutableArray *quoted = [NSMutableArray array];
    for (id a in args) {
        if (![a isKindOfClass:NSString.class] || [a rangeOfString:@"\0"].location != NSNotFound) return 0;
        [quoted addObject:sh_quote(a)];
    }
    NSString *sh = shell && *shell ? @(shell) : login_shell();
    // The agent runs with the person's rc applied; when it exits the tab is
    // a normal login shell in the same directory, not a dead tab.
    NSString *script = [NSString stringWithFormat:@"%@; exec %@ -l", [quoted componentsJoinedByString:@" "], sh_quote(sh)];
    char *const *envp = berrry_mac_child_envp("xterm");
    // Everything the child needs is built before the fork.
    char *path = strdup(sh.fileSystemRepresentation);
    const char *base = strrchr(path, '/');
    char *argv0 = strdup(base ? base + 1 : path);
    char *cscript = strdup(script.UTF8String);
    char *cdir = strdup(dir && *dir ? dir : "/");
    char *const argv[] = { argv0, "-l", "-i", "-c", cscript, NULL };

    // Replace whatever runs in the tab now (a just-started shell).
    if (t->alive) berrry_pty_stop(t);
    if (t->master_fd >= 0) { close(t->master_fd); t->master_fd = -1; }
    t->alive = 0;
    t->child_pid = 0;
    pid_t pid = berrry_pty_fork(t);
    if (pid == 0) {
        if (chdir(cdir) != 0) (void)chdir("/");
        execve(path, argv, envp);
        _exit(127);
    }
    free(path); free(argv0); free(cscript); free(cdir);
    return pid > 0;
}

/* ---- projects ----------------------------------------------------------- */

static NSString *project;          // this window's project (canonical)
static int project_lock_fd = -1;
static NSString *const RecentKey = @"BerrryAgentRecentProjects";

NSString *BerrryMacProject(void) { return project; }

static NSString *canonical(NSString *path) {
    if (![path isKindOfClass:NSString.class] || !path.length) return nil;
    char buf[PATH_MAX];
    if (!realpath(path.stringByExpandingTildeInPath.fileSystemRepresentation, buf)) return nil;
    BOOL dir = NO;
    if (![NSFileManager.defaultManager fileExistsAtPath:@(buf) isDirectory:&dir] || !dir) return nil;
    return @(buf);
}

/* Claude Code's project dir name: the cwd with every non-alphanumeric
 * character as '-' (also what names a project's lock and state dir). */
NSString *BerrryMacProjectSlug(NSString *path) {
    NSMutableString *s = [NSMutableString stringWithCapacity:path.length];
    for (NSUInteger i = 0; i < path.length; i++) {
        unichar c = [path characterAtIndex:i];
        BOOL ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9');
        [s appendFormat:@"%C", (unichar)(ok ? c : '-')];
    }
    return s;
}

static void note_recent(NSString *path) {
    NSUserDefaults *d = NSUserDefaults.standardUserDefaults;
    NSMutableArray *list = [[d arrayForKey:RecentKey] ?: @[] mutableCopy];
    [list removeObject:path];
    [list insertObject:path atIndex:0];
    while (list.count > 12) [list removeLastObject];
    [d setObject:list forKey:RecentKey];
    [NSDocumentController.sharedDocumentController noteNewRecentDocumentURL:[NSURL fileURLWithPath:path isDirectory:YES]];
}

static NSString *lock_dir_path;
static NSString *lock_path(NSString *path) {
    return [lock_dir_path stringByAppendingPathComponent:[BerrryMacProjectSlug(path) stringByAppendingString:@".lock"]];
}

/* The pid holding path's lock, or 0 when nobody does. */
static pid_t lock_holder(NSString *path) {
    if (!lock_dir_path) return 0;
    int fd = open(lock_path(path).fileSystemRepresentation, O_RDONLY);
    if (fd < 0) return 0;
    pid_t pid = 0;
    if (flock(fd, LOCK_SH | LOCK_NB) != 0) {
        char buf[32] = {0};
        if (read(fd, buf, sizeof(buf) - 1) > 0) pid = (pid_t)atoi(buf);
        if (pid <= 0) pid = -1;
    } else {
        flock(fd, LOCK_UN);
    }
    close(fd);
    return pid;
}

static BOOL activate_holder(NSString *path) {
    pid_t pid = lock_holder(path);
    if (pid == 0 || pid == getpid()) return NO;
    NSRunningApplication *app = pid > 0 ? [NSRunningApplication runningApplicationWithProcessIdentifier:pid] : nil;
    [app activateWithOptions:NSApplicationActivateAllWindows];
    return YES;
}

BOOL BerrryMacClaimProject(NSString *path, NSString *lockDir) {
    NSString *p = canonical(path);
    if (!p) return NO;
    lock_dir_path = [lockDir copy];
    if (lockDir) {
        [NSFileManager.defaultManager createDirectoryAtPath:lockDir withIntermediateDirectories:YES attributes:nil error:nil];
        int fd = open(lock_path(p).fileSystemRepresentation, O_RDWR | O_CREAT | O_CLOEXEC, 0600);
        if (fd < 0) return NO;
        if (flock(fd, LOCK_EX | LOCK_NB) != 0) {
            close(fd);
            activate_holder(p);
            return NO;
        }
        char buf[32];
        int n = snprintf(buf, sizeof(buf), "%d\n", (int)getpid());
        (void)ftruncate(fd, 0);
        (void)pwrite(fd, buf, (size_t)n, 0);
        project_lock_fd = fd;   // held for the life of the process
    }
    project = p;
    note_recent(p);
    return YES;
}

BOOL BerrryMacOpenProject(NSString *path) {
    NSString *p = canonical(path);
    if (!p) return NO;
    if ([p isEqual:project]) { [NSApp activateIgnoringOtherApps:YES]; return YES; }
    if (activate_holder(p)) return YES;
    note_recent(p);
    NSWorkspaceOpenConfiguration *cfg = [NSWorkspaceOpenConfiguration configuration];
    cfg.createsNewApplicationInstance = YES;
    cfg.arguments = @[@"--project", p];
    [NSWorkspace.sharedWorkspace openApplicationAtURL:NSBundle.mainBundle.bundleURL configuration:cfg
                                    completionHandler:^(NSRunningApplication *app, NSError *error) {
        if (error) NSLog(@"open project %@: %@", p, error);
        // A window that had no project gives way to the one it opened.
        if (!error && !project) dispatch_async(dispatch_get_main_queue(), ^{ [NSApp terminate:nil]; });
    }];
    return YES;
}

static BOOL pick_folder(void) {
    NSWindow *window = NSApp.keyWindow ?: NSApp.mainWindow ?: NSApp.windows.firstObject;
    if (!window || window.attachedSheet) return NO;
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.canChooseDirectories = YES;
    panel.canChooseFiles = NO;
    panel.canCreateDirectories = YES;
    panel.prompt = @"Open";
    panel.message = @"Choose a project folder for the agent to work in";
    [panel beginSheetModalForWindow:window completionHandler:^(NSModalResponse r) {
        if (r == NSModalResponseOK && panel.URL.path) BerrryMacOpenProject(panel.URL.path);
    }];
    return YES;
}

static NSArray *recent_projects(void) {
    NSMutableArray *out = [NSMutableArray array];
    for (NSString *p in [NSUserDefaults.standardUserDefaults arrayForKey:RecentKey] ?: @[]) {
        if (![p isKindOfClass:NSString.class]) continue;
        BOOL dir = NO;
        if (![NSFileManager.defaultManager fileExistsAtPath:p isDirectory:&dir] || !dir) continue;
        pid_t holder = lock_holder(p);
        [out addObject:@{@"path": p, @"name": p.lastPathComponent,
                         @"open": @([p isEqual:project] || holder != 0)}];
    }
    return out;
}

/* ---- Codex threads (state_5.sqlite, read only) -------------------------- */

static NSArray *codex_threads(NSString *codexHome, NSString *cwd) {
    if (![codexHome isKindOfClass:NSString.class] || ![cwd isKindOfClass:NSString.class]) return nil;
    NSString *db = [codexHome stringByAppendingPathComponent:@"state_5.sqlite"];
    if (![NSFileManager.defaultManager fileExistsAtPath:db]) return nil;
    NSString *wal = [db stringByAppendingString:@"-wal"];
    // A running Codex keeps a WAL: read through it (mode=ro needs its -shm).
    // Without one, immutable=1 opens it without creating any file next to it.
    BOOL live = [NSFileManager.defaultManager fileExistsAtPath:wal];
    NSString *uri = [NSString stringWithFormat:@"file:%@?%@", [db stringByAddingPercentEncodingWithAllowedCharacters:
                     NSCharacterSet.URLPathAllowedCharacterSet], live ? @"mode=ro" : @"immutable=1"];
    sqlite3 *h = NULL;
    if (sqlite3_open_v2(uri.UTF8String, &h, SQLITE_OPEN_READONLY | SQLITE_OPEN_URI, NULL) != SQLITE_OK) {
        if (h) sqlite3_close(h);
        return nil;
    }
    sqlite3_busy_timeout(h, 200);
    const char *sql = "SELECT id, title, first_user_message, COALESCE(updated_at_ms, updated_at * 1000) FROM threads "
                      "WHERE archived = 0 AND cwd = ?1 ORDER BY updated_at DESC LIMIT 300";
    sqlite3_stmt *st = NULL;
    NSMutableArray *out = nil;
    if (sqlite3_prepare_v2(h, sql, -1, &st, NULL) == SQLITE_OK) {
        out = [NSMutableArray array];
        sqlite3_bind_text(st, 1, cwd.UTF8String, -1, SQLITE_TRANSIENT);
        while (sqlite3_step(st) == SQLITE_ROW) {
            const char *tid = (const char *)sqlite3_column_text(st, 0);
            const char *title = (const char *)sqlite3_column_text(st, 1);
            const char *first = (const char *)sqlite3_column_text(st, 2);
            NSString *t = title && *title ? @(title) : (first && *first ? @(first) : @"");
            NSString *line = [t componentsSeparatedByString:@"\n"].firstObject ?: @"";
            t = line.length > 240 ? [line substringToIndex:240] : line;
            if (tid) [out addObject:@{@"id": @(tid), @"title": t ?: @"", @"mtime": @(sqlite3_column_int64(st, 3))}];
        }
    }
    sqlite3_finalize(st);
    sqlite3_close(h);
    return out;
}

/* ---- login state: the CLI's own status command, one boolean kept -------- */

static void check_login(NSString *provider) {
    NSString *bin = probe_bins[provider];
    if (!bin) return;
    @synchronized (login_state) { login_state[provider] = @"checking"; }
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        int status = 0;
        NSArray *argv = [provider isEqual:@"claude"] ? @[bin, @"auth", @"status", @"--json"] : @[bin, @"login", @"status"];
        NSData *out = run_capture(argv, berrry_mac_child_envp("dumb"), real_home(), 15000, &status);
        NSString *state = @"unknown";
        if ([provider isEqual:@"claude"]) {
            id json = out.length ? [NSJSONSerialization JSONObjectWithData:out options:0 error:nil] : nil;
            id v = [json isKindOfClass:NSDictionary.class] ? json[@"loggedIn"] : nil;
            if ([v isKindOfClass:NSNumber.class]) state = [v boolValue] ? @"in" : @"out";
        } else if (out) {
            state = status == 0 ? @"in" : status > 0 ? @"out" : @"unknown";
        }
        printf("mac agents: %s login %s\n", provider.UTF8String, state.UTF8String);
        @synchronized (login_state) { login_state[provider] = state; }
    });
}

static NSDictionary *agents_info(void) {
    berrry_mac_probe_start(0);
    pthread_mutex_lock(&probe_mutex);
    NSDictionary *env = probe_env, *bins = probe_bins;
    BOOL done = probe_done, running = probe_running;
    pthread_mutex_unlock(&probe_mutex);
    NSMutableDictionary *picked = [NSMutableDictionary dictionary];
    // Only the variables that say where the agents keep their files: never
    // the whole environment (it may hold API keys) into JS.
    for (NSString *k in @[@"CODEX_HOME", @"CLAUDE_CONFIG_DIR", @"GROK_HOME"]) if ([env[k] length]) picked[k] = env[k];
    NSMutableDictionary *login = [NSMutableDictionary dictionary];
    for (NSString *p in @[@"claude", @"codex"]) {
        if (!bins[p]) continue;
        NSString *s;
        @synchronized (login_state) { s = login_state[p]; }
        if (!s && done) { check_login(p); s = @"checking"; }
        login[p] = s ?: @"checking";
    }
    return @{@"home": real_home(), @"shell": login_shell(), @"probed": @(done && env != nil),
             @"probing": @(running), @"bins": bins ?: @{}, @"env": picked, @"login": login,
             @"project": project ?: [NSNull null], @"projectName": project.lastPathComponent ?: [NSNull null]};
}

id BerrryMacAgentsPerform(NSString *op, NSArray *args) {
    id first = args.count ? args[0] : nil;
    if ([op isEqual:@"agents.info"]) return agents_info();
    if ([op isEqual:@"agents.redetect"]) { berrry_mac_probe_start(1); return @YES; }
    if ([op isEqual:@"agents.codexThreads"]) return codex_threads(first, args.count > 1 ? args[1] : nil) ?: [NSNull null];
    if ([op isEqual:@"projects.current"]) return project ?: [NSNull null];
    if ([op isEqual:@"projects.recent"]) return recent_projects();
    if ([op isEqual:@"projects.open"]) return @(BerrryMacOpenProject(first));
    if ([op isEqual:@"projects.pick"]) return @(pick_folder());
    return nil;
}
