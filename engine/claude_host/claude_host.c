/* Claude host on QuickJS: the `__host` bindings of hosts/ios/ClaudeHost (see
 * claude_host.h), the event loop that drives hosts/ios/ClaudeHost/js/
 * bootstrap.js, and the loader for Claude Code's bundle split into QuickJS
 * global-script chunks (tools/baremetal/claude/split-bundle.mjs) or their
 * precompiled bytecode.
 *
 * The JS layer was written against Darwin: open() flags and errno numbers
 * that cross the bridge are Darwin's, so they are translated here. Paths are
 * resolved against the host's own cwd (process.chdir never touches the C
 * library's), so a backend needs no chdir.
 */
#include "claude_host_internal.h"
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <unistd.h>

#ifdef __APPLE__
#define ST_MS(st, f) ((double)(st)->f##timespec.tv_sec * 1e3 + (st)->f##timespec.tv_nsec / 1e6)
#define ST_BIRTH_MS(st) ST_MS(st, st_birth)
#else
#define ST_MS(st, f) ((double)(st)->f##tim.tv_sec * 1e3 + (st)->f##tim.tv_nsec / 1e6)
#define ST_BIRTH_MS(st) ST_MS(st, st_c)
#endif

#define countof(a) (sizeof(a) / sizeof((a)[0]))

static ClaudeHost *H_(JSContext *ctx) { return JS_GetContextOpaque(ctx); }

/* ------------------------------------------------------------ errno */

/* Native errno -> Darwin number and name (the JS layer's vocabulary). */
static const struct { int native, darwin; const char *name; } errnos[] = {
#define E(x, d) {x, d, #x},
    E(EPERM, 1) E(ENOENT, 2) E(ESRCH, 3) E(EINTR, 4) E(EIO, 5) E(ENXIO, 6) E(E2BIG, 7) E(ENOEXEC, 8)
    E(EBADF, 9) E(ECHILD, 10) E(ENOMEM, 12) E(EACCES, 13) E(EFAULT, 14) E(EBUSY, 16) E(EEXIST, 17)
    E(EXDEV, 18) E(ENODEV, 19) E(ENOTDIR, 20) E(EISDIR, 21) E(EINVAL, 22) E(ENFILE, 23) E(EMFILE, 24)
    E(ENOTTY, 25) E(EFBIG, 27) E(ENOSPC, 28) E(ESPIPE, 29) E(EROFS, 30) E(EMLINK, 31) E(EPIPE, 32)
    E(ERANGE, 34) E(EAGAIN, 35) E(ENOTSUP, 45) E(EADDRINUSE, 48) E(EADDRNOTAVAIL, 49) E(ENETDOWN, 50)
    E(ENETUNREACH, 51) E(ECONNRESET, 54) E(ENOTCONN, 57) E(ETIMEDOUT, 60) E(ECONNREFUSED, 61)
    E(ELOOP, 62) E(ENAMETOOLONG, 63) E(EHOSTUNREACH, 65) E(ENOTEMPTY, 66) E(EDQUOT, 69) E(ENOSYS, 78)
    E(ECANCELED, 89)
#undef E
};
static int darwin_errno(int e) {
    for (size_t i = 0; i < countof(errnos); i++) if (errnos[i].native == e) return errnos[i].darwin;
    return e;
}
static const char *errno_name(int e) {
    for (size_t i = 0; i < countof(errnos); i++) if (errnos[i].native == e) return errnos[i].name;
    return "EUNKNOWN";
}

/* throw __hostErrno(errno, code, message, syscall, path); returns JS_EXCEPTION */
static JSValue throw_errno(JSContext *ctx, int e, const char *syscall, const char *path) {
    JSValue g = JS_GetGlobalObject(ctx);
    JSValue make = JS_GetPropertyStr(ctx, g, "__hostErrno");
    JSValue args[5] = {JS_NewInt32(ctx, darwin_errno(e)), JS_NewString(ctx, errno_name(e)),
                       JS_NewString(ctx, strerror(e)), JS_NewString(ctx, syscall ? syscall : ""),
                       path ? JS_NewString(ctx, path) : JS_NULL};
    JSValue err = JS_IsFunction(ctx, make) ? JS_Call(ctx, make, JS_UNDEFINED, 5, args) : JS_NewError(ctx);
    for (int i = 0; i < 5; i++) JS_FreeValue(ctx, args[i]);
    JS_FreeValue(ctx, make);
    JS_FreeValue(ctx, g);
    if (JS_IsException(err)) return err;
    return JS_Throw(ctx, err);
}
static JSValue throw_code(JSContext *ctx, const char *msg, const char *code) {
    JSValue e = JS_NewError(ctx);
    JS_SetPropertyStr(ctx, e, "message", JS_NewString(ctx, msg));
    if (code) JS_SetPropertyStr(ctx, e, "code", JS_NewString(ctx, code));
    return JS_Throw(ctx, e);
}

/* ------------------------------------------------------------ values */

/* Borrowed bytes of a string (UTF-8), ArrayBuffer or typed array. */
typedef struct { const uint8_t *p; size_t n; const char *cstr; uint8_t *own; } Bytes;

static void clear_exc(JSContext *ctx) { JS_FreeValue(ctx, JS_GetException(ctx)); }

static int is_buffer_like(JSContext *ctx, JSValueConst v) {
    if (!JS_IsObject(v)) return 0;
    size_t n;
    if (JS_GetArrayBuffer(ctx, &n, v)) return 1;
    clear_exc(ctx);
    size_t off, len, per;
    JSValue ab = JS_GetTypedArrayBuffer(ctx, v, &off, &len, &per);
    if (JS_IsException(ab)) { clear_exc(ctx); return 0; }
    JS_FreeValue(ctx, ab);
    return 1;
}

static int bytes_of(JSContext *ctx, JSValueConst v, Bytes *b) {
    memset(b, 0, sizeof *b);
    if (JS_IsUndefined(v) || JS_IsNull(v)) { b->p = (const uint8_t *)""; return 0; }
    if (JS_IsObject(v)) {
        size_t n;
        uint8_t *p = JS_GetArrayBuffer(ctx, &n, v);
        if (p) { b->p = p; b->n = n; return 0; }
        clear_exc(ctx);
        size_t off, len, per;
        JSValue ab = JS_GetTypedArrayBuffer(ctx, v, &off, &len, &per);
        if (!JS_IsException(ab)) {
            p = JS_GetArrayBuffer(ctx, &n, ab);
            JS_FreeValue(ctx, ab); /* the view keeps the buffer alive */
            if (!p && len) return -1;
            b->p = p ? p + off : (const uint8_t *)"";
            b->n = len;
            return 0;
        }
        clear_exc(ctx);
    }
    size_t n;
    b->cstr = JS_ToCStringLen(ctx, &n, v);
    if (!b->cstr) return -1;
    b->p = (const uint8_t *)b->cstr;
    b->n = n;
    return 0;
}
static void bytes_free(JSContext *ctx, Bytes *b) {
    if (b->cstr) JS_FreeCString(ctx, b->cstr);
    free(b->own);
}

static JSValue ab_copy(JSContext *ctx, const void *p, size_t n) {
    return JS_NewArrayBufferCopy(ctx, n ? p : (const uint8_t *)"", n);
}
static void free_ab(JSRuntime *rt, void *opaque, void *ptr) { (void)rt; (void)opaque; free(ptr); }
static JSValue ab_adopt(JSContext *ctx, uint8_t *p, size_t n) {
    return JS_NewArrayBuffer(ctx, p, n, free_ab, NULL, 0);
}

static double num(JSContext *ctx, JSValueConst v) {
    double d = 0;
    if (JS_IsUndefined(v)) return 0;
    JS_ToFloat64(ctx, &d, v);
    return d;
}
static int i32(JSContext *ctx, JSValueConst v) {
    int32_t x = 0;
    if (!JS_IsUndefined(v)) JS_ToInt32(ctx, &x, v);
    return x;
}
#define ARG(i) (argc > (i) ? argv[i] : JS_UNDEFINED)

static int JS_GetLength(JSContext *ctx, JSValueConst obj, int64_t *pres) {
    JSValue v = JS_GetPropertyStr(ctx, obj, "length");
    int r = JS_ToInt64(ctx, pres, v);
    JS_FreeValue(ctx, v);
    return r;
}

/* Absolute path for a JS path argument (malloc'd), NULL on exception. */
static char *path_arg(JSContext *ctx, JSValueConst v) {
    ClaudeHost *h = H_(ctx);
    const char *s = JS_ToCString(ctx, v);
    if (!s) return NULL;
    char *out;
    if (s[0] == '/' || !s[0]) out = strdup(s);
    else {
        size_t a = strlen(h->cwd), b = strlen(s);
        out = malloc(a + b + 2);
        memcpy(out, h->cwd, a);
        size_t k = a;
        if (!a || out[a - 1] != '/') out[k++] = '/';
        memcpy(out + k, s, b + 1);
    }
    JS_FreeCString(ctx, s);
    return out;
}

static int native_open_flags(int d) {
    int f = (d & 3) == 1 ? O_WRONLY : (d & 3) == 2 ? O_RDWR : O_RDONLY;
    if (d & 0x8) f |= O_APPEND;
    if (d & 0x200) f |= O_CREAT;
    if (d & 0x400) f |= O_TRUNC;
    if (d & 0x800) f |= O_EXCL;
    if (d & 0x4) f |= O_NONBLOCK; /* the exit path drains /dev/tty this way */
#ifdef O_NOCTTY
    if (d & 0x20000) f |= O_NOCTTY;
#endif
#ifdef O_NOFOLLOW
    if (d & 0x100) f |= O_NOFOLLOW;
#endif
#ifdef O_DIRECTORY
    if (d & 0x100000) f |= O_DIRECTORY;
#endif
#ifdef O_CLOEXEC
    f |= O_CLOEXEC;
#endif
    return f;
}

static JSValue stat_array(JSContext *ctx, const struct stat *st) {
    double v[14] = {(double)st->st_dev, (double)st->st_ino, (double)st->st_mode, (double)st->st_nlink,
                    (double)st->st_uid, (double)st->st_gid, (double)st->st_rdev, (double)st->st_size,
                    (double)st->st_blksize, (double)st->st_blocks, ST_MS(st, st_a), ST_MS(st, st_m),
                    ST_MS(st, st_c), ST_BIRTH_MS(st)};
    JSValue a = JS_NewArray(ctx);
    for (int i = 0; i < 14; i++) JS_SetPropertyUint32(ctx, a, i, JS_NewFloat64(ctx, v[i]));
    return a;
}

/* ------------------------------------------------------------ fs */

static JSValue read_all_fd(JSContext *ctx, int fd, const char *path) {
    struct stat st;
    if (fstat(fd, &st) == 0 && S_ISDIR(st.st_mode)) { close(fd); return throw_errno(ctx, EISDIR, "read", path); }
    size_t cap = st.st_size > 0 ? (size_t)st.st_size + 1 : 65536, len = 0;
    uint8_t *buf = malloc(cap);
    for (;;) {
        if (len == cap) { cap *= 2; buf = realloc(buf, cap); }
        ssize_t n = read(fd, buf + len, cap - len);
        if (n < 0) {
            if (errno == EINTR) continue;
            int e = errno;
            free(buf); close(fd);
            return throw_errno(ctx, e, "read", path);
        }
        if (n == 0) break;
        len += n;
    }
    close(fd);
    return ab_adopt(ctx, buf, len);
}

static JSValue f_readFile(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    char *p = path_arg(ctx, ARG(0));
    if (!p) return JS_EXCEPTION;
    int fd = open(p, O_RDONLY);
    JSValue r = fd < 0 ? throw_errno(ctx, errno, "open", p) : read_all_fd(ctx, fd, p);
    free(p);
    return r;
}
static JSValue f_readFileUtf8(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    JSValue ab = f_readFile(ctx, this, argc, argv);
    if (JS_IsException(ab)) return ab;
    size_t n;
    uint8_t *p = JS_GetArrayBuffer(ctx, &n, ab);
    /* invalid UTF-8 becomes U+FFFD in JS_NewStringLen, close to Node's decode */
    JSValue s = JS_NewStringLen(ctx, (const char *)p, n);
    JS_FreeValue(ctx, ab);
    return s;
}
static int write_all(int fd, const uint8_t *p, size_t n, double pos) {
    size_t off = 0;
    if (pos >= 0 && lseek(fd, (off_t)pos, SEEK_SET) < 0) return -1;
    while (off < n) {
        ssize_t w = write(fd, p + off, n - off);
        if (w < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN) { usleep(1000); continue; }
            return -1;
        }
        off += w;
    }
    return 0;
}
static JSValue f_writeFile(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    char *p = path_arg(ctx, ARG(0));
    if (!p) return JS_EXCEPTION;
    int mode = i32(ctx, ARG(3));
    int fd = open(p, native_open_flags(i32(ctx, ARG(2))), mode ? mode : 0666);
    if (fd < 0) { JSValue r = throw_errno(ctx, errno, "open", p); free(p); return r; }
    Bytes b;
    if (bytes_of(ctx, ARG(1), &b)) { close(fd); free(p); return JS_EXCEPTION; }
    int r = write_all(fd, b.p, b.n, -1);
    int e = errno;
    bytes_free(ctx, &b);
    close(fd);
    JSValue out = r ? throw_errno(ctx, e, "write", p) : JS_UNDEFINED;
    free(p);
    return out;
}
static JSValue f_stat(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    char *p = path_arg(ctx, ARG(0));
    if (!p) return JS_EXCEPTION;
    int follow = JS_ToBool(ctx, ARG(1)), throwMissing = JS_ToBool(ctx, ARG(2));
    struct stat st;
    int r = follow ? stat(p, &st) : lstat(p, &st);
    JSValue out;
    if (r) {
        if (!throwMissing && (errno == ENOENT || errno == ENOTDIR)) out = JS_UNDEFINED;
        else out = throw_errno(ctx, errno, follow ? "stat" : "lstat", p);
    } else out = stat_array(ctx, &st);
    free(p);
    return out;
}
static JSValue f_fstat(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    struct stat st;
    if (fstat(i32(ctx, ARG(0)), &st)) return throw_errno(ctx, errno, "fstat", NULL);
    return stat_array(ctx, &st);
}
static JSValue f_readdir(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    char *p = path_arg(ctx, ARG(0));
    if (!p) return JS_EXCEPTION;
    DIR *d = opendir(p);
    if (!d) { JSValue r = throw_errno(ctx, errno, "scandir", p); free(p); return r; }
    JSValue a = JS_NewArray(ctx);
    uint32_t i = 0;
    struct dirent *e;
    while ((e = readdir(d))) {
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
        JSValue pair = JS_NewArray(ctx);
        JS_SetPropertyUint32(ctx, pair, 0, JS_NewString(ctx, e->d_name));
        JS_SetPropertyUint32(ctx, pair, 1, JS_NewInt32(ctx, e->d_type));
        JS_SetPropertyUint32(ctx, a, i++, pair);
    }
    closedir(d);
    free(p);
    return a;
}

