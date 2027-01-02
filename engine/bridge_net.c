/* engine/bridge_net.c -- the control protocol over TCP.
 *
 * One port, two protocols, told apart by the first byte a client sends:
 *
 *   '{'   BCP, the Berrry Control Protocol (engine/bcp.c,
 *         docs/control-protocol.md): the connection is handed to bcp.c,
 *         whose first request must be {"method":"auth","params":{"token"}}.
 *   POST  the old HTTP form, kept for one release (vibe-data before BCP):
 *           POST /query  Authorization: Bearer <token>
 *           {"reqId", "provider", "method", "args"}
 *           -> 200 {"reqId", "ok", "data", "error", "ts"}   (Connection: close)
 *
 * OFF unless a host starts it and the configuration names a port:
 * BERRRY_BRIDGE_PORT=N (Android maps setprop debug.vibe.bridge_port N onto
 * it), or, where the host allows it, a <conf>/bridge.conf ("port=N" lines).
 * BERRRY_BRIDGE_BIND / bind=: local (127.0.0.1, the default), lan (0.0.0.0:
 * every interface, said loudly on start) or an IPv4 address.
 *
 * bridge.conf may also carry "token=<64 hex>": the bridge then uses that
 * token instead of minting one. It is how a paired Mac that cannot read the
 * app's private storage (an iPad over Wi-Fi: devicectl writes Documents/data
 * but does not see Library/) chooses the token it will present; whoever can
 * write bridge.conf can already turn the bridge on.
 *
 * Otherwise every start mints a 256-bit token from /dev/urandom and writes
 * {port, bind, token} to <info>/bridge.json (0600, removed on stop); hosts
 * point <info> at private storage (Android files/, iOS Library/). It is
 * logged nowhere. An HTTP request without the right token (constant-time
 * compare) gets 401 before its body is read; one whose Host is a DNS name
 * other than localhost gets 403 (a page in a browser on this device or LAN
 * cannot get here by DNS rebinding). Requests are capped (8 KB of headers,
 * 1 MB body, 5 s to arrive, 4 connections, 60 s for the reply).
 *
 * Threads: one listener + one thread per connection; none of them runs JS.
 * A connection queues its body and waits; the host's JS thread drains the
 * queue (berrry_bridge_net_drain, from its tick), dispatches each query as
 * "claude_query" with q._net = <id>, and the bridge service answers through
 * __bridgeReply(id, json), which hands the reply back to the waiting
 * connection. Ids only grow, so a reply for a connection that already gave
 * up (or a context from before a hot reload) matches nothing. */
#include "engine.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

#define BRIDGE_MAX_CONN 4
#define BRIDGE_MAX_HEADER 8192
#define BRIDGE_MAX_BODY (1024 * 1024)
#define BRIDGE_READ_MS 5000
#define BRIDGE_WRITE_MS 10000
#define BRIDGE_REPLY_MS 60000
#define BRIDGE_TOKEN_BYTES 32

enum { SLOT_FREE, SLOT_RUNNING, SLOT_EXITED };
enum { Q_NONE, Q_QUEUED, Q_TAKEN, Q_DONE };

typedef struct BridgeConn {
    int state;              /* SLOT_*: the thread */
    pthread_t thread;
    int fd;
    int local;              /* a 127.0.0.0/8 peer on a loopback-only listener */
    /* The query, guarded by g_lock. */
    int q;                  /* Q_* */
    unsigned id;
    char *body;
    size_t body_len;
    char *reply;
    size_t reply_len;
} BridgeConn;

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_cond = PTHREAD_COND_INITIALIZER;
static pthread_once_t g_cond_once = PTHREAD_ONCE_INIT;
static BridgeConn g_conn[BRIDGE_MAX_CONN];
static pthread_t g_listener;
static int g_running;
static volatile int g_stop;
static int g_listen_fd = -1;
static int g_stop_pipe[2] = { -1, -1 };   /* readable once stopping */
static unsigned g_next_id = 1;
static char g_token[BRIDGE_TOKEN_BYTES * 2 + 1];
static char *g_info_path;
static int g_port;
static char g_bind[64];

/* Reply waits time out on the monotonic clock: on CLOCK_REALTIME (the
 * condvar default) a wall-clock step back (NTP, the user setting the time)
 * would hold a connection until the wall time caught up. Darwin has no
 * pthread_condattr_setclock; it waits a relative interval instead. */
static long long real_monotonic_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000LL + ts.tv_nsec / 1000000LL;
}

static void cond_init(void) {
#if !defined(__APPLE__)
    pthread_condattr_t attr;
    if (pthread_condattr_init(&attr) == 0) {
        if (pthread_condattr_setclock(&attr, CLOCK_MONOTONIC) == 0) {
            pthread_cond_destroy(&g_cond);
            pthread_cond_init(&g_cond, &attr);
        }
        pthread_condattr_destroy(&attr);
    }
#endif
}

/* Wait on g_cond (g_lock held) until woken or real_monotonic_ms() reaches
 * deadline_ms. ETIMEDOUT once the deadline has passed. */
