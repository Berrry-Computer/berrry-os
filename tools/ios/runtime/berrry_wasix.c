// berrry_wasix.c: WASIX socket imports for the iOS wasm3 host.
//
// Included by wasm3's source/m3_api_wasi.c (one translation unit, so it sees
// errno_to_wasi, copy_iov_to_host and the thread's wasi_context). Copied into
// the wasm3 checkout by tools/ios/build-command-frameworks.sh.
//
// Model: a WASIX socket descriptor IS the host BSD socket descriptor, the
// same way a-Shell's wasm3 hands out host file descriptors. TLS stays inside
// the wasm program. Every blocking wait (connect, accept, recv, send, poll,
// futex) runs as 100 ms poll() slices that check the command's cancel hook,
// so Ctrl-C ends a program stuck on the network. Sockets a program leaves
// open are closed when it returns (berrry_wasix_close_sockets).
//
// ABI: module "wasix_32v1" (wasix-libc v2026-07-30.1) plus the preview1
// sock_recv / sock_send / sock_shutdown / poll_oneoff / sched_yield.

#include <dlfcn.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/un.h>

#define WX_CANCELLED "command cancelled"
#define WX_ADDR_PORT_SIZE 110
#define WX_ADDR_IP_SIZE 18
#define WX_SLICE_MS 100

static M3Result SuppressLookupFailure(M3Result i_result);

// ---- cancellation -------------------------------------------------------

static int (*wx_cancel_hook)(void);
static pthread_once_t wx_cancel_once = PTHREAD_ONCE_INIT;
static void wx_find_cancel_hook(void) {
    wx_cancel_hook = (int (*)(void))dlsym(RTLD_DEFAULT, "berrry_command_cancelled");
}
static int wx_cancelled(void) {
    pthread_once(&wx_cancel_once, wx_find_cancel_hook);
    return wx_cancel_hook && wx_cancel_hook();
}

static int64_t wx_now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

// Wait for events on fd, timeout_ms < 0 = forever.
// Returns revents (> 0), 0 on timeout, -1 if the command was cancelled,
// -2 on a poll error (errno set).
static int wx_wait(int fd, short events, int64_t timeout_ms) {
    int64_t deadline = timeout_ms < 0 ? -1 : wx_now_ms() + timeout_ms;
    for (;;) {
        if (wx_cancelled()) return -1;
        int slice = WX_SLICE_MS;
        if (deadline >= 0) {
            int64_t left = deadline - wx_now_ms();
            if (left <= 0) return 0;
            if (left < slice) slice = (int)left;
        }
        struct pollfd p = { .fd = fd, .events = events, .revents = 0 };
        int r = poll(&p, 1, slice);
        if (r > 0) return p.revents;
        if (r < 0 && errno != EINTR) return -2;
    }
}

// ---- sockets owned by this thread's wasm program -------------------------

typedef struct {
    int fd;
    int64_t connect_ms;  // WASIX CONNECT_TIMEOUT, -1 = none
    int64_t accept_ms;   // WASIX ACCEPT_TIMEOUT, -1 = none
} wx_sock;

static __thread wx_sock* wx_socks;
static __thread int wx_nsocks, wx_capsocks;

static wx_sock* wx_find(int fd) {
    for (int i = 0; i < wx_nsocks; i++) if (wx_socks[i].fd == fd) return &wx_socks[i];
    return NULL;
}

static void wx_track(int fd) {
    if (wx_find(fd)) return;
    if (wx_nsocks == wx_capsocks) {
        int cap = wx_capsocks ? wx_capsocks * 2 : 16;
        wx_sock* grown = realloc(wx_socks, cap * sizeof(wx_sock));
        if (!grown) return;
        wx_socks = grown; wx_capsocks = cap;
    }
    wx_socks[wx_nsocks++] = (wx_sock){ fd, -1, -1 };
}

// Called from fd_close: the descriptor number may be reused by someone else.
static void berrry_wasix_forget(int fd) {
    for (int i = 0; i < wx_nsocks; i++) {
        if (wx_socks[i].fd == fd) { wx_socks[i] = wx_socks[--wx_nsocks]; return; }
    }
}

static int berrry_wasix_is_socket(int fd) { return wx_find(fd) != NULL; }

// Called by shell_cmds_ios/wasm3.c when the program returns, exits or traps.
void berrry_wasix_close_sockets(void) {
    for (int i = 0; i < wx_nsocks; i++) close(wx_socks[i].fd);
    free(wx_socks);
    wx_socks = NULL; wx_nsocks = wx_capsocks = 0;
}

static int wx_blocking(int fd) {
    int fl = fcntl(fd, F_GETFL);
    return fl >= 0 && !(fl & O_NONBLOCK);
}

static int64_t wx_sock_timeout_ms(int fd, int name) {
    struct timeval tv = {0};
    socklen_t len = sizeof(tv);
    if (getsockopt(fd, SOL_SOCKET, name, &tv, &len) || (!tv.tv_sec && !tv.tv_usec)) return -1;
    return (int64_t)tv.tv_sec * 1000 + tv.tv_usec / 1000;
}

// ---- errors and addresses ------------------------------------------------

static __wasi_errno_t wx_errno(int e) {
    switch (e) {
    case EADDRINUSE:      return __WASI_ERRNO_ADDRINUSE;
    case EADDRNOTAVAIL:   return __WASI_ERRNO_ADDRNOTAVAIL;
    case EAFNOSUPPORT:    return __WASI_ERRNO_AFNOSUPPORT;
    case EALREADY:        return __WASI_ERRNO_ALREADY;
    case ECONNABORTED:    return __WASI_ERRNO_CONNABORTED;
    case ECONNREFUSED:    return __WASI_ERRNO_CONNREFUSED;
    case ECONNRESET:      return __WASI_ERRNO_CONNRESET;
    case EDESTADDRREQ:    return __WASI_ERRNO_DESTADDRREQ;
    case EHOSTUNREACH:    return __WASI_ERRNO_HOSTUNREACH;
    case EINPROGRESS:     return __WASI_ERRNO_INPROGRESS;
    case EISCONN:         return __WASI_ERRNO_ISCONN;
    case EMSGSIZE:        return __WASI_ERRNO_MSGSIZE;
    case ENETDOWN:        return __WASI_ERRNO_NETDOWN;
    case ENETRESET:       return __WASI_ERRNO_NETRESET;
    case ENETUNREACH:     return __WASI_ERRNO_NETUNREACH;
    case ENOBUFS:         return __WASI_ERRNO_NOBUFS;
    case ENOPROTOOPT:     return __WASI_ERRNO_NOPROTOOPT;
    case ENOTCONN:        return __WASI_ERRNO_NOTCONN;
    case ENOTSOCK:        return __WASI_ERRNO_NOTSOCK;
    case EOPNOTSUPP:      return __WASI_ERRNO_NOTSUP;
    case EPROTONOSUPPORT: return __WASI_ERRNO_PROTONOSUPPORT;
    case EPROTOTYPE:      return __WASI_ERRNO_PROTOTYPE;
    case ETIMEDOUT:       return __WASI_ERRNO_TIMEDOUT;
    case EHOSTDOWN:       return __WASI_ERRNO_HOSTUNREACH;
    default:              return errno_to_wasi(e);
    }
}

