#import "CommandCodex.h"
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
#include <stdio.h>
#include <unistd.h>

typedef int (*CodexRun)(int, const char *const *, const char *const *, const char *, int, int, int);
typedef void (*CodexConfigure)(const BerrryProcessAPI *);
typedef int (*CodexProbe)(int, const char *const *, const char *const *, const char *, int);
typedef void (*CodexCancel)(int);

@interface BerrryCodexLibrary : NSObject
@property(nonatomic) CodexRun run;
@property(nonatomic) CodexConfigure configure;
@property(nonatomic) CodexProbe probe;
@property(nonatomic) CodexCancel cancel; // optional: older frameworks lack it
@property(nonatomic, copy) NSString *failure;
@end
@implementation BerrryCodexLibrary
@end

static BerrryCommandJob *activeCodexJob;
static BerrryCodexLibrary *activeCodexLibrary; // the active run's, for Ctrl-C
static int activeTerminalRun; // nonzero while the active run owns the human terminal

// Looked up by the framework's terminal stand-in (cli/src/ios_terminal.c in
// the Codex patch): fds 0-2 are this terminal while a nonzero run is returned.
__attribute__((visibility("default"), used))
int berrry_codex_terminal(int *columns, int *rows) {
    @synchronized (BerrryCodexLibrary.class) {
        if (!activeCodexJob || !activeTerminalRun) return 0;
        [activeCodexJob getColumns:columns rows:rows];
        return activeTerminalRun;
    }
}
// tcsetattr on the stand-in: raw (no ICANON) or cooked line discipline.
__attribute__((visibility("default"), used))
void berrry_codex_terminal_raw(int raw) {
    @synchronized (BerrryCodexLibrary.class) {
        if (activeTerminalRun) activeCodexJob.rawTerminalInput = raw != 0;
    }
}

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
// `codex exec` always does (same fix as Android's vibe/codex/codex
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
BerrryCommandJob *BerrryStartShellScript(NSString *script, NSString *directory,
    NSDictionary<NSString *, NSString *> *environment, int columns, int rows, NSError **error) {
    NSArray<NSDictionary *> *items; NSArray<NSArray<NSString *> *> *stages; NSArray<NSString *> *arguments;
    if (BerrryParseShellCommandList(script, &items, error))
        return items ? BerrryStartCommandList(items, directory, environment, columns, rows, error) : nil;
    if (BerrryParseMixedPipeline(script, &stages, error))
        return stages ? BerrryStartMixedPipeline(stages, directory, environment, columns, rows, error) : nil;
    if (BerrryParseFxCommand(script, &arguments, error))
        return arguments ? BerrryStartFxCommandWithSize(arguments, directory, environment, nil, columns, rows, error) : nil;
    if (BerrryParseDirectCommand(script, @"js", &arguments, NULL) && arguments)
        return BerrryStartJSCommandWithSize(arguments, directory, environment, columns, rows, error);
    return [BerrryCommandJob startCommand:script directory:directory environment:environment
                                  columns:columns rows:rows error:error];
}

