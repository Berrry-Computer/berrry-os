/* engine/state.c -- JSON state I/O: env.state, child state, shared cache, route sessions, state keys.
 * Part of the Berrry widget engine; see docs/architecture.md. */
#include "engine.h"

static int save_child_state(JSContext *ctx, JSValueConst env_obj, const char *state_path);
static int save_shared_cache(JSContext *ctx, JSValueConst env_obj, const char *state_path);
static void state_key_for_spec(const char *spec, char *out, size_t out_len);

JSValue load_state(JSContext *ctx, const char *path) {
    if (!path || !*path) {
        return JS_NewObject(ctx);
    }
    if (!file_exists(path)) {
        return JS_NewObject(ctx);
    }

    size_t len = 0;
    char *src = read_file(path, &len);
    if (!src) {
        return JS_NewObject(ctx);
    }

    JSValue state = JS_ParseJSON(ctx, src, len, path);
    free(src);
    if (JS_IsException(state)) {
        fprintf(stderr, "state parse failed: %s\n", path);
        dump_exception(ctx);
        return JS_NewObject(ctx);
    }
    if (!JS_IsObject(state)) {
        JS_FreeValue(ctx, state);
        return JS_NewObject(ctx);
    }
    return state;
}

/* Accepts either inline JSON (starts with '{') or a path to a .json file, so a
 * test can seed one small value on the command line without a temp file, and a
 * fixture too big to quote can still live on disk. Anything unparseable is
 * reported and degrades to an empty object -- a seed failing silently would
 * look exactly like the widget ignoring the seed. */
JSValue load_seed_object(JSContext *ctx, const char *arg, const char *label) {
    if (!arg || !*arg) {
        return JS_NewObject(ctx);
    }
    if (arg[0] != '{') {
        return load_state(ctx, arg);
    }
    JSValue parsed = JS_ParseJSON(ctx, arg, strlen(arg), label);
    if (JS_IsException(parsed)) {
        fprintf(stderr, "bad %s JSON\n", label);
        dump_exception(ctx);
        JS_FreeValue(ctx, parsed);
        return JS_NewObject(ctx);
    }
    if (!JS_IsObject(parsed)) {
        fprintf(stderr, "%s must be a JSON object\n", label);
        JS_FreeValue(ctx, parsed);
        return JS_NewObject(ctx);
    }
    return parsed;
}

/* "spec|{params}" -> the host's per-instance file. 0 when the host keeps the
 * engine layout (no BerrryHost.state_file) or the key is malformed. */
static int instance_state_file(const char *state_key, char *out, size_t out_len) {
    const BerrryHost *host = berrry_engine_host();
    if (!host->state_file || !state_key) return 0;
    const char *bar = strchr(state_key, '|');
    if (!bar || bar == state_key) return 0;
    char spec[256];
    size_t n = (size_t)(bar - state_key);
    if (n >= sizeof(spec)) return 0;
    memcpy(spec, state_key, n);
    spec[n] = '\0';
    return host->state_file(spec, bar + 1, out, out_len);
}

JSValue load_instance_state(JSContext *ctx, const char *state_key) {
    char path[1024];
    if (!instance_state_file(state_key, path, sizeof(path))) return JS_NewObject(ctx);
    return load_state(ctx, path);
}

void forget_instance_state(const char *state_key) {
    char path[1024];
    if (instance_state_file(state_key, path, sizeof(path))) (void)unlink(path);
}

JSValue load_child_state(JSContext *ctx, const char *state_path) {
    /* Per-instance files: children load lazily, one file each. */
    if (berrry_engine_host()->state_file) return JS_NewObject(ctx);
    char *path = child_state_path_for_state(state_path);
    JSValue out = load_state(ctx, path);
    free(path);

    /* One-time migration from builds where the overlay keyboard used the
     * durable embedded-widget store. Drop those entries in memory; the next
     * legitimate boundary save removes them from the sidecar on disk. */
    JSPropertyEnum *props = NULL;
    uint32_t count = 0;
    if (JS_IsObject(out) &&
        JS_GetOwnPropertyNames(ctx, &props, &count, out,
                               JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) == 0) {
        for (uint32_t i = 0; i < count; i++) {
            const char *key = JS_AtomToCString(ctx, props[i].atom);
            if (key && strncmp(key, "input.keyboard@", strlen("input.keyboard@")) == 0) {
                JS_DeleteProperty(ctx, out, props[i].atom, 0);
            }
            if (key) JS_FreeCString(ctx, key);
            JS_FreeAtom(ctx, props[i].atom);
        }
        js_free(ctx, props);
    }
    return out;
}

