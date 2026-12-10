/* https:// for the POSIX Claude host (platform_posix.c, -DCLAUDE_POSIX_TLS).
 *
 * Each TLS stream is a thread that owns the real socket: it connects (directly,
 * or through an http:// proxy from HTTPS_PROXY/ALL_PROXY with a CONNECT
 * tunnel, honoring NO_PROXY), runs the handshake (posix_tls.zig: Zig std
 * tls.Client, verified against SSL_CERT_FILE / cacert.pem next to the binary /
 * the system store) and then pumps plaintext between the TLS session and one
 * end of a socketpair. The event loop sees the other end as an ordinary
 * nonblocking stream socket.
 *
 * The first bytes the thread writes on the pair are a status: 'K' (connected,
 * plaintext follows) or 'E' + message (then EOF). The host closing its end
 * ends the thread; the server ending the stream (close_notify, or EOF without
 * it) shuts the pair, which the host sees as end of stream, so the HTTP
 * framing decides whether a response was complete.
 */
#include <errno.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>
#ifdef __APPLE__
#include <mach-o/dyld.h>
#endif

int claude_tls_load_roots(const char *exe_pem, char *err, size_t errcap);
void *claude_tls_connect(int fd, const char *host, char *err, size_t errcap);
size_t claude_tls_pending(void *s);
long claude_tls_read(void *s, void *buf, size_t cap);
int claude_tls_write(void *s, const void *p, size_t n);
void claude_tls_describe(void *s, char *out, size_t cap);
void claude_tls_free(void *s);

typedef struct { char host[256]; int port; int pair; } TlsJob;

static pthread_mutex_t roots_mu = PTHREAD_MUTEX_INITIALIZER;
static int roots_state; /* 0 not tried, 1 ok, -1 failed */
static char roots_err[256];

static int tls_debug(void) { const char *d = getenv("CLAUDE_TLS_DEBUG"); return d && *d && *d != '0'; }

static int load_roots(char *err, size_t cap) {
    pthread_mutex_lock(&roots_mu);
    if (!roots_state) {
        char exe[1024], pem[1100];
        const char *p = NULL;
        ssize_t n = -1;
#ifdef __APPLE__
        uint32_t sz = sizeof exe;
        char tmp[1024];
        if (!_NSGetExecutablePath(tmp, &sz) && realpath(tmp, exe)) n = (ssize_t)strlen(exe);
#else
        n = readlink("/proc/self/exe", exe, sizeof exe - 1);
#endif
        if (n > 0) {
            exe[n] = 0;
            char *slash = strrchr(exe, '/');
            if (slash) { *slash = 0; snprintf(pem, sizeof pem, "%s/cacert.pem", exe); if (!access(pem, R_OK)) p = pem; }
        }
        struct timeval t0, t1;
        gettimeofday(&t0, NULL);
        int r = claude_tls_load_roots(p, roots_err, sizeof roots_err);
        gettimeofday(&t1, NULL);
        roots_state = r > 0 ? 1 : -1;
        if (tls_debug())
            fprintf(stderr, "[tls] %d roots (%s) in %ld ms\n", r, getenv("SSL_CERT_FILE") ? getenv("SSL_CERT_FILE") : p ? p : "system",
                    (long)((t1.tv_sec - t0.tv_sec) * 1000 + (t1.tv_usec - t0.tv_usec) / 1000));
    }
    int ok = roots_state > 0;
    if (!ok) snprintf(err, cap, "%s", roots_err);
    pthread_mutex_unlock(&roots_mu);
    return ok;
}

static const char *env2(const char *a, const char *b) {
    const char *v = getenv(a);
    if (!v || !*v) v = getenv(b);
    return v && *v ? v : NULL;
}

/* NO_PROXY: comma/space list of hosts or domain suffixes (".x.com", "x.com"
 * both match sub.x.com), "*" = everything. Ports in entries are ignored. */
static int no_proxy_for(const char *host) {
    const char *np = env2("NO_PROXY", "no_proxy");
    if (!np) return 0;
    size_t hl = strlen(host);
    while (*np) {
        while (*np == ',' || *np == ' ') np++;
        const char *e = np;
        while (*e && *e != ',' && *e != ' ') e++;
        size_t l = e - np;
        const char *colon = memchr(np, ':', l);
        if (colon && !memchr(np, '[', l)) l = colon - np;
        if (l == 1 && *np == '*') return 1;
        const char *d = np;
        size_t dl = l;
        if (dl && *d == '.') { d++; dl--; }
        if (dl && hl >= dl && !strncasecmp(host + hl - dl, d, dl) && (hl == dl || host[hl - dl - 1] == '.')) return 1;
        np = e;
    }
    return 0;
}

