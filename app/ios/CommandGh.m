#import "CommandGh.h"
#import "CommandJob.h"
#import "VirtualPaths.h"
#import <ios_system/ios_system.h>
#include <dlfcn.h>
#include <sys/param.h>
#include <unistd.h>

extern void replaceCommand(NSString *commandName, NSString *functionName, bool allOccurences);

// Mirrors BerrryGhJob in tools/ios/gh-embedded/gh-embedded.c.
typedef struct {
    int input, output, error;
    int terminal;
    const char *const *envp;
    const char *cwd;
    void *context;
    int (*cancelled)(void *context);
    int (*size)(void *context, int *columns, int *rows);
    void (*raw)(void *context, int raw);
} BerrryGhJob;
typedef int (*GhRun)(int, const char *const *, const BerrryGhJob *);

static NSString *frameworkPath(void) {
    return [NSBundle.mainBundle.privateFrameworksPath
            stringByAppendingPathComponent:@"GhEmbedded.framework/GhEmbedded"];
}

BOOL BerrryGhAvailable(void) {
    NSString *path = frameworkPath();
    return path && [NSFileManager.defaultManager fileExistsAtPath:path];
}

void BerrryRegisterGhCommand(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        if (BerrryGhAvailable()) replaceCommand(@"gh", @"berrry_gh_main", false);
    });
}

// Loading the dylib starts the Go runtime; it is never unloaded.
static GhRun loadRun(NSString **failure) {
    static GhRun run;
    static NSString *problem;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        void *handle = dlopen(frameworkPath().fileSystemRepresentation, RTLD_NOW | RTLD_LOCAL);
        if (!handle) {
            const char *detail = dlerror();
            problem = detail ? @(detail) : @"cannot load GhEmbedded.framework";
        } else if (!(run = (GhRun)dlsym(handle, "berrry_gh_run")))
            problem = @"GhEmbedded.framework does not provide berrry_gh_run";
    });
    if (failure) *failure = problem;
    return run;
}

// Called on gh's threads.
static int ghCancelled(void *context) {
    @autoreleasepool { return context && ((__bridge BerrryCommandJob *)context).cancelled ? 1 : 0; }
}
static int ghSize(void *context, int *columns, int *rows) {
    @autoreleasepool {
        BerrryCommandJob *job = (__bridge BerrryCommandJob *)context;
        if (!job) return 0;
        [job getColumns:columns rows:rows];
        return 1;
    }
}
static void ghRaw(void *context, int raw) {
    @autoreleasepool { ((__bridge BerrryCommandJob *)context).rawTerminalInput = raw != 0; }
}

// The command's environment plus what gh needs on iOS: no child processes
// (pager, telemetry sender, browser, update check), HOME for its config.
static char **ghEnvironment(NSString *cwd) {
    NSMutableDictionary<NSString *, NSString *> *env = [NSMutableDictionary dictionary];
    for (char **entry = environmentVariables(ios_currentPid()); entry && *entry; entry++) {
        NSString *pair = @(*entry);
        NSRange equals = [pair rangeOfString:@"="];
        if (pair && equals.location != NSNotFound && equals.location > 0)
            env[[pair substringToIndex:equals.location]] = [pair substringFromIndex:equals.location + 1];
    }
    if (!env[@"HOME"].length) env[@"HOME"] = BerrryVirtualPath(BerrryUserHome());
    if (!env[@"GH_PAGER"]) env[@"GH_PAGER"] = @"cat";              // cannot spawn a pager
    if (!env[@"GH_TELEMETRY"]) env[@"GH_TELEMETRY"] = @"false";    // the sender is a child process
    if (!env[@"GH_NO_UPDATE_NOTIFIER"]) env[@"GH_NO_UPDATE_NOTIFIER"] = @"1";
    if (!env[@"TERM"].length) env[@"TERM"] = @"dumb";
    if (cwd) env[@"PWD"] = BerrryVirtualPath(cwd);
    char **out = calloc(env.count + 1, sizeof(char *));
    NSUInteger i = 0;
    for (NSString *key in env) out[i++] = strdup([NSString stringWithFormat:@"%@=%@", key, env[key]].UTF8String);
    return out;
}

__attribute__((visibility("default"), used))
int berrry_gh_main(int argc, char **argv) {
    @autoreleasepool {
        NSString *failure;
        GhRun run = loadRun(&failure);
        if (!run) {
            fprintf(thread_stderr, "gh: GitHub CLI unavailable: %s\n", failure.UTF8String);
            return 126;
        }
        BerrryCommandJob *job = BerrryCurrentCommandJob();
        if (thread_stdout) fflush(thread_stdout);
        if (thread_stderr) fflush(thread_stderr);
        int input = thread_stdin ? fileno(thread_stdin) : -1;
        int output = thread_stdout ? fileno(thread_stdout) : -1;
        int errors = thread_stderr ? fileno(thread_stderr) : -1;
        char cwd[MAXPATHLEN];
        if (input < 0 || output < 0 || errors < 0 || !getcwd(cwd, sizeof cwd)) {
            if (errors >= 0) dprintf(errors, "gh: no usable streams or working directory\n");
            return 126;
        }
        int terminal = 0;
        int streams[] = {input, output, errors};
        for (int i = 0; i < 3; i++)
            if (job ? BerrryCommandStreamIsTerminal(i, streams[i]) : ios_isatty(i)) terminal |= 1 << i;
        char **envp = ghEnvironment(@(cwd));
        BerrryGhJob gh = {
            .input = input, .output = output, .error = errors, .terminal = terminal,
            .envp = (const char *const *)envp, .cwd = cwd,
            .context = (__bridge void *)job, .cancelled = ghCancelled,
            .size = ghSize, .raw = job ? ghRaw : NULL,
        };
        int status = run(argc, (const char *const *)argv, &gh);
        for (char **p = envp; *p; p++) free(*p);
        free(envp);
        return job.cancelled ? 130 : status;
    }
}
