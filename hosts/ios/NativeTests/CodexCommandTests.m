#import <XCTest/XCTest.h>
#import "../TerminalSession.h"
#import "../CommandCodex.h"
#import "TerminalScreen.h"
#include <unistd.h>
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>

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
    [self send:@"sk-berrry-test-0000000000\n\x04" terminal:terminal];  // fake, test only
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

// Bare `codex` is the interactive ratatui TUI: isatty/termios/TIOCGWINSZ on
// fds 0-2 are the terminal session's, keys arrive raw, SIGWINCH redraws, and
// Ctrl-C on the sign-in step quits back to the shell. No credentials: the
// first screen is sign-in; the API-key step is entered and left with Esc.
- (void)testBareCodexRunsInteractiveSignIn {
    BerrryTerminalSession *terminal = [self terminal];
    [self send:@"unset OPENAI_API_KEY\r" terminal:terminal];
    [self read:terminal until:@"\r\n$ " timeout:5];
    BerrryTestScreen *screen = [[BerrryTestScreen alloc] initWithSession:terminal columns:90 rows:30];
    [screen type:@"codex\r"];
    XCTAssertNotNil([screen waitFor:@"Sign in with ChatGPT" seconds:120], @"%@\n%@", screen.text, screen.transcript);
    XCTAssertFalse([screen.transcript containsString:@"stdin is not a terminal"], @"%@", screen.transcript);
    [screen pumpFor:2];
    XCTAssertTrue([[screen lineContaining:@"Sign in with ChatGPT"] hasPrefix:@"> 1."], @"%@", screen.text);

    [screen type:@"\x1b[B"]; // Down
    XCTAssertNotNil([screen waitForLine:@"> 2." containing:@"Device Code" seconds:20], @"%@", screen.text);
    [screen type:@"\x1b[B"];
    XCTAssertNotNil([screen waitForLine:@"> 3." containing:@"API key" seconds:20], @"%@", screen.text);
    [screen type:@"\x1b[A"]; // Up
    XCTAssertNotNil([screen waitForLine:@"> 2." containing:@"Device Code" seconds:20], @"%@", screen.text);
    [screen type:@"\x1b[B"];
    XCTAssertNotNil([screen waitForLine:@"> 3." containing:@"API key" seconds:20], @"%@", screen.text);

    NSUInteger mark = screen.transcript.length; // resize: SIGWINCH, a redraw at the new size
    [screen resizeColumns:70 rows:24];
    XCTAssertNotNil([screen waitForOutput:@"Sign in with ChatGPT" after:mark seconds:20], @"%@", screen.text);
    XCTAssertNotNil([screen waitForLine:@"> 3." containing:@"API key" seconds:5], @"%@", screen.text);

    [screen type:@"\r"]; // Enter: the API key entry step
    XCTAssertNotNil([screen waitFor:@"Paste or type your API key" seconds:20], @"%@", screen.text);
    [screen type:@"\x1b"]; // Esc: back to the sign-in choices
    XCTAssertNotNil([screen waitFor:@"Sign in with ChatGPT" seconds:20], @"%@", screen.text);
    [screen pumpFor:0.5];
    XCTAssertFalse([screen.text containsString:@"Paste or type your API key"], @"%@", screen.text);

    mark = screen.transcript.length;
    [screen type:@"\x03"]; // Ctrl-C is Codex's quit key here
    XCTAssertTrue([screen waitForPromptAfter:mark seconds:30], @"%@", screen.text);
    XCTAssertFalse([[screen.transcript substringFromIndex:mark] containsString:@"[exit "], @"%@", screen.transcript);
    XCTAssertFalse(screen.alternateScreen);
    XCTAssertFalse([NSFileManager.defaultManager fileExistsAtPath:self.authFile]);
    [self send:@"echo after-codex\r" terminal:terminal];
    XCTAssertNotNil([screen waitFor:@"after-codex\n$" seconds:5], @"%@", screen.text);
    // Terminal state does not leak into the next (non-terminal) run.
    [self send:@"codex --version\r" terminal:terminal];
    XCTAssertNotNil([screen waitFor:@"codex-cli 0.164.0" seconds:60], @"%@", screen.text);
    [screen saveTranscript:@"codex-sign-in"];
    [terminal stop]; close(terminal.clientFD);
}

