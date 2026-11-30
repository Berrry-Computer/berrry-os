/* env.http on bare metal, JavaScript side. The request itself (DNS, TCP,
 * HTTP/1.1 framing) is http.zig on lwIP; this file is only what has to
 * touch QuickJS values (JS_DupValue/JS_FreeValue are static inlines that
 * the Zig side cannot call on 32-bit NaN-boxing builds):
 *
 *   bm_js_http      BerrryHost.http: parse (url, [opts], cb), start it
 *   bm_http_pump    main loop: deliver finished requests to their callbacks
 *   bm_net_set_caps flip env.capabilities.network once DHCP is bound
 *
 * Same response shape as the curl-backed hosts (engine/hosts/kindle.c):
 * {status, body, json, error}, plus `bytes` for opts.binary. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "engine.h"

#define BM_HTTP_SLOTS 8 /* http.zig MAX */

int bm_http_start(const char *url, const char *method, const char *headers, size_t headers_len,
                  const char *body, size_t body_len);
int bm_http_result(int id, int *status, const char **body, size_t *len, const char **err);
void bm_http_release(int id);

static struct {
    int active;
    int binary;
    JSValue cb;
} slots[BM_HTTP_SLOTS];

static char *opt_string(JSContext *ctx, JSValueConst obj, const char *name) {
    JSValue v = JS_GetPropertyStr(ctx, obj, name);
    char *out = NULL;
    if (JS_IsString(v)) {
        const char *s = JS_ToCString(ctx, v);
        if (s && *s) out = strdup(s);
        if (s) JS_FreeCString(ctx, s);
    }
    JS_FreeValue(ctx, v);
    return out;
}

/* opts.headers {k: v} -> "k: v\r\n..." */
static char *opt_headers(JSContext *ctx, JSValueConst opts, size_t *out_len) {
    JSValue h = JS_GetPropertyStr(ctx, opts, "headers");
    char *buf = NULL;
    size_t len = 0;
    if (JS_IsObject(h)) {
        JSPropertyEnum *props = NULL;
        uint32_t count = 0;
        if (JS_GetOwnPropertyNames(ctx, &props, &count, h, JS_GPN_STRING_MASK) == 0) {
            for (uint32_t i = 0; i < count; i++) {
                const char *key = JS_AtomToCString(ctx, props[i].atom);
                JSValue v = JS_GetProperty(ctx, h, props[i].atom);
                const char *val = JS_ToCString(ctx, v);
                if (key && val && !strchr(key, '\r') && !strchr(key, '\n') && !strchr(val, '\r') && !strchr(val, '\n')) {
                    size_t n = strlen(key) + strlen(val) + 4;
                    char *grown = realloc(buf, len + n + 1);
                    if (grown) {
                        buf = grown;
                        len += (size_t)snprintf(buf + len, n + 1, "%s: %s\r\n", key, val);
                    }
                }
                if (val) JS_FreeCString(ctx, val);
                if (key) JS_FreeCString(ctx, key);
                JS_FreeValue(ctx, v);
                JS_FreeAtom(ctx, props[i].atom);
            }
            js_free(ctx, props);
        }
    }
    JS_FreeValue(ctx, h);
    *out_len = len;
    return buf;
}

JSValue bm_js_http(JSContext *ctx, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_UNDEFINED;
    const char *url = JS_ToCString(ctx, argv[0]);
    if (!url || !*url) {
        if (url) JS_FreeCString(ctx, url);
        return JS_UNDEFINED;
    }
    char *method = NULL, *body = NULL, *headers = NULL;
    size_t headers_len = 0;
    if (argc >= 2 && JS_IsObject(argv[1]) && !JS_IsFunction(ctx, argv[1])) {
        method = opt_string(ctx, argv[1], "method");
        body = opt_string(ctx, argv[1], "body");
        headers = opt_headers(ctx, argv[1], &headers_len);
    }
    int cb_idx = argc >= 3 ? 2 : 1;
    int id = bm_http_start(url, method, headers, headers_len, body, body ? strlen(body) : 0);
    if (id >= 0 && id < BM_HTTP_SLOTS) {
        slots[id].active = 1;
        slots[id].binary = js_http_opts_binary(ctx, argc, argv);
        slots[id].cb = (cb_idx < argc && JS_IsFunction(ctx, argv[cb_idx])) ? JS_DupValue(ctx, argv[cb_idx]) : JS_UNDEFINED;
    }
    free(method);
    free(body);
    free(headers);
    JS_FreeCString(ctx, url);
    return JS_UNDEFINED;
}

int bm_http_pump(JSContext *ctx) {
    int delivered = 0;
    for (int id = 0; id < BM_HTTP_SLOTS; id++) {
        if (!slots[id].active) continue;
        int status = 0;
        const char *body = NULL, *err = NULL;
        size_t len = 0;
        if (!bm_http_result(id, &status, &body, &len, &err)) continue;
        JSValue cb = slots[id].cb;
        int binary = slots[id].binary;
        slots[id].active = 0;
        slots[id].cb = JS_UNDEFINED;

        JSValue resp = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, resp, "status", JS_NewInt32(ctx, status));
        JS_SetPropertyStr(ctx, resp, "body", binary ? JS_NewString(ctx, "") : JS_NewStringLen(ctx, body ? body : "", len));
        if (binary) JS_SetPropertyStr(ctx, resp, "bytes", js_new_uint8array(ctx, body, len));
        JS_SetPropertyStr(ctx, resp, "error", err ? JS_NewString(ctx, err) : JS_NULL);
        JSValue json = JS_NULL;
        if (!binary && body && len > 0 && status > 0) {
            /* JS_ParseJSON wants a NUL-terminated slice; http.zig's buffer
             * has no room promise past len, so copy only JSON-looking bodies. */
            size_t i = 0;
            while (i < len && (body[i] == ' ' || body[i] == '\t' || body[i] == '\r' || body[i] == '\n')) i++;
            if (i < len && (body[i] == '{' || body[i] == '[' || body[i] == '"' || body[i] == '-' || (body[i] >= '0' && body[i] <= '9') || body[i] == 't' || body[i] == 'f' || body[i] == 'n')) {
                char *z = malloc(len + 1);
                if (z) {
                    memcpy(z, body, len);
                    z[len] = 0;
                    json = JS_ParseJSON(ctx, z, len, "<http>");
                    free(z);
                    if (JS_IsException(json)) {
                        JS_FreeValue(ctx, JS_GetException(ctx));
                        json = JS_NULL;
                    }
                }
            }
        }
        JS_SetPropertyStr(ctx, resp, "json", json);
        bm_http_release(id);
        if (JS_IsFunction(ctx, cb)) {
            JSValue ret = JS_Call(ctx, cb, JS_UNDEFINED, 1, (JSValueConst *)&resp);
            if (JS_IsException(ret)) dump_exception(ctx);
            JS_FreeValue(ctx, ret);
        }
        JS_FreeValue(ctx, cb);
        JS_FreeValue(ctx, resp);
        delivered++;
    }
    if (delivered) {
        Runner *r = runner(ctx);
        if (r) r->pending_render = 1;
    }
    return delivered;
}

void bm_net_set_caps(JSContext *ctx, JSValue env, int on) {
    JSValue caps = JS_GetPropertyStr(ctx, env, "capabilities");
    if (JS_IsObject(caps)) JS_SetPropertyStr(ctx, caps, "network", JS_NewBool(ctx, on));
    JS_FreeValue(ctx, caps);
}
