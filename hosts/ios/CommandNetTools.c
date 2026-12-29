// Network commands: nc, ping, dig / nslookup / host.
//
//   nc [-v] [-n] [-u] [-4|-6] [-w SECS] HOST PORT        connect; stdin -> socket -> stdout
//   nc -z [-v] [-w SECS] HOST PORT[-PORT]                  port scan (TCP)
//   nc -l [-v] [-p] PORT                                   listen, serve one TCP connection
//   ping [-c N] [-i SECS] [-W MS] [-t SECS] [-s BYTES] [-q] [-4|-6] HOST
//   dig [@SERVER] [-p PORT] [-t TYPE] [-x ADDR] [+short] NAME [TYPE]
//   nslookup [-type=T] NAME [SERVER]          host [-t TYPE] NAME [SERVER]
//
// Names resolve through the system resolver (CFHost, berrry_dns_lookup); dig
// without @SERVER asks mDNSResponder (DNSServiceQueryRecord), with @SERVER it
// sends its own UDP query (TCP when truncated). ping uses an unprivileged
// ICMP datagram socket, which iOS allows. Every wait polls Ctrl-C.
#include "CommandDevTools.h"
#include "CommandDNS.h"
#include "CommandIO.h"
#include <arpa/inet.h>
#include <dns_sd.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/ip.h>
#include <poll.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

static double now(void) { struct timeval tv; gettimeofday(&tv, NULL); return tv.tv_sec + tv.tv_usec / 1e6; }
static int ioCancelled(void *context) { return berrry_tool_cancelled(context); }

typedef struct { struct sockaddr_storage a[16]; socklen_t len[16]; int count; } Addresses;
static int collect(const struct sockaddr *a, socklen_t len, void *context) {
    Addresses *list = context;
    if (list->count < 16) { memcpy(&list->a[list->count], a, len); list->len[list->count++] = len; }
    return 0;
}
static int resolve(const char *host, int family, unsigned short port, Addresses *out, BerrryToolIO *io) {
    memset(out, 0, sizeof *out);
    // Literal addresses skip the resolver.
    struct sockaddr_in v4 = {.sin_len = sizeof v4, .sin_family = AF_INET, .sin_port = htons(port)};
    struct sockaddr_in6 v6 = {.sin6_len = sizeof v6, .sin6_family = AF_INET6, .sin6_port = htons(port)};
    if (family != AF_INET6 && inet_pton(AF_INET, host, &v4.sin_addr) == 1) return collect((struct sockaddr *)&v4, sizeof v4, out);
    if (family != AF_INET && inet_pton(AF_INET6, host, &v6.sin6_addr) == 1) return collect((struct sockaddr *)&v6, sizeof v6, out);
    return berrry_dns_lookup(host, strlen(host), family, port, collect, out, ioCancelled, io);
}
static const char *addressText(const struct sockaddr *a, char *buf, size_t size) {
    const void *p = a->sa_family == AF_INET ? (const void *)&((const struct sockaddr_in *)a)->sin_addr
                                            : (const void *)&((const struct sockaddr_in6 *)a)->sin6_addr;
    return inet_ntop(a->sa_family, p, buf, (socklen_t)size) ? buf : "?";
}
static void noSigpipe(int fd) { int yes = 1; setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof yes); }

#pragma mark nc

static int writeAllFd(int fd, const char *p, size_t n) {
    while (n) {
        ssize_t w = write(fd, p, n);
        if (w < 0 && errno == EINTR) continue;
        if (w <= 0) return 0;
        p += w; n -= (size_t)w;
    }
    return 1;
}

// Copy stdin -> sock and sock -> stdout until the peer closes. idle: seconds
// to wait for the peer after stdin ends (-w), < 0 forever.
static int relay(int sock, BerrryToolIO *io, double idle, int udp) {
    int in = fileno(io->in), out = fileno(io->out);
    fflush(io->out);
    int inOpen = in >= 0, status = 0;
    double inEnded = 0;
    char buf[16384];
    for (;;) {
        if (berrry_tool_cancelled(io)) return 130;
        struct pollfd p[2] = {{.fd = sock, .events = POLLIN}, {.fd = inOpen ? in : -1, .events = POLLIN}};
        int r = poll(p, 2, 50);
        if (r < 0 && errno != EINTR) { status = 1; break; }
        if (p[0].revents & (POLLIN | POLLHUP | POLLERR)) {
            ssize_t n = recv(sock, buf, sizeof buf, 0);
            if (n < 0 && (errno == EINTR || errno == EAGAIN)) continue;
            if (n <= 0) { if (n < 0) { fprintf(io->err, "nc: %s\n", strerror(errno)); status = 1; } break; }
            if (!writeAllFd(out, buf, (size_t)n)) break;
            if (inEnded) inEnded = now();
        }
        if (inOpen && (p[1].revents & (POLLIN | POLLHUP | POLLERR))) {
            ssize_t n = read(in, buf, sizeof buf);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) {
                inOpen = 0; inEnded = now();
                if (!udp) shutdown(sock, SHUT_WR);
            } else if (send(sock, buf, (size_t)n, 0) != n) { fprintf(io->err, "nc: write: %s\n", strerror(errno)); status = 1; break; }
        }
        if (!inOpen && idle >= 0 && now() - inEnded > idle) break;
        if (!inOpen && udp && idle < 0 && now() - inEnded > 1) break; // UDP has no close
    }
    return status;
}

