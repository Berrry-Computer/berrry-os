#import <XCTest/XCTest.h>
#import "../CommandProcess.h"
#import "../CommandRipgrep.h"
#import "../CommandWasi.h"
#include <mach/mach.h>
#include <mach/mach_time.h>
#include <stdatomic.h>
#include <sys/param.h>
#include <unistd.h>

// Native ripgrep (RipgrepEmbedded.framework) vs the bundled wasm3 rg.wasm on
// the same trees, with the argv Claude Code's Grep/Glob tools send. Opt-in:
//   TEST_RUNNER_BERRRY_RG_BENCH_ROOT=<dir with trees to copy into Documents>
//   TEST_RUNNER_BERRRY_RG_BENCH_OUT=<file for the raw numbers>
// Every immediate subdirectory of the root is one tree.

@interface RipgrepBenchTests : XCTestCase
@end

static double seconds(uint64_t ticks) {
    static mach_timebase_info_data_t base;
    if (!base.denom) mach_timebase_info(&base);
    return (double)ticks * base.numer / base.denom / 1e9;
}
static uint64_t footprint(void) {
    task_vm_info_data_t info;
    mach_msg_type_number_t count = TASK_VM_INFO_COUNT;
    return task_info(mach_task_self(), TASK_VM_INFO, (task_info_t)&info, &count) == KERN_SUCCESS ? info.phys_footprint : 0;
}
static NSUInteger drainCount(int fd, NSMutableData *keep) {
    NSUInteger total = 0;
    char buffer[65536]; ssize_t n;
    while ((n = read(fd, buffer, sizeof buffer)) != 0) {
        if (n < 0) { if (errno == EINTR) continue; break; }
        total += n;
        [keep appendBytes:buffer length:n];
    }
    close(fd);
    return total;
}

typedef struct { double wall; uint64_t peak; NSUInteger bytes; int status; } Sample;

@interface RipgrepBenchTests ()
@property(nonatomic, strong) NSMutableData *lastOut, *lastErr;
@end

@implementation RipgrepBenchTests

- (Sample)run:(NSArray<NSString *> *)argv in:(NSString *)directory {
    const char **args = calloc(argv.count + 1, sizeof(char *));
    for (NSUInteger i = 0; i < argv.count; i++) args[i] = argv[i].UTF8String;
    const char *envp[] = {"PATH=/usr/bin:/bin", "HOME=/tmp", NULL};
    __block _Atomic uint64_t peak = 0;
    __block _Atomic int sampling = 1;
    uint64_t base = footprint();
    dispatch_semaphore_t sampled = dispatch_semaphore_create(0);
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        while (sampling) {
            uint64_t now = footprint();
            if (now > peak) peak = now;
            usleep(2000);
        }
        dispatch_semaphore_signal(sampled);
    });
    uint64_t start = mach_absolute_time();
    BerrryProcess process;
    int error = berrry_process_start((int)argv.count, args, envp, directory.fileSystemRepresentation, &process);
    free(args);
    XCTAssertEqual(error, 0);
    Sample sample = {0};
    if (!error) {
        close(process.input_fd); // Node's stdio 'ignore'
        __block NSUInteger bytes = 0;
        NSMutableData *keepOut = self.lastOut = [NSMutableData data], *keepErr = self.lastErr = [NSMutableData data];
        int outFd = process.output_fd, errFd = process.error_fd;
        dispatch_group_t group = dispatch_group_create();
        dispatch_group_async(group, dispatch_get_global_queue(0, 0), ^{ bytes = drainCount(outFd, keepOut); });
        dispatch_group_async(group, dispatch_get_global_queue(0, 0), ^{ drainCount(errFd, keepErr); });
        dispatch_group_wait(group, DISPATCH_TIME_FOREVER);
        int status = -1;
        berrry_process_wait(process.id, &status);
        sample.wall = seconds(mach_absolute_time() - start);
        sample.bytes = bytes;
        sample.status = status;
    }
    sampling = 0;
    dispatch_semaphore_wait(sampled, DISPATCH_TIME_FOREVER);
    sample.peak = peak > base ? peak - base : 0;
    return sample;
}