- (void)testCodexTerminalArgumentsAreTheInteractiveForms {
    for (NSArray *arguments in @[@[@"codex"], @[@"codex", @"fix the build"], @[@"codex", @"resume"],
                                 @[@"codex", @"-m", @"gpt-5", @"hi"], @[@"codex", @"--", @"exec"]])
        XCTAssertTrue(BerrryCodexArgumentsUseTerminal(arguments), @"%@", arguments);
    for (NSArray *arguments in @[@[@"codex", @"exec", @"hi"], @[@"codex", @"--version"], @[@"codex", @"-h"],
                                 @[@"codex", @"login", @"status"], @[@"codex", @"mcp", @"list"], @[@"codex", @"resume", @"--help"],
                                 @[@"codex", @"--codex-run-as-apply-patch", @"*** Begin Patch\n*** End Patch"]])
        XCTAssertFalse(BerrryCodexArgumentsUseTerminal(arguments), @"%@", arguments);
    XCTAssertEqualObjects(BerrryCodexNoDaemonArguments(@[@"codex", @"resume"]), (@[@"codex", @"--no-daemon", @"resume"]));
    XCTAssertEqualObjects(BerrryCodexNoDaemonArguments(@[@"codex", @"--no-daemon"]), (@[@"codex", @"--no-daemon"]));
    XCTAssertEqualObjects(BerrryCodexNoDaemonArguments(@[@"codex", @"--remote", @"ws://x"]), (@[@"codex", @"--remote", @"ws://x"]));
}

// Codex's apply_patch on a file named by its virtual path (/Documents/...),
// as the model writes it from the session cwd. Codex on the iPad failed with
// "Failed to read file to update /Documents/...: No such file" (2026-12-07).
// Runs the arg0 entry point, the same codex_apply_patch code without a model.
- (void)testApplyPatchOnVirtualDocumentsPath {
    NSString *documents = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
    NSString *dir = [documents stringByAppendingPathComponent:[@"patch-test-" stringByAppendingString:NSUUID.UUID.UUIDString]];
    [NSFileManager.defaultManager createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:nil];
    NSString *file = [dir stringByAppendingPathComponent:@"a.js"];
    [@"one\ntwo\n" writeToFile:file atomically:YES encoding:NSUTF8StringEncoding error:nil];
    NSString *virtualDir = [@"/Documents" stringByAppendingPathComponent:dir.lastPathComponent];
    NSString *home = [@"CODEX_HOME=" stringByAppendingString:self.codexHome];
    for (NSArray *edit in @[@[[virtualDir stringByAppendingPathComponent:@"a.js"], @"two", @"TWO"], @[@"a.js", @"TWO", @"three"]]) {
        NSString *patch = [NSString stringWithFormat:@"*** Begin Patch\n*** Update File: %@\n@@\n-%@\n+%@\n*** End Patch", edit[0], edit[1], edit[2]];
        NSError *error;
        BerrryCommandJob *job = BerrryStartCodexCommandWithSize(@[@"codex", @"--codex-run-as-apply-patch", patch], virtualDir,
            @{@"PATH": @"/usr/bin:/bin", @"CODEX_HOME": self.codexHome}, nil, 80, 24, &error);
        XCTAssertNotNil(job, @"%@", error); if (!job) continue;
        [job finishInput];
        NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:60];
        while (!job.finished && deadline.timeIntervalSinceNow > 0)
            [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
        int status = job.finished ? job.exitStatus : -1;
        NSString *output = [[[NSString alloc] initWithData:job.readOutput encoding:NSUTF8StringEncoding] stringByAppendingString:
                            [[NSString alloc] initWithData:job.readError encoding:NSUTF8StringEncoding] ?: @""];
        NSLog(@"APPLY-PATCH %@ (status %d): %@", edit[0], status, output);
        XCTAssertEqual(status, 0, @"%@: %@", edit[0], output);
    }
    XCTAssertEqualObjects([NSString stringWithContentsOfFile:file encoding:NSUTF8StringEncoding error:nil], @"one\nthree\n");
    [NSFileManager.defaultManager removeItemAtPath:dir error:nil];
}

