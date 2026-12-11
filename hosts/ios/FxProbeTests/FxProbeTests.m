#import <XCTest/XCTest.h>
#include <dlfcn.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>
#import "../CommandProcess.h"
#import "../ThreadDirectory.h"
#import "../CommandJob.h"
#import "../CommandFx.h"
#import "../CommandJS.h"
#import "../CommandMixed.h"
#import <ios_system/ios_system.h>
#include <stdatomic.h>
#include <signal.h>
#include <pthread.h>
#include <fcntl.h>
#include <arpa/inet.h>
#include <errno.h>
#include <poll.h>

static atomic_int foregroundFixtureMode;
static atomic_bool foregroundFixtureStarted;
__attribute__((visibility("default"), used))
int berrry_fx_foreground_fixture(int argc, char **argv) {
    (void)argc; (void)argv;
    atomic_store(&foregroundFixtureStarted, true);
    int mode = atomic_load(&foregroundFixtureMode);
    if (mode == 1) {
        while (!BerrryCommandIsCancelled()) usleep(1000);
        return 130;
    }
    if (mode == 2) {
        fprintf(ios_stdout(), "PATH=%s HOME=%s LC_ALL=%s", ios_getenv("PATH"), ios_getenv("HOME") ?: "absent", ios_getenv("LC_ALL"));
        return 0;
    }
    char bytes[65537]; memset(bytes, 'p', sizeof(bytes));
    size_t length = mode == 4 ? 65518 : mode == 5 ? 65519 : mode == 3 ? 65536 : sizeof(bytes);
    fwrite(bytes, 1, length, ios_stdout());
    return 0;
}

static const int observedSignals[] = {SIGINT, SIGTERM, SIGHUP, SIGPIPE, SIGQUIT, SIGWINCH, SIGIO};
static struct sigaction expectedSignals[7];
static BOOL signalStatePreserved;
static BOOL cancelDuringInterruptProbe;
static void (*cancelEmbeddedAsk)(void);
static void *requestFxCancellation(void *unused) {
    (void)unused; cancelEmbeddedAsk(); return NULL;
}
static atomic_int startupThreadFailure;
static int startupCancellation(void *context) {
    int mode = *(int *)context;
    if (mode == 2) {
        // Force a request after entry reset but before the ask scope is installed.
        pthread_t thread;
        int error = pthread_create(&thread, NULL, requestFxCancellation, NULL);
        if (!error) error = pthread_join(thread, NULL);
        if (error) atomic_store(&startupThreadFailure, error);
    }
    return mode == 1;
}
static void observeFxInterruptScope(void) {
    for (size_t i = 0; i < 7; ++i) {
        struct sigaction actual;
        if (sigaction(observedSignals[i], NULL, &actual) != 0 ||
            actual.sa_handler != expectedSignals[i].sa_handler ||
            actual.sa_flags != expectedSignals[i].sa_flags ||
            actual.sa_mask != expectedSignals[i].sa_mask) {
            signalStatePreserved = NO;
            NSLog(@"Fx changed signal %d: handler %p/%p flags %x/%x mask %x/%x", observedSignals[i], actual.sa_handler, expectedSignals[i].sa_handler, actual.sa_flags, expectedSignals[i].sa_flags, actual.sa_mask, expectedSignals[i].sa_mask);
        }
    }
    if (cancelDuringInterruptProbe) {
        pthread_t thread;
        if (pthread_create(&thread, NULL, requestFxCancellation, NULL) != 0) signalStatePreserved = NO;
        else if (pthread_join(thread, NULL) != 0) signalStatePreserved = NO;
    }
}

typedef int (*FxRun)(int, char **, char **, int, int, int);


