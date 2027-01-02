/* harness.c -- runs hosts/android/jni/host_android.c (the QuickJS Android host) on a
 * Mac, against the real engine, QuickJS, input.c, kvcache.c and
 * pty_android.c. The Android-only modules (env.jni's JNI bridge, the WebView
 * overlay, net.c's curl/JNI transport, inotify) are stood in for below; the
 * NDK headers by ./stubs. Built and run by scripts/test-android-host.sh,
 * under ASan + UBSan.
 *
 * It drives the VibeAPI the way hosts/android/jni/loader.c does -- startup, events,
 * tick, render, the .so-swap shutdown(1)/startup(1) and the final
 * shutdown(0) -- and checks what a device check would: the window gets
 * pixels, a tap navigates and Back pops, a hardware key and an IME commit
 * reach JS, the claude-query.json bridge answers through a service,
 * testbed.json writes a PNG, dev/testbed_runner (env._tb*) plays the
 * test-gestures.sh timeline to the expected pages, a hot reload and a .so
 * swap keep the route stack, and the loader block survives the swap and is
 * freed at exit.
 * What it cannot check: JNI, GL, the WebView, real IME/insets, e-ink. */
#include <dirent.h>
#include <pthread.h>
#include <stdatomic.h>
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include <signal.h>
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <sys/un.h>

#include <android_native_app_glue.h>
#include <android/log.h>
#include <sys/system_properties.h>
#include "hotreload.h"
#include "net.h"
#include "paths.h"
#include "boot.h"
#include "host_android_boot.h"
#include "vibe_api.h"
#include "webview.h"
#include "quickjs.h"

VibeAPI *vibe_get_api(void);
int stbi_write_png(char const *filename, int w, int h, int comp, const void *data, int stride_in_bytes);
int harness_ime_attached(void);
void harness_ime_commit(const char *text);

/* ---- results go to the real stdout (the host redirects fd 1/2 to logcat) */
static FILE *g_out;
static int g_fail, g_pass;
#define CHECK(cond, ...) do { \
    if (cond) { g_pass++; fprintf(g_out, "ok    "); } \
    else { g_fail++; fprintf(g_out, "FAIL  "); } \
    fprintf(g_out, __VA_ARGS__); fputc('\n', g_out); fflush(g_out); } while (0)

/* ---- android/log.h ---- */
static FILE *g_log;
int __android_log_print(int prio, const char *tag, const char *fmt, ...) {
    if (!g_log) {
        const char *p = getenv("HARNESS_LOG");
        g_log = fopen(p && *p ? p : "/dev/null", "a");
        if (!g_log) return 0;
    }
    static const char lv[] = "??VDIWEFS";
    va_list ap;
    va_start(ap, fmt);
    fprintf(g_log, "%c/%s: ", prio >= 0 && prio < 9 ? lv[prio] : '?', tag ? tag : "");
    vfprintf(g_log, fmt, ap);
    fputc('\n', g_log);
    fflush(g_log);
    va_end(ap);
    return 0;
}
/* bionic has pipe2; macOS does not (the host's stdout->logcat pipe). */
int pipe2(int fds[2], int flags) {
    if (pipe(fds) != 0) return -1;
    if (flags & O_CLOEXEC) { fcntl(fds[0], F_SETFD, FD_CLOEXEC); fcntl(fds[1], F_SETFD, FD_CLOEXEC); }
    return 0;
}
/* HARNESS_PROPS="ro.product.manufacturer=Minimal;debug.vibe.x=1" stands in
 * for the device's build props (the e-ink panel detection reads them). */
int __system_property_get(const char *name, char *value) {
    value[0] = '\0';
    const char *p = getenv("HARNESS_PROPS");
    size_t n = strlen(name);
    while (p && *p) {
        const char *end = strchr(p, ';');
        size_t len = end ? (size_t)(end - p) : strlen(p);
        if (len > n && p[n] == '=' && !strncmp(p, name, n)) {
            size_t vl = len - n - 1;
            if (vl > 91) vl = 91;
            memcpy(value, p + n + 1, vl);
            value[vl] = '\0';
            return (int)vl;
        }
        p = end ? end + 1 : NULL;
    }
    return 0;
}
int32_t AConfiguration_getDensity(AConfiguration *c) {
    (void)c;
    return getenv("HARNESS_DPI") ? atoi(getenv("HARNESS_DPI")) : 160;
}
int ALooper_pollOnce(int t, int *fd, int *ev, void **data) { (void)t; (void)fd; (void)ev; (void)data; return -3; }
static int g_finishes;
void ANativeActivity_finish(ANativeActivity *a) { (void)a; g_finishes++; }

/* ---- the window ---- */
struct ANativeWindow { int w, h; uint32_t *px; int presents; };
int32_t ANativeWindow_getWidth(ANativeWindow *w) { return w->w; }
int32_t ANativeWindow_getHeight(ANativeWindow *w) { return w->h; }
int32_t ANativeWindow_setBuffersGeometry(ANativeWindow *w, int32_t a, int32_t b, int32_t f) {
    (void)w; (void)a; (void)b; (void)f; return 0;
}
int32_t ANativeWindow_lock(ANativeWindow *w, ANativeWindow_Buffer *b, ARect *r) {
    (void)r;
    b->width = w->w; b->height = w->h; b->stride = w->w; b->format = WINDOW_FORMAT_RGBA_8888;
    b->bits = w->px;
    return 0;
}
int32_t ANativeWindow_unlockAndPost(ANativeWindow *w) { w->presents++; return 0; }

/* ---- input events ---- */
/* n pointers (0 = 1); the second one, when there is one, at (x1, y1). */
struct AInputEvent { int type, action, code, meta; float x, y; int n; float x1, y1; };
int32_t AInputEvent_getType(const AInputEvent *e) { return e->type; }
int32_t AKeyEvent_getAction(const AInputEvent *e) { return e->action; }
int32_t AKeyEvent_getKeyCode(const AInputEvent *e) { return e->code; }
int32_t AKeyEvent_getScanCode(const AInputEvent *e) { (void)e; return 0; }
int32_t AKeyEvent_getMetaState(const AInputEvent *e) { return e->meta; }
int32_t AKeyEvent_getRepeatCount(const AInputEvent *e) { (void)e; return 0; }
int32_t AMotionEvent_getAction(const AInputEvent *e) { return e->action; }
int64_t AMotionEvent_getEventTime(const AInputEvent *e) { (void)e; return 0; }
int64_t AKeyEvent_getEventTime(const AInputEvent *e) { (void)e; return 0; }
size_t AMotionEvent_getPointerCount(const AInputEvent *e) { return e->n > 1 ? (size_t)e->n : 1; }
int32_t AMotionEvent_getPointerId(const AInputEvent *e, size_t i) { (void)e; return (int32_t)i; }
float AMotionEvent_getX(const AInputEvent *e, size_t i) { return i ? e->x1 : e->x; }
float AMotionEvent_getY(const AInputEvent *e, size_t i) { return i ? e->y1 : e->y; }

/* ---- jni_bridge_qjs.c (the rest is in harness_ime.c) ---- */
void jni_bridge_init(struct android_app *app) { (void)app; }
void jni_bridge_destroy(void) {}
static int g_kbd_shown;
void jni_bridge_show_keyboard(const char *mode) { (void)mode; g_kbd_shown++; }
void jni_bridge_hide_keyboard(void) {}
void jni_bridge_rearm_keyboard(void) {}
int jni_bridge_keyboard_inset(void) { return 0; }
/* HARNESS_HWKBD=0: a touch-only phone (the A142), no hardware keys. */
int jni_bridge_has_hardware_keyboard(void) { return !getenv("HARNESS_HWKBD") || atoi(getenv("HARNESS_HWKBD")); }
const char* jni_bridge_app_version(long long* code) { if (code) *code = 42; return "harness"; }
void jni_bridge_screen_geometry(void *out) { memset(out, 0, sizeof(int) * 12); }
int jni_bridge_pump(void) { return 0; }
void jni_bridge_register(JSContext *ctx, JSValueConst env) { (void)ctx; (void)env; }
void jni_bridge_forget_js(void) {}
JNIEnv *jni_bridge_get_env(int *was_attached) { if (was_attached) *was_attached = 0; return NULL; }
void jni_bridge_release_env(int was_attached) { (void)was_attached; }
jobject jni_bridge_get_activity(void) { return NULL; }
/* Storage access (Dev mode's /sdcard home): HARNESS_STORAGE=0 starts refused;
 * the nostorage phase grants it by hand. Asks are counted. */
static volatile int g_storage = -2, g_storage_asks;
int jni_bridge_storage_access(void) {
    if (g_storage == -2) g_storage = !getenv("HARNESS_STORAGE") || atoi(getenv("HARNESS_STORAGE"));
    return g_storage;
}
int jni_bridge_request_storage(void) { g_storage_asks++; return 1; }
/* Accessibility: a service is always on here, so every run publishes; the
 * last list is kept for the checks (JS thread writes, main reads). */
#define A11Y_MAX 512
static pthread_mutex_t g_a11y_mu = PTHREAD_MUTEX_INITIALIZER;
static int g_a11y_n, g_a11y_publishes, g_a11y_fb_w, g_a11y_fb_h;
static char g_a11y_ids[A11Y_MAX][128], g_a11y_labels[A11Y_MAX][128];
static int g_a11y_rects[A11Y_MAX * 4];
int jni_bridge_a11y_generation(void) { return 1; }
void jni_bridge_a11y_publish(int fb_w, int fb_h, int n, const char *const *ids,
                             const char *const *labels, const int *rects) {
    pthread_mutex_lock(&g_a11y_mu);
    g_a11y_n = n < A11Y_MAX ? n : A11Y_MAX;
    g_a11y_fb_w = fb_w; g_a11y_fb_h = fb_h;
    for (int i = 0; i < g_a11y_n; i++) {
        snprintf(g_a11y_ids[i], sizeof(g_a11y_ids[i]), "%s", ids[i]);
        snprintf(g_a11y_labels[i], sizeof(g_a11y_labels[i]), "%s", labels[i]);
        memcpy(&g_a11y_rects[i * 4], &rects[i * 4], sizeof(int) * 4);
    }
    g_a11y_publishes++;
    pthread_mutex_unlock(&g_a11y_mu);
}
void vibe_a11y_tap(int x, int y);

