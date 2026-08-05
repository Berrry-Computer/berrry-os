/*
 * testbed_main.c — standalone offscreen widget -> PNG renderer.
 *
 * A SEPARATE PROCESS that reuses the real C renderer + JSC bridge to render a
 * single widget to a PNG. Unlike the in-app testbed path (main.c, triggered by
 * testbed.json), this:
 *   - has its OWN framebuffer, font, JSC context, input + cache (nothing shared
 *     with the running app),
 *   - writes state to a SANDBOXED STATE_DIR (set via -DSTATE_DIR at build time),
 *     so it never clobbers the live app's saved state,
 *   - never touches an ANativeWindow, so it never flashes the device screen.
 *
 * HTTP works: env.http is backed by the `curl` binary (testbed_net.c), so
 * data-driven widgets fetch live over the network. WebView (env.web.*), the
 * JNI clipboard/keyboard, and terminals have no JavaVM headless and stay
 * stubbed no-ops (see testbed_stubs.c). Seed those-dependent widgets with
 * --state instead.
 *
 * Built by scripts/build-testbed.sh. Run:
 *   vibe-testbed <spec> [--params json] [--state f.json] [--out out.png] [--w 600] [--h 800]
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

#include "paths.h"
#include "renderer.h"
#include "font.h"
#include "input.h"
#include "kvcache.h"
#include "widget.h"
#include "jsc_bridge.h"
#include "net.h"

static char* read_file(const char* path, long* out_len) {
    FILE* f = fopen(path, "rb");
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    long n = ftell(f);
    fseek(f, 0, SEEK_SET);
    if (n < 0) { fclose(f); return NULL; }
    char* buf = (char*)malloc((size_t)n + 1);
    if (!buf) { fclose(f); return NULL; }
    long r = (long)fread(buf, 1, (size_t)n, f);
    fclose(f);
    buf[r] = '\0';
    if (out_len) *out_len = r;
    return buf;
}

/* Seed sandbox STATE_DIR with injected state before create_widget_instance()
 * loads it. Mirrors jsc_bridge.c state_path():
 *   singleton:     STATE_DIR/<spec>.json
 *   parameterized: STATE_DIR/<spec>/<params_hash>.json */
static void inject_state(const char* spec, const char* params_hash, const char* state_path) {
    long n = 0;
    char* data = read_file(state_path, &n);
    if (!data) {
        fprintf(stderr, "warn: cannot read --state %s\n", state_path);
        return;
    }
    mkdir(STATE_DIR, 0775);
    char dst[640];
    if (params_hash && params_hash[0]) {
        char dir[512];
        snprintf(dir, sizeof(dir), "%s%s", STATE_DIR, spec);
        mkdir(dir, 0775);
        snprintf(dst, sizeof(dst), "%s/%s.json", dir, params_hash);
    } else {
        snprintf(dst, sizeof(dst), "%s%s.json", STATE_DIR, spec);
    }
    FILE* o = fopen(dst, "w");
    if (o) {
        fwrite(data, 1, (size_t)n, o);
        fclose(o);
    } else {
        fprintf(stderr, "warn: cannot write sandbox state %s\n", dst);
    }
    free(data);
}

/* JS prelude installing globalThis.__tbMakeJni — a fixture-backed fake of
 * env.jni. The testbed_stubs jni_bridge_register() calls it per env build, so
 * provider/permission widgets (calendar, contacts, ...) render hermetically
 * against globalThis.__tbFakes. Fixture shape:
 *   { perm: {"<permString>"|"*": "granted"},
 *     content: { calendars:[{col:val,...}], instances:[...], events:[...] } }
 * Rows are column-keyed objects; query() reassembles them in the column order
 * the provider requested, so it's provider-agnostic. */
