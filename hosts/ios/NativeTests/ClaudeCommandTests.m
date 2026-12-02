#import <XCTest/XCTest.h>
#include <mach/mach.h>
#import "../TerminalSession.h"
#import "../CommandClaude.h"
#import "TerminalScreen.h"
#include <unistd.h>

#if BERRRY_CLAUDE_HOST
// Runs the user's Claude Code bundle through the terminal's `claude` command.
// cli.js is not redistributable and is never in the repo or app bundle: the
// test copies it into the app container at run time from
// $BERRRY_CLAUDE_TEST_CLI (pass as TEST_RUNNER_BERRRY_CLAUDE_TEST_CLI), else
// the newest flattened bundle from tools/ios/prepare-claude-ios.sh
// (build/claude-ios/<version>/cli.js), else the dev checkout's old single-file
// agents/claude-node/cli.js. Skipped when none exists.
@interface ClaudeCommandTests : XCTestCase
@end
@implementation ClaudeCommandTests
// The checkout this file was compiled from: hosts/ios/NativeTests/ -> repo root.
static NSString *CheckoutRoot(void) {
    NSString *p = @__FILE__;
    for (int i = 0; i < 4; i++) p = p.stringByDeletingLastPathComponent;
    return p;
}
#define kCheckout CheckoutRoot()

// Newest build/claude-ios/<version>/cli.js (versions compared numerically).
static NSString *FlatBundle(void) {
    NSString *dir = [kCheckout stringByAppendingPathComponent:@"build/claude-ios"];
    NSString *best = nil;
    for (NSString *v in [NSFileManager.defaultManager contentsOfDirectoryAtPath:dir error:nil]) {
        NSString *cli = [[dir stringByAppendingPathComponent:v] stringByAppendingPathComponent:@"cli.js"];
        if (![NSFileManager.defaultManager fileExistsAtPath:cli]) continue;
        if (!best || [v compare:best.stringByDeletingLastPathComponent.lastPathComponent options:NSNumericSearch] == NSOrderedDescending) best = cli;
    }
    return best;
}

- (void)setUp {
    NSString *source = NSProcessInfo.processInfo.environment[@"BERRRY_CLAUDE_TEST_CLI"] ?: FlatBundle()
        ?: [kCheckout stringByAppendingPathComponent:@"agents/claude-node/cli.js"];
    NSString *target = BerrryClaudeScriptPath(@{});
    NSFileManager *fm = NSFileManager.defaultManager;
    if (![fm fileExistsAtPath:source]) return;
    NSDictionary *a = [fm attributesOfItemAtPath:source error:nil], *b = [fm attributesOfItemAtPath:target error:nil];
    if (b && a.fileSize == b.fileSize && [a.fileModificationDate isEqual:b.fileModificationDate]) return;
    [fm createDirectoryAtPath:target.stringByDeletingLastPathComponent withIntermediateDirectories:YES attributes:nil error:nil];
    [fm removeItemAtPath:target error:nil];
    NSError *error;
    XCTAssertTrue([fm copyItemAtPath:source toPath:target error:&error], @"%@", error);
    [fm setAttributes:@{NSFileModificationDate: a.fileModificationDate} ofItemAtPath:target error:nil];
}

- (BOOL)haveFlatBundle {
    NSFileHandle *h = [NSFileHandle fileHandleForReadingAtPath:BerrryClaudeScriptPath(@{})];
    NSString *head = [[NSString alloc] initWithData:[h readDataOfLength:64] encoding:NSUTF8StringEncoding];
    [h closeFile];
    return [head hasPrefix:@"// berrry-claude-ios-flat "];
}

- (BOOL)haveBundle {
    return [NSFileManager.defaultManager fileExistsAtPath:BerrryClaudeScriptPath(@{})];
}

// Terminal output as text. Claude runs on a tty: it colors its output, draws
// spaces as column jumps and resets its modes after the last newline. So the
// prompt reset counts as a line break, a column jump as one space, and other
// CSI/OSC sequences are dropped.
static NSString *Plain(NSString *text) {
    static NSRegularExpression *csi, *column;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ column = [NSRegularExpression regularExpressionWithPattern:@"\x1b\\[[0-9]*G" options:0 error:nil];
                            csi = [NSRegularExpression regularExpressionWithPattern:@"\x1b(\\[[0-?]*[ -/]*[@-~]|\\][^\x07\x1b]*(\x07|\x1b\\\\)|[78()=>][0-9A-B]?)" options:0 error:nil]; });
    text = [text stringByReplacingOccurrencesOfString:@BERRRY_TERMINAL_PROMPT_RESET withString:@"\r\n" options:NSLiteralSearch range:NSMakeRange(0, text.length)];
    text = [column stringByReplacingMatchesInString:text options:0 range:NSMakeRange(0, text.length) withTemplate:@" "];
    return [csi stringByReplacingMatchesInString:text options:0 range:NSMakeRange(0, text.length) withTemplate:@""];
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
        NSString *plain = Plain(text);
        NSRange at = [plain rangeOfString:needle];
        if (at.location != NSNotFound && (!prompt || [[plain substringFromIndex:NSMaxRange(at)] containsString:@"\r\n$ "])) return plain;
        [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.005]];
    } while (deadline.timeIntervalSinceNow > 0);
    NSString *plain = Plain(text);
    NSData *tail = [[plain substringFromIndex:plain.length > 60 ? plain.length - 60 : 0] dataUsingEncoding:NSUTF8StringEncoding];
    XCTFail(@"Missing %@ (prompt=%d, found=%d, tail=%@) in %@", needle, prompt,
            [plain rangeOfString:needle].location != NSNotFound, tail, text);
    return plain;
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