/* ---- webview.c ---- */
void webview_init(struct android_app *a) { (void)a; }
void webview_destroy(void) {}
/* hosts/android/jni/gl_worker_egl.c: no EGL on the Mac. A post runs inline with no
 * context, so a GPU program's first SYNC kick answers 0 (software paths). */
void gl_worker_egl_post(void (*fn)(void *), void *arg) { fn(arg); }
void gl_worker_egl_stop(void) {}
void webview_set_app(struct android_app *a) { (void)a; }
void webview_ensure_started(void) {}
void webview_set_view_height(int h) { (void)h; }
void webview_set_rect(int x, int y, int w, int h) { (void)x; (void)y; (void)w; (void)h; }
void webview_show(void) {}
void webview_hide(void) {}
void webview_load(const char *u) { (void)u; }
int webview_is_ready(void) { return 0; }
int webview_is_loading(void) { return 0; }
void webview_scroll_to_page(int p) { (void)p; }
void webview_scroll_by(int d) { (void)d; }
int webview_capture(void) { return 0; }
int webview_get_page(void) { return 0; }
int webview_get_total_pages(void) { return 0; }
const char *webview_get_title(void) { return ""; }
const char *webview_get_url(void) { return ""; }
void webview_go_back(void) {}
void webview_go_forward(void) {}
void webview_inject_js(const char *j) { (void)j; }
void webview_tap(int x, int y) { (void)x; (void)y; }
void webview_send_key(uint32_t k, int p, uint32_t m) { (void)k; (void)p; (void)m; }
void webview_commit_text(const char *t) { (void)t; }
void webview_delete_surrounding(int o, uint32_t n) { (void)o; (void)n; }
int webview_tab_create(const char *u) { (void)u; return 0; }
void webview_tab_switch(int id) { (void)id; }
void webview_tab_close(int id) { (void)id; }
int webview_tab_active(void) { return 0; }
int webview_tab_count(void) { return 0; }
int webview_tab_id_at(int i) { (void)i; return 0; }
const char *webview_tab_title_at(int i) { (void)i; return ""; }
const char *webview_tab_url_at(int i) { (void)i; return ""; }
int webview_tab_loading_at(int i) { (void)i; return 0; }
void webview_set_chrome_rects(int a, int b, int c, int d, int e, int f, int g, int h, int i, int j,
                              int k, int l) {
    (void)a; (void)b; (void)c; (void)d; (void)e; (void)f; (void)g; (void)h; (void)i; (void)j;
    (void)k; (void)l;
}
int webview_consume_chrome_action(void) { return 0; }
int webview_pump(void) { return 0; }
/* env.pcm (pcm_android.c, AAudio): absent here, as on a host without audio. */
void pcm_install(JSContext *ctx, JSValue env) { (void)ctx; (void)env; }
int pcm_pump(JSContext *ctx) { (void)ctx; return 0; }
void pcm_forget_js(JSContext *ctx) { (void)ctx; }
/* The wine mixer's native sink: absent too (the host table names it). */
int pcm_native_open(void) { return 0; }
int pcm_native_write(const int16_t *pcm, int n) { (void)pcm; return n; }
int pcm_native_status(uint64_t *heard, uint32_t *lead) { *heard = 0; *lead = 0; return 0; }
void pcm_native_close(void) {}
void pcm_native_thread_begin(void) {}
int webview_pixels_dirty(void) { return 0; }

/* ---- net.c: every request fails offline on the next pump, the way a
 * phone without signal answers (status 0 + error). ---- */
typedef struct { net_callback_t cb; void *ud; } Pending;
static Pending g_net[64];
static int g_net_n, g_net_requests;
void net_init(struct android_app *a) { (void)a; }
void net_request(const char *url, const char *method, const char *headers, const char *body,
                 int binary, net_callback_t cb, void *ud) {
    (void)url; (void)method; (void)headers; (void)body; (void)binary;
    g_net_requests++;
    if (g_net_n < 64) { g_net[g_net_n].cb = cb; g_net[g_net_n].ud = ud; g_net_n++; }
}
int net_pump(void) {
    int n = g_net_n;
    Pending local[64];
    memcpy(local, g_net, sizeof(Pending) * (size_t)n);
    g_net_n = 0;
    for (int i = 0; i < n; i++) {
        NetResponse r;
        memset(&r, 0, sizeof(r));
        r.error = strdup("harness: offline");
        local[i].cb(&r, local[i].ud);
        free(r.body);
        free(r.error);
    }
    return n;
}
void net_destroy(void) { g_net_n = 0; }

/* ---- hotreload.c: no inotify on macOS; the harness fires a change. ---- */
static char g_fake_change[512];
int hotreload_init(HotReloader *hr, const char *dir) { (void)dir; memset(hr, 0, sizeof(*hr)); return 0; }
int hotreload_check(HotReloader *hr) {
    hr->changed_count = 0;
    if (!g_fake_change[0]) return 0;
    snprintf(hr->changed_files[0], sizeof(hr->changed_files[0]), "%s", g_fake_change);
    hr->changed_count = 1;
    g_fake_change[0] = '\0';
    return 1;
}
void hotreload_destroy(HotReloader *hr) { (void)hr; }

/* ---- android/asset_manager.h: no APK here, so no payload.tar asset; the
 * host falls back to BERRRY_PAYLOAD_TAR. ---- */
AAsset *AAssetManager_open(AAssetManager *m, const char *f, int mode) { (void)m; (void)f; (void)mode; return NULL; }
int AAsset_read(AAsset *a, void *b, size_t n) { (void)a; (void)b; (void)n; return -1; }
void AAsset_close(AAsset *a) { (void)a; }

/* ---- driver ---- */
static struct android_app g_app;
static ANativeWindow g_win;
static VibeAPI *api;

static long long now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

/* host_android.c: wait for its JS thread to run what was posted (1 = idle;
 * always 1 under BERRRY_JS_THREAD=0, where the loop below does the work). */
int host_android_quiesce(int timeout_ms);

/* One loader iteration, as loader.c runs it, then whatever the JS thread
 * owes for it, so checks read a settled frame in either thread mode. */
static void step(void) {
    int want = api->tick(&g_app);
    VibeAppHeader *h = (VibeAppHeader *)g_app.userData;
    if (want && h && h->window_ready && g_app.window) api->render(&g_app);
    (void)host_android_quiesce(500);
}

static void run_for(int ms) {
    long long end = now_ms() + ms;
    while (now_ms() < end) { step(); usleep(4000); }
}

static void motion(int action, int x, int y) {
    AInputEvent e = { AINPUT_EVENT_TYPE_MOTION, action, 0, 0, (float)x, (float)y };
    api->handle_input(&g_app, &e);
    step();
}

/* Two fingers: pointer 0 at (x, y), pointer 1 at (x1, y1). */
static void motion2(int action, int x, int y, int x1, int y1) {
    AInputEvent e = { AINPUT_EVENT_TYPE_MOTION, action, 0, 0, (float)x, (float)y, 2, (float)x1, (float)y1 };
    api->handle_input(&g_app, &e);
    step();
}

static void tap(int x, int y) {
    motion(AMOTION_EVENT_ACTION_DOWN, x, y);
    usleep(30000);
    motion(AMOTION_EVENT_ACTION_UP, x, y);
    run_for(300);
}

static void key(int code) {
    AInputEvent e = { AINPUT_EVENT_TYPE_KEY, AKEY_EVENT_ACTION_DOWN, code, 0, 0, 0 };
    api->handle_input(&g_app, &e);
    e.action = AKEY_EVENT_ACTION_UP;
    api->handle_input(&g_app, &e);
    run_for(200);
}

static char *slurp(const char *path) {
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    long n = ftell(f);
    fseek(f, 0, SEEK_SET);
    char *b = malloc((size_t)n + 1);
    size_t got = fread(b, 1, (size_t)n, f);
    b[got] = '\0';
    fclose(f);
    return b;
}

static void spit(const char *path, const char *text) {
    FILE *f = fopen(path, "w");
    if (!f) return;
    fputs(text, f);
    fclose(f);
}

/* Distinct pixel values in the window (1 = blank). */
static int window_colors(void) {
    uint32_t seen[8];
    int n = 0;
    for (int i = 0; i < g_win.w * g_win.h && n < 8; i += 7) {
        int dup = 0;
        for (int j = 0; j < n; j++) if (seen[j] == g_win.px[i]) { dup = 1; break; }
        if (!dup) seen[n++] = g_win.px[i];
    }
    return n;
}

static uint32_t window_hash(void) {
    uint32_t h = 0x811c9dc5u;
    for (int i = 0; i < g_win.w * g_win.h; i++) { h ^= g_win.px[i]; h *= 0x01000193u; }
    return h;
}

/* PAUSE saves state and the route session; Android always resumes before
 * the next input, and the host stops GL frames in between, so resume too. */
static void pause_flush(void) {
    api->handle_cmd(&g_app, APP_CMD_PAUSE);
    (void)host_android_quiesce(2000);   /* the save runs on the JS thread */
    api->handle_cmd(&g_app, APP_CMD_RESUME);
    (void)host_android_quiesce(2000);
}

/* Route depth from the route-session sidecar written on APP_CMD_PAUSE. */
static int route_depth(char *top, size_t n) {
    pause_flush();
    DIR *d = opendir(STATE_DIR);
    if (!d) return -1;
    struct dirent *de;
    char path[1024] = "";
    while ((de = readdir(d))) {
        size_t l = strlen(de->d_name);
        if (l > 12 && !strcmp(de->d_name + l - 12, ".routes.json")) {
            snprintf(path, sizeof(path), "%s%s", STATE_DIR, de->d_name);
            break;
        }
    }
    closedir(d);
    if (!path[0]) return -1;
    char *s = slurp(path);
    if (!s) return -1;
    /* {"active":{"spec":top,...},"stack":[{"spec":...},...]} */
    int depth = 0;
    const char *last = NULL;
    for (const char *p = s; (p = strstr(p, "\"spec\"")); p += 6) { if (!last) last = p; depth++; }
    if (top && n) {
        top[0] = '\0';
        if (last) {
            const char *q = strchr(last + 6, '"');
            const char *e = q ? strchr(q + 1, '"') : NULL;
            if (q && e && (size_t)(e - q - 1) < n) { memcpy(top, q + 1, (size_t)(e - q - 1)); top[e - q - 1] = '\0'; }
        }
    }
    free(s);
    return depth;
}

