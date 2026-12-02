#import <XCTest/XCTest.h>
#import "../VirtualPaths.h"
#import "../CommandProcess.h"
#import "../CommandRipgrep.h"
#import "../TerminalSession.h"
#if BERRRY_CLAUDE_HOST
#import "../CommandClaude.h"
#import "../CommandJob.h"
#endif
#include <unistd.h>

// Native ripgrep (RipgrepEmbedded.framework) as the `rg` command, driven the
// way Claude Code's Grep/Glob tools and Codex drive it: berrry_process_*
// children with exact argv, a complete environment and pipes. Skipped when
// the framework is not bundled.

@interface RipgrepCommandTests : XCTestCase
@property(nonatomic, copy) NSString *tree;
@end

@implementation RipgrepCommandTests
- (void)setUp {
    if (!BerrryRipgrepNativeAvailable()) XCTSkip(@"RipgrepEmbedded.framework is not bundled");
    BerrryRegisterRipgrepCommand();
    // a.txt and sub/b.txt match "needle"; c.txt does not; ignored/ is in .gitignore.
    self.tree = [NSTemporaryDirectory() stringByAppendingPathComponent:[@"rg-tree-" stringByAppendingString:NSUUID.UUID.UUIDString]];
    [self write:@"one needle\nhay\n" to:@"a.txt"];
    [self write:@"two needle\nneedle again\n" to:@"sub/b.txt"];
    [self write:@"only hay\n" to:@"c.txt"];
    [self write:@"needle hidden by ignore\n" to:@"ignored/d.txt"];
    [self write:@"ignored/\n" to:@".gitignore"];
    [NSFileManager.defaultManager createDirectoryAtPath:[self.tree stringByAppendingPathComponent:@".git"]
                            withIntermediateDirectories:YES attributes:nil error:nil];
}
- (void)tearDown {
    if (self.tree) [NSFileManager.defaultManager removeItemAtPath:self.tree error:nil];
}
- (void)write:(NSString *)text to:(NSString *)relative {
    NSString *path = [self.tree stringByAppendingPathComponent:relative];
    [NSFileManager.defaultManager createDirectoryAtPath:path.stringByDeletingLastPathComponent
                            withIntermediateDirectories:YES attributes:nil error:nil];
    XCTAssertTrue([text writeToFile:path atomically:YES encoding:NSUTF8StringEncoding error:nil]);
}
- (NSDictionary *)environment {
    return @{@"HOME": self.tree, @"PATH": @"/usr/bin:/bin", @"TERM": @"xterm-256color"};
}

static NSData *drain(int fd) {
    NSMutableData *data = [NSMutableData data];
    char buffer[16384]; ssize_t count;
    while ((count = read(fd, buffer, sizeof buffer)) != 0) {
        if (count < 0) { if (errno == EINTR) continue; break; }
        [data appendBytes:buffer length:count];
    }
    close(fd);
    return data;
}

