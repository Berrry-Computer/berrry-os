/* ClaudePlatform for macOS (and other POSIX hosts): poll() event loop over
 * stdin and nonblocking sockets, CommonCrypto + zlib, the real terminal.
 * The Mac harness of the bare-metal Claude host (main_posix.c); bare metal
 * fills the same table in hosts/baremetal/src/claude_platform.zig.
 * https:// with -DCLAUDE_POSIX_TLS: net_tls_posix.c (a thread per stream,
 * HTTPS_PROXY CONNECT tunnel) + posix_tls.zig (Zig std tls.Client, verified
 * roots: SSL_CERT_FILE, cacert.pem next to the binary, the system store).
 * Without it, plain http only.
 */
#include "claude_host.h"
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/resource.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/utsname.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>
#ifndef CLAUDE_POSIX_STD
#include <zlib.h>
#else
#include <sys/random.h>
/* posix_std.zig: Zig std crypto + flate for a static Linux build (Kindle) */
int claude_std_digest(const char *alg, const void *p, size_t n, uint8_t out[64]);
int claude_std_hmac(const char *alg, const void *k, size_t kl, const void *p, size_t n, uint8_t out[64]);
int claude_std_aes_ecb(int enc, const uint8_t *key, size_t kl, const uint8_t *in, uint8_t *out, size_t len);
int claude_std_pbkdf2(const char *alg, const void *pass, size_t pl, const void *salt, size_t sl, unsigned it, uint8_t *out, size_t ol);
int claude_std_zlib(int kind, const uint8_t *in, size_t len, uint8_t **outp, size_t *outn);
#endif
#ifdef CLAUDE_POSIX_TLS
int claude_tls_stream(const char *host, int port);   /* net_tls_posix.c */
#endif
#ifdef __APPLE__
#include <CommonCrypto/CommonCryptor.h>
#include <CommonCrypto/CommonDigest.h>
#include <CommonCrypto/CommonHMAC.h>
#include <CommonCrypto/CommonKeyDerivation.h>
#include <mach/mach.h>
#endif

#define MAX_SOCK 64
/* proc_posix.c: child processes in this poll loop */
#define PROC_FDS 256
void claude_proc_posix_install(ClaudePlatform *pf);
int claude_proc_posix_pollfds(struct pollfd *fds, int max);
void claude_proc_posix_dispatch(ClaudeHost *h, struct pollfd *fds, int n);
int claude_proc_posix_owns_stdin(void);
static struct { int sid, fd, connecting; } socks[MAX_SOCK];
static int stdin_on, stdin_eof;
static int winch_pipe[2] = {-1, -1};
static struct termios saved_tio;
static int raw_on;

static double now_ms(void) { struct timeval tv; gettimeofday(&tv, NULL); return tv.tv_sec * 1e3 + tv.tv_usec / 1e3; }
static double mono_ns(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1e9 + t.tv_nsec; }
#ifndef CLAUDE_POSIX_STD
static int rnd(void *p, size_t n) { arc4random_buf(p, n); return 0; }
#else
static int rnd(void *p, size_t n) {   /* musl: no arc4random */
    uint8_t *b = p;
    while (n) {
        ssize_t r = getrandom(b, n > 256 ? 256 : n, 0);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) break;
        b += r; n -= r;
    }
    if (!n) return 0;
    int fd = open("/dev/urandom", O_RDONLY);
    if (fd < 0) return -1;
    while (n) { ssize_t r = read(fd, b, n); if (r <= 0) { close(fd); return -1; } b += r; n -= r; }
    close(fd);
    return 0;
}
#endif