static int cond_wait_until(long long deadline_ms) {
    long long left = deadline_ms - real_monotonic_ms();
    if (left <= 0) return ETIMEDOUT;
#if defined(__APPLE__)
    struct timespec rel = { (time_t)(left / 1000), (long)(left % 1000) * 1000000L };
    return pthread_cond_timedwait_relative_np(&g_cond, &g_lock, &rel);
#else
    struct timespec until;
    clock_gettime(CLOCK_MONOTONIC, &until);
    until.tv_sec += (time_t)(left / 1000);
    until.tv_nsec += (long)(left % 1000) * 1000000L;
    if (until.tv_nsec >= 1000000000L) { until.tv_sec++; until.tv_nsec -= 1000000000L; }
    return pthread_cond_timedwait(&g_cond, &g_lock, &until);
#endif
}

static void set_nonblock(int fd) {
    int fl = fcntl(fd, F_GETFL, 0);
    if (fl >= 0) fcntl(fd, F_SETFL, fl | O_NONBLOCK);
}
static void set_cloexec(int fd) {
    int fl = fcntl(fd, F_GETFD, 0);
    if (fl >= 0) fcntl(fd, F_SETFD, fl | FD_CLOEXEC);
}

static int ct_token_eq(const char *got, size_t len) {
    /* Constant-time in the token: always 64 rounds, length folded in. The
     * accumulator is volatile so the compiler cannot turn the loop into an
     * early exit. */
    size_t want = strlen(g_token);
    volatile unsigned diff = (unsigned)(len ^ want);
    for (size_t i = 0; i < want; i++) {
        unsigned char c = len ? (unsigned char)got[i % len] : 0;
        diff |= (unsigned)(c ^ (unsigned char)g_token[i]);
    }
    return diff == 0 && want > 0;
}

/* BCP's "auth" (bcp.c) checks the same token. */
int berrry_bridge_net_token_ok(const char *got, size_t len) {
    return g_running && got && ct_token_eq(got, len);
}

/* ---- config ------------------------------------------------------------ */

static int parse_port(const char *s) {
    if (!s || !*s) return 0;
    char *end = NULL;
    long v = strtol(s, &end, 10);
    while (end && (*end == ' ' || *end == '\t' || *end == '\r' || *end == '\n')) end++;
    if (!end || *end || v <= 0 || v > 65535) return 0;
    return (int)v;
}

static char g_conf_token[BRIDGE_TOKEN_BYTES * 2 + 1];

/* A conf token is exactly the minted form: 64 lowercase hex digits. */
static int conf_token_ok(const char *v) {
    size_t n = strlen(v);
    if (n != BRIDGE_TOKEN_BYTES * 2) return 0;
    for (size_t i = 0; i < n; i++)
        if (!((v[i] >= '0' && v[i] <= '9') || (v[i] >= 'a' && v[i] <= 'f'))) return 0;
    return 1;
}

static void read_conf(const char *data_dir, int *port, char *bind, size_t bind_len) {
    char *path = join_path(data_dir, "bridge.conf");
    size_t len = 0;
    char *text = read_file(path, &len);
    free(path);
    if (!text) return;
    for (char *line = text; line && *line; ) {
        char *nl = strchr(line, '\n');
        if (nl) *nl = '\0';
        while (*line == ' ' || *line == '\t') line++;
        char *eq = strchr(line, '=');
        if (*line != '#' && eq) {
            *eq = '\0';
            char *val = eq + 1;
            size_t vl = strlen(val);
            while (vl && (val[vl - 1] == '\r' || val[vl - 1] == ' ')) val[--vl] = '\0';
            if (strcmp(line, "port") == 0) *port = parse_port(val);
            else if (strcmp(line, "bind") == 0) snprintf(bind, bind_len, "%s", val);
            else if (strcmp(line, "token") == 0) {
                if (conf_token_ok(val)) snprintf(g_conf_token, sizeof(g_conf_token), "%s", val);
                else fprintf(stderr, "bridge: ignoring bridge.conf token (want %d hex digits)\n", BRIDGE_TOKEN_BYTES * 2);
            }
        }
        line = nl ? nl + 1 : NULL;
    }
    free(text);
}

/* Loopback unless the configuration asks for the LAN by name. (When the
 * Normal/Dev modes land, "lan" is honoured in Dev mode only.) */
static int resolve_bind(const char *name, struct in_addr *out) {
    if (name && (strcmp(name, "lan") == 0 || strcmp(name, "any") == 0)) {
        out->s_addr = htonl(INADDR_ANY);
        return 0;
    }
    if (!name || !*name || strcmp(name, "local") == 0 || strcmp(name, "loopback") == 0) {
        out->s_addr = htonl(INADDR_LOOPBACK);
        return 0;
    }
    return inet_pton(AF_INET, name, out) == 1 ? 0 : -1;
}

static int make_token(void) {
    unsigned char raw[BRIDGE_TOKEN_BYTES];
    int fd = open("/dev/urandom", O_RDONLY);
    if (fd < 0) return -1;
    size_t got = 0;
    while (got < sizeof(raw)) {
        ssize_t n = read(fd, raw + got, sizeof(raw) - got);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) break;
        got += (size_t)n;
    }
    close(fd);
    if (got != sizeof(raw)) return -1;
    static const char hex[] = "0123456789abcdef";
    for (size_t i = 0; i < sizeof(raw); i++) {
        g_token[i * 2] = hex[raw[i] >> 4];
        g_token[i * 2 + 1] = hex[raw[i] & 15];
    }
    g_token[sizeof(raw) * 2] = '\0';
    memset(raw, 0, sizeof(raw));
    return 0;
}

