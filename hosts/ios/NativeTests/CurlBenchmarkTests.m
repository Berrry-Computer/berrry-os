#import <XCTest/XCTest.h>
#import <ios_system/ios_system.h>
#import "../CommandWasi.h"
#import "../CommandProcess.h"
#include <dlfcn.h>
#include <sys/socket.h>
#include <unistd.h>

// Benchmark, not a regression test: the bundled WASIX curl (wasm3) against a
// native curl_ios.framework (Apple's curl 8.1.2 fork, OpenSSL TLS) that
// the default build embeds (tools/ios/build-curl-native-framework.sh). Runs with
// TEST_RUNNER_BERRRY_CURL_BENCH=1 and the network. Prints one CURL-BENCH line
// per workload: wall time and curl's own %{time_total}, cold (first run) and
// warm (best of 5). For wasm, wall - time_total is load + compile + startup.

extern void replaceCommand(NSString *commandName, NSString *functionName, bool allOccurences);

@interface CurlBenchmarkTests : XCTestCase
@end

@implementation CurlBenchmarkTests

- (NSString *)run:(NSArray<NSString *> *)arguments status:(int *)status errors:(NSString **)errorText {
    const char *argv[32];
    for (NSUInteger i = 0; i < arguments.count && i < 31; i++) argv[i] = arguments[i].UTF8String;
    // `curl` is the WASIX curl here; the native one runs as `curl-native`.
    const char *environment[] = {"PATH=/usr/bin:/bin", "BERRRY_CURL=wasm", NULL};
    BerrryProcess process;
    if (berrry_process_start((int)arguments.count, argv, environment, NSTemporaryDirectory().fileSystemRepresentation, &process)) return nil;
    close(process.input_fd);
    struct timeval timeout = {.tv_sec = 120};
    setsockopt(process.output_fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
    NSMutableData *output = [NSMutableData data], *errors = [NSMutableData data];
    char buffer[65536]; ssize_t count;
    while ((count = read(process.output_fd, buffer, sizeof(buffer))) > 0) [output appendBytes:buffer length:count];
    while ((count = read(process.error_fd, buffer, sizeof(buffer))) > 0) [errors appendBytes:buffer length:count];
    close(process.output_fd); close(process.error_fd);
    berrry_process_wait(process.id, status);
    if (errorText) *errorText = [[NSString alloc] initWithData:errors encoding:NSUTF8StringEncoding];
    return [[NSString alloc] initWithData:output encoding:NSUTF8StringEncoding];
}

// One run: wall seconds; *transfer = curl's time_total summed over `repeat`
// invocations (0 when the workload prints none).
- (double)time:(NSString *)command args:(NSArray<NSString *> *)args repeat:(int)repeat transfer:(double *)transfer {
    *transfer = 0;
    NSDate *start = NSDate.date;
    for (int i = 0; i < repeat; i++) {
        int status = -1; NSString *errors;
        NSString *output = [self run:[@[command] arrayByAddingObjectsFromArray:args] status:&status errors:&errors];
        XCTAssertEqual(status, 0, @"%@ %@: %@", command, args, errors);
        NSString *last = [[output stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet]
                          componentsSeparatedByString:@"\n"].lastObject;
        if ([args containsObject:@"-w"]) *transfer += last.doubleValue;
    }
    return -start.timeIntervalSinceNow;
}

- (void)testCurlWasmVersusNative {
    if (!NSProcessInfo.processInfo.environment[@"BERRRY_CURL_BENCH"]) XCTSkip(@"set BERRRY_CURL_BENCH (benchmark build)");
    NSString *framework = [NSBundle.mainBundle.privateFrameworksPath stringByAppendingPathComponent:@"curl_ios.framework/curl_ios"];
    if (!dlopen(framework.fileSystemRepresentation, RTLD_NOW | RTLD_GLOBAL)) XCTSkip(@"no native curl_ios.framework: %s", dlerror());
    replaceCommand(@"curl-native", @"curl_main", false);
    int status = -1; NSString *errors;
    [self run:@[@"pkg", @"remove", @"curl"] status:&status errors:&errors]; // the bundled copy, not a user install
    NSString *cacert = [BerrryWasiBundledDirectory() stringByAppendingPathComponent:@"share/curl/ca-certificates.crt"];
    NSLog(@"CURL-BENCH native: %@", [self run:@[@"curl-native", @"--version"] status:&status errors:&errors]);
    NSString *head = @"https://example.com/";
    NSString *(^bytes)(long) = ^(long n) { return [NSString stringWithFormat:@"https://speed.cloudflare.com/__down?bytes=%ld", n]; };
    NSArray *workloads = @[
        @[@"version (no network)", @[@"--version"], @1],
        @[@"HTTPS HEAD example.com", @[@"-sS", @"-I", @"-o", @"bench-head.txt", @"-w", @"%{time_total}\n", head], @1],
        @[@"HTTPS GET 1 MB", @[@"-sS", @"-o", @"bench-1m.bin", @"-w", @"%{time_total}\n", bytes(1000000)], @1],
        @[@"HTTPS GET 20 MB", @[@"-sS", @"-o", @"bench-20m.bin", @"-w", @"%{time_total}\n", bytes(20000000)], @1],
        @[@"10 sequential HEADs", @[@"-sS", @"-I", @"-o", @"bench-head.txt", @"-w", @"%{time_total}\n", head], @10],
    ];
    for (NSArray *workload in workloads) {
        NSString *name = workload[0]; NSArray *args = workload[1]; int repeat = [workload[2] intValue];
        NSMutableDictionary *result = [NSMutableDictionary dictionary];
        for (int round = 0; round < 6; round++) {
            for (NSString *command in @[@"curl", @"curl-native"]) {
                // Native curl reads the process environment, not the job's, so
                // CURL_CA_BUNDLE never reaches it, and its OpenSSL (not shimmed)
                // needs a real path: the same bundled CA file, named outright.
                NSArray *run = [command isEqual:@"curl-native"] && repeat && ![args containsObject:@"--version"]
                    ? [@[@"--cacert", cacert] arrayByAddingObjectsFromArray:args] : args;
                double transfer, wall = [self time:command args:run repeat:repeat transfer:&transfer];
                NSString *key = round == 0 ? [command stringByAppendingString:@".cold"] : [command stringByAppendingString:@".warm"];
                NSArray *best = result[key];
                if (!best || wall < [best[0] doubleValue]) result[key] = @[@(wall), @(transfer)];
            }
        }
        NSLog(@"CURL-BENCH | %@ | wasm cold %.3f s (curl %.3f) | wasm warm %.3f s (curl %.3f) | native cold %.3f s (curl %.3f) | native warm %.3f s (curl %.3f) |",
              name, [result[@"curl.cold"][0] doubleValue], [result[@"curl.cold"][1] doubleValue],
              [result[@"curl.warm"][0] doubleValue], [result[@"curl.warm"][1] doubleValue],
              [result[@"curl-native.cold"][0] doubleValue], [result[@"curl-native.cold"][1] doubleValue],
              [result[@"curl-native.warm"][0] doubleValue], [result[@"curl-native.warm"][1] doubleValue]);
    }
    NSString *file = [NSTemporaryDirectory() stringByAppendingPathComponent:@"bench-20m.bin"];
    XCTAssertEqual([[NSFileManager.defaultManager attributesOfItemAtPath:file error:nil] fileSize], 20000000ull);
    for (NSString *name in @[@"bench-head.txt", @"bench-1m.bin", @"bench-20m.bin"])
        [NSFileManager.defaultManager removeItemAtPath:[NSTemporaryDirectory() stringByAppendingPathComponent:name] error:nil];
}
@end