static void ncUsage(FILE *f) {
    fputs("usage: nc [-v] [-n] [-u] [-4|-6] [-w SECS] HOST PORT\n"
          "       nc -z [-v] [-w SECS] HOST PORT[-PORT]\n"
          "       nc -l [-v] [-4|-6] [-p] PORT\n"
          "  connect: stdin goes to the socket, the socket to stdout; stdin EOF half-closes\n"
          "  -z  report which TCP ports accept a connection (exit 0 if any)\n"
          "  -l  listen on PORT (all addresses) and serve one TCP connection\n"
          "  -u  UDP instead of TCP (connect mode)\n"
          "  -w  connect timeout, and how long to wait for the peer after stdin ends\n"
          "  -v  report connections on stderr     -n  numeric HOST only (no DNS)\n", f);
}

int berrry_tool_nc(int argc, char **argv, BerrryToolIO *io) {
    int listenMode = 0, scan = 0, verbose = 0, numeric = 0, udp = 0, family = AF_UNSPEC;
    double timeout = -1;
    const char *pos[3]; int npos = 0;
    const char *listenPort = NULL;
    for (int i = 1; i < argc; i++) {
        char *a = argv[i];
        if (!strcmp(a, "-h") || !strcmp(a, "--help")) { ncUsage(io->out); return 0; }
        if (a[0] == '-' && a[1]) {
            for (char *c = a + 1; *c; c++) {
                switch (*c) {
                case 'l': listenMode = 1; break;
                case 'z': scan = 1; break;
                case 'v': verbose = 1; break;
                case 'n': numeric = 1; break;
                case 'u': udp = 1; break;
                case '4': family = AF_INET; break;
                case '6': family = AF_INET6; break;
                case 'N': case 'd': case 'k': break;
                case 'w': case 'p': case 'q': case 'i': {
                    char opt = *c;
                    const char *v = c[1] ? c + 1 : (i + 1 < argc ? argv[++i] : NULL);
                    if (!v) { ncUsage(io->err); return 1; }
                    if (opt == 'w') timeout = atof(v);
                    else if (opt == 'p') listenPort = v;
                    c += strlen(c) - 1;
                    break;
                }
                default: fprintf(io->err, "nc: unknown option -%c\n", *c); ncUsage(io->err); return 1;
                }
            }
            continue;
        }
        if (npos < 3) pos[npos++] = a;
    }
    if (listenMode) {
        const char *port = listenPort ? listenPort : npos ? pos[npos - 1] : NULL;
        if (!port || udp) { if (udp) fprintf(io->err, "nc: -l with -u is not supported\n"); else ncUsage(io->err); return 1; }
        int v6 = family != AF_INET;
        int ls = socket(v6 ? AF_INET6 : AF_INET, SOCK_STREAM, 0);
        if (ls < 0) { fprintf(io->err, "nc: socket: %s\n", strerror(errno)); return 1; }
        int yes = 1, no = 0;
        setsockopt(ls, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof yes);
        struct sockaddr_storage ss = {0}; socklen_t len;
        if (v6) {
            if (family == AF_UNSPEC) setsockopt(ls, IPPROTO_IPV6, IPV6_V6ONLY, &no, sizeof no);
            struct sockaddr_in6 *s6 = (struct sockaddr_in6 *)&ss;
            s6->sin6_len = sizeof *s6; s6->sin6_family = AF_INET6; s6->sin6_port = htons((unsigned short)atoi(port)); s6->sin6_addr = in6addr_any;
            len = sizeof *s6;
        } else {
            struct sockaddr_in *s4 = (struct sockaddr_in *)&ss;
            s4->sin_len = sizeof *s4; s4->sin_family = AF_INET; s4->sin_port = htons((unsigned short)atoi(port)); s4->sin_addr.s_addr = INADDR_ANY;
            len = sizeof *s4;
        }
        if (bind(ls, (struct sockaddr *)&ss, len) || listen(ls, 1)) { fprintf(io->err, "nc: port %s: %s\n", port, strerror(errno)); close(ls); return 1; }
        if (verbose) fprintf(io->err, "Listening on %s port %s\n", v6 ? "::" : "0.0.0.0", port);
        int s = -1;
        double start = now();
        while (s < 0) {
            if (berrry_tool_cancelled(io)) { close(ls); return 130; }
            struct pollfd p = {.fd = ls, .events = POLLIN};
            if (poll(&p, 1, 50) > 0) {
                struct sockaddr_storage peer; socklen_t pl = sizeof peer;
                s = accept(ls, (struct sockaddr *)&peer, &pl);
                if (s >= 0 && verbose) { char t[64]; fprintf(io->err, "Connection received on %s\n", addressText((struct sockaddr *)&peer, t, sizeof t)); }
            }
            if (timeout >= 0 && now() - start > timeout) { close(ls); fprintf(io->err, "nc: timed out waiting for a connection\n"); return 1; }
        }
        close(ls);
        noSigpipe(s);
        int r = relay(s, io, -1, 0);
        close(s);
        return r;
    }
    if (npos < 2) { ncUsage(io->err); return 1; }
    const char *host = pos[0], *ports = pos[1];
    long first = strtol(ports, NULL, 10), last = first;
    const char *dash = strchr(ports, '-');
    if (dash) last = strtol(dash + 1, NULL, 10);
    if (first <= 0 || last > 65535 || last < first) { fprintf(io->err, "nc: invalid port %s\n", ports); return 1; }
    if (!scan && first != last) { fprintf(io->err, "nc: a port range needs -z\n"); return 1; }
    Addresses addrs;
    if (numeric) {
        struct in6_addr t6; struct in_addr t4;
        if (inet_pton(AF_INET, host, &t4) != 1 && inet_pton(AF_INET6, host, &t6) != 1) { fprintf(io->err, "nc: -n needs a numeric address: %s\n", host); return 1; }
    }
    int error = resolve(host, family, 0, &addrs, io);
    if (error == ECANCELED) return 130;
    if (error || !addrs.count) { fprintf(io->err, "nc: getaddrinfo for host \"%s\": %s\n", host, error == ENOENT ? "nodename nor servname provided, or not known" : strerror(error)); return 1; }
    int anyOpen = 0;
    for (long port = first; port <= last; port++) {
        int connected = -1, lastError = 0;
        for (int k = 0; k < addrs.count && connected < 0; k++) {
            struct sockaddr *sa = (struct sockaddr *)&addrs.a[k];
            if (sa->sa_family == AF_INET) ((struct sockaddr_in *)sa)->sin_port = htons((unsigned short)port);
            else ((struct sockaddr_in6 *)sa)->sin6_port = htons((unsigned short)port);
            int s = socket(sa->sa_family, udp ? SOCK_DGRAM : SOCK_STREAM, 0);
            if (s < 0) { lastError = errno; continue; }
            noSigpipe(s);
            int r = udp ? (connect(s, sa, addrs.len[k]) ? errno : 0)
                        : berrry_io_connect(s, sa, addrs.len[k], timeout >= 0 ? timeout : (scan ? 5 : 30), ioCancelled, io);
            if (r == ECANCELED) { close(s); return 130; }
            if (r) { lastError = r; close(s); continue; }
            connected = s;
            if (verbose || scan) {
                char t[64];
                struct servent *se = getservbyport(htons((unsigned short)port), udp ? "udp" : "tcp");
                fprintf(io->err, "Connection to %s (%s) %ld port [%s/%s] succeeded!\n", host, addressText(sa, t, sizeof t),
                        port, udp ? "udp" : "tcp", se ? se->s_name : "*");
            }
        }
        if (connected < 0) {
            if (verbose || !scan) fprintf(io->err, "nc: connect to %s port %ld (%s) failed: %s\n", host, port, udp ? "udp" : "tcp", strerror(lastError));
            continue;
        }
        anyOpen = 1;
        if (scan) { close(connected); continue; }
        int r = relay(connected, io, timeout, udp);
        close(connected);
        return r;
    }
    return anyOpen ? 0 : 1;
}