static long write_out(int fd, const void *p, size_t n) {
    size_t off = 0;
    while (off < n) {
        ssize_t w = write(fd, (const char *)p + off, n - off);
        if (w < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN) { struct pollfd q = {fd, POLLOUT, 0}; poll(&q, 1, 100); continue; }
            return off ? (long)off : -1;
        }
        off += w;
    }
    return (long)off;
}
static int is_tty(int fd) { return isatty(fd); }
static void term_size(int *c, int *r) {
    struct winsize ws;
    if (!ioctl(1, TIOCGWINSZ, &ws) && ws.ws_col && ws.ws_row) { *c = ws.ws_col; *r = ws.ws_row; }
}
static void restore_tty(void) { if (raw_on) tcsetattr(0, TCSADRAIN, &saved_tio); }
static void set_raw(int on) {
    static int saved;
    if (!saved) { tcgetattr(0, &saved_tio); saved = 1; atexit(restore_tty); }
    struct termios t = saved_tio; /* libuv UV_TTY_MODE_RAW */
    if (on) {
        t.c_iflag &= ~(BRKINT | ICRNL | INPCK | ISTRIP | IXON);
        t.c_oflag |= ONLCR;
        t.c_cflag |= CS8;
        t.c_lflag &= ~(ECHO | ICANON | IEXTEN | ISIG);
        t.c_cc[VMIN] = 1; t.c_cc[VTIME] = 0;
    }
    tcsetattr(0, TCSADRAIN, &t);
    raw_on = on;
}
static void stdin_start(ClaudeHost *h) { (void)h; stdin_on = 1; }
static long stdin_read(void *p, size_t n) {
    ssize_t r;
    /* Node's TTY stdin is O_NONBLOCK once it is flowing: Claude Code's exit
     * path drains it with readSync and stops on EAGAIN. */
    if (stdin_on && isatty(0)) {
        struct pollfd q = {0, POLLIN, 0};
        if (poll(&q, 1, 0) <= 0) return -1;
    }
    do r = read(0, p, n); while (r < 0 && errno == EINTR);
    return r;
}

static int slot_of(int sid) {
    for (int i = 0; i < MAX_SOCK; i++) if (socks[i].sid == sid && socks[i].fd > 0) return i;
    return -1;
}
static int net_connect(ClaudeHost *h, int sid, const char *host, int port, int tls) {
    int slot = -1;
    for (int i = 0; i < MAX_SOCK; i++) if (socks[i].fd <= 0) { slot = i; break; }
    if (slot < 0) return -1;
    if (tls) {
#ifdef CLAUDE_POSIX_TLS
        /* net_tls_posix.c: a thread runs proxy + TLS; we get one end of a
         * socketpair, and its first byte says connected ('K') or error ('E') */
        int fd = claude_tls_stream(host, port);
        if (fd < 0) return -1;
        fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK);
        socks[slot].sid = sid; socks[slot].fd = fd; socks[slot].connecting = 2;
#else
        claude_host_on_net(h, sid, CLAUDE_NET_ERROR, NULL, 0, "TLS is not available in this build (CLAUDE_POSIX_TLS)");
#endif
        return 0;
    }
    struct addrinfo hints = {0}, *res = NULL;
    hints.ai_socktype = SOCK_STREAM;
    char ps[8];
    snprintf(ps, sizeof ps, "%d", port);
    int r = getaddrinfo(host, ps, &hints, &res);
    if (r || !res) {
        claude_host_on_net(h, sid, CLAUDE_NET_ERROR, NULL, 0, "getaddrinfo: host not found");
        return 0;
    }
    int fd = socket(res->ai_family, SOCK_STREAM, 0);
    if (fd < 0) { freeaddrinfo(res); return -1; }
    int one = 1;
#ifdef SO_NOSIGPIPE
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
#endif
    fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK);
    r = connect(fd, res->ai_addr, res->ai_addrlen);
    freeaddrinfo(res);
    if (r && errno != EINPROGRESS) {
        close(fd);
        claude_host_on_net(h, sid, CLAUDE_NET_ERROR, NULL, 0, errno == ECONNREFUSED ? "connection refused" : strerror(errno));
        return 0;
    }
    socks[slot].sid = sid; socks[slot].fd = fd; socks[slot].connecting = 1;
    return 0;
}
static long net_write(int sid, const void *p, size_t n) {
    int i = slot_of(sid);
    if (i < 0) return -1;
    size_t off = 0;
    while (off < n) {
        ssize_t w = write(socks[i].fd, (const char *)p + off, n - off);
        if (w < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN) { struct pollfd q = {socks[i].fd, POLLOUT, 0}; poll(&q, 1, 1000); continue; }
            return -1;
        }
        off += w;
    }
    return (long)n;
}
static void net_close(int sid) {
    int i = slot_of(sid);
    if (i < 0) return;
    close(socks[i].fd);
    socks[i].fd = 0; socks[i].sid = 0;
}

static void on_winch(int sig) { (void)sig; if (winch_pipe[1] >= 0) { char c = 1; (void)!write(winch_pipe[1], &c, 1); } }

