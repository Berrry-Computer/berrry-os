#import "CommandShell.h"
#import "CommandProcess.h"
#import "CommandRipgrep.h"
#import "CommandFx.h"
#import "CommandJS.h"
#import "CommandCodex.h"
#import "CommandClaude.h"
#import "VirtualPaths.h"
#import <ios_system/ios_system.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>
#include <os/log.h>
#include <objc/runtime.h>
#if BERRRY_CLAUDE_HOST
#import "ClaudeHost/ClaudeHost.h"
#endif

static NSError *posixError(int code, NSString *message) {
    return [NSError errorWithDomain:NSPOSIXErrorDomain code:code userInfo:message ? @{NSLocalizedDescriptionKey: message} : nil];
}

static NSString *hostDirectory(void) {
    return [NSBundle.mainBundle pathForResource:@"claude-host" ofType:nil];
}
static NSString *shellScript(void) {
    NSString *path = [hostDirectory() stringByAppendingPathComponent:@"just-bash/jb-terminal.js"];
    return [NSFileManager.defaultManager isReadableFileAtPath:path] ? path : nil;
}

BOOL BerrryTerminalShellUsesJustBash(NSDictionary<NSString *, NSString *> *environment) {
#if BERRRY_CLAUDE_HOST
    // just-bash is the default; BERRRY_TERMINAL_SHELL=legacy opts out.
    const char *global = getenv("BERRRY_TERMINAL_SHELL");
    NSString *choice = environment[@"BERRRY_TERMINAL_SHELL"] ?: (global ? @(global) : nil);
    return ![choice isEqual:@"legacy"] && shellScript() != nil;
#else
    (void)environment; return NO;
#endif
}

BOOL BerrryShellLineWantsTerminal(NSString *line) {
    // Programs that want the terminal itself: raw keys, size, Ctrl-C.
    static NSSet<NSString *> *own, *ifRegistered;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        own = [NSSet setWithArray:@[@"claude", @"codex", @"fx", @"js"]]; // TerminalSession's own starters
        ifRegistered = [NSSet setWithArray:@[@"node", @"agy", @"grok", @"linux", @"ssh", @"less", @"more", @"vim", @"vi", @"nano", @"top"]];
    });
    NSMutableString *first = [NSMutableString string];
    NSUInteger words = 0;
    unichar quote = 0;
    BOOL inWord = NO;
    for (NSUInteger i = 0; i < line.length; i++) {
        unichar c = [line characterAtIndex:i];
        if (quote == '\'') { if (c == quote) quote = 0; else if (words == 1) [first appendFormat:@"%C", c]; continue; }
        if (quote == '"') {
            if (c == '$' || c == '`' || c == '\\') return NO;
            if (c == quote) quote = 0; else if (words == 1) [first appendFormat:@"%C", c];
            continue;
        }
        if (c == ' ' || c == '\t') { inWord = NO; continue; }
        // Anything the shell would expand, redirect, chain or group.
        if (c < 32 || (c < 128 && strchr("|&;<>()$`\\*?[]{}", (int)c))) return NO;
        if (!inWord) { inWord = YES; words++; if (c == '~' || c == '#') return NO; }
        if (words == 1 && c == '=') return NO; // VAR=value prefix
        if (c == '\'' || c == '"') { quote = c; continue; }
        if (words == 1) [first appendFormat:@"%C", c];
    }
    if (quote || !words) return NO;
    if ([own containsObject:first]) return YES;
    return [ifRegistered containsObject:first] && [commandsAsArray() containsObject:first];
}

// Names the terminal runs as agents rather than ios_system commands. They
// get stub files here so the shell finds them by name like any other command.
static NSString *agentStubDirectory(void) {
    static NSString *directory;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        directory = [NSTemporaryDirectory() stringByAppendingPathComponent:@"berrry-shell-stubs"];
    });
    @synchronized (directory) {
        NSFileManager *files = NSFileManager.defaultManager;
        [files createDirectoryAtPath:directory withIntermediateDirectories:YES attributes:nil error:nil];
        for (NSString *name in @[@"claude", @"codex", @"fx"]) {
            NSString *stub = [directory stringByAppendingPathComponent:name];
            if (![files fileExistsAtPath:stub])
                [files createFileAtPath:stub contents:NSData.data attributes:@{NSFilePosixPermissions: @0755}];
        }
    }
    return directory;
}

