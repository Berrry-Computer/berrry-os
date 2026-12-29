#import <Foundation/Foundation.h>

// Native ripgrep (RipgrepEmbedded.framework, tools/ios/build-ripgrep-framework.sh)
// as the ios_system command `rg`, so typed commands, pipelines, Codex's shell
// and Claude Code's Grep/Glob tools (berrry_process_* children) all get it.
//
// Optional: without the framework `rg` stays the bundled wasm3 build
// (wasi-bin/rg.wasm). ripgrep runs in-process on the command thread; its
// worker threads inherit the job's directory, and fds 0-2, isatty and getenv
// are the job's inside the framework only. Runs are serialized: a second rg
// started while one runs (e.g. `rg --files | rg x`) spools its piped stdin
// while it waits, so the stage feeding it can finish; one that nothing feeds
// for 2 s uses the wasm build when there is one, so a pipeline cannot
// deadlock. A pipe or socket stdin that its writer already closed empty
// counts as no stdin (Node's stdio 'ignore' here closes a socket; on Linux it
// is /dev/null), so `rg x` from the Claude host searches the directory.

#ifdef __cplusplus
extern "C" {
#endif
// The ios_system entry point.
int berrry_rg_main(int argc, char **argv);
#ifdef __cplusplus
}
#endif

// Registers `rg` when the framework is bundled. Idempotent.
void BerrryRegisterRipgrepCommand(void);
BOOL BerrryRipgrepNativeAvailable(void);
// A directory holding an empty placeholder file per native command that
// programs locate by scanning $PATH (Claude Code resolves `rg` with
// Bun.which). Prepend it to such a program's PATH. ios_system treats an empty
// file as "run the registered command of that name", and berrry_process_start
// maps an argv[0] inside this directory back to the bare name. Installed
// WASI tools (Documents/bin, wasi-bin) get placeholders too.
NSString *BerrryCommandStubDirectory(void);
