/* engine/http_check.h -- the one env.http request check, shared by every host.
 *
 * env.http hands a widget's url, method and headers to a curl argv (Kindle),
 * HttpURLConnection (Android), NSURLSession (iOS) or a hand-built HTTP/1.1
 * request (bare metal). Before any of them sees the request:
 *
 *   - the URL must be http:// or https:// (no file:, ftp:, gopher:, data:,
 *     and nothing that could read as a curl option);
 *   - the URL, method and every header name/value must hold no CR, LF or NUL
 *     (request/header splitting, and C strings silently cut at a NUL);
 *   - the method and header names must be HTTP tokens (no spaces or ':').
 *
 * Plain C over (pointer, length) pairs, so a JS string with an embedded NUL
 * is caught and the header can be included from C, Objective-C and the
 * stand-alone test (engine/tests/http_check_test.c, scripts/test-http-check.sh)
 * without QuickJS. The QuickJS front end is berrry_http_check_js in env.c,
 * called from js_env_http before any host's BerrryHost.http.
 *
 * Each function returns NULL when the input is fine, or a short reason. */
#ifndef BERRRY_HTTP_CHECK_H
#define BERRRY_HTTP_CHECK_H

#include <stddef.h>

static inline int berrry_http_has_crlfnul(const char *s, size_t n) {
    for (size_t i = 0; i < n; i++) {
        if (s[i] == '\r' || s[i] == '\n' || s[i] == '\0') return 1;
    }
    return 0;
}

/* RFC 9110 tchar. */
static inline int berrry_http_is_tchar(unsigned char c) {
    if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) return 1;
    switch (c) {
    case '!': case '#': case '$': case '%': case '&': case '\'': case '*':
    case '+': case '-': case '.': case '^': case '_': case '`': case '|': case '~':
        return 1;
    default:
        return 0;
    }
}

static inline int berrry_http_is_token(const char *s, size_t n) {
    if (n == 0) return 0;
    for (size_t i = 0; i < n; i++) {
        if (!berrry_http_is_tchar((unsigned char)s[i])) return 0;
    }
    return 1;
}

static inline int berrry_http_prefix_ci(const char *s, size_t n, const char *p) {
    size_t i = 0;
    for (; p[i]; i++) {
        if (i >= n) return 0;
        char c = s[i];
        if (c >= 'A' && c <= 'Z') c = (char)(c - 'A' + 'a');
        if (c != p[i]) return 0;
    }
    return 1;
}

static inline const char *berrry_http_check_url(const char *url, size_t n) {
    if (!url || n == 0) return "empty url";
    if (berrry_http_has_crlfnul(url, n)) return "CR, LF or NUL in url";
    if (!berrry_http_prefix_ci(url, n, "http://") && !berrry_http_prefix_ci(url, n, "https://"))
        return "url must be http:// or https://";
    size_t host = berrry_http_prefix_ci(url, n, "https://") ? 8 : 7;
    if (host >= n || url[host] == '/' || url[host] == '?' || url[host] == '#') return "url has no host";
    return NULL;
}

/* method may be NULL (= GET). */
static inline const char *berrry_http_check_method(const char *method, size_t n) {
    if (!method) return NULL;
    if (berrry_http_has_crlfnul(method, n)) return "CR, LF or NUL in method";
    if (!berrry_http_is_token(method, n)) return "method is not an HTTP token";
    return NULL;
}

static inline const char *berrry_http_check_header(const char *name, size_t name_len,
                                                   const char *value, size_t value_len) {
    if (!name || berrry_http_has_crlfnul(name, name_len)) return "CR, LF or NUL in header name";
    if (!berrry_http_is_token(name, name_len)) return "header name is not an HTTP token";
    if (value && berrry_http_has_crlfnul(value, value_len)) return "CR, LF or NUL in header value";
    return NULL;
}

/* The whole request at once: url, method (NULL = GET), and n_headers
 * name/value pairs as C strings (no embedded NUL possible here; callers
 * holding JS strings use the length-taking functions above). */
static inline const char *berrry_http_check(const char *url, const char *method,
                                            const char *const *names, const char *const *values,
                                            int n_headers) {
    size_t ul = 0, ml = 0;
    if (url) while (url[ul]) ul++;
    const char *why = berrry_http_check_url(url, ul);
    if (why) return why;
    if (method) while (method[ml]) ml++;
    why = berrry_http_check_method(method, ml);
    if (why) return why;
    for (int i = 0; i < n_headers; i++) {
        size_t nl = 0, vl = 0;
        if (names[i]) while (names[i][nl]) nl++;
        if (values && values[i]) while (values[i][vl]) vl++;
        why = berrry_http_check_header(names[i], nl, values ? values[i] : NULL, vl);
        if (why) return why;
    }
    return NULL;
}

#endif
