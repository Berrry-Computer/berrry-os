#import "../CommandShell.h"
#import <XCTest/XCTest.h>
#import "../CommandJob.h"
#import "../CommandJS.h"
#import "../CommandProcess.h"
#import "../CommandCodex.h"
#import "../CommandClaude.h"
#import "../VirtualPaths.h"
#import <ios_system/ios_system.h>
#include <sqlite3.h>
#include <fcntl.h>
#include <sys/socket.h>
#include <unistd.h>
#include <errno.h>
#include <signal.h>
#include <locale.h>
#include <pthread.h>
#include "../../../tools/ios/dash/berrry_dash_directory.h"

extern sig_t ios_signal(int, sig_t);
extern int ios_sigaction(int, const struct sigaction *, struct sigaction *);
extern void ios_exit(int);

__attribute__((visibility("default"), used))
int berrry_delayed_child(int argc, char **argv) {
    sleep(31);
    fputs("delayed-child\n", ios_stdout());
    return 0;
}

typedef struct {
    pthread_mutex_t lock;
    size_t admitted, limit;
    BOOL rejected;
} PipelineMeter;
static int chargePipeline(void *context, size_t bytes) {
    PipelineMeter *meter = context;
    pthread_mutex_lock(&meter->lock);
    BOOL admit = !meter->rejected && bytes <= meter->limit - meter->admitted;
    if (admit) meter->admitted += bytes;
    else meter->rejected = YES;
    pthread_mutex_unlock(&meter->lock);
    return admit;
}

__attribute__((visibility("default"), used))
int berrry_pipeline_status(int argc, char **argv) {
    if (argc >= 2) {
        if (argc == 2) usleep(150000);
        FILE *marker = fopen(argv[1], "w");
        if (!marker) return 126;
        fclose(marker);
        return argc == 2 ? 9 : 0;
    }
    ios_exit(7);
    return 7;
}

// A native command fixture using the same size API as adapted BSD tools.
__attribute__((visibility("default"), used))
int berrry_size_probe(int argc, char **argv) {
    fprintf(ios_stdout(), "%s,%s\n", ios_getenv("COLUMNS"), ios_getenv("LINES"));
    fflush(ios_stdout());
    while (fgetc(ios_stdin()) != EOF) {}
    fprintf(ios_stdout(), "%s,%s\n", ios_getenv("COLUMNS"), ios_getenv("LINES"));
    return 0;
}

__attribute__((visibility("default"), used))
int berrry_cwd_probe(int argc, char **argv) {
    if (argc != 3 && argc != 4) return 2;
    if (argc == 4) {
        if (berrry_dash_chdir(argv[1]) != 0) return 20;
        char before[PATH_MAX], after[PATH_MAX];
        if (!getcwd(before, sizeof(before))) return 21;
        errno = 0;
        if (berrry_dash_chdir("missing-directory") != -1 || errno != ENOENT) return 22;
        errno = 0;
        if (berrry_dash_chdir("relative.txt") != -1 || errno != ENOTDIR) return 23;
        if (!getcwd(after, sizeof(after)) || strcmp(before, after)) return 24;
        FILE *input = tmpfile(), *output = tmpfile(), *errors = tmpfile();
        if (!input || !output || !errors) {
            if (input) fclose(input);
            if (output) fclose(output);
            if (errors) fclose(errors);
            return 25;
        }
        const char *child[] = {"cat", "relative.txt"};
        int status = ios_run_argv_nested(2, child, input, output, errors);
        fflush(output); rewind(output);
        char contents[32] = {0};
        size_t count = fread(contents, 1, sizeof(contents), output);
        fclose(input); fclose(output); fclose(errors);
        if (status || count != 11 || memcmp(contents, "thread-only", 11)) return 26;
    } else {
        ios_setDirectoryURL([NSURL fileURLWithPath:[NSString stringWithUTF8String:argv[1]] isDirectory:YES]);
    }
    FILE *relative = fopen("relative.txt", "r");
    if (!relative) return 126;
    char buffer[64]; size_t size = fread(buffer, 1, sizeof(buffer), relative);
    fclose(relative);
    fwrite(buffer, 1, size, ios_stdout()); fflush(ios_stdout());
    FILE *ready = fopen(argv[2], "w");
    if (!ready) return 1;
    fclose(ready);
    while (fgetc(ios_stdin()) != EOF) {}
    return 0;
}

__attribute__((visibility("default"), used))
int berrry_signal_probe(int argc, char **argv) {
    (void)argc; (void)argv;
    errno = 0;
    if (ios_signal(SIGPIPE, SIG_IGN) != SIG_ERR || errno != ENOTSUP) return 10;
    struct sigaction action = {0}; action.sa_handler = SIG_IGN;
    errno = 0;
    if (ios_sigaction(SIGWINCH, &action, NULL) != -1 || errno != ENOTSUP) return 11;
    if (ios_sigaction(SIGWINCH, NULL, &action) != 0) return 12;
    errno = 0;
    if (ios_killpid(ios_currentPid(), SIGINT) != -1 || errno != ENOTSUP) return 13;
    if (ios_kill() != ENOTSUP) return 14;
    fprintf(ios_stdout(), "handlers-preserved\n"); fflush(ios_stdout());
    while (fgetc(ios_stdin()) != EOF) {}
    return 0;
}

// NSString symlink resolution maps /private/var to /var on devices, while
// getcwd() reports /private/var; realpath() gives one spelling for both.
// Jobs report virtual paths (VirtualPaths.h); compare them as real ones.
static NSString *canonicalPath(NSString *path) {
    char resolved[PATH_MAX];
    path = path ? BerrryRealPath(path) : nil;
    return path && realpath(path.fileSystemRepresentation, resolved) ? @(resolved) : path;
}

@interface CommandJobTests : XCTestCase { BOOL _managedJS; }
@end
@implementation CommandJobTests
- (void)testIsolatedJSDoesNotChargeChildWaitToExecutionWatchdog {
    replaceCommand(@"berrry-delay", @"berrry_delayed_child", false);
    NSString *script = @"const r=exec(['berrry-delay']); for(let i=0;i<100000;i++){} print(r.stdout.trim());";
    BerrryCommandJob *job = BerrryStartJSCommand(@[@"js", @"-e", script], NSTemporaryDirectory(), @{}, nil);
    XCTAssertNotNil(job); if (!job) return;
    [job finishInput];
    [self pumpUntil:^BOOL { return job.finished; } timeout:40];
    XCTAssertTrue(job.finished);
    XCTAssertEqual(job.exitStatus, 0, @"%@", [[NSString alloc] initWithData:job.readError encoding:NSUTF8StringEncoding]);
    XCTAssertEqualObjects([[NSString alloc] initWithData:job.readOutput encoding:NSUTF8StringEncoding], @"delayed-child\n");
    if (!job.finished) [job cancel];
}
- (BerrryCommandJob *)startJSArguments:(NSArray *)arguments directory:(NSString *)directory environment:(NSDictionary *)environment error:(NSError **)error {
    return _managedJS ? BerrryStartJSCommand(arguments, directory, environment, error)
        : [BerrryCommandJob startArguments:arguments directory:directory environment:environment error:error];
}
- (void)testIsolatedJSRetainsChildCommandContract {
    _managedJS = YES;
    @try {
        [self testNestedNativeJSWasmAndParentState];
        [self testJSStructuredPipelineAcrossRuntimes];
        [self testNestedJSChildDirectoryAndEnvironmentOptions];
        [self testNestedJSChildOptionsRejectInvalidValues];
        [self testJSNestedPipelineCancellationAndRecovery];
        [self testNestedCancellationAndCaptureLimit];
    } @finally { _managedJS = NO; }
}
- (void)testEmbeddedAgentCanRunNativeChildWithoutBlockingCommandQueue {
    NSString *hostDirectory = NSFileManager.defaultManager.currentDirectoryPath;
    NSString *directory = canonicalPath(NSTemporaryDirectory());
    BerrryCommandJob *job = [BerrryCommandJob startEmbeddedArguments:@[@"agent", @"literal | $HOME"] directory:directory environment:@{@"TOKEN":@"job"} runner:^int(BerrryCommandJob *owner, NSArray<NSString *> *arguments, int input, int output, int errors) {
        XCTAssertEqualObjects(arguments[1], @"literal | $HOME");
        XCTAssertEqualObjects(owner.environment[@"TOKEN"], @"job");
        XCTAssertEqualObjects(owner.environment[@"COLUMNS"], @"80");
        XCTAssertEqualObjects(canonicalPath(NSFileManager.defaultManager.currentDirectoryPath), directory);
        XCTAssertGreaterThanOrEqual(pthread_get_stacksize_np(pthread_self()), (size_t)(8 * 1024 * 1024));
        const char *argv[] = {"printf", "%s", "child-result"};
        const char *env[] = {"LC_ALL=C", NULL};
        BerrryProcess child;
        int result = berrry_process_start(3, argv, env, owner.workingDirectory.fileSystemRepresentation, &child);
        XCTAssertEqual(result, 0); if (result) return result;
        close(child.input_fd);
        char bytes[64]; ssize_t count;
        while ((count = read(child.output_fd, bytes, sizeof(bytes))) > 0)
            XCTAssertEqual(write(output, bytes, count), count);
        close(child.output_fd); close(child.error_fd);
        int status = -1;
        XCTAssertEqual(berrry_process_wait(child.id, &status), 0);
        return status;
    } cancel:nil error:nil];
    XCTAssertNotNil(job); [job finishInput];
    [self pumpUntil:^BOOL { return job.finished; } timeout:5];
    XCTAssertTrue(job.finished); XCTAssertEqual(job.exitStatus, 0);
    XCTAssertEqualObjects([[NSString alloc] initWithData:job.readOutput encoding:NSUTF8StringEncoding], @"child-result");
    XCTAssertEqualObjects(NSFileManager.defaultManager.currentDirectoryPath, hostDirectory);
}
- (void)testEmbeddedAgentQueuedAndLateCancellationPreserveOwner {
    __block int firstHooks = 0, queuedHooks = 0, nextHooks = 0;
    __block BOOL queuedRan = NO;
    XCTestExpectation *started = [self expectationWithDescription:@"First agent owns runtime"];
    BerrryCommandJob *first = [BerrryCommandJob startEmbeddedArguments:@[@"agent"] directory:NSTemporaryDirectory() environment:@{} runner:^int(BerrryCommandJob *job, NSArray *args, int input, int output, int errors) {
        [started fulfill];
        while (!job.cancelled) usleep(1000);
        return 130;
    } cancel:^{ firstHooks++; } error:nil];
    [self waitForExpectations:@[started] timeout:3];
    BerrryCommandJob *queued = [BerrryCommandJob startEmbeddedArguments:@[@"agent"] directory:NSTemporaryDirectory() environment:@{} runner:^int(BerrryCommandJob *job, NSArray *args, int input, int output, int errors) {
        queuedRan = YES; return 0;
    } cancel:^{ queuedHooks++; } error:nil];
    // A different agent does not wait for this one.
    BerrryCommandJob *other = [BerrryCommandJob startEmbeddedArguments:@[@"other"] directory:NSTemporaryDirectory() environment:@{} runner:^int(BerrryCommandJob *job, NSArray *args, int input, int output, int errors) {
        return 7;
    } cancel:nil error:nil];
    [self pumpUntil:^BOOL { return other.finished; } timeout:3];
    XCTAssertTrue(other.finished); XCTAssertEqual(other.exitStatus, 7);
    // Ctrl-C on a queued run ends it without waiting for the owner.
    [queued cancel];
    [self pumpUntil:^BOOL { return queued.finished; } timeout:3];
    XCTAssertTrue(queued.finished); XCTAssertFalse(first.finished);
    XCTAssertFalse(first.cancelled); XCTAssertEqual(firstHooks, 0); XCTAssertEqual(queuedHooks, 0);
    [first cancel];
    [self pumpUntil:^BOOL { return first.finished; } timeout:3];
    XCTAssertTrue(first.finished && queued.finished);
    XCTAssertEqual(first.exitStatus, 130); XCTAssertEqual(queued.exitStatus, 130);
    XCTAssertFalse(queuedRan); XCTAssertEqual(firstHooks, 1); XCTAssertEqual(queuedHooks, 0);
    XCTestExpectation *nextStarted = [self expectationWithDescription:@"Next agent owns runtime"];
    BerrryCommandJob *next = [BerrryCommandJob startEmbeddedArguments:@[@"agent"] directory:NSTemporaryDirectory() environment:@{} runner:^int(BerrryCommandJob *job, NSArray *args, int input, int output, int errors) {
        [nextStarted fulfill];
        while (!job.cancelled) usleep(1000);
        return 130;
    } cancel:^{ nextHooks++; } error:nil];
    [self waitForExpectations:@[nextStarted] timeout:3];
    [first cancel]; [queued cancel];
    XCTAssertFalse(next.cancelled); XCTAssertEqual(nextHooks, 0); XCTAssertEqual(firstHooks, 1);
    [next cancel];
    [self pumpUntil:^BOOL { return next.finished; } timeout:3];
    XCTAssertTrue(next.finished); XCTAssertEqual(next.exitStatus, 130); XCTAssertEqual(nextHooks, 1);
}

