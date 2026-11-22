#import <XCTest/XCTest.h>
#import <CommonCrypto/CommonDigest.h>
#import <ios_system/ios_system.h>
#import "../CommandWasi.h"
#import "../CommandProcess.h"
#import "../CommandCodex.h"
#import "../TerminalSession.h"
#import "../VirtualPaths.h"
#if BERRRY_CLAUDE_HOST
#import "../CommandClaude.h"
#endif
#include <sys/socket.h>
#include <unistd.h>

// WASI tools (tools/ios/build-wasi-tools.sh, bundled as wasi-bin/) running as
// ordinary commands through wasm3: typed, piped, redirected, structured argv,
// berrry_process children, Codex's shell and the Claude host's child_process.
// Skipped when the build has no bundled tools.

static NSString *readStream(FILE *stream) {
    fflush(stream);
    rewind(stream);
    NSMutableData *data = [NSMutableData data];
    char buffer[4096];
    size_t count;
    while ((count = fread(buffer, 1, sizeof(buffer), stream))) [data appendBytes:buffer length:count];
    ftruncate(fileno(stream), 0);
    rewind(stream);
    // The session's stdout counts as its terminal, so tools color their output.
    NSString *text = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] ?: @"<bad utf8>";
    return [text stringByReplacingOccurrencesOfString:@"\x1b\\[[0-9;]*m" withString:@""
                                              options:NSRegularExpressionSearch range:NSMakeRange(0, text.length)];
}

