/* pty_android.h -- the Android shell behind a terminal: termios defaults,
 * the child environment (PATH/PREFIX/HOME/TMPDIR, the claude/codex/open
 * wrappers, a first-run ~/.profile and ~/.bashrc) and the exec. Shared by
 * the JSC runtime (terminal.c) and the engine host (host_android.c), so both
 * start exactly the same shell. */
#ifndef PTY_ANDROID_H
#define PTY_ANDROID_H

#include <sys/types.h>
#include <termios.h>

/* Sane cooked-mode termios (^C ^Z ^D, DEL erase, 38400 baud). */
void pty_android_termios(struct termios* tio);

/* In the forked child: set up the environment and exec shell (falls back to
 * /system/bin/sh). Never returns. */
void pty_android_exec_shell(const char* shell) __attribute__((noreturn));

/* forkpty + pty_android_exec_shell with a cols x rows window (cell_w/cell_h
 * px per cell for ws_xpixel/ws_ypixel). The master fd is non-blocking.
 * Returns the child pid (>0) and sets *master_out, or -1. */
pid_t pty_android_spawn(const char* shell, int cols, int rows, int cell_w, int cell_h,
                        int* master_out);

#endif