#pragma mark ping

static uint16_t checksum(const void *data, size_t len) {
    const uint8_t *p = data; uint32_t sum = 0;
    for (size_t i = 0; i + 1 < len; i += 2) sum += (uint32_t)(p[i] << 8 | p[i + 1]);
    if (len & 1) sum += (uint32_t)(p[len - 1] << 8);
    while (sum >> 16) sum = (sum & 0xffff) + (sum >> 16);
    return (uint16_t)~sum;
}

static void pingUsage(FILE *f) {
    fputs("usage: ping [-c COUNT] [-i SECS] [-W MS] [-t SECS] [-s BYTES] [-q] [-4|-6] HOST\n"
          "  -c  echo requests to send (default 4 here; -c 0 = until Ctrl-C)\n"
          "  -i  seconds between requests (default 1, minimum 0.1)\n"
          "  -W  milliseconds to wait for the last reply (default 2000)\n"
          "  -t  stop after SECS seconds in all\n"
          "  -s  payload bytes (default 56)        -q  summary only\n"
          "Exit 0 if any reply came back, 2 if none, 68 if HOST does not resolve.\n", f);
}

int berrry_tool_ping(int argc, char **argv, BerrryToolIO *io) {
    long count = 4, size = 56;
    double interval = 1, wait = 2, deadline = -1;
    int quiet = 0, family = AF_UNSPEC;
    const char *host = NULL;
    for (int i = 1; i < argc; i++) {
        char *a = argv[i];
        if (!strcmp(a, "-h") || !strcmp(a, "--help")) { pingUsage(io->out); return 0; }
        if (a[0] == '-' && a[1]) {
            char opt = a[1];
            if (opt == 'q') { quiet = 1; continue; }
            if (opt == '4') { family = AF_INET; continue; }
            if (opt == '6') { family = AF_INET6; continue; }
            if (opt == 'n' || opt == 'D' || opt == 'a') continue;
            const char *v = a[2] ? a + 2 : (i + 1 < argc ? argv[++i] : NULL);
            if (!v) { pingUsage(io->err); return 64; }
            if (opt == 'c') count = atol(v);
            else if (opt == 'i') { interval = atof(v); if (interval < 0.1) interval = 0.1; }
            else if (opt == 'W') wait = atof(v) / 1000;
            else if (opt == 't') deadline = atof(v);
            else if (opt == 's') { size = atol(v); if (size < 0 || size > 4000) { fprintf(io->err, "ping: invalid size\n"); return 64; } }
            else { fprintf(io->err, "ping: unknown option %s\n", a); pingUsage(io->err); return 64; }
            continue;
        }
        host = a;
    }
    if (!host) { pingUsage(io->err); return 64; }
    Addresses addrs;
    int error = resolve(host, family, 0, &addrs, io);
    if (error == ECANCELED) return 130;
    if (error || !addrs.count) { fprintf(io->err, "ping: cannot resolve %s: Unknown host\n", host); return 68; }
    struct sockaddr *target = (struct sockaddr *)&addrs.a[0];
    int v6 = target->sa_family == AF_INET6;
    int s = socket(target->sa_family, SOCK_DGRAM, v6 ? IPPROTO_ICMPV6 : IPPROTO_ICMP);
    if (s < 0) { fprintf(io->err, "ping: socket: %s\n", strerror(errno)); return 71; }
    char addr[64];
    addressText(target, addr, sizeof addr);
    fprintf(io->out, "PING%s %s (%s): %ld data bytes\n", v6 ? "6" : "", host, addr, size);
    fflush(io->out);
    uint16_t ident = (uint16_t)(arc4random() & 0xffff);
    long sent = 0, received = 0;
    double sum = 0, sum2 = 0, minT = 1e9, maxT = 0, start = now(), nextSend = start, lastSent = 0;
    unsigned char packet[8 + 4096], reply[8192];
    char *gotSeq = calloc(count > 0 ? (size_t)count + 1 : 65536, 1);
    for (;;) {
        if (berrry_tool_cancelled(io)) break;
        double t = now();
        if (deadline >= 0 && t - start >= deadline) break;
        int moreToSend = count <= 0 || sent < count;
        if (!moreToSend && t - lastSent >= wait) break;
        if (moreToSend && t >= nextSend) {
            memset(packet, 0, 8 + (size_t)size);
            packet[0] = v6 ? 128 : 8;
            packet[4] = (uint8_t)(ident >> 8); packet[5] = (uint8_t)ident;
            uint16_t seq = (uint16_t)sent;
            packet[6] = (uint8_t)(seq >> 8); packet[7] = (uint8_t)seq;
            if (size >= (long)sizeof(double)) memcpy(packet + 8, &t, sizeof t);
            for (long k = sizeof(double); k < size; k++) packet[8 + k] = (uint8_t)k;
            if (!v6) { uint16_t c = checksum(packet, 8 + (size_t)size); packet[2] = (uint8_t)(c >> 8); packet[3] = (uint8_t)c; }
            if (sendto(s, packet, 8 + (size_t)size, 0, target, addrs.len[0]) < 0)
                fprintf(io->err, "ping: sendto: %s\n", strerror(errno));
            else if (!quiet && sent > 0 && count > 0 && !gotSeq[sent - 1]) {}
            sent++; lastSent = t; nextSend = t + interval;
        }
        double waitFor = moreToSend ? nextSend - now() : wait - (now() - lastSent);
        if (waitFor > 0.05) waitFor = 0.05;
        if (waitFor < 0) waitFor = 0;
        struct pollfd p = {.fd = s, .events = POLLIN};
        if (poll(&p, 1, (int)(waitFor * 1000)) <= 0) continue;
        struct sockaddr_storage from; socklen_t fl = sizeof from;
        ssize_t n = recvfrom(s, reply, sizeof reply, 0, (struct sockaddr *)&from, &fl);
        if (n <= 0) continue;
        double arrived = now();
        unsigned char *icmp = reply; ssize_t len = n; int ttl = -1;
        if (!v6 && n >= 20 && (reply[0] >> 4) == 4) { int hl = (reply[0] & 0xf) * 4; ttl = reply[8]; icmp += hl; len -= hl; }
        if (len < 8) continue;
        if (icmp[0] != (v6 ? 129 : 0)) continue;
        uint16_t seq = (uint16_t)(icmp[6] << 8 | icmp[7]);
        if (seq >= sent) continue;
        double sentAt = 0;
        if (len >= 8 + (ssize_t)sizeof(double)) memcpy(&sentAt, icmp + 8, sizeof sentAt);
        double ms = sentAt > 0 ? (arrived - sentAt) * 1000 : 0;
        size_t slot = count > 0 ? seq : seq % 65536;
        int dup = gotSeq[slot];
        gotSeq[slot] = 1;
        if (!dup) { received++; sum += ms; sum2 += ms * ms; if (ms < minT) minT = ms; if (ms > maxT) maxT = ms; }
        if (!quiet) {
            char from_t[64];
            fprintf(io->out, "%zd bytes from %s: icmp_seq=%u", len, addressText((struct sockaddr *)&from, from_t, sizeof from_t), seq);
            if (ttl >= 0) fprintf(io->out, " ttl=%d", ttl);
            fprintf(io->out, " time=%.3f ms%s\n", ms, dup ? " (DUP!)" : "");
            fflush(io->out);
        }
    }
    close(s);
    free(gotSeq);
    fprintf(io->out, "\n--- %s ping statistics ---\n%ld packets transmitted, %ld packets received, %.1f%% packet loss\n",
            host, sent, received, sent ? 100.0 * (double)(sent - received) / (double)sent : 0.0);
    if (received) {
        double avg = sum / (double)received, var = sum2 / (double)received - avg * avg;
        fprintf(io->out, "round-trip min/avg/max/stddev = %.3f/%.3f/%.3f/%.3f ms\n", minT, avg, maxT, var > 0 ? sqrt(var) : 0);
    }
    fflush(io->out);
    if (berrry_tool_cancelled(io) && !received) return 130;
    return received ? 0 : 2;
}

