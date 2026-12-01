#import <Foundation/Foundation.h>
#import "CommandJob.h"

// The terminal's shell on just-bash (tools/just-bash/jb-terminal.js), chosen
// by BERRRY_TERMINAL_SHELL=just-bash|legacy (docs/ios-berrry-os.md, "Terminal
// shell on just-bash"). One node-host JS context on its own thread serves
// every tab; each tab has its own persistent shell (variables, exports, cwd,
// functions and jobs carry from line to line). A typed line is one
// BerrryCommandJob, so TerminalSession keeps its line editing, prompt and
// [exit N]. Host programs (native commands, claude, codex, fx, js) come back
// through this file's process API; a foreground one whose output is the
// terminal and whose stdin is not redirected gets the terminal itself: its
// job is relayed to the line's streams natively, with raw mode, size and
// Ctrl-C passed through.

// YES when environment (else the app's) says BERRRY_TERMINAL_SHELL=just-bash
// and the build bundles the shell.
BOOL BerrryTerminalShellUsesJustBash(NSDictionary<NSString *, NSString *> *environment);
// Start the shared shell in the background (loads just-bash once).
void BerrryShellPrewarm(void);

@interface BerrryShellTab : NSObject
// interactive: a human terminal (TTY handoff). NO for agents' `sh -c`.
- (instancetype)initInteractive:(BOOL)interactive;
// cwd/env seed the tab's shell on its first line (and after the shared shell
// restarts); afterwards the shell's own state wins. The job's final
// workingDirectory/environment are the shell's cwd and exported variables.
- (BerrryCommandJob *)startLine:(NSString *)line directory:(NSString *)directory
                    environment:(NSDictionary<NSString *, NSString *> *)environment
                        columns:(int)columns rows:(int)rows error:(NSError **)error;
// Kills the tab's background jobs and drops its shell.
- (void)close;
@end

// `sh -c SCRIPT` for agents (Codex's shell tool): a one-line, non-interactive tab.
BerrryCommandJob *BerrryStartJustBashScript(NSString *script, NSString *directory,
    NSDictionary<NSString *, NSString *> *environment, int columns, int rows, NSError **error);

// Tests: milliseconds from starting the shared shell to its ready reply, -1
// before it is ready.
double BerrryShellStartupMilliseconds(void);
