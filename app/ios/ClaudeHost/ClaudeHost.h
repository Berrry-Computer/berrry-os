#import <Foundation/Foundation.h>
#import "../CommandProcess.h"

// Runs a user-supplied Claude Code JS bundle (Bun's single-file CJS cli.js) on
// the system JavaScriptCore with a hand-written Node/Bun API layer
// (ClaudeHost/js). Never bundles cli.js: the caller passes its path.
//
// Portable between iOS and macOS (Foundation, JavaScriptCore, POSIX,
// CommonCrypto, libz only), so the macOS harness in tools/ios/claude-host-mac.m
// exercises the same code as the app. Child processes go through a
// BerrryProcessAPI: the app passes the berrry_process_* command registry,
// the macOS harness a posix_spawn implementation.
//
// -run blocks the calling thread, which becomes the JS event loop thread, and
// returns the exit status. Give it a thread with a large stack (>= 8 MiB).
@interface BerrryClaudeHost : NSObject
- (instancetype)initWithHostDirectory:(NSString *)hostDirectory
                               script:(NSString *)scriptPath
                            arguments:(NSArray<NSString *> *)arguments
                          environment:(NSDictionary<NSString *, NSString *> *)environment
                            directory:(NSString *)directory
                                input:(int)input output:(int)output errors:(int)errors
                           processAPI:(BerrryProcessAPI)processAPI;
// Live terminal size; default 80x24. Called on the loop thread.
@property(nonatomic, copy) void (^terminalSize)(int *columns, int *rows);
// isatty() answer for fds 0-2 (descriptors may be pipes/sockets standing in
// for a terminal, as in the app's terminal session).
@property(nonatomic) BOOL interactive;
// process.stdin.setRawMode(raw), called on the loop thread. The terminal that
// owns stdin switches between line editing and raw bytes (no echo, Ctrl-C as
// a byte, as libuv's raw mode: output still maps \n to \r\n).
@property(nonatomic, copy) void (^setRawMode)(BOOL raw);
// Optional: launch timing and memory, written to errors when set.
@property(nonatomic) BOOL reportTiming;
// Node mode (the `node` command): run a plain Node script instead of Claude
// Code. No Bun shim; process.argv is [execPath].concat(arguments), so pass
// arguments as node would see them after its own options ([script, ...] or
// ["-", ...] or, for -e, just the user's args). evalSource: the code of
// -e/-p or of a script read from stdin, run as module evalName ("[eval]",
// "[stdin]") in the cwd; evalPrint prints its value (-p). Set before -run.
@property(nonatomic) BOOL nodeMode;
@property(nonatomic, copy) NSString *execPath;
@property(nonatomic, copy) NSString *evalSource;
@property(nonatomic, copy) NSString *evalName;
@property(nonatomic) BOOL evalPrint;
// node's command line. Returns nil when it is runnable, @"version"/@"help"
// for those flags, or an error message. script: the script operand (nil for
// -e/-p and stdin); argv: what follows node's options, the arguments for
// -arguments above; fromStdin: read the script from stdin ("-" or nothing).
+ (NSString *)parseNodeArguments:(NSArray<NSString *> *)arguments script:(NSString **)script
                            argv:(NSArray<NSString *> **)argv eval:(NSString **)eval print:(BOOL *)print
                           stdin:(BOOL *)fromStdin;
// Warm context (set before -run): a format-2 bundle runs its top level and
// stops before the CLI entry; warmReady is called on the loop thread then.
// -adopt... (thread-safe) starts the entry with a real command's argv, env
// and stdio. cwd and the bundle must be the ones the host started with.
@property(nonatomic) BOOL warm;
@property(nonatomic, copy) void (^warmReady)(void);
- (void)adoptArguments:(NSArray<NSString *> *)arguments environment:(NSDictionary<NSString *, NSString *> *)environment
                 input:(int)input output:(int)output errors:(int)errors onLoop:(void (^)(void))onLoop;
- (int)run;
// Thread-safe. Wakes the loop and ends it with status 130.
- (void)cancel;
// Thread-safe. The terminal size changed: stdout/stderr emit 'resize' and
// process emits 'SIGWINCH' on the loop thread (sizes come from terminalSize).
- (void)terminalResized;
@end