#pragma mark dns

static const struct { const char *name; int type; } dnsTypes[] = {
    {"A", 1}, {"NS", 2}, {"CNAME", 5}, {"SOA", 6}, {"PTR", 12}, {"MX", 15}, {"TXT", 16},
    {"AAAA", 28}, {"SRV", 33}, {"NAPTR", 35}, {"DS", 43}, {"DNSKEY", 48}, {"SVCB", 64}, {"HTTPS", 65}, {"CAA", 257}, {"ANY", 255},
};
static int typeNumber(const char *name) {
    for (size_t i = 0; i < sizeof dnsTypes / sizeof *dnsTypes; i++) if (!strcasecmp(name, dnsTypes[i].name)) return dnsTypes[i].type;
    if (!strncasecmp(name, "TYPE", 4) && name[4]) return atoi(name + 4);
    return 0;
}
static const char *typeName(int type, char *buf, size_t size) {
    for (size_t i = 0; i < sizeof dnsTypes / sizeof *dnsTypes; i++) if (dnsTypes[i].type == type) return dnsTypes[i].name;
    snprintf(buf, size, "TYPE%d", type);
    return buf;
}

// Decode a (possibly compressed) name at off. Returns the offset after it in
// place, or -1.
static long readName(const unsigned char *msg, size_t len, size_t off, char *out, size_t size) {
    size_t o = 0; long after = -1; int jumps = 0;
    out[0] = 0;
    for (;;) {
        if (off >= len) return -1;
        unsigned char l = msg[off];
        if ((l & 0xC0) == 0xC0) {
            if (off + 1 >= len || ++jumps > 32) return -1;
            if (after < 0) after = (long)off + 2;
            off = (size_t)((l & 0x3F) << 8 | msg[off + 1]);
            continue;
        }
        if (l == 0) { if (after < 0) after = (long)off + 1; break; }
        if (off + 1 + l > len || o + l + 2 >= size) return -1;
        for (size_t k = 0; k < l; k++) {
            unsigned char c = msg[off + 1 + k];
            if (c == '.' || c == '\\') { if (o + 3 >= size) return -1; out[o++] = '\\'; }
            out[o++] = (char)c;
        }
        out[o++] = '.';
        off += 1 + l;
    }
    if (!o) { out[o++] = '.'; }
    out[o] = 0;
    return after;
}

