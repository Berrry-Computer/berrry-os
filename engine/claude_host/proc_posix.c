/* Child processes for the POSIX ClaudePlatform (platform_posix.c): the
 * proc_* hooks of claude_host.h on posix_spawn, with the parent's pipe ends
 * non-blocking in platform_posix.c's poll() loop.
 *
 * - posix_spawn, not fork: musl runs it as clone(CLONE_VM|CLONE_VFORK), so
 *   a 150 MB JS heap is not copied (and it is safe with the main thread
 *   parked in pthread_join). argv[0] is looked up in the child's env PATH
 *   (libuv's rule), not ours.
 * - Pipes: stdin/stdout/stderr are pipes, other 'pipe' entries (fd >= 3) a
 *   socketpair (both ways, like libuv). Our ends are O_NONBLOCK|FD_CLOEXEC;
 *   the child's ends are moved above CLAUDE_MAX_STDIO first, so the dup2 to
 *   fd i always clears FD_CLOEXEC. No other fd of ours reaches a child:
 *   POSIX_SPAWN_CLOEXEC_DEFAULT on Darwin, on Linux an addclose for every fd
 *   in /proc/self/fd without FD_CLOEXEC (the http sockets, the winch pipe).
 * - Exit: a SIGCHLD self-pipe in the same poll(); waitpid(pid, WNOHANG) per
 *   child, never waitpid(-1) (nothing else of ours is reaped).
 * - The child gets the default for SIGPIPE (we ignore it) and an empty mask.
 * - detached: POSIX_SPAWN_SETSID (own session and group, as node does), so
 *   Claude Code's process.kill(-pid, sig) reaches the whole tree.
 * - While a running child inherited our stdin (stdio 'inherit', an editor),
 *   the loop stops reading it (claude_proc_posix_owns_stdin).
 */
#include "claude_host.h"
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#ifdef __APPLE__
#include <TargetConditionals.h>
#endif
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

#define MAX_CHILD 64

typedef struct { uint8_t *p; size_t n, off; int close_after; } Queue;
typedef struct {
    int used, id, pid, ref, exited, inherit_stdin;
    int fds[CLAUDE_MAX_STDIO];   /* our ends, -1 none */
    int rd[CLAUDE_MAX_STDIO];    /* we read it (stdout/stderr, socketpairs) */
    int wr[CLAUDE_MAX_STDIO];    /* we write it (stdin, socketpairs) */
    Queue q[CLAUDE_MAX_STDIO];
} Child;

static Child kids[MAX_CHILD];
static ClaudeHost *host;
static int chld_pipe[2] = {-1, -1};
/* what claude_proc_posix_pollfds put where: slot * 16 + index, -1 the SIGCHLD pipe */
static int tags[MAX_CHILD * CLAUDE_MAX_STDIO + 1];

/* ---------------------------------------------------------------- signals */

static const struct { const char *name; int sig; } sigs[] = {
#define S(x) {#x, x},
    S(SIGHUP) S(SIGINT) S(SIGQUIT) S(SIGILL) S(SIGTRAP) S(SIGABRT) S(SIGBUS) S(SIGFPE) S(SIGKILL)
    S(SIGUSR1) S(SIGSEGV) S(SIGUSR2) S(SIGPIPE) S(SIGALRM) S(SIGTERM) S(SIGCHLD) S(SIGCONT)
    S(SIGSTOP) S(SIGTSTP) S(SIGTTIN) S(SIGTTOU) S(SIGURG) S(SIGXCPU) S(SIGXFSZ) S(SIGVTALRM)
    S(SIGPROF) S(SIGWINCH) S(SIGIO) S(SIGSYS)
#undef S
};
static int sig_num(const char *name) {
    if (!name || !*name || !strcmp(name, "0")) return 0;
    for (size_t i = 0; i < sizeof sigs / sizeof *sigs; i++) if (!strcmp(sigs[i].name, name)) return sigs[i].sig;
    return -1;
}
static const char *sig_name(int sig) {
    for (size_t i = 0; i < sizeof sigs / sizeof *sigs; i++) if (sigs[i].sig == sig) return sigs[i].name;
    return "SIGKILL";
}

