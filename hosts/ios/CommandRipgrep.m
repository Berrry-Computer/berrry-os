#import "CommandRipgrep.h"
#import "CommandJob.h"
#import "CommandWasi.h"
#import <ios_system/ios_system.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <stdatomic.h>
#include <sys/param.h>
#include <sys/stat.h>
#include <unistd.h>

extern void replaceCommand(NSString *commandName, NSString *functionName, bool allOccurences);

// Mirrors BerrryRgJob in tools/ios/ripgrep-embedded.c.
typedef struct {
    int input, output, error;
    int terminal;
    const char *const *envp;
    const char *cwd;
    int (*cancelled)(void *context);
    void *context;
} BerrryRgJob;
typedef int (*RgRun)(int, const char *const *, const BerrryRgJob *);

static NSString *frameworkPath(void) {
    return [NSBundle.mainBundle.privateFrameworksPath
            stringByAppendingPathComponent:@"RipgrepEmbedded.framework/RipgrepEmbedded"];
}

BOOL BerrryRipgrepNativeAvailable(void) {
    NSString *path = frameworkPath();
    return path && [NSFileManager.defaultManager fileExistsAtPath:path];
}

void BerrryRegisterRipgrepCommand(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        if (BerrryRipgrepNativeAvailable()) replaceCommand(@"rg", @"berrry_rg_main", false);
    });
}

// The dylib (and its Rust runtime) is loaded once and never unloaded.
static RgRun loadRun(NSString **failure) {
    static RgRun run;
    static NSString *problem;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        void *handle = dlopen(frameworkPath().fileSystemRepresentation, RTLD_NOW | RTLD_LOCAL);
        if (!handle) {
            const char *detail = dlerror();
            problem = detail ? @(detail) : @"cannot load RipgrepEmbedded.framework";
        } else if (!(run = (RgRun)dlsym(handle, "berrry_rg_run")))
            problem = @"RipgrepEmbedded.framework does not provide berrry_rg_run";
    });
    if (failure) *failure = problem;
    return run;
}

// True when fd is a pipe or socket whose writer already closed it without
// sending anything, waiting up to graceMs for that close. ripgrep searches a
// readable stdin instead of the directory; a parent that closes stdin (Node's
// stdio 'ignore' in the Claude host, Codex's commands) means "no input", which
// is /dev/null on Linux, so such an rg must search the directory.
static BOOL inputEndedEmpty(int fd, int graceMs) {
    struct stat info;
    if (fd < 0 || fstat(fd, &info) || !(S_ISFIFO(info.st_mode) || S_ISSOCK(info.st_mode))) return NO;
    struct pollfd p = {.fd = fd, .events = POLLIN};
    int ready;
    do ready = poll(&p, 1, graceMs); while (ready < 0 && errno == EINTR);
    if (ready <= 0 || !(p.revents & (POLLIN | POLLHUP))) return NO;
    int pending = 0;
    return ioctl(fd, FIONREAD, &pending) == 0 && pending == 0;
}

static BOOL isStream(int fd) {
    struct stat info;
    return fd >= 0 && !fstat(fd, &info) && (S_ISFIFO(info.st_mode) || S_ISSOCK(info.st_mode));
}

// Piped input read ahead while this rg waits for the runtime: an unlinked
// temporary file, so a long upstream costs disk, not memory.
typedef struct { int fd; off_t size; BOOL ended; } Spool;
static void spoolClose(Spool *spool) {
    if (spool->fd >= 0) close(spool->fd);
    spool->fd = -1;
}
// Reads what is available now. YES when anything arrived (or input ended).
static BOOL spoolDrain(Spool *spool, int input) {
    BOOL progress = NO;
    char buffer[65536];
    while (!spool->ended) {
        struct pollfd p = {.fd = input, .events = POLLIN};
        if (poll(&p, 1, 0) <= 0) break;
        ssize_t n = read(input, buffer, sizeof buffer);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) { spool->ended = YES; progress = YES; break; }
        if (spool->fd < 0) {
            char path[MAXPATHLEN];
            snprintf(path, sizeof path, "%s/berrry-rg-spool-XXXXXX", NSTemporaryDirectory().fileSystemRepresentation);
            spool->fd = mkstemp(path);
            if (spool->fd < 0) return NO;
            unlink(path);
        }
        for (ssize_t off = 0; off < n;) {
            ssize_t w = pwrite(spool->fd, buffer + off, n - off, spool->size);
            if (w <= 0) return progress;
            off += w; spool->size += w;
        }
        progress = YES;
    }
    return progress;
}

