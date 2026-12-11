/* The variadic libc entry points for the 64-bit kernels (x86_64, aarch64).
 * i386 defines them in Zig (libc.zig); on the 64-bit targets Zig 0.17 has no
 * usable C varargs (aarch64: @cVaStart is disabled for miscompilations;
 * x86_64's va_list is an array that decays to a pointer, which Zig's
 * by-value VaList does not match). So C does va_start/va_copy here, hands
 * the Zig engines (fmt.zig, via libc.zig's bm_* functions) a pointer to its
 * va_list, and they read each argument back through bm_va_*.
 *
 * No libc headers but <stdarg.h>/<stddef.h> (compiler builtins): FILE stays
 * opaque, so nothing here depends on musl's struct layouts. */
#include <stdarg.h>
#include <stddef.h>

typedef struct bm_file bm_file;
extern bm_file *stdout;

int bm_vfprintf(bm_file *f, const char *fmt, va_list *ap);
int bm_vsnprintf(char *buf, size_t n, const char *fmt, va_list *ap);
int bm_vsscanf(const char *s, const char *fmt, va_list *ap);
int bm_open(const char *path, int flags);
int bm_fcntl(int fd, int cmd, int arg);

int bm_va_int(va_list *ap) { return va_arg(*ap, int); }
unsigned bm_va_uint(va_list *ap) { return va_arg(*ap, unsigned); }
long bm_va_long(va_list *ap) { return va_arg(*ap, long); }
unsigned long bm_va_ulong(va_list *ap) { return va_arg(*ap, unsigned long); }
long long bm_va_longlong(va_list *ap) { return va_arg(*ap, long long); }
unsigned long long bm_va_ulonglong(va_list *ap) { return va_arg(*ap, unsigned long long); }
double bm_va_double(va_list *ap) { return va_arg(*ap, double); }
double bm_va_ldouble(va_list *ap) { return (double)va_arg(*ap, long double); }
void *bm_va_ptr(va_list *ap) { return va_arg(*ap, void *); }

int vfprintf(bm_file *f, const char *fmt, va_list ap) {
    va_list c;
    va_copy(c, ap);
    int r = bm_vfprintf(f, fmt, &c);
    va_end(c);
    return r;
}
int fprintf(bm_file *f, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    int r = bm_vfprintf(f, fmt, &ap);
    va_end(ap);
    return r;
}
int vprintf(const char *fmt, va_list ap) { return vfprintf(stdout, fmt, ap); }
int printf(const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    int r = bm_vfprintf(stdout, fmt, &ap);
    va_end(ap);
    return r;
}
int vsnprintf(char *buf, size_t n, const char *fmt, va_list ap) {
    va_list c;
    va_copy(c, ap);
    int r = bm_vsnprintf(buf, n, fmt, &c);
    va_end(c);
    return r;
}
int snprintf(char *buf, size_t n, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    int r = bm_vsnprintf(buf, n, fmt, &ap);
    va_end(ap);
    return r;
}
int vsprintf(char *buf, const char *fmt, va_list ap) { return vsnprintf(buf, (size_t)-1 / 4, fmt, ap); }
int sprintf(char *buf, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    int r = bm_vsnprintf(buf, (size_t)-1 / 4, fmt, &ap);
    va_end(ap);
    return r;
}
int vsscanf(const char *s, const char *fmt, va_list ap) {
    va_list c;
    va_copy(c, ap);
    int r = bm_vsscanf(s, fmt, &c);
    va_end(c);
    return r;
}
int sscanf(const char *s, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    int r = bm_vsscanf(s, fmt, &ap);
    va_end(ap);
    return r;
}
int open(const char *path, int flags, ...) { return bm_open(path, flags); }
int fcntl(int fd, int cmd, ...) {
    va_list ap;
    va_start(ap, cmd);
    int arg = va_arg(ap, int);
    va_end(ap);
    return bm_fcntl(fd, cmd, arg);
}