static void wait_events(ClaudeHost *h, double timeout_ms) {
    struct pollfd fds[MAX_SOCK + 2 + PROC_FDS];
    int map[MAX_SOCK + 2], n = 0;
    if (winch_pipe[0] >= 0) { fds[n] = (struct pollfd){winch_pipe[0], POLLIN, 0}; map[n++] = -2; }
    if (stdin_on && !stdin_eof && !claude_proc_posix_owns_stdin()) { fds[n] = (struct pollfd){0, POLLIN, 0}; map[n++] = -1; }
    for (int i = 0; i < MAX_SOCK; i++)
        if (socks[i].fd > 0) { fds[n] = (struct pollfd){socks[i].fd, socks[i].connecting == 1 ? POLLOUT : POLLIN, 0}; map[n++] = i; }
    int np = claude_proc_posix_pollfds(fds + n, PROC_FDS);
    int to = timeout_ms < 0 ? -1 : (int)(timeout_ms + 0.999);
    int r = poll(fds, n + np, to);
    if (r <= 0) return;
    claude_proc_posix_dispatch(h, fds + n, np);
    static uint8_t buf[65536];
    for (int k = 0; k < n; k++) {
        if (!fds[k].revents) continue;
        if (map[k] == -2) {
            char c[16];
            (void)!read(winch_pipe[0], c, sizeof c);
            claude_host_on_resize(h);
        } else if (map[k] == -1) {
            ssize_t m = read(0, buf, sizeof buf);
            if (m < 0 && (errno == EINTR || errno == EAGAIN)) continue;
            if (m <= 0) { stdin_eof = 1; claude_host_on_stdin(h, NULL, 0); }
            else claude_host_on_stdin(h, buf, m);
        } else {
            int i = map[k], sid = socks[i].sid;
            if (socks[i].connecting == 2) {   /* TLS thread status */
                char st[320];
                ssize_t m = read(socks[i].fd, st, 1);
                if (m < 0 && (errno == EINTR || errno == EAGAIN)) continue;
                if (m == 1 && st[0] == 'K') {
                    socks[i].connecting = 0;
                    claude_host_on_net(h, sid, CLAUDE_NET_CONNECTED, NULL, 0, NULL);
                    continue;
                }
                size_t l = 0;   /* 'E' + message, then EOF */
                if (m == 1 && st[0] == 'E') {
                    int fl = fcntl(socks[i].fd, F_GETFL);
                    fcntl(socks[i].fd, F_SETFL, fl & ~O_NONBLOCK);
                    for (ssize_t k; l < sizeof st - 1 && (k = read(socks[i].fd, st + l, sizeof st - 1 - l)) > 0;) l += k;
                }
                st[l] = 0;
                close(socks[i].fd); socks[i].fd = 0; socks[i].sid = 0;
                claude_host_on_net(h, sid, CLAUDE_NET_ERROR, NULL, 0, l ? st : "TLS connection failed");
                continue;
            }
            if (socks[i].connecting) {
                int err = 0;
                socklen_t el = sizeof err;
                getsockopt(socks[i].fd, SOL_SOCKET, SO_ERROR, &err, &el);
                if (err) {
                    close(socks[i].fd); socks[i].fd = 0; socks[i].sid = 0;
                    claude_host_on_net(h, sid, CLAUDE_NET_ERROR, NULL, 0, err == ECONNREFUSED ? "connection refused" : strerror(err));
                } else {
                    socks[i].connecting = 0;
                    claude_host_on_net(h, sid, CLAUDE_NET_CONNECTED, NULL, 0, NULL);
                }
                continue;
            }
            ssize_t m = read(socks[i].fd, buf, sizeof buf);
            if (m < 0 && (errno == EINTR || errno == EAGAIN)) continue;
            if (m <= 0) {
                close(socks[i].fd); socks[i].fd = 0; socks[i].sid = 0;
                if (m == 0) claude_host_on_net(h, sid, CLAUDE_NET_END, NULL, 0, NULL);
                else claude_host_on_net(h, sid, CLAUDE_NET_ERROR, NULL, 0, strerror(errno));
            } else claude_host_on_net(h, sid, CLAUDE_NET_DATA, buf, m, NULL);
        }
    }
}

