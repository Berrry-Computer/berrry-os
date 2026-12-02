/* engine/bcp.c -- the Berrry Control Protocol (docs/control-protocol.md).
 *
 * One way in for every outside controller (vibe-data, an agent in the
 * terminal, a Mac over adb/usbmux/Wi-Fi), replacing the trigger files on
 * shared storage. Newline-delimited JSON over a stream socket:
 *
 *   -> {"id":7,"method":"location.get","params":{"src":"gps"}}
 *   <- {"id":7,"result":{...}}            or {"id":7,"error":{"code","message"}}
 *   -> {"id":8,"method":"subscribe","params":{"events":["terminal_bell"]}}
 *   <- {"event":"terminal_bell","data":{"tab":2}}
 *
 * Replies go back on the connection the request came in on, so there is no
 * reply path for a client to name; several requests may be in flight at
 * once and are matched by id.
 *
 * Transports and who may talk:
 *   unix   berrry_bcp_listen_unix(): an abstract socket on Linux ("@name",
 *          Android and Kindle) or a path (the Mac harness). The kernel tells
 *          us the peer's uid (SO_PEERCRED / getpeereid); only the uids the
 *          host lists get in (Android: the app itself, 2000 = adb shell,
 *          0 = root). Nothing on disk, no token.
 *   tcp    connections bridge_net.c accepts on its port and hands over
 *          (berrry_bcp_adopt) when the first byte is '{' instead of an HTTP
 *          verb. The first request must be {"method":"auth","params":
 *          {"token":...}} with bridge_net's token; until then one line of at
 *          most 4 KB is read and nothing else is dispatched.
 *
 * terminal.run (a shell command as the app) is answered here, not by the
 * bridge service: Dev mode only, unix peers or loopback TCP only, and from a
 * worker thread per command (see the terminal.run section below).
 *
 * Threads: one I/O thread owns every socket (accept, read, write); it never
 * runs JS. Complete lines are queued for the host's JS thread, which drains
 * them from its tick (berrry_bcp_drain, called by berrry_bridge_net_drain so
 * a host needs no new call), parses each with JS_ParseJSON (never eval) and
 * either answers it itself (auth, a host method such as Android's
 * testbed.render) or dispatches __bus "bcp_request" to services/claude_bridge,
 * which answers through __bcpSend(conn, json, done). Connection ids only
 * grow, so a reply for a connection that has gone matches nothing. */
#include "engine.h"
#include "boot.h"

#include <sys/socket.h>
#include <sys/un.h>
#include <stddef.h>
#include <unistd.h>

#define BCP_MAX_CONN 16
#define BCP_MAX_LINE (1024 * 1024)
#define BCP_MAX_UNAUTH_LINE 4096
#define BCP_MAX_INFLIGHT 64
#define BCP_MAX_OUT (48 * 1024 * 1024)
#define BCP_AUTH_MS 5000
#define BCP_MAX_UIDS 8

enum { C_FREE, C_OPEN };

typedef struct BcpConn {
    int state;
    int fd;
    unsigned id;
    int kind;            /* BCP_UNIX / BCP_TCP */
    int authed;
    unsigned uid;        /* unix peers */
    int tcp_local;       /* tcp: a loopback peer on a loopback-only listener */
    long long opened_ms;
    int eof;             /* the peer closed its side: answer what is in flight, then close */
    int dead;            /* writing failed: nobody is listening */
    int close_after;     /* close once out is flushed (a refusal, a framing error) */
    int inflight;        /* requests queued or with the JS thread, not answered */
    /* in: I/O thread only */
    char *in;
    size_t in_len, in_cap;
    /* out: guarded by g_lock */
    char *out;
    size_t out_len, out_off, out_cap;
} BcpConn;

typedef struct BcpItem {
    struct BcpItem *next;
    unsigned conn;
    char *line;
    size_t len;
} BcpItem;

enum { BCP_UNIX = 1, BCP_TCP = 2 };

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static BcpConn g_conn[BCP_MAX_CONN];
static BcpItem *g_head, *g_tail;
static unsigned g_next_conn = 1;
static pthread_t g_io;
static int g_io_running;
static volatile int g_io_stop;
static int g_io_pipe[2] = { -1, -1 };    /* wakes the I/O thread */
static int g_wake_pipe[2] = { -1, -1 };  /* readable when work waits for JS */
static int g_listen_fd = -1;
static char g_listen_name[256];
static unsigned g_uids[BCP_MAX_UIDS];
static int g_uid_count;

static void set_nonblock_cloexec(int fd) {
    int fl = fcntl(fd, F_GETFL, 0);
    if (fl >= 0) fcntl(fd, F_SETFL, fl | O_NONBLOCK);
    fl = fcntl(fd, F_GETFD, 0);
    if (fl >= 0) fcntl(fd, F_SETFD, fl | FD_CLOEXEC);
#ifdef SO_NOSIGPIPE
    int one = 1;
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof(one));
#endif
}

static int make_pipe(int p[2]) {
    if (p[0] >= 0) return 0;
    if (pipe(p) != 0) { p[0] = p[1] = -1; return -1; }
    for (int i = 0; i < 2; i++) set_nonblock_cloexec(p[i]);
    return 0;
}

static void poke(int fd) {
    if (fd < 0) return;
    char b = 1;
    ssize_t w = write(fd, &b, 1);
    (void)w;
}

/* ---- the shared JS wake (bridge_net.c uses it too) ------------------------ */

void berrry_bridge_wake(void) {
    pthread_mutex_lock(&g_lock);
    if (g_wake_pipe[0] < 0) make_pipe(g_wake_pipe);
    int fd = g_wake_pipe[1];
    pthread_mutex_unlock(&g_lock);
    poke(fd);
    const BerrryHost *h = berrry_engine_host();
    if (h && h->bridge_wake) h->bridge_wake();
}

int berrry_bridge_wake_fd(void) {
    pthread_mutex_lock(&g_lock);
    if (g_wake_pipe[0] < 0) make_pipe(g_wake_pipe);
    int fd = g_wake_pipe[0];
    pthread_mutex_unlock(&g_lock);
    return fd;
}

void berrry_bridge_wake_clear(void) {
    int fd = g_wake_pipe[0];
    if (fd < 0) return;
    char sink[64];
    while (read(fd, sink, sizeof(sink)) > 0) {}
}