// Startup A/B of Claude bundles on the device, interleaved (opt in with
// TEST_RUNNER_BERRRY_CLAUDE_BENCH=1). Bundles: Documents/claude/cli.js and,
// when present, Documents/claude/split/core.js (the core + lazy groups layout).
// `-p` runs too when TEST_RUNNER_BERRRY_CLAUDE_BENCH_URL names a mock Messages
// API (never the real one). Logs "bench <bundle> <args> <ms>" lines and one
// CLAUDE_CODE_PROFILE_STARTUP profile per bundle.
- (void)testClaudeStartupBench {
    NSDictionary *env = NSProcessInfo.processInfo.environment;
    if (![env[@"BERRRY_CLAUDE_BENCH"] isEqual:@"1"]) { XCTSkip(@"opt in with TEST_RUNNER_BERRRY_CLAUDE_BENCH=1"); }
    NSString *documents = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
    NSMutableDictionary<NSString *, NSString *> *bundles = [NSMutableDictionary dictionary];
    NSArray *rels = [env[@"BERRRY_CLAUDE_BENCH_BUNDLES"] length] ? [env[@"BERRRY_CLAUDE_BENCH_BUNDLES"] componentsSeparatedByString:@","] : @[@"claude/cli.js", @"claude/split/core.js"];
    for (NSString *rel in rels) {
        NSString *p = [documents stringByAppendingPathComponent:rel];
        if ([NSFileManager.defaultManager fileExistsAtPath:p]) bundles[rel] = p;
    }
    if (!bundles.count) { XCTSkip(@"no bundle in Documents/claude"); }
    NSMutableArray<NSArray<NSString *> *> *scenarios = [NSMutableArray arrayWithObject:@[@"claude", @"--version"]];
    NSString *mock = env[@"BERRRY_CLAUDE_BENCH_URL"];
    if (mock.length) [scenarios addObject:@[@"claude", @"-p", @"say ok"]];
    int runs = MAX(1, [env[@"BERRRY_CLAUDE_BENCH_RUNS"] intValue] ?: 5);
    NSString *config = [NSTemporaryDirectory() stringByAppendingPathComponent:@"claude-bench-config"];
    [NSFileManager.defaultManager createDirectoryAtPath:config withIntermediateDirectories:YES attributes:nil error:nil];
    NSMutableDictionary *extra = [@{@"CLAUDE_CONFIG_DIR": config, @"DISABLE_AUTOUPDATER": @"1", @"DISABLE_TELEMETRY": @"1",
                                    @"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": @"1", @"DISABLE_ERROR_REPORTING": @"1"} mutableCopy];
    // fake, test only: the mock server accepts any key (.gitleaks.toml allowlists it).
    if (mock.length) { extra[@"ANTHROPIC_BASE_URL"] = mock; extra[@"ANTHROPIC_API_KEY"] = @"sk-ant-bench-not-a-real-key"; }
    for (NSArray<NSString *> *args in scenarios) {
        for (int i = 0; i <= runs; i++) {  // run 0 warms the file cache
            for (NSString *name in [bundles.allKeys sortedArrayUsingSelector:@selector(compare:)]) {
                NSMutableDictionary *e = [extra mutableCopy];
                e[@"BERRRY_CLAUDE_CLI"] = bundles[name];
                BOOL profile = i == runs && args.count > 2;
                if (profile) e[@"CLAUDE_CODE_PROFILE_STARTUP"] = @"1";
                int status = -1;
                CFAbsoluteTime t = CFAbsoluteTimeGetCurrent();
                NSString *out = [self runJob:args environment:e status:&status seconds:180];
                double ms = (CFAbsoluteTimeGetCurrent() - t) * 1000;
                XCTAssertEqual(status, 0, @"%@ %@: %@", name, args, out);
                if (i) NSLog(@"bench %@ %@ %.0f", name, [args componentsJoinedByString:@" "], ms);
                if (profile) {
                    NSString *dir = [config stringByAppendingPathComponent:@"startup-perf"];
                    for (NSString *f in [NSFileManager.defaultManager contentsOfDirectoryAtPath:dir error:nil]) {
                        if (![f hasSuffix:@".txt"]) continue;
                        NSString *p = [dir stringByAppendingPathComponent:f];
                        NSLog(@"bench profile %@:\n%@", name, [NSString stringWithContentsOfFile:p encoding:NSUTF8StringEncoding error:nil]);
                        [NSFileManager.defaultManager removeItemAtPath:p error:nil];
                    }
                }
            }
        }
    }
}