static int write_info(void) {
    char json[256];
    int n = snprintf(json, sizeof(json),
                     "{\"port\":%d,\"bind\":\"%s\",\"token\":\"%s\",\"pid\":%d}\n",
                     g_port, g_bind, g_token, (int)getpid());
    char *tmp = (char *)malloc(strlen(g_info_path) + 8);
    if (!tmp) return -1;
    sprintf(tmp, "%s.tmp", g_info_path);
    unlink(tmp);
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, 0600);
    int ok = fd >= 0 && write(fd, json, (size_t)n) == n;
    if (fd >= 0) close(fd);
    ok = ok && rename(tmp, g_info_path) == 0;
    if (!ok) unlink(tmp);
    free(tmp);
    return ok ? 0 : -1;
}

/* ---- one connection ------------------------------------------------------ */

static ssize_t send_all(int fd, const char *p, size_t n) {
    long long deadline = monotonic_ms() + BRIDGE_WRITE_MS;
    size_t done = 0;
    while (done < n) {
#ifdef MSG_NOSIGNAL
        ssize_t w = send(fd, p + done, n - done, MSG_NOSIGNAL);
#else
        ssize_t w = send(fd, p + done, n - done, 0);
#endif
        if (w > 0) { done += (size_t)w; continue; }
        if (w < 0 && errno == EINTR) continue;
        if (w < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            long long left = deadline - monotonic_ms();
            if (left <= 0 || g_stop) return -1;
            struct pollfd p2 = { fd, POLLOUT, 0 };
            poll(&p2, 1, left > 200 ? 200 : (int)left);
            continue;
        }
        return -1;
    }
    return (ssize_t)done;
}

static void respond(int fd, int status, const char *reason, const char *body, size_t len) {
    char head[256];
    int n = snprintf(head, sizeof(head),
                     "HTTP/1.1 %d %s\r\nContent-Type: application/json\r\n"
                     "Content-Length: %zu\r\nConnection: close\r\n\r\n",
                     status, reason, len);
    if (send_all(fd, head, (size_t)n) == n && len) send_all(fd, body, len);
}

static void respond_error(int fd, int status, const char *reason, const char *msg) {
    char body[256];
    int n = snprintf(body, sizeof(body), "{\"reqId\":null,\"ok\":false,\"data\":null,\"error\":\"%s\"}", msg);
    respond(fd, status, reason, body, (size_t)n);
}

/* The same reply in one non-blocking send, for the listener thread: it must
 * never wait on a client (send_all can for BRIDGE_WRITE_MS), or accept and
 * reaping stall. What does not fit in the socket buffer is dropped. */
static void respond_error_once(int fd, int status, const char *reason, const char *msg) {
    char out[512];
    char body[256];
    int bn = snprintf(body, sizeof(body), "{\"reqId\":null,\"ok\":false,\"data\":null,\"error\":\"%s\"}", msg);
    int n = snprintf(out, sizeof(out),
                     "HTTP/1.1 %d %s\r\nContent-Type: application/json\r\n"
                     "Content-Length: %d\r\nConnection: close\r\n\r\n%s",
                     status, reason, bn, body);
    if (n <= 0 || n >= (int)sizeof(out)) return;
    int flags = MSG_DONTWAIT;
#ifdef MSG_NOSIGNAL
    flags |= MSG_NOSIGNAL;
#endif
    ssize_t w = send(fd, out, (size_t)n, flags);
    (void)w;
}

/* Read into buf until `want` bytes are there (or, want == 0, until the end of
 * the headers). Returns bytes held, -1 on error/EOF, -2 on timeout, -3 when
 * buf is full first. */
static long read_until(int fd, char *buf, size_t cap, size_t have, size_t want,
                       long long deadline, size_t *header_end) {
    for (;;) {
        if (want == 0 && have >= 4) {
            for (size_t i = 0; i + 3 < have; i++) {
                if (buf[i] == '\r' && buf[i + 1] == '\n' && buf[i + 2] == '\r' && buf[i + 3] == '\n') {
                    *header_end = i + 4;
                    return (long)have;
                }
            }
        }
        if (want && have >= want) return (long)have;
        if (have >= cap) return -3;
        long long left = deadline - monotonic_ms();
        if (left <= 0) return -2;
        struct pollfd pf[2] = { { fd, POLLIN, 0 }, { g_stop_pipe[0], POLLIN, 0 } };
        int pr = poll(pf, 2, (int)left);
        if (pr < 0 && errno == EINTR) continue;
        if (pr < 0 || (pf[1].revents & POLLIN)) return -1;
        if (pr == 0) return -2;
        ssize_t n = recv(fd, buf + have, cap - have, 0);
        if (n < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)) continue;
        if (n <= 0) return -1;
        have += (size_t)n;
    }
}

/* Case-insensitive header lookup in [buf, end): value start + length. */
static const char *header(const char *buf, size_t end, const char *name, size_t *vlen) {
    size_t nl = strlen(name);
    const char *p = memchr(buf, '\n', end);
    while (p && (size_t)(p - buf) + 1 < end) {
        const char *line = p + 1;
        const char *eol = memchr(line, '\n', end - (size_t)(line - buf));
        if (!eol) break;
        if ((size_t)(eol - line) > nl && strncasecmp(line, name, nl) == 0 && line[nl] == ':') {
            const char *v = line + nl + 1;
            while (v < eol && (*v == ' ' || *v == '\t')) v++;
            const char *ve = eol;
            while (ve > v && (ve[-1] == '\r' || ve[-1] == ' ' || ve[-1] == '\t')) ve--;
            *vlen = (size_t)(ve - v);
            return v;
        }
        p = eol;
    }
    return NULL;
}