#pragma mark lines and the terminal handoff

@class BerrryShellTTY;
@interface BerrryShellLine : NSObject
@property(nonatomic) uint64_t ident;
@property(nonatomic, weak) BerrryCommandJob *job;
@property(nonatomic) int input, output, errors;
@property(nonatomic) dispatch_semaphore_t done;
@property(atomic) int status;
@property(atomic) BOOL finished;
@property(atomic, copy) NSString *cwd;
@property(atomic, copy) NSDictionary<NSString *, NSString *> *environment;
@property(atomic, strong) BerrryShellTTY *tty; // the foreground child owning the terminal
@end
@implementation BerrryShellLine
@end

// A foreground child given the terminal: pumped between the line's streams and
// the child job the way TerminalSession pumps a job (so the child's streams
// stay its own terminal: isatty, raw mode, size), until it finishes.
@interface BerrryShellTTY : NSObject
@property(nonatomic, strong) BerrryCommandJob *child;
@property(nonatomic, weak) BerrryCommandJob *lineJob;
@property(nonatomic) BOOL forcedRaw;
@property(atomic) int status;
@property(nonatomic) dispatch_semaphore_t done;
@end
@implementation BerrryShellTTY
- (void)observeValueForKeyPath:(NSString *)keyPath ofObject:(id)object change:(NSDictionary *)change context:(void *)context {
    self.lineJob.rawTerminalInput = self.forcedRaw || [change[NSKeyValueChangeNewKey] boolValue];
}
static BOOL writeAll(int fd, const void *bytes, size_t length) {
    size_t off = 0;
    while (off < length) {
        ssize_t n = write(fd, (const char *)bytes + off, length - off);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return NO;
        off += (size_t)n;
    }
    return YES;
}
- (void)runWithInput:(int)input output:(int)output errors:(int)errors {
    BerrryCommandJob *child = self.child, *line = self.lineJob;
    [child addObserver:self forKeyPath:@"rawTerminalInput" options:NSKeyValueObservingOptionInitial | NSKeyValueObservingOptionNew context:NULL];
    __weak BerrryCommandJob *weakChild = child, *weakLine = line;
    line.resizeHandler = ^{
        int columns, rows;
        [weakLine getColumns:&columns rows:&rows];
        [weakChild resizeColumns:columns rows:rows];
    };
    NSThread *thread = [[NSThread alloc] initWithBlock:^{ @autoreleasepool {
        NSMutableData *pending = [NSMutableData data];
        BOOL inputOpen = input >= 0, inputFinished = NO, outputOpen = YES, errorsOpen = YES;
        char bytes[16384];
        for (;;) {
            struct pollfd p = {.fd = inputOpen && pending.length < 65536 ? input : -1, .events = POLLIN};
            poll(&p, 1, 8);
            if (p.revents & (POLLIN | POLLHUP | POLLERR)) {
                ssize_t n = read(input, bytes, sizeof bytes);
                if (n > 0) [pending appendBytes:bytes length:(NSUInteger)n];
                else if (n == 0 || errno != EINTR) { inputOpen = NO; }
            }
            if (pending.length) {
                NSInteger n = [child writeInput:pending];
                if (n > 0) [pending replaceBytesInRange:NSMakeRange(0, (NSUInteger)n) withBytes:NULL length:0];
                else if (n < 0) [pending setLength:0];
            }
            if (!inputOpen && !pending.length && !inputFinished) { [child finishInput]; inputFinished = YES; }
            NSData *out = child.readOutput, *err = child.readError;
            if (out.length && outputOpen) outputOpen = writeAll(output, out.bytes, out.length);
            if (err.length && errorsOpen) errorsOpen = writeAll(errors, err.bytes, err.length);
            if (child.finished && !out.length && !err.length) break;
        }
        self.status = child.exitStatus;
        [child removeObserver:self forKeyPath:@"rawTerminalInput"];
        line.resizeHandler = nil;
        line.rawTerminalInput = NO;
        dispatch_semaphore_signal(self.done);
    } }];
    thread.name = @"Berrry shell tty";
    [thread start];
}
@end