/* one-path calls: mkdir rmdir unlink chmod access truncate realpath readlink */
enum { P_MKDIR, P_RMDIR, P_UNLINK, P_CHMOD, P_ACCESS, P_TRUNCATE, P_REALPATH, P_READLINK, P_CHDIR, P_MKDTEMP };
static const char *const pnames[] = {"mkdir", "rmdir", "unlink", "chmod", "access", "truncate", "realpath", "readlink", "chdir", "mkdtemp"};

static JSValue f_path1(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv, int magic) {
    ClaudeHost *h = H_(ctx);
    char *p = path_arg(ctx, ARG(0));
    if (!p) return JS_EXCEPTION;
    int r = 0, n = i32(ctx, ARG(1));
    JSValue out = JS_UNDEFINED;
    char buf[4096];
    switch (magic) {
    case P_MKDIR: r = mkdir(p, n ? n : 0777); break;
    case P_RMDIR: r = rmdir(p); break;
    case P_UNLINK: r = unlink(p); break;
    case P_CHMOD: r = chmod(p, n); break;
    case P_ACCESS: r = access(p, n); break;
    case P_TRUNCATE: {
        int fd = open(p, O_WRONLY);
        r = fd < 0 ? -1 : ftruncate(fd, (off_t)num(ctx, ARG(1)));
        if (fd >= 0) { int e = errno; close(fd); errno = e; }
        break;
    }
    case P_REALPATH:
        if (realpath(p, buf)) out = JS_NewString(ctx, buf); else r = -1;
        break;
    case P_READLINK: {
        ssize_t k = readlink(p, buf, sizeof buf - 1);
        if (k < 0) r = -1; else { buf[k] = 0; out = JS_NewString(ctx, buf); }
        break;
    }
    case P_CHDIR: {
        struct stat st;
        if (stat(p, &st)) r = -1;
        else if (!S_ISDIR(st.st_mode)) { errno = ENOTDIR; r = -1; }
        else {
            /* normalise "a/./b/../c" so cwd stays canonical */
            char tmp[4096];
            if (realpath(p, tmp)) { free(h->cwd); h->cwd = strdup(tmp); }
            else { free(h->cwd); h->cwd = strdup(p); }
        }
        break;
    }
    case P_MKDTEMP: {
        static const char abc[] = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
        size_t pl = strlen(p);
        if (pl + 7 > sizeof buf) { errno = ENAMETOOLONG; r = -1; break; }
        for (int tries = 0; tries < 100; tries++) {
            uint8_t rnd[6];
            h->pf->random(rnd, 6);
            memcpy(buf, p, pl);
            for (int i = 0; i < 6; i++) buf[pl + i] = abc[rnd[i] % 62];
            buf[pl + 6] = 0;
            r = mkdir(buf, 0700);
            if (!r || errno != EEXIST) break;
        }
        if (!r) out = JS_NewString(ctx, buf);
        break;
    }
    }
    if (r) out = throw_errno(ctx, errno, pnames[magic], p);
    free(p);
    return out;
}

static JSValue f_rename(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    char *a = path_arg(ctx, ARG(0)), *b = a ? path_arg(ctx, ARG(1)) : NULL;
    JSValue out = JS_UNDEFINED;
    if (!a || !b) out = JS_EXCEPTION;
    else if (rename(a, b)) out = throw_errno(ctx, errno, "rename", a);
    free(a); free(b);
    return out;
}
static JSValue f_symlink(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    const char *t = JS_ToCString(ctx, ARG(0));
    char *p = t ? path_arg(ctx, ARG(1)) : NULL;
    JSValue out = JS_UNDEFINED;
    if (!t || !p) out = JS_EXCEPTION;
    else if (symlink(t, p)) out = throw_errno(ctx, errno, "symlink", p);
    if (t) JS_FreeCString(ctx, t);
    free(p);
    return out;
}
static JSValue f_utimes(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    char *p = path_arg(ctx, ARG(0));
    if (!p) return JS_EXCEPTION;
    double at = num(ctx, ARG(1)), mt = num(ctx, ARG(2));
    struct timespec ts[2] = {{(time_t)at, (long)((at - (time_t)at) * 1e9)}, {(time_t)mt, (long)((mt - (time_t)mt) * 1e9)}};
    JSValue out = JS_UNDEFINED;
    if (utimensat(AT_FDCWD, p, ts, 0)) out = throw_errno(ctx, errno, "utime", p);
    free(p);
    return out;
}
static JSValue f_ftruncate(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    if (ftruncate(i32(ctx, ARG(0)), (off_t)num(ctx, ARG(1)))) return throw_errno(ctx, errno, "ftruncate", NULL);
    return JS_UNDEFINED;
}
static JSValue f_fsync(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    if (fsync(i32(ctx, ARG(0)))) return throw_errno(ctx, errno, "fsync", NULL);
    return JS_UNDEFINED;
}
static JSValue f_copyFile(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    char *a = path_arg(ctx, ARG(0)), *b = a ? path_arg(ctx, ARG(1)) : NULL;
    if (!a || !b) { free(a); free(b); return JS_EXCEPTION; }
    JSValue out = JS_UNDEFINED;
    int in = open(a, O_RDONLY);
    if (in < 0) out = throw_errno(ctx, errno, "copyfile", a);
    else {
        int o = open(b, O_WRONLY | O_CREAT | O_TRUNC | ((i32(ctx, ARG(2)) & 1) ? O_EXCL : 0), 0666);
        if (o < 0) out = throw_errno(ctx, errno, "copyfile", b);
        else {
            uint8_t buf[65536];
            ssize_t n;
            while ((n = read(in, buf, sizeof buf)) > 0)
                if (write_all(o, buf, n, -1)) { out = throw_errno(ctx, errno, "copyfile", b); break; }
            close(o);
        }
        close(in);
    }
    free(a); free(b);
    return out;
}
static JSValue f_open(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    char *p = path_arg(ctx, ARG(0));
    if (!p) return JS_EXCEPTION;
    int mode = i32(ctx, ARG(2));
    int fd = open(p, native_open_flags(i32(ctx, ARG(1))), mode ? mode : 0666);
    JSValue out = fd < 0 ? throw_errno(ctx, errno, "open", p) : JS_NewInt32(ctx, fd);
    free(p);
    return out;
}
static JSValue f_close(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    int fd = i32(ctx, ARG(0));
    if (fd > 2 && close(fd)) return throw_errno(ctx, errno, "close", NULL);
    return JS_UNDEFINED;
}
static JSValue f_dup(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    int fd = fcntl(i32(ctx, ARG(0)), F_DUPFD, 3);
    if (fd < 0) return throw_errno(ctx, errno, "dup", NULL);
    return JS_NewInt32(ctx, fd);
}
static JSValue f_read(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    ClaudeHost *h = H_(ctx);
    int fd = i32(ctx, ARG(0));
    double off = num(ctx, ARG(2)), len = num(ctx, ARG(3)), pos = argc > 4 ? num(ctx, ARG(4)) : -1;
    size_t boff, blen, per, cap;
    uint8_t *p;
    JSValue ab = JS_GetTypedArrayBuffer(ctx, ARG(1), &boff, &blen, &per);
    if (JS_IsException(ab)) {
        clear_exc(ctx);
        p = JS_GetArrayBuffer(ctx, &cap, ARG(1));
        if (!p) { clear_exc(ctx); return throw_errno(ctx, EINVAL, "read", NULL); }
    } else {
        p = JS_GetArrayBuffer(ctx, &cap, ab);
        JS_FreeValue(ctx, ab);
        if (!p) return throw_errno(ctx, EINVAL, "read", NULL);
        p += boff;
        cap = blen;
    }
    if (off < 0 || len < 0 || off + len > cap) return throw_errno(ctx, EINVAL, "read", NULL);
    ssize_t n;
    if (fd == 0) {
        n = h->pf->stdin_read ? h->pf->stdin_read(p + (size_t)off, (size_t)len) : 0;
        if (n < 0) return throw_errno(ctx, EAGAIN, "read", NULL);
        return JS_NewFloat64(ctx, n);
    }
    if (pos >= 0 && lseek(fd, (off_t)pos, SEEK_SET) < 0) return throw_errno(ctx, errno, "read", NULL);
    do n = read(fd, p + (size_t)off, (size_t)len); while (n < 0 && errno == EINTR);
    if (n < 0) return throw_errno(ctx, errno, "read", NULL);
    return JS_NewFloat64(ctx, n);
}
static JSValue f_write(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    ClaudeHost *h = H_(ctx);
    int fd = i32(ctx, ARG(0));
    double pos = argc > 2 ? num(ctx, ARG(2)) : -1;
    Bytes b;
    if (bytes_of(ctx, ARG(1), &b)) return JS_EXCEPTION;
    JSValue out;
    if (fd == 1 || fd == 2) {
        size_t off = 0;
        while (off < b.n) {
            long w = h->pf->write_out(fd, b.p + off, b.n - off);
            if (w <= 0) break;
            off += w;
        }
        out = JS_NewFloat64(ctx, (double)off);
    } else if (write_all(fd, b.p, b.n, pos)) out = throw_errno(ctx, errno, "write", NULL);
    else out = JS_NewFloat64(ctx, (double)b.n);
    bytes_free(ctx, &b);
    return out;
}

/* ------------------------------------------------------------ process */

static JSValue f_cwd(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    return JS_NewString(ctx, H_(ctx)->cwd);
}
static JSValue f_now(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    return JS_NewFloat64(ctx, H_(ctx)->pf->now_ms());
}
static JSValue f_hrtime(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    return JS_NewFloat64(ctx, H_(ctx)->pf->mono_ns());
}
static JSValue f_rss(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    ClaudeHost *h = H_(ctx);
    if (h->pf->rss) return JS_NewFloat64(ctx, h->pf->rss());
    JSMemoryUsage mu;
    JS_ComputeMemoryUsage(h->rt, &mu);
    return JS_NewFloat64(ctx, (double)mu.malloc_size);
}
static JSValue f_exit(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    ClaudeHost *h = H_(ctx);
    if (!h->exiting) { h->exiting = 1; h->exit_code = i32(ctx, ARG(0)); }
    return JS_UNDEFINED;
}
static JSValue f_isatty(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    int fd = i32(ctx, ARG(0));
    return JS_NewBool(ctx, fd >= 0 && fd <= 2 && H_(ctx)->cfg.interactive);
}
static JSValue f_terminalSize(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    ClaudeHost *h = H_(ctx);
    int c = 80, r = 24;
    if (h->pf->term_size) h->pf->term_size(&c, &r);
    JSValue a = JS_NewArray(ctx);
    JS_SetPropertyUint32(ctx, a, 0, JS_NewInt32(ctx, c));
    JS_SetPropertyUint32(ctx, a, 1, JS_NewInt32(ctx, r));
    return a;
}
static JSValue f_setRawMode(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    ClaudeHost *h = H_(ctx);
    if (h->pf->set_raw && h->cfg.interactive) h->pf->set_raw(JS_ToBool(ctx, ARG(0)));
    return JS_UNDEFINED;
}
static JSValue f_uname(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    const ClaudePlatform *pf = H_(ctx)->pf;
    const char *v[5] = {pf->sysname, pf->nodename, pf->release, pf->version, pf->machine};
    JSValue a = JS_NewArray(ctx);
    for (int i = 0; i < 5; i++) JS_SetPropertyUint32(ctx, a, i, JS_NewString(ctx, v[i] ? v[i] : ""));
    return a;
}
enum { N_CPUS, N_TOTALMEM, N_UPTIME, N_PID, N_UID, N_GID };
static JSValue f_number(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv, int magic) {
    ClaudeHost *h = H_(ctx);
    switch (magic) {
    case N_CPUS: return JS_NewInt32(ctx, h->pf->cpus > 0 ? h->pf->cpus : 1);
    case N_TOTALMEM: return JS_NewFloat64(ctx, h->pf->totalmem);
    case N_UPTIME: return JS_NewFloat64(ctx, h->pf->mono_ns() / 1e9);
    case N_PID: return JS_NewInt32(ctx, h->pid);
    /* the owner checks (TMPDIR/claude-<uid>) compare against st_uid */
    case N_UID: return JS_NewInt32(ctx, (int)getuid());
    default: return JS_NewInt32(ctx, (int)getgid());
    }
}
static JSValue f_stdinStart(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    ClaudeHost *h = H_(ctx);
    if (!h->stdin_started) {
        h->stdin_started = 1;
        if (h->pf->stdin_start) h->pf->stdin_start(h);
    }
    return JS_UNDEFINED;
}
static JSValue f_ref(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv, int magic) {
    H_(ctx)->pending += magic ? 1 : -1;
    return JS_UNDEFINED;
}
volatile int claude_host_memstats_request;

