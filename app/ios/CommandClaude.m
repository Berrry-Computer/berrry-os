#import "CommandClaude.h"
#import "VirtualPaths.h"
#if BERRRY_CLAUDE_HOST
#import "ClaudeHost/ClaudeHost.h"
#import "CommandProcess.h"
#import "CommandRipgrep.h"
#include <errno.h>
#include <sys/stat.h>

static id fail(NSError **error, int code, NSString *message) {
    if (error) *error = [NSError errorWithDomain:NSPOSIXErrorDomain code:code userInfo:@{NSLocalizedDescriptionKey: message}];
    return nil;
}

NSString *BerrryClaudeScriptPath(NSDictionary<NSString *, NSString *> *environment) {
    NSString *path = environment[@"BERRRY_CLAUDE_CLI"];
    if (path.length) return path;
    NSString *documents = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
    return [documents stringByAppendingPathComponent:@"claude/cli.js"];
}

// Claude Code keys its state by cwd: ~/.claude/projects/<cwd with every
// non-alphanumeric as '-'> holds a project's sessions, ~/.claude.json
// "projects" its trust. Before virtual paths those cwds were container paths,
// so move both to the virtual names (VirtualPaths.h); a project directory
// already there keeps its files and gains the old ones it lacks. `home` is
// real. Returns the project directories moved.
static NSRegularExpression *containerSlug(void) {
    static NSRegularExpression *pattern;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        pattern = [NSRegularExpression regularExpressionWithPattern:
                   @"^(?:-private)?-var-mobile-Containers-Data-Application-[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}"
                   @"(?:(-Library-Application-Support-home)(?=-|$)|(?=-))(.*)$" options:0 error:nil];
    });
    return pattern;
}
int BerrryClaudeRehomeProjects(NSString *home) {
    NSFileManager *files = NSFileManager.defaultManager;
    NSString *config = [home stringByAppendingPathComponent:@".claude.json"];
    NSString *json = [NSString stringWithContentsOfFile:config encoding:NSUTF8StringEncoding error:NULL];
    NSString *virtualJSON = BerrryVirtualizeContainerPaths(json);
    // Only when the result still parses: a merged duplicate key would not.
    if (virtualJSON && ![virtualJSON isEqual:json] &&
        [NSJSONSerialization JSONObjectWithData:[virtualJSON dataUsingEncoding:NSUTF8StringEncoding] options:0 error:NULL])
        [virtualJSON writeToFile:config atomically:YES encoding:NSUTF8StringEncoding error:NULL];
    NSString *projects = [home stringByAppendingPathComponent:@".claude/projects"];
    int moved = 0;
    for (NSString *name in [files contentsOfDirectoryAtPath:projects error:NULL]) {
        NSTextCheckingResult *m = [containerSlug() firstMatchInString:name options:0 range:NSMakeRange(0, name.length)];
        if (!m) continue;
        NSString *rest = [name substringWithRange:[m rangeAtIndex:2]];
        NSString *target = [m rangeAtIndex:1].location != NSNotFound ? [@"-home-berrry" stringByAppendingString:rest] : rest;
        if (!target.length) continue;
        NSString *from = [projects stringByAppendingPathComponent:name], *to = [projects stringByAppendingPathComponent:target];
        if ([files moveItemAtPath:from toPath:to error:NULL]) { moved++; continue; }
        for (NSString *item in [files contentsOfDirectoryAtPath:from error:NULL])
            [files moveItemAtPath:[from stringByAppendingPathComponent:item] toPath:[to stringByAppendingPathComponent:item] error:NULL];
        if (![files contentsOfDirectoryAtPath:from error:NULL].count) [files removeItemAtPath:from error:NULL];
        moved++;
    }
    return moved;
}

// The job whose terminal size children follow. Any number of Claudes run at
// once, each on its own thread, and the host starts children from its JS
// thread, so the job is the calling thread's (set around -run; the job
// outlives the run).
static _Thread_local __unsafe_unretained BerrryCommandJob *threadClaudeJob;
static int claudeStartChild(int argc, const char *const *argv, const char *const *envp,
                            const char *cwd, BerrryProcess *result) {
    int columns = 80, rows = 24;
    BerrryCommandJob *job = threadClaudeJob;
    [job getColumns:&columns rows:&rows];
    int error = berrry_process_start_with_size(argc, argv, envp, cwd, columns, rows, result);
    if (!error && job) BerrryProcessInheritTerminalSize(result->id, job);
    return error;
}

