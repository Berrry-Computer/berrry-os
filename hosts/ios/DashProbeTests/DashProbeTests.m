#import <XCTest/XCTest.h>
#import "../CommandJob.h"
#import <ios_system/ios_system.h>
#include <signal.h>
#include <fcntl.h>
#include <sys/resource.h>

__attribute__((visibility("default"), used))
int berrry_dash_fd_count(int argc, char **argv) {
    (void)argc; (void)argv;
    struct rlimit limit;
    if (getrlimit(RLIMIT_NOFILE, &limit) != 0) return 1;
    unsigned count = 0;
    for (int fd = 0; fd < (int)limit.rlim_cur; fd++)
        if (fcntl(fd, F_GETFD) != -1) count++;
    fprintf(ios_stdout(), "%u\n", count);
    return 0;
}

__attribute__((visibility("default"), used))
int berrry_dash_env_after_input(int argc, char **argv) {
    if (argc > 1) {
        if (ios_setenv("BERRRY_CHILD", argv[1], 1) != 0) return 2;
        if (ios_setenv("BERRRY_REMOVED", "temporary", 1) != 0) return 3;
        if (ios_unsetenv("BERRRY_REMOVED") != 0 || ios_getenv("BERRRY_REMOVED")) return 4;
    }
    char input[128]; size_t count = fread(input, 1, sizeof(input) - 1, ios_stdin());
    if (ferror(ios_stdin()) || !feof(ios_stdin())) return 1;
    while (count && input[count - 1] == '\n') count--;
    input[count] = 0;
    // Read the environment only after the upstream stage has run.
    fprintf(ios_stdout(), "%s:%s\n", input, ios_getenv("BERRRY_CHILD") ?: "unset");
    return 0;
}