/* CLAUDE_QJS_MEMSTATS (claude_host.h): where the memory goes. The GC runs
 * first so cycles waiting for collection do not count; malloc_pre_gc is the
 * heap as it was. Fields are QuickJS's own accounting: js_func_code_size =
 * bytecode buffers, pc2line = line tables (debug info), js_func_size =
 * JSFunctionBytecode headers + vardefs + cpool slots + closure vars (+ source
 * when kept). docs/baremetal-claude.md, "Where the memory goes". */
static void memstats_dump(ClaudeHost *h, const char *label) {
    const char *dst = getenv("CLAUDE_QJS_MEMSTATS");
    if (!dst || !*dst || !strcmp(dst, "0")) return;
    static int seq;
    JSMemoryUsage pre, m;
    JS_ComputeMemoryUsage(h->rt, &pre);
    JS_RunGC(h->rt);
    JS_ComputeMemoryUsage(h->rt, &m);
    const ClaudePlatform *pf = h->pf;
    char line[2048];
    int n = snprintf(line, sizeof line,
        "{\"seq\":%d,\"label\":\"%s\",\"t_ms\":%.0f,\"cpu_ms\":%.0f,\"rss\":%.0f,\"peak_rss\":%.0f,"
        "\"malloc_pre_gc\":%lld,\"malloc_size\":%lld,\"malloc_count\":%lld,\"memory_used_size\":%lld,"
        "\"atom_count\":%lld,\"atom_size\":%lld,\"str_count\":%lld,\"str_size\":%lld,"
        "\"obj_count\":%lld,\"obj_size\":%lld,\"prop_count\":%lld,\"prop_size\":%lld,"
        "\"shape_count\":%lld,\"shape_size\":%lld,\"js_func_count\":%lld,\"js_func_size\":%lld,"
        "\"js_func_code_size\":%lld,\"js_func_pc2line_count\":%lld,\"js_func_pc2line_size\":%lld,"
        "\"c_func_count\":%lld,\"array_count\":%lld,\"fast_array_count\":%lld,\"fast_array_elements\":%lld,"
        "\"binary_object_count\":%lld,\"binary_object_size\":%lld",
        seq++, label, pf->mono_ns() / 1e6 - h->start_ms, pf->cpu_ms ? pf->cpu_ms() : -1,
        pf->rss ? pf->rss() : -1, pf->peak_rss ? pf->peak_rss() : -1,
        (long long)pre.malloc_size, (long long)m.malloc_size, (long long)m.malloc_count, (long long)m.memory_used_size,
        (long long)m.atom_count, (long long)m.atom_size, (long long)m.str_count, (long long)m.str_size,
        (long long)m.obj_count, (long long)m.obj_size, (long long)m.prop_count, (long long)m.prop_size,
        (long long)m.shape_count, (long long)m.shape_size, (long long)m.js_func_count, (long long)m.js_func_size,
        (long long)m.js_func_code_size, (long long)m.js_func_pc2line_count, (long long)m.js_func_pc2line_size,
        (long long)m.c_func_count, (long long)m.array_count, (long long)m.fast_array_count, (long long)m.fast_array_elements,
        (long long)m.binary_object_count, (long long)m.binary_object_size);
    {   /* anon vs file-backed resident (a mapped .qbc counts as file) */
        double anon = -1, file = -1;
        if (pf->mem_split && pf->mem_split(&anon, &file)) anon = file = -1;
        n += snprintf(line + n, sizeof line - n, ",\"rss_anon\":%.0f,\"rss_file\":%.0f,\"qbc_mapped\":%lld",
                      anon, file, (long long)h->rom_len);
    }
#ifdef CONFIG_EXEC_STATS
    /* tools/claude-bench/quickjs-exec-stats.patch: functions ever entered */
    int64_t x[6];
    JS_ComputeExecStats(h->rt, x);
    n += snprintf(line + n, sizeof line - n,
        ",\"bc_funcs\":%lld,\"bc_code\":%lld,\"bc_pc2line\":%lld,\"bc_funcs_run\":%lld,\"bc_code_run\":%lld,\"bc_pc2line_run\":%lld",
        (long long)x[0], (long long)x[1], (long long)x[2], (long long)x[3], (long long)x[4], (long long)x[5]);
#endif
    n += snprintf(line + n, sizeof line - n, "}\n");
    if (!strcmp(dst, "1")) { pf->write_out(2, line, n); return; }
    int fd = open(dst, O_WRONLY | O_CREAT | O_APPEND, 0644);
    if (fd >= 0) { (void)!write(fd, line, n); close(fd); }
}

static JSValue f_report(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    ClaudeHost *h = H_(ctx);
    const char *s = JS_ToCString(ctx, ARG(0));
    if (!s) return JS_EXCEPTION;
    if (strstr(s, "top level done")) memstats_dump(h, "top_level_done");
    if (!h->cfg.report_timing) { JS_FreeCString(ctx, s); return JS_UNDEFINED; }
    char line[512];
    double rss = 0;
    if (h->pf->rss) rss = h->pf->rss();
    else { JSMemoryUsage mu; JS_ComputeMemoryUsage(h->rt, &mu); rss = (double)mu.malloc_size; }
    int n = snprintf(line, sizeof line, "[claude-host] %s t=%.0fms rss=%.0fMB\n", s,
                     h->pf->mono_ns() / 1e6 - h->start_ms, rss / 1048576.0);
    JS_FreeCString(ctx, s);
    h->pf->write_out(2, line, n < (int)sizeof line ? n : (int)sizeof line - 1);
    return JS_UNDEFINED;
}

/* ------------------------------------------------------------ crypto */

static JSValue f_digest(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    const char *alg = JS_ToCString(ctx, ARG(0));
    if (!alg) return JS_EXCEPTION;
    Bytes b;
    if (bytes_of(ctx, ARG(1), &b)) { JS_FreeCString(ctx, alg); return JS_EXCEPTION; }
    uint8_t out[64];
    char a[16];
    snprintf(a, sizeof a, "%s", alg);
    for (char *c = a; *c; c++) if (*c >= 'A' && *c <= 'Z') *c += 32;
    int n = H_(ctx)->pf->digest(a, b.p, b.n, out);
    bytes_free(ctx, &b);
    JSValue r;
    if (n < 0) {
        char msg[96];
        snprintf(msg, sizeof msg, "Digest method not supported: %s", alg);
        r = throw_code(ctx, msg, "ERR_CRYPTO_INVALID_DIGEST");
    } else r = ab_copy(ctx, out, n);
    JS_FreeCString(ctx, alg);
    return r;
}
static JSValue f_hmac(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    const char *alg = JS_ToCString(ctx, ARG(0));
    if (!alg) return JS_EXCEPTION;
    char a[16];
    snprintf(a, sizeof a, "%s", alg);
    JS_FreeCString(ctx, alg);
    for (char *c = a; *c; c++) if (*c >= 'A' && *c <= 'Z') *c += 32;
    Bytes k, b;
    if (bytes_of(ctx, ARG(1), &k)) return JS_EXCEPTION;
    if (bytes_of(ctx, ARG(2), &b)) { bytes_free(ctx, &k); return JS_EXCEPTION; }
    uint8_t out[64];
    int n = H_(ctx)->pf->hmac(a, k.p, k.n, b.p, b.n, out);
    bytes_free(ctx, &k); bytes_free(ctx, &b);
    if (n < 0) return throw_code(ctx, "HMAC method not supported", "ERR_CRYPTO_INVALID_DIGEST");
    return ab_copy(ctx, out, n);
}
static JSValue f_randomBytes(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    int n = i32(ctx, ARG(0));
    if (n < 0) n = 0;
    uint8_t *p = malloc(n ? n : 1);
    if (H_(ctx)->pf->random(p, n)) { free(p); return throw_code(ctx, "entropy source not ready", "ERR_CRYPTO_OPERATION_FAILED"); }
    return ab_adopt(ctx, p, n);
}