// The environment the host runs with, from the job's (virtual) one.
static NSMutableDictionary<NSString *, NSString *> *hostEnvironmentOf(BerrryCommandJob *job, double jobStartMs) {
    NSMutableDictionary<NSString *, NSString *> *hostEnvironment = [job.environment mutableCopy];
    if (hostEnvironment[@"CLAUDE_HOST_PROFILE"].length) hostEnvironment[@"__BERRRY_JOB_START_MS"] = [NSString stringWithFormat:@"%.1f", jobStartMs];
    hostEnvironment[@"TERM"] = @"xterm-256color"; // the terminal's emulation, not the app's inherited TERM
    // Claude Code finds rg with Bun.which (a $PATH scan for a file), then
    // spawns that path: the stub directory makes it the native `rg` command.
    NSString *path = hostEnvironment[@"PATH"];
    hostEnvironment[@"PATH"] = path.length ? [BerrryCommandStubDirectory() stringByAppendingFormat:@":%@", path]
                                           : BerrryCommandStubDirectory();
    // The Bash tool's shell: the stub's path passes Claude Code's check
    // (a name containing bash, executable); the host runs it in-process
    // on just-bash, which hands stub commands back to the process API.
    if (!hostEnvironment[@"CLAUDE_CODE_SHELL"].length)
        hostEnvironment[@"CLAUDE_CODE_SHELL"] = [BerrryCommandStubDirectory() stringByAppendingPathComponent:@"bash"];
    hostEnvironment[@"JUST_BASH_HOST_DIRS"] = BerrryCommandStubDirectory();
    return hostEnvironment;
}

// Checks the bundle and moves old project state; returns the real script
// path, or nil after telling the user.
static NSString *prepareClaudeRun(BerrryCommandJob *job, int errors) {
    // The job's environment is virtual; the host reads the script itself.
    NSString *script = BerrryRealPath(BerrryClaudeScriptPath(job.environment));
    if (![NSFileManager.defaultManager isReadableFileAtPath:script]) {
        if (errors >= 0)
            dprintf(errors, "claude: no Claude Code bundle at %s\n"
                            "Copy cli.js there (it is not shipped with Berrry) or set BERRRY_CLAUDE_CLI.\n", BerrryVirtualPath(script).UTF8String);
        return nil;
    }
    if (BerrryVirtualPathsActive() && job.environment[@"HOME"].length)
        BerrryClaudeRehomeProjects(BerrryRealPath(job.environment[@"HOME"]));
    return script;
}

// Wires a host to the job whose terminal it runs in.
static void attachHost(BerrryClaudeHost *host, BerrryCommandJob *job) {
    __weak BerrryCommandJob *weakJob = job;
    host.terminalSize = ^(int *c, int *r) { [weakJob getColumns:c rows:r]; };
    // The human terminal is the tty: Ink's raw mode switches its line
    // discipline, and a size change reaches Ink as stdout 'resize'.
    host.interactive = YES;
    host.setRawMode = ^(BOOL raw) { weakJob.rawTerminalInput = raw; };
    __weak BerrryClaudeHost *weakHost = host;
    job.resizeHandler = ^{ [weakHost terminalResized]; };
    host.reportTiming = job.environment[@"CLAUDE_HOST_TIMING"].length > 0;
}

#pragma mark warm context

// What a warm context must share with the command that adopts it: the cwd
// (Claude Code's module init reads it), the bundle (path, size, mtime) and
// the variables read before the CLI entry (by the host's boot, the shim, or
// the bundle's top level). Everything else is rebound at entry.
static NSArray<NSString *> *warmBootKeys(void) {
    return @[@"HOME", @"TMPDIR", @"XDG_RUNTIME_DIR", @"CLAUDE_CODE_TMPDIR", @"CLAUDE_CONFIG_DIR", @"AI_AGENT",
             @"CLAUDE_CODE_REMOTE", @"BERRRY_CLAUDE_PLATFORM", @"CLAUDE_HOST_PROFILE", @"CLAUDE_HOST_TRACE",
             @"CLAUDE_HOST_CACHE", @"CLAUDE_HOST_TIMING", @"BERRRY_CLAUDE_CLI", @"PATH"];
}
static NSString *warmKey(NSString *directory, NSDictionary<NSString *, NSString *> *environment) {
    NSString *script = BerrryRealPath(BerrryClaudeScriptPath(environment));
    struct stat st;
    if (stat(script.fileSystemRepresentation, &st)) return nil;
    NSMutableString *key = [NSMutableString stringWithFormat:@"%@\n%@\n%lld\n%ld.%ld", directory, script,
                            (long long)st.st_size, (long)st.st_mtimespec.tv_sec, (long)st.st_mtimespec.tv_nsec];
    for (NSString *k in warmBootKeys()) [key appendFormat:@"\n%@=%@", k, environment[k] ?: @"\x01"];
    return key;
}