// __wasi_addr_port_t: tag u8 @0, union @2. inet4: port u16 (host order) @2,
// 4 address bytes @4. inet6: port @2, 16 bytes @4, flow_info1/0 @20/22,
// scope_id1/0 @24/26. unix: path bytes @2 (108).
static int wx_addr_from_wasi(const uint8_t* a, struct sockaddr_storage* ss, socklen_t* len) {
    memset(ss, 0, sizeof(*ss));
    uint16_t port; memcpy(&port, a + 2, 2);
    if (a[0] == 1) {
        struct sockaddr_in* in = (struct sockaddr_in*)ss;
        in->sin_len = sizeof(*in);
        in->sin_family = AF_INET;
        in->sin_port = htons(port);
        memcpy(&in->sin_addr, a + 4, 4);
        *len = sizeof(*in);
        return 0;
    }
    if (a[0] == 2) {
        struct sockaddr_in6* in6 = (struct sockaddr_in6*)ss;
        uint16_t f1, f0, s1, s0;
        memcpy(&f1, a + 20, 2); memcpy(&f0, a + 22, 2); memcpy(&s1, a + 24, 2); memcpy(&s0, a + 26, 2);
        in6->sin6_len = sizeof(*in6);
        in6->sin6_family = AF_INET6;
        in6->sin6_port = htons(port);
        memcpy(&in6->sin6_addr, a + 4, 16);
        in6->sin6_flowinfo = (uint32_t)f1 << 16 | f0;
        in6->sin6_scope_id = (uint32_t)s1 << 16 | s0;
        *len = sizeof(*in6);
        return 0;
    }
    if (a[0] == 3) {
        struct sockaddr_un* un = (struct sockaddr_un*)ss;
        size_t n = strnlen((const char*)a + 2, WX_ADDR_PORT_SIZE - 2);
        if (n >= sizeof(un->sun_path)) return -1;
        un->sun_family = AF_UNIX;
        memcpy(un->sun_path, a + 2, n);
        un->sun_len = (uint8_t)(offsetof(struct sockaddr_un, sun_path) + n + 1);
        *len = un->sun_len;
        return 0;
    }
    return -1;
}

static void wx_addr_to_wasi(const struct sockaddr* sa, socklen_t len, uint8_t* a) {
    memset(a, 0, WX_ADDR_PORT_SIZE);
    if (sa->sa_family == AF_INET && len >= sizeof(struct sockaddr_in)) {
        const struct sockaddr_in* in = (const struct sockaddr_in*)sa;
        uint16_t port = ntohs(in->sin_port);
        a[0] = 1; memcpy(a + 2, &port, 2); memcpy(a + 4, &in->sin_addr, 4);
    } else if (sa->sa_family == AF_INET6 && len >= sizeof(struct sockaddr_in6)) {
        const struct sockaddr_in6* in6 = (const struct sockaddr_in6*)sa;
        uint16_t port = ntohs(in6->sin6_port);
        uint16_t f1 = in6->sin6_flowinfo >> 16, f0 = in6->sin6_flowinfo & 0xffff;
        uint16_t s1 = in6->sin6_scope_id >> 16, s0 = in6->sin6_scope_id & 0xffff;
        a[0] = 2; memcpy(a + 2, &port, 2); memcpy(a + 4, &in6->sin6_addr, 16);
        memcpy(a + 20, &f1, 2); memcpy(a + 22, &f0, 2); memcpy(a + 24, &s1, 2); memcpy(a + 26, &s0, 2);
    } else if (sa->sa_family == AF_UNIX) {
        const struct sockaddr_un* un = (const struct sockaddr_un*)sa;
        a[0] = 3;
        size_t n = len > offsetof(struct sockaddr_un, sun_path) ? len - offsetof(struct sockaddr_un, sun_path) : 0;
        if (n > WX_ADDR_PORT_SIZE - 3) n = WX_ADDR_PORT_SIZE - 3;
        memcpy(a + 2, un->sun_path, n);
    }
}

static void wx_nosigpipe(int fd) {
    int one = 1;
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof(one));
}

// ---- socket lifecycle ----------------------------------------------------

static m3ApiRawFunction(m3_wasix_sock_open)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, af)
    m3ApiGetArg      (uint32_t, type)
    m3ApiGetArg      (uint32_t, proto)
    m3ApiGetArgMem   (uint32_t*, out)
    m3ApiCheckMem(out, 4);

    int domain = af == 1 ? AF_INET : af == 2 ? AF_INET6 : af == 3 ? AF_UNIX : -1;
    int kind = type == 1 ? SOCK_STREAM : type == 2 ? SOCK_DGRAM : type == 3 ? SOCK_RAW : type == 4 ? SOCK_SEQPACKET : -1;
    if (domain < 0) m3ApiReturn(__WASI_ERRNO_AFNOSUPPORT);
    if (kind < 0) m3ApiReturn(__WASI_ERRNO_PROTOTYPE);
    if (domain == AF_UNIX) proto = 0;
    int fd = socket(domain, kind, (int)proto);
    if (fd < 0) m3ApiReturn(wx_errno(errno));
    wx_nosigpipe(fd);
    wx_track(fd);
    m3ApiWriteMem32(out, fd);
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

static m3ApiRawFunction(m3_wasix_sock_bind)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, fd)
    m3ApiGetArgMem   (const uint8_t*, addr)
    m3ApiCheckMem(addr, WX_ADDR_PORT_SIZE);
    struct sockaddr_storage ss; socklen_t len;
    if (wx_addr_from_wasi(addr, &ss, &len)) m3ApiReturn(__WASI_ERRNO_AFNOSUPPORT);
    if (bind((int)fd, (struct sockaddr*)&ss, len)) m3ApiReturn(wx_errno(errno));
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

static m3ApiRawFunction(m3_wasix_sock_listen)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, fd)
    m3ApiGetArg      (uint32_t, backlog)
    if (listen((int)fd, (int)backlog)) m3ApiReturn(wx_errno(errno));
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

static m3ApiRawFunction(m3_wasix_sock_accept_v2)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, fd)
    m3ApiGetArg      (uint32_t, fdflags)
    m3ApiGetArgMem   (uint32_t*, out)
    m3ApiGetArgMem   (uint8_t*, addr)
    m3ApiCheckMem(out, 4);
    m3ApiCheckMem(addr, WX_ADDR_PORT_SIZE);

    if (wx_blocking((int)fd)) {
        wx_sock* s = wx_find((int)fd);
        int r = wx_wait((int)fd, POLLIN, s ? s->accept_ms : -1);
        if (r == -1) m3ApiTrap(WX_CANCELLED);
        if (r == 0) m3ApiReturn(__WASI_ERRNO_TIMEDOUT);
        if (r == -2) m3ApiReturn(wx_errno(errno));
    }
    struct sockaddr_storage ss; socklen_t len = sizeof(ss);
    int conn = accept((int)fd, (struct sockaddr*)&ss, &len);
    if (conn < 0) m3ApiReturn(wx_errno(errno));
    // BSD accept() inherits O_NONBLOCK; WASIX wants exactly fdflags.
    int fl = fcntl(conn, F_GETFL);
    if (fl >= 0) fcntl(conn, F_SETFL, (fdflags & __WASI_FDFLAGS_NONBLOCK) ? (fl | O_NONBLOCK) : (fl & ~O_NONBLOCK));
    wx_nosigpipe(conn);
    wx_track(conn);
    m3ApiWriteMem32(out, conn);
    wx_addr_to_wasi((struct sockaddr*)&ss, len, addr);
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

static m3ApiRawFunction(m3_wasix_sock_connect)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, fd)
    m3ApiGetArgMem   (const uint8_t*, addr)
    m3ApiCheckMem(addr, WX_ADDR_PORT_SIZE);
    struct sockaddr_storage ss; socklen_t len;
    if (wx_addr_from_wasi(addr, &ss, &len)) m3ApiReturn(__WASI_ERRNO_AFNOSUPPORT);

    int sock = (int)fd;
    int fl = fcntl(sock, F_GETFL);
    if (fl < 0) m3ApiReturn(wx_errno(errno));
    if (fl & O_NONBLOCK) {
        if (connect(sock, (struct sockaddr*)&ss, len)) m3ApiReturn(wx_errno(errno));
        m3ApiReturn(__WASI_ERRNO_SUCCESS);
    }
    // Blocking connect, done as a non-blocking one we can cancel.
    fcntl(sock, F_SETFL, fl | O_NONBLOCK);
    __wasi_errno_t err = __WASI_ERRNO_SUCCESS;
    if (connect(sock, (struct sockaddr*)&ss, len)) {
        if (errno != EINPROGRESS) {
            err = wx_errno(errno);
        } else {
            wx_sock* s = wx_find(sock);
            int r = wx_wait(sock, POLLOUT, s ? s->connect_ms : -1);
            if (r == -1) { fcntl(sock, F_SETFL, fl); m3ApiTrap(WX_CANCELLED); }
            if (r == 0) err = __WASI_ERRNO_TIMEDOUT;
            else if (r == -2) err = wx_errno(errno);
            else {
                int so = 0; socklen_t sl = sizeof(so);
                getsockopt(sock, SOL_SOCKET, SO_ERROR, &so, &sl);
                if (so) err = wx_errno(so);
            }
        }
    }
    fcntl(sock, F_SETFL, fl);
    m3ApiReturn(err);
}

