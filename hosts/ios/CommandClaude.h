#import <Foundation/Foundation.h>
#import "CommandJob.h"

// `claude` terminal command: runs a user-supplied Claude Code cli.js on the
// system JavaScriptCore through hosts/ios/ClaudeHost. Compiled only when
// BERRRY_CLAUDE_HOST=1 (project.yml), so a limited build can drop it.
//
// cli.js is never bundled (Claude Code is not redistributable). It is found at
// $BERRRY_CLAUDE_CLI, else <Documents>/claude/cli.js.
#if BERRRY_CLAUDE_HOST
NSString *BerrryClaudeScriptPath(NSDictionary<NSString *, NSString *> *environment);
// Moves Claude Code's per-cwd state from container paths to virtual ones
// (`home` real); exposed for tests.
int BerrryClaudeRehomeProjects(NSString *home);
BerrryCommandJob *BerrryStartClaudeCommandWithSize(NSArray<NSString *> *arguments, NSString *directory,
    NSDictionary<NSString *, NSString *> *environment, int columns, int rows, NSError **error);

// Warm context, off unless BERRRY_CLAUDE_WARM=1 (tab environment, else the
// app's). A terminal tab pre-runs Claude Code's top level while it sits at
// the prompt (BerrryClaudePrewarm), so typing `claude` only runs the CLI
// entry. A command adopts it when the cwd, the bundle (path, size, mtime) and
// the variables read before the entry match; it then rebinds argv, env and
// stdio. Otherwise it is dropped and the command runs cold. One use; a memory
// warning drops an unused one. Costs ~300 MB per tab while it waits.
@interface BerrryClaudeWarm : NSObject
@property(nonatomic, readonly) BOOL ready;
- (void)discard;
@end
BOOL BerrryClaudeWarmEnabled(NSDictionary<NSString *, NSString *> *environment);
BerrryClaudeWarm *BerrryClaudePrewarm(NSString *directory, NSDictionary<NSString *, NSString *> *environment);
// As above; takes over (adopts or discards) `warm`.
BerrryCommandJob *BerrryStartClaudeCommandWarm(NSArray<NSString *> *arguments, NSString *directory,
    NSDictionary<NSString *, NSString *> *environment, int columns, int rows, BerrryClaudeWarm *warm, NSError **error);
#endif