// Interactive start, as typed in the terminal: bare `claude` until its ❯
// prompt box is drawn, then Claude's own double Ctrl-C. A seeded config
// (onboarding done, cwd trusted, the bench key approved) skips every dialog.
// Same opt-in and bundles as testClaudeStartupBench; needs the mock URL.
static long benchResidentMB(void) {
    struct mach_task_basic_info info; mach_msg_type_number_t n = MACH_TASK_BASIC_INFO_COUNT;
    if (task_info(mach_task_self(), MACH_TASK_BASIC_INFO, (task_info_t)&info, &n) != KERN_SUCCESS) return 0;
    return (long)(info.resident_size >> 20);
}
- (void)testClaudeTuiStartupBench {
    NSDictionary *env = NSProcessInfo.processInfo.environment;
    if (![env[@"BERRRY_CLAUDE_BENCH"] isEqual:@"1"]) { XCTSkip(@"opt in with TEST_RUNNER_BERRRY_CLAUDE_BENCH=1"); }
    NSString *mock = env[@"BERRRY_CLAUDE_BENCH_URL"];
    if (!mock.length) { XCTSkip(@"needs TEST_RUNNER_BERRRY_CLAUDE_BENCH_URL"); }
    NSString *documents = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
    NSMutableArray<NSString *> *bundles = [NSMutableArray array];
    NSArray *rels = [env[@"BERRRY_CLAUDE_BENCH_BUNDLES"] length] ? [env[@"BERRRY_CLAUDE_BENCH_BUNDLES"] componentsSeparatedByString:@","] : @[@"claude/cli.js", @"claude/split/core.js"];
    for (NSString *rel in rels) {
        NSString *p = [documents stringByAppendingPathComponent:rel];
        if ([NSFileManager.defaultManager fileExistsAtPath:p]) [bundles addObject:p];
    }
    if (!bundles.count) { XCTSkip(@"no bundle in Documents/claude"); }
    int runs = MAX(1, [env[@"BERRRY_CLAUDE_BENCH_RUNS"] intValue] ?: 5);
    NSString *root = [NSTemporaryDirectory() stringByAppendingPathComponent:@"claude-tui-bench"];
    NSString *config = [root stringByAppendingPathComponent:@"config"], *work = [root stringByAppendingPathComponent:@"work"];
    [NSFileManager.defaultManager removeItemAtPath:root error:nil];
    [NSFileManager.defaultManager createDirectoryAtPath:config withIntermediateDirectories:YES attributes:nil error:nil];
    [NSFileManager.defaultManager createDirectoryAtPath:work withIntermediateDirectories:YES attributes:nil error:nil];
    NSString *key = @"sk-ant-bench-not-a-real-key";  // fake, test only
    NSDictionary *trusted = @{@"hasTrustDialogAccepted": @YES, @"hasCompletedProjectOnboarding": @YES};
    NSMutableDictionary *projects = [NSMutableDictionary dictionary];
    projects[work] = trusted; projects[work.stringByResolvingSymlinksInPath] = trusted;
    if ([work hasPrefix:@"/var/"]) projects[[@"/private" stringByAppendingString:work]] = trusted;
    // The terminal shows the app's tmp as /tmp, and that is the cwd Claude sees.
    projects[[@"/tmp/claude-tui-bench" stringByAppendingPathComponent:work.lastPathComponent]] = trusted;
    NSDictionary *seed = @{@"hasCompletedOnboarding": @YES, @"theme": @"dark", @"numStartups": @5, @"projects": projects,
                           @"customApiKeyResponses": @{@"approved": @[[key substringFromIndex:key.length - 20]], @"rejected": @[]}};
    [[NSJSONSerialization dataWithJSONObject:seed options:0 error:nil] writeToFile:[config stringByAppendingPathComponent:@".claude.json"] atomically:YES];
    [@"{\"skipDangerousModePermissionPrompt\":true}" writeToFile:[root stringByAppendingPathComponent:@"yolo.json"] atomically:YES encoding:NSUTF8StringEncoding error:nil];

    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:work];
    BerrryTestScreen *screen = [[BerrryTestScreen alloc] initWithSession:terminal columns:90 rows:28];
    XCTAssertNotNil([screen waitFor:@"$" seconds:5]);
    for (NSString *line in @[[@"export CLAUDE_CONFIG_DIR=" stringByAppendingString:config], [@"export ANTHROPIC_BASE_URL=" stringByAppendingString:mock],
                             [@"export ANTHROPIC_API_KEY=" stringByAppendingString:key], @"export DISABLE_AUTOUPDATER=1 DISABLE_TELEMETRY=1",
                             @"export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_ERROR_REPORTING=1",
                             // BERRRY_CLAUDE_BENCH_EXPORT=K=V: one more variable for every run (the shell takes all after `=`).
                             [env[@"BERRRY_CLAUDE_BENCH_EXPORT"] length] ? [@"export " stringByAppendingString:env[@"BERRRY_CLAUDE_BENCH_EXPORT"]] : @"export BERRRY_BENCH_NOP=1",
                             // BERRRY_CLAUDE_BENCH_WARM=2: the real warm context (CommandClaude.h).
                             [env[@"BERRRY_CLAUDE_BENCH_WARM"] isEqual:@"2"] ? @"export BERRRY_CLAUDE_WARM=1" : @"export BERRRY_BENCH_NOP=1"]) {
        NSUInteger mark = screen.transcript.length;
        [screen type:[line stringByAppendingString:@"\r"]];
        XCTAssertTrue([screen waitForPromptAfter:mark seconds:10], @"%@", line);
    }
    // BERRRY_CLAUDE_BENCH_VARIANTS="label:K=V;K=V|label2:K=V": each run goes
    // through every variant (interleaved), exporting its variables one per
    // line before `claude` and `unsetenv`-ing them after. "base:" = none.
    NSMutableArray<NSArray *> *variants = [NSMutableArray array];
    for (NSString *v in [env[@"BERRRY_CLAUDE_BENCH_VARIANTS"] length] ? [env[@"BERRRY_CLAUDE_BENCH_VARIANTS"] componentsSeparatedByString:@"|"] : @[@"base:"]) {
        NSRange colon = [v rangeOfString:@":"];
        NSString *label = colon.location == NSNotFound ? v : [v substringToIndex:colon.location];
        NSString *rest = colon.location == NSNotFound ? @"" : [v substringFromIndex:colon.location + 1];
        NSMutableArray *vars = [NSMutableArray array];
        NSString *args = @"";
        // ARGS=...: extra `claude` argv instead of a variable; @ROOT@ = the bench dir
        // (@ROOT@/yolo.json accepts the bypass-permissions dialog as flag settings).
        for (NSString *kv in [rest componentsSeparatedByString:@";"]) {
            if ([kv hasPrefix:@"ARGS="]) args = [@" " stringByAppendingString:[[kv substringFromIndex:5] stringByReplacingOccurrencesOfString:@"@ROOT@" withString:root]];
            else if ([kv containsString:@"="]) [vars addObject:kv];
        }
        [variants addObject:@[label, vars, args]];
    }
    for (int i = 0; i <= runs; i++) {  // run 0 warms the file cache
        for (NSArray *variant in variants)
        for (NSString *bundle in bundles) {
            NSString *vlabel = variant[0];
            NSArray<NSString *> *vvars = variant[1];
            NSString *vargs = variant[2];
            NSString *name = [bundle substringFromIndex:documents.length + 1];
            if (variants.count > 1) name = [name stringByAppendingFormat:@"#%@", vlabel];
            for (NSString *kv in vvars) {
                NSUInteger m0 = screen.transcript.length;
                [screen type:[NSString stringWithFormat:@"export %@\r", kv]];
                XCTAssertTrue([screen waitForPromptAfter:m0 seconds:10], @"%@", kv);
            }
            // The terminal runs `claude` itself only when the line starts with
            // it (a `VAR=x claude` prefix goes to the shell, which has none).
            NSUInteger mark = screen.transcript.length;
            // BERRRY_CLAUDE_BENCH_PROFILE=1: host profile per run (js/profile.js) into Documents/claude/prof-out.
            NSString *profile = nil;
            if ([env[@"BERRRY_CLAUDE_BENCH_PROFILE"] isEqual:@"1"]) {
                NSString *dir = [documents stringByAppendingPathComponent:@"claude/prof-out"];
                [NSFileManager.defaultManager createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:nil];
                profile = [dir stringByAppendingPathComponent:[NSString stringWithFormat:@"%@-%d.json", [name.lastPathComponent.stringByDeletingPathExtension stringByReplacingOccurrencesOfString:@"#" withString:@"_"], i]];
                for (NSString *line in @[[@"export CLAUDE_HOST_PROFILE=" stringByAppendingString:profile],
                                         [@"export CLAUDE_CODE_PROFILE_STARTUP=" stringByAppendingString:env[@"BERRRY_CLAUDE_BENCH_CC_PROFILE"] ?: @"1"]]) {
                    [screen type:[line stringByAppendingString:@"\r"]];
                    XCTAssertTrue([screen waitForPromptAfter:mark seconds:10]);
                    mark = screen.transcript.length;
                }
            }
            [screen type:[NSString stringWithFormat:@"export BERRRY_CLAUDE_CLI=%@\r", bundle]];
            XCTAssertTrue([screen waitForPromptAfter:mark seconds:10], @"%@", name);
            mark = screen.transcript.length;
            double prewarmMs = 0;
            if ([env[@"BERRRY_CLAUDE_BENCH_WARM"] isEqual:@"2"]) {
                CFAbsoluteTime w0 = CFAbsoluteTimeGetCurrent();
                while (!terminal.claudeWarmReady && CFAbsoluteTimeGetCurrent() - w0 < 60) [screen pumpFor:0.02];
                XCTAssertTrue(terminal.claudeWarmReady, @"warm context not ready");
                prewarmMs = (CFAbsoluteTimeGetCurrent() - w0) * 1000;
                mark = screen.transcript.length;
            }
            long idleRss = benchResidentMB();
            double typedEpoch = NSDate.date.timeIntervalSince1970 * 1000;
            [screen type:[NSString stringWithFormat:@"claude%@\r", vargs]];
            CFAbsoluteTime t = CFAbsoluteTimeGetCurrent();
            // BERRRY_CLAUDE_BENCH_WARM=1 (with CLAUDE_HOST_DEFER_ENTRY=stdin): the bundle stops after
            // its top level; time from the key that starts the entry instead.
            double warmMs = 0;
            if ([env[@"BERRRY_CLAUDE_BENCH_WARM"] isEqual:@"1"]) {
                XCTAssertNotNil([screen waitForOutput:@"[berrry-warm" after:mark seconds:60]);
                warmMs = (CFAbsoluteTimeGetCurrent() - t) * 1000;
                [screen pumpFor:1];
                mark = screen.transcript.length;
                typedEpoch = NSDate.date.timeIntervalSince1970 * 1000;
                [screen type:@"\r"];
                t = CFAbsoluteTimeGetCurrent();
            }
            NSString *ready = [screen waitForOutput:@"❯" after:mark seconds:180];
            double ms = (CFAbsoluteTimeGetCurrent() - t) * 1000;
            if (profile) [[NSJSONSerialization dataWithJSONObject:@{@"typedEpoch": @(typedEpoch), @"seenEpoch": @(typedEpoch + ms), @"ms": @(ms), @"warmMs": @(warmMs)} options:0 error:nil]
                             writeToFile:[profile stringByAppendingString:@".test"] atomically:YES];
            XCTAssertNotNil(ready, @"%@: %@", name, screen.text);
            // A dialog's own ❯ cursor (trust, bypass permissions) is not the prompt.
            if (ready && ([screen.text containsString:@"trust this folder"] || [screen.text containsString:@"Yes, I accept"])) {
                XCTFail(@"%@: a dialog, not the prompt: %@", name, screen.text); ready = nil;
            }
            if (!ready) { [screen saveTranscript:@"claude-tui-bench"]; break; }
            if (i) NSLog(@"bench %@ claude tui %.0f%@%@ rss idle=%ldMB ready=%ldMB", name, ms, warmMs ? [NSString stringWithFormat:@" (warm after %.0f)", warmMs] : @"",
                         prewarmMs ? [NSString stringWithFormat:@" (prewarm waited %.0f)", prewarmMs] : @"", idleRss, benchResidentMB());
            [screen pumpFor:2]; // Ink turns raw mode on after its first frame
            // BERRRY_CLAUDE_BENCH_ASK=1: also time the first prompt, from its
            // Enter to the mock's "ok" on screen (with the cold load, if any).
            if ([env[@"BERRRY_CLAUDE_BENCH_ASK"] isEqual:@"1"]) {
                NSRegularExpression *okRe = [NSRegularExpression regularExpressionWithPattern:@"[⏺●]\\s*ok\\b" options:0 error:nil];
                NSRegularExpression *ansi = [NSRegularExpression regularExpressionWithPattern:@"\\x1b(\\[[0-9;?]*[ -/]*[@-~]|\\][^\\x07]*\\x07|[78=>])" options:0 error:nil];
                [screen type:@"say ok please"]; [screen pumpFor:0.3];
                NSUInteger sent = screen.transcript.length;
                [screen type:@"\r"];
                CFAbsoluteTime a0 = CFAbsoluteTimeGetCurrent();
                BOOL answered = NO;
                while (!answered && CFAbsoluteTimeGetCurrent() - a0 < 60) {
                    [screen pumpFor:0.01];
                    // Only output after the Enter counts (earlier runs' answers stay on screen).
                    NSString *text = [ansi stringByReplacingMatchesInString:[screen.transcript substringFromIndex:sent] options:0 range:NSMakeRange(0, screen.transcript.length - sent) withTemplate:@""];
                    answered = [okRe firstMatchInString:text options:0 range:NSMakeRange(0, text.length)] != nil;
                }
                XCTAssertTrue(answered, @"%@ first prompt: %@", name, screen.text);
                if (i) NSLog(@"bench %@ claude first-prompt %.0f rss=%ldMB", name, (CFAbsoluteTimeGetCurrent() - a0) * 1000, benchResidentMB());
                [screen pumpFor:0.5];
            }
            mark = screen.transcript.length;
            t = CFAbsoluteTimeGetCurrent();
            [screen type:@"\x03"]; [screen pumpFor:0.3]; [screen type:@"\x03"];
            XCTAssertTrue([screen waitForPromptAfter:mark seconds:30], @"%@ exit: %@", name, screen.text);
            if (i) NSLog(@"bench %@ claude tui-exit %.0f", name, (CFAbsoluteTimeGetCurrent() - t) * 1000);
            for (NSString *kv in vvars) {
                NSUInteger m0 = screen.transcript.length;
                // ios_system has `unsetenv`, not `unset` (which would leave the variable set for every later run).
                [screen type:[NSString stringWithFormat:@"unsetenv %@\r", [kv componentsSeparatedByString:@"="].firstObject]];
                XCTAssertTrue([screen waitForPromptAfter:m0 seconds:10], @"unsetenv %@", kv);
                XCTAssertFalse([[screen.transcript substringFromIndex:m0] containsString:@"not found"], @"unsetenv %@", kv);
            }
        }
    }
    [screen saveTranscript:@"claude-tui-bench"]; // only with TEST_RUNNER_BERRRY_TEST_TRANSCRIPTS
    [terminal stop]; close(terminal.clientFD);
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

