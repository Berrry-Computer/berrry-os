// macOS harness for the iOS Claude host (hosts/ios/ClaudeHost): same host code,
// system JavaScriptCore, real child processes via posix_spawn instead of the
// app's command registry. Fast loop for engine/API work before the simulator.
//
//   bash tools/ios/build-claude-host-mac.sh
//   build/claude-host-mac/claude-host --cli /path/to/cli.js -- --version
//   JSC_useJIT=false build/claude-host-mac/claude-host ...   (iOS-like: no JIT)
#import <Foundation/Foundation.h>
#import "ClaudeHost.h"
#import "VirtualPaths.h"
#include "../../tools/ios/vfs/berrry_vfs.h"
#import <objc/runtime.h>
#include <spawn.h>
#include <signal.h>
#include <sys/wait.h>
#include <unistd.h>
#include <fcntl.h>
#include <termios.h>
#include <sys/ioctl.h>

extern char **environ;

static int macStart(int argc, const char *const *argv, const char *const *envp, const char *cwd, BerrryProcess *result) {
    int in[2], out[2], err[2];
    if (pipe(in) || pipe(out) || pipe(err)) return errno;
    posix_spawn_file_actions_t fa;
    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_adddup2(&fa, in[0], 0);
    posix_spawn_file_actions_adddup2(&fa, out[1], 1);
    posix_spawn_file_actions_adddup2(&fa, err[1], 2);
    int fds[] = {in[0], in[1], out[0], out[1], err[0], err[1]};
    for (int i = 0; i < 6; i++) posix_spawn_file_actions_addclose(&fa, fds[i]);
    if (cwd) posix_spawn_file_actions_addchdir_np(&fa, BerrryRealPath(@(cwd)).fileSystemRepresentation);
    pid_t pid;
    int r = posix_spawnp(&pid, argv[0], &fa, NULL, (char *const *)argv, (char *const *)envp);
    posix_spawn_file_actions_destroy(&fa);
    close(in[0]); close(out[1]); close(err[1]);
    if (r) { close(in[1]); close(out[0]); close(err[0]); return r; }
    fcntl(in[1], F_SETFD, FD_CLOEXEC); fcntl(out[0], F_SETFD, FD_CLOEXEC); fcntl(err[0], F_SETFD, FD_CLOEXEC);
    result->id = (uint64_t)pid; result->input_fd = in[1]; result->output_fd = out[0]; result->error_fd = err[0];
    return 0;
}
static int macCancel(uint64_t id) { return kill((pid_t)id, SIGTERM) ? errno : 0; }
static int macWait(uint64_t id, int *status) {
    int st;
    while (waitpid((pid_t)id, &st, 0) < 0) if (errno != EINTR) return errno;
    *status = WIFEXITED(st) ? WEXITSTATUS(st) : 128 + WTERMSIG(st);
    return 0;
}

