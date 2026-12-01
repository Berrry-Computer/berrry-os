#import <XCTest/XCTest.h>
#import "../CommandJob.h"
#import "../CommandTestbed.h"
#import "../VirtualPaths.h"
#include <unistd.h>

// Runs exact argv as a command job (no shell), feeding input, and returns
// status, stdout and stderr.
static NSArray *runCommand(NSArray<NSString *> *arguments, NSString *directory, NSString *input, NSTimeInterval timeout) {
    BerrryCommandJob *job = [BerrryCommandJob startArguments:arguments directory:directory
                                                 environment:@{@"PATH": @"/usr/bin:/bin", @"HOME": directory} error:nil];
    if (!job) return @[@(-1), @"", @"no job"];
    NSData *data = [input dataUsingEncoding:NSUTF8StringEncoding];
    NSUInteger sent = 0;
    NSMutableData *out = [NSMutableData data], *err = [NSMutableData data];
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:timeout];
    BOOL closed = NO;
    while (!job.finished && deadline.timeIntervalSinceNow > 0) {
        if (!closed) {
            if (sent < data.length) {
                NSInteger n = [job writeInput:[data subdataWithRange:NSMakeRange(sent, data.length - sent)]];
                if (n > 0) sent += (NSUInteger)n;
                else if (n < 0) sent = data.length;
            }
            if (sent >= data.length) { [job finishInput]; closed = YES; }
        }
        [out appendData:job.readOutput]; [err appendData:job.readError];
        [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
    }
    if (!job.finished) [job cancel];
    [out appendData:job.readOutput]; [err appendData:job.readError];
    NSString *o = [[NSString alloc] initWithData:out encoding:NSUTF8StringEncoding] ?: @"";
    NSString *e = [[NSString alloc] initWithData:err encoding:NSUTF8StringEncoding] ?: @"";
    NSLog(@"$ %@ -> %d\n%@\n[stderr]\n%@", [arguments componentsJoinedByString:@" "], job.finished ? job.exitStatus : -1, o, e);
    return @[@(job.finished ? job.exitStatus : -1), o, e];
}

// `vibe-testbed` (CommandTestbed.m) as a command job: the shared engine
// runner offscreen, inside the app. Outputs go to a fresh temp directory;
// state goes to <vibe>/state-testbed, never Documents/state.
@interface VibeTestbedCommandTests : XCTestCase
@property(nonatomic, copy) NSString *directory;
@end
@implementation VibeTestbedCommandTests
- (void)setUp {
    BerrryRegisterTestbedCommand();
    NSString *path = [NSTemporaryDirectory() stringByAppendingPathComponent:
                      [@"vt-" stringByAppendingString:NSUUID.UUID.UUIDString]];
    [NSFileManager.defaultManager createDirectoryAtPath:path withIntermediateDirectories:YES attributes:nil error:nil];
    self.directory = path.stringByResolvingSymlinksInPath;
}
- (void)tearDown {
    if (self.directory) [NSFileManager.defaultManager removeItemAtPath:self.directory error:nil];
}
- (NSArray *)vt:(NSArray *)args {
    return runCommand([@[@"vibe-testbed"] arrayByAddingObjectsFromArray:args], self.directory, @"", 180);
}
- (void)assertPng:(NSString *)name {
    NSString *path = [self.directory stringByAppendingPathComponent:name];
    NSData *data = [NSData dataWithContentsOfFile:path];
    XCTAssertGreaterThan(data.length, 1000u, @"%@", path);
    XCTAssertTrue(data.length > 8 && !memcmp(data.bytes, "\x89PNG", 4), @"%@", path);
}