static void wake_js(void) { berrry_bridge_wake(); }

/* Host: an IP literal (v4 or [v6]) or localhost, with an optional port. A
 * DNS name is how a web page would reach us after rebinding its own name to
 * this address; no legitimate client sends one. */
static int host_ok(const char *v, size_t n) {
    if (!v || !n || n > 255) return 0;
    char h[256];
    memcpy(h, v, n);
    h[n] = '\0';
    char *colon = NULL;
    if (h[0] == '[') {
        char *rb = strchr(h, ']');
        if (!rb) return 0;
        if (rb[1] == ':') colon = rb + 1;
        else if (rb[1]) return 0;
        *rb = '\0';
        struct in6_addr a6;
        if (inet_pton(AF_INET6, h + 1, &a6) != 1) return 0;
    } else {
        colon = strchr(h, ':');
        if (colon) *colon = '\0';
        struct in_addr a4;
        if (strcasecmp(h, "localhost") != 0 && inet_pton(AF_INET, h, &a4) != 1) return 0;
    }
    if (colon) {
        const char *p = colon + 1;
        if (!*p) return 0;
        for (; *p; p++) if (*p < '0' || *p > '9') return 0;
    }
    return 1;
}

/* BCP or HTTP? Peek at the first byte; '{' hands the connection to bcp.c.
 * 1: handed over (the fd is bcp.c's now), 0: HTTP, -1: nothing arrived. */
static int sniff_bcp(BridgeConn *c, long long deadline) {
    for (;;) {
        long long left = deadline - monotonic_ms();
        if (left <= 0) return -1;
        struct pollfd pf[2] = { { c->fd, POLLIN, 0 }, { g_stop_pipe[0], POLLIN, 0 } };
        int pr = poll(pf, 2, (int)left);
        if (pr < 0 && errno == EINTR) continue;
        if (pr <= 0 || (pf[1].revents & POLLIN)) return -1;
        char b = 0;
        ssize_t n = recv(c->fd, &b, 1, MSG_PEEK);
        if (n < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)) continue;
        if (n <= 0) return -1;
        if (b != '{') return 0;
        if (berrry_bcp_adopt(c->fd, c->local) != 0) return -1;
        c->fd = -1;
        return 1;
    }
}

static void serve(BridgeConn *c) {
    long long deadline = monotonic_ms() + BRIDGE_READ_MS;
    if (sniff_bcp(c, deadline) != 0) return;
    int fd = c->fd;
    char *head = (char *)malloc(BRIDGE_MAX_HEADER);
    if (!head) return;
    size_t hend = 0;
    long have = read_until(fd, head, BRIDGE_MAX_HEADER, 0, 0, deadline, &hend);
    if (have < 0) {
        if (have == -2) respond_error(fd, 408, "Request Timeout", "request timeout");
        else if (have == -3) respond_error(fd, 431, "Request Header Fields Too Large", "headers over 8 KB");
        free(head);
        return;
    }
    /* Request line. */
    if (!(hend > 12 && strncmp(head, "POST /query ", 12) == 0)) {
        int is_post = strncmp(head, "POST ", 5) == 0;
        if (is_post) respond_error(fd, 404, "Not Found", "POST /query");
        else respond_error(fd, 405, "Method Not Allowed", "POST /query");
        free(head);
        return;
    }
    /* Auth before the body: a client without the token never gets a buffer. */
    size_t tl = 0;
    const char *tok = header(head, hend, "Authorization", &tl);
    if (tok && tl > 7 && strncasecmp(tok, "Bearer ", 7) == 0) { tok += 7; tl -= 7; }
    else tok = header(head, hend, "X-Berrry-Token", &tl);
    if (!tok || !ct_token_eq(tok, tl)) {
        respond_error(fd, 401, "Unauthorized", "bad or missing token");
        free(head);
        return;
    }
    size_t hl = 0;
    const char *hv = header(head, hend, "Host", &hl);
    if (hv && !host_ok(hv, hl)) {
        respond_error(fd, 403, "Forbidden", "Host must be an IP address or localhost");
        free(head);
        return;
    }
    size_t cl_len = 0;
    const char *cl = header(head, hend, "Content-Length", &cl_len);
    if (!cl) { respond_error(fd, 411, "Length Required", "Content-Length required"); free(head); return; }
    char num[24];
    if (cl_len == 0 || cl_len >= sizeof(num)) { respond_error(fd, 400, "Bad Request", "bad Content-Length"); free(head); return; }
    memcpy(num, cl, cl_len);
    num[cl_len] = '\0';
    /* Digits only: strtoull would take "12abc" as 12, " 12" or "+12" too. */
    for (size_t i = 0; i < cl_len; i++) {
        if (num[i] < '0' || num[i] > '9') { respond_error(fd, 400, "Bad Request", "bad Content-Length"); free(head); return; }
    }
    char *end = NULL;
    unsigned long long body_len = strtoull(num, &end, 10);
    if (!end || *end) { respond_error(fd, 400, "Bad Request", "bad Content-Length"); free(head); return; }
    if (body_len > BRIDGE_MAX_BODY) { respond_error(fd, 413, "Payload Too Large", "body over 1 MB"); free(head); return; }
    if (body_len == 0) { respond_error(fd, 400, "Bad Request", "empty body"); free(head); return; }
    char *body = (char *)malloc((size_t)body_len + 1);
    if (!body) { free(head); return; }
    size_t pre = (size_t)have - hend;
    if (pre > body_len) pre = (size_t)body_len;
    memcpy(body, head + hend, pre);
    free(head);
    size_t unused = 0;
    long got = read_until(fd, body, (size_t)body_len, pre, (size_t)body_len, deadline, &unused);
    if (got < 0) {
        if (got == -2) respond_error(fd, 408, "Request Timeout", "request timeout");
        free(body);
        return;
    }
    body[body_len] = '\0';

    /* Queue it for the JS thread and wait for its reply. */
    pthread_mutex_lock(&g_lock);
    c->id = g_next_id++;
    if (g_next_id == 0) g_next_id = 1;
    c->body = body;
    c->body_len = (size_t)body_len;
    c->reply = NULL;
    c->q = Q_QUEUED;
    pthread_mutex_unlock(&g_lock);
    wake_js();

    long long until = real_monotonic_ms() + BRIDGE_REPLY_MS;
    pthread_mutex_lock(&g_lock);
    while (c->q != Q_DONE && !g_stop) {
        if (cond_wait_until(until) == ETIMEDOUT) break;
    }
    char *reply = c->q == Q_DONE ? c->reply : NULL;
    size_t reply_len = c->reply_len;
    char *left = c->body;   /* still queued: the JS thread never took it */
    c->q = Q_NONE;
    c->reply = NULL;
    c->body = NULL;
    pthread_mutex_unlock(&g_lock);
    free(left);
    if (reply) respond(fd, 200, "OK", reply, reply_len);
    else if (g_stop) respond_error(fd, 503, "Service Unavailable", "bridge stopping");
    else respond_error(fd, 504, "Gateway Timeout", "no reply from the app");
    free(reply);
}

