/* engine/tests/midi_test.c -- env.midi (engine/midi.c) through its real
 * QuickJS binding, without a host. Run by scripts/test-midi.sh:
 *
 *   midi_test engine/tests/midi_test.js /path/to/gm.sf2
 *
 * Builds a bare context, installs env.midi on a global `env`, adds `log`,
 * `fail` and a monotonic `nowMs`, and evaluates the script with `SF2` set.
 * The script does the checks (notes + drums render, no NaN, parseFile times
 * across a tempo change, RMID, sysex, reset) and the timing; this exits 1 if
 * it threw or called fail(). */
#include "engine.h"

/* midi.c resolves load() paths through env.fs's rules (engine/fs.c); this
 * test links midi.c alone, so paths are used as given. */
Runner *runner(JSContext *ctx) { (void)ctx; return NULL; }
char *resolve_env_fs_path(Runner *r, const char *arg, int prefer_existing) {
    (void)r; (void)prefer_existing;
    return arg ? strdup(arg) : NULL;
}

static int g_failed;

static JSValue js_log(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    for (int i = 0; i < argc; i++) {
        const char *s = JS_ToCString(ctx, argv[i]);
        printf("%s%s", i ? " " : "", s ? s : "?");
        JS_FreeCString(ctx, s);
    }
    printf("\n");
    return JS_UNDEFINED;
}

static JSValue js_fail(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    g_failed = 1;
    printf("FAIL: ");
    return js_log(ctx, this_val, argc, argv);
}

static JSValue js_now_ms(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return JS_NewFloat64(ctx, ts.tv_sec * 1e3 + ts.tv_nsec / 1e6);
}

static char *slurp(const char *path, size_t *len) {
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    long n = ftell(f);
    fseek(f, 0, SEEK_SET);
    char *buf = malloc((size_t)n + 1);
    if (buf && fread(buf, 1, (size_t)n, f) != (size_t)n) { free(buf); buf = NULL; }
    fclose(f);
    if (buf) { buf[n] = 0; *len = (size_t)n; }
    return buf;
}

int main(int argc, char **argv) {
    if (argc < 3) { fprintf(stderr, "usage: %s midi_test.js gm.sf2\n", argv[0]); return 2; }
    size_t len = 0;
    char *src = slurp(argv[1], &len);
    if (!src) { fprintf(stderr, "cannot read %s\n", argv[1]); return 2; }
    JSRuntime *rt = JS_NewRuntime();
    JSContext *ctx = JS_NewContext(rt);
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue env = JS_NewObject(ctx);
    install_env_midi(ctx, env);
    JS_SetPropertyStr(ctx, global, "env", env);
    JS_SetPropertyStr(ctx, global, "SF2", JS_NewString(ctx, argv[2]));
    JS_SetPropertyStr(ctx, global, "log", JS_NewCFunction(ctx, js_log, "log", 1));
    JS_SetPropertyStr(ctx, global, "fail", JS_NewCFunction(ctx, js_fail, "fail", 1));
    JS_SetPropertyStr(ctx, global, "nowMs", JS_NewCFunction(ctx, js_now_ms, "nowMs", 0));
    JS_FreeValue(ctx, global);
    JSValue r = JS_Eval(ctx, src, len, argv[1], JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(r)) {
        JSValue ex = JS_GetException(ctx);
        const char *s = JS_ToCString(ctx, ex);
        JSValue stack = JS_GetPropertyStr(ctx, ex, "stack");
        const char *st = JS_IsUndefined(stack) ? NULL : JS_ToCString(ctx, stack);
        printf("FAIL: exception: %s\n%s\n", s ? s : "?", st ? st : "");
        JS_FreeCString(ctx, s);
        if (st) JS_FreeCString(ctx, st);
        JS_FreeValue(ctx, stack);
        JS_FreeValue(ctx, ex);
        g_failed = 1;
    }
    JS_FreeValue(ctx, r);
    JS_FreeContext(ctx);
    JS_FreeRuntime(rt);
    free(src);
    printf(g_failed ? "midi_test: FAILED\n" : "midi_test: ok\n");
    return g_failed;
}
