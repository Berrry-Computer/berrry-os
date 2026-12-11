/* hosts/pty_posix.c -- forkpty terminals for the POSIX hosts (Kindle, Mac).
 * See pty_posix.h. Lifted from hosts/kindle/kindle.c. */
#include "pty_posix.h"
#include "engine.h"

#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/wait.h>
#include <unistd.h>
#if defined(__APPLE__)
#include <util.h>
#else
#include <pty.h>
#endif

pid_t berrry_pty_fork(BerrryTerminal *t) {
    struct winsize ws;
    memset(&ws, 0, sizeof(ws));
    ws.ws_col = (unsigned short)t->cols;
    ws.ws_row = (unsigned short)t->rows;
    pid_t pid = forkpty(&t->master_fd, NULL, NULL, &ws);
    if (pid < 0) {
        t->master_fd = -1;
        return -1;
    }
    if (pid == 0) {
        sigset_t none;
        sigemptyset(&none);
        sigprocmask(SIG_SETMASK, &none, NULL);
        return 0;
    }
    t->child_pid = pid;
    t->alive = 1;
    int flags = fcntl(t->master_fd, F_GETFL, 0);
    if (flags >= 0) (void)fcntl(t->master_fd, F_SETFL, flags | O_NONBLOCK);
    return pid;
}

int berrry_pty_alive(BerrryTerminal *t) {
    if (!t || !t->alive || t->child_pid <= 0) return 0;
    int status = 0;
    pid_t got = waitpid(t->child_pid, &status, WNOHANG);
    if (got == 0) return 1;
    if (got == t->child_pid || (got < 0 && errno == ECHILD)) {
        t->alive = 0;
        if (t->master_fd >= 0) {
            close(t->master_fd);
            t->master_fd = -1;
        }
        return 0;
    }
    return t->alive;
}

static int reaped(pid_t pid, int tries) {
    for (int i = 0; i < tries; i++) {
        int status = 0;
        pid_t got = waitpid(pid, &status, WNOHANG);
        if (got == pid || (got < 0 && errno == ECHILD)) return 1;
        usleep(10000);
    }
    return 0;
}

/* The engine closes master_fd and resets the VT state afterwards. */
void berrry_pty_stop(BerrryTerminal *t) {
    if (t->child_pid <= 0 || !t->alive) return;
    pid_t pid = t->child_pid;
    kill(-pid, SIGHUP);
    kill(pid, SIGHUP);
    if (reaped(pid, 20)) return;
    kill(-pid, SIGKILL);
    kill(pid, SIGKILL);
    (void)reaped(pid, 50);
}

int berrry_pty_write(BerrryTerminal *t, const char *data, size_t len) {
    size_t off = 0;
    int waits = 0;
    while (off < len) {
        ssize_t n = write(t->master_fd, data + off, len - off);
        if (n > 0) {
            off += (size_t)n;
            continue;
        }
        if (n < 0 && errno == EINTR) continue;
        if (n < 0 && errno == EAGAIN && waits++ < 200) {   /* the child is slow to read: up to 200 ms */
            usleep(1000);
            continue;
        }
        break;
    }
    return off == len;
}

void berrry_pty_resize(BerrryTerminal *t) {
    struct winsize ws;
    memset(&ws, 0, sizeof(ws));
    ws.ws_col = (unsigned short)t->cols;
    ws.ws_row = (unsigned short)t->rows;
    (void)ioctl(t->master_fd, TIOCSWINSZ, &ws);
}