static void b64(const char *in, size_t n, char *out) {
    static const char t[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    size_t i = 0, o = 0;
    for (; i + 2 < n; i += 3) {
        unsigned v = (unsigned char)in[i] << 16 | (unsigned char)in[i + 1] << 8 | (unsigned char)in[i + 2];
        out[o++] = t[v >> 18]; out[o++] = t[v >> 12 & 63]; out[o++] = t[v >> 6 & 63]; out[o++] = t[v & 63];
    }
    if (i < n) {
        unsigned v = (unsigned char)in[i] << 16 | (i + 1 < n ? (unsigned char)in[i + 1] << 8 : 0);
        out[o++] = t[v >> 18]; out[o++] = t[v >> 12 & 63];
        out[o++] = i + 1 < n ? t[v >> 6 & 63] : '=';
        out[o++] = '=';
    }
    out[o] = 0;
}

static int tcp_connect(const char *host, int port, char *err, size_t cap) {
    struct addrinfo hints = {0}, *res = NULL, *ai;
    hints.ai_socktype = SOCK_STREAM;
    char ps[8];
    snprintf(ps, sizeof ps, "%d", port);
    int r = getaddrinfo(host, ps, &hints, &res);
    if (r || !res) { snprintf(err, cap, "getaddrinfo: host not found (%s)", host); return -1; }
    int fd = -1, e = 0;
    for (ai = res; ai; ai = ai->ai_next) {
        fd = socket(ai->ai_family, SOCK_STREAM, 0);
        if (fd < 0) { e = errno; continue; }
        int one = 1;
#ifdef SO_NOSIGPIPE
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
#endif
        setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
        /* a stalled peer can't park the thread forever: reads only happen
         * after poll() said readable, or mid-record */
        struct timeval tv = {120, 0};
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof tv);
        if (!connect(fd, ai->ai_addr, ai->ai_addrlen)) break;
        e = errno;
        close(fd); fd = -1;
    }
    freeaddrinfo(res);
    if (fd < 0) snprintf(err, cap, "%s", e == ECONNREFUSED ? "connection refused" : strerror(e));
    return fd;
}

static int send_all(int fd, const void *p, size_t n) {
    size_t off = 0;
    while (off < n) {
#ifdef MSG_NOSIGNAL
        ssize_t w = send(fd, (const char *)p + off, n - off, MSG_NOSIGNAL);
#else
        ssize_t w = send(fd, (const char *)p + off, n - off, 0);
#endif
        if (w < 0) { if (errno == EINTR) continue; return -1; }
        off += w;
    }
    return 0;
}

/* The proxy URL from the environment (http://[user:pass@]host[:port]), or
 * 0 for a direct connection; -1 = a proxy we can't use. */
static int proxy_for(const char *host, char *ph, size_t phcap, int *pport, char *auth, size_t acap, char *err, size_t cap) {
    const char *u = env2("HTTPS_PROXY", "https_proxy");
    if (!u) u = env2("ALL_PROXY", "all_proxy");
    if (!u || no_proxy_for(host)) return 0;
    const char *p = u;
    if (strstr(p, "://")) {
        if (strncasecmp(p, "http://", 7)) { snprintf(err, cap, "unsupported proxy scheme in %.100s (http:// only)", u); return -1; }
        p += 7;
    }
    const char *end = p + strcspn(p, "/?#");
    auth[0] = 0;
    const char *at = NULL;
    for (const char *q = p; q < end; q++) if (*q == '@') at = q;
    if (at) {
        char ui[256], dec[256];
        size_t l = at - p < (long)sizeof ui - 1 ? (size_t)(at - p) : sizeof ui - 1;
        memcpy(ui, p, l); ui[l] = 0;
        size_t o = 0;   /* %-decode user:pass */
        for (size_t i = 0; ui[i] && o < sizeof dec - 1; i++) {
            if (ui[i] == '%' && ui[i + 1] && ui[i + 2]) { char hx[3] = {ui[i + 1], ui[i + 2], 0}; dec[o++] = (char)strtol(hx, NULL, 16); i += 2; }
            else dec[o++] = ui[i];
        }
        dec[o] = 0;
        if (acap > 4 * o / 3 + 4) b64(dec, o, auth);
        p = at + 1;
    }
    *pport = 80;
    const char *hs = p, *he;
    if (*p == '[') { hs = p + 1; he = memchr(hs, ']', end - hs); if (!he) he = end; p = he + 1; }
    else { he = memchr(p, ':', end - p); if (!he) he = end; p = he; }
    if (p < end && *p == ':') *pport = atoi(p + 1);
    size_t hl = he - hs < (long)phcap - 1 ? (size_t)(he - hs) : phcap - 1;
    memcpy(ph, hs, hl); ph[hl] = 0;
    if (!hl || *pport <= 0) { snprintf(err, cap, "bad proxy URL %.100s", u); return -1; }
    return 1;
}