/* ---------------------------------------------------------------- crypto */
#ifdef __APPLE__
static int digest(const char *a, const void *p, size_t n, uint8_t out[64]) {
    if (!strcmp(a, "sha256")) { CC_SHA256(p, (CC_LONG)n, out); return 32; }
    if (!strcmp(a, "sha1")) { CC_SHA1(p, (CC_LONG)n, out); return 20; }
    if (!strcmp(a, "sha512")) { CC_SHA512(p, (CC_LONG)n, out); return 64; }
    if (!strcmp(a, "sha384")) { CC_SHA384(p, (CC_LONG)n, out); return 48; }
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    if (!strcmp(a, "md5")) { CC_MD5(p, (CC_LONG)n, out); return 16; }
#pragma clang diagnostic pop
    return -1;
}
static int hmac(const char *a, const void *k, size_t kl, const void *p, size_t n, uint8_t out[64]) {
    CCHmacAlgorithm alg; int len;
    if (!strcmp(a, "sha256")) { alg = kCCHmacAlgSHA256; len = 32; }
    else if (!strcmp(a, "sha1")) { alg = kCCHmacAlgSHA1; len = 20; }
    else if (!strcmp(a, "sha512")) { alg = kCCHmacAlgSHA512; len = 64; }
    else if (!strcmp(a, "sha384")) { alg = kCCHmacAlgSHA384; len = 48; }
    else if (!strcmp(a, "md5")) { alg = kCCHmacAlgMD5; len = 16; }
    else return -1;
    CCHmac(alg, k, kl, p, n, out);
    return len;
}
static int aes_ecb(int enc, const uint8_t *key, size_t kl, const uint8_t *in, uint8_t *out, size_t len) {
    size_t moved = 0;
    return CCCrypt(enc ? kCCEncrypt : kCCDecrypt, kCCAlgorithmAES, kCCOptionECBMode, key, kl, NULL, in, len, out, len, &moved) == kCCSuccess && moved == len ? 0 : -1;
}
static int pbkdf2(const char *a, const void *pass, size_t pl, const void *salt, size_t sl, unsigned it, uint8_t *out, size_t ol) {
    CCPseudoRandomAlgorithm prf = !strcmp(a, "sha1") ? kCCPRFHmacAlgSHA1 : !strcmp(a, "sha256") ? kCCPRFHmacAlgSHA256 :
        !strcmp(a, "sha384") ? kCCPRFHmacAlgSHA384 : !strcmp(a, "sha512") ? kCCPRFHmacAlgSHA512 : 0;
    if (!prf) return -1;
    return CCKeyDerivationPBKDF(kCCPBKDF2, pass, pl, salt, sl, prf, it, out, ol) == kCCSuccess ? 0 : -1;
}
static double rss(void) {
    struct mach_task_basic_info info; mach_msg_type_number_t n = MACH_TASK_BASIC_INFO_COUNT;
    if (task_info(mach_task_self(), MACH_TASK_BASIC_INFO, (task_info_t)&info, &n) != KERN_SUCCESS) return 0;
    return (double)info.resident_size;
}
#endif

static double peak_rss(void) {
    struct rusage ru;
    if (getrusage(RUSAGE_SELF, &ru)) return 0;
#ifdef __APPLE__
    return (double)ru.ru_maxrss;          /* bytes */
#else
    return (double)ru.ru_maxrss * 1024;   /* KiB */
#endif
}
#ifdef __APPLE__
static int mem_split(double *anon, double *file) {
    task_vm_info_data_t vi; mach_msg_type_number_t n = TASK_VM_INFO_COUNT;
    if (task_info(mach_task_self(), TASK_VM_INFO, (task_info_t)&vi, &n) != KERN_SUCCESS) return -1;
    *anon = (double)vi.phys_footprint;
    *file = (double)vi.external;
    return 0;
}
#else
static double rss(void) {
    long pages = 0, res = 0;
    FILE *f = fopen("/proc/self/statm", "r");
    if (!f) return 0;
    if (fscanf(f, "%ld %ld", &pages, &res) != 2) res = 0;
    fclose(f);
    return (double)res * sysconf(_SC_PAGESIZE);
}
static int mem_split(double *anon, double *file) {
    FILE *f = fopen("/proc/self/status", "r");
    if (!f) return -1;
    char l[256]; int got = 0; long kb;
    while (fgets(l, sizeof l, f)) {
        if (sscanf(l, "RssAnon: %ld", &kb) == 1) { *anon = kb * 1024.0; got |= 1; }
        else if (sscanf(l, "RssFile: %ld", &kb) == 1) { *file = kb * 1024.0; got |= 2; }
    }
    fclose(f);
    return got == 3 ? 0 : -1;
}
#endif
static double cpu_ms(void) {
    struct rusage ru;
    if (getrusage(RUSAGE_SELF, &ru)) return 0;
    return (ru.ru_utime.tv_sec + ru.ru_stime.tv_sec) * 1e3 + (ru.ru_utime.tv_usec + ru.ru_stime.tv_usec) / 1e3;
}