static m3ApiRawFunction(m3_wasix_sock_addr_local)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, fd)
    m3ApiGetArgMem   (uint8_t*, addr)
    m3ApiCheckMem(addr, WX_ADDR_PORT_SIZE);
    struct sockaddr_storage ss; socklen_t len = sizeof(ss);
    if (getsockname((int)fd, (struct sockaddr*)&ss, &len)) m3ApiReturn(wx_errno(errno));
    wx_addr_to_wasi((struct sockaddr*)&ss, len, addr);
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

static m3ApiRawFunction(m3_wasix_sock_addr_peer)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, fd)
    m3ApiGetArgMem   (uint8_t*, addr)
    m3ApiCheckMem(addr, WX_ADDR_PORT_SIZE);
    struct sockaddr_storage ss; socklen_t len = sizeof(ss);
    if (getpeername((int)fd, (struct sockaddr*)&ss, &len)) m3ApiReturn(wx_errno(errno));
    wx_addr_to_wasi((struct sockaddr*)&ss, len, addr);
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

static m3ApiRawFunction(m3_wasix_sock_status)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, fd)
    m3ApiGetArgMem   (uint8_t*, out)
    m3ApiCheckMem(out, 1);
    int so = 0; socklen_t sl = sizeof(so);
    if (fcntl((int)fd, F_GETFL) < 0) *out = 2;               // closed
    else if (!getsockopt((int)fd, SOL_SOCKET, SO_ERROR, &so, &sl) && so) *out = 3;  // failed
    else *out = 1;                                           // opened
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

static m3ApiRawFunction(m3_wasix_sock_shutdown)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, fd)
    m3ApiGetArg      (uint32_t, how)
    int h = (how & __WASI_SDFLAGS_RD) && (how & __WASI_SDFLAGS_WR) ? SHUT_RDWR
          : (how & __WASI_SDFLAGS_RD) ? SHUT_RD : SHUT_WR;
    if (shutdown((int)fd, h)) m3ApiReturn(wx_errno(errno));
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

// ---- socket options ------------------------------------------------------
// The WASIX option numbers are wasix-libc's SO_* values (sock_option enum).

typedef struct { int level, name, byte; } wx_opt;

static int wx_flag_opt(uint32_t opt, wx_opt* o) {
    o->byte = 0;
    switch (opt) {
    case 1:  *o = (wx_opt){ SOL_SOCKET, SO_REUSEPORT, 0 }; return 0;
    case 2:  *o = (wx_opt){ SOL_SOCKET, SO_REUSEADDR, 0 }; return 0;
    case 3:  *o = (wx_opt){ IPPROTO_TCP, TCP_NODELAY, 0 }; return 0;
    case 4:  *o = (wx_opt){ SOL_SOCKET, SO_DONTROUTE, 0 }; return 0;
    case 5:  *o = (wx_opt){ IPPROTO_IPV6, IPV6_V6ONLY, 0 }; return 0;
    case 6:  *o = (wx_opt){ SOL_SOCKET, SO_BROADCAST, 0 }; return 0;
    case 7:  *o = (wx_opt){ IPPROTO_IP, IP_MULTICAST_LOOP, 1 }; return 0;
    case 8:  *o = (wx_opt){ IPPROTO_IPV6, IPV6_MULTICAST_LOOP, 0 }; return 0;
    case 10: *o = (wx_opt){ SOL_SOCKET, SO_ACCEPTCONN, 0 }; return 0;
    case 12: *o = (wx_opt){ SOL_SOCKET, SO_KEEPALIVE, 0 }; return 0;
    case 14: *o = (wx_opt){ SOL_SOCKET, SO_OOBINLINE, 0 }; return 0;
    default: return -1;
    }
}

static int wx_size_opt(uint32_t opt, wx_opt* o) {
    switch (opt) {
    case 15: *o = (wx_opt){ SOL_SOCKET, SO_RCVBUF, 0 }; return 0;
    case 16: *o = (wx_opt){ SOL_SOCKET, SO_SNDBUF, 0 }; return 0;
    case 17: *o = (wx_opt){ SOL_SOCKET, SO_RCVLOWAT, 0 }; return 0;
    case 18: *o = (wx_opt){ SOL_SOCKET, SO_SNDLOWAT, 0 }; return 0;
    case 23: *o = (wx_opt){ IPPROTO_IP, IP_TTL, 0 }; return 0;
    case 24: *o = (wx_opt){ IPPROTO_IP, IP_MULTICAST_TTL, 1 }; return 0;
    default: return -1;
    }
}

static int wx_setopt_int(int fd, wx_opt o, uint64_t v) {
    if (o.byte) { unsigned char b = (unsigned char)v; return setsockopt(fd, o.level, o.name, &b, sizeof(b)); }
    int i = (int)v;
    return setsockopt(fd, o.level, o.name, &i, sizeof(i));
}

static int wx_getopt_int(int fd, wx_opt o, uint64_t* v) {
    if (o.byte) {
        unsigned char b = 0; socklen_t l = sizeof(b);
        if (getsockopt(fd, o.level, o.name, &b, &l)) return -1;
        *v = b; return 0;
    }
    int i = 0; socklen_t l = sizeof(i);
    if (getsockopt(fd, o.level, o.name, &i, &l)) return -1;
    *v = (uint64_t)(uint32_t)i; return 0;
}

static m3ApiRawFunction(m3_wasix_sock_set_opt_flag)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, fd)
    m3ApiGetArg      (uint32_t, opt)
    m3ApiGetArg      (uint32_t, flag)
    if (opt == 0) m3ApiReturn(__WASI_ERRNO_SUCCESS);  // NOOP (SO_MARK and friends)
    wx_opt o;
    if (opt == 10 || wx_flag_opt(opt, &o)) m3ApiReturn(__WASI_ERRNO_NOPROTOOPT);
    if (wx_setopt_int((int)fd, o, flag ? 1 : 0)) m3ApiReturn(wx_errno(errno));
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

static m3ApiRawFunction(m3_wasix_sock_get_opt_flag)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, fd)
    m3ApiGetArg      (uint32_t, opt)
    m3ApiGetArgMem   (uint8_t*, out)
    m3ApiCheckMem(out, 1);
    wx_opt o; uint64_t v = 0;
    if (wx_flag_opt(opt, &o)) m3ApiReturn(__WASI_ERRNO_NOPROTOOPT);
    if (wx_getopt_int((int)fd, o, &v)) m3ApiReturn(wx_errno(errno));
    *out = v ? 1 : 0;
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

static m3ApiRawFunction(m3_wasix_sock_set_opt_size)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, fd)
    m3ApiGetArg      (uint32_t, opt)
    m3ApiGetArg      (uint64_t, size)
    if (opt == 0) m3ApiReturn(__WASI_ERRNO_SUCCESS);
    wx_opt o;
    if (wx_size_opt(opt, &o)) m3ApiReturn(__WASI_ERRNO_NOPROTOOPT);
    if (wx_setopt_int((int)fd, o, size)) m3ApiReturn(wx_errno(errno));
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