static void on_chld(int sig) {
    (void)sig;
    int e = errno;
    if (chld_pipe[1] >= 0) { char c = 1; (void)!write(chld_pipe[1], &c, 1); }
    errno = e;
}
static void drain_chld(void) {
    char b[64];
    while (read(chld_pipe[0], b, sizeof b) > 0) {}
}
static void set_fl(int fd) {
    fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK);
    fcntl(fd, F_SETFD, FD_CLOEXEC);
}
static int ensure_init(void) {
    if (chld_pipe[0] >= 0) return 0;
    if (pipe(chld_pipe)) return errno;
    set_fl(chld_pipe[0]); set_fl(chld_pipe[1]);
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_chld;
    sa.sa_flags = SA_RESTART | SA_NOCLDSTOP;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGCHLD, &sa, NULL);
    return 0;
}

/* ---------------------------------------------------------------- spawn */

static const char *env_get(const char *const *envp, const char *k) {
    size_t kl = strlen(k);
    for (const char *const *e = envp; e && *e; e++)
        if (!strncmp(*e, k, kl) && (*e)[kl] == '=') return *e + kl + 1;
    return NULL;
}
/* argv[0] -> the file to exec (malloc'd), or NULL with *err set */
static char *resolve(const char *file, const char *const *envp, const char *cwd, int *err) {
    if (strchr(file, '/')) {
        if (file[0] == '/') return strdup(file);
        size_t a = strlen(cwd), b = strlen(file);
        char *p = malloc(a + b + 2);
        memcpy(p, cwd, a); p[a] = '/'; memcpy(p + a + 1, file, b + 1);
        return p;
    }
    const char *path = env_get(envp, "PATH");
    if (!path) path = getenv("PATH");
    if (!path) path = "/usr/local/bin:/usr/bin:/bin";
    int seen_noexec = 0;
    size_t fl = strlen(file), cl = strlen(cwd);
    for (const char *s = path;; ) {
        const char *e = strchr(s, ':');
        size_t dl = e ? (size_t)(e - s) : strlen(s);
        char *p = malloc(cl + dl + fl + 3), *q = p;
        if (dl == 0) { memcpy(q, cwd, cl); q += cl; }                 /* "" = cwd */
        else {
            if (s[0] != '/') { memcpy(q, cwd, cl); q += cl; *q++ = '/'; }
            memcpy(q, s, dl); q += dl;
        }
        *q++ = '/'; memcpy(q, file, fl + 1);
        struct stat st;
        if (!stat(p, &st) && S_ISREG(st.st_mode)) {
            if (!access(p, X_OK)) return p;
            seen_noexec = 1;
        }
        free(p);
        if (!e) break;
        s = e + 1;
    }
    *err = seen_noexec ? EACCES : ENOENT;
    return NULL;
}