int berrry_bcp_running(void) { return g_io_running; }

/* The /sdcard trigger files (claude-query.json, testbed.json, term_dump_req,
 * .agent-handoff.json) are read for one more release, in Dev mode only (in
 * Normal any app with storage access could write them). Hosts map their own
 * setting onto BERRRY_LEGACY_TRIGGERS=0 to turn them off in Dev too
 * (Android: setprop debug.vibe.legacy_triggers 0). */
int berrry_legacy_triggers(void) {
    const char *v = getenv("BERRRY_LEGACY_TRIGGERS");
    if (v && (!strcmp(v, "0") || !strcmp(v, "off") || !strcmp(v, "false"))) return 0;
    return berrry_host_dev_mode();
}

/* ---- peers ------------------------------------------------------------------ */

/* The connecting process's uid. Weak so the Mac harness can stand in another
 * uid (the kernel cannot be asked to lie); hidden so nothing outside the
 * binary can interpose it. */
__attribute__((weak, visibility("hidden")))
int berrry_bcp_peer_uid(int fd, unsigned *uid) {
#ifdef SO_PEERCRED
    struct ucred cr;
    socklen_t len = sizeof(cr);
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cr, &len) != 0) return -1;
    *uid = (unsigned)cr.uid;
    return 0;
#else
    uid_t u;
    gid_t g;
    if (getpeereid(fd, &u, &g) != 0) return -1;
    *uid = (unsigned)u;
    return 0;
#endif
}

int berrry_bcp_uid_allowed(unsigned uid) {
    for (int i = 0; i < g_uid_count; i++) if (g_uids[i] == uid) return 1;
    return 0;
}

/* ---- connection table (g_lock held) --------------------------------------- */

static BcpConn *conn_by_id(unsigned id) {
    for (int i = 0; i < BCP_MAX_CONN; i++)
        if (g_conn[i].state == C_OPEN && g_conn[i].id == id) return &g_conn[i];
    return NULL;
}

static int out_append(BcpConn *c, const char *s, size_t n) {
    if (c->out_off && c->out_off == c->out_len) c->out_off = c->out_len = 0;
    if (c->out_len - c->out_off + n + 1 > BCP_MAX_OUT) return -1;   /* a reader that never reads */
    if (c->out_len + n + 1 > c->out_cap) {
        if (c->out_off) {
            memmove(c->out, c->out + c->out_off, c->out_len - c->out_off);
            c->out_len -= c->out_off;
            c->out_off = 0;
        }
        if (c->out_len + n + 1 > c->out_cap) {
            size_t cap = c->out_cap ? c->out_cap : 4096;
            while (cap < c->out_len + n + 1) cap *= 2;
            char *p = (char *)realloc(c->out, cap);
            if (!p) return -1;
            c->out = p;
            c->out_cap = cap;
        }
    }
    memcpy(c->out + c->out_len, s, n);
    c->out_len += n;
    c->out[c->out_len++] = '\n';
    return 0;
}

static void conn_free(BcpConn *c) {
    if (c->fd >= 0) { shutdown(c->fd, SHUT_RDWR); close(c->fd); }
    free(c->in);
    free(c->out);
    memset(c, 0, sizeof(*c));
    c->fd = -1;
    c->state = C_FREE;
}

/* A line the I/O thread writes itself (a refusal before any JS). */
static void conn_say_and_close(BcpConn *c, const char *json) {
    out_append(c, json, strlen(json));
    c->close_after = 1;
}

static int conn_add(int fd, int kind, int authed, unsigned uid) {
    int slot = -1;
    for (int i = 0; i < BCP_MAX_CONN; i++) if (g_conn[i].state == C_FREE) { slot = i; break; }
    if (slot < 0) return -1;
    BcpConn *c = &g_conn[slot];
    memset(c, 0, sizeof(*c));
    c->state = C_OPEN;
    c->fd = fd;
    c->id = g_next_conn++;
    if (g_next_conn == 0) g_next_conn = 1;
    c->kind = kind;
    c->authed = authed;
    c->uid = uid;
    c->opened_ms = monotonic_ms();
    return slot;
}

/* ---- I/O thread ------------------------------------------------------------- */

static void queue_line(BcpConn *c, const char *line, size_t len) {
    BcpItem *it = (BcpItem *)malloc(sizeof(BcpItem));
    char *copy = (char *)malloc(len + 1);
    if (!it || !copy) { free(it); free(copy); return; }
    memcpy(copy, line, len);
    copy[len] = '\0';
    it->next = NULL;
    it->conn = c->id;
    it->line = copy;
    it->len = len;
    if (g_tail) g_tail->next = it; else g_head = it;
    g_tail = it;
    c->inflight++;
}

/* Split what arrived into lines. Returns how many were queued. */
static int take_lines(BcpConn *c) {
    int queued = 0;
    size_t start = 0;
    for (size_t i = 0; i < c->in_len; i++) {
        if (c->in[i] != '\n') continue;
        size_t end = i;
        if (end > start && c->in[end - 1] == '\r') end--;
        /* skip blank lines (keep-alives) */
        size_t s = start;
        while (s < end && (c->in[s] == ' ' || c->in[s] == '\t')) s++;
        /* Before auth, one line at a time: the rest waits in the buffer for
         * the auth answer (a client may pipeline). */
        if (!c->authed && c->inflight > 0) break;
        if (s < end) {
            queue_line(c, c->in + s, end - s);
            queued++;
        }
        start = i + 1;
    }
    if (start) {
        memmove(c->in, c->in + start, c->in_len - start);
        c->in_len -= start;
    }
    size_t limit = c->authed ? BCP_MAX_LINE : BCP_MAX_UNAUTH_LINE;
    if (c->in_len > limit) {
        conn_say_and_close(c, "{\"id\":null,\"error\":{\"code\":\"too_large\",\"message\":\"request line over the limit\"}}");
        c->in_len = 0;
    }
    return queued;
}

