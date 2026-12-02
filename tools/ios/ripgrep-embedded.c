// Berrry iOS: the C side of RipgrepEmbedded.framework (ripgrep linked as a
// dylib, see tools/ios/build-ripgrep-framework.sh). Linked into the dylib next
// to ripgrep's Rust objects.
//
// ripgrep (through Rust std) talks to fds 0/1/2, isatty, getenv and the
// process cwd. On iOS it runs inside the app, on an ios_system worker thread
// whose cwd is per-thread and whose streams are the job's sockets. Instead of
// swapping the process-wide descriptors (which would capture the app's own
// stderr), this file defines hidden copies of those libc functions. The static
// linker binds the dylib's own references to them, so only ripgrep's calls see
// the job; the app and other libraries keep libSystem's. Runs are serialized
// (the Rust std stdout buffer and ripgrep's flags are process-wide), so one
// global context is enough, and ripgrep's worker threads see it too.
//
// Paths are virtual in and out (/home/berrry, /tmp, ...): the rest of libc's
// path functions come from tools/ios/vfs/berrry_vfs_libc.c, linked into the
// same dylib; open/openat/opendir/fcntl are defined here, so they map through
// its helpers. The job's cwd is virtual too.
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/uio.h>
#include <dirent.h>
#include <unistd.h>

#include "berrry_vfs_libc.h"

extern int pthread_fchdir_np(int fd); // Darwin SPI, as in hosts/ios/ThreadDirectory.h

typedef struct BerrryRgJob {
    int input, output, error;            // the job's streams (borrowed)
    int terminal;                        // bit n: fd n is the human terminal
    const char *const *envp;             // the job's environment, NULL-terminated
    const char *cwd;                     // absolute working directory
    int (*cancelled)(void *context);     // nonzero after Ctrl-C (any thread)
    void *context;
} BerrryRgJob;

extern int berrry_rg_rust_main(int argc, const char *const *argv);
extern void berrry_rg_rust_finish(void);

#define HIDDEN __attribute__((visibility("hidden")))

static pthread_mutex_t runLock = PTHREAD_MUTEX_INITIALIZER;
static _Atomic int active;      // a run owns the context below
static _Atomic int inputAtEOF;  // after the run: fd 0 reads as end-of-file
static int fds[3] = {-1, -1, -1};
static int terminal, cwdFD = -1;
static const char *const *environment;
static int (*cancelled)(void *);
static void *cancelContext;

// libSystem's own versions (our names shadow them inside this dylib).
static struct {
    ssize_t (*write)(int, const void *, size_t);
    ssize_t (*writev)(int, const struct iovec *, int);
    ssize_t (*read)(int, void *, size_t);
    ssize_t (*readv)(int, const struct iovec *, int);
    int (*isatty)(int);
    int (*fstat)(int, struct stat *);
    int (*close)(int);
    int (*fcntl)(int, int, ...);
    off_t (*lseek)(int, off_t, int);
    char *(*getenv)(const char *);
    int (*open)(const char *, int, ...);
    int (*openat)(int, const char *, int, ...);
    DIR *(*opendir)(const char *);
    int (*pthread_create)(pthread_t *, const pthread_attr_t *, void *(*)(void *), void *);
} real;
static pthread_once_t realOnce = PTHREAD_ONCE_INIT;
static void loadReal(void) {
    void *system = dlopen("/usr/lib/libSystem.B.dylib", RTLD_LAZY | RTLD_NOLOAD);
    if (!system) system = RTLD_DEFAULT;
    real.write = dlsym(system, "write");
    real.writev = dlsym(system, "writev");
    real.read = dlsym(system, "read");
    real.readv = dlsym(system, "readv");
    real.isatty = dlsym(system, "isatty");
    real.fstat = dlsym(system, "fstat");
    real.close = dlsym(system, "close");
    real.fcntl = dlsym(system, "fcntl");
    real.lseek = dlsym(system, "lseek");
    real.getenv = dlsym(system, "getenv");
    real.open = dlsym(system, "open");
    real.openat = dlsym(system, "openat");
    real.opendir = dlsym(system, "opendir");
    real.pthread_create = dlsym(system, "pthread_create");
}
#define REAL(name) (pthread_once(&realOnce, loadReal), real.name)