static int open_tunnel(const char *host, int port, char *err, size_t cap) {
    char ph[256], auth[512];
    int pport;
    int via = proxy_for(host, ph, sizeof ph, &pport, auth, sizeof auth, err, cap);
    if (via < 0) return -1;
    if (!via) return tcp_connect(host, port, err, cap);
    int fd = tcp_connect(ph, pport, err, cap);
    if (fd < 0) {
        char m[200];
        snprintf(m, sizeof m, "%s", err);
        snprintf(err, cap, "proxy %s:%d: %s", ph, pport, m);
        return -1;
    }
    char req[1024];
    const char *br = strchr(host, ':') ? "[" : "", *bl = strchr(host, ':') ? "]" : "";
    int n = snprintf(req, sizeof req, "CONNECT %s%s%s:%d HTTP/1.1\r\nHost: %s%s%s:%d\r\n%s%s%s\r\n",
                     br, host, bl, port, br, host, bl, port,
                     auth[0] ? "Proxy-Authorization: Basic " : "", auth, auth[0] ? "\r\n" : "");
    if (send_all(fd, req, n)) { snprintf(err, cap, "proxy %s:%d: %s", ph, pport, strerror(errno)); close(fd); return -1; }
    /* read the reply head byte by byte: nothing past \r\n\r\n may be eaten
     * (the TLS ServerHello follows only after our ClientHello, but still) */
    char head[2048];
    size_t hl = 0;
    while (hl < sizeof head - 1) {
        ssize_t r = recv(fd, head + hl, 1, 0);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) { snprintf(err, cap, "proxy %s:%d closed the CONNECT", ph, pport); close(fd); return -1; }
        hl++;
        if (hl >= 4 && !memcmp(head + hl - 4, "\r\n\r\n", 4)) break;
    }
    head[hl] = 0;
    int code = 0;
    if (sscanf(head, "HTTP/%*s %d", &code) != 1 || code / 100 != 2) {
        char *eol = strpbrk(head, "\r\n");
        if (eol) *eol = 0;
        snprintf(err, cap, "proxy CONNECT %s:%d refused: %.120s", host, port, head);
        close(fd);
        return -1;
    }
    return fd;
}

static void fail(int pair, const char *msg) {
    char b[320];
    int n = snprintf(b, sizeof b, "E%s", msg);
    send_all(pair, b, n > (int)sizeof b - 1 ? sizeof b - 1 : (size_t)n);
}

static void *tls_thread(void *arg) {
    TlsJob *j = arg;
    char err[256] = "";
    int pair = j->pair, s = -1;
    void *t = NULL;
    unsigned char *io = malloc(16384);
    if (!io) { fail(pair, "out of memory"); goto out; }
    if (!load_roots(err, sizeof err)) { fail(pair, err); goto out; }
    s = open_tunnel(j->host, j->port, err, sizeof err);
    if (s < 0) { fail(pair, err); goto out; }
    t = claude_tls_connect(s, j->host, err, sizeof err);
    if (!t) { fail(pair, err); goto out; }
    if (tls_debug()) {
        char d[96];
        claude_tls_describe(t, d, sizeof d);
        fprintf(stderr, "[tls] %s:%d %s\n", j->host, j->port, d);
    }
    if (send_all(pair, "K", 1)) goto out;
    for (;;) {
        int net_ready = claude_tls_pending(t) > 0, host_ready = 0;
        if (!net_ready) {
            struct pollfd q[2] = {{s, POLLIN, 0}, {pair, POLLIN, 0}};
            int r = poll(q, 2, -1);
            if (r < 0) { if (errno == EINTR) continue; break; }
            net_ready = q[0].revents != 0;
            host_ready = q[1].revents != 0;
        }
        if (net_ready) {
            long n = claude_tls_read(t, io, 16384);
            if (n <= 0) break;
            if (send_all(pair, io, n)) break;
        }
        if (host_ready) {
            ssize_t n = recv(pair, io, 16384, 0);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) break;   /* the host closed its end */
            if (claude_tls_write(t, io, n)) break;
        }
    }
out:
    if (t) claude_tls_free(t);
    if (s >= 0) close(s);
    shutdown(pair, SHUT_RDWR);
    close(pair);
    free(io);
    free(j);
    return NULL;
}

/* Start a TLS stream to host:port. Returns the host's end of the pair
 * (blocking; the caller makes it nonblocking), -1 if no thread could start. */
int claude_tls_stream(const char *host, int port) {
    int sv[2];
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv)) return -1;
    int one = 1;
#ifdef SO_NOSIGPIPE
    setsockopt(sv[0], SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
    setsockopt(sv[1], SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
#endif
    (void)one;
    TlsJob *j = calloc(1, sizeof *j);
    if (!j) { close(sv[0]); close(sv[1]); return -1; }
    snprintf(j->host, sizeof j->host, "%s", host);
    j->port = port;
    j->pair = sv[1];
    pthread_attr_t a;
    pthread_attr_init(&a);
    /* tls.Client.init keeps two 16 KiB records and the certificate chain
     * work on its stack: musl's default 128 KiB is not enough */
    pthread_attr_setstacksize(&a, 512 * 1024);
    pthread_attr_setdetachstate(&a, PTHREAD_CREATE_DETACHED);
    pthread_t th;
    int r = pthread_create(&th, &a, tls_thread, j);
    pthread_attr_destroy(&a);
    if (r) { free(j); close(sv[0]); close(sv[1]); return -1; }
    return sv[0];
}
