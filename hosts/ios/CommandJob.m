#import "CommandJob.h"
#import "CommandDevTools.h"
#import "CommandJS.h"
#import "CommandRipgrep.h"
#import "CommandGh.h"
#import "CommandLinux.h"
#import "CommandTestbed.h"
#import "CommandNode.h"
#import "CommandWasi.h"
#import "ThreadDirectory.h"
#import "VirtualPaths.h"
#import <ios_system/ios_system.h>

void BerrryRegisterSshCommands(void);  // CommandSsh.m
#include <sys/socket.h>
#include <fcntl.h>
#include <unistd.h>
#include <errno.h>
#include <sys/param.h>
#include <stdatomic.h>

void berrry_check_terminal_off_main(const char *where);   // engine/runtime.c

@interface BerrryCommandJob () {
    int _input[2], _output[2], _errors[2];
    char _session[64];
    NSArray<NSString *> *_arguments;
    NSArray<NSArray<NSString *> *> *_stages;
    int _columns, _rows;
    BerrryCommandJob *_sizeParent;
    int _inputControl, _outputControl, _errorControl;
    dispatch_group_t _completion;
    BerrryPipelineCharge _relayCharge;
    void *_relayContext;
    BerrryEmbeddedCommand _embeddedRunner;
    dispatch_block_t _embeddedCancel;
    BOOL _embeddedActive;
    // Native commands: 0 queued, 1 running, 2 given up while queued (Ctrl-C).
    int _nativeState;
}
@property(atomic) BOOL descriptorsTaken;
@property(atomic, readwrite) BOOL finished;
@property(atomic, readwrite) BOOL cancelled;
@property(atomic, readwrite) int exitStatus;
@property(atomic, readwrite, copy) NSString *workingDirectory;
@property(atomic, readwrite, copy) NSDictionary<NSString *, NSString *> *environment;
@end

static NSDictionary *snapshotEnvironment(void);
static char **environmentArray(NSDictionary *environment);
static void freeEnvironmentArray(char **values);
static BOOL validCString(id value);
// ios_system (tools/ios/patches/ios-system-argv.patch) reads and writes this
// thread's environment here when it is set, and hands a copy to every command
// thread it starts.
extern __thread char **berrry_scoped_environment;

// Native (ios_system) commands run side by side, each job on its own thread:
// - its own ios_system session from a pool (cwd, streams, size). Sessions are
//   reused: upstream ios_closeSession drops its table entry without freeing
//   the session or its command buffers.
// - its environment scoped to the thread (berrry_scoped_environment), never
//   the process table.
// - tools keep their globals per thread (__thread in the ios_system ports,
//   getopt via tools/ios/runtime/berrry_getopt_tls.h).
// Hooks called from command and relay threads find their job by the
// ios_system context those threads carry (the job's _session).
#define NATIVE_SESSIONS 64
static char nativeSessions[NATIVE_SESSIONS][32];
static BOOL nativeSessionBusy[NATIVE_SESSIONS];
static dispatch_semaphore_t nativeSessionsFree(void) {
    static dispatch_semaphore_t free;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        free = dispatch_semaphore_create(NATIVE_SESSIONS);
        for (int i = 0; i < NATIVE_SESSIONS; i++) snprintf(nativeSessions[i], sizeof(nativeSessions[i]), "berrry-command-%d", i);
    });
    return free;
}
// Tests only: hold native jobs before they take a session, so a job's
// directory can go away between start and run.
static atomic_bool holdNativeStarts;
void BerrryCommandJobHoldNativeStarts(BOOL hold) { atomic_store(&holdNativeStarts, hold); }
static NSMapTable *runningNativeJobs; // _session -> job; guarded by BerrryCommandJob.class
static BerrryCommandJob *nativeJobForContext(const void *context) {
    return context ? [runningNativeJobs objectForKey:(__bridge id)context] : nil;
}
// Registration edits ios_system's command table, which running commands
// read: finish it before any job starts a command.
static void registerNativeCommands(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        BerrryRegisterJSCommand();
        BerrryRegisterWasiCommands();
        BerrryRegisterRipgrepCommand();
        BerrryRegisterGhCommand();
        BerrryRegisterSshCommands();
        BerrryRegisterLinuxCommands();
        BerrryRegisterTestbedCommand();
        BerrryRegisterDevToolCommands();
        BerrryRegisterNodeCommand();
        runningNativeJobs = [NSMapTable mapTableWithKeyOptions:NSPointerFunctionsOpaqueMemory | NSPointerFunctionsOpaquePersonality
                                                  valueOptions:NSPointerFunctionsStrongMemory];
    });
}