// The Node builtins Claude Code leans on, exercised by a plain host script
// (tools/ios/claude-host-builtins-test.js, ours, not cli.js): fs.watch /
// watchFile / fs.promises.watch on kqueue, AES ciphers, RSA/EC keys and
// signatures, pbkdf2/hkdf, X509Certificate, WebCrypto subtle. The script exits
// with a persistent:false watcher still open, so it also checks that such a
// watcher does not hold the job open. Runs without the Claude bundle.
- (void)testHostBuiltinsScript {
    NSString *script = [kCheckout stringByAppendingPathComponent:@"tools/ios/claude-host-builtins-test.js"];
    if (![NSFileManager.defaultManager fileExistsAtPath:script]) { XCTSkip(@"no checkout at %@", kCheckout); }
    int status = -1;
    NSString *out = [self runJob:@[@"claude"] environment:@{@"BERRRY_CLAUDE_CLI": script} status:&status seconds:180];
    XCTAssertTrue([out rangeOfString:@"builtins: [0-9]+ passed, 0 failed" options:NSRegularExpressionSearch].location != NSNotFound, @"%@", out);
    XCTAssertFalse([out containsString:@"FAIL "], @"%@", out);
    XCTAssertEqual(status, 0, @"%@", out);
}

// Two Claude hosts at once (no per-agent lock any more): each runs a plain
// host script that chdirs into its own directory, writes a file there by a
// relative path and waits until the other run has started too. Neither may
// see its working directory move, and each gets its own process.pid.
- (void)testTwoClaudeHostsRunConcurrently {
    NSString *root = [[NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString] stringByResolvingSymlinksInPath];
    NSString *meet = [root stringByAppendingPathComponent:@"meet"];
    XCTAssertTrue([NSFileManager.defaultManager createDirectoryAtPath:meet withIntermediateDirectories:YES attributes:nil error:nil]);
    NSString *script = [root stringByAppendingPathComponent:@"concurrent.js"];
    NSString *source = @"// berrry-claude-ios-flat 0 concurrency test\n'use strict';\n"
        "const fs = require('fs'), path = require('path');\n"
        "const me = process.env.TEST_ME, other = process.env.TEST_OTHER, meet = process.env.TEST_MEET;\n"
        "process.chdir(process.env.TEST_DIR);\n"
        "const dir = process.cwd();\n"
        "fs.writeFileSync('mine.txt', me);\n"
        "fs.writeFileSync(path.join(meet, me), String(process.pid));\n"
        "const deadline = Date.now() + 30000;\n"
        "(function tick() {\n"
        "  if (process.cwd() !== dir) { console.log('CWD MOVED ' + me + ' ' + process.cwd()); process.exit(3); }\n"
        "  if (fs.existsSync(path.join(meet, other))) {\n"
        "    const pid = fs.readFileSync(path.join(meet, other), 'utf8');\n"
        "    console.log('DONE ' + me + ' pid=' + process.pid + ' other=' + pid + ' file=' + fs.readFileSync('mine.txt', 'utf8'));\n"
        "    return;\n"
        "  }\n"
        "  if (Date.now() > deadline) { console.log('NO RENDEZVOUS ' + me); process.exit(4); }\n"
        "  setTimeout(tick, 20);\n"
        "})();\n";
    XCTAssertTrue([source writeToFile:script atomically:YES encoding:NSUTF8StringEncoding error:nil]);
    NSArray<NSString *> *names = @[@"alpha", @"beta"];
    NSMutableArray<BerrryCommandJob *> *jobs = [NSMutableArray array];
    for (NSUInteger i = 0; i < names.count; i++) {
        NSString *dir = [root stringByAppendingPathComponent:names[i]];
        XCTAssertTrue([NSFileManager.defaultManager createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:nil]);
        NSMutableDictionary *environment = [NSProcessInfo.processInfo.environment mutableCopy];
        [environment addEntriesFromDictionary:@{@"BERRRY_CLAUDE_CLI": script, @"TEST_ME": names[i], @"TEST_OTHER": names[1 - i],
                                                @"TEST_MEET": meet, @"TEST_DIR": dir}];
        NSError *error;
        BerrryCommandJob *job = BerrryStartClaudeCommandWithSize(@[@"claude"], root, environment, 80, 24, &error);
        XCTAssertNotNil(job, @"%@", error);
        if (job) [jobs addObject:job];
    }
    NSMutableArray<NSMutableString *> *texts = [NSMutableArray array];
    for (NSUInteger i = 0; i < jobs.count; i++) [texts addObject:[NSMutableString string]];
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:60];
    for (BOOL done = NO; !done && deadline.timeIntervalSinceNow > 0;) {
        done = YES;
        for (NSUInteger i = 0; i < jobs.count; i++) {
            for (NSData *d in @[jobs[i].readOutput, jobs[i].readError])
                if (d.length) [texts[i] appendString:[[NSString alloc] initWithData:d encoding:NSUTF8StringEncoding] ?: @""];
            if (!jobs[i].finished) done = NO;
        }
        [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.005]];
    }
    NSMutableSet *pids = [NSMutableSet set];
    for (NSUInteger i = 0; i < jobs.count; i++) {
        for (NSData *d in @[jobs[i].readOutput, jobs[i].readError])
            if (d.length) [texts[i] appendString:[[NSString alloc] initWithData:d encoding:NSUTF8StringEncoding] ?: @""];
        XCTAssertTrue(jobs[i].finished, @"%@ did not finish: %@", names[i], texts[i]);
        if (!jobs[i].finished) { [jobs[i] cancel]; continue; }
        XCTAssertEqual(jobs[i].exitStatus, 0, @"%@", texts[i]);
        NSString *done = [NSString stringWithFormat:@"DONE %@ ", names[i]], *file = [NSString stringWithFormat:@"file=%@", names[i]];
        XCTAssertTrue([texts[i] containsString:done], @"%@", texts[i]);
        XCTAssertTrue([texts[i] containsString:file], @"%@", texts[i]);
        XCTAssertFalse([texts[i] containsString:@"waiting for"], @"%@", texts[i]);
        NSString *pid = [NSString stringWithContentsOfFile:[meet stringByAppendingPathComponent:names[i]] encoding:NSUTF8StringEncoding error:nil];
        if (pid) [pids addObject:pid];
    }
    XCTAssertEqual(pids.count, 2u, @"each run has its own process.pid");
    [NSFileManager.defaultManager removeItemAtPath:root error:nil];
}