static int codexStartChild(int argc, const char *const *argv, const char *const *envp,
                           const char *cwd, BerrryProcess *result) {
    int columns = 80, rows = 24;
    BerrryCommandJob *parent;
    @synchronized (BerrryCodexLibrary.class) { parent = activeCodexJob; }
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

// The Rust runtime is never unloaded. Configure/run are serialized by the
// embedded-agent queue (and a lock inside the framework). The first dlopen
// takes a while, so it has a lock of its own: Ctrl-C and resize take only
// the class lock, which is never held across it.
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
            library.run = (CodexRun)dlsym(handle, "berrry_codex_run");
            library.configure = (CodexConfigure)dlsym(handle, "berrry_codex_set_process_api");
            library.probe = (CodexProbe)dlsym(handle, "berrry_codex_exec_probe");
            library.cancel = (CodexCancel)dlsym(handle, "berrry_codex_cancel");
            if (!library.run || !library.configure || !library.probe)
                library.failure = @"Codex framework does not provide the embedded ABI";
            else {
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

static NSDictionary<NSString *, NSString *> *codexEnvironment(NSDictionary<NSString *, NSString *> *environment, BOOL terminal) {
    NSMutableDictionary<NSString *, NSString *> *result = [(environment ?: NSProcessInfo.processInfo.environment) mutableCopy];
    NSFileManager *files = NSFileManager.defaultManager;
    if (!result[@"CODEX_HOME"].length) {
        NSString *home = result[@"HOME"].length ? result[@"HOME"] : NSHomeDirectory();
        result[@"CODEX_HOME"] = [home stringByAppendingPathComponent:@".codex"];
        // On a device the app's HOME is its container root, where an app
        // cannot create directories; Codex then exits on the missing home
        // (an exit(1) in its TUI startup that takes the app with it). Fall
        // back to Application Support, which stays out of the Files app.
        if (![files createDirectoryAtPath:result[@"CODEX_HOME"] withIntermediateDirectories:YES attributes:nil error:nil]) {
            NSString *support = NSSearchPathForDirectoriesInDomains(NSApplicationSupportDirectory, NSUserDomainMask, YES).firstObject;
            result[@"CODEX_HOME"] = [support stringByAppendingPathComponent:@"codex"];
        }
    }
    [files createDirectoryAtPath:result[@"CODEX_HOME"] withIntermediateDirectories:YES attributes:nil error:nil];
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

// berrry_codex_run dup2s its descriptors over the process's fds 0-2 for the
// whole run, so every other thread's writes to fd 1/2 (the engine's printf,
// UIKit's os_log mirror under Xcode) land in the job's sockets too. Only the
// terminal pump drains those; a pump thread that logs while one is full
// blocks on its own drain and the whole app freezes. So Codex gets pipes,
// read here into memory (up to a cap) and forwarded as the sockets accept
// it: a write to fd 1/2 never blocks. The app's own stdio FILEs move to
// copies of the original fds for the run, keeping its logs off the screen.
typedef struct { int in, out, flags; char *buffer; size_t length, capacity; } CodexRelayStream;
typedef struct { CodexRelayStream streams[2]; int savedFiles[2]; pthread_t thread; } CodexRelay;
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

static void moveFile(FILE *file, int fd, int *saved) {
    flockfile(file); fflush(file);
    *saved = file->_file; file->_file = fd;
    funlockfile(file);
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
    moveFile(stdout, dup(STDOUT_FILENO), &relay->savedFiles[0]);
    moveFile(stderr, dup(STDERR_FILENO), &relay->savedFiles[1]);
    return YES;
}

// After the run (fds 0-2 restored): EOF on both pipes ends the relay once it
// has forwarded everything; the pump keeps reading until the job's streams drain.
static void finishCodexRelay(CodexRelay *relay, int fds[2]) {
    close(fds[0]); close(fds[1]);
    pthread_join(relay->thread, NULL);
    for (int i = 0; i < 2; i++) {
        fcntl(relay->streams[i].out, F_SETFL, relay->streams[i].flags);
        free(relay->streams[i].buffer);
    }
    int moved[2];
    moveFile(stdout, relay->savedFiles[0], &moved[0]); close(moved[0]);
    moveFile(stderr, relay->savedFiles[1], &moved[1]); close(moved[1]);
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
    return [BerrryCommandJob startEmbeddedArguments:arguments directory:directory environment:environment columns:columns rows:rows runner:^int(BerrryCommandJob *job, NSArray<NSString *> *argvStrings, int input, int output, int errors) {
        if (job.cancelled) return 130;
        BerrryCodexLibrary *library = loadLibrary(path);
        if (library.failure) { dprintf(errors, "codex: %s\n", library.failure.UTF8String); return 126; }
        BOOL terminal = BerrryCodexArgumentsUseTerminal(argvStrings);
        if (terminal) argvStrings = BerrryCodexNoDaemonArguments(argvStrings);
        CStrings strings = cStrings(argvStrings, codexEnvironment(job.environment, terminal));
        static int runs;
        if (terminal) {
            // crossterm learns about a resize from SIGWINCH (signal-hook); with
            // no handler installed the signal is ignored.
            __weak BerrryCommandJob *weakJob = job;
            job.resizeHandler = ^{
                BOOL active;
                @synchronized (BerrryCodexLibrary.class) { active = activeTerminalRun && activeCodexJob == weakJob; }
                if (active) kill(getpid(), SIGWINCH);
            };
        }
        // One run at a time (the framework also locks inside run): a queued job
        // must not become the active one, or move stdio, under a running one.
        static pthread_mutex_t runLock = PTHREAD_MUTEX_INITIALIZER;
        pthread_mutex_lock(&runLock);
        // The cancel flag is process-wide; it only changes under this lock and
        // only for the active job, so a late Ctrl-C cannot leak into the next run.
        @synchronized (BerrryCodexLibrary.class) {
            activeCodexJob = job;
            activeCodexLibrary = library;
            activeTerminalRun = terminal ? (runs = runs % 1000000 + 1) : 0;
            if (library.cancel) library.cancel(job.cancelled ? 1 : 0);
        }
        CodexRelay relay; int relayed[2];
        BOOL relaying = startCodexRelay(&relay, output, errors, relayed);
        int status = library.run((int)argvStrings.count, (const char *const *)strings.argv,
                                 (const char *const *)strings.envp, job.workingDirectory.fileSystemRepresentation,
                                 input, relaying ? relayed[0] : output, relaying ? relayed[1] : errors);
        if (relaying) finishCodexRelay(&relay, relayed);
        @synchronized (BerrryCodexLibrary.class) {
            activeCodexJob = nil; activeCodexLibrary = nil; activeTerminalRun = 0;
            if (library.cancel) library.cancel(0);
        }
        pthread_mutex_unlock(&runLock);
        job.resizeHandler = nil; job.rawTerminalInput = NO;
        freeCStrings(strings);
        return status;
    } cancel:^{
        // Ctrl-C: Codex drops its main future and the run returns 130. Codex
        // polls the flag every 100 ms (codex_arg0::set_embedded_cancelled).
        // The active run's library: a cancel never waits on a first load (a
        // job cancelled before its run starts is seen through job.cancelled).
        @synchronized (BerrryCodexLibrary.class) {
            if (activeCodexJob && activeCodexLibrary.cancel) activeCodexLibrary.cancel(1);
        }
    } error:error];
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
