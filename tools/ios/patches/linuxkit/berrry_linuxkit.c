// SPDX-License-Identifier: GPL-3.0-or-later
// Berrry glue for ios-linuxkit: boots the userspace Linux kernel once per app
// process on a fakefs root and runs guest commands on Berrry terminal jobs.
// Built only into LinuxkitEmbedded.framework by
// tools/ios/build-linuxkit-framework.sh (BERRRY_LINUXKIT=1). It includes
// linuxkit headers and links its libraries, so it is GPL like them; see
// LICENSE.md in this directory.
//
// Model: pid 1 is the guest's /sbin/init (busybox; the rootfs ships a minimal
// inittab), which reaps orphans and never exits. Each run is a new child of
// init on its own pseudo terminal (/dev/pts/N) whose master side is this
// driver: guest output goes to the job's output fd, job input bytes go
// through the guest line discipline (echo, ^C -> SIGINT), and the job's size
// becomes the tty's winsize (SIGWINCH). The Berrry side keeps the host
// terminal raw while a run is live, so the guest owns echo and editing.
#include <errno.h>
#include <stdatomic.h>
#include <limits.h>
#include <poll.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "kernel/calls.h"
#include "kernel/fs.h"
#include "kernel/init.h"
#include "kernel/task.h"
#include "kernel/signal.h"
#include "fs/dev.h"
#include "fs/path.h"
#include "fs/devices.h"
#include "fs/sock.h"
#include "fs/tty.h"

// Mirrors BerrryLinuxJob in hosts/ios/CommandLinux.m.
typedef struct {
    int input, output, error;
    int terminal;
    const char *const *envp;
    const char *cwd;
    void *context;
    int (*cancelled)(void *context);
    int (*size)(void *context, int *columns, int *rows);
    void (*raw)(void *context, int raw);
} BerrryLinuxJob;

// A run outlives berrry_linuxkit_run only as far as the pts is concerned: a
// guest straggler (a background job of the session) may still write after the
// call returns, so the driver never touches job, only out (a dup, -1 once
// detached), and runs are never freed (a few hundred bytes each).
struct run {
    const BerrryLinuxJob *job;
    struct tty *tty;          // pts slave; we hold a reference until the end
    _Atomic int out;
    pthread_mutex_t lock;
    pthread_cond_t done_cond;
    int pid;
    int done;
    int status;
    int stop;
};

static pthread_mutex_t boot_lock = PTHREAD_MUTEX_INITIALIZER;
static int booted;            // 0 not yet, 1 up, <0 boot error (sticky)
static struct run *pending;   // handed to the tty init op, under boot_lock

#define MAX_RUNS 32
static struct run *runs[MAX_RUNS];
static pthread_mutex_t runs_lock = PTHREAD_MUTEX_INITIALIZER;

// ---- console: init's stdio, a black hole --------------------------------
static int console_write(struct tty *tty, const void *buf, size_t len, bool blocking) {
    (void)tty; (void)buf; (void)blocking;
    return (int)len;
}
static const struct tty_driver_ops console_ops = {.write = console_write};
DEFINE_TTY_DRIVER(berrry_console_driver, &console_ops, TTY_CONSOLE_MAJOR, 64);

// ---- pts master side bound to a job ----------------------------------------
static int pty_init(struct tty *tty) {
    tty->data = pending;   // set by run_start under boot_lock
    return 0;
}
static int pty_write(struct tty *tty, const void *buf, size_t len, bool blocking) {
    (void)blocking;
    struct run *r = tty->data;
    int out = r ? atomic_load(&r->out) : -1;
    if (out < 0) return (int)len;
    const char *p = buf;
    size_t left = len;
    while (left > 0) {
        ssize_t n = write(out, p, left);
        if (n < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN) { struct pollfd w = {out, POLLOUT, 0}; poll(&w, 1, 25); continue; }
            break;   // reader gone: drop the output like a hung-up terminal
        }
        p += n; left -= (size_t)n;
    }
    return (int)len;
}
static void pty_cleanup(struct tty *tty) {
    tty->data = NULL;
}
static const struct tty_driver_ops pty_ops = {.init = pty_init, .write = pty_write, .cleanup = pty_cleanup};
static struct tty_driver berrry_pty_driver = {.ops = &pty_ops};