// The real bundle twice at once: two JS contexts load cli.js side by side.
- (void)testTwoClaudeCodeBundlesStartConcurrently {
    if (!self.haveBundle) { XCTSkip(@"no Claude Code cli.js available"); }
    NSArray<NSArray<NSString *> *> *commands = @[@[@"claude", @"--version"], @[@"claude", @"--help"]];
    NSArray<NSString *> *expected = @[@"(Claude Code)", @"Usage: claude"];
    NSMutableArray<BerrryCommandJob *> *jobs = [NSMutableArray array];
    for (NSArray *command in commands) {
        NSError *error;
        BerrryCommandJob *job = BerrryStartClaudeCommandWithSize(command, NSTemporaryDirectory(), NSProcessInfo.processInfo.environment, 80, 24, &error);
        XCTAssertNotNil(job, @"%@", error);
        if (job) [jobs addObject:job];
    }
    NSMutableArray<NSMutableString *> *texts = [NSMutableArray array];
    for (NSUInteger i = 0; i < jobs.count; i++) [texts addObject:[NSMutableString string]];
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:60];
    for (BOOL done = NO; !done && deadline.timeIntervalSinceNow > 0;) {
        done = YES;
        for (NSUInteger i = 0; i < jobs.count; i++) {
            for (NSData *d in @[jobs[i].readOutput, jobs[i].readError])
                if (d.length) [texts[i] appendString:[[NSString alloc] initWithData:d encoding:NSUTF8StringEncoding] ?: @""];
            if (!jobs[i].finished) done = NO;
        }
        [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.005]];
    }
    for (NSUInteger i = 0; i < jobs.count; i++) {
        for (NSData *d in @[jobs[i].readOutput, jobs[i].readError])
            if (d.length) [texts[i] appendString:[[NSString alloc] initWithData:d encoding:NSUTF8StringEncoding] ?: @""];
        XCTAssertTrue(jobs[i].finished, @"%@: %@", commands[i], texts[i]);
        if (!jobs[i].finished) { [jobs[i] cancel]; continue; }
        XCTAssertEqual(jobs[i].exitStatus, 0, @"%@", texts[i]);
        NSString *want = expected[i];
        XCTAssertTrue([texts[i] containsString:want], @"%@", texts[i]);
        XCTAssertFalse([texts[i] containsString:@"waiting for"], @"%@", texts[i]);
    }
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
    // fake, test only: the key must be rejected.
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

