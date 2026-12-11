#include <sys/stat.h>
#import <XCTest/XCTest.h>
#import "../TerminalSession.h"
#import "TerminalScreen.h"
#import "../CommandFx.h"
#import "../CommandMixed.h"
#import "../CommandShell.h"
#import "../Runtime.h"
#import <UIKit/UIKit.h>
#include <unistd.h>
#import <ios_system/ios_system.h>

__attribute__((visibility("default"), used))
int berrry_terminal_input_probe(int argc, char **argv) {
    fputs("INPUT_READY\n", ios_stdout()); fflush(ios_stdout());
    int byte;
    while ((byte = fgetc(ios_stdin())) != EOF) {
        fprintf(ios_stdout(), "BYTE:%02x\n", byte); fflush(ios_stdout());
    }
    return 0;
}

__attribute__((visibility("default"), used))
int berrry_terminal_count_probe(int argc, char **argv) {
    fputs("COUNT_READY\n", ios_stdout()); fflush(ios_stdout());
    size_t count = 0; int byte;
    while ((byte = fgetc(ios_stdin())) != EOF) count++;
    fprintf(ios_stdout(), "COUNT:%zu\n", count); fflush(ios_stdout());
    return 0;
}

__attribute__((visibility("default"), used))
int berrry_terminal_dirty_modes_probe(int argc, char **argv) {
    fputs("\x1b[?1049h\x1b[?25l\x1b[?2004h\x1b]unfinished", ios_stdout()); fflush(ios_stdout());
    return 7;
}

__attribute__((visibility("default"), used))
int berrry_terminal_query_probe(int argc, char **argv) {
    fputs("QUERY_READY\n\x1b[6n", ios_stdout()); fflush(ios_stdout());
    char bytes[6];
    size_t count = fread(bytes, 1, sizeof(bytes), ios_stdin());
    if (count != sizeof(bytes) || memcmp(bytes, "\x1b[4;9R", sizeof(bytes))) return 9;
    fputs("QUERY_REPLY_OK\n", ios_stdout()); fflush(ios_stdout());
    return 0;
}

@interface TerminalSessionTests : XCTestCase
@end
@implementation TerminalSessionTests
- (void)testStructuredLaunchRejectsPartialInputAndRecovers {
    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:NSTemporaryDirectory()];
    [self read:terminal until:@"\r\n$ "];
    unsigned char partial = 0xf0;
    XCTAssertTrue([terminal enqueueInput:[NSData dataWithBytes:&partial length:1]]); [terminal pump];
    XCTAssertFalse(([terminal executeArguments:@[@"echo",@"blocked"]]));
    [terminal control:3]; [self read:terminal until:@"\r\n$ "];
    [self send:@"\x1b[" terminal:terminal]; [terminal pump];
    XCTAssertFalse(([terminal executeArguments:@[@"echo",@"blocked"]]));
    [self send:@"3~" terminal:terminal]; [terminal pump];
    XCTAssertTrue(([terminal executeArguments:@[@"echo",@"recovered"]]));
    XCTAssertTrue([[self read:terminal until:@"\r\n$ "] containsString:@"recovered"]);
    [terminal stop]; close(terminal.clientFD);
}

- (void)testStructuredArgumentsPreservePromptBytes {
    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:NSTemporaryDirectory()];
    [self read:terminal until:@"\r\n$ "];
    NSString *prompt = @"--yolo\n'quotes' $HOME; echo nope\r\x1b[2J";
    XCTAssertTrue(([terminal executeArguments:@[@"js", @"-e", @"print(JSON.stringify(args[0]));", prompt]]));
    XCTAssertFalse(([terminal executeArguments:@[@"echo", @"must not replace running job"]]));
    NSString *output = [self read:terminal until:@"\r\n$ "];
    XCTAssertTrue([output containsString:@"--yolo\\n'quotes' $HOME; echo nope\\r\\u001b[2J"], @"%@", output);
    XCTAssertFalse([output containsString:@"\x1b[2J"]);
    XCTAssertTrue(([terminal executeArguments:@[@"fx", @"--version"]]));
    XCTAssertTrue([[self read:terminal until:@"\r\n$ "] containsString:@"0.0.20"]);
    [terminal stop]; close(terminal.clientFD);
}

- (void)testTerminalReplyBypassesLineEditingAndRequiresRunningJob {
    replaceCommand(@"berrry-query", @"berrry_terminal_query_probe", false);
    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:NSTemporaryDirectory()];
    [self read:terminal until:@"\r\n$ "];
    NSData *reply = [@"\x1b[4;9R" dataUsingEncoding:NSUTF8StringEncoding];
    XCTAssertFalse([terminal enqueueReply:reply]);
    [self send:@"berrry-query\n" terminal:terminal];
    [self read:terminal until:@"\x1b[6n"];
    XCTAssertTrue([terminal enqueueReply:reply]);
    NSString *output = [self read:terminal until:@"\r\n$ "];
    XCTAssertTrue([output containsString:@"QUERY_REPLY_OK"]);
    XCTAssertFalse([output containsString:@"exit 9"]);
    XCTAssertFalse([terminal enqueueReply:reply]);
    [terminal stop]; close(terminal.clientFD);
}

- (void)testPromptModesRestoredAfterUncleanCommandExit {
    replaceCommand(@"berrry-dirty-modes", @"berrry_terminal_dirty_modes_probe", false);
    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:NSTemporaryDirectory()];
    [self read:terminal until:@"\r\n$ "];
    [self send:@"berrry-dirty-modes\n" terminal:terminal];
    NSString *output = [self read:terminal until:@"[exit 7]\r\n$ "];
    NSRange reset = [output rangeOfString:@BERRRY_TERMINAL_PROMPT_RESET];
    XCTAssertNotEqual(reset.location, NSNotFound);
    XCTAssertTrue([output rangeOfString:@"unfinished"].location < reset.location);
    XCTAssertTrue(reset.location < [output rangeOfString:@"[exit 7]"].location);
    [self send:@"echo prompt-recovered\n" terminal:terminal];
    XCTAssertTrue([[self read:terminal until:@"\r\n$ "] containsString:@"prompt-recovered\r\n"]);
    [terminal stop]; close(terminal.clientFD);
}