static NSString *capture(FILE *stream) {
    fflush(stream);
    rewind(stream);
    char buffer[8192]; size_t length;
    NSMutableData *data = [NSMutableData data];
    while ((length = fread(buffer, 1, sizeof(buffer), stream)) > 0) [data appendBytes:buffer length:length];
    return [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
}

@interface FxProbeTests : XCTestCase
@property(nonatomic) BOOL persistSessionProbe;
@property(nonatomic) BOOL pipelineProbe;
@property(atomic) BOOL pipedInputSeen;
@property(nonatomic) BOOL retainSavedSession;
@property(nonatomic,copy) NSString *savedSessionHome;
@property(nonatomic,copy) NSString *savedSessionID;
@property(nonatomic) unsigned long long savedEventSequence;
@end
@implementation FxProbeTests
- (void)testUnixConnectionThroughZigVtable {
    NSString *path = [NSBundle.mainBundle.privateFrameworksPath stringByAppendingPathComponent:@"FxEmbedded.framework/FxEmbedded"];
    void *library = dlopen(path.fileSystemRepresentation, RTLD_NOW | RTLD_LOCAL);
    XCTAssertTrue(library != NULL); if (!library) return;
    int (*probe)(const char *) = dlsym(library, "berrry_fx_unix_connect_probe");
    XCTAssertTrue(probe != NULL); if (!probe) return;
    XCTestExpectation *finished = [self expectationWithDescription:@"Zig connects to app-local Unix socket"];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        XCTAssertEqual(pthread_chdir_np(NSTemporaryDirectory().fileSystemRepresentation), 0);
        struct sockaddr_un address = {0}; address.sun_len = sizeof(address); address.sun_family = AF_UNIX;
        strlcpy(address.sun_path, NSUUID.UUID.UUIDString.UTF8String, sizeof(address.sun_path));
        XCTAssertEqual(probe(address.sun_path), -2);
        int listener = socket(AF_UNIX, SOCK_STREAM, 0);
        XCTAssertGreaterThanOrEqual(listener, 3);
        if (listener >= 3) {
            XCTAssertEqual(bind(listener, (struct sockaddr *)&address, sizeof(address)), 0);
            XCTAssertEqual(listen(listener, 4), 0);
            XCTAssertEqual(fcntl(listener, F_SETFL, O_NONBLOCK), 0);
            for (int i = 0; i < 2; ++i) {
                XCTAssertEqual(probe(address.sun_path), 0);
                int peer = accept(listener, NULL, NULL);
                XCTAssertGreaterThanOrEqual(peer, 3); if (peer >= 3) close(peer);
            }
            close(listener); XCTAssertEqual(unlink(address.sun_path), 0);
            XCTAssertEqual(probe(address.sun_path), -2);
        }
        pthread_fchdir_np(-1); [finished fulfill];
    });
    [self waitForExpectations:@[finished] timeout:5];
}
- (void)testNetworkVtableCancellationTimeoutAndRecovery {
    NSBundle *bundle = NSBundle.mainBundle;
    NSString *path = [bundle.privateFrameworksPath stringByAppendingPathComponent:@"FxEmbedded.framework/FxEmbedded"];
    void *library = dlopen(path.fileSystemRepresentation, RTLD_NOW | RTLD_LOCAL);
    XCTAssertTrue(library != NULL); if (!library) return;
    int (*probe)(int, int) = dlsym(library, "berrry_fx_network_probe");
    XCTAssertTrue(probe != NULL); if (!probe) return;
    int (*connectProbe)(uint16_t, bool) = dlsym(library, "berrry_fx_connect_probe");
    XCTAssertTrue(connectProbe != NULL); if (!connectProbe) return;
    XCTestExpectation *finished = [self expectationWithDescription:@"Zig network tasks cancel without signals"];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        for (size_t i = 0; i < 7; i++) XCTAssertEqual(sigaction(observedSignals[i], NULL, &expectedSignals[i]), 0);
        signalStatePreserved = YES; cancelDuringInterruptProbe = NO;
        for (int mode = 0; mode < 4; mode++) {
            int pair[2]; XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, pair), 0);
            int flags = fcntl(pair[0], F_GETFL);
            int noSignal = fcntl(pair[0], F_GETNOSIGPIPE);
            if (mode == 0) XCTAssertEqual(write(pair[1], "x", 1), 1);
            if (mode == 3) {
                XCTAssertEqual(fcntl(pair[0], F_SETFL, flags | O_NONBLOCK), 0);
                char fill[4096]; memset(fill, 'x', sizeof(fill));
                while (write(pair[0], fill, sizeof(fill)) > 0) {}
                XCTAssertTrue(errno == EAGAIN || errno == EWOULDBLOCK);
                XCTAssertEqual(fcntl(pair[0], F_SETFL, flags), 0);
            }
            XCTAssertEqual(probe(pair[0], mode), mode >= 2 ? -130 : mode == 0 ? 1 : 10);
            // Darwin adds an internal bookkeeping bit after ordinary socket writes.
            int publicFlags = O_NONBLOCK | O_APPEND | O_ASYNC | O_ACCMODE;
            XCTAssertEqual(fcntl(pair[0], F_GETFL) & publicFlags, flags & publicFlags);
            XCTAssertEqual(fcntl(pair[0], F_GETNOSIGPIPE), noSignal);
            if (mode == 1) {
                char reply[10]; XCTAssertEqual(read(pair[1], reply, sizeof(reply)), 10);
                XCTAssertEqual(memcmp(reply, "fx-network", 10), 0);
            }
            close(pair[0]); close(pair[1]);
            observeFxInterruptScope(); XCTAssertTrue(signalStatePreserved);
        }
        int pair[2]; XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, pair), 0);
        close(pair[1]);
        XCTAssertEqual(probe(pair[0], 0), 0); // Network EOF is a zero-byte read.
        XCTAssertEqual(probe(pair[0], 1), -32);
        close(pair[0]);
        // Exercise the same vtable over a real TCP connection on this device.
        int listener = socket(AF_INET, SOCK_STREAM, 0);
        struct sockaddr_in address = {0}; address.sin_len = sizeof(address);
        address.sin_family = AF_INET; address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        XCTAssertGreaterThanOrEqual(listener, 3);
        XCTAssertEqual(bind(listener, (struct sockaddr *)&address, sizeof(address)), 0);
        XCTAssertEqual(listen(listener, 1), 0);
        socklen_t length = sizeof(address);
        XCTAssertEqual(getsockname(listener, (struct sockaddr *)&address, &length), 0);
        XCTAssertEqual(connectProbe(ntohs(address.sin_port), false), 0);
        int probePeer = accept(listener, NULL, NULL);
        XCTAssertGreaterThanOrEqual(probePeer, 3); close(probePeer);
        XCTAssertEqual(connectProbe(ntohs(address.sin_port), true), -110);
        int client = socket(AF_INET, SOCK_STREAM, 0);
        XCTAssertEqual(connect(client, (struct sockaddr *)&address, length), 0);
        int server = accept(listener, NULL, NULL); close(listener);
        XCTAssertEqual(connectProbe(ntohs(address.sin_port), false), -61);
        XCTAssertGreaterThanOrEqual(server, 3);
        XCTAssertEqual(write(server, "t", 1), 1);
        XCTAssertEqual(probe(client, 0), 1);
        struct timeval timeout = {0, 50000};
        XCTAssertEqual(setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout)), 0);
        XCTAssertEqual(probe(client, 0), -110);
        XCTAssertEqual(write(server, "r", 1), 1);
        XCTAssertEqual(probe(client, 0), 1); // Timeout does not poison the socket.
        close(client); close(server);
        observeFxInterruptScope(); XCTAssertTrue(signalStatePreserved);
        [finished fulfill];
    });
    [self waitForExpectations:@[finished] timeout:15];
}
- (void)testHeadlessCancellationPreservesApplicationSignals {
    NSBundle *bundle = NSBundle.mainBundle;
    NSString *path = [bundle.privateFrameworksPath stringByAppendingPathComponent:@"FxEmbedded.framework/FxEmbedded"];
    void *library = dlopen(path.fileSystemRepresentation, RTLD_NOW | RTLD_LOCAL);
    XCTAssertTrue(library != NULL); if (!library) return;
    int (*probe)(void (*)(void)) = dlsym(library, "berrry_fx_interrupt_probe");
    cancelEmbeddedAsk = dlsym(library, "berrry_fx_cancel_ask");
    XCTAssertTrue(probe && cancelEmbeddedAsk); if (!probe || !cancelEmbeddedAsk) return;
    XCTestExpectation *finished = [self expectationWithDescription:@"Headless interrupt scope restores cleanly"];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        for (size_t i = 0; i < 7; ++i) XCTAssertEqual(sigaction(observedSignals[i], NULL, &expectedSignals[i]), 0);
        signalStatePreserved = YES;
        for (NSNumber *cancel in @[@YES, @NO, @YES, @NO]) {
            cancelDuringInterruptProbe = cancel.boolValue;
            XCTAssertEqual(probe(observeFxInterruptScope), cancel.boolValue ? 130 : 0);
            cancelDuringInterruptProbe = NO;
            observeFxInterruptScope();
            XCTAssertTrue(signalStatePreserved);
        }
        [finished fulfill];
    });
    [self waitForExpectations:@[finished] timeout:10];
}
- (void)testRealForegroundPlannerAndExecutor {
    NSBundle *bundle = NSBundle.mainBundle;
    NSString *path = [bundle.privateFrameworksPath stringByAppendingPathComponent:@"FxEmbedded.framework/FxEmbedded"];
    void *library = dlopen(path.fileSystemRepresentation, RTLD_NOW | RTLD_LOCAL);
    XCTAssertTrue(library != NULL); if (!library) return;
    void (*configure)(const BerrryProcessAPI *) = dlsym(library, "berrry_fx_set_process_api");
    void (*pipeline)(BerrryPipelineStart) = dlsym(library, "berrry_fx_set_pipeline_start");
    int (*probe)(const char *, const char *, const char *const *, int, int, int, int) = dlsym(library, "berrry_fx_foreground_probe");
    void (*metered)(BerrryMeteredPipelineStart) = dlsym(library, "berrry_fx_set_metered_pipeline_start");
    XCTAssertTrue(configure && pipeline && probe && metered); if (!configure || !pipeline || !probe || !metered) return;
    XCTestExpectation *finished = [self expectationWithDescription:@"Real Fx foreground executor finishes"];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        BerrryProcessAPI api = {berrry_process_start, berrry_process_cancel, berrry_process_wait};
        configure(&api); pipeline(berrry_process_start_pipeline);
        NSString *workspace = [[NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString] stringByResolvingSymlinksInPath];
        XCTAssertTrue([NSFileManager.defaultManager createDirectoryAtPath:workspace withIntermediateDirectories:YES attributes:nil error:nil]);
        NSString *fixture = [workspace stringByAppendingPathComponent:@"foreground-file.txt"];
        XCTAssertTrue([@"local" writeToFile:fixture atomically:YES encoding:NSUTF8StringEncoding error:nil]);
        const char *environment[] = {"HOME=must-not-inherit", "FX_SECRET=must-not-inherit", NULL};
        FILE *output = tmpfile(), *errors = tmpfile();
        XCTAssertTrue(output && errors);
        if (output && errors) {
            // Multi-stage admission requires a host that can charge relay bytes.
            metered(NULL);
            XCTAssertEqual(probe("ls | wc -l", workspace.fileSystemRepresentation, environment, fileno(output), fileno(errors), 0, 0), 2);
            XCTAssertEqualObjects(capture(errors), @"ApprovalRequired");
            ftruncate(fileno(errors), 0); rewind(errors);
            metered(berrry_process_start_metered_pipeline);
            XCTAssertEqual(probe("pwd", workspace.fileSystemRepresentation, environment, fileno(output), fileno(errors), 0, 0), 0, @"%@", capture(errors));
            // Commands see the container through Berrry's virtual paths
            // (docs/ios-berrry-os.md): <container>/tmp/<uuid> is /tmp/<uuid>.
            NSString *virtualWorkspace = [@"/tmp/" stringByAppendingString:workspace.lastPathComponent];
            XCTAssertTrue([capture(output) containsString:[virtualWorkspace stringByAppendingString:@"\n"]], @"pwd in %@ gave %@ (stderr %@)", workspace, capture(output), capture(errors));
            ftruncate(fileno(output), 0); rewind(output);
            XCTAssertEqual(probe("ls", workspace.fileSystemRepresentation, environment, fileno(output), fileno(errors), 0, 0), 0);
            XCTAssertTrue([capture(output) containsString:@"foreground-file.txt"]);
            ftruncate(fileno(output), 0); rewind(output);
            XCTAssertEqual(probe("wc -c", workspace.fileSystemRepresentation, environment, fileno(output), fileno(errors), 0, 0), 0);
            XCTAssertTrue([capture(output) containsString:@"exit_code=0"]);
            ftruncate(fileno(output), 0); rewind(output);
            XCTAssertEqual(probe("printf '%s\\n' 'literal | $HOME'", workspace.fileSystemRepresentation, environment, fileno(output), fileno(errors), 0, 0), 0);
            XCTAssertTrue([capture(output) containsString:@"literal | $HOME"]);
            ftruncate(fileno(output), 0); rewind(output);
            XCTAssertEqualObjects(capture(errors), @"");
            XCTAssertEqual(probe("printf hello | wc -c", workspace.fileSystemRepresentation, environment, fileno(output), fileno(errors), 0, 0), 0);
            XCTAssertTrue([capture(output) containsString:@"<stdout>\n5\n</stdout>"]);
            ftruncate(fileno(output), 0); rewind(output);
            XCTAssertEqual(probe("ls | wc -l", workspace.fileSystemRepresentation, environment, fileno(output), fileno(errors), 0, 0), 0);
            XCTAssertTrue([capture(output) containsString:@"<stdout>\n1\n</stdout>"]);
            ftruncate(fileno(output), 0); rewind(output);
            for (NSString *command in @[@"rm foreground-file.txt", @"ls > changed.txt"]) {
                XCTAssertEqual(probe(command.UTF8String, workspace.fileSystemRepresentation, environment, fileno(output), fileno(errors), 0, 0), 2);
                XCTAssertEqualObjects(capture(errors), @"ApprovalRequired");
                ftruncate(fileno(errors), 0); rewind(errors);
            }
            XCTAssertTrue([NSFileManager.defaultManager fileExistsAtPath:fixture]);
            XCTAssertFalse([NSFileManager.defaultManager fileExistsAtPath:[workspace stringByAppendingPathComponent:@"changed.txt"]]);
            replaceCommand(@"ls", @"berrry_fx_foreground_fixture", false);
            atomic_store(&foregroundFixtureMode, 2);
            XCTAssertEqual(probe("ls", workspace.fileSystemRepresentation, environment, fileno(output), fileno(errors), 0, 0), 0);
            XCTAssertTrue([capture(output) containsString:@"PATH=/usr/bin:/bin HOME=absent LC_ALL=C"]);
            ftruncate(fileno(output), 0); rewind(output);
            atomic_store(&foregroundFixtureMode, 3);
            XCTAssertEqual(probe("ls", workspace.fileSystemRepresentation, environment, fileno(output), fileno(errors), 0, 0), 0);
            XCTAssertTrue([capture(output) containsString:@"exit_code=0"]);
            ftruncate(fileno(output), 0); rewind(output);
            atomic_store(&foregroundFixtureMode, 0);
            XCTAssertEqual(probe("ls", workspace.fileSystemRepresentation, environment, fileno(output), fileno(errors), 0, 0), 1);
            XCTAssertEqualObjects(capture(errors), @"DirectOutputLimitExceeded");
            ftruncate(fileno(errors), 0); rewind(errors);
            for (int mode = 4; mode <= 5; mode++) {
                atomic_store(&foregroundFixtureMode, mode);
                // Each wc produces nine raw bytes. Include both intermediate
                // links and final output: 65,518 + 9 + 9 == 65,536.
                XCTAssertEqual(probe("ls | wc -c | wc -c", workspace.fileSystemRepresentation, environment, fileno(output), fileno(errors), 0, 0), mode == 4 ? 0 : 1);
                if (mode == 4) XCTAssertTrue([capture(output) containsString:@"<stdout>\n9\n</stdout>"]);
                else XCTAssertEqualObjects(capture(errors), @"DirectOutputLimitExceeded");
                ftruncate(fileno(output), 0); rewind(output);
                ftruncate(fileno(errors), 0); rewind(errors);
            }
            atomic_store(&foregroundFixtureMode, 0);
            XCTAssertEqual(probe("ls | wc -c", workspace.fileSystemRepresentation, environment, fileno(output), fileno(errors), 0, 0), 1);
            XCTAssertEqualObjects(capture(errors), @"DirectOutputLimitExceeded");
            ftruncate(fileno(errors), 0); rewind(errors);
            atomic_store(&foregroundFixtureMode, 1);
            atomic_store(&foregroundFixtureStarted, false);
            XCTAssertEqual(probe("ls | wc -c", workspace.fileSystemRepresentation, environment, fileno(output), fileno(errors), 100, 0), 1);
            XCTAssertTrue(atomic_load(&foregroundFixtureStarted));
            XCTAssertEqualObjects(capture(errors), @"TimeoutExpired");
            ftruncate(fileno(errors), 0); rewind(errors);
            atomic_store(&foregroundFixtureStarted, false);
            XCTAssertEqual(probe("ls | wc -c", workspace.fileSystemRepresentation, environment, fileno(output), fileno(errors), 0, 2), 1);
            XCTAssertTrue(atomic_load(&foregroundFixtureStarted));
            XCTAssertEqualObjects(capture(errors), @"Cancelled");
            ftruncate(fileno(errors), 0); rewind(errors);
            replaceCommand(@"ls", @"ls_main", false);
            XCTAssertEqual(probe("ls", workspace.fileSystemRepresentation, environment, fileno(output), fileno(errors), 0, 0), 0);
            XCTAssertTrue([capture(output) containsString:@"foreground-file.txt"]);
        }
        if (output) fclose(output);
        if (errors) fclose(errors);
        [NSFileManager.defaultManager removeItemAtPath:workspace error:nil];
        metered(NULL); pipeline(NULL); configure(NULL);
        [finished fulfill];
    });
    [self waitForExpectations:@[finished] timeout:40];
}
- (void)testZigPipelineUsesOneBerrryJob {
    NSBundle *bundle = NSBundle.mainBundle;
    NSString *path = [bundle.privateFrameworksPath stringByAppendingPathComponent:@"FxEmbedded.framework/FxEmbedded"];
    void *library = dlopen(path.fileSystemRepresentation, RTLD_NOW | RTLD_LOCAL);
    XCTAssertTrue(library != NULL); if (!library) return;
    void (*configure)(const BerrryProcessAPI *) = dlsym(library, "berrry_fx_set_process_api");
    void (*pipeline)(BerrryPipelineStart) = dlsym(library, "berrry_fx_set_pipeline_start");
    int (*probe)(int, const int *, const char *const *const *, const char *const *, const char *, int, int, int) = dlsym(library, "berrry_fx_pipeline_probe");
    XCTAssertTrue(configure && pipeline && probe); if (!configure || !pipeline || !probe) return;
    NSString *wasm = [[NSBundle bundleForClass:self.class] pathForResource:@"copy" ofType:@"wasm"];
    XCTAssertNotNil(wasm); if (!wasm) return;
    XCTestExpectation *finished = [self expectationWithDescription:@"Zig pipeline adapter completes"];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        BerrryProcessAPI api = {berrry_process_start, berrry_process_cancel, berrry_process_wait};
        configure(&api); pipeline(berrry_process_start_pipeline);
        const char *environment[] = {"PIPELINE_VALUE=from-zig", NULL};
        const char *cwd = NSTemporaryDirectory().fileSystemRepresentation;
        const char *producer[] = {"js", "-e", "print(args[0]);print(args[1]);print(env.PIPELINE_VALUE);print('p'.repeat(1024*1024))", "literal | $HOME", ""};
        const char *copy[] = {"wasm3", wasm.fileSystemRepresentation};
        const char *consumer[] = {"cat"};
        const char *const *stages[] = {producer, copy, consumer};
        const int counts[] = {5, 2, 1};
        FILE *output = tmpfile(), *errors = tmpfile();
        XCTAssertTrue(output && errors);
        if (output && errors) {
            XCTAssertEqual(probe(3, counts, stages, environment, cwd, fileno(output), fileno(errors), 0), 0);
            NSString *payload = [@"" stringByPaddingToLength:1024 * 1024 withString:@"p" startingAtIndex:0];
            NSString *expected = [NSString stringWithFormat:@"literal | $HOME\n\nfrom-zig\n%@\n", payload];
            XCTAssertEqualObjects(capture(output), expected);
            XCTAssertEqualObjects(capture(errors), @"");
            ftruncate(fileno(output), 0); rewind(output);
            const char *fail[] = {"js", "-e", "throw new Error('pipeline-last-failed')"};
            const char *const *failed[] = {consumer, fail};
            const int failedCounts[] = {1, 3};
            XCTAssertEqual(probe(2, failedCounts, failed, environment, cwd, fileno(output), fileno(errors), 0), 1);
            XCTAssertTrue([capture(errors) containsString:@"pipeline-last-failed"]);
            ftruncate(fileno(errors), 0); rewind(errors);
            const char *loop[] = {"js", "-e", "while(true){}"};
            const char *const *blocked[] = {loop, consumer};
            const int blockedCounts[] = {3, 1};
            XCTAssertEqual(probe(2, blockedCounts, blocked, environment, cwd, fileno(output), fileno(errors), 1), 0);
            const char *echo[] = {"echo", "recovered"};
            const char *const *recovery[] = {echo, consumer};
            const int recoveryCounts[] = {2, 1};
            XCTAssertEqual(probe(2, recoveryCounts, recovery, environment, cwd, fileno(output), fileno(errors), 0), 0);
            XCTAssertEqualObjects(capture(output), @"recovered\n");
        }
        if (output) fclose(output);
        if (errors) fclose(errors);
        pipeline(NULL); configure(NULL);
        [finished fulfill];
    });
    [self waitForExpectations:@[finished] timeout:40];
}
- (void)testZigProcessDispatchUsesBerrryJobs {
    NSBundle *bundle = NSBundle.mainBundle;
    NSString *path = [bundle.privateFrameworksPath stringByAppendingPathComponent:@"FxEmbedded.framework/FxEmbedded"];
    void *library = dlopen(path.fileSystemRepresentation, RTLD_NOW | RTLD_LOCAL);
    XCTAssertTrue(library != NULL); if (!library) return;
    void (*configure)(const BerrryProcessAPI *) = dlsym(library, "berrry_fx_set_process_api");
    int (*probe)(int, const char *const *, const char *const *, const char *, int, int, int) = dlsym(library, "berrry_fx_process_probe");
    XCTAssertTrue(configure && probe); if (!configure || !probe) return;
    NSString *wasm = [[NSBundle bundleForClass:self.class] pathForResource:@"copy" ofType:@"wasm"];
    NSString *loop = [[NSBundle bundleForClass:self.class] pathForResource:@"loop" ofType:@"wasm"];
    XCTAssertTrue(wasm && loop); if (!wasm || !loop) return;
    XCTestExpectation *finished = [self expectationWithDescription:@"Zig subprocess adapter finishes"];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        BerrryProcessAPI api = {berrry_process_start, berrry_process_cancel, berrry_process_wait};
        configure(&api);
        const char *environment[] = {"BRIDGE_VALUE=from-fx", NULL};
        const char *cwd = NSTemporaryDirectory().fileSystemRepresentation;
        FILE *output = tmpfile(), *errors = tmpfile();
        XCTAssertTrue(output && errors);
        if (output && errors) {
            const char *native[] = {"echo", "literal | $HOME"};
            XCTAssertEqual(probe(2, native, environment, cwd, fileno(output), fileno(errors), 0), 0);
            XCTAssertEqualObjects(capture(output), @"literal | $HOME\n");
            // Resolve cwd in the calling thread before the job is queued.
            // Directory handles and relative paths must select the same files.
            NSString *workspace = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
            XCTAssertTrue([NSFileManager.defaultManager createDirectoryAtPath:workspace withIntermediateDirectories:YES attributes:nil error:nil]);
            XCTAssertTrue([@"workspace-file\n" writeToFile:[workspace stringByAppendingPathComponent:@"cwd.txt"] atomically:YES encoding:NSUTF8StringEncoding error:nil]);
            XCTAssertTrue([NSFileManager.defaultManager createDirectoryAtPath:[workspace stringByAppendingPathComponent:@"target/nested"] withIntermediateDirectories:YES attributes:nil error:nil]);
            XCTAssertTrue([@"symlink-parent\n" writeToFile:[workspace stringByAppendingPathComponent:@"target/cwd.txt"] atomically:YES encoding:NSUTF8StringEncoding error:nil]);
            XCTAssertTrue([NSFileManager.defaultManager createSymbolicLinkAtPath:[workspace stringByAppendingPathComponent:@"link"] withDestinationPath:@"target/nested" error:nil]);
            const char *relativeFile[] = {"cat", "cwd.txt"};
            ftruncate(fileno(output), 0); rewind(output);
            XCTAssertEqual(probe(2, relativeFile, environment, workspace.fileSystemRepresentation, fileno(output), fileno(errors), 2), 0);
            XCTAssertEqualObjects(capture(output), @"workspace-file\n");
            NSString *hostDirectory = NSFileManager.defaultManager.currentDirectoryPath;
            int changed = pthread_chdir_np(workspace.fileSystemRepresentation);
            XCTAssertEqual(changed, 0);
            if (changed == 0) {
                ftruncate(fileno(output), 0); rewind(output);
                XCTAssertEqual(probe(2, relativeFile, environment, ".", fileno(output), fileno(errors), 0), 0);
                XCTAssertEqualObjects(capture(output), @"workspace-file\n");
                ftruncate(fileno(output), 0); rewind(output);
                XCTAssertEqual(probe(2, relativeFile, environment, "link/..", fileno(output), fileno(errors), 0), 0);
                XCTAssertEqualObjects(capture(output), @"symlink-parent\n");
                ftruncate(fileno(output), 0); rewind(output);
                XCTAssertNotEqual(probe(2, relativeFile, environment, "missing-directory", fileno(output), fileno(errors), 0), 0);
                XCTAssertEqualObjects(capture(output), @"");
                XCTAssertEqual(pthread_fchdir_np(-1), 0);
            }
            XCTAssertEqualObjects(NSFileManager.defaultManager.currentDirectoryPath, hostDirectory);
            [NSFileManager.defaultManager removeItemAtPath:workspace error:nil];
            ftruncate(fileno(output), 0); rewind(output);
            const char *js[] = {"js", "-e", "print(env.BRIDGE_VALUE);print(args[0])", ""};
            XCTAssertEqual(probe(4, js, environment, cwd, fileno(output), fileno(errors), 0), 0);
            XCTAssertEqualObjects(capture(output), @"from-fx\n\n");
            ftruncate(fileno(output), 0); rewind(output);
            const char *copy[] = {"wasm3", wasm.fileSystemRepresentation};
            XCTAssertEqual(probe(2, copy, environment, cwd, fileno(output), fileno(errors), 0), 0);
            XCTAssertEqualObjects(capture(output), @"");
            XCTAssertEqualObjects(capture(errors), @"");
            const char *blocked[] = {"cat"};
            XCTAssertEqual(probe(1, blocked, environment, cwd, fileno(output), fileno(errors), 1), 0);
            const char *cpu[] = {"wasm3", loop.fileSystemRepresentation};
            XCTAssertEqual(probe(2, cpu, environment, cwd, fileno(output), fileno(errors), 1), 0);
            XCTAssertEqual(probe(2, native, environment, cwd, fileno(output), fileno(errors), 0), 0);
            XCTAssertEqualObjects(capture(output), @"literal | $HOME\n");
        }
        if (output) fclose(output);
        if (errors) fclose(errors);
        configure(NULL);
        [finished fulfill];
    });
    [self waitForExpectations:@[finished] timeout:35];
}
- (void)testHeadlessStartupCancellationAndRecovery {
    NSBundle *bundle = NSBundle.mainBundle;
    void *library = dlopen([[bundle.privateFrameworksPath stringByAppendingPathComponent:@"FxEmbedded.framework/FxEmbedded"] fileSystemRepresentation], RTLD_NOW | RTLD_LOCAL);
    XCTAssertTrue(library != NULL); if (!library) return;
    typedef int (*RunCancellable)(int, char **, char **, int, int, int, int (*)(void *), void *);
    RunCancellable run = dlsym(library, "berrry_fx_run_cancellable");
    cancelEmbeddedAsk = dlsym(library, "berrry_fx_cancel_ask");
    XCTAssertTrue(run && cancelEmbeddedAsk); if (!run || !cancelEmbeddedAsk) return;
    int listener = socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in address = {0}; address.sin_len = sizeof(address);
    address.sin_family = AF_INET; address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    XCTAssertEqual(bind(listener, (struct sockaddr *)&address, sizeof(address)), 0);
    XCTAssertEqual(listen(listener, 4), 0);
    socklen_t length = sizeof(address);
    XCTAssertEqual(getsockname(listener, (struct sockaddr *)&address, &length), 0);
    NSString *base = [NSString stringWithFormat:@"http://127.0.0.1:%u", ntohs(address.sin_port)];
    NSString *home = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    XCTAssertTrue([NSFileManager.defaultManager createDirectoryAtPath:home withIntermediateDirectories:YES attributes:nil error:nil]);
    XCTestExpectation *finished = [self expectationWithDescription:@"Queued and starting asks honour cancellation"];
    NSThread *worker = [[NSThread alloc] initWithBlock:^{
        NSString *homeEnv = [@"HOME=" stringByAppendingString:home];
        NSString *baseEnv = [@"FX_GATEWAY_BASE_URL=" stringByAppendingString:base];
        NSString *chatEnv = [@"FX_GATEWAY_CHAT_URL=" stringByAppendingString:[base stringByAppendingString:@"/v3/ai/language-model"]];
        char *environment[] = {(char *)homeEnv.UTF8String, (char *)baseEnv.UTF8String, (char *)chatEnv.UTF8String,
            "AI_GATEWAY_API_KEY=e2e-placeholder", "FX_MODEL=openai/gpt-5", "FX_SKIP_ONBOARDING=1",
            "FX_AUTO_UPGRADE=0", "FX_DISABLE_KEYCHAIN=1", "TERM=dumb", "NO_COLOR=1", NULL};
        char *args[] = {"fx", "ask", "--no-save", "Must never reach the gateway", NULL};
        FILE *input = tmpfile(), *output = tmpfile(), *errors = tmpfile();
        struct sigaction before[7];
        for (size_t i = 0; i < 7; i++) XCTAssertEqual(sigaction(observedSignals[i], NULL, &before[i]), 0);
        atomic_store(&startupThreadFailure, 0);
        for (int mode = 1; mode <= 2; mode++) {
            XCTAssertEqual(run(4, args, environment, fileno(input), fileno(output), fileno(errors), startupCancellation, &mode), 130);
            XCTAssertEqualObjects(capture(output), @"");
            XCTAssertEqualObjects(capture(errors), @"");
        }
        XCTAssertEqual(atomic_load(&startupThreadFailure), 0);
        struct pollfd pending = {listener, POLLIN, 0};
        XCTAssertEqual(poll(&pending, 1, 0), 0, @"Cancelled startup must not make a model request");
        int mode = 0;
        char *version[] = {"fx", "--version", NULL};
        XCTAssertEqual(run(2, version, environment, fileno(input), fileno(output), fileno(errors), startupCancellation, &mode), 0);
        for (size_t i = 0; i < 7; i++) {
            struct sigaction after;
            XCTAssertEqual(sigaction(observedSignals[i], NULL, &after), 0);
            XCTAssertTrue(after.sa_handler == before[i].sa_handler);
            XCTAssertEqual(after.sa_flags, before[i].sa_flags);
            XCTAssertEqual(after.sa_mask, before[i].sa_mask);
        }
        close(listener); fclose(input); fclose(output); fclose(errors);
        [NSFileManager.defaultManager removeItemAtPath:home error:nil];
        [finished fulfill];
    }];
    worker.stackSize = 8 * 1024 * 1024; [worker start];
    XCTWaiterResult result = [XCTWaiter waitForExpectations:@[finished] timeout:10];
    XCTAssertEqual(result, XCTWaiterResultCompleted);
    if (result == XCTWaiterResultCompleted) [self runHeadlessGatewayWithCancellation:0];
    else cancelEmbeddedAsk();
}
- (void)testHeadlessAskResumesSavedContext {
    self.persistSessionProbe = YES; self.retainSavedSession = YES;
    @try {
        [self runHeadlessGatewayWithCancellation:0];
        XCTAssertNotNil(self.savedSessionID);
        if (self.savedSessionID) [self runHeadlessGatewayWithCancellation:0];
    } @finally {
        self.persistSessionProbe = NO; self.retainSavedSession = NO;
        self.savedSessionHome = nil; self.savedSessionID = nil;
    }
}
- (void)testHeadlessAskPersistsBrowsableSession {
    self.persistSessionProbe = YES;
    @try { [self runHeadlessGatewayWithCancellation:0]; }
    @finally { self.persistSessionProbe = NO; }
}
- (void)testHeadlessAskReadsFileAndRunsNativeCommand {
    [self runHeadlessGatewayWithCancellation:0];
}
- (void)testHeadlessAskCancellationAndRecovery {
    [self runHeadlessGatewayWithCancellation:1]; // No HTTP response headers.
    [self runHeadlessGatewayWithCancellation:2]; // SSE stream stalls mid-answer.
    [self runHeadlessGatewayWithCancellation:0]; // Same library handles a new ask.
}
- (void)runHeadlessGatewayWithCancellation:(int)cancelStage {
    [self runHeadlessGatewayWithCancellation:cancelStage throughJS:NO];
}
- (void)testJavaScriptCallsFxWithNativeToolsCancellationAndRecovery {
    [self runHeadlessGatewayWithCancellation:0 throughJS:YES];
    [self runHeadlessGatewayWithCancellation:1 throughJS:YES];
    [self runHeadlessGatewayWithCancellation:2 throughJS:YES];
    [self runHeadlessGatewayWithCancellation:0 throughJS:YES];
}
- (void)testFxInsideNativePipelineRunsToolsCancelsAndRecovers {
    self.pipelineProbe = YES; self.pipedInputSeen = NO;
    @try {
        [self runHeadlessGatewayWithCancellation:0];
        NSLog(@"BERRRY_PIPED_STDIN reached the model request: %@", self.pipedInputSeen ? @"yes" : @"no");
        [self runHeadlessGatewayWithCancellation:1];
        [self runHeadlessGatewayWithCancellation:2];
        [self runHeadlessGatewayWithCancellation:0];
    } @finally { self.pipelineProbe = NO; }
}
- (void)testInteractiveFileApprovalDenialEOFCancellationAndRecovery {
    for (int mode = 3; mode <= 6; ++mode)
        [self runHeadlessGatewayWithCancellation:0 throughJS:NO mutating:mode];
    // A terminal run must not leave interactive permission enabled for automation.
    [self runHeadlessGatewayWithCancellation:0 throughJS:YES mutating:2];
    [self runHeadlessGatewayWithCancellation:0 throughJS:NO mutating:3];
}
- (void)testHeadlessWriteReviewRefusalLeavesFileAbsent {
    [self runHeadlessGatewayWithCancellation:0 throughJS:NO mutating:2];
    [self runHeadlessGatewayWithCancellation:0 throughJS:YES mutating:2];
}
- (void)testHeadlessAgentWritesEditsAndReadsWorkspaceFiles {
    [self runHeadlessGatewayWithCancellation:0 throughJS:NO mutating:YES];
    [self runHeadlessGatewayWithCancellation:0 throughJS:YES mutating:YES];
}
- (void)runHeadlessGatewayWithCancellation:(int)cancelStage throughJS:(BOOL)throughJS {
    [self runHeadlessGatewayWithCancellation:cancelStage throughJS:throughJS mutating:NO];
}
- (void)runHeadlessGatewayWithCancellation:(int)cancelStage throughJS:(BOOL)throughJS mutating:(int)mutating {
    NSBundle *bundle = NSBundle.mainBundle;
    struct sigaction before[7];
    for (size_t i = 0; i < 7; i++) XCTAssertEqual(sigaction(observedSignals[i], NULL, &before[i]), 0);
    BOOL resuming = self.persistSessionProbe && self.savedSessionID != nil;
    NSString *home = resuming ? self.savedSessionHome : [[NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString] stringByResolvingSymlinksInPath];
    XCTAssertTrue([NSFileManager.defaultManager createDirectoryAtPath:home withIntermediateDirectories:YES attributes:nil error:nil]);
    NSString *file = [home stringByAppendingPathComponent:@"agent-input.txt"];
    NSString *written = [home stringByAppendingPathComponent:@"agent-output.txt"];
    BOOL refusal = mutating == 2 || mutating >= 4;
    int targetChats = mutating == 4 || mutating == 6 ? 2 : refusal ? 1 : mutating ? 4 : 3;
    XCTAssertTrue([@"BERRRY_LOCAL_FILE_72819" writeToFile:file atomically:YES encoding:NSUTF8StringEncoding error:nil]);
    int listener = socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in address = {0}; address.sin_len = sizeof(address);
    address.sin_family = AF_INET; address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    XCTAssertEqual(bind(listener, (struct sockaddr *)&address, sizeof(address)), 0);
    XCTAssertEqual(listen(listener, 4), 0);
    socklen_t length = sizeof(address);
    XCTAssertEqual(getsockname(listener, (struct sockaddr *)&address, &length), 0);
    NSString *base = [NSString stringWithFormat:@"http://127.0.0.1:%u", ntohs(address.sin_port)];
    XCTestExpectation *served = [self expectationWithDescription:@"Three gateway turns with actual local tool results"];
    __block BerrryCommandJob *agentJob = nil;
    dispatch_semaphore_t jobReady = dispatch_semaphore_create(0);
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        int chats = 0, reviews = 0;
        for (int request = 0; request < 24 && chats < targetChats; request++) {
            struct pollfd ready = {listener, POLLIN, 0};
            if (poll(&ready, 1, 15000) != 1) break;
            int client = accept(listener, NULL, NULL);
            struct timeval timeout = {5, 0};
            setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
            NSMutableData *bytes = [NSMutableData data];
            NSString *header = nil; NSUInteger bodyStart = 0, bodyLength = 0;
            while (bytes.length < 2 * 1024 * 1024) {
                char buffer[4096]; ssize_t count = read(client, buffer, sizeof(buffer));
                if (count <= 0) break;
                [bytes appendBytes:buffer length:(NSUInteger)count];
                if (!header) {
                    NSRange end = [bytes rangeOfData:[@"\r\n\r\n" dataUsingEncoding:NSUTF8StringEncoding] options:0 range:NSMakeRange(0, bytes.length)];
                    if (end.location != NSNotFound) {
                        bodyStart = NSMaxRange(end);
                        header = [[NSString alloc] initWithData:[bytes subdataWithRange:NSMakeRange(0, bodyStart)] encoding:NSUTF8StringEncoding];
                        for (NSString *line in [header componentsSeparatedByString:@"\r\n"])
                            if ([line.lowercaseString hasPrefix:@"content-length:"]) bodyLength = [[line substringFromIndex:15] integerValue];
                    }
                }
                if (header && bytes.length >= bodyStart + bodyLength) break;
            }
            // Fx opens idle (pre)connections it may close without a request.
            if (!header) { close(client); continue; }
            NSLog(@"FXFIXTURE %@", [header componentsSeparatedByString:@"\r\n"].firstObject);
            NSString *body;
            NSString *type = @"application/json";
            if ([header hasPrefix:@"POST "]) {
                NSDictionary *payload = [NSJSONSerialization JSONObjectWithData:[bytes subdataWithRange:NSMakeRange(bodyStart, bytes.length - bodyStart)] options:0 error:nil];
                BOOL review = NO;
                for (NSDictionary *tool in payload[@"tools"]) if ([tool[@"name"] isEqual:@"permission_decision"]) review = YES;
                NSArray *events;
                // Fx v0.0.14 titles saved sessions with a separate, tool-less
                // request; answer it without counting it as an agent turn.
                BOOL title = !review && [payload[@"tools"] count] == 0;
                if (title) {
                    events = @[@{@"type":@"text-delta", @"id":@"title_1", @"delta":@"Berrry fixture session"},
                               @{@"type":@"finish", @"finishReason":@{@"unified":@"stop", @"raw":@"stop"}}];
                } else if (review) {
                    reviews++;
                    XCTAssertTrue(mutating != 0);
                    // The first write must remain absent until its review completes.
                    if (reviews == 1) XCTAssertFalse([NSFileManager.defaultManager fileExistsAtPath:written]);
                    events = @[
                        // Fx v0.0.14 reviewer contract: decision is clear|caution, no other fields.
                        @{@"type":@"tool-call", @"toolCallId":@"review", @"toolName":@"permission_decision", @"input":@{@"decision":mutating >= 2 ? @"caution" : @"clear", @"rationale":@"Controlled temporary workspace mutation fixture."}},
                        @{@"type":@"finish", @"finishReason":@{@"unified":@"tool-calls", @"raw":@"tool-calls"}}
                    ];
                } else {
                    chats++;
                    if (cancelStage) {
                        if (cancelStage == 2) {
                            const char *partial = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {\"type\":\"text-delta\",\"id\":\"answer_1\",\"delta\":\"partial answer\"}\n\n";
                            XCTAssertEqual(send(client, partial, strlen(partial), MSG_NOSIGNAL), (ssize_t)strlen(partial));
                        }
                        usleep(100000); // Leave the production request waiting on network input.
                        dispatch_semaphore_wait(jobReady, DISPATCH_TIME_FOREVER);
                        [agentJob cancel];
                        struct pollfd stopped = {client, POLLIN, 0};
                        XCTAssertEqual(poll(&stopped, 1, 2000), 1, @"Cancelled ask must close its connection promptly");
                        char byte;
                        XCTAssertEqual(read(client, &byte, 1), 0);
                        close(client);
                        break;
                    }
                    XCTAssertFalse([header.lowercaseString containsString:@"transfer-encoding: chunked"], @"Fixture requires a bounded Content-Length request");
                    XCTAssertNotNil(payload);
                    if ([[[NSString alloc] initWithData:bytes encoding:NSUTF8StringEncoding] containsString:@"BERRRY_PIPED_STDIN"])
                        self.pipedInputSeen = YES;
                    if (resuming && chats == 1) {
                        NSString *requestText = [[NSString alloc] initWithData:bytes encoding:NSUTF8StringEncoding];
                        XCTAssertTrue([requestText containsString:@"BERRRY_AGENT_LOOP_OK"], @"Resume must include the saved assistant answer");
                        XCTAssertTrue([requestText containsString:@"BERRRY_RESUME_PROMPT"], @"Resume must include the new prompt");
                        XCTAssertTrue([requestText containsString:@"Read the requested local file"], @"Resume must retain the original user prompt");
                    }
                    if (!mutating && chats == 2) {
                        NSString *requestText = [[NSString alloc] initWithData:bytes encoding:NSUTF8StringEncoding];
                        XCTAssertTrue([requestText containsString:@"BERRRY_LOCAL_FILE_72819"], @"Second request must contain the real read_file result");
                    }
                    if (!mutating && chats == 3) {
                        NSString *requestText = [[NSString alloc] initWithData:bytes encoding:NSUTF8StringEncoding];
                        XCTAssertTrue([requestText containsString:@"BERRRY_NATIVE_42911"], @"Third request must contain real native command output");
                    }
                    events = chats == 1 ? @[
                        @{@"type":@"tool-call", @"toolCallId":@"local_read", @"toolName":@"read_file", @"input":@{@"path":file}},
                        @{@"type":@"finish", @"finishReason":@{@"unified":@"tool-calls", @"raw":@"tool-calls"}}
                    ] : chats == 2 ? @[
                        // Fx v0.0.14 replaced run_command with the managed `shell` tool.
                        @{@"type":@"tool-call", @"toolCallId":@"local_command", @"toolName":@"shell", @"input":@{@"request":@{@"action":@"run", @"command":@"printf 'BERRRY_%s' 'NATIVE_42911'"}}},
                        @{@"type":@"finish", @"finishReason":@{@"unified":@"tool-calls", @"raw":@"tool-calls"}}
                    ] : @[
                        @{@"type":@"text-delta", @"id":@"answer_1", @"delta":@"BERRRY_AGENT_LOOP_OK"},
                        @{@"type":@"finish", @"finishReason":@{@"unified":@"stop", @"raw":@"stop"}, @"usage":@{@"inputTokens":@{@"total":@3}, @"outputTokens":@{@"total":@5}}}
                    ];
                    if (mutating) {
                        if ((mutating == 1 || mutating == 3) && chats == 2) XCTAssertEqualObjects([NSString stringWithContentsOfFile:written encoding:NSUTF8StringEncoding error:nil], @"BERRRY_WRITE_ORIGINAL\n", @"%@", payload);
                        if ((mutating == 1 || mutating == 3) && chats >= 3) XCTAssertEqualObjects([NSString stringWithContentsOfFile:written encoding:NSUTF8StringEncoding error:nil], @"BERRRY_WRITE_EDITED\n", @"%@", payload);
                        if ((mutating == 1 || mutating == 3) && chats == 4) {
                            NSString *requestText = [[NSString alloc] initWithData:bytes encoding:NSUTF8StringEncoding];
                            XCTAssertTrue([requestText containsString:@"BERRRY_WRITE_EDITED"]);
                        }
                        NSDictionary *tool = chats == 1 ? @{ @"type":@"tool-call", @"toolCallId":@"local_write", @"toolName":@"write_file", @"input":@{@"path":written, @"content":@"BERRRY_WRITE_ORIGINAL\n"} }
                            : chats == 2 ? @{ @"type":@"tool-call", @"toolCallId":@"local_edit", @"toolName":@"edit_file", @"input":@{@"path":written, @"old_string":@"ORIGINAL", @"new_string":@"EDITED"} }
                            : @{ @"type":@"tool-call", @"toolCallId":@"read_written", @"toolName":@"read_file", @"input":@{@"path":written} };
                        events = chats < 4 ? @[tool, @{ @"type":@"finish", @"finishReason":@{@"unified":@"tool-calls", @"raw":@"tool-calls"} }]
                            : @[@{@"type":@"text-delta", @"id":@"answer_1", @"delta":@"BERRRY_AGENT_LOOP_OK"}, @{@"type":@"finish", @"finishReason":@{@"unified":@"stop", @"raw":@"stop"}}];
                    }
                }
                if ((mutating == 4 || mutating == 6) && chats == 2) {
                    XCTAssertFalse([NSFileManager.defaultManager fileExistsAtPath:written]);
                    events = @[@{@"type":@"text-delta", @"id":@"answer_1", @"delta":@"BERRRY_PERMISSION_DENIED"}, @{@"type":@"finish", @"finishReason":@{@"unified":@"stop", @"raw":@"stop"}}];
                }
                NSMutableString *stream = [NSMutableString string];
                for (NSDictionary *event in events) {
                    NSString *json = [[NSString alloc] initWithData:[NSJSONSerialization dataWithJSONObject:event options:0 error:nil] encoding:NSUTF8StringEncoding];
                    [stream appendFormat:@"data: %@\n\n", json];
                }
                [stream appendString:@"data: [DONE]\n\n"]; body = stream; type = @"text/event-stream";
            } else if ([header hasPrefix:@"GET /coding-agent/v1/credits"]) {
                // Fx v0.0.20 reads the balance alongside the model catalog.
                body = @"{\"balance\":\"10\",\"total_used\":\"0\"}";
            } else {
                XCTAssertTrue([header containsString:@"/coding-agent/v1/models"], @"Unexpected gateway request: %@", header);
                body = @"{\"data\":[{\"id\":\"openai/gpt-5\",\"type\":\"language\",\"tags\":[\"tool-use\"]}]}";
            }
            NSData *content = [body dataUsingEncoding:NSUTF8StringEncoding];
            NSMutableData *response = [[[NSString stringWithFormat:@"HTTP/1.1 200 OK\r\nContent-Type: %@\r\nContent-Length: %lu\r\nConnection: close\r\n\r\n", type, (unsigned long)content.length] dataUsingEncoding:NSUTF8StringEncoding] mutableCopy];
            [response appendData:content];
            NSUInteger sent = 0;
            while (sent < response.length) {
                ssize_t count = send(client, (const char *)response.bytes + sent, response.length - sent, MSG_NOSIGNAL);
                if (count <= 0) break;
                sent += (NSUInteger)count;
            }
            XCTAssertEqual(sent, response.length); close(client);
        }
        close(listener); XCTAssertEqual(chats, cancelStage ? 1 : targetChats);
        // Fx v0.0.14 auto mode applies in-workspace edits without a model
        // review; the refusal/approval cases run in ask mode instead.
        if (mutating) XCTAssertEqual(reviews, 0);
        [served fulfill];
    });
    XCTestExpectation *finished = [self expectationWithDescription:@"Production fx ask completes model/tool loop"];
    NSDictionary *jobEnvironment = @{
        @"HOME":home, @"FX_GATEWAY_BASE_URL":base,
        @"FX_GATEWAY_CHAT_URL":[base stringByAppendingString:@"/v3/ai/language-model"],
        @"AI_GATEWAY_API_KEY":@"e2e-placeholder", @"FX_MODEL":@"openai/gpt-5", @"FX_SKIP_ONBOARDING":@"1",
        @"FX_AUTO_UPGRADE":@"0", @"FX_DISABLE_KEYCHAIN":@"1", @"TERM":@"dumb", @"NO_COLOR":@"1"
    };
    if (mutating >= 2) {
        NSMutableDictionary *askMode = [jobEnvironment mutableCopy];
        askMode[@"FX_PERMISSION_MODE"] = @"ask";
        jobEnvironment = askMode;
    }
    NSString *prompt = mutating ? @"Create agent-output.txt, edit ORIGINAL to EDITED, and read back the result." : @"Read the requested local file and report completion.";
    if (resuming) prompt = @"BERRRY_RESUME_PROMPT: repeat the local checks using the saved context.";
    NSError *startError;
    if (mutating >= 3) {
        agentJob = BerrryStartFxTerminalCommand(@[@"fx", @"ask", @"--no-save", prompt], home, jobEnvironment, &startError);
    } else if (throughJS) {
        NSString *source = @"const r = exec(['fx','ask','--no-save',args[0]]); print(r.stdout); if (r.status !== 0) throw Error(r.stderr);";
        agentJob = BerrryStartJSCommand(@[@"js", @"-e", source, prompt], home, jobEnvironment, &startError);
    } else if (self.pipelineProbe) {
        // Upstream native stage, Fx running its own native tools mid-pipeline,
        // and a downstream native stage on the same serialized command queue.
        agentJob = BerrryStartMixedPipeline(@[@[@"echo", @"BERRRY_PIPED_STDIN"], @[@"fx", @"ask", @"--no-save", prompt], @[@"cat"]],
                                            home, jobEnvironment, 80, 24, &startError);
    } else agentJob = BerrryStartFxCommand(resuming ? @[@"fx", @"ask", @"--resume", self.savedSessionID, @"--", prompt] : self.persistSessionProbe ? @[@"fx", @"ask", @"--", prompt] : @[@"fx", @"ask", @"--no-save", prompt], home, jobEnvironment, bundle, &startError);
    XCTAssertNotNil(agentJob, @"%@", startError);
    dispatch_semaphore_signal(jobReady);
    if (mutating < 3) [agentJob finishInput];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSMutableData *output = [NSMutableData data], *errors = [NSMutableData data];
        NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:30];
        NSUInteger answered = 0;
        NSDate *cancelledAt = nil;
        while (!agentJob.finished && deadline.timeIntervalSinceNow > 0) {
            [output appendData:agentJob.readOutput]; [errors appendData:agentJob.readError];
            NSString *prompts = [[NSString alloc] initWithData:errors encoding:NSUTF8StringEncoding] ?: @"";
            NSUInteger count = [prompts componentsSeparatedByString:@"Approve? [y/N] "].count - 1;
            if (mutating >= 3 && count > answered) {
                XCTAssertTrue([prompts containsString:@"agent-output.txt"], @"%@", prompts);
                XCTAssertTrue([prompts containsString:@"+ BERRRY_WRITE_ORIGINAL"], @"%@", prompts);
                if (!answered) XCTAssertFalse([NSFileManager.defaultManager fileExistsAtPath:written]);
                answered = count;
                if (mutating == 5) { cancelledAt = NSDate.date; [agentJob cancel]; }
                else if (mutating == 6) [agentJob finishInput];
                else {
                    NSData *answer = [(mutating == 3 ? @"y\n" : @"n\n") dataUsingEncoding:NSUTF8StringEncoding];
                    XCTAssertEqual([agentJob writeInput:answer], (NSInteger)answer.length);
                }
            }
            usleep(1000);
        }
        if (mutating >= 3) XCTAssertEqual(answered, mutating == 3 ? 2 : 1);
        if (cancelledAt) XCTAssertLessThan(-cancelledAt.timeIntervalSinceNow, 2.0);
        XCTAssertTrue(agentJob.finished);
        if (!agentJob.finished) [agentJob cancel];
        [output appendData:agentJob.readOutput]; [errors appendData:agentJob.readError];
        NSString *text = [[NSString alloc] initWithData:output encoding:NSUTF8StringEncoding];
        NSString *errorText = [[NSString alloc] initWithData:errors encoding:NSUTF8StringEncoding];
        XCTAssertEqual(agentJob.exitStatus, cancelStage || mutating == 5 ? 130 : mutating == 2 ? 1 : 0, @"%@", errorText);
        if (cancelStage || refusal) XCTAssertFalse([text containsString:@"BERRRY_AGENT_LOOP_OK"]);
        else XCTAssertTrue([text containsString:@"BERRRY_AGENT_LOOP_OK"], @"stdout=%@ stderr=%@", text, errorText);
        if (refusal) {
            XCTAssertFalse([NSFileManager.defaultManager fileExistsAtPath:written]);
            if (mutating == 2) XCTAssertTrue([errorText containsString:@"noninteractive_permission_prompt_unavailable"], @"%@", errorText);
        }
        [finished fulfill];
    });
    XCTWaiterResult waited = [XCTWaiter waitForExpectations:@[served, finished] timeout:40];
    XCTAssertEqual(waited, XCTWaiterResultCompleted);
    if (waited == XCTWaiterResultCompleted && agentJob.finished) {
        if (self.persistSessionProbe) {
            // Fx v0.0.20: one append-only log per session, .fx/sessions/v2/<id>/log.jsonl,
            // opening with a session_created line that names the id.
            NSString *root = [home stringByAppendingPathComponent:@".fx/sessions/v2"];
            NSMutableArray *records = [NSMutableArray new];
            for (NSString *name in [NSFileManager.defaultManager contentsOfDirectoryAtPath:root error:nil]) {
                NSString *log = [NSString stringWithContentsOfFile:[[root stringByAppendingPathComponent:name] stringByAppendingPathComponent:@"log.jsonl"] encoding:NSUTF8StringEncoding error:nil];
                if (!log) continue;
                NSArray<NSString *> *lines = [[log stringByTrimmingCharactersInSet:NSCharacterSet.newlineCharacterSet] componentsSeparatedByString:@"\n"];
                NSDictionary *created = [NSJSONSerialization JSONObjectWithData:[lines.firstObject dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
                XCTAssertEqualObjects(created[@"kind"], @"session_created", @"%@", log);
                XCTAssertEqualObjects(created[@"id"], name);
                XCTAssertTrue([log containsString:@"\"kind\":\"turn_committed\""], @"%@", log);
                [records addObject:@{@"id":name, @"log":log, @"events":@(lines.count)}];
            }
            XCTAssertEqual(records.count,1);
            if (self.retainSavedSession && records.count == 1) {
                NSDictionary *record = records.firstObject;
                // A resumed turn appends lines to the same log.
                unsigned long long sequence = [record[@"events"] unsignedLongLongValue];
                XCTAssertGreaterThan(sequence, 0ULL);
                if (resuming) {
                    XCTAssertEqualObjects(record[@"id"], self.savedSessionID);
                    XCTAssertGreaterThan(sequence, self.savedEventSequence);
                }
                self.savedSessionHome = home; self.savedSessionID = record[@"id"];
                self.savedEventSequence = sequence;
            }
            NSData *recordData = [NSJSONSerialization dataWithJSONObject:records options:NSJSONWritingPrettyPrinted error:nil];
            XCTAttachment *attachment = [XCTAttachment attachmentWithData:recordData uniformTypeIdentifier:@"public.json"];
            attachment.name = @"Fx saved session metadata"; attachment.lifetime = XCTAttachmentLifetimeKeepAlways;
            [self addAttachment:attachment];
        }
        if (!self.retainSavedSession || resuming) [NSFileManager.defaultManager removeItemAtPath:home error:nil];
    } else {
        [agentJob cancel]; // Leave the workspace intact while a worker may own it.
    }
    for (size_t i = 0; i < 7; i++) {
        struct sigaction after;
        XCTAssertEqual(sigaction(observedSignals[i], NULL, &after), 0);
        XCTAssertTrue(after.sa_handler == before[i].sa_handler);
        XCTAssertEqual(after.sa_flags, before[i].sa_flags);
        XCTAssertEqual(after.sa_mask, before[i].sa_mask);
    }
}
// Fx runs at once, each in its own copy of the image (CommandFx.m slots):
// the gateway fixture holds every chat reply until both runs have sent their
// request, so the runs only finish if they really run side by side. The reply
// echoes each run's marker (its own stdio and environment). Two rounds, so the
// second reuses images a finished run left behind.
- (void)testTwoFxAsksRunConcurrently {
    NSString *home = [[NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString] stringByResolvingSymlinksInPath];
    XCTAssertTrue([NSFileManager.defaultManager createDirectoryAtPath:home withIntermediateDirectories:YES attributes:nil error:nil]);
    int listener = socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in address = {0}; address.sin_len = sizeof(address);
    address.sin_family = AF_INET; address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    XCTAssertEqual(bind(listener, (struct sockaddr *)&address, sizeof(address)), 0);
    XCTAssertEqual(listen(listener, 16), 0);
    socklen_t length = sizeof(address);
    XCTAssertEqual(getsockname(listener, (struct sockaddr *)&address, &length), 0);
    NSString *base = [NSString stringWithFormat:@"http://127.0.0.1:%u", ntohs(address.sin_port)];
    __block atomic_int chats = 0;
    __block atomic_bool stop = false;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        while (!atomic_load(&stop)) {
            struct pollfd ready = {listener, POLLIN, 0};
            if (poll(&ready, 1, 200) != 1) continue;
            int client = accept(listener, NULL, NULL);
            if (client < 0) continue;
            dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
                struct timeval timeout = {5, 0};
                setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
                NSMutableData *bytes = [NSMutableData data];
                NSString *header = nil; NSUInteger bodyStart = 0, bodyLength = 0;
                while (bytes.length < 2 * 1024 * 1024) {
                    char buffer[4096]; ssize_t count = read(client, buffer, sizeof(buffer));
                    if (count <= 0) break;
                    [bytes appendBytes:buffer length:(NSUInteger)count];
                    if (!header) {
                        NSRange end = [bytes rangeOfData:[@"\r\n\r\n" dataUsingEncoding:NSUTF8StringEncoding] options:0 range:NSMakeRange(0, bytes.length)];
                        if (end.location != NSNotFound) {
                            bodyStart = NSMaxRange(end);
                            header = [[NSString alloc] initWithData:[bytes subdataWithRange:NSMakeRange(0, bodyStart)] encoding:NSUTF8StringEncoding];
                            for (NSString *line in [header componentsSeparatedByString:@"\r\n"])
                                if ([line.lowercaseString hasPrefix:@"content-length:"]) bodyLength = [[line substringFromIndex:15] integerValue];
                        }
                    }
                    if (header && bytes.length >= bodyStart + bodyLength) break;
                }
                if (!header) { close(client); return; }
                NSString *body, *type = @"application/json";
                if ([header hasPrefix:@"POST "]) {
                    NSString *request = [[NSString alloc] initWithData:bytes encoding:NSUTF8StringEncoding] ?: @"";
                    NSRange marker = [request rangeOfString:@"BERRRY_CONC_[A-Z][0-9]" options:NSRegularExpressionSearch];
                    NSString *answer = marker.location == NSNotFound ? @"BERRRY_CONC_NONE" : [[request substringWithRange:marker] stringByAppendingString:@"_OK"];
                    // Both runs of a round must be waiting here at once.
                    int round = (atomic_fetch_add(&chats, 1) / 2) + 1;
                    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:15];
                    while (atomic_load(&chats) < round * 2 && deadline.timeIntervalSinceNow > 0) usleep(10000);
                    if (atomic_load(&chats) < round * 2) answer = @"BERRRY_CONC_ALONE";
                    NSArray *events = @[@{@"type":@"text-delta", @"id":@"answer_1", @"delta":answer},
                                        @{@"type":@"finish", @"finishReason":@{@"unified":@"stop", @"raw":@"stop"}}];
                    NSMutableString *stream = [NSMutableString string];
                    for (NSDictionary *event in events)
                        [stream appendFormat:@"data: %@\n\n", [[NSString alloc] initWithData:[NSJSONSerialization dataWithJSONObject:event options:0 error:nil] encoding:NSUTF8StringEncoding]];
                    [stream appendString:@"data: [DONE]\n\n"]; body = stream; type = @"text/event-stream";
                } else body = @"{\"data\":[{\"id\":\"openai/gpt-5\",\"type\":\"language\",\"tags\":[\"tool-use\"]}]}";
                NSData *content = [body dataUsingEncoding:NSUTF8StringEncoding];
                NSMutableData *response = [[[NSString stringWithFormat:@"HTTP/1.1 200 OK\r\nContent-Type: %@\r\nContent-Length: %lu\r\nConnection: close\r\n\r\n", type, (unsigned long)content.length] dataUsingEncoding:NSUTF8StringEncoding] mutableCopy];
                [response appendData:content];
                NSUInteger sent = 0;
                while (sent < response.length) {
                    ssize_t count = send(client, (const char *)response.bytes + sent, response.length - sent, MSG_NOSIGNAL);
                    if (count <= 0) break;
                    sent += (NSUInteger)count;
                }
                close(client);
            });
        }
        close(listener);
    });
    for (int round = 1; round <= 2; round++) {
        NSArray<NSString *> *tags = @[[NSString stringWithFormat:@"A%d", round], [NSString stringWithFormat:@"B%d", round]];
        NSMutableArray<BerrryCommandJob *> *jobs = [NSMutableArray array];
        for (NSString *tag in tags) {
            NSString *workspace = [home stringByAppendingPathComponent:tag];
            [NSFileManager.defaultManager createDirectoryAtPath:workspace withIntermediateDirectories:YES attributes:nil error:nil];
            NSDictionary *environment = @{
                @"HOME":workspace, @"FX_GATEWAY_BASE_URL":base,
                @"FX_GATEWAY_CHAT_URL":[base stringByAppendingString:@"/v3/ai/language-model"],
                @"AI_GATEWAY_API_KEY":@"e2e-placeholder", @"FX_MODEL":@"openai/gpt-5", @"FX_SKIP_ONBOARDING":@"1",
                @"FX_AUTO_UPGRADE":@"0", @"FX_DISABLE_KEYCHAIN":@"1", @"TERM":@"dumb", @"NO_COLOR":@"1"};
            NSError *error;
            BerrryCommandJob *job = BerrryStartFxCommand(@[@"fx", @"ask", @"--no-save", [NSString stringWithFormat:@"Reply with BERRRY_CONC_%@.", tag]],
                                                         workspace, environment, NSBundle.mainBundle, &error);
            XCTAssertNotNil(job, @"%@", error);
            if (!job) continue;
            [job finishInput];
            [jobs addObject:job];
        }
        NSMutableArray<NSMutableData *> *outputs = [NSMutableArray array], *errors = [NSMutableArray array];
        for (NSUInteger i = 0; i < jobs.count; i++) { [outputs addObject:[NSMutableData data]]; [errors addObject:[NSMutableData data]]; }
        NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:40];
        BOOL done = NO;
        while (!done && deadline.timeIntervalSinceNow > 0) {
            done = YES;
            for (NSUInteger i = 0; i < jobs.count; i++) {
                [outputs[i] appendData:jobs[i].readOutput]; [errors[i] appendData:jobs[i].readError];
                if (!jobs[i].finished) done = NO;
            }
            usleep(5000);
        }
        for (NSUInteger i = 0; i < jobs.count; i++) {
            [outputs[i] appendData:jobs[i].readOutput]; [errors[i] appendData:jobs[i].readError];
            NSString *text = [[NSString alloc] initWithData:outputs[i] encoding:NSUTF8StringEncoding];
            NSString *errorText = [[NSString alloc] initWithData:errors[i] encoding:NSUTF8StringEncoding];
            XCTAssertTrue(jobs[i].finished, @"round %d run %@ did not finish: %@ %@", round, tags[i], text, errorText);
            if (!jobs[i].finished) { [jobs[i] cancel]; continue; }
            XCTAssertEqual(jobs[i].exitStatus, 0, @"%@", errorText);
            NSString *expected = [NSString stringWithFormat:@"BERRRY_CONC_%@_OK", tags[i]];
            XCTAssertTrue([text containsString:expected], @"round %d run %@: stdout=%@ stderr=%@", round, tags[i], text, errorText);
            XCTAssertFalse([errorText containsString:@"waiting for"], @"%@", errorText);
        }
    }
    atomic_store(&stop, true);
    XCTAssertEqual(atomic_load(&chats), 4);
    [NSFileManager.defaultManager removeItemAtPath:home error:nil];
}