// A whole `codex exec` turn against a local stand-in for the Responses API
// that answers with apply_patch calls, under workspace-write as on the iPad.
// iOS has no platform sandbox, so a workspace-write patch needs an approval
// (the iPad's on-request session asked the user); exec has no user, so the
// auto reviewer approves here, answered by the same stand-in. An approved
// patch then runs unsandboxed with follow_symlinks off, through codex's
// no-follow walk (open "/", then openat per component), which missed the
// virtual /Documents mapping: "Failed to read file to update /Documents/...:
// No such file" (2026-12-07). The arg0 test above follows symlinks and never
// saw it.
- (void)testExecTurnAppliesPatchUnderWorkspaceWrite {
    NSString *documents = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
    NSString *dir = [documents stringByAppendingPathComponent:[@"patch-session-" stringByAppendingString:NSUUID.UUID.UUIDString]];
    [NSFileManager.defaultManager createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:nil];
    NSString *file = [dir stringByAppendingPathComponent:@"a.js"];
    [@"one\ntwo\n" writeToFile:file atomically:YES encoding:NSUTF8StringEncoding error:nil];
    NSString *virtualDir = [@"/Documents" stringByAppendingPathComponent:dir.lastPathComponent];
    NSString *(^patch)(NSString *, NSString *, NSString *) = ^(NSString *path, NSString *from, NSString *to) {
        return [NSString stringWithFormat:@"*** Begin Patch\n*** Update File: %@\n@@\n-%@\n+%@\n*** End Patch", path, from, to];
    };
    NSArray<NSString *> *patches = @[patch([virtualDir stringByAppendingPathComponent:@"a.js"], @"two", @"TWO"),
                                     patch(@"a.js", @"TWO", @"three")];
    NSMutableArray<NSString *> *requests = [NSMutableArray array];
    int port = 0;
    int listener = [self startResponsesServer:patches requests:requests port:&port];
    XCTAssertGreaterThan(listener, 0); if (listener <= 0) return;

    NSString *provider = [NSString stringWithFormat:@"model_providers.mock={name=\"mock\",base_url=\"http://127.0.0.1:%d/v1\","
                          "wire_api=\"responses\",requires_openai_auth=false,supports_websockets=false}", port];
    NSError *error;
    BerrryCommandJob *job = BerrryStartCodexCommandWithSize(
        @[@"codex", @"exec", @"--skip-git-repo-check", @"-s", @"workspace-write",
          @"-c", @"approval_policy=\"on-request\"", @"-c", @"approvals_reviewer=\"auto_review\"",
          @"-c", @"model_provider=\"mock\"", @"-c", provider, @"edit a.js"],
        virtualDir, @{@"PATH": @"/usr/bin:/bin", @"CODEX_HOME": self.codexHome, @"CODEX_API_KEY": @"dummy"},
        nil, 80, 24, &error);
    XCTAssertNotNil(job, @"%@", error);
    if (job) {
        [job finishInput];
        NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:180];
        while (!job.finished && deadline.timeIntervalSinceNow > 0)
            [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
        NSString *output = [[[NSString alloc] initWithData:job.readOutput encoding:NSUTF8StringEncoding] ?: @""
                            stringByAppendingString:[[NSString alloc] initWithData:job.readError encoding:NSUTF8StringEncoding] ?: @""];
        NSLog(@"EXEC-APPLY-PATCH (status %d): %@", job.finished ? job.exitStatus : -1, output);
        XCTAssertTrue(job.finished, @"%@", output);
        XCTAssertEqual(job.exitStatus, 0, @"%@", output);
        NSString *sent;
        @synchronized (requests) { sent = [requests componentsJoinedByString:@"\n"]; }
        XCTAssertTrue([sent containsString:@"apply_patch"], @"unreadable request bodies: %@", sent);
        XCTAssertFalse([sent containsString:@"patch rejected"], @"%@", sent);
        XCTAssertFalse([sent containsString:@"Failed to read"], @"%@", sent);
        XCTAssertFalse([sent containsString:@"No such file"], @"%@", sent);
    }
    close(listener);
    XCTAssertEqualObjects([NSString stringWithContentsOfFile:file encoding:NSUTF8StringEncoding error:nil], @"one\nthree\n");
    [NSFileManager.defaultManager removeItemAtPath:dir error:nil];
}

