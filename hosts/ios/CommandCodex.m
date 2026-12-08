#import "CommandCodex.h"
#import "CommandShell.h"
#import "CommandFx.h"
#import "CommandJS.h"
#import "CommandMixed.h"
#import "CommandProcess.h"
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <sqlite3.h>
#import "VirtualPaths.h"
#include <stdio.h>
#include <unistd.h>

// Mirrors BerrryCodexHost in the Codex patch (cli/src/ios_process.c).
typedef struct {
    void *context;
    int (*terminal)(void *context, int *columns, int *rows);
    void (*raw)(void *context, int raw);
    int (*cancelled)(void *context);
    void (*release)(void *context);
} BerrryCodexHost;
typedef int (*CodexRun)(int, const char *const *, const char *const *, const char *, int, int, int, const BerrryCodexHost *);
typedef void *(*CodexCurrentContext)(void);
typedef void (*CodexConfigure)(const BerrryProcessAPI *);
typedef int (*CodexProbe)(int, const char *const *, const char *const *, const char *, int);

@interface BerrryCodexLibrary : NSObject
@property(nonatomic) CodexRun run;
@property(nonatomic) CodexConfigure configure;
@property(nonatomic) CodexProbe probe;
@property(nonatomic, copy) NSString *failure;
@end
@implementation BerrryCodexLibrary
@end

// One Codex invocation: the host context of its instance in the framework,
// which keeps it (retained) until the last thread of the run is gone. Codex
// runs are concurrent: each has its own fds 0-2, env, cwd and terminal state
// there, so nothing here is process-wide.
@interface BerrryCodexRun : NSObject
@property(atomic, weak) BerrryCommandJob *job;
@property(nonatomic) BOOL terminal; // the run owns the human terminal (the TUI)
@end
@implementation BerrryCodexRun
@end

// Called on Codex's threads (often without an autorelease pool).
static int codexRunTerminal(void *context, int *columns, int *rows) {
    @autoreleasepool {
        BerrryCodexRun *run = (__bridge BerrryCodexRun *)context;
        BerrryCommandJob *job = run.terminal ? run.job : nil;
        if (!job) return 0;
        [job getColumns:columns rows:rows];
        return 1;
    }
}
static void codexRunRaw(void *context, int raw) {
    @autoreleasepool { ((__bridge BerrryCodexRun *)context).job.rawTerminalInput = raw != 0; }
}
static int codexRunCancelled(void *context) {
    @autoreleasepool {
        BerrryCommandJob *job = ((__bridge BerrryCodexRun *)context).job;
        return !job || job.cancelled;
    }
}
static void codexRunRelease(void *context) { CFRelease(context); }

static _Atomic(CodexCurrentContext) currentContext; // set once the framework loads

BOOL BerrryCodexArgumentsUseTerminal(NSArray<NSString *> *arguments) {
    // The interactive TUI: no subcommand (optionally a prompt), resume, fork or
    // cloud. Everything else (exec, login, ...) keeps plain pipes, so e.g.
    // `codex login --with-api-key` still reads a typed key from stdin.
    static NSSet<NSString *> *other;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        other = [NSSet setWithArray:@[@"agents", @"tcp-tunnel", @"exec", @"e", @"review", @"login", @"logout",
            @"mcp", @"plugin", @"app-server", @"remote-control", @"app", @"completion", @"update", @"doctor",
            @"sandbox", @"debug", @"execpolicy", @"apply", @"a", @"queue", @"archive", @"delete",
            @"migrate-rollouts", @"migrate-nfs-db", @"unarchive", @"responses-api-proxy", @"stdio-to-uds",
            @"exec-server", @"features", @"help"]];
    });
    // Codex's own helper entry points (`--codex-run-as-apply-patch PATCH`,
    // ...) dispatch on argv[1]: no TUI, and nothing inserted before them.
    if (arguments.count > 1 && [arguments[1] hasPrefix:@"--codex-run-as-"]) return NO;
    NSString *command = nil;
    for (NSUInteger i = 1; i < arguments.count; i++) {
        NSString *argument = arguments[i];
        if ([argument isEqual:@"--"]) break;
        if ([@[@"-h", @"--help", @"-V", @"--version"] containsObject:argument]) return NO; // also `resume --help`
        if (!command && ![argument hasPrefix:@"-"]) command = argument;
    }
    return !command || ![other containsObject:command];
}

