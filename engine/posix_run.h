/* engine/posix_run.h -- the fork/exec behind BerrryHost.run_command
 * (the control protocol's terminal.run, engine/bcp.c).
 *
 * For hosts that can fork: Android (hosts/android/jni/pty_android.c) and the Kindle /
 * Mac host runner (hosts/kindle/kindle.c). Static functions in a header so
 * a host includes it next to its hook and no build list changes; the engine
 * core (the engine/ sources) never forks (iOS and the bare-metal kernel cannot).
 *
 *   BerrryEnvp e = {0};
 *   berrry_envp_inherit(&e);                     // this process's environ
 *   berrry_envp_set(&e, "HOME", home, 1);        // then the host's userland
 *   rc = berrry_posix_run(req, res, "/bin/sh", &e, home);
 *   berrry_envp_free(&e);
 *
 * The child: its own process group (a timeout kills every process the
 * command started), default signal dispositions and an empty signal mask
 * (the app ignores SIGPIPE; `yes | head` must still end), stdin a socket
 * the parent feeds req->stdin_data into (send with no SIGPIPE, so a child
 * that exits early cannot kill the app), stdout/stderr pipes, every other fd
 * closed. Only async-signal-safe calls between fork and exec: the
 * environment and argv are built before fork. */
#ifndef BERRRY_POSIX_RUN_H
#define BERRRY_POSIX_RUN_H

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include "berrry_host.h"

extern char **environ;

/* ---- an environment built before fork --------------------------------- */
typedef struct BerrryEnvp {
    char **v;     /* "KEY=VALUE", NULL-terminated */
    int n, cap;
} BerrryEnvp;

static int berrry_envp_find(const BerrryEnvp *e, const char *key, size_t kl) {
    for (int i = 0; i < e->n; i++)
        if (!strncmp(e->v[i], key, kl) && e->v[i][kl] == '=') return i;
    return -1;
}

static void berrry_envp_set(BerrryEnvp *e, const char *key, const char *val, int overwrite) {
    if (!key || !*key || !val) return;
    size_t kl = strlen(key), vl = strlen(val);
    int at = berrry_envp_find(e, key, kl);
    if (at >= 0 && !overwrite) return;
    char *kv = (char *)malloc(kl + vl + 2);
    if (!kv) return;
    memcpy(kv, key, kl);
    kv[kl] = '=';
    memcpy(kv + kl + 1, val, vl + 1);
    if (at >= 0) { free(e->v[at]); e->v[at] = kv; return; }
    if (e->n + 2 > e->cap) {
        int cap = e->cap ? e->cap * 2 : 64;
        char **p = (char **)realloc(e->v, (size_t)cap * sizeof(char *));
        if (!p) { free(kv); return; }
        e->v = p;
        e->cap = cap;
    }
    e->v[e->n++] = kv;
    e->v[e->n] = NULL;
}

static void berrry_envp_unset(BerrryEnvp *e, const char *key) {
    int at = berrry_envp_find(e, key, strlen(key));
    if (at < 0) return;
    free(e->v[at]);
    e->v[at] = e->v[--e->n];
    e->v[e->n] = NULL;
}

/* Start from this process's environment (what a terminal child inherits). */
static void berrry_envp_inherit(BerrryEnvp *e) {
    for (char **p = environ; p && *p; p++) {
        const char *eq = strchr(*p, '=');
        if (!eq || eq == *p) continue;
        char key[256];
        size_t kl = (size_t)(eq - *p);
        if (kl >= sizeof(key)) continue;
        memcpy(key, *p, kl);
        key[kl] = '\0';
        berrry_envp_set(e, key, eq + 1, 1);
    }
}

static void berrry_envp_free(BerrryEnvp *e) {
    for (int i = 0; i < e->n; i++) free(e->v[i]);
    free(e->v);
    memset(e, 0, sizeof(*e));
}

/* ---- the run ------------------------------------------------------------ */
static long long berrry_posix_run_now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static void berrry_posix_run_cloexec_nb(int fd) {
    int fl = fcntl(fd, F_GETFD, 0);
    if (fl >= 0) fcntl(fd, F_SETFD, fl | FD_CLOEXEC);
    fl = fcntl(fd, F_GETFL, 0);
    if (fl >= 0) fcntl(fd, F_SETFL, fl | O_NONBLOCK);
}

/* Append what is readable on fd to buf, keeping at most *budget bytes in
 * total; the rest is read and dropped. 0: still open, 1: EOF or error. */
