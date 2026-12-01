/* fetch for the Claude host: HTTP/1.1 over the platform's TCP/TLS streams.
 *
 * __host.fetchStart(id, url, method, headers, body, redirect, timeoutMs)
 * -> events ("response", status, [name, value, ...], url), ("data", bytes),
 * ("end") or ("error", message, code), the contract web.js's fetch() was
 * written against (NSURLSession on iOS). One connection per request
 * (Connection: close), Accept-Encoding: identity so no body needs decoding,
 * redirects followed here when the mode is "follow" (fetch semantics), and
 * an idle timeout (no bytes for timeoutMs, default 600 s). The body streams:
 * every chunk the network hands over becomes one "data" event, so SSE
 * reaches the JS side as it arrives.
 */
#include "claude_host_internal.h"
#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

struct ClaudeFetch {
    int fid, sid;
    char *url, *method;
    char **headers;
    int nheaders;
    uint8_t *body;
    size_t blen;
    char redirect[12];
    double timeout_ms, deadline;
    int redirects;
    int state;            /* 0 connecting, 1 headers, 2 body, 3 done */
    uint8_t *buf;         /* header bytes / partial chunk-size line */
    size_t len, cap;
    int chunked, no_body;
    long long remaining;  /* content-length left; -1 = until close */
    long long chunk_left;
    int chunk_state;      /* 0 size line, 1 data, 2 CRLF after data, 3 trailers */
    int status;
};

static double mono_ms(ClaudeHost *h) { return h->pf->mono_ns() / 1e6; }

static void free_fetch(ClaudeHost *h, ClaudeFetch *f) {
    for (int i = 0; i < CLAUDE_MAX_FETCH; i++) if (h->fetches[i] == f) h->fetches[i] = NULL;
    if (f->sid > 0) h->pf->net_close(f->sid);
    free(f->url); free(f->method); free(f->body); free(f->buf);
    for (int i = 0; i < f->nheaders * 2; i++) free(f->headers[i]);
    free(f->headers);
    free(f);
    h->pending--;
}

static void emit_error(ClaudeHost *h, ClaudeFetch *f, const char *msg, int code) {
    ClaudeEvent *e = claude_event_new(EV_FETCH, f->fid, FETCH_ERROR);
    e->text = strdup(msg);
    e->status = code;
    claude_event_push(h, e);
    free_fetch(h, f);
}
static void emit_end(ClaudeHost *h, ClaudeFetch *f) {
    claude_event_push(h, claude_event_new(EV_FETCH, f->fid, FETCH_END));
    free_fetch(h, f);
}
static void emit_data(ClaudeHost *h, ClaudeFetch *f, const uint8_t *p, size_t n) {
    if (!n) return;
    ClaudeEvent *e = claude_event_new(EV_FETCH, f->fid, FETCH_DATA);
    e->data = malloc(n);
    memcpy(e->data, p, n);
    e->len = n;
    claude_event_push(h, e);
}

/* scheme://[user@]host[:port][/path] -> parts. 0 ok. */
static int parse_url(const char *url, int *tls, char *host, size_t hcap, int *port, const char **path) {
    const char *p;
    if (!strncasecmp(url, "http://", 7)) { *tls = 0; *port = 80; p = url + 7; }
    else if (!strncasecmp(url, "https://", 8)) { *tls = 1; *port = 443; p = url + 8; }
    else return -1;
    const char *end = p + strcspn(p, "/?#");
    const char *at = memchr(p, '@', end - p);
    if (at) p = at + 1;
    const char *hs = p, *he;
    if (*p == '[') { hs = p + 1; he = memchr(hs, ']', end - hs); if (!he) return -1; p = he + 1; }
    else { he = memchr(p, ':', end - p); if (!he) he = end; p = he; }
    if (*p == ':') *port = atoi(p + 1);
    size_t hl = he - hs;
    if (!hl || hl >= hcap) return -1;
    memcpy(host, hs, hl); host[hl] = 0;
    *path = *end ? end : "/";
    return 0;
}

static char *resolve_location(const char *base, const char *loc) {
    if (!strncasecmp(loc, "http://", 7) || !strncasecmp(loc, "https://", 8)) return strdup(loc);
    const char *s = strstr(base, "://");
    if (!s) return strdup(loc);
    s += 3;
    if (loc[0] == '/' && loc[1] == '/') {
        size_t sl = s - base - 2;
        char *o = malloc(sl + strlen(loc) + 1);
        memcpy(o, base, sl); strcpy(o + sl, loc);
        return o;
    }
    const char *pathStart = s + strcspn(s, "/?#");
    size_t keep;
    if (loc[0] == '/') keep = pathStart - base;
    else {
        const char *q = pathStart + strcspn(pathStart, "?#");
        const char *slash = q;
        while (slash > pathStart && slash[-1] != '/') slash--;
        keep = slash > pathStart ? (size_t)(slash - base) : (size_t)(pathStart - base);
        if (slash == pathStart) {
            char *o = malloc(keep + strlen(loc) + 2);
            memcpy(o, base, keep); o[keep] = '/'; strcpy(o + keep + 1, loc);
            return o;
        }
    }
    char *o = malloc(keep + strlen(loc) + 1);
    memcpy(o, base, keep); strcpy(o + keep, loc);
    return o;
}