// rdata (at msg+off, rdlen) as zone-file text.
static void formatRdata(int type, const unsigned char *msg, size_t len, size_t off, size_t rdlen, char *out, size_t size) {
    const unsigned char *r = msg + off;
    char a[1025], b[1025];
    out[0] = 0;
    if (off + rdlen > len) { snprintf(out, size, "<truncated>"); return; }
    switch (type) {
    case 1: if (rdlen == 4) { inet_ntop(AF_INET, r, out, (socklen_t)size); return; } break;
    case 28: if (rdlen == 16) { inet_ntop(AF_INET6, r, out, (socklen_t)size); return; } break;
    case 2: case 5: case 12:
        if (readName(msg, len, off, a, sizeof a) >= 0) { snprintf(out, size, "%s", a); return; } break;
    case 15:
        if (rdlen > 2 && readName(msg, len, off + 2, a, sizeof a) >= 0) { snprintf(out, size, "%u %s", r[0] << 8 | r[1], a); return; } break;
    case 33:
        if (rdlen > 6 && readName(msg, len, off + 6, a, sizeof a) >= 0) {
            snprintf(out, size, "%u %u %u %s", r[0] << 8 | r[1], r[2] << 8 | r[3], r[4] << 8 | r[5], a); return;
        } break;
    case 6: {
        long p = readName(msg, len, off, a, sizeof a);
        long q = p >= 0 ? readName(msg, len, (size_t)p, b, sizeof b) : -1;
        if (q >= 0 && (size_t)q + 20 <= off + rdlen) {
            const unsigned char *n = msg + q;
            uint32_t v[5]; for (int i = 0; i < 5; i++) v[i] = (uint32_t)n[i * 4] << 24 | n[i * 4 + 1] << 16 | n[i * 4 + 2] << 8 | n[i * 4 + 3];
            snprintf(out, size, "%s %s %u %u %u %u %u", a, b, v[0], v[1], v[2], v[3], v[4]); return;
        }
        break;
    }
    case 16: {
        size_t o = 0, i = 0;
        while (i < rdlen && o + 4 < size) {
            size_t l = r[i++];
            if (o) out[o++] = ' ';
            out[o++] = '"';
            for (size_t k = 0; k < l && i < rdlen && o + 4 < size; k++, i++) {
                if (r[i] == '"' || r[i] == '\\') out[o++] = '\\';
                out[o++] = (char)r[i];
            }
            out[o++] = '"';
        }
        out[o] = 0;
        return;
    }
    case 257:
        if (rdlen >= 2 && (size_t)2 + r[1] <= rdlen) {
            snprintf(out, size, "%u %.*s \"%.*s\"", r[0], r[1], (const char *)r + 2, (int)(rdlen - 2 - r[1]), (const char *)r + 2 + r[1]); return;
        } break;
    }
    // Unknown (RFC 3597)
    size_t o = (size_t)snprintf(out, size, "\\# %zu ", rdlen);
    for (size_t i = 0; i < rdlen && o + 3 < size; i++) o += (size_t)snprintf(out + o, size - o, "%02x", r[i]);
}

typedef struct {
    int style; // 0 dig, 1 dig +short, 2 host, 3 nslookup
    const char *qname;
    int answers;
    BerrryToolIO *io;
} Printer;