// exit_hook: called for children of init (and init itself) with pids_lock.
static void on_exit_hook(struct task *task, int code) {
    int tgid = task->tgid;
    pthread_mutex_lock(&runs_lock);
    for (int i = 0; i < MAX_RUNS; i++) {
        struct run *r = runs[i];
        if (r && r->pid == tgid) {
            pthread_mutex_lock(&r->lock);
            r->status = code;
            r->done = 1;
            pthread_cond_broadcast(&r->done_cond);
            pthread_mutex_unlock(&r->lock);
        }
    }
    pthread_mutex_unlock(&runs_lock);
}

static void die_hook(const char *msg) {
    fprintf(stderr, "linuxkit: guest kernel panic: %s\n", msg);
    abort();
}

static int boot(const char *root, const char *tmpdir) {
    char data[PATH_MAX];
    if (snprintf(data, sizeof data, "%s/data", root) >= (int)sizeof data) return _ENAMETOOLONG;
    int err = mount_root(&fakefs, data);
    if (err < 0) return err;
    err = become_first_process();
    if (err < 0) return err;
    generic_mknodat(AT_PWD, "/dev/null", S_IFCHR|0666, dev_make(MEM_MAJOR, DEV_NULL_MINOR));
    generic_mknodat(AT_PWD, "/dev/zero", S_IFCHR|0666, dev_make(MEM_MAJOR, DEV_ZERO_MINOR));
    generic_mknodat(AT_PWD, "/dev/full", S_IFCHR|0666, dev_make(MEM_MAJOR, DEV_FULL_MINOR));
    generic_mknodat(AT_PWD, "/dev/random", S_IFCHR|0666, dev_make(MEM_MAJOR, DEV_RANDOM_MINOR));
    generic_mknodat(AT_PWD, "/dev/urandom", S_IFCHR|0666, dev_make(MEM_MAJOR, DEV_URANDOM_MINOR));
    generic_mknodat(AT_PWD, "/dev/tty", S_IFCHR|0666, dev_make(TTY_ALTERNATE_MAJOR, DEV_TTY_MINOR));
    generic_mknodat(AT_PWD, "/dev/console", S_IFCHR|0666, dev_make(TTY_ALTERNATE_MAJOR, DEV_CONSOLE_MINOR));
    generic_mknodat(AT_PWD, "/dev/ptmx", S_IFCHR|0666, dev_make(TTY_ALTERNATE_MAJOR, DEV_PTMX_MINOR));
    generic_mkdirat(AT_PWD, "/dev/pts", 0755);
    generic_mkdirat(AT_PWD, "/proc", 0755);
    do_mount(&procfs, "proc", "/proc", "", 0);
    do_mount(&devptsfs, "devpts", "/dev/pts", "", 0);
    if (tmpdir && *tmpdir) {
        char *prefix = NULL;
        if (asprintf(&prefix, "%s/ishsock", tmpdir) > 0) sock_tmp_prefix = prefix;
    }
    exit_hook = on_exit_hook;
    die_handler = die_hook;
    tty_drivers[TTY_CONSOLE_MAJOR] = &berrry_console_driver;
    set_console_device(TTY_CONSOLE_MAJOR, 1);
    err = create_stdio("/dev/console", TTY_CONSOLE_MAJOR, 1);
    if (err < 0) return err;
    static const char init_argv[] = "/sbin/init\0";
    static const char init_envp[] = "PATH=/usr/sbin:/usr/bin:/sbin:/bin\0HOME=/root\0";
    err = do_execve("/sbin/init", 1, init_argv, init_envp);
    if (err < 0) return err;
    err = task_start(current);
    if (err < 0) { task_discard_unstarted(current); current = NULL; return err; }
    current = NULL;
    return 0;
}