/* Start s; our ends in fds[] (-1 when not a pipe). 0 or an errno. */
static int start(const ClaudeSpawn *s, int fds[CLAUDE_MAX_STDIO], int *pid_out) {
    int r = ensure_init();
    if (r) return r;
    for (int i = 0; i < CLAUDE_MAX_STDIO; i++) fds[i] = -1;
    char *file = resolve(s->argv[0], s->envp, s->cwd, &r);
    if (!file) return r;
    int theirs[CLAUDE_MAX_STDIO], devnull = -1;
    for (int i = 0; i < CLAUDE_MAX_STDIO; i++) theirs[i] = -1;
    posix_spawn_file_actions_t fa;
    posix_spawnattr_t at;
    posix_spawn_file_actions_init(&fa);
    posix_spawnattr_init(&at);
    for (int i = 0; i < s->nstdio && !r; i++) {
        int m = s->stdio[i], p[2];
        if (m == CLAUDE_STDIO_PIPE) {
            if (i < 3 ? pipe(p) : socketpair(AF_UNIX, SOCK_STREAM, 0, p)) { r = errno; break; }
            int ours = i == 0 ? p[1] : p[0], other = i == 0 ? p[0] : p[1];
            set_fl(ours);
            fds[i] = ours;
            /* above every target fd, CLOEXEC: the dup2 below clears it */
            theirs[i] = fcntl(other, F_DUPFD_CLOEXEC, CLAUDE_MAX_STDIO);
            close(other);
            if (theirs[i] < 0) { r = errno; break; }
            posix_spawn_file_actions_adddup2(&fa, theirs[i], i);
        } else if (m == CLAUDE_STDIO_IGNORE) {
            if (devnull < 0) {
                devnull = open("/dev/null", O_RDWR | O_CLOEXEC);
                if (devnull >= 0 && devnull < CLAUDE_MAX_STDIO) {
                    int d = fcntl(devnull, F_DUPFD_CLOEXEC, CLAUDE_MAX_STDIO);
                    close(devnull); devnull = d;
                }
                if (devnull < 0) { r = errno; break; }
            }
            posix_spawn_file_actions_adddup2(&fa, devnull, i);
        } else if (m == CLAUDE_STDIO_INHERIT) {
            if (i > 2) continue;
#ifdef __APPLE__
            posix_spawn_file_actions_addinherit_np(&fa, i);
#endif
        } else if (m >= 0) {
            /* an fd of ours: a copy above the targets, so an fd that is
             * itself a target (stdio [1, 2] swapped) is not overwritten first */
            int d = fcntl(m, F_DUPFD_CLOEXEC, CLAUDE_MAX_STDIO);
            if (d < 0) { r = errno; break; }
            theirs[i] = d;
            posix_spawn_file_actions_adddup2(&fa, d, i);
        }
    }
#ifndef __APPLE__
    /* fds 0..nstdio-1 not named above (a gap: undefined -> 'ignore' did
     * open /dev/null) are left as they are only for 0-2 'inherit'. */
    if (!r) {
        DIR *d = opendir("/proc/self/fd");
        if (d) {
            int dfd = dirfd(d);
            struct dirent *de;
            while ((de = readdir(d))) {
                int fd = atoi(de->d_name);
                if (de->d_name[0] < '0' || de->d_name[0] > '9' || fd == dfd || fd < 3) continue;
                if (fd < s->nstdio) continue;   /* replaced by a dup2 */
                int fl = fcntl(fd, F_GETFD);
                if (fl >= 0 && !(fl & FD_CLOEXEC)) posix_spawn_file_actions_addclose(&fa, fd);
            }
            closedir(d);
        }
    }
#endif
#if defined(__APPLE__) && TARGET_OS_IOS
    /* posix_spawn_file_actions_addchdir_np is unavailable on iOS (and an
     * App Store app cannot spawn anyway): the child keeps our cwd. */
#else
    if (!r) {
        r = posix_spawn_file_actions_addchdir_np(&fa, s->cwd);
    }
#endif
    if (!r) {
        short flags = POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK;
#ifdef __APPLE__
        flags |= POSIX_SPAWN_CLOEXEC_DEFAULT;
#endif
        if (s->detached) flags |= POSIX_SPAWN_SETSID;
        sigset_t def, none;
        sigemptyset(&def);
        sigaddset(&def, SIGPIPE); sigaddset(&def, SIGCHLD); sigaddset(&def, SIGWINCH);
        sigaddset(&def, SIGUSR1); sigaddset(&def, SIGINT); sigaddset(&def, SIGTERM);
        sigemptyset(&none);
        posix_spawnattr_setsigdefault(&at, &def);
        posix_spawnattr_setsigmask(&at, &none);
        posix_spawnattr_setflags(&at, flags);
        pid_t pid;
        r = posix_spawn(&pid, file, &fa, &at, (char *const *)s->argv, (char *const *)s->envp);
        if (!r) *pid_out = pid;
    }
    posix_spawn_file_actions_destroy(&fa);
    posix_spawnattr_destroy(&at);
    for (int i = 0; i < CLAUDE_MAX_STDIO; i++) if (theirs[i] >= 0) close(theirs[i]);
    if (devnull >= 0) close(devnull);
    free(file);
    if (r) for (int i = 0; i < CLAUDE_MAX_STDIO; i++) if (fds[i] >= 0) { close(fds[i]); fds[i] = -1; }
    return r;
}

static Child *find(int id) {
    for (int i = 0; i < MAX_CHILD; i++) if (kids[i].used && kids[i].id == id) return &kids[i];
    return NULL;
}
static void close_pipe(Child *c, int i) {
    if (c->fds[i] >= 0) close(c->fds[i]);
    c->fds[i] = -1;
    c->rd[i] = c->wr[i] = 0;
    free(c->q[i].p);
    memset(&c->q[i], 0, sizeof c->q[i]);
}
static void maybe_free(Child *c) {
    if (!c->exited) return;
    for (int i = 0; i < CLAUDE_MAX_STDIO; i++) if (c->fds[i] >= 0) return;
    memset(c, 0, sizeof *c);
}