static const char* TB_FAKE_JNI_PRELUDE =
"globalThis.__tbMakeJni = function(env){\n"
"  var F = globalThis.__tbFakes || {};\n"
"  function tableFor(uri){\n"
"    uri = String(uri||'');\n"
"    if (/calendars/.test(uri)) return 'calendars';\n"
"    if (/instances/.test(uri)) return 'instances';\n"
"    if (/events/.test(uri))    return 'events';\n"
"    var m = uri.match(/content:\\/\\/[^/]+\\/([a-zA-Z_]+)/);\n"
"    return m ? m[1] : null;\n"
"  }\n"
"  function rowsFor(uri, columns){\n"
"    var key = tableFor(uri);\n"
"    var rows = (F.content && F.content[key]) || [];\n"
"    columns = columns || [];\n"
"    return rows.map(function(o){\n"
"      return columns.map(function(c){ return (o && c in o) ? String(o[c]) : null; });\n"
"    });\n"
"  }\n"
"  function permResult(perm){\n"
"    var p = F.perm || {};\n"
"    var v = (p[perm] != null) ? p[perm] : p['*'];\n"
"    return (v === 'granted' || v === 0 || v === true) ? 0 : -1;\n"
"  }\n"
"  var noop = function(){ var cb = arguments[arguments.length-1]; if (typeof cb==='function') cb(null, null); };\n"
"  return {\n"
"    getActivity: function(){ return 1; },\n"
"    release: function(){},\n"
"    getService: function(name, cb){ cb(null, 1); },\n"
"    findClass: function(n, cb){ cb(null, 1); },\n"
"    newObject: function(){ var cb=arguments[arguments.length-1]; cb(null, 1); },\n"
"    newArray: function(){ var cb=arguments[arguments.length-1]; cb(null, 1); },\n"
"    setElement: function(){ var cb=arguments[arguments.length-1]; cb(null); },\n"
"    getField: noop, getStaticField: noop,\n"
"    getArrayLength: function(){ return 0; },\n"
"    callStatic: noop, callStaticSync: function(){ return null; },\n"
"    callSync: function(){ return 0; },\n"
"    call: function(handle, method, sig, args, cb){\n"
"      if (method === 'checkSelfPermission') { cb(null, permResult(args && args[0])); return; }\n"
"      if (typeof cb === 'function') cb(null, null);\n"
"    },\n"
"    content: {\n"
"      query: function(uri, columns, sel, args, sort, cb){ cb(null, rowsFor(uri, columns)); },\n"
"      insert: function(uri, values, cb){ cb(null, 'content://fake/1'); },\n"
"      update: function(uri, values, sel, args, cb){ cb(null, 1); },\n"
"      'delete': function(uri, sel, args, cb){ cb(null, 1); },\n"
"      observe: function(uri, cb){ return -1; },\n"
"      unobserve: function(){}\n"
"    }\n"
"  };\n"
"};\n";

static int hit_zone_center(InputManager* mgr, const char* id, int* x, int* y) {
    if (!mgr || !id) return 0;
    for (int i = mgr->count - 1; i >= 0; i--) {
        HitZone* z = &mgr->zones[i];
        if (strcmp(z->id, id) != 0) continue;
        if (x) *x = z->x + z->w / 2;
        if (y) *y = z->y + z->h / 2;
        return 1;
    }
    return 0;
}

static void set_testbed_tap(InputState* input, const char* hit, int x, int y) {
    input_reset_event(input);
    input->touch.x = x;
    input->touch.y = y;
    input->touch.down_x = x;
    input->touch.down_y = y;
    input->touch.active = 1;
    input->touch.down = 1;   /* held-finger state pressing() reads for feedback */
    input->touch.type = "tap";
    if (hit && hit[0]) {
        strncpy(input->pressed_id, hit, sizeof(input->pressed_id) - 1);
        input->pressed_id[sizeof(input->pressed_id) - 1] = '\0';
        input->hit = input->pressed_id;
        input->pressed = input->pressed_id;
    }
}

/* Inject a keystroke the way input.c would: input->key is the key name
 * ("a", "Enter", "Backspace"), input->text/raw_text the resolved character for
 * printables. fieldInput reads rawText||text, falling back to a 1-char key. */