#pragma mark the shared shell

@class BerrryShellHost;
static NSMapTable<NSNumber *, BerrryShellTab *> *allTabs; // guarded by itself
static NSMutableDictionary<NSNumber *, BerrryShellTTY *> *ttyChildren; // guarded by itself
static double startupMilliseconds = -1;
double BerrryShellStartupMilliseconds(void) { return startupMilliseconds; }

@interface BerrryShellTab ()
@property(nonatomic) uint64_t ident;
@property(nonatomic) BOOL interactive, closeAfterLine;
@property(atomic) uint64_t openedGeneration;
@property(atomic, strong) BerrryShellLine *current;
@property(atomic, weak) BerrryCommandJob *lastJob;
@end

@interface BerrryShellHost : NSObject
@property(atomic) BOOL ready, dead;
@property(nonatomic) uint64_t generation;
@end
@implementation BerrryShellHost {
    int _control, _replies, _errors;
    NSMutableDictionary<NSNumber *, BerrryShellLine *> *_lines;
    NSCondition *_readiness;
    NSMutableString *_errorTail;
#if BERRRY_CLAUDE_HOST
    BerrryClaudeHost *_host;
#endif
}
static BerrryShellHost *currentHost;
static uint64_t generations;

static BOOL makeSocketPair(int pair[2]) {
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair)) return NO;
    int yes = 1;
    for (int i = 0; i < 2; i++) {
        setsockopt(pair[i], SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof yes);
        fcntl(pair[i], F_SETFD, FD_CLOEXEC);
    }
    return YES;
}

static int shellStart(int argc, const char *const *argv, const char *const *envp, const char *cwd, BerrryProcess *result);
static int shellCancel(uint64_t ident);
static int shellWait(uint64_t ident, int *status);

// The running shell, started if needed. Waits for it to load (cancellable
// through job); nil with *message on failure.
+ (instancetype)runningFor:(BerrryCommandJob *)job message:(NSString **)message {
    BerrryShellHost *host;
    @synchronized (BerrryShellHost.class) {
        if (!currentHost || currentHost.dead) {
            currentHost = [BerrryShellHost new];
            if (![currentHost start:message]) { currentHost = nil; return nil; }
        }
        host = currentHost;
    }
    [host->_readiness lock];
    while (!host.ready && !host.dead && !job.cancelled)
        [host->_readiness waitUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.1]];
    [host->_readiness unlock];
    if (host.ready && !host.dead) return host;
    if (message) *message = job.cancelled ? @"cancelled" : [NSString stringWithFormat:@"the shell did not start%@%@",
        host->_errorTail.length ? @": " : @"", host->_errorTail ?: @""];
    return nil;
}