// One process-API child (or pipeline). input nil closes stdin at once, as
// Claude Code's spawn with stdio 'ignore' does.
- (int)run:(NSArray<NSArray<NSString *> *> *)stages directory:(NSString *)directory environment:(NSDictionary *)environment
     input:(NSData *)input output:(NSString **)output errors:(NSString **)errors {
    NSMutableArray<NSString *> *entries = [NSMutableArray array];
    for (NSString *key in environment) [entries addObject:[NSString stringWithFormat:@"%@=%@", key, environment[key]]];
    const char **envp = calloc(entries.count + 1, sizeof(char *));
    for (NSUInteger i = 0; i < entries.count; i++) envp[i] = entries[i].UTF8String;
    int counts[64]; const char **argvs[64];
    for (NSUInteger s = 0; s < stages.count; s++) {
        counts[s] = (int)stages[s].count;
        argvs[s] = calloc(stages[s].count + 1, sizeof(char *));
        for (NSUInteger i = 0; i < stages[s].count; i++) argvs[s][i] = stages[s][i].UTF8String;
    }
    BerrryProcess process;
    int error = stages.count == 1
        ? berrry_process_start(counts[0], argvs[0], envp, directory.fileSystemRepresentation, &process)
        : berrry_process_start_pipeline((int)stages.count, counts, (const char *const *const *)argvs, envp,
                                        directory.fileSystemRepresentation, &process);
    for (NSUInteger s = 0; s < stages.count; s++) free(argvs[s]);
    free(envp);
    XCTAssertEqual(error, 0);
    if (error) return -error;
    int inFd = process.input_fd;
    dispatch_group_t group = dispatch_group_create();
    dispatch_group_async(group, dispatch_get_global_queue(0, 0), ^{
        size_t offset = 0;
        while (offset < input.length) {
            ssize_t n = write(inFd, (const char *)input.bytes + offset, input.length - offset);
            if (n <= 0) break;
            offset += n;
        }
        close(inFd);
    });
    __block NSData *out, *err;
    int outFd = process.output_fd, errFd = process.error_fd;
    dispatch_group_async(group, dispatch_get_global_queue(0, 0), ^{ out = drain(outFd); });
    dispatch_group_async(group, dispatch_get_global_queue(0, 0), ^{ err = drain(errFd); });
    XCTAssertEqual(dispatch_group_wait(group, dispatch_time(DISPATCH_TIME_NOW, 120 * NSEC_PER_SEC)), 0, @"rg did not finish");
    int status = -1;
    XCTAssertEqual(berrry_process_wait(process.id, &status), 0);
    if (output) *output = [[NSString alloc] initWithData:out encoding:NSUTF8StringEncoding] ?: @"<bad utf8>";
    if (errors) *errors = [[NSString alloc] initWithData:err encoding:NSUTF8StringEncoding] ?: @"<bad utf8>";
    return status;
}
- (int)rg:(NSArray<NSString *> *)arguments output:(NSString **)output errors:(NSString **)errors {
    return [self run:@[[@[@"rg"] arrayByAddingObjectsFromArray:arguments]] directory:self.tree
         environment:self.environment input:nil output:output errors:errors];
}
static NSString *sortedLines(NSString *text) {
    NSMutableArray *lines = [[text componentsSeparatedByString:@"\n"] mutableCopy];
    [lines removeObject:@""];
    return [[lines sortedArrayUsingSelector:@selector(compare:)] componentsJoinedByString:@","];
}

- (void)testSearchFilesListJsonGlobAndExitCodes {
    NSString *out, *err;
    XCTAssertEqual(([self rg:@[@"--version"] output:&out errors:&err]), 0, @"%@", err);
    XCTAssertTrue([out hasPrefix:@"ripgrep 15."], @"%@", out);

    // No path and a closed stdin: the working directory, .gitignore honored.
    XCTAssertEqual(([self rg:@[@"-n", @"needle"] output:&out errors:&err]), 0, @"%@", err);
    XCTAssertEqualObjects(sortedLines(out), @"a.txt:1:one needle,sub/b.txt:1:two needle,sub/b.txt:2:needle again");
    XCTAssertFalse([out containsString:@"\x1b["], @"a process-API child is not a terminal: %@", out);

    XCTAssertEqual(([self rg:@[@"-l", @"needle"] output:&out errors:&err]), 0, @"%@", err);
    XCTAssertEqualObjects(sortedLines(out), @"a.txt,sub/b.txt");

    // Glob tool shape: --files with globs, sorted by path.
    XCTAssertEqual(([self rg:@[@"--files", @"--sort", @"path"] output:&out errors:&err]), 0, @"%@", err);
    XCTAssertEqualObjects(out, @"a.txt\nc.txt\nsub/b.txt\n");
    XCTAssertEqual(([self rg:@[@"--files", @"-g", @"*.txt", @"-g", @"!c.txt", @"--hidden", @"."] output:&out errors:&err]), 0, @"%@", err);
    XCTAssertEqualObjects(sortedLines(out), @"./a.txt,./sub/b.txt");
    XCTAssertEqual(([self rg:@[@"--files", @"--no-ignore", @"--sort", @"path", @"ignored"] output:&out errors:&err]), 0, @"%@", err);
    XCTAssertEqualObjects(out, @"ignored/d.txt\n");

    XCTAssertEqual(([self rg:@[@"--json", @"needle", @"a.txt"] output:&out errors:&err]), 0, @"%@", err);
    XCTAssertTrue([out containsString:@"\"type\":\"match\""] && [out containsString:@"\"text\":\"one needle\\n\""], @"%@", out);
    XCTAssertTrue([out containsString:@"\"type\":\"summary\""], @"%@", out);

    XCTAssertEqual(([self rg:@[@"-c", @"needle", @"sub/b.txt"] output:&out errors:&err]), 0, @"%@", err);
    XCTAssertEqualObjects(out, @"2\n");
    XCTAssertEqual(([self rg:@[@"zzz-nothing"] output:&out errors:&err]), 1);
    XCTAssertEqualObjects(out, @"");
    XCTAssertEqual(([self rg:@[@"("] output:&out errors:&err]), 2);
    XCTAssertTrue([err containsString:@"regex parse error"], @"%@", err);
    XCTAssertEqual(([self rg:@[@"needle", @"missing.txt"] output:&out errors:&err]), 2);
    XCTAssertTrue([err hasPrefix:@"rg: missing.txt:"], @"%@", err);
    // The failed run's error flag does not stick to the next run.
    XCTAssertEqual(([self rg:@[@"-q", @"needle", @"a.txt"] output:&out errors:&err]), 0, @"%@", err);
    XCTAssertEqual(([self rg:@[@"--help"] output:&out errors:&err]), 0, @"%@", err);
    XCTAssertTrue([out containsString:@"USAGE:"], @"%@", [out substringToIndex:MIN(out.length, 200)]);
}

