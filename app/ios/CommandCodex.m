#import "CommandCodex.h"
#import "CommandFx.h"
#import "CommandJS.h"
#import "CommandMixed.h"
#import "CommandProcess.h"
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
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
static BerrryCommandJob *startShellScript(NSString *script, NSString *directory,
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
            BerrryCommandJob *job = startShellScript(script, directory, environment, columns, rows, &startError);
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
    if (!result[@"CODEX_HOME"].length) {
        NSString *home = result[@"HOME"].length ? result[@"HOME"] : NSHomeDirectory();
        result[@"CODEX_HOME"] = [home stringByAppendingPathComponent:@".codex"];
    }
    [NSFileManager.defaultManager createDirectoryAtPath:result[@"CODEX_HOME"]
                            withIntermediateDirectories:YES attributes:nil error:nil];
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
        // The cancel flag is process-wide; it only changes under this lock and
        // only for the active job, so a late Ctrl-C cannot leak into the next run.
        @synchronized (BerrryCodexLibrary.class) {
            activeCodexJob = job;
            activeCodexLibrary = library;
            activeTerminalRun = terminal ? (runs = runs % 1000000 + 1) : 0;
            if (library.cancel) library.cancel(job.cancelled ? 1 : 0);
        }
        int status = library.run((int)argvStrings.count, (const char *const *)strings.argv,
                                 (const char *const *)strings.envp, job.workingDirectory.fileSystemRepresentation,
                                 input, output, errors);
        @synchronized (BerrryCodexLibrary.class) {
            activeCodexJob = nil; activeCodexLibrary = nil; activeTerminalRun = 0;
            if (library.cancel) library.cancel(0);
        }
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