static m3ApiRawFunction(m3_wasix_sock_get_opt_size)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, fd)
    m3ApiGetArg      (uint32_t, opt)
    m3ApiGetArgMem   (uint64_t*, out)
    m3ApiCheckMem(out, 8);
    uint64_t v = 0;
    int sock = (int)fd;
    if (opt == 11) {            // LAST_ERROR = SO_ERROR, reported as a WASI errno
        int so = 0; socklen_t sl = sizeof(so);
        if (getsockopt(sock, SOL_SOCKET, SO_ERROR, &so, &sl)) m3ApiReturn(wx_errno(errno));
        v = so ? wx_errno(so) : 0;
    } else if (opt == 25 || opt == 26) {  // TYPE / PROTO
        int t = 0; socklen_t tl = sizeof(t);
        if (getsockopt(sock, SOL_SOCKET, SO_TYPE, &t, &tl)) m3ApiReturn(wx_errno(errno));
        if (opt == 25) v = t == SOCK_STREAM ? 1 : t == SOCK_DGRAM ? 2 : t == SOCK_RAW ? 3 : 4;
        else v = t == SOCK_STREAM ? 6 : t == SOCK_DGRAM ? 17 : 0;
    } else {
        wx_opt o;
        if (wx_size_opt(opt, &o)) m3ApiReturn(__WASI_ERRNO_NOPROTOOPT);
        if (wx_getopt_int(sock, o, &v)) m3ApiReturn(wx_errno(errno));
    }
    memcpy(out, &v, 8);
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

// __wasi_option_timestamp_t: tag u8 @0 (0 none, 1 some), nanoseconds u64 @8.
static m3ApiRawFunction(m3_wasix_sock_set_opt_time)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, fd)
    m3ApiGetArg      (uint32_t, opt)
    m3ApiGetArgMem   (const uint8_t*, ts)
    m3ApiCheckMem(ts, 16);
    uint64_t ns = 0;
    int some = ts[0] == 1;
    if (some) memcpy(&ns, ts + 8, 8);
    int sock = (int)fd;
    if (opt == 19 || opt == 20) {   // RECV_TIMEOUT / SEND_TIMEOUT
        struct timeval tv = { .tv_sec = some ? (time_t)(ns / 1000000000ULL) : 0,
                              .tv_usec = some ? (suseconds_t)((ns % 1000000000ULL) / 1000) : 0 };
        if (some && !tv.tv_sec && !tv.tv_usec) tv.tv_usec = 1;
        if (setsockopt(sock, SOL_SOCKET, opt == 19 ? SO_RCVTIMEO : SO_SNDTIMEO, &tv, sizeof(tv)))
            m3ApiReturn(wx_errno(errno));
    } else if (opt == 13) {          // LINGER
        struct linger l = { .l_onoff = some, .l_linger = (int)(ns / 1000000000ULL) };
        if (setsockopt(sock, SOL_SOCKET, SO_LINGER, &l, sizeof(l))) m3ApiReturn(wx_errno(errno));
    } else if (opt == 21 || opt == 22) {  // CONNECT_TIMEOUT / ACCEPT_TIMEOUT: enforced here
        wx_sock* s = wx_find(sock);
        if (!s) m3ApiReturn(__WASI_ERRNO_NOTSOCK);
        int64_t ms = some ? (int64_t)(ns / 1000000ULL) : -1;
        if (opt == 21) s->connect_ms = ms; else s->accept_ms = ms;
    } else {
        m3ApiReturn(__WASI_ERRNO_NOPROTOOPT);
    }
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

static m3ApiRawFunction(m3_wasix_sock_get_opt_time)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, fd)
    m3ApiGetArg      (uint32_t, opt)
    m3ApiGetArgMem   (uint8_t*, ts)
    m3ApiCheckMem(ts, 16);
    int sock = (int)fd;
    int some = 0; uint64_t ns = 0;
    if (opt == 19 || opt == 20) {
        int64_t ms = wx_sock_timeout_ms(sock, opt == 19 ? SO_RCVTIMEO : SO_SNDTIMEO);
        if (ms >= 0) { some = 1; ns = (uint64_t)ms * 1000000ULL; }
    } else if (opt == 13) {
        struct linger l = {0}; socklen_t len = sizeof(l);
        if (getsockopt(sock, SOL_SOCKET, SO_LINGER, &l, &len)) m3ApiReturn(wx_errno(errno));
        some = l.l_onoff != 0; ns = (uint64_t)l.l_linger * 1000000000ULL;
    } else if (opt == 21 || opt == 22) {
        wx_sock* s = wx_find(sock);
        if (!s) m3ApiReturn(__WASI_ERRNO_NOTSOCK);
        int64_t ms = opt == 21 ? s->connect_ms : s->accept_ms;
        if (ms >= 0) { some = 1; ns = (uint64_t)ms * 1000000ULL; }
    } else {
        m3ApiReturn(__WASI_ERRNO_NOPROTOOPT);
    }
    memset(ts, 0, 16);
    ts[0] = some ? 1 : 0;
    memcpy(ts + 8, &ns, 8);
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

// ---- name resolution -----------------------------------------------------
// __wasi_addr_ip_t (18 bytes): tag u8 @0 (1 inet4, 2 inet6), raw bytes @2.
static m3ApiRawFunction(m3_wasix_resolve)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArgMem   (const char*, host)
    m3ApiGetArg      (uint32_t, host_len)
    m3ApiGetArg      (uint32_t, port)
    m3ApiGetArgMem   (uint8_t*, addrs)
    m3ApiGetArg      (uint32_t, naddrs)
    m3ApiGetArgMem   (uint32_t*, count)
    (void)port;
    m3ApiCheckMem(host, host_len);
    m3ApiCheckMem(count, 4);
    if (naddrs > 0x10000) naddrs = 0x10000;
    m3ApiCheckMem(addrs, (uint64_t)naddrs * WX_ADDR_IP_SIZE);
    if (host_len == 0 || host_len > 1024) m3ApiReturn(__WASI_ERRNO_INVAL);
    char name[1025];
    memcpy(name, host, host_len);
    name[host_len] = 0;

    struct addrinfo hints = {0}, *list = NULL, *ai;
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    int rc = getaddrinfo(name, NULL, &hints, &list);
    if (rc) {
        m3ApiWriteMem32(count, 0);
        m3ApiReturn(rc == EAI_NONAME ? __WASI_ERRNO_NOENT : rc == EAI_AGAIN ? __WASI_ERRNO_AGAIN : __WASI_ERRNO_IO);
    }
    uint32_t n = 0;
    for (ai = list; ai && n < naddrs; ai = ai->ai_next) {
        uint8_t entry[WX_ADDR_IP_SIZE] = {0};
        if (ai->ai_family == AF_INET) {
            entry[0] = 1; memcpy(entry + 2, &((struct sockaddr_in*)ai->ai_addr)->sin_addr, 4);
        } else if (ai->ai_family == AF_INET6) {
            entry[0] = 2; memcpy(entry + 2, &((struct sockaddr_in6*)ai->ai_addr)->sin6_addr, 16);
        } else continue;
        int seen = 0;
        for (uint32_t i = 0; i < n && !seen; i++) seen = !memcmp(addrs + i * WX_ADDR_IP_SIZE, entry, WX_ADDR_IP_SIZE);
        if (!seen) memcpy(addrs + (n++) * WX_ADDR_IP_SIZE, entry, WX_ADDR_IP_SIZE);
    }
    freeaddrinfo(list);
    m3ApiWriteMem32(count, n);
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

// ---- data transfer -------------------------------------------------------

static size_t wx_iov_total(const struct iovec* v, int n) {
    size_t t = 0;
    for (int i = 0; i < n; i++) t += v[i].iov_len;
    return t;
}

// Drop the first `done` bytes from an iovec array, in place.
static int wx_iov_advance(struct iovec* v, int n, size_t done, struct iovec** out) {
    int i = 0;
    while (i < n && done >= v[i].iov_len) { done -= v[i].iov_len; i++; }
    if (i < n) { v[i].iov_base = (uint8_t*)v[i].iov_base + done; v[i].iov_len -= done; }
    *out = v + i;
    return n - i;
}