static void printRecord(Printer *pr, const char *name, int type, unsigned ttl, const char *data) {
    char tb[16];
    FILE *f = pr->io->out;
    pr->answers++;
    switch (pr->style) {
    case 1: fprintf(f, "%s\n", data); break;
    case 2:
        if (type == 1) fprintf(f, "%s has address %s\n", name, data);
        else if (type == 28) fprintf(f, "%s has IPv6 address %s\n", name, data);
        else if (type == 15) fprintf(f, "%s mail is handled by %s\n", name, data);
        else if (type == 5) fprintf(f, "%s is an alias for %s\n", name, data);
        else if (type == 12) fprintf(f, "%s domain name pointer %s\n", name, data);
        else if (type == 16) fprintf(f, "%s descriptive text %s\n", name, data);
        else fprintf(f, "%s has %s record %s\n", name, typeName(type, tb, sizeof tb), data);
        break;
    case 3:
        if (type == 1 || type == 28) fprintf(f, "Name:\t%s\nAddress: %s\n", name, data);
        else if (type == 5) fprintf(f, "%s\tcanonical name = %s\n", name, data);
        else if (type == 15) fprintf(f, "%s\tmail exchanger = %s\n", name, data);
        else if (type == 12) fprintf(f, "%s\tname = %s\n", name, data);
        else if (type == 16) fprintf(f, "%s\ttext = %s\n", name, data);
        else fprintf(f, "%s\t%s = %s\n", name, typeName(type, tb, sizeof tb), data);
        break;
    default:
        fprintf(f, "%s\t\t%u\tIN\t%s\t%s\n", name, ttl, typeName(type, tb, sizeof tb), data);
    }
    fflush(f);
}

// --- system resolver (mDNSResponder) ---
typedef struct { Printer *pr; int done, error, gotAny; } ServiceQuery;

static void serviceReply(DNSServiceRef ref, DNSServiceFlags flags, uint32_t interface, DNSServiceErrorType error,
                         const char *fullname, uint16_t type, uint16_t klass, uint16_t rdlen, const void *rdata, uint32_t ttl, void *context) {
    (void)ref; (void)interface; (void)klass;
    ServiceQuery *q = context;
    if (error == kDNSServiceErr_NoSuchRecord || error == kDNSServiceErr_NoSuchName) {
        if (!q->error) q->error = error;
    } else if (error) {
        q->error = error;
    } else if (flags & kDNSServiceFlagsAdd) {
        char data[4096];
        formatRdata(type, rdata, rdlen, 0, rdlen, data, sizeof data);
        printRecord(q->pr, fullname, type, ttl, data);
        q->gotAny = 1;
    }
    if (!(flags & kDNSServiceFlagsMoreComing)) q->done = 1;
}

// 0 answered (or a negative answer: *nx set for NXDOMAIN), 9 timeout, 130 cancel.
static int systemQuery(Printer *pr, const char *name, int type, double timeout, int *nx) {
    DNSServiceRef ref = NULL;
    ServiceQuery q = {.pr = pr};
    DNSServiceErrorType e = DNSServiceQueryRecord(&ref, kDNSServiceFlagsReturnIntermediates, 0, name, (uint16_t)type,
                                                  kDNSServiceClass_IN, serviceReply, &q);
    if (e) { fprintf(pr->io->err, "dig: resolver error %d\n", (int)e); return 9; }
    int fd = DNSServiceRefSockFD(ref);
    double start = now();
    int status = 9;
    while (!q.done) {
        if (berrry_tool_cancelled(pr->io)) { status = 130; break; }
        if (now() - start > timeout) break;
        struct pollfd p = {.fd = fd, .events = POLLIN};
        if (poll(&p, 1, 50) > 0 && DNSServiceProcessResult(ref)) break;
    }
    if (q.done) status = 0;
    DNSServiceRefDeallocate(ref);
    if (q.error == kDNSServiceErr_NoSuchName) *nx = 1;
    return status;
}

// --- one server over UDP (TCP when truncated) ---
static size_t buildQuery(unsigned char *buf, size_t size, const char *name, int type, uint16_t id) {
    size_t o = 12;
    memset(buf, 0, 12);
    buf[0] = (unsigned char)(id >> 8); buf[1] = (unsigned char)id; buf[2] = 0x01; /* RD */ buf[5] = 1;
    const char *p = name;
    while (*p) {
        const char *dot = strchr(p, '.');
        size_t l = dot ? (size_t)(dot - p) : strlen(p);
        if (l == 0 || l > 63 || o + l + 6 > size) { if (!l && !dot) break; if (!l) { p++; continue; } return 0; }
        buf[o++] = (unsigned char)l; memcpy(buf + o, p, l); o += l;
        p += l; if (*p == '.') p++;
    }
    buf[o++] = 0;
    buf[o++] = (unsigned char)(type >> 8); buf[o++] = (unsigned char)type; buf[o++] = 0; buf[o++] = 1;
    return o;
}

static const char *rcodeName(int r) {
    static const char *n[] = {"NOERROR", "FORMERR", "SERVFAIL", "NXDOMAIN", "NOTIMP", "REFUSED"};
    return r >= 0 && r < 6 ? n[r] : "RCODE?";
}

