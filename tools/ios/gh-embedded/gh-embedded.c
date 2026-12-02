// Berrry iOS: the C side of GhEmbedded.framework (the GitHub CLI, Go, built
// as a c-archive and linked into a dylib by tools/ios/build-gh-framework.sh).
//
// gh gets the job's streams as its os.Stdin/Stdout/Stderr (dups made per run,
// see main.go). A socket is never a terminal to libSystem, so this file
// defines a hidden ioctl: the static linker binds the Go runtime's libc
// calls inside this dylib to it (the app keeps libSystem's). For a stream the
// job says is the human terminal, TIOCGETA/TIOCSETA* keep a termios stand-in
// (raw mode goes to the job) and TIOCGWINSZ reports the job's size, so
// gh's prompts (survey, x/term) work without a PTY.
//
// exit() is hidden too: os.Exit (gh calls it on a few paths) would take the
// app down. During a run it ends the run with that status and parks the
// calling thread for good instead; that is also why the run happens on a
// thread of its own. Paths are virtual in and out through
// tools/ios/vfs/berrry_vfs_libc.c, linked into the same dylib.
#include <errno.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <dlfcn.h>
#include <fcntl.h>
#include <sys/ioctl.h>
#include <termios.h>
#include <unistd.h>

#include "berrry_vfs_libc.h"

typedef struct BerrryGhJob {
    int input, output, error;            // the job's streams (borrowed)
    int terminal;                        // bit n: stream n is the human terminal
    const char *const *envp;             // the run's environment, NULL-terminated
    const char *cwd;                     // working directory (virtual or real)
    void *context;
    int (*cancelled)(void *context);     // nonzero after Ctrl-C (any thread)
    int (*size)(void *context, int *columns, int *rows); // nonzero when known
    void (*raw)(void *context, int raw); // the program asked for raw input
} BerrryGhJob;

extern int berrry_gh_go_main(int argc, char **argv, char **envp, int in, int out, int err);
extern int pthread_chdir_np(const char *path); // Darwin SPI, as in hosts/ios/ThreadDirectory.h

#define HIDDEN __attribute__((visibility("hidden")))

static pthread_mutex_t runLock = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t stateLock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t finished = PTHREAD_COND_INITIALIZER;
static _Atomic int active;
static const BerrryGhJob *job;   // valid while active
static int streams[3] = {-1, -1, -1};
static struct termios modes[3];
static int done, status;

static struct {
    int (*ioctl)(int, unsigned long, ...);
    void (*exit)(int);
} real;
static pthread_once_t realOnce = PTHREAD_ONCE_INIT;
static void loadReal(void) {
    void *system = dlopen("/usr/lib/libSystem.B.dylib", RTLD_LAZY | RTLD_NOLOAD);
    if (!system) system = RTLD_DEFAULT;
    real.ioctl = dlsym(system, "ioctl");
    real.exit = dlsym(system, "exit");
}
#define REAL(name) (pthread_once(&realOnce, loadReal), real.name)

__attribute__((visibility("hidden")))
int berrry_gh_shim_cancelled(void) {
    return atomic_load(&active) && job->cancelled && job->cancelled(job->context);
}

// Which terminal stream (0-2) fd is during a run, or -1.
static int terminalStream(int fd) {
    if (!atomic_load(&active) || fd < 0) return -1;
    for (int i = 0; i < 3; i++)
        if (streams[i] == fd && (job->terminal & (1 << i))) return i;
    return -1;
}

static void cooked(struct termios *t) {
    memset(t, 0, sizeof *t);
    t->c_iflag = ICRNL | IXON | IUTF8;
    t->c_oflag = OPOST | ONLCR;
    t->c_cflag = CREAD | CS8;
    t->c_lflag = ICANON | ISIG | ECHO | ECHOE | ECHOK | IEXTEN;
    t->c_cc[VINTR] = 3; t->c_cc[VEOF] = 4; t->c_cc[VERASE] = 127; t->c_cc[VKILL] = 21;
    t->c_cc[VMIN] = 1; t->c_cc[VTIME] = 0;
    t->c_ispeed = t->c_ospeed = B38400;
}

