#import <Foundation/Foundation.h>

// `vibe-testbed` as an ios_system command: render one widget offscreen to a
// PNG with the shared engine runner (engine/hosts/kindle.c built as
// BERRRY_RUNNER_LIBRARY), inside the app, with the CLI of scripts/vibe-testbed:
//
//   vibe-testbed SPEC [--out F.png] [--w W --h H] [--all-sizes]
//                     [--params JSON] [--state F] [--fakes F] [--hit ID]...
//                     [runner flags...]
//
// The render runs on its own thread with its own Runner and QuickJS runtime
// and the runner's host table as that thread's host, so the live app's
// screen, nav stack and Documents/state are never touched; state is
// sandboxed under <vibe>/state-testbed/<spec>-WxH/. Renders are serialized.
// <vibe> is Documents/berry-os/vibe when the workdir checkout is there (its
// widgets are the ones rendered, like the live app), else Documents (bundled
// widgets). Paths are virtual (/Documents/...) or relative to the cwd.

#ifdef __cplusplus
extern "C" {
#endif
// The ios_system entry point.
int berrry_vibe_testbed_main(int argc, char **argv);
#ifdef __cplusplus
}
#endif

// Registers `vibe-testbed`. Idempotent.
void BerrryRegisterTestbedCommand(void);
