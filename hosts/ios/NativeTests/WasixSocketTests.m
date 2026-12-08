#import <XCTest/XCTest.h>
#import <ios_system/ios_system.h>
#import "../CommandWasi.h"
#import "../CommandProcess.h"
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>

// WASIX sockets in the wasm3 host (tools/ios/runtime/berrry_wasix.c), driven
// by Fixtures/netprobe.wasm (tools/ios/wasix/netprobe.c, built against
// wasix-libc by tools/ios/build-wasix-netprobe.sh). netprobe is installed as a
// user tool for the duration of each test, so it runs like any other command.

static int listenLoopback(int *port) {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in addr = {.sin_len = sizeof(addr), .sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
    if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) || listen(fd, 4)) { close(fd); return -1; }
    socklen_t len = sizeof(addr);
    getsockname(fd, (struct sockaddr *)&addr, &len);
    *port = ntohs(addr.sin_port);
    return fd;
}

@interface WasixSocketTests : XCTestCase
@property(nonatomic, copy) NSString *probe;
@end

@implementation WasixSocketTests
- (void)setUp {
    NSString *fixture = [[NSBundle bundleForClass:self.class] pathForResource:@"netprobe" ofType:@"wasm"];
    if (!fixture) XCTSkip(@"netprobe.wasm fixture is not bundled");
    NSString *dir = BerrryWasiUserDirectory();
    [NSFileManager.defaultManager createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:nil];
    self.probe = [dir stringByAppendingPathComponent:@"netprobe.wasm"];
    [NSFileManager.defaultManager removeItemAtPath:self.probe error:nil];
    XCTAssertTrue([NSFileManager.defaultManager copyItemAtPath:fixture toPath:self.probe error:nil]);
}
- (void)tearDown {
    if (self.probe) [NSFileManager.defaultManager removeItemAtPath:self.probe error:nil];
}