static int serverQuery(Printer *pr, const char *server, unsigned short port, const char *name, int type, double timeout, int *nx) {
    BerrryToolIO *io = pr->io;
    Addresses addrs;
    int error = resolve(server, AF_UNSPEC, port, &addrs, io);
    if (error == ECANCELED) return 130;
    if (error || !addrs.count) { fprintf(io->err, "dig: couldn't get address for '%s': not found\n", server); return 10; }
    struct sockaddr *sa = (struct sockaddr *)&addrs.a[0];
    unsigned char q[512], reply[65536];
    uint16_t id = (uint16_t)arc4random();
    size_t qlen = buildQuery(q, sizeof q, name, type, id);
    if (!qlen) { fprintf(io->err, "dig: '%s' is not a legal name\n", name); return 1; }
    ssize_t n = -1;
    int s = socket(sa->sa_family, SOCK_DGRAM, 0);
    if (s < 0) return 10;
    for (int attempt = 0; attempt < 3 && n < 0; attempt++) {
        sendto(s, q, qlen, 0, sa, addrs.len[0]);
        double start = now();
        while (now() - start < timeout / 3) {
            if (berrry_tool_cancelled(io)) { close(s); return 130; }
            struct pollfd p = {.fd = s, .events = POLLIN};
            if (poll(&p, 1, 50) <= 0) continue;
            ssize_t r = recv(s, reply, sizeof reply, 0);
            if (r >= 12 && reply[0] == q[0] && reply[1] == q[1]) { n = r; break; }
        }
    }
    close(s);
    if (n < 0) { fprintf(io->err, ";; connection timed out; no servers could be reached\n"); return 9; }
    if (reply[2] & 0x02) { // truncated: TCP
        int t = socket(sa->sa_family, SOCK_STREAM, 0);
        if (t >= 0) {
            noSigpipe(t);
            unsigned char framed[514]; framed[0] = (unsigned char)(qlen >> 8); framed[1] = (unsigned char)qlen; memcpy(framed + 2, q, qlen);
            if (!berrry_io_connect(t, sa, addrs.len[0], timeout, ioCancelled, io) && send(t, framed, qlen + 2, 0) == (ssize_t)qlen + 2) {
                size_t got = 0, want = 2; unsigned char head[2];
                double start = now();
                while (got < want && now() - start < timeout) {
                    if (berrry_tool_cancelled(io)) break;
                    struct pollfd p = {.fd = t, .events = POLLIN};
                    if (poll(&p, 1, 50) <= 0) continue;
                    ssize_t r = want == 2 && got < 2 ? recv(t, head + got, 2 - got, 0) : recv(t, reply + got - 2, want - got, 0);
                    if (r <= 0) break;
                    got += (size_t)r;
                    if (want == 2 && got == 2) want = 2 + (size_t)(head[0] << 8 | head[1]);
                }
                if (want > 2 && got == want) n = (ssize_t)(want - 2);
            }
            close(t);
        }
    }
    size_t len = (size_t)n;
    int rcode = reply[3] & 0x0F;
    if (rcode == 3) *nx = 1;
    unsigned qd = reply[4] << 8 | reply[5], an = reply[6] << 8 | reply[7];
    if (pr->style == 0) {
        fprintf(io->out, ";; ->>HEADER<<- opcode: QUERY, status: %s, id: %u\n;; flags:%s%s%s%s; QUERY: %u, ANSWER: %u\n\n;; ANSWER SECTION:\n",
                rcodeName(rcode), id, reply[2] & 0x80 ? " qr" : "", reply[2] & 0x04 ? " aa" : "", reply[2] & 0x01 ? " rd" : "",
                reply[3] & 0x80 ? " ra" : "", qd, an);
    }
    size_t off = 12;
    char nm[1025], data[4096];
    for (unsigned i = 0; i < qd; i++) { long p = readName(reply, len, off, nm, sizeof nm); if (p < 0) return 1; off = (size_t)p + 4; }
    for (unsigned i = 0; i < an; i++) {
        long p = readName(reply, len, off, nm, sizeof nm);
        if (p < 0 || (size_t)p + 10 > len) break;
        const unsigned char *h = reply + p;
        int rtype = h[0] << 8 | h[1];
        unsigned ttl = (unsigned)h[4] << 24 | h[5] << 16 | h[6] << 8 | h[7];
        size_t rdlen = (size_t)(h[8] << 8 | h[9]);
        off = (size_t)p + 10;
        formatRdata(rtype, reply, len, off, rdlen, data, sizeof data);
        printRecord(pr, nm, rtype, ttl, data);
        off += rdlen;
    }
    if (rcode && rcode != 3 && pr->style != 0) fprintf(io->err, ";; server answered %s\n", rcodeName(rcode));
    return 0;
}

static void reverseName(const char *addr, char *out, size_t size) {
    struct in_addr a4; struct in6_addr a6;
    if (inet_pton(AF_INET, addr, &a4) == 1) {
        const unsigned char *b = (const unsigned char *)&a4;
        snprintf(out, size, "%u.%u.%u.%u.in-addr.arpa.", b[3], b[2], b[1], b[0]);
    } else if (inet_pton(AF_INET6, addr, &a6) == 1) {
        size_t o = 0;
        for (int i = 15; i >= 0 && o + 5 < size; i--) {
            o += (size_t)snprintf(out + o, size - o, "%x.%x.", a6.s6_addr[i] & 0xf, a6.s6_addr[i] >> 4);
        }
        snprintf(out + o, size - o, "ip6.arpa.");
    } else snprintf(out, size, "%s", addr);
}

static int isAddress(const char *s) { struct in_addr a4; struct in6_addr a6; return inet_pton(AF_INET, s, &a4) == 1 || inet_pton(AF_INET6, s, &a6) == 1; }

static void digUsage(FILE *f, const char *name) {
    if (!strcmp(name, "nslookup")) fputs("usage: nslookup [-type=TYPE] NAME|ADDRESS [SERVER]\n", f);
    else if (!strcmp(name, "host")) fputs("usage: host [-t TYPE] NAME|ADDRESS [SERVER]\n", f);
    else fputs("usage: dig [@SERVER] [-p PORT] [-t TYPE] [-x ADDRESS] [+short] NAME [TYPE]\n"
               "  TYPE: A AAAA MX TXT CNAME NS SOA PTR SRV CAA HTTPS ... (default A)\n"
               "  Without @SERVER the system resolver answers (no flags/status lines);\n"
               "  with it, one UDP query (TCP if truncated). +time=SECS sets the timeout.\n", f);
}