// argv/env as NUL-separated blobs for do_execve.
static char *pack(const char *const *items, int count, size_t *size_out) {
    size_t size = 1;
    for (int i = 0; i < count; i++) size += strlen(items[i]) + 1;
    char *blob = malloc(size), *p = blob;
    if (!blob) return NULL;
    for (int i = 0; i < count; i++) { size_t n = strlen(items[i]) + 1; memcpy(p, items[i], n); p += n; }
    *p = '\0';
    if (size_out) *size_out = size;
    return blob;
}

static int add_run(struct run *r) {
    pthread_mutex_lock(&runs_lock);
    for (int i = 0; i < MAX_RUNS; i++)
        if (!runs[i]) { runs[i] = r; pthread_mutex_unlock(&runs_lock); return 0; }
    pthread_mutex_unlock(&runs_lock);
    return _EAGAIN;
}
static void remove_run(struct run *r) {
    pthread_mutex_lock(&runs_lock);
    for (int i = 0; i < MAX_RUNS; i++)
        if (runs[i] == r) runs[i] = NULL;
    pthread_mutex_unlock(&runs_lock);
}

// New child of init on its own pts, exec'd through /usr/bin/env so argv[0]
// is looked up on the guest PATH. Returns 0 with r->pid set, or an error.
static int run_start(struct run *r, int argc, const char *const *argv, const char *const *envp) {
    int envc = 0;
    while (envp && envp[envc]) envc++;
    const char **full = calloc((size_t)argc + 2, sizeof *full);
    if (!full) return _ENOMEM;
    full[0] = "/usr/bin/env";
    for (int i = 0; i < argc; i++) full[i + 1] = argv[i];
    char *args = pack(full, argc + 1, NULL), *env = pack(envp, envc, NULL);
    free(full);
    int err = (args && env) ? 0 : _ENOMEM;
    pthread_mutex_lock(&boot_lock);
    if (!err) err = become_new_init_child();
    int have_task = !err;
    if (!err) {
        pending = r;
        struct tty *tty = pty_open_fake(&berrry_pty_driver);
        pending = NULL;
        if (IS_ERR(tty)) {
            err = (int)PTR_ERR(tty);
        } else {
            r->tty = tty;   // keep pty_open_fake's reference until the run ends
            int cols = 80, rows = 24;
            if (r->job->size) r->job->size(r->job->context, &cols, &rows);
            lock(&tty->lock);
            tty_set_winsize(tty, (struct winsize_){.col = (word_t)cols, .row = (word_t)rows});
            unlock(&tty->lock);
            char path[32];
            snprintf(path, sizeof path, "/dev/pts/%d", tty->num);
            err = create_stdio(path, TTY_PSEUDO_SLAVE_MAJOR, tty->num);
        }
    }
    if (!err && r->job->cwd) {
        struct fd *pwd = generic_open(r->job->cwd, O_RDONLY_, 0);
        if (!IS_ERR(pwd)) fs_chdir(current->fs, pwd);
    }
    if (!err) err = do_execve("/usr/bin/env", (size_t)argc + 1, args, env);
    if (!err) {
        r->pid = current->pid;
        err = add_run(r);
    }
    if (!err) {
        err = task_start(current);
        if (err < 0) remove_run(r);
    }
    if (err && have_task) task_discard_unstarted(current);
    current = NULL;
    pthread_mutex_unlock(&boot_lock);
    free(args); free(env);
    return err;
}

static void send_to_group(struct run *r, int sig) {
    // The pts foreground group gets terminal signals; fall back to the leader.
    int pgid = r->pid;
    lock(&r->tty->lock);
    if (r->tty->fg_group > 0) pgid = r->tty->fg_group;
    unlock(&r->tty->lock);
    if (send_group_signal((dword_t)pgid, sig, SIGINFO_NIL) < 0 && pgid != r->pid)
        send_group_signal((dword_t)r->pid, sig, SIGINFO_NIL);
}