// Runs argv as a berrry_process child (what the Claude host and Codex use)
// and returns stdout; stderr and the exit status come back by reference.
- (NSString *)run:(NSArray<NSString *> *)arguments status:(int *)status errors:(NSString **)errorText {
    return [self run:arguments environment:@[] status:status errors:errorText];
}
- (NSString *)run:(NSArray<NSString *> *)arguments environment:(NSArray<NSString *> *)extra status:(int *)status errors:(NSString **)errorText {
    const char *argv[16];
    for (NSUInteger i = 0; i < arguments.count; i++) argv[i] = arguments[i].UTF8String;
    // BERRRY_CURL=wasm: `curl` here is the WASIX one, not the native curl
    // the default build also embeds (CurlNativeTests).
    const char *environment[9] = {"PATH=/usr/bin:/bin", "BERRRY_CURL=wasm"};
    for (NSUInteger i = 0; i < extra.count && i < 6; i++) environment[i + 2] = extra[i].UTF8String;
    BerrryProcess process;
    if (berrry_process_start((int)arguments.count, argv, environment, NSTemporaryDirectory().fileSystemRepresentation, &process)) return nil;
    close(process.input_fd);
    struct timeval timeout = {.tv_sec = 60};
    setsockopt(process.output_fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
    NSMutableData *output = [NSMutableData data], *errors = [NSMutableData data];
    char buffer[4096]; ssize_t count;
    while ((count = read(process.output_fd, buffer, sizeof(buffer))) > 0) [output appendBytes:buffer length:count];
    while ((count = read(process.error_fd, buffer, sizeof(buffer))) > 0) [errors appendBytes:buffer length:count];
    close(process.output_fd); close(process.error_fd);
    berrry_process_wait(process.id, status);
    if (errorText) *errorText = [[NSString alloc] initWithData:errors encoding:NSUTF8StringEncoding];
    return [[NSString alloc] initWithData:output encoding:NSUTF8StringEncoding];
}

- (void)testResolveUsesHostResolver {
    int status = -1; NSString *errors;
    NSString *output = [self run:@[@"netprobe", @"resolve", @"localhost"] status:&status errors:&errors];
    XCTAssertEqual(status, 0, @"%@", errors);
    XCTAssertTrue([output containsString:@"A 127.0.0.1\n"], @"%@ %@", output, errors);
    output = [self run:@[@"netprobe", @"resolve", @"no-such-host.invalid"] status:&status errors:&errors];
    XCTAssertEqual(status, 2, @"%@", output);
    XCTAssertTrue([errors containsString:@"getaddrinfo no-such-host.invalid"], @"%@", errors);
    if (NSProcessInfo.processInfo.environment[@"BERRRY_WASI_NETWORK_TEST"]) {
        output = [self run:@[@"netprobe", @"resolve", @"example.com"] status:&status errors:&errors];
        XCTAssertEqual(status, 0, @"%@", errors);
        XCTAssertTrue([output hasPrefix:@"A "] || [output hasPrefix:@"AAAA "], @"%@", output);
    }
}

// bind/listen/getsockname/connect/poll/accept/send/recv/read/write/shutdown,
// all inside one wasm program.
- (void)testLoopbackListenAcceptPollEcho {
    int status = -1; NSString *errors;
    NSString *output = [self run:@[@"netprobe", @"loopback"] status:&status errors:&errors];
    XCTAssertEqual(status, 0, @"%@", errors);
    XCTAssertEqualObjects(output, @"loopback port=ok got=ping reply=pong from=127.0.0.1 idle=0 eof=0\n", @"%@", errors);
}

- (void)testConnectRefusedReportsErrno {
    int port = 0, fd = listenLoopback(&port);
    XCTAssertGreaterThan(fd, 0);
    close(fd);  // the port is now known to be closed
    int status = -1; NSString *errors;
    NSString *output = [self run:@[@"netprobe", @"refused", @(port).stringValue] status:&status errors:&errors];
    XCTAssertEqual(status, 0, @"%@", errors);
    XCTAssertEqualObjects(output, @"connect=-1 errno=ECONNREFUSED\n", @"%@", errors);
}

// TCP connect + HTTP GET against a server on this side of the socket, typed
// in a session and piped into a native command.
- (void)testHTTPGetAgainstLocalServer {
    int port = 0, server = listenLoopback(&port);
    XCTAssertGreaterThan(server, 0);
    __block NSString *request;
    dispatch_semaphore_t served = dispatch_semaphore_create(0);
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        for (int round = 0; round < 2; round++) {
            int peer = accept(server, NULL, NULL);
            NSMutableData *data = [NSMutableData data];
            char buffer[1024]; ssize_t n;
            while ((n = recv(peer, buffer, sizeof(buffer), 0)) > 0) {
                [data appendBytes:buffer length:n];
                if ([[[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] containsString:@"\r\n\r\n"]) break;
            }
            if (round == 0) request = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
            const char *reply = "HTTP/1.0 200 OK\r\nContent-Length: 13\r\n\r\nhello wasix\r\n";
            send(peer, reply, strlen(reply), 0);
            close(peer);
        }
        dispatch_semaphore_signal(served);
    });
    int status = -1; NSString *errors;
    NSString *output = [self run:@[@"netprobe", @"get", @"127.0.0.1", @(port).stringValue, @"/hello"] status:&status errors:&errors];
    XCTAssertEqual(status, 0, @"%@", errors);
    XCTAssertTrue([output hasPrefix:@"HTTP/1.0 200 OK\r\n"], @"%@", output);
    XCTAssertTrue([output hasSuffix:@"\r\n\r\nhello wasix\r\n"], @"%@", output);
    NSString *connected = [NSString stringWithFormat:@"connected to port %d", port];
    XCTAssertTrue([errors containsString:connected], @"%@", errors);
    XCTAssertTrue([request hasPrefix:@"GET /hello HTTP/1.0\r\nHost: 127.0.0.1\r\n"], @"%@", request);

    XCTestExpectation *typed = [self expectationWithDescription:@"typed"];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSString *name = [@"wasix-test-" stringByAppendingString:NSUUID.UUID.UUIDString];
        FILE *input = tmpfile(), *out = tmpfile(), *err = tmpfile();
        ios_switchSession(name.UTF8String);
        ios_setContext(name.UTF8String);
        ios_setStreams(input, out, err);
        NSString *line = [NSString stringWithFormat:@"netprobe get 127.0.0.1 %d /typed | rg -c wasix", port];
        XCTAssertEqual(ios_system(line.UTF8String), 0);
        fflush(out); rewind(out);
        char text[64] = {0};
        fread(text, 1, sizeof(text) - 1, out);
        XCTAssertEqualObjects(@(text), @"1\n");
        ios_closeSession(name.UTF8String);
        fclose(input); fclose(out); fclose(err);
        [typed fulfill];
    });
    [self waitForExpectations:@[typed] timeout:60];
    XCTAssertEqual(dispatch_semaphore_wait(served, dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC)), 0);
    close(server);
}