- (void)testMeteredPipelineAccountsForEveryIntermediateStream {
    NSString *wasm = [[NSBundle bundleForClass:self.class] pathForResource:@"copy" ofType:@"wasm"];
    XCTAssertNotNil(wasm); if (!wasm) return;
    XCTestExpectation *finished = [self expectationWithDescription:@"Metered pipelines finish and release context"];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        const char *producer[] = {"js", "-e", "print('p'.repeat(65535))"};
        const char *middle[] = {"wasm3", wasm.fileSystemRepresentation};
        const char *consumer[] = {"wc", "-c"};
        const char *early[] = {"head", "-c", "1"};
        const char *loop[] = {"js", "-e", "print('ready');while(true){}"};
        const char *cat[] = {"cat"};
        const char *environment[] = {"LC_ALL=C", NULL};
        for (int scenario = 0; scenario < 4; scenario++) {
            const char *const *stages[] = {scenario == 3 ? loop : producer, middle, scenario == 3 ? cat : scenario == 2 ? early : consumer};
            const int counts[] = {3, 2, scenario == 3 ? 1 : scenario == 2 ? 3 : 2};
            PipelineMeter meter = {.lock = PTHREAD_MUTEX_INITIALIZER, .limit = scenario == 0 ? 2 * 65536 : scenario == 1 ? 65535 : SIZE_MAX};
            BerrryProcess process;
            int result = berrry_process_start_metered_pipeline(3, counts, stages, environment, NSTemporaryDirectory().fileSystemRepresentation, chargePipeline, &meter, &process);
            XCTAssertEqual(result, 0);
            if (!result) {
                close(process.input_fd);
                struct timeval timeout = {.tv_sec = 5};
                setsockopt(process.output_fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
                NSMutableData *output = [NSMutableData data];
                char buffer[4096]; ssize_t size;
                while ((size = read(process.output_fd, buffer, sizeof(buffer))) > 0) {
                    [output appendBytes:buffer length:size];
                    if (scenario == 3 && output.length >= 6) {
                        XCTAssertEqual(berrry_process_cancel(process.id), 0);
                    }
                }
                XCTAssertEqual(size, 0);
                if (size < 0) berrry_process_cancel(process.id);
                int status = -1;
                XCTAssertEqual(berrry_process_wait(process.id, &status), 0);
                XCTAssertEqual(status, scenario == 1 || scenario == 3 ? 130 : 0);
                if (scenario == 0) {
                    XCTAssertEqual(meter.admitted, 2 * 65536);
                    NSString *text = [[NSString alloc] initWithData:output encoding:NSUTF8StringEncoding];
                    XCTAssertEqualObjects([text stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet], @"65536");
                    XCTAssertFalse(meter.rejected);
                } else if (scenario == 1) {
                    XCTAssertTrue(meter.rejected);
                    XCTAssertLessThanOrEqual(meter.admitted, meter.limit);
                } else if (scenario == 2) {
                    XCTAssertEqualObjects(output, [@"p" dataUsingEncoding:NSUTF8StringEncoding]);
                    XCTAssertFalse(meter.rejected);
                } else {
                    XCTAssertEqualObjects(output, [@"ready\n" dataUsingEncoding:NSUTF8StringEncoding]);
                    XCTAssertEqual(meter.admitted, 12);
                    XCTAssertFalse(meter.rejected);
                }
                close(process.output_fd); close(process.error_fd);
            }
            // wait must join every relay before its callback context is freed.
            pthread_mutex_destroy(&meter.lock);
        }
        [finished fulfill];
    });
    [self waitForExpectations:@[finished] timeout:25];
}
- (void)testNativePrintfFormatsBytesAndKeepsHostLocale {
    NSString *hostLocale = [NSString stringWithUTF8String:setlocale(LC_ALL, NULL)];
    NSArray *cases = @[
        @[@[@"printf", @"%s:%04d:%.2f\\n", @"literal | $HOME", @"7", @"2.5"], @"literal | $HOME:0007:2.50\n"],
        @[@[@"printf", @"%s\\n", @"first", @"second"], @"first\nsecond\n"],
        @[@[@"printf", @"--", @"-%s", @"value"], @"-value"],
        @[@[@"printf", @"%b", @"before\\cafter", @"unused"], @"before"],
        @[@[@"printf", @"%2$s:%1$s", @"one", @"two"], @"two:one"],
        @[@[@"printf", @"%s", @""], @""]
    ];
    for (NSArray *item in cases) {
        BerrryCommandJob *job = [BerrryCommandJob startArguments:item[0] directory:NSTemporaryDirectory() environment:@{@"LC_ALL": @"C"} error:nil];
        XCTAssertNotNil(job); [job finishInput];
        [self pumpUntil:^BOOL { return job.finished; } timeout:3];
        XCTAssertTrue(job.finished);
        XCTAssertEqual(job.exitStatus, 0);
        XCTAssertEqualObjects([[NSString alloc] initWithData:job.readOutput encoding:NSUTF8StringEncoding], item[1]);
        XCTAssertEqual(job.readError.length, 0);
    }
    BerrryCommandJob *binary = [BerrryCommandJob startArguments:@[@"printf", @"A\\000B"] directory:NSTemporaryDirectory() environment:@{} error:nil];
    [binary finishInput];
    [self pumpUntil:^BOOL { return binary.finished; } timeout:3];
    const char bytes[] = {'A', 0, 'B'};
    XCTAssertEqualObjects(binary.readOutput, [NSData dataWithBytes:bytes length:sizeof(bytes)]);
    XCTAssertEqual(binary.exitStatus, 0);
    BerrryCommandJob *invalid = [BerrryCommandJob startArguments:@[@"printf", @"%Q"] directory:NSTemporaryDirectory() environment:@{@"LC_NUMERIC": @"C"} error:nil];
    [invalid finishInput];
    [self pumpUntil:^BOOL { return invalid.finished; } timeout:3];
    XCTAssertEqual(invalid.exitStatus, 1);
    XCTAssertTrue(invalid.readError.length > 0);
    BerrryCommandJob *pipeline = [BerrryCommandJob startPipeline:@[@[@"printf", @"%d", @"11"], @[@"printf", @"%04d", @"7"]] directory:NSTemporaryDirectory() environment:@{@"LANG": @"C", @"LC_CTYPE": @"C", @"LC_NUMERIC": @"C"} error:nil];
    [pipeline finishInput];
    [self pumpUntil:^BOOL { return pipeline.finished; } timeout:3];
    XCTAssertEqual(pipeline.exitStatus, 0);
    XCTAssertEqualObjects([[NSString alloc] initWithData:pipeline.readOutput encoding:NSUTF8StringEncoding], @"0007");
    XCTAssertEqualObjects([NSString stringWithUTF8String:setlocale(LC_ALL, NULL)], hostLocale);
}
- (void)testJavaScriptLocalModules {
    NSString *directory = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    XCTAssertTrue([NSFileManager.defaultManager createDirectoryAtPath:[directory stringByAppendingPathComponent:@"lib"] withIntermediateDirectories:YES attributes:nil error:nil]);
    NSDictionary *files = @{
        @"lib/value.js":@"globalThis.loads=(globalThis.loads||0)+1; export const value='café'; export const url=import.meta.url;",
        @"main.mjs":@"import {value,url} from './lib/value.js'; import {value as again} from './lib/../lib/value.js'; const dynamic=await import('./lib/value.js'); print(JSON.stringify({value,again,dynamic:dynamic.value,loads,url,main:import.meta.url,arg:args[0]}));",
        @"bad.mjs":@"import 'node:fs';",
        @"rejected.mjs":@"await Promise.reject(Error('module rejected'));",
        @"pending.mjs":@"await new Promise(()=>{});",
        @"missing.mjs":@"import './absent.js';"
    };
    for (NSString *name in files) XCTAssertTrue([files[name] writeToFile:[directory stringByAppendingPathComponent:name] atomically:YES encoding:NSUTF8StringEncoding error:nil]);
    XCTAssertTrue([files[@"main.mjs"] writeToFile:[directory stringByAppendingPathComponent:@"main.js"] atomically:YES encoding:NSUTF8StringEncoding error:nil]);
    for (int managed = 0; managed < 2; managed++) {
        for (NSString *name in @[@"main.mjs", @"bad.mjs", @"missing.mjs", @"rejected.mjs", @"pending.mjs"]) {
            NSString *entry = managed && [name isEqual:@"main.mjs"] ? @"main.js" : name;
            NSArray *arguments = managed ? @[@"js",@"--module",entry,@"literal argument"] : @[@"js",name,@"literal argument"];
            BerrryCommandJob *job = managed ? BerrryStartJSCommand(arguments,directory,@{},nil)
                : [BerrryCommandJob startArguments:arguments directory:directory environment:@{} error:nil];
            XCTAssertNotNil(job); if (!job) continue;
            [job finishInput]; [self pumpUntil:^BOOL { return job.finished; } timeout:5];
            XCTAssertTrue(job.finished);
            if ([name isEqual:@"main.mjs"]) {
                XCTAssertEqual(job.exitStatus, 0, @"%@", [[NSString alloc] initWithData:job.readError encoding:NSUTF8StringEncoding]);
                NSDictionary *r = [NSJSONSerialization JSONObjectWithData:job.readOutput options:0 error:nil];
                XCTAssertEqualObjects(r[@"value"], @"café"); XCTAssertEqualObjects(r[@"again"], @"café");
                XCTAssertEqualObjects(r[@"dynamic"], @"café"); XCTAssertEqualObjects(r[@"loads"], @1);
                XCTAssertEqualObjects(r[@"arg"], @"literal argument");
                XCTAssertTrue([r[@"url"] hasSuffix:@"/lib/value.js"]);
                XCTAssertTrue([r[@"main"] hasSuffix:entry]);
            } else { XCTAssertNotEqual(job.exitStatus, 0); XCTAssertGreaterThan(job.readError.length, 0u); }
        }
    }
    [NSFileManager.defaultManager removeItemAtPath:directory error:nil];
}
- (void)testProcessBridgeInitialSize {
    XCTestExpectation *finished = [self expectationWithDescription:@"Sized C bridge jobs finish"];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        const char *environment[] = {NULL};
        const char *producer[] = {"js", "-e", "const s=terminalSize();print(s.columns+','+s.rows)"};
        const char *consumer[] = {"cat"};
        const char *const *stages[] = {producer, consumer};
        const int counts[] = {3, 1};
        for (int pipeline = 0; pipeline < 2; pipeline++) {
            BerrryProcess process;
            int result = pipeline
                ? berrry_process_start_pipeline_with_size(2, counts, stages, environment, NSTemporaryDirectory().fileSystemRepresentation, NULL, NULL, 113, 42, &process)
                : berrry_process_start_with_size(3, producer, environment, NSTemporaryDirectory().fileSystemRepresentation, 113, 42, &process);
            XCTAssertEqual(result, 0); if (result) continue;
            close(process.input_fd);
            struct timeval timeout = {.tv_sec = 5};
            setsockopt(process.output_fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
            NSMutableData *output = [NSMutableData data];
            char bytes[128]; ssize_t amount;
            while ((amount = read(process.output_fd, bytes, sizeof(bytes))) > 0) [output appendBytes:bytes length:amount];
            XCTAssertEqual(amount, 0);
            if (amount < 0) berrry_process_cancel(process.id);
            int status = -1;
            XCTAssertEqual(berrry_process_wait(process.id, &status), 0);
            XCTAssertEqual(status, 0);
            XCTAssertEqualObjects([[NSString alloc] initWithData:output encoding:NSUTF8StringEncoding], @"113,42\n");
            close(process.output_fd); close(process.error_fd);
        }
        [finished fulfill];
    });
    [self waitForExpectations:@[finished] timeout:15];
}
- (void)testProcessBridgeInheritsLiveSize {
    XCTestExpectation *finished = [self expectationWithDescription:@"Sized C bridge jobs finish"];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        const char *environment[] = {NULL};
        const char *producer[] = {"js", "-e", "print('ready');readStdin();const s=terminalSize();print(s.columns+','+s.rows)"};
        const char *consumer[] = {"cat"};
        const char *const *stages[] = {producer, consumer};
        const int counts[] = {3, 1};
        for (int pipeline = 0; pipeline < 2; pipeline++) {
            BerrryProcess process;
            int result = pipeline
                ? berrry_process_start_pipeline_with_size(2, counts, stages, environment, NSTemporaryDirectory().fileSystemRepresentation, NULL, NULL, 113, 42, &process)
                : berrry_process_start_with_size(3, producer, environment, NSTemporaryDirectory().fileSystemRepresentation, 113, 42, &process);
            XCTAssertEqual(result, 0); if (result) continue;
            BerrryCommandJob *parent = [BerrryCommandJob new];
            [parent resizeColumns:113 rows:42];
            XCTAssertEqual(BerrryProcessInheritTerminalSize(process.id, parent), 0);
            struct timeval readyTimeout = {.tv_sec = 5};
            setsockopt(process.output_fd, SOL_SOCKET, SO_RCVTIMEO, &readyTimeout, sizeof(readyTimeout));
            char ready[6]; size_t received = 0;
            while (received < sizeof(ready)) {
                ssize_t n = read(process.output_fd, ready + received, sizeof(ready) - received);
                if (n <= 0) break;
                received += n;
            }
            XCTAssertEqual(received, sizeof(ready));
            if (received == sizeof(ready)) XCTAssertEqual(memcmp(ready, "ready\n", sizeof(ready)), 0);
            [parent resizeColumns:137 rows:51];
            close(process.input_fd);
            struct timeval timeout = {.tv_sec = 5};
            setsockopt(process.output_fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
            NSMutableData *output = [NSMutableData data];
            char bytes[128]; ssize_t amount;
            while ((amount = read(process.output_fd, bytes, sizeof(bytes))) > 0) [output appendBytes:bytes length:amount];
            XCTAssertEqual(amount, 0);
            if (amount < 0) berrry_process_cancel(process.id);
            int status = -1;
            XCTAssertEqual(berrry_process_wait(process.id, &status), 0);
            XCTAssertEqual(status, 0);
            XCTAssertEqualObjects([[NSString alloc] initWithData:output encoding:NSUTF8StringEncoding], @"137,51\n");
            close(process.output_fd); close(process.error_fd);
            XCTAssertEqual(BerrryProcessInheritTerminalSize(process.id, parent), ESRCH);
            BerrryCommandJob *descendant = [BerrryCommandJob new];
            XCTAssertTrue([descendant inheritTerminalSizeFrom:parent]);
            XCTAssertFalse([parent inheritTerminalSizeFrom:descendant]);
            XCTAssertTrue([descendant inheritTerminalSizeFrom:nil]);
            int columns, rows; [descendant getColumns:&columns rows:&rows];
            XCTAssertEqual(columns, 137); XCTAssertEqual(rows, 51);
        }
        [finished fulfill];
    });
    [self waitForExpectations:@[finished] timeout:15];
}
- (void)testProcessBridgeRunsAndCancelsWholePipeline {
    NSString *wasm = [[NSBundle bundleForClass:self.class] pathForResource:@"copy" ofType:@"wasm"];
    XCTAssertNotNil(wasm); if (!wasm) return;
    XCTestExpectation *finished = [self expectationWithDescription:@"C pipeline bridge completes"];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        char argument[] = "literal | $HOME ; > *";
        char environmentEntry[] = "PIPELINE_VALUE=original";
        const char *environment[] = {environmentEntry, NULL};
        const char *producer[] = {"js", "-e", "print(args[0]);print(args[1]);print(env.PIPELINE_VALUE);print('p'.repeat(1024*1024))", argument, ""};
        const char *copy[] = {"wasm3", wasm.fileSystemRepresentation};
        const char *consumer[] = {"cat"};
        const char *const *stages[] = {producer, copy, consumer};
        const int counts[] = {5, 2, 1};
        BerrryProcess process;
        int result = berrry_process_start_pipeline(3, counts, stages, environment, NSTemporaryDirectory().fileSystemRepresentation, &process);
        XCTAssertEqual(result, 0);
        if (!result) {
            // All caller-owned strings/arrays may change immediately on return.
            argument[0] = 'X'; environmentEntry[15] = 'X'; stages[0] = consumer;
            close(process.input_fd);
            struct timeval timeout = {.tv_sec = 5};
            setsockopt(process.output_fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
            NSMutableData *output = [NSMutableData data];
            char bytes[8192]; ssize_t size;
            while ((size = read(process.output_fd, bytes, sizeof(bytes))) > 0) [output appendBytes:bytes length:size];
            XCTAssertEqual(size, 0);
            if (size < 0) berrry_process_cancel(process.id);
            int status = -1;
            XCTAssertEqual(berrry_process_wait(process.id, &status), 0);
            XCTAssertEqual(status, 0);
            NSMutableData *expected = [[@"literal | $HOME ; > *\n\noriginal\n" dataUsingEncoding:NSUTF8StringEncoding] mutableCopy];
            NSMutableData *payload = [NSMutableData dataWithLength:1024 * 1024];
            memset(payload.mutableBytes, 'p', payload.length);
            [expected appendData:payload]; [expected appendBytes:"\n" length:1];
            XCTAssertEqualObjects(output, expected);
            XCTAssertEqual(read(process.error_fd, bytes, sizeof(bytes)), 0);
            close(process.output_fd); close(process.error_fd);
            XCTAssertEqual(berrry_process_wait(process.id, &status), ESRCH);
        }
        const char *loop[] = {"js", "-e", "print('ready');while(true){}"};
        const char *const *blocked[] = {loop, consumer};
        const int blockedCounts[] = {3, 1};
        result = berrry_process_start_pipeline(2, blockedCounts, blocked, environment, NSTemporaryDirectory().fileSystemRepresentation, &process);
        XCTAssertEqual(result, 0);
        if (!result) {
            close(process.input_fd);
            struct timeval timeout = {.tv_sec = 5};
            setsockopt(process.output_fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
            char ready[6] = {0};
            size_t received = 0;
            while (received < sizeof(ready)) {
                ssize_t size = read(process.output_fd, ready + received, sizeof(ready) - received);
                if (size < 0 && errno == EINTR) continue;
                if (size <= 0) break;
                received += size;
            }
            XCTAssertEqual(received, sizeof(ready));
            XCTAssertEqual(memcmp(ready, "ready\n", 6), 0);
            XCTAssertEqual(berrry_process_cancel(process.id), 0);
            int status = -1;
            XCTAssertEqual(berrry_process_wait(process.id, &status), 0);
            XCTAssertEqual(status, 130);
            close(process.output_fd); close(process.error_fd);
            XCTAssertEqual(berrry_process_cancel(process.id), ESRCH);
        }
        XCTAssertEqual(berrry_process_start_pipeline(0, counts, stages, environment, NSTemporaryDirectory().fileSystemRepresentation, &process), EINVAL);
        XCTAssertEqual(process.id, 0);
        XCTAssertEqual(process.input_fd, -1);
        const int emptyStage[] = {0};
        XCTAssertEqual(berrry_process_start_pipeline(1, emptyStage, stages, environment, NSTemporaryDirectory().fileSystemRepresentation, &process), EINVAL);
        [finished fulfill];
    });
    [self waitForExpectations:@[finished] timeout:25];
}
- (void)testStructuredPipelineJoinsMiddleStageAndUsesLastStatus {
    replaceCommand(@"berrry-pipeline-status", @"berrry_pipeline_status", true);
    NSString *marker = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    NSString *producer = [marker stringByAppendingString:@".producer"];
    BerrryCommandJob *job = [BerrryCommandJob startPipeline:@[@[@"berrry-pipeline-status", producer, @"producer"], @[@"berrry-pipeline-status", marker], @[@"berrry-pipeline-status"]] directory:NSTemporaryDirectory() environment:@{} error:nil];
    XCTAssertNotNil(job); if (!job) return;
    [job finishInput];
    [self pumpUntil:^BOOL { return job.finished; } timeout:4];
    XCTAssertTrue(job.finished);
    XCTAssertEqual(job.exitStatus, 7);
    XCTAssertTrue([NSFileManager.defaultManager fileExistsAtPath:marker]);
    XCTAssertTrue([NSFileManager.defaultManager fileExistsAtPath:producer]);
    [NSFileManager.defaultManager removeItemAtPath:marker error:nil];
    [NSFileManager.defaultManager removeItemAtPath:producer error:nil];
    BerrryCommandJob *missing = [BerrryCommandJob startPipeline:@[@[@"echo", @"unused"], @[@"berrry-no-such-command"], @[@"cat"]] directory:NSTemporaryDirectory() environment:@{} error:nil];
    [missing finishInput];
    [self pumpUntil:^BOOL { return missing.finished; } timeout:3];
    XCTAssertTrue(missing.finished);
    XCTAssertEqual(missing.exitStatus, 127);
    XCTAssertEqual(missing.readOutput.length, 0);
    XCTAssertTrue([[[NSString alloc] initWithData:missing.readError encoding:NSUTF8StringEncoding] containsString:@"command not found"]);
}
- (void)testStructuredPipelineStreamsAcrossBackends {
    NSString *wasm = [[NSBundle bundleForClass:self.class] pathForResource:@"copy" ofType:@"wasm"];
    XCTAssertNotNil(wasm); if (!wasm) return;
    NSString *literal = @"literal | $HOME ' \" ; > *";
    NSArray *stages = @[@[@"cat"], @[@"wasm3", wasm], @[@"js", @"-e", @"print(readStdin());print(args[0]);print(args[1])", literal, @""]];
    BerrryCommandJob *job = [BerrryCommandJob startPipeline:stages directory:NSTemporaryDirectory() environment:@{} error:nil];
    XCTAssertNotNil(job); if (!job) return;
    NSMutableData *payload = [NSMutableData dataWithLength:1024 * 1024];
    memset(payload.mutableBytes, 'p', payload.length);
    NSMutableData *output = [NSMutableData data], *errors = [NSMutableData data];
    NSUInteger offset = 0; BOOL inputClosed = NO;
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:10];
    while (!job.finished && deadline.timeIntervalSinceNow > 0) {
        if (offset < payload.length) {
            NSUInteger size = MIN((NSUInteger)8192, payload.length - offset);
            NSInteger written = [job writeInput:[payload subdataWithRange:NSMakeRange(offset, size)]];
            if (written > 0) offset += written;
        } else if (!inputClosed) { [job finishInput]; inputClosed = YES; }
        [output appendData:job.readOutput]; [errors appendData:job.readError];
        [NSThread sleepForTimeInterval:0.001];
    }
    XCTAssertTrue(job.finished); if (!job.finished) [job cancel];
    [output appendData:job.readOutput]; [errors appendData:job.readError];
    XCTAssertEqual(offset, payload.length);
    XCTAssertEqual(job.exitStatus, 0);
    NSMutableData *expected = [payload mutableCopy];
    [expected appendData:[[NSString stringWithFormat:@"\n%@\n\n", literal] dataUsingEncoding:NSUTF8StringEncoding]];
    XCTAssertEqualObjects(output, expected);
    XCTAssertEqual(errors.length, 0);
    XCTAssertNil([BerrryCommandJob startPipeline:@[] directory:NSTemporaryDirectory() environment:@{} error:nil]);
    XCTAssertNil([BerrryCommandJob startPipeline:@[@[@"echo | cat"]] directory:NSTemporaryDirectory() environment:@{} error:nil]);
}
- (void)testBinaryJSStreamsBeyondWholeInputLimit {
    NSString *wasm = [[NSBundle bundleForClass:self.class] pathForResource:@"copy" ofType:@"wasm"];
    XCTAssertNotNil(wasm); if (!wasm) return;
    NSString *script = @"writeStdout(new ArrayBuffer(0));let b;while((b=readStdinChunk(4093))!==null)writeStdout(b);writeStderr(new Uint8Array([0,255]).buffer);";
    NSMutableData *payload = [NSMutableData dataWithLength:17 * 1024 * 1024 + 13];
    for (NSUInteger i = 0; i < payload.length; i++) ((uint8_t *)payload.mutableBytes)[i] = i % 256;
    for (NSNumber *isolated in @[@NO, @YES]) {
        BerrryCommandJob *job = isolated.boolValue
            ? BerrryStartJSCommand(@[@"js", @"-e", script], NSTemporaryDirectory(), @{}, nil)
            : [BerrryCommandJob startPipeline:@[@[@"cat"], @[@"js", @"-e", script], @[@"wasm3", wasm], @[@"cat"]] directory:NSTemporaryDirectory() environment:@{} error:nil];
        XCTAssertNotNil(job); if (!job) continue;
        NSMutableData *output = [NSMutableData data], *errors = [NSMutableData data];
        NSUInteger offset = 0; BOOL closed = NO;
        NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:120];
        while (!job.finished && deadline.timeIntervalSinceNow > 0) {
            @autoreleasepool {
                if (offset < payload.length) {
                    NSInteger count = [job writeInput:[payload subdataWithRange:NSMakeRange(offset, MIN((NSUInteger)65536, payload.length - offset))]];
                    if (count > 0) offset += count;
                } else if (!closed) { [job finishInput]; closed = YES; }
                [output appendData:job.readOutput]; [errors appendData:job.readError];
                [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.001]];
            }
        }
        XCTAssertTrue(job.finished); if (!job.finished) {
            [job cancel];
            [self pumpUntil:^BOOL { return job.finished; } timeout:3];
        }
        NSData *remaining;
        while ((remaining = job.readOutput).length) [output appendData:remaining];
        while ((remaining = job.readError).length) [errors appendData:remaining];
        XCTAssertEqual(offset, payload.length);
        XCTAssertEqual(job.exitStatus, 0);
        XCTAssertEqualObjects(output, payload);
        const uint8_t expected[] = {0, 255};
        XCTAssertEqualObjects(errors, [NSData dataWithBytes:expected length:2]);
    }
}
- (void)testJSExplicitExitStatus {
    NSString *script = @"const r=exec(['js','-e',\"setExitStatus(7);print('before');Promise.resolve().then(()=>print('after'))\"]);"
        "if(r.status!==7||r.stdout!=='before\\nafter\\n'||r.stderr)throw Error('child status or drain');"
        "const p=execPipeline([['echo','input'],['js','-e',\"readStdin();setExitStatus(23)\"]]);if(p.status!==23)throw Error('pipeline status');"
        "for(const source of ['setExitStatus(0);throw Error(\"sync\")','setExitStatus(0);Promise.reject(\"async\")']){if(exec(['js','-e',source]).status!==1)throw Error('failure hidden')}"
        "for(const v of [undefined,null,'7',{},true]){let ok=false;try{setExitStatus(v)}catch(e){ok=e instanceof TypeError}if(!ok)throw Error('type')}"
        "for(const v of [-1,256,1.5,NaN,Infinity]){let ok=false;try{setExitStatus(v)}catch(e){ok=e instanceof RangeError}if(!ok)throw Error('range')}"
        "setExitStatus(255);setExitStatus(0);Promise.resolve().then(()=>setExitStatus(42));print('status-ok');";
    for (NSNumber *isolated in @[@NO,@YES]) {
        _managedJS = isolated.boolValue;
        @try {
            BerrryCommandJob *job = [self startJSArguments:@[@"js",@"-e",script] directory:NSTemporaryDirectory() environment:@{} error:nil];
            XCTAssertNotNil(job); if (!job) continue;
            [job finishInput];
            [self pumpUntil:^BOOL { return job.finished; } timeout:10];
            XCTAssertTrue(job.finished); if (!job.finished) [job cancel];
            XCTAssertEqual(job.exitStatus,42,@"%@",[[NSString alloc] initWithData:job.readError encoding:NSUTF8StringEncoding]);
            XCTAssertEqualObjects([[NSString alloc] initWithData:job.readOutput encoding:NSUTF8StringEncoding],@"status-ok\n");
        } @finally { _managedJS = NO; }
    }
}