HIDDEN int ioctl(int fd, unsigned long request, ...) {
    va_list list; va_start(list, request); void *argument = va_arg(list, void *); va_end(list);
    int stream = terminalStream(fd);
    if (stream >= 0) {
        switch (request) {
        case TIOCGETA:
            memcpy(argument, &modes[stream], sizeof(struct termios));
            return 0;
        case TIOCSETA: case TIOCSETAW: case TIOCSETAF: {
            memcpy(&modes[stream], argument, sizeof(struct termios));
            int raw = !(modes[stream].c_lflag & (ICANON | ECHO));
            if (stream == 0 && job->raw) job->raw(job->context, raw);
            return 0;
        }
        case TIOCGWINSZ: {
            int columns = 80, rows = 24;
            if (job->size) job->size(job->context, &columns, &rows);
            struct winsize *w = argument;
            memset(w, 0, sizeof *w);
            w->ws_col = (unsigned short)columns; w->ws_row = (unsigned short)rows;
            return 0;
        }
        default: break;
        }
    }
    return REAL(ioctl)(fd, request, argument);
}

static void finish(int code) {
    pthread_mutex_lock(&stateLock);
    if (!done) { done = 1; status = code; pthread_cond_broadcast(&finished); }
    pthread_mutex_unlock(&stateLock);
}

HIDDEN void exit(int code) {
    if (!atomic_load(&active)) REAL(exit)(code);
    finish(code);
    for (;;) pause(); // os.Exit inside a run: this thread is gone for good
}

typedef struct { int argc; char **argv, **envp; int fds[3]; char cwd[1024]; } Start;
static void *runThread(void *value) {
    Start *s = value;
    if (s->cwd[0]) {
        char buffer[1024];
        const char *path = berrry_vfs_in(s->cwd, buffer);
        if (path) pthread_chdir_np(path);
    }
    int code = berrry_gh_go_main(s->argc, s->argv, s->envp, s->fds[0], s->fds[1], s->fds[2]);
    // (After an exit() inside the run this is never reached and s leaks.)
    for (char **p = s->argv; p && *p; p++) free(*p);
    for (char **p = s->envp; p && *p; p++) free(*p);
    free(s->argv); free(s->envp); free(s);
    finish(code);
    return NULL;
}

static char **copyStrings(const char *const *list, int count) {
    if (count < 0) for (count = 0; list && list[count]; count++) {}
    char **out = calloc(count + 1, sizeof(char *));
    for (int i = 0; out && i < count; i++) out[i] = strdup(list[i]);
    return out;
}

// Runs `gh` once (argv[0] included) against the job and returns its exit
// status: 101 for a Go panic, 126 when the run cannot start. Blocks while
// another run is active. The Go runtime starts when this dylib loads and is
// never torn down.
__attribute__((visibility("default")))
int berrry_gh_run(int argc, const char *const *argv, const BerrryGhJob *gh) {
    if (argc < 1 || !argv || !gh) return 126;
    pthread_once(&realOnce, loadReal);
    pthread_mutex_lock(&runLock);
    Start *s = calloc(1, sizeof *s);
    if (!s) { pthread_mutex_unlock(&runLock); return 126; }
    int sources[3] = {gh->input, gh->output, gh->error};
    for (int i = 0; i < 3; i++) s->fds[i] = fcntl(sources[i], F_DUPFD_CLOEXEC, 3);
    if (s->fds[0] < 0 || s->fds[1] < 0 || s->fds[2] < 0) {
        for (int i = 0; i < 3; i++) if (s->fds[i] >= 0) close(s->fds[i]);
        free(s);
        pthread_mutex_unlock(&runLock);
        return 126;
    }
    s->argc = argc;
    s->argv = copyStrings(argv, argc);
    s->envp = copyStrings(gh->envp, -1);
    if (gh->cwd) strlcpy(s->cwd, gh->cwd, sizeof s->cwd);
    job = gh;
    for (int i = 0; i < 3; i++) { streams[i] = s->fds[i]; cooked(&modes[i]); }
    done = 0; status = 0;
    atomic_store(&active, 1);
    pthread_attr_t attributes;
    pthread_attr_init(&attributes);
    pthread_attr_setstacksize(&attributes, 1 << 20);
    pthread_attr_setdetachstate(&attributes, PTHREAD_CREATE_DETACHED);
    pthread_t thread;
    int failed = pthread_create(&thread, &attributes, runThread, s);
    pthread_attr_destroy(&attributes);
    if (failed) {
        for (int i = 0; i < 3; i++) close(s->fds[i]);
        finish(126);
    }
    pthread_mutex_lock(&stateLock);
    while (!done) pthread_cond_wait(&finished, &stateLock);
    int result = status;
    pthread_mutex_unlock(&stateLock);
    atomic_store(&active, 0);
    if (gh->raw) gh->raw(gh->context, 0);
    job = NULL;
    streams[0] = streams[1] = streams[2] = -1;
    pthread_mutex_unlock(&runLock);
    return result;
}