static void accept_unix(void) {
    for (;;) {
        int fd = accept(g_listen_fd, NULL, NULL);
        if (fd < 0) return;
        set_nonblock_cloexec(fd);
        unsigned uid = 0xffffffffu;
        int known = berrry_bcp_peer_uid(fd, &uid) == 0;
        pthread_mutex_lock(&g_lock);
        int slot = conn_add(fd, BCP_UNIX, 0, uid);
        if (slot < 0) {
            pthread_mutex_unlock(&g_lock);
            static const char busy[] = "{\"id\":null,\"error\":{\"code\":\"busy\",\"message\":\"too many connections\"}}\n";
            ssize_t w = send(fd, busy, sizeof(busy) - 1, 0);
            (void)w;
            close(fd);
            continue;
        }
        BcpConn *c = &g_conn[slot];
        if (known && berrry_bcp_uid_allowed(uid)) {
            c->authed = 1;
        } else {
            char msg[160];
            snprintf(msg, sizeof(msg), "{\"id\":null,\"error\":{\"code\":\"denied\",\"message\":\"uid %d not allowed\"}}",
                     known ? (int)uid : -1);
            conn_say_and_close(c, msg);
            fprintf(stderr, "bcp: refused a peer with uid %d\n", known ? (int)uid : -1);
        }
        pthread_mutex_unlock(&g_lock);
    }
}

static void *io_main(void *arg) {
    (void)arg;
    struct pollfd pf[2 + BCP_MAX_CONN];
    unsigned ids[BCP_MAX_CONN];
    while (!g_io_stop) {
        int n = 0;
        pf[n].fd = g_io_pipe[0]; pf[n].events = POLLIN; pf[n++].revents = 0;
        int lfd = g_listen_fd;
        int lslot = -1;
        if (lfd >= 0) { lslot = n; pf[n].fd = lfd; pf[n].events = POLLIN; pf[n++].revents = 0; }
        int first = n;
        int pending_wake = 0;
        long long now = monotonic_ms();
        pthread_mutex_lock(&g_lock);
        for (int i = 0; i < BCP_MAX_CONN; i++) {
            BcpConn *c = &g_conn[i];
            if (c->state != C_OPEN) continue;
            int pending_out = c->out_len > c->out_off;
            if (c->dead || (c->close_after && !pending_out) ||
                (c->eof && !pending_out && c->inflight == 0)) { conn_free(c); continue; }
            /* Lines that waited for an auth answer or for an inflight slot. */
            if (c->in_len && !c->close_after &&
                (c->authed ? c->inflight < BCP_MAX_INFLIGHT : c->inflight == 0) &&
                memchr(c->in, '\n', c->in_len)) {
                if (take_lines(c)) pending_wake = 1;
                pending_out = c->out_len > c->out_off;
            }
            if (!c->authed && !c->close_after && now - c->opened_ms > BCP_AUTH_MS) {
                conn_say_and_close(c, "{\"id\":null,\"error\":{\"code\":\"denied\",\"message\":\"auth timeout\"}}");
                pending_out = 1;
            }
            short ev = 0;
            int can_read = !c->eof && !c->close_after &&
                           (c->authed ? c->inflight < BCP_MAX_INFLIGHT : c->inflight == 0);
            if (can_read) ev |= POLLIN;
            if (pending_out) ev |= POLLOUT;
            ids[n - first] = c->id;
            pf[n].fd = c->fd;
            pf[n].events = ev;
            pf[n++].revents = 0;
        }
        pthread_mutex_unlock(&g_lock);
        if (pending_wake) berrry_bridge_wake();

        int pr = poll(pf, (nfds_t)n, 1000);
        if (g_io_stop) break;
        if (pr < 0) { if (errno == EINTR) continue; usleep(10000); continue; }
        if (pf[0].revents & POLLIN) {
            char sink[64];
            while (read(g_io_pipe[0], sink, sizeof(sink)) > 0) {}
        }
        if (lslot >= 0 && (pf[lslot].revents & POLLIN)) accept_unix();

        int queued = 0;
        for (int k = first; k < n; k++) {
            if (!pf[k].revents) continue;
            pthread_mutex_lock(&g_lock);
            BcpConn *c = conn_by_id(ids[k - first]);
            if (!c) { pthread_mutex_unlock(&g_lock); continue; }
            if (pf[k].revents & POLLOUT) {
                while (c->out_len > c->out_off) {
#ifdef MSG_NOSIGNAL
                    ssize_t w = send(c->fd, c->out + c->out_off, c->out_len - c->out_off, MSG_NOSIGNAL);
#else
                    ssize_t w = send(c->fd, c->out + c->out_off, c->out_len - c->out_off, 0);
#endif
                    if (w > 0) { c->out_off += (size_t)w; continue; }
                    if (w < 0 && errno == EINTR) continue;
                    if (w < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) break;
                    c->dead = 1;   /* nobody to write to */
                    break;
                }
            }
            if (pf[k].revents & POLLIN) {
                for (;;) {
                    if (c->in_cap - c->in_len < 4096) {
                        size_t cap = c->in_cap ? c->in_cap * 2 : 8192;
                        char *p = (char *)realloc(c->in, cap);
                        if (!p) { c->eof = 1; break; }
                        c->in = p;
                        c->in_cap = cap;
                    }
                    ssize_t r = recv(c->fd, c->in + c->in_len, c->in_cap - c->in_len, 0);
                    if (r > 0) {
                        c->in_len += (size_t)r;
                        queued += take_lines(c);
                        if (c->close_after) break;
                        if (!c->authed && c->inflight > 0) break;
                        continue;
                    }
                    if (r < 0 && errno == EINTR) continue;
                    if (r < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) break;
                    if (r < 0) c->dead = 1;
                    else c->eof = 1;   /* half-close: answer what is in flight, then close */
                    break;
                }
            } else if (pf[k].revents & (POLLERR | POLLNVAL)) {
                c->dead = 1;
            } else if (pf[k].revents & POLLHUP) {
                c->eof = 1;
            }
            pthread_mutex_unlock(&g_lock);
        }
        if (queued) berrry_bridge_wake();
    }
    pthread_mutex_lock(&g_lock);
    for (int i = 0; i < BCP_MAX_CONN; i++) if (g_conn[i].state == C_OPEN) conn_free(&g_conn[i]);
    while (g_head) { BcpItem *it = g_head; g_head = it->next; free(it->line); free(it); }
    g_tail = NULL;
    pthread_mutex_unlock(&g_lock);
    return NULL;
}