static int proc_spawn(ClaudeHost *h, int id, const ClaudeSpawn *s, int *pid) {
    host = h;
    Child *c = NULL;
    for (int i = 0; i < MAX_CHILD; i++) if (!kids[i].used) { c = &kids[i]; break; }
    if (!c) return EAGAIN;
    int fds[CLAUDE_MAX_STDIO];
    int r = start(s, fds, pid);
    if (r) return r;
    memset(c, 0, sizeof *c);
    c->used = 1; c->id = id; c->pid = *pid; c->ref = 1;
    c->inherit_stdin = s->stdio[0] == CLAUDE_STDIO_INHERIT || s->stdio[0] == 0;
    for (int i = 0; i < CLAUDE_MAX_STDIO; i++) {
        c->fds[i] = fds[i];
        if (fds[i] < 0) continue;
        c->rd[i] = i != 0;
        c->wr[i] = i == 0 || i > 2;
    }
    return 0;
}

static int flush(Child *c, int i) {
    Queue *q = &c->q[i];
    while (q->off < q->n) {
        ssize_t w = write(c->fds[i], q->p + q->off, q->n - q->off);
        if (w < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN) return 0;
            return errno;
        }
        q->off += w;
    }
    free(q->p);
    q->p = NULL; q->n = q->off = 0;
    if (q->close_after) {
        if (c->rd[i]) shutdown(c->fds[i], SHUT_WR), c->wr[i] = 0, q->close_after = 0;
        else close_pipe(c, i);
    }
    return 0;
}
static int proc_write(int id, int index, const void *p, size_t n) {
    Child *c = find(id);
    if (!c || index < 0 || index >= CLAUDE_MAX_STDIO || c->fds[index] < 0 || !c->wr[index] || c->q[index].close_after) return EPIPE;
    Queue *q = &c->q[index];
    if (q->off) { memmove(q->p, q->p + q->off, q->n - q->off); q->n -= q->off; q->off = 0; }
    uint8_t *np = realloc(q->p, q->n + n + 1);
    if (!np) return ENOMEM;
    q->p = np;
    memcpy(q->p + q->n, p, n);
    q->n += n;
    int r = flush(c, index);
    if (r) close_pipe(c, index), maybe_free(c);
    return r;
}
static void proc_close(int id, int index) {
    Child *c = find(id);
    if (!c || index < 0 || index >= CLAUDE_MAX_STDIO || c->fds[index] < 0) return;
    if (!c->wr[index]) return;
    c->q[index].close_after = 1;
    if (flush(c, index)) close_pipe(c, index);
    maybe_free(c);
}
static int proc_kill(int id, const char *sig) {
    Child *c = find(id);
    int n = sig_num(sig);
    if (n < 0) return EINVAL;
    if (!c || c->exited) return ESRCH;
    return kill(c->pid, n) ? errno : 0;
}
static void proc_ref(int id, int ref) {
    Child *c = find(id);
    if (c) c->ref = ref;
}
static int proc_busy(void) {
    for (int i = 0; i < MAX_CHILD; i++) {
        Child *c = &kids[i];
        if (!c->used || !c->ref) continue;
        if (!c->exited) return 1;
        for (int k = 0; k < CLAUDE_MAX_STDIO; k++) if (c->rd[k]) return 1;
    }
    return 0;
}
static int do_kill(int pid, const char *sig) {
    int n = sig_num(sig);
    if (n < 0) return EINVAL;
    return kill(pid, n) ? errno : 0;
}

/* ---------------------------------------------------------------- event loop */

int claude_proc_posix_owns_stdin(void) {
    for (int i = 0; i < MAX_CHILD; i++) if (kids[i].used && !kids[i].exited && kids[i].inherit_stdin) return 1;
    return 0;
}

int claude_proc_posix_pollfds(struct pollfd *fds, int max) {
    int n = 0;
    if (chld_pipe[0] < 0 || max < 1) return 0;
    fds[n] = (struct pollfd){chld_pipe[0], POLLIN, 0};
    tags[n++] = -1;
    for (int s = 0; s < MAX_CHILD; s++) {
        Child *c = &kids[s];
        if (!c->used) continue;
        for (int i = 0; i < CLAUDE_MAX_STDIO && n < max; i++) {
            if (c->fds[i] < 0) continue;
            short ev = (c->rd[i] ? POLLIN : 0) | (c->wr[i] && c->q[i].n > c->q[i].off ? POLLOUT : 0);
            if (!ev) continue;
            fds[n] = (struct pollfd){c->fds[i], ev, 0};
            tags[n++] = s * 16 + i;
        }
    }
    return n;
}