/* AES modes on the platform's AES-ECB (as ClaudeHost.m does on CommonCrypto). */
static int aes_ecb(ClaudeHost *h, int enc, const Bytes *key, const uint8_t *in, uint8_t *out, size_t len) {
    return h->pf->aes_ecb ? h->pf->aes_ecb(enc, key->p, key->n, in, out, len) : -1;
}
static int aes_counter(ClaudeHost *h, const Bytes *key, const uint8_t ctr0[16], int inc32, const uint8_t *in, uint8_t *out, size_t len) {
    if (!len) return 0;
    size_t blocks = (len + 15) / 16;
    uint8_t *ks = malloc(blocks * 16), ctr[16];
    memcpy(ctr, ctr0, 16);
    for (size_t i = 0; i < blocks; i++) {
        memcpy(ks + i * 16, ctr, 16);
        for (int j = 15; j >= (inc32 ? 12 : 0); j--) if (++ctr[j]) break;
    }
    int r = aes_ecb(h, 1, key, ks, ks, blocks * 16);
    if (!r) for (size_t i = 0; i < len; i++) out[i] = in[i] ^ ks[i];
    free(ks);
    return r;
}
static void gf_mul(uint8_t x[16], const uint8_t hh[16]) {
    uint64_t zh = 0, zl = 0, vh = 0, vl = 0;
    for (int i = 0; i < 8; i++) { vh = vh << 8 | hh[i]; vl = vl << 8 | hh[8 + i]; }
    for (int i = 0; i < 128; i++) {
        if (x[i >> 3] & (0x80 >> (i & 7))) { zh ^= vh; zl ^= vl; }
        int lsb = vl & 1;
        vl = vl >> 1 | vh << 63; vh >>= 1;
        if (lsb) vh ^= 0xe100000000000000ULL;
    }
    for (int i = 0; i < 8; i++) { x[i] = zh >> (56 - 8 * i); x[8 + i] = zl >> (56 - 8 * i); }
}
static void ghash(uint8_t y[16], const uint8_t hh[16], const uint8_t *d, size_t len) {
    for (size_t off = 0; off < len; off += 16) {
        size_t n = len - off < 16 ? len - off : 16;
        for (size_t i = 0; i < n; i++) y[i] ^= d[off + i];
        gf_mul(y, hh);
    }
}
static void ghash_lengths(uint8_t y[16], const uint8_t hh[16], uint64_t a, uint64_t c) {
    uint8_t b[16];
    for (int i = 0; i < 8; i++) { b[i] = (a * 8) >> (56 - 8 * i); b[8 + i] = (c * 8) >> (56 - 8 * i); }
    ghash(y, hh, b, 16);
}
static JSValue f_cipher(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    ClaudeHost *h = H_(ctx);
    const char *mode = JS_ToCString(ctx, ARG(0));
    if (!mode) return JS_EXCEPTION;
    int enc = JS_ToBool(ctx, ARG(1)), padding = JS_ToBool(ctx, ARG(5));
    int ecb = !strcmp(mode, "ecb"), ctr = !strcmp(mode, "ctr");
    JS_FreeCString(ctx, mode);
    Bytes key, iv, d;
    bytes_of(ctx, ARG(2), &key); bytes_of(ctx, ARG(3), &iv); bytes_of(ctx, ARG(4), &d);
    JSValue r = JS_UNDEFINED;
    uint8_t *out = NULL;
    if (key.n != 16 && key.n != 24 && key.n != 32) { r = throw_code(ctx, "Invalid key length", "ERR_CRYPTO_INVALID_KEYLEN"); goto done; }
    if (!ecb && iv.n != 16) { r = throw_code(ctx, "Invalid initialization vector", "ERR_CRYPTO_INVALID_IV"); goto done; }
    if (ctr) {
        out = malloc(d.n ? d.n : 1);
        if (aes_counter(h, &key, iv.p, 0, d.p, out, d.n)) { r = throw_code(ctx, "AES-CTR failed", NULL); goto done; }
        r = ab_adopt(ctx, out, d.n); out = NULL;
        goto done;
    }
    /* ECB / CBC with optional PKCS#7 */
    size_t n = d.n;
    if (enc) {
        size_t total = padding ? (n / 16 + 1) * 16 : n;
        if (!padding && n % 16) { r = throw_code(ctx, "data not multiple of block length", "ERR_OSSL_WRONG_FINAL_BLOCK_LENGTH"); goto done; }
        out = malloc(total ? total : 1);
        memcpy(out, d.p, n);
        if (padding) memset(out + n, (int)(total - n), total - n);
        uint8_t prev[16];
        if (!ecb) memcpy(prev, iv.p, 16);
        for (size_t o = 0; o < total; o += 16) {
            if (!ecb) for (int i = 0; i < 16; i++) out[o + i] ^= prev[i];
            if (aes_ecb(h, 1, &key, out + o, out + o, 16)) { r = throw_code(ctx, "AES failed", NULL); goto done; }
            if (!ecb) memcpy(prev, out + o, 16);
        }
        r = ab_adopt(ctx, out, total); out = NULL;
    } else {
        if (n % 16) { r = throw_code(ctx, "wrong final block length", "ERR_OSSL_WRONG_FINAL_BLOCK_LENGTH"); goto done; }
        out = malloc(n ? n : 1);
        uint8_t prev[16], cur[16];
        if (!ecb) memcpy(prev, iv.p, 16);
        for (size_t o = 0; o < n; o += 16) {
            memcpy(cur, d.p + o, 16);
            if (aes_ecb(h, 0, &key, cur, out + o, 16)) { r = throw_code(ctx, "AES failed", NULL); goto done; }
            if (!ecb) { for (int i = 0; i < 16; i++) out[o + i] ^= prev[i]; memcpy(prev, cur, 16); }
        }
        size_t len = n;
        if (padding) {
            int pad = n ? out[n - 1] : 0, bad = pad < 1 || pad > 16 || (size_t)pad > n;
            for (int i = 0; !bad && i < pad; i++) if (out[n - 1 - i] != pad) bad = 1;
            if (bad) { r = throw_code(ctx, "bad decrypt", "ERR_OSSL_BAD_DECRYPT"); goto done; }
            len -= pad;
        }
        r = ab_adopt(ctx, out, len); out = NULL;
    }
done:
    free(out);
    bytes_free(ctx, &key); bytes_free(ctx, &iv); bytes_free(ctx, &d);
    return r;
}
static JSValue f_gcm(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    ClaudeHost *h = H_(ctx);
    int enc = JS_ToBool(ctx, ARG(0)), tagLen = i32(ctx, ARG(6));
    Bytes key, iv, aad, d, tag;
    bytes_of(ctx, ARG(1), &key); bytes_of(ctx, ARG(2), &iv); bytes_of(ctx, ARG(3), &aad);
    bytes_of(ctx, ARG(4), &d); bytes_of(ctx, ARG(5), &tag);
    JSValue r = JS_UNDEFINED;
    uint8_t *out = NULL;
    uint8_t zero[16] = {0}, hh[16], j0[16], y[16] = {0}, ek[16], c1[16];
    if (key.n != 16 && key.n != 24 && key.n != 32) { r = throw_code(ctx, "Invalid key length", "ERR_CRYPTO_INVALID_KEYLEN"); goto done; }
    if (!iv.n) { r = throw_code(ctx, "Invalid initialization vector", "ERR_CRYPTO_INVALID_IV"); goto done; }
    if (tagLen < 4 || tagLen > 16) { r = throw_code(ctx, "Invalid authentication tag length", "ERR_CRYPTO_INVALID_AUTH_TAG"); goto done; }
    if (aes_ecb(h, 1, &key, zero, hh, 16)) { r = throw_code(ctx, "AES-GCM failed", NULL); goto done; }
    if (iv.n == 12) { memcpy(j0, iv.p, 12); j0[12] = j0[13] = j0[14] = 0; j0[15] = 1; }
    else { memset(j0, 0, 16); ghash(j0, hh, iv.p, iv.n); ghash_lengths(j0, hh, 0, iv.n); }
    memcpy(c1, j0, 16);
    for (int j = 15; j >= 12; j--) if (++c1[j]) break;
    out = malloc(d.n ? d.n : 1);
    if (aes_counter(h, &key, c1, 1, d.p, out, d.n) || aes_ecb(h, 1, &key, j0, ek, 16)) { r = throw_code(ctx, "AES-GCM failed", NULL); goto done; }
    ghash(y, hh, aad.p, aad.n);
    ghash(y, hh, enc ? out : d.p, d.n);
    ghash_lengths(y, hh, aad.n, d.n);
    for (int i = 0; i < 16; i++) y[i] ^= ek[i];
    if (!enc) {
        uint8_t diff = tag.n == (size_t)tagLen ? 0 : 1;
        for (int i = 0; i < tagLen && i < (int)tag.n; i++) diff |= y[i] ^ tag.p[i];
        if (diff) { r = throw_code(ctx, "Unsupported state or unable to authenticate data", "ERR_CRYPTO_INVALID_AUTH_TAG"); goto done; }
    }
    r = JS_NewArray(ctx);
    JS_SetPropertyUint32(ctx, r, 0, ab_adopt(ctx, out, d.n)); out = NULL;
    JS_SetPropertyUint32(ctx, r, 1, ab_copy(ctx, y, tagLen));
done:
    free(out);
    bytes_free(ctx, &key); bytes_free(ctx, &iv); bytes_free(ctx, &aad); bytes_free(ctx, &d); bytes_free(ctx, &tag);
    return r;
}
static JSValue f_pbkdf2(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    ClaudeHost *h = H_(ctx);
    const char *dg = JS_ToCString(ctx, ARG(0));
    if (!dg) return JS_EXCEPTION;
    char a[16];
    int k = 0;
    for (const char *c = dg; *c && k < 15; c++) if (*c != '-') a[k++] = (*c >= 'A' && *c <= 'Z') ? *c + 32 : *c;
    a[k] = 0;
    JS_FreeCString(ctx, dg);
    double it = num(ctx, ARG(3));
    int len = i32(ctx, ARG(4));
    if (len < 0 || it < 1) return throw_code(ctx, "Invalid pbkdf2 parameters", "ERR_OUT_OF_RANGE");
    Bytes pass, salt;
    bytes_of(ctx, ARG(1), &pass); bytes_of(ctx, ARG(2), &salt);
    uint8_t *out = malloc(len ? len : 1);
    int r = h->pf->pbkdf2 ? h->pf->pbkdf2(a, pass.p, pass.n, salt.p, salt.n, (unsigned)it, out, len) : -1;
    bytes_free(ctx, &pass); bytes_free(ctx, &salt);
    if (r) { free(out); return throw_code(ctx, "Invalid digest", "ERR_CRYPTO_INVALID_DIGEST"); }
    return ab_adopt(ctx, out, len);
}
/* RSA/EC: not on this host (js/crypto.js reports the error to its caller). */
static JSValue f_pk_unsupported(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    return throw_code(ctx, "asymmetric keys are not supported on this host", "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM");
}

static JSValue f_zlib(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    ClaudeHost *h = H_(ctx);
    int kind = i32(ctx, ARG(0));
    Bytes b;
    if (bytes_of(ctx, ARG(1), &b)) return JS_EXCEPTION;
    uint8_t *out = NULL;
    size_t n = 0;
    int r = h->pf->zlib ? h->pf->zlib(kind, b.p, b.n, &out, &n) : -3;
    bytes_free(ctx, &b);
    if (r) {
        char msg[48];
        snprintf(msg, sizeof msg, "zlib error %d", r);
        JSValue e = JS_NewError(ctx);
        JS_SetPropertyStr(ctx, e, "message", JS_NewString(ctx, msg));
        JS_SetPropertyStr(ctx, e, "code", JS_NewString(ctx, r == -3 ? "Z_DATA_ERROR" : "Z_BUF_ERROR"));
        JS_SetPropertyStr(ctx, e, "errno", JS_NewInt32(ctx, r));
        return JS_Throw(ctx, e);
    }
    return ab_adopt(ctx, out, n);
}

/* ------------------------------------------------------------ fetch / children / sockets / watch */

static JSValue f_fetchStart(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    ClaudeHost *h = H_(ctx);
    int fid = i32(ctx, ARG(0));
    const char *url = JS_ToCString(ctx, ARG(1));
    const char *method = url ? JS_ToCString(ctx, ARG(2)) : NULL;
    const char *redirect = JS_IsString(ARG(5)) ? JS_ToCString(ctx, ARG(5)) : NULL;
    if (!url || !method) {
        if (url) JS_FreeCString(ctx, url);
        return JS_EXCEPTION;
    }
    int64_t len = 0;
    char **headers = NULL;
    int nh = 0;
    if (JS_IsArray(ctx, ARG(3)) > 0) {
        JS_GetLength(ctx, ARG(3), &len);
        nh = (int)(len / 2);
        headers = calloc(nh * 2 + 1, sizeof(char *));
        for (int i = 0; i < nh * 2; i++) {
            JSValue v = JS_GetPropertyUint32(ctx, ARG(3), i);
            const char *s = JS_ToCString(ctx, v);
            headers[i] = strdup(s ? s : "");
            if (s) JS_FreeCString(ctx, s);
            else clear_exc(ctx);
            JS_FreeValue(ctx, v);
        }
    }
    Bytes body = {0};
    int has_body = !JS_IsUndefined(ARG(4)) && !JS_IsNull(ARG(4));
    if (has_body) bytes_of(ctx, ARG(4), &body);
    claude_fetch_start(h, fid, url, method, headers, nh, has_body ? body.p : NULL, body.n, redirect, num(ctx, ARG(6)));
    if (has_body) bytes_free(ctx, &body);
    JS_FreeCString(ctx, url);
    JS_FreeCString(ctx, method);
    if (redirect) JS_FreeCString(ctx, redirect);
    return JS_UNDEFINED;
}
static JSValue f_fetchAbort(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    claude_fetch_abort(H_(ctx), i32(ctx, ARG(0)));
    return JS_UNDEFINED;
}
static JSValue f_nop(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) { return JS_UNDEFINED; }
static JSValue f_epipe(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) { return JS_NewInt32(ctx, 32); }

/* Child processes, when the platform has them (proc_spawn); __host.processes
 * tells node.js. Without them bash/sh run in-process on just-bash (node.js
 * spawnShell) when the host dir has it, and anything else is ENOSYS.
 * The JS side (hosts/ios/ClaudeHost/js/node.js, child_process) is iOS's:
 *   spawn(id, argv, cwd, env, stdio, detached) -> [errno, pid]
 *   spawnSync(argv, cwd, env, input, timeoutMs, {stdio, killSignal, maxBuffer, detached})
 *     -> errno | [status|null, stdout, stderr, ''|'timeout'|'maxbuffer', signal|null, pid]
 *   childWrite(id, data[, index]) / childCloseStdin(id[, index]) / childKill(id, sig) -> errno
 *   childRef(id, on), kill(pid, sig) -> errno
 * Events ('child', id): ('stdout'|'stderr', ArrayBuffer|null at EOF),
 * ('fd', index, ArrayBuffer|null) for the other pipes, ('exit', code|null, signal|null). */
typedef struct { char **argv, **envp, *cwd; ClaudeSpawn s; } SpawnArgs;

static char **str_list(JSContext *ctx, JSValueConst a) {
    int64_t n = 0;
    if (JS_IsArray(ctx, a) > 0) JS_GetLength(ctx, a, &n);
    char **v = calloc(n + 1, sizeof(char *));
    for (int64_t i = 0; i < n; i++) {
        JSValue x = JS_GetPropertyUint32(ctx, a, (uint32_t)i);
        const char *s = JS_ToCString(ctx, x);
        v[i] = strdup(s ? s : "");
        if (s) JS_FreeCString(ctx, s); else clear_exc(ctx);
        JS_FreeValue(ctx, x);
    }
    return v;
}
static void str_list_free(char **v) {
    for (char **p = v; p && *p; p++) free(*p);
    free(v);
}
/* stdio entries: 'pipe' 'ignore' 'inherit' or a host fd (0-2 = inherit) */
static void stdio_of(JSContext *ctx, JSValueConst a, ClaudeSpawn *s) {
    int64_t n = 0;
    if (JS_IsArray(ctx, a) > 0) JS_GetLength(ctx, a, &n);
    if (n > CLAUDE_MAX_STDIO) n = CLAUDE_MAX_STDIO;
    s->nstdio = n < 3 ? 3 : (int)n;
    for (int i = 0; i < s->nstdio; i++) {
        JSValue x = i < n ? JS_GetPropertyUint32(ctx, a, i) : JS_UNDEFINED;
        int m = i < 3 ? CLAUDE_STDIO_PIPE : CLAUDE_STDIO_IGNORE;
        if (JS_IsNumber(x)) m = i32(ctx, x);
        else if (JS_IsString(x)) {
            const char *t = JS_ToCString(ctx, x);
            if (t && !strcmp(t, "ignore")) m = CLAUDE_STDIO_IGNORE;
            else if (t && !strcmp(t, "inherit")) m = CLAUDE_STDIO_INHERIT;
            else m = CLAUDE_STDIO_PIPE;
            if (t) JS_FreeCString(ctx, t);
        }
        if (m >= 0 && m <= 2 && m == i) m = CLAUDE_STDIO_INHERIT;
        s->stdio[i] = m;
        JS_FreeValue(ctx, x);
    }
}
static int spawn_args(JSContext *ctx, JSValueConst argv_, JSValueConst cwd, JSValueConst env, SpawnArgs *a) {
    memset(a, 0, sizeof *a);
    a->argv = str_list(ctx, argv_);
    a->envp = str_list(ctx, env);
    a->cwd = path_arg(ctx, cwd);
    if (!a->cwd) clear_exc(ctx), a->cwd = strdup(H_(ctx)->cwd);
    a->s.argv = (const char *const *)a->argv;
    a->s.envp = (const char *const *)a->envp;
    a->s.cwd = a->cwd;
    a->s.nstdio = 3;
    for (int i = 0; i < 3; i++) a->s.stdio[i] = CLAUDE_STDIO_PIPE;
    return a->argv[0] ? 0 : EINVAL;
}
static void spawn_args_free(SpawnArgs *a) { str_list_free(a->argv); str_list_free(a->envp); free(a->cwd); }