int save_json_value(JSContext *ctx, JSValueConst value, const char *path, const char *label) {
    if (!path || !*path) {
        return 0;
    }
    JSValue space = JS_NewInt32(ctx, 2);
    JSValue json = JS_JSONStringify(ctx, value, JS_UNDEFINED, space);
    JS_FreeValue(ctx, space);
    if (JS_IsException(json)) {
        fprintf(stderr, "%s stringify failed: %s\n", label ? label : "json", path);
        dump_exception(ctx);
        JS_FreeValue(ctx, json);
        return -1;
    }

    size_t len = 0;
    const char *s = JS_ToCStringLen(ctx, &len, json);
    if (!s) {
        JS_FreeValue(ctx, json);
        return -1;
    }
    if (write_file_atomic(path, s, len, 1) != 0) {
        fprintf(stderr, "%s write failed: %s: %s\n", label ? label : "json", path, strerror(errno));
        JS_FreeCString(ctx, s);
        JS_FreeValue(ctx, json);
        return -1;
    }
    JS_FreeCString(ctx, s);
    JS_FreeValue(ctx, json);
    return 0;
}

/* BerrryHost.state_file: every persistent child to its own file. A file is
 * rewritten only when its JSON changed since this process last wrote it, so a
 * debounced save of a screen with many children is not a write per child. */
#define SAVED_INSTANCE_SLOTS 256
static struct { uint32_t path_hash, json_hash; } g_saved_instances[SAVED_INSTANCE_SLOTS];

static uint32_t fnv1a_str(const char *s, size_t len) {
    uint32_t h = 0x811c9dc5u;
    for (size_t i = 0; i < len; i++) {
        h ^= (uint8_t)s[i];
        h *= 0x01000193u;
    }
    return h;
}

static int save_instance_states(JSContext *ctx, JSValueConst env_obj) {
    JSValue store = JS_GetPropertyStr(ctx, env_obj, "_embeddedState");
    JSPropertyEnum *props = NULL;
    uint32_t count = 0;
    int rc = 0;
    if (JS_IsObject(store) &&
        JS_GetOwnPropertyNames(ctx, &props, &count, store,
                               JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) == 0) {
        for (uint32_t i = 0; i < count; i++) {
            const char *key = JS_AtomToCString(ctx, props[i].atom);
            char path[1024];
            if (key && instance_state_file(key, path, sizeof(path))) {
                JSValue v = JS_GetProperty(ctx, store, props[i].atom);
                JSValue json = JS_IsObject(v) ? JS_JSONStringify(ctx, v, JS_UNDEFINED, JS_UNDEFINED)
                                              : JS_UNDEFINED;
                size_t len = 0;
                const char *js = JS_IsString(json) ? JS_ToCStringLen(ctx, &len, json) : NULL;
                if (js) {
                    uint32_t ph = fnv1a_str(path, strlen(path));
                    uint32_t jh = fnv1a_str(js, len);
                    unsigned slot = ph % SAVED_INSTANCE_SLOTS;
                    if (g_saved_instances[slot].path_hash != ph ||
                        g_saved_instances[slot].json_hash != jh) {
                        if (write_file_atomic(path, js, len, 1) == 0) {
                            g_saved_instances[slot].path_hash = ph;
                            g_saved_instances[slot].json_hash = jh;
                        } else {
                            fprintf(stderr, "child state write failed: %s: %s\n", path, strerror(errno));
                            rc = -1;
                        }
                    }
                    JS_FreeCString(ctx, js);
                } else if (JS_IsException(json)) {
                    JSValue ex = JS_GetException(ctx);
                    JS_FreeValue(ctx, ex);
                }
                JS_FreeValue(ctx, json);
                JS_FreeValue(ctx, v);
            }
            if (key) JS_FreeCString(ctx, key);
            JS_FreeAtom(ctx, props[i].atom);
        }
        js_free(ctx, props);
    }
    JS_FreeValue(ctx, store);
    return rc;
}

static int save_child_state(JSContext *ctx, JSValueConst env_obj, const char *state_path) {
    if (berrry_engine_host()->state_file) return save_instance_states(ctx, env_obj);
    char *path = child_state_path_for_state(state_path);
    if (!path) {
        return 0;
    }
    JSValue child_state = JS_GetPropertyStr(ctx, env_obj, "_embeddedState");
    int rc = save_json_value(ctx, child_state, path, "child state");
    JS_FreeValue(ctx, child_state);
    free(path);
    return rc;
}

/* The other half of --cache-shared. cacheShared is the only channel some
 * results ever travel on -- a modal child with no terminal tab replies into
 * '_result:<token>', and focus lives in '_inlineFocus' -- so without a dump
 * those runs have no observable outcome at all: the state file shows the
 * widget's own bookkeeping, never what it published for someone else. */
static int save_shared_cache(JSContext *ctx, JSValueConst env_obj, const char *state_path) {
    /* A host with its own state layout has its own cacheShared too. */
    if (berrry_engine_host()->state_file) return 0;
    char *path = state_sidecar_path(state_path, ".shared.json");
    if (!path) {
        return 0;
    }
    JSValue shared = JS_GetPropertyStr(ctx, env_obj, "_cacheShared");
    int rc = save_json_value(ctx, shared, path, "shared cache");
    JS_FreeValue(ctx, shared);
    free(path);
    return rc;
}