static int berrry_posix_run_drain(int fd, char **buf, size_t *len, size_t *cap,
                                  size_t *budget, int *truncated) {
    char chunk[16384];
    for (;;) {
        ssize_t r = read(fd, chunk, sizeof(chunk));
        if (r > 0) {
            size_t keep = (size_t)r <= *budget ? (size_t)r : *budget;
            if ((size_t)r > keep) *truncated = 1;
            if (keep) {
                if (*len + keep + 1 > *cap) {
                    size_t nc = *cap ? *cap : 8192;
                    while (nc < *len + keep + 1) nc *= 2;
                    char *p = (char *)realloc(*buf, nc);
                    if (!p) { *truncated = 1; keep = 0; }
                    else { *buf = p; *cap = nc; }
                }
                if (keep) {
                    memcpy(*buf + *len, chunk, keep);
                    *len += keep;
                    (*buf)[*len] = '\0';
                    *budget -= keep;
                }
            }
            continue;
        }
        if (r < 0 && errno == EINTR) continue;
        if (r < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) return 0;
        return 1;
    }
}

/* Run `shell -c req->command` in cwd (relative: under home; NULL: home).
 * Blocks until the child is reaped (see BerrryHost.run_command). */
static int berrry_posix_run(const BerrryRunRequest *req, BerrryRunResult *res,
                            const char *shell, BerrryEnvp *env, const char *home) {
    memset(res, 0, sizeof(*res));
    char cwd[4096];
    if (!req->cwd || !*req->cwd) snprintf(cwd, sizeof(cwd), "%s", home ? home : "/");
    else if (req->cwd[0] == '/') snprintf(cwd, sizeof(cwd), "%s", req->cwd);
    else snprintf(cwd, sizeof(cwd), "%s/%s", home ? home : "", req->cwd);
    struct stat st;
    if (stat(cwd, &st) != 0 || !S_ISDIR(st.st_mode)) {
        snprintf(res->error, sizeof(res->error), "cwd is not a directory: %s", cwd);
        return -1;
    }
    if (access(shell, X_OK) != 0) {
        snprintf(res->error, sizeof(res->error), "no shell at %s", shell);
        return -1;
    }
    berrry_envp_set(env, "PWD", cwd, 1);
    berrry_envp_unset(env, "OLDPWD");
    const char *base = strrchr(shell, '/');
    base = base ? base + 1 : shell;
    char *argv[4] = { (char *)base, (char *)"-c", (char *)req->command, NULL };

    int sv[2] = { -1, -1 }, po[2] = { -1, -1 }, pe[2] = { -1, -1 };
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0 || pipe(po) != 0 || pipe(pe) != 0) {
        snprintf(res->error, sizeof(res->error), "pipe: %s", strerror(errno));
        int all[6] = { sv[0], sv[1], po[0], po[1], pe[0], pe[1] };
        for (int i = 0; i < 6; i++) if (all[i] >= 0) close(all[i]);
        return -1;
    }
    /* Parent ends: close-on-exec (another thread's fork must not keep them)
     * and non-blocking. Child ends are dup2'd onto 0/1/2, which clears it. */
    berrry_posix_run_cloexec_nb(sv[0]);
    berrry_posix_run_cloexec_nb(po[0]);
    berrry_posix_run_cloexec_nb(pe[0]);
    for (int i = 0; i < 2; i++) {
        int fl = fcntl(i ? po[1] : sv[1], F_GETFD, 0);
        if (fl >= 0) fcntl(i ? po[1] : sv[1], F_SETFD, fl | FD_CLOEXEC);
    }
    { int fl = fcntl(pe[1], F_GETFD, 0); if (fl >= 0) fcntl(pe[1], F_SETFD, fl | FD_CLOEXEC); }
#ifdef SO_NOSIGPIPE
    { int one = 1; setsockopt(sv[0], SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof(one)); }