// Ctrl-C on a program blocked in recv(): it stops within a poll slice, and
// the socket it left open is closed (the server sees EOF).
- (void)testCancelBlockedReceiveClosesSocket {
    int port = 0, server = listenLoopback(&port);
    XCTAssertGreaterThan(server, 0);
    XCTestExpectation *finished = [self expectationWithDescription:@"cancel"];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        const char *argv[] = {"netprobe", "get", "127.0.0.1", strdup(@(port).stringValue.UTF8String), "/never"};
        const char *environment[] = {"PATH=/usr/bin:/bin", NULL};
        BerrryProcess process; int status = -1;
        XCTAssertEqual(berrry_process_start(5, argv, environment, NSTemporaryDirectory().fileSystemRepresentation, &process), 0);
        int peer = accept(server, NULL, NULL);
        char buffer[512];
        XCTAssertGreaterThan(recv(peer, buffer, sizeof(buffer), 0), 0);  // the request; no reply ever comes
        usleep(300000);
        NSDate *start = NSDate.date;
        XCTAssertEqual(berrry_process_cancel(process.id), 0);
        XCTAssertEqual(berrry_process_wait(process.id, &status), 0);
        XCTAssertEqual(status, 130);
        XCTAssertLessThan(-start.timeIntervalSinceNow, 3.0);
        struct timeval timeout = {.tv_sec = 5};
        setsockopt(peer, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
        XCTAssertEqual(recv(peer, buffer, sizeof(buffer), 0), 0, @"client socket left open: errno %d", errno);
        close(peer);
        close(process.input_fd); close(process.output_fd); close(process.error_fd);
        free((void *)argv[3]);
        [finished fulfill];
    });
    [self waitForExpectations:@[finished] timeout:60];
    close(server);
}

// A real prebuilt WASIX program: curl from the Wasmer registry (-pthread
// build: shared imported memory, passive data segments, atomics). Runs the
// app's bundled wasi-bin/curl.wasm (tools/ios/fetch-bundled-wasi.sh), or the
// curl.wasm BERRRY_WASIX_CURL names (the simulator reads Mac paths); see
// docs/ios-berrry-os.md.
- (void)testPrebuiltCurlAgainstLocalServer {
    NSString *source = NSProcessInfo.processInfo.environment[@"BERRRY_WASIX_CURL"];
    NSString *bundled = [BerrryWasiBundledDirectory() stringByAppendingPathComponent:@"curl.wasm"];
    if (!source && ![NSFileManager.defaultManager fileExistsAtPath:bundled])
        XCTSkip(@"curl.wasm is not bundled; set BERRRY_WASIX_CURL to a WASIX curl.wasm");
    NSString *curl = [BerrryWasiUserDirectory() stringByAppendingPathComponent:@"curl.wasm"];
    [NSFileManager.defaultManager removeItemAtPath:curl error:nil];
    if (source) XCTAssertTrue([NSFileManager.defaultManager copyItemAtPath:source toPath:curl error:nil]);
    int port = 0, server = listenLoopback(&port);
    XCTAssertGreaterThan(server, 0);
    __block NSString *request;
    dispatch_semaphore_t served = dispatch_semaphore_create(0);
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        int peer = accept(server, NULL, NULL);
        NSMutableData *data = [NSMutableData data];
        char buffer[1024]; ssize_t n;
        while ((n = recv(peer, buffer, sizeof(buffer), 0)) > 0) {
            [data appendBytes:buffer length:n];
            if ([[[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] containsString:@"\r\n\r\n"]) break;
        }
        request = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
        const char *reply = "HTTP/1.1 200 OK\r\nContent-Length: 12\r\nConnection: close\r\n\r\nhello curl\r\n";
        send(peer, reply, strlen(reply), 0);
        close(peer);
        dispatch_semaphore_signal(served);
    });
    int status = -1; NSString *errors;
    NSString *version = [self run:@[@"curl", @"--version"] status:&status errors:&errors];
    XCTAssertEqual(status, 0, @"%@", errors);
    XCTAssertTrue([version hasPrefix:@"curl "], @"%@ %@", version, errors);
    NSDate *start = NSDate.date;
    NSString *url = [NSString stringWithFormat:@"http://127.0.0.1:%d/hello", port];
    NSString *output = [self run:@[@"curl", @"-sS", url] status:&status errors:&errors];
    NSLog(@"WASIX-CURL %.2fs version: %@", -start.timeIntervalSinceNow, [version componentsSeparatedByString:@"\n"].firstObject);
    XCTAssertEqual(status, 0, @"%@", errors);
    XCTAssertEqualObjects(output, @"hello curl\r\n", @"%@", errors);
    XCTAssertEqual(dispatch_semaphore_wait(served, dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC)), 0);
    XCTAssertTrue([request hasPrefix:@"GET /hello HTTP/1.1\r\n"], @"%@", request);
    close(server);
    // HTTPS: TLS runs inside the wasm (curl's own OpenSSL), the host only
    // moves bytes. Needs the network and the package's CA bundle.
    NSString *cacert = NSProcessInfo.processInfo.environment[@"BERRRY_WASIX_CURL_CACERT"];
    if (cacert && NSProcessInfo.processInfo.environment[@"BERRRY_WASI_NETWORK_TEST"]) {
        start = NSDate.date;
        output = [self run:@[@"curl", @"-sSI", @"--cacert", cacert, @"https://example.com/"] status:&status errors:&errors];
        NSLog(@"WASIX-CURL-HTTPS %.2fs %@", -start.timeIntervalSinceNow, [output componentsSeparatedByString:@"\r\n"].firstObject);
        XCTAssertEqual(status, 0, @"%@", errors);
        XCTAssertTrue([output hasPrefix:@"HTTP/"], @"%@ %@", output, errors);
    }
    [NSFileManager.defaultManager removeItemAtPath:curl error:nil];
}