static void set_testbed_key(InputState* input, const char* key, const char* text) {
    input_reset_event(input);
    input->key = key;   /* argv string; lives for the whole run */
    if (text && text[0]) {
        strncpy(input->text, text, sizeof(input->text) - 1);
        input->text[sizeof(input->text) - 1] = '\0';
        input->text_len = (int)strlen(input->text);
        strncpy(input->raw_text, text, sizeof(input->raw_text) - 1);
        input->raw_text[sizeof(input->raw_text) - 1] = '\0';
        input->raw_text_len = (int)strlen(input->raw_text);
    }
}

static void render_clean(JSCBridge* jsc, InputState* input, InputManager* input_mgr,
                         const char* widget_id, int w, int h) {
    input_clear_hit_zones(input_mgr);
    jsc_set_rect(jsc, widget_id, 0, 0, w, h);
    jsc_call_render(jsc, widget_id);
    input_reset_event(input);
}

static void dispatch_testbed_input(JSCBridge* jsc, InputState* input, InputManager* input_mgr,
                                   const char* widget_id, int w, int h) {
    if (jsc_widget_has_on_input(jsc, widget_id)) {
        int needs_render = jsc_call_on_input(jsc, widget_id);
        input_reset_event(input);
        if (needs_render > 0) {
            render_clean(jsc, input, input_mgr, widget_id, w, h);
        }
        return;
    }

    render_clean(jsc, input, input_mgr, widget_id, w, h);
    render_clean(jsc, input, input_mgr, widget_id, w, h);
}

