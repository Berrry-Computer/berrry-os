#import <Foundation/Foundation.h>
#import "CommandJob.h"

// Experimental embedded OpenAI Codex CLI (codex-rs built as
// CodexEmbedded.framework, see tools/ios/build-codex-framework.sh). Full argv
// begins with "codex". The framework is optional: when it is not embedded,
// starting fails with ENOENT, so a build excludes Codex by dropping the
// framework dependency from hosts/ios/project.yml.
//
// Codex runs on the serialized embedded-agent queue. While it runs, the
// process-wide fds 0/1/2, cwd and the job's environment variables are swapped
// in (Rust std writes to fd 1 directly) and restored afterwards. Its shell and
// exec tools spawn through berrry_process_start, i.e. ios_system/JS/WASM jobs.
// CODEX_HOME defaults to $HOME/.codex when the job environment lacks it, or
// Library/Application Support/codex when that cannot be created (a device).
BerrryCommandJob *BerrryStartCodexCommandWithSize(NSArray<NSString *> *arguments, NSString *directory,
    NSDictionary<NSString *, NSString *> *environment, NSBundle *bundle, int columns, int rows, NSError **error);
BOOL BerrryParseCodexCommand(NSString *command, NSArray<NSString *> **arguments, NSError **error);
// The interactive TUI forms (bare `codex`, a prompt, resume, fork, cloud).
// These runs see fds 0-2 as the terminal through the framework's terminal
// stand-in: isatty, termios (raw mode switches the terminal's line
// discipline), the live size, and SIGWINCH on resize. Other forms keep pipes.
BOOL BerrryCodexArgumentsUseTerminal(NSArray<NSString *> *arguments);
// Those forms with --no-daemon added (unless given, or --remote): no shared
// app-server daemon, which would take the app down with it.
NSArray<NSString *> *BerrryCodexNoDaemonArguments(NSArray<NSString *> *arguments);

// Test hook: runs argv through Codex's own process layer
// (codex_utils_pty::spawn_pipe_process_no_stdin) and returns combined output.
// Status is the command's exit status, or a negative errno.
NSString *BerrryCodexExecProbe(NSArray<NSString *> *arguments, NSString *directory,
    NSDictionary<NSString *, NSString *> *environment, NSBundle *bundle, int *status, NSError **error);

// `sh -c SCRIPT` for agents: SCRIPT runs like a typed terminal line, plus
// `;`/`&&`/`||` lists and redirections for native commands (Codex's shell
// tool, Claude Code's Bash tool).
// Codex state written before virtual paths (VirtualPaths.h) names container
// paths, from this install or older ones: these rewrite them in virtual form.
// config.toml [projects."..."] headers merge when they meet (TOML rejects
// duplicates), keeping a virtual entry, else `container`'s (the current
// container UUID), else the first. Exposed for tests.
NSString *BerrryCodexRehomeProjects(NSString *toml, NSString *container);
int BerrryCodexRehomeThreads(NSString *database);
BerrryCommandJob *BerrryStartShellScript(NSString *script, NSString *directory,
    NSDictionary<NSString *, NSString *> *environment, int columns, int rows, NSError **error);
