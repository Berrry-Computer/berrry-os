#import "AgentSettings.h"
#import "CommandFx.h"
#import "CommandProcess.h"
#include <dlfcn.h>
#include <errno.h>
#include <unistd.h>
#include <stdatomic.h>
#include <mach-o/loader.h>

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
@property(nonatomic) uintptr_t textStart, textEnd; // the image's __TEXT, to tell its calls apart
@end
@implementation BerrryFxLibrary
@end

@interface BerrryFxInvocation : NSObject
@property(atomic) FxCancel cancelFunction;
@end
@implementation BerrryFxInvocation
@end

// Concurrent runs. Fx keeps its state in Zig globals (stdio, environment,
// Io, caches), so two runs cannot share one image. The app bundles copies of
// the framework (FxEmbedded, FxEmbedded2, ...; tools/ios/build-fx-framework.sh)
// and each run takes a free one: dyld loads each copy as its own image, with
// its own globals. Fx calls back by symbol name (dlsym RTLD_DEFAULT), so a
// callback tells which run it serves by the image its return address is in.
#define FX_SLOTS 4
typedef struct {
    BerrryFxLibrary *__unsafe_unretained library; // kept alive by the library cache
    BerrryCommandJob *__unsafe_unretained job;    // set while busy; the job outlives its run
    atomic_bool permissionInteractive, terminalInteractive;
    BOOL busy;
} FxSlot;
static FxSlot slots[FX_SLOTS];
static _Thread_local FxSlot *threadSlot; // the runner thread's, for calls not made from an Fx image

static FxSlot *slotForAddress(const void *address) {
    uintptr_t pc = (uintptr_t)address;
    for (int i = 0; i < FX_SLOTS; i++) {
        BerrryFxLibrary *library = slots[i].library;
        if (library && pc >= library.textStart && pc < library.textEnd) return &slots[i];
    }
    return threadSlot;
}
#define CALLER_SLOT() slotForAddress(__builtin_extract_return_addr(__builtin_return_address(0)))

static BerrryCommandJob *slotJob(FxSlot *slot) {
    if (!slot) return nil;
    @synchronized (BerrryFxInvocation.class) { return slot->busy ? slot->job : nil; }
}

__attribute__((visibility("default"), used))
int berrry_fx_permission_interactive(void) {
    FxSlot *slot = CALLER_SLOT();
    return slot && atomic_load(&slot->permissionInteractive) ? 1 : 0;
}
__attribute__((visibility("default"), used))
int berrry_fx_job_cancelled(void) {
    return slotJob(CALLER_SLOT()).cancelled ? 1 : 0;
}

// Bare `fx`, `fx login` and `fx setup` from the human terminal take raw bytes and
// polls this size instead of termios, TIOCGWINSZ and SIGWINCH.
__attribute__((visibility("default"), used))
int berrry_fx_terminal_interactive(void) {
    FxSlot *slot = CALLER_SLOT();
    return slot && atomic_load(&slot->terminalInteractive) ? 1 : 0;
}
__attribute__((visibility("default"), used))
int berrry_fx_terminal_size(int *columns, int *rows) {
    FxSlot *slot = CALLER_SLOT();
    if (!slot || !atomic_load(&slot->terminalInteractive)) return 0;
    BerrryCommandJob *job = slotJob(slot);
    if (!job) return 0;
    [job getColumns:columns rows:rows];
    return 1;
}

static int fxStartChildSized(FxSlot *slot, int count, const int *argc, const char *const *const *argv,
    const char *const *envp, const char *cwd, BerrryPipelineCharge charge, void *context, BerrryProcess *result) {
    int columns = 80, rows = 24;
    BerrryCommandJob *job = slotJob(slot);
    [job getColumns:&columns rows:&rows];
    int error = count < 0 ? berrry_process_start_with_size(argc[0], argv[0], envp, cwd, columns, rows, result)
                          : berrry_process_start_pipeline_with_size(count, argc, argv, envp, cwd, charge, context, columns, rows, result);
    if (!error && job) BerrryProcessInheritTerminalSize(result->id, job);
    return error;
}
static int fxStartChild(int argc, const char *const *argv, const char *const *envp,
                        const char *cwd, BerrryProcess *result) {
    return fxStartChildSized(CALLER_SLOT(), -1, &argc, (const char *const *const *)&argv, envp, cwd, NULL, NULL, result);
}
static int fxStartMeteredPipeline(int count, const int *argc, const char *const *const *argv,
    const char *const *envp, const char *cwd, BerrryPipelineCharge charge, void *context, BerrryProcess *result) {
    return fxStartChildSized(CALLER_SLOT(), count, argc, argv, envp, cwd, charge, context, result);
}
static int fxStartPipeline(int count, const int *argc, const char *const *const *argv,
    const char *const *envp, const char *cwd, BerrryProcess *result) {
    return fxStartChildSized(CALLER_SLOT(), count, argc, argv, envp, cwd, NULL, NULL, result);
}

