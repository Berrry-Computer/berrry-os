#import "AgentSettings.h"
#import "CommandFx.h"
#import "CommandProcess.h"
#include <dlfcn.h>
#include <errno.h>
#include <unistd.h>
#include <stdatomic.h>

static atomic_bool permissionInteractive;
__attribute__((visibility("default"), used))
int berrry_fx_permission_interactive(void) { return atomic_load(&permissionInteractive) ? 1 : 0; }

typedef int (*FxRun)(int, char **, char **, int, int, int, int (*)(void *), void *);
typedef void (*FxCancel)(void);
typedef void (*FxConfigure)(const BerrryProcessAPI *);
typedef void (*FxPipeline)(BerrryPipelineStart);
typedef void (*FxMetered)(BerrryMeteredPipelineStart);

@interface BerrryFxLibrary : NSObject
@property(nonatomic) FxRun run;
@property(nonatomic) FxCancel cancel;
@property(nonatomic) FxConfigure configure;
@property(nonatomic) FxPipeline pipeline;
@property(nonatomic) FxMetered metered;
@property(nonatomic, copy) NSString *failure;
@end
@implementation BerrryFxLibrary
@end

@interface BerrryFxInvocation : NSObject
@property(atomic) FxCancel cancelFunction;
@end
@implementation BerrryFxInvocation
@end

static BerrryCommandJob *activeFxJob;
__attribute__((visibility("default"), used))
int berrry_fx_job_cancelled(void) {
    @synchronized (BerrryFxInvocation.class) { return activeFxJob.cancelled ? 1 : 0; }
}

// Bare `fx`, `fx login` and `fx setup` from the human terminal take raw bytes and
// polls this size instead of termios, TIOCGWINSZ and SIGWINCH.
static atomic_bool terminalInteractive;
__attribute__((visibility("default"), used))
int berrry_fx_terminal_interactive(void) { return atomic_load(&terminalInteractive) ? 1 : 0; }
__attribute__((visibility("default"), used))
int berrry_fx_terminal_size(int *columns, int *rows) {
    if (!atomic_load(&terminalInteractive)) return 0;
    @synchronized (BerrryFxInvocation.class) {
        if (!activeFxJob) return 0;
        [activeFxJob getColumns:columns rows:rows];
    }
    return 1;
}

static void fxChildSize(int *columns, int *rows) {
    *columns = 80; *rows = 24;
    @synchronized (BerrryFxInvocation.class) { [activeFxJob getColumns:columns rows:rows]; }
}
static int fxFollowChild(int error, BerrryProcess *result) {
    if (!error) {
        @synchronized (BerrryFxInvocation.class) {
            BerrryProcessInheritTerminalSize(result->id, activeFxJob);
        }
    }
    return error;
}
static int fxStartChild(int argc, const char *const *argv, const char *const *envp,
                        const char *cwd, BerrryProcess *result) {
    int columns, rows; fxChildSize(&columns, &rows);
    return fxFollowChild(berrry_process_start_with_size(argc, argv, envp, cwd, columns, rows, result), result);
}
static int fxStartMeteredPipeline(int count, const int *argc, const char *const *const *argv,
    const char *const *envp, const char *cwd, BerrryPipelineCharge charge, void *context, BerrryProcess *result) {
    int columns, rows; fxChildSize(&columns, &rows);
    return fxFollowChild(berrry_process_start_pipeline_with_size(count, argc, argv, envp, cwd,
                                                   charge, context, columns, rows, result), result);
}
static int fxStartPipeline(int count, const int *argc, const char *const *const *argv,
    const char *const *envp, const char *cwd, BerrryProcess *result) {
    return fxStartMeteredPipeline(count, argc, argv, envp, cwd, NULL, NULL, result);
}

// Only accessed on the serialized embedded-agent queue. Never unload a Zig
// runtime or configure its process hooks from a caller/UI thread.
static BerrryFxLibrary *loadLibrary(NSString *path) {
    static NSMutableDictionary<NSString *, BerrryFxLibrary *> *libraries;
    if (!libraries) libraries = [NSMutableDictionary dictionary];
    if (libraries[path]) return libraries[path];
    BerrryFxLibrary *library = [BerrryFxLibrary new];
    void *handle = dlopen(path.fileSystemRepresentation, RTLD_NOW | RTLD_LOCAL);
    if (!handle) {
        const char *detail = dlerror();
        library.failure = detail ? [NSString stringWithUTF8String:detail] : @"Cannot load Fx framework";
    } else {
        library.run = dlsym(handle, "berrry_fx_run_cancellable");
        library.cancel = dlsym(handle, "berrry_fx_cancel_ask");
        library.configure = dlsym(handle, "berrry_fx_set_process_api");
        library.pipeline = dlsym(handle, "berrry_fx_set_pipeline_start");
        library.metered = dlsym(handle, "berrry_fx_set_metered_pipeline_start");
        if (!library.run || !library.cancel || !library.configure || !library.pipeline || !library.metered)
            library.failure = @"Fx framework does not provide the required embedded ABI";
    }
    libraries[path] = library;
    return library;
}
static int jobCancelled(void *context) {
    return [(__bridge BerrryCommandJob *)context cancelled] ? 1 : 0;
}
static BerrryCommandJob *fail(NSError **error, int code, NSString *message) {
    if (error) *error = [NSError errorWithDomain:NSPOSIXErrorDomain code:code
                                      userInfo:@{NSLocalizedDescriptionKey:message}];
    return nil;
}