static JSValue f_spawn(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    ClaudeHost *h = H_(ctx);
    if (!h->pf->proc_spawn) return JS_NewInt32(ctx, 78);
    SpawnArgs a;
    int pid = 0, r = spawn_args(ctx, ARG(1), ARG(2), ARG(3), &a);
    if (!r) {
        if (JS_IsArray(ctx, ARG(4)) > 0) stdio_of(ctx, ARG(4), &a.s);
        a.s.detached = JS_ToBool(ctx, ARG(5));
        r = h->pf->proc_spawn(h, i32(ctx, ARG(0)), &a.s, &pid);
    }
    spawn_args_free(&a);
    JSValue res = JS_NewArray(ctx);
    JS_SetPropertyUint32(ctx, res, 0, JS_NewInt32(ctx, r ? darwin_errno(r) : 0));
    JS_SetPropertyUint32(ctx, res, 1, JS_NewInt32(ctx, pid));
    return res;
}
static char *opt_str(JSContext *ctx, JSValueConst o, const char *k) {
    if (!JS_IsObject(o)) return NULL;
    JSValue v = JS_GetPropertyStr(ctx, o, k);
    char *r = NULL;
    if (JS_IsString(v)) { const char *s = JS_ToCString(ctx, v); if (s) { r = strdup(s); JS_FreeCString(ctx, s); } }
    JS_FreeValue(ctx, v);
    return r;
}
static JSValue f_spawnSync(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    ClaudeHost *h = H_(ctx);
    if (!h->pf->proc_run) return JS_NewInt32(ctx, 78);
    SpawnArgs a;
    ClaudeRunResult rr;
    memset(&rr, 0, sizeof rr);
    JSValueConst o = ARG(5);
    char *ks = opt_str(ctx, o, "killSignal");
    double maxbuf = 0;
    int r = spawn_args(ctx, ARG(0), ARG(1), ARG(2), &a);
    if (JS_IsObject(o)) {
        JSValue v = JS_GetPropertyStr(ctx, o, "stdio");
        if (JS_IsArray(ctx, v) > 0) stdio_of(ctx, v, &a.s);
        JS_FreeValue(ctx, v);
        v = JS_GetPropertyStr(ctx, o, "maxBuffer");
        maxbuf = num(ctx, v);
        JS_FreeValue(ctx, v);
        v = JS_GetPropertyStr(ctx, o, "detached");
        a.s.detached = JS_ToBool(ctx, v);
        JS_FreeValue(ctx, v);
    }
    if (!r) {
        Bytes in = {0};
        int has_in = !JS_IsUndefined(ARG(3)) && !JS_IsNull(ARG(3)) && !bytes_of(ctx, ARG(3), &in);
        r = h->pf->proc_run(&a.s, has_in ? in.p : NULL, has_in ? in.n : 0, num(ctx, ARG(4)), ks ? ks : "SIGTERM", maxbuf, &rr);
        if (has_in) bytes_free(ctx, &in);
    }
    spawn_args_free(&a);
    free(ks);
    if (r) return JS_NewInt32(ctx, darwin_errno(r));
    JSValue res = JS_NewArray(ctx);
    JS_SetPropertyUint32(ctx, res, 0, rr.signal ? JS_NULL : JS_NewInt32(ctx, rr.status));
    JS_SetPropertyUint32(ctx, res, 1, rr.out ? ab_adopt(ctx, rr.out, rr.outn) : ab_copy(ctx, NULL, 0));
    JS_SetPropertyUint32(ctx, res, 2, rr.err ? ab_adopt(ctx, rr.err, rr.errn) : ab_copy(ctx, NULL, 0));
    JS_SetPropertyUint32(ctx, res, 3, JS_NewString(ctx, rr.timed_out ? "timeout" : rr.overflow ? "maxbuffer" : ""));
    JS_SetPropertyUint32(ctx, res, 4, rr.signal ? JS_NewString(ctx, rr.signal) : JS_NULL);
    JS_SetPropertyUint32(ctx, res, 5, JS_NewInt32(ctx, rr.pid));
    return res;
}
static JSValue f_childWrite(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    ClaudeHost *h = H_(ctx);
    if (!h->pf->proc_write) return JS_NewInt32(ctx, 32);
    Bytes b;
    if (bytes_of(ctx, ARG(1), &b)) return JS_EXCEPTION;
    int r = h->pf->proc_write(i32(ctx, ARG(0)), i32(ctx, ARG(2)), b.p, b.n);
    bytes_free(ctx, &b);
    return JS_NewInt32(ctx, r ? darwin_errno(r) : 0);
}
static JSValue f_childCloseStdin(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    ClaudeHost *h = H_(ctx);
    if (h->pf->proc_close) h->pf->proc_close(i32(ctx, ARG(0)), i32(ctx, ARG(1)));
    return JS_UNDEFINED;
}
static JSValue f_childKill(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    ClaudeHost *h = H_(ctx);
    if (!h->pf->proc_kill) return JS_NewInt32(ctx, 3);
    const char *sig = JS_IsString(ARG(1)) ? JS_ToCString(ctx, ARG(1)) : NULL;
    int r = h->pf->proc_kill(i32(ctx, ARG(0)), sig ? sig : "SIGTERM");
    if (sig) JS_FreeCString(ctx, sig);
    return JS_NewInt32(ctx, r ? darwin_errno(r) : 0);
}
static JSValue f_childRef(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    ClaudeHost *h = H_(ctx);
    if (h->pf->proc_ref) h->pf->proc_ref(i32(ctx, ARG(0)), JS_ToBool(ctx, ARG(1)));
    return JS_UNDEFINED;
}
static JSValue f_kill(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    ClaudeHost *h = H_(ctx);
    if (!h->pf->kill) return JS_NewInt32(ctx, 3); /* ESRCH */
    const char *sig = JS_IsString(ARG(1)) ? JS_ToCString(ctx, ARG(1)) : NULL;
    int r = h->pf->kill(i32(ctx, ARG(0)), sig ? sig : "SIGTERM");
    if (sig) JS_FreeCString(ctx, sig);
    return JS_NewInt32(ctx, r ? darwin_errno(r) : 0);
}
/* Listening sockets (the OAuth loopback callback, the uds inbox) are not
 * offered: Claude Code's login falls back to "paste the code". */
static JSValue f_listen(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv, int magic) {
    JSValue a = JS_NewArray(ctx);
    JS_SetPropertyUint32(ctx, a, 0, JS_NewInt32(ctx, magic ? 49 /* EADDRNOTAVAIL */ : 78 /* ENOSYS */));
    JS_SetPropertyUint32(ctx, a, 1, JS_NewInt32(ctx, 0));
    JS_SetPropertyUint32(ctx, a, 2, JS_NewInt32(ctx, 0));
    return a;
}
static JSValue f_watchStart(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    /* inert watcher: valid id, never fires */
    JSValue a = JS_NewArray(ctx);
    JS_SetPropertyUint32(ctx, a, 0, JS_NewInt32(ctx, 0));
    JS_SetPropertyUint32(ctx, a, 1, JS_NewInt32(ctx, ++H_(ctx)->next_watch));
    return a;
}

/* ------------------------------------------------------------ loader */

static char *slurp(const char *path, size_t *n);

static const char wrap_prefix[] = "(function (exports, require, module, __filename, __dirname) {";
static const char wrap_suffix[] = "\n})";

static JSValue compile_wrapped(JSContext *ctx, const char *src, size_t n, const char *filename) {
    size_t pre = sizeof wrap_prefix - 1, suf = sizeof wrap_suffix - 1;
    char *buf = malloc(pre + n + suf + 1);
    if (!buf) return JS_ThrowOutOfMemory(ctx);
    memcpy(buf, wrap_prefix, pre);
    memcpy(buf + pre, src, n);
    memcpy(buf + pre + n, wrap_suffix, suf + 1);
    JSValue fn = JS_Eval(ctx, buf, pre + n + suf, filename, JS_EVAL_TYPE_GLOBAL);
    free(buf);
    return fn;
}
/* Precompiled modules. `claude-qjs --compile-module SRC OUT.qbc` writes the
 * wrapped module (the function compile_wrapped makes) as QuickJS bytecode
 * behind a one-line header naming the source it came from:
 *   // berrry-qjs-module v1 len=<bytes> fnv=<fnv-1a 32 hex> strip=<0|1|2>\n
 * compile(src, name) uses <name>.qbc when it exists and matches src (same
 * length and hash), so a stale .qbc is ignored rather than run. Parsing a
 * multi-megabyte source is the one long step that cannot yield (QuickJS has
 * no interrupt check in its parser): just-bash's 6.7 MB jb.cjs took 17 s of
 * guest time on bare metal under QEMU, with the whole kernel stopped. */
static uint32_t fnv1a(const char *p, size_t n) {
    uint32_t h = 2166136261u;
    for (size_t i = 0; i < n; i++) { h ^= (uint8_t)p[i]; h *= 16777619u; }
    return h;
}

static JSValue load_module_bytecode(JSContext *ctx, const char *src, size_t n, const char *name) {
    char path[1024];
    if (snprintf(path, sizeof path, "%s.qbc", name) >= (int)sizeof path) return JS_UNDEFINED;
    struct stat st;
    if (stat(path, &st) != 0) return JS_UNDEFINED;
    size_t bl;
    char *b = slurp(path, &bl);
    if (!b) return JS_UNDEFINED;
    char *nl = memchr(b, '\n', bl < 256 ? bl : 256);
    unsigned long len = 0, fnv = 0;
    if (!nl || strncmp(b, "// berrry-qjs-module v1 ", 24) ||
        sscanf(b + 24, "len=%lu fnv=%lx", &len, &fnv) != 2 || len != n || (uint32_t)fnv != fnv1a(src, n)) {
        free(b);
        return JS_UNDEFINED;
    }
    size_t off = (size_t)(nl + 1 - b);
    JSValue obj = JS_ReadObject(ctx, (const uint8_t *)b + off, bl - off, JS_READ_OBJ_BYTECODE);
    free(b);
    if (JS_IsException(obj)) return obj;
    return JS_EvalFunction(ctx, obj);
}

static JSValue f_compile(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    size_t n;
    const char *src = JS_ToCStringLen(ctx, &n, ARG(0));
    if (!src) return JS_EXCEPTION;
    const char *name = JS_ToCString(ctx, ARG(1));
    ClaudeHost *h = H_(ctx);
    double a = h->pf->mono_ns() / 1e6;
    JSValue fn = JS_UNDEFINED;
    int from_bc = 0;
    if (name && n >= 65536) {
        fn = load_module_bytecode(ctx, src, n, name);
        from_bc = !JS_IsUndefined(fn);
    }
    if (!from_bc) fn = compile_wrapped(ctx, src, n, name ? name : "<anonymous>");
    double ms = h->pf->mono_ns() / 1e6 - a;
    if (ms >= 100 || from_bc) {
        char note[200];
        snprintf(note, sizeof note, "compile %s: %zu B source, %s %.0f ms", name ? name : "<anonymous>", n,
                 from_bc ? "bytecode" : "parsed", ms);
        JSValue s = JS_NewString(ctx, note);
        f_report(ctx, JS_UNDEFINED, 1, &s);
        JS_FreeValue(ctx, s);
    }
    JS_FreeCString(ctx, src);
    if (name) JS_FreeCString(ctx, name);
    return fn;
}

/* first byte of a JS_WriteRomAtoms() record (BC_ROM_ATOMS_TAG in quickjs.c);
 * a bytecode record starts with the QuickJS bytecode version (5 or 0x45) */
#define QBC_ROM_ATOMS_TAG 0x52

static int read_exact(int fd, void *p, size_t n) {
    size_t got = 0;
    while (got < n) {
        ssize_t r = read(fd, (uint8_t *)p + got, n - got);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) return -1;
        got += r;
    }
    return 0;
}

/* A global script from source, compiled then run as two steps so --timing
 * reports parse/compile and top-level run separately ("<what>, compile N ms,
 * run M ms"). src must be NUL-terminated (JS_Eval's contract). */
static JSValue eval_timed(JSContext *ctx, const char *src, size_t n, const char *path, const char *what) {
    ClaudeHost *h = H_(ctx);
    double a = h->pf->mono_ns() / 1e6;
    JSValue fn = JS_Eval(ctx, src, n, path, JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_COMPILE_ONLY);
    if (JS_IsException(fn)) return fn;
    double b = h->pf->mono_ns() / 1e6;
    JSValue r = JS_EvalFunction(ctx, fn);
    if (JS_IsException(r)) return r;
    char note[256];
    snprintf(note, sizeof note, "%s, compile %.0f ms, run %.0f ms", what, b - a, h->pf->mono_ns() / 1e6 - b);
    JSValue s = JS_NewString(ctx, note);
    f_report(ctx, JS_UNDEFINED, 1, &s);
    JS_FreeValue(ctx, s);
    return r;
}

/* Run a chunked bundle (.chunks text or .qbc bytecode) as global scripts,
 * with the CommonJS wrapper's parameters as globals. */