// Returns bytes received, or -1 with *err set, or -2 if cancelled.
static ssize_t wx_recv(int fd, struct iovec* iov, int iovcnt, uint32_t riflags,
                       struct sockaddr_storage* from, socklen_t* fromlen, uint16_t* roflags, __wasi_errno_t* err) {
    int peek = riflags & 1, waitall = riflags & 2, dontwait = riflags & 8;
    int blocking = !dontwait && wx_blocking(fd);
    int64_t timeout = blocking ? wx_sock_timeout_ms(fd, SO_RCVTIMEO) : 0;
    size_t want = wx_iov_total(iov, iovcnt), got = 0;
    *roflags = 0;
    for (;;) {
        if (blocking) {
            int r = wx_wait(fd, POLLIN, timeout);
            if (r == -1) return -2;
            if (r == 0) { if (got) return (ssize_t)got; *err = __WASI_ERRNO_AGAIN; return -1; }
            if (r == -2) { *err = wx_errno(errno); return -1; }
        }
        struct iovec* cur; int curcnt = wx_iov_advance(iov, iovcnt, got, &cur);
        struct msghdr m = {0};
        m.msg_iov = cur; m.msg_iovlen = curcnt;
        if (from && !got) { m.msg_name = from; m.msg_namelen = *fromlen; }
        ssize_t n = recvmsg(fd, &m, MSG_DONTWAIT | (peek ? MSG_PEEK : 0));
        if (n < 0) {
            if (blocking && (errno == EAGAIN || errno == EINTR)) continue;
            if (got) return (ssize_t)got;
            *err = wx_errno(errno);
            return -1;
        }
        if (from && !got) *fromlen = m.msg_namelen;
        if (m.msg_flags & MSG_TRUNC) *roflags |= __WASI_ROFLAGS_RECV_DATA_TRUNCATED;
        got += (size_t)n;
        if (!waitall || peek || n == 0 || got >= want || !blocking) return (ssize_t)got;
    }
}

// Blocking sockets send everything; non-blocking ones send what fits.
static ssize_t wx_send(int fd, struct iovec* iov, int iovcnt, uint32_t siflags,
                       const struct sockaddr_storage* to, socklen_t tolen, __wasi_errno_t* err) {
    int blocking = !(siflags & 1) && wx_blocking(fd);
    int64_t timeout = blocking ? wx_sock_timeout_ms(fd, SO_SNDTIMEO) : 0;
    size_t want = wx_iov_total(iov, iovcnt), sent = 0;
    do {
        if (blocking) {
            int r = wx_wait(fd, POLLOUT, timeout);
            if (r == -1) return -2;
            if (r == 0) { if (sent) return (ssize_t)sent; *err = __WASI_ERRNO_AGAIN; return -1; }
            if (r == -2) { *err = wx_errno(errno); return -1; }
        }
        struct iovec* cur; int curcnt = wx_iov_advance(iov, iovcnt, sent, &cur);
        struct msghdr m = {0};
        m.msg_iov = cur; m.msg_iovlen = curcnt;
        if (to) { m.msg_name = (void*)to; m.msg_namelen = tolen; }
        ssize_t n = sendmsg(fd, &m, MSG_DONTWAIT);
        if (n < 0) {
            if (blocking && (errno == EAGAIN || errno == EINTR)) continue;
            if (sent) return (ssize_t)sent;
            *err = wx_errno(errno);
            return -1;
        }
        sent += (size_t)n;
    } while (blocking && sent < want);
    return (ssize_t)sent;
}

#define WX_IOVS(name, wasi_iovs, iovs_len) \
    if (iovs_len > 1024) m3ApiReturn(__WASI_ERRNO_INVAL); \
    m3ApiCheckMem(wasi_iovs, (uint64_t)iovs_len * sizeof(wasi_iovec_t)); \
    struct iovec name[iovs_len ? iovs_len : 1]; \
    { const void* bad = copy_iov_to_host(runtime, _mem, name, wasi_iovs, iovs_len); if (bad) return bad; }

static m3ApiRawFunction(m3_wasix_sock_recv)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, fd)
    m3ApiGetArgMem   (wasi_iovec_t*, wasi_iovs)
    m3ApiGetArg      (uint32_t, iovs_len)
    m3ApiGetArg      (uint32_t, riflags)
    m3ApiGetArgMem   (uint32_t*, nread)
    m3ApiGetArgMem   (uint16_t*, roflags)
    m3ApiCheckMem(nread, 4);
    m3ApiCheckMem(roflags, 2);
    WX_IOVS(iovs, wasi_iovs, iovs_len)
    uint16_t ro = 0; __wasi_errno_t err = 0;
    ssize_t n = wx_recv((int)fd, iovs, (int)iovs_len, riflags, NULL, NULL, &ro, &err);
    if (n == -2) m3ApiTrap(WX_CANCELLED);
    if (n < 0) m3ApiReturn(err);
    m3ApiWriteMem32(nread, (uint32_t)n);
    m3ApiWriteMem16(roflags, ro);
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

static m3ApiRawFunction(m3_wasix_sock_recv_from)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, fd)
    m3ApiGetArgMem   (wasi_iovec_t*, wasi_iovs)
    m3ApiGetArg      (uint32_t, iovs_len)
    m3ApiGetArg      (uint32_t, riflags)
    m3ApiGetArgMem   (uint32_t*, nread)
    m3ApiGetArgMem   (uint16_t*, roflags)
    m3ApiGetArgMem   (uint8_t*, addr)
    m3ApiCheckMem(nread, 4);
    m3ApiCheckMem(roflags, 2);
    m3ApiCheckMem(addr, WX_ADDR_PORT_SIZE);
    WX_IOVS(iovs, wasi_iovs, iovs_len)
    struct sockaddr_storage from; socklen_t fromlen = sizeof(from);
    memset(&from, 0, sizeof(from));
    uint16_t ro = 0; __wasi_errno_t err = 0;
    ssize_t n = wx_recv((int)fd, iovs, (int)iovs_len, riflags, &from, &fromlen, &ro, &err);
    if (n == -2) m3ApiTrap(WX_CANCELLED);
    if (n < 0) m3ApiReturn(err);
    m3ApiWriteMem32(nread, (uint32_t)n);
    m3ApiWriteMem16(roflags, ro);
    if (fromlen > 0 && from.ss_family != AF_UNSPEC) wx_addr_to_wasi((struct sockaddr*)&from, fromlen, addr);
    else memset(addr, 0, WX_ADDR_PORT_SIZE);
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

static m3ApiRawFunction(m3_wasix_sock_send)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, fd)
    m3ApiGetArgMem   (wasi_iovec_t*, wasi_iovs)
    m3ApiGetArg      (uint32_t, iovs_len)
    m3ApiGetArg      (uint32_t, siflags)
    m3ApiGetArgMem   (uint32_t*, nsent)
    m3ApiCheckMem(nsent, 4);
    WX_IOVS(iovs, wasi_iovs, iovs_len)
    __wasi_errno_t err = 0;
    ssize_t n = wx_send((int)fd, iovs, (int)iovs_len, siflags, NULL, 0, &err);
    if (n == -2) m3ApiTrap(WX_CANCELLED);
    if (n < 0) m3ApiReturn(err);
    m3ApiWriteMem32(nsent, (uint32_t)n);
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

