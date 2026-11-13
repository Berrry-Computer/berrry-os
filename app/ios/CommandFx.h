#import <Foundation/Foundation.h>
#import "CommandJob.h"

// Experimental embedded Fx backend. Full argv begins with fx and an ask/acp,
// --help, or --version entry. Bare `fx` (full-screen UI), `fx login` and
// `fx setup` are accepted only by the Terminal variants; the host feeds them
// raw bytes and Fx polls the size (see BerrryFxArgumentsUseTerminal).
// bundle owns the packaged FxEmbedded.framework and its copies FxEmbedded2..4
// (nil means the main app). Runs are concurrent: each takes a copy of its own
// (Fx state is per image), a run past the last copy waits for one to free up.
// Images stay loaded. The returned job owns streams and cancellation.
BerrryCommandJob *BerrryStartFxCommand(NSArray<NSString *> *arguments,
                                     NSString *directory,
                                     NSDictionary<NSString *, NSString *> *environment,
                                     NSBundle *bundle, NSError **error);
// Direct human-operated terminal only: permits Fx's existing one-action y/N
// approval prompt over borrowed streams. Automated callers use the API above.
BerrryCommandJob *BerrryStartFxTerminalCommand(NSArray<NSString *> *arguments,
                                             NSString *directory,
                                             NSDictionary<NSString *, NSString *> *environment,
                                             NSError **error);
// Parse a direct terminal Fx invocation. Returns NO for other command names.
// YES with nil arguments means malformed/unsupported Fx syntax; error explains.
// Quotes and escapes are supported; expansion and compound shell syntax are not.
BOOL BerrryParseFxCommand(NSString *command, NSArray<NSString *> **arguments, NSError **error);
BOOL BerrryFxArgumentsUseTerminal(NSArray<NSString *> *arguments);
BOOL BerrryParseDirectCommand(NSString *command, NSString *name, NSArray<NSString *> **arguments, NSError **error);

// Initial dimensions are installed before execution; legacy helpers use 80x24.
BerrryCommandJob *BerrryStartFxCommandWithSize(NSArray<NSString *> *arguments, NSString *directory,
    NSDictionary<NSString *, NSString *> *environment, NSBundle *bundle, int columns, int rows, NSError **error);
BerrryCommandJob *BerrryStartFxTerminalCommandWithSize(NSArray<NSString *> *arguments, NSString *directory,
    NSDictionary<NSString *, NSString *> *environment, int columns, int rows, NSError **error);
