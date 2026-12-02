/* pty_android.h -- the Android shell behind a terminal: termios defaults,
 * the child environment (PATH/PREFIX/HOME/TMPDIR, the claude/codex/open
 * wrappers, a first-run ~/.profile and ~/.bashrc) and the exec, used by the
 * engine host (host_android.c). */
#ifndef PTY_ANDROID_H
#define PTY_ANDROID_H

#include <sys/types.h>
#include <termios.h>

/* Sane cooked-mode termios (^C ^Z ^D, DEL erase, 38400 baud). */
void pty_android_termios(struct termios* tio);

/* In the forked child: set up the environment and exec shell (falls back to
 * /system/bin/sh). Never returns. */
void pty_android_exec_shell(const char* shell) __attribute__((noreturn));

/* The userland environment (PATH/PREFIX/HOME/LD_LIBRARY_PATH/TMPDIR/...)
 * through set(ud, key, value, overwrite): setenv in the PTY child, an envp
 * for terminal.run. */
typedef void (*PtyEnvSet)(void* ud, const char* key, const char* val, int overwrite);
void pty_android_userland_env(PtyEnvSet set, void* ud);

/* BerrryHost.run_command (the control protocol's terminal.run, engine/bcp.c):
 * `$PREFIX/bin/bash -c command` (else /system/bin/sh) with that environment,
 * TERM=dumb and no pager, through pipes, no PTY. Blocks; worker thread only. */
struct BerrryRunRequest;
struct BerrryRunResult;
int pty_android_run(const struct BerrryRunRequest* req, struct BerrryRunResult* res);

/* forkpty + pty_android_exec_shell with a cols x rows window (cell_w/cell_h
 * px per cell for ws_xpixel/ws_ypixel). The master fd is non-blocking.
 * Returns the child pid (>0) and sets *master_out, or -1. */
pid_t pty_android_spawn(const char* shell, int cols, int rows, int cell_w, int cell_h,
                        int* master_out);

#endif