// Serves POST .../responses on 127.0.0.1: the n-th turn request gets an
// apply_patch call for patches[n], then a bare completion; an auto-review
// request (its output schema names "risk_level") gets an allow. Turn request
// bodies are kept (they carry the tool outputs). Anything else is a 404.
// Closing the returned socket ends the accept loop.
- (int)startResponsesServer:(NSArray<NSString *> *)patches requests:(NSMutableArray<NSString *> *)requests port:(int *)port {
    int listener = socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in address = {.sin_len = sizeof address, .sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
    socklen_t length = sizeof address;
    if (listener < 0 || bind(listener, (struct sockaddr *)&address, sizeof address) || listen(listener, 8) ||
        getsockname(listener, (struct sockaddr *)&address, &length)) return -1;
    *port = ntohs(address.sin_port);
    NSString *(^event)(NSDictionary *) = ^(NSDictionary *body) {
        NSData *json = [NSJSONSerialization dataWithJSONObject:body options:0 error:nil];
        return [NSString stringWithFormat:@"event: %@\ndata: %@\n\n", body[@"type"],
                [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding]];
    };
    [NSThread detachNewThreadWithBlock:^{
        NSUInteger turn = 0;
        for (;;) {
            int client = accept(listener, NULL, NULL);
            if (client < 0) return;
            NSMutableData *data = [NSMutableData data];
            NSRange headerEnd = {NSNotFound, 0};
            NSInteger contentLength = 0;
            char bytes[65536]; ssize_t count;
            while ((count = read(client, bytes, sizeof bytes)) > 0) {
                [data appendBytes:bytes length:count];
                if (headerEnd.location == NSNotFound) {
                    headerEnd = [data rangeOfData:[@"\r\n\r\n" dataUsingEncoding:NSUTF8StringEncoding] options:0 range:NSMakeRange(0, data.length)];
                    if (headerEnd.location == NSNotFound) continue;
                    NSString *head = [[NSString alloc] initWithData:[data subdataWithRange:NSMakeRange(0, headerEnd.location)] encoding:NSUTF8StringEncoding];
                    for (NSString *line in [head componentsSeparatedByString:@"\r\n"])
                        if ([line.lowercaseString hasPrefix:@"content-length:"]) contentLength = [line substringFromIndex:15].integerValue;
                }
                if ((NSInteger)data.length >= (NSInteger)NSMaxRange(headerEnd) + contentLength) break;
            }
            NSString *request = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] ?: @"";
            NSString *firstLine = [request componentsSeparatedByString:@"\r\n"].firstObject;
            NSString *response;
            if ([firstLine hasPrefix:@"POST "] && [firstLine containsString:@"/responses"] && [request containsString:@"\"risk_level\""]) {
                NSData *verdict = [NSJSONSerialization dataWithJSONObject:@{@"risk_level": @"low", @"user_authorization": @"high",
                    @"outcome": @"allow", @"rationale": @"Test patch inside the workspace."} options:0 error:nil];
                NSMutableString *stream = [event(@{@"type": @"response.created", @"response": @{@"id": @"resp_review"}}) mutableCopy];
                [stream appendString:event(@{@"type": @"response.output_item.done", @"item": @{@"type": @"message", @"role": @"assistant",
                    @"id": @"msg_review", @"content": @[@{@"type": @"output_text",
                        @"text": [[NSString alloc] initWithData:verdict encoding:NSUTF8StringEncoding]}]}})];
                [stream appendString:event(@{@"type": @"response.completed", @"response": @{@"id": @"resp_review", @"usage":
                    @{@"input_tokens": @0, @"output_tokens": @0, @"total_tokens": @0}}})];
                response = [NSString stringWithFormat:@"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n"
                            "Content-Length: %lu\r\nConnection: close\r\n\r\n%@",
                            (unsigned long)[stream lengthOfBytesUsingEncoding:NSUTF8StringEncoding], stream];
            } else if ([firstLine hasPrefix:@"POST "] && [firstLine containsString:@"/responses"]) {
                @synchronized (requests) { [requests addObject:request]; }
                NSString *rid = [NSString stringWithFormat:@"resp_%lu", (unsigned long)turn];
                NSMutableString *stream = [event(@{@"type": @"response.created", @"response": @{@"id": rid}}) mutableCopy];
                if (turn < patches.count)
                    [stream appendString:event(@{@"type": @"response.output_item.done",
                                                 @"item": @{@"type": @"custom_tool_call", @"name": @"apply_patch",
                                                            @"input": patches[turn], @"call_id": [@"call_" stringByAppendingString:rid]}})];
                [stream appendString:event(@{@"type": @"response.completed", @"response": @{@"id": rid, @"usage":
                    @{@"input_tokens": @0, @"output_tokens": @0, @"total_tokens": @0}}})];
                turn++;
                response = [NSString stringWithFormat:@"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n"
                            "Content-Length: %lu\r\nConnection: close\r\n\r\n%@",
                            (unsigned long)[stream lengthOfBytesUsingEncoding:NSUTF8StringEncoding], stream];
            } else {
                response = @"HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}";
            }
            NSData *out = [response dataUsingEncoding:NSUTF8StringEncoding];
            for (size_t sent = 0; sent < out.length;) {
                ssize_t n = write(client, (const char *)out.bytes + sent, out.length - sent);
                if (n <= 0) break;
                sent += n;
            }
            close(client);
        }
    }];
    return listener;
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

// Two Codex TUIs at once, one per terminal (no login, so both stop at the
// sign-in screen): each instance draws into its own terminal, input reaches
// only its own, and Ctrl-C ends one while the other keeps running.
- (void)testTwoCodexTuisRunConcurrently {
    BerrryTerminalSession *first = [self terminal], *second = [self terminal];
    [self send:@"codex\r" terminal:first];
    [self send:@"codex\r" terminal:second];
    NSString *one = [self read:first until:@"Sign in with ChatGPT" timeout:90];
    NSString *two = [self read:second until:@"Sign in with ChatGPT" timeout:90];
    XCTAssertFalse([two containsString:@"waiting for the codex"], @"%@", two);
    XCTAssertTrue([one containsString:@"OpenAI"] && [two containsString:@"OpenAI"]);
    for (int i = 0; i < 3; i++) { [self send:@"\x03" terminal:first]; usleep(300000); }
    [self read:first until:@"\r\n$ " timeout:15];
    // The second still runs: a key redraws its screen (the selection moves).
    [self readAvailable:second seconds:1]; // drain
    [self send:@"\x1b[B" terminal:second];
    NSString *moved = [self readAvailable:second seconds:3];
    XCTAssertTrue(moved.length > 0, @"second codex stopped drawing");
    XCTAssertFalse([moved containsString:@"$ "], @"%@", moved);
    for (int i = 0; i < 3; i++) { [self send:@"\x03" terminal:second]; usleep(300000); }
    [self read:second until:@"\r\n$ " timeout:15];
    [self send:@"echo both-done\r" terminal:first];
    [self read:first until:@"both-done\r\n" timeout:5];
    [first stop]; close(first.clientFD);
    [second stop]; close(second.clientFD);
}

- (NSString *)readAvailable:(BerrryTerminalSession *)terminal seconds:(NSTimeInterval)seconds {
    NSMutableData *data = [NSMutableData data];
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:seconds];
    while (deadline.timeIntervalSinceNow > 0) {
        [terminal pump];
        char bytes[4096]; ssize_t count;
        while ((count = read(terminal.clientFD, bytes, sizeof(bytes))) > 0) [data appendBytes:bytes length:count];
        [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.005]];
    }
    return [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] ?: @"";
}