static JSValue run_chunks(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv, int magic, JSValue *data) {
    ClaudeHost *h = H_(ctx);
    const char *path = JS_ToCString(ctx, data[0]);
    if (!path) return JS_EXCEPTION;
    static const char *const params[] = {"exports", "require", "module", "__filename", "__dirname"};
    JSValue g = JS_GetGlobalObject(ctx);
    for (int i = 0; i < 5; i++) JS_SetPropertyStr(ctx, g, params[i], JS_DupValue(ctx, ARG(i)));
    JS_FreeValue(ctx, g);
    JSValue result = JS_UNDEFINED;
    int fd = open(path, O_RDONLY);
    if (fd < 0) { result = throw_errno(ctx, errno, "open", path); goto out; }
    /* header (first 64 KiB): "#chunk OFF LEN" lines (text chunks, absolute
     * offsets) or a "#data" line the bytecode follows */
    long offsets[64], lengths[64];
    int nchunks = 0, bytecode = magic;
    {
        char *hb = malloc(65537);
        ssize_t hn = hb ? read(fd, hb, 65536) : -1;
        if (hn <= 0) { free(hb); result = throw_code(ctx, "truncated bundle header", NULL); goto close; }
        hb[hn] = 0;
        long data_off = -1;
        for (char *l = hb; l && *l; ) {
            char *e = strchr(l, '\n');
            if (!strncmp(l, "#chunk ", 7) && nchunks < 64) {
                char *q;
                offsets[nchunks] = strtol(l + 7, &q, 10);
                lengths[nchunks++] = strtol(q, NULL, 10);
            } else if (!strncmp(l, "#data\n", 6)) { data_off = (l - hb) + 6; break; }
            l = e ? e + 1 : NULL;
        }
        free(hb);
        if (bytecode && (data_off < 0 || lseek(fd, data_off, SEEK_SET) < 0)) { result = throw_code(ctx, "bad bytecode header", NULL); goto close; }
    }
    char note[96];
    if (bytecode) {
        /* the file claude_host_run mapped: records straight from the map,
         * bytecode used in place (JS_READ_OBJ_ROM_DATA) */
        const uint8_t *map = NULL;
        size_t pos = 0;
        struct stat st;
        if (h->rom_map && !fstat(fd, &st) && (unsigned long long)st.st_dev == h->rom_dev &&
            (unsigned long long)st.st_ino == h->rom_ino) {
            map = h->rom_map;
            pos = (size_t)lseek(fd, 0, SEEK_CUR);
        }
        for (int k = 0;;) {
            uint32_t len;
            uint8_t lb[4], *buf = NULL;
            const uint8_t *bp;
            if (map) {
                if (pos + 4 > h->rom_len) break;
                memcpy(lb, map + pos, 4);
                pos += 4;
            } else if (read_exact(fd, lb, 4)) break;
            len = lb[0] | lb[1] << 8 | lb[2] << 16 | (uint32_t)lb[3] << 24;
            if (!len) break;
            if (map) {
                if (len > h->rom_len - pos) { result = throw_code(ctx, "truncated bytecode", NULL); goto close; }
                bp = map + pos;
                pos += len;
            } else {
                buf = malloc(len);
                if (!buf || read_exact(fd, buf, len)) { free(buf); result = throw_code(ctx, "truncated bytecode", NULL); goto close; }
                bp = buf;
            }
            /* the ROM atom table: installed by claude_host_run already */
            if (bp[0] == QBC_ROM_ATOMS_TAG) { free(buf); continue; }
            double a = h->pf->mono_ns() / 1e6;
            JSValue fn = JS_ReadObject(ctx, bp, len, JS_READ_OBJ_BYTECODE | (map ? JS_READ_OBJ_ROM_DATA : 0));
            free(buf);
            if (JS_IsException(fn)) { result = fn; goto close; }
            double b = h->pf->mono_ns() / 1e6;
            JSValue r = JS_EvalFunction(ctx, fn);
            if (JS_IsException(r)) { result = r; goto close; }
            JS_FreeValue(ctx, r);
            snprintf(note, sizeof note, "chunk %d: %u B bytecode%s, read %.0f ms, run %.0f ms", k++, len,
                     map ? " (mapped)" : "", b - a, h->pf->mono_ns() / 1e6 - b);
            JSValue s = JS_NewString(ctx, note);
            f_report(ctx, JS_UNDEFINED, 1, &s);
            JS_FreeValue(ctx, s);
        }
        memstats_dump(h, "bytecode_loaded");
    } else {
        for (int k = 0; k < nchunks; k++) {
            char *buf = malloc(lengths[k] + 1);
            if (!buf || lseek(fd, offsets[k], SEEK_SET) < 0 || read_exact(fd, buf, lengths[k])) {
                free(buf);
                result = throw_code(ctx, "truncated chunk", NULL);
                goto close;
            }
            buf[lengths[k]] = 0;
            snprintf(note, sizeof note, "chunk %d: %ld B source", k, lengths[k]);
            JSValue r = eval_timed(ctx, buf, lengths[k], path, note);
            free(buf);
            if (JS_IsException(r)) { result = r; goto close; }
            JS_FreeValue(ctx, r);
        }
    }
close:
    close(fd);
out:
    JS_FreeCString(ctx, path);
    return result;
}

static JSValue f_compileFile(JSContext *ctx, JSValueConst this, int argc, JSValueConst *argv) {
    char *p = path_arg(ctx, ARG(0));
    if (!p) return JS_EXCEPTION;
    int fd = open(p, O_RDONLY);
    if (fd < 0) { JSValue r = throw_errno(ctx, errno, "open", p); free(p); return r; }
    char head[256] = {0};
    ssize_t hn = read(fd, head, sizeof head - 1);
    if (hn < 0) hn = 0;
    head[hn] = 0;
    char *nl = strchr(head, '\n');
    if (nl) *nl = 0;
    int chunks = strstr(head, "format=qjs-chunks") != NULL, bc = strstr(head, "format=qjs-bytecode") != NULL;
    if (chunks || bc) {
        close(fd);
        JSValue d = JS_NewString(ctx, p);
        free(p);
        JSValue fn = JS_NewCFunctionData(ctx, run_chunks, 5, bc, 1, &d);
        JS_FreeValue(ctx, d);
        return fn;
    }
    /* compileFile(path, true): the file is a program (flatten-claude-bundle.mjs
     * --program, same contract as the JSC host): evaluate it as one global
     * script and return its completion value. Its top-level names become
     * global bindings, not locals, so QuickJS's 65,534-locals-per-function
     * limit does not apply (the flat bundle wrapped in a function hits it:
     * "too many local variables", ~147k top-level names in 2.1.337). */
    if (argc > 1 && JS_ToBool(ctx, argv[1])) {
        close(fd);
        size_t n;
        char *src = slurp(p, &n); /* NUL-terminated, as JS_Eval wants */
        if (!src) { JSValue r = throw_errno(ctx, errno ? errno : EIO, "read", p); free(p); return r; }
        char what[64];
        snprintf(what, sizeof what, "program: %zu B source", n);
        JSValue r = eval_timed(ctx, src, n, p, what);
        free(src);
        free(p);
        return r;
    }
    lseek(fd, 0, SEEK_SET);
    JSValue ab = read_all_fd(ctx, fd, p);
    if (JS_IsException(ab)) { free(p); return ab; }
    size_t n;
    uint8_t *src = JS_GetArrayBuffer(ctx, &n, ab);
    JSValue fn = compile_wrapped(ctx, (const char *)src, n, p);
    JS_FreeValue(ctx, ab);
    free(p);
    return fn;
}

/* ------------------------------------------------------------ install */

static const JSCFunctionListEntry host_funcs[] = {
    JS_CFUNC_DEF("readFile", 1, f_readFile),
    JS_CFUNC_DEF("readFileUtf8", 1, f_readFileUtf8),
    JS_CFUNC_DEF("writeFile", 4, f_writeFile),
    JS_CFUNC_DEF("stat", 3, f_stat),
    JS_CFUNC_DEF("fstat", 1, f_fstat),
    JS_CFUNC_DEF("readdir", 1, f_readdir),
    JS_CFUNC_MAGIC_DEF("mkdir", 2, f_path1, P_MKDIR),
    JS_CFUNC_MAGIC_DEF("rmdir", 1, f_path1, P_RMDIR),
    JS_CFUNC_MAGIC_DEF("unlink", 1, f_path1, P_UNLINK),
    JS_CFUNC_MAGIC_DEF("chmod", 2, f_path1, P_CHMOD),
    JS_CFUNC_MAGIC_DEF("access", 2, f_path1, P_ACCESS),
    JS_CFUNC_MAGIC_DEF("truncate", 2, f_path1, P_TRUNCATE),
    JS_CFUNC_MAGIC_DEF("realpath", 1, f_path1, P_REALPATH),
    JS_CFUNC_MAGIC_DEF("readlink", 1, f_path1, P_READLINK),
    JS_CFUNC_MAGIC_DEF("chdir", 1, f_path1, P_CHDIR),
    JS_CFUNC_MAGIC_DEF("mkdtemp", 1, f_path1, P_MKDTEMP),
    JS_CFUNC_DEF("rename", 2, f_rename),
    JS_CFUNC_DEF("symlink", 2, f_symlink),
    JS_CFUNC_DEF("utimes", 3, f_utimes),
    JS_CFUNC_DEF("ftruncate", 2, f_ftruncate),
    JS_CFUNC_DEF("fsync", 1, f_fsync),
    JS_CFUNC_DEF("copyFile", 3, f_copyFile),
    JS_CFUNC_DEF("open", 3, f_open),
    JS_CFUNC_DEF("close", 1, f_close),
    JS_CFUNC_DEF("dup", 1, f_dup),
    JS_CFUNC_DEF("read", 5, f_read),
    JS_CFUNC_DEF("write", 3, f_write),
    JS_CFUNC_DEF("cwd", 0, f_cwd),
    JS_CFUNC_DEF("now", 0, f_now),
    JS_CFUNC_DEF("hrtime", 0, f_hrtime),
    JS_CFUNC_DEF("rss", 0, f_rss),
    JS_CFUNC_DEF("exit", 1, f_exit),
    JS_CFUNC_DEF("isatty", 1, f_isatty),
    JS_CFUNC_DEF("terminalSize", 0, f_terminalSize),
    JS_CFUNC_DEF("setRawMode", 1, f_setRawMode),
    JS_CFUNC_DEF("uname", 0, f_uname),
    JS_CFUNC_MAGIC_DEF("cpus", 0, f_number, N_CPUS),
    JS_CFUNC_MAGIC_DEF("totalmem", 0, f_number, N_TOTALMEM),
    JS_CFUNC_MAGIC_DEF("uptime", 0, f_number, N_UPTIME),
    JS_CFUNC_MAGIC_DEF("pid", 0, f_number, N_PID),
    JS_CFUNC_MAGIC_DEF("uid", 0, f_number, N_UID),
    JS_CFUNC_MAGIC_DEF("gid", 0, f_number, N_GID),
    JS_CFUNC_DEF("stdinStart", 0, f_stdinStart),
    JS_CFUNC_MAGIC_DEF("ref", 0, f_ref, 1),
    JS_CFUNC_MAGIC_DEF("unref", 0, f_ref, 0),
    JS_CFUNC_DEF("report", 1, f_report),
    JS_CFUNC_DEF("digest", 2, f_digest),
    JS_CFUNC_DEF("hmac", 3, f_hmac),
    JS_CFUNC_DEF("randomBytes", 1, f_randomBytes),
    JS_CFUNC_DEF("cipher", 6, f_cipher),
    JS_CFUNC_DEF("gcm", 7, f_gcm),
    JS_CFUNC_DEF("pbkdf2", 5, f_pbkdf2),
    JS_CFUNC_DEF("pkSign", 4, f_pk_unsupported),
    JS_CFUNC_DEF("pkVerify", 5, f_pk_unsupported),
    JS_CFUNC_DEF("pkCrypt", 6, f_pk_unsupported),
    JS_CFUNC_DEF("pkGenerate", 2, f_pk_unsupported),
    JS_CFUNC_DEF("ecdh", 2, f_pk_unsupported),
    JS_CFUNC_DEF("zlib", 2, f_zlib),
    JS_CFUNC_DEF("fetchStart", 7, f_fetchStart),
    JS_CFUNC_DEF("fetchAbort", 1, f_fetchAbort),
    JS_CFUNC_DEF("spawn", 6, f_spawn),
    JS_CFUNC_DEF("spawnSync", 6, f_spawnSync),
    JS_CFUNC_DEF("childWrite", 3, f_childWrite),
    JS_CFUNC_DEF("childCloseStdin", 2, f_childCloseStdin),
    JS_CFUNC_DEF("childKill", 2, f_childKill),
    JS_CFUNC_DEF("childRef", 2, f_childRef),
    JS_CFUNC_DEF("kill", 2, f_kill),
    JS_CFUNC_MAGIC_DEF("tcpListen", 3, f_listen, 1),
    JS_CFUNC_MAGIC_DEF("unixListen", 2, f_listen, 0),
    JS_CFUNC_MAGIC_DEF("unixConnect", 1, f_listen, 0),
    JS_CFUNC_DEF("tcpWrite", 2, f_epipe),
    JS_CFUNC_DEF("tcpShutdown", 1, f_nop),
    JS_CFUNC_DEF("tcpClose", 1, f_nop),
    JS_CFUNC_DEF("watchStart", 1, f_watchStart),
    JS_CFUNC_DEF("watchClose", 1, f_nop),
    JS_CFUNC_DEF("compile", 2, f_compile),
    JS_CFUNC_DEF("compileFile", 2, f_compileFile),
};

/* ------------------------------------------------------------ events */

ClaudeEvent *claude_event_new(int kind, int id, int sub) {
    ClaudeEvent *e = calloc(1, sizeof *e);
    e->kind = kind; e->id = id; e->sub = sub;
    return e;
}
void claude_event_push(ClaudeHost *h, ClaudeEvent *e) {
    if (h->tail) h->tail->next = e; else h->head = e;
    h->tail = e;
}
static void event_free(ClaudeEvent *e) {
    free(e->text); free(e->data);
    for (int i = 0; i < e->nheaders * 2; i++) free(e->headers[i]);
    free(e->headers);
    free(e);
}
void claude_host_on_stdin(ClaudeHost *h, const void *p, size_t n) {
    ClaudeEvent *e = claude_event_new(EV_STDIN, 0, 0);
    if (n) { e->data = malloc(n); memcpy(e->data, p, n); e->len = n; }
    else e->sub = 1; /* EOF */
    claude_event_push(h, e);
}
void claude_host_on_net(ClaudeHost *h, int sid, int kind, const void *p, size_t n, const char *error) {
    claude_fetch_net(h, sid, kind, p, n, error);
}
void claude_host_on_resize(ClaudeHost *h) { claude_event_push(h, claude_event_new(EV_TTY, 0, 0)); }
void claude_host_on_child(ClaudeHost *h, int id, int kind, int index, const void *p, size_t n,
                          int status, const char *signal) {
    ClaudeEvent *e = claude_event_new(EV_CHILD, id, kind);
    if (kind == CLAUDE_CHILD_EXIT) {
        e->status = status;
        if (signal) e->text = strdup(signal);
    } else {
        e->status = index;
        if (kind == CLAUDE_CHILD_DATA && n) { e->data = malloc(n); memcpy(e->data, p, n); e->len = n; }
    }
    claude_event_push(h, e);
}
int claude_host_pending(ClaudeHost *h) { return h->head != NULL || h->exiting || h->cancelled; }
void claude_host_cancel(ClaudeHost *h) { h->cancelled = 1; }