// A real logged-in turn (the account already signed in on this device; opt in
// with TEST_RUNNER_BERRRY_CLAUDE_LIVE=1, it spends quota): Claude's Bash tool
// runs a pipeline through the in-process just-bash shell.
- (void)testClaudeLiveBashToolRunsOnJustBash {
    if (!NSProcessInfo.processInfo.environment[@"BERRRY_CLAUDE_LIVE"].length) { XCTSkip(@"set TEST_RUNNER_BERRRY_CLAUDE_LIVE=1"); }
    if (!self.haveBundle) { XCTSkip(@"no Claude Code cli.js available"); }
    // A token only the command's output can carry (Claude never sees it otherwise).
    NSString *token = [[NSUUID UUID].UUIDString substringToIndex:8].lowercaseString;
    NSString *file = [NSTemporaryDirectory() stringByAppendingPathComponent:@"jb-token.txt"];
    XCTAssertTrue([token writeToFile:file atomically:YES encoding:NSUTF8StringEncoding error:nil]);
    int status = -1;
    NSString *out = [self runJob:@[@"claude", @"-p", @"--allowedTools", @"Bash", @"--max-turns", @"4",
                                   @"Use the Bash tool to run exactly this command: cat jb-token.txt | tr a-z A-Z && echo x >> t && echo y >> t && wc -l < t\n"
                                    "Then reply with only the command's output."]
                     environment:@{@"CLAUDE_HOST_TRACE": @"1"} status:&status seconds:300];
    XCTAssertEqual(status, 0, @"%@", out);
    XCTAssertTrue([out containsString:@"[jb] exec"], @"Bash tool did not run in just-bash: %@", out);
    XCTAssertTrue([out containsString:token.uppercaseString], @"%@", out);
}