@interface DashProbeTests : XCTestCase
@end
@implementation DashProbeTests
- (void)testShellExitTrapAndDirectoryPreserveHostSignals {
    NSString *binary = [[[NSBundle bundleForClass:self.class] privateFrameworksPath]
        stringByAppendingPathComponent:@"dash.framework/dash"];
    const int signals[] = {SIGINT, SIGQUIT, SIGTERM, SIGPIPE, SIGHUP, SIGCHLD};
    struct sigaction before[6], after;
    for (int i = 0; i < 6; i++) XCTAssertEqual(sigaction(signals[i], NULL, &before[i]), 0);
    NSString *hostDirectory = NSFileManager.defaultManager.currentDirectoryPath;
    NSString *root = [[NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString] stringByResolvingSymlinksInPath];
    NSString *sub = [root stringByAppendingPathComponent:@"sub"];
    XCTAssertTrue([NSFileManager.defaultManager createDirectoryAtPath:sub withIntermediateDirectories:YES attributes:nil error:nil]);
    NSString *alias = [root stringByAppendingPathComponent:@"alias"];
    XCTAssertTrue([NSFileManager.defaultManager createSymbolicLinkAtPath:alias withDestinationPath:@"sub" error:nil]);
    for (NSString *name in @[@"copy", @"environment"]) {
        NSString *source = [[NSBundle bundleForClass:self.class] pathForResource:name ofType:@"wasm"];
        XCTAssertNotNil(source); if (!source) return;
        NSString *destination = [root stringByAppendingPathComponent:[name stringByAppendingString:@".wasm"]];
        XCTAssertTrue([NSFileManager.defaultManager copyItemAtPath:source toPath:destination error:nil]);
    }
    // Let ios_system own dlopen/dlclose for each invocation. Retaining a
    // handle between jobs preserves dash globals and breaks reinitialization.
    NSString *registry = [root stringByAppendingPathComponent:@"commands.plist"];
    NSDictionary *commands = @{@"berrry-dash-probe": @[binary, @"main", @"", @"no"]};
    XCTAssertTrue([commands writeToFile:registry atomically:YES]);
    XCTAssertNil(addCommandList(registry));
    replaceCommand(@"berrry-fd-count", @"berrry_dash_fd_count", true);
    replaceCommand(@"berrry-env-after-input", @"berrry_dash_env_after_input", true);
    NSString *script = @"printf 'env=%s:%s\\n' \"$BERRRY_TOKEN\" \"${BERRRY_HOST_ONLY-unset}\"; BERRRY_LEAK=old; export BERRRY_EXPORT=old; alias berrry_alias='printf old'; set -u; trap 'printf exit-trap' EXIT; trap 'printf bad' INT; s=$?; printf 'trap-status=%s\\n' \"$s\"; cd sub; pwd; exit 7";
    const char *priorHost = getenv("BERRRY_HOST_ONLY");
    NSString *savedHost = priorHost ? [NSString stringWithUTF8String:priorHost] : nil;
    setenv("BERRRY_HOST_ONLY", "host-only", 1);
    BerrryCommandJob *job = [BerrryCommandJob startArguments:@[@"berrry-dash-probe", @"-c", script] directory:root environment:@{@"PATH": @"/usr/bin:/bin", @"LC_ALL": @"C", @"BERRRY_TOKEN": @"first"} error:nil];
    XCTAssertNotNil(job);
    [job finishInput];
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:10];
    while (!job.finished && deadline.timeIntervalSinceNow > 0)
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
    if (savedHost) setenv("BERRRY_HOST_ONLY", savedHost.UTF8String, 1);
    else unsetenv("BERRRY_HOST_ONLY");
    XCTAssertTrue(job.finished);
    if (!job.finished) { [job cancel]; return; }
    XCTAssertEqual(job.exitStatus, 7);
    NSString *output = [[NSString alloc] initWithData:job.readOutput encoding:NSUTF8StringEncoding];
    NSString *errors = [[NSString alloc] initWithData:job.readError encoding:NSUTF8StringEncoding];
    NSString *expected = [NSString stringWithFormat:@"env=first:unset\ntrap-status=1\n%@\nexit-trap", sub];
    XCTAssertEqualObjects(output, expected);
    XCTAssertTrue([errors containsString:@"signals are unavailable for embedded jobs"]);
    XCTAssertEqualObjects(NSFileManager.defaultManager.currentDirectoryPath, hostDirectory);
    for (int i = 0; i < 6; i++) {
        XCTAssertEqual(sigaction(signals[i], NULL, &after), 0);
        XCTAssertTrue(before[i].sa_handler == after.sa_handler);
        XCTAssertEqual(before[i].sa_flags, after.sa_flags);
        for (int signal = 1; signal < NSIG; signal++)
            XCTAssertEqual(sigismember(&before[i].sa_mask, signal), sigismember(&after.sa_mask, signal));
    }
    for (int run = 0; run < 3; run++) {
        NSString *freshScript = @"printf 'env=%s\\n' \"$BERRRY_TOKEN\"; printf '%s:%s:%s\\n' \"${BERRRY_LEAK-unset}\" \"${BERRRY_EXPORT-unset}\" \"$#\"; case $- in *u*) printf option-leaked;; esac; trap; alias; pwd";
        BerrryCommandJob *fresh = [BerrryCommandJob startArguments:@[@"berrry-dash-probe", @"-c", freshScript] directory:root environment:@{@"PATH": @"/usr/bin:/bin", @"LC_ALL": @"C", @"BERRRY_TOKEN": @"next"} error:nil];
        XCTAssertNotNil(fresh); if (!fresh) break;
        [fresh finishInput];
        NSDate *limit = [NSDate dateWithTimeIntervalSinceNow:5];
        while (!fresh.finished && limit.timeIntervalSinceNow > 0)
            [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
        XCTAssertTrue(fresh.finished);
        if (!fresh.finished) { [fresh cancel]; break; }
        XCTAssertEqual(fresh.exitStatus, 0);
        NSString *freshOutput = [[NSString alloc] initWithData:fresh.readOutput encoding:NSUTF8StringEncoding];
        NSString *freshExpected = [NSString stringWithFormat:@"env=next\nunset:unset:0\n%@\n", root];
        XCTAssertEqualObjects(freshOutput, freshExpected);
        XCTAssertEqual(fresh.readError.length, 0);
    }
    for (NSString *loop in @[@"while :; do :; done", @"f() { while :; do :; done; }; f", @"v=$(while :; do :; done)", @"(while :; do :; done)"]) {
        NSString *loopScript = [@"trap 'while :; do :; done' EXIT; printf ready; " stringByAppendingString:loop];
        BerrryCommandJob *running = [BerrryCommandJob startArguments:@[@"berrry-dash-probe", @"-c", loopScript] directory:root environment:@{} error:nil];
        XCTAssertNotNil(running); if (!running) break;
        [running finishInput];
        NSMutableData *ready = [NSMutableData data];
        NSDate *limit = [NSDate dateWithTimeIntervalSinceNow:3];
        while (ready.length < 5 && !running.finished && limit.timeIntervalSinceNow > 0) {
            [ready appendData:running.readOutput];
            [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
        }
        XCTAssertEqualObjects(ready, [@"ready" dataUsingEncoding:NSUTF8StringEncoding]);
        XCTAssertFalse(running.finished);
        [running cancel];
        limit = [NSDate dateWithTimeIntervalSinceNow:3];
        while (!running.finished && limit.timeIntervalSinceNow > 0)
            [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
        XCTAssertTrue(running.finished);
        if (!running.finished) return;
        XCTAssertEqual(running.exitStatus, 130);
    }
    BerrryCommandJob *recovery = [BerrryCommandJob startArguments:@[@"berrry-dash-probe", @"-c", @"printf recovered"] directory:root environment:@{} error:nil];
    XCTAssertNotNil(recovery); [recovery finishInput];
    NSDate *limit = [NSDate dateWithTimeIntervalSinceNow:3];
    while (!recovery.finished && limit.timeIntervalSinceNow > 0)
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
    XCTAssertTrue(recovery.finished);
    XCTAssertEqual(recovery.exitStatus, 0);
    XCTAssertEqualObjects(recovery.readOutput, [@"recovered" dataUsingEncoding:NSUTF8StringEncoding]);
    NSString *large = [@"x" stringByPaddingToLength:131072 withString:@"x" startingAtIndex:0];
    XCTAssertTrue([large writeToFile:[root stringByAppendingPathComponent:@"large.txt"] atomically:YES encoding:NSUTF8StringEncoding error:nil]);
    NSArray *cases = @[
        @[@"(cd sub; pwd); pwd", [NSString stringWithFormat:@"%@\n%@", sub, root]],
        @[@"set -e; if (false; printf tested); then printf ':parent'; fi", @"tested:parent"],
        @[@"(set -e; false; printf wrong); printf '%s:parent' \"$?\"", @"1:parent"],
        @[@"(printf hidden; trap 'printf trap' EXIT) >group-trap.txt; printf parent:; cat group-trap.txt", @"parent:hiddentrap"],
        @[@"value=parent; (value=child; printf '%s:' \"$value\"; exit 7); printf '%s:%s' \"$?\" \"$value\"", @"child:7:parent"],
        @[@"set -- parent; (set -- child; (set -- inner; printf '%s:' \"$1\"); printf '%s:' \"$1\"); printf '%s' \"$1\"", @"inner:child:parent"],
        @[@"greet() { printf parent; }; (greet() { printf child; }; greet); printf ':'; greet", @"child:parent"],
        @[@"trap 'printf parent' EXIT; (trap 'printf child' EXIT; exit 7); printf ':%s:' \"$?\"", @"child:7:parent"],
        @[@"(printf first; printf second) >group.txt; printf parent:; cat group.txt", @"parent:firstsecond"],
        @[@"(printf first; (printf inner) >inner.txt; printf last) >outer.txt; cat outer.txt; printf ':'; cat inner.txt", @"firstlast:inner"],
        @[@"(cat; printf end) <<END\ninput\nEND\nprintf parent", @"input\nendparent"],
        @[@"(printf hidden; exit 7) >group-exit.txt; printf '%s:' \"$?\"; cat group-exit.txt", @"7:hidden"],
        @[@"if (false); then printf wrong; else printf expected; fi", @"expected"],
        @[@"greet() { printf parent; }; v=$(greet() { printf child; }; trap greet EXIT; printf body); greet; printf ':%s' \"$v\"", @"parent:bodychild"],
        @[@"greet() { printf parent; }; v=$(greet() { printf child; }; readonly locked=1; locked=2); printf '%s:' \"$?\"; greet", @"2:parent", @0, @"is read only"],
        @[@"greet() { printf parent; }; v=$(greet() { printf child; }; greet); greet; printf ':%s' \"$v\"", @"parent:child"],
        @[@"greet() { printf parent; }; v=$(unset -f greet; fresh() { printf child; }; fresh); greet; printf ':%s:' \"$v\"; if command -v fresh >/dev/null; then printf leaked; else printf absent; fi", @"parent:child:absent"],
        @[@"greet() { printf parent; }; v=$(greet() { printf child; }; w=$(greet() { printf inner; }; greet); greet; printf ':%s' \"$w\"); greet; printf ':%s' \"$v\"", @"parent:child:inner"],
        @[@"greet() { printf parent; }; v=$(greet() { exit 7; }; greet); printf '%s:' \"$?\"; greet", @"7:parent"],
        @[@"outer() { v=$(unset -f outer; printf child); printf '%s:parent' \"$v\"; }; outer; printf ':'; outer", @"child:parent:child:parent"],
        @[@"alias greet='printf parent'; v=$(alias greet='exit 7'; eval greet); printf '%s:' \"$?\"; eval greet", @"7:parent"],
        @[@"alias greet='printf parent'; v=$(alias greet='local invalid=1'; eval greet); printf '%s:' \"$?\"; eval greet", @"2:parent", @0, @"not in a function"],
        @[@"alias greet='printf parent'; v=$(alias greet='printf child'; eval greet); eval greet; printf ':%s' \"$v\"", @"parent:child"],
        @[@"alias greet='printf parent'; v=$(unalias -a; alias fresh='printf child'; eval fresh); eval greet; printf ':%s:' \"$v\"; alias", @"parent:child:greet='printf parent'"],
        @[@"alias greet='printf parent'; v=$(alias greet='printf child'; w=$(alias greet='printf inner'; eval greet); eval greet; printf ':%s' \"$w\"); eval greet; printf ':%s' \"$v\"", @"parent:child:inner"],
        @[@"alias greet='printf parent'; v=$(alias greet='printf child'; exit 7); printf '%s:' \"$?\"; eval greet", @"7:parent"],
        @[@"set -- parent keep; v=$(shift; set -- child other; printf '%s:%s' \"$#\" \"$1\"); printf '%s:%s:%s:%s' \"$#\" \"$1\" \"$2\" \"$v\"", @"2:parent:keep:2:child"],
        @[@"set -- parent; v=$(set -- child; w=$(set -- grandchild; printf '%s' \"$1\"); printf '%s:%s' \"$1\" \"$w\"); printf '%s:%s' \"$1\" \"$v\"", @"parent:child:grandchild"],
        @[@"set -- -ab; getopts ab first; v=$(getopts ab child; printf '%s' \"$child\"); getopts ab last; printf '%s:%s:%s' \"$first\" \"$v\" \"$last\"", @"a:b:b"],
        @[@"set -- parent; v=$(set -- child; exit 7); printf '%s:%s' \"$?\" \"$1\"", @"7:parent"],
        @[@"v=$(trap 'printf trap-%s \"$?\"' EXIT; exit 7); printf '%s:%s' \"$?\" \"$v\"", @"7:trap-7"],
        @[@"trap 'printf parent' EXIT; v=$(trap 'printf child' EXIT; w=$(trap 'printf inner' EXIT; exit 3); printf '%s:%s:' \"$?\" \"$w\"; exit 7); printf '%s:%s:' \"$?\" \"$v\"", @"7:3:inner:child:parent"],
        @[@"v=$(printf child; exit 7); printf '%s:%s:parent' \"$?\" \"$v\"", @"7:child:parent"],
        @[@"trap 'printf parent-trap' EXIT; v=$(trap 'printf child-trap' EXIT; printf body; exit 7); printf '%s:%s:' \"$?\" \"$v\"", @"7:bodychild-trap:parent-trap"],
        @[@"trap 'printf parent-trap' EXIT; v=$(printf child); printf '%s:' \"$v\"", @"child:parent-trap"],
        @[@"v=$(trap 'printf trap; exit 9' EXIT; exit 7); printf '%s:%s' \"$?\" \"$v\"", @"9:trap"],
        @[@"v=$(local invalid=1); printf '%s:parent' \"$?\"", @"2:parent", @0, @"not in a function"],
        @[@"cd alias; v=$(cd ..; pwd); printf '%s:%s:%s' \"$PWD\" \"$(pwd)\" \"$(pwd -P)\"", [NSString stringWithFormat:@"%@:%@:%@", alias, alias, sub]],
        @[@"v=$(cd sub); cat large.txt | wc -c", @"131072"],
        @[@"OLDPWD=sentinel; v=$(cd sub; pwd); printf '%s:%s:%s:%s' \"$PWD\" \"$OLDPWD\" \"$v\" \"$(pwd)\"", [NSString stringWithFormat:@"%@:sentinel:%@:%@", root, sub, root]],
        @[@"v=$(cd sub; w=$(cd ..; pwd); printf '%s:%s' \"$PWD\" \"$w\"); printf '%s:%s' \"$PWD\" \"$v\"", [NSString stringWithFormat:@"%@:%@:%@", root, sub, root]],
        @[@"v=$(local invalid=1)", @"", @2, @"not in a function"],
        @[@"x=parent; v=$(readonly x; printf child); x=after; printf '%s:%s' \"$x\" \"$v\"", @"after:child"],
        @[@"x=parent; v=$(export x); printenv x; printf '%s' \"$?\"", @"1"],
        @[@"v=$(set -u; printf child); case $- in *u*) printf leaked;; *) printf restored;; esac", @"restored"],
        @[@"f() { local x=function; v=$(x=child); printf '%s:' \"$x\"; }; x=outer; f; printf '%s' \"$x\"", @"function:outer"],
        @[@"x=parent; v=$(x=child; added=new; export x; readonly added; printf '%s' \"$x\"); printf '%s:%s:%s' \"$x\" \"${added-unset}\" \"$v\"", @"parent:unset:child"],
        @[@"x=parent; v=$(unset x; printf '%s' \"${x-unset}\"); printf '%s:%s' \"$x\" \"$v\"", @"parent:unset"],
        @[@"x=parent; v=$(x=child; w=$(x=grandchild; printf '%s' \"$x\"); printf '%s:%s' \"$x\" \"$w\"); printf '%s:%s' \"$x\" \"$v\"", @"parent:child:grandchild"],
        @[@"v=$(printf text; false); printf '%s:%s' \"$?\" \"$v\"", @"1:text"],
        @[@"v=$(false); printf '%s:%s' \"$?\" \"$v\"", @"1:"],
        @[@"v=$(printf '%0128d' 0; false); printf '%s:%s' \"$?\" \"${#v}\"", @"1:128"],
        @[@"if v=$(printf text; false); then printf wrong; else printf failed; fi", @"failed"],
        @[@"BERRRY_CHILD=wasm wasm3 environment.wasm | grep '^BERRRY_CHILD='", @"BERRRY_CHILD=wasm"],
        @[@"js -e 'print(\"mixed runtimes\")' | wasm3 copy.wasm | cat", @"mixed runtimes"],
        @[@"cat large.txt | wasm3 copy.wasm | js -e 'print(readStdin().length)'", @"131072"],
        @[@"export BERRRY_CHILD=nested; js -e 'print(exec([\"printenv\",\"BERRRY_CHILD\"]).stdout.trim())'", @"nested"],
        @[@"BERRRY_CHILD=left printenv BERRRY_CHILD | BERRRY_CHILD=right berrry-env-after-input mutated", @"left:mutated"],
        @[@"BERRRY_CHILD=left printenv BERRRY_CHILD | BERRRY_CHILD=middle berrry-env-after-input | BERRRY_CHILD=right berrry-env-after-input", @"left:middle:right"],
        @[@"BERRRY_CHILD=left printenv BERRRY_CHILD | BERRRY_CHILD=right berrry-env-after-input; printf '%s' \"${BERRRY_CHILD-unset}\"", @"left:right\nunset"],
        @[@"export BERRRY_CHILD=native; printenv BERRRY_CHILD; BERRRY_CHILD=temporary printenv BERRRY_CHILD; printenv BERRRY_CHILD; unset BERRRY_CHILD; printenv BERRRY_CHILD; :", @"native\ntemporary\nnative"],
        @[@"export BERRRY_CHILD=exported; js -e 'print(env.BERRRY_CHILD || \"unset\")'; BERRRY_CHILD=temporary js -e 'print(env.BERRRY_CHILD || \"unset\")'; js -e 'print(env.BERRRY_CHILD || \"unset\")'; unset BERRRY_CHILD; js -e 'print(env.BERRRY_CHILD || \"unset\")'", @"exported\ntemporary\nexported\nunset"],
        @[@"js -e 'print(args[0])' 'literal | $HOME'", @"literal | $HOME"],
        @[@"cat large.txt | wc -c", @"131072"],
        @[@"printf hello | wc -c", @"5"],
        @[@"v=$(printf hello); printf '%s' \"$v\"", @"hello"],
        @[@"v=$(printf 'hello\\n\\n'); printf '%s' \"$v\"", @"hello"],
        @[@"v=$(printf '%0131072d' 0); printf '%s' \"${#v}\"", @"131072"],
        @[@"v=$(printf '%s' \"$(printf inner)\"); printf '%s' \"$v\"", @"inner"],
        @[@"v=$(cat large.txt); printf '%s' \"${#v}\"", @"131072"],
        @[@"cat <<'END'\n$literal $(printf unexpanded)\nEND", @"$literal $(printf unexpanded)"],
        @[@"word=expanded; cat <<END\n$word $(printf command)\nEND", @"expanded command"],
        @[@"cat <<-END\n\tstripped\n\tEND", @"stripped"],
        @[@"cat <<END\nEND", @""],
        @[[NSString stringWithFormat:@"wc -c <<'END'\n%@\nEND", large], @"131073"],
        @[@"cat <<END\nfirst\nEND\ncat <<END\nsecond\nEND", @"first\nsecond"]
    ];
    for (NSArray *item in cases) {
        BerrryCommandJob *pipeline = [BerrryCommandJob startArguments:@[@"berrry-dash-probe", @"-c", item[0]] directory:root environment:@{@"PATH": @"/berrry-no-executables"} error:nil];
        XCTAssertNotNil(pipeline); [pipeline finishInput];
        NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:5];
        while (!pipeline.finished && deadline.timeIntervalSinceNow > 0)
            [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
        XCTAssertTrue(pipeline.finished, @"%@", item[0]);
        if (!pipeline.finished) { [pipeline cancel]; return; }
        XCTAssertEqual(pipeline.exitStatus, item.count > 2 ? [item[2] intValue] : 0, @"%@", item[0]);
        NSString *output = [[NSString alloc] initWithData:pipeline.readOutput encoding:NSUTF8StringEncoding];
        XCTAssertEqualObjects([output stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet], item[1], @"%@", item[0]);
        NSData *errorData = pipeline.readError;
        if (item.count > 3) {
            NSString *errorText = [[NSString alloc] initWithData:errorData encoding:NSUTF8StringEncoding];
            XCTAssertTrue([errorText containsString:item[3]], @"%@", errorText);
        } else XCTAssertEqual(errorData.length, 0, @"%@", item[0]);
    }
    NSString *stress = @"berrry-fd-count; i=0; while [ \"$i\" -lt 40 ]; do v=$(printf value); (printf first; (printf inner) >/dev/null; printf last) >/dev/null; cat <<END >/dev/null\n$v\nEND\ni=$((i+1)); done; berrry-fd-count";
    BerrryCommandJob *resources = [BerrryCommandJob startArguments:@[@"berrry-dash-probe", @"-c", stress] directory:root environment:@{@"PATH": @"/usr/bin:/bin"} error:nil];
    XCTAssertNotNil(resources); [resources finishInput];
    NSDate *resourceDeadline = [NSDate dateWithTimeIntervalSinceNow:10];
    while (!resources.finished && resourceDeadline.timeIntervalSinceNow > 0)
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
    XCTAssertTrue(resources.finished);
    if (!resources.finished) { [resources cancel]; return; }
    XCTAssertEqual(resources.exitStatus, 0);
    NSString *counts = [[NSString alloc] initWithData:resources.readOutput encoding:NSUTF8StringEncoding];
    NSArray *lines = [[counts stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet] componentsSeparatedByString:@"\n"];
    XCTAssertEqual(lines.count, 2, @"%@", counts);
    if (lines.count == 2) {
        // UIKit/XCTest may open a small number of unrelated descriptors.
        XCTAssertLessThanOrEqual([lines[1] intValue], [lines[0] intValue] + 4, @"%@", counts);
    }
    XCTAssertEqual(resources.readError.length, 0);
    [NSFileManager.defaultManager removeItemAtPath:root error:nil];
}
@end
