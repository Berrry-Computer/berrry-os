/* engine/services.c -- Headless services on every host.
 * services/<name>/index.js are singletons started with the context and kept
 * through navigation (docs/background-jobs.md). Each has its own env
 * (prototype: the screen env), env.state in <state_dir>/service.<name>.json,
 * its own interval/one-shot and a tick(env) beat that repaints only when it
 * returns true. Moved here from hosts/android/jni/host_android.c so service.jobs runs
 * on iOS and the Kindle too; a host calls services_start after loading the
 * app, services_tick from its loop (waking by services_next_due_ms),
 * services_save_all with its own saves and services_stop before freeing the
 * context. Part of the Berrry widget engine; see docs/architecture.md. */
#include "engine.h"

#include <dirent.h>

#define MAX_SERVICES 16
typedef struct {
    char spec[96];
    char *state_path;
    JSValue mod, env;
    int timer_ms;
    long long next_timer;
    long long timeout_at;
    char *saved_json;
    int live;
} Service;
static Service g_svc[MAX_SERVICES];
static int g_svc_count;
/* Where services_start found them, so reload_js_app can restart them in the
 * new context; NULL on a host that never started any (the one-shot runner). */
static char *g_root, *g_state_dir;

static JSValue js_svc_timer(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv, int magic) {
    (void)this_val;
    if (magic < 0 || magic >= MAX_SERVICES * 4) return JS_UNDEFINED;
    Service *s = &g_svc[magic / 4];
    int kind = magic % 4;
    int ms = 0;
    if (argc > 0) JS_ToInt32(ctx, &ms, argv[0]);
    long long now = monotonic_ms();
    if (kind == 0) {            /* timer */
        s->timer_ms = ms > 0 ? ms : 0;
        s->next_timer = s->timer_ms ? now + s->timer_ms : 0;
    } else if (kind == 1) {     /* timeout */
        s->timeout_at = now + (ms > 0 ? ms : 0);
    } else {                    /* cancelTimers */
        s->timer_ms = 0;
        s->next_timer = 0;
        s->timeout_at = 0;
    }
    return JS_UNDEFINED;
}

static void service_save(JSContext *ctx, Service *s, int force) {
    if (!ctx || !s->live || !s->state_path) return;
    JSValue st = JS_GetPropertyStr(ctx, s->env, "state");
    char *json = json_stringify_or_empty(ctx, st);
    JS_FreeValue(ctx, st);
    if (force || !s->saved_json || strcmp(json, s->saved_json) != 0) {
        if (write_file_atomic(s->state_path, json, strlen(json), 0) == 0) {
            free(s->saved_json);
            s->saved_json = json;
            return;
        }
    }
    free(json);
}

void services_start(JSContext *ctx, JSValueConst env_proto, const char *module_root, const char *state_dir) {
    g_svc_count = 0;
    if (!ctx || !module_root || !state_dir) return;
    if (module_root != g_root) { free(g_root); g_root = xstrdup(module_root); }
    if (state_dir != g_state_dir) { free(g_state_dir); g_state_dir = xstrdup(state_dir); }
    char *dir = join_path(module_root, "services");
    DIR *d = dir ? opendir(dir) : NULL;
    if (!d) { free(dir); return; }
    struct dirent *de;
    char names[MAX_SERVICES][64];
    int n = 0;
    while ((de = readdir(d)) != NULL && n < MAX_SERVICES) {
        if (de->d_name[0] == '.' || strlen(de->d_name) >= sizeof(names[0])) continue;
        snprintf(names[n++], sizeof(names[0]), "%s", de->d_name);
    }
    closedir(d);
    for (int i = 0; i < n; i++) {
        char rel[96];
        snprintf(rel, sizeof(rel), "%s/index.js", names[i]);
        char *path = join_path(dir, rel);
        if (!path || !file_exists(path)) { free(path); continue; }
        Service *s = &g_svc[g_svc_count];
        memset(s, 0, sizeof(*s));
        s->mod = JS_UNDEFINED;
        s->env = JS_UNDEFINED;
        snprintf(s->spec, sizeof(s->spec), "service.%s", names[i]);
        char file[128];
        snprintf(file, sizeof(file), "%s.json", s->spec);
        s->state_path = join_path(state_dir, file);
        JSValue mod = load_commonjs(ctx, path);
        free(path);
        if (JS_IsException(mod)) {
            dump_exception(ctx);
            fprintf(stderr, "berrry: service %s: load failed\n", s->spec);
            free(s->state_path);
            s->state_path = NULL;
            continue;
        }
        JSValue env = JS_NewObjectProto(ctx, env_proto);
        JS_SetPropertyStr(ctx, env, "spec", JS_NewString(ctx, s->spec));
        JS_SetPropertyStr(ctx, env, "_cacheNs", JS_NewString(ctx, s->spec));
        JS_SetPropertyStr(ctx, env, "_routeId", JS_NewString(ctx, s->spec));
        JS_SetPropertyStr(ctx, env, "state", load_state(ctx, s->state_path));
        JS_SetPropertyStr(ctx, env, "params", JS_NewObject(ctx));
        JS_SetPropertyStr(ctx, env, "input", JS_NewObject(ctx));
        int idx = g_svc_count;
        JS_SetPropertyStr(ctx, env, "timer",
            JS_NewCFunctionMagic(ctx, js_svc_timer, "timer", 1, JS_CFUNC_generic_magic, idx * 4 + 0));
        JS_SetPropertyStr(ctx, env, "timeout",
            JS_NewCFunctionMagic(ctx, js_svc_timer, "timeout", 1, JS_CFUNC_generic_magic, idx * 4 + 1));
        JS_SetPropertyStr(ctx, env, "cancelTimers",
            JS_NewCFunctionMagic(ctx, js_svc_timer, "cancelTimers", 0, JS_CFUNC_generic_magic, idx * 4 + 2));
        s->mod = mod;
        s->env = env;
        s->live = 1;
        g_svc_count++;
        (void)kernel_instance(ctx, s->spec, 1);
        if (call_optional(ctx, mod, "init", env) != 0)
            fprintf(stderr, "berrry: service %s: init threw\n", s->spec);
        kernel_inst_inited(ctx, s->spec);
        service_save(ctx, s, 0);
    }
    free(dir);
    drain_jobs(ctx);
}

