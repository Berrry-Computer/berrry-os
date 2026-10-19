#import <XCTest/XCTest.h>
#import "../TerminalSession.h"
#import "../CommandClaude.h"
#include <unistd.h>

#if BERRRY_CLAUDE_HOST
// Runs the user's Claude Code bundle through the terminal's `claude` command.
// cli.js is not redistributable and is never in the repo or app bundle: the
// test copies it into the app container at run time from
// $BERRRY_CLAUDE_TEST_CLI (pass as TEST_RUNNER_BERRRY_CLAUDE_TEST_CLI), else
// the dev checkout's vibe/claude-node/cli.js. Skipped when neither exists.
@interface ClaudeCommandTests : XCTestCase
@end
@implementation ClaudeCommandTests
- (void)setUp {
    NSString *source = NSProcessInfo.processInfo.environment[@"BERRRY_CLAUDE_TEST_CLI"]
        ?: @"/Users/vg/Documents/projects/phone/minimal-phone/vibe/claude-node/cli.js";
    NSString *target = BerrryClaudeScriptPath(@{});
    NSFileManager *fm = NSFileManager.defaultManager;
    if (![fm fileExistsAtPath:source]) return;
    NSDictionary *a = [fm attributesOfItemAtPath:source error:nil], *b = [fm attributesOfItemAtPath:target error:nil];
    if (b && a.fileSize == b.fileSize) return;
    [fm createDirectoryAtPath:target.stringByDeletingLastPathComponent withIntermediateDirectories:YES attributes:nil error:nil];
    [fm removeItemAtPath:target error:nil];
    NSError *error;
    XCTAssertTrue([fm copyItemAtPath:source toPath:target error:&error], @"%@", error);
}

- (BOOL)haveBundle {
    return [NSFileManager.defaultManager fileExistsAtPath:BerrryClaudeScriptPath(@{})];
}

// Waits for needle and then for the shell prompt after it (the job finished).
- (NSString *)read:(BerrryTerminalSession *)terminal finishing:(NSString *)needle seconds:(double)seconds {
    return [self read:terminal until:needle seconds:seconds prompt:YES];
}
- (NSString *)read:(BerrryTerminalSession *)terminal until:(NSString *)needle seconds:(double)seconds {
    return [self read:terminal until:needle seconds:seconds prompt:NO];
}
- (NSString *)read:(BerrryTerminalSession *)terminal until:(NSString *)needle seconds:(double)seconds prompt:(BOOL)prompt {
    NSMutableData *data = [NSMutableData data];
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:seconds];
    NSString *text = @"";
    do {
        [terminal pump];
        char bytes[4096]; ssize_t count;
        while ((count = read(terminal.clientFD, bytes, sizeof(bytes))) > 0) [data appendBytes:bytes length:count];
        text = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] ?: @"";
        NSString *plain = [text stringByReplacingOccurrencesOfString:@BERRRY_TERMINAL_PROMPT_RESET withString:@"" options:NSLiteralSearch range:NSMakeRange(0, text.length)];
        NSRange at = [plain rangeOfString:needle];
        if (at.location != NSNotFound && (!prompt || [[plain substringFromIndex:NSMaxRange(at)] containsString:@"\r\n$ "])) return text;
        [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.005]];
    } while (deadline.timeIntervalSinceNow > 0);
    NSString *plain = [text stringByReplacingOccurrencesOfString:@BERRRY_TERMINAL_PROMPT_RESET withString:@"" options:NSLiteralSearch range:NSMakeRange(0, text.length)];
    NSData *tail = [[plain substringFromIndex:plain.length > 60 ? plain.length - 60 : 0] dataUsingEncoding:NSUTF8StringEncoding];
    XCTFail(@"Missing %@ (prompt=%d, found=%d, tail=%@) in %@", needle, prompt,
            [plain rangeOfString:needle].location != NSNotFound, tail, text);
    return text;
}

- (void)type:(NSString *)line terminal:(BerrryTerminalSession *)terminal {
    NSData *d = [line dataUsingEncoding:NSUTF8StringEncoding];
    XCTAssertEqual(write(terminal.clientFD, d.bytes, d.length), (ssize_t)d.length);
}

