#import "CommandLinux.h"
#import "CommandJob.h"
#import "Runtime.h"
#import <ios_system/ios_system.h>
#import <UIKit/UIKit.h>
#include <dlfcn.h>
#include <stdlib.h>
#include <unistd.h>

extern void replaceCommand(NSString *commandName, NSString *functionName, bool allOccurences);

// Mirrors BerrryLinuxJob in tools/ios/patches/linuxkit/berrry_linuxkit.c.
typedef struct {
    int input, output, error;
    int terminal;
    const char *const *envp;
    const char *cwd;
    void *context;
    int (*cancelled)(void *context);
    int (*size)(void *context, int *columns, int *rows);
    void (*raw)(void *context, int raw);
} BerrryLinuxJob;
typedef int (*LinuxRun)(const char *, const char *, int, const char *const *, const BerrryLinuxJob *);

static NSString *frameworkPath(void) {
    return [NSBundle.mainBundle.privateFrameworksPath
            stringByAppendingPathComponent:@"LinuxkitEmbedded.framework/LinuxkitEmbedded"];
}

BOOL BerrryLinuxkitAvailable(void) {
    NSString *path = frameworkPath();
    return path && [NSFileManager.defaultManager fileExistsAtPath:path];
}

NSString *BerrryLinuxRoot(void) {
    NSString *documents = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
    return [documents stringByAppendingPathComponent:@"linux/alpine"];
}

#if DEBUG
static void startProbe(NSString *command);
#endif

void BerrryRegisterLinuxCommands(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        if (!BerrryLinuxkitAvailable()) return;
        replaceCommand(@"linux", @"berrry_linux_main", false);
        replaceCommand(@"agy", @"berrry_linux_main", false);
        // The official Claude Code linux-arm64-musl binary (2.1.339+ is Bun AOT,
        // no JS for the native `claude`), unmodified in the guest when the user
        // put it at /usr/local/bin/claude (docs/ios-berrry-os.md, "Linux guest").
        replaceCommand(@"claude-latest", @"berrry_linux_main", false);
        // xAI's Grok Build (static linux-aarch64 Rust binary), unmodified in the
        // guest at /usr/local/bin/grok (docs/ios-berrry-os.md, "Grok Build").
        replaceCommand(@"grok", @"berrry_linux_main", false);
#if DEBUG
        // Test hook (LinuxkitBackgroundTests): a guest command started at
        // launch, outside any terminal, its output in Documents/linux/probe-bg.log.
        // A launch from the home-screen icon has no environment, so the same
        // variables can come from Documents/linux/probe-bg.env (KEY=VALUE
        // lines; the process environment wins).
        NSString *conf = [BerrryLinuxRoot().stringByDeletingLastPathComponent stringByAppendingPathComponent:@"probe-bg.env"];
        NSString *text = [NSString stringWithContentsOfFile:conf encoding:NSUTF8StringEncoding error:nil];
        for (NSString *line in [text componentsSeparatedByString:@"\n"]) {
            NSRange eq = [line rangeOfString:@"="];
            if (eq.location == NSNotFound || eq.location == 0) continue;
            NSString *value = [[line substringFromIndex:eq.location + 1]
                               stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
            setenv([line substringToIndex:eq.location].UTF8String, value.UTF8String, 0);
        }
        const char *probe = getenv("BERRRY_LINUX_PROBE_BG");
        if (probe && *probe) startProbe(@(probe));
#endif
    });
}

// The guest kernel is booted on the first run and stays for the process.
static LinuxRun loadRun(NSString **failure) {
    static LinuxRun run;
    static NSString *problem;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        void *handle = dlopen(frameworkPath().fileSystemRepresentation, RTLD_NOW | RTLD_LOCAL);
        if (!handle) {
            const char *detail = dlerror();
            problem = detail ? @(detail) : @"cannot load LinuxkitEmbedded.framework";
        } else if (!(run = (LinuxRun)dlsym(handle, "berrry_linuxkit_run")))
            problem = @"LinuxkitEmbedded.framework does not provide berrry_linuxkit_run";
    });
    if (failure) *failure = problem;
    return run;
}