static void reap(void) {
    for (int s = 0; s < MAX_CHILD; s++) {
        Child *c = &kids[s];
        if (!c->used || c->exited) continue;
        int st = 0;
        pid_t r = waitpid(c->pid, &st, WNOHANG);
        if (r == 0 || (r < 0 && errno == EINTR)) continue;
        c->exited = 1;
        int code = -1;
        const char *sig = NULL;
        if (r < 0) code = 0;                        /* ECHILD: reaped elsewhere */
        else if (WIFSIGNALED(st)) sig = sig_name(WTERMSIG(st));
        else code = WEXITSTATUS(st);
        int id = c->id;
        /* stdin goes with the process (EPIPE from then on) */
        if (c->fds[0] >= 0) close_pipe(c, 0);
        maybe_free(c);
        if (host) claude_host_on_child(host, id, CLAUDE_CHILD_EXIT, 0, NULL, 0, code, sig);
    }
}

void claude_proc_posix_dispatch(ClaudeHost *h, struct pollfd *fds, int n) {
    static uint8_t buf[65536];
    int chld = 0;
    host = h;
    for (int k = 0; k < n; k++) {
        if (!fds[k].revents) continue;
        if (tags[k] < 0) { drain_chld(); chld = 1; continue; }
        Child *c = &kids[tags[k] >> 4];
        int i = tags[k] & 15;
        if (!c->used || c->fds[i] != fds[k].fd) continue;
        if ((fds[k].revents & POLLOUT) || ((fds[k].revents & (POLLERR | POLLHUP)) && !c->rd[i])) {
            if (fds[k].revents & POLLOUT ? flush(c, i) : EPIPE) { close_pipe(c, i); maybe_free(c); continue; }
        }
        if (c->rd[i] && (fds[k].revents & (POLLIN | POLLHUP | POLLERR))) {
            ssize_t m = read(c->fds[i], buf, sizeof buf);
            if (m < 0 && (errno == EINTR || errno == EAGAIN)) continue;
            int id = c->id;
            if (m > 0) { claude_host_on_child(h, id, CLAUDE_CHILD_DATA, i, buf, m, 0, NULL); continue; }
            close_pipe(c, i);
            maybe_free(c);
            claude_host_on_child(h, id, CLAUDE_CHILD_EOF, i, NULL, 0, 0, NULL);
        }
    }
    if (chld) reap();
}

/* ---------------------------------------------------------------- spawnSync */

static double mono_ms(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1e3 + t.tv_nsec / 1e6; }

typedef struct { uint8_t *p; size_t n, cap; } Buf;
static void buf_add(Buf *b, const void *p, size_t n) {
    if (b->n + n > b->cap) { b->cap = (b->n + n) * 2 + 4096; b->p = realloc(b->p, b->cap); }
    memcpy(b->p + b->n, p, n);
    b->n += n;
}

/* After the child exits, output still on its pipes is read until EOF; a
 * grandchild that keeps a pipe open (a daemon) would hold node's spawnSync
 * forever, here only until the pipes stay quiet for this long. */
#define SYNC_LINGER_MS 500