static m3ApiRawFunction(m3_wasix_sock_send_to)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, fd)
    m3ApiGetArgMem   (wasi_iovec_t*, wasi_iovs)
    m3ApiGetArg      (uint32_t, iovs_len)
    m3ApiGetArg      (uint32_t, siflags)
    m3ApiGetArgMem   (const uint8_t*, addr)
    m3ApiGetArgMem   (uint32_t*, nsent)
    m3ApiCheckMem(nsent, 4);
    m3ApiCheckMem(addr, WX_ADDR_PORT_SIZE);
    WX_IOVS(iovs, wasi_iovs, iovs_len)
    struct sockaddr_storage to; socklen_t tolen;
    if (wx_addr_from_wasi(addr, &to, &tolen)) m3ApiReturn(__WASI_ERRNO_AFNOSUPPORT);
    __wasi_errno_t err = 0;
    ssize_t n = wx_send((int)fd, iovs, (int)iovs_len, siflags, &to, tolen, &err);
    if (n == -2) m3ApiTrap(WX_CANCELLED);
    if (n < 0) m3ApiReturn(err);
    m3ApiWriteMem32(nsent, (uint32_t)n);
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

// fd_read / fd_write on a blocking socket: wait in cancellable slices first.
// Returns NULL to proceed, or a trap string.
static const char* berrry_wasix_before_io(int fd, short events) {
    if (!berrry_wasix_is_socket(fd) || !wx_blocking(fd)) return NULL;
    int r = wx_wait(fd, events, wx_sock_timeout_ms(fd, events == POLLIN ? SO_RCVTIMEO : SO_SNDTIMEO));
    return r == -1 ? WX_CANCELLED : NULL;
}

// ---- poll_oneoff ---------------------------------------------------------
// subscription (48): userdata u64 @0, tag u8 @8, clock{id u32 @16,
// timeout u64 @24, precision u64 @32, flags u16 @40} | fd u32 @16.
// event (32): userdata @0, error u16 @8, type u8 @10, nbytes u64 @16, flags u16 @24.

static int wx_host_fd(uint32_t fd) {
    FILE* f = fd == 0 ? thread_stdin : fd == 1 ? thread_stdout : fd == 2 ? thread_stderr : NULL;
    if (fd <= 2) return f ? fileno(f) : -1;
    return (int)fd;
}

static m3ApiRawFunction(m3_wasix_poll_oneoff)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArgMem   (const uint8_t*, in)
    m3ApiGetArgMem   (uint8_t*, out)
    m3ApiGetArg      (uint32_t, nsubs)
    m3ApiGetArgMem   (uint32_t*, nevents)
    m3ApiCheckMem(nevents, 4);
    if (nsubs == 0 || nsubs > 4096) m3ApiReturn(__WASI_ERRNO_INVAL);
    m3ApiCheckMem(in, (uint64_t)nsubs * 48);
    m3ApiCheckMem(out, (uint64_t)nsubs * 32);

    struct pollfd* pfds = calloc(nsubs, sizeof(struct pollfd));
    int* pidx = calloc(nsubs, sizeof(int));        // subscription -> pfds index, -1 for clocks
    int64_t* due = calloc(nsubs, sizeof(int64_t)); // clock deadline, monotonic ns
    if (!pfds || !pidx || !due) { free(pfds); free(pidx); free(due); m3ApiReturn(__WASI_ERRNO_NOMEM); }

    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    int64_t now = (int64_t)ts.tv_sec * 1000000000LL + ts.tv_nsec;
    int64_t first_due = -1;
    int npfds = 0;
    for (uint32_t i = 0; i < nsubs; i++) {
        const uint8_t* s = in + i * 48;
        pidx[i] = -1;
        if (s[8] == __WASI_EVENTTYPE_CLOCK) {
            uint32_t id; uint64_t timeout; uint16_t flags;
            memcpy(&id, s + 16, 4); memcpy(&timeout, s + 24, 8); memcpy(&flags, s + 40, 2);
            int64_t rel = (int64_t)(timeout > INT64_MAX / 2 ? INT64_MAX / 2 : timeout);
            if (flags & __WASI_SUBCLOCKFLAGS_SUBSCRIPTION_CLOCK_ABSTIME) {
                struct timespec c;
                clock_gettime(id == __WASI_CLOCKID_REALTIME ? CLOCK_REALTIME : CLOCK_MONOTONIC, &c);
                rel -= (int64_t)c.tv_sec * 1000000000LL + c.tv_nsec;
                if (rel < 0) rel = 0;
            }
            due[i] = now + rel;
            if (first_due < 0 || due[i] < first_due) first_due = due[i];
        } else if (s[8] == __WASI_EVENTTYPE_FD_READ || s[8] == __WASI_EVENTTYPE_FD_WRITE) {
            uint32_t fd; memcpy(&fd, s + 16, 4);
            pfds[npfds].fd = wx_host_fd(fd);
            pfds[npfds].events = s[8] == __WASI_EVENTTYPE_FD_READ ? POLLIN : POLLOUT;
            pidx[i] = npfds++;
        } else {
            free(pfds); free(pidx); free(due);
            m3ApiReturn(__WASI_ERRNO_INVAL);
        }
    }

    uint32_t produced = 0;
    for (;;) {
        if (wx_cancelled()) { free(pfds); free(pidx); free(due); m3ApiTrap(WX_CANCELLED); }
        int slice = WX_SLICE_MS;
        if (first_due >= 0) {
            clock_gettime(CLOCK_MONOTONIC, &ts);
            int64_t left = first_due - ((int64_t)ts.tv_sec * 1000000000LL + ts.tv_nsec);
            int64_t left_ms = left <= 0 ? 0 : (left + 999999) / 1000000;
            if (left_ms < slice) slice = (int)left_ms;
        }
        int ready = 0;
        if (npfds) ready = poll(pfds, npfds, slice);
        else if (slice > 0) usleep((useconds_t)slice * 1000);
        if (ready < 0 && errno != EINTR) {
            free(pfds); free(pidx); free(due);
            m3ApiReturn(wx_errno(errno));
        }
        clock_gettime(CLOCK_MONOTONIC, &ts);
        int64_t t = (int64_t)ts.tv_sec * 1000000000LL + ts.tv_nsec;
        for (uint32_t i = 0; i < nsubs; i++) {
            const uint8_t* s = in + i * 48;
            uint16_t error = 0, rwflags = 0; uint64_t nbytes = 0;
            if (pidx[i] < 0) {
                if (due[i] > t) continue;
            } else {
                struct pollfd* p = &pfds[pidx[i]];
                if (ready <= 0 || !p->revents) continue;
                if (p->revents & POLLNVAL) error = __WASI_ERRNO_BADF;
                if (p->revents & POLLHUP) rwflags |= __WASI_EVENTRWFLAGS_FD_READWRITE_HANGUP;
                if (s[8] == __WASI_EVENTTYPE_FD_READ && !error) {
                    int avail = 0;
                    if (!ioctl(p->fd, FIONREAD, &avail) && avail > 0) nbytes = (uint64_t)avail;
                }
            }
            uint8_t* e = out + produced * 32;
            memset(e, 0, 32);
            memcpy(e, s, 8);
            memcpy(e + 8, &error, 2);
            e[10] = s[8];
            memcpy(e + 16, &nbytes, 8);
            memcpy(e + 24, &rwflags, 2);
            produced++;
        }
        if (produced) break;
    }
    free(pfds); free(pidx); free(due);
    m3ApiWriteMem32(nevents, produced);
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