- (void)testRendersClockToPng {
    NSString *statePath = [BerrryRealPath(@"/Documents") stringByAppendingPathComponent:@"state"];
    NSArray *before = [NSFileManager.defaultManager contentsOfDirectoryAtPath:statePath error:nil];
    NSArray *r = [self vt:@[@"app.clock@full", @"--out", @"clock.png"]];
    XCTAssertEqualObjects(r[0], @0, @"%@ %@", r[1], r[2]);
    XCTAssertTrue([r[1] containsString:@"render ok"], @"%@", r[1]);
    XCTAssertTrue([r[1] containsString:@"png="], @"%@", r[1]);
    XCTAssertFalse([r[1] containsString:@"/var/mobile"], @"real path leaked: %@", r[1]);
    [self assertPng:@"clock.png"];
    // Again in the same process, another size: a fresh runtime each time.
    r = [self vt:@[@"app.clock@full()", @"--out", @"clock2.png", @"--w", @"1084", @"--h", @"2412"]];
    XCTAssertEqualObjects(r[0], @0, @"%@ %@", r[1], r[2]);
    [self assertPng:@"clock2.png"];
    // A virtual output path.
    NSString *virtualDir = BerrryVirtualPath(self.directory);
    r = [self vt:@[@"app.clock@full", @"--out", [virtualDir stringByAppendingPathComponent:@"v.png"]]];
    XCTAssertEqualObjects(r[0], @0, @"%@ %@", r[1], r[2]);
    [self assertPng:@"v.png"];
    NSArray *after = [NSFileManager.defaultManager contentsOfDirectoryAtPath:statePath error:nil];
    XCTAssertEqualObjects([NSSet setWithArray:before ?: @[]], [NSSet setWithArray:after ?: @[]], @"live state/ changed");
}

- (void)testAllSizes {
    NSArray *r = [self vt:@[@"app.clock@full", @"--out", @"all.png", @"--all-sizes"]];
    XCTAssertEqualObjects(r[0], @0, @"%@ %@", r[1], r[2]);
    for (NSString *size in @[@"600x800", @"1084x2412", @"1236x1648"])
        [self assertPng:[NSString stringWithFormat:@"all-%@.png", size]];
}

- (void)testUsageAndUnknownSpec {
    NSArray *r = [self vt:@[@"app.nosuchwidget@full"]];
    XCTAssertEqualObjects(r[0], @2);
    XCTAssertTrue([r[2] containsString:@"cannot resolve spec"], @"%@", r[2]);
    r = [self vt:@[]];
    XCTAssertEqualObjects(r[0], @2);
    r = [self vt:@[@"app.clock@full", @"--interactive"]];
    XCTAssertEqualObjects(r[0], @2);
}

// A widget that throws in render, and one that throws in onInput on a tap.
- (void)testThrowingWidgetFails {
    NSString *dir = [self.directory stringByAppendingPathComponent:@"bad"];
    [NSFileManager.defaultManager createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:nil];
    [@"module.exports = { render: function (ctx, env) { ctx.clear('#ffffff'); throw new Error('kaboom-render'); } };"
        writeToFile:[dir stringByAppendingPathComponent:@"render.js"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    [@"module.exports = {\n"
      "  onInput: function (events, env) { for (var i = 0; i < events.length; i++) if (events[i].hit === 'b') throw new Error('kaboom-input'); return true; },\n"
      "  render: function (ctx, env) { ctx.clear('#ffffff'); ctx.setColor('#000000'); ctx.fillRect(0, 0, 200, 200); env.hitZone(0, 0, 200, 200, 'b'); }\n};"
        writeToFile:[dir stringByAppendingPathComponent:@"input.js"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    NSArray *r = [self vt:@[@"bad/render.js", @"--out", @"r.png"]];
    XCTAssertEqualObjects(r[0], @1, @"%@ %@", r[1], r[2]);
    XCTAssertTrue([r[2] containsString:@"kaboom-render"], @"%@", r[2]);
    r = [self vt:@[@"bad/input.js", @"--out", @"i0.png"]];
    XCTAssertEqualObjects(r[0], @0, @"%@ %@", r[1], r[2]);
    XCTAssertTrue([r[1] containsString:@"hit_zones"], @"%@", r[1]);
    r = [self vt:@[@"bad/input.js", @"--out", @"i.png", @"--hit", @"b"]];
    XCTAssertEqualObjects(r[0], @1, @"%@ %@", r[1], r[2]);
    XCTAssertTrue([r[2] containsString:@"kaboom-input"], @"%@", r[2]);
}
@end