BOOL BerrryParseDirectCommand(NSString *command, NSString *name, NSArray<NSString *> **arguments, NSError **error) {
    if (arguments) *arguments = nil;
    NSMutableArray *words = [NSMutableArray array];
    NSMutableString *word = [NSMutableString string];
    unichar quote = 0;
    BOOL started = NO;
    NSString *failure = nil;
    for (NSUInteger i = 0; i <= command.length; ++i) {
        unichar c = i < command.length ? [command characterAtIndex:i] : 0;
        if (!c && i < command.length) { failure = @"NUL byte in Fx command"; break; }
        BOOL space = c == ' ' || c == '\t';
        BOOL operator = c && [@"|&;<>()\n\r" rangeOfString:[NSString stringWithCharacters:&c length:1]].location != NSNotFound;
        if (!quote && (!c || space || operator)) {
            if (started) {
                [words addObject:[word copy]]; [word setString:@""]; started = NO;
                if (words.count == 1 && ![words[0] isEqual:name]) return NO;
            }
            if (!c) break;
            if (operator) { failure = @"Fx pipelines, redirection and compound commands are not supported yet"; break; }
            continue;
        }
        if (!c) { failure = @"Unclosed quote in Fx command"; break; }
        started = YES;
        if (c == '\\' && quote != '\'') {
            if (++i == command.length) { failure = @"Trailing escape in Fx command"; break; }
            unichar next = [command characterAtIndex:i];
            // Within double quotes, backslash only quotes these special bytes.
            if (quote == '"' && next != '"' && next != '\\' && next != '$' && next != '`' && next != '\n')
                [word appendString:@"\\"];
            if (next != '\n') [word appendFormat:@"%C", next];
        } else if (c == quote) quote = 0;
        else if (!quote && (c == '\'' || c == '"')) quote = c;
        else if (quote != '\'' && (c == '$' || c == '`' || (!quote && (c == '*' || c == '?' || c == '[' || c == '~')))) {
            failure = @"Fx shell expansion is not supported yet; quote literal arguments with single quotes"; break;
        } else [word appendFormat:@"%C", c];
    }
    BOOL isFx = [words.firstObject isEqual:name] || (!words.count && [word isEqual:name]);
    if (!isFx) return NO;
    if (failure) { fail(error, EINVAL, [failure stringByReplacingOccurrencesOfString:@"Fx" withString:[name isEqual:@"fx"] ? @"Fx" : name]); return YES; }
    if (arguments) *arguments = words;
    return YES;
}

BOOL BerrryParseFxCommand(NSString *command, NSArray<NSString *> **arguments, NSError **error) {
    return BerrryParseDirectCommand(command, @"fx", arguments, error);
}

BOOL BerrryFxArgumentsUseTerminal(NSArray<NSString *> *arguments) {
    if (!arguments.count || ![arguments.firstObject isEqual:@"fx"]) return NO;
    return arguments.count == 1 || [@[@"login", @"setup"] containsObject:arguments[1]];
}

