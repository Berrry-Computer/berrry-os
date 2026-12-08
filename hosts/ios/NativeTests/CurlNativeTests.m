#import <XCTest/XCTest.h>
#import <ios_system/ios_system.h>
#import "../CommandWasi.h"
#import "../CommandProcess.h"
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>

// `curl` in a real job (berrry_process, as the Claude host and Codex run it):
// the native curl_ios.framework the default build embeds, with the job's CA
// bundle passed as --cacert (CommandWasi.m), and the WASIX fallback
// (BERRRY_CURL=wasm). HTTPS needs the network (BERRRY_WASI_NETWORK_TEST).

@interface CurlNativeTests : XCTestCase
@end

@implementation CurlNativeTests
- (void)setUp {
    NSString *framework = [NSBundle.mainBundle.privateFrameworksPath stringByAppendingPathComponent:@"curl_ios.framework/curl_ios"];
    if (![NSFileManager.defaultManager fileExistsAtPath:framework]) XCTSkip(@"no curl_ios.framework (BERRRY_CURL_NATIVE=0 build)");
}

- (NSString *)run:(NSArray<NSString *> *)arguments environment:(NSArray<NSString *> *)extra status:(int *)status errors:(NSString **)errorText {
    const char *argv[16];
    for (NSUInteger i = 0; i < arguments.count && i < 15; i++) argv[i] = arguments[i].UTF8String;
    const char *environment[8] = {"PATH=/usr/bin:/bin"};
    for (NSUInteger i = 0; i < extra.count && i < 6; i++) environment[i + 1] = extra[i].UTF8String;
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

- (void)testCurlIsNativeAndWasmOnRequest {
    int status = -1; NSString *errors;
    NSString *version = [self run:@[@"curl", @"--version"] environment:@[] status:&status errors:&errors];
    XCTAssertEqual(status, 0, @"%@", errors);
    XCTAssertTrue([version hasPrefix:@"curl 8.1.2"], @"%@", version);
    XCTAssertTrue([version containsString:@"OpenSSL/1.1.1w"], @"%@", version);
    if (![NSFileManager.defaultManager fileExistsAtPath:[BerrryWasiBundledDirectory() stringByAppendingPathComponent:@"curl.wasm"]]) return;
    version = [self run:@[@"curl", @"--version"] environment:@[@"BERRRY_CURL=wasm"] status:&status errors:&errors];
    XCTAssertEqual(status, 0, @"%@", errors);
    XCTAssertTrue([version hasPrefix:@"curl 8.4.0"], @"%@", version);
}

// Plain HTTP to a loopback server, with -o to a relative path (the job's cwd).
- (void)testCurlFetchesFromLocalServer {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in addr = {.sin_len = sizeof(addr), .sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
    XCTAssertEqual(bind(fd, (struct sockaddr *)&addr, sizeof(addr)), 0);
    XCTAssertEqual(listen(fd, 4), 0);
    socklen_t len = sizeof(addr);
    getsockname(fd, (struct sockaddr *)&addr, &len);
    int port = ntohs(addr.sin_port);
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        int peer = accept(fd, NULL, NULL);
        char buffer[2048]; ssize_t n, total = 0;
        while ((n = recv(peer, buffer + total, sizeof(buffer) - 1 - total, 0)) > 0) {
            total += n; buffer[total] = 0;
            if (strstr(buffer, "\r\n\r\n")) break;
        }
        const char *reply = "HTTP/1.1 200 OK\r\nContent-Length: 12\r\nConnection: close\r\n\r\nhello curl\r\n";
        send(peer, reply, strlen(reply), 0);
        close(peer);
    });
    NSString *file = [NSTemporaryDirectory() stringByAppendingPathComponent:@"curl-native-hello.txt"];
    [NSFileManager.defaultManager removeItemAtPath:file error:nil];
    int status = -1; NSString *errors;
    [self run:@[@"curl", @"-sS", @"-o", @"curl-native-hello.txt", [NSString stringWithFormat:@"http://127.0.0.1:%d/x", port]]
        environment:@[] status:&status errors:&errors];
    close(fd);
    XCTAssertEqual(status, 0, @"%@", errors);
    XCTAssertEqualObjects([NSString stringWithContentsOfFile:file encoding:NSUTF8StringEncoding error:nil], @"hello curl\r\n");
    [NSFileManager.defaultManager removeItemAtPath:file error:nil];
}

// HTTPS verifies against the job's CA bundle (CURL_CA_BUNDLE, a virtual
// path, mapped and passed as --cacert); a CA bundle the job names that does
// not exist fails like it does for the WASIX curl; -k needs none.
- (void)testCurlHTTPSUsesTheJobCABundle {
    if (!NSProcessInfo.processInfo.environment[@"BERRRY_WASI_NETWORK_TEST"]) XCTSkip(@"set BERRRY_WASI_NETWORK_TEST for network tests");
    int status = -1; NSString *errors;
    NSDate *start = NSDate.date;
    NSString *output = [self run:@[@"curl", @"-sSI", @"https://example.com/"] environment:@[] status:&status errors:&errors];
    NSLog(@"CURL-NATIVE-HTTPS %.3fs %@", -start.timeIntervalSinceNow, [output componentsSeparatedByString:@"\r\n"].firstObject);
    XCTAssertEqual(status, 0, @"%@", errors);
    XCTAssertTrue([output hasPrefix:@"HTTP/"], @"%@ %@", output, errors);
    output = [self run:@[@"curl", @"-sSI", @"https://example.com/"] environment:@[@"CURL_CA_BUNDLE=/nonexistent/ca.crt"] status:&status errors:&errors];
    XCTAssertNotEqual(status, 0, @"%@", output);
    output = [self run:@[@"curl", @"-sSkI", @"https://example.com/"] environment:@[@"CURL_CA_BUNDLE=/nonexistent/ca.crt"] status:&status errors:&errors];
    XCTAssertEqual(status, 0, @"%@", errors);
    XCTAssertTrue([output hasPrefix:@"HTTP/"], @"%@ %@", output, errors);
    start = NSDate.date;
    output = [self run:@[@"curl", @"-sSI", @"https://example.com/"] environment:@[@"BERRRY_CURL=wasm"] status:&status errors:&errors];
    NSLog(@"CURL-WASM-HTTPS %.3fs %@", -start.timeIntervalSinceNow, [output componentsSeparatedByString:@"\r\n"].firstObject);
    XCTAssertEqual(status, 0, @"%@", errors);
}
@end