// The --debug log of a print-mode turn (dummy key) shows the host gaps
// closed on 2026-10-26: the ripgrep first-use test passes on the native rg
// stub, axios's http adapter sends the policy-limits request (401 with a
// dummy key), the uds-messaging inbox listens on a Unix socket, and the
// forced exit at shutdown logs no "Graceful shutdown failed". Needs the
// network. 2.1.28x+ (flat bundle) only.
- (void)testClaudePrintDebugLogIsClean {
    if (!self.haveBundle || !self.haveFlatBundle) { XCTSkip(@"no flattened Claude Code bundle (tools/ios/prepare-claude-ios.sh)"); }
    NSString *dir = [NSTemporaryDirectory() stringByAppendingPathComponent:[NSUUID UUID].UUIDString];
    [NSFileManager.defaultManager createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:nil];
    NSString *debug = [dir stringByAppendingPathComponent:@"debug.txt"];
    int status = -1;
    // fake, test only: the dummy key must be rejected.
    NSString *out = [self runJob:@[@"claude", @"-p", @"hi", @"--debug-file", debug]
                     environment:@{@"ANTHROPIC_API_KEY": @"sk-ant-dummy-not-a-key", @"CLAUDE_CONFIG_DIR": [dir stringByAppendingPathComponent:@"config"]}
                          status:&status seconds:180];
    XCTAssertTrue([out containsString:@"Invalid API key"], @"%@", out);
    NSString *log = [NSString stringWithContentsOfFile:debug encoding:NSUTF8StringEncoding error:nil] ?: @"";
    NSLog(@"claude -p debug log:\n%@", log);
    XCTAssertTrue([log containsString:@"Ripgrep first use test: PASSED"], @"%@", log);
    XCTAssertFalse([log containsString:@"Ripgrep first use test threw"], @"%@", log);
    XCTAssertFalse([log containsString:@"adapter http is not supported"], @"%@", log);
    XCTAssertTrue([log containsString:@"Policy limits: fetch failed (auth 401)"], @"%@", log);
    XCTAssertTrue([log containsString:@"[uds-messaging] Listening: /"], @"%@", log);
    XCTAssertFalse([log containsString:@"ENOTSUP"], @"%@", log);
    // Earlier runs in this process had the same pid, so the same <pid>.sock:
    // each run unlinks its socket when it ends, and this one binds cleanly.
    XCTAssertFalse([log containsString:@"EADDRINUSE"], @"%@", log);
    XCTAssertFalse([log containsString:@"Graceful shutdown failed"], @"%@", log);
    XCTAssertFalse([out containsString:@"Graceful shutdown failed"], @"%@", out);
    [NSFileManager.defaultManager removeItemAtPath:dir error:nil];
}