- (void)testEnvironmentStdinAndParallelWorkers {
    NSString *out, *err;
    // getenv is the job's: a config file named by RIPGREP_CONFIG_PATH.
    [self write:@"--ignore-case\n" to:@"rgrc"];
    NSMutableDictionary *environment = [self.environment mutableCopy];
    environment[@"RIPGREP_CONFIG_PATH"] = [self.tree stringByAppendingPathComponent:@"rgrc"];
    XCTAssertEqual(([self run:@[@[@"rg", @"-c", @"NEEDLE", @"a.txt"]] directory:self.tree environment:environment
                       input:nil output:&out errors:&err]), 0, @"%@", err);
    XCTAssertEqualObjects(out, @"1\n");
    XCTAssertEqual(([self rg:@[@"-c", @"NEEDLE", @"a.txt"] output:&out errors:&err]), 1, @"%@", out);

    // Piped stdin; then -m1 stops early, and the next run must not see the
    // leftover input buffered by the previous one.
    NSData *input = [@"x1\ny\nx2\n" dataUsingEncoding:NSUTF8StringEncoding];
    XCTAssertEqual(([self run:@[@[@"rg", @"x"]] directory:self.tree environment:self.environment
                       input:input output:&out errors:&err]), 0, @"%@", err);
    XCTAssertEqualObjects(out, @"x1\nx2\n");
    XCTAssertEqual(([self run:@[@[@"rg", @"-m1", @"x"]] directory:self.tree environment:self.environment
                       input:input output:&out errors:&err]), 0, @"%@", err);
    XCTAssertEqualObjects(out, @"x1\n");
    XCTAssertEqual(([self run:@[@[@"rg", @"-c", @"."]] directory:self.tree environment:self.environment
                       input:[@"z\n" dataUsingEncoding:NSUTF8StringEncoding] output:&out errors:&err]), 0, @"%@", err);
    XCTAssertEqualObjects(out, @"1\n");

    // Many files across directories: ripgrep's worker threads resolve the
    // relative paths in the job's directory, not the app's.
    for (int d = 0; d < 8; d++)
        for (int f = 0; f < 25; f++)
            [self write:[NSString stringWithFormat:@"line\nworker-needle %d %d\n", d, f]
                     to:[NSString stringWithFormat:@"many/d%d/f%d.txt", d, f]];
    XCTAssertEqual(([self rg:@[@"-j4", @"-c", @"worker-needle", @"many"] output:&out errors:&err]), 0, @"%@", err);
    XCTAssertEqual([out componentsSeparatedByString:@"\n"].count, 201u, @"%@ %@", out, err);
    XCTAssertEqualObjects(err, @"");
}