static int io_start(void) {
    if (g_io_running) return 0;
    if (make_pipe(g_io_pipe) != 0) return -1;
    pthread_mutex_lock(&g_lock);
    if (g_wake_pipe[0] < 0) make_pipe(g_wake_pipe);
    for (int i = 0; i < BCP_MAX_CONN; i++) if (g_conn[i].state == C_FREE) g_conn[i].fd = -1;
    pthread_mutex_unlock(&g_lock);
    g_io_stop = 0;
    if (pthread_create(&g_io, NULL, io_main, NULL) != 0) return -1;
    g_io_running = 1;
    return 0;
}

/* ---- public: transports ---------------------------------------------------- */

int berrry_bcp_listen_unix(const char *name, const unsigned *uids, int n_uids) {
    if (!name || !*name) return -1;
    if (g_listen_fd >= 0) return 1;
    g_uid_count = 0;
    for (int i = 0; i < n_uids && g_uid_count < BCP_MAX_UIDS; i++) g_uids[g_uid_count++] = uids[i];
    struct sockaddr_un sa;
    memset(&sa, 0, sizeof(sa));
    sa.sun_family = AF_UNIX;
    socklen_t len;
    int abstract = name[0] == '@';
    size_t nl = strlen(name);
    if (nl >= sizeof(sa.sun_path)) { fprintf(stderr, "bcp: socket name too long\n"); return -1; }
    if (abstract) {
#ifdef __linux__
        memcpy(sa.sun_path + 1, name + 1, nl - 1);   /* sun_path[0] = '\0': abstract */
        len = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + nl);
#else
        fprintf(stderr, "bcp: no abstract sockets on this OS (%s)\n", name);
        return -1;
#endif
    } else {
        memcpy(sa.sun_path, name, nl);
        len = (socklen_t)sizeof(sa);
        unlink(name);
    }
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    set_nonblock_cloexec(fd);
    mode_t old = abstract ? 0 : umask(077);
    int rc = bind(fd, (struct sockaddr *)&sa, len);
    if (!abstract) umask(old);
    if (rc != 0 || listen(fd, 8) != 0) {
        /* EADDRINUSE on an abstract name: another process holds it (a second
         * copy of the app, or something squatting on our name). */
        fprintf(stderr, "bcp: cannot listen on %s: %s\n", name, strerror(errno));
        close(fd);
        return -1;
    }
    if (!abstract) chmod(name, 0600);
    snprintf(g_listen_name, sizeof(g_listen_name), "%s", name);
    g_listen_fd = fd;
    if (io_start() != 0) { close(fd); g_listen_fd = -1; return -1; }
    poke(g_io_pipe[1]);
    printf("bcp: listening on %s\n", name);
    fflush(stdout);
    return 1;
}

int berrry_bcp_adopt(int fd, int local) {
    if (fd < 0) return -1;
    if (io_start() != 0) return -1;
    set_nonblock_cloexec(fd);
    pthread_mutex_lock(&g_lock);
    int slot = conn_add(fd, BCP_TCP, 0, 0xffffffffu);
    if (slot >= 0) g_conn[slot].tcp_local = local;
    pthread_mutex_unlock(&g_lock);
    if (slot < 0) return -1;
    poke(g_io_pipe[1]);
    return 0;
}

static void run_stop_all(void);   /* terminal.run, below */

void berrry_bcp_stop(void) {
    run_stop_all();   /* first: a worker may still answer its connection */
    if (!g_io_running) return;
    g_io_stop = 1;
    poke(g_io_pipe[1]);
    pthread_join(g_io, NULL);
    g_io_running = 0;
    if (g_listen_fd >= 0) {
        close(g_listen_fd);
        g_listen_fd = -1;
        if (g_listen_name[0] && g_listen_name[0] != '@') unlink(g_listen_name);
    }
    g_listen_name[0] = '\0';
    if (g_io_pipe[0] >= 0) { close(g_io_pipe[0]); close(g_io_pipe[1]); }
    g_io_pipe[0] = g_io_pipe[1] = -1;
}

/* ---- JS thread ---------------------------------------------------------------- */

/* Queue one line (no newline) for a connection. done: it answers a request. */
int berrry_bcp_send(unsigned conn, const char *json, size_t len, int done) {
    int ok = 0;
    pthread_mutex_lock(&g_lock);
    BcpConn *c = conn_by_id(conn);
    if (c) {
        if (done && c->inflight > 0) c->inflight--;
        if (c->dead) {
            ok = 0;   /* the peer is gone */
        } else if (out_append(c, json, len) == 0) {
            ok = 1;
        } else {
            c->close_after = 1;   /* over the output cap: a stuck reader */
        }
    }
    pthread_mutex_unlock(&g_lock);
    if (c) poke(g_io_pipe[1]);
    return ok;
}

static void send_value(JSContext *ctx, unsigned conn, JSValue obj, int done) {
    JSValue s = JS_JSONStringify(ctx, obj, JS_UNDEFINED, JS_UNDEFINED);
    if (JS_IsException(s)) {
        JSValue exc = JS_GetException(ctx);
        JS_FreeValue(ctx, exc);
        static const char bad[] = "{\"id\":null,\"error\":{\"code\":\"internal\",\"message\":\"reply is not JSON\"}}";
        berrry_bcp_send(conn, bad, sizeof(bad) - 1, done);
        return;
    }
    size_t len = 0;
    const char *p = JS_ToCStringLen(ctx, &len, s);
    if (p) berrry_bcp_send(conn, p, len, done);
    if (p) JS_FreeCString(ctx, p);
    JS_FreeValue(ctx, s);
}

static void send_error(JSContext *ctx, unsigned conn, JSValueConst id, const char *code, const char *msg) {
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "id", JS_IsUndefined(id) ? JS_NULL : JS_DupValue(ctx, id));
    JSValue e = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, e, "code", JS_NewString(ctx, code));
    JS_SetPropertyStr(ctx, e, "message", JS_NewString(ctx, msg));
    JS_SetPropertyStr(ctx, o, "error", e);
    send_value(ctx, conn, o, 1);
    JS_FreeValue(ctx, o);
}

static void send_result(JSContext *ctx, unsigned conn, JSValueConst id, JSValue result /* consumed */) {
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "id", JS_IsUndefined(id) ? JS_NULL : JS_DupValue(ctx, id));
    JS_SetPropertyStr(ctx, o, "result", JS_IsUndefined(result) ? JS_NULL : result);
    send_value(ctx, conn, o, 1);
    JS_FreeValue(ctx, o);
}