- (BOOL)start:(NSString **)message {
#if BERRRY_CLAUDE_HOST
    NSString *script = shellScript();
    if (!script) { if (message) *message = @"just-bash is not bundled with this build"; return NO; }
    int control[2], replies[2], errors[2];
    if (!makeSocketPair(control)) { if (message) *message = @"no sockets"; return NO; }
    if (!makeSocketPair(replies)) { close(control[0]); close(control[1]); if (message) *message = @"no sockets"; return NO; }
    if (!makeSocketPair(errors)) {
        close(control[0]); close(control[1]); close(replies[0]); close(replies[1]);
        if (message) *message = @"no sockets"; return NO;
    }
    _control = control[0]; _replies = replies[0]; _errors = errors[0];
    _lines = [NSMutableDictionary dictionary];
    _readiness = [NSCondition new];
    _errorTail = [NSMutableString string];
    _generation = ++generations;
    BerrryProcessAPI api = {shellStart, shellCancel, shellWait};
    NSMutableDictionary *environment = [BerrryVirtualEnvironment(NSProcessInfo.processInfo.environment) mutableCopy];
    environment[@"HOME"] = BerrryVirtualPath(BerrryUserHome());
    NSString *directory = BerrryVirtualPath(BerrryUserHome());
    _host = [[BerrryClaudeHost alloc] initWithHostDirectory:hostDirectory() script:script arguments:@[script]
        environment:environment directory:directory input:control[1] output:replies[1] errors:errors[1] processAPI:api];
    _host.nodeMode = YES;
    _host.execPath = [BerrryVirtualPath(BerrryCommandStubDirectory()) stringByAppendingPathComponent:@"node"];
    double started = CFAbsoluteTimeGetCurrent();
    BerrryClaudeHost *host = _host;
    int hostInput = control[1], hostOutput = replies[1], hostErrors = errors[1];
    NSThread *thread = [[NSThread alloc] initWithBlock:^{ @autoreleasepool {
        int status = [host run];
        os_log(OS_LOG_DEFAULT, "berrry shell: host ended with %d", status);
        close(hostInput); close(hostOutput); close(hostErrors);
        [self died];
    } }];
    thread.stackSize = 8 << 20;
    thread.name = @"Berrry shell";
    [thread start];
    NSThread *reader = [[NSThread alloc] initWithBlock:^{ @autoreleasepool { [self readReplies:started]; } }];
    reader.name = @"Berrry shell replies";
    [reader start];
    NSThread *stderrReader = [[NSThread alloc] initWithBlock:^{ @autoreleasepool {
        char bytes[4096]; ssize_t n;
        while ((n = read(self->_errors, bytes, sizeof bytes)) != 0) {
            if (n < 0) { if (errno == EINTR) continue; break; }
            NSString *text = [[NSString alloc] initWithBytes:bytes length:(NSUInteger)n encoding:NSUTF8StringEncoding] ?: @"";
            os_log(OS_LOG_DEFAULT, "berrry shell: %{public}@", text);
            @synchronized (self) {
                [self->_errorTail appendString:text];
                if (self->_errorTail.length > 2048) [self->_errorTail deleteCharactersInRange:NSMakeRange(0, self->_errorTail.length - 2048)];
            }
        }
        close(self->_errors);
    } }];
    stderrReader.name = @"Berrry shell errors";
    [stderrReader start];
    return YES;
#else
    if (message) *message = @"no node host in this build";
    return NO;
#endif
}

- (void)readReplies:(double)started {
    NSMutableData *buffer = [NSMutableData data];
    char bytes[16384];
    for (;;) {
        ssize_t n = read(_replies, bytes, sizeof bytes);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) break;
        [buffer appendBytes:bytes length:(NSUInteger)n];
        for (;;) {
            const char *start = buffer.bytes;
            const char *nl = memchr(start, '\n', buffer.length);
            if (!nl) break;
            NSData *text = [buffer subdataWithRange:NSMakeRange(0, (NSUInteger)(nl - start))];
            [buffer replaceBytesInRange:NSMakeRange(0, (NSUInteger)(nl - start) + 1) withBytes:NULL length:0];
            NSDictionary *reply = [NSJSONSerialization JSONObjectWithData:text options:0 error:NULL];
            if (![reply isKindOfClass:NSDictionary.class]) continue;
            if ([reply[@"op"] isEqual:@"ready"]) {
                startupMilliseconds = (CFAbsoluteTimeGetCurrent() - started) * 1000;
                os_log(OS_LOG_DEFAULT, "berrry shell: ready in %.0f ms", startupMilliseconds);
                [_readiness lock]; self.ready = YES; [_readiness broadcast]; [_readiness unlock];
            } else if ([reply[@"op"] isEqual:@"done"]) {
                BerrryShellLine *line;
                @synchronized (_lines) { line = _lines[reply[@"id"]]; [_lines removeObjectForKey:reply[@"id"]]; }
                if (!line) continue;
                line.status = [reply[@"status"] intValue];
                if ([reply[@"cwd"] isKindOfClass:NSString.class]) line.cwd = reply[@"cwd"];
                if ([reply[@"env"] isKindOfClass:NSDictionary.class]) line.environment = reply[@"env"];
                line.finished = YES;
                dispatch_semaphore_signal(line.done);
            }
        }
    }
    close(_replies);
    [self died];
}