// Job input -> guest line discipline; job size -> winsize; cancel -> SIGKILL.
static void *input_thread(void *arg) {
    struct run *r = arg;
    const BerrryLinuxJob *job = r->job;
    int last_cols = 0, last_rows = 0, killed = 0;
    char buf[4096];
    for (;;) {
        pthread_mutex_lock(&r->lock);
        int stop = r->stop || r->done;
        pthread_mutex_unlock(&r->lock);
        if (stop) break;
        if (!killed && job->cancelled && job->cancelled(job->context)) {
            send_to_group(r, SIGKILL_);
            killed = 1;
        }
        int cols = 0, rows = 0;
        if (job->size && job->size(job->context, &cols, &rows) && cols > 0 && rows > 0 &&
                (cols != last_cols || rows != last_rows)) {
            if (last_cols) {
                lock(&r->tty->lock);
                tty_set_winsize(r->tty, (struct winsize_){.col = (word_t)cols, .row = (word_t)rows});
                unlock(&r->tty->lock);
            }
            last_cols = cols; last_rows = rows;
        }
        struct pollfd p = {job->input, POLLIN, 0};
        int ready = job->input >= 0 ? poll(&p, 1, 100) : (usleep(100000), 0);
        if (ready <= 0 || !(p.revents & (POLLIN | POLLHUP))) continue;
        ssize_t n = read(job->input, buf, sizeof buf);
        if (n <= 0) {
            if (n < 0 && (errno == EINTR || errno == EAGAIN)) continue;
            // Input closed: send the guest an EOF (^D) once, keep running.
            tty_input(r->tty, "\x04", 1, false);
            usleep(100000);
            if (job->input >= 0) { struct pollfd q = {job->input, POLLIN, 0}; if (poll(&q, 1, 0) > 0) continue; }
            // Stop polling a dead fd; keep watching cancel and size.
            for (;;) {
                pthread_mutex_lock(&r->lock);
                int s = r->stop || r->done;
                pthread_mutex_unlock(&r->lock);
                if (s) break;
                if (!killed && job->cancelled && job->cancelled(job->context)) { send_to_group(r, SIGKILL_); killed = 1; }
                usleep(100000);
            }
            break;
        }
        size_t off = 0;
        while (off < (size_t)n) {
            ssize_t took = tty_input(r->tty, buf + off, (size_t)n - off, false);
            if (took == _EAGAIN) { usleep(10000); continue; }
            if (took <= 0) break;
            off += (size_t)took;
        }
    }
    return NULL;
}

__attribute__((visibility("default")))
int berrry_linuxkit_run(const char *root, const char *tmpdir, int argc,
                        const char *const *argv, const BerrryLinuxJob *job) {
    if (argc < 1 || !argv || !job) return 2;
    pthread_mutex_lock(&boot_lock);
    if (booted == 0) booted = boot(root, tmpdir) < 0 ? -1 : 1;
    int up = booted;
    pthread_mutex_unlock(&boot_lock);
    if (up < 0) {
        dprintf(job->error, "linux: cannot boot the guest from %s\n", root);
        return 126;
    }
    struct run *r = calloc(1, sizeof *r);
    if (!r) return 126;
    r->job = job;
    atomic_store(&r->out, dup(job->output));
    pthread_mutex_init(&r->lock, NULL);
    pthread_cond_init(&r->done_cond, NULL);
    int err = run_start(r, argc, argv, job->envp);
    if (err) {
        dprintf(job->error, "linux: cannot start %s (error %d)\n", argv[0], err);
        int out = atomic_exchange(&r->out, -1);
        if (out >= 0) close(out);
        if (r->tty) { lock(&ttys_lock); tty_release(r->tty); unlock(&ttys_lock); }
        return 126;
    }
    if (job->raw) job->raw(job->context, 1);
    pthread_t reader;
    int have_reader = pthread_create(&reader, NULL, input_thread, r) == 0;
    pthread_mutex_lock(&r->lock);
    while (!r->done) pthread_cond_wait(&r->done_cond, &r->lock);
    r->stop = 1;
    int status = r->status;
    pthread_mutex_unlock(&r->lock);
    if (have_reader) pthread_join(reader, NULL);
    if (job->raw) job->raw(job->context, 0);
    remove_run(r);
    int out = atomic_exchange(&r->out, -1);
    if (out >= 0) close(out);
    lock(&ttys_lock);
    tty_release(r->tty);
    unlock(&ttys_lock);
    if (status & 0xff) return 128 + (status & 0x7f);
    return (status >> 8) & 0xff;
}
