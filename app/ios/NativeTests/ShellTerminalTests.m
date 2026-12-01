// The terminal's shell on just-bash (BERRRY_TERMINAL_SHELL=just-bash,
// CommandShell.m): shell features across typed lines, host programs owning the
// terminal, Ctrl-C, Codex's `sh -c`, and the startup cost. Every test here
// forces the switch on; the other suites run on whichever the process has.
#import <XCTest/XCTest.h>
#import "../TerminalSession.h"
#import "../CommandShell.h"
#import "../CommandCodex.h"
#import <ios_system/ios_system.h>
#include <unistd.h>

int berrry_terminal_input_probe(int argc, char **argv); // TerminalSessionTests.m

@interface ShellTerminalTests : XCTestCase
@end
@implementation ShellTerminalTests {
    char *_saved;
}
- (void)setUp {
    const char *old = getenv("BERRRY_TERMINAL_SHELL");
    _saved = old ? strdup(old) : NULL;
    setenv("BERRRY_TERMINAL_SHELL", "just-bash", 1);
}
- (void)tearDown {
    if (_saved) { setenv("BERRRY_TERMINAL_SHELL", _saved, 1); free(_saved); _saved = NULL; }
    else unsetenv("BERRRY_TERMINAL_SHELL");
}
- (NSString *)read:(BerrryTerminalSession *)terminal until:(NSString *)needle timeout:(double)seconds {
    NSMutableData *data = [NSMutableData data];
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:seconds];
    NSString *text = @"";
    do {
        [terminal pump];
        char bytes[4096]; ssize_t count;
        while ((count = read(terminal.clientFD, bytes, sizeof(bytes))) > 0) [data appendBytes:bytes length:count];
        text = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] ?: @"";
        NSString *plain = [text stringByReplacingOccurrencesOfString:@BERRRY_TERMINAL_PROMPT_RESET withString:@""];
        if ([plain containsString:needle]) return plain;
        [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.002]];
    } while (deadline.timeIntervalSinceNow > 0);
    XCTFail(@"Missing %@ in %@", needle, text);
    return text;
}
- (NSString *)line:(NSString *)line terminal:(BerrryTerminalSession *)terminal {
    NSData *data = [[line stringByAppendingString:@"\r"] dataUsingEncoding:NSUTF8StringEncoding];
    XCTAssertEqual(write(terminal.clientFD, data.bytes, data.length), (ssize_t)data.length);
    return [self read:terminal until:@"\r\n$ " timeout:20];
}
- (BerrryTerminalSession *)terminal {
    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:NSTemporaryDirectory()];
    XCTAssertNotNil(terminal);
    [self read:terminal until:@"\r\n$ " timeout:5];
    return terminal;
}