static m3ApiRawFunction(m3_wasix_sched_yield)
{
    m3ApiReturnType  (uint32_t)
    sched_yield();
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

// ---- the rest of what wasix-libc's start-up and stdio reach for ----------

static m3ApiRawFunction(m3_wasix_getcwd)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArgMem   (char*, buf)
    m3ApiGetArgMem   (uint32_t*, len)
    m3ApiCheckMem(len, 4);
    char cwd[MAXPATHLEN];
    if (!getcwd(cwd, sizeof(cwd))) m3ApiReturn(errno_to_wasi(errno));
    uint32_t n = (uint32_t)strlen(cwd), cap = m3ApiReadMem32(len);
    if (cap < n + 1) {
        m3ApiWriteMem32(len, n + 1);
        m3ApiReturn(__WASI_ERRNO_RANGE);
    }
    m3ApiCheckMem(buf, n + 1);
    memcpy(buf, cwd, n + 1);
    m3ApiWriteMem32(len, n);
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

// path_open2 = path_open plus fdflagsext (bit 0: close-on-exec). Same iOS
// rules as a-Shell's path_open: resolve against the thread's cwd.
static m3ApiRawFunction(m3_wasix_path_open2)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, dirfd)
    m3ApiGetArg      (uint32_t, dirflags)
    m3ApiGetArgMem   (const char*, path)
    m3ApiGetArg      (uint32_t, path_len)
    m3ApiGetArg      (uint32_t, oflags)
    m3ApiGetArg      (uint64_t, rights)
    m3ApiGetArg      (uint64_t, rights_inheriting)
    m3ApiGetArg      (uint32_t, fdflags)
    m3ApiGetArg      (uint32_t, fdflagsext)
    m3ApiGetArgMem   (uint32_t*, out)
    (void)dirfd; (void)dirflags; (void)rights_inheriting;
    m3ApiCheckMem(path, path_len);
    m3ApiCheckMem(out, 4);
    if (path_len >= 1024) m3ApiReturn(__WASI_ERRNO_NAMETOOLONG);
    char host_path[1026];
    memcpy(host_path, path, path_len);
    host_path[path_len] = 0;
    int flags = ((oflags & __WASI_OFLAGS_CREAT) ? O_CREAT : 0) |
                ((oflags & __WASI_OFLAGS_EXCL) ? O_EXCL : 0) |
                ((oflags & __WASI_OFLAGS_TRUNC) ? O_TRUNC : 0) |
                ((oflags & __WASI_OFLAGS_DIRECTORY) ? O_DIRECTORY : 0) |
                ((fdflags & __WASI_FDFLAGS_APPEND) ? O_APPEND : 0) |
                ((fdflags & __WASI_FDFLAGS_NONBLOCK) ? O_NONBLOCK : 0) |
                ((fdflags & __WASI_FDFLAGS_SYNC) ? O_SYNC : 0) |
                ((fdflags & __WASI_FDFLAGS_DSYNC) ? O_DSYNC : 0) |
                ((fdflagsext & 1) ? O_CLOEXEC : 0);
    if ((rights & __WASI_RIGHTS_FD_READ) && (rights & __WASI_RIGHTS_FD_WRITE)) flags |= O_RDWR;
    else if (rights & __WASI_RIGHTS_FD_WRITE) flags |= O_WRONLY;
    int fd = open(host_path, flags, 0644);
    if (fd < 0 && path_len && path[0] != '/') {
        host_path[0] = '/';
        memcpy(host_path + 1, path, path_len);
        host_path[path_len + 1] = 0;
        fd = open(host_path, flags, 0644);
    }
    if (fd < 0) m3ApiReturn(errno_to_wasi(errno));
    m3ApiWriteMem32(out, fd);
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

static m3ApiRawFunction(m3_wasix_fd_fdflags_set)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, fd)
    m3ApiGetArg      (uint32_t, flags)
    int host = wx_host_fd(fd);
    int cur = fcntl(host, F_GETFD);
    if (cur < 0) m3ApiReturn(errno_to_wasi(errno));
    fcntl(host, F_SETFD, (flags & 1) ? (cur | FD_CLOEXEC) : (cur & ~FD_CLOEXEC));
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

static m3ApiRawFunction(m3_wasix_fd_fdflags_get)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, fd)
    m3ApiGetArgMem   (uint16_t*, out)
    m3ApiCheckMem(out, 2);
    int cur = fcntl(wx_host_fd(fd), F_GETFD);
    if (cur < 0) m3ApiReturn(errno_to_wasi(errno));
    m3ApiWriteMem16(out, (cur & FD_CLOEXEC) ? 1 : 0);
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

static m3ApiRawFunction(m3_wasix_proc_exit2)
{
    m3ApiGetArg      (uint32_t, code)
    if (wasi_context) wasi_context->exit_code = code;
    m3ApiTrap(m3Err_trapExit);
}

// No signal delivery into wasm: nothing is ever pending.
static m3ApiRawFunction(m3_wasix_proc_signals_sizes_get)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArgMem   (uint32_t*, count)
    m3ApiCheckMem(count, 4);
    m3ApiWriteMem32(count, 0);
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

static m3ApiRawFunction(m3_wasix_proc_signals_get)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, buf)
    (void)buf;
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

static m3ApiRawFunction(m3_wasix_callback_signal)
{
    m3ApiGetArg      (uint32_t, name)
    m3ApiGetArg      (uint32_t, name_len)
    (void)name; (void)name_len;
    m3ApiSuccess();
}

// thread_signal(tid, sig): a program signalling itself with a fatal signal
// (abort, raise(SIGTERM)) ends with 128 + sig, like a shell child would.
static m3ApiRawFunction(m3_wasix_thread_signal)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, tid)
    m3ApiGetArg      (uint32_t, sig)
    (void)tid;
    if (sig == 0 || sig == SIGCHLD || sig == SIGWINCH || sig == SIGURG || sig == SIGCONT)
        m3ApiReturn(__WASI_ERRNO_SUCCESS);
    if (wasi_context) wasi_context->exit_code = 128 + sig;
    m3ApiTrap(m3Err_trapExit);
}

// Single-threaded futexes: a mismatch returns at once; a match can only be
// ended by the timeout (or Ctrl-C), since no other wasm thread exists.
static m3ApiRawFunction(m3_wasix_futex_wait)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArgMem   (uint32_t*, addr)
    m3ApiGetArg      (uint32_t, expected)
    m3ApiGetArgMem   (const uint8_t*, timeout)
    m3ApiGetArgMem   (uint8_t*, woken)
    m3ApiCheckMem(addr, 4);
    m3ApiCheckMem(woken, 1);
    if (m3ApiReadMem32(addr) != expected) { *woken = 1; m3ApiReturn(__WASI_ERRNO_SUCCESS); }
    int64_t ms = -1;
    if (!m3ApiIsNullPtr(timeout)) {
        m3ApiCheckMem(timeout, 16);
        if (timeout[0] == 1) { uint64_t ns; memcpy(&ns, timeout + 8, 8); ms = (int64_t)(ns / 1000000ULL); }
    }
    int64_t deadline = ms < 0 ? -1 : wx_now_ms() + ms;
    for (;;) {
        if (wx_cancelled()) m3ApiTrap(WX_CANCELLED);
        if (m3ApiReadMem32(addr) != expected) { *woken = 1; break; }
        int64_t left = deadline < 0 ? WX_SLICE_MS : deadline - wx_now_ms();
        if (left <= 0) { *woken = 0; break; }
        usleep((useconds_t)(left < WX_SLICE_MS ? left : WX_SLICE_MS) * 1000);
    }
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

static m3ApiRawFunction(m3_wasix_futex_wake)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, addr)
    m3ApiGetArgMem   (uint8_t*, woken)
    (void)addr;
    m3ApiCheckMem(woken, 1);
    *woken = 0;
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

static m3ApiRawFunction(m3_wasix_futex_wake_all)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, addr)
    m3ApiGetArgMem   (uint8_t*, woken)
    (void)addr;
    m3ApiCheckMem(woken, 1);
    *woken = 0;
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

// Only the main thread exists, so ending it ends the program.
static m3ApiRawFunction(m3_wasix_thread_exit)
{
    m3ApiGetArg      (uint32_t, code)
    if (wasi_context) wasi_context->exit_code = code;
    m3ApiTrap(m3Err_trapExit);
}

// Commands run in-process, so they share the app's pid; programs only use it
// for temp names and log prefixes.
static m3ApiRawFunction(m3_wasix_proc_id)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArgMem   (uint32_t*, pid)
    m3ApiCheckMem(pid, 4);
    m3ApiWriteMem32(pid, (uint32_t)getpid());
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