- (void)died {
    NSArray<BerrryShellLine *> *orphans;
    @synchronized (self) {
        if (self.dead) return;
        self.dead = YES;
        close(_control);
    }
    [_readiness lock]; [_readiness broadcast]; [_readiness unlock];
    @synchronized (_lines) { orphans = _lines.allValues; [_lines removeAllObjects]; }
    for (BerrryShellLine *line in orphans) {
        dprintf(line.errors, "bash: the shell stopped; the next line starts a new one\n");
        line.status = 1; line.finished = YES;
        dispatch_semaphore_signal(line.done);
    }
#if BERRRY_CLAUDE_HOST
    [_host cancel];
#endif
}

- (void)send:(NSDictionary *)message {
    NSMutableData *data = [[NSJSONSerialization dataWithJSONObject:message options:0 error:NULL] mutableCopy];
    if (!data) return;
    [data appendBytes:"\n" length:1];
    @synchronized (self) {
        if (self.dead) return;
        if (!writeAll(_control, data.bytes, data.length)) os_log(OS_LOG_DEFAULT, "berrry shell: control write failed (%d)", errno);
    }
}
- (void)addLine:(BerrryShellLine *)line { @synchronized (_lines) { _lines[@(line.ident)] = line; } }
- (void)dropLine:(BerrryShellLine *)line { @synchronized (_lines) { [_lines removeObjectForKey:@(line.ident)]; } }
// A line that will not end (JS stuck in one long synchronous step): give up
// on this shell; the next line starts another.
- (void)abandon {
    os_log(OS_LOG_DEFAULT, "berrry shell: abandoning a shell that did not answer a cancel");
    [self died];
}
@end

void BerrryShellPrewarm(void) {
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{ [BerrryShellHost runningFor:nil message:NULL]; });
}

#pragma mark process API (the shell's host programs)

static BerrryCommandJob *startNamed(NSArray<NSString *> *arguments, NSString *directory,
    NSDictionary<NSString *, NSString *> *environment, int columns, int rows, BOOL terminal, NSError **error) {
    NSString *name = arguments.firstObject;
    if ([name isEqual:@"fx"])
        return terminal ? BerrryStartFxTerminalCommandWithSize(arguments, directory, environment, columns, rows, error)
                        : BerrryStartFxCommandWithSize(arguments, directory, environment, nil, columns, rows, error);
    if ([name isEqual:@"js"]) return BerrryStartJSCommandWithSize(arguments, directory, environment, columns, rows, error);
    if ([name isEqual:@"codex"]) return BerrryStartCodexCommandWithSize(arguments, directory, environment, nil, columns, rows, error);
#if BERRRY_CLAUDE_HOST
    if ([name isEqual:@"claude"]) return BerrryStartClaudeCommandWithSize(arguments, directory, environment, columns, rows, error);
#endif
    return [BerrryCommandJob startArguments:arguments directory:directory environment:environment columns:columns rows:rows error:error];
}

