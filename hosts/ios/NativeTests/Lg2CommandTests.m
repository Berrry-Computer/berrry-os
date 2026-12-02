#import <XCTest/XCTest.h>
#import "../TerminalSession.h"
#import "../CommandProcess.h"
#import "../CommandJob.h"
#include <unistd.h>

// `git` / `lg2` (lg2.framework, tools/ios/build-lg2-framework.sh). Skipped when
// the framework is not part of this build. Everything runs in a fresh temp
// directory with HOME pointed inside it, so no user configuration is read.
@interface Lg2CommandTests : XCTestCase
@property(nonatomic, copy) NSString *directory;
@property(nonatomic) int64_t commandTimeout; // seconds; 0 = 300
@end
@implementation Lg2CommandTests
- (void)setUp {
    NSString *framework = [NSBundle.mainBundle.privateFrameworksPath
                           stringByAppendingPathComponent:@"lg2.framework/lg2"];
    if (![NSFileManager.defaultManager fileExistsAtPath:framework])
        XCTSkip(@"lg2.framework is not bundled");
    NSString *path = [NSTemporaryDirectory() stringByAppendingPathComponent:
                      [@"git-" stringByAppendingString:NSUUID.UUID.UUIDString]];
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

// Types a command and returns what it printed, without the echo and prompt.
- (NSString *)run:(NSString *)command terminal:(BerrryTerminalSession *)terminal {
    [self send:[command stringByAppendingString:@"\r"] terminal:terminal];
    NSString *output = [self read:terminal until:@"\r\n$ " timeout:30];
    output = [output stringByReplacingOccurrencesOfString:@BERRRY_TERMINAL_PROMPT_RESET withString:@""];
    output = [output stringByReplacingOccurrencesOfString:@"\r\n" withString:@"\n"];
    NSRange echo = [output rangeOfString:@"\n"];
    if (echo.location != NSNotFound) output = [output substringFromIndex:NSMaxRange(echo)];
    if ([output hasSuffix:@"$ "]) output = [output substringToIndex:output.length - 2];
    NSLog(@"git test $ %@\n%@", command, output);
    return output;
}

- (void)testLocalWorkflowThroughTypedCommands {
    BerrryTerminalSession *terminal = [self terminal];
    NSString *output = [self run:@"git init" terminal:terminal];
    XCTAssertTrue([output containsString:@"Initialized empty Git repository"], @"%@", output);
    XCTAssertTrue([NSFileManager.defaultManager fileExistsAtPath:[self.directory stringByAppendingPathComponent:@".git/HEAD"]]);
    [self run:@"echo hello > a.txt" terminal:terminal];
    output = [self run:@"git status --porcelain" terminal:terminal];
    XCTAssertTrue([output containsString:@"?? a.txt"], @"%@", output);
    [self run:@"git add a.txt" terminal:terminal];
    output = [self run:@"git status --porcelain" terminal:terminal];
    XCTAssertTrue([output containsString:@"A  a.txt"], @"%@", output);

    // Identity from -c (the in-memory command-line config level).
    output = [self run:@"git -c user.name=Tester -c user.email=t@example.com commit -m first" terminal:terminal];
    XCTAssertFalse([output containsString:@"rror"], @"%@", output);
    output = [self run:@"git log --oneline -n 5" terminal:terminal];
    XCTAssertTrue([output containsString:@"first"], @"%@", output);
    output = [self run:@"git log -n 1" terminal:terminal];
    XCTAssertTrue([output containsString:@"Tester <t@example.com>"], @"%@", output);
    output = [self run:@"git status --porcelain" terminal:terminal];
    XCTAssertEqualObjects(output, @"", @"%@", output);

    // Identity from repository config written by `git config`.
    [self run:@"git config user.name Configured" terminal:terminal];
    [self run:@"git config user.email c@example.com" terminal:terminal];
    [self run:@"echo world >> a.txt" terminal:terminal];
    output = [self run:@"git status --porcelain" terminal:terminal];
    XCTAssertTrue([output containsString:@" M a.txt"], @"%@", output);
    output = [self run:@"git diff" terminal:terminal];
    XCTAssertTrue([output containsString:@"+world"], @"%@", output);
    XCTAssertTrue([output containsString:@" hello"], @"%@", output);
    output = [self run:@"git diff HEAD" terminal:terminal];
    XCTAssertTrue([output containsString:@"+world"], @"%@", output);
    [self run:@"git add a.txt" terminal:terminal];
    output = [self run:@"git diff --cached" terminal:terminal];
    XCTAssertTrue([output containsString:@"+world"], @"%@", output);
    [self run:@"git commit -m second" terminal:terminal];
    output = [self run:@"git log --oneline" terminal:terminal];
    XCTAssertTrue([output containsString:@"second"] && [output containsString:@"first"], @"%@", output);
    output = [self run:@"git log -n 1" terminal:terminal];
    XCTAssertTrue([output containsString:@"Configured <c@example.com>"], @"%@", output);

    // `lg2` is the same command; the terminal keeps working after an error.
    output = [self run:@"lg2 status --short" terminal:terminal];
    XCTAssertFalse([output containsString:@"a.txt"], @"%@", output);
    output = [self run:@"git nosuchcommand" terminal:terminal];
    XCTAssertTrue([output containsString:@"Command not found"], @"%@", output);
    output = [self run:@"echo still-alive" terminal:terminal];
    XCTAssertTrue([output containsString:@"still-alive"], @"%@", output);
    [terminal stop]; close(terminal.clientFD);
}

// `git restore` (patched in) and the exact command shape the rescue screen
// types for "Roll back to last good" on iOS (engine/rescue/rescue.js with
// rollbackBackup): move the code dir aside, check the last good tree out.
- (void)testRescueRollbackCommand {
    BerrryTerminalSession *terminal = [self terminal];
    [self run:@"mkdir repo" terminal:terminal];
    [self run:@"cd repo" terminal:terminal];
    [self run:@"git init" terminal:terminal];
    [self run:@"git config user.name T" terminal:terminal];
    [self run:@"git config user.email t@example.com" terminal:terminal];
    [self run:@"mkdir -p code/sub other" terminal:terminal];
    [self run:@"echo good > code/a.js" terminal:terminal];
    [self run:@"echo keep > code/sub/b.js" terminal:terminal];
    [self run:@"echo o > other/o.txt" terminal:terminal];
    [self run:@"git add code other" terminal:terminal];
    [self run:@"git commit -m good" terminal:terminal];
    NSString *good = [[self run:@"git rev-parse HEAD" terminal:terminal]
                      stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    XCTAssertEqual(good.length, 40u, @"%@", good);
    [self run:@"echo bad > code/a.js" terminal:terminal];
    [self run:@"echo new > code/c.js" terminal:terminal];
    [self run:@"git add code/a.js code/c.js" terminal:terminal];
    [self run:@"git commit -m bad" terminal:terminal];
    [self run:@"echo dirty >> code/a.js" terminal:terminal];
    [self run:@"echo untracked > code/u.js" terminal:terminal];
    [self run:@"echo otherdirty >> other/o.txt" terminal:terminal];

    // Plain restore of one file from HEAD (worktree only).
    NSString *output = [self run:@"git restore -- other/o.txt" terminal:terminal];
    XCTAssertFalse([output containsString:@"rror"], @"%@", output);
    output = [self run:@"cat other/o.txt" terminal:terminal];
    XCTAssertEqualObjects(output, @"o\n");
    [self run:@"echo otherdirty >> other/o.txt" terminal:terminal];

    NSString *repo = [self.directory stringByAppendingPathComponent:@"repo"];
    NSString *backup = [self.directory stringByAppendingPathComponent:@"rescue-backup"];
    // The shape rescue.js types with rollbackBackup (a native `&&` list,
    // git -C, no cd). Before the terminal ran native lists itself, ios_system
    // stopped after `mkdir` and nothing was rolled back. Paths
    // are relative here only to stay under a terminal line's 1024 bytes
    // (the simulator's container paths are ~180 each; the device's rescue
    // screen types /Documents/... paths, about 330 bytes in all).
    NSString *line = [NSString stringWithFormat:
        @"mkdir -p 'rescue-backup' && echo \"Moving code aside...\" && "
        @"mv 'repo/code' 'rescue-backup/20261201-120000-code' && "
        @"git -C 'repo' restore --source=%@ --staged --worktree -- 'code' && echo && echo \"Rolled back code to %@.\" && "
        @"echo \"Your files are in rescue-backup/20261201-120000-code.\" && echo \"Tap Close, then Start Berrry OS.\"",
        good, [good substringToIndex:8]];
    [self run:@"cd .." terminal:terminal];
    output = [self run:line terminal:terminal];
    XCTAssertTrue([output containsString:@"Rolled back code to"], @"%@", output);
    XCTAssertTrue([output containsString:@"Tap Close"], @"%@", output);
    XCTAssertEqualObjects([NSString stringWithContentsOfFile:[repo stringByAppendingPathComponent:@"code/a.js"]
                                                    encoding:NSUTF8StringEncoding error:nil], @"good\n");
    XCTAssertTrue([NSFileManager.defaultManager fileExistsAtPath:[repo stringByAppendingPathComponent:@"code/sub/b.js"]]);
    XCTAssertFalse([NSFileManager.defaultManager fileExistsAtPath:[repo stringByAppendingPathComponent:@"code/c.js"]]);
    XCTAssertFalse([NSFileManager.defaultManager fileExistsAtPath:[repo stringByAppendingPathComponent:@"code/u.js"]]);
    // Nothing lost: tracked edits and the untracked file are in the backup.
    NSString *moved = [backup stringByAppendingPathComponent:@"20261201-120000-code"];
    XCTAssertEqualObjects([NSString stringWithContentsOfFile:[moved stringByAppendingPathComponent:@"a.js"]
                                                    encoding:NSUTF8StringEncoding error:nil], @"bad\ndirty\n");
    XCTAssertTrue([NSFileManager.defaultManager fileExistsAtPath:[moved stringByAppendingPathComponent:@"u.js"]]);
    // Work outside the code dir is left alone; the index matches the last good tree.
    output = [self run:@"git -C repo status --porcelain" terminal:terminal];
    XCTAssertTrue([output containsString:@" M other/o.txt"], @"%@", output);
    XCTAssertTrue([output containsString:@"D  code/c.js"], @"%@", output);
    XCTAssertTrue([output containsString:@"M  code/a.js"], @"%@", output);
    XCTAssertFalse([output containsString:@"code/u.js"], @"%@", output);
    [terminal stop]; close(terminal.clientFD);
}

- (void)testDirectoryOptionDoesNotMoveTerminal {
    BerrryTerminalSession *terminal = [self terminal];
    [self run:@"mkdir repo" terminal:terminal];
    [self run:@"git -C repo init" terminal:terminal];
    XCTAssertTrue([NSFileManager.defaultManager fileExistsAtPath:[self.directory stringByAppendingPathComponent:@"repo/.git/HEAD"]]);
    NSString *output = [self run:@"pwd" terminal:terminal];
    XCTAssertTrue([output containsString:self.directory.lastPathComponent] && ![output containsString:@"/repo"], @"%@", output);
    output = [self run:@"git -C repo rev-parse --show-toplevel" terminal:terminal];
    XCTAssertTrue([output hasSuffix:@"/repo\n"], @"%@", output);
    [terminal stop]; close(terminal.clientFD);
}

// The calls Claude Code makes, through the same exact-argv process API the
// in-app Claude host (and Codex) use for child processes.
- (void)testClaudeCodeProbesThroughProcessAPI {
    NSString *repo = [self.directory stringByAppendingPathComponent:@"repo"];
    NSString *home = [self.directory stringByAppendingPathComponent:@"home"];
    [NSFileManager.defaultManager createDirectoryAtPath:repo withIntermediateDirectories:YES attributes:nil error:nil];
    XCTAssertEqual(([self status:@[@"git", @"init"] cwd:repo output:NULL]), 0);
    [@"one\n" writeToFile:[repo stringByAppendingPathComponent:@"f.txt"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    [NSFileManager.defaultManager createDirectoryAtPath:[repo stringByAppendingPathComponent:@"sub"] withIntermediateDirectories:YES attributes:nil error:nil];
    XCTAssertEqual(([self status:@[@"git", @"add", @"f.txt"] cwd:repo output:NULL]), 0);
    NSString *output;
    XCTAssertEqual(([self status:@[@"git", @"-c", @"user.name=T", @"-c", @"user.email=t@t", @"commit", @"-m", @"init"] cwd:repo output:&output]), 0, @"%@", output);
    [@"two\n" writeToFile:[repo stringByAppendingPathComponent:@"f.txt"] atomically:YES encoding:NSUTF8StringEncoding error:nil];

    XCTAssertEqual(([self status:@[@"git", @"--no-optional-locks", @"status", @"--porcelain"] cwd:repo output:&output]), 0, @"%@", output);
    XCTAssertTrue([output containsString:@" M f.txt"], @"%@", output);
    XCTAssertEqual(([self status:@[@"git", @"rev-parse", @"--show-toplevel"] cwd:[repo stringByAppendingPathComponent:@"sub"] output:&output]), 0, @"%@", output);
    // On a device the temp dir is /var/... and git reports the real path,
    // /private/var/...; compare with that prefix dropped.
    if ([output hasPrefix:@"/private/"] && ![repo hasPrefix:@"/private/"]) output = [output substringFromIndex:8];
    XCTAssertEqualObjects(output, [repo stringByAppendingString:@"\n"]);
    XCTAssertEqual(([self status:@[@"git", @"rev-parse", @"--is-inside-work-tree"] cwd:repo output:&output]), 0, @"%@", output);
    XCTAssertEqualObjects(output, @"true\n");
    XCTAssertEqual(([self status:@[@"git", @"rev-parse", @"--abbrev-ref", @"HEAD"] cwd:repo output:&output]), 0, @"%@", output);
    NSString *branch = [output stringByTrimmingCharactersInSet:NSCharacterSet.newlineCharacterSet];
    XCTAssertTrue([branch isEqual:@"master"] || [branch isEqual:@"main"], @"%@", output);
    XCTAssertEqual(([self status:@[@"git", @"branch", @"--show-current"] cwd:repo output:&output]), 0, @"%@", output);
    XCTAssertEqualObjects(output, [branch stringByAppendingString:@"\n"]);
    XCTAssertEqual(([self status:@[@"git", @"rev-parse", @"HEAD"] cwd:repo output:&output]), 0, @"%@", output);
    XCTAssertEqual(output.length, (NSUInteger)41, @"%@", output);
    XCTAssertEqual(([self status:@[@"git", @"log", @"--oneline", @"-n", @"5"] cwd:repo output:&output]), 0, @"%@", output);
    // One line: a 7-digit abbreviated id, as git prints by default.
    XCTAssertTrue([output hasSuffix:@" init\n"] && output.length == 13, @"%@", output);
    XCTAssertEqual(([self status:@[@"git", @"diff", @"HEAD"] cwd:repo output:&output]), 0, @"%@", output);
    XCTAssertTrue([output containsString:@"-one"] && [output containsString:@"+two"], @"%@", output);
    XCTAssertEqual(([self status:@[@"git", @"--no-pager", @"diff", @"--stat"] cwd:repo output:&output]), 0, @"%@", output);
    XCTAssertTrue([output containsString:@"f.txt"], @"%@", output);
    XCTAssertEqual(([self status:@[@"git", @"remote", @"add", @"origin", @"https://example.com/r.git"] cwd:repo output:&output]), 0, @"%@", output);
    XCTAssertEqual(([self status:@[@"git", @"remote", @"get-url", @"origin"] cwd:repo output:&output]), 0, @"%@", output);
    XCTAssertEqualObjects(output, @"https://example.com/r.git\n");
    XCTAssertEqual(([self status:@[@"git", @"remote", @"-v"] cwd:repo output:&output]), 0, @"%@", output);
    XCTAssertTrue([output containsString:@"origin\thttps://example.com/r.git (fetch)"], @"%@", output);
    XCTAssertEqual(([self status:@[@"git", @"remote"] cwd:repo output:&output]), 0, @"%@", output);
    XCTAssertEqualObjects(output, @"origin\n");
    XCTAssertEqual(([self status:@[@"git", @"config", @"--get", @"remote.origin.url"] cwd:repo output:&output]), 0, @"%@", output);
    XCTAssertEqualObjects(output, @"https://example.com/r.git\n");
    XCTAssertNotEqual(([self status:@[@"git", @"remote", @"get-url", @"upstream"] cwd:repo output:&output]), 0, @"%@", output);
    // Claude Code fires several probes at once; lg2 runs them as concurrent
    // in-process jobs sharing one libgit2.
    __block int failures = 0;
    dispatch_apply(8, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^(size_t i) {
        NSString *result;
        NSArray *probe = i % 2 ? @[@"git", @"status", @"--porcelain"] : @[@"git", @"log", @"--oneline", @"-n", @"5"];
        int code = [self status:probe cwd:repo output:&result];
        if (code || !result.length) @synchronized (self) { failures++; }
    });
    XCTAssertEqual(failures, 0);
    // Outside a repository: nonzero, as Claude Code expects.
    XCTAssertNotEqual(([self status:@[@"git", @"status", @"--porcelain"] cwd:home output:&output]), 0, @"%@", output);
    // Unsupported flags fail loudly instead of being misread as a command.
    XCTAssertNotEqual(([self status:@[@"git", @"--bogus", @"status"] cwd:repo output:&output]), 0, @"%@", output);
}

// Network: a tiny public repository over HTTPS. Skipped offline.
- (void)testHTTPSCloneWhenOnline {
    NSString *output;
    int status = [self status:@[@"git", @"clone", @"https://github.com/octocat/Hello-World.git", @"hello"]
                          cwd:self.directory output:&output];
    if (status && ([output containsString:@"resolve"] || [output containsString:@"connect"] ||
                   [output containsString:@"network"] || [output containsString:@"offline"]))
        XCTSkip(@"Network unavailable: %@", output);
    XCTAssertEqual(status, 0, @"%@", output);
    NSString *clone = [self.directory stringByAppendingPathComponent:@"hello"];
    XCTAssertTrue([NSFileManager.defaultManager fileExistsAtPath:[clone stringByAppendingPathComponent:@"README"]], @"%@", output);
    XCTAssertEqual(([self status:@[@"git", @"log", @"--oneline", @"-n", @"1"] cwd:clone output:&output]), 0, @"%@", output);
    XCTAssertTrue(output.length > 8, @"%@", output);
}

// SSH needs a server. The simulator shares the Mac's network and file system,
// so a throwaway sshd on 127.0.0.1 serves a bare repository; xcodebuild hands
// its details over as TEST_RUNNER_-prefixed variables (see
// docs/ios-berrry-os.md). Skipped when they are not set.
- (NSDictionary<NSString *, NSString *> *)sshServer {
    NSDictionary *env = NSProcessInfo.processInfo.environment;
    NSArray *keys = @[@"BERRRY_SSH_TEST_URL", @"BERRRY_SSH_TEST_REPO", @"BERRRY_SSH_TEST_AUTHORIZED_KEYS",
                      @"BERRRY_SSH_TEST_ED25519_KEY", @"BERRRY_SSH_TEST_RSA_KEY"];
    for (NSString *key in keys)
        if (![env[key] length]) { XCTSkip(@"%@ is not set; no test sshd", key); return nil; }
    NSString *original = [NSString stringWithContentsOfFile:env[@"BERRRY_SSH_TEST_AUTHORIZED_KEYS"]
                                                   encoding:NSUTF8StringEncoding error:nil];
    XCTAssertNotNil(original);
    [self addTeardownBlock:^{
        [original writeToFile:env[@"BERRRY_SSH_TEST_AUTHORIZED_KEYS"] atomically:NO
                     encoding:NSUTF8StringEncoding error:nil];
    }];
    return env;
}
- (NSString *)sshDir {
    return [self.directory stringByAppendingPathComponent:@"home/.ssh"];
}
- (void)authorize:(NSString *)publicKeyPath server:(NSDictionary *)server {
    NSString *line = [NSString stringWithContentsOfFile:publicKeyPath encoding:NSUTF8StringEncoding error:nil];
    XCTAssertTrue([line hasPrefix:@"ssh-"], @"%@", line);
    NSFileHandle *file = [NSFileHandle fileHandleForWritingAtPath:server[@"BERRRY_SSH_TEST_AUTHORIZED_KEYS"]];
    [file seekToEndOfFile];
    [file writeData:[line dataUsingEncoding:NSUTF8StringEncoding]];
    [file closeFile];
}
- (void)installKey:(NSString *)source as:(NSString *)name {
    [NSFileManager.defaultManager createDirectoryAtPath:self.sshDir withIntermediateDirectories:YES attributes:nil error:nil];
    NSString *target = [self.sshDir stringByAppendingPathComponent:name];
    XCTAssertTrue([NSFileManager.defaultManager copyItemAtPath:source toPath:target error:nil]);
    [NSFileManager.defaultManager setAttributes:@{NSFilePosixPermissions: @0600} ofItemAtPath:target error:nil];
}
- (NSString *)headOf:(NSString *)repo {
    return [self headOf:repo at:@"HEAD"];
}
- (NSString *)headOf:(NSString *)repo at:(NSString *)rev {
    NSString *output;
    XCTAssertEqual(([self status:@[@"git", @"rev-parse", rev] cwd:repo output:&output]), 0, @"%@", output);
    return [output stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
}

// ssh-keygen makes a key, the server is told about it, and clone / push /
// fetch run over ssh:// with it. The first connection records the host key
// (accept-new); later ones match it silently.
- (void)testSSHCloneFetchPushWithGeneratedKey {
    NSDictionary *server = [self sshServer];
    NSString *url = server[@"BERRRY_SSH_TEST_URL"], *output;
    NSString *key = [self.sshDir stringByAppendingPathComponent:@"id_ed25519"];

    XCTAssertEqual(([self status:@[@"ssh-keygen", @"-t", @"ed25519", @"-N", @"", @"-C", @"ios-test"] cwd:self.directory output:&output]), 0, @"%@", output);
    XCTAssertTrue([output containsString:@"The key fingerprint is:\nSHA256:"], @"%@", output);
    NSDictionary *attributes = [NSFileManager.defaultManager attributesOfItemAtPath:key error:nil];
    XCTAssertEqual([attributes[NSFilePosixPermissions] intValue], 0600);
    NSString *privateText = [NSString stringWithContentsOfFile:key encoding:NSUTF8StringEncoding error:nil];
    XCTAssertTrue([privateText hasPrefix:@"-----BEGIN OPENSSH PRIVATE KEY-----\n"], @"%@", privateText);
    NSString *publicText = [NSString stringWithContentsOfFile:[key stringByAppendingString:@".pub"] encoding:NSUTF8StringEncoding error:nil];
    XCTAssertTrue([publicText hasPrefix:@"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA"] && [publicText hasSuffix:@" ios-test\n"], @"%@", publicText);
    // Never overwrites, never prompts.
    XCTAssertNotEqual(([self status:@[@"ssh-keygen", @"-q", @"-t", @"ed25519", @"-N", @""] cwd:self.directory output:&output]), 0, @"%@", output);
    XCTAssertTrue([output containsString:@"already exists"], @"%@", output);
    XCTAssertNotEqual(([self status:@[@"ssh-keygen", @"-t", @"rsa", @"-f", [self.sshDir stringByAppendingPathComponent:@"x"]] cwd:self.directory output:&output]), 0, @"%@", output);
    XCTAssertEqual(([self status:@[@"ssh-keygen", @"-l", @"-f", key] cwd:self.directory output:&output]), 0, @"%@", output);
    XCTAssertTrue([output hasPrefix:@"256 SHA256:"] && [output hasSuffix:@" ios-test (ED25519)\n"], @"%@", output);
    XCTAssertEqual(([self status:@[@"ssh-keygen", @"-y", @"-f", key] cwd:self.directory output:&output]), 0, @"%@", output);
    XCTAssertEqualObjects(output, [[publicText substringToIndex:[publicText rangeOfString:@" ios-test"].location] stringByAppendingString:@"\n"]);
    [self authorize:[key stringByAppendingString:@".pub"] server:server];

    // clone: unknown host -> accepted, fingerprint printed, known_hosts written.
    XCTAssertEqual(([self status:@[@"git", @"clone", url, @"one"] cwd:self.directory output:&output]), 0, @"%@", output);
    XCTAssertTrue([output containsString:@"Warning: Permanently added '127.0.0.1' (ED25519)"], @"%@", output);
    XCTAssertTrue([output containsString:@"Host key fingerprint is SHA256:"], @"%@", output);
    NSString *knownHosts = [NSString stringWithContentsOfFile:[self.sshDir stringByAppendingPathComponent:@"known_hosts"]
                                                     encoding:NSUTF8StringEncoding error:nil];
    NSString *port = [NSURL URLWithString:url].port.stringValue;
    XCTAssertTrue(([knownHosts hasPrefix:[NSString stringWithFormat:@"[127.0.0.1]:%@ ssh-ed25519 AAAA", port]]), @"%@", knownHosts);
    NSString *one = [self.directory stringByAppendingPathComponent:@"one"];
    XCTAssertTrue([NSFileManager.defaultManager fileExistsAtPath:[one stringByAppendingPathComponent:@"README"]], @"%@", output);

    // push a new branch and the main branch.
    [@"from ios\n" writeToFile:[one stringByAppendingPathComponent:@"ios.txt"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    XCTAssertEqual(([self status:@[@"git", @"add", @"ios.txt"] cwd:one output:&output]), 0, @"%@", output);
    XCTAssertEqual(([self status:@[@"git", @"-c", @"user.name=iOS", @"-c", @"user.email=ios@example.com", @"commit", @"-m", @"from ios"] cwd:one output:&output]), 0, @"%@", output);
    NSString *head = [self headOf:one];
    XCTAssertEqual(([self status:@[@"git", @"push", @"origin", @"refs/heads/main:refs/heads/from-ios"] cwd:one output:&output]), 0, @"%@", output);
    XCTAssertFalse([output containsString:@"Permanently added"], @"%@", output);
    XCTAssertEqual(([self status:@[@"git", @"push", @"origin", @"refs/heads/main:refs/heads/main"] cwd:one output:&output]), 0, @"%@", output);
    NSString *repo = server[@"BERRRY_SSH_TEST_REPO"];
    NSString *remoteRef = [NSString stringWithContentsOfFile:[repo stringByAppendingPathComponent:@"refs/heads/from-ios"]
                                                    encoding:NSUTF8StringEncoding error:nil];
    XCTAssertEqualObjects([remoteRef stringByTrimmingCharactersInSet:NSCharacterSet.newlineCharacterSet], head);

    // A second clone made before another push sees it through fetch.
    XCTAssertEqual(([self status:@[@"git", @"clone", url, @"two"] cwd:self.directory output:&output]), 0, @"%@", output);
    NSString *two = [self.directory stringByAppendingPathComponent:@"two"];
    XCTAssertEqualObjects([self headOf:two], head);
    [@"again\n" writeToFile:[one stringByAppendingPathComponent:@"ios.txt"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    XCTAssertEqual(([self status:@[@"git", @"add", @"ios.txt"] cwd:one output:&output]), 0, @"%@", output);
    XCTAssertEqual(([self status:@[@"git", @"-c", @"user.name=iOS", @"-c", @"user.email=ios@example.com", @"commit", @"-m", @"again"] cwd:one output:&output]), 0, @"%@", output);
    NSString *head2 = [self headOf:one];
    XCTAssertNotEqualObjects(head2, head);
    XCTAssertEqual(([self status:@[@"git", @"push", @"origin", @"refs/heads/main:refs/heads/main"] cwd:one output:&output]), 0, @"%@", output);
    XCTAssertEqual(([self status:@[@"git", @"fetch"] cwd:two output:&output]), 0, @"%@", output);
    XCTAssertEqual(([self status:@[@"git", @"rev-parse", @"origin/main"] cwd:two output:&output]), 0, @"%@", output);
    XCTAssertEqualObjects([output stringByTrimmingCharactersInSet:NSCharacterSet.newlineCharacterSet], head2);
    XCTAssertEqual(([self status:@[@"git", @"rev-parse", @"origin/from-ios"] cwd:two output:&output]), 0, @"%@", output);
    XCTAssertEqualObjects([output stringByTrimmingCharactersInSet:NSCharacterSet.newlineCharacterSet], head);
    XCTAssertEqual(([self status:@[@"git", @"ls-remote", @"origin"] cwd:two output:&output]), 0, @"%@", output);
    XCTAssertTrue([output containsString:head2], @"%@", output);
    // known_hosts still has exactly the one entry.
    knownHosts = [NSString stringWithContentsOfFile:[self.sshDir stringByAppendingPathComponent:@"known_hosts"]
                                           encoding:NSUTF8StringEncoding error:nil];
    XCTAssertEqual([knownHosts componentsSeparatedByString:@"\n"].count, (NSUInteger)2, @"%@", knownHosts);
}

// Keys made by the Mac's OpenSSH ssh-keygen; the first default key the
// server rejects falls through to the next (id_ed25519, then id_rsa).
- (void)testSSHOpenSSHKeysAndFallback {
    NSDictionary *server = [self sshServer];
    NSString *url = server[@"BERRRY_SSH_TEST_URL"], *output;

    // No key at all: a clear hint instead of a prompt.
    XCTAssertNotEqual(([self status:@[@"git", @"clone", url, @"none"] cwd:self.directory output:&output]), 0, @"%@", output);
    XCTAssertTrue([output containsString:@"ssh-keygen -t ed25519"], @"%@", output);

    [self installKey:server[@"BERRRY_SSH_TEST_ED25519_KEY"] as:@"id_ed25519"];
    XCTAssertEqual(([self status:@[@"git", @"clone", url, @"ed"] cwd:self.directory output:&output]), 0, @"%@", output);

    // An unknown id_ed25519 (generated here, never authorized), then OpenSSH's RSA key.
    [NSFileManager.defaultManager removeItemAtPath:[self.sshDir stringByAppendingPathComponent:@"id_ed25519"] error:nil];
    XCTAssertEqual(([self status:@[@"ssh-keygen", @"-q", @"-N", @""] cwd:self.directory output:&output]), 0, @"%@", output);
    [self installKey:server[@"BERRRY_SSH_TEST_RSA_KEY"] as:@"id_rsa"];
    XCTAssertEqual(([self status:@[@"git", @"clone", url, @"rsa"] cwd:self.directory output:&output]), 0, @"%@", output);
    XCTAssertTrue([NSFileManager.defaultManager fileExistsAtPath:[self.directory stringByAppendingPathComponent:@"rsa/README"]], @"%@", output);

    // Only rejected keys: fails, does not loop.
    [NSFileManager.defaultManager removeItemAtPath:[self.sshDir stringByAppendingPathComponent:@"id_rsa"] error:nil];
    XCTAssertNotEqual(([self status:@[@"git", @"clone", url, @"denied"] cwd:self.directory output:&output]), 0, @"%@", output);
    XCTAssertTrue([output containsString:@"Permission denied"], @"%@", output);
}

// A host key that differs from known_hosts is refused, and the file is left alone.
- (void)testSSHChangedHostKeyIsRefused {
    NSDictionary *server = [self sshServer];
    NSString *url = server[@"BERRRY_SSH_TEST_URL"], *output;
    [self installKey:server[@"BERRRY_SSH_TEST_ED25519_KEY"] as:@"id_ed25519"];
    // Some other Ed25519 public key, filed under this server's name.
    NSString *other = [NSString stringWithContentsOfFile:[server[@"BERRRY_SSH_TEST_ED25519_KEY"] stringByAppendingString:@".pub"]
                                                encoding:NSUTF8StringEncoding error:nil];
    NSArray *fields = [other componentsSeparatedByString:@" "];
    NSString *port = [NSURL URLWithString:url].port.stringValue;
    NSString *line = [NSString stringWithFormat:@"[127.0.0.1]:%@ %@ %@\n", port, fields[0], fields[1]];
    NSString *knownHostsPath = [self.sshDir stringByAppendingPathComponent:@"known_hosts"];
    [line writeToFile:knownHostsPath atomically:YES encoding:NSUTF8StringEncoding error:nil];
    XCTAssertNotEqual(([self status:@[@"git", @"clone", url, @"changed"] cwd:self.directory output:&output]), 0, @"%@", output);
    XCTAssertTrue([output containsString:@"does not match"], @"%@", output);
    XCTAssertFalse([output containsString:@"Permanently added"], @"%@", output);
    XCTAssertEqualObjects([NSString stringWithContentsOfFile:knownHostsPath encoding:NSUTF8StringEncoding error:nil], line);
    XCTAssertFalse([NSFileManager.defaultManager fileExistsAtPath:[self.directory stringByAppendingPathComponent:@"changed/README"]]);
}

- (NSString *)sshPort:(NSDictionary *)server {
    return [NSURL URLWithString:server[@"BERRRY_SSH_TEST_URL"]].port.stringValue;
}
- (void)writeSSHConfig:(NSString *)text {
    [NSFileManager.defaultManager createDirectoryAtPath:self.sshDir withIntermediateDirectories:YES attributes:nil error:nil];
    XCTAssertTrue([text writeToFile:[self.sshDir stringByAppendingPathComponent:@"config"] atomically:YES
                           encoding:NSUTF8StringEncoding error:nil]);
}
- (NSString *)contentsOf:(NSString *)path {
    return [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil];
}

// ~/.ssh/config: an scp-style remote whose host is a Host alias gets its
// HostName, Port, User and IdentityFile from the file; the first value for
// an option wins, IdentityFile accumulates across blocks (missing files are
// skipped), globs and negation select blocks, unknown options are ignored,
// and a port in an ssh:// URL beats the configured one.
- (void)testSSHConfigHostAliasScpStyle {
    NSDictionary *server = [self sshServer];
    NSString *repo = server[@"BERRRY_SSH_TEST_REPO"], *port = [self sshPort:server], *output;
    // A non-default name: only IdentityFile can find it.
    [self installKey:server[@"BERRRY_SSH_TEST_ED25519_KEY"] as:@"work_key"];
    [self writeSSHConfig:[NSString stringWithFormat:
        @"# leading comment\n"
         "ServerAliveInterval 30\n"
         "Host unrelated\n"
         "    HostName 192.0.2.1\n"
         "    Port 1\n"
         "Host nothing-here testalias \"quoted-alias\"   # trailing comment\n"
         "\tHostName=127.0.0.1\n"
         "\tPort = %@\n"
         "\tuser vg\n"
         "\tIdentityFile ~/.ssh/missing_key\n"
         "\tForwardAgent yes\n"
         "\tSomeOptionNobodyKnows whatever\n"
         "Host test*\n"
         "\tHostName 192.0.2.1\n"
         "\tPort 1\n"
         "\tUser wrong\n"
         "\tIdentityFile %%d/.ssh/work_key\n"
         "Host quoted-*\n"
         "\tIdentityFile ~/.ssh/work_key\n"
         "Match all\n"
         "\tPort 2\n"
         "Host gl?b-* !glob-off\n"
         "\tHostName 127.0.0.1\n"
         "\tPort %@\n"
         "\tUser vg\n"
         "\tIdentityFile work_key\n"
         "Include ~/.ssh/config.d/*\n", port, port]];

    XCTAssertEqual(([self status:@[@"git", @"clone", [@"testalias:" stringByAppendingString:repo], @"alias"]
                             cwd:self.directory output:&output]), 0, @"%@", output);
    XCTAssertTrue([output containsString:@"Warning: Permanently added '127.0.0.1' (ED25519)"], @"%@", output);
    XCTAssertTrue([[self contentsOf:[self.sshDir stringByAppendingPathComponent:@"known_hosts"]]
                   hasPrefix:([NSString stringWithFormat:@"[127.0.0.1]:%@ ssh-ed25519 ", port])]);
    XCTAssertTrue([NSFileManager.defaultManager fileExistsAtPath:[self.directory stringByAppendingPathComponent:@"alias/README"]], @"%@", output);
    // The clone's origin keeps the alias; fetch goes through it again.
    XCTAssertEqual(([self status:@[@"git", @"fetch"] cwd:[self.directory stringByAppendingPathComponent:@"alias"] output:&output]), 0, @"%@", output);
    XCTAssertFalse([output containsString:@"Permanently added"], @"%@", output);

    // user@alias:path, the quoted pattern, a ? glob, and an ssh:// URL without a port.
    XCTAssertEqual(([self status:@[@"git", @"clone", [@"vg@quoted-alias:" stringByAppendingString:repo], @"user-alias"]
                             cwd:self.directory output:&output]), 0, @"%@", output);
    XCTAssertEqual(([self status:@[@"git", @"ls-remote", [@"glob-on:" stringByAppendingString:repo]]
                             cwd:self.directory output:&output]), 0, @"%@", output);
    XCTAssertTrue([output containsString:@"refs/heads/main"], @"%@", output);
    XCTAssertEqual(([self status:@[@"git", @"ls-remote", [@"ssh://testalias" stringByAppendingString:repo]]
                             cwd:self.directory output:&output]), 0, @"%@", output);
    // Negated: glob-off matches no block, so its name is looked up as is.
    XCTAssertNotEqual(([self status:@[@"git", @"ls-remote", [@"glob-off:" stringByAppendingString:repo]]
                                cwd:self.directory output:&output]), 0, @"%@", output);
    // An explicit URL port wins over Port (nothing listens on 1).
    XCTAssertNotEqual(([self status:@[@"git", @"ls-remote", [@"ssh://testalias:1" stringByAppendingString:repo]]
                                cwd:self.directory output:&output]), 0, @"%@", output);
    // A URL user wins over User: "nobody" is not allowed in.
    XCTAssertNotEqual(([self status:@[@"git", @"ls-remote", [@"nobody@testalias:" stringByAppendingString:repo]]
                                cwd:self.directory output:&output]), 0, @"%@", output);
    // Only missing IdentityFiles configured: says so instead of trying the defaults.
    [self installKey:server[@"BERRRY_SSH_TEST_ED25519_KEY"] as:@"id_ed25519"];
    [self writeSSHConfig:[NSString stringWithFormat:
        @"Host testalias\n HostName 127.0.0.1\n Port %@\n User vg\n IdentityFile ~/.ssh/nope\n", port]];
    XCTAssertNotEqual(([self status:@[@"git", @"ls-remote", [@"testalias:" stringByAppendingString:repo]]
                                cwd:self.directory output:&output]), 0, @"%@", output);
    XCTAssertTrue([output containsString:@"IdentityFile"], @"%@", output);
}

// StrictHostKeyChecking yes / no and UserKnownHostsFile.
- (void)testSSHConfigStrictHostKeyChecking {
    NSDictionary *server = [self sshServer];
    NSString *repo = server[@"BERRRY_SSH_TEST_REPO"], *port = [self sshPort:server], *output;
    [self installKey:server[@"BERRRY_SSH_TEST_ED25519_KEY"] as:@"id_ed25519"];
    NSString *custom = [self.directory stringByAppendingPathComponent:@"home/custom/hosts"];
    [self writeSSHConfig:[NSString stringWithFormat:
        @"Host strict loose\n HostName 127.0.0.1\n Port %@\n User vg\n UserKnownHostsFile ~/custom/hosts ~/custom/other\n"
         "Host strict\n StrictHostKeyChecking yes\n"
         "Host loose\n StrictHostKeyChecking=no\n"
         "Host *\n StrictHostKeyChecking accept-new\n", port]];

    // yes + unknown host: refused, nothing written.
    XCTAssertNotEqual(([self status:@[@"git", @"ls-remote", [@"strict:" stringByAppendingString:repo]]
                                cwd:self.directory output:&output]), 0, @"%@", output);
    XCTAssertTrue([output containsString:@"Host key verification failed"], @"%@", output);
    XCTAssertFalse([NSFileManager.defaultManager fileExistsAtPath:custom]);

    // no + unknown host: accepted and recorded in the custom file (its directory is created).
    XCTAssertEqual(([self status:@[@"git", @"ls-remote", [@"loose:" stringByAppendingString:repo]]
                             cwd:self.directory output:&output]), 0, @"%@", output);
    NSString *recorded = [self contentsOf:custom];
    XCTAssertTrue(([recorded hasPrefix:[NSString stringWithFormat:@"[127.0.0.1]:%@ ssh-ed25519 ", port]]), @"%@", recorded);
    XCTAssertFalse([NSFileManager.defaultManager fileExistsAtPath:[self.sshDir stringByAppendingPathComponent:@"known_hosts"]]);
    // ...and now yes is satisfied.
    XCTAssertEqual(([self status:@[@"git", @"ls-remote", [@"strict:" stringByAppendingString:repo]]
                             cwd:self.directory output:&output]), 0, @"%@", output);

    // A changed key: no warns and connects without touching the file; yes refuses.
    NSString *other = [self contentsOf:[server[@"BERRRY_SSH_TEST_ED25519_KEY"] stringByAppendingString:@".pub"]];
    NSArray *fields = [other componentsSeparatedByString:@" "];
    NSString *wrong = [NSString stringWithFormat:@"[127.0.0.1]:%@ %@ %@\n", port, fields[0], fields[1]];
    [wrong writeToFile:custom atomically:YES encoding:NSUTF8StringEncoding error:nil];
    XCTAssertEqual(([self status:@[@"git", @"ls-remote", [@"loose:" stringByAppendingString:repo]]
                             cwd:self.directory output:&output]), 0, @"%@", output);
    XCTAssertTrue([output containsString:@"does not match known_hosts; connecting anyway"], @"%@", output);
    XCTAssertEqualObjects([self contentsOf:custom], wrong);
    XCTAssertNotEqual(([self status:@[@"git", @"ls-remote", [@"strict:" stringByAppendingString:repo]]
                                cwd:self.directory output:&output]), 0, @"%@", output);
    XCTAssertTrue([output containsString:@"does not match"], @"%@", output);

    // Every listed file is read: the right key in the second one is enough.
    [recorded writeToFile:[self.directory stringByAppendingPathComponent:@"home/custom/other"] atomically:YES
                 encoding:NSUTF8StringEncoding error:nil];
    [@"" writeToFile:custom atomically:YES encoding:NSUTF8StringEncoding error:nil];
    XCTAssertEqual(([self status:@[@"git", @"ls-remote", [@"strict:" stringByAppendingString:repo]]
                             cwd:self.directory output:&output]), 0, @"%@", output);
}

// known_hosts lines libssh2 cannot read (markers, other key types, junk)
// are skipped instead of breaking every connection, and appending a new host
// leaves them in place byte for byte.
- (void)testSSHKnownHostsWithUnsupportedLines {
    NSDictionary *server = [self sshServer];
    NSString *url = server[@"BERRRY_SSH_TEST_URL"], *port = [self sshPort:server], *output;
    [self installKey:server[@"BERRRY_SSH_TEST_ED25519_KEY"] as:@"id_ed25519"];
    NSString *ed = @"AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
    NSString *original = [NSString stringWithFormat:
        @"# a comment\n"
         "\n"
         "@cert-authority *.example.com ssh-ed25519 %@\n"
         "@revoked other.example.com ssh-ed25519 %@\n"
         "github.com sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29tAAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJlAAAABHNzaDo=\n"
         "example.org ssh-ed448 AAAACXNzaC1lZDQ0OAAAADnUZq0wPzB3Md1Tx4WgQ5W7kNYk4ZSJYz5Q6mXo3Y0XQ1o9X7O9WQvHq7q9w0lQmEeA=\n"
         "this line is malformed\n"
         "lonelyhost\n"
         "[127.0.0.1]:%@ ssh-ed25519 !!!not-base64!!!\n"
         "[127.0.0.1]:%@ ssh-ed25519 AAAAC3NzaC1yc2EAAAAD\n"
         "|1|garbage|hash ssh-rsa\n"
         "example.net ssh-ed25519 %@ comment with spaces", ed, ed, port, port, ed];
    NSString *path = [self.sshDir stringByAppendingPathComponent:@"known_hosts"];
    XCTAssertTrue([original writeToFile:path atomically:YES encoding:NSUTF8StringEncoding error:nil]);

    XCTAssertEqual(([self status:@[@"git", @"clone", url, @"one"] cwd:self.directory output:&output]), 0, @"%@", output);
    XCTAssertTrue([output containsString:@"Permanently added"], @"%@", output);
    NSString *now = [self contentsOf:path];
    XCTAssertTrue([now hasPrefix:[original stringByAppendingString:@"\n"]], @"%@", now);
    NSString *added = [now substringFromIndex:original.length + 1];
    XCTAssertTrue(([added hasPrefix:[NSString stringWithFormat:@"[127.0.0.1]:%@ ssh-ed25519 ", port]]), @"%@", added);
    XCTAssertEqual([added componentsSeparatedByString:@"\n"].count, (NSUInteger)2, @"%@", added);
    // The appended line is found among the junk next time.
    XCTAssertEqual(([self status:@[@"git", @"ls-remote", url] cwd:self.directory output:&output]), 0, @"%@", output);
    XCTAssertFalse([output containsString:@"Permanently added"], @"%@", output);
    XCTAssertEqualObjects([self contentsOf:path], now);

    // Same host under two key types (the other one is someone else's RSA key): matches.
    NSString *rsa = [[[self contentsOf:[server[@"BERRRY_SSH_TEST_RSA_KEY"] stringByAppendingString:@".pub"]]
                      componentsSeparatedByString:@" "] objectAtIndex:1];
    NSString *mixed = [NSString stringWithFormat:@"[127.0.0.1]:%@ ssh-rsa %@\n%@", port, rsa, added];
    [mixed writeToFile:path atomically:YES encoding:NSUTF8StringEncoding error:nil];
    XCTAssertEqual(([self status:@[@"git", @"ls-remote", url] cwd:self.directory output:&output]), 0, @"%@", output);
    XCTAssertFalse([output containsString:@"Permanently added"], @"%@", output);

    // @revoked with the server's real key refuses it, whatever else is listed.
    NSString *hostKey = [[[self contentsOf:[[server[@"BERRRY_SSH_TEST_AUTHORIZED_KEYS"] stringByDeletingLastPathComponent]
                                            stringByAppendingPathComponent:@"host_ed25519.pub"]]
                          componentsSeparatedByString:@" "] objectAtIndex:1];
    [[NSString stringWithFormat:@"%@@revoked * ssh-ed25519 %@\n", mixed, hostKey]
        writeToFile:path atomically:YES encoding:NSUTF8StringEncoding error:nil];
    XCTAssertNotEqual(([self status:@[@"git", @"ls-remote", url] cwd:self.directory output:&output]), 0, @"%@", output);
    XCTAssertTrue([output containsString:@"revoked"], @"%@", output);
}

// pull = fetch + merge FETCH_HEAD. A fast-forward updates the branch and the
// working tree; a diverged branch is reported in the test log (see docs).
- (void)testSSHPull {
    NSDictionary *server = [self sshServer];
    NSString *url = server[@"BERRRY_SSH_TEST_URL"], *output;
    [self installKey:server[@"BERRRY_SSH_TEST_ED25519_KEY"] as:@"id_ed25519"];
    NSString *one = [self.directory stringByAppendingPathComponent:@"one"];
    NSString *two = [self.directory stringByAppendingPathComponent:@"two"];
    XCTAssertEqual(([self status:@[@"git", @"clone", url, @"one"] cwd:self.directory output:&output]), 0, @"%@", output);
    XCTAssertEqual(([self status:@[@"git", @"clone", url, @"two"] cwd:self.directory output:&output]), 0, @"%@", output);
    NSArray *identity = @[@"git", @"-c", @"user.name=iOS", @"-c", @"user.email=ios@example.com"];
    // The bare repository outlives a run: names and contents are unique per run.
    NSString *run = [NSUUID.UUID.UUIDString substringToIndex:8];
    NSString *pulled = [NSString stringWithFormat:@"pulled-%@.txt", run];
    NSString *remoteFile = [NSString stringWithFormat:@"remote-%@.txt", run];
    NSString *localFile = [NSString stringWithFormat:@"local-%@.txt", run];

    // Fast-forward.
    [@"one\n" writeToFile:[one stringByAppendingPathComponent:pulled] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    XCTAssertEqual(([self status:@[@"git", @"add", pulled] cwd:one output:&output]), 0, @"%@", output);
    XCTAssertEqual(([self status:[identity arrayByAddingObjectsFromArray:@[@"commit", @"-m", @"pull me"]] cwd:one output:&output]), 0, @"%@", output);
    XCTAssertEqual(([self status:@[@"git", @"push", @"origin", @"refs/heads/main:refs/heads/main"] cwd:one output:&output]), 0, @"%@", output);
    NSString *head = [self headOf:one];
    XCTAssertEqual(([self status:@[@"git", @"pull"] cwd:two output:&output]), 0, @"%@", output);
    XCTAssertEqualObjects([self headOf:two], head, @"%@", output);
    XCTAssertEqualObjects([self contentsOf:[two stringByAppendingPathComponent:pulled]], @"one\n");
    XCTAssertEqual(([self status:@[@"git", @"status", @"--porcelain"] cwd:two output:&output]), 0, @"%@", output);
    XCTAssertEqualObjects(output, @"", @"%@", output);

    // Diverged: both sides commit a different file.
    [@"remote\n" writeToFile:[one stringByAppendingPathComponent:remoteFile] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    XCTAssertEqual(([self status:@[@"git", @"add", remoteFile] cwd:one output:&output]), 0, @"%@", output);
    XCTAssertEqual(([self status:[identity arrayByAddingObjectsFromArray:@[@"commit", @"-m", @"remote side"]] cwd:one output:&output]), 0, @"%@", output);
    XCTAssertEqual(([self status:@[@"git", @"push", @"origin", @"refs/heads/main:refs/heads/main"] cwd:one output:&output]), 0, @"%@", output);
    NSString *remoteHead = [self headOf:one];
    [@"local\n" writeToFile:[two stringByAppendingPathComponent:localFile] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    XCTAssertEqual(([self status:@[@"git", @"add", localFile] cwd:two output:&output]), 0, @"%@", output);
    XCTAssertEqual(([self status:[identity arrayByAddingObjectsFromArray:@[@"commit", @"-m", @"local side"]] cwd:two output:&output]), 0, @"%@", output);
    NSString *localHead = [self headOf:two];
    // Diverged without conflicts: a merge commit with both parents, git's
    // message, and the configured identity.
    XCTAssertEqual(([self status:[identity arrayByAddingObject:@"pull"] cwd:two output:&output]), 0, @"%@", output);
    XCTAssertTrue([output containsString:@"Merge made"], @"%@", output);
    XCTAssertEqualObjects([self headOf:two at:@"HEAD^1"], localHead);
    XCTAssertEqualObjects([self headOf:two at:@"HEAD^2"], remoteHead);
    XCTAssertEqual(([self status:@[@"git", @"log", @"-n", @"1"] cwd:two output:&output]), 0, @"%@", output);
    // libgit2 records the URL in FETCH_HEAD without its user@.
    NSString *fetchedURL = [url stringByReplacingOccurrencesOfString:[[NSURL URLWithString:url].user stringByAppendingString:@"@"]
                                                          withString:@""];
    XCTAssertTrue(([output containsString:[@"Merge branch 'main' of " stringByAppendingString:fetchedURL]]), @"%@", output);
    XCTAssertTrue([output containsString:@"iOS <ios@example.com>"], @"%@", output);
    XCTAssertFalse([NSFileManager.defaultManager fileExistsAtPath:[two stringByAppendingPathComponent:@".git/MERGE_HEAD"]]);
    XCTAssertEqualObjects([self contentsOf:[two stringByAppendingPathComponent:remoteFile]], @"remote\n");
    XCTAssertEqualObjects([self contentsOf:[two stringByAppendingPathComponent:localFile]], @"local\n");
    XCTAssertEqual(([self status:@[@"git", @"push", @"origin", @"refs/heads/main:refs/heads/main"] cwd:two output:&output]), 0, @"%@", output);

    // A conflict: pull stops with exit 1 and MERGE_HEAD; fixing the file,
    // add and commit conclude the merge (two parents, MERGE_HEAD gone).
    XCTAssertEqual(([self status:@[@"git", @"pull"] cwd:one output:&output]), 0, @"%@", output);
    [[NSString stringWithFormat:@"from one %@\n", run] writeToFile:[one stringByAppendingPathComponent:@"README"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    XCTAssertEqual(([self status:@[@"git", @"add", @"README"] cwd:one output:&output]), 0, @"%@", output);
    XCTAssertEqual(([self status:[identity arrayByAddingObjectsFromArray:@[@"commit", @"-m", @"one README"]] cwd:one output:&output]), 0, @"%@", output);
    XCTAssertEqual(([self status:@[@"git", @"push", @"origin", @"refs/heads/main:refs/heads/main"] cwd:one output:&output]), 0, @"%@", output);
    remoteHead = [self headOf:one];
    [[NSString stringWithFormat:@"from two %@\n", run] writeToFile:[two stringByAppendingPathComponent:@"README"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    XCTAssertEqual(([self status:@[@"git", @"add", @"README"] cwd:two output:&output]), 0, @"%@", output);
    XCTAssertEqual(([self status:[identity arrayByAddingObjectsFromArray:@[@"commit", @"-m", @"two README"]] cwd:two output:&output]), 0, @"%@", output);
    localHead = [self headOf:two];
    XCTAssertEqual(([self status:[identity arrayByAddingObject:@"pull"] cwd:two output:&output]), 1, @"%@", output);
    XCTAssertTrue([output containsString:@"Automatic merge failed"], @"%@", output);
    XCTAssertEqualObjects([self headOf:two], localHead);
    XCTAssertEqualObjects([[self contentsOf:[two stringByAppendingPathComponent:@".git/MERGE_HEAD"]]
                           stringByTrimmingCharactersInSet:NSCharacterSet.newlineCharacterSet], remoteHead);
    NSString *conflicted = [self contentsOf:[two stringByAppendingPathComponent:@"README"]];
    XCTAssertTrue([conflicted containsString:@"<<<<<<<"] && [conflicted containsString:@"from one"], @"%@", conflicted);
    [@"both\n" writeToFile:[two stringByAppendingPathComponent:@"README"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    XCTAssertEqual(([self status:@[@"git", @"add", @"README"] cwd:two output:&output]), 0, @"%@", output);
    XCTAssertEqual(([self status:[identity arrayByAddingObjectsFromArray:@[@"commit", @"-m", @"merge by hand"]] cwd:two output:&output]), 0, @"%@", output);
    XCTAssertEqualObjects([self headOf:two at:@"HEAD^1"], localHead);
    XCTAssertEqualObjects([self headOf:two at:@"HEAD^2"], remoteHead);
    XCTAssertFalse([NSFileManager.defaultManager fileExistsAtPath:[two stringByAppendingPathComponent:@".git/MERGE_HEAD"]]);
    XCTAssertEqual(([self status:@[@"git", @"push", @"origin", @"refs/heads/main:refs/heads/main"] cwd:two output:&output]), 0, @"%@", output);
}

// A real private GitHub repository over ssh: clone, fetch, push a throwaway
// branch and delete it again. The key (base64, so it survives the environment)
// is a temporary deploy key; skipped unless BERRRY_GITHUB_TEST_URL is set.
- (void)testSSHGitHubRealRepository {
    NSDictionary *env = NSProcessInfo.processInfo.environment;
    for (NSString *key in @[@"BERRRY_GITHUB_TEST_URL", @"BERRRY_GITHUB_TEST_KEY_B64", @"BERRRY_GITHUB_TEST_HEAD"])
        if (![env[key] length]) { XCTSkip(@"%@ is not set", key); return; }
    NSData *key = [[NSData alloc] initWithBase64EncodedString:env[@"BERRRY_GITHUB_TEST_KEY_B64"] options:0];
    XCTAssertNotNil(key);
    [NSFileManager.defaultManager createDirectoryAtPath:self.sshDir withIntermediateDirectories:YES attributes:nil error:nil];
    NSString *keyPath = [self.sshDir stringByAppendingPathComponent:@"id_ed25519"];
    XCTAssertTrue([key writeToFile:keyPath atomically:YES]);
    [NSFileManager.defaultManager setAttributes:@{NSFilePosixPermissions: @0600} ofItemAtPath:keyPath error:nil];

    NSString *output, *repo = [self.directory stringByAppendingPathComponent:@"repo"];
    NSDate *start = NSDate.date;
    XCTAssertEqual(([self status:@[@"git", @"clone", env[@"BERRRY_GITHUB_TEST_URL"], @"repo"] cwd:self.directory output:&output]), 0, @"%@", output);
    NSLog(@"github clone took %.1fs", -start.timeIntervalSinceNow);
    XCTAssertEqualObjects([self headOf:repo at:@"origin/main"], env[@"BERRRY_GITHUB_TEST_HEAD"]);
    XCTAssertTrue([NSFileManager.defaultManager fileExistsAtPath:[repo stringByAppendingPathComponent:@"CLAUDE.md"]]);
    XCTAssertEqual(([self status:@[@"git", @"fetch", @"origin"] cwd:repo output:&output]), 0, @"%@", output);

    NSString *branch = [NSString stringWithFormat:@"ios-lg2-test-%lld", (long long)NSDate.date.timeIntervalSince1970];
    [@"lg2 push test\n" writeToFile:[repo stringByAppendingPathComponent:@"ios-lg2-test.txt"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    XCTAssertEqual(([self status:@[@"git", @"add", @"ios-lg2-test.txt"] cwd:repo output:&output]), 0, @"%@", output);
    XCTAssertEqual(([self status:@[@"git", @"-c", @"user.name=Berrry iPad", @"-c", @"user.email=ipad@berrry.invalid",
                                   @"commit", @"-m", @"lg2 push test"] cwd:repo output:&output]), 0, @"%@", output);
    NSString *pushed = [self headOf:repo];
    NSString *refspec = [@"refs/heads/main:refs/heads/" stringByAppendingString:branch];
    XCTAssertEqual(([self status:@[@"git", @"push", @"origin", refspec] cwd:repo output:&output]), 0, @"%@", output);
    XCTAssertEqual(([self status:@[@"git", @"ls-remote", @"origin", branch] cwd:repo output:&output]), 0, @"%@", output);
    XCTAssertTrue([output containsString:pushed], @"%@", output);
    XCTAssertEqual(([self status:@[@"git", @"push", @"origin", [@":refs/heads/" stringByAppendingString:branch]] cwd:repo output:&output]), 0, @"%@", output);
    XCTAssertEqual(([self status:@[@"git", @"ls-remote", @"origin", branch] cwd:repo output:&output]), 0, @"%@", output);
    XCTAssertFalse([output containsString:pushed], @"%@", output);
}

// GitHub with a key it has never seen: a clean "Permission denied", not a
// crash or a prompt. Skipped offline.
- (void)testSSHGitHubRejectsUnknownKey {
    NSString *output;
    XCTAssertEqual(([self status:@[@"ssh-keygen", @"-q", @"-N", @""] cwd:self.directory output:&output]), 0, @"%@", output);
    int status = [self status:@[@"git", @"ls-remote", @"git@github.com:octocat/Hello-World.git"] cwd:self.directory output:&output];
    if (status && ([output containsString:@"resolve"] || [output containsString:@"connect"] ||
                   [output containsString:@"network"] || [output containsString:@"timed out"]))
        XCTSkip(@"Network unavailable: %@", output);
    XCTAssertNotEqual(status, 0, @"%@", output);
    XCTAssertTrue([output containsString:@"Warning: Permanently added 'github.com'"], @"%@", output);
    XCTAssertTrue([output containsString:@"Permission denied"], @"%@", output);
}

// Exact argv + complete envp, like ClaudeHost's spawnSync. Returns the status;
// output gets stdout followed by stderr.
- (int)status:(NSArray<NSString *> *)arguments cwd:(NSString *)cwd output:(NSString **)output {
    return [self status:arguments cwd:cwd home:[self.directory stringByAppendingPathComponent:@"home"] output:output];
}
- (int)status:(NSArray<NSString *> *)arguments cwd:(NSString *)cwd home:(NSString *)home output:(NSString **)output {
    NSArray *environment = @[[@"HOME=" stringByAppendingString:home], @"PATH=/usr/bin:/bin", @"LC_ALL=C"];
    __block int status = -1;
    __block NSMutableData *stdoutData = [NSMutableData data], *stderrData = [NSMutableData data];
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        const char **argv = calloc(arguments.count + 1, sizeof(char *));
        const char **envp = calloc(environment.count + 1, sizeof(char *));
        for (NSUInteger i = 0; i < arguments.count; i++) argv[i] = arguments[i].UTF8String;
        for (NSUInteger i = 0; i < environment.count; i++) envp[i] = [environment[i] UTF8String];
        BerrryProcess process;
        int result = berrry_process_start((int)arguments.count, argv, envp, cwd.fileSystemRepresentation, &process);
        free(argv); free(envp);
        if (result) { status = -result; dispatch_semaphore_signal(done); return; }
        close(process.input_fd);
        dispatch_group_t readers = dispatch_group_create();
        int fds[2] = {process.output_fd, process.error_fd};
        NSMutableData *sinks[2] = {stdoutData, stderrData};
        for (int i = 0; i < 2; i++) {
            int fd = fds[i]; NSMutableData *sink = sinks[i];
            dispatch_group_async(readers, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
                char bytes[4096]; ssize_t count;
                while ((count = read(fd, bytes, sizeof(bytes))) != 0) {
                    if (count < 0) { if (errno == EINTR) continue; break; }
                    [sink appendBytes:bytes length:count];
                }
                close(fd);
            });
        }
        dispatch_group_wait(readers, DISPATCH_TIME_FOREVER);
        berrry_process_wait(process.id, &status);
        dispatch_semaphore_signal(done);
    });
    if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, (self.commandTimeout ?: 300) * NSEC_PER_SEC))) {
        XCTFail(@"%@ timed out", arguments);
        return -1;
    }
    NSString *out = [[NSString alloc] initWithData:stdoutData encoding:NSUTF8StringEncoding] ?: @"";
    NSString *err = [[NSString alloc] initWithData:stderrData encoding:NSUTF8StringEncoding] ?: @"";
    NSLog(@"git test argv %@ -> %d\nstdout:\n%@\nstderr:\n%@", arguments, status, out, err);
    if (output) *output = err.length ? [out stringByAppendingString:err] : out;
    return status;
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

// Not a check: sets up the app's own workdir repo, like Android's
// /sdcard/berry-os (opt-in: TEST_RUNNER_BERRRY_WORKDIR_REPO=<ssh url>). Makes
// the device's ~/.ssh/id_ed25519 once and logs its public key; once that key
// is authorized on the remote, clones into Documents/berry-os. Idempotent.
- (void)testProvisionWorkdirRepo {
    NSDictionary *env = NSProcessInfo.processInfo.environment;
    NSString *url = env[@"BERRRY_WORKDIR_REPO"];
    if (!url.length) XCTSkip(@"set TEST_RUNNER_BERRRY_WORKDIR_REPO");
    NSString *home = BerrryUserHome();
    NSString *documents = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
    NSString *repo = [documents stringByAppendingPathComponent:@"berry-os"];
    NSString *ssh = [home stringByAppendingPathComponent:@".ssh"];
    NSString *key = [ssh stringByAppendingPathComponent:@"id_ed25519"];
    NSString *output = nil;
    if (![NSFileManager.defaultManager fileExistsAtPath:key]) {
        [NSFileManager.defaultManager createDirectoryAtPath:ssh withIntermediateDirectories:YES
                                                 attributes:@{NSFilePosixPermissions: @0700} error:nil];
        XCTAssertEqual(([self status:@[@"ssh-keygen", @"-q", @"-t", @"ed25519", @"-N", @"", @"-C", @"berrry-ipad", @"-f", key]
                                 cwd:home home:home output:&output]), 0, @"%@", output);
    }
    NSString *pub = [NSString stringWithContentsOfFile:[key stringByAppendingString:@".pub"] encoding:NSUTF8StringEncoding error:nil];
    NSLog(@"workdir key: %@", pub);
    if (![NSFileManager.defaultManager fileExistsAtPath:[repo stringByAppendingPathComponent:@".git"]]) {
        int status = [self status:@[@"git", @"clone", url, repo] cwd:documents home:home output:&output];
        if (status) {
            XCTFail(@"clone failed (authorize this key, then re-run): %@\n%@", pub, output);
            return;
        }
    }
    // The checkout's identity, before anything below commits (a stash does).
    if ([env[@"BERRRY_WORKDIR_NAME"] length])
        [self status:@[@"git", @"-C", repo, @"config", @"user.name", env[@"BERRRY_WORKDIR_NAME"]] cwd:repo home:home output:nil];
    if ([env[@"BERRRY_WORKDIR_EMAIL"] length])
        [self status:@[@"git", @"-C", repo, @"config", @"user.email", env[@"BERRRY_WORKDIR_EMAIL"]] cwd:repo home:home output:nil];
    // TEST_RUNNER_BERRRY_WORKDIR_PULL=1 also brings an existing checkout up
    // to date: a pull, and only when no tracked file has changes.
    // TEST_RUNNER_BERRRY_WORKDIR_DISCARD=1 instead throws local changes away
    // (fetch, then reset --hard to the branch's remote): for a checkout whose
    // edits were only copies of work since pushed. Untracked files stay.
    // TEST_RUNNER_BERRRY_WORKDIR_STASH=1 keeps them: stash, pull, stash pop.
    // A pop that conflicts leaves the stash in place (`git stash list`).
    if ([env[@"BERRRY_WORKDIR_STASH"] length]) {
        int status = [self status:@[@"git", @"stash", @"push"] cwd:repo home:home output:&output];
        NSLog(@"workdir stash: %@", output);
        XCTAssertEqual(status, 0, @"%@", output);
        if (status) return;
        status = [self status:@[@"git", @"pull"] cwd:repo home:home output:&output];
        NSLog(@"workdir pull: %@", output);
        XCTAssertEqual(status, 0, @"%@", output);
        status = [self status:@[@"git", @"stash", @"pop"] cwd:repo home:home output:&output];
        NSLog(@"workdir stash pop: %@", output);
        XCTAssertEqual(status, 0, @"%@", output);
    } else if ([env[@"BERRRY_WORKDIR_DISCARD"] length]) {
        NSString *head = [NSString stringWithContentsOfFile:[repo stringByAppendingPathComponent:@".git/HEAD"]
                                                   encoding:NSUTF8StringEncoding error:nil];
        NSString *branch = [[head stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet]
                            stringByReplacingOccurrencesOfString:@"ref: refs/heads/" withString:@""];
        XCTAssertEqual(([self status:@[@"git", @"fetch", @"origin"] cwd:repo home:home output:&output]), 0, @"%@", output);
        int status = [self status:@[@"git", @"reset", @"--hard", [@"origin/" stringByAppendingString:branch]]
                              cwd:repo home:home output:&output];
        NSLog(@"workdir reset to origin/%@: %@", branch, output);
        XCTAssertEqual(status, 0, @"%@", output);
    } else if ([env[@"BERRRY_WORKDIR_PULL"] length]) {
        XCTAssertEqual(([self status:@[@"git", @"-C", repo, @"status", @"--porcelain"] cwd:repo home:home output:&output]), 0, @"%@", output);
        // Untracked files (a widget made on the device) don't stop a pull:
        // checkout refuses to overwrite one, so a clash fails the pull itself.
        NSPredicate *tracked = [NSPredicate predicateWithFormat:@"length > 0 AND NOT (SELF BEGINSWITH '??')"];
        NSString *dirty = [[[output componentsSeparatedByString:@"\n"] filteredArrayUsingPredicate:tracked]
                           componentsJoinedByString:@"\n"];
        if (dirty.length) { XCTFail(@"not pulling, the checkout has changes:\n%@", dirty); return; }
        int status = [self status:@[@"git", @"pull"] cwd:repo home:home output:&output];
        NSLog(@"workdir pull: %@", output);
        XCTAssertEqual(status, 0, @"%@", output);
    }
    XCTAssertEqual(([self status:@[@"git", @"-C", repo, @"log", @"--oneline", @"-n", @"1"] cwd:repo home:home output:&output]), 0, @"%@", output);
    XCTAssertEqual(([self status:@[@"git", @"-C", repo, @"status", @"--short"] cwd:repo home:home output:&output]), 0, @"%@", output);
}

// The git commands Codex runs while starting in a repository
// (codex-rs/git-utils), timed against the workdir checkout. Opt-in:
// TEST_RUNNER_BERRRY_WORKDIR_GIT_PROBE=1. A command that never returns hangs
// Codex, since cancelling an in-process command is cooperative.
- (void)testCodexStartupGitCommandsInWorkdir {
    if (![NSProcessInfo.processInfo.environment[@"BERRRY_WORKDIR_GIT_PROBE"] length]) XCTSkip(@"set TEST_RUNNER_BERRRY_WORKDIR_GIT_PROBE=1");
    NSString *documents = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
    NSString *repo = [documents stringByAppendingPathComponent:@"berry-os"];
    if (![NSFileManager.defaultManager fileExistsAtPath:[repo stringByAppendingPathComponent:@".git"]]) XCTSkip(@"no workdir checkout");
    NSArray *prefix = @[@"git", @"-c", @"safe.bareRepository=explicit", @"-c", @"core.hooksPath=/dev/null", @"-c", @"core.fsmonitor=false"];
    NSArray *commands = @[
        @[@"config", @"--null", @"--get", @"core.fsmonitor"], @[@"version", @"--build-options"],
        @[@"rev-parse", @"--git-dir"], @[@"rev-parse", @"HEAD"], @[@"rev-parse", @"--abbrev-ref", @"HEAD"],
        @[@"remote", @"get-url", @"origin"], @[@"remote", @"-v"], @[@"remote"],
        @[@"symbolic-ref", @"--quiet", @"refs/remotes/origin/HEAD"], @[@"remote", @"show", @"origin"],
        @[@"for-each-ref", @"--format=%(refname:short)", @"refs/heads"],
        @[@"rev-parse", @"--verify", @"--quiet", @"refs/remotes/origin/main"],
        @[@"rev-list", @"--count", @"origin/main..HEAD"], @[@"branch", @"--show-current"],
        @[@"status", @"--porcelain"], @[@"ls-files", @"--others", @"--exclude-standard"],
        @[@"diff", @"--no-textconv", @"--no-ext-diff", @"HEAD"], @[@"log", @"-n", @"1"]];
    self.commandTimeout = 20;
    NSMutableString *report = [NSMutableString string];
    for (NSArray *args in commands) {
        NSString *output = nil;
        CFAbsoluteTime t0 = CFAbsoluteTimeGetCurrent();
        int status = [self status:[prefix arrayByAddingObjectsFromArray:args] cwd:repo home:BerrryUserHome() output:&output];
        double seconds = CFAbsoluteTimeGetCurrent() - t0;
        NSString *first = [[output componentsSeparatedByString:@"\n"].firstObject substringToIndex:MIN((NSUInteger)80, [output componentsSeparatedByString:@"\n"].firstObject.length)];
        [report appendFormat:@"%6.2fs rc=%d git %@ | %@\n", seconds, status, [args componentsJoinedByString:@" "], first];
    }
    NSLog(@"codex git probe:\n%@", report);
}
@end
