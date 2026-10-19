#import <Foundation/Foundation.h>
#import "CommandJob.h"

// Pipelines whose stages include fx or js. ios_system runs its stages on the
// serialized command queue, where Fx cannot run (its own child commands need
// that queue) and JS stages cannot call Fx. A mixed job instead runs each fx/js
// stage as its own embedded/isolated job, groups consecutive native stages into
// one ios_system pipeline, and relays bytes between them.

// Returns YES when stages need the mixed backend: two or more stages, one of
// them fx or js.
BOOL BerrryPipelineNeedsMixed(NSArray<NSArray<NSString *> *> *stages);
// Parse `a | b | c` terminal text into literal argv stages. Returns NO when the
// text is not a multi-stage pipeline naming fx or js, so callers keep their
// existing path. YES with nil stages means unsupported syntax; error explains.
// Quotes and escapes are supported; expansion, redirection, &&, ; are not.
BOOL BerrryParseMixedPipeline(NSString *command, NSArray<NSArray<NSString *> *> **stages, NSError **error);
// Same job contract as BerrryCommandJob pipelines: stdout is piped between
// stages, stderr is shared, and the status is the last stage's (130 if
// cancelled). Children follow the job's live terminal size.
BerrryCommandJob *BerrryStartMixedPipeline(NSArray<NSArray<NSString *> *> *stages, NSString *directory,
    NSDictionary<NSString *, NSString *> *environment, int columns, int rows, NSError **error);

// Command lists naming fx or js: `;`, `&&`, `||` between pipelines, and `<`,
// `>`, `>>`, `2>`, `2>>`, `2>&1` redirections. Returns NO for text without an
// fx/js command or without any of those operators (plain pipelines stay with
// BerrryParseMixedPipeline). YES with nil items means unsupported syntax, such
// as subshells, `&`, here-documents or expansion; error explains. 2> and 2>&1
// apply to a single command, not a stage inside a pipeline.
BOOL BerrryParseCommandList(NSString *command, NSArray<NSDictionary *> **items, NSError **error);
// Same grammar, but claims any compound list (`;`, `&&`, `||`, redirections),
// fx/js or not. For non-terminal callers such as Codex's `sh -c` adapter.
BOOL BerrryParseShellCommandList(NSString *command, NSArray<NSDictionary *> **items, NSError **error);
// Runs the items in order, each like BerrryStartMixedPipeline. Relative
// redirection paths resolve against the list's current directory; `cd` and
// `export` in a single-command item carry into later items and the job's final
// workingDirectory/environment. Status is the last command run (130 if cancelled).
BerrryCommandJob *BerrryStartCommandList(NSArray<NSDictionary *> *items, NSString *directory,
    NSDictionary<NSString *, NSString *> *environment, int columns, int rows, NSError **error);
