// libc path functions for one tool image (Codex, rg, Fx, lg2, ios_system and
// its command frameworks): virtual paths in (berrry_vfs.h), virtual paths out.
//
// Linked into the image as an object, with hidden visibility: the static
// linker then binds the image's own calls to these definitions instead of
// importing libSystem's, and nothing outside the image changes. The real
// functions come from libSystem by name. The mapping core (berrry_vfs.c) is
// included here, hidden too, so an image needs only this one file; outside an
// iOS app container it configures itself off and every path passes through.
//
// -DBERRRY_VFS_PREFIX: no core, and every stand-in is named berrry_vfs_p_<fn>
// (berrry_vfs_redirect.h) for an image that must not capture its libc calls
// wholesale, like the app, whose Claude host opts in per file.
//
// An image that already defines one of these for its own reasons (Codex's
// chdir/fcntl, rg's open/openat/opendir/fcntl) compiles this file with
// -DBERRRY_VFS_NO_<NAME> and calls berrry_vfs_in/_out from its own version.
//
// Paths relative to a directory fd or the cwd are left alone: the cwd is
// always a real directory underneath; only getcwd reports it virtually.
#ifdef BERRRY_VFS_PREFIX
#include "berrry_vfs.h"
#else
#define BERRRY_VFS_API __attribute__((visibility("hidden")))
#define BERRRY_VFS_REAL_HOOKS
#include "berrry_vfs.c"
#endif
#include "berrry_vfs_libc.h"
#include <copyfile.h>
#include <dirent.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <fts.h>
#include <glob.h>
#include <limits.h>
#include <pthread.h>
#include <pwd.h>
#include <removefile.h>
#include <sys/acl.h>
#include <spawn.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/attr.h>
#include <sys/clonefile.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/time.h>
#include <sys/xattr.h>
#include <unistd.h>
#ifdef BERRRY_VFS_PREFIX
#include "berrry_vfs_redirect.h"
#endif

#define HIDDEN __attribute__((visibility("hidden")))

static void *libsystem;

static void resolve(void) {
    // This image's own dlopen is the stand-in below, which needs resolve().
    void *(*real_dlopen)(const char *, int) = (void *(*)(const char *, int))dlsym(RTLD_NEXT, "dlopen");
    libsystem = real_dlopen ? real_dlopen("/usr/lib/libSystem.B.dylib", RTLD_NOLOAD | RTLD_LAZY) : NULL;
}
static void ready(void) {
    static pthread_once_t once = PTHREAD_ONCE_INIT;
    pthread_once(&once, resolve);
}
static void *real_symbol(const char *name) {
    ready();
    return dlsym(libsystem ? libsystem : RTLD_NEXT, name);
}
#define REAL(type, name, sym) \
    static __typeof__((type)0) name; \
    if (!name) name = (type)real_symbol(sym)

HIDDEN const char *berrry_vfs_in(const char *path, char *buf) {
    if (!path) return path;
    return berrry_vfs_to_real(path, buf, PATH_MAX);
}

HIDDEN int berrry_vfs_out(char *path, size_t size) {
    if (!path) return 0;
    char buf[PATH_MAX];
    const char *v = berrry_vfs_to_virtual(path, buf, sizeof buf);
    if (!v || v == path) return 0;
    size_t n = strlen(v);
    if (n + 1 > size) { errno = ERANGE; return -1; }
    memmove(path, v, n + 1);
    return 0;
}