// The TUI (bare `codex`, a prompt, resume, fork) auto-starts a shared
// app-server daemon; run in-process here, that exited the whole app with
// status 1 on `codex`. --no-daemon keeps the app-server in-process, as
// `codex exec` always does (same fix as Android's agents/codex/codex
// wrapper). Not added with --remote, which rejects it.
NSArray<NSString *> *BerrryCodexNoDaemonArguments(NSArray<NSString *> *arguments) {
    for (NSString *argument in arguments) {
        if ([argument isEqual:@"--"]) break;
        if ([argument isEqual:@"--no-daemon"] || [argument isEqual:@"--remote"] || [argument hasPrefix:@"--remote="])
            return arguments;
    }
    NSMutableArray<NSString *> *result = [arguments mutableCopy];
    [result insertObject:@"--no-daemon" atIndex:1];
    return result;
}

// `sh -c SCRIPT` (Codex's shell tool; the Rust side maps bash/zsh -lc to it)
// runs SCRIPT like the Berrry terminal runs a typed line, except that `;`,
// `&&`, `||` lists and redirections are accepted for native commands too (the
// terminal only claims those for fx/js lines). Single commands and plain
// pipelines go through ios_system's command parser.
// A script the parsers refuse runs as a command that prints why and exits 2,
// like sh on a syntax error. Failing the spawn instead reached Codex only as
// "Invalid argument (os error 22)", with no hint of what to change.
static BerrryCommandJob *shellRefusal(NSError *refusal, NSString *directory,
    NSDictionary<NSString *, NSString *> *environment, int columns, int rows, NSError **error) {
    NSString *message = refusal.localizedDescription ?: @"cannot run this command";
    return [BerrryCommandJob startIsolatedArguments:@[@"sh"] directory:directory environment:environment
                                            columns:columns rows:rows
                                             runner:^int(BerrryCommandJob *job, NSArray<NSString *> *arguments, int input, int output, int errors) {
        dprintf(errors, "sh: %s\n", message.UTF8String);
        return 2;
    } error:error];
}

BerrryCommandJob *BerrryStartShellScript(NSString *script, NSString *directory,
    NSDictionary<NSString *, NSString *> *environment, int columns, int rows, NSError **error) {
    NSArray<NSDictionary *> *items; NSArray<NSArray<NSString *> *> *stages; NSArray<NSString *> *arguments;
    NSError *refusal;
    if (BerrryTerminalShellUsesJustBash(environment))
        return BerrryStartJustBashScript(script, directory, environment, columns, rows, error);
    if (BerrryParseShellCommandList(script, &items, &refusal))
        return items ? BerrryStartCommandList(items, directory, environment, columns, rows, error)
                     : shellRefusal(refusal, directory, environment, columns, rows, error);
    if (BerrryParseMixedPipeline(script, &stages, &refusal))
        return stages ? BerrryStartMixedPipeline(stages, directory, environment, columns, rows, error)
                      : shellRefusal(refusal, directory, environment, columns, rows, error);
    if (BerrryParseFxCommand(script, &arguments, &refusal))
        return arguments ? BerrryStartFxCommandWithSize(arguments, directory, environment, nil, columns, rows, error)
                         : shellRefusal(refusal, directory, environment, columns, rows, error);
    if (BerrryParseDirectCommand(script, @"js", &arguments, NULL) && arguments)
        return BerrryStartJSCommandWithSize(arguments, directory, environment, columns, rows, error);
    return [BerrryCommandJob startCommand:script directory:directory environment:environment
                                  columns:columns rows:rows error:error];
}

