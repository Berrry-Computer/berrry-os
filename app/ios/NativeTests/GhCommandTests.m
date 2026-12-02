#import <XCTest/XCTest.h>
#import "../TerminalSession.h"
#import "../CommandGh.h"
#include <unistd.h>

// `gh` (GhEmbedded.framework, tools/ios/build-gh-framework.sh), typed into a
// terminal. Skipped when the framework is not bundled. HOME points into a
// fresh temp directory, so no user configuration or token is read, and no
// test signs in to a real account. The network tests only use a bogus token.
@interface GhCommandTests : XCTestCase
@property(nonatomic, copy) NSString *directory;
@end
@implementation GhCommandTests
- (void)setUp {
    if (!BerrryGhAvailable()) XCTSkip(@"GhEmbedded.framework is not bundled");
    BerrryRegisterGhCommand();
    NSString *path = [NSTemporaryDirectory() stringByAppendingPathComponent:
                      [@"gh-" stringByAppendingString:NSUUID.UUID.UUIDString]];
    [NSFileManager.defaultManager createDirectoryAtPath:[path stringByAppendingPathComponent:@"home"]
                            withIntermediateDirectories:YES attributes:nil error:nil];
    self.directory = path.stringByResolvingSymlinksInPath;
}
- (void)tearDown {
    if (self.directory) [NSFileManager.defaultManager removeItemAtPath:self.directory error:nil];
}

- (BerrryTerminalSession *)terminal {
    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:self.directory];
    [self read:terminal until:@"\r\n$ " timeout:5];
    [self run:[NSString stringWithFormat:@"export HOME='%@/home'", self.directory] terminal:terminal];
    return terminal;
}