- (void)testJSPromiseFailureStatus {
    NSArray *cases = @[
        @[@"Promise.reject(Error('unhandled-marker'))", @1, @"unhandled-marker"],
        @[@"(async()=>{throw Error('async-marker')})()", @1, @"async-marker"],
        @[@"Promise.resolve().then(()=>{throw Error('chain-marker')})", @1, @"chain-marker"],
        @[@"Promise.reject(Error('caught')).catch(()=>print('handled'))", @0, @""],
        @[@"const p=Promise.reject('late');Promise.resolve().then(()=>p.catch(()=>{}))", @0, @""],
        @[@"const p=Promise.reject('remaining-marker');Promise.reject('caught').catch(()=>{})", @1, @"remaining-marker"],
        @[@"Promise.reject({toString(){throw Error('formatting')}})", @1, @"Unhandled promise rejection"],
        @[@"print('recovery')", @0, @""]
    ];
    for (NSNumber *isolated in @[@NO, @YES]) {
        _managedJS = isolated.boolValue;
        @try {
            for (NSArray *item in cases) {
                BerrryCommandJob *job = [self startJSArguments:@[@"js", @"-e", item[0]] directory:NSTemporaryDirectory() environment:@{} error:nil];
                XCTAssertNotNil(job); if (!job) continue;
                [job finishInput];
                [self pumpUntil:^BOOL { return job.finished; } timeout:5];
                XCTAssertTrue(job.finished); if (!job.finished) [job cancel];
                XCTAssertEqual(job.exitStatus, [item[1] intValue], @"%@", item[0]);
                NSString *errors = [[NSString alloc] initWithData:job.readError encoding:NSUTF8StringEncoding];
                if ([item[2] length]) XCTAssertTrue([errors containsString:item[2]], @"%@", errors);
                else XCTAssertEqualObjects(errors, @"");
            }
        } @finally { _managedJS = NO; }
    }
}

- (void)testJSChildBinaryInputAndCapture {
    NSString *wasm = [[NSBundle bundleForClass:self.class] pathForResource:@"copy" ofType:@"wasm"];
    XCTAssertNotNil(wasm); if (!wasm) return;
    NSString *script = @"const input=new Uint8Array(513);for(let i=0;i<input.length;i++)input[i]=i%256;"
        "function check(r){if(r.status!==0||r.truncated||!(r.stdout instanceof ArrayBuffer)||!(r.stderr instanceof ArrayBuffer))throw Error('contract');const b=new Uint8Array(r.stdout);if(b.length!==input.length||b.some((v,i)=>v!==input[i]))throw Error('bytes')}"
        "check(exec(['cat'],input.buffer,{encoding:'buffer'}));"
        "check(execPipeline([['cat'],['wasm3',args[0]],['cat']],input.buffer,{encoding:'buffer'}));"
        "let r=exec(['js','-e','writeStdout(new Uint8Array([0,255,128]).buffer);writeStderr(new Uint8Array([254,0,129]).buffer)'],undefined,{encoding:'buffer'});"
        "if(String(new Uint8Array(r.stdout))!=='0,255,128'||String(new Uint8Array(r.stderr))!=='254,0,129')throw Error('streams');"
        "r=exec(['cat'],new ArrayBuffer(0),{encoding:'buffer'});if(r.stdout.byteLength||r.stderr.byteLength)throw Error('empty');"
        "r=exec(['cat'],('A'+String.fromCharCode(0)+'é'),{encoding:'buffer'});if(String(new Uint8Array(r.stdout))!=='65,0,195,169')throw Error('string stdin');"
        "if(exec(['cat'],'legacy').stdout!=='legacy'||exec(['cat'],'text',{encoding:'utf8'}).stdout!=='text')throw Error('text compatibility');"
        "for(const encoding of ['utf16',('buffer'+String.fromCharCode(0)),null,1,{}]){let caught=false;try{exec(['cat'],'',{encoding})}catch(e){caught=e instanceof TypeError}if(!caught)throw Error('encoding accepted')}"
        "for(const input of [null,{},new Uint8Array(1)]){let caught=false;try{exec(['cat'],input,{encoding:'buffer'})}catch(e){caught=e instanceof TypeError}if(!caught)throw Error('input accepted')}"
        "let caught=false;try{exec(['cat'],new ArrayBuffer(16777217),{encoding:'buffer'})}catch(e){caught=e instanceof RangeError}if(!caught)throw Error('stdin limit');"
        "r=exec(['js','-e','writeStdout(new Uint8Array(1048577).fill(255).buffer);writeStderr(new Uint8Array([0,128]).buffer)'],undefined,{encoding:'buffer'});"
        "if(r.status||!r.truncated||r.stdout.byteLength!==1048576||new Uint8Array(r.stdout).some(v=>v!==255)||String(new Uint8Array(r.stderr))!=='0,128')throw Error('capture limit');"
        "print('binary-child-ok');";
    for (NSNumber *isolated in @[@NO,@YES]) {
        _managedJS = isolated.boolValue;
        @try {
            BerrryCommandJob *job = [self startJSArguments:@[@"js",@"-e",script,wasm] directory:NSTemporaryDirectory() environment:@{} error:nil];
            XCTAssertNotNil(job); if (!job) continue;
            [job finishInput];
            [self pumpUntil:^BOOL { return job.finished; } timeout:20];
            XCTAssertTrue(job.finished); if (!job.finished) [job cancel];
            XCTAssertEqual(job.exitStatus,0,@"%@",[[NSString alloc] initWithData:job.readError encoding:NSUTF8StringEncoding]);
            XCTAssertEqualObjects([[NSString alloc] initWithData:job.readOutput encoding:NSUTF8StringEncoding],@"binary-child-ok\n");
        } @finally { _managedJS = NO; }
    }
}