- (void)testShellFeaturesAcrossLines {
    BerrryTerminalSession *terminal = [self terminal];
    NSString *out = [self line:@"BERRRY_ONE=x printenv BERRRY_ONE" terminal:terminal];
    XCTAssertTrue([out containsString:@"\r\nx\r\n"], @"%@", out);
    out = [self line:@"printenv BERRRY_ONE" terminal:terminal];   // prefix assignment did not stick
    XCTAssertTrue([out containsString:@"[exit 1]"], @"%@", out);
    [self line:@"export BERRRY_TWO=two; plain=p; greet() { echo \"hi-$1-$plain\"; }" terminal:terminal];
    out = [self line:@"greet there; printenv BERRRY_TWO" terminal:terminal];
    XCTAssertTrue([out containsString:@"\r\nhi-there-p\r\ntwo\r\n"], @"%@", out);
    out = [self line:@"echo $(echo sub)-$((2+3)); if [ -n \"$plain\" ]; then echo yes; else echo no; fi" terminal:terminal];
    XCTAssertTrue([out containsString:@"\r\nsub-5\r\nyes\r\n"], @"%@", out);
    out = [self line:@"for i in 1 2 3; do echo n$i; done | js -e 'print(readStdin().trim().split(\"\\n\").join(\",\"))'" terminal:terminal];
    XCTAssertTrue([out containsString:@"\r\nn1,n2,n3\r\n"], @"%@", out);
    out = [self line:@"false && echo no; true && echo and-ok; false || echo or-ok" terminal:terminal];
    XCTAssertTrue([out containsString:@"\r\nand-ok\r\nor-ok\r\n"], @"%@", out);
    XCTAssertFalse([out containsString:@"\r\nno\r\n"], @"%@", out);

    NSString *directory = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    XCTAssertTrue([NSFileManager.defaultManager createDirectoryAtPath:directory withIntermediateDirectories:YES attributes:nil error:nil]);
    [self line:[NSString stringWithFormat:@"cd '%@'", directory] terminal:terminal];
    out = [self line:@"pwd; echo data > f.txt; echo more >> f.txt; cat < f.txt; wc -l f.txt 2>/dev/null | js -e 'print(\"wc:\"+readStdin().trim().split(/ +/)[0])'" terminal:terminal];
    XCTAssertTrue([out containsString:directory.lastPathComponent], @"%@", out);
    XCTAssertTrue([out containsString:@"\r\ndata\r\nmore\r\nwc:2\r\n"], @"%@", out);
    out = [self line:@"printf 'echo script-$1-$BERRRY_TWO\\nexit 3\\n' > s.sh; bash s.sh arg" terminal:terminal];
    XCTAssertTrue([out containsString:@"\r\nscript-arg-two\r\n"], @"%@", out);
    XCTAssertTrue([out containsString:@"[exit 3]"], @"%@", out);
    out = [self line:@"sh -c 'echo shc-$0' zero" terminal:terminal];
    XCTAssertTrue([out containsString:@"\r\nshc-zero\r\n"], @"%@", out);
    out = [self line:@"unsetenv BERRRY_TWO; setenv BERRRY_THREE 3; js -e 'print(env.BERRRY_TWO === undefined, env.BERRRY_THREE)'" terminal:terminal];
    XCTAssertTrue([out containsString:@"\r\ntrue 3\r\n"], @"%@", out);
    out = [self line:@"nosuchcommand-xyz" terminal:terminal];
    XCTAssertTrue([out containsString:@"[exit 127]"], @"%@", out);
    // Native commands are found by name with PATH gone, as before.
    out = [self line:@"unset PATH; ls f.txt; js -e 'print(env.PATH === undefined)'" terminal:terminal];
    XCTAssertTrue([out containsString:@"\r\nf.txt\r\ntrue\r\n"], @"%@", out);
    // A tab's shell is its own.
    BerrryTerminalSession *other = [self terminal];
    out = [self line:@"type greet >/dev/null 2>&1 && echo leaked || echo separate" terminal:other];
    XCTAssertTrue([out containsString:@"\r\nseparate\r\n"], @"%@", out);
    [other stop]; close(other.clientFD);
    [terminal stop]; close(terminal.clientFD);
    [NSFileManager.defaultManager removeItemAtPath:directory error:nil];
}

- (void)testForegroundProgramOwnsTheTerminal {
    replaceCommand(@"berrry-input", @"berrry_terminal_input_probe", false);
    BerrryTerminalSession *terminal = [self terminal];
    [terminal resizeColumns:104 rows:52];
    NSString *out = [self line:@"BERRRY_V=tty js -e 'print(JSON.stringify(terminalSize()), env.BERRRY_V)'" terminal:terminal];
    XCTAssertTrue([out containsString:@"{\"columns\":104,\"rows\":52} tty"], @"%@", out);
    // A native command reading the terminal: cooked input, echo, EOF.
    NSData *start = [@"berrry-input\r" dataUsingEncoding:NSUTF8StringEncoding];
    write(terminal.clientFD, start.bytes, start.length);
    [self read:terminal until:@"INPUT_READY\r\n" timeout:20];
    write(terminal.clientFD, "y\r", 2);
    out = [self read:terminal until:@"BYTE:0a\r\n" timeout:10];
    XCTAssertTrue([out containsString:@"BYTE:79\r\nBYTE:0a\r\n"], @"%@", out);
    [terminal control:4];
    [self read:terminal until:@"$ " timeout:10]; // as legacy: no newline after an EOF

    // Ctrl-C stops a busy foreground program; the shell lives on.
    NSData *busy = [@"js -e 'print(\"running\"); while(true) {}'\r" dataUsingEncoding:NSUTF8StringEncoding];
    write(terminal.clientFD, busy.bytes, busy.length);
    [self read:terminal until:@"\r\nrunning\r\n" timeout:20];
    [terminal control:3];
    out = [self read:terminal until:@"\r\n$ " timeout:10];
    XCTAssertTrue([out containsString:@"exit 130"], @"%@", out);
    // ... and a loop of builtins that never calls out.
    NSData *loop = [@"i=0; echo looping; while :; do i=$((i+1)); done\r" dataUsingEncoding:NSUTF8StringEncoding];
    write(terminal.clientFD, loop.bytes, loop.length);
    [self read:terminal until:@"\r\nlooping\r\n" timeout:10]; // the line is running
    [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.3]];
    [terminal control:3];
    out = [self read:terminal until:@"\r\n$ " timeout:10];
    XCTAssertTrue([out containsString:@"exit 130"], @"%@", out);
    out = [self line:@"echo recovered-$((i > 0))" terminal:terminal];
    XCTAssertTrue([out containsString:@"\r\nrecovered-1\r\n"], @"%@", out);
    // Background jobs.
    out = [self line:@"(sleep 0.2; echo bg-done) & wait; echo after-wait" terminal:terminal];
    XCTAssertTrue([out containsString:@"bg-done\r\n"] && [out containsString:@"after-wait\r\n"], @"%@", out);
    [terminal stop]; close(terminal.clientFD);
}

