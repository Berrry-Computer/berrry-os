#import "CommandClaude.h"
#if BERRRY_CLAUDE_HOST
#import "ClaudeHost/ClaudeHost.h"
#import "CommandProcess.h"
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

// The job whose terminal size children follow; one Claude runs at a time
// (embedded agents are serialized by BerrryCommandJob).
static BerrryCommandJob *activeClaudeJob;
static int claudeStartChild(int argc, const char *const *argv, const char *const *envp,
                            const char *cwd, BerrryProcess *result) {
    int columns = 80, rows = 24;
    BerrryCommandJob *job;
    @synchronized (BerrryClaudeHost.class) { job = activeClaudeJob; }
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
    return [BerrryCommandJob startEmbeddedArguments:arguments directory:directory environment:environment columns:columns rows:rows runner:^int(BerrryCommandJob *job, NSArray<NSString *> *argv, int input, int output, int errors) {
        if (job.cancelled) return 130;
        NSString *script = BerrryClaudeScriptPath(job.environment);
        if (![NSFileManager.defaultManager isReadableFileAtPath:script]) {
            dprintf(errors, "claude: no Claude Code bundle at %s\n"
                            "Copy cli.js there (it is not shipped with Berrry) or set BERRRY_CLAUDE_CLI.\n", script.UTF8String);
            return 127;
        }
        BerrryProcessAPI api = {claudeStartChild, berrry_process_cancel, berrry_process_wait};
        BerrryClaudeHost *host = [[BerrryClaudeHost alloc] initWithHostDirectory:hostDirectory script:script arguments:argv
            environment:job.environment directory:job.workingDirectory input:input output:output errors:errors processAPI:api];
        __weak BerrryCommandJob *weakJob = job;
        host.terminalSize = ^(int *c, int *r) { [weakJob getColumns:c rows:r]; };
        host.interactive = NO; // line-mode terminal; raw TTY/Ink UI is not wired yet
        host.reportTiming = job.environment[@"CLAUDE_HOST_TIMING"].length > 0;
        @synchronized (lock) { running = host; }
        @synchronized (BerrryClaudeHost.class) { activeClaudeJob = job; }
        int status = job.cancelled ? 130 : [host run];
        @synchronized (BerrryClaudeHost.class) { activeClaudeJob = nil; }
        @synchronized (lock) { running = nil; }
        return status;
    } cancel:^{
        BerrryClaudeHost *host;
        @synchronized (lock) { host = running; }
        [host cancel];
    } error:error];
}
#endif