static double median(NSArray<NSNumber *> *values) {
    NSArray *sorted = [values sortedArrayUsingSelector:@selector(compare:)];
    NSUInteger n = sorted.count;
    return n % 2 ? [sorted[n / 2] doubleValue] : ([sorted[n / 2 - 1] doubleValue] + [sorted[n / 2] doubleValue]) / 2;
}

- (void)testNativeVersusWasm {
    NSDictionary *env = NSProcessInfo.processInfo.environment;
    NSString *root = env[@"BERRRY_RG_BENCH_ROOT"], *outPath = env[@"BERRRY_RG_BENCH_OUT"];
    if (!root.length) XCTSkip(@"set TEST_RUNNER_BERRRY_RG_BENCH_ROOT to run the benchmark");
    if (!BerrryRipgrepNativeAvailable()) XCTSkip(@"RipgrepEmbedded.framework is not bundled");
    char wasmPath[MAXPATHLEN];
    XCTAssertEqual(berrry_wasi_resolve("rg", wasmPath, sizeof wasmPath), 1);
    BerrryRegisterRipgrepCommand();
    NSFileManager *fm = NSFileManager.defaultManager;
    NSString *documents = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
    NSString *benchDir = [documents stringByAppendingPathComponent:@"rg-bench"];
    [fm removeItemAtPath:benchDir error:nil];
    [fm createDirectoryAtPath:benchDir withIntermediateDirectories:YES attributes:nil error:nil];
    NSMutableString *report = [NSMutableString string];
    void (^line)(NSString *) = ^(NSString *text) { [report appendFormat:@"%@\n", text]; NSLog(@"rg-bench %@", text); };

    // Claude Code 2.1.310 Grep: --hidden, VCS globs, --max-columns 500, then mode flags, pattern, path.
    NSArray *grepBase = @[@"--hidden", @"--glob", @"!.git", @"--glob", @"!.svn", @"--glob", @"!.hg", @"--glob", @"!.bzr",
                          @"--glob", @"!.jj", @"--glob", @"!.sl", @"--max-columns", @"500"];
    NSArray *workloads = @[
        @[@"grep -l (files_with_matches)", [grepBase arrayByAddingObjectsFromArray:@[@"-l", @"env\\.state", @"."]]],
        @[@"grep -n -i --glob *.js (content)", [grepBase arrayByAddingObjectsFromArray:@[@"-i", @"-n", @"--glob", @"*.js", @"hitzone\\(", @"."]]],
        @[@"grep --json", @[@"--json", @"TODO", @"."]],
        @[@"grep -n --type js", [grepBase arrayByAddingObjectsFromArray:@[@"-n", @"--type", @"js", @"require\\(", @"."]]],
        @[@"files (Glob)", @[@"--files", @"--glob", @"**/*.js", @"--sort=modified", @"--no-ignore", @"--hidden", @"--glob", @"!**/.git/**", @"."]],
        @[@"no match", [grepBase arrayByAddingObjectsFromArray:@[@"-l", @"zq9xNoSuchToken", @"."]]],
    ];
    NSArray *trees = [[fm contentsOfDirectoryAtPath:root error:nil] sortedArrayUsingSelector:@selector(compare:)];
    int warmRuns = [env[@"BERRRY_RG_BENCH_RUNS"] intValue] ?: 5;
    line([NSString stringWithFormat:@"# native = RipgrepEmbedded.framework, wasm = wasm3 %s; %d warm runs; seconds; peak = max phys_footprint growth during the run",
          wasmPath, warmRuns]);
    // TEST_RUNNER_BERRRY_RG_BENCH_DUMP=<dir>: each engine's last stdout/stderr per workload.
    NSString *dump = env[@"BERRRY_RG_BENCH_DUMP"];
    if (dump.length) [fm createDirectoryAtPath:dump withIntermediateDirectories:YES attributes:nil error:nil];
    BOOL first = YES;
    for (NSString *name in trees) {
        NSString *source = [root stringByAppendingPathComponent:name];
        BOOL isDir = NO;
        if (![fm fileExistsAtPath:source isDirectory:&isDir] || !isDir || [name hasPrefix:@"."]) continue;
        NSString *tree = [benchDir stringByAppendingPathComponent:name];
        XCTAssertTrue([fm copyItemAtPath:source toPath:tree error:nil]);
        NSUInteger files = 0; unsigned long long size = 0;
        for (NSString *rel in [fm enumeratorAtPath:tree]) {
            NSDictionary *attrs = [fm attributesOfItemAtPath:[tree stringByAppendingPathComponent:rel] error:nil];
            if ([attrs.fileType isEqual:NSFileTypeRegular]) { files++; size += attrs.fileSize; }
        }
        line([NSString stringWithFormat:@"\n## tree %@: %lu files, %.1f MB", name, (unsigned long)files, size / 1e6]);
        line(@"workload | engine | cold s | warm median s | warm min s | peak MB | out bytes | status");
        for (NSArray *w in workloads) {
            for (NSString *engine in @[@"native", @"wasm"]) {
                NSArray *argv = [engine isEqual:@"native"] ? [@[@"rg"] arrayByAddingObjectsFromArray:w[1]]
                                                          : [@[@"wasm3", @(wasmPath)] arrayByAddingObjectsFromArray:w[1]];
                Sample cold = [self run:argv in:tree];
                NSMutableArray *walls = [NSMutableArray array];
                uint64_t peak = cold.peak;
                Sample last = cold;
                for (int i = 0; i < warmRuns; i++) {
                    last = [self run:argv in:tree];
                    [walls addObject:@(last.wall)];
                    peak = MAX(peak, last.peak);
                }
                if (dump.length) {
                    NSString *stem = [NSString stringWithFormat:@"%@/%@-%lu-%@", dump, name, (unsigned long)[workloads indexOfObject:w], engine];
                    [self.lastOut writeToFile:[stem stringByAppendingString:@".out"] atomically:YES];
                    [self.lastErr writeToFile:[stem stringByAppendingString:@".err"] atomically:YES];
                }
                line([NSString stringWithFormat:@"%@ | %@ | %.3f%@ | %.3f | %.3f | %.1f | %lu | %d",
                      w[0], engine, cold.wall, first ? @" (first in process)" : @"", median(walls),
                      [[walls valueForKeyPath:@"@min.self"] doubleValue], peak / 1e6, (unsigned long)last.bytes, last.status]);
            }
            first = NO;
        }
    }

    // Startup: a trivial search on a tiny directory, 20 times.
    NSString *tiny = [benchDir stringByAppendingPathComponent:@"tiny"];
    [fm createDirectoryAtPath:tiny withIntermediateDirectories:YES attributes:nil error:nil];
    [@"one needle\n" writeToFile:[tiny stringByAppendingPathComponent:@"a.txt"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    line(@"\n## startup: rg -c needle a.txt in a 1-file dir, 20 runs");
    line(@"engine | median s | min s | max s");
    for (NSString *engine in @[@"native", @"wasm"]) {
        NSArray *argv = [engine isEqual:@"native"] ? @[@"rg", @"-c", @"needle", @"a.txt"]
                                                  : @[@"wasm3", @(wasmPath), @"-c", @"needle", @"a.txt"];
        NSMutableArray *walls = [NSMutableArray array];
        for (int i = 0; i < 20; i++) {
            Sample s = [self run:argv in:tiny];
            XCTAssertEqual(s.status, 0);
            [walls addObject:@(s.wall)];
        }
        line([NSString stringWithFormat:@"%@ | %.4f | %.4f | %.4f", engine, median(walls),
              [[walls valueForKeyPath:@"@min.self"] doubleValue], [[walls valueForKeyPath:@"@max.self"] doubleValue]]);
    }
    [fm removeItemAtPath:benchDir error:nil];
    if (outPath.length) [report writeToFile:outPath atomically:YES encoding:NSUTF8StringEncoding error:nil];
}
@end
