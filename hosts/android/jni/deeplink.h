#pragma once
/*
 * berrry://<spec> deep links, shared by the Android host (hosts/android/jni/host_android.c) and the iOS
 * host (hosts/ios/Runtime.m). Header-only so the two hosts, which share no other
 * C, parse links identically.
 *
 * A link may only open an app: `berrry://app.todo@full` -> `app.todo@full()`.
 * Any app or web page can fire a link, so it cannot reach services, dev tools
 * or widget internals. berrry_deeplink_spec returns 1 and writes the nav spec
 * to out, or 0 for anything else; `?query` and `#fragment` never reach it.
 *
 * Query params are opt-in per app. An app that wants some lists their names in
 * a `link-params` file next to its index.js (`exe` for app.wine@full); the host
 * reads that file and berrry_deeplink_params keeps only those keys, as JSON
 * strings: `berrry://app.wine@full?exe=SOL.EXE` -> `{"exe":"SOL.EXE"}`. An app
 * without the file gets `{}`, as before. Values are percent-decoded, printable
 * ASCII only and short; anything else drops that param.
 */
#include <stddef.h>
#include <string.h>
#include <ctype.h>

static inline int berrry_deeplink_spec(const char *url, char *out, size_t out_len) {
    static const char scheme[] = "berrry://";
    size_t i, n, start = sizeof(scheme) - 1;
    int at = 0, paren = -1;
    if (!url || !out || out_len < 8) return 0;
    for (i = 0; i < start; i++)
        if (!url[i] || tolower((unsigned char)url[i]) != scheme[i]) return 0;
    url += start;
    n = strcspn(url, "?#");
    while (n && url[n - 1] == '/') n--;
    if (n < 7 || strncmp(url, "app.", 4) != 0 || !islower((unsigned char)url[4]) || n + 3 > out_len || n > 120) return 0;
    for (i = 0; i < n; i++) {
        unsigned char c = (unsigned char)url[i];
        if (paren >= 0) {
            if (c == ')' && i == n - 1) continue;
            if (!(islower(c) || isdigit(c) || c == '~' || c == ',' || c == '_')) return 0;
        } else if (c == '(') {
            if (!at) return 0;
            paren = (int)i;
        } else if (c == '@') {
            if (at++) return 0;
        } else if (!(islower(c) || isdigit(c) || c == '.' || c == '_' || c == '+' || c == '-')) {
            return 0;
        }
    }
    if (!at || url[n - 1] == '@' || (paren >= 0 && url[n - 1] != ')')) return 0;
    memcpy(out, url, n);
    if (paren < 0) out[n++] = '(', out[n++] = ')';
    out[n] = 0;
    return 1;
}

/* A bare nav spec from outside the app (the launch Intent's `navigate`
 * extra: `am start ... --es navigate 'app.foo@full()'`) under the same rule
 * as a link: only app.* specs, same charset, no params of its own. Any app
 * can send that Intent, so it gets no more reach than berrry://. Writes the
 * normalized spec (`app.foo@full` -> `app.foo@full()`) to out. */
static inline int berrry_deeplink_nav_spec(const char *spec, char *out, size_t out_len) {
    static const char scheme[] = "berrry://";
    char url[sizeof(scheme) + 128];
    size_t n;
    if (!spec || strpbrk(spec, "?#/")) return 0;
    n = strlen(spec);
    if (n > 120) return 0;
    memcpy(url, scheme, sizeof(scheme) - 1);
    memcpy(url + sizeof(scheme) - 1, spec, n + 1);
    return berrry_deeplink_spec(url, out, out_len);
}

static inline int berrry_deeplink_hex(int c) {
    if (c >= '0' && c <= '9') return c - '0';
    c = tolower(c);
    return c >= 'a' && c <= 'f' ? c - 'a' + 10 : -1;
}

/* Is `key` (len n) one of the whitespace/comma separated names in `allowed`? */
static inline int berrry_deeplink_allowed(const char *allowed, const char *key, size_t n) {
    const char *p = allowed;
    while (p && *p) {
        while (*p && (isspace((unsigned char)*p) || *p == ',')) p++;
        size_t m = 0;
        while (p[m] && !isspace((unsigned char)p[m]) && p[m] != ',') m++;
        if (m && m == n && strncmp(p, key, n) == 0) return 1;
        p += m;
    }
    return 0;
}

/* `url`'s query, filtered by `allowed` (see above), as a JSON object in out.
 * Returns the number of params kept; out is "{}" when none are (or on error). */
static inline int berrry_deeplink_params(const char *url, const char *allowed, char *out, size_t out_len) {
    if (!out || out_len < 3) return 0;
    strcpy(out, "{}");
    const char *q = url ? strchr(url, '?') : NULL;
    if (!q || !allowed) return 0;
    q++;
    size_t qlen = strcspn(q, "#"), o = 1, i = 0;
    int kept = 0;
    while (i < qlen) {
        size_t end = i;
        while (end < qlen && q[end] != '&') end++;
        size_t eq = i;
        while (eq < end && q[eq] != '=') eq++;
        const char *key = q + i;
        size_t klen = eq - i;
        int ok = klen > 0 && klen <= 32 && eq < end;
        for (size_t k = 0; ok && k < klen; k++)
            ok = islower((unsigned char)key[k]) || isdigit((unsigned char)key[k]) || (k && key[k] == '_');
        ok = ok && berrry_deeplink_allowed(allowed, key, klen);
        char val[129];
        size_t vlen = 0;
        for (size_t k = eq + 1; ok && k < end; k++) {
            int c = (unsigned char)q[k];
            if (c == '+') c = ' ';
            else if (c == '%') {
                int hi = k + 2 < end ? berrry_deeplink_hex(q[k + 1]) : -1;
                int lo = hi >= 0 ? berrry_deeplink_hex(q[k + 2]) : -1;
                if (lo < 0) { ok = 0; break; }
                c = hi * 16 + lo;
                k += 2;
            }
            if (c < 0x20 || c > 0x7e || vlen + 1 >= sizeof(val)) { ok = 0; break; }
            val[vlen++] = (char)c;
        }
        /* key + value with every char escaped, quotes, colon, comma, "}". */
        if (ok && o + klen + vlen * 2 + 8 < out_len) {
            if (kept) out[o++] = ',';
            out[o++] = '"';
            memcpy(out + o, key, klen);
            o += klen;
            out[o++] = '"';
            out[o++] = ':';
            out[o++] = '"';
            for (size_t k = 0; k < vlen; k++) {
                if (val[k] == '"' || val[k] == '\\') out[o++] = '\\';
                out[o++] = val[k];
            }
            out[o++] = '"';
            kept++;
        }
        i = end + 1;
    }
    out[o++] = '}';
    out[o] = 0;
    return kept;
}