- (void)testConcurrentAndBackToBackRunsStayIndependent {
    // Claude Code runs Grep and Glob calls in parallel: each child gets its
    // own streams, directory and argv even though native runs take turns.
    NSMutableArray<NSString *> *trees = [NSMutableArray array];
    for (int i = 0; i < 6; i++) {
        NSString *relative = [NSString stringWithFormat:@"t%d", i];
        for (int j = 0; j <= i; j++) [self write:[NSString stringWithFormat:@"tree-%d hit\n", i] to:[relative stringByAppendingFormat:@"/f%d.txt", j]];
        [trees addObject:[self.tree stringByAppendingPathComponent:relative]];
    }
    NSMutableArray *results = [NSMutableArray array];
    for (int i = 0; i < 6; i++) [results addObject:NSNull.null];
    dispatch_apply(6, dispatch_get_global_queue(0, 0), ^(size_t i) {
        NSString *out, *err;
        NSArray *argv = i % 2 ? @[@"rg", @"--files", @"--sort", @"path"] : @[@"rg", @"-c", [NSString stringWithFormat:@"tree-%zu", i]];
        int status = [self run:@[argv] directory:trees[i] environment:self.environment input:nil output:&out errors:&err];
        @synchronized (results) { results[i] = @[@(status), out ?: @"", err ?: @""]; }
    });
    for (int i = 0; i < 6; i++) {
        NSArray *r = results[i];
        XCTAssertEqualObjects(r[0], @0, @"%d: %@", i, r[2]);
        NSMutableArray *expected = [NSMutableArray array];
        for (int j = 0; j <= i; j++) [expected addObject:i % 2 ? [NSString stringWithFormat:@"f%d.txt", j] : [NSString stringWithFormat:@"f%d.txt:1", j]];
        XCTAssertEqualObjects(sortedLines(r[1]), [[expected sortedArrayUsingSelector:@selector(compare:)] componentsJoinedByString:@","], @"%d", i);
    }
    // Back to back, 20 times: no state carries over.
    for (int i = 0; i < 20; i++) {
        NSString *out, *err;
        int status = [self rg:@[@"-c", i % 2 ? @"needle" : @"zzz-nothing", @"a.txt"] output:&out errors:&err];
        XCTAssertEqual(status, i % 2 ? 0 : 1, @"run %d: %@", i, err);
        XCTAssertEqualObjects(out, i % 2 ? @"1\n" : @"", @"run %d", i);
    }
}

- (void)testPipelineOfTwoRipgrepsAndCancel {
    // The producer fills the pipe while the consumer waits for the runtime;
    // the consumer falls back to the wasm build instead of deadlocking.
    NSMutableString *big = [NSMutableString string];
    for (int i = 0; i < 40000; i++) [big appendFormat:@"row %d of the big file\n", i];
    [self write:big to:@"big.txt"];
    NSString *out, *err;
    int status = [self run:@[@[@"rg", @"-N", @"row", @"big.txt"], @[@"rg", @"-c", @"big"]] directory:self.tree
               environment:self.environment input:nil output:&out errors:&err];
    XCTAssertEqual(status, 0, @"%@", err);
    XCTAssertEqualObjects(out, @"40000\n");

    // Ctrl-C while rg waits on stdin that never ends; the next run works.
    const char *argv[] = {"rg", "x", NULL};
    const char *envp[] = {"PATH=/usr/bin:/bin", NULL};
    BerrryProcess process;
    XCTAssertEqual(berrry_process_start(2, argv, envp, self.tree.fileSystemRepresentation, &process), 0);
    usleep(300 * 1000);
    XCTAssertEqual(berrry_process_cancel(process.id), 0);
    __block NSData *drained;
    int outFd = process.output_fd, errFd = process.error_fd;
    dispatch_group_t group = dispatch_group_create();
    dispatch_group_async(group, dispatch_get_global_queue(0, 0), ^{ drained = drain(outFd); drain(errFd); });
    XCTAssertEqual(dispatch_group_wait(group, dispatch_time(DISPATCH_TIME_NOW, 20 * NSEC_PER_SEC)), 0, @"cancel did not end rg");
    status = -1;
    XCTAssertEqual(berrry_process_wait(process.id, &status), 0);
    close(process.input_fd);
    XCTAssertEqual(status, 130);
    XCTAssertEqual(([self rg:@[@"-c", @"needle", @"a.txt"] output:&out errors:&err]), 0, @"%@", err);
    XCTAssertEqualObjects(out, @"1\n");
}