static int isCancelled(void) {
    return atomic_load(&active) && cancelled && cancelled(cancelContext);
}
// The job's descriptor for fd 0-2 during a run, else fd itself.
static int mapped(int fd) {
    return fd >= 0 && fd <= 2 && atomic_load(&active) ? fds[fd] : fd;
}

HIDDEN ssize_t write(int fd, const void *buffer, size_t size) {
    if (fd >= 0 && fd <= 2 && isCancelled()) { errno = EPIPE; return -1; }
    return REAL(write)(mapped(fd), buffer, size);
}
HIDDEN ssize_t writev(int fd, const struct iovec *vector, int count) {
    if (fd >= 0 && fd <= 2 && isCancelled()) { errno = EPIPE; return -1; }
    return REAL(writev)(mapped(fd), vector, count);
}
HIDDEN ssize_t read(int fd, void *buffer, size_t size) {
    if (fd == 0 && atomic_load(&inputAtEOF)) return 0;
    if (isCancelled()) { errno = ECANCELED; return -1; }
    return REAL(read)(mapped(fd), buffer, size);
}
HIDDEN ssize_t readv(int fd, const struct iovec *vector, int count) {
    if (fd == 0 && atomic_load(&inputAtEOF)) return 0;
    if (isCancelled()) { errno = ECANCELED; return -1; }
    return REAL(readv)(mapped(fd), vector, count);
}
// Only the job decides whether a stream is the terminal: a socket is never a
// tty to libSystem, and a process-API child must not get colors.
HIDDEN int isatty(int fd) {
    if (fd >= 0 && fd <= 2 && atomic_load(&active)) {
        if (terminal & (1 << fd)) return 1;
        errno = ENOTTY;
        return 0;
    }
    return REAL(isatty)(fd);
}
HIDDEN int fstat(int fd, struct stat *info) {
    return REAL(fstat)(mapped(fd), info);
}
// The job owns its streams; ripgrep must never close the app's fds 0-2.
HIDDEN int close(int fd) {
    if (fd >= 0 && fd <= 2 && atomic_load(&active)) return 0;
    return REAL(close)(fd);
}
// Rust std dups stdin (F_DUPFD_CLOEXEC) to stat it when ripgrep decides
// whether to search stdin; the copy must be the job's stream.
HIDDEN int fcntl(int fd, int command, ...) {
    va_list list; va_start(list, command); intptr_t argument = va_arg(list, intptr_t); va_end(list);
    int result = REAL(fcntl)(mapped(fd), command, argument);
    if (result != -1 && (command == F_GETPATH || command == F_GETPATH_NOFIRMLINK))
        berrry_vfs_out((char *)argument, PATH_MAX); // a MAXPATHLEN buffer by contract
    return result;
}
HIDDEN off_t lseek(int fd, off_t offset, int whence) {
    return REAL(lseek)(mapped(fd), offset, whence);
}
HIDDEN char *getenv(const char *name) {
    if (!atomic_load(&active)) return REAL(getenv)(name);
    size_t length = name ? strlen(name) : 0;
    for (const char *const *entry = environment; entry && *entry; entry++)
        if (!strncmp(*entry, name, length) && (*entry)[length] == '=') return (char *)*entry + length + 1;
    return NULL;
}
HIDDEN int open(const char *path, int flags, ...) {
    int mode = 0;
    if (flags & O_CREAT) { va_list list; va_start(list, flags); mode = va_arg(list, int); va_end(list); }
    if (isCancelled()) { errno = ECANCELED; return -1; }
    char buffer[PATH_MAX];
    if (!(path = berrry_vfs_in(path, buffer))) return -1;
    return REAL(open)(path, flags, mode);
}
HIDDEN int openat(int directory, const char *path, int flags, ...) {
    int mode = 0;
    if (flags & O_CREAT) { va_list list; va_start(list, flags); mode = va_arg(list, int); va_end(list); }
    if (isCancelled()) { errno = ECANCELED; return -1; }
    char buffer[PATH_MAX];
    if (!(path = berrry_vfs_in(path, buffer))) return -1;
    return REAL(openat)(directory, path, flags, mode);
}
HIDDEN DIR *opendir(const char *path) {
    if (isCancelled()) { errno = ECANCELED; return NULL; }
    char buffer[PATH_MAX];
    if (!(path = berrry_vfs_in(path, buffer))) return NULL;
    return REAL(opendir)(path);
}