static void report_exception(ClaudeHost *h) {
    JSContext *ctx = h->ctx;
    JSValue ex = JS_GetException(ctx);
    JSValue g = JS_GetGlobalObject(ctx);
    JSValue marker = JS_GetPropertyStr(ctx, g, "__hostProcessExit");
    int is_exit = JS_IsObject(marker) && JS_IsObject(ex) && JS_IsInstanceOf(ctx, ex, marker) > 0;
    JS_FreeValue(ctx, marker);
    JS_FreeValue(ctx, g);
    if (!is_exit && !JS_IsUninitialized(ex)) {
        const char *s = JS_ToCString(ctx, ex);
        JSValue st = JS_IsObject(ex) ? JS_GetPropertyStr(ctx, ex, "stack") : JS_UNDEFINED;
        const char *stack = JS_IsString(st) ? JS_ToCString(ctx, st) : NULL;
        char buf[256];
        int n = snprintf(buf, sizeof buf, "claude-host: uncaught: ");
        h->pf->write_out(2, buf, n);
        if (s) h->pf->write_out(2, s, strlen(s));
        h->pf->write_out(2, "\n", 1);
        if (stack) { h->pf->write_out(2, stack, strlen(stack)); h->pf->write_out(2, "\n", 1); }
        if (s) JS_FreeCString(ctx, s);
        if (stack) JS_FreeCString(ctx, stack);
        JS_FreeValue(ctx, st);
        if (!h->exiting) { h->exiting = 1; h->exit_code = 1; }
    }
    JS_FreeValue(ctx, ex);
}

/* Promise jobs, then rejections still unhandled after them (Node reports at
 * the end of the macrotask, as JSC's callback does). */
static void drain(ClaudeHost *h) {
    for (;;) {
        JSContext *c;
        int r;
        while ((r = JS_ExecutePendingJob(h->rt, &c)) != 0)
            if (r < 0) report_exception(h);
        uint32_t n = 0;
        int64_t len = 0;
        JS_GetLength(h->ctx, h->rejections, &len);
        n = (uint32_t)len;
        if (!n) return;
        JSValue list = h->rejections;
        h->rejections = JS_NewArray(h->ctx);
        JSValue g = JS_GetGlobalObject(h->ctx);
        JSValue fn = JS_GetPropertyStr(h->ctx, g, "__hostUnhandledRejection");
        for (uint32_t i = 0; i < n; i++) {
            JSValue pair = JS_GetPropertyUint32(h->ctx, list, i);
            JSValue args[2] = {JS_GetPropertyUint32(h->ctx, pair, 0), JS_GetPropertyUint32(h->ctx, pair, 1)};
            if (JS_IsFunction(h->ctx, fn)) {
                JSValue r2 = JS_Call(h->ctx, fn, JS_UNDEFINED, 2, args);
                if (JS_IsException(r2)) report_exception(h);
                JS_FreeValue(h->ctx, r2);
            }
            JS_FreeValue(h->ctx, args[0]); JS_FreeValue(h->ctx, args[1]); JS_FreeValue(h->ctx, pair);
        }
        JS_FreeValue(h->ctx, fn);
        JS_FreeValue(h->ctx, g);
        JS_FreeValue(h->ctx, list);
    }
}

static void rejection_tracker(JSContext *ctx, JSValueConst promise, JSValueConst reason, JS_BOOL handled, void *opaque) {
    ClaudeHost *h = opaque;
    int64_t len = 0;
    JS_GetLength(ctx, h->rejections, &len);
    if (!handled) {
        JSValue pair = JS_NewArray(ctx);
        JS_SetPropertyUint32(ctx, pair, 0, JS_DupValue(ctx, promise));
        JS_SetPropertyUint32(ctx, pair, 1, JS_DupValue(ctx, reason));
        JS_SetPropertyUint32(ctx, h->rejections, (uint32_t)len, pair);
        return;
    }
    /* handled later in the same macrotask: forget it */
    for (int64_t i = 0; i < len; i++) {
        JSValue pair = JS_GetPropertyUint32(ctx, h->rejections, (uint32_t)i);
        JSValue p = JS_GetPropertyUint32(ctx, pair, 0);
        int same = JS_VALUE_GET_PTR(p) == JS_VALUE_GET_PTR(promise);
        JS_FreeValue(ctx, p);
        JS_FreeValue(ctx, pair);
        if (same) {
            JSValue splice = JS_GetPropertyStr(ctx, h->rejections, "splice");
            JSValue args[2] = {JS_NewInt64(ctx, i), JS_NewInt32(ctx, 1)};
            JS_FreeValue(ctx, JS_Call(ctx, splice, h->rejections, 2, args));
            JS_FreeValue(ctx, splice);
            break;
        }
    }
}

static int interrupt_handler(JSRuntime *rt, void *opaque) {
    ClaudeHost *h = opaque;
    h->interrupt_count++;
    if (h->cancelled) return 1;
    return h->pf->poll_interrupt ? h->pf->poll_interrupt(h) : 0;
}

/* call obj.method(...args); returns the result (caller frees) */
static JSValue call_method(ClaudeHost *h, JSValueConst obj, const char *m, int argc, JSValueConst *argv) {
    JSValue fn = JS_GetPropertyStr(h->ctx, obj, m);
    JSValue r = JS_Call(h->ctx, fn, obj, argc, argv);
    JS_FreeValue(h->ctx, fn);
    if (JS_IsException(r)) report_exception(h);
    drain(h);
    return r;
}

static void dispatch(ClaudeHost *h, ClaudeEvent *e) {
    JSContext *ctx = h->ctx;
    JSValue a[6];
    int n = 0;
    switch (e->kind) {
    case EV_FETCH:
        a[n++] = JS_NewString(ctx, "fetch");
        a[n++] = JS_NewInt32(ctx, e->id);
        if (e->sub == FETCH_RESPONSE) {
            a[n++] = JS_NewString(ctx, "response");
            a[n++] = JS_NewInt32(ctx, e->status);
            JSValue hs = JS_NewArray(ctx);
            for (int i = 0; i < e->nheaders * 2; i++) JS_SetPropertyUint32(ctx, hs, i, JS_NewString(ctx, e->headers[i]));
            a[n++] = hs;
            a[n++] = JS_NewString(ctx, e->text ? e->text : "");
        } else if (e->sub == FETCH_DATA) {
            a[n++] = JS_NewString(ctx, "data");
            a[n++] = ab_adopt(ctx, e->data, e->len);
            e->data = NULL;
        } else if (e->sub == FETCH_END) {
            a[n++] = JS_NewString(ctx, "end");
        } else {
            a[n++] = JS_NewString(ctx, "error");
            a[n++] = JS_NewString(ctx, e->text ? e->text : "network error");
            a[n++] = JS_NewInt32(ctx, e->status);
        }
        break;
    case EV_STDIN:
        a[n++] = JS_NewString(ctx, "stdin");
        a[n++] = JS_NewInt32(ctx, 0);
        a[n++] = JS_NewString(ctx, "data");
        if (e->sub) a[n++] = JS_NULL;
        else { a[n++] = ab_adopt(ctx, e->data, e->len); e->data = NULL; }
        break;
    case EV_CHILD:
        a[n++] = JS_NewString(ctx, "child");
        a[n++] = JS_NewInt32(ctx, e->id);
        if (e->sub == CLAUDE_CHILD_EXIT) {
            a[n++] = JS_NewString(ctx, "exit");
            a[n++] = e->text ? JS_NULL : JS_NewInt32(ctx, e->status);
            a[n++] = e->text ? JS_NewString(ctx, e->text) : JS_NULL;
            break;
        }
        if (e->status == 1 || e->status == 2) a[n++] = JS_NewString(ctx, e->status == 1 ? "stdout" : "stderr");
        else { a[n++] = JS_NewString(ctx, "fd"); a[n++] = JS_NewInt32(ctx, e->status); }
        if (e->sub == CLAUDE_CHILD_EOF) a[n++] = JS_NULL;
        else { a[n++] = ab_adopt(ctx, e->data ? e->data : malloc(1), e->len); e->data = NULL; }
        break;
    case EV_TTY:
        a[n++] = JS_NewString(ctx, "tty");
        a[n++] = JS_NewInt32(ctx, 0);
        a[n++] = JS_NewString(ctx, "resize");
        break;
    }
    JSValue r = JS_Call(ctx, h->dispatch, JS_UNDEFINED, n, a);
    if (JS_IsException(r)) report_exception(h);
    JS_FreeValue(ctx, r);
    for (int i = 0; i < n; i++) JS_FreeValue(ctx, a[i]);
    drain(h);
}

/* ------------------------------------------------------------ lifecycle */

static char *slurp(const char *path, size_t *n) {
    int fd = open(path, O_RDONLY);
    if (fd < 0) return NULL;
    struct stat st;
    if (fstat(fd, &st)) { close(fd); return NULL; }
    char *b = malloc(st.st_size + 1);
    if (!b || read_exact(fd, b, st.st_size)) { free(b); close(fd); return NULL; }
    close(fd);
    b[st.st_size] = 0;
    *n = st.st_size;
    return b;
}

static int eval_file(ClaudeHost *h, const char *path) {
    size_t n;
    char *src = slurp(path, &n);
    if (!src) {
        char msg[600];
        int k = snprintf(msg, sizeof msg, "claude: host file missing: %s\n", path);
        h->pf->write_out(2, msg, k);
        return -1;
    }
    JSValue r = JS_Eval(h->ctx, src, n, path, JS_EVAL_TYPE_GLOBAL);
    free(src);
    if (JS_IsException(r)) { report_exception(h); return -1; }
    JS_FreeValue(h->ctx, r);
    drain(h);
    return 0;
}

/* A .qbc written with --rom (header token "rom-atoms") starts its data with
 * the compiler's atom table (JS_WriteRomAtoms); the chunks refer to atoms by
 * those indexes, so the table must be installed before the context creates
 * any atom of its own. CLAUDE_QBC_MMAP=1 (and a platform map_file) maps the
 * file for good and runs the chunks from the map: bytecode and pc2line stay
 * in clean file-backed pages instead of the heap. 0 = not a ROM .qbc,
 * 1 = installed, -1 = error (reported). */
static int rom_attach(ClaudeHost *h) {
    const char *path = h->cfg.script;
    if (!path) return 0;
    int fd = open(path, O_RDONLY);
    if (fd < 0) return 0;
    char *hb = malloc(65537);
    ssize_t hn = hb ? read(fd, hb, 65536) : -1;
    int ret = 0;
    if (hn <= 0) goto out;
    hb[hn] = 0;
    char *nl = strchr(hb, '\n');
    if (!nl) goto out;
    *nl = 0;
    if (!strstr(hb, "format=qjs-bytecode") || !strstr(hb, " rom-atoms")) goto out;
    *nl = '\n';
    char *d = strstr(hb, "\n#data\n");
    ret = -1;
    if (!d) goto out;
    size_t off = (size_t)(d + 7 - hb);
    const char *mm = getenv("CLAUDE_QBC_MMAP");
    const uint8_t *map = NULL;
    size_t map_len = 0;
    if (mm && atoi(mm) > 0 && h->pf->map_file) map = h->pf->map_file(path, &map_len);
    uint8_t lb[4], *blob = NULL;
    const uint8_t *bp;
    uint32_t len;
    if (map) {
        if (off + 4 > map_len) goto out;
        memcpy(lb, map + off, 4);
    } else if (lseek(fd, off, SEEK_SET) < 0 || read_exact(fd, lb, 4)) goto out;
    len = lb[0] | lb[1] << 8 | lb[2] << 16 | (uint32_t)lb[3] << 24;
    if (map) {
        if (len > map_len - off - 4) goto out;
        bp = map + off + 4;
    } else {
        blob = malloc(len ? len : 1);
        if (!blob || read_exact(fd, blob, len)) { free(blob); goto out; }
        bp = blob;
    }
    double a = h->pf->mono_ns() / 1e6;
    int bad = !len || bp[0] != QBC_ROM_ATOMS_TAG || JS_LoadRomAtoms(h->rt, bp, len);
    free(blob);
    if (bad) goto out;
    if (map) {
        struct stat st;
        if (!fstat(fd, &st)) {
            h->rom_map = map;
            h->rom_len = map_len;
            h->rom_dev = (unsigned long long)st.st_dev;
            h->rom_ino = (unsigned long long)st.st_ino;
        }
    }
    if (h->cfg.report_timing) {
        char line[160];
        int n = snprintf(line, sizeof line, "[claude-host] rom atoms: %u B table, %.0f ms, %s\n", len,
                         h->pf->mono_ns() / 1e6 - a, h->rom_map ? "bytecode mapped" : "bytecode copied");
        h->pf->write_out(2, line, n);
    }
    ret = 1;
out:
    if (ret < 0) {
        char msg[600];
        int n = snprintf(msg, sizeof msg, "claude: cannot install the ROM atom table of %s\n", path);
        h->pf->write_out(2, msg, n);
    }
    free(hb);
    close(fd);
    return ret;
}