// `pkg install curl` end to end: download the pinned Wasmer tarball, check
// both hashes, unpack curl.wasm and the CA bundle, then fetch over HTTPS with
// TLS inside the wasm. Network only (BERRRY_WASI_NETWORK_TEST).
- (void)testPkgInstallCurlFetchesHTTPS {
    if (!NSProcessInfo.processInfo.environment[@"BERRRY_WASI_NETWORK_TEST"]) XCTSkip(@"set BERRRY_WASI_NETWORK_TEST for network tests");
    NSString *documents = BerrryWasiUserDirectory().stringByDeletingLastPathComponent;
    NSString *bundle = [documents stringByAppendingPathComponent:@"share/curl/ca-certificates.crt"];
    int status = -1; NSString *errors;
    NSString *output = [self run:@[@"pkg", @"install", @"curl"] status:&status errors:&errors];
    XCTAssertEqual(status, 0, @"%@ %@", output, errors);
    XCTAssertTrue([output containsString:@"Installed curl (3820820 bytes"], @"%@", output);
    XCTAssertTrue([NSFileManager.defaultManager fileExistsAtPath:bundle]);
    NSString *variable = [@"CURL_CA_BUNDLE=" stringByAppendingString:bundle];
    output = [self run:@[@"curl", @"-sSI", @"https://example.com/"] environment:@[variable] status:&status errors:&errors];
    XCTAssertEqual(status, 0, @"%@", errors);
    XCTAssertTrue([output hasPrefix:@"HTTP/"], @"%@ %@", output, errors);
    // Without a usable CA bundle the TLS verification fails (exit 77: CA file
    // problem, or 60). Jobs get the installed bundle by default (CommandJob.m),
    // so name a missing one.
    output = [self run:@[@"curl", @"-sSI", @"https://example.com/"] environment:@[@"CURL_CA_BUNDLE=/nonexistent/ca.crt"] status:&status errors:&errors];
    XCTAssertNotEqual(status, 0, @"%@", output);
    output = [self run:@[@"pkg", @"remove", @"curl"] status:&status errors:&errors];
    XCTAssertEqual(status, 0, @"%@", errors);
    XCTAssertFalse([NSFileManager.defaultManager fileExistsAtPath:bundle]);
}

