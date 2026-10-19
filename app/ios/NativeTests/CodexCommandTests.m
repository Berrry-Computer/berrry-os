#import <XCTest/XCTest.h>
#import "../TerminalSession.h"
#import "../CommandCodex.h"
#include <unistd.h>

// Embedded OpenAI Codex CLI (CodexEmbedded.framework). Skipped when the
// framework is not part of this build. No credentials: nothing here reaches a
// model; the exec test only checks that Codex fails cleanly without auth.
@interface CodexCommandTests : XCTestCase
@property(nonatomic, copy) NSString *codexHome;
@end
@implementation CodexCommandTests
- (void)setUp {
    NSString *framework = [NSBundle.mainBundle.privateFrameworksPath
                           stringByAppendingPathComponent:@"CodexEmbedded.framework/CodexEmbedded"];
    if (![NSFileManager.defaultManager fileExistsAtPath:framework])
        XCTSkip(@"CodexEmbedded.framework is not bundled");
    self.codexHome = [NSTemporaryDirectory() stringByAppendingPathComponent:
                      [@"codex-home-" stringByAppendingString:NSUUID.UUID.UUIDString]];
    [NSFileManager.defaultManager createDirectoryAtPath:self.codexHome withIntermediateDirectories:YES attributes:nil error:nil];
}
- (void)tearDown {
    if (self.codexHome) [NSFileManager.defaultManager removeItemAtPath:self.codexHome error:nil];
}

- (BerrryTerminalSession *)terminal {
    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:NSTemporaryDirectory()];
    [self read:terminal until:@"\r\n$ " timeout:5];
    [self send:[NSString stringWithFormat:@"export CODEX_HOME='%@'\r", self.codexHome] terminal:terminal];
    [self read:terminal until:@"\r\n$ " timeout:5];
    return terminal;
}

- (void)testCodexVersionThroughStructuredTerminalLaunch {
    BerrryTerminalSession *terminal = [self terminal];
    XCTAssertTrue(([terminal executeArguments:@[@"codex", @"--version"]]));
    NSString *output = [self read:terminal until:@"\r\n$ " timeout:60];
    XCTAssertTrue([output containsString:@"codex-cli 0.163.0"], @"%@", output);
    // The app (and its terminal) survives: Codex's exit unwinds instead of exit(2).
    [self send:@"echo after-codex\r" terminal:terminal];
    XCTAssertTrue([[self read:terminal until:@"after-codex\r\n" timeout:5] containsString:@"after-codex"]);
    [terminal stop]; close(terminal.clientFD);
}

- (void)testCodexHelpThroughTypedCommand {
    BerrryTerminalSession *terminal = [self terminal];
    [self send:@"codex --help\r" terminal:terminal];
    NSString *output = [self read:terminal until:@"\r\n$ " timeout:60];
    XCTAssertTrue([output containsString:@"Usage: codex [OPTIONS] [PROMPT]"], @"%@", output);
    XCTAssertTrue([output containsString:@"exec"], @"%@", output);
    [self send:@"codex exec --help\r" terminal:terminal];
    output = [self read:terminal until:@"\r\n$ " timeout:60];
    XCTAssertTrue([output containsString:@"Run Codex non-interactively"], @"%@", output);
    [terminal stop]; close(terminal.clientFD);
}

- (void)testCodexExecLayerSpawnsThroughHostCommands {
    // bash -lc is how Codex runs shell commands; the iOS backend maps it to the
    // registered ios_system `sh -c` and runs it as an app-managed job.
    NSError *error; int status = -99;
    NSDictionary *environment = @{@"PATH": @"/usr/bin:/bin", @"HOME": self.codexHome};
    NSString *output = BerrryCodexExecProbe(@[@"/bin/bash", @"-lc", @"echo codex-ios-exec; pwd"],
                                            self.codexHome, environment, nil, &status, &error);
    XCTAssertNotNil(output, @"%@", error);
    XCTAssertEqual(status, 0, @"%@", output);
    XCTAssertTrue([output containsString:@"codex-ios-exec"], @"%@", output);
    XCTAssertTrue([output containsString:self.codexHome.lastPathComponent], @"%@", output);
    output = BerrryCodexExecProbe(@[@"/bin/zsh", @"-lc", @"echo codex pipe | tr a-z A-Z"],
                                  self.codexHome, environment, nil, &status, &error);
    XCTAssertEqual(status, 0, @"%@", output);
    XCTAssertTrue([output containsString:@"CODEX PIPE"], @"%@", output);
    output = BerrryCodexExecProbe(@[@"ls", self.codexHome, @"/definitely/missing"],
                                  self.codexHome, environment, nil, &status, &error);
    XCTAssertNotEqual(status, 0, @"%@", output);
    XCTAssertTrue([output containsString:@"missing"], @"%@", output);
}

- (void)testCodexExecWithoutCredentialsFailsCleanly {
    BerrryTerminalSession *terminal = [self terminal];
    [self send:@"unset OPENAI_API_KEY\r" terminal:terminal];
    [self read:terminal until:@"\r\n$ " timeout:5];
    // Piped stdin is appended to the prompt; Ctrl-D closes it so exec proceeds.
    [self send:@"codex exec --skip-git-repo-check 'say hi'\r\x04" terminal:terminal];
    NSString *output = [self read:terminal until:@"\r\n$ " timeout:120];
    NSLog(@"codex exec without credentials:\n%@", output);
    XCTAssertTrue([output containsString:@"[exit "], @"%@", output);
    [self send:@"echo still-alive\r" terminal:terminal];
    XCTAssertTrue([[self read:terminal until:@"still-alive\r\n" timeout:5] containsString:@"still-alive"]);
    [terminal stop]; close(terminal.clientFD);
}

- (NSString *)read:(BerrryTerminalSession *)terminal until:(NSString *)needle timeout:(NSTimeInterval)timeout {
    NSMutableData *data = [NSMutableData data];
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:timeout];
    NSString *text = @"";
    do {
        [terminal pump];
        char bytes[4096]; ssize_t count;
        while ((count = read(terminal.clientFD, bytes, sizeof(bytes))) > 0)
            [data appendBytes:bytes length:count];
        text = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] ?: @"";
        NSString *plain = [text stringByReplacingOccurrencesOfString:@BERRRY_TERMINAL_PROMPT_RESET withString:@""
                                                             options:NSLiteralSearch range:NSMakeRange(0, text.length)];
        if ([plain containsString:needle]) return text;
        [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.002]];
    } while (deadline.timeIntervalSinceNow > 0);
    XCTFail(@"Missing %@ in %@", needle, text);
    return text;
}
- (void)send:(NSString *)text terminal:(BerrryTerminalSession *)terminal {
    NSData *data = [text dataUsingEncoding:NSUTF8StringEncoding];
    XCTAssertEqual(write(terminal.clientFD, data.bytes, data.length), (ssize_t)data.length);
}
@end
