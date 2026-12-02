/* engine/tests/http_check_test.c -- engine/http_check.h, the env.http
 * request check every host runs (js_env_http in engine/env.c).
 * Run: bash scripts/test-http-check.sh */
#include <stdio.h>
#include <string.h>

#include "http_check.h"

static int fails, total;

static void expect(int want_ok, const char *why, const char *label) {
    total++;
    if ((why == NULL) != want_ok) {
        fails++;
        printf("FAIL %s: %s\n", label, why ? why : "accepted");
    }
}

#define URL(ok, s) expect(ok, berrry_http_check_url(s, sizeof(s) - 1), "url " #s)
#define METHOD(ok, s) expect(ok, berrry_http_check_method(s, sizeof(s) - 1), "method " #s)
#define HDR(ok, k, v) expect(ok, berrry_http_check_header(k, sizeof(k) - 1, v, sizeof(v) - 1), "header " #k ": " #v)

int main(void) {
    URL(1, "http://example.com/");
    URL(1, "https://api.open-meteo.com/v1/forecast?latitude=1&longitude=2");
    URL(1, "HTTPS://Example.com");
    URL(1, "http://127.0.0.1:8765/query");
    URL(1, "https://user@host/path with space");
    URL(0, "");
    URL(0, "file:///etc/passwd");
    URL(0, "ftp://example.com/");
    URL(0, "gopher://127.0.0.1:6379/_x");
    URL(0, "data:text/plain,hi");
    URL(0, "-o/tmp/x");
    URL(0, "@/etc/passwd");
    URL(0, "httpx://example.com");
    URL(0, "http:/example.com");
    URL(0, "http://");
    URL(0, "https:///path");
    URL(0, "http://example.com/\r\nX-Injected: 1");
    URL(0, "http://example.com/\n");
    URL(0, "http://example.com/\0file:///etc/passwd");

    METHOD(1, "GET");
    METHOD(1, "post");
    METHOD(1, "PROPFIND");
    METHOD(0, "GET / HTTP/1.1\r\nHost: evil");
    METHOD(0, "GET\n");
    METHOD(0, "GE\0T");
    METHOD(0, "GET /x");
    METHOD(0, "");
    expect(1, berrry_http_check_method(NULL, 0), "method NULL");

    HDR(1, "Authorization", "Bearer abc");
    HDR(1, "X-Api-Key", "");
    HDR(1, "Accept", "application/json; q=0.9");
    HDR(0, "X-A\r\nX-B", "1");
    HDR(0, "X-A", "1\r\nX-Injected: 2");
    HDR(0, "X-A", "1\n");
    HDR(0, "X-A", "1\0 2");
    HDR(0, "X-\0A", "1");
    HDR(0, "X A", "1");
    HDR(0, "X:A", "1");
    HDR(0, "", "1");

    const char *names[] = {"Accept", "X-Bad\n"};
    const char *values[] = {"*/*", "1"};
    expect(1, berrry_http_check("https://a.b/", "GET", names, values, 1), "whole ok");
    expect(1, berrry_http_check("https://a.b/", NULL, NULL, NULL, 0), "whole no method");
    expect(0, berrry_http_check("https://a.b/", "GET", names, values, 2), "whole bad header");
    expect(0, berrry_http_check("file:///x", "GET", NULL, NULL, 0), "whole bad url");
    expect(0, berrry_http_check(NULL, "GET", NULL, NULL, 0), "whole NULL url");

    printf("http_check: %d/%d passed\n", total - fails, total);
    return fails ? 1 : 0;
}