static void conn_close_after(unsigned conn) {
    pthread_mutex_lock(&g_lock);
    BcpConn *c = conn_by_id(conn);
    if (c) c->close_after = 1;
    pthread_mutex_unlock(&g_lock);
    poke(g_io_pipe[1]);
}

/* __bcpSend(conn, json, done) -> true when the connection took it. */
static JSValue js_bcp_send(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    uint32_t conn = 0;
    if (argc < 2 || JS_ToUint32(ctx, &conn, argv[0]) != 0) return JS_FALSE;
    size_t len = 0;
    const char *s = JS_ToCStringLen(ctx, &len, argv[1]);
    if (!s) return JS_EXCEPTION;
    int done = argc > 2 && JS_ToBool(ctx, argv[2]);
    int ok = berrry_bcp_send(conn, s, len, done);
    JS_FreeCString(ctx, s);
    return JS_NewBool(ctx, ok);
}

/* __bcpLegacyFiles() -> whether the old trigger files are still honoured. */
static JSValue js_bcp_legacy(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    return JS_NewBool(ctx, berrry_legacy_triggers());
}

void berrry_bcp_install_globals(JSContext *ctx) {
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue have = JS_GetPropertyStr(ctx, global, "__bcpSend");
    if (!JS_IsFunction(ctx, have)) {
        JS_SetPropertyStr(ctx, global, "__bcpSend", JS_NewCFunction(ctx, js_bcp_send, "__bcpSend", 3));
        JS_SetPropertyStr(ctx, global, "__bcpLegacyFiles", JS_NewCFunction(ctx, js_bcp_legacy, "__bcpLegacyFiles", 0));
    }
    JS_FreeValue(ctx, have);
    JS_FreeValue(ctx, global);
}

/* ---- terminal.run ------------------------------------------------------------
 * Run one shell command as the app and answer with its exit status and
 * output (docs/control-protocol.md, "terminal.run"). The JS thread checks the
 * gates and the params, then hands the request to a worker thread that calls
 * BerrryHost.run_command (fork/exec in the host: engine/hosts/posix_run.h)
 * and answers the connection itself when the child is reaped, so a slow
 * command never holds up the JS thread. The reply is built here in C (no JS
 * off the JS thread). Gates, in order: the host has run_command; the switch
 * (BERRRY_BCP_RUN=0, Android setprop debug.vibe.bcp_run 0); Dev mode; the
 * transport (any unix-socket peer the kernel let in, or a token-authed TCP
 * peer on 127.0.0.1 while the listener is loopback-only; never bind=lan). */
#define BCP_RUN_MAX 4
#define BCP_RUN_TIMEOUT_MS 30000
#define BCP_RUN_TIMEOUT_MAX 600000
#define BCP_RUN_BYTES (1024 * 1024)
#define BCP_RUN_BYTES_MAX (16 * 1024 * 1024)

enum { RUN_FREE, RUN_RUNNING, RUN_EXITED };

typedef struct RunJob {
    unsigned conn;
    char *id_json;
    char *command, *cwd, *stdin_data;
    size_t stdin_len;
    int timeout_ms;
    size_t max_bytes;
    int (*run)(const BerrryRunRequest *req, BerrryRunResult *res);
} RunJob;

typedef struct RunSlot {
    int state;
    pthread_t thread;
    RunJob *job;
} RunSlot;

static pthread_mutex_t g_run_lock = PTHREAD_MUTEX_INITIALIZER;
static RunSlot g_run[BCP_RUN_MAX];
static volatile int g_run_cancel;

int berrry_bcp_run_enabled(void) {
    const char *v = getenv("BERRRY_BCP_RUN");
    return !(v && (!strcmp(v, "0") || !strcmp(v, "off") || !strcmp(v, "false")));
}

/* terminal.run is offered at all (the hook, the switch, Dev mode); the
 * transport check comes on top, per connection. */
int berrry_bcp_run_available(void) {
    const BerrryHost *h = berrry_engine_host();
    return h && h->run_command && berrry_bcp_run_enabled() && berrry_host_dev_mode();
}

typedef struct RunBuf { char *p; size_t n, cap; int oom; } RunBuf;

static void rb_put(RunBuf *b, const char *s, size_t n) {
    if (b->oom) return;
    if (b->n + n + 1 > b->cap) {
        size_t cap = b->cap ? b->cap : 4096;
        while (cap < b->n + n + 1) cap *= 2;
        char *p = (char *)realloc(b->p, cap);
        if (!p) { b->oom = 1; return; }
        b->p = p;
        b->cap = cap;
    }
    memcpy(b->p + b->n, s, n);
    b->n += n;
    b->p[b->n] = '\0';
}

static void rb_str(RunBuf *b, const char *s) { rb_put(b, s, strlen(s)); }

/* Length of the well-formed UTF-8 sequence at s, or 0 (an invalid byte). */
static size_t utf8_seq(const unsigned char *s, size_t n) {
    unsigned c = s[0];
    if (c < 0x80) return 1;
    size_t need;
    unsigned lo = 0x80, hi = 0xBF;
    if (c >= 0xC2 && c <= 0xDF) need = 2;
    else if (c == 0xE0) { need = 3; lo = 0xA0; }
    else if ((c >= 0xE1 && c <= 0xEC) || c == 0xEE || c == 0xEF) need = 3;
    else if (c == 0xED) { need = 3; hi = 0x9F; }   /* no surrogates */
    else if (c == 0xF0) { need = 4; lo = 0x90; }
    else if (c >= 0xF1 && c <= 0xF3) need = 4;
    else if (c == 0xF4) { need = 4; hi = 0x8F; }
    else return 0;
    if (n < need || s[1] < lo || s[1] > hi) return 0;
    for (size_t i = 2; i < need; i++) if ((s[i] & 0xC0) != 0x80) return 0;
    return need;
}