// Called on the guest's threads.
static int linuxCancelled(void *context) {
    @autoreleasepool { return context && ((__bridge BerrryCommandJob *)context).cancelled ? 1 : 0; }
}
static int linuxSize(void *context, int *columns, int *rows) {
    @autoreleasepool {
        BerrryCommandJob *job = (__bridge BerrryCommandJob *)context;
        if (!job) return 0;
        [job getColumns:columns rows:rows];
        return 1;
    }
}
static void linuxRaw(void *context, int raw) {
    @autoreleasepool { ((__bridge BerrryCommandJob *)context).rawTerminalInput = raw != 0; }
}

// Guest environment: Linux paths, not the app's. TERM and LANG carry over;
// the GODEBUG/GOMAXPROCS defaults match linuxkit's CLI (Go under the
// interpreter); BERRRY_LINUX_ENV="K=V K=V" adds or overrides.
static char **guestEnvironment(NSString *program) {
    NSMutableDictionary<NSString *, NSString *> *env = [NSMutableDictionary dictionary];
    // The native updaters would fetch a new binary into the guest (Claude
    // 340 MB, Grok 186 MB); a new one goes in the way the first one did.
    if ([program isEqualToString:@"claude"]) env[@"DISABLE_AUTOUPDATER"] = @"1";
    if ([program isEqualToString:@"grok"]) env[@"GROK_DISABLE_AUTOUPDATER"] = @"1";
    env[@"HOME"] = @"/root";
    env[@"USER"] = @"root";
    env[@"PATH"] = @"/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
    env[@"TERM"] = @"xterm-256color";
    env[@"LANG"] = @"C.UTF-8";
    env[@"GODEBUG"] = @"asyncpreemptoff=1";
    env[@"GOMAXPROCS"] = @"2";
    for (char **entry = environmentVariables(ios_currentPid()); entry && *entry; entry++) {
        NSString *pair = @(*entry);
        NSRange equals = [pair rangeOfString:@"="];
        if (!pair || equals.location == NSNotFound) continue;
        NSString *key = [pair substringToIndex:equals.location], *value = [pair substringFromIndex:equals.location + 1];
        if ([key isEqualToString:@"TERM"] && value.length) env[key] = value;
        if ([key isEqualToString:@"BERRRY_LINUX_ENV"]) {
            for (NSString *item in [value componentsSeparatedByString:@" "]) {
                NSRange eq = [item rangeOfString:@"="];
                if (eq.location != NSNotFound && eq.location > 0)
                    env[[item substringToIndex:eq.location]] = [item substringFromIndex:eq.location + 1];
            }
        }
    }
    char **out = calloc(env.count + 1, sizeof(char *));
    NSUInteger i = 0;
    for (NSString *key in env) out[i++] = strdup([NSString stringWithFormat:@"%@=%@", key, env[key]].UTF8String);
    return out;
}

// While a guest run is live and the app goes to the background, ask for the
// same keepalive service.jobs gets (Main.m: a background task, and in the DIY
// build looped silence). BERRRY_LINUX_KEEPALIVE=0 turns it off.
static BOOL keepaliveWanted(void) {
    const char *value = getenv("BERRRY_LINUX_KEEPALIVE");
    return !(value && strcmp(value, "0") == 0);
}