// Terminal input -> a child's stdin until the terminal's EOF (Ctrl-D), the
// child's end or the line's. Closes target.
static void relayInput(int source, int target, BerrryCommandJob *child, BerrryCommandJob *line) {
    __weak BerrryCommandJob *weakLine = line;
    NSThread *thread = [[NSThread alloc] initWithBlock:^{ @autoreleasepool {
        char bytes[16384];
        for (;;) {
            BerrryCommandJob *owner = weakLine;
            if (child.finished || !owner || owner.finished || owner.cancelled) break;
            owner = nil;
            struct pollfd p = {.fd = source, .events = POLLIN};
            int ready = poll(&p, 1, 50);
            if (ready <= 0) continue;
            ssize_t n = read(source, bytes, sizeof bytes);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0 || !writeAll(target, bytes, (size_t)n)) break;
        }
        close(target);
    } }];
    thread.name = @"Berrry shell stdin";
    [thread start];
}

static int shellStart(int argc, const char *const *argv, const char *const *envp, const char *cwd, BerrryProcess *result) {
    @autoreleasepool {
        if (!result || argc < 1 || !argv || !envp || !cwd) return EINVAL;
        *result = (BerrryProcess){.id = 0, .input_fd = -1, .output_fd = -1, .error_fd = -1};
        NSMutableArray<NSString *> *arguments = [NSMutableArray array];
        for (int i = 0; i < argc; i++) {
            NSString *argument = argv[i] ? @(argv[i]) : nil;
            if (!argument) return EINVAL;
            [arguments addObject:argument];
        }
        // A stub found by the shell names a command, not a file to run.
        NSString *first = arguments[0];
        if ([first hasPrefix:@"/"]) {
            NSString *parent = BerrryRealPath(first.stringByDeletingLastPathComponent).stringByStandardizingPath;
            if ([parent isEqual:BerrryCommandStubDirectory().stringByStandardizingPath] ||
                [parent isEqual:agentStubDirectory().stringByStandardizingPath])
                arguments[0] = first.lastPathComponent;
        }
        NSMutableDictionary<NSString *, NSString *> *environment = [NSMutableDictionary dictionary];
        for (size_t i = 0; envp[i]; i++) {
            NSString *entry = @(envp[i]);
            NSRange equals = entry ? [entry rangeOfString:@"="] : NSMakeRange(NSNotFound, 0);
            if (equals.location == NSNotFound || !equals.location) continue;
            environment[[entry substringToIndex:equals.location]] = [entry substringFromIndex:equals.location + 1];
        }
        NSString *tabID = environment[@"BERRRY_SHELL_TAB"];
        BOOL wantsTerminal = [environment[@"BERRRY_SHELL_TTY"] isEqual:@"1"];
        BOOL wantsInput = [environment[@"BERRRY_SHELL_STDIN"] isEqual:@"1"];
        [environment removeObjectForKey:@"BERRRY_SHELL_TAB"];
        [environment removeObjectForKey:@"BERRRY_SHELL_TTY"];
        [environment removeObjectForKey:@"BERRRY_SHELL_STDIN"];
        BerrryShellTab *tab;
        @synchronized (allTabs) { tab = [allTabs objectForKey:@(tabID.longLongValue)]; }
        BerrryShellLine *line = tab.current;
        BerrryCommandJob *lineJob = line.job ?: tab.lastJob;
        int columns = 80, rows = 24;
        if (lineJob) [lineJob getColumns:&columns rows:&rows];
        // The terminal goes to a child only while its line is the one running.
        BOOL terminal = wantsTerminal && line && line.job && !line.tty;
        NSError *error;
        BerrryCommandJob *child = startNamed(arguments, @(cwd), environment, columns, rows, terminal, &error);
        if (!child) return (int)(error.code ?: EIO);
        if (!terminal) {
            // A first stage reading the terminal must look like it (rg
            // searches files, not stdin, when stdin is a terminal).
            BOOL relay = wantsInput && line && line.job;
            if (relay) child.keepsTerminalInput = YES;
            int status = BerrryProcessAdoptJob(child, result);
            if (!status && lineJob) BerrryProcessInheritTerminalSize(result->id, lineJob);
            // The first stage of a foreground pipeline reads the terminal:
            // its stdin is fed from the line's input instead of the shell.
            if (!status && relay && result->input_fd >= 0) {
                int devnull = open("/dev/null", O_WRONLY | O_CLOEXEC);
                if (devnull >= 0) {
                    relayInput(line.input, result->input_fd, child, line.job);
                    result->input_fd = devnull;
                }
            }
            return status;
        }
        [child inheritTerminalSizeFrom:line.job];
        BerrryShellTTY *tty = [BerrryShellTTY new];
        tty.child = child; tty.lineJob = line.job; tty.done = dispatch_semaphore_create(0);
        tty.forcedRaw = [arguments[0] isEqual:@"fx"] && BerrryFxArgumentsUseTerminal(arguments);
        // The shell sees a process that has no output of its own and is done
        // when the child is: its streams are the terminal's.
        int nothing[2];
        if (pipe(nothing)) { [child cancel]; return errno; }
        int output = dup(nothing[0]);
        int input = open("/dev/null", O_WRONLY | O_CLOEXEC);
        close(nothing[1]);
        if (output < 0 || input < 0) {
            close(nothing[0]); if (output >= 0) close(output); if (input >= 0) close(input);
            [child cancel]; return EMFILE;
        }
        fcntl(nothing[0], F_SETFD, FD_CLOEXEC); fcntl(output, F_SETFD, FD_CLOEXEC);
        static uint64_t next = 1;
        @synchronized (ttyChildren) {
            result->id = (1ULL << 62) | next++;
            ttyChildren[@(result->id)] = tty;
        }
        result->input_fd = input; result->output_fd = nothing[0]; result->error_fd = output;
        line.tty = tty;
        [tty runWithInput:line.input output:line.output errors:line.errors];
        return 0;
    }
}
static int shellCancel(uint64_t ident) {
    BerrryShellTTY *tty;
    @synchronized (ttyChildren) { tty = ttyChildren[@(ident)]; }
    if (!tty) return berrry_process_cancel(ident);
    [tty.child cancel];
    return 0;
}
static int shellWait(uint64_t ident, int *status) {
    BerrryShellTTY *tty;
    @synchronized (ttyChildren) { tty = ttyChildren[@(ident)]; }
    if (!tty) return berrry_process_wait(ident, status);
    dispatch_semaphore_wait(tty.done, DISPATCH_TIME_FOREVER);
    dispatch_semaphore_signal(tty.done); // the line's runner waits on it too
    if (status) *status = tty.status;
    @synchronized (ttyChildren) { [ttyChildren removeObjectForKey:@(ident)]; }
    return 0;
}

