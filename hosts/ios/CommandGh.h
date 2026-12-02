#import <Foundation/Foundation.h>

// The GitHub CLI (GhEmbedded.framework, tools/ios/build-gh-framework.sh) as
// the ios_system command `gh`: typed, in pipelines and as a process-API child.
// gh is Go; its runtime starts on the first `gh` (dlopen) and stays. Runs are
// serialized (gh keeps process-wide state). Config lives in
// $HOME/.config/gh (/home/berrry, i.e. Library/Application Support/home);
// there is no keyring, so tokens go to hosts.yml there.
// Optional: without the framework `gh` is not registered.

#ifdef __cplusplus
extern "C" {
#endif
// The ios_system entry point.
int berrry_gh_main(int argc, char **argv);
#ifdef __cplusplus
}
#endif

// Registers `gh` when the framework is bundled. Idempotent.
void BerrryRegisterGhCommand(void);
BOOL BerrryGhAvailable(void);
