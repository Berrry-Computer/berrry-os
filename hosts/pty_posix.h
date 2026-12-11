/* hosts/pty_posix.h -- the forkpty side of the BerrryHost terminal hooks,
 * shared by the POSIX hosts that run real shells: the Kindle runner
 * (hosts/kindle/kindle.c, also the Mac host-smoke build) and the Mac host
 * (hosts/ios/Runtime.m under BERRRY_MAC). The engine owns the VT state and
 * reads t->master_fd itself; these own the child process behind it.
 *
 * What runs in the child (environment, shell, working dir) stays with each
 * host: berrry_pty_fork() returns like forkpty(), 0 in the child, which then
 * sets up and execs on its own. */
#ifndef BERRRY_PTY_POSIX_H
#define BERRRY_PTY_POSIX_H

#include <stddef.h>
#include <sys/types.h>

struct BerrryTerminal;

/* forkpty() sized to t->cols x t->rows. Parent: fills t->master_fd (non
 * blocking), t->child_pid, t->alive and returns the pid. Child: returns 0
 * with the signal mask cleared. <0 on failure (t->master_fd = -1). */
pid_t berrry_pty_fork(struct BerrryTerminal *t);
/* Is the child still running? Reaps it and closes the fd once it is gone. */
int berrry_pty_alive(struct BerrryTerminal *t);
/* SIGHUP the child's process group, SIGKILL after 200 ms. */
void berrry_pty_stop(struct BerrryTerminal *t);
/* All of data, retrying short writes; 1 when everything was written. */
int berrry_pty_write(struct BerrryTerminal *t, const char *data, size_t len);
/* TIOCSWINSZ from t->cols x t->rows. */
void berrry_pty_resize(struct BerrryTerminal *t);

#endif