// One run at a time per agent (claude, codex, fx each keep process globals),
// but different agents run side by side: a codex in one tab never waits for a
// claude in another, and an agent can spawn a different one as a child.
static dispatch_semaphore_t agentLock(NSString *name) {
    static NSMutableDictionary<NSString *, dispatch_semaphore_t> *locks;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ locks = [NSMutableDictionary new]; });
    @synchronized (locks) {
        dispatch_semaphore_t lock = locks[name];
        if (!lock) locks[name] = lock = dispatch_semaphore_create(1);
        return lock;
    }
}

@implementation BerrryCommandJob
- (BOOL)hasRelayMeter { return _relayCharge != NULL; }
- (BOOL)chargeRelay:(size_t)bytes {
    if (self.cancelled) return NO;
    if (_relayCharge && !_relayCharge(_relayContext, bytes)) { [self cancel]; return NO; }
    return YES;
}
- (instancetype)init {
    if ((self = [super init])) {
        for (int i = 0; i < 2; i++) _input[i] = _output[i] = _errors[i] = -1;
        snprintf(_session, sizeof(_session), "berrry-%s", NSUUID.UUID.UUIDString.UTF8String);
        _exitStatus = -1;
        _inputControl = _outputControl = _errorControl = -1;
        _completion = dispatch_group_create();
    }
    return self;
}
- (void)dealloc {
    if (_inputControl >= 0) close(_inputControl);
    if (_outputControl >= 0) close(_outputControl);
    if (_errorControl >= 0) close(_errorControl);
    for (int i = 0; i < 2; i++) {
        if (_input[i] >= 0) close(_input[i]);
        if (_output[i] >= 0) close(_output[i]);
        if (_errors[i] >= 0) close(_errors[i]);
    }
}
static BOOL makeStream(int pair[2]) {
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair)) return NO;
    int yes = 1;
    for (int i = 0; i < 2; i++) {
        if (setsockopt(pair[i], SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes)) ||
            fcntl(pair[i], F_SETFD, FD_CLOEXEC) < 0) return NO;
    }
    int flags = fcntl(pair[0], F_GETFL);
    return flags >= 0 && fcntl(pair[0], F_SETFL, flags | O_NONBLOCK) == 0;
}
+ (instancetype)startCommand:(NSString *)command directory:(NSString *)directory error:(NSError **)error {
    return [self startCommand:command directory:directory environment:nil error:error];
}
+ (instancetype)startCommand:(NSString *)command directory:(NSString *)directory environment:(NSDictionary<NSString *, NSString *> *)environment error:(NSError **)error {
    return [self startCommand:command directory:directory environment:environment columns:80 rows:24 error:error];
}
+ (instancetype)startArguments:(NSArray<NSString *> *)arguments directory:(NSString *)directory environment:(NSDictionary<NSString *, NSString *> *)environment error:(NSError **)error {
    return [self startArguments:arguments directory:directory environment:environment columns:80 rows:24 error:error];
}
+ (instancetype)startCommand:(NSString *)command directory:(NSString *)directory environment:(NSDictionary<NSString *, NSString *> *)environment columns:(int)columns rows:(int)rows error:(NSError **)error {
    return [self create:command arguments:nil stages:nil directory:directory environment:environment columns:columns rows:rows charge:NULL context:NULL error:error];
}
+ (instancetype)startArguments:(NSArray<NSString *> *)arguments directory:(NSString *)directory environment:(NSDictionary<NSString *, NSString *> *)environment columns:(int)columns rows:(int)rows error:(NSError **)error {
    return [self create:nil arguments:arguments stages:nil directory:directory environment:environment columns:columns rows:rows charge:NULL context:NULL error:error];
}
+ (instancetype)startPipeline:(NSArray<NSArray<NSString *> *> *)stages directory:(NSString *)directory environment:(NSDictionary<NSString *, NSString *> *)environment error:(NSError **)error {
    return [self startPipeline:stages directory:directory environment:environment charge:NULL context:NULL error:error];
}
+ (instancetype)startPipeline:(NSArray<NSArray<NSString *> *> *)stages directory:(NSString *)directory environment:(NSDictionary<NSString *, NSString *> *)environment charge:(BerrryPipelineCharge)charge context:(void *)context error:(NSError **)error {
    return [self startPipeline:stages directory:directory environment:environment columns:80 rows:24 charge:charge context:context error:error];
}
+ (instancetype)startPipeline:(NSArray<NSArray<NSString *> *> *)stages directory:(NSString *)directory environment:(NSDictionary<NSString *, NSString *> *)environment columns:(int)columns rows:(int)rows charge:(BerrryPipelineCharge)charge context:(void *)context error:(NSError **)error {
    if (![stages isKindOfClass:NSArray.class] || !stages.count || stages.count > 64) {
        if (error) *error = [NSError errorWithDomain:NSPOSIXErrorDomain code:EINVAL userInfo:nil];
        return nil;
    }
    NSMutableArray *snapshot = [NSMutableArray array];
    for (id stage in stages) {
        if (![stage isKindOfClass:NSArray.class] || ![stage count] || [stage count] > 1024) goto invalid;
        NSMutableArray *arguments = [NSMutableArray array];
        for (id argument in stage) {
            if (!validCString(argument)) goto invalid;
            [arguments addObject:[argument copy]];
        }
        const char *name = [arguments.firstObject UTF8String];
        size_t length = strlen(name);
        if (!length || length >= NAME_MAX || strspn(name, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.+-") != length) goto invalid;
        [snapshot addObject:[arguments copy]];
    }
    return [self create:nil arguments:nil stages:snapshot directory:directory environment:environment columns:columns rows:rows charge:charge context:context error:error];
invalid:
    if (error) *error = [NSError errorWithDomain:NSPOSIXErrorDomain code:EINVAL userInfo:nil];
    return nil;
}
static BOOL validCString(id value) {
    if (![value isKindOfClass:NSString.class]) return NO;
    const char *text = [value UTF8String];
    return text && strlen(text) == [value lengthOfBytesUsingEncoding:NSUTF8StringEncoding];
}
+ (instancetype)startEmbeddedArguments:(NSArray<NSString *> *)arguments directory:(NSString *)directory environment:(NSDictionary<NSString *, NSString *> *)environment runner:(BerrryEmbeddedCommand)runner cancel:(dispatch_block_t)cancel error:(NSError **)error {
    return [self startEmbeddedArguments:arguments directory:directory environment:environment columns:80 rows:24 runner:runner cancel:cancel error:error];
}
+ (instancetype)startEmbeddedArguments:(NSArray<NSString *> *)arguments directory:(NSString *)directory environment:(NSDictionary<NSString *, NSString *> *)environment columns:(int)columns rows:(int)rows runner:(BerrryEmbeddedCommand)runner cancel:(dispatch_block_t)cancel error:(NSError **)error {
    if (!runner) {
        if (error) *error = [NSError errorWithDomain:NSPOSIXErrorDomain code:EINVAL userInfo:nil];
        return nil;
    }
    return [self create:nil arguments:arguments stages:nil directory:directory environment:environment columns:columns rows:rows charge:NULL context:NULL runner:runner cancel:cancel isolated:NO error:error];
}
+ (instancetype)startConcurrentEmbeddedArguments:(NSArray<NSString *> *)arguments directory:(NSString *)directory environment:(NSDictionary<NSString *, NSString *> *)environment columns:(int)columns rows:(int)rows runner:(BerrryEmbeddedCommand)runner cancel:(dispatch_block_t)cancel error:(NSError **)error {
    if (!runner) {
        if (error) *error = [NSError errorWithDomain:NSPOSIXErrorDomain code:EINVAL userInfo:nil];
        return nil;
    }
    return [self create:nil arguments:arguments stages:nil directory:directory environment:environment columns:columns rows:rows charge:NULL context:NULL runner:runner cancel:cancel isolated:YES error:error];
}
+ (instancetype)startIsolatedArguments:(NSArray<NSString *> *)arguments directory:(NSString *)directory environment:(NSDictionary<NSString *, NSString *> *)environment runner:(BerrryEmbeddedCommand)runner error:(NSError **)error {
    return [self startIsolatedArguments:arguments directory:directory environment:environment columns:80 rows:24 runner:runner error:error];
}
+ (instancetype)startIsolatedArguments:(NSArray<NSString *> *)arguments directory:(NSString *)directory environment:(NSDictionary<NSString *, NSString *> *)environment columns:(int)columns rows:(int)rows runner:(BerrryEmbeddedCommand)runner error:(NSError **)error {
    if (!runner) {
        if (error) *error = [NSError errorWithDomain:NSPOSIXErrorDomain code:EINVAL userInfo:nil];
        return nil;
    }
    return [self create:nil arguments:arguments stages:nil directory:directory environment:environment columns:columns rows:rows charge:NULL context:NULL runner:runner cancel:nil isolated:YES error:error];
}
- (BOOL)inheritTerminalSizeFrom:(BerrryCommandJob *)parent {
    @synchronized (BerrryCommandJob.class) {
        for (BerrryCommandJob *ancestor = parent; ancestor; ancestor = ancestor->_sizeParent)
            if (ancestor == self) return NO;
        [self getColumns:&_columns rows:&_rows];
        _sizeParent = parent;
        return YES;
    }
}
- (void)getColumns:(int *)columns rows:(int *)rows {
    @synchronized (BerrryCommandJob.class) {
        BerrryCommandJob *source = self;
        while (source->_sizeParent) source = source->_sizeParent;
        if (columns) *columns = source->_columns;
        if (rows) *rows = source->_rows;
    }
}
+ (instancetype)create:(NSString *)command arguments:(NSArray<NSString *> *)arguments stages:(NSArray<NSArray<NSString *> *> *)stages directory:(NSString *)directory environment:(NSDictionary<NSString *, NSString *> *)environment columns:(int)columns rows:(int)rows charge:(BerrryPipelineCharge)charge context:(void *)context error:(NSError **)error {
    return [self create:command arguments:arguments stages:stages directory:directory environment:environment columns:columns rows:rows charge:charge context:context runner:nil cancel:nil isolated:NO error:error];
}
+ (instancetype)create:(NSString *)command arguments:(NSArray<NSString *> *)arguments stages:(NSArray<NSArray<NSString *> *> *)stages directory:(NSString *)directory environment:(NSDictionary<NSString *, NSString *> *)environment columns:(int)columns rows:(int)rows charge:(BerrryPipelineCharge)charge context:(void *)context runner:(BerrryEmbeddedCommand)runner cancel:(dispatch_block_t)cancel isolated:(BOOL)isolated error:(NSError **)error {
    BOOL isDirectory;
    BOOL valid = stages.count || (arguments ? arguments.count > 0 : command.length > 0 && validCString(command));
    NSMutableArray *copiedArguments = arguments ? [NSMutableArray array] : nil;
    for (id argument in arguments) {
        if (!validCString(argument)) { valid = NO; break; }
        [copiedArguments addObject:[argument copy]];
    }
    if (arguments && valid && ![arguments.firstObject length]) valid = NO;
    NSMutableDictionary *copiedEnvironment = environment ? [NSMutableDictionary dictionary] : [NSProcessInfo.processInfo.environment mutableCopy];
    for (id key in environment) {
        id value = environment[key];
        if (!validCString(key) || ![key length] || [key containsString:@"="] || !validCString(value)) { valid = NO; break; }
        copiedEnvironment[[key copy]] = [value copy];
    }
    // A HOME we can't write to (the app's own) becomes the user home. An
    // explicit environment without HOME keeps it unset: fx strips HOME from
    // the commands it runs on purpose.
    if ((!environment || copiedEnvironment[@"HOME"]) &&
        ![NSFileManager.defaultManager isWritableFileAtPath:BerrryRealPath(copiedEnvironment[@"HOME"] ?: @"")])
        copiedEnvironment[@"HOME"] = BerrryUserHome();
    // curl's built-in CA path doesn't exist on iOS. `pkg install curl` puts
    // its bundle in Documents; otherwise use the one bundled with the app.
    if (!copiedEnvironment[@"CURL_CA_BUNDLE"]) {
        NSString *documents = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
        NSString *installed = [documents stringByAppendingPathComponent:@"share/curl/ca-certificates.crt"];
        NSString *bundled = [BerrryWasiBundledDirectory() stringByAppendingPathComponent:@"share/curl/ca-certificates.crt"];
        copiedEnvironment[@"CURL_CA_BUNDLE"] = ![NSFileManager.defaultManager fileExistsAtPath:installed] && bundled &&
            [NSFileManager.defaultManager fileExistsAtPath:bundled] ? bundled : installed;
    }
    // Commands live in the virtual namespace (VirtualPaths.h): the job keeps
    // its directory and environment virtual and maps where the host enters.
    if (BerrryVirtualPathsActive()) {
        if (!copiedEnvironment[@"TMPDIR"]) copiedEnvironment[@"TMPDIR"] = @"/tmp/";
        copiedEnvironment = [BerrryVirtualEnvironment(copiedEnvironment) mutableCopy];
        if (validCString(directory) && directory.isAbsolutePath) directory = BerrryVirtualPath(directory);
    }
    if (!valid || !validCString(directory) || !directory.isAbsolutePath || strlen(directory.UTF8String) >= MAXPATHLEN ||
        ![[NSFileManager defaultManager] fileExistsAtPath:BerrryRealPath(directory) isDirectory:&isDirectory] || !isDirectory) {
        if (error) *error = [NSError errorWithDomain:NSPOSIXErrorDomain code:EINVAL userInfo:nil];
        return nil;
    }
    BerrryCommandJob *job = [self new];
    [job resizeColumns:columns rows:rows];
    job->_arguments = [copiedArguments copy];
    job->_embeddedRunner = [runner copy]; job->_embeddedCancel = [cancel copy];
    job->_stages = [stages copy];
    job->_relayCharge = charge; job->_relayContext = context;
    job.environment = copiedEnvironment;
    job.workingDirectory = directory;
    if (!makeStream(job->_input) || !makeStream(job->_output) || !makeStream(job->_errors)) {
        if (error) *error = [NSError errorWithDomain:NSPOSIXErrorDomain code:errno userInfo:nil];
        return nil;
    }
    // A read-side control descriptor lets cancellation wake stdin after its
    // writer is handed to an embedded caller, without keeping that writer alive.
    job->_inputControl = fcntl(job->_input[1], F_DUPFD_CLOEXEC, 3);
    job->_outputControl = fcntl(job->_output[1], F_DUPFD_CLOEXEC, 3);
    job->_errorControl = fcntl(job->_errors[1], F_DUPFD_CLOEXEC, 3);
    if (job->_inputControl < 0 || job->_outputControl < 0 || job->_errorControl < 0) {
        if (error) *error = [NSError errorWithDomain:NSPOSIXErrorDomain code:errno userInfo:nil];
        return nil;
    }
    command = [command copy]; directory = [directory copy];
    dispatch_group_enter(job->_completion);
    if (runner) {
        NSString *name = job->_arguments.firstObject.lastPathComponent ?: @"";
        dispatch_semaphore_t lock = isolated ? nil : agentLock(name);
        NSThread *thread = [[NSThread alloc] initWithBlock:^{ @autoreleasepool {
            berrry_check_terminal_off_main("embedded command");
            // Waiting stays cancellable: Ctrl-C ends a queued run at once
            // (runEmbedded sees cancelled and never calls the runner).
            BOOL held = !lock || dispatch_semaphore_wait(lock, dispatch_time(DISPATCH_TIME_NOW, 300 * NSEC_PER_MSEC)) == 0;
            if (!held) dprintf(job->_errors[1], "%s: waiting for the %s already running in another tab (Ctrl-C to give up)\n",
                               name.UTF8String, name.UTF8String);
            while (!held && !job.cancelled)
                held = dispatch_semaphore_wait(lock, dispatch_time(DISPATCH_TIME_NOW, 100 * NSEC_PER_MSEC)) == 0;
            [job runEmbedded];
            if (held && lock) dispatch_semaphore_signal(lock);
            dispatch_group_leave(job->_completion);
        } }];
        thread.stackSize = 8 * 1024 * 1024;
        thread.name = @"Berrry embedded agent";
        [thread start];
        return job;
    }
    NSString *label = command ?: [(job->_stages.firstObject ?: job->_arguments) componentsJoinedByString:@" "];
    registerNativeCommands();
    NSThread *thread = [[NSThread alloc] initWithBlock:^{ @autoreleasepool {
        berrry_check_terminal_off_main("command");   // ios_system: shell, wasm3/WASI tools
        // All sessions busy (NATIVE_SESSIONS commands running): wait, say so,
        // and let Ctrl-C give up at once (-cancel finishes a waiting job).
        while (atomic_load(&holdNativeStarts) && !job.cancelled) usleep(1000);
        dispatch_semaphore_t sessions = nativeSessionsFree();
        BOOL held = dispatch_semaphore_wait(sessions, dispatch_time(DISPATCH_TIME_NOW, 300 * NSEC_PER_MSEC)) == 0;
        if (!held) {
            @synchronized (job) {
                if (job->_nativeState == 0 && !job.cancelled && job->_errors[1] >= 0) {
                    NSString *mine = [label componentsSeparatedByString:@" "].firstObject.lastPathComponent;
                    dprintf(job->_errors[1], "%s: waiting for one of the %d native commands already running to finish (Ctrl-C to give up)\n",
                            mine.UTF8String, NATIVE_SESSIONS);
                }
            }
        }
        while (!held && !job.cancelled)
            held = dispatch_semaphore_wait(sessions, dispatch_time(DISPATCH_TIME_NOW, 100 * NSEC_PER_MSEC)) == 0;
        int session = -1;
        @synchronized (job) {
            if (held && job->_nativeState != 2) {
                job->_nativeState = 1;
                @synchronized (BerrryCommandJob.class) {
                    for (int i = 0; i < NATIVE_SESSIONS && session < 0; i++)
                        if (!nativeSessionBusy[i]) { nativeSessionBusy[i] = YES; session = i; }
                }
            }
        }
        if (session >= 0) {
            [job run:command directory:directory session:nativeSessions[session]];
            @synchronized (BerrryCommandJob.class) { nativeSessionBusy[session] = NO; }
        }
        if (held) dispatch_semaphore_signal(sessions);
        // A job given up while waiting was already finished by -cancel.
        if (session >= 0) dispatch_group_leave(job->_completion);
    } }];
    thread.stackSize = 2 * 1024 * 1024;
    thread.name = @"Berrry native command";
    [thread start];
    return job;
}
- (void)adoptWorkingDirectory:(NSString *)directory environment:(NSDictionary<NSString *, NSString *> *)environment {
    if (directory.length) self.workingDirectory = BerrryVirtualPath(directory);
    if (environment) self.environment = BerrryVirtualEnvironment(environment);
}
- (void)runEmbedded {
    int status = 130;
    BOOL entered = NO;
    if (!self.cancelled) {
        entered = pthread_chdir_np(BerrryRealPath(self.workingDirectory).fileSystemRepresentation) == 0;
        status = 126;
        if (entered) {
            NSMutableDictionary *environment = [self.environment mutableCopy];
            @synchronized (BerrryCommandJob.class) {
                environment[@"COLUMNS"] = [NSString stringWithFormat:@"%d", _columns];
                environment[@"LINES"] = environment[@"ROWS"] = [NSString stringWithFormat:@"%d", _rows];
            }
            self.environment = environment;
            @synchronized (self) { _embeddedActive = YES; }
            status = _embeddedRunner(self, _arguments, _input[1], _output[1], _errors[1]);
            // Detach while holding the same lock used by cancel. A delayed cancel
            // must never reach a different job after the agent queue advances.
            @synchronized (self) { _embeddedActive = NO; }
            pthread_fchdir_np(-1);
        }
    }
    [self closeWorkerStreams];
    self.exitStatus = self.cancelled ? 130 : status;
    self.finished = YES;
}
- (void)run:(NSString *)command directory:(NSString *)directory session:(const char *)session {
    if (self.cancelled) {
        [self closeWorkerStreams]; self.exitStatus = 130; self.finished = YES; return;
    }
    FILE *input = fdopen(_input[1], "r"), *output = fdopen(_output[1], "w"), *errors = fdopen(_errors[1], "w");
    if (!input || !output || !errors) {
        if (input) { fclose(input); _input[1] = -1; }
        if (output) { fclose(output); _output[1] = -1; }
        if (errors) { fclose(errors); _errors[1] = -1; }
        [self closeWorkerStreams]; self.exitStatus = 1; self.finished = YES; return;
    }
    setvbuf(output, NULL, _IONBF, 0); setvbuf(errors, NULL, _IONBF, 0);
    ios_switchSession(session);
    ios_setContext(_session);
    NSString *realDirectory = BerrryRealPath(directory);
    BOOL enteredDirectory = pthread_chdir_np(realDirectory.fileSystemRepresentation) == 0;
    if (enteredDirectory) ios_setDirectoryURL([NSURL fileURLWithPath:realDirectory isDirectory:YES]);
    ios_setStreams(input, output, errors);
    // Dispatch may reuse a worker thread that previously ran another session.
    // ios_system only initializes thread_context when it is NULL.
    thread_context = _session;
    joinMainThread = true;
    NSMutableDictionary *jobEnvironment = [self.environment mutableCopy];
    @synchronized (BerrryCommandJob.class) {
        jobEnvironment[@"COLUMNS"] = [NSString stringWithFormat:@"%d", _columns];
        jobEnvironment[@"LINES"] = jobEnvironment[@"ROWS"] = [NSString stringWithFormat:@"%d", _rows];
    }
    berrry_scoped_environment = environmentArray(jobEnvironment);
    @synchronized (BerrryCommandJob.class) { [runningNativeJobs setObject:self forKey:(__bridge id)(void *)_session]; }
    int status = 126;
    if (!berrry_scoped_environment) fprintf(errors, "Cannot set up the command environment\n");
    else if (enteredDirectory && _stages) {
        int counts[64] = {0};
        const char **stages[64] = {0};
        BOOL allocated = YES;
        for (NSUInteger stage = 0; stage < _stages.count; stage++) {
            counts[stage] = (int)_stages[stage].count;
            stages[stage] = calloc(counts[stage] + 1, sizeof(char *));
            if (!stages[stage]) { allocated = NO; break; }
            for (int i = 0; i < counts[stage]; i++) stages[stage][i] = _stages[stage][i].UTF8String;
        }
        status = allocated ? ios_run_pipeline((int)_stages.count, counts, stages) : 1;
        for (NSUInteger stage = 0; stage < _stages.count; stage++) free(stages[stage]);
    } else if (enteredDirectory && _arguments) {
        const char **argv = calloc(_arguments.count + 1, sizeof(char *));
        if (argv) {
            for (NSUInteger i = 0; i < _arguments.count; i++) argv[i] = _arguments[i].UTF8String;
            status = ios_run_argv((int)_arguments.count, argv);
            free(argv);
        } else status = 1;
    } else if (enteredDirectory) status = ios_system(command.UTF8String);
    else fprintf(errors, "Cannot enter working directory: %s\n", directory.UTF8String);
    if (enteredDirectory) self.workingDirectory = BerrryVirtualPath(NSFileManager.defaultManager.currentDirectoryPath);
    if (berrry_scoped_environment) self.environment = BerrryVirtualEnvironment(snapshotEnvironment()); // what `export`/`cd` left
    freeEnvironmentArray(berrry_scoped_environment);
    berrry_scoped_environment = NULL;
    @synchronized (BerrryCommandJob.class) { [runningNativeJobs removeObjectForKey:(__bridge id)(void *)_session]; }
    ios_setContext(session);
    thread_context = NULL;
    thread_stdin = thread_stdout = thread_stderr = NULL;
    pthread_fchdir_np(-1);
    fclose(input); fclose(output); fclose(errors);
    _input[1] = _output[1] = _errors[1] = -1;
    [self closeOutputControls];
    self.exitStatus = self.cancelled ? 130 : status;
    self.finished = YES;
}
// On a device the inherited HOME is the app container root, where an app
// cannot create files or directories: Claude Code failed to save its
// credentials there and Codex exited on a missing ~/.codex. Not Documents,
// which the Files app shows (credentials live under HOME).
NSString *BerrryUserHome(void) {
    static NSString *home;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        NSString *inherited = NSProcessInfo.processInfo.environment[@"HOME"] ?: NSHomeDirectory();
        // In the virtual namespace HOME is always /home/berrry (VirtualPaths.h).
        if (!BerrryVirtualPathsActive() && [NSFileManager.defaultManager isWritableFileAtPath:inherited]) { home = inherited; return; }
        NSString *support = NSSearchPathForDirectoriesInDomains(NSApplicationSupportDirectory, NSUserDomainMask, YES).firstObject;
        home = [support stringByAppendingPathComponent:@"home"];
        [NSFileManager.defaultManager createDirectoryAtPath:home withIntermediateDirectories:YES attributes:nil error:nil];
    });
    return home;
}
static NSDictionary *snapshotEnvironment(void) {
    NSMutableDictionary *result = [NSMutableDictionary dictionary];
    char **variables = environmentVariables(ios_currentPid());
    for (char **entry = variables; entry && *entry; entry++) {
        NSString *item = [NSString stringWithUTF8String:*entry];
        NSRange equals = [item rangeOfString:@"="];
        if (item && equals.location != NSNotFound)
            result[[item substringToIndex:equals.location]] = [item substringFromIndex:equals.location + 1];
    }
    return result;
}
// A thread's scoped environment: strings and array from malloc, as ios_system
// frees and reallocs them (berrry_scoped_environment.h).
static char **environmentArray(NSDictionary *environment) {
    char **values = calloc(environment.count + 1, sizeof(char *));
    if (!values) return NULL;
    size_t count = 0;
    for (NSString *key in environment) {
        values[count] = strdup([NSString stringWithFormat:@"%@=%@", key, environment[key]].UTF8String);
        if (!values[count]) { freeEnvironmentArray(values); return NULL; }
        count++;
    }
    return values;
}
static void freeEnvironmentArray(char **values) {
    if (!values) return;
    for (size_t i = 0; values[i]; i++) free(values[i]);
    free(values);
}
- (void)closeOutputControls {
    @synchronized (self) {
        if (_outputControl >= 0) close(_outputControl);
        if (_errorControl >= 0) close(_errorControl);
        _outputControl = _errorControl = -1;
    }
}
- (void)closeWorkerStreams {
    if (_input[1] >= 0) close(_input[1]);
    if (_output[1] >= 0) close(_output[1]);
    if (_errors[1] >= 0) close(_errors[1]);
    _input[1] = _output[1] = _errors[1] = -1;
    [self closeOutputControls];
}
- (NSInteger)writeInput:(NSData *)data {
    if (self.cancelled || self.finished || self.descriptorsTaken) return -1;
    ssize_t count;
    do { count = write(_input[0], data.bytes, data.length); } while (count < 0 && errno == EINTR);
    return count < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) ? 0 : count;
}
- (void)finishInput {
    @synchronized (self) {
        if (self.descriptorsTaken) shutdown(_inputControl, SHUT_RD);
        else shutdown(_input[0], SHUT_WR);
    }
}
static NSData *readStream(int fd) {
    NSMutableData *result = [NSMutableData data];
    char bytes[4096];
    while (result.length < 65536) {
        ssize_t count = read(fd, bytes, sizeof(bytes));
        if (count > 0) [result appendBytes:bytes length:count];
        else if (count < 0 && errno == EINTR) continue;
        else break;
    }
    return result;
}
- (NSData *)readOutput { return self.descriptorsTaken ? NSData.data : readStream(_output[0]); }
- (NSData *)readError { return self.descriptorsTaken ? NSData.data : readStream(_errors[0]); }
- (BOOL)takeBlockingStandardDescriptors:(int *)descriptors error:(NSError **)error {
    @synchronized (self) {
        if (!descriptors || self.descriptorsTaken) {
            if (error) *error = [NSError errorWithDomain:NSPOSIXErrorDomain code:descriptors ? EALREADY : EINVAL userInfo:nil];
            return NO;
        }
        int output = fcntl(_output[0], F_DUPFD_CLOEXEC, 3);
        int errors = output < 0 ? -1 : fcntl(_errors[0], F_DUPFD_CLOEXEC, 3);
        int clients[] = {_input[0], _output[0], _errors[0]};
        int flags[] = {fcntl(clients[0], F_GETFL), fcntl(clients[1], F_GETFL), fcntl(clients[2], F_GETFL)};
        BOOL valid = output >= 0 && errors >= 0;
        for (int i = 0; valid && i < 3; i++)
            valid = flags[i] >= 0 && fcntl(clients[i], F_SETFL, flags[i] & ~O_NONBLOCK) == 0;
        if (!valid) {
            int savedError = errno;
            for (int i = 0; i < 3; i++) if (flags[i] >= 0) fcntl(clients[i], F_SETFL, flags[i]);
            if (output >= 0) close(output);
            if (errors >= 0) close(errors);
            if (error) *error = [NSError errorWithDomain:NSPOSIXErrorDomain code:savedError userInfo:nil];
            return NO;
        }
        descriptors[0] = _input[0]; descriptors[1] = output; descriptors[2] = errors;
        _input[0] = -1; // Move the sole writer so caller close really delivers EOF.
        self.descriptorsTaken = YES;
        return YES;
    }
}
- (void)resizeColumns:(int)columns rows:(int)rows {
    BOOL changed;
    @synchronized (BerrryCommandJob.class) {
        columns = MAX(1, MIN(9999, columns)); rows = MAX(1, MIN(9999, rows));
        changed = columns != _columns || rows != _rows;
        _columns = columns; _rows = rows;
    }
    dispatch_block_t handler = changed ? self.resizeHandler : nil;
    if (handler) handler();
}
- (void)cancel {
    BOOL abandoned = NO;
    @synchronized (self) {
        self.cancelled = YES;
        // Still waiting for a free native session: finish now, the job's
        // thread sees state 2 and never runs it.
        if (!_embeddedRunner && _nativeState == 0) {
            _nativeState = 2; abandoned = YES;
            [self closeWorkerStreams]; // under the lock the waiting notice writes with
        }
        if (_embeddedActive && _embeddedCancel) _embeddedCancel();
        // Darwin can leave a large blocking write asleep after peer SHUT_RD.
        // Shut down the writing endpoint too, using owned descriptors so worker
        // cleanup cannot race descriptor reuse. No shared status flags change.
        if (_outputControl >= 0) shutdown(_outputControl, SHUT_WR);
        if (_errorControl >= 0) shutdown(_errorControl, SHUT_WR);
    }
    if (abandoned) {
        self.exitStatus = 130; self.finished = YES;
        dispatch_group_leave(_completion);
        return;
    }
    [self finishInput];
    // A producer blocked on output must also wake up. SO_NOSIGPIPE turns its
    // subsequent writes into errors instead of delivering SIGPIPE to the app.
    shutdown(_output[0], SHUT_RD); shutdown(_errors[0], SHUT_RD);
}
- (int)waitUntilFinished {
    dispatch_group_wait(_completion, DISPATCH_TIME_FOREVER);
    return self.exitStatus;
}
BOOL BerrryCommandIsCancelled(void) {
    @synchronized (BerrryCommandJob.class) { return nativeJobForContext(ios_context()).cancelled; }
}
BerrryCommandJob *BerrryCurrentCommandJob(void) {
    @synchronized (BerrryCommandJob.class) { return nativeJobForContext(ios_context()); }
}
BOOL BerrryCommandStreamIsTerminal(int stream, int fd) {
    if (stream < 0 || stream > 2 || fd < 0) return NO;
    @synchronized (BerrryCommandJob.class) {
        BerrryCommandJob *job = nativeJobForContext(ios_context());
        if (!job || (job.descriptorsTaken && !(stream == 0 && job.keepsTerminalInput))) return NO;
        int own = stream == 0 ? job->_input[1] : stream == 1 ? job->_output[1] : job->_errors[1];
        return own >= 0 && fd == own;
    }
}
__attribute__((visibility("default"), used))
int berrry_command_cancelled(void) { return BerrryCommandIsCancelled() ? 1 : 0; }
__attribute__((visibility("default"), used))
int berrry_command_size(int *columns, int *rows) {
    if (!columns || !rows) return 0;
    @synchronized (BerrryCommandJob.class) {
        BerrryCommandJob *job = nativeJobForContext(ios_context());
        if (!job) return 0;
        [job getColumns:columns rows:rows];
        return 1;
    }
}
@end

__attribute__((visibility("default"), used))
int berrry_command_relay_metered(void) {
    @synchronized (BerrryCommandJob.class) { return [nativeJobForContext(ios_context()) hasRelayMeter]; }
}
__attribute__((visibility("default"), used))
int berrry_command_relay_cancelled(void) {
    // Relay threads carry their job's context (ios-system-concurrent.patch);
    // the job stays registered until every stage and relay has been joined.
    @synchronized (BerrryCommandJob.class) {
        BerrryCommandJob *job = nativeJobForContext(ios_context());
        return !job || job.cancelled;
    }
}
__attribute__((visibility("default"), used))
int berrry_command_relay_charge(size_t bytes) {
    BerrryCommandJob *job;
    @synchronized (BerrryCommandJob.class) { job = nativeJobForContext(ios_context()); }
    return job && [job chargeRelay:bytes];
}
__attribute__((visibility("default"), used))
void berrry_command_relay_failed(void) {
    BerrryCommandJob *job;
    @synchronized (BerrryCommandJob.class) { job = nativeJobForContext(ios_context()); }
    [job cancel];
}