#pragma mark tabs

@implementation BerrryShellTab
+ (void)initialize {
    if (self != BerrryShellTab.class) return;
    allTabs = [NSMapTable strongToWeakObjectsMapTable];
    ttyChildren = [NSMutableDictionary dictionary];
}
- (instancetype)initInteractive:(BOOL)interactive {
    if ((self = [super init])) {
        static uint64_t next = 1;
        @synchronized (allTabs) { _ident = next++; [allTabs setObject:self forKey:@(_ident)]; }
        _interactive = interactive;
    }
    return self;
}
- (void)dealloc { [self close]; }
- (void)close {
    BerrryShellHost *host;
    @synchronized (BerrryShellHost.class) { host = currentHost; }
    if (host && !host.dead && self.openedGeneration == host.generation) {
        self.openedGeneration = 0;
        [host send:@{@"op": @"close", @"tab": @(_ident)}];
    }
}
- (BerrryCommandJob *)startLine:(NSString *)text directory:(NSString *)directory
                    environment:(NSDictionary<NSString *, NSString *> *)environment
                        columns:(int)columns rows:(int)rows error:(NSError **)error {
#if !BERRRY_CLAUDE_HOST
    if (error) *error = posixError(ENOSYS, @"bash: no node host in this build");
    return nil;
#else
    if (!text) { if (error) *error = posixError(EINVAL, nil); return nil; }
    NSObject *lock = [NSObject new];
    __block BerrryShellLine *running = nil;
    __block BerrryShellHost *runningHost = nil;
    __weak BerrryShellTab *weakSelf = self;
    BerrryCommandJob *job = [BerrryCommandJob startConcurrentEmbeddedArguments:@[@"bash", @"-c", text] directory:directory
        environment:environment columns:columns rows:rows runner:^int(BerrryCommandJob *job, NSArray<NSString *> *argv, int input, int output, int errors) {
        BerrryShellTab *tab = weakSelf;
        if (!tab || job.cancelled) return 130;
        NSString *message;
        BerrryShellHost *host = [BerrryShellHost runningFor:job message:&message];
        if (!host) { if (!job.cancelled) dprintf(errors, "bash: %s\n", message.UTF8String); return job.cancelled ? 130 : 127; }
        if (tab.openedGeneration != host.generation) {
            tab.openedGeneration = host.generation;
            NSDictionary *env = job.environment ?: @{};
            [host send:@{@"op": @"open", @"tab": @(tab.ident), @"cwd": job.workingDirectory ?: @"/", @"env": env,
                         @"hostDirs": @[BerrryVirtualPath(BerrryCommandStubDirectory()), BerrryVirtualPath(agentStubDirectory())],
                         @"interactive": @(tab.interactive)}];
        }
        BerrryCommandStubDirectory(); // a command registered since the tab opened gets its stub
        static uint64_t nextLine = 1;
        BerrryShellLine *line = [BerrryShellLine new];
        @synchronized (BerrryShellLine.class) { line.ident = nextLine++; }
        line.job = job; line.input = input; line.output = output; line.errors = errors;
        line.done = dispatch_semaphore_create(0);
        [host addLine:line];
        tab.current = line; tab.lastJob = job;
        @synchronized (lock) { running = line; runningHost = host; }
        int c, r; [job getColumns:&c rows:&r];
        [host send:@{@"op": @"run", @"tab": @(tab.ident), @"id": @(line.ident), @"line": argv[2],
                     @"out": @(output), @"err": @(errors), @"columns": @(c), @"rows": @(r)}];
        // Ctrl-C reaches the shell as a cancel (sent by the cancel hook). A
        // shell that does not answer it within 5 s is wedged: let it go.
        double cancelledAt = 0;
        while (dispatch_semaphore_wait(line.done, dispatch_time(DISPATCH_TIME_NOW, 100 * NSEC_PER_MSEC))) {
            if (job.cancelled && !cancelledAt) cancelledAt = CFAbsoluteTimeGetCurrent();
            if (cancelledAt && CFAbsoluteTimeGetCurrent() - cancelledAt > 5) {
                [host dropLine:line]; [host abandon];
                break;
            }
        }
        // A foreground child still finishing its output after the line ended.
        BerrryShellTTY *tty = line.tty;
        if (tty) dispatch_semaphore_wait(tty.done, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC));
        @synchronized (lock) { running = nil; runningHost = nil; }
        tab.current = nil;
        if (line.finished) [job adoptWorkingDirectory:line.cwd environment:line.environment];
        if (tab.closeAfterLine) [tab close];
        return line.finished ? line.status : 130;
    } cancel:^{
        BerrryShellLine *line; BerrryShellHost *host;
        @synchronized (lock) { line = running; host = runningHost; }
        [line.tty.child cancel];
        if (line && host) dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            [host send:@{@"op": @"cancel", @"id": @(line.ident)}];
        });
    } error:error];
    return job;
#endif
}
@end

BerrryCommandJob *BerrryStartJustBashScript(NSString *script, NSString *directory,
    NSDictionary<NSString *, NSString *> *environment, int columns, int rows, NSError **error) {
    BerrryShellTab *tab = [[BerrryShellTab alloc] initInteractive:NO];
    tab.closeAfterLine = YES;
    BerrryCommandJob *job = [tab startLine:script directory:directory environment:environment columns:columns rows:rows error:error];
    // The runner holds the tab weakly: keep it until the job is done.
    if (job) objc_setAssociatedObject(job, "berrry-shell-tab", tab, OBJC_ASSOCIATION_RETAIN);
    return job;
}