// Codex's shell tool: `sh -c SCRIPT` runs on the same shell.
- (void)testShellScriptForAgents {
    NSError *error;
    BerrryCommandJob *job = BerrryStartShellScript(@"X=1; f() { echo \"f$1$X\"; }; f a | js -e 'print(readStdin().trim().toUpperCase())'; echo $(echo b) >&2; exit 4",
        NSTemporaryDirectory(), @{}, 80, 24, &error);
    XCTAssertNotNil(job, @"%@", error);
    NSMutableData *output = [NSMutableData data], *errors = [NSMutableData data];
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:30];
    while (!job.finished && deadline.timeIntervalSinceNow > 0) {
        [output appendData:job.readOutput]; [errors appendData:job.readError];
        [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
    }
    [output appendData:job.readOutput]; [errors appendData:job.readError];
    NSString *text = [[NSString alloc] initWithData:output encoding:NSUTF8StringEncoding];
    NSString *errorText = [[NSString alloc] initWithData:errors encoding:NSUTF8StringEncoding];
    XCTAssertEqual(job.exitStatus, 4);
    XCTAssertEqualObjects(text, @"FA1\n");
    XCTAssertEqualObjects(errorText, @"b\n");
    // The script's last directory comes back, virtual (as legacy).
    job = BerrryStartShellScript(@"cd /home/berrry && pwd", NSTemporaryDirectory(), @{}, 80, 24, &error);
    XCTAssertNotNil(job, @"%@", error);
    [output setLength:0]; [errors setLength:0];
    deadline = [NSDate dateWithTimeIntervalSinceNow:30];
    while (!job.finished && deadline.timeIntervalSinceNow > 0) {
        [output appendData:job.readOutput]; [errors appendData:job.readError];
        [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
    }
    [output appendData:job.readOutput]; [errors appendData:job.readError];
    text = [[NSString alloc] initWithData:output encoding:NSUTF8StringEncoding];
    errorText = [[NSString alloc] initWithData:errors encoding:NSUTF8StringEncoding];
    XCTAssertEqual(job.exitStatus, 0, @"%@ %@", text, errorText);
    XCTAssertEqualObjects(text, @"/home/berrry\n", @"%@", errorText);
    XCTAssertEqualObjects(job.workingDirectory, @"/home/berrry", @"%@ %@", text, errorText);
}

// Not a pass/fail: the numbers for docs/ios-berrry-os.md.
- (void)testShellStartupBench {
    BerrryTerminalSession *terminal = [self terminal];
    double started = CFAbsoluteTimeGetCurrent();
    [self line:@"echo first" terminal:terminal];
    double first = (CFAbsoluteTimeGetCurrent() - started) * 1000;
    NSMutableArray<NSNumber *> *builtin = [NSMutableArray array], *native = [NSMutableArray array];
    for (int i = 0; i < 8; i++) {
        double t = CFAbsoluteTimeGetCurrent();
        [self line:@"echo ok" terminal:terminal];
        [builtin addObject:@((CFAbsoluteTimeGetCurrent() - t) * 1000)];
        t = CFAbsoluteTimeGetCurrent();
        [self line:@"ls /" terminal:terminal];
        [native addObject:@((CFAbsoluteTimeGetCurrent() - t) * 1000)];
    }
    NSArray *b = [builtin sortedArrayUsingSelector:@selector(compare:)], *n = [native sortedArrayUsingSelector:@selector(compare:)];
    NSLog(@"SHELLBENCH shell-ready=%.0fms first-line=%.0fms echo-median=%.1fms native-ls-median=%.1fms",
          BerrryShellStartupMilliseconds(), first, [b[4] doubleValue], [n[4] doubleValue]);
    [terminal stop]; close(terminal.clientFD);
}
@end
