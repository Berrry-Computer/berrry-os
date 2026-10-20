#import <Foundation/Foundation.h>

// WASI (wasm32-wasip1) tools as ordinary commands.
//
// A command name that is not a registered (native) command resolves to the
// first <dir>/<name>.wasm in: each $PATH entry, then Documents/bin (user
// installs), then the app's bundled wasi-bin/. ios_system then runs it as
// `wasm3 <path> args...` (tools/ios/patches/ios-system-wasi-tools.patch), so
// typed commands, pipelines, redirections, JS exec() and berrry_process_*
// children (Claude, Codex) all find it. Native commands always win.

#ifdef __cplusplus
extern "C" {
#endif
// ios_system's lookup hook (found with dlsym). Returns 1 and writes the path
// for a WASI tool, 0 otherwise. Reads PATH from the calling job's environment.
int berrry_wasi_resolve(const char *name, char *path, size_t size);
#ifdef __cplusplus
}
#endif

NSString *BerrryWasiUserDirectory(void);    // Documents/bin
NSString *BerrryWasiBundledDirectory(void); // <app>/wasi-bin (nil if absent)
// Registers `which` and `pkg`. Idempotent.
void BerrryRegisterWasiCommands(void);