/* One POST /query over loopback; the JS thread answers while run_for ticks. */
static void net_query(int port, const char *token, const char *body, char *out, size_t cap) {
    out[0] = '\0';
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in sa;
    memset(&sa, 0, sizeof(sa));
    sa.sin_family = AF_INET;
    sa.sin_port = htons((uint16_t)port);
    sa.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (fd < 0 || connect(fd, (struct sockaddr *)&sa, sizeof(sa)) != 0) {
        snprintf(out, cap, "connect failed: %s", strerror(errno));
        if (fd >= 0) close(fd);
        return;
    }
    char req[1024];
    const char *host = getenv("HARNESS_HTTP_HOST");
    int n = snprintf(req, sizeof(req), "POST /query HTTP/1.1\r\nHost: %s\r\nAuthorization: Bearer %s\r\n"
                     "Content-Length: %zu\r\n\r\n%s", host ? host : "127.0.0.1", token, strlen(body), body);
    if (write(fd, req, (size_t)n) != n) { close(fd); return; }
    fcntl(fd, F_SETFL, fcntl(fd, F_GETFL, 0) | O_NONBLOCK);
    size_t have = 0;
    for (int i = 0; i < 200; i++) {
        ssize_t r = recv(fd, out + have, cap - 1 - have, 0);
        if (r > 0) { have += (size_t)r; out[have] = '\0'; continue; }
        if (r == 0) break;
        run_for(20);
    }
    close(fd);
}

/* ---- the control protocol (engine/bcp.c) ----------------------------------
 * The kernel cannot be asked to lie about a peer's uid, so the harness stands
 * in for bcp.c's weak berrry_bcp_peer_uid: g_fake_uid >= 0 pretends the peer
 * is that uid (another app), else the real getpeereid answer (this process). */
static long g_fake_uid = -1;
int berrry_bcp_peer_uid(int fd, unsigned *uid) {
    if (g_fake_uid >= 0) { *uid = (unsigned)g_fake_uid; return 0; }
    uid_t u; gid_t g;
    if (getpeereid(fd, &u, &g) != 0) return -1;
    *uid = (unsigned)u;
    return 0;
}

static int bcp_unix(void) {
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    struct sockaddr_un sa;
    memset(&sa, 0, sizeof(sa));
    sa.sun_family = AF_UNIX;
    snprintf(sa.sun_path, sizeof(sa.sun_path), "%s", BCP_SOCKET_NAME);
    if (fd < 0 || connect(fd, (struct sockaddr *)&sa, sizeof(sa)) != 0) {
        if (fd >= 0) close(fd);
        return -1;
    }
    fcntl(fd, F_SETFL, fcntl(fd, F_GETFL, 0) | O_NONBLOCK);
    return fd;
}

static int bcp_tcp(int port) {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in sa;
    memset(&sa, 0, sizeof(sa));
    sa.sin_family = AF_INET;
    sa.sin_port = htons((uint16_t)port);
    sa.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (fd < 0 || connect(fd, (struct sockaddr *)&sa, sizeof(sa)) != 0) {
        if (fd >= 0) close(fd);
        return -1;
    }
    fcntl(fd, F_SETFL, fcntl(fd, F_GETFL, 0) | O_NONBLOCK);
    return fd;
}

static void bcp_say(int fd, const char *s) {
    size_t n = strlen(s), off = 0;
    while (off < n) {
        ssize_t w = write(fd, s + off, n - off);
        if (w > 0) off += (size_t)w;
        else if (w < 0 && errno == EAGAIN) run_for(5);
        else return;
    }
}

/* Read until `lines` newlines arrived, the peer closed (*eof), or ~4 s;
 * ticks the host meanwhile so the JS thread answers. */
static size_t bcp_read(int fd, char *out, size_t cap, int lines, int *eof) {
    size_t have = 0;
    int got = 0;
    if (eof) *eof = 0;
    out[0] = '\0';
    for (int i = 0; i < 200 && got < lines; i++) {
        ssize_t r = recv(fd, out + have, cap - 1 - have, 0);
        if (r > 0) {
            for (ssize_t k = 0; k < r; k++) if (out[have + k] == '\n') got++;
            have += (size_t)r;
            out[have] = '\0';
            continue;
        }
        if (r == 0) { if (eof) *eof = 1; break; }
        run_for(20);
    }
    return have;
}

/* terminal.run: send one request with these params (a JSON object body) and
 * read its answer (up to ~4 s). */
static void bcp_run(int fd, int id, const char *params, char *out, size_t cap) {
    char *line = malloc(strlen(params) + 96);
    sprintf(line, "{\"id\":%d,\"method\":\"terminal.run\",\"params\":%s}\n", id, params);
    bcp_say(fd, line);
    free(line);
    int eof = 0;
    bcp_read(fd, out, cap, 1, &eof);
}

/* The integer after "key": in a reply, or -1. */
static long json_int(const char *s, const char *key) {
    char pat[64];
    snprintf(pat, sizeof(pat), "\"%s\":", key);
    const char *p = strstr(s, pat);
    return p && (p[strlen(pat)] == '-' || (p[strlen(pat)] >= '0' && p[strlen(pat)] <= '9'))
        ? atol(p + strlen(pat)) : -1;
}

/* terminal.run over the unix socket, Dev mode (engine/bcp.c, posix_run.h). */
static void check_terminal_run(void) {
    char buf[16384];
    int eof = 0;
    int fd = bcp_unix();
    CHECK(fd >= 0, "terminal.run: connected");
    if (fd < 0) return;
    bcp_say(fd, "{\"id\":1,\"method\":\"hello\"}\n");
    bcp_read(fd, buf, sizeof(buf), 1, &eof);
    CHECK(strstr(buf, "\"terminal.run\""), "terminal.run: listed by hello in Dev mode");

    bcp_run(fd, 2, "{\"command\":\"echo out; echo err >&2; exit 3\"}", buf, sizeof(buf));
    CHECK(strstr(buf, "{\"id\":2,\"result\":{\"exit\":3,\"timed_out\":false,\"stdout\":\"out\\n\",\"stderr\":\"err\\n\","
                      "\"truncated\":false,\"ms\":"),
          "terminal.run: exit code, stdout/stderr split (%.120s)", buf);

    char want[1024];
#ifdef PTY_PREFIX
    bcp_run(fd, 30, "{\"command\":\"echo $0 $PREFIX $TERM; command -v sleep\"}", buf, sizeof(buf));
    snprintf(want, sizeof(want), "\"stdout\":\"bash %s dumb\\n%s/bin/sleep\\n\"", PTY_PREFIX, PTY_PREFIX);
    CHECK(strstr(buf, want), "terminal.run: $PREFIX/bin/bash, the terminal's PATH/PREFIX, TERM=dumb (%.110s)", buf);
#endif
    bcp_run(fd, 3, "{\"command\":\"pwd; cd /; echo $HOME\"}", buf, sizeof(buf));
    snprintf(want, sizeof(want), "\"stdout\":\"%s\\n%s\\n\"", vibe_home(), vibe_home());
    CHECK(strstr(buf, want), "terminal.run: default cwd and HOME = the mode's home %s (%.100s)", vibe_home(), buf);
    char p[1024];
    snprintf(p, sizeof(p), "{\"command\":\"pwd\",\"cwd\":\"%s/data\"}", VIBE_ROOT);
    bcp_run(fd, 4, p, buf, sizeof(buf));
    snprintf(want, sizeof(want), "\"stdout\":\"%s/data\\n\"", VIBE_ROOT);
    CHECK(strstr(buf, want), "terminal.run: cwd param (%.100s)", buf);
    bcp_run(fd, 5, "{\"command\":\"pwd\",\"cwd\":\"/nonexistent-dir\"}", buf, sizeof(buf));
    CHECK(strstr(buf, "\"id\":5,\"error\":{\"code\":\"failed\"") && strstr(buf, "not a directory"),
          "terminal.run: a missing cwd fails (%.90s)", buf);

    bcp_run(fd, 6, "{\"command\":\"tr a-z A-Z\",\"stdin\":\"hello\\nworld\"}", buf, sizeof(buf));
    CHECK(strstr(buf, "\"exit\":0") && strstr(buf, "\"stdout\":\"HELLO\\nWORLD\""), "terminal.run: stdin (%.100s)", buf);

    bcp_run(fd, 7, "{\"command\":\"printf '\\\\377ok\\\\001'\"}", buf, sizeof(buf));
    CHECK(strstr(buf, "\"stdout\":\"\xEF\xBF\xBDok\\u0001\""), "terminal.run: invalid UTF-8 -> U+FFFD, control -> \\u0001 (%.90s)", buf);

    bcp_run(fd, 8, "{\"command\":\"i=0; while [ $i -lt 300 ]; do echo 0123456789abcdefghi; i=$((i+1)); done\","
                   "\"max_bytes\":1000}", buf, sizeof(buf));
    const char *so = strstr(buf, "\"stdout\":\"");
    const char *se = so ? strstr(so + 10, "\",\"stderr\"") : NULL;
    /* 20 bytes a line, each "\n" two bytes in JSON: 1000 bytes = 50 lines */
    CHECK(strstr(buf, "\"truncated\":true") && strstr(buf, "\"exit\":0") && so && se && se - (so + 10) == 1050,
          "terminal.run: max_bytes 1000 of 6000 kept, truncated (%ld JSON bytes)", so && se ? (long)(se - (so + 10)) : -1L);

    char pidfile[600];
    snprintf(pidfile, sizeof(pidfile), "%s/run-bg.pid", VIBE_ROOT);
    unlink(pidfile);
    snprintf(p, sizeof(p), "{\"command\":\"sleep 30 & echo $! > %s; wait\",\"timeout_ms\":300}", pidfile);
    long long t0 = now_ms();
    bcp_run(fd, 9, p, buf, sizeof(buf));
    long long took = now_ms() - t0;
    run_for(200);
    char *pid_s = slurp(pidfile);
    int bg = pid_s ? atoi(pid_s) : 0;
    free(pid_s);
    CHECK(strstr(buf, "\"id\":9,\"result\":{\"exit\":null,\"signal\":15,\"timed_out\":true") && took < 2000 &&
          bg > 0 && kill(bg, 0) != 0,
          "terminal.run: timeout -> SIGTERM to the process group, background child gone too (%lld ms, %.80s)", took, buf);

    t0 = now_ms();
    bcp_run(fd, 10, "{\"command\":\"trap '' TERM; sleep 30\",\"timeout_ms\":200}", buf, sizeof(buf));
    took = now_ms() - t0;
    CHECK(strstr(buf, "\"signal\":9,\"timed_out\":true") && took >= 2100 && took < 4000,
          "terminal.run: TERM ignored -> SIGKILL 2 s later (%lld ms)", took);

    bcp_run(fd, 11, "{\"command\":\"\"}", buf, sizeof(buf));
    CHECK(strstr(buf, "\"id\":11,\"error\":{\"code\":\"invalid_params\""), "terminal.run: empty command refused (%.80s)", buf);
    bcp_run(fd, 12, "{\"command\":\"true\",\"timeout_ms\":\"soon\"}", buf, sizeof(buf));
    CHECK(strstr(buf, "\"id\":12,\"error\":{\"code\":\"invalid_params\""), "terminal.run: bad timeout_ms refused");

    /* 5 at once: 4 run, the fifth is busy at once; then all 4 answer */
    bcp_say(fd, "{\"id\":\"c1\",\"method\":\"terminal.run\",\"params\":{\"command\":\"sleep 1; echo c1\"}}\n"
                "{\"id\":\"c2\",\"method\":\"terminal.run\",\"params\":{\"command\":\"sleep 1; echo c2\"}}\n"
                "{\"id\":\"c3\",\"method\":\"terminal.run\",\"params\":{\"command\":\"sleep 1; echo c3\"}}\n"
                "{\"id\":\"c4\",\"method\":\"terminal.run\",\"params\":{\"command\":\"sleep 1; echo c4\"}}\n"
                "{\"id\":\"c5\",\"method\":\"terminal.run\",\"params\":{\"command\":\"echo c5\"}}\n");
    t0 = now_ms();
    bcp_read(fd, buf, sizeof(buf), 5, &eof);
    took = now_ms() - t0;
    CHECK(strstr(buf, "{\"id\":\"c5\",\"error\":{\"code\":\"busy\"") && strstr(buf, "\"stdout\":\"c1\\n\"") &&
          strstr(buf, "\"stdout\":\"c4\\n\"") && took < 2500,
          "terminal.run: 4 run at once (%lld ms), the fifth is busy", took);

    /* the switch */
    setenv("BERRRY_BCP_RUN", "0", 1);
    bcp_run(fd, 13, "{\"command\":\"echo no\"}", buf, sizeof(buf));
    CHECK(strstr(buf, "\"id\":13,\"error\":{\"code\":\"denied\"") && !strstr(buf, "\"stdout\""),
          "terminal.run: BERRRY_BCP_RUN=0 -> denied (%.90s)", buf);
    bcp_say(fd, "{\"id\":14,\"method\":\"hello\"}\n");
    bcp_read(fd, buf, sizeof(buf), 1, &eof);
    CHECK(strstr(buf, "\"id\":14") && !strstr(buf, "terminal.run"), "terminal.run: switched off, not in hello");
    unsetenv("BERRRY_BCP_RUN");
    close(fd);
}