int save_state(JSContext *ctx, JSValueConst env_obj, const char *path) {
    if (!path || !*path) {
        return 0;
    }
    JSValue state = JS_GetPropertyStr(ctx, env_obj, "state");
    int rc = save_json_value(ctx, state, path, "state");
    JS_FreeValue(ctx, state);
    if (rc != 0) {
        return rc;
    }
    rc = save_child_state(ctx, env_obj, path);
    if (rc != 0) {
        return rc;
    }
    return save_shared_cache(ctx, env_obj, path);
}

static void state_key_for_spec(const char *spec, char *out, size_t out_len) {
    if (!out || out_len == 0) {
        return;
    }
    if (!spec || !*spec || strncmp(spec, "app.home.launcher@", 18) == 0) {
        snprintf(out, out_len, "home");
        return;
    }
    if (strncmp(spec, "app.clock@full", 14) == 0) {
        snprintf(out, out_len, "clock-app");
        return;
    }
    if (strncmp(spec, "app.stopwatch@full", 18) == 0) {
        snprintf(out, out_len, "stopwatch");
        return;
    }
    if (strncmp(spec, "display.clock@", 14) == 0) {
        snprintf(out, out_len, "clock");
        return;
    }
    if (strncmp(spec, "display.date@", 13) == 0) {
        snprintf(out, out_len, "date");
        return;
    }

    size_t n = 0;
    for (const char *p = spec; *p && n + 1 < out_len; p++) {
        char ch = *p;
        if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')) {
            if (ch >= 'A' && ch <= 'Z') ch = (char)(ch - 'A' + 'a');
            out[n++] = ch;
        } else if (n > 0 && out[n - 1] != '-') {
            out[n++] = '-';
        }
    }
    while (n > 0 && out[n - 1] == '-') {
        n--;
    }
    if (n == 0) {
        snprintf(out, out_len, "route");
    } else {
        out[n] = '\0';
    }
}

char *state_path_for_spec(const char *base_state_path, const char *spec) {
    char *dir = dirname_dup(base_state_path);
    char key[160];
    state_key_for_spec(spec, key, sizeof(key));
    char file[192];
    snprintf(file, sizeof(file), "%s.json", key);
    char *out = join_path(dir, file);
    free(dir);
    return out;
}

char *state_path_for_route(const char *base_state_path, const char *spec, const char *params_json) {
    const BerrryHost *host = berrry_engine_host();
    char path[1024];
    if (host->state_file && spec && host->state_file(spec, params_json, path, sizeof(path))) {
        return xstrdup(path);
    }
    return state_path_for_spec(base_state_path, spec);
}

char *json_stringify_or_empty(JSContext *ctx, JSValueConst value) {
    JSValue json = JS_JSONStringify(ctx, value, JS_UNDEFINED, JS_UNDEFINED);
    if (JS_IsException(json)) {
        JSValue ex = JS_GetException(ctx);
        JS_FreeValue(ctx, ex);
        return xstrdup("{}");
    }
    const char *s = JS_ToCString(ctx, json);
    char *out = xstrdup(s && *s ? s : "{}");
    if (s) JS_FreeCString(ctx, s);
    JS_FreeValue(ctx, json);
    return out;
}

JSValue parse_json_object_or_empty(JSContext *ctx, const char *json) {
    if (!json || !*json) {
        return JS_NewObject(ctx);
    }
    JSValue value = JS_ParseJSON(ctx, json, strlen(json), "<route-params>");
    if (JS_IsException(value)) {
        JSValue ex = JS_GetException(ctx);
        JS_FreeValue(ctx, ex);
        return JS_NewObject(ctx);
    }
    if (!JS_IsObject(value)) {
        JS_FreeValue(ctx, value);
        return JS_NewObject(ctx);
    }
    return value;
}

char *env_params_json(JSContext *ctx, JSValueConst env_obj) {
    JSValue params = JS_GetPropertyStr(ctx, env_obj, "params");
    char *out = JS_IsUndefined(params) || JS_IsNull(params) ? xstrdup("{}") : json_stringify_or_empty(ctx, params);
    JS_FreeValue(ctx, params);
    return out;
}

char *fallback_params_json(JSContext *ctx, const char *spec, const char *reason) {
    JSValue params = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, params, "spec", JS_NewString(ctx, spec && *spec ? spec : "unknown"));
    JS_SetPropertyStr(ctx, params, "reason", JS_NewString(ctx, reason && *reason ? reason : "not available"));
    char *out = json_stringify_or_empty(ctx, params);
    JS_FreeValue(ctx, params);
    return out;
}