// Bare `codex` (the TUI) with the device's own CODEX_HOME, started in plain
// Documents and in the workdir checkout: what it draws in 30s, and whether
// Ctrl-C gets the shell back. Opt-in: TEST_RUNNER_BERRRY_CODEX_TUI_PROBE=1.
- (void)testCodexTuiStartsInWorkdir {
    if (![NSProcessInfo.processInfo.environment[@"BERRRY_CODEX_TUI_PROBE"] length]) XCTSkip(@"set TEST_RUNNER_BERRRY_CODEX_TUI_PROBE=1");
    NSString *documents = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
    for (NSString *dir in @[documents, [documents stringByAppendingPathComponent:@"berry-os"]]) {
        BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:dir];
        [self read:terminal until:@"\r\n$ " timeout:5];
        [self send:@"codex\r" terminal:terminal];
        CFAbsoluteTime t0 = CFAbsoluteTimeGetCurrent();
        NSString *screen = [self read:terminal until:@"\u2192never-matches\u2190" timeout:30];
        NSLog(@"codex tui in %@: %lu chars in %.1fs:\n%@", dir.lastPathComponent, (unsigned long)screen.length,
              CFAbsoluteTimeGetCurrent() - t0, [screen substringFromIndex:screen.length > 3000 ? screen.length - 3000 : 0]);
        for (int i = 0; i < 3; i++) { [self send:@"\x03" terminal:terminal]; usleep(500000); }
        NSString *after = [self read:terminal until:@"\r\n$ " timeout:15];
        NSLog(@"codex tui in %@ after ctrl-c: shell back=%d", dir.lastPathComponent, [after containsString:@"$ "]);
        XCTAssertTrue(screen.length > 200, @"codex drew nothing in %@", dir);
    }
}
@end