/* hello.build (engine/boot.c berrry_build_info), terminal.list/close
 * (services/claude_bridge): the native sha is what this binary was built
 * with, js the checkout's HEAD (HARNESS_GIT_HEAD from the script; the
 * widget tree is a symlink into it), and a tab an agent hand-off opened is
 * listed with its session, closed, and gone from the list. */
static void check_build_and_tabs(void) {
    char buf[16384], want[256];
    int eof = 0;
    int fd = bcp_unix();
    CHECK(fd >= 0, "hello.build: connected");
    if (fd < 0) return;
    bcp_say(fd, "{\"id\":1,\"method\":\"hello\"}\n");
    bcp_read(fd, buf, sizeof(buf), 1, &eof);
    const char *head = getenv("HARNESS_GIT_HEAD");
    snprintf(want, sizeof(want), "\"build\":{\"native\":\"%s\",\"js\":\"%.12s\",\"mode\":\"dev\",\"platform\":\"android\"}",
             BERRRY_GIT_SHA, head && strlen(head) >= 12 ? head : "?");
    CHECK(strstr(buf, want), "hello.build: %s", want + 8);
    CHECK(strstr(buf, "\"terminal.close\"") && strstr(buf, "\"terminal.list\""), "hello: lists terminal.list/close");

    bcp_say(fd, "{\"id\":2,\"method\":\"terminal.handoff\",\"params\":{\"provider\":\"claude\",\"action\":\"resume\","
                "\"sessionId\":\"harness-sess\"}}\n");
    bcp_read(fd, buf, sizeof(buf), 1, &eof);
    CHECK(strstr(buf, "\"id\":2,\"result\":{\"queued\":true"), "terminal.handoff: queued (%.70s)", buf);
    run_for(1500);
    bcp_say(fd, "{\"id\":3,\"method\":\"terminal.list\"}\n");
    bcp_read(fd, buf, sizeof(buf), 1, &eof);
    const char *row = strstr(buf, "\"provider\":\"claude\",\"sessionId\":\"harness-sess\"");
    int tab = -1;
    if (row) {   /* {"tab":N,"alive":true,"provider":...}: the tab is before the provider */
        const char *t = row;
        while (t > buf && strncmp(t, "{\"tab\":", 7)) t--;
        if (!strncmp(t, "{\"tab\":", 7)) tab = atoi(t + 7);
    }
    CHECK(row && tab >= 0 && strstr(buf, "\"alive\":true"), "terminal.list: the hand-off tab %d, its session (%.150s)", tab, buf);

    snprintf(want, sizeof(want), "{\"id\":4,\"method\":\"terminal.close\",\"params\":{\"tab\":%d}}\n", tab < 0 ? 15 : tab);
    bcp_say(fd, want);
    bcp_read(fd, buf, sizeof(buf), 1, &eof);
    CHECK(strstr(buf, "\"id\":4,\"result\":{\"closed\":true"), "terminal.close: closed (%.70s)", buf);
    run_for(500);
    bcp_say(fd, "{\"id\":5,\"method\":\"terminal.list\"}\n");
    bcp_read(fd, buf, sizeof(buf), 1, &eof);
    snprintf(want, sizeof(want), "{\"tab\":%d,", tab);
    CHECK(strstr(buf, "\"id\":5,\"result\":[") && !strstr(buf, "harness-sess") && !strstr(buf, want),
          "terminal.close: tab %d and its session gone from the list (%.120s)", tab, buf);
    snprintf(want, sizeof(want), "{\"id\":6,\"method\":\"terminal.close\",\"params\":{\"tab\":%d}}\n", tab < 0 ? 15 : tab);
    bcp_say(fd, want);
    bcp_read(fd, buf, sizeof(buf), 1, &eof);
    CHECK(strstr(buf, "\"id\":6,\"error\":{\"code\":\"not_found\""), "terminal.close: a dead tab -> not_found (%.80s)", buf);
    bcp_say(fd, "{\"id\":7,\"method\":\"terminal.close\",\"params\":{\"tab\":99}}\n");
    bcp_read(fd, buf, sizeof(buf), 1, &eof);
    CHECK(strstr(buf, "\"id\":7,\"error\":{\"code\":\"invalid_params\""), "terminal.close: tab 99 -> invalid_params");
    close(fd);
}

static void save_window(const char *name) {
    const char *dir = getenv("HARNESS_OUT");
    if (!dir) return;
    char path[1024];
    snprintf(path, sizeof(path), "%s/%s", dir, name);
    stbi_write_png(path, g_win.w, g_win.h, 4, g_win.px, g_win.w * 4);
}

/* Does logcat (HARNESS_LOG) have this line fragment? */
static int log_has(const char *needle) {
    const char *p = getenv("HARNESS_LOG");
    char *log = p ? slurp(p) : NULL;
    int hit = log && strstr(log, needle);
    free(log);
    return hit;
}

static int count_entries(const char *dir) {
    DIR *d = opendir(dir);
    if (!d) return 0;
    int n = 0;
    struct dirent *de;
    while ((de = readdir(d))) if (de->d_name[0] != '.') n++;
    closedir(d);
    return n;
}

/* HARNESS_PHASE: one cold start against what the script laid out in
 * VIBE_PRIVATE_DIR (mode file, boot guard, a Normal-mode root), checks for
 * the D1 boot path (docs/security-modes.md), then exit. */