- (void)testBinaryJSStreamValidationAndCancellation {
    for (NSNumber *isolated in @[@NO, @YES]) {
        _managedJS = isolated.boolValue;
        @try {
            NSString *validation = @"for(const n of [0,-1,1.5,NaN,Infinity,1048577]){let caught=false;try{readStdinChunk(n)}catch(e){caught=e instanceof RangeError}if(!caught)throw Error('size accepted')}"
                "for(const f of [writeStdout,writeStderr]){for(const v of [undefined,'text',new Uint8Array(1)]){let caught=false;try{f(v)}catch(e){caught=e instanceof TypeError}if(!caught)throw Error('type accepted')}if(f(new ArrayBuffer(0))!==0)throw Error('empty write')}"
                "if(readStdinChunk()!==null)throw Error('EOF');print('validated')";
            BerrryCommandJob *job = [self startJSArguments:@[@"js", @"-e", validation] directory:NSTemporaryDirectory() environment:@{} error:nil];
            XCTAssertNotNil(job); if (!job) continue;
            [job finishInput];
            [self pumpUntil:^BOOL { return job.finished; } timeout:5];
            XCTAssertEqual(job.exitStatus, 0);
            XCTAssertEqualObjects([[NSString alloc] initWithData:job.readOutput encoding:NSUTF8StringEncoding], @"validated\n");
            XCTAssertEqual(job.readError.length, 0u);
            BerrryCommandJob *blocked = [self startJSArguments:@[@"js", @"-e", @"print('ready');writeStdout(readStdinChunk());readStdinChunk()"] directory:NSTemporaryDirectory() environment:@{} error:nil];
            XCTAssertNotNil(blocked); if (!blocked) continue;
            NSMutableData *output = [NSMutableData data];
            [self pumpUntil:^BOOL { [output appendData:blocked.readOutput]; return output.length > 0; } timeout:5];
            XCTAssertEqual([blocked writeInput:[@"X" dataUsingEncoding:NSUTF8StringEncoding]], 1);
            [output setLength:0];
            [self pumpUntil:^BOOL { [output appendData:blocked.readOutput]; return output.length > 0; } timeout:5];
            XCTAssertEqualObjects(output, [@"X" dataUsingEncoding:NSUTF8StringEncoding]);
            [blocked cancel];
            [self pumpUntil:^BOOL { return blocked.finished; } timeout:3];
            XCTAssertEqual(blocked.exitStatus, 130);
            for (NSString *writeFunction in @[@"writeStdout", @"writeStderr"]) {
                NSString *script = [NSString stringWithFormat:@"print('ready');const b=new ArrayBuffer(1048576);while(true)%@(b)", writeFunction];
                BerrryCommandJob *writer = [self startJSArguments:@[@"js", @"-e", script] directory:NSTemporaryDirectory() environment:@{} error:nil];
                XCTAssertNotNil(writer); if (!writer) continue;
                [output setLength:0];
                [self pumpUntil:^BOOL { [output appendData:writer.readOutput]; return output.length > 0; } timeout:5];
                [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.1]];
                XCTAssertFalse(writer.finished);
                [writer cancel];
                [self pumpUntil:^BOOL { return writer.finished; } timeout:3];
                XCTAssertEqual(writer.exitStatus, 130);
            }
            BerrryCommandJob *next = [self startJSArguments:@[@"js", @"-e", @"writeStdout(new Uint8Array([0,255]).buffer)"] directory:NSTemporaryDirectory() environment:@{} error:nil];
            [next finishInput];
            [self pumpUntil:^BOOL { return next.finished; } timeout:5];
            XCTAssertEqual(next.exitStatus, 0);
            const uint8_t expected[] = {0, 255};
            XCTAssertEqualObjects(next.readOutput, [NSData dataWithBytes:expected length:2]);
        } @finally { _managedJS = NO; }
    }
}
- (void)testStructuredPipelineCancellationAndRecovery {
    BerrryCommandJob *job = [BerrryCommandJob startPipeline:@[@[@"js", @"-e", @"print('pipeline-ready');while(true){}"], @[@"cat"]] directory:NSTemporaryDirectory() environment:@{} error:nil];
    XCTAssertNotNil(job); if (!job) return;
    [job finishInput];
    NSMutableData *output = [NSMutableData data];
    [self pumpUntil:^BOOL { [output appendData:job.readOutput]; return output.length > 0; } timeout:5];
    XCTAssertEqualObjects([[NSString alloc] initWithData:output encoding:NSUTF8StringEncoding], @"pipeline-ready\n");
    [job cancel];
    [self pumpUntil:^BOOL { return job.finished; } timeout:3];
    XCTAssertTrue(job.finished);
    XCTAssertEqual(job.exitStatus, 130);
    BerrryCommandJob *next = [BerrryCommandJob startPipeline:@[@[@"echo", @"recovered"], @[@"cat"]] directory:NSTemporaryDirectory() environment:@{} error:nil];
    [next finishInput];
    [self pumpUntil:^BOOL { return next.finished; } timeout:3];
    XCTAssertTrue(next.finished);
    XCTAssertEqualObjects([[NSString alloc] initWithData:next.readOutput encoding:NSUTF8StringEncoding], @"recovered\n");
}
- (void)testCommandsPreserveHostSignalHandlers {
    const int signals[] = {SIGSEGV, SIGBUS, SIGPIPE, SIGWINCH, SIGINT};
    struct sigaction original[5];
    for (int i = 0; i < 5; i++) XCTAssertEqual(sigaction(signals[i], NULL, &original[i]), 0);
    replaceCommand(@"berrry-signal-probe", @"berrry_signal_probe", true);
    BerrryCommandJob *job = [BerrryCommandJob startArguments:@[@"berrry-signal-probe"] directory:NSTemporaryDirectory() environment:@{} error:nil];
    XCTAssertNotNil(job); if (!job) return;
    NSMutableData *output = [NSMutableData data];
    [self pumpUntil:^BOOL { [output appendData:job.readOutput]; return output.length > 0 || job.finished; } timeout:3];
    XCTAssertEqualObjects([[NSString alloc] initWithData:output encoding:NSUTF8StringEncoding], @"handlers-preserved\n");
    XCTAssertFalse(job.finished);
    for (int phase = 0; phase < 3; phase++) {
        for (int i = 0; i < 5; i++) {
            struct sigaction current;
            XCTAssertEqual(sigaction(signals[i], NULL, &current), 0);
            XCTAssertTrue(current.sa_handler == original[i].sa_handler, @"Signal %d phase %d", signals[i], phase);
            XCTAssertEqual(current.sa_flags, original[i].sa_flags);
            for (int signal = 1; signal < NSIG; signal++)
                XCTAssertEqual(sigismember(&current.sa_mask, signal), sigismember(&original[i].sa_mask, signal));
        }
        if (phase == 0) {
            [job cancel];
            [self pumpUntil:^BOOL { return job.finished; } timeout:3];
            XCTAssertEqual(job.exitStatus, 130);
        } else if (phase == 1) {
            BerrryCommandJob *sort = [BerrryCommandJob startArguments:@[@"sort"] directory:NSTemporaryDirectory() environment:@{} error:nil];
            XCTAssertNotNil(sort);
            XCTAssertEqual([sort writeInput:[@"b\na\n" dataUsingEncoding:NSUTF8StringEncoding]], 4);
            [sort finishInput];
            [self pumpUntil:^BOOL { return sort.finished; } timeout:3];
            XCTAssertEqual(sort.exitStatus, 0);
            XCTAssertEqualObjects([[NSString alloc] initWithData:sort.readOutput encoding:NSUTF8StringEncoding], @"a\nb\n");
            XCTAssertEqual(sort.readError.length, 0);
        }
    }
}
- (void)testFileTraversalKeepsHostDirectory {
    NSString *original = NSFileManager.defaultManager.currentDirectoryPath;
    NSString *root = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    for (int i = 0; i < 128; i++) {
        NSString *directory = [root stringByAppendingPathComponent:[NSString stringWithFormat:@"tree/d%d", i]];
        XCTAssertTrue([NSFileManager.defaultManager createDirectoryAtPath:directory withIntermediateDirectories:YES attributes:nil error:nil]);
        XCTAssertTrue([@"leaf" writeToFile:[directory stringByAppendingPathComponent:@"leaf.txt"] atomically:YES encoding:NSUTF8StringEncoding error:nil]);
    }
    NSArray *commands = @[@[@"find", @"tree", @"-name", @"leaf.txt"], @[@"cp", @"-R", @"tree", @"copy"], @[@"rm", @"-rf", @"copy"]];
    for (NSArray *arguments in commands) {
        BerrryCommandJob *job = [BerrryCommandJob startArguments:arguments directory:root environment:@{} error:nil];
        XCTAssertNotNil(job); if (!job) continue;
        [job finishInput];
        NSMutableData *output = [NSMutableData data];
        NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:8];
        BOOL isolated = YES;
        do {
            isolated &= [NSFileManager.defaultManager.currentDirectoryPath isEqualToString:original];
            [output appendData:job.readOutput];
            [NSThread sleepForTimeInterval:0.0005];
        } while (!job.finished && deadline.timeIntervalSinceNow > 0);
        XCTAssertTrue(isolated, @"%@ changed host cwd", arguments.firstObject);
        XCTAssertTrue(job.finished); if (!job.finished) [job cancel];
        [output appendData:job.readOutput];
        XCTAssertEqual(job.exitStatus, 0, @"%@", [[NSString alloc] initWithData:job.readError encoding:NSUTF8StringEncoding]);
        if ([arguments.firstObject isEqual:@"find"]) {
            NSString *text = [[NSString alloc] initWithData:output encoding:NSUTF8StringEncoding];
            XCTAssertEqual([text componentsSeparatedByString:@"leaf.txt"].count - 1, 128);
        } else if ([arguments.firstObject isEqual:@"cp"]) {
            XCTAssertEqualObjects([NSString stringWithContentsOfFile:[root stringByAppendingPathComponent:@"copy/d127/leaf.txt"] encoding:NSUTF8StringEncoding error:nil], @"leaf");
        } else XCTAssertFalse([NSFileManager.defaultManager fileExistsAtPath:[root stringByAppendingPathComponent:@"copy"]]);
        XCTAssertEqualObjects(NSFileManager.defaultManager.currentDirectoryPath, original);
    }
    [NSFileManager.defaultManager removeItemAtPath:root error:nil];
}
- (void)testCommandDirectoryDoesNotChangeHostThreads {
    [self exerciseCommandDirectory:NO];
}
- (void)testDashDirectoryAdapterKeepsHostDirectoryAndFailedChanges {
    [self exerciseCommandDirectory:YES];
}
- (void)exerciseCommandDirectory:(BOOL)dashAdapter {
    NSString *original = NSFileManager.defaultManager.currentDirectoryPath;
    NSString *root = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    NSString *subdirectory = [root stringByAppendingPathComponent:@"sub"];
    NSString *marker = [root stringByAppendingPathComponent:@"ready"];
    XCTAssertTrue([NSFileManager.defaultManager createDirectoryAtPath:subdirectory withIntermediateDirectories:YES attributes:nil error:nil]);
    XCTAssertTrue([@"thread-only" writeToFile:[subdirectory stringByAppendingPathComponent:@"relative.txt"] atomically:YES encoding:NSUTF8StringEncoding error:nil]);
    replaceCommand(@"berrry-cwd-probe", @"berrry_cwd_probe", true);
    NSArray *arguments = dashAdapter ? @[@"berrry-cwd-probe", @"sub", marker, @"dash"] : @[@"berrry-cwd-probe", subdirectory, marker];
    BerrryCommandJob *job = [BerrryCommandJob startArguments:arguments directory:root environment:nil error:nil];
    XCTAssertNotNil(job); if (!job) return;
    [self pumpUntil:^BOOL { return [NSFileManager.defaultManager fileExistsAtPath:marker]; } timeout:5];
    XCTAssertTrue([NSFileManager.defaultManager fileExistsAtPath:marker]);
    XCTAssertEqualObjects(NSFileManager.defaultManager.currentDirectoryPath, original);
    XCTestExpectation *observer = [self expectationWithDescription:@"Unrelated thread keeps host cwd"];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        char cwd[PATH_MAX];
        XCTAssertTrue(getcwd(cwd, sizeof(cwd)) != NULL);
        XCTAssertEqualObjects([NSString stringWithUTF8String:cwd], original);
        [observer fulfill];
    });
    [self waitForExpectations:@[observer] timeout:3];
    [job finishInput];
    [self pumpUntil:^BOOL { return job.finished; } timeout:3];
    XCTAssertEqual(job.exitStatus, 0);
    XCTAssertEqualObjects([[NSString alloc] initWithData:job.readOutput encoding:NSUTF8StringEncoding], @"thread-only");
    XCTAssertEqualObjects(canonicalPath(job.workingDirectory), canonicalPath(subdirectory));
    XCTAssertEqualObjects(NSFileManager.defaultManager.currentDirectoryPath, original);
    BerrryCommandJob *next = [BerrryCommandJob startArguments:@[@"pwd"] directory:root environment:nil error:nil];
    XCTAssertNotNil(next); [next finishInput];
    [self pumpUntil:^BOOL { return next.finished; } timeout:3];
    NSString *nextDirectory = [[[NSString alloc] initWithData:next.readOutput encoding:NSUTF8StringEncoding] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    XCTAssertEqualObjects(canonicalPath(nextDirectory), canonicalPath(root));
    XCTAssertEqualObjects(NSFileManager.defaultManager.currentDirectoryPath, original);
    [NSFileManager.defaultManager removeItemAtPath:root error:nil];
}
- (void)testCProcessBridgeArgumentsEnvironmentAndReaping {
    XCTestExpectation *finished = [self expectationWithDescription:@"C process bridge returns"];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        const char *arguments[] = {"js", "-e", "print(JSON.stringify({args,token:env.PROCESS_TEST,input:readStdin()}))", "", "a | b", "$HOME", "é"};
        const char *environment[] = {"PROCESS_TEST=isolated", NULL};
        BerrryProcess process;
        int error = berrry_process_start(7, arguments, environment, NSTemporaryDirectory().fileSystemRepresentation, &process);
        XCTAssertEqual(error, 0);
        if (error) { [finished fulfill]; return; }
        struct timeval timeout = {.tv_sec = 5};
        setsockopt(process.output_fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
        XCTAssertEqual(write(process.input_fd, "hello", 5), 5);
        close(process.input_fd);
        NSMutableData *output = [NSMutableData data];
        char buffer[4096]; ssize_t count;
        while ((count = read(process.output_fd, buffer, sizeof(buffer))) > 0) [output appendBytes:buffer length:count];
        XCTAssertEqual(count, 0);
        if (count < 0) berrry_process_cancel(process.id);
        int status = -1;
        XCTAssertEqual(berrry_process_wait(process.id, &status), 0);
        XCTAssertEqual(status, 0);
        NSDictionary *response = [NSJSONSerialization JSONObjectWithData:output options:0 error:nil];
        XCTAssertEqualObjects(response[@"args"], (@[@"", @"a | b", @"$HOME", @"é"]));
        XCTAssertEqualObjects(response[@"token"], @"isolated");
        XCTAssertEqualObjects(response[@"input"], @"hello");
        XCTAssertEqual(read(process.error_fd, buffer, sizeof(buffer)), 0);
        close(process.output_fd); close(process.error_fd);
        XCTAssertEqual(berrry_process_wait(process.id, &status), ESRCH);
        XCTAssertEqual(berrry_process_cancel(process.id), ESRCH);
        const char *blocked[] = {"cat"};
        error = berrry_process_start(1, blocked, environment, NSTemporaryDirectory().fileSystemRepresentation, &process);
        XCTAssertEqual(error, 0);
        if (!error) {
            XCTAssertEqual(berrry_process_cancel(process.id), 0);
            XCTAssertEqual(berrry_process_wait(process.id, &status), 0);
            XCTAssertEqual(status, 130);
            close(process.input_fd); close(process.output_fd); close(process.error_fd);
        }
        XCTAssertEqual(berrry_process_start(0, blocked, environment, NSTemporaryDirectory().fileSystemRepresentation, &process), EINVAL);
        XCTAssertEqual(process.id, 0);
        XCTAssertEqual(process.input_fd, -1);
        [finished fulfill];
    });
    [self waitForExpectations:@[finished] timeout:15];
}
- (void)testOwnedDescriptorsStreamAcrossNativeJSAndWasm {
    NSString *wasm = [[NSBundle bundleForClass:self.class] pathForResource:@"copy" ofType:@"wasm"];
    XCTAssertNotNil(wasm); if (!wasm) return;
    XCTestExpectation *finished = [self expectationWithDescription:@"Owned descriptor pipelines finish"];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSMutableData *payload = [NSMutableData dataWithLength:1024 * 1024];
        memset(payload.mutableBytes, 'z', payload.length);
        NSArray *commands = @[@[@"cat"], @[@"js", @"-e", @"print(readStdin())"], @[@"wasm3", wasm]];
        for (NSArray *arguments in commands) {
            BerrryCommandJob *job = [BerrryCommandJob startArguments:arguments directory:NSTemporaryDirectory() environment:@{} error:nil];
            XCTAssertNotNil(job); if (!job) continue;
            int streams[3];
            BOOL taken = [job takeBlockingStandardDescriptors:streams error:nil];
            XCTAssertTrue(taken); if (!taken) { [job cancel]; continue; }
            XCTAssertFalse([job takeBlockingStandardDescriptors:streams error:nil]);
            for (int i = 0; i < 3; i++) XCTAssertEqual(fcntl(streams[i], F_GETFL) & O_NONBLOCK, 0);
            struct timeval timeout = {.tv_sec = 5};
            setsockopt(streams[0], SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout));
            setsockopt(streams[1], SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
            setsockopt(streams[2], SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
            int input = streams[0];
            dispatch_group_t writers = dispatch_group_create();
            dispatch_group_async(writers, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
                size_t offset = 0;
                while (offset < payload.length) {
                    ssize_t count = write(input, (const char *)payload.bytes + offset, payload.length - offset);
                    if (count < 0 && errno == EINTR) continue;
                    if (count <= 0) break;
                    offset += count;
                }
                XCTAssertEqual(offset, payload.length);
                close(input); // EOF must work without calling job.finishInput.
            });
            NSMutableData *output = [NSMutableData data];
            char bytes[8192]; ssize_t count;
            while ((count = read(streams[1], bytes, sizeof(bytes))) > 0) [output appendBytes:bytes length:count];
            XCTAssertEqual(count, 0);
            XCTAssertEqual(dispatch_group_wait(writers, dispatch_time(DISPATCH_TIME_NOW, 6 * NSEC_PER_SEC)), 0);
            NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:3];
            while (!job.finished && deadline.timeIntervalSinceNow > 0) [NSThread sleepForTimeInterval:0.005];
            XCTAssertTrue(job.finished); if (!job.finished) [job cancel];
            XCTAssertEqual(job.exitStatus, 0);
            NSMutableData *expected = [payload mutableCopy];
            if ([arguments.firstObject isEqual:@"js"]) [expected appendBytes:"\n" length:1];
            XCTAssertEqualObjects(output, expected);
            XCTAssertEqual(read(streams[2], bytes, sizeof(bytes)), 0);
            close(streams[1]); close(streams[2]);
        }
        [finished fulfill];
    });
    [self waitForExpectations:@[finished] timeout:35];
}
- (void)testOwnedDescriptorCancellationWakesInput {
    NSString *marker = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    BerrryCommandJob *job = [self startJSArguments:@[@"js", @"-e", @"exec(['touch',args[0]]);print(readStdin())", marker] directory:NSTemporaryDirectory() environment:@{} error:nil];
    XCTAssertNotNil(job); if (!job) return;
    int streams[3];
    BOOL taken = [job takeBlockingStandardDescriptors:streams error:nil];
    XCTAssertTrue(taken); if (!taken) { [job cancel]; return; }
    [self pumpUntil:^BOOL { return [NSFileManager.defaultManager fileExistsAtPath:marker]; } timeout:5];
    [job cancel];
    [self pumpUntil:^BOOL { return job.finished; } timeout:3];
    XCTAssertTrue(job.finished);
    XCTAssertEqual(job.exitStatus, 130);
    for (int i = 0; i < 3; i++) { XCTAssertGreaterThanOrEqual(fcntl(streams[i], F_GETFD), 0); close(streams[i]); }
    [NSFileManager.defaultManager removeItemAtPath:marker error:nil];
}
- (void)testNestedNativeJSWasmAndParentState {
    NSString *wasm = [[NSBundle bundleForClass:self.class] pathForResource:@"copy" ofType:@"wasm"];
    XCTAssertNotNil(wasm); if (!wasm) return;
    NSString *script = @"const native=exec(['cat'],'nested input\\n');"
        "const child=exec(['js','-e','print(env.NESTED_TEST);throw new Error(\"child-failure\")']);"
        "const grandchild=exec(['js','-e','print(exec([\"echo\",\"grandchild\"]).stdout.trim())']);"
        "const wasm=exec(['wasm3',args[0]],'wasm child\\n');"
        "const shell=exec(['sh','-c','echo shell-child | cat']);"
        "const before=exec(['pwd']).stdout;exec(['cd','/']);const after=exec(['pwd']).stdout;"
        "exec(['export','NESTED_TEST=changed']);const inherited=exec(['printenv','NESTED_TEST']).stdout;"
        "print(JSON.stringify({native,child,grandchild,wasm,shell,before,after,inherited}));";
    BerrryCommandJob *job = [self startJSArguments:@[@"js",@"-e",script,wasm] directory:NSTemporaryDirectory() environment:@{@"NESTED_TEST":@"parent"} error:nil];
    XCTAssertNotNil(job); if (!job) return;
    [job finishInput];
    [self pumpUntil:^BOOL { return job.finished; } timeout:10];
    NSData *output = job.readOutput;
    XCTAssertEqual(job.exitStatus, 0, @"%@", [[NSString alloc] initWithData:job.readError encoding:NSUTF8StringEncoding]);
    NSDictionary *result = [NSJSONSerialization JSONObjectWithData:output options:0 error:nil];
    XCTAssertNotNil(result, @"%@", [[NSString alloc] initWithData:output encoding:NSUTF8StringEncoding]);
    XCTAssertEqualObjects(result[@"native"][@"stdout"], @"nested input\n");
    XCTAssertEqualObjects(result[@"child"][@"status"], @1);
    XCTAssertEqualObjects(result[@"child"][@"stdout"], @"parent\n");
    XCTAssertTrue([result[@"child"][@"stderr"] containsString:@"child-failure"]);
    XCTAssertEqualObjects(result[@"grandchild"][@"stdout"], @"grandchild\n");
    XCTAssertEqualObjects(result[@"wasm"][@"stdout"], @"wasm child\n");
    XCTAssertEqualObjects(result[@"shell"][@"stdout"], @"shell-child\n");
    XCTAssertEqualObjects(result[@"shell"][@"status"], @0);
    XCTAssertEqualObjects(result[@"before"], result[@"after"]);
    XCTAssertEqualObjects(result[@"inherited"], @"parent\n");
}
- (void)testJSStructuredPipelineAcrossRuntimes {
    NSString *wasm = [[NSBundle bundleForClass:self.class] pathForResource:@"copy" ofType:@"wasm"];
    XCTAssertNotNil(wasm); if (!wasm) return;
    NSString *script = @"const before=exec(['pwd']).stdout;"
        "const mixed=execPipeline([['cat'],['wasm3',args[0]],['js','-e','print(env.PIPE_TOKEN+\":\"+readStdin().length+\":\"+execPipeline([[\"echo\",\"grandchild\"],[\"cat\"]]).stdout.trim())']], 'x'.repeat(262144),{cwd:args[1],env:{PIPE_TOKEN:'child'}});"
        "const literal=execPipeline([['js','-e','print(JSON.stringify(args))','','a | b','$HOME','é'],['cat']]);"
        "const failed=execPipeline([['echo','input'],['js','-e','readStdin();throw Error(\"last-failed\")']]);"
        "const after=exec(['pwd']).stdout;print(JSON.stringify({mixed,literal,failed,before,after,parent:env.PIPE_TOKEN}));";
    BerrryCommandJob *job = [self startJSArguments:@[@"js",@"-e",script,wasm,NSTemporaryDirectory()] directory:NSHomeDirectory() environment:@{@"PIPE_TOKEN":@"parent"} error:nil];
    XCTAssertNotNil(job); if (!job) return;
    [job finishInput]; [self pumpUntil:^BOOL { return job.finished; } timeout:10];
    XCTAssertTrue(job.finished);
    XCTAssertEqual(job.exitStatus, 0, @"%@", [[NSString alloc] initWithData:job.readError encoding:NSUTF8StringEncoding]);
    NSDictionary *r = [NSJSONSerialization JSONObjectWithData:job.readOutput options:0 error:nil];
    XCTAssertNotNil(r);
    XCTAssertEqualObjects(r[@"mixed"][@"status"], @0);
    XCTAssertEqualObjects(r[@"mixed"][@"stdout"], @"child:262144:grandchild\n");
    XCTAssertEqualObjects(r[@"mixed"][@"truncated"], @NO);
    NSArray *literal = [NSJSONSerialization JSONObjectWithData:[r[@"literal"][@"stdout"] dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
    XCTAssertEqualObjects(literal, (@[@"",@"a | b",@"$HOME",@"é"]));
    XCTAssertEqualObjects(r[@"failed"][@"status"], @1);
    XCTAssertTrue([r[@"failed"][@"stderr"] containsString:@"last-failed"]);
    XCTAssertEqualObjects(r[@"before"], r[@"after"]);
    XCTAssertEqualObjects(r[@"parent"], @"parent");
}
- (void)testJSPipelineValidationPreventsPartialLaunch {
    NSString *marker = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    NSString *script = @"let rejected=0;const bad=[[],[[]],['cat'],[['echo',1]],[['echo','a\\0b']],Array(65).fill(['cat'])];"
        "for(const stages of bad){try{execPipeline(stages);}catch(e){rejected++;}}"
        "try{execPipeline([['touch',args[0]],['echo',null]]);}catch(e){rejected++;}"
        "const missing=execPipeline([['touch',args[0]],['berrry-command-does-not-exist']]);"
        "print(JSON.stringify({rejected,missing,recovery:execPipeline([['echo','recovered'],['cat']])}));";
    BerrryCommandJob *job = [self startJSArguments:@[@"js",@"-e",script,marker] directory:NSTemporaryDirectory() environment:@{} error:nil];
    XCTAssertNotNil(job); if (!job) return;
    [job finishInput]; [self pumpUntil:^BOOL { return job.finished; } timeout:10];
    XCTAssertTrue(job.finished); XCTAssertEqual(job.exitStatus, 0);
    NSDictionary *r = [NSJSONSerialization JSONObjectWithData:job.readOutput options:0 error:nil];
    XCTAssertEqualObjects(r[@"rejected"], @7);
    XCTAssertEqualObjects(r[@"missing"][@"status"], @127);
    XCTAssertEqualObjects(r[@"recovery"][@"stdout"], @"recovered\n");
    XCTAssertFalse([NSFileManager.defaultManager fileExistsAtPath:marker]);
}
- (void)testNestedJSChildDirectoryAndEnvironmentOptions {
    NSString *root = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    NSString *sub = [root stringByAppendingPathComponent:@"sub"];
    XCTAssertTrue([NSFileManager.defaultManager createDirectoryAtPath:sub withIntermediateDirectories:YES attributes:nil error:nil]);
    XCTAssertTrue([@"child-file" writeToFile:[sub stringByAppendingPathComponent:@"data.txt"] atomically:YES encoding:NSUTF8StringEncoding error:nil]);
    NSString *script = @"const before=exec(['pwd']).stdout;"
        "const file=exec(['cat','data.txt'],undefined,{cwd:'sub'});"
        "const child=exec(['js','-e','print(JSON.stringify({token:env.CHILD_ONLY,parent:env.PARENT_ONLY||null,nested:exec([\"printenv\",\"CHILD_ONLY\"]).stdout,file:exec([\"cat\",\"data.txt\"]).stdout}))'],undefined,{cwd:args[0],env:{CHILD_ONLY:'child'}});"
        "const empty=exec(['js','-e','print(env.PARENT_ONLY||\"absent\")'],undefined,{env:{}});"
        "const bad=exec(['touch','must-not-exist'],undefined,{cwd:'missing'});"
        "const after=exec(['pwd']).stdout;"
        "const parent=exec(['printenv','PARENT_ONLY']).stdout;"
        "print(JSON.stringify({before,after,file,child,empty,bad,parent}));";
    BerrryCommandJob *job = [self startJSArguments:@[@"js", @"-e", script, sub] directory:root environment:@{@"PARENT_ONLY":@"parent"} error:nil];
    XCTAssertNotNil(job); if (!job) return;
    [job finishInput]; [self pumpUntil:^BOOL { return job.finished; } timeout:10];
    XCTAssertTrue(job.finished);
    XCTAssertEqual(job.exitStatus, 0, @"%@", [[NSString alloc] initWithData:job.readError encoding:NSUTF8StringEncoding]);
    NSDictionary *r = [NSJSONSerialization JSONObjectWithData:job.readOutput options:0 error:nil];
    XCTAssertNotNil(r);
    XCTAssertEqualObjects(r[@"before"], r[@"after"]);
    XCTAssertEqualObjects(r[@"file"][@"status"], @0);
    XCTAssertEqualObjects(r[@"file"][@"stdout"], @"child-file");
    XCTAssertEqualObjects(r[@"child"][@"status"], @0);
    NSDictionary *child = [NSJSONSerialization JSONObjectWithData:[r[@"child"][@"stdout"] dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
    XCTAssertEqualObjects(child[@"token"], @"child");
    XCTAssertEqualObjects(child[@"parent"], NSNull.null);
    XCTAssertEqualObjects(child[@"nested"], @"child\n");
    XCTAssertEqualObjects(child[@"file"], @"child-file");
    XCTAssertEqualObjects(r[@"empty"][@"stdout"], @"absent\n");
    XCTAssertEqualObjects(r[@"bad"][@"status"], @2);
    XCTAssertTrue([r[@"bad"][@"stderr"] containsString:@"cannot enter directory"]);
    XCTAssertEqualObjects(r[@"parent"], @"parent\n");
    XCTAssertFalse([NSFileManager.defaultManager fileExistsAtPath:[root stringByAppendingPathComponent:@"must-not-exist"]]);
    [NSFileManager.defaultManager removeItemAtPath:root error:nil];
}
- (void)testNestedJSChildOptionsRejectInvalidValues {
    NSString *script = @"let rejected=0; const bad=[null,[],{cwd:1},{cwd:''},{cwd:'a\\0b'},{env:null},{env:[]},{env:{'': 'x'}},{env:{'A=B':'x'}},{env:{A:2}},{env:{A:'x\\0y'}},{get cwd(){throw Error('getter')}},{env:{get A(){throw Error('getter')}}}];"
        "for(const options of bad){try{exec(['echo','wrong'],undefined,options);}catch(e){rejected++;}}"
        "print(rejected);print(exec(['echo','recovered']).stdout.trim());";
    BerrryCommandJob *job = [self startJSArguments:@[@"js", @"-e", script] directory:NSTemporaryDirectory() environment:@{} error:nil];
    XCTAssertNotNil(job); if (!job) return;
    [job finishInput]; [self pumpUntil:^BOOL { return job.finished; } timeout:10];
    XCTAssertTrue(job.finished);
    XCTAssertEqual(job.exitStatus, 0);
    XCTAssertEqualObjects([[NSString alloc] initWithData:job.readOutput encoding:NSUTF8StringEncoding], @"13\nrecovered\n");
    XCTAssertEqual(job.readError.length, 0);
}
- (void)testJSNestedPipelineCancellationAndRecovery {
    NSString *marker = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    NSString *child = @"exec(['touch',args[0]]);while(true){}";
    BerrryCommandJob *job = [self startJSArguments:@[@"js",@"-e",@"execPipeline([['js','-e',args[0],args[1]],['cat']])",child,marker] directory:NSTemporaryDirectory() environment:nil error:nil];
    XCTAssertNotNil(job); if (!job) return;
    [job finishInput];
    [self pumpUntil:^BOOL { return [NSFileManager.defaultManager fileExistsAtPath:marker]; } timeout:5];
    XCTAssertTrue([NSFileManager.defaultManager fileExistsAtPath:marker]);
    XCTAssertFalse(job.finished);
    [job cancel]; [self pumpUntil:^BOOL { return job.finished; } timeout:3];
    XCTAssertTrue(job.finished); XCTAssertEqual(job.exitStatus, 130);
    [NSFileManager.defaultManager removeItemAtPath:marker error:nil];
    NSString *script = @"const r=execPipeline([['js','-e','print(\"x\".repeat(1048600))'],['cat']]);print(JSON.stringify({status:r.status,length:r.stdout.length,truncated:r.truncated}));";
    BerrryCommandJob *next = [self startJSArguments:@[@"js",@"-e",script] directory:NSTemporaryDirectory() environment:nil error:nil];
    XCTAssertNotNil(next); if (!next) return;
    [next finishInput]; [self pumpUntil:^BOOL { return next.finished; } timeout:5];
    XCTAssertTrue(next.finished); XCTAssertEqual(next.exitStatus, 0);
    NSDictionary *r = [NSJSONSerialization JSONObjectWithData:next.readOutput options:0 error:nil];
    XCTAssertEqualObjects(r[@"status"], @0);
    XCTAssertEqualObjects(r[@"length"], @1048576);
    XCTAssertEqualObjects(r[@"truncated"], @YES);
}
- (void)testNestedCancellationAndCaptureLimit {
    NSString *marker = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    NSString *child = @"exec(['touch',args[0]]);while(true){}";
    BerrryCommandJob *job = [self startJSArguments:@[@"js",@"-e",@"exec(['js','-e',args[0],args[1]])",child,marker] directory:NSTemporaryDirectory() environment:nil error:nil];
    XCTAssertNotNil(job); if (!job) return;
    [job finishInput];
    [self pumpUntil:^BOOL { return [NSFileManager.defaultManager fileExistsAtPath:marker]; } timeout:5];
    [job cancel];
    [self pumpUntil:^BOOL { return job.finished; } timeout:3];
    XCTAssertEqual(job.exitStatus, 130);
    [NSFileManager.defaultManager removeItemAtPath:marker error:nil];
    NSString *script = @"const r=exec(['js','-e','print(\"x\".repeat(1048600))']); print(JSON.stringify({status:r.status,length:r.stdout.length,truncated:r.truncated}));";
    BerrryCommandJob *next = [self startJSArguments:@[@"js",@"-e",script] directory:NSTemporaryDirectory() environment:nil error:nil];
    XCTAssertNotNil(next); if (!next) return;
    [next finishInput];
    [self pumpUntil:^BOOL { return next.finished; } timeout:5];
    XCTAssertEqual(next.exitStatus, 0);
    NSDictionary *result = [NSJSONSerialization JSONObjectWithData:next.readOutput options:0 error:nil];
    XCTAssertEqualObjects(result[@"status"], @0);
    XCTAssertEqualObjects(result[@"length"], @1048576);
    XCTAssertEqualObjects(result[@"truncated"], @YES);
}
- (void)testIsolatedJSPropagatesResizeThroughNestedChildren {
    NSString *marker = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    NSString *leaf = @"while(terminalSize().columns!==91){};exec(['touch',args[0]]);while(terminalSize().columns!==132){};print(JSON.stringify(terminalSize()))";
    NSString *parent = @"const r=exec(['js','-e',args[0],args[1]]);print(r.stdout);if(r.status)throw Error('child failed')";
    NSString *root = @"const r=exec(['js','-e',args[0],args[1],args[2]]);print(r.stdout);if(r.status)throw Error('child failed')";
    BerrryCommandJob *job = BerrryStartJSCommand(@[@"js", @"-e", root, parent, leaf, marker], NSTemporaryDirectory(), @{}, nil);
    XCTAssertNotNil(job); if (!job) return;
    [job resizeColumns:91 rows:37];
    [job finishInput];
    [self pumpUntil:^BOOL { return [NSFileManager.defaultManager fileExistsAtPath:marker]; } timeout:5];
    XCTAssertTrue([NSFileManager.defaultManager fileExistsAtPath:marker]);
    [job resizeColumns:132 rows:45];
    [self pumpUntil:^BOOL { return job.finished; } timeout:5];
    BOOL completed = job.finished;
    if (!completed) { [job cancel]; [self pumpUntil:^BOOL { return job.finished; } timeout:3]; }
    XCTAssertTrue(completed);
    XCTAssertEqual(job.exitStatus, 0);
    NSDictionary *size = [NSJSONSerialization JSONObjectWithData:job.readOutput options:0 error:nil];
    XCTAssertEqualObjects(size[@"columns"], @132);
    XCTAssertEqualObjects(size[@"rows"], @45);
    XCTAssertEqual(job.readError.length, 0u);
    [NSFileManager.defaultManager removeItemAtPath:marker error:nil];
}
- (void)testAwkProcessingCancellationAndRecovery {
    struct sigaction original;
    XCTAssertEqual(sigaction(SIGFPE, NULL, &original), 0);
    for (int attempt = 0; attempt < 3; attempt++) {
        NSString *script = @"const r=execPipeline([['printf','a,2\\nb,3\\n'],['awk','-F,','{ sum += $2 } END { print sum, ENVIRON[\"AWK_TEST\"] }']]);print(JSON.stringify(r))";
        BerrryCommandJob *job = BerrryStartJSCommand(@[@"js", @"-e", script], NSTemporaryDirectory(), @{@"AWK_TEST":@"local"}, nil);
        XCTAssertNotNil(job); if (!job) return;
        [job finishInput]; [self pumpUntil:^BOOL { return job.finished; } timeout:5];
        XCTAssertTrue(job.finished); XCTAssertEqual(job.exitStatus, 0);
        NSDictionary *result = [NSJSONSerialization JSONObjectWithData:job.readOutput options:0 error:nil];
        XCTAssertEqualObjects(result[@"status"], @0);
        XCTAssertEqualObjects(result[@"stdout"], @"5 local\n");
        XCTAssertEqualObjects(result[@"stderr"], @"");
        BerrryCommandJob *loop = [BerrryCommandJob startArguments:@[@"awk", @"BEGIN { print \"ready\"; fflush(); while (1) {} } END { print \"unexpected END\" }"] directory:NSTemporaryDirectory() environment:@{} error:nil];
        XCTAssertNotNil(loop); if (!loop) return;
        NSMutableData *ready = [NSMutableData data];
        [self pumpUntil:^BOOL { [ready appendData:loop.readOutput]; return ready.length || loop.finished; } timeout:5];
        XCTAssertEqualObjects([[NSString alloc] initWithData:ready encoding:NSUTF8StringEncoding], @"ready\n");
        [loop cancel]; [self pumpUntil:^BOOL { return loop.finished; } timeout:3];
        XCTAssertTrue(loop.finished); XCTAssertEqual(loop.exitStatus, 130);
        struct sigaction current;
        XCTAssertEqual(sigaction(SIGFPE, NULL, &current), 0);
        XCTAssertTrue(current.sa_handler == original.sa_handler);
        XCTAssertEqual(current.sa_flags, original.sa_flags);
    }
}
- (void)testLiveNativeAndJSResize {
    replaceCommand(@"sizeprobe", @"berrry_size_probe", false);
    NSArray *commands = @[
        @[@"sizeprobe"],
        @[@"js", @"-e", @"let s=terminalSize();print(s.columns+','+s.rows);readStdin();s=terminalSize();print(s.columns+','+s.rows)"]
    ];
    for (NSArray *arguments in commands) {
        BerrryCommandJob *job = [BerrryCommandJob startArguments:arguments directory:NSTemporaryDirectory() environment:nil columns:91 rows:37 error:nil];
        XCTAssertNotNil(job); if (!job) return;
        NSMutableData *initial = [NSMutableData data];
        [self pumpUntil:^BOOL { [initial appendData:job.readOutput]; return initial.length > 0; } timeout:5];
        XCTAssertEqualObjects([[NSString alloc] initWithData:initial encoding:NSUTF8StringEncoding], @"91,37\n");
        [job resizeColumns:132 rows:45];
        [job finishInput];
        [self pumpUntil:^BOOL { return job.finished; } timeout:5];
        XCTAssertEqual(job.exitStatus, 0);
        XCTAssertEqualObjects([[NSString alloc] initWithData:job.readOutput encoding:NSUTF8StringEncoding], @"132,45\n");
    }
}
- (void)testEmbeddedAndIsolatedInitialSize {
    BerrryEmbeddedCommand runner = ^int(BerrryCommandJob *job, NSArray *arguments, int input, int output, int errors) {
        int columns, rows; [job getColumns:&columns rows:&rows];
        dprintf(output, "%d,%d\n", columns, rows);
        return 0;
    };
    for (int isolated = 0; isolated < 2; isolated++) {
        BerrryCommandJob *job = isolated
            ? [BerrryCommandJob startIsolatedArguments:@[@"fixture"] directory:NSTemporaryDirectory() environment:@{} columns:91 rows:37 runner:runner error:nil]
            : [BerrryCommandJob startEmbeddedArguments:@[@"fixture"] directory:NSTemporaryDirectory() environment:@{} columns:91 rows:37 runner:runner cancel:nil error:nil];
        XCTAssertNotNil(job); if (!job) return;
        [job finishInput];
        [self pumpUntil:^BOOL { return job.finished; } timeout:5];
        XCTAssertTrue(job.finished);
        XCTAssertEqual(job.exitStatus, 0);
        XCTAssertEqualObjects([[NSString alloc] initWithData:job.readOutput encoding:NSUTF8StringEncoding], @"91,37\n");
    }
}
- (void)testIsolatedJSInitialSizeReachesImmediateChild {
    NSString *script = @"const s=terminalSize();const r=exec(['js','-e','print(JSON.stringify(terminalSize()))']);print(JSON.stringify({own:s,child:JSON.parse(r.stdout),status:r.status}))";
    BerrryCommandJob *job = BerrryStartJSCommandWithSize(@[@"js", @"-e", script], NSTemporaryDirectory(), @{}, 91, 37, nil);
    XCTAssertNotNil(job); if (!job) return;
    [job finishInput];
    [self pumpUntil:^BOOL { return job.finished; } timeout:5];
    XCTAssertTrue(job.finished);
    XCTAssertEqual(job.exitStatus, 0);
    NSDictionary *result = [NSJSONSerialization JSONObjectWithData:job.readOutput options:0 error:nil];
    XCTAssertEqualObjects(result[@"status"], @0);
    for (NSString *key in @[@"own", @"child"]) {
        XCTAssertEqualObjects(result[key][@"columns"], @91);
        XCTAssertEqualObjects(result[key][@"rows"], @37);
    }
}
- (void)testPipelineInitialAndLiveSize {
    replaceCommand(@"sizeprobe", @"berrry_size_probe", false);
    NSArray *commands = @[
        @[@"sizeprobe"],
        @[@"js", @"-e", @"let s=terminalSize();print(s.columns+','+s.rows);readStdin();s=terminalSize();print(s.columns+','+s.rows)"]
    ];
    for (NSArray *arguments in commands) {
        BerrryCommandJob *job = [BerrryCommandJob startPipeline:@[arguments, @[@"cat"]] directory:NSTemporaryDirectory() environment:nil columns:91 rows:37 charge:NULL context:NULL error:nil];
        XCTAssertNotNil(job); if (!job) return;
        NSMutableData *initial = [NSMutableData data];
        [self pumpUntil:^BOOL { [initial appendData:job.readOutput]; return initial.length > 0; } timeout:5];
        XCTAssertEqualObjects([[NSString alloc] initWithData:initial encoding:NSUTF8StringEncoding], @"91,37\n");
        [job resizeColumns:132 rows:45];
        [job finishInput];
        [self pumpUntil:^BOOL { return job.finished; } timeout:5];
        XCTAssertEqual(job.exitStatus, 0);
        XCTAssertEqualObjects([[NSString alloc] initWithData:job.readOutput encoding:NSUTF8StringEncoding], @"132,45\n");
    }
}
- (void)testExactArgumentsAndIsolatedEnvironment {
    NSArray *values = @[@"", @"two words", @"single' double\"", @"$HOME", @"~", @"*", @"| cat > accidental.txt", @"a\nb", @"back\\slash", @"\036", @"日本語"];
    NSMutableArray *arguments = [@[@"js", @"-e", @"print(JSON.stringify({args:args,value:env.BERRRY_JOB_TEST}))"] mutableCopy];
    [arguments addObjectsFromArray:values];
    NSString *envValue = @"spaces ' \" $HOME | cat\nsecond line";
    BerrryCommandJob *job = [BerrryCommandJob startArguments:arguments directory:NSTemporaryDirectory() environment:@{@"BERRRY_JOB_TEST":envValue} error:nil];
    XCTAssertNotNil(job); if (!job) return;
    [job finishInput];
    [self pumpUntil:^BOOL { return job.finished; } timeout:5];
    XCTAssertEqual(job.exitStatus, 0);
    NSDictionary *result = [NSJSONSerialization JSONObjectWithData:job.readOutput options:0 error:nil];
    XCTAssertEqualObjects(result[@"args"], values);
    XCTAssertEqualObjects(result[@"value"], envValue);
    XCTAssertEqual(job.readError.length, 0u);
    BerrryCommandJob *next = [self startJSArguments:@[@"js", @"-e", @"print(env.BERRRY_JOB_TEST === undefined)"] directory:NSTemporaryDirectory() environment:nil error:nil];
    XCTAssertNotNil(next); if (!next) return;
    [next finishInput];
    [self pumpUntil:^BOOL { return next.finished; } timeout:5];
    XCTAssertEqualObjects([[NSString alloc] initWithData:next.readOutput encoding:NSUTF8StringEncoding], @"true\n");
    XCTAssertEqual(next.exitStatus, 0);
    BerrryCommandJob *native = [BerrryCommandJob startArguments:@[@"printenv", @"BERRRY_JOB_TEST"] directory:NSTemporaryDirectory() environment:@{@"BERRRY_JOB_TEST":envValue} error:nil];
    XCTAssertNotNil(native); if (!native) return;
    [native finishInput];
    [self pumpUntil:^BOOL { return native.finished; } timeout:5];
    XCTAssertEqual(native.exitStatus, 0);
    XCTAssertEqualObjects([[NSString alloc] initWithData:native.readOutput encoding:NSUTF8StringEncoding], [envValue stringByAppendingString:@"\n"]);
    unichar nul = 0;
    NSString *invalid = [NSString stringWithCharacters:&nul length:1];
    NSError *error;
    BerrryCommandJob *rejected = [BerrryCommandJob startArguments:@[@"echo", invalid] directory:NSTemporaryDirectory() environment:nil error:&error];
    XCTAssertNil(rejected);
    XCTAssertEqual(error.code, EINVAL);
}
- (void)testCancelWasmLoopAndRunNextJob {
    for (int attempt = 0; attempt < 3; attempt++) {
        NSString *path = [[NSBundle bundleForClass:self.class] pathForResource:attempt == 1 ? @"loop-if" : @"loop" ofType:@"wasm"];
        XCTAssertNotNil(path); if (!path) return;
        BerrryCommandJob *job = [BerrryCommandJob startCommand:[NSString stringWithFormat:@"wasm3 '%@'", path] directory:NSTemporaryDirectory() error:nil];
        XCTAssertNotNil(job); if (!job) return;
        [job finishInput];
        NSMutableData *output = [NSMutableData data];
        [self pumpUntil:^BOOL { [output appendData:job.readOutput]; return output.length > 0; } timeout:5];
        XCTAssertEqualObjects([[NSString alloc] initWithData:output encoding:NSUTF8StringEncoding], @"ready\n");
        [job cancel];
        [self pumpUntil:^BOOL { return job.finished; } timeout:3];
        XCTAssertEqual(job.exitStatus, 130);
    }
    BerrryCommandJob *next = [BerrryCommandJob startCommand:@"echo after-wasm" directory:NSTemporaryDirectory() error:nil];
    XCTAssertNotNil(next); if (!next) return;
    [next finishInput];
    [self pumpUntil:^BOOL { return next.finished; } timeout:3];
    XCTAssertEqual(next.exitStatus, 0);
    XCTAssertEqualObjects([[NSString alloc] initWithData:next.readOutput encoding:NSUTF8StringEncoding], @"after-wasm\n");
}
// Codex's shell tool (`sh -c SCRIPT`): status, stdout, stderr.
- (NSArray *)runShellScript:(NSString *)script in:(NSString *)directory {
    NSError *error;
    BerrryCommandJob *job = BerrryStartShellScript(script, directory, @{}, 80, 24, &error);
    XCTAssertNotNil(job, @"%@: %@", script, error);
    if (!job) return @[@-1, @"", error.localizedDescription ?: @""];
    [job finishInput];
    NSMutableData *output = [NSMutableData data], *errors = [NSMutableData data];
    [self pumpUntil:^BOOL { [output appendData:job.readOutput]; [errors appendData:job.readError]; return job.finished; } timeout:10];
    [output appendData:job.readOutput]; [errors appendData:job.readError];
    return @[@(job.exitStatus), [[NSString alloc] initWithData:output encoding:NSUTF8StringEncoding] ?: @"",
             [[NSString alloc] initWithData:errors encoding:NSUTF8StringEncoding] ?: @""];
}
- (NSString *)scratchDirectory {
    NSString *directory = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    [NSFileManager.defaultManager createDirectoryAtPath:directory withIntermediateDirectories:YES attributes:nil error:nil];
    [self addTeardownBlock:^{ [NSFileManager.defaultManager removeItemAtPath:directory error:nil]; }];
    return directory;
}
// `home_launcher@full+scroll__columns~int` is a real widget directory: sh
// expands ~ only at the start of a word, and so must the list parser.
- (void)testShellScriptKeepsMidWordTilde {
    NSString *directory = [self scratchDirectory];
    [@"one\n" writeToFile:[directory stringByAppendingPathComponent:@"columns~int"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    NSArray *r = [self runShellScript:@"wc -l columns~int && cat columns~int" in:directory];
    XCTAssertEqualObjects(r[0], @0, @"%@", r[2]);
    XCTAssertTrue([r[1] containsString:@"one"], @"%@", r[1]);
}
// A script the parser refuses still starts, prints the reason and exits 2;
// failing the spawn only told Codex "Invalid argument (os error 22)".
- (void)testShellScriptRefusalIsReadable {
    NSArray *r = [self runShellScript:@"ls ~ && echo hi" in:[self scratchDirectory]];
    if (BerrryTerminalShellUsesJustBash(nil)) { // a real shell: nothing to refuse
        XCTAssertEqualObjects(r[0], @0, @"%@", r[2]);
        XCTAssertTrue([r[1] hasSuffix:@"hi\n"], @"%@", r[1]);
        return;
    }
    XCTAssertEqualObjects(r[0], @2);
    XCTAssertTrue([r[2] containsString:@"Shell expansion"], @"%@", r[2]);
}
// cut is ported into ios_system's text framework (ios-system-cut.patch); its
// option state is per thread and reset every run.
- (void)testCutFieldsCharactersAndPipeline {
    NSString *directory = [self scratchDirectory];
    [@"a:b:c\nd:e:f\n" writeToFile:[directory stringByAppendingPathComponent:@"in.txt"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    NSArray *fields = [self runShellScript:@"cut -d: -f2,3 in.txt" in:directory];
    XCTAssertEqualObjects(fields[0], @0, @"%@", fields[2]);
    XCTAssertEqualObjects(fields[1], @"b:c\ne:f\n");
    NSArray *characters = [self runShellScript:@"cat in.txt | cut -c1" in:directory];
    XCTAssertEqualObjects(characters[1], @"a\nd\n", @"%@", characters[2]);
    NSArray *again = [self runShellScript:@"cut -d: -f1 in.txt" in:directory];
    XCTAssertEqualObjects(again[1], @"a\nd\n", @"%@", again[2]);
    NSArray *usage = [self runShellScript:@"cut in.txt" in:directory];
    XCTAssertNotEqualObjects(usage[0], @0);
    XCTAssertTrue([usage[2] containsString:@"usage"], @"%@", usage[2]);
}
// Codex sets LANG=C.UTF-8, which Darwin does not have: printf printed
// "unsupported locale" and nothing else, so `printf ... | cut` came out empty.
- (void)testPrintfAcceptsLinuxUTF8Locale {
    NSError *error;
    BerrryCommandJob *job = BerrryStartShellScript(@"printf 'a:b:c\\n' | cut -d: -f2", NSTemporaryDirectory(),
                                                   @{@"LANG": @"C.UTF-8", @"LC_CTYPE": @"C.UTF-8"}, 80, 24, &error);
    XCTAssertNotNil(job, @"%@", error); if (!job) return;
    [job finishInput];
    NSMutableData *output = [NSMutableData data], *errors = [NSMutableData data];
    [self pumpUntil:^BOOL { [output appendData:job.readOutput]; [errors appendData:job.readError]; return job.finished; } timeout:10];
    [output appendData:job.readOutput]; [errors appendData:job.readError];
    XCTAssertEqualObjects([[NSString alloc] initWithData:output encoding:NSUTF8StringEncoding], @"b\n",
                          @"%@", [[NSString alloc] initWithData:errors encoding:NSUTF8StringEncoding]);
}
// Codex trust survives the container move a reinstall makes: container
// paths from any install become virtual (/Documents/..., /home/berrry),
// duplicates merge (TOML rejects them), a virtual entry wins, then the current
// container's own decision, and other tables stay.
- (void)testCodexTrustFollowsTheAppContainer {
    NSString *now = @"8EE40AC6-A8CD-4002-BFBD-0FEB368AFB7F";
    NSString *toml = @"[tui]\nx = 1\n\n"
        "[projects.\"/private/var/mobile/Containers/Data/Application/2E699652-3A37-458E-9A0E-E8B82DCA25C5/Documents/berry-os\"]\ntrust_level = \"untrusted\"\n\n"
        "[projects.\"/private/var/mobile/Containers/Data/Application/8EE40AC6-A8CD-4002-BFBD-0FEB368AFB7F/Documents/berry-os\"]\ntrust_level = \"trusted\"\n\n"
        "[projects.\"/private/var/mobile/Containers/Data/Application/239C2187-5858-4782-8819-761ADEDC5DB7/Documents/other\"]\ntrust_level = \"untrusted\"\n\n"
        "[projects.\"/Documents/other\"]\ntrust_level = \"trusted\"\n\n"
        "[projects.\"/var/mobile/Containers/Data/Application/239C2187-5858-4782-8819-761ADEDC5DB7/Library/Application Support/home\"]\ntrust_level = \"trusted\"\n\n"
        "[projects.\"/tmp/elsewhere\"]\ntrust_level = \"trusted\"\n";
    NSString *want = @"[tui]\nx = 1\n\n"
        "[projects.\"/Documents/berry-os\"]\ntrust_level = \"trusted\"\n\n"
        "[projects.\"/Documents/other\"]\ntrust_level = \"trusted\"\n\n"
        "[projects.\"/home/berrry\"]\ntrust_level = \"trusted\"\n\n"
        "[projects.\"/tmp/elsewhere\"]\ntrust_level = \"trusted\"\n";
    XCTAssertEqualObjects(BerrryCodexRehomeProjects(toml, now), want);
    XCTAssertEqualObjects(BerrryCodexRehomeProjects(want, now), want);
}
// `codex resume <id>` survives it too: the thread index's rollout paths and
// cwds become virtual; other paths and rows stay.
- (void)testCodexThreadsFollowTheAppContainer {
    NSString *old = @"/private/var/mobile/Containers/Data/Application/B43A200D-03B1-4931-9A6F-59A5D2D6E084";
    NSString *path = [[self scratchDirectory] stringByAppendingPathComponent:@"state_5.sqlite"];
    sqlite3 *db = NULL;
    XCTAssertEqual(sqlite3_open(path.fileSystemRepresentation, &db), SQLITE_OK);
    NSString *sql = [NSString stringWithFormat:@"CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT);"
        "INSERT INTO threads VALUES ('a', '%@/Library/Application Support/home/.codex/sessions/r-a.jsonl', '%@/Documents/berry-os');"
        "INSERT INTO threads VALUES ('b', '/tmp/r-b.jsonl', '/tmp');", old, old];
    XCTAssertEqual(sqlite3_exec(db, sql.UTF8String, NULL, NULL, NULL), SQLITE_OK);
    sqlite3_close(db);
    XCTAssertEqual(BerrryCodexRehomeThreads(path), 1);
    XCTAssertEqual(BerrryCodexRehomeThreads(path), 0);
    sqlite3_open(path.fileSystemRepresentation, &db);
    sqlite3_stmt *rows = NULL;
    sqlite3_prepare_v2(db, "SELECT rollout_path || '|' || cwd FROM threads ORDER BY id", -1, &rows, NULL);
    NSMutableArray *got = [NSMutableArray array];
    while (sqlite3_step(rows) == SQLITE_ROW) [got addObject:@((const char *)sqlite3_column_text(rows, 0))];
    sqlite3_finalize(rows);
    sqlite3_close(db);
    XCTAssertEqualObjects(got, (@[@"/home/berrry/.codex/sessions/r-a.jsonl|/Documents/berry-os", @"/tmp/r-b.jsonl|/tmp"]));
    XCTAssertEqual(BerrryCodexRehomeThreads([path stringByAppendingString:@".missing"]), 0);
}
// Codex sends multi-line scripts: a newline separates commands like `;`,
// blank lines are nothing, and a line ending in && continues.
- (void)testShellScriptRunsLines {
    NSArray *r = [self runShellScript:@"echo one\n\necho two &&\necho three\n" in:[self scratchDirectory]];
    XCTAssertEqualObjects(r[0], @0, @"%@", r[2]);
    XCTAssertEqualObjects(r[1], @"one\ntwo\nthree\n", @"%@", r[2]);
}
- (void)testJSCheckReportsSyntaxErrorsWithoutRunning {
    NSString *directory = [self scratchDirectory];
    [@"module.exports = { render(ctx) { ctx.clear('#fff'); } };\nreturn;\n" writeToFile:[directory stringByAppendingPathComponent:@"good.js"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    [@"var a = 1;\nvar b = {;\n" writeToFile:[directory stringByAppendingPathComponent:@"bad.js"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    [@"print('ran')\n" writeToFile:[directory stringByAppendingPathComponent:@"side.js"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    NSArray *good = [self runShellScript:@"js --check good.js side.js" in:directory];
    XCTAssertEqualObjects(good[0], @0, @"%@", good[2]);
    XCTAssertFalse([good[1] containsString:@"ran\n"], @"--check must not run the file: %@", good[1]);
    NSArray *bad = [self runShellScript:@"js --check good.js bad.js" in:directory];
    XCTAssertEqualObjects(bad[0], @1);
    XCTAssertTrue([bad[2] containsString:@"bad.js:2"], @"%@", bad[2]);
}
- (void)pumpUntil:(BOOL (^)(void))condition timeout:(NSTimeInterval)seconds {
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:seconds];
    while (!condition() && deadline.timeIntervalSinceNow > 0)
        [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.002]];
    XCTAssertTrue(condition(), @"Command deadline exceeded");
}
- (void)testStreamingBackpressureAndExit {
    NSError *error;
    BerrryCommandJob *job = [BerrryCommandJob startCommand:@"cat" directory:NSTemporaryDirectory() error:&error];
    XCTAssertNotNil(job); XCTAssertNil(error);
    if (!job) return;
    NSMutableData *source = [NSMutableData dataWithLength:1024 * 1024];
    unsigned char *bytes = source.mutableBytes;
    for (NSUInteger i = 0; i < source.length; i++) bytes[i] = i % 251;
    __block NSUInteger written = 0;
    NSMutableData *received = [NSMutableData data];
    [self pumpUntil:^BOOL {
        if (written < source.length) {
            NSData *chunk = [source subdataWithRange:NSMakeRange(written, MIN(16384, source.length - written))];
            NSInteger count = [job writeInput:chunk];
            XCTAssertGreaterThanOrEqual(count, 0);
            if (count > 0) written += count;
            if (written == source.length) [job finishInput];
        }
        [received appendData:job.readOutput];
        return job.finished && received.length == source.length;
    } timeout:10];
    XCTAssertEqualObjects(received, source);
    XCTAssertEqual(job.readError.length, 0u);
    XCTAssertEqual(job.exitStatus, 0);
}
- (void)testCancelRunningJSAndRunNextJob {
    BerrryCommandJob *job = [BerrryCommandJob startCommand:@"js -e 'print(\"ready\"); while(true) {}'" directory:NSTemporaryDirectory() error:nil];
    XCTAssertNotNil(job);
    if (!job) return;
    NSMutableData *output = [NSMutableData data];
    [self pumpUntil:^BOOL { [output appendData:job.readOutput]; return output.length > 0; } timeout:5];
    [job cancel];
    [self pumpUntil:^BOOL { return job.finished; } timeout:3];
    XCTAssertEqual(job.exitStatus, 130);
    BerrryCommandJob *next = [BerrryCommandJob startCommand:@"echo next-job" directory:NSTemporaryDirectory() error:nil];
    XCTAssertNotNil(next);
    if (!next) return;
    [next finishInput];
    [self pumpUntil:^BOOL { return next.finished; } timeout:3];
    XCTAssertEqualObjects([[NSString alloc] initWithData:next.readOutput encoding:NSUTF8StringEncoding], @"next-job\n");
    XCTAssertEqual(next.exitStatus, 0);
}
- (void)testCancelBlockedInputAndSeparateErrorStream {
    BerrryCommandJob *blocked = [BerrryCommandJob startCommand:@"js -e 'print(\"ready\"); readStdin()'" directory:NSTemporaryDirectory() error:nil];
    XCTAssertNotNil(blocked);
    if (!blocked) return;
    NSMutableData *output = [NSMutableData data];
    [self pumpUntil:^BOOL { [output appendData:blocked.readOutput]; return output.length > 0; } timeout:5];
    [blocked cancel];
    [self pumpUntil:^BOOL { return blocked.finished; } timeout:3];
    XCTAssertEqual(blocked.exitStatus, 130);
    BerrryCommandJob *failed = [BerrryCommandJob startCommand:@"js -e 'throw new Error(\"job-error\")'" directory:NSTemporaryDirectory() error:nil];
    XCTAssertNotNil(failed);
    if (!failed) return;
    [failed finishInput];
    [self pumpUntil:^BOOL { return failed.finished; } timeout:3];
    XCTAssertEqual(failed.exitStatus, 1);
    XCTAssertEqual(failed.readOutput.length, 0u);
    XCTAssertTrue([[[NSString alloc] initWithData:failed.readError encoding:NSUTF8StringEncoding] containsString:@"job-error"]);
}
// Native commands run side by side: a long one never holds up another, and
// two runs of the same tool are separate (their own stdin, env and cwd).
- (void)testNativeCommandsRunSideBySide {
    NSString *base = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    NSMutableArray<BerrryCommandJob *> *blockers = [NSMutableArray array];
    NSMutableArray<NSString *> *directories = [NSMutableArray array];
    for (int i = 0; i < 2; i++) {
        NSString *directory = [base stringByAppendingPathComponent:[NSString stringWithFormat:@"tab%d", i]];
        XCTAssertTrue([NSFileManager.defaultManager createDirectoryAtPath:directory withIntermediateDirectories:YES attributes:nil error:nil]);
        [directories addObject:directory];
        NSDictionary *environment = @{@"PATH": @"/usr/bin:/bin", @"MARK": [NSString stringWithFormat:@"mark%d", i]};
        BerrryCommandJob *blocker = [BerrryCommandJob startCommand:@"js -e 'print(\"ready\"); print(readStdin().trim() + \" \" + env.MARK)'"
                                                         directory:directory environment:environment error:nil];
        XCTAssertNotNil(blocker);
        if (!blocker) return;
        [blockers addObject:blocker];
    }
    for (BerrryCommandJob *blocker in blockers) {
        NSMutableData *ready = [NSMutableData data];
        [self pumpUntil:^BOOL { [ready appendData:blocker.readOutput]; return ready.length > 0; } timeout:5];
        XCTAssertEqualObjects([[NSString alloc] initWithData:ready encoding:NSUTF8StringEncoding], @"ready\n");
    }
    // Both js runs are waiting on their stdin; other commands still run now.
    BerrryCommandJob *echo = [BerrryCommandJob startCommand:@"echo side-by-side" directory:NSTemporaryDirectory() error:nil];
    [echo finishInput];
    [self pumpUntil:^BOOL { return echo.finished; } timeout:3];
    XCTAssertTrue(echo.finished);
    XCTAssertEqualObjects([[NSString alloc] initWithData:echo.readOutput encoding:NSUTF8StringEncoding], @"side-by-side\n");
    XCTAssertFalse(blockers[0].finished || blockers[1].finished);
    // Answer in reverse order: each run reads its own stdin and environment.
    for (int i = 1; i >= 0; i--) {
        BerrryCommandJob *blocker = blockers[i];
        NSData *line = [[NSString stringWithFormat:@"answer%d\n", i] dataUsingEncoding:NSUTF8StringEncoding];
        XCTAssertEqual([blocker writeInput:line], (NSInteger)line.length);
        [blocker finishInput];
        NSMutableData *output = [NSMutableData data];
        [self pumpUntil:^BOOL { [output appendData:blocker.readOutput]; return blocker.finished; } timeout:5];
        [output appendData:blocker.readOutput];
        NSString *expected = [NSString stringWithFormat:@"answer%d mark%d\n", i, i];
        XCTAssertEqualObjects([[NSString alloc] initWithData:output encoding:NSUTF8StringEncoding], expected);
        XCTAssertEqual(blocker.exitStatus, 0);
        XCTAssertEqualObjects(canonicalPath(blocker.workingDirectory), canonicalPath(directories[i]));
        XCTAssertEqualObjects(blocker.environment[@"MARK"], ([NSString stringWithFormat:@"mark%d", i]));
    }
    [NSFileManager.defaultManager removeItemAtPath:base error:nil];
}
// Many tools at once, each with its own options and directory: tool globals
// and getopt state are per thread (berrry_getopt_tls.h).
- (void)testConcurrentNativeToolsKeepTheirOwnOptions {
    NSString *base = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    NSMutableArray<NSString *> *directories = [NSMutableArray array];
    for (int i = 0; i < 4; i++) {
        NSString *directory = [base stringByAppendingPathComponent:[NSString stringWithFormat:@"d%d", i]];
        XCTAssertTrue([NSFileManager.defaultManager createDirectoryAtPath:directory withIntermediateDirectories:YES attributes:nil error:nil]);
        for (int f = 0; f <= i; f++) {
            NSString *file = [directory stringByAppendingPathComponent:[NSString stringWithFormat:@"f%d_%d", i, f]];
            XCTAssertTrue([[NSString stringWithFormat:@"line\n"] writeToFile:file atomically:NO encoding:NSUTF8StringEncoding error:nil]);
        }
        [directories addObject:directory];
    }
    for (int round = 0; round < 5; round++) {
        NSMutableArray<BerrryCommandJob *> *jobs = [NSMutableArray array];
        NSMutableArray<NSString *> *expected = [NSMutableArray array];
        for (int i = 0; i < 16; i++) {
            int d = i % 4;
            NSArray<NSString *> *arguments;
            NSMutableString *want = [NSMutableString string];
            switch (i % 3) {
                case 0: // ls -1: the files, one per line
                    arguments = @[@"ls", @"-1"];
                    for (int f = 0; f <= d; f++) [want appendFormat:@"f%d_%d\n", d, f];
                    break;
                case 1: // ls -1 -a: plus . and ..
                    arguments = @[@"ls", @"-1", @"-a"];
                    [want appendString:@".\n..\n"];
                    for (int f = 0; f <= d; f++) [want appendFormat:@"f%d_%d\n", d, f];
                    break;
                default: // wc -l on the first file: one line
                    arguments = @[@"wc", @"-l", [NSString stringWithFormat:@"f%d_0", d]];
                    [want appendFormat:@"1 f%d_0\n", d];
                    break;
            }
            BerrryCommandJob *job = [BerrryCommandJob startArguments:arguments directory:directories[d] environment:nil error:nil];
            XCTAssertNotNil(job);
            if (!job) return;
            [job finishInput];
            [jobs addObject:job];
            [expected addObject:want];
        }
        NSMutableArray<NSMutableData *> *outputs = [NSMutableArray array];
        for (NSUInteger i = 0; i < jobs.count; i++) [outputs addObject:[NSMutableData data]];
        [self pumpUntil:^BOOL {
            BOOL done = YES;
            for (NSUInteger i = 0; i < jobs.count; i++) {
                [outputs[i] appendData:jobs[i].readOutput];
                done &= jobs[i].finished;
            }
            return done;
        } timeout:10];
        for (NSUInteger i = 0; i < jobs.count; i++) {
            [outputs[i] appendData:jobs[i].readOutput];
            NSString *text = [[NSString alloc] initWithData:outputs[i] encoding:NSUTF8StringEncoding];
            // wc pads its count; compare words.
            NSString *got = [[text componentsSeparatedByCharactersInSet:NSCharacterSet.whitespaceCharacterSet]
                             filteredArrayUsingPredicate:[NSPredicate predicateWithFormat:@"length > 0"]].description;
            NSString *want = [[expected[i] componentsSeparatedByCharactersInSet:NSCharacterSet.whitespaceCharacterSet]
                              filteredArrayUsingPredicate:[NSPredicate predicateWithFormat:@"length > 0"]].description;
            XCTAssertEqual(jobs[i].exitStatus, 0, @"round %d job %lu", round, (unsigned long)i);
            XCTAssertEqualObjects(got, want, @"round %d job %lu: %@", round, (unsigned long)i, text);
        }
    }
    [NSFileManager.defaultManager removeItemAtPath:base error:nil];
}
// Ctrl-C on a job that has not started yet (all native sessions busy, held
// here by the test hook) finishes it at once; it never runs.
- (void)testWaitingNativeCommandCancelsAtOnce {
    BerrryCommandJobHoldNativeStarts(YES);
    BerrryCommandJob *waiting = [BerrryCommandJob startCommand:@"echo must-not-run" directory:NSTemporaryDirectory() error:nil];
    XCTAssertNotNil(waiting);
    [waiting cancel];
    [self pumpUntil:^BOOL { return waiting.finished; } timeout:1];
    BerrryCommandJobHoldNativeStarts(NO);
    XCTAssertTrue(waiting.finished);
    XCTAssertEqual(waiting.exitStatus, 130);
    BerrryCommandJob *next = [BerrryCommandJob startCommand:@"echo next-job" directory:NSTemporaryDirectory() error:nil];
    [next finishInput];
    [self pumpUntil:^BOOL { return next.finished; } timeout:3];
    XCTAssertEqualObjects([[NSString alloc] initWithData:next.readOutput encoding:NSUTF8StringEncoding], @"next-job\n");
    XCTAssertEqual(waiting.readOutput.length, 0u);
}
- (void)testDeletedWorkingDirectoryDoesNotRunInPreviousDirectory {
    NSString *original = NSFileManager.defaultManager.currentDirectoryPath;
    NSString *directory = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    XCTAssertTrue([NSFileManager.defaultManager createDirectoryAtPath:directory withIntermediateDirectories:YES attributes:nil error:nil]);
    // Held: the job is accepted with its directory, which goes away before it runs.
    BerrryCommandJobHoldNativeStarts(YES);
    BerrryCommandJob *queued = [BerrryCommandJob startCommand:@"echo must-not-run" directory:directory error:nil];
    XCTAssertNotNil(queued);
    XCTAssertTrue([NSFileManager.defaultManager removeItemAtPath:directory error:nil]);
    BerrryCommandJobHoldNativeStarts(NO);
    [self pumpUntil:^BOOL { return queued.finished; } timeout:5];
    XCTAssertEqual(queued.exitStatus, 126);
    XCTAssertEqual(queued.readOutput.length, 0u);
    XCTAssertTrue([[[NSString alloc] initWithData:queued.readError encoding:NSUTF8StringEncoding] containsString:@"working directory"]);
    XCTAssertEqualObjects(NSFileManager.defaultManager.currentDirectoryPath, original);
}
// export/unsetenv run on ios_system's command thread with a copy of the
// job's environment; they still reach the job (ios-system-concurrent.patch).
- (void)testExportAndUnsetenvReachTheJobEnvironment {
    NSDictionary *environment = @{@"PATH": @"/usr/bin:/bin", @"OLD": @"x"};
    BerrryCommandJob *exported = [BerrryCommandJob startCommand:@"export NEW=1" directory:NSTemporaryDirectory() environment:environment error:nil];
    BerrryCommandJob *unset = [BerrryCommandJob startCommand:@"unsetenv OLD" directory:NSTemporaryDirectory() environment:environment error:nil];
    [exported finishInput]; [unset finishInput];
    [self pumpUntil:^BOOL { return exported.finished && unset.finished; } timeout:5];
    XCTAssertEqualObjects(exported.environment[@"NEW"], @"1");
    XCTAssertEqualObjects(exported.environment[@"OLD"], @"x");
    XCTAssertNil(unset.environment[@"OLD"]);
    XCTAssertNil(unset.environment[@"NEW"]);
}
// Commands live in the virtual namespace (VirtualPaths.h): what they see and
// print is /home/berrry, /tmp, /Documents..., never this install's container.
- (void)testCommandsSeeVirtualPaths {
    XCTAssertTrue(BerrryVirtualPathsActive());
    NSString *directory = [self scratchDirectory];
    NSString *virtual = BerrryVirtualPath(directory);
    XCTAssertTrue([virtual hasPrefix:@"/tmp/"], @"%@", virtual);
    XCTAssertEqualObjects(BerrryRealPath(virtual).stringByStandardizingPath, directory.stringByStandardizingPath);
    NSArray *r = [self runShellScript:@"pwd\nprintenv TMPDIR\ntouch a\nls\ncd ..\npwd\n" in:directory];
    XCTAssertEqualObjects(r[0], @0, @"%@", r[2]);
    NSString *want = [NSString stringWithFormat:@"%@\n/tmp/\na\n/tmp\n", virtual];
    XCTAssertEqualObjects(r[1], want, @"%@", r[2]);
    XCTAssertTrue([NSFileManager.defaultManager fileExistsAtPath:[directory stringByAppendingPathComponent:@"a"]]);
    NSString *container = NSHomeDirectory().lastPathComponent;
    XCTAssertFalse([r[1] containsString:container]);
    // A job's directory comes back virtual after a cd.
    NSError *error;
    BerrryCommandJob *job = BerrryStartShellScript(@"cd /home/berrry", directory, @{}, 80, 24, &error);
    XCTAssertNotNil(job, @"%@", error); if (!job) return;
    [job finishInput];
    [self pumpUntil:^BOOL { [job readOutput]; [job readError]; return job.finished; } timeout:10];
    XCTAssertEqualObjects(job.workingDirectory, @"/home/berrry");
}
#if BERRRY_CLAUDE_HOST
// Claude Code's per-cwd sessions and trust move to the virtual names; a
// project directory already there keeps its files and gains the old ones.
- (void)testClaudeProjectsFollowTheAppContainer {
    NSString *home = [self scratchDirectory];
    NSFileManager *files = NSFileManager.defaultManager;
    NSString *projects = [home stringByAppendingPathComponent:@".claude/projects"];
    NSString *old = @"-private-var-mobile-Containers-Data-Application-B43A200D-03B1-4931-9A6F-59A5D2D6E084";
    for (NSString *dir in @[[old stringByAppendingString:@"-Documents-berry-os"],
                            [old stringByAppendingString:@"-Library-Application-Support-home"],
                            @"-Documents-berry-os", @"-tmp-x"])
        [files createDirectoryAtPath:[projects stringByAppendingPathComponent:dir] withIntermediateDirectories:YES attributes:nil error:nil];
    [@"old" writeToFile:[projects stringByAppendingPathComponent:[old stringByAppendingString:@"-Documents-berry-os/s1.jsonl"]] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    [@"new" writeToFile:[projects stringByAppendingPathComponent:@"-Documents-berry-os/s2.jsonl"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    NSString *json = @"{\"projects\": {\"/private/var/mobile/Containers/Data/Application/B43A200D-03B1-4931-9A6F-59A5D2D6E084/Documents/berry-os\": {\"hasTrustDialogAccepted\": true}}}";
    [json writeToFile:[home stringByAppendingPathComponent:@".claude.json"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    XCTAssertEqual(BerrryClaudeRehomeProjects(home), 2);
    XCTAssertEqual(BerrryClaudeRehomeProjects(home), 0);
    NSArray *got = [[files contentsOfDirectoryAtPath:projects error:nil] sortedArrayUsingSelector:@selector(compare:)];
    XCTAssertEqualObjects(got, (@[@"-Documents-berry-os", @"-home-berrry", @"-tmp-x"]));
    NSArray *sessions = [[files contentsOfDirectoryAtPath:[projects stringByAppendingPathComponent:@"-Documents-berry-os"] error:nil] sortedArrayUsingSelector:@selector(compare:)];
    XCTAssertEqualObjects(sessions, (@[@"s1.jsonl", @"s2.jsonl"]));
    NSString *config = [NSString stringWithContentsOfFile:[home stringByAppendingPathComponent:@".claude.json"] encoding:NSUTF8StringEncoding error:nil];
    XCTAssertTrue([config containsString:@"\"/Documents/berry-os\""], @"%@", config);
}
#endif
@end