static void *conn_main(void *arg) {
    BridgeConn *c = (BridgeConn *)arg;
    serve(c);
    if (c->fd >= 0) {   /* -1: handed over to bcp.c */
        shutdown(c->fd, SHUT_RDWR);
        close(c->fd);
    }
    pthread_mutex_lock(&g_lock);
    c->fd = -1;
    c->state = SLOT_EXITED;
    pthread_mutex_unlock(&g_lock);
    return NULL;
}

/* ---- listener -------------------------------------------------------------- */

static int open_listener(void) {
    struct in_addr addr;
    if (resolve_bind(g_bind, &addr) != 0) return -1;
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    set_cloexec(fd);
    int one = 1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
    struct sockaddr_in sa;
    memset(&sa, 0, sizeof(sa));
    sa.sin_family = AF_INET;
    sa.sin_port = htons((uint16_t)g_port);
    sa.sin_addr = addr;
    if (bind(fd, (struct sockaddr *)&sa, sizeof(sa)) != 0 || listen(fd, 8) != 0) {
        close(fd);
        return -1;
    }
    set_nonblock(fd);
    return fd;
}

static void reap_slots(int wait_all) {
    for (int i = 0; i < BRIDGE_MAX_CONN; i++) {
        pthread_mutex_lock(&g_lock);
        int st = g_conn[i].state;
        pthread_mutex_unlock(&g_lock);
        if (st == SLOT_EXITED || (wait_all && st == SLOT_RUNNING)) {
            pthread_join(g_conn[i].thread, NULL);
            pthread_mutex_lock(&g_lock);
            g_conn[i].state = SLOT_FREE;
            pthread_mutex_unlock(&g_lock);
        }
    }
}

static void *listener_main(void *arg) {
    (void)arg;
    while (!g_stop) {
        struct pollfd pf[2] = { { g_listen_fd, POLLIN, 0 }, { g_stop_pipe[0], POLLIN, 0 } };
        /* Always both: poll skips a negative fd, and the stop pipe must
         * wake a listener that is waiting to bind again. */
        int pr = poll(pf, 2, 1000);
        if (g_stop) break;
        reap_slots(0);
        if (g_listen_fd < 0) {
            /* The socket went away under us (iOS reclaims a suspended app's
             * sockets): bind again. */
            g_listen_fd = open_listener();
            continue;
        }
        if (pr <= 0 || !(pf[0].revents & POLLIN)) {
            if (pr > 0 && (pf[0].revents & (POLLERR | POLLNVAL))) { close(g_listen_fd); g_listen_fd = -1; }
            continue;
        }
        struct sockaddr_in peer;
        socklen_t peer_len = sizeof(peer);
        memset(&peer, 0, sizeof(peer));
        int cfd = accept(g_listen_fd, (struct sockaddr *)&peer, &peer_len);
        if (cfd < 0) {
            if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK || errno == ECONNABORTED) continue;
            if (errno == EMFILE || errno == ENFILE) { usleep(100000); continue; }
            close(g_listen_fd);
            g_listen_fd = -1;
            continue;
        }
        set_cloexec(cfd);
        set_nonblock(cfd);
        int one = 1;
        setsockopt(cfd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
#ifdef SO_NOSIGPIPE
        setsockopt(cfd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof(one));
#endif
        int slot = -1;
        pthread_mutex_lock(&g_lock);
        for (int i = 0; i < BRIDGE_MAX_CONN; i++) if (g_conn[i].state == SLOT_FREE) { slot = i; break; }
        if (slot >= 0) {
            memset(&g_conn[slot], 0, sizeof(g_conn[slot]));
            g_conn[slot].fd = cfd;
            g_conn[slot].local = peer.sin_family == AF_INET && (ntohl(peer.sin_addr.s_addr) >> 24) == 127 &&
                                 strcmp(g_bind, "127.0.0.1") == 0;
            g_conn[slot].state = SLOT_RUNNING;
        }
        pthread_mutex_unlock(&g_lock);
        if (slot < 0) {
            respond_error_once(cfd, 503, "Service Unavailable", "too many connections");
            close(cfd);
            continue;
        }
        if (pthread_create(&g_conn[slot].thread, NULL, conn_main, &g_conn[slot]) != 0) {
            close(cfd);
            pthread_mutex_lock(&g_lock);
            g_conn[slot].state = SLOT_FREE;
            pthread_mutex_unlock(&g_lock);
        }
    }
    reap_slots(1);
    return NULL;
}

