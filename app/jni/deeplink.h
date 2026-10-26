#pragma once
/*
 * berrry://<spec> deep links, shared by the Android host (app/jni/host_android.c) and the iOS
 * host (app/ios/Runtime.m). Header-only so the two hosts, which share no other
 * C, parse links identically.
 *
 * A link may only open an app: `berrry://app.todo@full` -> `app.todo@full()`.
 * Any app or web page can fire a link, so it carries no params and cannot
 * reach services, dev tools or widget internals; `?query` and `#fragment` are
 * ignored. Returns 1 and writes the nav spec to out, or 0 for anything else.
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