static int boot_phase(const char *phase) {
    if (!strcmp(phase, "idle")) {
        /* The launcher on its dashboard (page 0), no deeper route. */
        DIR *sd = opendir(VIBE_ROOT "/state");
        struct dirent *de;
        char path[1024];
        while (sd && (de = readdir(sd))) {
            size_t l = strlen(de->d_name);
            if (l > 12 && !strcmp(de->d_name + l - 12, ".routes.json")) {
                snprintf(path, sizeof(path), "%s/state/%s", VIBE_ROOT, de->d_name);
                unlink(path);
            }
        }
        if (sd) closedir(sd);
        spit(VIBE_ROOT "/state/app.home.launcher@full+scroll(columns~int).json", "{\"page\":0}");
    }
    int dev_state0 = count_entries(VIBE_ROOT "/state");
    api = vibe_get_api();
    static char fake_config;
    g_app.config = (AConfiguration *)&fake_config;
    api->startup(&g_app, 0);
    g_app.window = &g_win;
    api->handle_cmd(&g_app, APP_CMD_INIT_WINDOW);
    api->handle_cmd(&g_app, APP_CMD_GAINED_FOCUS);
    run_for(!strcmp(phase, "healthy") ? 1500 : 800);
    BerrryBootInfo bi;
    berrry_boot_read(VIBE_PRIVATE_DIR, &bi);
    char top[256] = "";

    if (!strcmp(phase, "normal")) {
        CHECK(berrry_mode_read(VIBE_PRIVATE_DIR) == BERRRY_MODE_NORMAL && !strcmp(vibe_home(), VIBE_NORMAL_HOME),
              "normal mode: mode file read, home %s", vibe_home());
        CHECK(g_win.presents > 0 && window_colors() > 1 && !log_has("-> rescue"),
              "normal mode: home presented from the private root (%d presents)", g_win.presents);
        int d = route_depth(top, sizeof(top));
        CHECK(d == 1 && !strncmp(STATE_DIR, VIBE_PRIVATE_DIR, strlen(VIBE_PRIVATE_DIR)),
              "normal mode: route session saved under %s (depth %d %s)", STATE_DIR, d, top);
        CHECK(count_entries(VIBE_ROOT "/state") == dev_state0,
              "normal mode: the /sdcard (dev) state dir untouched (%d entries)", dev_state0);
        /* terminal.run is Dev-only: refused, and hello does not offer it */
        int fd = bcp_unix();
        char buf[4096];
        int eof = 0;
        if (fd >= 0) {
            bcp_run(fd, 1, "{\"command\":\"echo no\"}", buf, sizeof(buf));
            int denied = strstr(buf, "\"id\":1,\"error\":{\"code\":\"denied\"") && strstr(buf, "Dev mode") &&
                         !strstr(buf, "\"stdout\"");
            bcp_say(fd, "{\"id\":2,\"method\":\"hello\"}\n");
            bcp_read(fd, buf, sizeof(buf), 1, &eof);
            CHECK(denied && strstr(buf, "\"id\":2") && !strstr(buf, "terminal.run"),
                  "normal mode: terminal.run denied, not in hello");
            CHECK(strstr(buf, "\"mode\":\"normal\",\"platform\":\"android\""), "normal mode: hello.build.mode normal");
            close(fd);
        } else {
            CHECK(0, "normal mode: no control socket");
        }
    } else if (!strcmp(phase, "crashloop")) {
        CHECK(log_has("Boot guard: 3 starts"),
              "crash loop: 3 unhealthy starts within %ds, the next one is rescue (starts %d)", BERRRY_BOOT_WINDOW_S, bi.starts);
        CHECK(g_win.presents > 0 && window_colors() > 1, "crash loop: rescue screen presented (%d presents)",
              g_win.presents);
        save_window("10-rescue.png");
        CHECK(!log_has("Healthy start"), "crash loop: rescue is not counted as a healthy start");
    } else if (!strcmp(phase, "loadfail")) {
        CHECK(log_has("failed to load -> rescue"), "load failure: broken code tree -> rescue");
        CHECK(g_win.presents > 0 && window_colors() > 1, "load failure: rescue screen presented");
        save_window("11-load-failed.png");
    } else if (!strcmp(phase, "reset")) {
        /* Rescue's "Reset code to shipped version", as its row calls it:
         * BERRRY_PAYLOAD_TAR is a git archive of this checkout. */
        char msg[512] = "";
        int ok = hab_rescue_action("reset", NULL, msg, sizeof(msg));
        int p0 = g_win.presents;
        run_for(1200);
        char stdlib[1024], backup[1024];
        snprintf(stdlib, sizeof(stdlib), "%s/lib/_stdlib.js", PLATFORM_DIR);
        snprintf(backup, sizeof(backup), "%s/rescue-backup", vibe_root());
        char *src = slurp(stdlib);
        CHECK(ok && src && !strstr(src, "harness: broken") && count_entries(backup) == 1,
              "reset: shipped tree installed, broken one moved aside (%s)", msg);
        free(src);
        int d = route_depth(top, sizeof(top));
        CHECK(g_win.presents > p0 && d == 1 && strstr(top, "launcher"),
              "reset: restarted into the code tree (depth %d %s)", d, top);
        save_window("12-after-reset.png");
    } else if (!strcmp(phase, "idle")) {
        /* Home at rest costs no frames. A finger drag turns the dashboard
         * to page -1 (the agent panel), as a user gets there; once the page
         * has settled, nothing but the timers a page really needs (a minute
         * clock, a 2 Hz caret) may repaint. */
        int y = g_win.h / 2, x0 = g_win.w / 5;
        motion(AMOTION_EVENT_ACTION_DOWN, x0, y);
        for (int i = 1; i <= 10; i++) {
            usleep(16000);
            motion(AMOTION_EVENT_ACTION_MOVE, x0 + i * g_win.w / 16, y);
        }
        motion(AMOTION_EVENT_ACTION_UP, x0 + 10 * g_win.w / 16, y);
        run_for(1500);
        int p0 = g_win.presents;
        long long t0 = now_ms();
        run_for(4000);
        double fps = (g_win.presents - p0) * 1000.0 / (double)(now_ms() - t0);
        save_window("13-idle.png");
        int d = route_depth(top, sizeof(top));
        char *ls = slurp(VIBE_ROOT "/state/app.home.launcher@full+scroll(columns~int).json");
        CHECK(d == 1 && ls && strstr(ls, "\"page\": -1"), "idle home: swiped to the agent panel (%s, depth %d)", top, d);
        free(ls);
        CHECK(fps <= 2.5, "idle home: %.1f presents/s over 4 s at rest", fps);
    } else if (!strcmp(phase, "nostorage")) {
        /* Dev mode without the storage permission (a fresh install that
         * picked Dev): rescue offers Grant; Dev is refused until it is
         * allowed; the grant reopens the screen, which goes on into the code. */
        hab_request_rescue("manual");
        run_for(800);
        save_window("14-rescue-no-storage.png");
        char msg[512] = "", pend[600];
        snprintf(pend, sizeof(pend), "%s/storage-pending", VIBE_PRIVATE_DIR);
        int refused = !hab_rescue_action("choose", "dev", msg, sizeof(msg)) && strstr(msg, "storage");
        CHECK(refused, "no storage: choosing Dev refused (%s)", msg);
        int ok = hab_rescue_action("storage", NULL, msg, sizeof(msg));
        CHECK(ok && g_storage_asks == 1 && access(pend, F_OK) == 0,
              "no storage: Grant asks the OS once, marker written (%s)", msg);
        g_storage = 1;
        hab_storage_result(1);
        run_for(1500);
        int d = route_depth(top, sizeof(top));
        CHECK(log_has("Storage access granted") && d == 1 && strstr(top, "launcher") && access(pend, F_OK) != 0,
              "no storage: grant reopens rescue, which goes on into the code tree (depth %d %s)", d, top);
    } else if (!strcmp(phase, "healthy")) {
        int sha_ok = strlen(bi.last_good) == 40 && strspn(bi.last_good, "0123456789abcdef") == 40;
        CHECK(log_has("Healthy start") && bi.starts == 0 && sha_ok,
              "healthy run: guard reset (starts %d), last good %s", bi.starts, bi.last_good[0] ? bi.last_good : "-");
    } else {
        CHECK(0, "unknown HARNESS_PHASE %s", phase);
    }
    api->handle_cmd(&g_app, APP_CMD_DESTROY);
    api->shutdown(&g_app, 0);
    fprintf(g_out, "%d passed, %d failed\n", g_pass, g_fail);
    free(g_win.px);
    return g_fail ? 1 : 0;
}

/* vibe_handle_new_intent from a second thread, as the UI thread calls it. */
extern void vibe_handle_new_intent(void);
static _Atomic int g_intent_stop, g_intent_calls;
static void *intent_spam(void *arg) {
    (void)arg;
    while (!atomic_load(&g_intent_stop)) {
        vibe_handle_new_intent();
        atomic_fetch_add(&g_intent_calls, 1);
    }
    return NULL;
}

