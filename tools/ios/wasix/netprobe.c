// netprobe: WASIX socket smoke test for the iOS wasm3 host.
// Built by tools/ios/build-wasix-netprobe.sh against the pinned wasix-libc.
//
//   netprobe resolve NAME            print each address getaddrinfo returns
//   netprobe get HOST PORT PATH      HTTP/1.0 GET, print the response
//   netprobe loopback                listen/connect/accept/poll/echo on 127.0.0.1
//   netprobe refused PORT            connect to a closed local port, print errno
#include <arpa/inet.h>
#include <errno.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

static int resolve(const char *name) {
    struct addrinfo hints = {0}, *list, *ai;
    hints.ai_socktype = SOCK_STREAM;
    int rc = getaddrinfo(name, NULL, &hints, &list);
    if (rc) { fprintf(stderr, "getaddrinfo %s: %s\n", name, gai_strerror(rc)); return 2; }
    for (ai = list; ai; ai = ai->ai_next) {
        char text[INET6_ADDRSTRLEN];
        const void *raw = ai->ai_family == AF_INET
            ? (const void *)&((struct sockaddr_in *)ai->ai_addr)->sin_addr
            : (const void *)&((struct sockaddr_in6 *)ai->ai_addr)->sin6_addr;
        printf("%s %s\n", ai->ai_family == AF_INET ? "A" : "AAAA",
               inet_ntop(ai->ai_family, raw, text, sizeof(text)));
    }
    freeaddrinfo(list);
    return 0;
}

static int get(const char *host, const char *port, const char *path) {
    struct addrinfo hints = {0}, *list;
    hints.ai_socktype = SOCK_STREAM;
    int rc = getaddrinfo(host, port, &hints, &list);
    if (rc) { fprintf(stderr, "getaddrinfo %s: %s\n", host, gai_strerror(rc)); return 2; }
    // Try each address in turn (localhost may resolve to ::1 before 127.0.0.1).
    int fd = -1;
    for (struct addrinfo *ai = list; ai; ai = ai->ai_next) {
        fd = socket(ai->ai_family, SOCK_STREAM, 0);
        if (fd < 0) { perror("socket"); continue; }
        int one = 1;
        if (setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one))) perror("setsockopt TCP_NODELAY");
        if (connect(fd, ai->ai_addr, ai->ai_addrlen) == 0) break;
        perror("connect");
        close(fd);
        fd = -1;
    }
    freeaddrinfo(list);
    if (fd < 0) return 3;
    struct sockaddr_storage peer; socklen_t peerlen = sizeof(peer);
    if (getpeername(fd, (struct sockaddr *)&peer, &peerlen) == 0 && peer.ss_family == AF_INET)
        fprintf(stderr, "connected to port %d\n", ntohs(((struct sockaddr_in *)&peer)->sin_port));
    char request[512];
    int n = snprintf(request, sizeof(request), "GET %s HTTP/1.0\r\nHost: %s\r\nConnection: close\r\n\r\n", path, host);
    if (send(fd, request, n, 0) != n) { perror("send"); return 3; }
    char buffer[4096]; ssize_t got;
    while ((got = recv(fd, buffer, sizeof(buffer), 0)) > 0) fwrite(buffer, 1, got, stdout);
    if (got < 0) { perror("recv"); return 3; }
    shutdown(fd, SHUT_RDWR);
    close(fd);
    return 0;
}

static int loopback(void) {
    int server = socket(AF_INET, SOCK_STREAM, 0);
    int one = 1;
    setsockopt(server, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
    struct sockaddr_in addr = {0};
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = 0;
    if (bind(server, (struct sockaddr *)&addr, sizeof(addr))) { perror("bind"); return 2; }
    if (listen(server, 4)) { perror("listen"); return 2; }
    socklen_t len = sizeof(addr);
    if (getsockname(server, (struct sockaddr *)&addr, &len)) { perror("getsockname"); return 2; }
    int port = ntohs(addr.sin_port);
    if (port == 0) { fprintf(stderr, "no port\n"); return 2; }
    int client = socket(AF_INET, SOCK_STREAM, 0);
    if (connect(client, (struct sockaddr *)&addr, sizeof(addr))) { perror("connect"); return 2; }
    struct pollfd p = {.fd = server, .events = POLLIN};
    if (poll(&p, 1, 5000) != 1 || !(p.revents & POLLIN)) { fprintf(stderr, "poll accept failed\n"); return 2; }
    struct sockaddr_in from; socklen_t fromlen = sizeof(from);
    int peer = accept(server, (struct sockaddr *)&from, &fromlen);
    if (peer < 0) { perror("accept"); return 2; }
    if (send(client, "ping", 4, 0) != 4) { perror("send"); return 2; }
    p.fd = peer; p.events = POLLIN; p.revents = 0;
    if (poll(&p, 1, 5000) != 1) { fprintf(stderr, "poll read failed\n"); return 2; }
    char buffer[16] = {0};
    if (recv(peer, buffer, sizeof(buffer) - 1, 0) != 4) { perror("recv"); return 2; }
    if (write(peer, "pong", 4) != 4) { perror("write"); return 2; }
    char reply[16] = {0};
    if (read(client, reply, sizeof(reply) - 1) != 4) { perror("read"); return 2; }
    // Nothing more to read: a 100 ms poll times out.
    p.fd = client; p.events = POLLIN; p.revents = 0;
    int idle = poll(&p, 1, 100);
    shutdown(client, SHUT_WR);
    char eof;
    ssize_t end = recv(peer, &eof, 1, 0);
    printf("loopback port=%s got=%s reply=%s from=%s idle=%d eof=%zd\n", port > 0 ? "ok" : "bad",
           buffer, reply, inet_ntoa(from.sin_addr), idle, end);
    close(peer); close(client); close(server);
    return 0;
}

static int refused(const char *port) {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in addr = {0};
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = htons(atoi(port));
    int rc = connect(fd, (struct sockaddr *)&addr, sizeof(addr));
    int saved = errno;
    if (rc && saved == ECONNREFUSED) printf("connect=%d errno=ECONNREFUSED\n", rc);
    else printf("connect=%d errno=%d %s\n", rc, saved, strerror(saved));
    close(fd);
    return 0;
}

int main(int argc, char **argv) {
    setvbuf(stdout, NULL, _IONBF, 0);
    if (argc == 3 && !strcmp(argv[1], "resolve")) return resolve(argv[2]);
    if (argc == 5 && !strcmp(argv[1], "get")) return get(argv[2], argv[3], argv[4]);
    if (argc == 2 && !strcmp(argv[1], "loopback")) return loopback();
    if (argc == 3 && !strcmp(argv[1], "refused")) return refused(argv[2]);
    fprintf(stderr, "usage: netprobe resolve NAME | get HOST PORT PATH | loopback | refused PORT\n");
    return 64;
}