// Direct job (no terminal): output, exit status and launch timing.
- (NSString *)runJob:(NSArray<NSString *> *)arguments environment:(NSDictionary *)extra status:(int *)status seconds:(double)seconds {
    NSMutableDictionary *environment = [NSProcessInfo.processInfo.environment mutableCopy];
    [environment addEntriesFromDictionary:extra];
    NSError *error;
    BerrryCommandJob *job = BerrryStartClaudeCommandWithSize(arguments, NSTemporaryDirectory(), environment, 80, 24, &error);
    XCTAssertNotNil(job, @"%@", error);
    NSMutableString *text = [NSMutableString string];
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:seconds];
    for (;;) {
        NSData *out = job.readOutput, *err = job.readError;
        if (out.length) [text appendString:[[NSString alloc] initWithData:out encoding:NSUTF8StringEncoding] ?: @"<bad utf8>"];
        if (err.length) [text appendString:[[NSString alloc] initWithData:err encoding:NSUTF8StringEncoding] ?: @"<bad utf8>"];
        if (job.finished && !out.length && !err.length) break;
        if (deadline.timeIntervalSinceNow < 0) { [job cancel]; XCTFail(@"claude %@ did not finish: %@", arguments, text); break; }
        [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.005]];
    }
    *status = job.exitStatus;
    NSLog(@"claude %@ -> %d\n%@", [arguments componentsJoinedByString:@" "], *status, text);
    return text;
}

- (void)testClaudeJobVersionAndHelpExit {
    if (!self.haveBundle) { XCTSkip(@"no Claude Code cli.js available"); }
    int status = -1;
    NSString *out = [self runJob:@[@"claude", @"--version"] environment:@{@"CLAUDE_HOST_TIMING": @"1"} status:&status seconds:60];
    XCTAssertTrue([out containsString:@"(Claude Code)"], @"%@", out);
    XCTAssertEqual(status, 0);
    out = [self runJob:@[@"claude", @"--help"] environment:@{@"CLAUDE_HOST_TIMING": @"1"} status:&status seconds:60];
    XCTAssertTrue([out containsString:@"Usage: claude"], @"%@", out);
    XCTAssertEqual(status, 0);
}

- (void)testClaudeVersionThroughTerminal {
    if (!self.haveBundle) { XCTSkip(@"no Claude Code cli.js available"); }
    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:NSTemporaryDirectory()];
    [self read:terminal until:@"\r\n$ " seconds:5];
    CFAbsoluteTime start = CFAbsoluteTimeGetCurrent();
    [self type:@"claude --version\r" terminal:terminal];
    NSString *out = [self read:terminal finishing:@"(Claude Code)" seconds:120];
    NSLog(@"claude --version (typed) took %.2fs", CFAbsoluteTimeGetCurrent() - start);
    XCTAssertTrue([out containsString:@"2."], @"%@", out);
    // Structured launch (executeArguments) goes through the same path.
    start = CFAbsoluteTimeGetCurrent();
    XCTAssertTrue(([terminal executeArguments:@[@"claude", @"--version"]]));
    [self read:terminal finishing:@"(Claude Code)" seconds:120];
    NSLog(@"claude --version (structured) took %.2fs", CFAbsoluteTimeGetCurrent() - start);
    [terminal stop]; close(terminal.clientFD);
}

- (void)testClaudeHelpThroughTerminal {
    if (!self.haveBundle) { XCTSkip(@"no Claude Code cli.js available"); }
    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:NSTemporaryDirectory()];
    [self read:terminal until:@"\r\n$ " seconds:5];
    [self type:@"claude --help\r" terminal:terminal];
    NSString *out = [self read:terminal finishing:@"Check for updates and install if" seconds:120];
    XCTAssertTrue([out containsString:@"Usage: claude [options] [command] [prompt]"], @"%@", out);
    [terminal stop]; close(terminal.clientFD);
}

// Stretch: a print-mode turn reaches api.anthropic.com over NSURLSession and
// fails cleanly on a deliberately invalid key. No real credentials are used.
- (void)testClaudePrintFailsCleanlyOnInvalidKey {
    if (!self.haveBundle) { XCTSkip(@"no Claude Code cli.js available"); }
    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:NSTemporaryDirectory()];
    [self read:terminal until:@"\r\n$ " seconds:5];
    NSString *config = [NSTemporaryDirectory() stringByAppendingPathComponent:[NSUUID UUID].UUIDString];
    for (NSString *assignment in @[@"ANTHROPIC_API_KEY=sk-ant-dummy-not-a-key", [@"CLAUDE_CONFIG_DIR=" stringByAppendingString:config], @"CLAUDE_HOST_TRACE=1"]) {
        [self type:[NSString stringWithFormat:@"export %@\r", assignment] terminal:terminal];
        [self read:terminal until:@"\r\n$ " seconds:5];
    }
    CFAbsoluteTime start = CFAbsoluteTimeGetCurrent();
    [self type:@"claude -p hi\r" terminal:terminal];
    NSString *out = [self read:terminal finishing:@"Invalid API key" seconds:180];
    NSLog(@"claude -p hi took %.2fs", CFAbsoluteTimeGetCurrent() - start);
    XCTAssertTrue([out containsString:@"fetch start POST https://api.anthropic.com/v1/messages"], @"%@", out);
    XCTAssertTrue([out containsString:@"/v1/messages?beta=true -> 401"], @"%@", out);
    NSLog(@"claude -p transcript:\n%@", out);
    [terminal stop]; close(terminal.clientFD);
}
@end
#endif