static void findText(BerrryFxLibrary *library, void *symbol) {
    Dl_info info;
    if (!dladdr(symbol, &info) || !info.dli_fbase) return;
    const struct mach_header_64 *header = info.dli_fbase;
    const struct load_command *command = (const void *)(header + 1);
    for (uint32_t i = 0; i < header->ncmds; i++) {
        if (command->cmd == LC_SEGMENT_64) {
            const struct segment_command_64 *segment = (const void *)command;
            if (!strcmp(segment->segname, "__TEXT")) {
                library.textStart = (uintptr_t)header; // __TEXT starts at the header
                library.textEnd = (uintptr_t)header + segment->vmsize;
                return;
            }
        }
        command = (const void *)((const char *)command + command->cmdsize);
    }
}

// Images stay loaded: a Zig runtime is never unloaded.
static BerrryFxLibrary *loadLibrary(NSString *path) {
    static NSMutableDictionary<NSString *, BerrryFxLibrary *> *libraries;
    @synchronized (BerrryFxLibrary.class) {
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
            else findText(library, (void *)library.run);
        }
        libraries[path] = library;
        return library;
    }
}

// Slot i's image: FxEmbedded.framework/FxEmbedded, then FxEmbedded<i+1>.
static NSString *slotPath(NSBundle *bundle, int i) {
    NSString *name = i ? [NSString stringWithFormat:@"FxEmbedded%d", i + 1] : @"FxEmbedded";
    return [bundle.privateFrameworksPath stringByAppendingPathComponent:
            [NSString stringWithFormat:@"%@.framework/%@", name, name]];
}
// A free slot whose image is bundled, or -1 when all are busy.
static int takeSlot(NSBundle *bundle, BerrryCommandJob *job, int *bundled) {
    int count = 0;
    for (int i = 0; i < FX_SLOTS; i++) {
        if (![NSFileManager.defaultManager fileExistsAtPath:slotPath(bundle, i)]) break;
        count++;
        @synchronized (BerrryFxInvocation.class) {
            if (slots[i].busy) continue;
            slots[i].busy = YES; slots[i].job = job;
        }
        if (bundled) *bundled = count;
        return i;
    }
    if (bundled) *bundled = count;
    return -1;
}
static void releaseSlot(int i) {
    atomic_store(&slots[i].permissionInteractive, false);
    atomic_store(&slots[i].terminalInteractive, false);
    @synchronized (BerrryFxInvocation.class) { slots[i].busy = NO; slots[i].job = nil; }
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

static int runInSlot(int slot, BerrryCommandJob *job, BerrryFxInvocation *invocation, NSArray<NSString *> *argvStrings,
                     int input, int output, int errors, BOOL interactive, BOOL fullScreen, NSBundle *frameworks);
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
    NSBundle *frameworks = bundle ?: NSBundle.mainBundle;
    if (![NSFileManager.defaultManager fileExistsAtPath:slotPath(frameworks, 0)])
        return fail(error, ENOENT, @"Fx is not bundled with this build");
    BerrryFxInvocation *invocation = [BerrryFxInvocation new];
    return [BerrryCommandJob startConcurrentEmbeddedArguments:arguments directory:directory environment:environment columns:columns rows:rows runner:^int(BerrryCommandJob *job, NSArray<NSString *> *argvStrings, int input, int output, int errors) {
        if (job.cancelled) return 130;
        int bundled = 0, slot = takeSlot(frameworks, job, &bundled);
        if (slot < 0) {
            dprintf(errors, "fx: waiting for one of the %d fx already running in other tabs (Ctrl-C to give up)\n", bundled);
            while ((slot = takeSlot(frameworks, job, NULL)) < 0) {
                if (job.cancelled) return 130;
                usleep(100000);
            }
        }
        int status = runInSlot(slot, job, invocation, argvStrings, input, output, errors, interactive, fullScreen, frameworks);
        @synchronized (invocation) { invocation.cancelFunction = NULL; }
        releaseSlot(slot);
        return status;
    } cancel:^{
        // cancel_ask of this run's image; the job flag is latched first. Under
        // the invocation lock, so it cannot land on the image's next run.
        @synchronized (invocation) {
            FxCancel cancel = invocation.cancelFunction;
            if (cancel) cancel();
        }
    } error:error];
}

static int runInSlot(int slot, BerrryCommandJob *job, BerrryFxInvocation *invocation, NSArray<NSString *> *argvStrings,
                     int input, int output, int errors, BOOL interactive, BOOL fullScreen, NSBundle *frameworks) {
    BerrryFxLibrary *library = loadLibrary(slotPath(frameworks, slot));
    if (library.failure) {
        dprintf(errors, "fx: %s\n", library.failure.UTF8String);
        return 126;
    }
    @synchronized (BerrryFxInvocation.class) { slots[slot].library = library; }
    @synchronized (invocation) { invocation.cancelFunction = library.cancel; }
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
    atomic_store(&slots[slot].permissionInteractive, interactive);
    atomic_store(&slots[slot].terminalInteractive, fullScreen);
    threadSlot = &slots[slot];
    int status = library.run((int)argvStrings.count, argv, envp, input, output, errors,
                             jobCancelled, (__bridge void *)job);
    threadSlot = NULL;
    free(argv); free(envp);
    return status;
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