/* run_js 0 (Android activity exit): only drop the C-held values. */
void services_stop(JSContext *ctx, int run_js) {
    for (int i = 0; i < g_svc_count; i++) {
        Service *s = &g_svc[i];
        if (!s->live) continue;
        if (run_js) {
            (void)call_optional(ctx, s->mod, "destroy", s->env);
            service_save(ctx, s, 0);
        }
        JS_FreeValue(ctx, s->mod);
        JS_FreeValue(ctx, s->env);
        free(s->saved_json);
        free(s->state_path);
        memset(s, 0, sizeof(*s));
    }
    g_svc_count = 0;
}

/* Fire due service beats. Returns 1 when one asked for a repaint. */
int services_tick(JSContext *ctx) {
    int repaint = 0;
    long long now = monotonic_ms();
    for (int i = 0; i < g_svc_count; i++) {
        Service *s = &g_svc[i];
        if (!s->live) continue;
        int fired = 0;
        if (s->timer_ms > 0 && s->next_timer && now >= s->next_timer) {
            s->next_timer = now + s->timer_ms;
            fired = 1;
        }
        if (s->timeout_at && now >= s->timeout_at) {
            s->timeout_at = 0;
            fired = 1;
        }
        if (!fired) continue;
        JSValue tick = JS_GetPropertyStr(ctx, s->mod, "tick");
        if (JS_IsFunction(ctx, tick)) {
            JSValue ret = JS_Call(ctx, tick, s->mod, 1, (JSValueConst *)&s->env);
            if (JS_IsException(ret)) dump_exception(ctx);
            else if (JS_ToBool(ctx, ret)) repaint = 1;
            JS_FreeValue(ctx, ret);
        }
        JS_FreeValue(ctx, tick);
    }
    if (g_svc_count) drain_jobs(ctx);
    return repaint;
}

/* The monotonic ms of the next service beat, 0 when none is armed: a host
 * that sleeps between frames wakes by it. */
long long services_next_due_ms(void) {
    long long due = 0;
    for (int i = 0; i < g_svc_count; i++) {
        Service *s = &g_svc[i];
        if (!s->live) continue;
        if (s->timer_ms > 0 && s->next_timer && (!due || s->next_timer < due)) due = s->next_timer;
        if (s->timeout_at && (!due || s->timeout_at < due)) due = s->timeout_at;
    }
    return due;
}

int services_configured(void) { return g_root != NULL; }

/* After a full context reload: the same services, in the new context. */
void services_restart(JSContext *ctx, JSValueConst env_proto) {
    if (g_root && g_state_dir) services_start(ctx, env_proto, g_root, g_state_dir);
}

void services_save_all(JSContext *ctx) {
    for (int i = 0; i < g_svc_count; i++) service_save(ctx, &g_svc[i], 0);
}