static int proc_run(const ClaudeSpawn *s, const void *in, size_t inlen, double timeout_ms,
                    const char *kill_signal, double max_buffer, ClaudeRunResult *rr) {
    int fds[CLAUDE_MAX_STDIO], pid = 0;
    memset(rr, 0, sizeof *rr);
    int ks = sig_num(kill_signal);
    if (ks <= 0) ks = SIGTERM;
    int r = start(s, fds, &pid);
    if (r) return r;
    rr->pid = pid;
    /* fds 3+ (socketpairs): not read; closed so the child sees EOF */
    for (int i = 3; i < CLAUDE_MAX_STDIO; i++) if (fds[i] >= 0) { close(fds[i]); fds[i] = -1; }
    size_t inoff = 0;
    if (fds[0] >= 0 && !inlen) { close(fds[0]); fds[0] = -1; }
    Buf out = {0}, err = {0};
    double t0 = mono_ms(), deadline = timeout_ms > 0 ? t0 + timeout_ms : -1, killed_at = -1, exited_at = -1, last_data = t0;
    int status = 0, exited = 0, took_chld = 0;
    for (;;) {
        if (!exited) {
            int st;
            pid_t w = waitpid(pid, &st, WNOHANG);
            if (w == pid || (w < 0 && errno != EINTR)) {
                exited = 1; status = w == pid ? st : 0; exited_at = mono_ms();
                if (fds[0] >= 0) { close(fds[0]); fds[0] = -1; }
            }
        }
        int open_rd = fds[1] >= 0 || fds[2] >= 0;
        double now = mono_ms();
        if (exited && (!open_rd || now - (last_data > exited_at ? last_data : exited_at) > SYNC_LINGER_MS)) break;
        if (!exited && deadline >= 0 && now >= deadline && killed_at < 0) {
            rr->timed_out = 1; kill(pid, ks); killed_at = now;
        }
        if (!exited && killed_at >= 0 && now - killed_at > 2000) { kill(pid, SIGKILL); killed_at = now + 1e9; }
        struct pollfd p[4];
        int map[4], np = 0;
        p[np] = (struct pollfd){chld_pipe[0], POLLIN, 0}; map[np++] = -1;
        if (fds[0] >= 0) { p[np] = (struct pollfd){fds[0], POLLOUT, 0}; map[np++] = 0; }
        for (int i = 1; i < 3; i++) if (fds[i] >= 0) { p[np] = (struct pollfd){fds[i], POLLIN, 0}; map[np++] = i; }
        int to = 100;
        if (deadline >= 0 && killed_at < 0) { double d = deadline - now; if (d < to) to = d < 0 ? 0 : (int)d + 1; }
        int pr = poll(p, np, to);
        if (pr <= 0) continue;
        for (int k = 0; k < np; k++) {
            if (!p[k].revents) continue;
            int i = map[k];
            if (i < 0) { drain_chld(); took_chld = 1; continue; }
            if (i == 0) {
                ssize_t w = write(fds[0], (const uint8_t *)in + inoff, inlen - inoff);
                if (w > 0) inoff += w;
                if ((w < 0 && errno != EAGAIN && errno != EINTR) || inoff >= inlen) { close(fds[0]); fds[0] = -1; }
                continue;
            }
            uint8_t b[65536];
            ssize_t m = read(fds[i], b, sizeof b);
            if (m < 0 && (errno == EINTR || errno == EAGAIN)) continue;
            if (m <= 0) { close(fds[i]); fds[i] = -1; continue; }
            last_data = mono_ms();
            Buf *dst = i == 1 ? &out : &err;
            buf_add(dst, b, m);
            if (max_buffer > 0 && dst->n > max_buffer && !rr->overflow) {
                dst->n = (size_t)max_buffer;
                rr->overflow = 1;
                if (!exited) { kill(pid, ks); if (killed_at < 0) killed_at = mono_ms(); }
            }
        }
    }
    if (!exited) waitpid(pid, &status, 0);
    for (int i = 0; i < 3; i++) if (fds[i] >= 0) close(fds[i]);
    /* SIGCHLDs of async children read here: let the loop look again */
    if (took_chld) { char c = 1; (void)!write(chld_pipe[1], &c, 1); }
    if (WIFSIGNALED(status)) { rr->signal = sig_name(WTERMSIG(status)); rr->status = -1; }
    else rr->status = WEXITSTATUS(status);
    rr->out = out.p; rr->outn = out.n;
    rr->err = err.p; rr->errn = err.n;
    if (!rr->out) rr->out = malloc(1);
    if (!rr->err) rr->err = malloc(1);
    return 0;
}

void claude_proc_posix_install(ClaudePlatform *pf) {
    if (getenv("CLAUDE_QJS_NO_SPAWN") && strcmp(getenv("CLAUDE_QJS_NO_SPAWN"), "0")) return;
    pf->proc_spawn = proc_spawn;
    pf->proc_write = proc_write;
    pf->proc_close = proc_close;
    pf->proc_kill = proc_kill;
    pf->proc_ref = proc_ref;
    pf->proc_busy = proc_busy;
    pf->proc_run = proc_run;
    pf->kill = do_kill;
    pf->pid = (int)getpid();
}