static int skip_header(const char *name) {
    static const char *const skip[] = {"host", "connection", "content-length", "transfer-encoding",
                                       "accept-encoding", "keep-alive", "proxy-connection", NULL};
    for (int i = 0; skip[i]; i++) if (!strcasecmp(name, skip[i])) return 1;
    return 0;
}

static void start_connect(ClaudeHost *h, ClaudeFetch *f) {
    int tls, port;
    char host[256];
    const char *path;
    if (parse_url(f->url, &tls, host, sizeof host, &port, &path)) {
        char msg[300];
        snprintf(msg, sizeof msg, "Invalid URL: %.250s", f->url);
        emit_error(h, f, msg, -1000);
        return;
    }
    f->sid = ++h->next_sid;
    f->state = 0;
    f->len = 0;
    f->deadline = mono_ms(h) + f->timeout_ms;
    if (h->pf->net_connect(h, f->sid, host, port, tls)) {
        f->sid = 0;
        emit_error(h, f, "could not connect", -1004);
    }
}

static void send_request(ClaudeHost *h, ClaudeFetch *f) {
    int tls, port;
    char host[256];
    const char *path;
    parse_url(f->url, &tls, host, sizeof host, &port, &path);
    size_t cap = 512 + strlen(f->url);
    for (int i = 0; i < f->nheaders; i++) cap += strlen(f->headers[2 * i]) + strlen(f->headers[2 * i + 1]) + 4;
    char *req = malloc(cap + f->blen);
    size_t n = 0;
    char pathbuf[8];
    const char *rp = path;
    if (*rp == '?') { snprintf(pathbuf, sizeof pathbuf, "/"); }
    n += sprintf(req + n, "%s %s%s HTTP/1.1\r\n", f->method, *rp == '?' ? "/" : "", rp);
    int defport = tls ? 443 : 80;
    if (port == defport) n += sprintf(req + n, "Host: %s\r\n", host);
    else n += sprintf(req + n, "Host: %s:%d\r\n", host, port);
    for (int i = 0; i < f->nheaders; i++) {
        const char *k = f->headers[2 * i], *v = f->headers[2 * i + 1];
        if (skip_header(k)) continue;
        n += sprintf(req + n, "%s: %s\r\n", k, v);
    }
    n += sprintf(req + n, "Accept-Encoding: identity\r\nConnection: close\r\n");
    int has_body = f->body && (f->blen || strcasecmp(f->method, "GET"));
    if (has_body || !strcasecmp(f->method, "POST") || !strcasecmp(f->method, "PUT") || !strcasecmp(f->method, "PATCH"))
        n += sprintf(req + n, "Content-Length: %zu\r\n", f->blen);
    n += sprintf(req + n, "\r\n");
    if (f->blen) { memcpy(req + n, f->body, f->blen); n += f->blen; }
    long w = h->pf->net_write(f->sid, req, n);
    free(req);
    if (w < 0) { emit_error(h, f, "write failed", -1005); return; }
    f->state = 1;
    f->len = 0;
}

static void buf_append(ClaudeFetch *f, const uint8_t *p, size_t n) {
    if (f->len + n + 1 > f->cap) {
        f->cap = (f->len + n + 1) * 2;
        f->buf = realloc(f->buf, f->cap);
    }
    memcpy(f->buf + f->len, p, n);
    f->len += n;
    f->buf[f->len] = 0;
}