static BerrryCommandJob *startFx(NSArray<NSString *> *arguments, NSString *directory,
                                     NSDictionary<NSString *, NSString *> *environment,
                                     NSBundle *bundle, BOOL interactive, int columns, int rows, NSError **error) {
    if (!arguments.count || ![arguments.firstObject isEqual:@"fx"])
        return fail(error, EINVAL, @"Expected fx arguments");
    if (arguments.count > 1024) return fail(error, E2BIG, @"Too many Fx arguments");
    BOOL fullScreen = BerrryFxArgumentsUseTerminal(arguments);
    if (fullScreen && !interactive)
        return fail(error, ENOTSUP, @"Interactive Fx (bare fx, login, setup) needs the terminal");
    if (!fullScreen && ![@[@"ask", @"acp", @"--help", @"--version"] containsObject:arguments[1]])
        return fail(error, ENOTSUP, @"This Fx backend supports fx, login, setup, ask, acp, --help and --version");
    NSString *path = [(bundle ?: NSBundle.mainBundle).privateFrameworksPath
                     stringByAppendingPathComponent:@"FxEmbedded.framework/FxEmbedded"];
    if (!path || ![NSFileManager.defaultManager fileExistsAtPath:path])
        return fail(error, ENOENT, @"Fx is not bundled with this build");
    BerrryFxInvocation *invocation = [BerrryFxInvocation new];
    return [BerrryCommandJob startEmbeddedArguments:arguments directory:directory environment:environment columns:columns rows:rows runner:^int(BerrryCommandJob *job, NSArray<NSString *> *argvStrings, int input, int output, int errors) {
        if (job.cancelled) return 130;
        BerrryFxLibrary *library = loadLibrary(path);
        if (library.failure) {
            dprintf(errors, "fx: %s\n", library.failure.UTF8String);
            return 126;
        }
        invocation.cancelFunction = library.cancel;
        BerrryProcessAPI api = {fxStartChild, berrry_process_cancel, berrry_process_wait};
        library.configure(&api);
        library.pipeline(fxStartPipeline);
        library.metered(fxStartMeteredPipeline);
        NSError *settingsError;
        NSDictionary *overrides = (argvStrings.count == 1 || [@[@"ask",@"acp"] containsObject:argvStrings[1]]) ? [BerrryAgentSettings.shared overridesForEnvironment:job.environment error:&settingsError] : @{};
        if (!overrides) { dprintf(errors, "fx: %s\n", settingsError.localizedDescription.UTF8String); return 1; }
        NSMutableDictionary *fxEnvironment = [job.environment mutableCopy];
        [fxEnvironment addEntriesFromDictionary:overrides];
        if (fullScreen) fxEnvironment[@"TERM"] = @"xterm-256color";
        NSMutableArray<NSString *> *entries = [NSMutableArray array];
        for (NSString *key in fxEnvironment)
            [entries addObject:[NSString stringWithFormat:@"%@=%@", key, fxEnvironment[key]]];
        char **argv = calloc(argvStrings.count + 1, sizeof(char *));
        char **envp = calloc(entries.count + 1, sizeof(char *));
        if (!argv || !envp) { free(argv); free(envp); return 1; }
        for (NSUInteger i = 0; i < argvStrings.count; i++) argv[i] = (char *)argvStrings[i].UTF8String;
        for (NSUInteger i = 0; i < entries.count; i++) envp[i] = (char *)entries[i].UTF8String;
        @synchronized (BerrryFxInvocation.class) { activeFxJob = job; }
        atomic_store(&permissionInteractive, interactive);
        atomic_store(&terminalInteractive, fullScreen);
        int status = library.run((int)argvStrings.count, argv, envp, input, output, errors,
                                 jobCancelled, (__bridge void *)job);
        atomic_store(&permissionInteractive, false);
        atomic_store(&terminalInteractive, false);
        @synchronized (BerrryFxInvocation.class) { activeFxJob = nil; }
        free(argv); free(envp);
        return status;
    } cancel:^{
        FxCancel cancel = invocation.cancelFunction;
        if (cancel) cancel(); // Job ownership protects against late/queued cancellation.
    } error:error];
}

BerrryCommandJob *BerrryStartFxCommand(NSArray<NSString *> *arguments, NSString *directory,
                                     NSDictionary<NSString *, NSString *> *environment,
                                     NSBundle *bundle, NSError **error) {
    return startFx(arguments, directory, environment, bundle, NO, 80, 24, error);
}
BerrryCommandJob *BerrryStartFxTerminalCommand(NSArray<NSString *> *arguments, NSString *directory,
                                             NSDictionary<NSString *, NSString *> *environment,
                                             NSError **error) {
    return startFx(arguments, directory, environment, nil, YES, 80, 24, error);
}

BerrryCommandJob *BerrryStartFxCommandWithSize(NSArray<NSString *> *arguments, NSString *directory,
    NSDictionary<NSString *, NSString *> *environment, NSBundle *bundle, int columns, int rows, NSError **error) {
    return startFx(arguments, directory, environment, bundle, NO, columns, rows, error);
}
BerrryCommandJob *BerrryStartFxTerminalCommandWithSize(NSArray<NSString *> *arguments, NSString *directory,
    NSDictionary<NSString *, NSString *> *environment, int columns, int rows, NSError **error) {
    return startFx(arguments, directory, environment, nil, YES, columns, rows, error);
}
