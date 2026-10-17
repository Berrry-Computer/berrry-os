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
