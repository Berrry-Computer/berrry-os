#import <Foundation/Foundation.h>
#import "CommandProcess.h"

@class BerrryCommandJob;
typedef int (^BerrryEmbeddedCommand)(BerrryCommandJob *job, NSArray<NSString *> *arguments,
                                    int input, int output, int errors);

// Jobs run side by side: each native job has its own thread, ios_system
// session and scoped environment (CommandJob.m).
// Streams are nonblocking: callers must retry unaccepted input and drain output.
// Tests only: while held, native jobs wait before they start running.
void BerrryCommandJobHoldNativeStarts(BOOL hold);
@interface BerrryCommandJob : NSObject
@property(atomic, readonly) BOOL finished;
@property(atomic, readonly) BOOL cancelled;
@property(atomic, readonly) int exitStatus;
@property(atomic, readonly, copy) NSString *workingDirectory;
@property(atomic, readonly, copy) NSDictionary<NSString *, NSString *> *environment;
+ (instancetype)startCommand:(NSString *)command directory:(NSString *)directory error:(NSError **)error;
// nil environment inherits the app environment; a dictionary is the complete
// job environment. This also lets a terminal preserve export/unset per tab.
+ (instancetype)startCommand:(NSString *)command directory:(NSString *)directory environment:(NSDictionary<NSString *, NSString *> *)environment error:(NSError **)error;
+ (instancetype)startArguments:(NSArray<NSString *> *)arguments directory:(NSString *)directory environment:(NSDictionary<NSString *, NSString *> *)environment error:(NSError **)error;
// One job runs all stages together; only stdout is piped, stderr is shared.
// Every stage is exact argv, never shell text. Maximum 64 stages.
+ (instancetype)startPipeline:(NSArray<NSArray<NSString *> *> *)stages directory:(NSString *)directory environment:(NSDictionary<NSString *, NSString *> *)environment error:(NSError **)error;
+ (instancetype)startPipeline:(NSArray<NSArray<NSString *> *> *)stages directory:(NSString *)directory environment:(NSDictionary<NSString *, NSString *> *)environment charge:(BerrryPipelineCharge)charge context:(void *)context error:(NSError **)error;
// Dimensions are installed before any pipeline stage can execute.
+ (instancetype)startPipeline:(NSArray<NSArray<NSString *> *> *)stages directory:(NSString *)directory environment:(NSDictionary<NSString *, NSString *> *)environment columns:(int)columns rows:(int)rows charge:(BerrryPipelineCharge)charge context:(void *)context error:(NSError **)error;
+ (instancetype)startCommand:(NSString *)command directory:(NSString *)directory environment:(NSDictionary<NSString *, NSString *> *)environment columns:(int)columns rows:(int)rows error:(NSError **)error;
+ (instancetype)startArguments:(NSArray<NSString *> *)arguments directory:(NSString *)directory environment:(NSDictionary<NSString *, NSString *> *)environment columns:(int)columns rows:(int)rows error:(NSError **)error;
// Embedded agents run on dedicated 8 MiB threads, one run per agent name at a
// time, outside ios_system. Runner receives borrowed worker
// descriptors and immutable argv; job supplies cwd/env and latched cancellation.
// cancel is a nonblocking hook called only while this job owns the agent runtime.
// Runner must check job.cancelled at entry and cooperate with cancellation.
+ (instancetype)startEmbeddedArguments:(NSArray<NSString *> *)arguments
                             directory:(NSString *)directory
                           environment:(NSDictionary<NSString *, NSString *> *)environment
                                runner:(BerrryEmbeddedCommand)runner
                                cancel:(dispatch_block_t)cancel
                                 error:(NSError **)error;