static int codexStartChild(int argc, const char *const *argv, const char *const *envp,
                           const char *cwd, BerrryProcess *result) {
    int columns = 80, rows = 24;
    BerrryCommandJob *parent = nil;
    CodexCurrentContext current = currentContext;
    void *context = current ? current() : NULL; // the calling thread's run
    if (context) @autoreleasepool { parent = ((__bridge BerrryCodexRun *)context).job; }
    [parent getColumns:&columns rows:&rows];
    int error;
    if (argc == 3 && !strcmp(argv[0], "sh") && !strcmp(argv[1], "-c")) {
        @autoreleasepool {
            NSString *script = [NSString stringWithUTF8String:argv[2]];
            NSString *directory = cwd ? [NSString stringWithUTF8String:cwd] : nil;
            NSMutableDictionary *environment = [NSMutableDictionary dictionary];
            for (size_t i = 0; envp && envp[i]; i++) {
                NSString *entry = [NSString stringWithUTF8String:envp[i]];
                NSRange equals = [entry rangeOfString:@"="];
                if (entry && equals.location != NSNotFound && equals.location)
                    environment[[entry substringToIndex:equals.location]] = [entry substringFromIndex:equals.location + 1];
            }
            if (!script || !directory) return EINVAL;
            NSError *startError;
            BerrryCommandJob *job = BerrryStartShellScript(script, directory, environment, columns, rows, &startError);
            error = job ? BerrryProcessAdoptJob(job, result) : (int)(startError.code ?: EIO);
        }
    } else error = berrry_process_start_with_size(argc, argv, envp, cwd, columns, rows, result);
    if (!error && parent) BerrryProcessInheritTerminalSize(result->id, parent);
    return error;
}

static NSString *frameworkPath(NSBundle *bundle) {
    return [(bundle ?: NSBundle.mainBundle).privateFrameworksPath
            stringByAppendingPathComponent:@"CodexEmbedded.framework/CodexEmbedded"];
}

// The Rust runtime is never unloaded. The first dlopen takes a while; the
// lock only makes concurrent first runs share one load.
static BerrryCodexLibrary *loadLibrary(NSString *path) {
    static NSMutableDictionary<NSString *, BerrryCodexLibrary *> *libraries;
    static NSObject *loading;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ loading = [NSObject new]; libraries = [NSMutableDictionary dictionary]; });
    @synchronized (loading) {
        if (libraries[path]) return libraries[path];
        BerrryCodexLibrary *library = [BerrryCodexLibrary new];
        void *handle = dlopen(path.fileSystemRepresentation, RTLD_NOW | RTLD_LOCAL);
        if (!handle) {
            const char *detail = dlerror();
            library.failure = detail ? [NSString stringWithUTF8String:detail] : @"Cannot load Codex framework";
        } else {
            library.run = (CodexRun)dlsym(handle, "berrry_codex_run_instance");
            library.configure = (CodexConfigure)dlsym(handle, "berrry_codex_set_process_api");
            library.probe = (CodexProbe)dlsym(handle, "berrry_codex_exec_probe");
            CodexCurrentContext current = (CodexCurrentContext)dlsym(handle, "berrry_codex_current_context");
            if (!library.run || !library.configure || !library.probe || !current)
                library.failure = @"Codex framework does not provide the embedded ABI";
            else {
                currentContext = current;
                BerrryProcessAPI api = {codexStartChild, berrry_process_cancel, berrry_process_wait};
                library.configure(&api); // copied by the framework
            }
        }
        libraries[path] = library;
        return library;
    }
}

static BerrryCommandJob *fail(NSError **error, int code, NSString *message) {
    if (error) *error = [NSError errorWithDomain:NSPOSIXErrorDomain code:code
                                      userInfo:@{NSLocalizedDescriptionKey:message}];
    return nil;
}