// Account login (Claude subscription OAuth), as typed in the terminal:
// `auth status` works logged out; `auth login` starts its loopback listener,
// prints the authorize URL and waits on stdin for the pasted code#state; a
// bogus code comes back as the token endpoint's error, not a crash. Then a
// credentials file in the config dir is picked up by `auth status`.
// Needs the network (claude.com token endpoint). 2.1.28x+ (flat bundle) only.
- (void)testClaudeAuthLoginThroughTerminal {
    if (!self.haveBundle || !self.haveFlatBundle) { XCTSkip(@"no flattened Claude Code bundle (tools/ios/prepare-claude-ios.sh)"); }
    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:NSTemporaryDirectory()];
    [self read:terminal until:@"\r\n$ " seconds:5];
    NSString *config = [NSTemporaryDirectory() stringByAppendingPathComponent:[NSUUID UUID].UUIDString];
    [self type:[NSString stringWithFormat:@"export CLAUDE_CONFIG_DIR=%@\r", config] terminal:terminal];
    [self read:terminal until:@"\r\n$ " seconds:5];

    [self type:@"claude auth status\r" terminal:terminal];
    NSString *out = [self read:terminal finishing:@"\"loggedIn\": false" seconds:120];

    [self type:@"claude auth login\r" terminal:terminal];
    out = [self read:terminal until:@"Paste code here if prompted >" seconds:120];
    XCTAssertTrue([out containsString:@"https://claude.com/cai/oauth/authorize?"], @"%@", out);
    XCTAssertFalse([out containsString:@"Couldn't start the local listener"], @"%@", out);
    [self type:@"bogus-code#bogus-state\r" terminal:terminal];
    out = [self read:terminal finishing:@"Login failed:" seconds:120];
    XCTAssertTrue([out containsString:@"status code 4"], @"%@", out);

    long long expires = (long long)(NSDate.date.timeIntervalSince1970 * 1000) + 3600000;
    // fake, test only: bogus OAuth tokens in the credentials-file shape.
    NSString *json = [NSString stringWithFormat:@"{\"claudeAiOauth\":{\"accessToken\":\"sk-ant-oat01-bogus\",\"refreshToken\":\"sk-ant-ort01-bogus\",\"expiresAt\":%lld,\"scopes\":[\"user:inference\",\"user:profile\"],\"subscriptionType\":\"pro\"}}", expires];
    [NSFileManager.defaultManager createDirectoryAtPath:config withIntermediateDirectories:YES attributes:nil error:nil];
    XCTAssertTrue([json writeToFile:[config stringByAppendingPathComponent:@".credentials.json"] atomically:YES encoding:NSUTF8StringEncoding error:nil]);
    [self type:@"claude auth status\r" terminal:terminal];
    out = [self read:terminal finishing:@"\"authMethod\": \"claude.ai\"" seconds:120];
    [terminal stop]; close(terminal.clientFD);
}
// Bare `claude` is the interactive Ink TUI: raw-mode keys, the terminal size
// and resize reach it, and its own double Ctrl-C quits back to the shell.
// First-run onboarding only (no credentials): theme picker, then login method.
- (void)testBareClaudeRunsInteractiveOnboarding {
    if (!self.haveBundle || !self.haveFlatBundle) { XCTSkip(@"no flattened Claude Code bundle (tools/ios/prepare-claude-ios.sh)"); }
    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:NSTemporaryDirectory()];
    BerrryTestScreen *screen = [[BerrryTestScreen alloc] initWithSession:terminal columns:90 rows:28];
    XCTAssertNotNil([screen waitFor:@"$" seconds:5]);
    NSString *config = [NSTemporaryDirectory() stringByAppendingPathComponent:[NSUUID UUID].UUIDString];
    [screen type:@"unset ANTHROPIC_API_KEY\r"];
    [screen pumpFor:0.5];
    [screen type:[NSString stringWithFormat:@"export CLAUDE_CONFIG_DIR=%@\r", config]];
    [screen pumpFor:0.5];
    [screen type:@"claude\r"];
    NSString *text = [screen waitFor:@"Choose the text style" seconds:180];
    XCTAssertNotNil(text, @"%@", screen.text);
    XCTAssertFalse([screen.transcript containsString:@"not available on iOS"], @"%@", screen.transcript);
    XCTAssertTrue([[screen lineContaining:@"❯"] containsString:@"Dark mode"], @"%@", screen.text);
    [screen pumpFor:3]; // Ink turns raw mode on after its first frame

    [screen type:@"\x1b[B"]; // Down: the selection moves, nothing is echoed
    XCTAssertNotNil([screen waitFor:@"❯   Light mode" seconds:20], @"%@", screen.text);
    XCTAssertFalse([screen.text containsString:@"^[[B"], @"%@", screen.text);

    NSUInteger wide = [screen lineContaining:@"╌╌╌"].length;
    NSUInteger mark = screen.transcript.length; // resize: Ink redraws its rules at the new width
    [screen resizeColumns:70 rows:24];
    XCTAssertNotNil([screen waitForOutput:@"╌╌╌" after:mark seconds:20], @"%@", screen.text);
    [screen pumpFor:1];
    NSUInteger narrow = [screen lineContaining:@"╌╌╌"].length;
    XCTAssertTrue(wide > 80 && narrow > 60 && narrow <= 70, @"%lu -> %lu\n%@", (unsigned long)wide, (unsigned long)narrow, screen.text);
    XCTAssertTrue([screen.text containsString:@"❯   Light mode"], @"%@", screen.text);

    [screen type:@"\x1b"]; // Esc on the theme step is ignored, not a crash or exit
    [screen pumpFor:1];
    XCTAssertTrue([screen.text containsString:@"Choose the text style"], @"%@", screen.text);

    [screen type:@"\r"]; // Enter: theme chosen, next step
    XCTAssertNotNil([screen waitFor:@"Select login method" seconds:30], @"%@", screen.text);

    mark = screen.transcript.length;
    [screen type:@"\x03"]; [screen pumpFor:0.3]; [screen type:@"\x03"]; // Claude's own double Ctrl-C
    XCTAssertTrue([screen waitForPromptAfter:mark seconds:30], @"%@", screen.text);
    NSString *tail = [screen.transcript substringFromIndex:mark];
    XCTAssertFalse([tail containsString:@"[exit "], @"%@", tail); // status 0
    XCTAssertTrue([tail containsString:@"\x1b[?2004l"], @"%@", tail); // Ink restored its modes
    XCTAssertFalse(screen.alternateScreen);
    // Claude leaves the cursor parked in its last frame (as on a real tty), so
    // the shell resumes there; the next command still runs normally.
    mark = screen.transcript.length;
    [screen type:@"echo after-claude\r"];
    XCTAssertNotNil([screen waitForOutput:@"\r\nafter-claude\r\n" after:mark seconds:5], @"%@", screen.text);
    [screen saveTranscript:@"claude-onboarding"];
    [terminal stop]; close(terminal.clientFD);
    [NSFileManager.defaultManager removeItemAtPath:config error:nil];
}
@end
#endif