- (void)testBracketedPasteReachesCommandWithoutLocalEditing {
    replaceCommand(@"berrry-input", @"berrry_terminal_input_probe", false);
    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:NSTemporaryDirectory()];
    [self read:terminal until:@"\r\n$ "];
    [self send:@"berrry-input\r" terminal:terminal];
    [self read:terminal until:@"INPUT_READY\r\n"];
    NSData *framed = [@"\x1b[200~A\r\n\003\004B\x1b[201~" dataUsingEncoding:NSUTF8StringEncoding];
    XCTAssertTrue([terminal enqueuePaste:framed]);
    XCTAssertTrue([terminal enqueueInput:[@"\n" dataUsingEncoding:NSUTF8StringEncoding]]);
    [terminal control:4];
    NSString *output = [self read:terminal until:@"\r\n$ "];
    NSMutableString *expected = [NSMutableString new];
    const uint8_t *bytes = framed.bytes;
    for (NSUInteger i=0;i<framed.length;i++) [expected appendFormat:@"BYTE:%02x\r\n", bytes[i]];
    [expected appendString:@"BYTE:0a\r\n"];
    XCTAssertTrue([output containsString:expected], @"%@", output);
    XCTAssertFalse([output containsString:@"exit 130"]);
    [terminal stop]; close(terminal.clientFD);
}

- (void)testQueuedPasteBackpressureOrderingAndCancellation {
    replaceCommand(@"berrry-count", @"berrry_terminal_count_probe", false);
    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:NSTemporaryDirectory()];
    [self read:terminal until:@"\r\n$ "];
    XCTAssertTrue([terminal enqueueInput:[@"berrry-count\n" dataUsingEncoding:NSUTF8StringEncoding]]);
    [self read:terminal until:@"COUNT_READY\r\n"];
    NSMutableData *paste = [NSMutableData new];
    for (int i=0;i<8192;i++) [paste appendData:[@"abcdefghijklmnopqrstuvwxyz0123456789\n" dataUsingEncoding:NSUTF8StringEncoding]];
    XCTAssertTrue([terminal enqueueInput:paste]);
    [terminal control:4]; // EOF must follow every pasted byte, even across ticks.
    NSString *output = [self read:terminal until:@"\r\n$ "];
    XCTAssertTrue(([output containsString:[NSString stringWithFormat:@"COUNT:%lu\r\n", (unsigned long)paste.length]]));
    XCTAssertFalse([terminal enqueueInput:[NSMutableData dataWithLength:4*1024*1024+1]]);
    [self read:terminal until:@"write rejected"];
    XCTAssertTrue([terminal enqueueInput:[@"echo should-not-run\n" dataUsingEncoding:NSUTF8StringEncoding]]);
    [terminal control:3];
    output = [self read:terminal until:@"\r\n$ "];
    XCTAssertFalse([output containsString:@"should-not-run"]);
    XCTAssertTrue([terminal enqueueInput:[@"echo queue-recovered\n" dataUsingEncoding:NSUTF8StringEncoding]]);
    XCTAssertTrue([[self read:terminal until:@"\r\n$ "] containsString:@"\r\nqueue-recovered\r\n"]);
    [terminal stop]; close(terminal.clientFD);
    XCTAssertFalse([terminal enqueueInput:[NSData data]]);
}