// Codex keeps per-folder trust in config.toml under the absolute path, and
// iOS moves the app's data container to a new UUID on reinstall, so every
// update asked "Trust this folder?" again. Point [projects."..."] tables at
// the current container; where that makes two tables one (TOML refuses a
// duplicate), keep the current container's own entry, else the last one.
NSString *BerrryCodexRehomeProjects(NSString *toml, NSString *container) {
    if (!toml.length) return toml;
    // Split into tables: the preamble, then one entry per header line.
    NSMutableArray<NSMutableArray<NSString *> *> *tables = [NSMutableArray arrayWithObject:[NSMutableArray array]];
    for (NSString *line in [toml componentsSeparatedByString:@"\n"]) {
        if ([[line stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet] hasPrefix:@"["])
            [tables addObject:[NSMutableArray array]];
        [tables.lastObject addObject:line];
    }
    NSMutableArray<NSString *> *keys = [NSMutableArray array];
    // Which decision a merged key keeps: one already virtual (the newest Codex
    // wrote it), else the current container's, else the first.
    NSMutableDictionary<NSString *, NSNumber *> *chosen = [NSMutableDictionary dictionary], *rank = [NSMutableDictionary dictionary];
    for (NSUInteger i = 0; i < tables.count; i++) {
        NSString *header = i ? tables[i].firstObject : nil;
        NSString *key = @"";
        if (header && [header rangeOfString:@"[projects."].location != NSNotFound) {
            key = BerrryVirtualizeContainerPaths(header);
            tables[i][0] = key;
            int r = [key isEqual:header] ? 2 : container.length && [header containsString:container] ? 1 : 0;
            if (!chosen[key]) { [keys addObject:key]; chosen[key] = @(i); rank[key] = @(r); }
            else if (r > rank[key].intValue) { chosen[key] = @(i); rank[key] = @(r); }
        }
        if (!key.length) { key = [NSString stringWithFormat:@"#%lu", (unsigned long)i]; [keys addObject:key]; chosen[key] = @(i); }
    }
    NSMutableArray<NSString *> *lines = [NSMutableArray array];
    for (NSString *key in keys) [lines addObjectsFromArray:tables[chosen[key].unsignedIntegerValue]];
    return [lines componentsJoinedByString:@"\n"];
}
// The thread index has the same problem: state_5.sqlite keeps each thread's
// rollout file and cwd as absolute paths, so after a reinstall
// `codex resume <id>` failed with "no rollout found for thread id" although
// the rollout sat in the same CODEX_HOME. Returns the rows it moved.
int BerrryCodexRehomeThreads(NSString *database) {
    if (![NSFileManager.defaultManager fileExistsAtPath:database]) return 0;
    sqlite3 *db = NULL;
    if (sqlite3_open_v2(database.fileSystemRepresentation, &db, SQLITE_OPEN_READWRITE, NULL) != SQLITE_OK) { sqlite3_close(db); return 0; }
    sqlite3_busy_timeout(db, 2000);
    sqlite3_stmt *select = NULL, *update = NULL;
    int moved = 0;
    if (sqlite3_prepare_v2(db, "SELECT id, rollout_path, cwd FROM threads WHERE rollout_path LIKE '%/Containers/Data/Application/%' OR cwd LIKE '%/Containers/Data/Application/%'", -1, &select, NULL) == SQLITE_OK &&
        sqlite3_prepare_v2(db, "UPDATE threads SET rollout_path = ?, cwd = ? WHERE id = ?", -1, &update, NULL) == SQLITE_OK) {
        sqlite3_exec(db, "BEGIN IMMEDIATE", NULL, NULL, NULL);
        while (sqlite3_step(select) == SQLITE_ROW) {
            NSString *paths[2], *rehomed[2];
            for (int c = 0; c < 2; c++) {
                const unsigned char *text = sqlite3_column_text(select, c + 1);
                paths[c] = text ? @((const char *)text) : @"";
                rehomed[c] = BerrryVirtualizeContainerPaths(paths[c]);
            }
            if ([rehomed[0] isEqual:paths[0]] && [rehomed[1] isEqual:paths[1]]) continue;
            sqlite3_reset(update);
            sqlite3_bind_text(update, 1, rehomed[0].UTF8String, -1, SQLITE_TRANSIENT);
            sqlite3_bind_text(update, 2, rehomed[1].UTF8String, -1, SQLITE_TRANSIENT);
            sqlite3_bind_value(update, 3, sqlite3_column_value(select, 0));
            if (sqlite3_step(update) == SQLITE_DONE) moved++;
        }
        sqlite3_exec(db, moved ? "COMMIT" : "ROLLBACK", NULL, NULL, NULL);
    }
    sqlite3_finalize(select);
    sqlite3_finalize(update);
    sqlite3_close(db);
    return moved;
}
// `codexHome` is real (Foundation and sqlite here are outside the namespace).
static void rehomeProjects(NSString *codexHome) {
    if (!BerrryVirtualPathsActive()) return;
    NSString *path = [codexHome stringByAppendingPathComponent:@"config.toml"];
    NSString *toml = [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:NULL];
    NSString *rehomed = BerrryCodexRehomeProjects(toml, NSHomeDirectory().lastPathComponent);
    if (rehomed && ![rehomed isEqual:toml]) [rehomed writeToFile:path atomically:YES encoding:NSUTF8StringEncoding error:NULL];
    BerrryCodexRehomeThreads([codexHome stringByAppendingPathComponent:@"state_5.sqlite"]);
}