/* Body bytes: returns 1 when the response is complete (and freed). */
static int feed_body(ClaudeHost *h, ClaudeFetch *f, const uint8_t *p, size_t n) {
    if (!f->chunked) {
        if (f->remaining >= 0 && (long long)n > f->remaining) n = (size_t)f->remaining;
        emit_data(h, f, p, n);
        if (f->remaining >= 0) {
            f->remaining -= n;
            if (f->remaining == 0) { emit_end(h, f); return 1; }
        }
        return 0;
    }
    size_t i = 0;
    while (i < n) {
        if (f->chunk_state == 1) {
            size_t take = n - i;
            if ((long long)take > f->chunk_left) take = (size_t)f->chunk_left;
            emit_data(h, f, p + i, take);
            i += take;
            f->chunk_left -= take;
            if (!f->chunk_left) f->chunk_state = 2;
            continue;
        }
        /* line-oriented states: collect to LF */
        uint8_t c = p[i++];
        buf_append(f, &c, 1);
        if (c != '\n') {
            if (f->len > 4096) { emit_error(h, f, "bad chunked encoding", -1005); return 1; }
            continue;
        }
        if (f->chunk_state == 0) {
            f->chunk_left = strtoll((char *)f->buf, NULL, 16);
            f->len = 0;
            if (f->chunk_left == 0) f->chunk_state = 3;
            else if (f->chunk_left < 0) { emit_error(h, f, "bad chunk size", -1005); return 1; }
            else f->chunk_state = 1;
        } else if (f->chunk_state == 2) {
            f->len = 0;
            f->chunk_state = 0;
        } else { /* trailers: an empty line ends the message */
            int empty = f->len <= 2;
            f->len = 0;
            if (empty) { emit_end(h, f); return 1; }
        }
    }
    return 0;
}

static int is_redirect(int s) { return s == 301 || s == 302 || s == 303 || s == 307 || s == 308; }

/* Header bytes arrived; returns 1 if the fetch finished/was restarted. */
static int feed_headers(ClaudeHost *h, ClaudeFetch *f, const uint8_t *p, size_t n) {
    buf_append(f, p, n);
    char *hdr = (char *)f->buf;
    char *endh = strstr(hdr, "\r\n\r\n");
    size_t sep = 4;
    if (!endh) { endh = strstr(hdr, "\n\n"); sep = 2; }
    if (!endh) {
        if (f->len > 65536) { emit_error(h, f, "response headers too large", -1005); return 1; }
        return 0;
    }
    *endh = 0;
    size_t body_off = (endh - hdr) + sep;
    int status = 0;
    if (strncmp(hdr, "HTTP/", 5) || !strchr(hdr, ' ')) { emit_error(h, f, "bad HTTP response", -1005); return 1; }
    status = atoi(strchr(hdr, ' ') + 1);
    if (status >= 100 && status < 200 && status != 101) {
        /* 100 Continue and friends: drop and parse what follows */
        size_t rest = f->len - body_off;
        memmove(f->buf, f->buf + body_off, rest);
        f->len = rest;
        f->buf[rest] = 0;
        return rest ? feed_headers(h, f, (const uint8_t *)"", 0) : 0;
    }
    /* parse header lines */
    int cap = 16, cnt = 0;
    char **list = malloc(sizeof(char *) * cap * 2);
    char *location = NULL;
    f->chunked = 0;
    f->remaining = -1;
    char *line = strchr(hdr, '\n');
    while (line) {
        line++;
        char *nl = strchr(line, '\n');
        if (nl) *nl = 0;
        size_t ll = strlen(line);
        if (ll && line[ll - 1] == '\r') line[--ll] = 0;
        char *colon = strchr(line, ':');
        if (colon) {
            *colon = 0;
            char *v = colon + 1;
            while (*v == ' ' || *v == '\t') v++;
            size_t vl = strlen(v);
            while (vl && (v[vl - 1] == ' ' || v[vl - 1] == '\t')) v[--vl] = 0;
            for (char *k = line; *k; k++) *k = (char)tolower((unsigned char)*k);
            if (!strcmp(line, "transfer-encoding") && strstr(v, "chunked")) f->chunked = 1;
            else if (!strcmp(line, "content-length")) f->remaining = strtoll(v, NULL, 10);
            else if (!strcmp(line, "location")) location = v;
            if (cnt == cap) { cap *= 2; list = realloc(list, sizeof(char *) * cap * 2); }
            list[2 * cnt] = strdup(line);
            list[2 * cnt + 1] = strdup(v);
            cnt++;
        }
        line = nl;
    }
    if (is_redirect(status) && location && strcmp(f->redirect, "manual")) {
        for (int i = 0; i < cnt * 2; i++) free(list[i]);
        free(list);
        if (!strcmp(f->redirect, "error")) { emit_error(h, f, "unexpected redirect", -1007); return 1; }
        if (++f->redirects > 20) { emit_error(h, f, "too many redirects", -1007); return 1; }
        char *next = resolve_location(f->url, location);
        free(f->url);
        f->url = next;
        if (status == 303 || ((status == 301 || status == 302) && !strcasecmp(f->method, "POST"))) {
            if (strcasecmp(f->method, "HEAD")) { free(f->method); f->method = strdup("GET"); }
            free(f->body); f->body = NULL; f->blen = 0;
            for (int i = 0; i < f->nheaders; i++)
                if (!strcasecmp(f->headers[2 * i], "content-type")) f->headers[2 * i][0] = 0;
        }
        h->pf->net_close(f->sid);
        f->sid = 0;
        start_connect(h, f);
        return 1;
    }
    f->status = status;
    f->no_body = !strcasecmp(f->method, "HEAD") || status == 204 || status == 304;
    if (f->chunked) f->remaining = -1;
    ClaudeEvent *e = claude_event_new(EV_FETCH, f->fid, FETCH_RESPONSE);
    e->status = status;
    e->headers = list;
    e->nheaders = cnt;
    e->text = strdup(f->url);
    claude_event_push(h, e);
    f->state = 2;
    f->chunk_state = 0;
    size_t rest = f->len - body_off;
    uint8_t *tmp = NULL;
    if (rest) { tmp = malloc(rest); memcpy(tmp, f->buf + body_off, rest); }
    f->len = 0;
    if (f->no_body || f->remaining == 0) { free(tmp); emit_end(h, f); return 1; }
    int done = rest ? feed_body(h, f, tmp, rest) : 0;
    free(tmp);
    return done;
}