static void close_pipe(int p[2]) {
    if (p[0] >= 0) close(p[0]);
    if (p[1] >= 0) close(p[1]);
    p[0] = p[1] = -1;
}

int berrry_bridge_net_start(const char *conf_dir, const char *info_dir, int allow_conf_file) {
    if (g_running) return 1;
    pthread_once(&g_cond_once, cond_init);
    int port = parse_port(getenv("BERRRY_BRIDGE_PORT"));
    char bind[64] = "";
    if (getenv("BERRRY_BRIDGE_BIND")) snprintf(bind, sizeof(bind), "%s", getenv("BERRRY_BRIDGE_BIND"));
    if (!port && allow_conf_file && conf_dir) read_conf(conf_dir, &port, bind, sizeof(bind));
    if (!port) return 0;
    if (!info_dir) { fprintf(stderr, "bridge: no private dir for the token; not started\n"); return -1; }
    struct in_addr probe;
    if (resolve_bind(bind, &probe) != 0) { fprintf(stderr, "bridge: bad bind '%s'\n", bind); return -1; }
    char shown[INET_ADDRSTRLEN] = "127.0.0.1";
    inet_ntop(AF_INET, &probe, shown, sizeof(shown));
    snprintf(g_bind, sizeof(g_bind), "%s", shown);
    g_port = port;
    if (g_conf_token[0]) {
        memcpy(g_token, g_conf_token, sizeof(g_token));
        memset(g_conf_token, 0, sizeof(g_conf_token));
    } else if (make_token() != 0) { fprintf(stderr, "bridge: no randomness; not started\n"); return -1; }
    free(g_info_path);
    mkdir(info_dir, 0700);
    g_info_path = join_path(info_dir, "bridge.json");
    g_stop = 0;
    if (pipe(g_stop_pipe) != 0) {
        close_pipe(g_stop_pipe);
        return -1;
    }
    for (int i = 0; i < 2; i++) set_cloexec(g_stop_pipe[i]);
    (void)berrry_bridge_wake_fd();   /* the shared JS wake exists before a query can */
    g_listen_fd = open_listener();
    if (g_listen_fd < 0) {
        fprintf(stderr, "bridge: cannot listen on %s:%d: %s\n", g_bind, g_port, strerror(errno));
        close_pipe(g_stop_pipe);
        return -1;
    }
    if (write_info() != 0) {
        fprintf(stderr, "bridge: cannot write %s; not started\n", g_info_path);
        close(g_listen_fd);
        g_listen_fd = -1;
        close_pipe(g_stop_pipe);
        return -1;
    }
    memset(g_conn, 0, sizeof(g_conn));
    if (pthread_create(&g_listener, NULL, listener_main, NULL) != 0) {
        unlink(g_info_path);
        close(g_listen_fd);
        g_listen_fd = -1;
        close_pipe(g_stop_pipe);
        return -1;
    }
    g_running = 1;
    printf("bridge: listening on %s:%d (token in %s)\n", g_bind, g_port, g_info_path);
    if (probe.s_addr != htonl(INADDR_LOOPBACK))
        printf("bridge: WARNING: reachable from the network on port %d; anyone on it can try the token, "
               "and requests cross it unencrypted. Turn it off when done.\n", g_port);
    fflush(stdout);
    return 1;
}

void berrry_bridge_net_stop(void) {
    if (!g_running) return;
    g_stop = 1;
    char b = 1;
    ssize_t w = write(g_stop_pipe[1], &b, 1);
    (void)w;
    pthread_mutex_lock(&g_lock);
    pthread_cond_broadcast(&g_cond);
    pthread_mutex_unlock(&g_lock);
    pthread_join(g_listener, NULL);
    if (g_listen_fd >= 0) close(g_listen_fd);
    g_listen_fd = -1;
    close_pipe(g_stop_pipe);
    if (g_info_path) unlink(g_info_path);
    memset(g_token, 0, sizeof(g_token));
    g_running = 0;
}

/* Shared with bcp.c: readable when anything waits for the JS thread. */
int berrry_bridge_net_wake_fd(void) {
    return g_running || berrry_bcp_running() ? berrry_bridge_wake_fd() : -1;
}

int berrry_bridge_net_pending(void) {
    if (!g_running) return 0;
    int n = 0;
    pthread_mutex_lock(&g_lock);
    for (int i = 0; i < BRIDGE_MAX_CONN; i++) if (g_conn[i].q == Q_QUEUED) n++;
    pthread_mutex_unlock(&g_lock);
    return n;
}