ClaudeHost *claude_host_new(const ClaudeHostConfig *cfg) {
    ClaudeHost *h = calloc(1, sizeof *h);
    h->cfg = *cfg;
    h->pf = cfg->platform;
    h->pid = cfg->platform && cfg->platform->pid > 0 ? cfg->platform->pid : 4242;
    char buf[4096];
    h->cwd = strdup(cfg->cwd ? cfg->cwd : getcwd(buf, sizeof buf) ? buf : "/");
    return h;
}

int claude_host_run(ClaudeHost *h) {
    const ClaudePlatform *pf = h->pf;
    h->start_ms = pf->mono_ns() / 1e6;
    h->rt = JS_NewRuntime();
    if (rom_attach(h) < 0) return 70;
    JS_SetMaxStackSize(h->rt, h->cfg.stack_size ? h->cfg.stack_size : 1 << 20);
    if (h->cfg.memory_limit) JS_SetMemoryLimit(h->rt, h->cfg.memory_limit);
    JS_SetInterruptHandler(h->rt, interrupt_handler, h);
    JS_SetHostPromiseRejectionTracker(h->rt, rejection_tracker, h);
    h->ctx = JS_NewContext(h->rt);
    JSContext *ctx = h->ctx;
    JS_SetContextOpaque(ctx, h);
    h->rejections = JS_NewArray(ctx);

    JSValue host = JS_NewObject(ctx);
    JS_SetPropertyFunctionList(ctx, host, host_funcs, countof(host_funcs));
    JS_SetPropertyStr(ctx, host, "hostDirectory", JS_NewString(ctx, h->cfg.host_dir));
    if (pf->proc_spawn) JS_SetPropertyStr(ctx, host, "processes", JS_TRUE);
    char *script = NULL;
    {
        JSValue sv = JS_NewString(ctx, h->cfg.script ? h->cfg.script : "");
        script = path_arg(ctx, sv);
        JS_FreeValue(ctx, sv);
    }
    JS_SetPropertyStr(ctx, host, "scriptPath", JS_NewString(ctx, script));
    free(script);
    JSValue av = JS_NewArray(ctx);
    for (int i = 0; i < h->cfg.argc; i++) JS_SetPropertyUint32(ctx, av, i, JS_NewString(ctx, h->cfg.argv[i]));
    JS_SetPropertyStr(ctx, host, "argv", av);
    JSValue env = JS_NewObject(ctx);
    for (const char *const *e = h->cfg.envp; e && *e; e++) {
        const char *eq = strchr(*e, '=');
        if (!eq || eq == *e) continue;
        char key[256];
        size_t kl = eq - *e < 255 ? (size_t)(eq - *e) : 255;
        memcpy(key, *e, kl); key[kl] = 0;
        JS_SetPropertyStr(ctx, env, key, JS_NewString(ctx, eq + 1));
    }
    JS_SetPropertyStr(ctx, host, "env", env);
    if (h->cfg.node_mode) {
        JS_SetPropertyStr(ctx, host, "nodeMode", JS_TRUE);
        JS_SetPropertyStr(ctx, host, "execPath", JS_NewString(ctx, "/usr/local/bin/node"));
    }
    JSValue g = JS_GetGlobalObject(ctx);
    JS_SetPropertyStr(ctx, g, "__host", host);

    char path[1024];
    int code = 70;
    /* QuickJS gaps (Intl, Error.captureStackTrace, ...) before the iOS layer */
    snprintf(path, sizeof path, "%s/qjs/qjs-prelude.js", h->cfg.host_dir);
    if (eval_file(h, path)) goto done;
    snprintf(path, sizeof path, "%s/js/bootstrap.js", h->cfg.host_dir);
    if (eval_file(h, path)) { code = 127; goto done; }
    h->dispatch = JS_GetPropertyStr(ctx, g, "__hostEvent");
    h->loop = JS_GetPropertyStr(ctx, g, "__hostLoop");
    if (!JS_IsObject(h->loop)) { h->pf->write_out(2, "claude: bootstrap failed\n", 25); goto done; }
    JS_FreeValue(ctx, call_method(h, h->loop, "main", 0, NULL));

    for (;;) {
        if (h->exiting || h->cancelled) break;
        if (claude_host_memstats_request) { claude_host_memstats_request = 0; memstats_dump(h, "signal"); }
        JS_FreeValue(ctx, call_method(h, h->loop, "tick", 0, NULL));
        JSValue st = call_method(h, h->loop, "state", 0, NULL);
        JSValue dv = JS_GetPropertyStr(ctx, st, "delay"), alv = JS_GetPropertyStr(ctx, st, "alive");
        double delay = num(ctx, dv);
        int alive = JS_ToBool(ctx, alv);
        JS_FreeValue(ctx, dv); JS_FreeValue(ctx, alv); JS_FreeValue(ctx, st);
        if (h->exiting || h->cancelled) break;
        if (!h->head) {
            if (!alive && h->pending <= 0 && !(pf->proc_busy && pf->proc_busy())) break;
            double fdl = claude_fetch_timeouts(h);
            if (!h->head) {
                double wait = delay;
                if (fdl >= 0) {
                    double until = fdl - pf->mono_ns() / 1e6;
                    if (until < 0) until = 0;
                    if (wait < 0 || until < wait) wait = until;
                }
                /* wait 0 still collects what has arrived: a busy JS loop
                 * (setImmediate chains) must not starve stdin and network */
                pf->wait(h, wait);
                claude_fetch_timeouts(h);
            }
        }
        while (h->head && !h->exiting && !h->cancelled) {
            ClaudeEvent *e = h->head;
            h->head = e->next;
            if (!h->head) h->tail = NULL;
            dispatch(h, e);
            event_free(e);
        }
    }
    code = h->cancelled ? 130 : h->exit_code;
    memstats_dump(h, "exit");
    if (!h->cancelled) {
        JSValue c = JS_NewInt32(ctx, code);
        JSValue r = call_method(h, h->loop, "exit", 1, &c);
        if (JS_IsNumber(r)) code = i32(ctx, r);
        JS_FreeValue(ctx, r);
    }
done:
    JS_FreeValue(ctx, g);
    return code;
}

void claude_host_free(ClaudeHost *h) {
    if (!h) return;
    claude_fetch_close_all(h);
    while (h->head) { ClaudeEvent *e = h->head; h->head = e->next; event_free(e); }
    if (h->ctx) {
        JS_FreeValue(h->ctx, h->dispatch);
        JS_FreeValue(h->ctx, h->loop);
        JS_FreeValue(h->ctx, h->rejections);
        /* Freeing a 100+ MB heap object by object costs seconds; the
         * process (or the fiber's arena) is going away anyway. */
        if (h->cfg.free_runtime || getenv("CLAUDE_HOST_FREE_RUNTIME")) { JS_FreeContext(h->ctx); JS_FreeRuntime(h->rt); }
    }
    free(h->cwd);
    free(h);
}

/* ------------------------------------------------------------ bytecode */

int claude_host_compile_module(const char *src_path, const char *name, const char *out_path, int strip) {
    size_t n;
    char *src = slurp(src_path, &n);
    if (!src) { fprintf(stderr, "cannot read %s\n", src_path); return 1; }
    /* the loader drops a #! line before compile (bootstrap.js loadFile) */
    if (n >= 2 && src[0] == '#' && src[1] == '!') {
        size_t e = 0;
        while (e < n && src[e] != '\n') e++;
        memmove(src, src + e, n - e + 1);
        n -= e;
    }
    JSRuntime *rt = JS_NewRuntime();
    JS_SetMaxStackSize(rt, 0);
    JS_SetStripInfo(rt, strip == 1 ? JS_STRIP_SOURCE : strip > 1 ? JS_STRIP_DEBUG : 0);
    JSContext *ctx = JS_NewContext(rt);
    size_t pre = sizeof wrap_prefix - 1, suf = sizeof wrap_suffix - 1;
    char *buf = malloc(pre + n + suf + 1);
    memcpy(buf, wrap_prefix, pre);
    memcpy(buf + pre, src, n);
    memcpy(buf + pre + n, wrap_suffix, suf + 1);
    JSValue v = JS_Eval(ctx, buf, pre + n + suf, name, JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_COMPILE_ONLY);
    free(buf);
    if (JS_IsException(v)) {
        JSValue e = JS_GetException(ctx);
        const char *s = JS_ToCString(ctx, e);
        fprintf(stderr, "%s: %s\n", src_path, s ? s : "?");
        return 1;
    }
    size_t bl;
    uint8_t *bc = JS_WriteObject(ctx, &bl, v, JS_WRITE_OBJ_BYTECODE);
    FILE *out = fopen(out_path, "wb");
    if (!out) { fprintf(stderr, "cannot write %s\n", out_path); return 1; }
    fprintf(out, "// berrry-qjs-module v1 len=%zu fnv=%08x strip=%d\n", n, fnv1a(src, n), strip);
    fwrite(bc, 1, bl, out);
    fclose(out);
    fprintf(stderr, "%s: %zu B source -> %zu B bytecode\n", src_path, n, bl);
    js_free(ctx, bc);
    JS_FreeValue(ctx, v);
    JS_FreeContext(ctx);
    JS_FreeRuntime(rt);
    free(src);
    return 0;
}

int claude_host_compile_bundle(const char *chunks_path, const char *out_path, int strip, int verbose) {
    return claude_host_compile_bundle_rom(chunks_path, out_path, strip, verbose, 0);
}

static void put_record(FILE *out, const uint8_t *p, size_t bl) {
    uint8_t lb[4] = {(uint8_t)bl, (uint8_t)(bl >> 8), (uint8_t)(bl >> 16), (uint8_t)(bl >> 24)};
    fwrite(lb, 1, 4, out);
    fwrite(p, 1, bl, out);
}

int claude_host_compile_bundle_rom(const char *chunks_path, const char *out_path, int strip, int verbose, int rom) {
    size_t n;
    char *src = slurp(chunks_path, &n);
    if (!src) { fprintf(stderr, "cannot read %s\n", chunks_path); return 1; }
    if (strncmp(src, "// berrry-claude-ios-flat ", 26) || !strstr(src, "format=qjs-chunks")) {
        fprintf(stderr, "%s: not a qjs-chunks bundle\n", chunks_path); free(src); return 1;
    }
    JSRuntime *rt = JS_NewRuntime();
    JS_SetMaxStackSize(rt, 0);
    JS_SetStripInfo(rt, strip == 1 ? JS_STRIP_SOURCE : strip > 1 ? JS_STRIP_DEBUG : 0);
    JSContext *ctx = JS_NewContext(rt);
    FILE *out = fopen(out_path, "wb");
    if (!out) { fprintf(stderr, "cannot write %s\n", out_path); return 1; }
    /* header: same first line with the format swapped, then #names, #data */
    char *nl = strchr(src, '\n');
    char *fmt = strstr(src, "format=qjs-chunks");
    fwrite(src, 1, fmt - src, out);
    fputs("format=qjs-bytecode", out);
    fwrite(fmt + 17, 1, nl - (fmt + 17), out);
    fprintf(out, " strip=%d%s\n", strip, rom ? " rom-atoms" : "");
    fputs("#data\n", out);
    char *p = src;
    int k = 0;
    size_t total = 0;
    /* rom: every chunk stays alive until all are written, so no atom index
     * a written chunk uses is freed and reused by a later one */
    JSValue kept[64];
    int nkept = 0;
    while ((p = strstr(p, "\n#chunk ")) && p < src + 4096 * 64) {
        p += 8;
        long off = strtol(p, &p, 10), len = strtol(p, &p, 10);
        char save = src[off + len];
        src[off + len] = 0;
        JSValue v = JS_Eval(ctx, src + off, len, chunks_path, JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_COMPILE_ONLY);
        src[off + len] = save;
        if (JS_IsException(v)) {
            JSValue e = JS_GetException(ctx);
            const char *s = JS_ToCString(ctx, e);
            fprintf(stderr, "chunk %d: %s\n", k, s ? s : "?");
            return 1;
        }
        if (rom) {
            if (nkept == 64) { fprintf(stderr, "too many chunks\n"); return 1; }
            kept[nkept++] = v;
            if (verbose) fprintf(stderr, "chunk %d: %ld B source compiled\n", k, len);
            k++;
            continue;
        }
        size_t bl;
        uint8_t *bc = JS_WriteObject(ctx, &bl, v, JS_WRITE_OBJ_BYTECODE);
        put_record(out, bc, bl);
        total += bl;
        js_free(ctx, bc);
        JS_FreeValue(ctx, v);
        if (verbose) fprintf(stderr, "chunk %d: %ld B source -> %zu B bytecode\n", k, len, bl);
        k++;
    }
    if (rom) {
        size_t bl;
        uint8_t *bc = JS_WriteRomAtoms(ctx, &bl);
        if (!bc) { fprintf(stderr, "cannot write the atom table\n"); return 1; }
        put_record(out, bc, bl);
        total += bl;
        js_free(ctx, bc);
        if (verbose) fprintf(stderr, "atom table: %zu B\n", bl);
        for (int i = 0; i < nkept; i++) {
            bc = JS_WriteObject(ctx, &bl, kept[i], JS_WRITE_OBJ_BYTECODE | JS_WRITE_OBJ_ROM_ATOMS);
            if (!bc) {
                JSValue e = JS_GetException(ctx);
                const char *s = JS_ToCString(ctx, e);
                fprintf(stderr, "chunk %d: %s\n", i, s ? s : "?");
                return 1;
            }
            put_record(out, bc, bl);
            total += bl;
            js_free(ctx, bc);
            JS_FreeValue(ctx, kept[i]);
            if (verbose) fprintf(stderr, "chunk %d: %zu B bytecode\n", i, bl);
        }
    }
    uint8_t z[4] = {0};
    fwrite(z, 1, 4, out);
    fclose(out);
    if (verbose) fprintf(stderr, "%d chunks, %zu B bytecode\n", k, total);
    return 0;
}