// The bundled curl: no install, and HTTPS verifies against the bundled CA
// file, which jobs get as CURL_CA_BUNDLE when Documents has none
// (CommandJob.m). HTTPS needs the network (BERRRY_WASI_NETWORK_TEST).
- (void)testBundledCurlNeedsNoInstall {
    NSString *bundled = BerrryWasiBundledDirectory();
    if (![NSFileManager.defaultManager fileExistsAtPath:[bundled stringByAppendingPathComponent:@"curl.wasm"]]) XCTSkip(@"curl.wasm is not bundled");
    XCTAssertTrue([NSFileManager.defaultManager fileExistsAtPath:[bundled stringByAppendingPathComponent:@"share/curl/ca-certificates.crt"]]);
    int status = -1; NSString *errors;
    [self run:@[@"pkg", @"remove", @"curl"] status:&status errors:&errors];
    NSString *output = [self run:@[@"curl", @"--version"] status:&status errors:&errors];
    XCTAssertEqual(status, 0, @"%@", errors);
    XCTAssertTrue([output hasPrefix:@"curl "], @"%@", output);
    XCTAssertFalse([errors containsString:@"pkg install"], @"%@", errors);
    XCTAssertFalse([NSFileManager.defaultManager fileExistsAtPath:[BerrryWasiUserDirectory() stringByAppendingPathComponent:@"curl.wasm"]]);
    output = [self run:@[@"pkg", @"list"] status:&status errors:&errors];
    XCTAssertTrue([output containsString:@"curl       bundled"], @"%@", output);
    if (!NSProcessInfo.processInfo.environment[@"BERRRY_WASI_NETWORK_TEST"]) return;
    output = [self run:@[@"curl", @"-sSI", @"https://example.com/"] status:&status errors:&errors];
    XCTAssertEqual(status, 0, @"%@", errors);
    XCTAssertTrue([output hasPrefix:@"HTTP/"], @"%@ %@", output, errors);
}

// Bare `curl` before any `pkg install`, in a build without the bundled copy:
// the first run installs it, with the progress on stderr so stdout is curl's
// alone. Network only.
- (void)testCurlInstallsItselfOnFirstUse {
    if (!NSProcessInfo.processInfo.environment[@"BERRRY_WASI_NETWORK_TEST"]) XCTSkip(@"set BERRRY_WASI_NETWORK_TEST for network tests");
    if ([NSFileManager.defaultManager fileExistsAtPath:[BerrryWasiBundledDirectory() stringByAppendingPathComponent:@"curl.wasm"]])
        XCTSkip(@"curl is bundled: the install-on-first-use fallback does not run");
    int status = -1; NSString *errors;
    [self run:@[@"pkg", @"remove", @"curl"] status:&status errors:&errors];
    NSString *documents = BerrryWasiUserDirectory().stringByDeletingLastPathComponent;
    NSString *variable = [@"CURL_CA_BUNDLE=" stringByAppendingString:[documents stringByAppendingPathComponent:@"share/curl/ca-certificates.crt"]];
    NSString *output = [self run:@[@"curl", @"-sSI", @"https://example.com/"] environment:@[variable] status:&status errors:&errors];
    XCTAssertEqual(status, 0, @"%@", errors);
    XCTAssertTrue([output hasPrefix:@"HTTP/"], @"stdout must be curl's only: %@", output);
    XCTAssertTrue([errors containsString:@"Installed curl"], @"%@", errors);
    // Installed now: the second run is curl alone.
    output = [self run:@[@"curl", @"--version"] status:&status errors:&errors];
    XCTAssertEqual(status, 0, @"%@", errors);
    XCTAssertTrue([output hasPrefix:@"curl "], @"%@", output);
    XCTAssertFalse([errors containsString:@"pkg install"], @"%@", errors);
    [self run:@[@"pkg", @"remove", @"curl"] status:&status errors:&errors];
}

// Manual check against a server on the Mac (the simulator shares its
// loopback): TEST_RUNNER_BERRRY_WASIX_MAC_PORT=8123 with an HTTP/1.0 server
// running, e.g. `node -e "require('net').createServer(s=>s.once('data',()=>s.end('HTTP/1.0 200 OK\r\nContent-Type: text/plain\r\n\r\nok\n'))).listen(8123)"`.
- (void)testHTTPGetAgainstMacServer {
    NSString *port = NSProcessInfo.processInfo.environment[@"BERRRY_WASIX_MAC_PORT"];
    if (!port) XCTSkip(@"set BERRRY_WASIX_MAC_PORT to a Mac-side HTTP server");
    int status = -1; NSString *errors;
    NSString *output = [self run:@[@"netprobe", @"get", @"localhost", port, @"/"] status:&status errors:&errors];
    XCTAssertEqual(status, 0, @"%@", errors);
    XCTAssertTrue([output hasPrefix:@"HTTP/1.0 200"], @"%@ %@", output, errors);
    NSLog(@"WASIX-MAC-GET %lu bytes: %@", (unsigned long)output.length, [output substringToIndex:MIN(output.length, (NSUInteger)120)]);
}
@end