// Hands rg the spooled bytes followed by the rest of the live input, through
// a socket pair (no SIGPIPE when rg stops reading early, e.g. -m1).
typedef struct {
    int readEnd, writeEnd, source, spool;
    off_t size;
    BOOL ended;
    _Atomic int stop;
    dispatch_semaphore_t done;
} Feeder;
static BOOL feedAll(Feeder *f, const char *data, ssize_t n) {
    for (ssize_t off = 0; off < n;) {
        ssize_t w = write(f->writeEnd, data + off, n - off);
        if (w < 0 && errno == EINTR) continue;
        if (w <= 0) return NO;
        off += w;
    }
    return YES;
}
static Feeder *feederStart(Spool *spool, int input) {
    int pair[2];
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair)) return NULL;
    int on = 1;
    setsockopt(pair[1], SOL_SOCKET, SO_NOSIGPIPE, &on, sizeof on);
    Feeder *f = calloc(1, sizeof *f);
    f->readEnd = pair[0]; f->writeEnd = pair[1]; f->source = input;
    f->spool = spool->fd; f->size = spool->size; f->ended = spool->ended;
    f->done = dispatch_semaphore_create(0);
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        char buffer[65536];
        BOOL ok = YES;
        for (off_t off = 0; ok && off < f->size && !f->stop;) {
            ssize_t n = pread(f->spool, buffer, sizeof buffer, off);
            if (n <= 0) break;
            ok = feedAll(f, buffer, n);
            off += n;
        }
        while (ok && !f->ended && !f->stop) {
            struct pollfd p = {.fd = f->source, .events = POLLIN};
            int ready = poll(&p, 1, 100);
            if (ready == 0 || (ready < 0 && errno == EINTR)) continue;
            ssize_t n = ready > 0 ? read(f->source, buffer, sizeof buffer) : -1;
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) break;
            ok = feedAll(f, buffer, n);
        }
        shutdown(f->writeEnd, SHUT_WR);
        dispatch_semaphore_signal(f->done);
    });
    return f;
}
static void feederStop(Feeder *f) {
    f->stop = 1;
    shutdown(f->readEnd, SHUT_RDWR); // a feeder blocked writing gets EPIPE
    dispatch_semaphore_wait(f->done, DISPATCH_TIME_FOREVER);
    close(f->readEnd); close(f->writeEnd);
    free(f);
}

static int jobCancelled(void *context) {
    return context && ((__bridge BerrryCommandJob *)context).cancelled ? 1 : 0;
}

// ripgrep keeps process-wide state (std's stdout buffer, its message flags),
// so one native run at a time.
static dispatch_semaphore_t gate(void) {
    static dispatch_semaphore_t semaphore;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ semaphore = dispatch_semaphore_create(1); });
    return semaphore;
}

// `wasm3 <rg.wasm> args...` in a nested session on this command's streams.
static int runWasm(int argc, char **argv, const char *path) {
    const char **wasm = calloc(argc + 2, sizeof(char *));
    if (!wasm) return 1;
    wasm[0] = "wasm3"; wasm[1] = path;
    for (int i = 1; i < argc; i++) wasm[i + 1] = argv[i];
    int status = ios_run_argv_nested(argc + 1, wasm, thread_stdin, thread_stdout, thread_stderr);
    free(wasm);
    return status;
}