/* A JSON string of bytes read as UTF-8; each invalid byte becomes U+FFFD. */
static void rb_json_bytes(RunBuf *b, const char *data, size_t len) {
    static const char hex[] = "0123456789abcdef";
    const unsigned char *s = (const unsigned char *)data;
    rb_put(b, "\"", 1);
    size_t i = 0, run = 0;   /* run: bytes to copy as they are, flushed in one go */
    while (i < len) {
        unsigned c = s[i];
        size_t k = (c >= 0x20 && c != '"' && c != '\\') ? utf8_seq(s + i, len - i) : 0;
        if (k) { i += k; run += k; continue; }
        if (run) { rb_put(b, (const char *)s + i - run, run); run = 0; }
        if (c == '"') rb_put(b, "\\\"", 2);
        else if (c == '\\') rb_put(b, "\\\\", 2);
        else if (c == '\n') rb_put(b, "\\n", 2);
        else if (c == '\r') rb_put(b, "\\r", 2);
        else if (c == '\t') rb_put(b, "\\t", 2);
        else if (c < 0x20) {
            char u[6] = { '\\', 'u', '0', '0', hex[c >> 4], hex[c & 15] };
            rb_put(b, u, 6);
        } else rb_put(b, "\xEF\xBF\xBD", 3);   /* not UTF-8 */
        i++;
    }
    if (run) rb_put(b, (const char *)s + i - run, run);
    rb_put(b, "\"", 1);
}

static void run_job_free(RunJob *j) {
    if (!j) return;
    free(j->id_json); free(j->command); free(j->cwd); free(j->stdin_data);
    free(j);
}

static void *run_main(void *arg) {
    RunSlot *slot = (RunSlot *)arg;
    RunJob *j = slot->job;
    BerrryRunRequest req;
    memset(&req, 0, sizeof(req));
    req.command = j->command;
    req.cwd = j->cwd;
    req.stdin_data = j->stdin_data;
    req.stdin_len = j->stdin_len;
    req.timeout_ms = j->timeout_ms;
    req.max_bytes = j->max_bytes;
    req.cancel = &g_run_cancel;
    BerrryRunResult res;
    memset(&res, 0, sizeof(res));
    long long t0 = monotonic_ms();
    int rc = j->run(&req, &res);
    long long ms = monotonic_ms() - t0;

    RunBuf b = { 0 };
    char num[64];
    rb_str(&b, "{\"id\":");
    rb_str(&b, j->id_json);
    if (rc < 0) {
        res.error[sizeof(res.error) - 1] = '\0';
        const char *why = res.error[0] ? res.error : "run failed";
        rb_str(&b, ",\"error\":{\"code\":\"failed\",\"message\":");
        rb_json_bytes(&b, why, strlen(why));
        rb_str(&b, "}}");
    } else {
        rb_str(&b, ",\"result\":{\"exit\":");
        if (res.exited) snprintf(num, sizeof(num), "%d", res.exit_code);
        else snprintf(num, sizeof(num), "null");
        rb_str(&b, num);
        if (res.signal > 0) {
            snprintf(num, sizeof(num), ",\"signal\":%d", res.signal);
            rb_str(&b, num);
        }
        rb_str(&b, res.timed_out ? ",\"timed_out\":true" : ",\"timed_out\":false");
        rb_str(&b, ",\"stdout\":");
        rb_json_bytes(&b, res.out ? res.out : "", res.out_len);
        rb_str(&b, ",\"stderr\":");
        rb_json_bytes(&b, res.err ? res.err : "", res.err_len);
        rb_str(&b, res.truncated ? ",\"truncated\":true" : ",\"truncated\":false");
        snprintf(num, sizeof(num), ",\"ms\":%lld}}", ms);
        rb_str(&b, num);
    }
    free(res.out);
    free(res.err);
    if (b.oom || b.n > BCP_MAX_OUT / 2) {
        char msg[256];
        snprintf(msg, sizeof(msg), "{\"id\":%s,\"error\":{\"code\":\"too_large\",\"message\":"
                 "\"the output does not fit one reply; lower max_bytes\"}}",
                 strlen(j->id_json) < 100 ? j->id_json : "null");
        berrry_bcp_send(j->conn, msg, strlen(msg), 1);
    } else {
        berrry_bcp_send(j->conn, b.p, b.n, 1);
    }
    free(b.p);
    pthread_mutex_lock(&g_run_lock);
    slot->state = RUN_EXITED;
    pthread_mutex_unlock(&g_run_lock);
    return NULL;
}

/* Join finished workers (g_run_lock held). */
static void run_reap_locked(void) {
    for (int i = 0; i < BCP_RUN_MAX; i++) {
        if (g_run[i].state != RUN_EXITED) continue;
        pthread_join(g_run[i].thread, NULL);
        run_job_free(g_run[i].job);
        g_run[i].job = NULL;
        g_run[i].state = RUN_FREE;
    }
}

/* berrry_bcp_stop: kill every running command's process group (the host's
 * run_command sees cancel) and wait for its worker. */
static void run_stop_all(void) {
    g_run_cancel = 1;
    for (int i = 0; i < BCP_RUN_MAX; i++) {
        pthread_mutex_lock(&g_run_lock);
        int st = g_run[i].state;
        pthread_t th = g_run[i].thread;
        pthread_mutex_unlock(&g_run_lock);
        if (st == RUN_FREE) continue;
        pthread_join(th, NULL);
        pthread_mutex_lock(&g_run_lock);
        run_job_free(g_run[i].job);
        g_run[i].job = NULL;
        g_run[i].state = RUN_FREE;
        pthread_mutex_unlock(&g_run_lock);
    }
    g_run_cancel = 0;
}

static char *js_dup_str(JSContext *ctx, JSValueConst v, size_t *len_out) {
    size_t len = 0;
    const char *s = JS_ToCStringLen(ctx, &len, v);
    if (!s) return NULL;
    char *p = (char *)malloc(len + 1);
    if (p) { memcpy(p, s, len); p[len] = '\0'; }
    JS_FreeCString(ctx, s);
    if (len_out) *len_out = len;
    return p;
}

/* A number param: absent -> def; anything but a finite number >= min sets *bad. */
static double num_param(JSContext *ctx, JSValueConst params, const char *name, double def, double min, int *bad) {
    JSValue v = JS_GetPropertyStr(ctx, params, name);
    double d = def;
    if (!JS_IsUndefined(v) && !JS_IsNull(v)) {
        if (!JS_IsNumber(v) || JS_ToFloat64(ctx, &d, v) != 0 || d != d || d < min || d > 1e15) *bad = 1;
    }
    JS_FreeValue(ctx, v);
    return d;
}

