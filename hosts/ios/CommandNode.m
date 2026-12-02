#import "CommandNode.h"
#import "CommandJob.h"
#import "CommandProcess.h"
#import "CommandRipgrep.h"
#import "VirtualPaths.h"
#import <ios_system/ios_system.h>
#if BERRRY_CLAUDE_HOST
#import "ClaudeHost/ClaudeHost.h"
#endif
#include <sys/param.h>
#include <unistd.h>

extern void replaceCommand(NSString *commandName, NSString *functionName, bool allOccurences);

static NSString *hostDirectory(void) {
    return [NSBundle.mainBundle pathForResource:@"claude-host" ofType:nil];
}

void BerrryRegisterNodeCommand(void) {
#if BERRRY_CLAUDE_HOST
    static dispatch_once_t once;
    dispatch_once(&once, ^{ if (hostDirectory()) replaceCommand(@"node", @"berrry_node_main", false); });
#endif
}

#if BERRRY_CLAUDE_HOST
static NSData *readAll(int fd) {
    NSMutableData *data = [NSMutableData data];
    char buffer[65536];
    for (;;) {
        ssize_t n = read(fd, buffer, sizeof buffer);
        if (n > 0) { [data appendBytes:buffer length:(NSUInteger)n]; continue; }
        if (n < 0 && errno == EINTR) continue;
        break;
    }
    return data;
}
#endif

__attribute__((visibility("default"), used))
int berrry_node_main(int argc, char **argv) {
#if !BERRRY_CLAUDE_HOST
    (void)argc; (void)argv;
    fprintf(thread_stderr, "node: not in this build\n");
    return 127;
#else
    @autoreleasepool {
        NSString *hostDir = hostDirectory();
        if (!hostDir) { fprintf(thread_stderr, "node: host runtime is not bundled with this build\n"); return 127; }
        NSMutableArray<NSString *> *arguments = [NSMutableArray array];
        for (int i = 0; i < argc; i++) [arguments addObject:@(argv[i]) ?: @""];
        NSString *script, *eval; NSArray<NSString *> *nodeArgv; BOOL print, fromStdin;
        NSString *problem = [BerrryClaudeHost parseNodeArguments:arguments script:&script argv:&nodeArgv eval:&eval print:&print stdin:&fromStdin];
        if ([problem isEqual:@"version"]) { fprintf(thread_stdout, "v22.12.0\n"); return 0; }
        if ([problem isEqual:@"help"]) {
            fprintf(thread_stdout, "Usage: node [options] [script.js | -e code | -p code | -] [arguments]\n"
                                   "Berrry's node: the JavaScriptCore Node host Claude Code runs on.\n"
                                   "ES modules (.mjs) are lowered to CommonJS; no REPL, -r/--import or --inspect.\n");
            return 0;
        }
        if (problem) { fprintf(thread_stderr, "node: %s\n", problem.UTF8String); return 9; }
        if (thread_stdout) fflush(thread_stdout);
        if (thread_stderr) fflush(thread_stderr);
        int input = thread_stdin ? fileno(thread_stdin) : -1;
        int output = thread_stdout ? fileno(thread_stdout) : -1;
        int errors = thread_stderr ? fileno(thread_stderr) : -1;
        char cwdBuffer[MAXPATHLEN];
        if (output < 0 || errors < 0 || !getcwd(cwdBuffer, sizeof cwdBuffer)) {
            if (errors >= 0) dprintf(errors, "node: no usable streams or working directory\n");
            return 126;
        }
        // The host lives in the virtual namespace: cwd and script are virtual.
        NSString *cwd = BerrryVirtualPath(@(cwdBuffer));
        NSString *source = nil, *sourceName = nil;
        if (eval) { source = eval; sourceName = @"[eval]"; }
        else if (fromStdin) {
            // No REPL: stdin is the script, typed ones end at Ctrl-D. (A job's
            // own stdin reads as a terminal even when a caller feeds it.)
            if (input < 0) { dprintf(errors, "node: no stdin; pass a script or -e code\n"); return 9; }
            source = [[NSString alloc] initWithData:readAll(input) encoding:NSUTF8StringEncoding] ?: @"";
            sourceName = @"[stdin]";
        }
        NSString *scriptPath;
        NSMutableArray<NSString *> *hostArguments = [nodeArgv mutableCopy];
        if (script) {
            scriptPath = BerrryVirtualPath(script.isAbsolutePath ? script : [cwd stringByAppendingPathComponent:script]).stringByStandardizingPath;
            hostArguments[0] = scriptPath;
        } else scriptPath = [cwd stringByAppendingPathComponent:sourceName];

        char **variables = environmentVariables(ios_currentPid());
        NSMutableDictionary<NSString *, NSString *> *environment = [NSMutableDictionary dictionary];
        for (char **entry = variables; entry && *entry; entry++) {
            NSString *pair = @(*entry);
            NSRange eq = [pair rangeOfString:@"="];
            if (pair && eq.location != NSNotFound && eq.location > 0)
                environment[[pair substringToIndex:eq.location]] = [pair substringFromIndex:eq.location + 1];
        }
        // Children (child_process) are the app's commands: put their stubs on
        // PATH, so a $PATH scan (which, Bun.which) finds them, node included.
        NSString *stubs = BerrryVirtualPath(BerrryCommandStubDirectory());
        NSString *path = environment[@"PATH"];
        environment[@"PATH"] = path.length ? [stubs stringByAppendingFormat:@":%@", path] : stubs;

        BerrryCommandJob *job = BerrryCurrentCommandJob();
        BerrryProcessAPI api = {berrry_process_start, berrry_process_cancel, berrry_process_wait};
        BerrryClaudeHost *host = [[BerrryClaudeHost alloc] initWithHostDirectory:hostDir script:BerrryRealPath(scriptPath)
            arguments:hostArguments environment:environment directory:cwd input:input output:output errors:errors processAPI:api];
        host.nodeMode = YES;
        host.execPath = [stubs stringByAppendingPathComponent:@"node"];
        host.evalSource = source; host.evalName = sourceName; host.evalPrint = print;
        host.interactive = job ? BerrryCommandStreamIsTerminal(1, output) : ios_isatty(1);
        if (job) {
            __weak BerrryCommandJob *weakJob = job;
            host.terminalSize = ^(int *c, int *r) { [weakJob getColumns:c rows:r]; };
            if (host.interactive) host.setRawMode = ^(BOOL raw) { weakJob.rawTerminalInput = raw; };
        }
        // -run wants a big stack and its own thread (the loop blocks on it);
        // this command thread watches for Ctrl-C meanwhile.
        __block int status = 1;
        dispatch_semaphore_t done = dispatch_semaphore_create(0);
        NSThread *thread = [[NSThread alloc] initWithBlock:^{
            @autoreleasepool { status = [host run]; }
            dispatch_semaphore_signal(done);
        }];
        thread.stackSize = 8 << 20;
        thread.name = @"Berrry node";
        [thread start];
        BOOL cancelled = NO;
        while (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 100 * NSEC_PER_MSEC))) {
            if (!cancelled && job.cancelled) { cancelled = YES; [host cancel]; }
        }
        if (job) job.rawTerminalInput = NO;
        return status;
    }
#endif
}
