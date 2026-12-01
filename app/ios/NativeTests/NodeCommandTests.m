#import <XCTest/XCTest.h>
#import "../CommandJob.h"
#import "../CommandNode.h"
#include <unistd.h>

#if BERRRY_CLAUDE_HOST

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

// `node` (CommandNode.m): the JSC Node host in node mode, as a command job.
@interface NodeCommandTests : XCTestCase
@property(nonatomic, copy) NSString *directory;
@end
@implementation NodeCommandTests
- (void)setUp {
    if (![NSBundle.mainBundle pathForResource:@"claude-host" ofType:nil]) XCTSkip(@"claude-host is not bundled");
    BerrryRegisterNodeCommand();
    NSString *path = [NSTemporaryDirectory() stringByAppendingPathComponent:
                      [@"node-" stringByAppendingString:NSUUID.UUID.UUIDString]];
    [NSFileManager.defaultManager createDirectoryAtPath:[path stringByAppendingPathComponent:@"tree/a/b"]
                            withIntermediateDirectories:YES attributes:nil error:nil];
    self.directory = path.stringByResolvingSymlinksInPath;
    [self write:@"one\ntwo\n" to:@"tree/a/b/x.js"];
    [self write:@"three\n" to:@"tree/a/y.js"];
}
- (void)tearDown {
    if (self.directory) [NSFileManager.defaultManager removeItemAtPath:self.directory error:nil];
}
- (void)write:(NSString *)text to:(NSString *)name {
    XCTAssertTrue([text writeToFile:[self.directory stringByAppendingPathComponent:name] atomically:YES encoding:NSUTF8StringEncoding error:nil]);
}
- (NSArray *)node:(NSArray *)args input:(NSString *)input {
    return runCommand([@[@"node"] arrayByAddingObjectsFromArray:args], self.directory, input ?: @"", 60);
}

- (void)testEvalPrintVersion {
    NSArray *r = [self node:@[@"-e", @"console.log(JSON.stringify(process.argv.slice(1)), process.argv0)", @"x", @"y"] input:nil];
    XCTAssertEqualObjects(r[0], @0, @"%@", r[2]);
    XCTAssertEqualObjects(r[1], @"[\"x\",\"y\"] node\n");
    r = [self node:@[@"-p", @"6*7"] input:nil];
    XCTAssertEqualObjects(r[1], @"42\n");
    r = [self node:@[@"--version"] input:nil];
    XCTAssertTrue([r[1] hasPrefix:@"v"], @"%@", r[1]);
    r = [self node:@[@"-e", @"process.exit(3)"] input:nil];
    XCTAssertEqualObjects(r[0], @3);
    r = [self node:@[@"-e", @"throw new Error('boom')"] input:nil];
    XCTAssertEqualObjects(r[0], @1);
    XCTAssertTrue([r[2] containsString:@"boom"], @"%@", r[2]);
}

- (void)testScriptWithArgsAndStdin {
    [self write:@"#!/usr/bin/env node\nconst path = require('path');\nconsole.log(path.basename(__filename), process.argv.slice(2).join(','), require.main === module);\n" to:@"s.js"];
    NSArray *r = [self node:@[@"s.js", @"a", @"b c"] input:nil];
    XCTAssertEqualObjects(r[1], @"s.js a,b c true\n", @"%@", r[2]);
    r = [self node:@[@"-e", @"process.stdin.on('data', d => process.stdout.write(String(d).toUpperCase()))"] input:@"hello\n"];
    XCTAssertEqualObjects(r[1], @"HELLO\n", @"%@", r[2]);
    r = [self node:@[@"-e", @"console.log(require('fs').readFileSync(0, 'utf8').length)"] input:@"12345"];
    XCTAssertEqualObjects(r[1], @"5\n", @"%@", r[2]);
}

// `node - args` with the script on stdin: what tools/lint-render-input.sh
// does with its heredoc, walking a tree with opendirSync/statSync.
- (void)testStdinScriptLikeLint {
    NSString *script =
      @"const fs = require('fs'), path = require('path');\n"
       "let files = 0, lines = 0;\n"
       "function walk(d) {\n"
       "  const h = fs.opendirSync(d); let e;\n"
       "  while ((e = h.readSync())) { const p = path.join(d, e.name);\n"
       "    if (fs.statSync(p).isDirectory()) walk(p); else { files++; lines += fs.readFileSync(p, 'utf8').split('\\n').length - 1; } }\n"
       "  h.closeSync();\n"
       "}\n"
       "process.argv.slice(2).forEach(walk);\n"
       "console.log('files=' + files + ' lines=' + lines, __filename.endsWith('[stdin]'));\n";
    NSArray *r = [self node:@[@"-", @"tree"] input:script];
    XCTAssertEqualObjects(r[0], @0, @"%@", r[2]);
    XCTAssertEqualObjects(r[1], @"files=2 lines=3 true\n", @"%@", r[2]);
}

- (void)testEsModule {
    [self write:@"export const answer = 42;\nexport default function twice(x) { return x * 2; }\n" to:@"lib.mjs"];
    [self write:@"import twice, { answer } from './lib.mjs';\nimport * as path from 'node:path';\n"
      "await new Promise(r => setTimeout(r, 5));\nconsole.log('esm', answer, twice(4), path.basename(import.meta.url));\n" to:@"main.mjs"];
    NSArray *r = [self node:@[@"main.mjs"] input:nil];
    XCTAssertEqualObjects(r[0], @0, @"%@", r[2]);
    XCTAssertEqualObjects(r[1], @"esm 42 8 main.mjs\n", @"%@", r[2]);
}
@end
#endif
