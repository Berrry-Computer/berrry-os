#import <XCTest/XCTest.h>
#import "../TerminalSession.h"
#import "../CommandCodex.h"
#include <unistd.h>

// Embedded OpenAI Codex CLI (CodexEmbedded.framework). Skipped when the
// framework is not part of this build. No credentials: nothing here reaches a
// model; the exec test only checks that Codex fails cleanly without auth.
// Live auth.openai.com / api.openai.com probes are opt-in:
// TEST_RUNNER_BERRRY_CODEX_NETWORK_TEST=1.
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
    XCTAssertTrue([output containsString:@"codex-cli 0.164.0"], @"%@", output);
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

- (NSString *)authFile {
    return [self.codexHome stringByAppendingPathComponent:@"auth.json"];
}

// Offline: `login status`, `login --with-api-key` (key typed on stdin) writes
// $CODEX_HOME/auth.json, status reads it back, and logout removes it.
- (void)testCodexLoginStatusAndApiKeyLoginUseCodexHome {
    BerrryTerminalSession *terminal = [self terminal];
    [self send:@"unset OPENAI_API_KEY\r" terminal:terminal];
    [self read:terminal until:@"\r\n$ " timeout:5];
    [self send:@"codex login status\r" terminal:terminal];
    NSString *output = [self read:terminal until:@"\r\n$ " timeout:60];
    XCTAssertTrue([output containsString:@"Not logged in"], @"%@", output);
    XCTAssertTrue([output containsString:@"[exit 1]"], @"%@", output);

    [self send:@"codex login --with-api-key\r" terminal:terminal];
    [self read:terminal until:@"Reading API key from stdin" timeout:60];
    [self send:@"sk-berrry-test-0000000000\n\x04" terminal:terminal];
    output = [self read:terminal until:@"\r\n$ " timeout:60];
    XCTAssertTrue([output containsString:@"API key saved"], @"%@", output);
    NSString *auth = [NSString stringWithContentsOfFile:self.authFile encoding:NSUTF8StringEncoding error:nil];
    XCTAssertTrue([auth containsString:@"sk-berrry-test-0000000000"], @"%@", auth);

    [self send:@"codex login status\r" terminal:terminal];
    output = [self read:terminal until:@"\r\n$ " timeout:60];
    XCTAssertTrue([output containsString:@"API key configured"], @"%@", output);
    XCTAssertFalse([output containsString:@"[exit "], @"%@", output);

    if ([NSProcessInfo.processInfo.environment[@"BERRRY_CODEX_NETWORK_TEST"] isEqual:@"1"]) {
        // exec picks the stored key up: OpenAI now rejects the key itself
        // instead of reporting a missing bearer token.
        [self send:@"codex exec --skip-git-repo-check 'say hi'\r\x04" terminal:terminal];
        output = [self read:terminal until:@"\r\n$ " timeout:120];
        NSLog(@"codex exec with stored key:\n%@", output);
        XCTAssertTrue([output containsString:@"[exit "], @"%@", output);
        XCTAssertFalse([output containsString:@"Missing bearer"], @"%@", output);
        XCTAssertTrue([output containsString:@"401"] || [output containsString:@"Incorrect API key"], @"%@", output);
    }

    [self send:@"codex logout\r" terminal:terminal];
    [self read:terminal until:@"\r\n$ " timeout:60];
    XCTAssertFalse([NSFileManager.defaultManager fileExistsAtPath:self.authFile]);
    [self send:@"codex login status\r" terminal:terminal];
    output = [self read:terminal until:@"\r\n$ " timeout:60];
    XCTAssertTrue([output containsString:@"Not logged in"], @"%@", output);
    [terminal stop]; close(terminal.clientFD);
}

// Offline: Ctrl-C ends a Codex run that is stuck on the network (device-code
// login against a blackholed issuer), and the next run is not cancelled.
- (void)testCodexCtrlCCancelsHungLogin {
    BerrryTerminalSession *terminal = [self terminal];
    [self send:@"codex login --device-auth --experimental_issuer http://10.255.255.1\r" terminal:terminal];
    NSDate *start = NSDate.date;
    [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:3]];
    [self send:@"\x03" terminal:terminal];
    NSString *output = [self read:terminal until:@"\r\n$ " timeout:15];
    XCTAssertLessThan(-start.timeIntervalSinceNow, 15, @"%@", output);
    XCTAssertTrue([output containsString:@"^C"], @"%@", output);
    XCTAssertFalse([NSFileManager.defaultManager fileExistsAtPath:self.authFile]);
    [self send:@"codex --version\r" terminal:terminal];
    output = [self read:terminal until:@"\r\n$ " timeout:60];
    XCTAssertTrue([output containsString:@"codex-cli 0.164.0"], @"%@", output);
    [terminal stop]; close(terminal.clientFD);
}

// Opt-in (TEST_RUNNER_BERRRY_CODEX_NETWORK_TEST=1): `codex login --device-auth`
// reaches auth.openai.com and prints the verification URL and one-time code,
// then polls. Ctrl-C stops the poll; nothing is written to CODEX_HOME.
- (void)testCodexDeviceAuthPrintsCodeThenCancels {
    if (![NSProcessInfo.processInfo.environment[@"BERRRY_CODEX_NETWORK_TEST"] isEqual:@"1"])
        XCTSkip(@"Set TEST_RUNNER_BERRRY_CODEX_NETWORK_TEST=1 to contact auth.openai.com");
    BerrryTerminalSession *terminal = [self terminal];
    [self send:@"codex login --device-auth\r" terminal:terminal];
    NSString *output = [self read:terminal until:@"another person gave you this code, cancel." timeout:60];
    NSLog(@"codex device auth:\n%@", output);
    XCTAssertTrue([output containsString:@"https://auth.openai.com/codex/device"], @"%@", output);
    NSRegularExpression *code = [NSRegularExpression regularExpressionWithPattern:@"[A-Z0-9]{4}-[A-Z0-9]{4,6}(?![A-Za-z0-9])" options:0 error:nil];
    XCTAssertNotNil([code firstMatchInString:output options:0 range:NSMakeRange(0, output.length)], @"%@", output);
    XCTAssertFalse([output containsString:@"\r\n$ "], @"Codex should still be polling: %@", output);
    [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:6]]; // at least one poll
    [self send:@"\x03" terminal:terminal];
    output = [self read:terminal until:@"\r\n$ " timeout:15];
    XCTAssertTrue([output containsString:@"^C"], @"%@", output);
    XCTAssertFalse([NSFileManager.defaultManager fileExistsAtPath:self.authFile]);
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