__attribute__((visibility("default"), used))
int berrry_linux_main(int argc, char **argv) {
    @autoreleasepool {
        FILE *errFile = thread_stderr ? thread_stderr : stderr;
        NSString *failure;
        LinuxRun run = loadRun(&failure);
        if (!run) {
            fprintf(errFile, "linux: Linux guest unavailable: %s\n", failure.UTF8String);
            return 126;
        }
        NSString *root = BerrryLinuxRoot();
        if (![NSFileManager.defaultManager fileExistsAtPath:[root stringByAppendingPathComponent:@"meta.db"]]) {
            fprintf(errFile, "linux: no guest root in %s\n"
                    "  build one with tools/ios/prepare-linuxkit-rootfs.sh and copy it there\n", root.UTF8String);
            return 126;
        }
        BerrryCommandJob *job = BerrryCurrentCommandJob();
        if (thread_stdout) fflush(thread_stdout);
        if (thread_stderr) fflush(thread_stderr);
        int input = thread_stdin ? fileno(thread_stdin) : -1;
        int output = thread_stdout ? fileno(thread_stdout) : -1;
        int errors = thread_stderr ? fileno(thread_stderr) : -1;
        if (output < 0 || errors < 0) return 126;
        // Guest argv: `agy ARGS`, `claude-latest ARGS`, `grok ARGS` or
        // `linux CMD ARGS`; bare `linux` is a shell.
        NSString *name = @(argv[0]).lastPathComponent;
        NSDictionary<NSString *, NSString *> *direct = @{
            @"agy": @"/usr/local/bin/agy", @"claude-latest": @"/usr/local/bin/claude", @"grok": @"/usr/local/bin/grok",
        };
        NSMutableArray<NSString *> *guest = [NSMutableArray array];
        if (direct[name]) {
            [guest addObject:direct[name]];
            for (int i = 1; i < argc; i++) [guest addObject:@(argv[i])];
        } else if (argc > 1) {
            for (int i = 1; i < argc; i++) [guest addObject:@(argv[i])];
        } else {
            [guest addObjectsFromArray:@[@"/bin/sh", @"-l"]];
        }
        const char **gargv = calloc(guest.count + 1, sizeof(char *));
        for (NSUInteger i = 0; i < guest.count; i++) gargv[i] = guest[i].UTF8String;
        char **envp = guestEnvironment(guest.firstObject.lastPathComponent);
        int terminal = 0;
        int streams[] = {input, output, errors};
        for (int i = 0; i < 3; i++)
            if (streams[i] >= 0 && (job ? BerrryCommandStreamIsTerminal(i, streams[i]) : ios_isatty(i))) terminal |= 1 << i;
        BerrryLinuxJob linux = {
            .input = input, .output = output, .error = errors, .terminal = terminal,
            .envp = (const char *const *)envp, .cwd = "/root",
            .context = (__bridge void *)job, .cancelled = job ? linuxCancelled : NULL,
            .size = job ? linuxSize : NULL, .raw = job ? linuxRaw : NULL,
        };
        BOOL keep = keepaliveWanted();
        if (keep) berrry_keepalive_native(1);
        int status = run(root.fileSystemRepresentation, NSTemporaryDirectory().fileSystemRepresentation,
                         (int)guest.count, gargv, &linux);
        if (keep) berrry_keepalive_native(-1);
        for (char **p = envp; *p; p++) free(*p);
        free(envp);
        free(gargv);
        return job.cancelled ? 130 : status;
    }
}

#if DEBUG
#include <mach/mach.h>
static uint64_t probeFootprint(void) {
    task_vm_info_data_t info;
    mach_msg_type_number_t count = TASK_VM_INFO_COUNT;
    if (task_info(mach_task_self(), TASK_VM_INFO, (task_info_t)&info, &count) != KERN_SUCCESS) return 0;
    return info.phys_footprint;
}