#ifndef CLAUDE_POSIX_STD
/* zlib one-shot: 0 inflate 1 deflate 2 gunzip 3 gzip 4 inflateRaw 5 deflateRaw 6 unzip; no brotli */
static int zlib_run(int kind, const uint8_t *in, size_t len, uint8_t **outp, size_t *outn) {
    if (kind > 6) return Z_DATA_ERROR;
    z_stream z; memset(&z, 0, sizeof z);
    int wb = kind <= 1 ? 15 : kind <= 3 ? 31 : kind <= 5 ? -15 : 47;
    int def = kind == 1 || kind == 3 || kind == 5;
    int r = def ? deflateInit2(&z, Z_DEFAULT_COMPRESSION, Z_DEFLATED, wb, 8, Z_DEFAULT_STRATEGY) : inflateInit2(&z, wb);
    if (r != Z_OK) return r;
    size_t cap = len * 2 > 16384 ? len * 2 : 16384;
    uint8_t *out = malloc(cap);
    z.next_in = (Bytef *)in; z.avail_in = (uInt)len;
    for (;;) {
        if (z.total_out >= cap) { cap *= 2; out = realloc(out, cap); }
        z.next_out = out + z.total_out; z.avail_out = (uInt)(cap - z.total_out);
        r = def ? deflate(&z, Z_FINISH) : inflate(&z, Z_FINISH);
        if (r == Z_STREAM_END) break;
        if (r == Z_BUF_ERROR && z.avail_in == 0 && !def) { r = Z_DATA_ERROR; break; }
        if (r != Z_OK && r != Z_BUF_ERROR) break;
    }
    size_t n = z.total_out;
    if (def) deflateEnd(&z); else inflateEnd(&z);
    if (r != Z_STREAM_END) { free(out); return r; }
    *outp = out; *outn = n;
    return 0;
}
#else
#define zlib_run claude_std_zlib
#endif

static const void *map_file(const char *path, size_t *len) {
    int fd = open(path, O_RDONLY);
    if (fd < 0) return NULL;
    struct stat st;
    void *p = MAP_FAILED;
    if (fstat(fd, &st) == 0 && st.st_size > 0) p = mmap(NULL, st.st_size, PROT_READ, MAP_PRIVATE, fd, 0);
    close(fd);
    if (p == MAP_FAILED) return NULL;
    *len = st.st_size;
    return p;
}

static struct utsname uts;

const ClaudePlatform *claude_platform_posix(void) {
    static ClaudePlatform pf;
    if (pf.now_ms) return &pf;
    uname(&uts);
    if (pipe(winch_pipe) == 0) {
        fcntl(winch_pipe[0], F_SETFL, O_NONBLOCK);
        signal(SIGWINCH, on_winch);
    }
    signal(SIGPIPE, SIG_IGN);
    pf.now_ms = now_ms;
    pf.mono_ns = mono_ns;
    pf.random = rnd;
    pf.write_out = write_out;
    pf.isatty = is_tty;
    pf.term_size = term_size;
    pf.set_raw = set_raw;
    pf.stdin_start = stdin_start;
    pf.stdin_read = stdin_read;
    pf.net_connect = net_connect;
    pf.net_write = net_write;
    pf.net_close = net_close;
    pf.wait = wait_events;
    claude_proc_posix_install(&pf);
#ifdef __APPLE__
    pf.digest = digest;
    pf.hmac = hmac;
    pf.aes_ecb = aes_ecb;
    pf.pbkdf2 = pbkdf2;
    pf.rss = rss;
#else
    pf.rss = rss;
#endif
#ifdef CLAUDE_POSIX_STD
    pf.digest = claude_std_digest;
    pf.hmac = claude_std_hmac;
    pf.aes_ecb = claude_std_aes_ecb;
    pf.pbkdf2 = claude_std_pbkdf2;
#endif
    pf.zlib = zlib_run;
    pf.peak_rss = peak_rss;
    pf.cpu_ms = cpu_ms;
    pf.map_file = map_file;
    pf.mem_split = mem_split;
    /* Claude Code sees Linux (proc.platform defaults to linux in node.js) */
    pf.sysname = "Linux";
    pf.nodename = uts.nodename;
    pf.release = "6.0.0-berrry";
    pf.version = "#1 SMP";
    pf.machine = "x86_64";
    pf.cpus = 1;
    pf.totalmem = 512.0 * 1048576;
#ifdef __linux__
    {   long pg = sysconf(_SC_PHYS_PAGES);
        if (pg > 0) pf.totalmem = (double)pg * sysconf(_SC_PAGESIZE); }
#endif
    return &pf;
}
