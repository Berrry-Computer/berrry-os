#import "CommandClaude.h"
#if BERRRY_CLAUDE_HOST
#import "ClaudeHost/ClaudeHost.h"
#import "CommandProcess.h"
#import "CommandRipgrep.h"
#include <errno.h>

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

BerrryCommandJob *BerrryStartClaudeCommandWithSize(NSArray<NSString *> *arguments, NSString *directory,
    NSDictionary<NSString *, NSString *> *environment, int columns, int rows, NSError **error) {
    if (!arguments.count || ![arguments.firstObject isEqual:@"claude"]) return fail(error, EINVAL, @"Expected claude arguments");
    if (arguments.count > 1024) return fail(error, E2BIG, @"Too many claude arguments");
    NSString *hostDirectory = [NSBundle.mainBundle pathForResource:@"claude-host" ofType:nil];
    if (!hostDirectory) return fail(error, ENOENT, @"claude: host runtime is not bundled with this build");
    __block BerrryClaudeHost *running = nil;
    NSObject *lock = [NSObject new];
    return [BerrryCommandJob startConcurrentEmbeddedArguments:arguments directory:directory environment:environment columns:columns rows:rows runner:^int(BerrryCommandJob *job, NSArray<NSString *> *argv, int input, int output, int errors) {
        if (job.cancelled) return 130;
        NSString *script = BerrryClaudeScriptPath(job.environment);
        if (![NSFileManager.defaultManager isReadableFileAtPath:script]) {
            dprintf(errors, "claude: no Claude Code bundle at %s\n"
                            "Copy cli.js there (it is not shipped with Berrry) or set BERRRY_CLAUDE_CLI.\n", script.UTF8String);
            return 127;
        }
        BerrryProcessAPI api = {claudeStartChild, berrry_process_cancel, berrry_process_wait};
        NSMutableDictionary<NSString *, NSString *> *hostEnvironment = [job.environment mutableCopy];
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
        BerrryClaudeHost *host = [[BerrryClaudeHost alloc] initWithHostDirectory:hostDirectory script:script arguments:argv
            environment:hostEnvironment directory:job.workingDirectory input:input output:output errors:errors processAPI:api];
        __weak BerrryCommandJob *weakJob = job;
        host.terminalSize = ^(int *c, int *r) { [weakJob getColumns:c rows:r]; };
        // The human terminal is the tty: Ink's raw mode switches its line
        // discipline, and a size change reaches Ink as stdout 'resize'.
        host.interactive = YES;
        host.setRawMode = ^(BOOL raw) { weakJob.rawTerminalInput = raw; };
        __weak BerrryClaudeHost *weakHost = host;
        job.resizeHandler = ^{ [weakHost terminalResized]; };
        host.reportTiming = job.environment[@"CLAUDE_HOST_TIMING"].length > 0;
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