+ (instancetype)startEmbeddedArguments:(NSArray<NSString *> *)arguments directory:(NSString *)directory environment:(NSDictionary<NSString *, NSString *> *)environment columns:(int)columns rows:(int)rows runner:(BerrryEmbeddedCommand)runner cancel:(dispatch_block_t)cancel error:(NSError **)error;
// Same contract, without the one-run-per-agent lock: for agents whose runs
// keep no process-wide state (Codex's per-run process stand-in), so any
// number run at once.
+ (instancetype)startConcurrentEmbeddedArguments:(NSArray<NSString *> *)arguments directory:(NSString *)directory environment:(NSDictionary<NSString *, NSString *> *)environment columns:(int)columns rows:(int)rows runner:(BerrryEmbeddedCommand)runner cancel:(dispatch_block_t)cancel error:(NSError **)error;
- (void)resizeColumns:(int)columns rows:(int)rows;
// Terminal line discipline the program asked for (termios stand-in for the
// human terminal; there is no PTY). NO: the terminal edits a line, echoes it
// and turns Ctrl-C into cancel. YES (raw, like cfmakeraw minus OPOST): bytes go
// through unedited and unechoed, and Ctrl-C/Ctrl-D are ordinary input.
@property(atomic) BOOL rawTerminalInput;
// Called after resizeColumns:rows: changes this job's size, on the resizing
// thread and outside any lock (a SIGWINCH stand-in). Must not block.
@property(atomic, copy) dispatch_block_t resizeHandler;
// Stdin stays the terminal after takeBlockingStandardDescriptors: (isatty(0)
// true) for a pipeline's first stage whose input the shell relays from the
// line it runs in. Set it before taking the descriptors.
@property(atomic) BOOL keepsTerminalInput;
// For isolated runners that run children in sequence: publish the cwd/env the
// next child and, after completion, the caller should continue with.
- (void)adoptWorkingDirectory:(NSString *)directory environment:(NSDictionary<NSString *, NSString *> *)environment;
// Follow a parent job for live size reads; rejects cycles. nil detaches.
- (BOOL)inheritTerminalSizeFrom:(BerrryCommandJob *)parent;
- (void)getColumns:(int *)columns rows:(int *)rows;
// Independent runtimes (such as one QuickJS VM per job) need no agent-global
// serialization. They may synchronously wait for native or embedded children.
+ (instancetype)startIsolatedArguments:(NSArray<NSString *> *)arguments directory:(NSString *)directory environment:(NSDictionary<NSString *, NSString *> *)environment runner:(BerrryEmbeddedCommand)runner error:(NSError **)error;
+ (instancetype)startIsolatedArguments:(NSArray<NSString *> *)arguments directory:(NSString *)directory environment:(NSDictionary<NSString *, NSString *> *)environment columns:(int)columns rows:(int)rows runner:(BerrryEmbeddedCommand)runner error:(NSError **)error;
- (NSInteger)writeInput:(NSData *)data; // bytes accepted; -1 means closed/error
- (void)finishInput;
- (NSData *)readOutput;
- (NSData *)readError;
// One-time handoff for embedded process adapters. Returns blocking descriptors
// [stdin writer, stdout reader, stderr reader], owned and closed by the caller.
// Retain the job until completion. Do not mix with buffered read/write methods.
// Closing the handed-off stdin delivers EOF; cancel still interrupts blocked I/O.
- (BOOL)takeBlockingStandardDescriptors:(int *)descriptors error:(NSError **)error;
// Call from a dedicated agent/adapter thread, never the UI or command queue.
- (int)waitUntilFinished;
// Cooperative: interrupts JS/WASM and unblocks stream I/O. A native CPU-only
// command must provide its own cancellation hook before it can be stopped.
- (void)cancel;
@end

BOOL BerrryCommandIsCancelled(void);
// The ios_system job running the calling command thread, or nil. A native
// command whose own worker threads must see Ctrl-C keeps it for the run.
BerrryCommandJob *BerrryCurrentCommandJob(void);
// YES when fd (fileno of the command's thread stdin/stdout/stderr; stream is
// 0, 1 or 2) is still the job's own stream and the job is read by a human
// terminal: not redirected, not piped, not handed to a process-API caller
// (Claude/Codex children). Command-thread only.
BOOL BerrryCommandStreamIsTerminal(int stream, int fd);
int berrry_command_cancelled(void); // Wasm3's dynamically resolved cancel hook.
int berrry_command_size(int *columns, int *rows); // Live size on command threads.
// HOME for commands and agents: the inherited HOME, or Library/Application
// Support/home when that is not writable (a device's container root).
NSString *BerrryUserHome(void);