- (NSString *)run:(NSString *)command terminal:(BerrryTerminalSession *)terminal {
    return [self run:command terminal:terminal timeout:60];
}
// Types a command and returns what it printed, without the echo and prompt.
- (NSString *)run:(NSString *)command terminal:(BerrryTerminalSession *)terminal timeout:(NSTimeInterval)timeout {
    [self send:[command stringByAppendingString:@"\r"] terminal:terminal];
    NSString *output = [self read:terminal until:@"\r\n$ " timeout:timeout];
    output = [output stringByReplacingOccurrencesOfString:@BERRRY_TERMINAL_PROMPT_RESET withString:@""];
    output = [output stringByReplacingOccurrencesOfString:@"\r\n" withString:@"\n"];
    NSRange echo = [output rangeOfString:@"\n"];
    if (echo.location != NSNotFound) output = [output substringFromIndex:NSMaxRange(echo)];
    if ([output hasSuffix:@"$ "]) output = [output substringToIndex:output.length - 2];
    NSLog(@"gh test $ %@\n%@", command, output);
    return output;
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

// The Go runtime starts inside the app and gh runs more than once.
- (void)testVersion {
    BerrryTerminalSession *terminal = [self terminal];
    NSString *output = [self run:@"gh --version" terminal:terminal];
    XCTAssertTrue([output containsString:@"gh version 2."], @"%@", output);
    output = [self run:@"gh --version" terminal:terminal];
    XCTAssertTrue([output containsString:@"gh version 2."], @"%@", output);
    output = [self run:@"gh --version | wc -l" terminal:terminal];
    XCTAssertTrue([output containsString:@"2"], @"%@", output);
    output = [self run:@"echo still here" terminal:terminal];
    XCTAssertTrue([output containsString:@"still here"], @"%@", output);
}

// Logged out, with its config under $HOME/.config/gh.
- (void)testAuthStatusLoggedOut {
    BerrryTerminalSession *terminal = [self terminal];
    NSString *output = [self run:@"gh auth status" terminal:terminal];
    XCTAssertTrue([output containsString:@"not logged in"], @"%@", output);
    output = [self run:@"gh config set editor nano" terminal:terminal];
    output = [self run:@"gh config get editor" terminal:terminal];
    XCTAssertTrue([output containsString:@"nano"], @"%@", output);
    NSString *config = [self.directory stringByAppendingPathComponent:@"home/.config/gh/config.yml"];
    XCTAssertTrue([NSFileManager.defaultManager fileExistsAtPath:config], @"no %@", config);
    output = [self run:@"gh api /zen" terminal:terminal];
    XCTAssertTrue([output containsString:@"gh auth login"], @"%@", output);
}

// DNS, TLS (Security.framework roots) and HTTP from Go inside the app: a
// bogus token reaches api.github.com and is rejected there. The ghp_ token
// below is fake, test only (.gitleaks.toml allowlists it).
- (void)testApiReachesGitHubWithBogusToken {
    BerrryTerminalSession *terminal = [self terminal];
    NSString *output = [self run:@"GH_TOKEN=ghp_berrryBogusToken000000000000000000000 gh api /zen" terminal:terminal timeout:60];
    XCTAssertTrue([output containsString:@"Bad credentials"] || [output containsString:@"401"], @"%@", output);
    // A fresh terminal: the next run must not see that GH_TOKEN.
    terminal = [self terminal];
    output = [self run:@"echo ghp_berrryBogusToken000000000000000000000 | gh auth login --with-token" terminal:terminal timeout:60];
    XCTAssertFalse([output containsString:@"Logged in"], @"%@", output);
    XCTAssertTrue([output containsString:@"401"] || [output containsString:@"Bad credentials"] || [output containsString:@"token"], @"%@", output);
    NSString *hosts = [self.directory stringByAppendingPathComponent:@"home/.config/gh/hosts.yml"];
    NSString *saved = [NSString stringWithContentsOfFile:hosts encoding:NSUTF8StringEncoding error:nil];
    XCTAssertFalse([saved containsString:@"Bogus"], @"%@", saved);
}

// A terminal run is a tty to gh: `gh auth login` prompts (survey, raw mode)
// and Ctrl-C cancels it without touching the app.
- (void)testInteractiveLoginPromptCancels {
    BerrryTerminalSession *terminal = [self terminal];
    [self send:@"gh auth login\r" terminal:terminal];
    NSString *screen = [self read:terminal until:@"GitHub.com" timeout:30];
    NSLog(@"gh test prompt\n%@", screen);
    [self send:@"\x03" terminal:terminal];
    [self read:terminal until:@"\r\n$ " timeout:10];
    NSString *output = [self run:@"gh --version" terminal:terminal];
    XCTAssertTrue([output containsString:@"gh version 2."], @"%@", output);
    XCTAssertFalse([output containsString:@"[exit"], @"%@", output);
}

// Opt-in (TEST_RUNNER_BERRRY_GH_NETWORK_TEST=1): the device-code login asks
// github.com for a one-time code, prints it with the URL, and polls; nobody
// enters the code, and Ctrl-C ends the poll (it uses its own context, so
// the run's HTTP transport is what stops it) within a poll interval.
- (void)testWebLoginPrintsCodeAndCtrlCStops {
    if (![NSProcessInfo.processInfo.environment[@"BERRRY_GH_NETWORK_TEST"] isEqual:@"1"])
        XCTSkip(@"set TEST_RUNNER_BERRRY_GH_NETWORK_TEST=1");
    BerrryTerminalSession *terminal = [self terminal];
    [self send:@"echo | gh auth login --web -h github.com -p https\r" terminal:terminal];
    NSString *screen = [self read:terminal until:@"github.com/login/device" timeout:30];
    NSLog(@"gh test web login\n%@", screen);
    XCTAssertTrue([screen containsString:@"one-time code"], @"%@", screen);
    NSDate *start = NSDate.date;
    [self send:@"\x03" terminal:terminal];
    [self read:terminal until:@"\r\n$ " timeout:20];
    NSLog(@"gh test web login stopped after %.1f s", -start.timeIntervalSinceNow);
    NSString *hosts = [self.directory stringByAppendingPathComponent:@"home/.config/gh/hosts.yml"];
    NSString *saved = [NSString stringWithContentsOfFile:hosts encoding:NSUTF8StringEncoding error:nil];
    XCTAssertFalse([saved containsString:@"oauth_token"], @"%@", saved);
    NSString *output = [self run:@"gh --version" terminal:terminal];
    XCTAssertTrue([output containsString:@"gh version 2."], @"%@", output);
}

// A failed run (an unknown subcommand) leaves no state behind for the next.
- (void)testFailureDoesNotStick {
    BerrryTerminalSession *terminal = [self terminal];
    NSString *output = [self run:@"gh auth nosuchcommand" terminal:terminal];
    XCTAssertTrue([output containsString:@"[exit 1]"], @"%@", output);
    output = [self run:@"gh --version" terminal:terminal];
    XCTAssertFalse([output containsString:@"[exit"], @"%@", output);
}
@end