/* ---- JS thread side ----------------------------------------------------- */

static int deliver(unsigned id, const char *json, size_t len) {
    int found = 0;
    pthread_mutex_lock(&g_lock);
    for (int i = 0; i < BRIDGE_MAX_CONN; i++) {
        BridgeConn *c = &g_conn[i];
        if (c->q == Q_TAKEN && c->id == id) {
            c->reply = (char *)malloc(len + 1);
            if (c->reply) { memcpy(c->reply, json, len); c->reply[len] = '\0'; }
            c->reply_len = c->reply ? len : 0;
            c->q = Q_DONE;
            found = 1;
            pthread_cond_broadcast(&g_cond);
            break;
        }
    }
    pthread_mutex_unlock(&g_lock);
    return found;
}

static void deliver_error(unsigned id, const char *msg) {
    char body[256];
    int n = snprintf(body, sizeof(body), "{\"reqId\":null,\"ok\":false,\"data\":null,\"error\":\"%s\"}", msg);
    deliver(id, body, (size_t)n);
}

/* __bridgeReply(id, json) -> true when a connection was waiting for it. */
static JSValue js_bridge_reply(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    uint32_t id = 0;
    if (argc < 2 || JS_ToUint32(ctx, &id, argv[0]) != 0) return JS_FALSE;
    size_t len = 0;
    const char *s = JS_ToCStringLen(ctx, &len, argv[1]);
    if (!s) return JS_EXCEPTION;
    int ok = deliver(id, s, len);
    JS_FreeCString(ctx, s);
    return JS_NewBool(ctx, ok);
}

/* __bridgeBase64(Uint8Array | ArrayBuffer) -> string: inline bytes in a reply
 * (a wine shot) without a JS loop over a megabyte. */
static JSValue js_bridge_base64(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_NewString(ctx, "");
    size_t len = 0, off = 0, bpe = 0;
    uint8_t *p = NULL;
    JSValue buf = JS_GetTypedArrayBuffer(ctx, argv[0], &off, &len, &bpe);
    if (!JS_IsException(buf)) {
        size_t blen = 0;
        uint8_t *base = JS_GetArrayBuffer(ctx, &blen, buf);
        JS_FreeValue(ctx, buf);
        if (base) p = base + off;
    } else {
        JSValue exc = JS_GetException(ctx);
        JS_FreeValue(ctx, exc);
        p = JS_GetArrayBuffer(ctx, &len, argv[0]);
        if (!p) {
            exc = JS_GetException(ctx);
            JS_FreeValue(ctx, exc);
            return JS_ThrowTypeError(ctx, "__bridgeBase64: Uint8Array or ArrayBuffer");
        }
    }
    static const char tbl[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    size_t out_len = (len + 2) / 3 * 4;
    char *out = (char *)malloc(out_len + 1);
    if (!out) return JS_ThrowOutOfMemory(ctx);
    size_t o = 0, i = 0;
    for (; i + 2 < len; i += 3) {
        uint32_t v = ((uint32_t)p[i] << 16) | ((uint32_t)p[i + 1] << 8) | p[i + 2];
        out[o++] = tbl[v >> 18]; out[o++] = tbl[(v >> 12) & 63];
        out[o++] = tbl[(v >> 6) & 63]; out[o++] = tbl[v & 63];
    }
    if (i < len) {
        uint32_t v = (uint32_t)p[i] << 16;
        if (i + 1 < len) v |= (uint32_t)p[i + 1] << 8;
        out[o++] = tbl[v >> 18]; out[o++] = tbl[(v >> 12) & 63];
        out[o++] = i + 1 < len ? tbl[(v >> 6) & 63] : '=';
        out[o++] = '=';
    }
    JSValue s = JS_NewStringLen(ctx, out, o);
    free(out);
    return s;
}

/* __bridgeInfo() -> {port, bind, token} or null when the TCP side is off.
 * Only for callers who already proved who they are (a BCP peer the kernel
 * vouched for, the iOS Documents query only a paired Mac can write): this
 * is how a Mac learns the token without it sitting on shared storage. */
static JSValue js_bridge_info(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    if (!g_running) return JS_NULL;
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "port", JS_NewInt32(ctx, g_port));
    JS_SetPropertyStr(ctx, o, "bind", JS_NewString(ctx, g_bind));
    JS_SetPropertyStr(ctx, o, "token", JS_NewString(ctx, g_token));
    return o;
}

static void install_globals(JSContext *ctx) {
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue have = JS_GetPropertyStr(ctx, global, "__bridgeReply");
    if (!JS_IsFunction(ctx, have)) {
        JS_SetPropertyStr(ctx, global, "__bridgeInfo",
                          JS_NewCFunction(ctx, js_bridge_info, "__bridgeInfo", 0));
        JS_SetPropertyStr(ctx, global, "__bridgeReply",
                          JS_NewCFunction(ctx, js_bridge_reply, "__bridgeReply", 2));
        JS_SetPropertyStr(ctx, global, "__bridgeBase64",
                          JS_NewCFunction(ctx, js_bridge_base64, "__bridgeBase64", 1));
    }
    JS_FreeValue(ctx, have);
    JS_FreeValue(ctx, global);
    berrry_bcp_install_globals(ctx);
}