- (void)testTypedInTerminalIsATerminal {
    // Typed in the Berrry terminal, stdin/stdout are the human terminal: rg
    // searches the directory (not stdin) and prints headings with color.
    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:self.tree];
    [self read:terminal until:@"\r\n$ " timeout:5];
    [self send:@"export TERM=xterm-256color\r" terminal:terminal];
    [self read:terminal until:@"\r\n$ " timeout:5];
    [self send:@"rg needle\r" terminal:terminal];
    NSString *output = [self read:terminal until:@"\r\n$ " timeout:60];
    XCTAssertTrue([output containsString:@"\x1b[35m"], @"colored path expected: %@", output);
    NSString *plain = [output stringByReplacingOccurrencesOfString:@"\x1b\\[[0-9;]*m" withString:@""
                                                           options:NSRegularExpressionSearch range:NSMakeRange(0, output.length)];
    XCTAssertTrue([plain containsString:@"sub/b.txt\r\n1:two needle"], @"%@", plain);
    [self send:@"rg -l needle | sort\r" terminal:terminal];
    output = [self read:terminal until:@"\r\n$ " timeout:60];
    XCTAssertTrue([output containsString:@"a.txt\r\nsub/b.txt\r\n"], @"%@", output);
    XCTAssertFalse([output containsString:@"\x1b[3"], @"piped output has no color: %@", output);
    [terminal stop]; close(terminal.clientFD);
}

- (void)send:(NSString *)text terminal:(BerrryTerminalSession *)terminal {
    NSData *data = [text dataUsingEncoding:NSUTF8StringEncoding];
    write(terminal.clientFD, data.bytes, data.length);
}
- (NSString *)read:(BerrryTerminalSession *)terminal until:(NSString *)needle timeout:(NSTimeInterval)timeout {
    NSMutableData *data = [NSMutableData data];
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:timeout];
    NSString *text = @"";
    do {
        [terminal pump];
        char bytes[4096]; ssize_t count;
        while ((count = read(terminal.clientFD, bytes, sizeof bytes)) > 0) [data appendBytes:bytes length:count];
        text = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] ?: @"";
        text = [text stringByReplacingOccurrencesOfString:@BERRRY_TERMINAL_PROMPT_RESET withString:@""
                                                  options:NSLiteralSearch range:NSMakeRange(0, text.length)];
        if ([text containsString:needle]) return text;
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.02]];
    } while (deadline.timeIntervalSinceNow > 0);
    XCTFail(@"timed out waiting for %@ in %@", needle, text);
    return text;
}

#if BERRRY_CLAUDE_HOST
// Claude Code resolves rg like this stand-in: USE_BUILTIN_RIPGREP=0, then
// Bun.which('rg') over PATH, then spawn of the path it found.
- (void)testClaudeHostFindsAndSpawnsNativeRipgrep {
    NSString *script = [self.tree stringByAppendingPathComponent:@"probe-cli.js"];
    NSString *body = @"// @bun @bytecode @bun-cjs\n(function(exports, require, module, __filename, __dirname) {"
        "var cp = require('child_process');"
        "var found = Bun.which('rg');"
        "process.stdout.write('builtin=' + process.env.USE_BUILTIN_RIPGREP + '\\n');"
        "process.stdout.write('which=' + found + '\\n');"
        "var r = cp.spawnSync(found, ['-c', 'needle', 'sub/b.txt'], {encoding: 'utf8'});"
        "process.stdout.write('sync=' + r.status + ':' + r.stdout);"
        // The host stages its cli copy in the cwd; leave it out with a glob.
        "var c = cp.spawn(found, ['--files', '--sort', 'path', '-g', '!claude-host-cli-*'], {stdio: ['ignore', 'pipe', 'pipe']});"
        "var files = '';"
        "c.stdout.on('data', function (d) { files += d; });"
        "c.on('close', function (code) { process.stdout.write('files=' + code + ':' + files.trim().split('\\n').join(',') + '\\n'); process.exit(0); });"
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
    XCTAssertTrue([text containsString:@"builtin=0\n"], @"%@", text);
    NSString *stub = [BerrryCommandStubDirectory() stringByAppendingPathComponent:@"rg"];
    // The host sees the virtual namespace (VirtualPaths.h).
    NSString *which = [NSString stringWithFormat:@"which=%@\n", BerrryVirtualPath(stub)];
    XCTAssertTrue([text containsString:which], @"%@", text);
    XCTAssertTrue([text containsString:@"sync=0:2\n"], @"%@", text);
    XCTAssertTrue([text containsString:@"files=0:a.txt,c.txt,probe-cli.js,sub/b.txt\n"], @"%@", text);
}
#endif
@end