// One path argument: map it or fail with the mapping's errno.
#define IN(p) \
    char p##_buf[PATH_MAX]; \
    const char *p##_real = berrry_vfs_in(p, p##_buf); \
    if (!p##_real) return -1
#define IN_NULL(p) \
    char p##_buf[PATH_MAX]; \
    const char *p##_real = berrry_vfs_in(p, p##_buf); \
    if (!p##_real) return NULL

// --- open and friends ------------------------------------------------------

#ifndef BERRRY_VFS_NO_OPEN
HIDDEN int open(const char *path, int flags, ...) {
    REAL(int (*)(const char *, int, ...), real, "open");
    mode_t mode = 0;
    if (flags & O_CREAT) { va_list ap; va_start(ap, flags); mode = (mode_t)va_arg(ap, int); va_end(ap); }
    IN(path);
    return real(path_real, flags, mode);
}
#endif
#ifndef BERRRY_VFS_NO_OPENAT
HIDDEN int openat(int fd, const char *path, int flags, ...) {
    REAL(int (*)(int, const char *, int, ...), real, "openat");
    mode_t mode = 0;
    if (flags & O_CREAT) { va_list ap; va_start(ap, flags); mode = (mode_t)va_arg(ap, int); va_end(ap); }
    IN(path);
    return real(fd, path_real, flags, mode);
}
#endif
#ifndef BERRRY_VFS_NO_OPENDIR
HIDDEN DIR *opendir(const char *path) {
    REAL(DIR *(*)(const char *), real, "opendir");
    IN_NULL(path);
    return real(path_real);
}
#endif
HIDDEN FILE *fopen(const char *restrict path, const char *restrict mode) {
    REAL(FILE *(*)(const char *, const char *), real, "fopen");
    IN_NULL(path);
    return real(path_real, mode);
}
HIDDEN FILE *freopen(const char *restrict path, const char *restrict mode, FILE *restrict stream) {
    REAL(FILE *(*)(const char *, const char *, FILE *), real, "freopen");
    if (!path) return real(NULL, mode, stream);
    IN_NULL(path);
    return real(path_real, mode, stream);
}
HIDDEN void *dlopen(const char *path, int mode) {
    REAL(void *(*)(const char *, int), real, "dlopen");
    if (!path) return real(path, mode);
    IN_NULL(path);
    return real(path_real, mode);
}

// --- one path, int result ---------------------------------------------------

#define WRAP1(ret, name, params, args) \
    HIDDEN ret name params { \
        REAL(ret (*) params, real, #name); \
        IN(path); \
        return real args; \
    }

WRAP1(int, access, (const char *path, int mode), (path_real, mode))
WRAP1(int, faccessat, (int fd, const char *path, int mode, int flag), (fd, path_real, mode, flag))
WRAP1(int, stat, (const char *restrict path, struct stat *restrict st), (path_real, st))
WRAP1(int, lstat, (const char *restrict path, struct stat *restrict st), (path_real, st))
WRAP1(int, fstatat, (int fd, const char *path, struct stat *st, int flag), (fd, path_real, st, flag))
WRAP1(int, statfs, (const char *path, struct statfs *st), (path_real, st))
WRAP1(int, statvfs, (const char *restrict path, struct statvfs *restrict st), (path_real, st))
WRAP1(int, mkdir, (const char *path, mode_t mode), (path_real, mode))
WRAP1(int, mkdirat, (int fd, const char *path, mode_t mode), (fd, path_real, mode))
WRAP1(int, mkfifo, (const char *path, mode_t mode), (path_real, mode))
WRAP1(int, mknod, (const char *path, mode_t mode, dev_t dev), (path_real, mode, dev))
WRAP1(int, rmdir, (const char *path), (path_real))
WRAP1(int, unlink, (const char *path), (path_real))
WRAP1(int, unlinkat, (int fd, const char *path, int flag), (fd, path_real, flag))
WRAP1(int, chmod, (const char *path, mode_t mode), (path_real, mode))
WRAP1(int, lchmod, (const char *path, mode_t mode), (path_real, mode))
WRAP1(int, fchmodat, (int fd, const char *path, mode_t mode, int flag), (fd, path_real, mode, flag))
WRAP1(int, chown, (const char *path, uid_t uid, gid_t gid), (path_real, uid, gid))
WRAP1(int, lchown, (const char *path, uid_t uid, gid_t gid), (path_real, uid, gid))
WRAP1(int, chflags, (const char *path, __uint32_t flags), (path_real, flags))
WRAP1(int, lchflags, (const char *path, __uint32_t flags), (path_real, flags))
WRAP1(int, utimes, (const char *path, const struct timeval times[2]), (path_real, times))
WRAP1(int, lutimes, (const char *path, const struct timeval times[2]), (path_real, times))
WRAP1(int, utimensat, (int fd, const char *path, const struct timespec times[2], int flag), (fd, path_real, times, flag))
WRAP1(int, truncate, (const char *path, off_t length), (path_real, length))
WRAP1(int, chroot, (const char *path), (path_real))
WRAP1(int, getattrlist, (const char *path, void *list, void *buf, size_t size, unsigned int options), (path_real, list, buf, size, options))
WRAP1(ssize_t, getxattr, (const char *path, const char *name, void *value, size_t size, u_int32_t position, int options), (path_real, name, value, size, position, options))
WRAP1(ssize_t, listxattr, (const char *path, char *names, size_t size, int options), (path_real, names, size, options))
WRAP1(int, pthread_chdir_np, (const char *path), (path_real))
WRAP1(int, posix_spawn_file_actions_addchdir_np, (posix_spawn_file_actions_t *actions, const char *restrict path), (actions, path_real))
WRAP1(int, posix_spawn_file_actions_addopen, (posix_spawn_file_actions_t *restrict actions, int fd, const char *restrict path, int flags, mode_t mode), (actions, fd, path_real, flags, mode))
WRAP1(int, execvp, (const char *path, char *const argv[]), (path_real, argv))
WRAP1(int, posix_spawn, (pid_t *restrict pid, const char *restrict path, const posix_spawn_file_actions_t *actions, const posix_spawnattr_t *restrict attr, char *const argv[restrict], char *const envp[restrict]), (pid, path_real, actions, attr, argv, envp))
WRAP1(int, posix_spawnp, (pid_t *restrict pid, const char *restrict path, const posix_spawn_file_actions_t *actions, const posix_spawnattr_t *restrict attr, char *const argv[restrict], char *const envp[restrict]), (pid, path_real, actions, attr, argv, envp))
#ifndef BERRRY_VFS_NO_CHDIR
WRAP1(int, chdir, (const char *path), (path_real))
#endif
#ifndef BERRRY_VFS_PREFIX
// Tool images only (no berrry_vfs_redirect.h entries): ios_system's file
// commands (cp, mv, rm, ls, chmod, pax) and lg2 call these.
WRAP1(int, remove, (const char *path), (path_real))
WRAP1(int, creat, (const char *path, mode_t mode), (path_real, mode))
WRAP1(int, undelete, (const char *path), (path_real))
WRAP1(int, chmodx_np, (const char *path, filesec_t sec), (path_real, sec))
WRAP1(int, removefile, (const char *path, removefile_state_t state, removefile_flags_t flags), (path_real, state, flags))
WRAP1(int, acl_set_file, (const char *path, acl_type_t type, acl_t acl), (path_real, type, acl))
WRAP1(int, acl_set_link_np, (const char *path, acl_type_t type, acl_t acl), (path_real, type, acl))
HIDDEN acl_t acl_get_file(const char *path, acl_type_t type) {
    REAL(acl_t (*)(const char *, acl_type_t), real, "acl_get_file");
    IN_NULL(path);
    return real(path_real, type);
}
HIDDEN acl_t acl_get_link_np(const char *path, acl_type_t type) {
    REAL(acl_t (*)(const char *, acl_type_t), real, "acl_get_link_np");
    IN_NULL(path);
    return real(path_real, type);
}
// mkpath_np returns an errno value instead of setting errno.
HIDDEN int mkpath_np(const char *path, mode_t mode) {
    REAL(int (*)(const char *, mode_t), real, "mkpath_np");
    char buf[PATH_MAX];
    const char *r = berrry_vfs_in(path, buf);
    return r ? real(r, mode) : errno;
}
#endif

int scandir(const char *path, struct dirent ***list, int (*select)(const struct dirent *),
            int (*compare)(const struct dirent **, const struct dirent **)) HIDDEN;
int scandir(const char *path, struct dirent ***list, int (*select)(const struct dirent *),
            int (*compare)(const struct dirent **, const struct dirent **)) {
    REAL(int (*)(const char *, struct dirent ***, int (*)(const struct dirent *), int (*)(const struct dirent **, const struct dirent **)), real, "scandir");
    IN(path);
    return real(path_real, list, select, compare);
}

// --- two paths ----------------------------------------------------------------

#define WRAP2(ret, name, params, args) \
    HIDDEN ret name params { \
        REAL(ret (*) params, real, #name); \
        IN(from); \
        IN(to); \
        return real args; \
    }

WRAP2(int, rename, (const char *from, const char *to), (from_real, to_real))
WRAP2(int, renameat, (int ffd, const char *from, int tfd, const char *to), (ffd, from_real, tfd, to_real))
WRAP2(int, renameatx_np, (int ffd, const char *from, int tfd, const char *to, unsigned int flags), (ffd, from_real, tfd, to_real, flags))
WRAP2(int, link, (const char *from, const char *to), (from_real, to_real))
WRAP2(int, linkat, (int ffd, const char *from, int tfd, const char *to, int flag), (ffd, from_real, tfd, to_real, flag))
WRAP2(int, clonefile, (const char *from, const char *to, uint32_t flags), (from_real, to_real, flags))
HIDDEN int fclonefileat(int srcfd, int fd, const char *path, uint32_t flags) {
    REAL(int (*)(int, int, const char *, uint32_t), real, "fclonefileat");
    IN(path);
    return real(srcfd, fd, path_real, flags);
}
HIDDEN int fsctl(const char *path, unsigned long request, void *data, unsigned int options) {
    REAL(int (*)(const char *, unsigned long, void *, unsigned int), real, "fsctl");
    IN(path);
    return real(path_real, request, data, options);
}
WRAP2(int, copyfile, (const char *from, const char *to, copyfile_state_t state, copyfile_flags_t flags), (from_real, to_real, state, flags))
// A symlink's target is stored real: the kernel follows it without asking us,
// so a virtual target would never resolve. readlink reports it virtually, and
// a stale container in it (after a reinstall) maps when a tool reads it back.
HIDDEN int symlink(const char *target, const char *to) {
    REAL(int (*)(const char *, const char *), real, "symlink");
    IN(to);
    char target_buf[PATH_MAX];
    const char *t = berrry_vfs_in(target, target_buf);
    return real(t ? t : target, to_real);
}
HIDDEN int symlinkat(const char *target, int fd, const char *to) {
    REAL(int (*)(const char *, int, const char *), real, "symlinkat");
    IN(to);
    char target_buf[PATH_MAX];
    const char *t = berrry_vfs_in(target, target_buf);
    return real(t ? t : target, fd, to_real);
}

// --- paths coming back ----------------------------------------------------------

HIDDEN char *getcwd(char *buf, size_t size) {
    REAL(char *(*)(char *, size_t), real, "getcwd");
    char tmp[PATH_MAX];
    if (!real(tmp, sizeof tmp)) return NULL;
    if (berrry_vfs_out(tmp, sizeof tmp)) return NULL;
    size_t n = strlen(tmp) + 1;
    if (!buf) {
        if (size && size < n) { errno = ERANGE; return NULL; }
        buf = malloc(size ? size : n);
        if (!buf) return NULL;
    } else if (size < n) {
        errno = size ? ERANGE : EINVAL;
        return NULL;
    }
    memcpy(buf, tmp, n);
    return buf;
}
HIDDEN char *getwd(char *buf) { return getcwd(buf, PATH_MAX); }

HIDDEN char *realpath(const char *restrict path, char *restrict resolved) {
    REAL(char *(*)(const char *, char *), real, "realpath$DARWIN_EXTSN");
    IN_NULL(path);
    char tmp[PATH_MAX];
    if (!real(path_real, tmp)) return NULL;
    if (berrry_vfs_out(tmp, sizeof tmp)) return NULL;
    if (!resolved) return strdup(tmp);
    memcpy(resolved, tmp, strlen(tmp) + 1);
    return resolved;
}

static ssize_t link_out(ssize_t n, char *buf, size_t size) {
    if (n <= 0 || buf[0] != '/') return n;
    char tmp[PATH_MAX];
    if ((size_t)n >= sizeof tmp) return n;
    memcpy(tmp, buf, (size_t)n);
    tmp[n] = 0;
    if (berrry_vfs_out(tmp, sizeof tmp)) return n;
    size_t len = strlen(tmp);
    if (len > size) len = size; // readlink truncates silently
    memcpy(buf, tmp, len);
    return (ssize_t)len;
}
HIDDEN ssize_t readlink(const char *restrict path, char *restrict buf, size_t size) {
    REAL(ssize_t (*)(const char *, char *, size_t), real, "readlink");
    IN(path);
    return link_out(real(path_real, buf, size), buf, size);
}
HIDDEN ssize_t readlinkat(int fd, const char *restrict path, char *restrict buf, size_t size) {
    REAL(ssize_t (*)(int, const char *, char *, size_t), real, "readlinkat");
    IN(path);
    return link_out(real(fd, path_real, buf, size), buf, size);
}

#ifndef BERRRY_VFS_NO_FCNTL
HIDDEN int fcntl(int fd, int cmd, ...) {
    REAL(int (*)(int, int, ...), real, "fcntl");
    va_list ap;
    va_start(ap, cmd);
    void *arg = va_arg(ap, void *);
    va_end(ap);
    int r = real(fd, cmd, arg);
#ifdef F_GETPATH_NOFIRMLINK
    if (r != -1 && cmd == F_GETPATH_NOFIRMLINK) berrry_vfs_out(arg, PATH_MAX);
#endif
    if (r != -1 && cmd == F_GETPATH) berrry_vfs_out(arg, PATH_MAX);
    return r;
}
#endif

// mk*temp: the caller's template is virtual; the generated name is copied
// back into its trailing X's.
static int temp_in(char *template, char *buf) {
    const char *r = berrry_vfs_in(template, buf);
    if (!r) return -1;
    if (r != buf) strlcpy(buf, template, PATH_MAX);
    return 0;
}
static void temp_out(char *template, const char *real_template, size_t suffix) {
    size_t tl = strlen(template), rl = strlen(real_template);
    size_t x = 0;
    while (x + suffix < tl && template[tl - suffix - 1 - x] == 'X') x++;
    memcpy(template + tl - suffix - x, real_template + rl - suffix - x, x);
}
#define TEMP(ret, fail, name, params, call, suffix) \
    HIDDEN ret name params { \
        REAL(ret (*) params, real, #name); \
        char buf[PATH_MAX]; \
        if (temp_in(template, buf)) return fail; \
        ret r = real call; \
        if (r != fail) temp_out(template, buf, suffix); \
        return r; \
    }
TEMP(int, -1, mkstemp, (char *template), (buf), 0)
TEMP(int, -1, mkstemps, (char *template, int suffix), (buf, suffix), (size_t)suffix)
TEMP(int, -1, mkostemp, (char *template, int flags), (buf, flags), 0)
HIDDEN char *mkdtemp(char *template) {
    REAL(char *(*)(char *), real, "mkdtemp");
    char buf[PATH_MAX];
    if (temp_in(template, buf)) return NULL;
    if (!real(buf)) return NULL;
    temp_out(template, buf, 0);
    return template;
}

#ifndef BERRRY_VFS_PREFIX
static size_t berrry_vfs_real_confstr(int name, char *buf, size_t size) {
    REAL(size_t (*)(int, char *, size_t), real, "confstr");
    return real(name, buf, size);
}
static int berrry_vfs_real_executable(char *buf, uint32_t *size) {
    REAL(int (*)(char *, uint32_t *), real, "_NSGetExecutablePath");
    return real(buf, size);
}
#endif
HIDDEN size_t confstr(int name, char *buf, size_t size) {
    REAL(size_t (*)(int, char *, size_t), real, "confstr");
    if (name != _CS_DARWIN_USER_TEMP_DIR && name != _CS_DARWIN_USER_CACHE_DIR) return real(name, buf, size);
    char tmp[PATH_MAX];
    size_t n = real(name, tmp, sizeof tmp);
    if (!n || n > sizeof tmp) return real(name, buf, size);
    berrry_vfs_out(tmp, sizeof tmp);
    n = strlen(tmp) + 1;
    if (buf && size) strlcpy(buf, tmp, size);
    return n;
}

HIDDEN int _NSGetExecutablePath(char *buf, uint32_t *size) {
    REAL(int (*)(char *, uint32_t *), real, "_NSGetExecutablePath");
    char tmp[PATH_MAX];
    uint32_t n = sizeof tmp;
    if (real(tmp, &n)) return real(buf, size);
    berrry_vfs_out(tmp, sizeof tmp);
    uint32_t need = (uint32_t)strlen(tmp) + 1;
    if (*size < need) { *size = need; return -1; }
    memcpy(buf, tmp, need);
    return 0;
}

// The user's home is HOME (/home/berrry) for tools that ask the password
// database instead of the environment (Rust's home_dir, Zig's, libgit2).
static void home_out(struct passwd *pw) {
    static char home[PATH_MAX];
    const char *h = getenv("HOME");
    if (!pw || pw->pw_uid != getuid() || !h || h[0] != '/') return;
    strlcpy(home, h, sizeof home);
    pw->pw_dir = home;
}
HIDDEN struct passwd *getpwuid(uid_t uid) {
    REAL(struct passwd *(*)(uid_t), real, "getpwuid");
    struct passwd *pw = real(uid);
    home_out(pw);
    return pw;
}
HIDDEN struct passwd *getpwnam(const char *name) {
    REAL(struct passwd *(*)(const char *), real, "getpwnam");
    struct passwd *pw = real(name);
    home_out(pw);
    return pw;
}
HIDDEN int getpwuid_r(uid_t uid, struct passwd *pw, char *buf, size_t size, struct passwd **result) {
    REAL(int (*)(uid_t, struct passwd *, char *, size_t, struct passwd **), real, "getpwuid_r");
    int r = real(uid, pw, buf, size, result);
    const char *h = getenv("HOME");
    if (r || !*result || uid != getuid() || !h || h[0] != '/') return r;
    // Put HOME after the strings the real call wrote into buf.
    size_t used = 0;
    const char *fields[] = {pw->pw_name, pw->pw_passwd, pw->pw_class, pw->pw_gecos, pw->pw_dir, pw->pw_shell};
    for (size_t i = 0; i < sizeof fields / sizeof *fields; i++)
        if (fields[i] >= buf && fields[i] < buf + size) {
            size_t end = (size_t)(fields[i] - buf) + strlen(fields[i]) + 1;
            if (end > used) used = end;
        }
    size_t n = strlen(h) + 1;
    if (used + n <= size) { memcpy(buf + used, h, n); pw->pw_dir = buf + used; }
    return r;
}

// --- composite libc calls that walk on their own -----------------------------

// glob: an absolute pattern under a virtual root runs on the real tree, then
// every result is reported virtually. Darwin's globfree frees each path, so
// the rewritten ones are plain mallocs too.
HIDDEN int glob(const char *restrict pattern, int flags, int (*errfunc)(const char *, int), glob_t *restrict g) {
    REAL(int (*)(const char *, int, int (*)(const char *, int), glob_t *), real, "glob$INODE64");
    if (!real) real = (int (*)(const char *, int, int (*)(const char *, int), glob_t *))real_symbol("glob");
    char buf[PATH_MAX];
    const char *p = berrry_vfs_in(pattern, buf);
    if (!p) return GLOB_NOSPACE;
    size_t first = (flags & GLOB_APPEND) ? g->gl_pathc : 0;
    int r = real(p, flags, errfunc, g);
    if (p == pattern) return r;
    size_t offs = (flags & GLOB_DOOFFS) ? g->gl_offs : 0;
    for (size_t i = first; i < g->gl_pathc; i++) {
        char **slot = &g->gl_pathv[offs + i];
        char tmp[PATH_MAX];
        if (!*slot || strlcpy(tmp, *slot, sizeof tmp) >= sizeof tmp || berrry_vfs_out(tmp, sizeof tmp)) continue;
        char *v = strdup(tmp);
        if (v) { free(*slot); *slot = v; }
    }
    return r;
}

// fts: roots go in real; each entry handed out shows its virtual path. fts
// keeps building on its own buffer, so the real pointers go back before the
// next call into it.
typedef struct {
    FTSENT *entry;
    char *path, *accpath;
    unsigned short pathlen;
    char shown[PATH_MAX];
} fts_shown;
static fts_shown *fts_state(FTS *fts, int create) {
    static struct { FTS *fts; fts_shown *s; } table[16];
    static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
    fts_shown *found = NULL;
    pthread_mutex_lock(&lock);
    for (int i = 0; i < 16 && !found; i++) if (table[i].fts == fts) found = table[i].s;
    if (!found && create)
        for (int i = 0; i < 16; i++)
            if (!table[i].fts) { found = table[i].s = calloc(1, sizeof *found); table[i].fts = found ? fts : NULL; break; }
    if (create < 0)
        for (int i = 0; i < 16; i++) if (table[i].fts == fts) { free(table[i].s); table[i].fts = NULL; table[i].s = NULL; found = NULL; }
    pthread_mutex_unlock(&lock);
    return found;
}
static void fts_restore(FTS *fts) {
    fts_shown *s = fts_state(fts, 0);
    if (!s || !s->entry) return;
    s->entry->fts_path = s->path;
    s->entry->fts_accpath = s->accpath;
    s->entry->fts_pathlen = s->pathlen;
    s->entry = NULL;
}
static FTSENT *fts_show(FTS *fts, FTSENT *e) {
    fts_shown *s;
    if (!e || !e->fts_path || e->fts_path[0] != '/' || !(s = fts_state(fts, 1))) return e;
    if (strlcpy(s->shown, e->fts_path, sizeof s->shown) >= sizeof s->shown || berrry_vfs_out(s->shown, sizeof s->shown)) return e;
    if (!strcmp(s->shown, e->fts_path)) return e;
    s->entry = e;
    s->path = e->fts_path;
    s->accpath = e->fts_accpath;
    s->pathlen = e->fts_pathlen;
    if (e->fts_accpath == e->fts_path) e->fts_accpath = s->shown;
    e->fts_path = s->shown;
    e->fts_pathlen = (unsigned short)strlen(s->shown);
    return e;
}
HIDDEN FTS *fts_open(char *const *argv, int options, int (*compare)(const FTSENT **, const FTSENT **)) {
    REAL(FTS *(*)(char *const *, int, int (*)(const FTSENT **, const FTSENT **)), real, "fts_open$INODE64");
    if (!real) real = (FTS *(*)(char *const *, int, int (*)(const FTSENT **, const FTSENT **)))real_symbol("fts_open");
    size_t n = 0;
    while (argv && argv[n]) n++;
    char **mapped = calloc(n + 1, sizeof *mapped);
    if (!mapped) return NULL;
    for (size_t i = 0; i < n; i++) {
        char buf[PATH_MAX];
        const char *r = berrry_vfs_in(argv[i], buf);
        mapped[i] = strdup(r ? r : argv[i]);
    }
    FTS *fts = real(mapped, options, compare);
    for (size_t i = 0; i < n; i++) free(mapped[i]);
    free(mapped);
    return fts;
}
HIDDEN FTSENT *fts_read(FTS *fts) {
    REAL(FTSENT *(*)(FTS *), real, "fts_read$INODE64");
    if (!real) real = (FTSENT *(*)(FTS *))real_symbol("fts_read");
    fts_restore(fts);
    return fts_show(fts, real(fts));
}
HIDDEN FTSENT *fts_children(FTS *fts, int options) {
    REAL(FTSENT *(*)(FTS *, int), real, "fts_children$INODE64");
    if (!real) real = (FTSENT *(*)(FTS *, int))real_symbol("fts_children");
    fts_restore(fts);
    return real(fts, options);
}
HIDDEN int fts_set(FTS *fts, FTSENT *e, int options) {
    REAL(int (*)(FTS *, FTSENT *, int), real, "fts_set$INODE64");
    if (!real) real = (int (*)(FTS *, FTSENT *, int))real_symbol("fts_set");
    return real(fts, e, options);
}
HIDDEN int fts_close(FTS *fts) {
    REAL(int (*)(FTS *), real, "fts_close$INODE64");
    if (!real) real = (int (*)(FTS *))real_symbol("fts_close");
    fts_restore(fts);
    fts_state(fts, -1);
    return real(fts);
}