static NSDictionary<NSString *, NSString *> *codexEnvironment(NSDictionary<NSString *, NSString *> *environment, BOOL terminal) {
    NSMutableDictionary<NSString *, NSString *> *result = [(environment ?: NSProcessInfo.processInfo.environment) mutableCopy];
    NSFileManager *files = NSFileManager.defaultManager;
    if (!result[@"CODEX_HOME"].length) {
        NSString *home = result[@"HOME"].length ? result[@"HOME"] : NSHomeDirectory();
        result[@"CODEX_HOME"] = BerrryVirtualPath([home stringByAppendingPathComponent:@".codex"]);
        // On a device the app's HOME is its container root, where an app
        // cannot create directories; Codex then exits on the missing home
        // (an exit(1) in its TUI startup that takes the app with it). Fall
        // back to Application Support, which stays out of the Files app.
        if (![files createDirectoryAtPath:BerrryRealPath(result[@"CODEX_HOME"]) withIntermediateDirectories:YES attributes:nil error:nil]) {
            NSString *support = NSSearchPathForDirectoriesInDomains(NSApplicationSupportDirectory, NSUserDomainMask, YES).firstObject;
            result[@"CODEX_HOME"] = BerrryVirtualPath([support stringByAppendingPathComponent:@"codex"]);
        }
    }
    // Codex gets the virtual CODEX_HOME; this side works on the real one.
    NSString *codexHome = BerrryRealPath(result[@"CODEX_HOME"]);
    [files createDirectoryAtPath:codexHome withIntermediateDirectories:YES attributes:nil error:nil];
    rehomeProjects(codexHome);
    // The TUI draws for the terminal's xterm emulation (whatever TERM the app
    // inherited, e.g. "dumb" under Xcode); other runs keep their
    // non-interactive renderers off ANSI color probing.
    if (terminal) result[@"TERM"] = @"xterm-256color";
    else if (!result[@"TERM"].length) result[@"TERM"] = @"dumb";
    return result;
}

typedef struct { char **argv, **envp; } CStrings;
static CStrings cStrings(NSArray<NSString *> *arguments, NSDictionary<NSString *, NSString *> *environment) {
    CStrings out = {calloc(arguments.count + 1, sizeof(char *)), calloc(environment.count + 1, sizeof(char *))};
    for (NSUInteger i = 0; i < arguments.count; i++) out.argv[i] = strdup(arguments[i].UTF8String);
    NSUInteger i = 0;
    for (NSString *key in environment)
        out.envp[i++] = strdup([NSString stringWithFormat:@"%@=%@", key, environment[key]].UTF8String);
    return out;
}
static void freeCStrings(CStrings strings) {
    for (char **p = strings.argv; p && *p; p++) free(*p);
    for (char **p = strings.envp; p && *p; p++) free(*p);
    free(strings.argv); free(strings.envp);
}

