// `ssh` and `scp` as in-process terminal commands (docs/ios-berrry-os.md,
// "ssh / scp"). The protocol side is SshClient.c; this file hands it the
// job's streams, HOME, size, raw mode and cancellation. libssh2 comes from the
// libssh2.framework the app already embeds for native curl
// (tools/ios/build-curl-native-framework.sh); without it neither command is
// registered. `ssh-keygen` is lg2's (tools/ios/prepare-command-resources.mjs).
#import <Foundation/Foundation.h>
#import <ios_system/ios_system.h>
#import "CommandJob.h"
#import "VirtualPaths.h"
#include "SshClient.h"
#include <fcntl.h>
#include <unistd.h>

extern void replaceCommand(NSString *commandName, NSString *functionName, bool allOccurences);

static NSString *libraryPath(void) {
    return [NSBundle.mainBundle.privateFrameworksPath stringByAppendingPathComponent:@"libssh2.framework/libssh2"];
}

void BerrryRegisterSshCommands(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        NSString *path = libraryPath();
        if (!path || ![NSFileManager.defaultManager fileExistsAtPath:path]) return;
        replaceCommand(@"ssh", @"berrry_ssh_main", false);
        replaceCommand(@"scp", @"berrry_scp_main", false);
    });
}

// The resize pipe's write end, closed under the same lock the handler takes:
// a resize racing the command's exit must not write into a reused descriptor.
@interface BerrrySshWake : NSObject { @public int fd; }
@end
@implementation BerrrySshWake
@end

static const char *mapPath(void *context, const char *path, char *buffer, size_t size) {
    @autoreleasepool {
        NSString *real = BerrryRealPath(@(path));
        if (!real || ![real getFileSystemRepresentation:buffer maxLength:size]) return path;
        return buffer;
    }
}
static int jobCancelled(void *context) {
    return context ? ((__bridge BerrryCommandJob *)context).cancelled : BerrryCommandIsCancelled();
}
static void jobSize(void *context, int *columns, int *rows) {
    if (context) [(__bridge BerrryCommandJob *)context getColumns:columns rows:rows];
    else berrry_command_size(columns, rows);
}
static void jobRaw(void *context, int raw) {
    if (context) ((__bridge BerrryCommandJob *)context).rawTerminalInput = raw != 0;
}

static int runSsh(int argc, char **argv, int scp) {
    @autoreleasepool {
        if (thread_stdout) fflush(thread_stdout);
        if (thread_stderr) fflush(thread_stderr);
        int input = thread_stdin ? fileno(thread_stdin) : -1;
        int output = thread_stdout ? fileno(thread_stdout) : -1;
        int errors = thread_stderr ? fileno(thread_stderr) : -1;
        if (output < 0 || errors < 0) return 255;
        char problem[256];
        if (berrry_ssh_load(libraryPath().fileSystemRepresentation, problem, sizeof problem) != 0) {
            dprintf(errors, "%s: libssh2 unavailable: %s\n", scp ? "scp" : "ssh", problem);
            return 126;
        }
        BerrryCommandJob *job = BerrryCurrentCommandJob();
        if (input < 0) input = open("/dev/null", O_RDONLY);
        BOOL inputTerminal = job ? BerrryCommandStreamIsTerminal(0, input) : ios_isatty(0);
        BOOL outputTerminal = job ? BerrryCommandStreamIsTerminal(1, output) : ios_isatty(1);

        const char *home = ios_getenv("SSH_HOME");
        if (!home || !*home) home = ios_getenv("HOME");
        NSString *homeString = home && *home ? @(home) : BerrryVirtualPath(BerrryUserHome());
        const char *user = ios_getenv("USER");

        int wake[2] = {-1, -1};
        BerrrySshWake *writer = [BerrrySshWake new];
        writer->fd = -1;
        if (job && pipe(wake) == 0) {
            fcntl(wake[0], F_SETFL, O_NONBLOCK);
            fcntl(wake[1], F_SETFL, O_NONBLOCK);
            writer->fd = wake[1];
            job.resizeHandler = ^{
                @synchronized (writer) { if (writer->fd >= 0) (void)write(writer->fd, "w", 1); }
            };
        }
        BerrrySshIO io = {
            .input = input, .output = output, .error = errors,
            .input_terminal = inputTerminal, .output_terminal = outputTerminal,
            .home = homeString.UTF8String, .user = user && *user ? user : "mobile",
            .term = ios_getenv("TERM"), .lang = ios_getenv("LANG"),
            .wake = wake[0], .context = (__bridge void *)job,
            .map = mapPath, .cancelled = jobCancelled, .size = jobSize, .raw = job ? jobRaw : NULL,
        };
        int status = scp ? berrry_scp_run(argc, argv, &io) : berrry_ssh_run(argc, argv, &io);
        if (job) {
            job.resizeHandler = nil;
            job.rawTerminalInput = NO;
        }
        @synchronized (writer) { writer->fd = -1; }
        if (wake[0] >= 0) close(wake[0]);
        if (wake[1] >= 0) close(wake[1]);
        if (!thread_stdin && input >= 0) close(input);
        return job.cancelled ? 130 : status;
    }
}

__attribute__((visibility("default"), used))
int berrry_ssh_main(int argc, char **argv) { return runSsh(argc, argv, 0); }

__attribute__((visibility("default"), used))
int berrry_scp_main(int argc, char **argv) { return runSsh(argc, argv, 1); }