BOOL BerrryClaudeWarmEnabled(NSDictionary<NSString *, NSString *> *environment) {
    NSString *flag = (environment ?: NSProcessInfo.processInfo.environment)[@"BERRRY_CLAUDE_WARM"];
    return [flag isEqual:@"1"];
}

@interface BerrryClaudeWarm () {
    @public // this file's C functions fill them in
    BerrryCommandJob *_job;          // the pre-run's own job (thread, stdio until adopted)
    BerrryClaudeHost *_host;
    dispatch_semaphore_t _done;
    int _status;
    BOOL _ready, _adopted, _discarded;
    id _memoryObserver;
}
@property(nonatomic, copy) NSString *key;
@end

@implementation BerrryClaudeWarm
- (BOOL)ready { @synchronized (self) { return _ready && !_discarded; } }
- (void)discard {
    BerrryClaudeHost *host = nil;
    @synchronized (self) {
        if (_discarded || _adopted) return;
        _discarded = YES; host = _host;
    }
    if (_memoryObserver) { [NSNotificationCenter.defaultCenter removeObserver:_memoryObserver]; _memoryObserver = nil; }
    [host cancel];
    [_job cancel];
}
- (void)dealloc { [self discard]; }
// Hands the warm host to `job` when it matches; returns NO to run cold.
- (BOOL)adoptForJob:(BerrryCommandJob *)job arguments:(NSArray<NSString *> *)argv environment:(NSDictionary *)hostEnvironment
              input:(int)input output:(int)output errors:(int)errors host:(BerrryClaudeHost **)hostOut {
    BerrryClaudeHost *host;
    @synchronized (self) {
        if (!_ready || _discarded || _adopted || ![_key isEqual:warmKey(job.workingDirectory, job.environment)]) return NO;
        _adopted = YES; host = _host;
    }
    if (_memoryObserver) { [NSNotificationCenter.defaultCenter removeObserver:_memoryObserver]; _memoryObserver = nil; }
    attachHost(host, job);
    __unsafe_unretained BerrryCommandJob *unretained = job;
    [host adoptArguments:argv environment:hostEnvironment input:input output:output errors:errors onLoop:^{ threadClaudeJob = unretained; }];
    *hostOut = host;
    return YES;
}
- (int)waitForExit {
    dispatch_semaphore_wait(_done, DISPATCH_TIME_FOREVER);
    return _status;
}
@end

BerrryClaudeWarm *BerrryClaudePrewarm(NSString *directory, NSDictionary<NSString *, NSString *> *environment) {
    if (!BerrryClaudeWarmEnabled(environment)) return nil;
    NSString *hostDirectory = [NSBundle.mainBundle pathForResource:@"claude-host" ofType:nil];
    if (!hostDirectory) return nil;
    BerrryClaudeWarm *warm = [BerrryClaudeWarm new];
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    warm->_done = done;
    __weak BerrryClaudeWarm *weakWarm = warm;
    NSObject *lock = [NSObject new];
    __block BerrryClaudeHost *running = nil;
    BerrryCommandJob *job = [BerrryCommandJob startConcurrentEmbeddedArguments:@[@"claude"] directory:directory environment:environment columns:80 rows:24 runner:^int(BerrryCommandJob *job, NSArray<NSString *> *argv, int input, int output, int errors) {
        int status = 130;
        NSString *script = job.cancelled ? nil : prepareClaudeRun(job, -1);
        BerrryClaudeWarm *w = weakWarm;
        NSString *key = script ? warmKey(job.workingDirectory, job.environment) : nil;
        if (w && key) {
            BerrryProcessAPI api = {claudeStartChild, berrry_process_cancel, berrry_process_wait};
            NSString *hostDirectory = [NSBundle.mainBundle pathForResource:@"claude-host" ofType:nil];
            BerrryClaudeHost *host = [[BerrryClaudeHost alloc] initWithHostDirectory:hostDirectory script:script arguments:argv
                environment:hostEnvironmentOf(job, 0) directory:job.workingDirectory input:input output:output errors:errors processAPI:api];
            host.warm = YES;
            host.interactive = YES;
            host.warmReady = ^{ BerrryClaudeWarm *ww = weakWarm; if (ww) @synchronized (ww) { ww->_ready = YES; } };
            @synchronized (w) { w.key = key; w->_host = host; if (w->_discarded) [host cancel]; }
            @synchronized (lock) { running = host; }
            w = nil; // the pool owns the warm object, not this thread
            threadClaudeJob = job;
            status = [host run];
            threadClaudeJob = nil;
            @synchronized (lock) { running = nil; }
        }
        BerrryClaudeWarm *after = weakWarm;
        if (after) after->_status = status;
        dispatch_semaphore_signal(done);
        return status;
    } cancel:^{
        BerrryClaudeHost *host;
        @synchronized (lock) { host = running; }
        [host cancel];
    } error:NULL];
    if (!job) return nil;
    warm->_job = job;
    warm.key = warmKey(job.workingDirectory, job.environment);
    // A memory warning drops a context nobody adopted yet (~300 MB).
    warm->_memoryObserver = [NSNotificationCenter.defaultCenter addObserverForName:@"UIApplicationDidReceiveMemoryWarningNotification"
        object:nil queue:nil usingBlock:^(NSNotification *note) { [weakWarm discard]; }];
    return warm;
}