int berrry_tool_dig(int argc, char **argv, BerrryToolIO *io) {
    const char *base = strrchr(argv[0], '/'); base = base ? base + 1 : argv[0];
    const int program = !strcmp(base, "host") ? 2 : !strcmp(base, "nslookup") ? 3 : 0;
    int style = program;
    const char *server = NULL, *name = NULL;
    int type = 0, reverse = 0;
    unsigned short port = 53;
    double timeout = 5;
    for (int i = 1; i < argc; i++) {
        char *a = argv[i];
        if (!strcmp(a, "-h") || !strcmp(a, "--help") || !strcmp(a, "-help")) { digUsage(io->out, base); return 0; }
        if (a[0] == '@') { server = a + 1; continue; }
        if (a[0] == '+') {
            if (!strcmp(a, "+short")) style = 1;
            else if (!strncmp(a, "+time=", 6)) timeout = atof(a + 6);
            continue; // other +flags are accepted and ignored
        }
        if (!strncmp(a, "-type=", 6) || !strncmp(a, "-query=", 7) || !strncmp(a, "-q=", 3)) {
            type = typeNumber(strchr(a, '=') + 1);
            if (!type) { fprintf(io->err, "%s: unknown type %s\n", base, strchr(a, '=') + 1); return 1; }
            continue;
        }
        if (!strcmp(a, "-t") && i + 1 < argc) { type = typeNumber(argv[++i]); if (!type) { fprintf(io->err, "%s: unknown type %s\n", base, argv[i]); return 1; } continue; }
        if (!strcmp(a, "-x") && i + 1 < argc) { name = argv[++i]; reverse = 1; continue; }
        if (!strcmp(a, "-p") && i + 1 < argc) { port = (unsigned short)atoi(argv[++i]); continue; }
        if (!strcmp(a, "-W") && i + 1 < argc) { timeout = atof(argv[++i]); continue; }
        if (a[0] == '-' && a[1]) continue; // -4/-6/-v and friends: ignored
        if (!name) { name = a; continue; }
        int t = program == 0 ? typeNumber(a) : 0;
        if (t && !type) { type = t; continue; }
        if (program != 0 && !server) { server = a; continue; }
        fprintf(io->err, "%s: unexpected argument %s\n", base, a);
        return 1;
    }
    if (!name) { digUsage(io->err, base); return 1; }
    char qname[1100];
    if (reverse || (style >= 2 && isAddress(name))) { reverseName(name, qname, sizeof qname); if (!type) type = 12; }
    else snprintf(qname, sizeof qname, "%s", name);
    Printer pr = {.style = style, .qname = qname, .io = io};
    int types[3], ntypes = 0;
    if (type) types[ntypes++] = type;
    else if (style == 2) { types[0] = 1; types[1] = 28; types[2] = 15; ntypes = 3; }
    else if (style == 3) { types[0] = 1; types[1] = 28; ntypes = 2; }
    else types[ntypes++] = 1;
    if (style == 0) {
        char tb[16];
        fprintf(io->out, "; <<>> dig (berrry) <<>> %s%s %s %s\n", server ? "@" : "", server ? server : "", qname, typeName(types[0], tb, sizeof tb));
    }
    if (style == 3) fprintf(io->out, "Server:\t\t%s\nAddress:\t%s#%u\n\nNon-authoritative answer:\n", server ? server : "system resolver",
                            server ? server : "mDNSResponder", port);
    double start = now();
    int status = 0, nx = 0;
    for (int k = 0; k < ntypes; k++) {
        if (style == 0 && !server) fprintf(io->out, ";; ANSWER SECTION:\n");
        int r = server ? serverQuery(&pr, server, port, qname, types[k], timeout, &nx)
                       : systemQuery(&pr, qname, types[k], timeout, &nx);
        if (r == 130) return 130;
        if (r) { status = r; if (style != 0) fprintf(io->err, ";; connection timed out; no servers could be reached\n"); break; }
        if (nx) break;
    }
    if (style == 0) {
        fprintf(io->out, "\n;; Query time: %.0f msec\n;; SERVER: %s\n", (now() - start) * 1000,
                server ? server : "system resolver (mDNSResponder)");
        if (nx && !server) fprintf(io->out, ";; status: NXDOMAIN\n");
        else if (!pr.answers && !server && !status) fprintf(io->out, ";; no records (no such name, or no record of this type)\n");
    }
    // mDNSResponder reports NXDOMAIN and "no such record" alike, so for
    // host/nslookup no answer to any default type means not found.
    int notFound = nx || (!pr.answers && !status && !server && !type && style >= 2);
    if (notFound && style == 2) { fprintf(io->out, "Host %s not found%s\n", name, nx ? ": 3(NXDOMAIN)" : ""); return 1; }
    if (notFound && style == 3) { fprintf(io->out, "** server can't find %s: %s\n", name, nx ? "NXDOMAIN" : "no address"); return 1; }
    if (!pr.answers && !status) {
        char tb[16];
        if (style == 2) fprintf(io->out, "%s has no %s record\n", name, typeName(type ? type : 1, tb, sizeof tb));
        if (style == 3) fprintf(io->out, "*** Can't find %s: No answer\n", name);
    }
    fflush(io->out);
    return status;
}