- (void)testRunningCommandCanonicalInputEchoEditingAndEOF {
    replaceCommand(@"berrry-input", @"berrry_terminal_input_probe", false);
    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:NSTemporaryDirectory()];
    XCTAssertNotNil(terminal); if (!terminal) return;
    [self read:terminal until:@"\r\n$ "];
    [self send:@"berrry-input\r\n" terminal:terminal];
    NSString *started = [self read:terminal until:@"INPUT_READY\r\n"];
    XCTAssertFalse([started containsString:@"BYTE:"], @"CRLF must not submit an extra empty input line");
    [self send:@"y\177n" terminal:terminal];
    NSString *echo = [self read:terminal until:@"y\b \bn"];
    XCTAssertFalse([echo containsString:@"BYTE:"]);
    [self send:@"\r\n" terminal:terminal];
    NSString *output = [self read:terminal until:@"BYTE:0a\r\n"];
    XCTAssertTrue([output containsString:@"BYTE:6e\r\nBYTE:0a\r\n"], @"%@", output);
    XCTAssertFalse([output containsString:@"BYTE:79"]);
    [self send:@"A😀é\177\177\t\177B\033[A" terminal:terminal];
    [self read:terminal until:@"B"];
    [terminal control:4]; // Send pending text without newline, keeping stdin open.
    output = [self read:terminal until:@"BYTE:42\r\n"];
    XCTAssertTrue([output containsString:@"BYTE:41\r\nBYTE:42\r\n"], @"%@", output);
    XCTAssertFalse([output containsString:@"$ "]);
    [self send:@"discard\025z\r" terminal:terminal];
    output = [self read:terminal until:@"BYTE:0a\r\n"];
    XCTAssertTrue([output containsString:@"BYTE:7a\r\nBYTE:0a\r\n"], @"%@", output);
    [terminal control:4]; // Empty Ctrl-D now delivers EOF.
    [self read:terminal until:@"$ "];
    [self send:@"js -e 'print(\"LIMIT_READY\"); print(\"LENGTH:\"+readStdin().length)'\r" terminal:terminal];
    [self read:terminal until:@"\r\nLIMIT_READY\r\n"];
    // An over-limit UTF-8 character must be rejected whole, leaving Backspace
    // able to erase the preceding complete character rather than a partial byte.
    NSString *large = [[@"" stringByPaddingToLength:4094 withString:@"x" startingAtIndex:0] stringByAppendingString:@"😀\177z\r"];
    [self send:large terminal:terminal];
    for (int i = 0; i < 3; ++i) [terminal pump];
    [terminal control:4];
    output = [self read:terminal until:@"\r\n$ "];
    XCTAssertTrue([output containsString:@"LENGTH:4095\r\n"], @"%@", output);
    [self send:@"echo recovered\r" terminal:terminal];
    XCTAssertTrue([[self read:terminal until:@"\r\n$ "] containsString:@"\r\nrecovered\r\n"]);
    [terminal stop]; close(terminal.clientFD);
}
- (void)testFxTerminalArguments {
    NSArray *arguments; NSError *error;
    XCTAssertTrue(BerrryParseFxCommand(@"  'fx' ask --no-save 'literal $HOME | x' \"two words\" '' escaped\\ space", &arguments, &error));
    XCTAssertEqualObjects(arguments, (@[@"fx", @"ask", @"--no-save", @"literal $HOME | x", @"two words", @"", @"escaped space"]));
    for (NSString *command in @[@"fx ask 'unfinished", @"fx ask trailing\\", @"fx ask $HOME", @"fx ask hi | cat", @"fx --version; echo nope", @"fx ask \"$HOME\""]) {
        error = nil;
        XCTAssertTrue(BerrryParseFxCommand(command, &arguments, &error));
        XCTAssertNil(arguments); XCTAssertNotNil(error);
    }
    XCTAssertFalse(BerrryParseFxCommand(@"echo $HOME | cat", &arguments, &error));
    XCTAssertFalse(BerrryParseFxCommand(@"fx-other --version", &arguments, &error));
}
- (void)testMixedPipelineParsing {
    NSArray *stages; NSError *error;
    XCTAssertTrue(BerrryParseMixedPipeline(@"cat notes.txt | fx ask -- 'sum | up' |head -n 2", &stages, &error));
    XCTAssertEqualObjects(stages, (@[@[@"cat", @"notes.txt"], @[@"fx", @"ask", @"--", @"sum | up"], @[@"head", @"-n", @"2"]]));
    XCTAssertTrue(BerrryParseMixedPipeline(@"echo hi | js -e 'print(1)'", &stages, &error));
    XCTAssertEqual(stages.count, 2u);
    for (NSString *command in @[@"fx --version |", @"fx --version || cat", @"fx --version | cat > out", @"echo $HOME | fx ask", @"fx --version | cat; echo", @"fx --version | cat 'open"]) {
        error = nil;
        XCTAssertTrue(BerrryParseMixedPipeline(command, &stages, &error), @"%@", command);
        XCTAssertNil(stages); XCTAssertNotNil(error, @"%@", command);
    }
    // Not ours: the existing ios_system and direct paths keep these.
    XCTAssertFalse(BerrryParseMixedPipeline(@"echo hi | cat", &stages, &error));
    XCTAssertFalse(BerrryParseMixedPipeline(@"fx --version", &stages, &error));
    XCTAssertFalse(BerrryParseMixedPipeline(@"echo 'fx | js'", &stages, &error));
    XCTAssertFalse(BerrryParseMixedPipeline(@"fx ask 'open | cat", &stages, &error)); // quoted: Fx's parser reports it
    XCTAssertTrue(BerrryPipelineNeedsMixed(@[@[@"fx", @"--version"], @[@"cat"]]));
    XCTAssertFalse(BerrryPipelineNeedsMixed(@[@[@"cat"], @[@"wc"]]));
    XCTAssertFalse(BerrryPipelineNeedsMixed(@[@[@"js", @"-e", @"1"]]));
}
- (void)testCommandListParsing {
    NSArray<NSDictionary *> *items; NSError *error;
    XCTAssertTrue(BerrryParseCommandList(@"cd /tmp && fx --version > 'v 1.txt'; js -e 1 2>&1 || echo no", &items, &error));
    XCTAssertEqual(items.count, 4u);
    XCTAssertEqualObjects(items[1][@"op"], @"&&");
    XCTAssertEqualObjects(items[1][@"stages"], (@[@[@"fx", @"--version"]]));
    XCTAssertEqualObjects(items[1][@"redirects"][0][1], @"v 1.txt");
    XCTAssertEqualObjects(items[2][@"redirects"][0][0], @"2>&1");
    XCTAssertEqualObjects(items[3][@"op"], @"||");
    XCTAssertTrue(BerrryParseCommandList(@"cat < in | fx ask x | head -n 2 >> out", &items, &error));
    XCTAssertEqual([items[0][@"stages"] count], 3u);
    XCTAssertTrue(BerrryParseCommandList(@"js -e 1;", &items, &error));
    XCTAssertEqual(items.count, 1u);
    // An argument that is just "2" stays a word unless it touches the >.
    XCTAssertTrue(BerrryParseCommandList(@"js -e 1 2 > out", &items, &error));
    XCTAssertEqualObjects(items[0][@"stages"], (@[@[@"js", @"-e", @"1", @"2"]]));
    XCTAssertEqualObjects(items[0][@"redirects"][0][0], @">");
    // 1> is plain >; 0< is plain <.
    XCTAssertTrue(BerrryParseCommandList(@"js -e 1 1>out 0<in", &items, &error));
    XCTAssertEqualObjects(items[0][@"stages"], (@[@[@"js", @"-e", @"1"]]));
    XCTAssertEqualObjects(items[0][@"redirects"][0][0], @">");
    XCTAssertEqualObjects(items[0][@"redirects"][1][0], @"<");
    for (NSString *command in @[@"fx --version &", @"(fx --version)", @"fx --version && ", @"&& fx --version",
                                @"fx --version >", @"fx --version | cat <in", @"fx --version > out | cat",
                                @"fx --version 2>&1 | cat", @"js -e 1 << EOF", @"js -e 1 > $HOME/x", @"js -e 1 ;; echo",
                                @"fx --version | ; echo", @"js -e 1 &> out",
                                @"js -e 1 2>&10", @"js -e 1 3>out", @"js -e 1 1>&2", @"js -e 1 5<in"]) {
        error = nil; items = @[];
        XCTAssertTrue(BerrryParseCommandList(command, &items, &error), @"%@", command);
        XCTAssertNil(items, @"%@", command); XCTAssertNotNil(error, @"%@", command);
    }
    // Not ours: plain pipelines, native-only lists and quoted operators.
    XCTAssertFalse(BerrryParseCommandList(@"fx --version | cat", &items, &error));
    XCTAssertFalse(BerrryParseCommandList(@"fx --version", &items, &error));
    XCTAssertFalse(BerrryParseCommandList(@"echo a && echo b > out", &items, &error));
    XCTAssertFalse(BerrryParseCommandList(@"fx ask 'a; b > c'", &items, &error));
    XCTAssertFalse(BerrryParseCommandList(@"echo fx; echo js", &items, &error));
}
- (void)testFxAndJSRunInsideCommandLists {
    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:NSTemporaryDirectory()];
    XCTAssertNotNil(terminal); if (!terminal) return;
    NSString *directory = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    XCTAssertTrue([NSFileManager.defaultManager createDirectoryAtPath:directory withIntermediateDirectories:YES attributes:nil error:nil]);
    [self read:terminal until:@"\r\n$ "];
    // cd carries into the next command; > writes relative to it.
    [self send:[NSString stringWithFormat:@"cd %@ && fx --version > v.txt && cat v.txt\r", directory] terminal:terminal];
    NSString *output = [self read:terminal until:@"\r\n$ "];
    XCTAssertTrue([output containsString:@"0.0.20"], @"%@", output);
    XCTAssertFalse([output containsString:@"[exit "], @"%@", output);
    NSString *version = [NSString stringWithContentsOfFile:[directory stringByAppendingPathComponent:@"v.txt"] encoding:NSUTF8StringEncoding error:nil];
    XCTAssertTrue([version containsString:@"0.0.20"], @"%@", version);
    // ... and into the terminal afterwards.
    [self send:@"pwd\r" terminal:terminal];
    output = [self read:terminal until:@"\r\n$ "];
    XCTAssertTrue([output containsString:directory.lastPathComponent], @"%@", output);
    [self send:@"js -e 'setExitStatus(2)' && echo skipped; echo ran\r" terminal:terminal];
    output = [self read:terminal until:@"\r\n$ "];
    XCTAssertFalse([output containsString:@"\r\nskipped\r\n"], @"%@", output);
    XCTAssertTrue([output containsString:@"\r\nran\r\n"], @"%@", output);
    [self send:@"js -e 'setExitStatus(2)' || echo recovered\r" terminal:terminal];
    output = [self read:terminal until:@"\r\n$ "];
    XCTAssertTrue([output containsString:@"\r\nrecovered\r\n"], @"%@", output);
    XCTAssertFalse([output containsString:@"[exit "], @"%@", output);
    [self send:@"js -e 'setExitStatus(4)' || js -e 'setExitStatus(5)'\r" terminal:terminal];
    XCTAssertTrue([[self read:terminal until:@"\r\n$ "] containsString:@"[exit 5]"]);
    // < feeds a file; >> appends; 2> and 2>&1 route stderr.
    [self send:@"export WHO=berrry; js -e 'print(readStdin().trim() + \" \" + env.WHO)' < v.txt >> v.txt\r" terminal:terminal];
    output = [self read:terminal until:@"\r\n$ "];
    XCTAssertFalse([output containsString:@"[exit "], @"%@", output);
    [self send:@"js -e 'throw new Error(\"warn\")' 2> err.txt; js -e 'print(\"out\"); throw new Error(\"both\")' > both.txt 2>&1\r" terminal:terminal];
    output = [self read:terminal until:@"\r\n$ "];
    XCTAssertFalse([output containsString:@"\r\nwarn\r\n"], @"%@", output);
    XCTAssertFalse([output containsString:@"\r\nboth\r\n"], @"%@", output);
    NSString *(^file)(NSString *) = ^NSString *(NSString *name) {
        return [NSString stringWithContentsOfFile:[directory stringByAppendingPathComponent:name] encoding:NSUTF8StringEncoding error:nil];
    };
    XCTAssertTrue([file(@"v.txt") containsString:@"0.0.20 berrry\n"], @"%@", file(@"v.txt"));
    XCTAssertTrue([file(@"v.txt") hasPrefix:version], @"%@", file(@"v.txt"));
    XCTAssertTrue([file(@"err.txt") containsString:@"warn"], @"%@", file(@"err.txt"));
    // Both streams land in the file; their relative order is not preserved.
    XCTAssertTrue([file(@"both.txt") containsString:@"out\n"], @"%@", file(@"both.txt"));
    XCTAssertTrue([file(@"both.txt") containsString:@"both"], @"%@", file(@"both.txt"));
    // A FIFO with no writer would block open(); it is refused instead.
    XCTAssertEqual(mkfifo([directory stringByAppendingPathComponent:@"pipe"].fileSystemRepresentation, 0600), 0);
    [self send:@"js -e 1 < pipe; echo after-fifo\r" terminal:terminal];
    output = [self read:terminal until:@"\r\n$ "];
    XCTAssertTrue([output containsString:@"only files and devices"], @"%@", output);
    XCTAssertTrue([output containsString:@"\r\nafter-fifo\r\n"], @"%@", output);
    [self send:@"js -e 1 < missing.txt && echo no\r" terminal:terminal];
    output = [self read:terminal until:@"\r\n$ "];
    XCTAssertTrue([output containsString:@"missing.txt: No such file"], @"%@", output);
    XCTAssertTrue([output containsString:@"[exit 1]"], @"%@", output);
    // Ctrl-C stops the whole list, not just the running command.
    [self send:@"cat | js -e 'print(readStdin())'; echo not-reached\r" terminal:terminal];
    [terminal pump];
    [terminal control:3];
    output = [self read:terminal until:@"\r\n$ "];
    XCTAssertTrue([output containsString:@"exit 130"], @"%@", output);
    XCTAssertFalse([output containsString:@"\r\nnot-reached\r\n"], @"%@", output);
    [self send:@"echo after-list\r" terminal:terminal];
    XCTAssertTrue([[self read:terminal until:@"\r\n$ "] containsString:@"\r\nafter-list\r\n"]);
    [terminal stop]; close(terminal.clientFD);
}
- (void)testFxAndJSRunInsideTerminalPipelines {
    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:NSTemporaryDirectory()];
    XCTAssertNotNil(terminal); if (!terminal) return;
    [self read:terminal until:@"\r\n$ "];
    [self send:@"fx --version | cat | cat\r" terminal:terminal];
    NSString *output = [self read:terminal until:@"\r\n$ "];
    XCTAssertTrue([output containsString:@"0.0.20"], @"%@", output);
    XCTAssertFalse([output containsString:@"[exit "], @"%@", output);
    // Native -> JS -> native, with the JS stage calling Fx itself.
    [self send:@"echo piped | js -e 'const r = exec([\"fx\",\"--version\"]); print(readStdin().trim().toUpperCase() + \" \" + r.status)' | cat\r" terminal:terminal];
    output = [self read:terminal until:@"\r\n$ "];
    XCTAssertTrue([output containsString:@"\r\nPIPED 0\r\n"], @"%@", output);
    // The status is the last stage's.
    [self send:@"fx --version | js -e 'setExitStatus(3)'\r" terminal:terminal];
    XCTAssertTrue([[self read:terminal until:@"\r\n$ "] containsString:@"[exit 3]"]);
    [self send:@"js -e 'const r = execPipeline([[\"fx\",\"--version\"],[\"cat\"]]); print(r.status); print(r.stdout)'\r" terminal:terminal];
    output = [self read:terminal until:@"\r\n$ "];
    XCTAssertTrue([output containsString:@"\r\n0\r\n"], @"%@", output);
    XCTAssertTrue([output containsString:@"0.0.20"], @"%@", output);
    [self send:@"fx --version | cat; echo (sub)\r" terminal:terminal];
    XCTAssertTrue([[self read:terminal until:@"\r\n$ "] containsString:BerrryTerminalShellUsesJustBash(nil)
        ? @"syntax error near unexpected token" : @"Subshells are not supported"]);
    // A pipeline waiting on terminal input is cancelled as a whole.
    [self send:@"export AI_GATEWAY_API_KEY=berrry-terminal-placeholder\r" terminal:terminal];
    [self read:terminal until:@"\r\n$ "];
    [self send:@"cat | fx acp | cat\r" terminal:terminal];
    [terminal pump];
    [self send:@"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":1,\"clientCapabilities\":{}}}\n" terminal:terminal];
    [self read:terminal until:@"protocolVersion"];
    [terminal control:3];
    XCTAssertTrue([[self read:terminal until:@"\r\n$ "] containsString:@"exit 130"]);
    [self send:@"echo after-pipeline\r" terminal:terminal];
    XCTAssertTrue([[self read:terminal until:@"\r\n$ "] containsString:@"\r\nafter-pipeline\r\n"]);
    [terminal stop]; close(terminal.clientFD);
}
- (void)testBundledFxRunsThroughTerminalAndReturnsToNativeCommands {
    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:NSTemporaryDirectory()];
    XCTAssertNotNil(terminal); if (!terminal) return;
    [self read:terminal until:@"\r\n$ "];
    [self send:@"fx --version\r" terminal:terminal];
    NSString *output = [self read:terminal until:@"\r\n$ "];
    XCTAssertTrue([output containsString:@"0.0.20"], @"%@", output);
    XCTAssertFalse([output containsString:@"[exit "]);
    [self send:@"js -e 'const r = exec([\"fx\",\"--version\"]); print(r.status); print(r.stdout)'\r" terminal:terminal];
    output = [self read:terminal until:@"\r\n$ "];
    XCTAssertTrue([output containsString:@"\r\n0\r\n"], @"%@", output);
    XCTAssertTrue([output containsString:@"0.0.20"], @"%@", output);
    [self send:@"fx ask 'unterminated\r" terminal:terminal];
    XCTAssertTrue([[self read:terminal until:@"\r\n$ "] containsString:BerrryTerminalShellUsesJustBash(nil)
        ? @"unexpected EOF while looking for matching" : @"Unclosed quote"]);
    [self send:@"export AI_GATEWAY_API_KEY=berrry-terminal-placeholder\r" terminal:terminal];
    [self read:terminal until:@"\r\n$ "];
    [self send:@"fx acp\r" terminal:terminal];
    [terminal pump];
    [self send:@"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":1,\"clientCapabilities\":{}}}\n" terminal:terminal];
    [self read:terminal until:@"protocolVersion"];
    [terminal control:3];
    XCTAssertTrue([[self read:terminal until:@"\r\n$ "] containsString:@"exit 130"]);
    [self send:@"echo after-fx\r" terminal:terminal];
    XCTAssertTrue([[self read:terminal until:@"\r\n$ "] containsString:@"\r\nafter-fx\r\n"]);
    [terminal stop]; close(terminal.clientFD);
}
- (void)testBareFxRunsFullScreenInterfaceAndReturnsToShell {
    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:NSTemporaryDirectory()];
    XCTAssertNotNil(terminal); if (!terminal) return;
    [self read:terminal until:@"\r\n$ "];
    [self send:@"export AI_GATEWAY_API_KEY=berrry-terminal-placeholder\r" terminal:terminal];
    [self read:terminal until:@"\r\n$ "];
    [terminal resizeColumns:72 rows:20];
    [self send:@"fx\r" terminal:terminal];
    NSString *output = [self read:terminal until:@"\x1b[?2004h"];
    XCTAssertFalse([output containsString:@"requires an interactive terminal"], @"%@", output);
    XCTAssertFalse([output containsString:@"[exit "], @"%@", output);
    [terminal resizeColumns:60 rows:18];
    // Ctrl-C is Fx's own key here (raw mode): it clears the draft, not the job.
    [self send:@"draft" terminal:terminal];
    [self read:terminal until:@"draft"];
    [terminal control:3];
    [self read:terminal until:@"\x1b[?2026l"];
    [terminal control:3]; // A second Ctrl-C on an empty prompt quits Fx itself.
    output = [self read:terminal until:@"\r\n$ "];
    XCTAssertTrue([output containsString:@"\x1b[?2004l"], @"%@", output); // Fx restored its modes.
    XCTAssertFalse([output containsString:@"^C"], @"%@", output);
    XCTAssertFalse([output containsString:@"[exit "], @"%@", output);
    [self send:@"fx\r" terminal:terminal];
    [self read:terminal until:@"\x1b[?2004h"];
    [self send:@"/quit\r" terminal:terminal];
    XCTAssertFalse([[self read:terminal until:@"\r\n$ "] containsString:@"[exit "]);
    [self send:@"echo after-tui\r" terminal:terminal];
    XCTAssertTrue([[self read:terminal until:@"\r\n$ "] containsString:@"\r\nafter-tui\r\n"]);
    [terminal stop]; close(terminal.clientFD);
}
// The same bare `fx`, through the terminal widget's VT parser: the TUI draws
// its screen, keys edit the draft, resize redraws, and Ctrl-C twice quits.
- (void)testBareFxDrawsItsScreenIntoTheTerminalEmulator {
    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:NSTemporaryDirectory()];
    XCTAssertNotNil(terminal); if (!terminal) return;
    BerrryTestScreen *screen = [[BerrryTestScreen alloc] initWithSession:terminal columns:72 rows:20];
    XCTAssertNotNil([screen waitFor:@"$" seconds:5]);
    [screen type:@"export AI_GATEWAY_API_KEY=berrry-terminal-placeholder\r"];
    [screen pumpFor:0.5];
    NSUInteger mark = screen.transcript.length;
    [screen type:@"fx\r"];
    XCTAssertNotNil([screen waitForOutput:@"\x1b[?2004h" after:mark seconds:60], @"%@", screen.text);
    [screen pumpFor:2];
    NSString *first = screen.text;
    NSLog(@"fx first screen:\n%@", first);
    NSUInteger drawn = 0;
    for (NSString *line in [first componentsSeparatedByString:@"\n"]) if (line.length) drawn++;
    XCTAssertTrue([first containsString:@"Run /help for commands"], @"%@", first);
    XCTAssertGreaterThanOrEqual(drawn, 3u, @"%@", first);

    [screen type:@"draft"];
    XCTAssertNotNil([screen waitFor:@"draft" seconds:10], @"%@", screen.text);
    [screen type:@"\x1b[D\x1b[DX"]; // Left, Left, insert: the cursor moved inside the draft
    XCTAssertNotNil([screen waitFor:@"draXft" seconds:10], @"%@", screen.text);

    mark = screen.transcript.length;
    [screen resizeColumns:60 rows:18];
    XCTAssertNotNil([screen waitForOutput:@"draXft" after:mark seconds:10], @"%@", screen.text);

    [screen type:@"\x03"]; // Ctrl-C clears the draft, Fx keeps running
    [screen pumpFor:1];
    XCTAssertFalse([screen.text containsString:@"draXft"], @"%@", screen.text);
    mark = screen.transcript.length;
    [screen type:@"\x03"]; // a second Ctrl-C on an empty prompt quits
    XCTAssertTrue([screen waitForPromptAfter:mark seconds:20], @"%@", screen.text);
    XCTAssertFalse([[screen.transcript substringFromIndex:mark] containsString:@"[exit "], @"%@", screen.transcript);
    XCTAssertFalse(screen.alternateScreen);
    [screen saveTranscript:@"fx-screen"];
    [terminal stop]; close(terminal.clientFD);
}
- (void)testFxSetupTakesMaskedKeyAndStuckFxCanBeInterrupted {
    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:NSTemporaryDirectory()];
    XCTAssertNotNil(terminal); if (!terminal) return;
    NSString *home = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    XCTAssertTrue([NSFileManager.defaultManager createDirectoryAtPath:home withIntermediateDirectories:YES attributes:nil error:nil]);
    [self read:terminal until:@"\r\n$ "];
    [self send:[NSString stringWithFormat:@"export HOME=%@\r", home] terminal:terminal];
    [self read:terminal until:@"\r\n$ "];
    // Ctrl-C at the hidden prompt is Fx's cancel key, not a job kill.
    [self send:@"fx setup\r" terminal:terminal];
    [self read:terminal until:@"(input hidden): "];
    [terminal control:3];
    NSString *output = [self read:terminal until:@"\r\n$ "];
    XCTAssertTrue([output containsString:@"API key was not saved"], @"%@", output);
    XCTAssertFalse([output containsString:@"^C"], @"%@", output);
    [self send:@"fx setup\r" terminal:terminal];
    [self read:terminal until:@"(input hidden): "];
    [self send:@"berrry-setup-key\r" terminal:terminal];
    output = [self read:terminal until:@"\r\n$ "];
    XCTAssertTrue([output containsString:@"Saved API key to"], @"%@", output);
    XCTAssertFalse([output containsString:@"berrry-setup-key"], @"%@", output); // masked
    XCTAssertFalse([output containsString:@"[exit "], @"%@", output);
    // A burst of Ctrl-C always gets back to the shell (Fx quits or is cancelled).
    [self send:@"fx\r" terminal:terminal];
    [self read:terminal until:@"\x1b[?2004h"];
    [terminal control:3]; [terminal control:3]; [terminal control:3];
    [self read:terminal until:@"\r\n$ "];
    [self send:@"echo after-setup\r" terminal:terminal];
    XCTAssertTrue([[self read:terminal until:@"\r\n$ "] containsString:@"\r\nafter-setup\r\n"]);
    [terminal stop]; close(terminal.clientFD);
    [NSFileManager.defaultManager removeItemAtPath:home error:nil];
}
// Live: asks Vercel for a real device code. Opt in with
// TEST_RUNNER_BERRRY_FX_LOGIN_LIVE=1; nothing is approved or stored.
- (void)testLiveFxLoginShowsDeviceCodeAndCancels {
    if (!NSProcessInfo.processInfo.environment[@"BERRRY_FX_LOGIN_LIVE"]) { XCTSkip(@"Set BERRRY_FX_LOGIN_LIVE=1"); }
    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:NSTemporaryDirectory()];
    NSString *home = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    [NSFileManager.defaultManager createDirectoryAtPath:home withIntermediateDirectories:YES attributes:nil error:nil];
    [self read:terminal until:@"\r\n$ "];
    [self send:[NSString stringWithFormat:@"export HOME=%@\r", home] terminal:terminal];
    [self read:terminal until:@"\r\n$ "];
    // Fx v0.0.20: a bare `fx login` first asks which provider; Ctrl-C leaves
    // the question without signing in to anything.
    [self send:@"fx login\r" terminal:terminal];
    NSString *output = [self read:terminal until:@"grok"];
    XCTAssertTrue([output containsString:@"Select a provider to sign in to:"], @"%@", output);
    [terminal control:3];
    output = [self read:terminal until:@"\r\n$ "];
    XCTAssertTrue([output containsString:@"no provider selected"], @"%@", output);
    [self send:@"fx login vercel\r" terminal:terminal];
    output = [self read:terminal until:@"Waiting for authentication"];
    XCTAssertTrue([output containsString:@"/oauth/device?user_code="], @"%@", output);
    XCTAssertTrue([output containsString:@"Code: "], @"%@", output);
    // Polling never reads input, so this exercises the Ctrl-C burst escape.
    [terminal control:3]; [terminal control:3]; [terminal control:3];
    XCTAssertTrue([[self read:terminal until:@"\r\n$ "] containsString:@"[exit 130]"]);
    [terminal stop]; close(terminal.clientFD);
    [NSFileManager.defaultManager removeItemAtPath:home error:nil];
}
- (NSString *)read:(BerrryTerminalSession *)terminal until:(NSString *)needle {
    NSMutableData *data = [NSMutableData data];
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:5];
    NSString *text = @"";
    do {
        [terminal pump];
        char bytes[4096]; ssize_t count;
        while ((count = read(terminal.clientFD, bytes, sizeof(bytes))) > 0)
            [data appendBytes:bytes length:count];
        text = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] ?: @"";
        if ([[text stringByReplacingOccurrencesOfString:@BERRRY_TERMINAL_PROMPT_RESET withString:@"" options:NSLiteralSearch range:NSMakeRange(0, text.length)] containsString:needle]) return text;
        [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.002]];
    } while (deadline.timeIntervalSinceNow > 0);
    XCTFail(@"Missing %@ in %@", needle, text);
    return text;
}
- (void)send:(NSString *)text terminal:(BerrryTerminalSession *)terminal {
    NSData *data = [text dataUsingEncoding:NSUTF8StringEncoding];
    XCTAssertEqual(write(terminal.clientFD, data.bytes, data.length), (ssize_t)data.length);
}
- (void)testHistoryCursorEditingAndUnicode {
    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:NSTemporaryDirectory()];
    XCTAssertNotNil(terminal); if (!terminal) return;
    [self read:terminal until:@"\r\n$ "];
    NSArray *cases = @[
        @[@"echo first\r", @"first"],
        @[@"echo second\r", @"second"],
        @[@"\033[A\033[A\r", @"first"],
        @[@"echo draft\033[A\033[B\r", @"draft"],
        @[@"echo ab\033[DX\r", @"aXb"],
        @[@"echo axb\033[D\033[D\033[3~\r", @"ab"],
        @[@"echo A😀界B\033[D\177\r", @"A😀B"],
        @[@"echo AéB\033[D\177\r", @"AB"],
        @[@"echo wrong\001\005\025echo replaced\r", @"replaced"],
        @[@"echo tail\033[H\033[C\033[C\033[C\033[C\033[C\013head\r", @"head"],
        @[@"echo ab\033[1~\033[4~\033[DX\r", @"aXb"],
        @[@"\020\016echo restored\r", @"restored"]
    ];
    for (NSArray *item in cases) {
        [self send:item[0] terminal:terminal];
        NSString *output = [self read:terminal until:@"\r\n$ "];
        NSString *expected = [NSString stringWithFormat:@"\r\n%@\r\n", item[1]];
        XCTAssertTrue([output containsString:expected], @"%@ -> %@", item[0], output);
    }
    [terminal resizeColumns:12 rows:6];
    [self send:@"echo abcdefghijklmnopqrstuvwxyz\033[D\177X\r" terminal:terminal];
    NSString *longOutput = [self read:terminal until:@"\r\n$ "];
    XCTAssertTrue([longOutput containsString:@"\r\nabcdefghijklmnopqrstuvwxXz\r\n"]);
    XCTAssertTrue([longOutput containsString:@"\r\033[2K$ echo abcdefghijklmnopqrstuvwxXz\r\n"]);
    [self send:@"echo discarded\033[" terminal:terminal]; [terminal pump];
    [terminal control:3]; [self read:terminal until:@"\r\n$ "];
    [self send:@"echo recovered\r" terminal:terminal];
    XCTAssertTrue([[self read:terminal until:@"\r\n$ "] containsString:@"\r\nrecovered\r\n"]);
    [terminal stop]; close(terminal.clientFD);
}
- (void)testInteractivePipelineWorkingDirectoryAndCancellation {
    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:NSTemporaryDirectory()];
    XCTAssertNotNil(terminal); if (!terminal) return;
    [self read:terminal until:@"\r\n$ "];
    [terminal resizeColumns:104 rows:52];
    [self send:@"js -e 'print(JSON.stringify(terminalSize()))'\r" terminal:terminal];
    NSString *sizeOutput = [self read:terminal until:@"\r\n$ "];
    XCTAssertTrue([sizeOutput containsString:@"{\"columns\":104,\"rows\":52}"]);
    [self send:@"echo terminal-ok | js -e 'print(readStdin().trim().toUpperCase())'\r" terminal:terminal];
    NSString *output = [self read:terminal until:@"\r\n$ "];
    XCTAssertTrue([output containsString:@"TERMINAL-OK\r\n"]);
    [self send:@"export BERRRY_SESSION_TEST=session-value\r" terminal:terminal];
    [self read:terminal until:@"\r\n$ "];
    [self send:@"printenv BERRRY_SESSION_TEST\r" terminal:terminal];
    XCTAssertTrue([[self read:terminal until:@"\r\n$ "] containsString:@"\r\nsession-value\r\n"]);
    [self send:@"unsetenv PATH\r" terminal:terminal];
    [self read:terminal until:@"\r\n$ "];
    [self send:@"js -e 'print(env.PATH === undefined)'\r" terminal:terminal];
    XCTAssertTrue([[self read:terminal until:@"\r\n$ "] containsString:@"\r\ntrue\r\n"]);
    BerrryTerminalSession *other = [[BerrryTerminalSession alloc] initWithDirectory:NSTemporaryDirectory()];
    XCTAssertNotNil(other);
    if (other) {
        [self read:other until:@"\r\n$ "];
        [self send:@"js -e 'print(env.BERRRY_SESSION_TEST === undefined)'\r" terminal:other];
        XCTAssertTrue([[self read:other until:@"\r\n$ "] containsString:@"\r\ntrue\r\n"]);
        [other stop]; close(other.clientFD);
    }
    NSString *directory = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    XCTAssertTrue([NSFileManager.defaultManager createDirectoryAtPath:directory withIntermediateDirectories:YES attributes:nil error:nil]);
    [self send:[NSString stringWithFormat:@"cd '%@'\r", directory] terminal:terminal];
    [self read:terminal until:@"\r\n$ "];
    [self send:@"pwd\r" terminal:terminal];
    output = [self read:terminal until:@"\r\n$ "];
    XCTAssertTrue([output containsString:directory.lastPathComponent]);
    [self send:@"js -e 'print(\"running\"); while(true) {}'\r" terminal:terminal];
    [self read:terminal until:@"\r\nrunning\r\n"];
    char flood[4096]; memset(flood, 'x', sizeof(flood));
    for (int i = 0; i < 18; i++) {
        XCTAssertEqual(write(terminal.clientFD, flood, sizeof(flood)), (ssize_t)sizeof(flood));
        [terminal pump];
    }
    // Control events bypass a full input queue, as a PTY signal would.
    [terminal control:3];
    output = [self read:terminal until:@"\r\n$ "];
    XCTAssertTrue([output containsString:@"exit 130"]);
    [self send:@"echo recovered\r" terminal:terminal];
    XCTAssertTrue([[self read:terminal until:@"\r\n$ "] containsString:@"\r\nrecovered\r\n"]);
    [terminal stop]; close(terminal.clientFD);
    [NSFileManager.defaultManager removeItemAtPath:directory error:nil];
}
// The app's own Terminal screen (JS terminal widget, the app's terminal
// thread), driven through the same key path as the keyboard: bare codex,
// claude and fx draw their full-screen UIs, the app keeps committing frames,
// and Ctrl-C returns to the shell. Screens land in Documents/agent-ui-*.png.
- (void)saveFrame:(NSString *)name {
    const uint32_t *pixels; int width, height;
    if (!berrry_frame_lock(&pixels, &width, &height)) { XCTFail(@"no frame for %@", name); return; }
    CGColorSpaceRef space = CGColorSpaceCreateDeviceRGB();
    CGContextRef bitmap = CGBitmapContextCreate((void *)pixels, width, height, 8, width * 4, space,
                                                kCGImageAlphaNoneSkipLast | kCGBitmapByteOrder32Big);
    CGImageRef image = CGBitmapContextCreateImage(bitmap);
    berrry_frame_unlock();
    NSData *png = UIImagePNGRepresentation([UIImage imageWithCGImage:image]);
    CGImageRelease(image); CGContextRelease(bitmap); CGColorSpaceRelease(space);
    NSString *documents = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
    [png writeToFile:[documents stringByAppendingFormat:@"/agent-ui-%@.png", name] atomically:YES];
    XCTAttachment *attachment = [XCTAttachment attachmentWithImage:[UIImage imageWithData:png]];
    attachment.name = name; attachment.lifetime = XCTAttachmentLifetimeKeepAlways; [self addAttachment:attachment];
}
- (void)spin:(double)seconds { [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:seconds]]; }
- (void)typeLine:(NSString *)line {
    for (NSUInteger i = 0; i < line.length; i++) {
        NSString *ch = [line substringWithRange:NSMakeRange(i, 1)];
        berrry_key([ch isEqual:@" "] ? "space" : ch.UTF8String, ch.UTF8String);
        [self spin:0.05];
    }
    berrry_key("Enter", ""); [self spin:0.2];
}
- (void)testAppTerminalRunsAgentUIs {
    berrry_open_spec_for_test("app.terminal@full()");
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:10];
    while (strcmp(berrry_route(), "app.terminal@full()") && deadline.timeIntervalSinceNow > 0) [self spin:0.1];
    XCTAssertEqual(strcmp(berrry_route(), "app.terminal@full()"), 0, @"%s", berrry_route());
    [self spin:2];
    for (NSString *agent in @[@"codex", @"claude", @"fx"]) {
        [self typeLine:agent];
        [self spin:[agent isEqual:@"claude"] ? 45 : 25];
        int before = berrry_pixel_gray(0, 0);
        [self saveFrame:agent];
        XCTAssertEqual(strcmp(berrry_route(), "app.terminal@full()"), 0, @"%@: %s", agent, berrry_route());
        XCTAssertNotEqual(before, -1, @"%@", agent);
        for (int i = 0; i < 3; i++) { berrry_key("c", "\x03"); [self spin:2]; }
        [self typeLine:[@"echo back-from-" stringByAppendingString:agent]];
        [self spin:2];
        [self saveFrame:[agent stringByAppendingString:@"-after"]];
    }
}
@end
