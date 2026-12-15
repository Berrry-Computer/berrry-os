// The app side of the virtual path namespace (tools/ios/vfs/berrry_vfs.h):
// the terminal, its commands and the agents see /home/berrry, /Documents,
// /tmp... instead of container paths whose UUID changes on every install.
// The host keeps real paths for its own Foundation calls and converts at the
// boundary: what goes into a tool is virtual, what comes back is mapped.
#import <Foundation/Foundation.h>

// Once, at launch, before any command runs.
void BerrryVirtualPathsInit(void);
// Off where there is no app container (the Mac harnesses before they set one).
BOOL BerrryVirtualPathsActive(void);
// Paths: nil stays nil; a relative or unmapped path is returned as is.
NSString *BerrryRealPath(NSString *path);
NSString *BerrryVirtualPath(NSString *path);
// Every container path inside the values (PATH-style lists included) in
// virtual form.
NSDictionary<NSString *, NSString *> *BerrryVirtualEnvironment(NSDictionary<NSString *, NSString *> *environment);
// Every data-container path in `text`, from this install or an older one, in
// virtual form: tool state saved before the namespace (Codex's config and
// thread index, Claude's project keys) moves with it.
NSString *BerrryVirtualizeContainerPaths(NSString *text);

// HOME for commands and agents, and env.system.homeDirectory. Defined in
// CommandJob.m; without the terminal (BERRRY_TERMINAL=0) in VirtualPaths.m.
NSString *BerrryUserHome(void);