// Timing mode (BERRRY_LINUX_PROBE_BG="cmd A; T=20 cmd B; ..."): the commands
// run one after another, any Berrry command (`claude-latest --version`,
// `agy`, the native `claude`). Each chunk of output is logged with its time;
// per run: wall time, first output, peak phys_footprint (sampled every
// 20 ms). `T=N` gives a run N seconds, then two Ctrl-C, then cancel.
static void runProbeSequence(NSString *sequence, void (^note)(NSString *)) {
    NSArray<NSString *> *parts = [sequence componentsSeparatedByString:@";"];
    note([NSString stringWithFormat:@"sequence: %lu runs, footprint %.0f MB", (unsigned long)parts.count,
          probeFootprint() / 1048576.0]);
    int index = 0;
    for (NSString *raw in parts) {
        NSString *part = [raw stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet];
        if (!part.length) continue;
        index++;
        double limit = 300;
        if ([part hasPrefix:@"T="]) {
            NSRange space = [part rangeOfString:@" "];
            if (space.location == NSNotFound) continue;
            limit = [part substringWithRange:NSMakeRange(2, space.location - 2)].doubleValue;
            part = [part substringFromIndex:space.location + 1];
        }
        NSArray<NSString *> *arguments = [part componentsSeparatedByString:@" "];
        NSError *error = nil;
        uint64_t peak = probeFootprint();
        CFAbsoluteTime t0 = CFAbsoluteTimeGetCurrent();
        BerrryCommandJob *job = [BerrryCommandJob startArguments:arguments directory:NSTemporaryDirectory()
                                                     environment:nil columns:100 rows:30 error:&error];
        if (!job) { note([NSString stringWithFormat:@"run %d start failed: %@", index, error]); continue; }
        note([NSString stringWithFormat:@"run %d start: %@", index, part]);
        double first = -1, interrupted = -1;
        NSUInteger bytes = 0;
        while (!job.finished) {
            NSData *data = [job readOutput];
            double now = CFAbsoluteTimeGetCurrent() - t0;
            if (data.length) {
                if (first < 0) first = now;
                bytes += data.length;
                note([NSString stringWithFormat:@"run %d +%.3f out: %@", index, now,
                      [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] ?: @"<bytes>"]);
            }
            uint64_t f = probeFootprint();
            if (f > peak) peak = f;
            if (interrupted < 0 && now > limit) {
                interrupted = now;
                [job writeInput:[NSData dataWithBytes:"\x03" length:1]];
                usleep(600000);
                [job writeInput:[NSData dataWithBytes:"\x03" length:1]];
            }
            if (interrupted >= 0 && now > interrupted + 15) [job cancel];
            usleep(20000);
        }
        NSData *rest = [job readOutput];
        if (rest.length) {
            bytes += rest.length;
            note([NSString stringWithFormat:@"run %d out: %@", index,
                  [[NSString alloc] initWithData:rest encoding:NSUTF8StringEncoding] ?: @"<bytes>"]);
        }
        note([NSString stringWithFormat:@"run %d end: status %d wall %.3f first_output %.3f bytes %lu "
              "interrupted_at %.3f peak_footprint %.0f MB now %.0f MB", index, job.exitStatus,
              CFAbsoluteTimeGetCurrent() - t0, first, (unsigned long)bytes, interrupted,
              peak / 1048576.0, probeFootprint() / 1048576.0]);
    }
    note(@"sequence: done");
}

static NSMutableArray<BerrryCommandJob *> *probeJobs;
static void startProbe(NSString *command) {
    NSArray<NSString *> *arguments = [command componentsSeparatedByString:@" "];
    NSString *log = [BerrryLinuxRoot().stringByDeletingLastPathComponent stringByAppendingPathComponent:@"probe-bg.log"];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        NSError *error = nil;
        [NSFileManager.defaultManager createFileAtPath:log contents:nil attributes:nil];
        NSFileHandle *out = [NSFileHandle fileHandleForWritingAtPath:log];
        void (^note)(NSString *) = ^(NSString *text) { @synchronized (out) {
            NSString *line = [NSString stringWithFormat:@"%.3f %@\n", NSDate.date.timeIntervalSince1970, text];
            [out writeData:[line dataUsingEncoding:NSUTF8StringEncoding]];
            [out synchronizeFile];
        } };
        if ([command containsString:@";"]) { runProbeSequence(command, note); return; }
        BerrryCommandJob *job = [BerrryCommandJob startArguments:arguments directory:NSTemporaryDirectory()
                                                     environment:nil columns:80 rows:24 error:&error];
        if (!job) { note([NSString stringWithFormat:@"start failed: %@", error]); return; }
        @synchronized ([BerrryCommandJob class]) {
            if (!probeJobs) probeJobs = [NSMutableArray array];
            [probeJobs addObject:job];
        }
        note([@"started: " stringByAppendingString:command]);
        // When the app goes to the background and comes back, for
        // linuxkit-background-probe.sh --attach (it times the probes from here).
        static NSMutableArray *observers;
        observers = [NSMutableArray array];
        for (NSNotificationName name in @[UIApplicationDidEnterBackgroundNotification, UIApplicationWillEnterForegroundNotification]) {
            NSString *what = name == UIApplicationDidEnterBackgroundNotification ? @"app: background" : @"app: foreground";
            [observers addObject:[NSNotificationCenter.defaultCenter addObserverForName:name object:nil queue:nil
                                                                            usingBlock:^(NSNotification *n) { note(what); }]];
        }
        while (!job.finished) {
            NSData *data = [job readOutput];
            if (data.length) note([[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] ?: @"<bytes>");
            usleep(100000);
        }
        note([NSString stringWithFormat:@"finished: status %d", job.exitStatus]);
    });
}
#endif