__attribute__((visibility("default"), used))
int berrry_rg_main(int argc, char **argv) {
    @autoreleasepool {
        NSString *failure;
        RgRun run = loadRun(&failure);
        if (!run) {
            fprintf(thread_stderr, "rg: native ripgrep unavailable: %s\n", failure.UTF8String);
            return 126;
        }
        BerrryCommandJob *job = BerrryCurrentCommandJob();
        if (thread_stdout) fflush(thread_stdout);
        if (thread_stderr) fflush(thread_stderr);
        int null = -1;
        int input = thread_stdin ? fileno(thread_stdin) : -1;
        BOOL inputTerminal = input >= 0 && (job ? BerrryCommandStreamIsTerminal(0, input) : ios_isatty(0));
        if (input < 0 || (!inputTerminal && inputEndedEmpty(input, 50)))
            input = null = open("/dev/null", O_RDONLY | O_CLOEXEC);
        BOOL piped = null < 0 && !inputTerminal && isStream(input);
        // One native run at a time. In `rg a | rg b` the consumer must not
        // take the runtime first and then block on its empty stdin, so a
        // piped rg gives the stage before it a moment to start writing; while
        // it waits for the runtime it keeps draining its stdin (into Spool),
        // so the stage feeding it can finish.
        if (piped) {
            struct pollfd p = {.fd = input, .events = POLLIN};
            for (int i = 0; i < 4 && !job.cancelled && poll(&p, 1, 50) == 0; i++) {}
        }
        Spool spool = {.fd = -1};
        BOOL acquired = NO;
        int idle = 0;
        while (!acquired) {
            acquired = dispatch_semaphore_wait(gate(), dispatch_time(DISPATCH_TIME_NOW, 50 * NSEC_PER_MSEC)) == 0;
            if (acquired) break;
            if (job.cancelled) { spoolClose(&spool); if (null >= 0) close(null); return 130; }
            idle = piped && spoolDrain(&spool, input) ? 0 : idle + 1;
            // Nothing feeds us and the runtime stays busy for 2 s: the holder
            // may be waiting on this command (e.g. it reads our output), so
            // use the wasm build when there is one.
            if (idle >= 40) {
                char path[MAXPATHLEN];
                if (!spool.size && berrry_wasi_resolve("rg", path, sizeof path)) {
                    spoolClose(&spool);
                    if (null >= 0) close(null);
                    return runWasm(argc, argv, path);
                }
                idle = 0;
            }
        }
        Feeder *feeder = spool.size ? feederStart(&spool, input) : NULL;
        if (feeder) input = feeder->readEnd;
        int output = thread_stdout ? fileno(thread_stdout) : -1;
        int errors = thread_stderr ? fileno(thread_stderr) : -1;
        char cwd[MAXPATHLEN];
        int status = 2;
        if (output < 0 || errors < 0 || !getcwd(cwd, sizeof cwd)) {
            if (errors >= 0) dprintf(errors, "rg: no usable output stream or working directory\n");
        } else {
            int terminal = 0;
            int streams[] = {input, output, errors};
            // In a Berrry job only its own unredirected streams of a terminal
            // job count; a bare ios_system session keeps ios_system's rule.
            for (int i = 0; i < 3; i++)
                if (job ? BerrryCommandStreamIsTerminal(i, streams[i]) : ios_isatty(i)) terminal |= 1 << i;
            BerrryRgJob rg = {
                .input = input, .output = output, .error = errors, .terminal = terminal,
                .envp = (const char *const *)environmentVariables(ios_currentPid()), .cwd = cwd,
                .cancelled = jobCancelled, .context = (__bridge void *)job,
            };
            status = run(argc, (const char *const *)argv, &rg);
        }
        if (feeder) feederStop(feeder);
        spoolClose(&spool);
        if (null >= 0) close(null);
        dispatch_semaphore_signal(gate());
        return job.cancelled ? 130 : status;
    }
}

NSString *BerrryCommandStubDirectory(void) {
    static NSString *directory;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        NSString *path = [NSTemporaryDirectory() stringByAppendingPathComponent:@"berrry-command-stubs"];
        [NSFileManager.defaultManager createDirectoryAtPath:path withIntermediateDirectories:YES attributes:nil error:nil];
        directory = path;
    });
    // One stub per registered command, plus bash/sh (the Claude host runs
    // those in-process on just-bash), so a $PATH scan finds every command:
    // Bun.which for rg, just-bash for whatever it does not implement itself.
    // Recreated when tmp was purged or the command set changed.
    // WASI tools (Documents/bin, the bundled wasi-bin) get stubs too, so the
    // just-bash shells (terminal, Codex sh -c, Claude's Bash tool) run a
    // pkg-installed tool by name; ios_system then resolves it to its .wasm.
    static NSUInteger stubbed;
    NSMutableArray<NSString *> *commands = [(commandsAsArray() ?: @[]) mutableCopy];
    for (NSString *wasiDirectory in @[BerrryWasiUserDirectory() ?: @"", BerrryWasiBundledDirectory() ?: @""]) {
        if (!wasiDirectory.length) continue;
        for (NSString *file in [NSFileManager.defaultManager contentsOfDirectoryAtPath:wasiDirectory error:nil] ?: @[])
            if ([file.pathExtension isEqual:@"wasm"]) [commands addObject:file.stringByDeletingPathExtension];
    }
    NSString *sentinel = [directory stringByAppendingPathComponent:@"rg"];
    @synchronized (directory) {
        if (stubbed != commands.count || ![NSFileManager.defaultManager fileExistsAtPath:sentinel]) {
            [NSFileManager.defaultManager createDirectoryAtPath:directory withIntermediateDirectories:YES attributes:nil error:nil];
            for (NSString *name in [@[@"rg", @"bash", @"sh"] arrayByAddingObjectsFromArray:commands]) {
                if (!name.length || [name containsString:@"/"]) continue;
                NSString *stub = [directory stringByAppendingPathComponent:name];
                if (![NSFileManager.defaultManager fileExistsAtPath:stub])
                    [NSFileManager.defaultManager createFileAtPath:stub contents:NSData.data attributes:@{NSFilePosixPermissions: @0755}];
            }
            stubbed = commands.count;
        }
    }
    return directory;
}