int berrry_bridge_subscribed(JSContext *ctx) {
    static const char probe[] =
        "typeof __bus!=='undefined'&&!!__bus.handlers&&!!__bus.handlers.claude_query";
    JSValue v = JS_Eval(ctx, probe, sizeof(probe) - 1, "<bridge>", JS_EVAL_TYPE_GLOBAL);
    int on = JS_IsException(v) ? 0 : JS_ToBool(ctx, v);
    if (JS_IsException(v)) dump_exception(ctx);
    JS_FreeValue(ctx, v);
    return on;
}

int berrry_bridge_service(JSContext *ctx, JSValueConst env_proto, const char *module_root) {
    install_globals(ctx);
    if (berrry_bridge_subscribed(ctx)) return 1;
    if (!module_root) return 0;
    /* A host without services (iOS, Kindle) starts the bridge's module
     * itself, with its own env over the screen env as Android's
     * services_start builds one; again after a hot reload (a new context has
     * no subscriber). */
    char *path = join_path(module_root, "services/claude_bridge/index.js");
    JSValue mod = load_commonjs(ctx, path);
    free(path);
    if (JS_IsException(mod)) { dump_exception(ctx); fprintf(stderr, "bridge: claude_bridge failed to load\n"); return 0; }
    const char *id = "service.claude_bridge";
    JSValue env = JS_NewObjectProto(ctx, env_proto);
    JS_SetPropertyStr(ctx, env, "spec", JS_NewString(ctx, id));
    JS_SetPropertyStr(ctx, env, "_cacheNs", JS_NewString(ctx, id));
    JS_SetPropertyStr(ctx, env, "_routeId", JS_NewString(ctx, id));
    JS_SetPropertyStr(ctx, env, "state", JS_NewObject(ctx));
    JS_SetPropertyStr(ctx, env, "params", JS_NewObject(ctx));
    JS_SetPropertyStr(ctx, env, "input", JS_NewObject(ctx));
    (void)kernel_instance(ctx, id, 1);
    if (call_optional(ctx, mod, "init", env) != 0) fprintf(stderr, "bridge: claude_bridge init threw\n");
    kernel_inst_inited(ctx, id);
    /* The subscription's closure holds env; nothing C-side outlives the context. */
    JS_FreeValue(ctx, env);
    JS_FreeValue(ctx, mod);
    return berrry_bridge_subscribed(ctx);
}

int berrry_bridge_dispatch(JSContext *ctx, JSValue query) {
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue bus = JS_GetPropertyStr(ctx, global, "__bus");
    JSValue dispatch = JS_GetPropertyStr(ctx, bus, "dispatch");
    int ok = 0;
    if (JS_IsFunction(ctx, dispatch)) {
        JSValue args[2] = { JS_NewString(ctx, "claude_query"), query };
        JSValue v = JS_Call(ctx, dispatch, bus, 2, args);
        if (JS_IsException(v)) dump_exception(ctx);
        else ok = 1;
        JS_FreeValue(ctx, v);
        JS_FreeValue(ctx, args[0]);
    }
    JS_FreeValue(ctx, dispatch);
    JS_FreeValue(ctx, bus);
    JS_FreeValue(ctx, global);
    return ok;
}

int berrry_bridge_net_drain(JSContext *ctx, JSValueConst env_proto, const char *module_root) {
    if (!ctx || (!g_running && !berrry_bcp_running())) return 0;
    berrry_bridge_wake_clear();
    /* BCP first (engine/bcp.c): the unix socket and adopted TCP connections. */
    int done = berrry_bcp_drain(ctx, env_proto, module_root);
    if (!g_running) return done;
    for (;;) {
        unsigned id = 0;
        char *body = NULL;
        size_t len = 0;
        pthread_mutex_lock(&g_lock);
        for (int i = 0; i < BRIDGE_MAX_CONN; i++) {
            BridgeConn *c = &g_conn[i];
            if (c->q != Q_QUEUED) continue;
            c->q = Q_TAKEN;
            id = c->id;
            body = c->body;   /* the connection frees it when it is done */
            c->body = NULL;
            len = c->body_len;
            break;
        }
        pthread_mutex_unlock(&g_lock);
        if (!body) break;
        done++;
        if (!berrry_bridge_service(ctx, env_proto, module_root)) {
            free(body);
            deliver_error(id, "claude_bridge service not running");
            continue;
        }
        /* Parsed as JSON, never evaluated: the body is data. */
        JSValue q = JS_ParseJSON(ctx, body, len, "<bridge>");
        free(body);
        if (JS_IsException(q)) {
            JSValue exc = JS_GetException(ctx);
            JS_FreeValue(ctx, exc);
            deliver_error(id, "bad query: not JSON");
            continue;
        }
        if (!JS_IsObject(q) || JS_IsArray(ctx, q)) {
            JS_FreeValue(ctx, q);
            deliver_error(id, "bad query: not an object");
            continue;
        }
        /* A network client names no file: _reply would be an env.fs write
         * anywhere the app may write. */
        JSAtom a = JS_NewAtom(ctx, "_reply");
        JS_DeleteProperty(ctx, q, a, 0);
        JS_FreeAtom(ctx, a);
        JS_SetPropertyStr(ctx, q, "_net", JS_NewUint32(ctx, id));
        if (!berrry_bridge_dispatch(ctx, q)) deliver_error(id, "dispatch failed");
        JS_FreeValue(ctx, q);
        drain_jobs(ctx);
    }
    return done;
}