static void run_request(JSContext *ctx, unsigned conn, JSValueConst id, JSValueConst params,
                        int kind, int tcp_local) {
    const BerrryHost *h = berrry_engine_host();
    if (!h || !h->run_command) {
        send_error(ctx, conn, id, "unknown_method", "terminal.run: not on this host");
        return;
    }
    if (!berrry_bcp_run_enabled()) {
        send_error(ctx, conn, id, "denied", "terminal.run is turned off (BERRRY_BCP_RUN=0 / debug.vibe.bcp_run 0)");
        return;
    }
    if (!berrry_host_dev_mode()) {
        send_error(ctx, conn, id, "denied", "terminal.run is Dev mode only");
        return;
    }
    if (kind != BCP_UNIX && !tcp_local) {
        send_error(ctx, conn, id, "denied", "terminal.run: unix socket or loopback TCP only, never the LAN");
        return;
    }
    JSValue cv = JS_GetPropertyStr(ctx, params, "command");
    JSValue dv = JS_GetPropertyStr(ctx, params, "cwd");
    JSValue sv = JS_GetPropertyStr(ctx, params, "stdin");
    int bad = 0;
    double timeout = num_param(ctx, params, "timeout_ms", BCP_RUN_TIMEOUT_MS, 1, &bad);
    double max_bytes = num_param(ctx, params, "max_bytes", BCP_RUN_BYTES, 0, &bad);
    const char *why = NULL;
    if (!JS_IsString(cv)) why = "command: a string";
    else if (!JS_IsUndefined(dv) && !JS_IsNull(dv) && !JS_IsString(dv)) why = "cwd: a string";
    else if (!JS_IsUndefined(sv) && !JS_IsNull(sv) && !JS_IsString(sv)) why = "stdin: a string";
    else if (bad) why = "timeout_ms, max_bytes: numbers (timeout_ms >= 1, max_bytes >= 0)";
    RunJob *j = NULL;
    if (!why) {
        j = (RunJob *)calloc(1, sizeof(RunJob));
        if (j) {
            size_t cl = 0;
            j->command = js_dup_str(ctx, cv, &cl);
            if (j->command && (!cl || strlen(j->command) != cl)) why = "command: a non-empty string without NUL";
            if (JS_IsString(dv)) {
                size_t dl = 0;
                j->cwd = js_dup_str(ctx, dv, &dl);
                if (j->cwd && strlen(j->cwd) != dl) why = "cwd: no NUL";
            }
            if (JS_IsString(sv)) j->stdin_data = js_dup_str(ctx, sv, &j->stdin_len);
            JSValue is = JS_JSONStringify(ctx, id, JS_UNDEFINED, JS_UNDEFINED);
            if (JS_IsString(is)) j->id_json = js_dup_str(ctx, is, NULL);
            else if (JS_IsException(is)) JS_FreeValue(ctx, JS_GetException(ctx));
            JS_FreeValue(ctx, is);
            if (!j->id_json) j->id_json = strdup("null");
            j->timeout_ms = timeout > BCP_RUN_TIMEOUT_MAX ? BCP_RUN_TIMEOUT_MAX : (int)timeout;
            j->max_bytes = max_bytes > BCP_RUN_BYTES_MAX ? BCP_RUN_BYTES_MAX : (size_t)max_bytes;
            j->conn = conn;
            j->run = h->run_command;
            if (!why && (!j->command || !j->id_json || (JS_IsString(dv) && !j->cwd) ||
                         (JS_IsString(sv) && !j->stdin_data)))
                why = "out of memory";
        } else {
            why = "out of memory";
        }
    }
    JS_FreeValue(ctx, cv);
    JS_FreeValue(ctx, dv);
    JS_FreeValue(ctx, sv);
    if (why) {
        send_error(ctx, conn, id, "invalid_params", why);
        run_job_free(j);
        return;
    }
    pthread_mutex_lock(&g_run_lock);
    run_reap_locked();
    int slot = -1;
    for (int i = 0; i < BCP_RUN_MAX; i++) if (g_run[i].state == RUN_FREE) { slot = i; break; }
    if (slot >= 0) {
        g_run[slot].job = j;
        g_run[slot].state = RUN_RUNNING;
        if (pthread_create(&g_run[slot].thread, NULL, run_main, &g_run[slot]) != 0) {
            g_run[slot].job = NULL;
            g_run[slot].state = RUN_FREE;
            slot = -2;
        }
    }
    pthread_mutex_unlock(&g_run_lock);
    if (slot == -1) {
        char msg[96];
        snprintf(msg, sizeof(msg), "%d terminal.run commands already running", BCP_RUN_MAX);
        send_error(ctx, conn, id, "busy", msg);
        run_job_free(j);
    } else if (slot == -2) {
        send_error(ctx, conn, id, "failed", "cannot start a worker thread");
        run_job_free(j);
    }
}

static int bus_dispatch(JSContext *ctx, const char *event, JSValueConst data) {
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue bus = JS_GetPropertyStr(ctx, global, "__bus");
    JSValue fn = JS_IsObject(bus) ? JS_GetPropertyStr(ctx, bus, "dispatch") : JS_UNDEFINED;
    int n = -1;
    if (JS_IsFunction(ctx, fn)) {
        JSValue args[2] = { JS_NewString(ctx, event), JS_DupValue(ctx, data) };
        JSValue v = JS_Call(ctx, fn, bus, 2, args);
        if (JS_IsException(v)) dump_exception(ctx);
        else { int32_t k = 0; JS_ToInt32(ctx, &k, v); n = k; }
        JS_FreeValue(ctx, v);
        JS_FreeValue(ctx, args[0]);
        JS_FreeValue(ctx, args[1]);
    }
    JS_FreeValue(ctx, fn);
    JS_FreeValue(ctx, bus);
    JS_FreeValue(ctx, global);
    return n;
}

