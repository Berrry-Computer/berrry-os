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
- (int)run;
// Thread-safe. Wakes the loop and ends it with status 130.
- (void)cancel;
// Thread-safe. The terminal size changed: stdout/stderr emit 'resize' and
// process emits 'SIGWINCH' on the loop thread (sizes come from terminalSize).
- (void)terminalResized;
@end