// A WASI fd is the host fd (0/1/2 map to this command's streams), so a dup
// is a host dup and the new number is the WASI number.
static m3ApiRawFunction(m3_wasix_fd_dup)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, fd)
    m3ApiGetArgMem   (uint32_t*, out)
    m3ApiCheckMem(out, 4);
    int host = wx_host_fd(fd);
    if (host < 0) m3ApiReturn(__WASI_ERRNO_BADF);
    int copy = fcntl(host, F_DUPFD_CLOEXEC, 3);
    if (copy < 0) m3ApiReturn(wx_errno(errno));
    m3ApiWriteMem32(out, (uint32_t)copy);
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

// preview1 fd_renumber (wasm3 leaves it out): `to` becomes `from`, `from`
// closes. Descriptors 0-2 are this command's slice of the session's streams,
// shared with the shell, so they cannot be replaced (freopen on stdout gets
// ENOTSUP rather than redirecting the whole session).
static m3ApiRawFunction(m3_wasix_fd_renumber)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArg      (uint32_t, from)
    m3ApiGetArg      (uint32_t, to)
    int host = wx_host_fd(from);
    if (host < 0 || fcntl(host, F_GETFD) < 0) m3ApiReturn(__WASI_ERRNO_BADF);
    if (from == to) m3ApiReturn(__WASI_ERRNO_SUCCESS);
    if (to <= 2 || to > INT_MAX) m3ApiReturn(__WASI_ERRNO_NOTSUP);
    if (dup2(host, (int)to) < 0) m3ApiReturn(wx_errno(errno));
    berrry_wasix_forget((int)to);
    if (from > 2) {
        wx_sock* s = wx_find(host);
        if (s) s->fd = (int)to;     // the socket's settings move with it
        close(host);
    }
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

static m3ApiRawFunction(m3_wasix_fd_pipe)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArgMem   (uint32_t*, read_end)
    m3ApiGetArgMem   (uint32_t*, write_end)
    m3ApiCheckMem(read_end, 4);
    m3ApiCheckMem(write_end, 4);
    int fds[2];
    if (pipe(fds)) m3ApiReturn(wx_errno(errno));
    fcntl(fds[0], F_SETFD, FD_CLOEXEC);
    fcntl(fds[1], F_SETFD, FD_CLOEXEC);
    m3ApiWriteMem32(read_end, (uint32_t)fds[0]);
    m3ApiWriteMem32(write_end, (uint32_t)fds[1]);
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

// __wasi_tty_t (24 bytes): cols, rows, width, height (u32), then six bools:
// stdin_tty, stdout_tty, stderr_tty, echo, line_buffered, line_feeds.
static m3ApiRawFunction(m3_wasix_tty_get)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArgMem   (uint8_t*, state)
    m3ApiCheckMem(state, 24);
    struct winsize ws = {0};
    int out = wx_host_fd(1);
    if (out < 0 || ioctl(out, TIOCGWINSZ, &ws) || ws.ws_col == 0) {
        const char* c = getenv("COLUMNS"), *l = getenv("LINES");
        ws.ws_col = c ? (unsigned short)atoi(c) : 80;
        ws.ws_row = l ? (unsigned short)atoi(l) : 24;
    }
    m3ApiWriteMem32(state + 0, ws.ws_col);
    m3ApiWriteMem32(state + 4, ws.ws_row);
    m3ApiWriteMem32(state + 8, ws.ws_xpixel);
    m3ApiWriteMem32(state + 12, ws.ws_ypixel);
    for (int i = 0; i < 3; i++) { int h = wx_host_fd(i); state[16 + i] = h >= 0 && isatty(h); }
    state[19] = 1; state[20] = 1; state[21] = 1;
    state[22] = 0; state[23] = 0;
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

// The terminal's modes belong to the session, not to one command: accept and
// ignore (curl only toggles echo for password prompts).
static m3ApiRawFunction(m3_wasix_tty_set)
{
    m3ApiReturnType  (uint32_t)
    m3ApiGetArgMem   (uint8_t*, state)
    m3ApiCheckMem(state, 24);
    m3ApiReturn(__WASI_ERRNO_SUCCESS);
}

static M3Result berrry_wasix_link(IM3Module module)
{
    M3Result result = m3Err_none;
    const char* x = "wasix_32v1";
    const char* p1 = "wasi_snapshot_preview1";

_   (SuppressLookupFailure (m3_LinkRawFunction (module, p1, "sock_recv",     "i(i*ii**)", &m3_wasix_sock_recv)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, p1, "sock_send",     "i(i*ii*)",  &m3_wasix_sock_send)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, p1, "sock_shutdown", "i(ii)",     &m3_wasix_sock_shutdown)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, p1, "poll_oneoff",   "i(**i*)",   &m3_wasix_poll_oneoff)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, p1, "sched_yield",   "i()",       &m3_wasix_sched_yield)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, p1, "fd_renumber",   "i(ii)",     &m3_wasix_fd_renumber)));

_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "sock_open",          "i(iii*)",     &m3_wasix_sock_open)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "sock_bind",          "i(i*)",       &m3_wasix_sock_bind)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "sock_listen",        "i(ii)",       &m3_wasix_sock_listen)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "sock_accept_v2",     "i(ii**)",     &m3_wasix_sock_accept_v2)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "sock_connect",       "i(i*)",       &m3_wasix_sock_connect)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "sock_addr_local",    "i(i*)",       &m3_wasix_sock_addr_local)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "sock_addr_peer",     "i(i*)",       &m3_wasix_sock_addr_peer)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "sock_status",        "i(i*)",       &m3_wasix_sock_status)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "sock_set_opt_flag",  "i(iii)",      &m3_wasix_sock_set_opt_flag)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "sock_get_opt_flag",  "i(ii*)",      &m3_wasix_sock_get_opt_flag)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "sock_set_opt_size",  "i(iiI)",      &m3_wasix_sock_set_opt_size)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "sock_get_opt_size",  "i(ii*)",      &m3_wasix_sock_get_opt_size)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "sock_set_opt_time",  "i(ii*)",      &m3_wasix_sock_set_opt_time)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "sock_get_opt_time",  "i(ii*)",      &m3_wasix_sock_get_opt_time)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "sock_recv_from",     "i(i*ii***)",  &m3_wasix_sock_recv_from)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "sock_send_to",       "i(i*ii**)",   &m3_wasix_sock_send_to)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "resolve",            "i(*ii*i*)",   &m3_wasix_resolve)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "getcwd",             "i(**)",       &m3_wasix_getcwd)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "path_open2",         "i(ii*iiIIii*)", &m3_wasix_path_open2)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "fd_fdflags_set",     "i(ii)",       &m3_wasix_fd_fdflags_set)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "fd_fdflags_get",     "i(i*)",       &m3_wasix_fd_fdflags_get)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "proc_exit2",         "v(i)",        &m3_wasix_proc_exit2)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "proc_signals_sizes_get", "i(*)",    &m3_wasix_proc_signals_sizes_get)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "proc_signals_get",   "i(*)",        &m3_wasix_proc_signals_get)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "callback_signal",    "v(*i)",       &m3_wasix_callback_signal)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "thread_signal",      "i(ii)",       &m3_wasix_thread_signal)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "futex_wait",         "i(*i**)",     &m3_wasix_futex_wait)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "futex_wake",         "i(**)",       &m3_wasix_futex_wake)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "futex_wake_all",     "i(**)",       &m3_wasix_futex_wake_all)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "thread_exit",        "v(i)",        &m3_wasix_thread_exit)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "proc_id",            "i(*)",        &m3_wasix_proc_id)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "fd_dup",             "i(i*)",       &m3_wasix_fd_dup)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "fd_pipe",            "i(**)",       &m3_wasix_fd_pipe)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "tty_get",            "i(*)",        &m3_wasix_tty_get)));
_   (SuppressLookupFailure (m3_LinkRawFunction (module, x, "tty_set",            "i(*)",        &m3_wasix_tty_set)));

_catch:
    return result;
}