#endif
    struct rlimit rl;
    int maxfd = 1024;
    if (getrlimit(RLIMIT_NOFILE, &rl) == 0 && rl.rlim_cur != RLIM_INFINITY && rl.rlim_cur < 65536)
        maxfd = (int)rl.rlim_cur;
    char *const *envp = env->v;

    pid_t pid = fork();
    if (pid < 0) {
        snprintf(res->error, sizeof(res->error), "fork: %s", strerror(errno));
        close(sv[0]); close(sv[1]); close(po[0]); close(po[1]); close(pe[0]); close(pe[1]);
        return -1;
    }
    if (pid == 0) {
        setpgid(0, 0);
        struct sigaction sa;
        memset(&sa, 0, sizeof(sa));
        sa.sa_handler = SIG_DFL;
        sigemptyset(&sa.sa_mask);
        for (int s = 1; s < 32; s++) if (s != SIGKILL && s != SIGSTOP) sigaction(s, &sa, NULL);
        sigset_t none;
        sigemptyset(&none);
        sigprocmask(SIG_SETMASK, &none, NULL);
        if (dup2(sv[1], 0) < 0 || dup2(po[1], 1) < 0 || dup2(pe[1], 2) < 0) _exit(126);
        for (int fd = 3; fd < maxfd; fd++) close(fd);
        if (chdir(cwd) != 0) _exit(126);
        execve(shell, argv, envp);
        _exit(127);
    }
    setpgid(pid, pid);   /* the child does it too; whichever runs first wins */
    close(sv[1]); close(po[1]); close(pe[1]);
    int in_fd = sv[0], out_fd = po[0], err_fd = pe[0];
    size_t in_off = 0;
    if (!req->stdin_data || !req->stdin_len) { close(in_fd); in_fd = -1; }

    size_t out_cap = 0, err_cap = 0, budget = req->max_bytes;
    long long start = berrry_posix_run_now_ms();
    long long deadline = start + (req->timeout_ms > 0 ? req->timeout_ms : 1);
    long long kill_at = 0, reaped_at = 0;
    int reaped = 0, killed = 0, lost = 0, status = 0;
    for (;;) {
        long long now = berrry_posix_run_now_ms();
        if (!reaped) {
            int cancel = req->cancel && *req->cancel;
            if (cancel && !killed) {
                kill(-pid, SIGKILL);
                killed = 1;
            } else if (!res->timed_out && now >= deadline) {
                res->timed_out = 1;
                kill(-pid, SIGTERM);
                kill_at = now + 2000;
            } else if (kill_at && !killed && now >= kill_at) {
                kill(-pid, SIGKILL);
                killed = 1;
            }
            pid_t w = waitpid(pid, &status, WNOHANG);
            if (w == pid) { reaped = 1; reaped_at = now; }
            else if (w < 0 && errno == ECHILD) { reaped = lost = 1; reaped_at = now; }   /* reaped elsewhere */
        }
        /* The shell is gone: what is left on the pipes is a background job
         * holding them. Take what is there, then stop listening. */
        if (reaped && (out_fd >= 0 || err_fd >= 0) && now - reaped_at > 200) break;
        if (reaped && out_fd < 0 && err_fd < 0) break;
        struct pollfd pf[3];
        int n = 0, io = -1, oo = -1, eo = -1;
        if (in_fd >= 0) { io = n; pf[n].fd = in_fd; pf[n].events = POLLOUT; pf[n++].revents = 0; }
        if (out_fd >= 0) { oo = n; pf[n].fd = out_fd; pf[n].events = POLLIN; pf[n++].revents = 0; }
        if (err_fd >= 0) { eo = n; pf[n].fd = err_fd; pf[n].events = POLLIN; pf[n++].revents = 0; }
        int pr = poll(pf, (nfds_t)n, 50);
        if (pr < 0 && errno != EINTR) break;
        if (pr <= 0) continue;
        if (io >= 0 && pf[io].revents) {
            while (in_off < req->stdin_len) {
#ifdef MSG_NOSIGNAL
                ssize_t w = send(in_fd, req->stdin_data + in_off, req->stdin_len - in_off, MSG_NOSIGNAL);
#else
                ssize_t w = send(in_fd, req->stdin_data + in_off, req->stdin_len - in_off, 0);
#endif
                if (w > 0) { in_off += (size_t)w; continue; }
                if (w < 0 && errno == EINTR) continue;
                if (w < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) break;
                in_off = req->stdin_len;   /* EPIPE: the child stopped reading */
            }
            if (in_off >= req->stdin_len) { close(in_fd); in_fd = -1; }
        }
        if (oo >= 0 && pf[oo].revents &&
            berrry_posix_run_drain(out_fd, &res->out, &res->out_len, &out_cap, &budget, &res->truncated)) {
            close(out_fd); out_fd = -1;
        }
        if (eo >= 0 && pf[eo].revents &&
            berrry_posix_run_drain(err_fd, &res->err, &res->err_len, &err_cap, &budget, &res->truncated)) {
            close(err_fd); err_fd = -1;
        }
    }
    if (out_fd >= 0) {
        berrry_posix_run_drain(out_fd, &res->out, &res->out_len, &out_cap, &budget, &res->truncated);
        close(out_fd);
    }
    if (err_fd >= 0) {
        berrry_posix_run_drain(err_fd, &res->err, &res->err_len, &err_cap, &budget, &res->truncated);
        close(err_fd);
    }
    if (in_fd >= 0) close(in_fd);
    if (!reaped) {   /* poll failed: make sure nothing is left behind */
        kill(-pid, SIGKILL);
        while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
    }
    if (lost) {
        /* nothing to report: exit stays null */
    } else if (WIFEXITED(status)) {
        res->exited = 1;
        res->exit_code = WEXITSTATUS(status);
    } else if (WIFSIGNALED(status)) {
        res->signal = WTERMSIG(status);
    }
    return 0;
}

#endif