int main(int argc, char **argv) {
    @autoreleasepool {
        signal(SIGPIPE, SIG_IGN);
        NSString *cli = NSProcessInfo.processInfo.environment[@"CLAUDE_CLI_JS"];
        NSString *hostDir = nil;
        NSMutableArray *args = [NSMutableArray arrayWithObject:@"claude"];
        BOOL timing = NO, rest = NO, node = NO;
        for (int i = 1; i < argc; i++) {
            NSString *a = @(argv[i]);
            if (rest) { [args addObject:a]; continue; }
            // --node: the app's `node` command; what follows is node's argv.
            if ([a isEqual:@"--node"]) { node = rest = YES; args = [NSMutableArray arrayWithObject:@"node"]; continue; }
            if ([a isEqual:@"--cli"] && i + 1 < argc) cli = @(argv[++i]);
            else if ([a isEqual:@"--host-dir"] && i + 1 < argc) hostDir = @(argv[++i]);
            else if ([a isEqual:@"--timing"]) timing = YES;
            else if ([a isEqual:@"--"]) rest = YES;
            else { rest = YES; [args addObject:a]; }
        }
        char cwd[PATH_MAX]; getcwd(cwd, sizeof cwd);
        NSString *evalSource = nil, *evalName = nil;
        BOOL evalPrint = NO;
        if (node && hostDir) {
            NSString *script; NSArray *nodeArgv; BOOL fromStdin;
            NSString *problem = [BerrryClaudeHost parseNodeArguments:args script:&script argv:&nodeArgv eval:&evalSource print:&evalPrint stdin:&fromStdin];
            if ([problem isEqual:@"version"]) { printf("v22.12.0\n"); return 0; }
            if (problem) { fprintf(stderr, "node: %s\n", problem.UTF8String); return 9; }
            if (fromStdin) {
                NSData *source = [[NSFileHandle fileHandleWithStandardInput] readDataToEndOfFile];
                evalSource = [[NSString alloc] initWithData:source encoding:NSUTF8StringEncoding] ?: @"";
                evalName = @"[stdin]";
            } else if (evalSource) evalName = @"[eval]";
            if (script) {
                cli = script.isAbsolutePath ? script : [@(cwd) stringByAppendingPathComponent:script];
                NSMutableArray *a = [nodeArgv mutableCopy]; a[0] = cli; nodeArgv = a;
            } else cli = [@(cwd) stringByAppendingPathComponent:evalName];
            args = [nodeArgv mutableCopy];
        }
        if (!cli || !hostDir) { fprintf(stderr, "usage: claude-host --host-dir DIR --cli cli.js [--timing] -- args\n"
                                                "       claude-host --host-dir DIR --node [node args]\n"); return 2; }
        // BERRRY_VFS_CONTAINER=DIR: DIR plays the iOS data container, so the
        // host runs in the virtual namespace like the app (tools/ios/vfs).
        NSDictionary<NSString *, NSString *> *environment = NSProcessInfo.processInfo.environment;
        NSString *directory = @(cwd);
        if (environment[@"BERRRY_VFS_CONTAINER"].length) {
            berrry_vfs_init(environment[@"BERRRY_VFS_CONTAINER"].fileSystemRepresentation, NULL);
            environment = BerrryVirtualEnvironment(environment);
            directory = BerrryVirtualPath(directory);
        }
        BerrryProcessAPI api = {macStart, macCancel, macWait};
        BerrryClaudeHost *host = [[BerrryClaudeHost alloc] initWithHostDirectory:hostDir script:cli arguments:args
            environment:environment directory:directory input:0 output:1 errors:2 processAPI:api];
        host.interactive = isatty(1) && isatty(0);
        // The app's terminal session plays the tty; here it is the real one.
        static struct termios saved;
        static BOOL raw;
        if (host.interactive) {
            tcgetattr(0, &saved);
            host.terminalSize = ^(int *c, int *r) {
                struct winsize ws;
                if (!ioctl(1, TIOCGWINSZ, &ws) && ws.ws_col && ws.ws_row) { *c = ws.ws_col; *r = ws.ws_row; }
            };
            host.setRawMode = ^(BOOL on) {
                struct termios t = saved; // libuv UV_TTY_MODE_RAW
                if (on) {
                    t.c_iflag &= ~(BRKINT | ICRNL | INPCK | ISTRIP | IXON);
                    t.c_oflag |= ONLCR; t.c_cflag |= CS8;
                    t.c_lflag &= ~(ECHO | ICANON | IEXTEN | ISIG);
                    t.c_cc[VMIN] = 1; t.c_cc[VTIME] = 0;
                }
                tcsetattr(0, TCSADRAIN, &t); raw = on;
            };
            atexit_b(^{ if (raw) tcsetattr(0, TCSADRAIN, &saved); });
            signal(SIGWINCH, SIG_IGN);
            dispatch_source_t winch = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGWINCH, 0, dispatch_get_main_queue());
            dispatch_source_set_event_handler(winch, ^{ [host terminalResized]; });
            dispatch_resume(winch);
            objc_setAssociatedObject(host, "winch", winch, OBJC_ASSOCIATION_RETAIN);
        }
        host.reportTiming = timing;
        if (node) {
            host.nodeMode = YES;
            host.execPath = @"/usr/local/bin/node";
            host.evalSource = evalSource; host.evalName = evalName; host.evalPrint = evalPrint;
            host.interactive = isatty(1) != 0;
            host.setRawMode = nil;
        }
        __block int status = 0;
        // The app runs the host on an 8 MiB embedded-command thread; match it.
        NSThread *t = [[NSThread alloc] initWithBlock:^{ status = [host run]; exit(status); }];
        t.stackSize = 8 << 20;
        [t start];
        for (;;) [NSRunLoop.mainRunLoop run];
    }
}
