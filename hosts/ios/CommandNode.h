#import <Foundation/Foundation.h>

// `node` as an ios_system command: the JavaScriptCore Node host that runs
// Claude Code (ClaudeHost/), in node mode. `node script.js args`, `node -e
// code`, `node -p expr`, `node - args` / a piped script; .mjs (and ESM .js)
// run lowered to CommonJS (ClaudeHost/js/transform.js esmToCjs). Typed,
// in pipelines and as a process-API child (Claude Code's Bash tool). Builds
// without the Claude host (BERRRY_CLAUDE_HOST unset) register nothing.

#ifdef __cplusplus
extern "C" {
#endif
// The ios_system entry point.
int berrry_node_main(int argc, char **argv);
#ifdef __cplusplus
}
#endif

// Registers `node` when the host runtime is bundled. Idempotent.
void BerrryRegisterNodeCommand(void);