// Codex writes fds 1/2 through Rust's process-wide stdout/stderr locks; a run
// blocked on a full job socket (a terminal that is not draining) would stall
// every other run's output behind it. So each run gets pipes, read here into
// memory (up to a cap) and forwarded as the sockets accept it: a write to
// fd 1/2 never blocks.
typedef struct { int in, out, flags; char *buffer; size_t length, capacity; } CodexRelayStream;
typedef struct { CodexRelayStream streams[2]; pthread_t thread; } CodexRelay;
enum { kCodexRelayLimit = 16 << 20 };

static void *codexRelayLoop(void *argument) {
    CodexRelayStream *streams = ((CodexRelay *)argument)->streams;
    for (;;) {
        struct pollfd fds[4]; int count = 0;
        for (int i = 0; i < 2; i++) {
            if (streams[i].in >= 0) fds[count++] = (struct pollfd){streams[i].in, POLLIN, 0};
            if (streams[i].length) fds[count++] = (struct pollfd){streams[i].out, POLLOUT, 0};
        }
        if (!count) return NULL;
        if (poll(fds, count, -1) < 0 && errno != EINTR) return NULL;
        for (int i = 0; i < 2; i++) {
            CodexRelayStream *s = &streams[i];
            if (s->in >= 0) {
                char bytes[16384];
                ssize_t got = read(s->in, bytes, sizeof(bytes));
                if (!got || (got < 0 && errno != EAGAIN && errno != EINTR)) { close(s->in); s->in = -1; }
                else if (got > 0 && s->length + got <= kCodexRelayLimit) {
                    if (s->length + got > s->capacity) {
                        s->capacity = MAX(s->capacity * 2, s->length + got);
                        s->buffer = realloc(s->buffer, s->capacity);
                    }
                    memcpy(s->buffer + s->length, bytes, got); s->length += got;
                }
            }
            if (s->length) {
                ssize_t sent = write(s->out, s->buffer, s->length);
                if (sent > 0) { memmove(s->buffer, s->buffer + sent, s->length - sent); s->length -= sent; }
                else if (sent < 0 && errno != EAGAIN && errno != EINTR) s->length = 0; // reader gone
            }
        }
    }
}

// Returns NO (and changes nothing) when the pipes cannot be made.
static BOOL startCodexRelay(CodexRelay *relay, int output, int errors, int fds[2]) {
    int sinks[2] = {output, errors}, pipes[2][2];
    for (int i = 0; i < 2; i++) {
        if (pipe(pipes[i])) { if (i) { close(pipes[0][0]); close(pipes[0][1]); } return NO; }
    }
    for (int i = 0; i < 2; i++) {
        fcntl(pipes[i][0], F_SETFL, fcntl(pipes[i][0], F_GETFL) | O_NONBLOCK);
        fcntl(pipes[i][0], F_SETFD, FD_CLOEXEC); fcntl(pipes[i][1], F_SETFD, FD_CLOEXEC);
        int flags = fcntl(sinks[i], F_GETFL);
        fcntl(sinks[i], F_SETFL, flags | O_NONBLOCK);
        relay->streams[i] = (CodexRelayStream){pipes[i][0], sinks[i], flags, NULL, 0, 0};
        fds[i] = pipes[i][1];
    }
    if (pthread_create(&relay->thread, NULL, codexRelayLoop, relay)) {
        for (int i = 0; i < 2; i++) { close(pipes[i][0]); close(pipes[i][1]); fcntl(sinks[i], F_SETFL, relay->streams[i].flags); }
        return NO;
    }
    return YES;
}

// After the run (the framework has dropped its copies of the pipes): EOF on
// both ends the relay once it has forwarded everything; the pump keeps
// reading until the job's streams drain.
static void finishCodexRelay(CodexRelay *relay, int fds[2]) {
    close(fds[0]); close(fds[1]);
    pthread_join(relay->thread, NULL);
    for (int i = 0; i < 2; i++) {
        fcntl(relay->streams[i].out, F_SETFL, relay->streams[i].flags);
        free(relay->streams[i].buffer);
    }
}