// ripgrep's worker threads start in the job's directory: an ios_system
// command's cwd is per-thread (pthread_chdir_np) and a new thread would
// otherwise see the app's process cwd.
typedef struct { void *(*start)(void *); void *argument; int directory; } Trampoline;
static void *trampoline(void *value) {
    Trampoline t = *(Trampoline *)value;
    free(value);
    if (t.directory >= 0) {
        pthread_fchdir_np(t.directory);
        REAL(close)(t.directory);
    }
    return t.start(t.argument);
}
HIDDEN int pthread_create(pthread_t *thread, const pthread_attr_t *attributes,
                          void *(*start)(void *), void *argument) {
    Trampoline *t = malloc(sizeof *t);
    if (!t) return EAGAIN;
    t->start = start; t->argument = argument;
    t->directory = atomic_load(&active) && cwdFD >= 0 ? fcntl(cwdFD, F_DUPFD_CLOEXEC, 3) : -1;
    int error = REAL(pthread_create)(thread, attributes, trampoline, t);
    if (error) {
        if (t->directory >= 0) REAL(close)(t->directory);
        free(t);
    }
    return error;
}

// Runs `rg` once (argv[0] included) against the job. Returns ripgrep's exit
// status (0 match, 1 none, 2 error), 101 for a ripgrep panic, or 126 when
// the working directory cannot be opened. Blocks while another run is active.
__attribute__((visibility("default")))
int berrry_rg_run(int argc, const char *const *argv, const BerrryRgJob *job) {
    if (argc < 1 || !argv || !job || !job->cwd) return 2;
    pthread_once(&realOnce, loadReal);
    pthread_mutex_lock(&runLock);
    char cwd[PATH_MAX];
    const char *cwdPath = berrry_vfs_in(job->cwd, cwd); // virtual from the host
    int directory = cwdPath ? REAL(open)(cwdPath, O_RDONLY | O_DIRECTORY | O_CLOEXEC, 0) : -1;
    if (directory < 0) { pthread_mutex_unlock(&runLock); return 126; }
    fds[0] = job->input; fds[1] = job->output; fds[2] = job->error;
    terminal = job->terminal; environment = job->envp; cwdFD = directory;
    cancelled = job->cancelled; cancelContext = job->context;
    atomic_store(&inputAtEOF, 0);
    atomic_store(&active, 1);
    int status = berrry_rg_rust_main(argc, argv);
    atomic_store(&inputAtEOF, 1);
    berrry_rg_rust_finish();
    atomic_store(&active, 0);
    atomic_store(&inputAtEOF, 0);
    fds[0] = fds[1] = fds[2] = -1;
    environment = NULL; cancelled = NULL; cancelContext = NULL; cwdFD = -1;
    REAL(close)(directory);
    pthread_mutex_unlock(&runLock);
    return status;
}

// Nonzero while a run is active (so a caller can pick another rg instead of
// waiting behind it, e.g. the second stage of `rg ... | rg ...`).
__attribute__((visibility("default")))
int berrry_rg_busy(void) {
    return atomic_load(&active);
}