int main(int argc, char** argv) {
    const char* spec = NULL;
    const char* params_json = NULL;
    const char* state_path = NULL;
    const char* cache_path = NULL;
    const char* cacheshared_path = NULL;
    const char* fakes_path = NULL;
    const char* hit_id = NULL;
    const char* key_name = NULL;
    const char* key_text = NULL;
    const char* out_path = VIBE_ROOT "/testbed-output.png";
    int w = DEFAULT_SCREEN_W, h = DEFAULT_SCREEN_H;
    int tap_x = -1, tap_y = -1;

    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "--state") && i + 1 < argc) state_path = argv[++i];
        else if (!strcmp(argv[i], "--cache") && i + 1 < argc) cache_path = argv[++i];
        else if (!strcmp(argv[i], "--cacheshared") && i + 1 < argc) cacheshared_path = argv[++i];
        else if (!strcmp(argv[i], "--params") && i + 1 < argc) params_json = argv[++i];
        else if (!strcmp(argv[i], "--fakes") && i + 1 < argc) fakes_path = argv[++i];
        else if (!strcmp(argv[i], "--hit") && i + 1 < argc) hit_id = argv[++i];
        else if (!strcmp(argv[i], "--key") && i + 1 < argc) key_name = argv[++i];
        else if (!strcmp(argv[i], "--text") && i + 1 < argc) key_text = argv[++i];
        else if (!strcmp(argv[i], "--tap") && i + 2 < argc) { tap_x = atoi(argv[++i]); tap_y = atoi(argv[++i]); }
        else if (!strcmp(argv[i], "--out") && i + 1 < argc) out_path = argv[++i];
        else if (!strcmp(argv[i], "--w") && i + 1 < argc) w = atoi(argv[++i]);
        else if (!strcmp(argv[i], "--h") && i + 1 < argc) h = atoi(argv[++i]);
        else if (argv[i][0] != '-') spec = argv[i];
    }
    if (!spec || w <= 0 || h <= 0) {
        fprintf(stderr,
            "usage: vibe-testbed <spec> [--params json] [--state f.json] [--cache f.json] "
            "[--cacheshared f.json] [--fakes fx.json] [--hit zoneId] [--tap x y] "
            "[--key name] [--text char] [--out out.png] [--w 600] [--h 800]\n");
        return 2;
    }

    FrameBuffer fb;
    if (fb_init(&fb, w, h) != 0) {
        fprintf(stderr, "error: fb_init failed\n");
        return 1;
    }
    fb_clear(&fb, color_from_hex("#ffffff"));

    FontRenderer font;
    memset(&font, 0, sizeof(font));
    if (font_init(&font, NULL) != 0)
        fprintf(stderr, "warn: font_init failed (text may be blank)\n");

    InputState input;
    InputManager input_mgr;
    KVCache kv;
    memset(&input, 0, sizeof(input));
    memset(&input_mgr, 0, sizeof(input_mgr));
    memset(&kv, 0, sizeof(kv));

    widget_scan_init();
    net_init(NULL);  /* curl-backed; safe with no android_app (see testbed_net.c) */

    JSCBridge* jsc = jsc_init(&fb, &font, &input, &input_mgr, &kv);
    if (!jsc) {
        fprintf(stderr, "error: jsc_init failed\n");
        return 1;
    }

    /* Seed sandbox state before the widget instance is created. For
     * --params, compute the same hash the bridge uses for instance identity. */
    if (state_path) {
        char params_hash[12] = "";
        if (params_json && jsc_params_hash_json(jsc, params_json, params_hash) != 0) {
            fprintf(stderr, "warn: invalid --params JSON; seeding singleton state\n");
            params_hash[0] = '\0';
        }
        inject_state(spec, params_hash, state_path);
    }

    /* Install fixture-backed fakes (env.jni provider/permission) before the
     * first render. The fixture file is valid JSON, so it embeds directly as a
     * JS expression. testbed_stubs jni_bridge_register() wires env.jni to the
     * prelude per env build. */
    if (fakes_path) {
        long fn = 0;
        char* fjson = read_file(fakes_path, &fn);
        if (!fjson) {
            fprintf(stderr, "warn: cannot read --fakes %s\n", fakes_path);
        } else {
            size_t need = (size_t)fn + 64;
            char* setter = (char*)malloc(need);
            snprintf(setter, need, "globalThis.__tbFakes = %s;", fjson);
            if (jsc_eval(jsc, setter) != 0)
                fprintf(stderr, "warn: --fakes JSON failed to eval\n");
            if (jsc_eval(jsc, TB_FAKE_JNI_PRELUDE) != 0)
                fprintf(stderr, "warn: fake-jni prelude failed to eval\n");
            free(setter);
            free(fjson);
        }
    }

    char* js = widget_load_js(spec);
    if (!js) {
        fprintf(stderr, "error: widget not found: %s\n", spec);
        return 1;
    }
    char widget_id[256];
    strncpy(widget_id, spec, sizeof(widget_id) - 1);
    widget_id[sizeof(widget_id) - 1] = '\0';
    int loaded = params_json
        ? jsc_load_widget_with_params_id(jsc, spec, js, params_json, widget_id, sizeof(widget_id))
        : jsc_load_widget(jsc, spec, js);
    free(js);
    if (loaded != 0) {
        fprintf(stderr, "error: widget load/eval failed: %s\n", spec);
        return 1;
    }

    /* Seed env.cache (process-lifetime k/v) under the loaded widget's namespace
     * — which is widget_id (== spec for a singleton, == instance id for params),
     * the same ns cache_impl uses. Do this after load so the widget exists, and
     * before the first render so init()/render() see the injected values (e.g. a
     * location fix a widget would otherwise fetch async via env.jni). */
    if (cache_path) {
        long cn = 0;
        char* cjson = read_file(cache_path, &cn);
        if (!cjson) fprintf(stderr, "warn: cannot read --cache %s\n", cache_path);
        else {
            if (jsc_seed_cache(jsc, widget_id, cjson) != 0)
                fprintf(stderr, "warn: --cache JSON must be an object\n");
            free(cjson);
        }
    }

    /* Seed env.cacheShared (the cross-widget "__shared__" ns). Needed to test a
     * widget that consumes another widget's published state — e.g. app.modal_host
     * reads cacheShared('_modalData') to know which child to render, so this is
     * how you exercise the real modal path (terminal -> modal_host -> child)
     * offscreen instead of guessing the child's draw offset. */
    if (cacheshared_path) {
        long cn = 0;
        char* cjson = read_file(cacheshared_path, &cn);
        if (!cjson) fprintf(stderr, "warn: cannot read --cacheshared %s\n", cacheshared_path);
        else {
            if (jsc_seed_cache(jsc, "__shared__", cjson) != 0)
                fprintf(stderr, "warn: --cacheshared JSON must be an object\n");
            free(cjson);
        }
    }

    input_clear_hit_zones(&input_mgr);
    jsc_set_rect(jsc, widget_id, 0, 0, w, h);
    jsc_call_render(jsc, widget_id); /* auto-calls init() on first render */

    /* HTTP settle loop: env.http requests issued during init/render run
     * synchronously in net_request and queue their results; net_pump fires the
     * JS callbacks (which set state), then we re-render to paint the response.
     * A callback may issue follow-up requests, so loop until the queue drains.
     * Capped so a misbehaving widget can't spin forever. */
    /* With --fakes, env.jni callbacks fire synchronously but the provider wraps
     * them in Promises, so the data lands across a few microtask hops
     * (listCalendars -> listEvents -> state). JSC drains microtasks at each
     * render boundary, so force a minimum of re-renders to let the chain settle
     * even when net_pump has nothing. */
    int min_iters = fakes_path ? 5 : 0;
    for (int i = 0; i < 16; i++) {
        int pumped = net_pump();
        if (pumped <= 0 && i >= min_iters) break;
        input_clear_hit_zones(&input_mgr);
        jsc_set_rect(jsc, widget_id, 0, 0, w, h);
        jsc_call_render(jsc, widget_id);
    }

    /* --hit <id> simulates a tap on a known hit zone. Render once clean above so
     * onInput widgets are initialized and legacy widgets have registered zones,
     * then dispatch the synthetic tap through the same onInput-first policy the
     * live runners use. */
    if (hit_id) {
        int hx = w / 2, hy = h / 2;
        hit_zone_center(&input_mgr, hit_id, &hx, &hy);
        set_testbed_tap(&input, hit_id, hx, hy);
        dispatch_testbed_input(jsc, &input, &input_mgr, widget_id, w, h);
    }

    /* --tap X Y does a REAL geometric hit test against the zones registered by
     * the last render (unlike --hit, which injects a zone id and bypasses
     * coordinates). Resolves the tapped id the same way the device input layer
     * does (topmost/last zone wins), reports it, then feeds it as input.hit and
     * re-renders so the tapped state is captured. Catches offset bugs where a
     * control is drawn in one place but its hit zone is registered in another. */
    if (tap_x >= 0 && tap_y >= 0) {
        const char* tapped = input_test_hit(&input_mgr, tap_x, tap_y);
        printf("tap (%d,%d) -> %s\n", tap_x, tap_y, tapped ? tapped : "(no zone)");
        set_testbed_tap(&input, tapped, tap_x, tap_y);
        dispatch_testbed_input(jsc, &input, &input_mgr, widget_id, w, h);
    }

    /* --key NAME [--text CHAR] injects a keystroke through the same
     * onInput-first policy the live runners use. For a printable char pass both
     * (e.g. --key a --text a); --text defaults to a single-char --key. */
    if (key_name) {
        const char* txt = key_text;
        if (!txt && key_name[0] && key_name[1] == '\0') txt = key_name;
        set_testbed_key(&input, key_name, txt);
        dispatch_testbed_input(jsc, &input, &input_mgr, widget_id, w, h);
        printf("key '%s' text '%s'\n", key_name, txt ? txt : "");
    }

    if (fb_save_png(&fb, out_path) != 0) {
        fprintf(stderr, "error: png save failed: %s\n", out_path);
        return 1;
    }

    printf("ok: %s -> %s (%dx%d)\n", spec, out_path, w, h);
    return 0;
}