static ClaudeFetch *by_sid(ClaudeHost *h, int sid) {
    for (int i = 0; i < CLAUDE_MAX_FETCH; i++) if (h->fetches[i] && h->fetches[i]->sid == sid) return h->fetches[i];
    return NULL;
}
static ClaudeFetch *by_fid(ClaudeHost *h, int fid) {
    for (int i = 0; i < CLAUDE_MAX_FETCH; i++) if (h->fetches[i] && h->fetches[i]->fid == fid) return h->fetches[i];
    return NULL;
}

void claude_fetch_net(ClaudeHost *h, int sid, int kind, const void *p, size_t n, const char *error) {
    ClaudeFetch *f = by_sid(h, sid);
    if (!f) return;
    f->deadline = mono_ms(h) + f->timeout_ms;
    switch (kind) {
    case CLAUDE_NET_CONNECTED:
        if (f->state == 0) send_request(h, f);
        break;
    case CLAUDE_NET_DATA:
        if (f->state == 1) feed_headers(h, f, p, n);
        else if (f->state == 2) feed_body(h, f, p, n);
        break;
    case CLAUDE_NET_END:
        f->sid = 0; /* the platform closed it */
        if (f->state == 2 && !f->chunked && f->remaining < 0) emit_end(h, f);
        else emit_error(h, f, f->state == 2 ? "socket hang up (response truncated)" : "socket hang up", -1005);
        break;
    case CLAUDE_NET_ERROR: {
        f->sid = 0;
        const char *m = error ? error : "network error";
        int code = -1005;
        if (strstr(m, "resolve") || strstr(m, "not found") || strstr(m, "nodename")) code = -1003;
        else if (strstr(m, "refused")) code = -1004;
        else if (strstr(m, "timed out")) code = -1001;
        else if (strstr(m, "network is down") || strstr(m, "unreachable")) code = -1009;
        emit_error(h, f, m, code);
        break;
    }
    }
}

void claude_fetch_start(ClaudeHost *h, int fid, const char *url, const char *method,
                        char **headers, int nheaders, const uint8_t *body, size_t blen,
                        const char *redirect, double timeout_ms) {
    int slot = -1;
    for (int i = 0; i < CLAUDE_MAX_FETCH; i++) if (!h->fetches[i]) { slot = i; break; }
    ClaudeFetch *f = calloc(1, sizeof *f);
    f->fid = fid;
    f->url = strdup(url);
    f->method = strdup(method && *method ? method : "GET");
    f->headers = headers;
    f->nheaders = nheaders;
    if (blen) { f->body = malloc(blen); memcpy(f->body, body, blen); }
    f->blen = blen;
    snprintf(f->redirect, sizeof f->redirect, "%s", redirect && *redirect ? redirect : "follow");
    f->timeout_ms = timeout_ms > 0 ? timeout_ms : 600000;
    h->pending++;
    if (slot < 0) { emit_error(h, f, "too many concurrent requests", -1005); return; }
    h->fetches[slot] = f;
    start_connect(h, f);
}

void claude_fetch_abort(ClaudeHost *h, int fid) {
    ClaudeFetch *f = by_fid(h, fid);
    if (f) free_fetch(h, f);
}

double claude_fetch_timeouts(ClaudeHost *h) {
    double now = mono_ms(h), next = -1;
    for (int i = 0; i < CLAUDE_MAX_FETCH; i++) {
        ClaudeFetch *f = h->fetches[i];
        if (!f) continue;
        if (f->deadline <= now) { emit_error(h, f, "The request timed out.", -1001); continue; }
        if (next < 0 || f->deadline < next) next = f->deadline;
    }
    return next;
}

void claude_fetch_close_all(ClaudeHost *h) {
    for (int i = 0; i < CLAUDE_MAX_FETCH; i++) if (h->fetches[i]) free_fetch(h, h->fetches[i]);
}