static NSString *sha256Hex(NSData *data) {
    unsigned char digest[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(data.bytes, (CC_LONG)data.length, digest);
    NSMutableString *hex = [NSMutableString string];
    for (int i = 0; i < CC_SHA256_DIGEST_LENGTH; i++) [hex appendFormat:@"%02x", digest[i]];
    return hex;
}

@interface WasiCommandTests : XCTestCase
@property(nonatomic, copy) NSString *tree;
@end

@implementation WasiCommandTests
- (void)setUp {
    NSString *bundled = BerrryWasiBundledDirectory();
    if (![NSFileManager.defaultManager fileExistsAtPath:[bundled stringByAppendingPathComponent:@"rg.wasm"]])
        XCTSkip(@"wasi-bin/rg.wasm is not bundled");
    // a.txt and sub/b.txt match "needle"; c.txt does not.
    self.tree = [NSTemporaryDirectory() stringByAppendingPathComponent:[@"wasi-tree-" stringByAppendingString:NSUUID.UUID.UUIDString]];
    NSFileManager *fm = NSFileManager.defaultManager;
    [fm createDirectoryAtPath:[self.tree stringByAppendingPathComponent:@"sub"] withIntermediateDirectories:YES attributes:nil error:nil];
    [@"one needle\nhay\n" writeToFile:[self.tree stringByAppendingPathComponent:@"a.txt"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    [@"two needle\nneedle again\n" writeToFile:[self.tree stringByAppendingPathComponent:@"sub/b.txt"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    [@"only hay\n" writeToFile:[self.tree stringByAppendingPathComponent:@"c.txt"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
}
- (void)tearDown {
    // `cd` in a session moves the process directory; never leave it in a
    // deleted tree (a later ios_switchSession then reads a nil cwd).
    chdir(NSTemporaryDirectory().fileSystemRepresentation);
    if (self.tree) [NSFileManager.defaultManager removeItemAtPath:self.tree error:nil];
}

// Runs body on a command-capable thread with an ios_system session whose
// stdout/stderr are temp files.
- (void)inSession:(void (^)(FILE *output, FILE *errors))body timeout:(NSTimeInterval)timeout {
    XCTestExpectation *finished = [self expectationWithDescription:@"session"];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSString *name = [@"wasi-test-" stringByAppendingString:NSUUID.UUID.UUIDString];
        FILE *input = tmpfile(), *output = tmpfile(), *errors = tmpfile();
        ios_switchSession(name.UTF8String);
        ios_setContext(name.UTF8String);
        ios_setStreams(input, output, errors);
        joinMainThread = true;
        NSString *cd = [NSString stringWithFormat:@"cd '%@'", self.tree];
        XCTAssertEqual(ios_system(cd.UTF8String), 0);
        body(output, errors);
        // `cd` moves this worker thread's directory; leave the tree before
        // tearDown deletes it (ios_switchSession on a thread whose cwd is gone
        // reads a nil directory and crashes in initSessionParameters).
        NSString *back = [NSString stringWithFormat:@"cd '%@'", NSTemporaryDirectory()];
        ios_system(back.UTF8String);
        ios_closeSession(name.UTF8String);
        fclose(input); fclose(output); fclose(errors);
        [finished fulfill];
    });
    [self waitForExpectations:@[finished] timeout:timeout];
}

- (void)testResolutionAndNativeCommandsWin {
    char path[1024];
    XCTAssertEqual(berrry_wasi_resolve("rg", path, sizeof(path)), 1);
    XCTAssertTrue([@(path) hasSuffix:@"wasi-bin/rg.wasm"], @"%s", path);
    XCTAssertEqual(berrry_wasi_resolve("../rg", path, sizeof(path)), 0);
    XCTAssertEqual(berrry_wasi_resolve("berrry-no-such-tool", path, sizeof(path)), 0);
    XCTAssertTrue(ios_executable("rg"));
    XCTAssertTrue(ios_executable("jaq"));
    XCTAssertFalse(ios_executable("berrry-no-such-tool"));
    // A user-installed module named like a native command never shadows it.
    NSString *userDir = BerrryWasiUserDirectory();
    [NSFileManager.defaultManager createDirectoryAtPath:userDir withIntermediateDirectories:YES attributes:nil error:nil];
    NSString *shadow = [userDir stringByAppendingPathComponent:@"cat.wasm"];
    XCTAssertTrue([NSFileManager.defaultManager copyItemAtPath:[BerrryWasiBundledDirectory() stringByAppendingPathComponent:@"sd.wasm"] toPath:shadow error:nil]);
    [self inSession:^(FILE *output, FILE *errors) {
        XCTAssertEqual(ios_system("echo native-cat | cat"), 0);
        XCTAssertEqualObjects(readStream(output), @"native-cat\n");
        // jaq, not rg: a native rg (RipgrepEmbedded.framework) wins over rg.wasm.
        XCTAssertEqual(ios_system("which jaq cat"), 0);
        NSString *which = readStream(output);
        XCTAssertTrue([which hasPrefix:@"/"] && [which containsString:@"jaq.wasm\ncat\n"], @"%@", which);
        XCTAssertEqual(ios_system("which -s berrry-no-such-tool"), 1);
        XCTAssertEqualObjects(readStream(output), @"");
        XCTAssertEqual(ios_system("berrry-no-such-tool"), 127);
        XCTAssertTrue([readStream(errors) containsString:@"command not found"]);
    } timeout:60];
    [NSFileManager.defaultManager removeItemAtPath:shadow error:nil];
}

- (void)testRipgrepTypedPipelinesRedirectionAndExitCodes {
    [self inSession:^(FILE *output, FILE *errors) {
        XCTAssertEqual(ios_system("rg --version"), 0);
        XCTAssertTrue([readStream(output) hasPrefix:@"ripgrep 15.2.0"]);
        XCTAssertEqual(ios_system("rg -l needle | sort"), 0);
        XCTAssertEqualObjects(readStream(output), @"a.txt\nsub/b.txt\n");
        XCTAssertEqual(ios_system("rg -c needle sub/b.txt"), 0);
        XCTAssertEqualObjects(readStream(output), @"2\n");
        // Mixed native / WASI / JS pipeline.
        XCTAssertEqual(ios_system("printf 'x1\\ny\\nx2\\n' | rg x | wc -l"), 0);
        XCTAssertEqualObjects([readStream(output) stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet], @"2");
        XCTAssertEqual(ios_system("js -e 'print(\"a-needle\\nb\")' | rg needle | tr a-z A-Z"), 0);
        XCTAssertEqualObjects(readStream(output), @"A-NEEDLE\n");
        XCTAssertEqual(ios_system("rg -l needle a.txt > found.txt"), 0);
        XCTAssertEqualObjects(readStream(output), @"");
        XCTAssertEqualObjects([NSString stringWithContentsOfFile:[self.tree stringByAppendingPathComponent:@"found.txt"] encoding:NSUTF8StringEncoding error:nil], @"a.txt\n");
        // Exit codes: no match, bad regex, missing file.
        XCTAssertEqual(ios_system("rg zzz-nothing"), 1);
        XCTAssertEqualObjects(readStream(output), @"");
        XCTAssertEqual(ios_system("rg '('"), 2);
        XCTAssertTrue([readStream(errors) containsString:@"regex parse error"]);
        XCTAssertEqual(ios_system("rg needle missing.txt"), 2);
        XCTAssertTrue([readStream(errors) containsString:@"missing.txt"]);
        XCTAssertEqual(ios_system("echo still-alive"), 0);
        XCTAssertEqualObjects(readStream(output), @"still-alive\n");
    } timeout:120];
}

- (void)testCwdRelativeAndParentPaths {
    [self inSession:^(FILE *output, FILE *errors) {
        XCTAssertEqual(ios_system("cd sub"), 0);
        XCTAssertEqual(ios_system("rg -c needle b.txt"), 0);
        XCTAssertEqualObjects(readStream(output), @"2\n");
        // ios_system's parser turns typed ../ arguments into absolute paths,
        // which tools print virtually.
        NSString *tree = BerrryVirtualPath(self.tree);
        XCTAssertEqual(ios_system("rg -l needle ../a.txt"), 0);
        XCTAssertEqualObjects(readStream(output), [tree stringByAppendingString:@"/a.txt\n"]);
        XCTAssertEqual(ios_system("rg -l hay .."), 0);
        NSArray *lines = [[readStream(output) componentsSeparatedByString:@"\n"] sortedArrayUsingSelector:@selector(compare:)];
        XCTAssertEqualObjects(lines, (@[@"", [tree stringByAppendingString:@"/a.txt"], [tree stringByAppendingString:@"/c.txt"]]));
        NSString *absolute = [NSString stringWithFormat:@"rg -c needle '%@/a.txt'", self.tree];
        XCTAssertEqual(ios_system(absolute.UTF8String), 0);
        XCTAssertEqualObjects(readStream(output), @"1\n");
        XCTAssertEqual(ios_system("rg -n needle > ../out.txt"), 0);
        NSString *out = [NSString stringWithContentsOfFile:[self.tree stringByAppendingPathComponent:@"out.txt"] encoding:NSUTF8StringEncoding error:nil];
        XCTAssertEqualObjects(out, @"b.txt:1:two needle\nb.txt:2:needle again\n");
        XCTAssertEqualObjects(readStream(errors), @"");
    } timeout:120];
}

- (void)testOtherBundledTools {
    [self inSession:^(FILE *output, FILE *errors) {
        XCTAssertEqual(ios_system("echo '{\"a\":[1,2,3]}' | jaq -c '.a | map(. * 2)'"), 0);
        XCTAssertEqualObjects(readStream(output), @"[2,4,6]\n", @"%@", readStream(errors));
        XCTAssertNotEqual(ios_system("echo '{' | jaq ."), 0);
        XCTAssertNotEqual(readStream(errors).length, 0u);
        XCTAssertEqual(ios_system("echo hello world | sd world wasi | cat"), 0);
        XCTAssertEqualObjects(readStream(output), @"hello wasi\n");
        // sd edits files through a memory map, which WASI does not have.
        XCTAssertEqual(ios_system("sd needle pin a.txt"), 1);
        XCTAssertTrue([readStream(errors) containsString:@"platform not supported"]);
        XCTAssertEqual(ios_system("printf AB | hexyl --plain"), 0);
        XCTAssertTrue([readStream(output) containsString:@"41 42"]);
    } timeout:120];
}

- (void)testPkgInstallFromURLVerifiesHash {
    NSData *module = [NSData dataWithContentsOfFile:[BerrryWasiBundledDirectory() stringByAppendingPathComponent:@"sd.wasm"]];
    NSString *source = [self.tree stringByAppendingPathComponent:@"tool.wasm"];
    XCTAssertTrue([module writeToFile:source atomically:YES]);
    NSString *url = [NSURL fileURLWithPath:source].absoluteString;
    NSString *installed = [BerrryWasiUserDirectory() stringByAppendingPathComponent:@"wasitestsd.wasm"];
    [NSFileManager.defaultManager removeItemAtPath:installed error:nil];
    [self inSession:^(FILE *output, FILE *errors) {
        NSString *bad = [NSString stringWithFormat:@"pkg install wasitestsd '%@' %@", url, [@"" stringByPaddingToLength:64 withString:@"0" startingAtIndex:0]];
        XCTAssertEqual(ios_system(bad.UTF8String), 1);
        XCTAssertTrue([readStream(errors) containsString:@"SHA256 mismatch"]);
        XCTAssertFalse([NSFileManager.defaultManager fileExistsAtPath:installed]);
        XCTAssertEqual(ios_system("wasitestsd a b"), 127);
        readStream(errors); readStream(output);
        NSString *good = [NSString stringWithFormat:@"pkg install wasitestsd '%@' %@", url, sha256Hex(module)];
        XCTAssertEqual(ios_system(good.UTF8String), 0, @"%@", readStream(errors));
        XCTAssertTrue([readStream(output) containsString:@"Installed wasitestsd"]);
        XCTAssertEqual(ios_system("echo bar | wasitestsd bar baz"), 0);
        XCTAssertEqualObjects(readStream(output), @"baz\n");
        XCTAssertEqual(ios_system("which wasitestsd"), 0);
        XCTAssertEqualObjects(readStream(output), [BerrryVirtualPath(installed) stringByAppendingString:@"\n"]);
        XCTAssertEqual(ios_system("pkg list"), 0);
        NSString *list = readStream(output);
        XCTAssertTrue([list containsString:@"rg"] && [list containsString:@"bundled"] && [list containsString:@"qjs"] && [list containsString:@"wasitestsd"], @"%@", list);
        XCTAssertEqual(ios_system("pkg install rg"), 0);
        XCTAssertTrue([readStream(output) containsString:@"bundled"]);
        XCTAssertEqual(ios_system("pkg install not-a-package"), 1);
        XCTAssertEqual(ios_system("pkg remove wasitestsd"), 0);
        XCTAssertFalse([NSFileManager.defaultManager fileExistsAtPath:installed]);
    } timeout:120];
}

// The manifest's network package (quickjs-ng qjs). Opt in: needs network.
- (void)testPkgInstallFromManifestOverNetwork {
    if (!NSProcessInfo.processInfo.environment[@"BERRRY_WASI_NETWORK_TEST"])
        XCTSkip(@"set TEST_RUNNER_BERRRY_WASI_NETWORK_TEST=1 to download qjs");
    [self inSession:^(FILE *output, FILE *errors) {
        XCTAssertEqual(ios_system("pkg install qjs"), 0, @"%@", readStream(errors));
        readStream(output);
        // ios_system runs one pipeline: && and ; belong to the terminal's shell.
        XCTAssertEqual(ios_system("echo 'print(6*7)' > t.js"), 0, @"%@", readStream(errors));
        XCTAssertEqual(ios_system("qjs t.js"), 0, @"%@", readStream(errors));
        XCTAssertEqualObjects(readStream(output), @"42\n", @"%@", readStream(errors));
        XCTAssertEqual(ios_system("pkg remove qjs"), 0);
    } timeout:180];
}

- (NSString *)drain:(BerrryProcess *)process error:(NSString **)errorText {
    struct timeval timeout = {.tv_sec = 60};
    setsockopt(process->output_fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
    close(process->input_fd);
    NSMutableData *output = [NSMutableData data], *errors = [NSMutableData data];
    char buffer[4096]; ssize_t count;
    while ((count = read(process->output_fd, buffer, sizeof(buffer))) > 0) [output appendBytes:buffer length:count];
    while ((count = read(process->error_fd, buffer, sizeof(buffer))) > 0) [errors appendBytes:buffer length:count];
    close(process->output_fd); close(process->error_fd);
    if (errorText) *errorText = [[NSString alloc] initWithData:errors encoding:NSUTF8StringEncoding];
    return [[NSString alloc] initWithData:output encoding:NSUTF8StringEncoding];
}

// berrry_process_* is what the Claude host and JS child_process use.
- (void)testProcessBridgeChildrenAndCancel {
    XCTestExpectation *finished = [self expectationWithDescription:@"process bridge"];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        const char *environment[] = {"PATH=/usr/bin:/bin", NULL};
        const char *cwd = self.tree.fileSystemRepresentation;
        BerrryProcess process; int status = -1; NSString *errors;
        const char *rg[] = {"rg", "-c", "needle", "sub/b.txt"};
        XCTAssertEqual(berrry_process_start(4, rg, environment, cwd, &process), 0);
        XCTAssertEqualObjects([self drain:&process error:&errors], @"2\n", @"%@", errors);
        XCTAssertEqual(berrry_process_wait(process.id, &status), 0);
        XCTAssertEqual(status, 0);
        // Exact argv (no shell rewriting): ../ resolves against the child's cwd.
        const char *parent[] = {"rg", "-l", "needle", "../a.txt"};
        NSString *sub = [self.tree stringByAppendingPathComponent:@"sub"];
        XCTAssertEqual(berrry_process_start(4, parent, environment, sub.fileSystemRepresentation, &process), 0);
        XCTAssertEqualObjects([self drain:&process error:&errors], @"../a.txt\n", @"%@", errors);
        XCTAssertEqual(berrry_process_wait(process.id, &status), 0);
        XCTAssertEqual(status, 0);
        const char *miss[] = {"rg", "zzz-nothing"};
        XCTAssertEqual(berrry_process_start(2, miss, environment, cwd, &process), 0);
        [self drain:&process error:nil];
        XCTAssertEqual(berrry_process_wait(process.id, &status), 0);
        XCTAssertEqual(status, 1);
        const char *s0[] = {"printf", "x1\\ny\\nx2\\n"}, *s1[] = {"rg", "x"}, *s2[] = {"wc", "-l"};
        const char *const *stages[] = {s0, s1, s2};
        int counts[] = {2, 2, 2};
        XCTAssertEqual(berrry_process_start_pipeline(3, counts, stages, environment, cwd, &process), 0);
        NSString *count = [self drain:&process error:&errors];
        XCTAssertEqualObjects([count stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet], @"2", @"%@", errors);
        XCTAssertEqual(berrry_process_wait(process.id, &status), 0);
        XCTAssertEqual(status, 0);
        // Ctrl-C: a CPU-bound module stops at the next loop back-edge.
        const char *spin[] = {"jaq", "-n", "last(range(1e15))"};
        XCTAssertEqual(berrry_process_start(3, spin, environment, cwd, &process), 0);
        usleep(300000);
        NSDate *start = NSDate.date;
        XCTAssertEqual(berrry_process_cancel(process.id), 0);
        XCTAssertEqual(berrry_process_wait(process.id, &status), 0);
        XCTAssertEqual(status, 130);
        XCTAssertLessThan(-start.timeIntervalSinceNow, 5.0);
        close(process.input_fd); close(process.output_fd); close(process.error_fd);
        [finished fulfill];
    });
    [self waitForExpectations:@[finished] timeout:120];
}

- (void)testTerminalTypedAndStructured {
    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:self.tree];
    [self read:terminal until:@"\r\n$ " timeout:5];
    [self send:@"rg -l needle | sort\r" terminal:terminal];
    NSString *output = [self read:terminal until:@"sub/b.txt\r\n$ " timeout:60];
    XCTAssertTrue([output containsString:@"a.txt\r\nsub/b.txt"], @"%@", output);
    XCTAssertTrue(([terminal executeArguments:@[@"rg", @"-c", @"needle", @"a.txt"]]));
    output = [self read:terminal until:@"\r\n$ " timeout:60];
    XCTAssertTrue([output containsString:@"1\r\n"], @"%@", output);
    [self send:@"rg zzz-nothing\r" terminal:terminal];
    output = [self read:terminal until:@"\r\n$ " timeout:60];
    XCTAssertTrue([output containsString:@"[exit 1]"], @"%@", output);
    [terminal stop]; close(terminal.clientFD);
}

- (void)testCodexShellChildRunsWasiTool {
    NSString *framework = [NSBundle.mainBundle.privateFrameworksPath stringByAppendingPathComponent:@"CodexEmbedded.framework/CodexEmbedded"];
    if (![NSFileManager.defaultManager fileExistsAtPath:framework]) XCTSkip(@"CodexEmbedded.framework is not bundled");
    NSError *error; int status = -99;
    NSDictionary *environment = @{@"PATH": @"/usr/bin:/bin", @"HOME": self.tree};
    NSString *output = BerrryCodexExecProbe(@[@"/bin/bash", @"-lc", @"rg -l needle | sort; rg -c needle sub/b.txt"],
                                            self.tree, environment, nil, &status, &error);
    XCTAssertNotNil(output, @"%@", error);
    XCTAssertEqual(status, 0, @"%@", output);
    XCTAssertTrue([output containsString:@"a.txt\nsub/b.txt\n2\n"], @"%@", output);
    output = BerrryCodexExecProbe(@[@"rg", @"zzz-nothing"], self.tree, environment, nil, &status, &error);
    XCTAssertEqual(status, 1, @"%@", output);
}

#if BERRRY_CLAUDE_HOST
// The Claude host's child_process (Claude Code's Bash/Grep tools use it) with
// a tiny stand-in bundle instead of the non-redistributable cli.js.
- (void)testClaudeHostChildProcessRunsWasiTool {
    NSString *script = [self.tree stringByAppendingPathComponent:@"probe-cli.js"];
    NSString *body = @"// @bun @bytecode @bun-cjs\n(function(exports, require, module, __filename, __dirname) {"
        "var cp = require('child_process');"
        "var r = cp.spawnSync('rg', ['-c', 'needle', 'sub/b.txt'], {encoding: 'utf8'});"
        "process.stdout.write('sync=' + r.status + ':' + r.stdout);"
        // execSync's default shell is '/bin/sh'; the host maps it to `sh`.
        "process.stdout.write('pipe=' + cp.execSync(\"printf 'x1\\\\ny\\\\nx2\\\\n' | rg x | wc -l\", {encoding: 'utf8'}).trim() + '\\n');"
        "var k = cp.spawn('ls', ['/definitely/missing']);"
        "k.on('close', function (code) { process.stdout.write('ctl=' + code + '\\n');"
        "var c = cp.spawn('rg', ['zzz-nothing', 'a.txt']);"
        "c.on('close', function (code) { process.stdout.write('async=' + code + '\\n'); process.exit(0); }); });"
        "})";
    XCTAssertTrue([body writeToFile:script atomically:YES encoding:NSUTF8StringEncoding error:nil]);
    NSMutableDictionary *environment = [NSProcessInfo.processInfo.environment mutableCopy];
    environment[@"BERRRY_CLAUDE_CLI"] = script;
    environment[@"CLAUDE_HOST_CACHE"] = self.tree;
    NSError *error;
    BerrryCommandJob *job = BerrryStartClaudeCommandWithSize(@[@"claude"], self.tree, environment, 80, 24, &error);
    XCTAssertNotNil(job, @"%@", error);
    NSMutableString *text = [NSMutableString string];
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:120];
    for (;;) {
        NSData *out = job.readOutput, *err = job.readError;
        if (out.length) [text appendString:[[NSString alloc] initWithData:out encoding:NSUTF8StringEncoding] ?: @""];
        if (err.length) [text appendString:[[NSString alloc] initWithData:err encoding:NSUTF8StringEncoding] ?: @""];
        if (job.finished && !out.length && !err.length) break;
        if (deadline.timeIntervalSinceNow < 0) { [job cancel]; XCTFail(@"claude host did not finish: %@", text); break; }
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
    }
    XCTAssertTrue([text containsString:@"sync=0:2\n"], @"%@", text);
    XCTAssertTrue([text containsString:@"pipe=2\n"], @"%@", text);
    XCTAssertTrue([text containsString:@"async=1\n"], @"%@", text);
}

// Claude Code's Bash tool: `$CLAUDE_CODE_SHELL -c -l SCRIPT`, which the host
// runs in-process on just-bash (tools/just-bash/jb-shell.js).
- (void)testClaudeHostBashToolRunsJustBash {
    NSString *shellScript = [self.tree stringByAppendingPathComponent:@"probe.sh"];
    NSString *lines = @"f() { printf '[%s]' ${1+\"$@\"}; echo; }; f 'a b' c\n"
        "[[ -x \"\" ]] && echo emptyx=bad || echo emptyx=ok\n"
        "echo rg=$(rg -c needle sub/b.txt)\n"
        "echo sorted=$(ls *.txt | sort | head -2 | tr '\\n' ,)\n"
        "git init r > /dev/null 2>&1; echo gitinit=$? $(test -d r/.git && echo dotgit)\n"
        "sleep 0.2 & echo bgpid=${!:+set}; wait; echo waited=$?\n"
        "echo yes=$(yes | head -3 | wc -l | tr -d ' ')\n"
        "ls /definitely/missing 2>&1 | sort | head -1 | grep -c missing | sed 's/^/merged=/'\n"
        "pwd -P >| cwd.txt; echo cwd=$(cat cwd.txt | wc -l | tr -d ' ')\n"
        "echo x > ap; echo y >> ap; echo append=$(tr '\\n' , < ap)\n"
        "echo l1 > T; (sleep 1; echo READY >> T) & sleep 2; echo A=$(tail -n1 T)\n"
        "tail -f T > o1 2> e1 & p=$!; sleep 1; echo more >> T; sleep 1; kill $p; wait $p; echo B=rc$? $(tr '\\n' , < o1) err=$(head -c 80 e1)\n"
        "tail -f T 2>/dev/null | grep -m1 l1; echo D=${PIPESTATUS[*]}\n";
    XCTAssertTrue([lines writeToFile:shellScript atomically:YES encoding:NSUTF8StringEncoding error:nil]);
    NSString *script = [self.tree stringByAppendingPathComponent:@"probe-cli.js"];
    NSString *body = @"// @bun @bytecode @bun-cjs\n(function(exports, require, module, __filename, __dirname) {"
        "var t0 = Date.now(), fs = require('fs');"
        "var src = fs.readFileSync(process.cwd() + '/probe.sh', 'utf8');"
        "var c = require('child_process').spawn(process.env.CLAUDE_CODE_SHELL, ['-c', '-l', src], {cwd: process.cwd()});"
        "c.stdout.on('data', function (d) { process.stdout.write(String(d)); });"
        "c.stderr.on('data', function (d) { process.stdout.write('[err] ' + d); });"
        "c.on('close', function (code) { process.stdout.write('rc=' + code + ' ms=' + (Date.now() - t0) + '\\n'); process.exit(0); });"
        "})";
    XCTAssertTrue([body writeToFile:script atomically:YES encoding:NSUTF8StringEncoding error:nil]);
    NSMutableDictionary *environment = [NSProcessInfo.processInfo.environment mutableCopy];
    environment[@"BERRRY_CLAUDE_CLI"] = script;
    environment[@"CLAUDE_HOST_CACHE"] = self.tree;
    NSError *error;
    BerrryCommandJob *job = BerrryStartClaudeCommandWithSize(@[@"claude"], self.tree, environment, 80, 24, &error);
    XCTAssertNotNil(job, @"%@", error);
    NSMutableString *text = [NSMutableString string];
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:45];
    for (;;) {
        NSData *out = job.readOutput, *err = job.readError;
        if (out.length) [text appendString:[[NSString alloc] initWithData:out encoding:NSUTF8StringEncoding] ?: @""];
        if (err.length) [text appendString:[[NSString alloc] initWithData:err encoding:NSUTF8StringEncoding] ?: @""];
        if (job.finished && !out.length && !err.length) break;
        if (deadline.timeIntervalSinceNow < 0) { [job cancel]; XCTFail(@"claude host did not finish: %@", text); break; }
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
    }
    NSLog(@"jb probe:\n%@", text);
    for (NSString *expected in @[@"[a b][c]\n", @"emptyx=ok\n", @"rg=2\n", @"sorted=a.txt,c.txt,", @"gitinit=0 dotgit\n",
                                 @"bgpid=set\n", @"waited=0\n", @"yes=3\n", @"merged=1\n", @"cwd=1\n", @"append=x,y,\n", @"A=READY\n", @"B=rc143 l1,READY,more, err=\n", @"l1\nD=141 0\n", @"rc=0 "])
        XCTAssertTrue([text containsString:expected], @"missing %@ in:\n%@", expected, text);
    XCTAssertFalse([text containsString:@"[err]"], @"%@", text);
}
#endif

// Timing for docs/ios-berrry-os.md: rg over the bundled widget tree. Logged,
// not asserted (the simulator is not the device).
- (void)testMeasureToolsOnWidgetTree {
    NSString *widgets = [NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:@"widgets"];
    if (![NSFileManager.defaultManager fileExistsAtPath:widgets]) XCTSkip(@"widgets not bundled");
    NSString *json = [self.tree stringByAppendingPathComponent:@"big.json"];
    NSMutableString *big = [NSMutableString stringWithString:@"["];
    for (int i = 0; i < 20000; i++) [big appendFormat:@"%@{\"id\":%d,\"name\":\"item-%d\",\"tags\":[\"a\",\"b\"]}", i ? @"," : @"", i, i];
    [big appendString:@"]"];
    [big writeToFile:json atomically:YES encoding:NSUTF8StringEncoding error:nil];
    NSArray *commands = @[
        [NSString stringWithFormat:@"rg -c env.state '%@' > /dev/null", widgets],
        [NSString stringWithFormat:@"rg -i 'hitzone\\(' '%@' | wc -l > /dev/null", widgets],
        [NSString stringWithFormat:@"rg --files '%@' > /dev/null", widgets],
        @"jaq '[.[] | select(.id % 7 == 0) | .name] | length' big.json > /dev/null",
        @"sd 'item-' 'thing-' < big.json > /dev/null",
        @"head -c 200000 big.json | hexyl > /dev/null",
    ];
    [self inSession:^(FILE *output, FILE *errors) {
        for (NSString *command in commands) {
            double best = 1e9;
            for (int run = 0; run < 3; run++) {
                NSDate *start = NSDate.date;
                int status = ios_system(command.UTF8String);
                double seconds = -start.timeIntervalSinceNow;
                XCTAssertTrue(status == 0 || status == 1, @"%@ -> %d %@", command, status, readStream(errors));
                if (seconds < best) best = seconds;
            }
            NSLog(@"WASI-TIMING %.3f s  %@", best, command);
        }
    } timeout:600];
}

- (NSString *)read:(BerrryTerminalSession *)terminal until:(NSString *)needle timeout:(NSTimeInterval)timeout {
    NSMutableData *data = [NSMutableData data];
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:timeout];
    NSString *text = @"";
    do {
        [terminal pump];
        char bytes[4096]; ssize_t count;
        while ((count = read(terminal.clientFD, bytes, sizeof(bytes))) > 0) [data appendBytes:bytes length:count];
        text = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] ?: @"";
        NSString *plain = [text stringByReplacingOccurrencesOfString:@BERRRY_TERMINAL_PROMPT_RESET withString:@""
                                                             options:NSLiteralSearch range:NSMakeRange(0, text.length)];
        if ([plain containsString:needle]) return plain;
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.002]];
    } while (deadline.timeIntervalSinceNow > 0);
    XCTFail(@"Missing %@ in %@", needle, text);
    return text;
}
- (void)send:(NSString *)text terminal:(BerrryTerminalSession *)terminal {
    NSData *data = [text dataUsingEncoding:NSUTF8StringEncoding];
    XCTAssertEqual(write(terminal.clientFD, data.bytes, data.length), (ssize_t)data.length);
}
@end