- (void)testLiveGatewayHTTPSRejectsPlaceholderCredential {
    XCTSkipUnless([NSProcessInfo.processInfo.environment[@"BERRRY_LIVE_GATEWAY_TEST"] isEqual:@"1"], @"Explicit opt-in external HTTPS probe");
    NSString *home = [[NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString] stringByResolvingSymlinksInPath];
    XCTAssertTrue([NSFileManager.defaultManager createDirectoryAtPath:home withIntermediateDirectories:YES attributes:nil error:nil]);
    NSDictionary *environment = @{
        @"HOME":home, @"AI_GATEWAY_API_KEY":@"berrry-invalid-https-probe-key",
        @"VERCEL_OIDC_TOKEN":@"", @"FX_MODEL":@"openai/gpt-5", @"FX_SKIP_ONBOARDING":@"1",
        @"FX_AUTO_UPGRADE":@"0", @"FX_DISABLE_KEYCHAIN":@"1", @"TERM":@"dumb", @"NO_COLOR":@"1"
    };
    NSError *error;
    BerrryCommandJob *job = BerrryStartFxCommand(@[@"fx", @"ask", @"--no-save", @"Reply ready."], home, environment, nil, &error);
    XCTAssertNotNil(job, @"%@", error); if (!job) return;
    [job finishInput];
    XCTestExpectation *finished = [self expectationWithDescription:@"Live gateway rejects an invalid key over verified HTTPS"];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSMutableData *errors = [NSMutableData data];
        NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:40];
        while (!job.finished && deadline.timeIntervalSinceNow > 0) {
            (void)job.readOutput; [errors appendData:job.readError]; usleep(1000);
        }
        if (!job.finished) [job cancel];
        XCTAssertTrue(job.finished);
        [errors appendData:job.readError];
        NSString *message = [[NSString alloc] initWithData:errors encoding:NSUTF8StringEncoding];
        XCTAssertEqual(job.exitStatus, 1, @"%@", message);
        XCTAssertTrue([message containsString:@"HTTP 401"] || [message containsString:@"HTTP 403"], @"Expected authenticated TLS followed by credential rejection, got %@", message);
        NSLog(@"Live gateway result: %@", message);
        if (job.finished) [NSFileManager.defaultManager removeItemAtPath:home error:nil];
        [finished fulfill];
    });
    [self waitForExpectations:@[finished] timeout:45];
}
- (void)testEmbeddedACPInIOSApp {
    NSBundle *bundle = NSBundle.mainBundle;
    NSString *path = [bundle.privateFrameworksPath stringByAppendingPathComponent:@"FxEmbedded.framework/FxEmbedded"];
    void *library = dlopen(path.fileSystemRepresentation, RTLD_NOW | RTLD_LOCAL);
    XCTAssertTrue(library != NULL, @"%s", dlerror());
    if (!library) return;
    FxRun run = (FxRun)dlsym(library, "berrry_fx_run");
    XCTAssertTrue(run != NULL);
    if (!run) return;
    // Keep the library loaded: unloading an embedded Zig runtime is not supported.
    XCTestExpectation *finished = [self expectationWithDescription:@"Fx ACP returns on EOF"];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSString *home = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
        XCTAssertTrue([NSFileManager.defaultManager createDirectoryAtPath:home withIntermediateDirectories:YES attributes:nil error:nil]);
        NSString *homeEnv = [@"HOME=" stringByAppendingString:home];
        char *environment[] = {(char *)homeEnv.UTF8String, "TERM=dumb", "NO_COLOR=1",
                               "AI_GATEWAY_API_KEY=e2e-placeholder", "VERCEL_OIDC_TOKEN=", NULL};
        char *arguments[] = {"fx", "acp", NULL};
        for (int attempt = 0; attempt < 2; attempt++) {
            int input[2];
            int result = socketpair(AF_UNIX, SOCK_STREAM, 0, input);
            XCTAssertEqual(result, 0);
            if (result != 0) break;
            FILE *output = tmpfile(), *errors = tmpfile();
            XCTAssertTrue(output && errors);
            if (!output || !errors) {
                close(input[0]); close(input[1]);
                if (output) fclose(output);
                if (errors) fclose(errors);
                break;
            }
            NSArray *requests = @[
                @{ @"jsonrpc": @"2.0", @"id": @1, @"method": @"initialize", @"params": @{ @"protocolVersion": @1, @"clientCapabilities": @{} } },
                @{ @"jsonrpc": @"2.0", @"id": @2, @"method": @"berrry/unsupported", @"params": @{} },
                @{ @"jsonrpc": @"2.0", @"id": @3, @"method": @"session/new", @"params": @{ @"cwd": home, @"mcpServers": @[] } }
            ];
            for (NSDictionary *request in requests) {
                NSMutableData *line = [[NSJSONSerialization dataWithJSONObject:request options:0 error:nil] mutableCopy];
                [line appendBytes:"\n" length:1];
                XCTAssertEqual(write(input[0], line.bytes, line.length), (ssize_t)line.length);
            }
            // fx v0.0.20 treats input EOF as a cancel of any request still
            // waiting (session/new waits for the model catalog), so the
            // input ends only once every reply is out.
            __block int status = -1;
            dispatch_semaphore_t returned = dispatch_semaphore_create(0);
            int inputFd = input[1], outputFd = fileno(output), errorsFd = fileno(errors);
            char **argv = arguments, **envp = environment;
            dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
                status = run(2, argv, envp, inputFd, outputFd, errorsFd);
                dispatch_semaphore_signal(returned);
            });
            for (int waited = 0; waited < 600; waited++) {
                NSMutableData *sofar = [NSMutableData data];
                char chunk[8192]; ssize_t got; off_t at = 0;
                while ((got = pread(outputFd, chunk, sizeof(chunk), at)) > 0) { [sofar appendBytes:chunk length:(NSUInteger)got]; at += got; }
                NSString *partial = [[NSString alloc] initWithData:sofar encoding:NSUTF8StringEncoding] ?: @"";
                if ([partial containsString:@"\"id\":3"]) break;
                if (dispatch_semaphore_wait(returned, dispatch_time(DISPATCH_TIME_NOW, 50 * NSEC_PER_MSEC)) == 0) {
                    dispatch_semaphore_signal(returned);
                    break;
                }
            }
            shutdown(input[0], SHUT_WR);
            XCTAssertEqual(dispatch_semaphore_wait(returned, dispatch_time(DISPATCH_TIME_NOW, 30 * NSEC_PER_SEC)), 0, @"fx acp did not return on EOF");
            NSString *text = capture(output), *errorText = capture(errors);
            XCTAssertEqual(status, 0, @"%@", errorText);
            XCTAssertEqualObjects(errorText, @"");
            NSMutableDictionary *responses = [NSMutableDictionary dictionary];
            for (NSString *line in [text componentsSeparatedByString:@"\n"]) {
                if (!line.length) continue;
                NSDictionary *response = [NSJSONSerialization JSONObjectWithData:[line dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
                XCTAssertNotNil(response, @"%@", line);
                if (response[@"id"]) responses[response[@"id"]] = response;
            }
            XCTAssertEqualObjects(responses[@1][@"result"][@"agentInfo"][@"name"], @"fx", @"%@", text);
            XCTAssertEqualObjects(responses[@2][@"error"][@"code"], @(-32601));
            XCTAssertTrue([responses[@3][@"result"][@"sessionId"] length] > 0, @"%@", text);
            XCTAssertEqual(write(fileno(output), "x", 1), 1);
            XCTAssertEqual(write(fileno(errors), "x", 1), 1);
            close(input[0]); close(input[1]); fclose(output); fclose(errors);
        }
        [NSFileManager.defaultManager removeItemAtPath:home error:nil];
        [finished fulfill];
    });
    [self waitForExpectations:@[finished] timeout:40];
}
@end