int main(void) {
    g_out = fdopen(dup(1), "w");
    setvbuf(g_out, NULL, _IOLBF, 0);
    fprintf(g_out, "android host harness: VIBE_ROOT=%s\n", VIBE_ROOT);

    g_win.w = getenv("HARNESS_W") ? atoi(getenv("HARNESS_W")) : 600;
    g_win.h = getenv("HARNESS_H") ? atoi(getenv("HARNESS_H")) : 800;
    g_win.px = calloc((size_t)g_win.w * g_win.h, 4);
    const char *phase = getenv("HARNESS_PHASE");
    if (phase && *phase) return boot_phase(phase);
    api = vibe_get_api();
    static char fake_config;
    g_app.config = (AConfiguration *)&fake_config;   /* density: HARNESS_DPI */

    /* cold start, as the loader does it: startup, then INIT_WINDOW */
    api->startup(&g_app, 0);
    VibeAppHeader *h = (VibeAppHeader *)g_app.userData;
    CHECK(h && h->magic == 0x42514A53u && h->running == 1, "cold start: loader block (magic BQJS, running)");
    void *block = g_app.userData;
    g_app.window = &g_win;
    api->handle_cmd(&g_app, APP_CMD_INIT_WINDOW);
    api->handle_cmd(&g_app, APP_CMD_GAINED_FOCUS);
    run_for(800);
    CHECK(g_win.presents > 0 && window_colors() > 1, "boot: home presented (%d presents, %d+ colors)",
          g_win.presents, window_colors());
    save_window("01-boot.png");
    /* A second activity in this process (Home on Android 10+ before
     * HomeActivity): startup must leave the live engine's globals alone and
     * finish it, and its shutdown must not tear the live engine down. */
    {
        static struct android_app dup;
        static ANativeActivity dup_activity;
        dup.config = g_app.config;
        dup.activity = &dup_activity;
        api->startup(&dup, 0);
        CHECK(!dup.userData && g_finishes == 1, "duplicate activity: startup refused and finished (%d)", g_finishes);
        api->shutdown(&dup, 0);
        CHECK(g_app.userData == block && ((VibeAppHeader *)block)->running == 1, "duplicate activity: shutdown left the engine");
        g_win.presents = 0;
        api->handle_cmd(&g_app, APP_CMD_WINDOW_REDRAW_NEEDED);
        run_for(300);
        CHECK(g_win.presents > 0 && window_colors() > 1, "duplicate activity: engine still presents (%d)", g_win.presents);
    }
    /* A data dir with no mode file but a /sdcard tree is an install from
     * before modes: it stays Dev, silently (docs/security-modes.md). */
    CHECK(berrry_mode_read(VIBE_PRIVATE_DIR) == BERRRY_MODE_DEV && log_has("existing /sdcard install -> dev"),
          "mode: existing install recorded as dev in %s/mode", VIBE_PRIVATE_DIR);
    CHECK(harness_ime_attached(), "keys: InputState handed to the IME bridge");

    char top[256];
    int d0 = route_depth(top, sizeof(top));
    CHECK(d0 == 1, "route session: depth %d at boot (%s)", d0, top);

    /* Accessibility: the home screen's targets reach the Java view with
     * labels, and a click (what TalkBack's double tap sends) goes through the
     * finger's path: "Next page" until a page of app tiles shows -- tiles are
     * retained-tree layers, so this proves the layer half too -- then a tile
     * opens its app. */
    {
        pthread_mutex_lock(&g_a11y_mu);
        int n = g_a11y_n, pubs = g_a11y_publishes, fw = g_a11y_fb_w, fh = g_a11y_fb_h;
        char ids[512] = "";
        for (int i = 0; i < n && strlen(ids) < sizeof(ids) - 140; i++)
            snprintf(ids + strlen(ids), sizeof(ids) - strlen(ids), "%s%s", i ? " " : "", g_a11y_ids[i]);
        pthread_mutex_unlock(&g_a11y_mu);
        CHECK(pubs > 0 && n > 0 && fw == g_win.w && fh == g_win.h,
              "a11y: home published %d targets at %dx%d (%.200s)", n, fw, fh, ids);
        run_for(300);
        pthread_mutex_lock(&g_a11y_mu);
        int again = g_a11y_publishes;
        pthread_mutex_unlock(&g_a11y_mu);
        CHECK(again == pubs, "a11y: an unchanged screen publishes nothing (%d -> %d)", pubs, again);
        int tiles = 0, labelled = 0, tile = -1, cx = 0, cy = 0, nexts = 0;
        char tile_id[128] = "", tile_label[128] = "";
        for (int round = 0; round < 4 && tile < 0; round++) {
            int next = -1, nx = 0, ny = 0;
            pthread_mutex_lock(&g_a11y_mu);
            for (int i = 0; i < g_a11y_n; i++) {
                int *r = &g_a11y_rects[i * 4];
                if (!strcmp(g_a11y_labels[i], "Next page")) { next = i; nx = r[0] + r[2] / 2; ny = r[1] + r[3] / 2; }
                if (strncmp(g_a11y_ids[i], "app:", 4) != 0) continue;
                tiles++;
                if (g_a11y_labels[i][0] && strcmp(g_a11y_labels[i], g_a11y_ids[i]) != 0) labelled++;
                if (tile < 0) {
                    tile = i;
                    cx = r[0] + r[2] / 2;
                    cy = r[1] + r[3] / 2;
                    snprintf(tile_id, sizeof(tile_id), "%s", g_a11y_ids[i]);
                    snprintf(tile_label, sizeof(tile_label), "%s", g_a11y_labels[i]);
                }
            }
            pthread_mutex_unlock(&g_a11y_mu);
            if (tile >= 0 || next < 0) break;
            vibe_a11y_tap(nx, ny);
            run_for(400);
            nexts++;
        }
        CHECK(tiles > 0 && labelled == tiles, "a11y: %d app tiles after %d \"Next page\" clicks, %d labelled (%s = \"%s\")",
              tiles, nexts, labelled, tile_id, tile_label);
        if (tile >= 0) {
            pthread_mutex_lock(&g_a11y_mu);
            int before = g_a11y_publishes;
            pthread_mutex_unlock(&g_a11y_mu);
            vibe_a11y_tap(cx, cy);
            run_for(400);
            int d = route_depth(top, sizeof(top));
            CHECK(d == d0 + 1, "a11y: click on %s (%s) at %d,%d opened %s (depth %d)",
                  tile_id, tile_label, cx, cy, top, d);
            pthread_mutex_lock(&g_a11y_mu);
            int moved = g_a11y_publishes > before;
            pthread_mutex_unlock(&g_a11y_mu);
            CHECK(moved, "a11y: the new screen republished its targets");
            for (int k = 0; k < 3 && route_depth(NULL, 0) > d0; k++) key(AKEYCODE_BACK);
        }
        /* Back to the page the tap checks below start from. */
        for (int k = 0; k < nexts; k++) {
            int prev = -1, px = 0, py = 0;
            pthread_mutex_lock(&g_a11y_mu);
            for (int i = 0; i < g_a11y_n; i++)
                if (!strcmp(g_a11y_labels[i], "Previous page")) {
                    prev = i;
                    px = g_a11y_rects[i * 4] + g_a11y_rects[i * 4 + 2] / 2;
                    py = g_a11y_rects[i * 4 + 1] + g_a11y_rects[i * 4 + 3] / 2;
                }
            pthread_mutex_unlock(&g_a11y_mu);
            if (prev < 0) break;
            vibe_a11y_tap(px, py);
            run_for(400);
        }
        AInputEvent hover = { AINPUT_EVENT_TYPE_MOTION, AMOTION_EVENT_ACTION_HOVER_MOVE, 0, 0, 100, 100 };
        CHECK(api->handle_input(&g_app, &hover) == 0, "a11y: explore-by-touch hover goes on to the view tree");
        d0 = route_depth(top, sizeof(top));
    }

    /* A pinch that starts on a launcher tile, its first finger held still:
     * the second finger cancels the tap, and that finger lifting after the
     * pinch opens nothing either (without pinch support this is a tap). */
    {
        int tx = g_win.w * 17 / 100, ty = g_win.h * 20 / 100, cx = g_win.w / 2, cy = g_win.h / 2;
        motion(AMOTION_EVENT_ACTION_DOWN, tx, ty);
        motion2(AMOTION_EVENT_ACTION_POINTER_DOWN, tx, ty, cx, cy);
        for (int i = 1; i <= 4; i++)
            motion2(AMOTION_EVENT_ACTION_MOVE, tx, ty, cx + i * 20, cy + i * 20);
        motion2(AMOTION_EVENT_ACTION_POINTER_UP, tx, ty, cx + 80, cy + 80);
        motion(AMOTION_EVENT_ACTION_UP, tx, ty);
        run_for(300);
        int dp = route_depth(top, sizeof(top));
        CHECK(dp == d0, "pinch from a launcher tile: no tap, stays at depth %d (%s)", dp, top);
    }

    /* The launcher pages with the bottom-right arrow; a tile on an app page
     * opens an app. Spots are fractions of the window so any size works. */
    int opened = 0, paged = 0, pushes = 0;
    static const int spots[][2] = { {17, 20}, {50, 20}, {83, 20}, {17, 40}, {50, 40}, {83, 40} };
    int open_x = 0, open_y = 0;
    for (int page = 0; page < 5 && !opened; page++) {
        for (size_t i = 0; i < sizeof(spots) / sizeof(spots[0]) && !opened; i++) {
            int x = g_win.w * spots[i][0] / 100, y = g_win.h * spots[i][1] / 100;
            tap(x, y);
            int d = route_depth(top, sizeof(top));
            if (d <= d0) continue;
            pushes++;
            if (strstr(top, "todo")) {
                opened = 1;
                open_x = x;
                open_y = y;
                CHECK(1, "tap (%d,%d) on launcher page %d: pushed %s (depth %d)", x, y, page, top, d);
            } else {
                fprintf(g_out, "info  tap (%d,%d) opened %s; back out, keep looking for Todo\n", x, y, top);
                key(AKEYCODE_BACK);
                if (route_depth(NULL, 0) > d0) key(AKEYCODE_BACK);
            }
        }
        if (!opened) {
            uint32_t was = window_hash();
            tap(g_win.w - 40, g_win.h - 32);
            if (window_hash() != was) paged++;
        }
    }
    /* Todo's spot on the launcher is only pinned at 600x800 (the MP01). */
    int strict = g_win.w == 600 && g_win.h == 800;
    if (!opened && strict) CHECK(0, "tap: no launcher tap opened Todo (%d other pushes)", pushes);
    if (!opened && !strict) CHECK(pushes > 0, "tap: %d launcher taps pushed and backed out of an app", pushes);
    CHECK(paged > 0 || opened, "tap on the page arrow repainted the launcher (%d pages)", paged);
    save_window("02-app.png");

    /* In Todo: focus the field, type "a" on the hardware keyboard and "hi"
     * through the IME, Enter adds it. Exactly "ahi" proves one dispatch per
     * key and per commit, in order. */
    if (opened && strstr(top, "todo")) {
        tap(g_win.w / 2, g_win.h * 12 / 100);
        int before = g_win.presents;
        key(AKEYCODE_A);
        CHECK(g_win.presents > before, "hardware key: dispatched and repainted");
        before = g_win.presents;
        harness_ime_commit("hi");
        run_for(200);
        CHECK(g_win.presents > before, "IME commit: pulse dispatched and repainted");
        key(AKEYCODE_ENTER);
        save_window("02b-typed.png");
        pause_flush();
        char todo_path[1024];
        snprintf(todo_path, sizeof(todo_path), "%sapp.todo@full().json", STATE_DIR);
        char *todo = slurp(todo_path);
        CHECK(todo && strstr(todo, "\"ahi\""), "typing: todo saved \"ahi\" (key + IME, once each)");
        if (todo && !strstr(todo, "\"ahi\"")) fprintf(g_out, "      todo state: %.300s\n", todo);
        free(todo);
    } else if (strict) {
        CHECK(0, "typing: Todo did not open; key and IME paths unchecked");
    } else {
        fprintf(g_out, "info  typing: skipped (Todo not found at %dx%d; run at 600x800)\n", g_win.w, g_win.h);
    }

    /* hardware Back pops it (AKEYCODE_BACK through input.c -> kbd:back);
     * a focused field may take the first Back */
    key(AKEYCODE_BACK);
    int d1 = route_depth(top, sizeof(top));
    if (d1 != d0) { key(AKEYCODE_BACK); d1 = route_depth(top, sizeof(top)); }
    CHECK(d1 == d0, "Back key: popped to depth %d (%s)", d1, top);

    /* the vibe-data bridge: claude-query.json -> service -> claude-reply.json */
    unlink(VIBE_ROOT "/claude-reply.json");
    spit(VIBE_ROOT "/claude-query.json", "{\"reqId\":\"h1\",\"provider\":\"system\",\"method\":\"time\"}");
    char *reply = NULL;
    for (int i = 0; i < 100 && !reply; i++) {
        run_for(30);
        reply = slurp(VIBE_ROOT "/claude-reply.json");
    }
    CHECK(reply && strstr(reply, "\"h1\"") && strstr(reply, "\"ok\":true"),
          "claude-query bridge: %s", reply ? reply : "(no reply)");
    free(reply);

    /* a file query cannot name its reply path (only iOS's host sets _reply) */
    unlink(VIBE_ROOT "/claude-reply.json");
    spit(VIBE_ROOT "/claude-query.json",
         "{\"reqId\":\"h2\",\"provider\":\"system\",\"method\":\"time\",\"_reply\":\"" VIBE_ROOT "/pwned-file.json\"}");
    reply = NULL;
    for (int i = 0; i < 100 && !reply; i++) { run_for(30); reply = slurp(VIBE_ROOT "/claude-reply.json"); }
    CHECK(reply && strstr(reply, "\"h2\"") && access(VIBE_ROOT "/pwned-file.json", F_OK) != 0,
          "claude-query bridge: a file's _reply is ignored");
    free(reply);

    /* legacy triggers off (the one switch, berrry_legacy_triggers): the file
     * is left alone */
    setenv("BERRRY_LEGACY_TRIGGERS", "0", 1);
    unlink(VIBE_ROOT "/claude-reply.json");
    spit(VIBE_ROOT "/claude-query.json", "{\"reqId\":\"h3\",\"provider\":\"system\",\"method\":\"time\"}");
    run_for(600);
    CHECK(access(VIBE_ROOT "/claude-query.json", F_OK) == 0 && access(VIBE_ROOT "/claude-reply.json", F_OK) != 0,
          "legacy triggers off: claude-query.json not read");
    unsetenv("BERRRY_LEGACY_TRIGGERS");
    for (int i = 0; i < 100 && access(VIBE_ROOT "/claude-reply.json", F_OK) != 0; i++) run_for(30);
    unlink(VIBE_ROOT "/claude-reply.json");

    /* ---- BCP over the unix socket (engine/bcp.c) ---- */
    {
        char buf[16384];
        int eof = 0;
        int fd = bcp_unix();
        CHECK(fd >= 0, "bcp: connected to %s", BCP_SOCKET_NAME);
        if (fd >= 0) {
            bcp_say(fd, "{\"id\":1,\"method\":\"system.time\"}\n");
            bcp_read(fd, buf, sizeof(buf), 1, &eof);
            CHECK(!strncmp(buf, "{\"id\":1,\"result\":", 17), "bcp: allowed uid, system.time -> %.60s", buf);

            bcp_say(fd, "{\"id\":2,\"method\":\"hello\"}\n");
            bcp_read(fd, buf, sizeof(buf), 1, &eof);
            CHECK(strstr(buf, "\"id\":2") && strstr(buf, "\"protocol\":1") && strstr(buf, "\"transport\":\"unix\""),
                  "bcp: hello (%.80s)", buf);

            bcp_say(fd, "this is not json\n");
            bcp_read(fd, buf, sizeof(buf), 1, &eof);
            CHECK(strstr(buf, "\"id\":null") && strstr(buf, "\"parse_error\"") && !eof,
                  "bcp: bad JSON -> parse_error, connection kept (%.70s)", buf);

            bcp_say(fd, "{\"id\":3,\"method\":\"nosuch.thing\"}\n");
            bcp_read(fd, buf, sizeof(buf), 1, &eof);
            CHECK(strstr(buf, "\"id\":3") && strstr(buf, "\"unknown_method\""), "bcp: unknown method (%.70s)", buf);

            /* two in flight: one write, answers matched by id */
            bcp_say(fd, "{\"id\":\"a\",\"method\":\"system.info\"}\n{\"id\":\"b\",\"method\":\"system.time\"}\n");
            bcp_read(fd, buf, sizeof(buf), 2, &eof);
            CHECK(strstr(buf, "{\"id\":\"a\",\"result\":") && strstr(buf, "{\"id\":\"b\",\"result\":"),
                  "bcp: two requests in flight, both answered");

            /* _reply in params means nothing: the answer comes back here */
            bcp_say(fd, "{\"id\":4,\"method\":\"system.time\",\"params\":{\"_reply\":\"" VIBE_ROOT "/pwned-bcp.json\"}}\n");
            bcp_read(fd, buf, sizeof(buf), 1, &eof);
            run_for(100);
            CHECK(strstr(buf, "\"id\":4,\"result\"") && access(VIBE_ROOT "/pwned-bcp.json", F_OK) != 0 &&
                  access(VIBE_ROOT "/claude-reply.json", F_OK) != 0,
                  "bcp: _reply ignored, answer on the connection");

            /* subscribe -> a __bus event arrives as {event, data} */
            bcp_say(fd, "{\"id\":5,\"method\":\"subscribe\",\"params\":{\"events\":[\"app_pause\"]}}\n");
            bcp_read(fd, buf, sizeof(buf), 1, &eof);
            CHECK(strstr(buf, "\"id\":5") && strstr(buf, "app_pause"), "bcp: subscribe (%.60s)", buf);
            api->handle_cmd(&g_app, APP_CMD_PAUSE);
            run_for(100);
            bcp_read(fd, buf, sizeof(buf), 1, &eof);
            api->handle_cmd(&g_app, APP_CMD_RESUME);
            run_for(200);
            CHECK(strstr(buf, "{\"event\":\"app_pause\""), "bcp: subscribed event pushed (%.60s)", buf);

            /* the TCP token, for a peer the kernel vouched for */
            bcp_say(fd, "{\"id\":6,\"method\":\"bridge.info\"}\n");
            bcp_read(fd, buf, sizeof(buf), 1, &eof);
            CHECK(strstr(buf, "\"id\":6") && strstr(buf, "\"token\":\""), "bcp: bridge.info has the token");

            /* testbed.render (a host method, android_bcp_method) */
            char tb[1024];
            snprintf(tb, sizeof(tb), "{\"id\":7,\"method\":\"testbed.render\",\"params\":{\"spec\":\"app.clock@full()\","
                     "\"output\":\"%s/testbed-bcp.png\"}}\n", VIBE_ROOT);
            bcp_say(fd, tb);
            bcp_read(fd, buf, sizeof(buf), 1, &eof);
            struct stat tst;
            CHECK(strstr(buf, "\"id\":7,\"result\"") && stat(VIBE_ROOT "/testbed-bcp.png", &tst) == 0 && tst.st_size > 1000,
                  "bcp: testbed.render wrote a PNG (%.60s)", buf);
            snprintf(tb, sizeof(tb), "{\"id\":8,\"method\":\"testbed.render\",\"params\":{\"spec\":\"app.clock@full()\","
                     "\"output\":\"%s/../escape.png\"}}\n", VIBE_ROOT);
            bcp_say(fd, tb);
            bcp_read(fd, buf, sizeof(buf), 1, &eof);
            CHECK(strstr(buf, "\"id\":8,\"error\""), "bcp: testbed.render refuses a path outside VIBE_ROOT");
            close(fd);
        }
        check_terminal_run();

        /* another app's uid: refused before anything is read */
        g_fake_uid = 10234;
        fd = bcp_unix();
        if (fd >= 0) {
            bcp_say(fd, "{\"id\":1,\"method\":\"system.time\"}\n");
            bcp_read(fd, buf, sizeof(buf), 2, &eof);
            CHECK(strstr(buf, "\"denied\"") && strstr(buf, "10234") && !strstr(buf, "\"result\"") && eof,
                  "bcp: uid 10234 refused and closed (%.70s)", buf);
            close(fd);
        } else {
            CHECK(0, "bcp: second connect failed");
        }
        g_fake_uid = 2000;   /* adb shell */
        fd = bcp_unix();
        if (fd >= 0) {
            bcp_say(fd, "{\"id\":1,\"method\":\"system.time\"}\n");
            bcp_read(fd, buf, sizeof(buf), 1, &eof);
            CHECK(!strncmp(buf, "{\"id\":1,\"result\":", 17), "bcp: uid 2000 (adb shell) allowed");
            close(fd);
        }
        g_fake_uid = -1;
    }

    /* the network bridge (engine/bridge_net.c): on here because the script
     * sets debug.vibe.bridge_port in HARNESS_PROPS; the token is in private
     * storage, never under VIBE_ROOT (shared storage on a device) */
    CHECK(access(VIBE_ROOT "/data/bridge.json", F_OK) != 0, "network bridge: no token on shared storage");
    char *info = slurp(APP_PRIVATE_DIR "/bridge.json");
    CHECK(info && strstr(info, "\"bind\":\"127.0.0.1\""), "network bridge: loopback by default (%.60s)",
          info ? info : "(no bridge.json)");
    char token[80] = "";
    int port = 0;
    if (info) {
        const char *t = strstr(info, "\"token\":\"");
        const char *pp = strstr(info, "\"port\":");
        if (t) sscanf(t + 9, "%70[0-9a-f]", token);
        if (pp) port = atoi(pp + 7);
    }
    CHECK(info && port > 0 && strlen(token) == 64, "network bridge: bridge.json (port %d, 64-hex token)", port);
    free(info);
    if (port > 0) {
        char resp[4096];
        net_query(port, token, "{\"reqId\":\"n1\",\"provider\":\"system\",\"method\":\"time\"}", resp, sizeof(resp));
        CHECK(strncmp(resp, "HTTP/1.1 200", 12) == 0 && strstr(resp, "\"n1\"") && strstr(resp, "\"ok\":true"),
              "network bridge: POST /query answered (%.40s)", resp);
        net_query(port, "0000000000000000000000000000000000000000000000000000000000000000",
                  "{\"reqId\":\"n2\",\"provider\":\"system\",\"method\":\"time\"}", resp, sizeof(resp));
        CHECK(strncmp(resp, "HTTP/1.1 401", 12) == 0 && !strstr(resp, "\"n2\""),
              "network bridge: wrong token refused (%.24s)", resp);
        net_query(port, token, "{\"reqId\":\"n3\",\"provider\":\"system\",\"method\":\"time\",\"_reply\":\"../pwned.json\"}",
                  resp, sizeof(resp));
        CHECK(strstr(resp, "\"n3\"") && access(VIBE_ROOT "/pwned.json", F_OK) != 0,
              "network bridge: a client's _reply path is ignored");
        /* DNS rebinding: a page whose name now points here sends its name */
        setenv("HARNESS_HTTP_HOST", "evil.example:8765", 1);
        net_query(port, token, "{\"reqId\":\"n4\",\"provider\":\"system\",\"method\":\"time\"}", resp, sizeof(resp));
        unsetenv("HARNESS_HTTP_HOST");
        CHECK(strncmp(resp, "HTTP/1.1 403", 12) == 0 && !strstr(resp, "\"n4\""),
              "network bridge: a DNS Host is refused (%.24s)", resp);

        /* BCP on the same port: first byte '{', auth with the token first */
        char buf[8192];
        int eof = 0;
        int fd = bcp_tcp(port);
        if (fd >= 0) {
            bcp_say(fd, "{\"id\":1,\"method\":\"system.time\"}\n");
            bcp_read(fd, buf, sizeof(buf), 2, &eof);
            CHECK(strstr(buf, "\"denied\"") && !strstr(buf, "\"result\"") && eof,
                  "bcp tcp: no auth -> denied and closed (%.60s)", buf);
            close(fd);
        }
        fd = bcp_tcp(port);
        if (fd >= 0) {
            char line[256];
            /* pipelined: the request waits in the buffer for the auth answer */
            snprintf(line, sizeof(line), "{\"id\":0,\"method\":\"auth\",\"params\":{\"token\":\"%s\"}}\n"
                     "{\"id\":1,\"method\":\"system.time\"}\n", token);
            bcp_say(fd, line);
            bcp_read(fd, buf, sizeof(buf), 2, &eof);
            CHECK(strstr(buf, "{\"id\":0,\"result\":{}}") && strstr(buf, "{\"id\":1,\"result\":"),
                  "bcp tcp: auth + pipelined request answered (%.80s)", buf);
            /* loopback peer, loopback-only listener: terminal.run is allowed
             * (a bind=lan listener refuses it: engine/bcp.c run_request) */
            bcp_run(fd, 2, "{\"command\":\"echo tcp\"}", buf, sizeof(buf));
            CHECK(strstr(buf, "\"id\":2,\"result\":{\"exit\":0") && strstr(buf, "\"stdout\":\"tcp\\n\""),
                  "bcp tcp: terminal.run over authed loopback TCP (%.70s)", buf);
            close(fd);
        }
        fd = bcp_tcp(port);
        if (fd >= 0) {
            bcp_say(fd, "{\"id\":0,\"method\":\"auth\",\"params\":{\"token\":\"nope\"}}\n");
            bcp_read(fd, buf, sizeof(buf), 2, &eof);
            CHECK(strstr(buf, "\"denied\"") && eof, "bcp tcp: wrong token -> denied and closed");
            close(fd);
        }

        /* All 4 connection slots held by silent clients: the 5th gets a 503
         * from the listener thread in one non-blocking send, then close. */
        int hold[4];
        for (int i = 0; i < 4; i++) hold[i] = bcp_tcp(port);
        run_for(100);
        long long t0 = now_ms();
        fd = bcp_tcp(port);
        buf[0] = '\0';
        eof = 0;
        if (fd >= 0) {
            bcp_read(fd, buf, sizeof(buf), 100, &eof);
            close(fd);
        }
        long long took = now_ms() - t0;
        CHECK(strncmp(buf, "HTTP/1.1 503", 12) == 0 && strstr(buf, "too many connections") && eof && took < 2000,
              "network bridge: 5th connection -> 503 and closed in %lld ms (%.24s)", took, buf);
        for (int i = 0; i < 4; i++) if (hold[i] >= 0) close(hold[i]);
        run_for(300);
        net_query(port, token, "{\"reqId\":\"n5\",\"provider\":\"system\",\"method\":\"time\"}", resp, sizeof(resp));
        CHECK(strncmp(resp, "HTTP/1.1 200", 12) == 0 && strstr(resp, "\"n5\""),
              "network bridge: slots free again after the silent clients left (%.24s)", resp);
    }

    /* testbed.json -> PNG */
    char tbout[600];
    snprintf(tbout, sizeof(tbout), "%s/testbed-harness.png", VIBE_ROOT);
    unlink(tbout);
    char req[1024];
    /* HARNESS_TESTBED_SPEC renders another widget with the Android host's
     * capabilities (the Kindle-based host renders hide Android-only rows). */
    const char *tbspec = getenv("HARNESS_TESTBED_SPEC");
    /* A string value "spec" and an escaped quote ahead of the real key:
     * a strstr/strchr reader took the wrong value; JSON.parse does not. */
    snprintf(req, sizeof(req), "{\"label\":\"spec\",\"note\":\"say \\\"x\\\"\",\"x\":\"app.nonexistent@full()\","
             "\"spec\":\"%s\",\"output\":\"%s\"}",
             tbspec && *tbspec ? tbspec : "app.clock@full()", tbout);
    spit(VIBE_ROOT "/testbed.json", req);
    /* Up to 6 s: a 1084x2412 PNG under ASan takes longer than 1.2 s. */
    struct stat st;
    for (int i = 0; i < 20 && !(stat(tbout, &st) == 0 && st.st_size > 1000); i++) run_for(300);
    CHECK(stat(tbout, &st) == 0 && st.st_size > 1000, "testbed.json: wrote %s (%lld bytes)", tbout,
          stat(tbout, &st) == 0 ? (long long)st.st_size : -1LL);

    /* dev/testbed_runner@full with the env._tb* primitives: the drag+fling
     * timeline of scripts/test-gestures.sh against app.gesturetest@full, and
     * the same expected pages (one finger, one navigation). */
    const char *result = VIBE_ROOT "/data/testbed-run-result.json";
    unlink(result);
    char run[2048];
    snprintf(run, sizeof(run),
        "{\"spec\":\"app.gesturetest@full()\",\"clock\":{\"start\":1780000000000,\"dt\":50},"
        "\"events\":["
        "{\"t\":0,\"gesture\":1,\"drag\":[900,1200,700,1200]},"
        "{\"t\":50,\"gesture\":1,\"drag\":[900,1200,200,1200],\"dragEnd\":true},"
        "{\"t\":60,\"gesture\":1,\"swipe\":\"left\"},"
        "{\"t\":200,\"gesture\":2,\"swipe\":\"left\"},"
        "{\"t\":300,\"gesture\":3,\"swipe\":\"left\"},"
        "{\"t\":400,\"gesture\":4,\"tap\":\"_page_next\"}],"
        "\"resultKeys\":[\"_gesturetest\"],\"output\":\"%s/testbed-gesture-{n}.png\"}", VIBE_ROOT);
    spit(VIBE_ROOT "/testbed-run.json", run);
    spit(VIBE_ROOT "/testbed.json", "{\"spec\":\"app.testbed_runner@full()\"}");
    char *res = NULL;
    for (int i = 0; i < 100 && !res; i++) {
        run_for(30);
        res = slurp(result);
    }
    /* "steps": [ "start:0", ... ] -> start:0,drag:1,... */
    char steps[256] = "";
    const char *sp = res ? strstr(res, "\"steps\"") : NULL;
    sp = sp ? strchr(sp, '[') : NULL;
    for (size_t n = 0; sp && *++sp && *sp != ']' && n + 1 < sizeof(steps); ) {
        if (*sp == '"' || *sp == ' ' || *sp == '\n') continue;
        steps[n++] = *sp;
        steps[n] = '\0';
    }
    CHECK(!strcmp(steps, "start:0,drag:1,helper:1,helper:2,helper:3,helper:0"),
          "testbed runner: gesture steps %s", res ? (steps[0] ? steps : res) : "(no result)");
    snprintf(tbout, sizeof(tbout), "%s/testbed-gesture-6.png", VIBE_ROOT);
    CHECK(stat(tbout, &st) == 0 && st.st_size > 1000, "testbed runner: _tbSavePng wrote 7 frames");
    free(res);

    /* go one deep again, then hot reload (any .js) and a .so swap keep it */
    if (opened) tap(open_x, open_y);
    int deep = route_depth(top, sizeof(top));
    char deep_top[256];
    snprintf(deep_top, sizeof(deep_top), "%s", top);
    snprintf(g_fake_change, sizeof(g_fake_change), "%s/lib/_stdlib.js", PLATFORM_DIR);
    int p0 = g_win.presents;
    run_for(800);
    int dr = route_depth(top, sizeof(top));
    CHECK(dr == deep && !strcmp(top, deep_top) && g_win.presents > p0,
          "hot reload: route kept (%d %s) and repainted", dr, top);

    api->shutdown(&g_app, 1);
    CHECK(g_app.userData == block, ".so swap: block kept across shutdown(preserve)");
    api->startup(&g_app, 1);
    p0 = g_win.presents;
    run_for(800);
    int ds = route_depth(top, sizeof(top));
    CHECK(g_app.userData == block && ds == deep && !strcmp(top, deep_top) && g_win.presents > p0,
          ".so swap: same block, route kept (%d %s), repainted", ds, top);
    save_window("03-after-swap.png");

    /* Home / screen-off and back: PAUSE emits __bus app_pause (camera
     * sessions release the sensor), RESUME emits app_resume and repaints so
     * the widget can re-acquire it. */
    api->handle_cmd(&g_app, APP_CMD_PAUSE);
    run_for(100);
    p0 = g_win.presents;
    api->handle_cmd(&g_app, APP_CMD_RESUME);
    run_for(300);
    int dp = route_depth(top, sizeof(top));
    CHECK(g_win.presents > p0 && dp == deep, "PAUSE/RESUME: route kept (%d %s), repainted on resume", dp, top);

    /* window loss and return */
    api->handle_cmd(&g_app, APP_CMD_TERM_WINDOW);
    p0 = g_win.presents;
    run_for(200);
    CHECK(g_win.presents == p0, "TERM_WINDOW: no presents without a window");
    api->handle_cmd(&g_app, APP_CMD_INIT_WINDOW);
    run_for(300);
    CHECK(g_win.presents > p0, "INIT_WINDOW again: repainted");

    check_build_and_tabs();

    fprintf(g_out, "info  http requests made (answered offline): %d; keyboard show calls: %d\n",
            g_net_requests, g_kbd_shown);

    /* onNewIntent arrives on the UI thread while the glue thread shuts the
     * engine down and frees the block (ASan reports a use after free). */
    pthread_t intent_thread;
    atomic_store(&g_intent_stop, 0);
    int intent_up = pthread_create(&intent_thread, NULL, intent_spam, NULL) == 0;
    while (intent_up && atomic_load(&g_intent_calls) < 50) usleep(1000);
    api->handle_cmd(&g_app, APP_CMD_DESTROY);
    api->shutdown(&g_app, 0);
    CHECK(g_app.userData == NULL, "exit: block freed");
    if (intent_up) {
        int before = atomic_load(&g_intent_calls);
        while (atomic_load(&g_intent_calls) < before + 50) usleep(1000);
        atomic_store(&g_intent_stop, 1);
        pthread_join(intent_thread, NULL);
    }
    CHECK(intent_up, "exit: onNewIntent racing shutdown (%d calls) did not touch the freed block",
          atomic_load(&g_intent_calls));

    fprintf(g_out, "%d passed, %d failed\n", g_pass, g_fail);
    free(g_win.px);
    return g_fail ? 1 : 0;
}
