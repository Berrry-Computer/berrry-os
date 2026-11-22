#import <Foundation/Foundation.h>
#import "CommandJob.h"

// `claude` terminal command: runs a user-supplied Claude Code cli.js on the
// system JavaScriptCore through app/ios/ClaudeHost. Compiled only when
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
#endif