BOOL BerrryParseCodexCommand(NSString *command, NSArray<NSString *> **arguments, NSError **error) {
    return BerrryParseDirectCommand(command, @"codex", arguments, error);
}

BerrryCommandJob *BerrryStartCodexCommandWithSize(NSArray<NSString *> *arguments, NSString *directory,
    NSDictionary<NSString *, NSString *> *environment, NSBundle *bundle, int columns, int rows, NSError **error) {
    if (!arguments.count || ![arguments.firstObject isEqual:@"codex"])
        return fail(error, EINVAL, @"Expected codex arguments");
    if (arguments.count > 1024) return fail(error, E2BIG, @"Too many Codex arguments");
    NSString *path = frameworkPath(bundle);
    if (!path || ![NSFileManager.defaultManager fileExistsAtPath:path])
        return fail(error, ENOENT, @"Codex is not bundled with this build");
    return [BerrryCommandJob startConcurrentEmbeddedArguments:arguments directory:directory environment:environment columns:columns rows:rows runner:^int(BerrryCommandJob *job, NSArray<NSString *> *argvStrings, int input, int output, int errors) {
        if (job.cancelled) return 130;
        BerrryCodexLibrary *library = loadLibrary(path);
        if (library.failure) { dprintf(errors, "codex: %s\n", library.failure.UTF8String); return 126; }
        BOOL terminal = BerrryCodexArgumentsUseTerminal(argvStrings);
        if (terminal) argvStrings = BerrryCodexNoDaemonArguments(argvStrings);
        CStrings strings = cStrings(argvStrings, codexEnvironment(job.environment, terminal));
        BerrryCodexRun *run = [BerrryCodexRun new];
        run.job = job; run.terminal = terminal;
        // crossterm learns about a resize from SIGWINCH (signal-hook); it is
        // process-wide, so every running TUI re-reads its own size.
        if (terminal) job.resizeHandler = ^{ kill(getpid(), SIGWINCH); };
        BerrryCodexHost host = {(__bridge_retained void *)run, codexRunTerminal, codexRunRaw, codexRunCancelled, codexRunRelease};
        CodexRelay relay; int relayed[2];
        BOOL relaying = startCodexRelay(&relay, output, errors, relayed);
        // Ctrl-C reaches the run through host.cancelled (job.cancelled, polled).
        int status = library.run((int)argvStrings.count, (const char *const *)strings.argv,
                                 (const char *const *)strings.envp, job.workingDirectory.fileSystemRepresentation,
                                 input, relaying ? relayed[0] : output, relaying ? relayed[1] : errors, &host);
        if (relaying) finishCodexRelay(&relay, relayed);
        job.resizeHandler = nil; job.rawTerminalInput = NO;
        freeCStrings(strings);
        return status;
    } cancel:nil error:error];
}

NSString *BerrryCodexExecProbe(NSArray<NSString *> *arguments, NSString *directory,
    NSDictionary<NSString *, NSString *> *environment, NSBundle *bundle, int *status, NSError **error) {
    NSString *path = frameworkPath(bundle);
    if (![NSFileManager.defaultManager fileExistsAtPath:path]) { fail(error, ENOENT, @"Codex is not bundled with this build"); return nil; }
    BerrryCodexLibrary *library = loadLibrary(path);
    if (library.failure) { fail(error, ENOEXEC, library.failure); return nil; }
    NSString *file = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    int fd = open(file.fileSystemRepresentation, O_CREAT | O_RDWR | O_TRUNC, 0600);
    if (fd < 0) { fail(error, errno, @"Cannot create probe output"); return nil; }
    CStrings strings = cStrings(arguments, environment ?: @{});
    int result = library.probe((int)arguments.count, (const char *const *)strings.argv,
                               (const char *const *)strings.envp, directory.fileSystemRepresentation, fd);
    freeCStrings(strings);
    close(fd);
    if (status) *status = result;
    NSString *text = [NSString stringWithContentsOfFile:file encoding:NSUTF8StringEncoding error:nil];
    [NSFileManager.defaultManager removeItemAtPath:file error:nil];
    return text ?: @"";
}