BerrryCommandJob *BerrryStartClaudeCommandWithSize(NSArray<NSString *> *arguments, NSString *directory,
    NSDictionary<NSString *, NSString *> *environment, int columns, int rows, NSError **error) {
    return BerrryStartClaudeCommandWarm(arguments, directory, environment, columns, rows, nil, error);
}

BerrryCommandJob *BerrryStartClaudeCommandWarm(NSArray<NSString *> *arguments, NSString *directory,
    NSDictionary<NSString *, NSString *> *environment, int columns, int rows, BerrryClaudeWarm *warm, NSError **error) {
    if (!arguments.count || ![arguments.firstObject isEqual:@"claude"]) { [warm discard]; return fail(error, EINVAL, @"Expected claude arguments"); }
    if (arguments.count > 1024) { [warm discard]; return fail(error, E2BIG, @"Too many claude arguments"); }
    NSString *hostDirectory = [NSBundle.mainBundle pathForResource:@"claude-host" ofType:nil];
    if (!hostDirectory) { [warm discard]; return fail(error, ENOENT, @"claude: host runtime is not bundled with this build"); }
    __block BerrryClaudeHost *running = nil;
    NSObject *lock = [NSObject new];
    return [BerrryCommandJob startConcurrentEmbeddedArguments:arguments directory:directory environment:environment columns:columns rows:rows runner:^int(BerrryCommandJob *job, NSArray<NSString *> *argv, int input, int output, int errors) {
        if (job.cancelled) { [warm discard]; return 130; }
        double jobStartMs = [NSDate date].timeIntervalSince1970 * 1000;
        NSString *script = prepareClaudeRun(job, errors);
        if (!script) { [warm discard]; return 127; }
        NSMutableDictionary<NSString *, NSString *> *hostEnvironment = hostEnvironmentOf(job, jobStartMs);
        // A warm context made for this tab, same cwd and bundle: run its
        // entry with this command's argv, env and stdio. Otherwise cold.
        BerrryClaudeHost *host = nil;
        if (warm && [warm adoptForJob:job arguments:argv environment:hostEnvironment input:input output:output errors:errors host:&host]) {
            @synchronized (lock) { running = host; }
            if (job.cancelled) [host cancel];
            int status = [warm waitForExit];
            job.resizeHandler = nil; job.rawTerminalInput = NO;
            @synchronized (lock) { running = nil; }
            return status;
        }
        [warm discard];
        BerrryProcessAPI api = {claudeStartChild, berrry_process_cancel, berrry_process_wait};
        host = [[BerrryClaudeHost alloc] initWithHostDirectory:hostDirectory script:script arguments:argv
            environment:hostEnvironment directory:job.workingDirectory input:input output:output errors:errors processAPI:api];
        attachHost(host, job);
        @synchronized (lock) { running = host; }
        threadClaudeJob = job;
        int status = job.cancelled ? 130 : [host run];
        job.resizeHandler = nil; job.rawTerminalInput = NO;
        threadClaudeJob = nil;
        @synchronized (lock) { running = nil; }
        return status;
    } cancel:^{
        BerrryClaudeHost *host;
        @synchronized (lock) { host = running; }
        [host cancel];
    } error:error];
}
#endif