static void handle_line(JSContext *ctx, JSValueConst env_proto, const char *module_root,
                        unsigned conn, int kind, int authed, unsigned uid, int tcp_local,
                        const char *line, size_t len) {
    JSValue req = JS_ParseJSON(ctx, line, len, "<bcp>");
    if (JS_IsException(req)) {
        JSValue exc = JS_GetException(ctx);
        JS_FreeValue(ctx, exc);
        send_error(ctx, conn, JS_NULL, "parse_error", "request is not JSON");
        if (!authed) conn_close_after(conn);
        return;
    }
    if (!JS_IsObject(req) || JS_IsArray(ctx, req)) {
        send_error(ctx, conn, JS_NULL, "invalid_request", "request must be an object");
        JS_FreeValue(ctx, req);
        if (!authed) conn_close_after(conn);
        return;
    }
    JSValue id = JS_GetPropertyStr(ctx, req, "id");
    if (!JS_IsNumber(id) && !JS_IsString(id) && !JS_IsNull(id) && !JS_IsUndefined(id)) {
        JS_FreeValue(ctx, id);
        id = JS_NULL;
    }
    JSValue mv = JS_GetPropertyStr(ctx, req, "method");
    const char *method = JS_IsString(mv) ? JS_ToCString(ctx, mv) : NULL;
    JSValue params = JS_GetPropertyStr(ctx, req, "params");
    if (JS_IsUndefined(params) || JS_IsNull(params)) {
        JS_FreeValue(ctx, params);
        params = JS_NewObject(ctx);
    }
    if (!method || !*method) {
        send_error(ctx, conn, id, "invalid_request", "method must be a string");
        if (!authed) conn_close_after(conn);
        goto out;
    }
    if (!JS_IsObject(params) || JS_IsArray(ctx, params)) {
        send_error(ctx, conn, id, "invalid_params", "params must be an object");
        goto out;
    }
    if (!strcmp(method, "auth")) {
        if (authed) { send_result(ctx, conn, id, JS_NewObject(ctx)); goto out; }
        JSValue tv = JS_GetPropertyStr(ctx, params, "token");
        size_t tl = 0;
        const char *tok = JS_IsString(tv) ? JS_ToCStringLen(ctx, &tl, tv) : NULL;
        int ok = tok && berrry_bridge_net_token_ok(tok, tl);
        if (tok) JS_FreeCString(ctx, tok);
        JS_FreeValue(ctx, tv);
        if (ok) {
            pthread_mutex_lock(&g_lock);
            BcpConn *c = conn_by_id(conn);
            if (c) c->authed = 1;
            pthread_mutex_unlock(&g_lock);
            send_result(ctx, conn, id, JS_NewObject(ctx));
        } else {
            send_error(ctx, conn, id, "denied", "bad or missing token");
            conn_close_after(conn);
        }
        goto out;
    }
    if (!authed) {
        send_error(ctx, conn, id, "denied", "auth first");
        conn_close_after(conn);
        goto out;
    }
    if (!strcmp(method, "terminal.run")) {
        run_request(ctx, conn, id, params, kind, tcp_local);
        goto out;
    }
    /* A method the host answers itself (Android: testbed.render). */
    const BerrryHost *h = berrry_engine_host();
    if (h && h->bcp_method) {
        JSValue result = JS_UNDEFINED;
        char err[256] = "";
        int r = h->bcp_method(ctx, method, params, &result, err, sizeof(err));
        if (r > 0) { send_result(ctx, conn, id, result); goto out; }
        if (r < 0) {
            JS_FreeValue(ctx, result);
            send_error(ctx, conn, id, "failed", err[0] ? err : "host method failed");
            goto out;
        }
    }
    if (!berrry_bridge_service(ctx, env_proto, module_root)) {
        send_error(ctx, conn, id, "unavailable", "the bridge service is not running");
        goto out;
    }
    {
        JSValue r = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, r, "conn", JS_NewUint32(ctx, conn));
        JS_SetPropertyStr(ctx, r, "id", JS_DupValue(ctx, id));
        JS_SetPropertyStr(ctx, r, "method", JS_NewString(ctx, method));
        JS_SetPropertyStr(ctx, r, "params", JS_DupValue(ctx, params));
        JSValue peer = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, peer, "transport", JS_NewString(ctx, kind == BCP_UNIX ? "unix" : "tcp"));
        if (kind == BCP_UNIX) JS_SetPropertyStr(ctx, peer, "uid", JS_NewUint32(ctx, uid));
        JS_SetPropertyStr(ctx, r, "peer", peer);
        /* Methods answered in C for this peer, for hello. */
        JSValue hm = JS_NewArray(ctx);
        if (berrry_bcp_run_available() && (kind == BCP_UNIX || tcp_local))
            JS_SetPropertyUint32(ctx, hm, 0, JS_NewString(ctx, "terminal.run"));
        JS_SetPropertyStr(ctx, r, "hostMethods", hm);
        /* hello's build: {native, js, mode, platform} (engine/boot.c). */
        if (!strcmp(method, "hello")) JS_SetPropertyStr(ctx, r, "build", berrry_build_info(ctx, module_root));
        int n = bus_dispatch(ctx, "bcp_request", r);
        JS_FreeValue(ctx, r);
        if (n <= 0) send_error(ctx, conn, id, "unavailable", "nothing handles bcp_request");
    }
out:
    if (method) JS_FreeCString(ctx, method);
    JS_FreeValue(ctx, mv);
    JS_FreeValue(ctx, params);
    JS_FreeValue(ctx, id);
    JS_FreeValue(ctx, req);
}

int berrry_bcp_drain(JSContext *ctx, JSValueConst env_proto, const char *module_root) {
    if (!g_io_running || !ctx) return 0;
    berrry_bcp_install_globals(ctx);
    int done = 0;
    for (;;) {
        pthread_mutex_lock(&g_lock);
        BcpItem *it = g_head;
        if (it) { g_head = it->next; if (!g_head) g_tail = NULL; }
        int kind = 0, authed = 0, tcp_local = 0;
        unsigned uid = 0;
        BcpConn *c = it ? conn_by_id(it->conn) : NULL;
        if (c) { kind = c->kind; authed = c->authed; uid = c->uid; tcp_local = c->tcp_local; }
        pthread_mutex_unlock(&g_lock);
        if (!it) break;
        if (c) {
            handle_line(ctx, env_proto, module_root, it->conn, kind, authed, uid, tcp_local, it->line, it->len);
            drain_jobs(ctx);
            done++;
        }
        free(it->line);
        free(it);
    }
    return done;
}
