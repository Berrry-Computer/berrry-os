/* hosts/kindle/kindle.c -- the Kindle (and macOS host-smoke) host.
 *
 * Everything here is mechanism specific to a jailbroken Kindle running Linux:
 * /dev/fb0 mapping, the EPDC ioctl and eips panel refresh, evdev touch input,
 * forkpty shells, the curl child behind env.http, the sysfs battery, inotify
 * hot reload, and the command-line main(). The same file builds for macOS as
 * berrry-js-runner-host, where fb0/evdev/inotify compile out and the engine
 * draws into a RAM buffer (render-app-host.sh). The widget engine itself is
 * the engine/ sources; the seam between them is engine/berrry_host.h. */
#include "engine.h"
#include <pthread.h>

#ifdef __linux__
#include <linux/fb.h>
#include <linux/input.h>
#include <pty.h>
#include <sys/inotify.h>
#elif defined(__APPLE__)
#include <util.h>
#endif

#if (defined(__linux__) || defined(__APPLE__)) && !defined(BERRRY_RUNNER_LIBRARY)
#define BERRRY_HAVE_PTY 1
#include "posix_run.h"   /* terminal.run's fork/exec (BerrryHost.run_command) */
#include "../pty_posix.h" /* forkpty terminals, shared with the Mac host */
#else
#define BERRRY_HAVE_PTY 0
#endif

/* BERRRY_RUNNER_LIBRARY: the scripted runner as a function inside another
 * host's process (the iOS vibe-testbed command, hosts/ios/CommandTestbed.m),
 * entered through berrry_runner_library_main() below instead of main(). It
 * runs on the caller's thread with this table as that thread's host
 * (berrry_engine_set_thread_host), writes to the streams it is handed, and
 * an exit() in option parsing returns from the call instead of ending the
 * app. One run at a time (the file's globals); the caller serializes. */
#ifdef BERRRY_RUNNER_LIBRARY
#include <setjmp.h>
static FILE *g_lib_out, *g_lib_err;
static jmp_buf g_lib_exit;
static int g_lib_exit_status;
static int (*g_lib_cancelled)(void);
__attribute__((noreturn)) static void lib_exit(int status) {
    g_lib_exit_status = status;
    longjmp(g_lib_exit, 1);
}
#undef stdout
#undef stderr
#define stdout g_lib_out
#define stderr g_lib_err
#define printf(...) fprintf(g_lib_out, __VA_ARGS__)
#define exit(status) lib_exit(status)
#endif

/* EPDC update, issued straight to /dev/fb0 instead of shelling out to eips.
 *
 * Writing the mmap is invisible on e-ink: the pixels only move when the panel
 * controller runs a waveform over a region. eips does that for us, but it costs
 * a fork+exec per frame (~10ms measured on a PW5).
 *
 * This device's framebuffer driver is hwtcon_v2 (MediaTek, MT8110 Bellatrix),
 * not the i.MX mxcfb everyone writes about. The layout below is FBInk's
 * mxcfb_update_data_mtk from eink/mtk-kindle.h; it is confirmed against the
 * device's own /usr/sbin/eips, which issues _IOW('F', 0x2E, 96) -- and the
 * struct is exactly 96 bytes.
 *
 * DANGER, and the reason this is opt-in behind --refresh ioctl rather than the
 * default: the first attempt to use it took the PW5 off the network mid-test
 * and the USB gadget did not come back, i.e. it very likely wedged or rebooted
 * the device. A size mismatch would have failed closed with ENOTTY, but a
 * correctly-sized struct is genuinely executed by the driver, so any wrong
 * field is a live call into the display controller. Do not enable this without
 * a way to power-cycle the device, and do not make it the default until an
 * update actually lands on the panel and the device survives it.
 */
struct berrry_epdc_rect {
    uint32_t top;
    uint32_t left;
    uint32_t width;
    uint32_t height;
};

struct berrry_epdc_alt_data {
    uint32_t phys_addr;
    uint32_t width;
    uint32_t height;
    struct berrry_epdc_rect alt_update_region;
};

struct berrry_epdc_swipe_data {
    uint32_t direction;
    uint32_t steps;
};

struct berrry_epdc_update_mtk {
    struct berrry_epdc_rect update_region;
    uint32_t waveform_mode;
    uint32_t update_mode;
    uint32_t update_marker;
    int temp;
    unsigned int flags;
    int dither_mode;
    int quant_bit;
    struct berrry_epdc_alt_data alt_buffer_data;
    struct berrry_epdc_swipe_data swipe_data;
    uint32_t hist_bw_waveform_mode;
    uint32_t hist_gray_waveform_mode;
    uint32_t ts_pxp;
    uint32_t ts_epdc;
};

#define BERRRY_EPDC_SEND_MTK _IOW('F', 0x2E, struct berrry_epdc_update_mtk)

/* MTK_WAVEFORM_MODE_*, fastest to cleanest. A2 is 2-level and ghosts, so it
 * suits a cursor or a pressed button; GC16 is the full 16-grey pass used for
 * photos and to periodically clear the ghosting A2 leaves behind. */
#define BERRRY_WAVEFORM_DU 1
#define BERRRY_WAVEFORM_GC16 2
#define BERRRY_WAVEFORM_A2 6
#define BERRRY_UPDATE_PARTIAL 0
#define BERRRY_UPDATE_FULL 1
#define BERRRY_TEMP_USE_AMBIENT 0x1000

#define BERRRY_EPDC_UNKNOWN 0
#define BERRRY_EPDC_MTK 2
#define BERRRY_EPDC_NONE -1

static void request_stop_signal(int signo);
static int read_sysfs_int(const char *path, int *out);
static int read_battery_percent(void);
static char *find_status_marker(char *buf, size_t len);
static char *js_object_opt_string(JSContext *ctx, JSValueConst obj, const char *name);
static const char *resolve_curl(void);
static void http_req_reset(HttpReq *req);
static void http_req_free(JSContext *ctx, HttpReq *req);
static void http_free_all(JSContext *ctx, Runner *r);
static void http_dispatch(JSContext *ctx, Runner *r, HttpReq *req, int exit_code, const char *fail);
static int http_pump(JSContext *ctx, Runner *r);
static JSValue kindle_http(JSContext *ctx, int argc, JSValueConst *argv);
static int epdc_send_update(Runner *r, int x0, int y0, int x1, int y1, int full);
static int reap_refresh_child(Runner *r, int block);
static int eips_refresh(Runner *r, int full);
static void refresh_display(Runner *r);
static void flush_refresh_display(Runner *r);
static void hot_reload_watch_close(Runner *r);
static int hot_reload_watch_arm(Runner *r, const Options *opts);
static int hot_reload_drain_events(Runner *r);
static int hot_reload_uses_inotify(const Runner *r);
static void init_hot_reload_watch(Runner *r, const Options *opts);
static int maybe_hot_reload_js(JSRuntime **rtp, JSContext **ctxp, Runner *r,
                               JSValue *modp, JSValue *ctx_objp, JSValue *env_objp,
                               const Options *opts, char **active_state_pathp,
                               char **active_specp, char **active_widget_pathp,
                               RouteStack *route_stack, int *reloadedp);
static void usage(const char *argv0);
static int parse_drag_arg(const char *s, int *start_x, int *start_y, int *end_x, int *end_y);
static Options parse_options(int argc, char **argv);
static BerrryHost kindle_host;   /* defined with its hooks at the bottom */
static int kindle_on_main_thread(void);
static int kindle_js_interrupt(void);

/* A child forked from the JS thread inherits its mask, where interactive mode
 * blocks SIGTERM/SIGINT (main takes them): a shell would ignore Ctrl-C and a
 * curl the service stop. Call first thing in every fork child. */
static void child_reset_signals(void) {
    sigset_t none;
    sigemptyset(&none);
    sigprocmask(SIG_SETMASK, &none, NULL);
}

/* Service stop is SIGTERM. Keep the handler async-signal-safe and let the
 * interactive loop unwind through its normal persistence/cleanup path. */
static volatile sig_atomic_t g_stop_requested = 0;

static void request_stop_signal(int signo) {
    (void)signo;
    g_stop_requested = 1;
}

/* ---- battery (sysfs power_supply, like Android's BatteryManager) ---- */

/* sysfs attributes report a bogus size, so read(2) directly instead of
 * going through read_file()'s fseek/ftell path. */
static int read_sysfs_int(const char *path, int *out) {
    int fd = open(path, O_RDONLY);
    if (fd < 0) {
        return 0;
    }
    char buf[32];
    ssize_t n = read(fd, buf, sizeof(buf) - 1);
    close(fd);
    if (n <= 0) {
        return 0;
    }
    buf[n] = '\0';
    char *end = NULL;
    long v = strtol(buf, &end, 10);
    if (end == buf) {
        return 0;
    }
    if (out) *out = (int)v;
    return 1;
}

static int read_battery_percent(void) {
    DIR *d = opendir("/sys/class/power_supply");
    if (!d) {
        return -1;  /* unknown: widgets show N/A rather than a made-up 100 */
    }
    int percent = -1;
    struct dirent *ent;
    while ((ent = readdir(d)) != NULL && percent < 0) {
        if (ent->d_name[0] == '.') continue;
        /* Skip AC/USB/wireless supplies — only a battery has a real capacity. */
        char type_path[512];
        snprintf(type_path, sizeof(type_path), "/sys/class/power_supply/%s/type", ent->d_name);
        int fd = open(type_path, O_RDONLY);
        if (fd >= 0) {
            char type[32];
            ssize_t tn = read(fd, type, sizeof(type) - 1);
            close(fd);
            if (tn > 0) {
                type[tn] = '\0';
                if (strncasecmp(type, "Battery", 7) != 0) {
                    continue;
                }
            }
        }
        char path[512];
        snprintf(path, sizeof(path), "/sys/class/power_supply/%s/capacity", ent->d_name);
        int v = 0;
        if (read_sysfs_int(path, &v) && v >= 0 && v <= 100) {
            percent = v;
        }
    }
    closedir(d);
    return percent;
}

/* ---- env.http (async, backed by the device's curl binary) ---- */

#define HTTP_STATUS_MARKER "\n__BERRRY_HTTP_STATUS__"
#define HTTP_MAX_BODY (8 * 1024 * 1024)

/* Last occurrence of the status marker curl appends via -w. */
static char *find_status_marker(char *buf, size_t len) {
    size_t mlen = strlen(HTTP_STATUS_MARKER);
    if (!buf || len < mlen) return NULL;
    for (size_t i = len - mlen + 1; i-- > 0;) {
        if (memcmp(buf + i, HTTP_STATUS_MARKER, mlen) == 0) {
            return buf + i;
        }
    }
    return NULL;
}

/* Like js_object_string_prop, but only for real strings: a missing property
 * would otherwise stringify to "undefined" and end up on the curl command line. */
static char *js_object_opt_string(JSContext *ctx, JSValueConst obj, const char *name) {
    JSValue v = JS_GetPropertyStr(ctx, obj, name);
    char *out = NULL;
    if (JS_IsString(v)) {
        const char *s = JS_ToCString(ctx, v);
        if (s && *s) {
            out = xstrdup(s);
        }
        if (s) JS_FreeCString(ctx, s);
    }
    JS_FreeValue(ctx, v);
    return out;
}

static const char *resolve_curl(void) {
    static const char *cached = NULL;
    if (cached) return cached;
    static const char *candidates[] = {
        "/usr/bin/curl",
        "/mnt/us/extensions/berrry-os/bin/curl",
        "/data/data/com.vibe.os/files/usr/bin/curl",  /* on-device vibe-testbed */
        "/usr/local/bin/curl",
        NULL
    };
    for (int i = 0; candidates[i]; i++) {
        if (access(candidates[i], X_OK) == 0) {
            cached = candidates[i];
            return cached;
        }
    }
    cached = "curl";
    return cached;
}

static void http_req_reset(HttpReq *req) {
    if (!req) return;
    if (req->fd >= 0) close(req->fd);
    free(req->buf);
    free(req->url);
    req->fd = -1;
    req->pid = -1;
    req->buf = NULL;
    req->url = NULL;
    req->len = 0;
    req->cap = 0;
    req->active = 0;
}

static void http_req_free(JSContext *ctx, HttpReq *req) {
    if (!req) return;
    if (ctx && !JS_IsUndefined(req->callback)) {
        JS_FreeValue(ctx, req->callback);
    }
    req->callback = JS_UNDEFINED;
    http_req_reset(req);
}

static void http_free_all(JSContext *ctx, Runner *r) {
    if (!r) return;
    for (int i = 0; i < MAX_HTTP_REQS; i++) {
        HttpReq *req = &r->http_reqs[i];
        if (req->pid > 0) {
            kill(req->pid, SIGKILL);
            waitpid(req->pid, NULL, 0);
        }
        http_req_free(ctx, req);
    }
}

/* Deliver {status, body, json, error} to the widget callback. fail: the
 * request was abandoned (too large, out of memory): status 0, empty body,
 * error = fail. */
static void http_dispatch(JSContext *ctx, Runner *r, HttpReq *req, int exit_code, const char *fail) {
    if (fail) {
        req->len = 0;
    }
    JSValue resp = JS_NewObject(ctx);
    int status = 0;
    const char *body = req->buf ? req->buf : "";
    size_t body_len = req->len;

    char *marker = find_status_marker(req->buf, req->len);
    if (marker) {
        status = atoi(marker + strlen(HTTP_STATUS_MARKER));
        body_len = (size_t)(marker - req->buf);
        /* JS_ParseJSON needs the slice NUL-terminated; the buffer is ours and
         * the marker tail is no longer needed. */
        *marker = '\0';
    }

    JS_SetPropertyStr(ctx, resp, "status", JS_NewInt32(ctx, status));
    JS_SetPropertyStr(ctx, resp, "body", req->binary ? JS_NewString(ctx, "") : JS_NewStringLen(ctx, body, body_len));
    if (req->binary) {
        JS_SetPropertyStr(ctx, resp, "bytes", js_new_uint8array(ctx, body, body_len));
    }
    if (fail) {
        JS_SetPropertyStr(ctx, resp, "error", JS_NewString(ctx, fail));
    } else if (exit_code != 0 && status == 0) {
        char err[128];
        snprintf(err, sizeof(err), "curl exit %d", exit_code);
        JS_SetPropertyStr(ctx, resp, "error", JS_NewString(ctx, err));
    } else {
        JS_SetPropertyStr(ctx, resp, "error", JS_NULL);
    }

    JSValue json = req->binary ? JS_NULL : JS_ParseJSON(ctx, body, body_len, "<http>");
    if (JS_IsException(json)) {
        JS_FreeValue(ctx, JS_GetException(ctx));
        json = JS_NULL;
    }
    JS_SetPropertyStr(ctx, resp, "json", json);

    if (!JS_IsUndefined(req->callback) && JS_IsFunction(ctx, req->callback)) {
        JSValue ret = JS_Call(ctx, req->callback, JS_UNDEFINED, 1, (JSValueConst *)&resp);
        if (JS_IsException(ret)) {
            dump_exception(ctx);
        }
        JS_FreeValue(ctx, ret);
    }
    JS_FreeValue(ctx, resp);
    printf("http_done status=%d bytes=%d url=%s\n", status, (int)body_len,
           req->url ? req->url : "(none)");
    fflush(stdout);
    r->pending_render = 1;
}

/* Read whatever is ready; dispatch finished requests. Returns completions. */
static int http_pump(JSContext *ctx, Runner *r) {
    if (!r || r->http_active == 0) {
        return 0;
    }
    int completed = 0;
    for (int i = 0; i < MAX_HTTP_REQS; i++) {
        HttpReq *req = &r->http_reqs[i];
        if (!req->active) continue;
        for (;;) {
            const char *fail = NULL;
            if (req->len + 4096 > req->cap) {
                size_t next = req->cap ? req->cap * 2 : 8192;
                if (next > HTTP_MAX_BODY) next = HTTP_MAX_BODY;
                char *grown = NULL;
                if (next <= req->len) {
                    fail = "response too large";
                } else if (!(grown = (char *)realloc(req->buf, next + 1))) {
                    fail = "out of memory";
                } else {
                    req->buf = grown;
                    req->cap = next;
                }
            }
            if (fail) {
                /* Give up on it: a slot left active here would never
                 * complete (nothing more is read), so the curl child would
                 * linger and the slot would be lost for good. */
                if (req->pid > 0) {
                    kill(req->pid, SIGKILL);
                    waitpid(req->pid, NULL, 0);
                }
                req->pid = -1;
                fprintf(stderr, "http: %s (%zu bytes), dropping %s\n", fail, req->len,
                        req->url ? req->url : "(none)");
                http_dispatch(ctx, r, req, -1, fail);
                http_req_free(ctx, req);
                r->http_active--;
                completed++;
                break;
            }
            ssize_t n = read(req->fd, req->buf + req->len, req->cap - req->len);
            if (n > 0) {
                req->len += (size_t)n;
                req->buf[req->len] = '\0';
                continue;
            }
            if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
                break;
            }
            /* EOF or error: the child is done. */
            int stat_loc = 0;
            int exit_code = 0;
            if (req->pid > 0 && waitpid(req->pid, &stat_loc, 0) == req->pid) {
                exit_code = WIFEXITED(stat_loc) ? WEXITSTATUS(stat_loc) : -1;
            }
            req->pid = -1;
            http_dispatch(ctx, r, req, exit_code, NULL);
            http_req_free(ctx, req);
            r->http_active--;
            completed++;
            break;
        }
    }
    return completed;
}
/* BerrryHost.http: spawn curl, poll its stdout from the main loop (http_pump). */
static JSValue kindle_http(JSContext *ctx, int argc, JSValueConst *argv) {
    Runner *r = runner(ctx);
    if (!r || argc < 1) {
        return JS_UNDEFINED;
    }
    const char *url = JS_ToCString(ctx, argv[0]);
    if (!url || !*url) {
        if (url) JS_FreeCString(ctx, url);
        return JS_UNDEFINED;
    }

    HttpReq *req = NULL;
    for (int i = 0; i < MAX_HTTP_REQS; i++) {
        if (!r->http_reqs[i].active) {
            req = &r->http_reqs[i];
            break;
        }
    }
    if (!req) {
        fprintf(stderr, "http: too many in-flight requests, dropping %s\n", url);
        JS_FreeCString(ctx, url);
        return JS_UNDEFINED;
    }

    char *method = NULL;
    char *body = NULL;
    char *headers[HTTP_MAX_HEADERS];
    int header_count = 0;
    /* A function in slot 1 is the callback, not options — and a missing
     * property must stay NULL, never the string "undefined". */
    if (argc >= 2 && JS_IsObject(argv[1]) && !JS_IsFunction(ctx, argv[1])) {
        method = js_object_opt_string(ctx, argv[1], "method");
        body = js_object_opt_string(ctx, argv[1], "body");
        JSValue h = JS_GetPropertyStr(ctx, argv[1], "headers");
        if (JS_IsObject(h)) {
            JSPropertyEnum *props = NULL;
            uint32_t count = 0;
            if (JS_GetOwnPropertyNames(ctx, &props, &count, h, JS_GPN_STRING_MASK) == 0) {
                for (uint32_t i = 0; i < count && header_count < HTTP_MAX_HEADERS; i++) {
                    const char *key = JS_AtomToCString(ctx, props[i].atom);
                    JSValue v = JS_GetProperty(ctx, h, props[i].atom);
                    const char *val = JS_ToCString(ctx, v);
                    if (key && val) {
                        size_t n = strlen(key) + strlen(val) + 3;
                        char *line = (char *)malloc(n);
                        if (line) {
                            snprintf(line, n, "%s: %s", key, val);
                            headers[header_count++] = line;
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
    }

    JSValue callback = JS_UNDEFINED;
    int cb_idx = (argc >= 3) ? 2 : 1;
    if (cb_idx < argc && JS_IsFunction(ctx, argv[cb_idx])) {
        callback = JS_DupValue(ctx, argv[cb_idx]);
    }

    const char *argvv[24 + HTTP_MAX_HEADERS * 2];
    int n = 0;
    argvv[n++] = resolve_curl();
    argvv[n++] = "-s";
    argvv[n++] = "-S";
    argvv[n++] = "-L";
    /* js_env_http already refused anything but http(s); this also holds a
     * redirect to file:// / gopher:// etc. to http(s). */
    argvv[n++] = "--proto";
    argvv[n++] = "=http,https";
    argvv[n++] = "--proto-redir";
    argvv[n++] = "=http,https";
    argvv[n++] = "--max-time";
    argvv[n++] = "30";
    argvv[n++] = "-w";
    argvv[n++] = HTTP_STATUS_MARKER "%{http_code}";
    int binary = js_http_opts_binary(ctx, argc, argv);
    if (binary) {
        /* Tile servers send gzip; let curl inflate it. */
        argvv[n++] = "--compressed";
    }
    if (method && *method) {
        argvv[n++] = "-X";
        argvv[n++] = method;
    }
    for (int i = 0; i < header_count; i++) {
        argvv[n++] = "-H";
        argvv[n++] = headers[i];
    }
    if (body) {
        /* The body goes in on stdin, never on the argv: as an argument, a
         * body starting with '@' would make curl upload a local file. */
        argvv[n++] = "--data-binary";
        argvv[n++] = "@-";
    }
    /* --url: the URL can never be read as an option. */
    argvv[n++] = "--url";
    argvv[n++] = url;
    argvv[n] = NULL;

    int pipefd[2];
    if (pipe(pipefd) != 0) {
        goto fail;
    }
    pid_t pid = fork();
    if (pid < 0) {
        close(pipefd[0]);
        close(pipefd[1]);
        goto fail;
    }
    if (pid == 0) {
        child_reset_signals();
        dup2(pipefd[1], STDOUT_FILENO);
        close(pipefd[0]);
        close(pipefd[1]);
        int devnull = open("/dev/null", O_WRONLY);
        if (devnull >= 0) {
            dup2(devnull, STDERR_FILENO);
            close(devnull);
        }
        /* stdin: the body (for --data-binary @-), else /dev/null. A
         * grandchild writes it so neither the UI nor curl's own exec waits
         * on a full pipe; curl reads @- to EOF before connecting. */
        int in_fd = -1;
        int bodyfd[2];
        if (body && pipe(bodyfd) == 0) {
            pid_t w = fork();
            if (w == 0) {
                close(bodyfd[0]);
                signal(SIGPIPE, SIG_IGN);
                size_t left = strlen(body);
                const char *p = body;
                while (left > 0) {
                    ssize_t k = write(bodyfd[1], p, left);
                    if (k < 0 && errno == EINTR) continue;
                    if (k <= 0) break;
                    p += k;
                    left -= (size_t)k;
                }
                _exit(0);
            }
            close(bodyfd[1]);
            if (w > 0) in_fd = bodyfd[0];
            else close(bodyfd[0]);
        }
        if (in_fd < 0) in_fd = open("/dev/null", O_RDONLY);
        if (in_fd >= 0) {
            dup2(in_fd, STDIN_FILENO);
            if (in_fd != STDIN_FILENO) close(in_fd);
        }
        execv(argvv[0], (char *const *)argvv);
        execvp("curl", (char *const *)argvv);
        _exit(127);
    }

    close(pipefd[1]);
    fcntl(pipefd[0], F_SETFL, fcntl(pipefd[0], F_GETFL, 0) | O_NONBLOCK);
    req->active = 1;
    req->fd = pipefd[0];
    req->pid = pid;
    req->buf = NULL;
    req->len = 0;
    req->cap = 0;
    req->callback = callback;
    req->binary = binary;
    req->url = xstrdup(url);
    r->http_active++;
    printf("http_start pid=%d url=%s\n", (int)pid, url);
    fflush(stdout);

    for (int i = 0; i < header_count; i++) free(headers[i]);
    free(method);
    free(body);
    JS_FreeCString(ctx, url);
    return JS_UNDEFINED;

fail:
    for (int i = 0; i < header_count; i++) free(headers[i]);
    free(method);
    free(body);
    if (!JS_IsUndefined(callback)) JS_FreeValue(ctx, callback);
    JS_FreeCString(ctx, url);
    return JS_UNDEFINED;
}

/* Ask the EPDC to push one region. Returns 0 when the driver accepted it.
 * Probes the i.MX layout then the MTK one, remembers which answered, and
 * reports BERRRY_EPDC_NONE if neither does so we stop trying. */
static int epdc_send_update(Runner *r, int x0, int y0, int x1, int y1, int full) {
#ifdef __linux__
    if (r->epdc_kind == BERRRY_EPDC_NONE || r->fd < 0) {
        return -1;
    }

    struct berrry_epdc_rect region;
    region.left = (uint32_t)x0;
    region.top = (uint32_t)y0;
    region.width = (uint32_t)(x1 - x0);
    region.height = (uint32_t)(y1 - y0);

    /* A2 ghosts, so reserve it for small touch-ups and let anything large --
     * or a periodic cleanup pass -- go through the full 16-grey waveform. */
    long area = (long)region.width * (long)region.height;
    long screen = (long)r->width * (long)r->height;
    uint32_t waveform = BERRRY_WAVEFORM_GC16;
    uint32_t update_mode = BERRRY_UPDATE_FULL;
    if (!full) {
        update_mode = BERRRY_UPDATE_PARTIAL;
        waveform = area * 8 < screen ? BERRRY_WAVEFORM_A2 : BERRRY_WAVEFORM_DU;
    }

    r->epdc_marker++;
    if (r->epdc_marker == 0) r->epdc_marker = 1;

    struct berrry_epdc_update_mtk up;
    memset(&up, 0, sizeof(up));
    up.update_region = region;
    up.waveform_mode = waveform;
    up.update_mode = update_mode;
    up.update_marker = r->epdc_marker;
    up.temp = BERRRY_TEMP_USE_AMBIENT;
    /* eips sets these two on every update; the driver reads them for its
     * histogram analysis, so mirror what the vendor tool does. */
    up.hist_bw_waveform_mode = BERRRY_WAVEFORM_DU;
    up.hist_gray_waveform_mode = BERRRY_WAVEFORM_GC16;
    if (ioctl(r->fd, BERRRY_EPDC_SEND_MTK, &up) == 0) {
        r->epdc_kind = BERRRY_EPDC_MTK;
        return 0;
    }

    r->epdc_kind = BERRRY_EPDC_NONE;
    printf("epdc probe failed (errno=%d); falling back to eips\n", errno);
    fflush(stdout);
    return -1;
#else
    (void)r; (void)x0; (void)y0; (void)x1; (void)y1; (void)full;
    return -1;
#endif
}

/* Reap the one asynchronous eips worker. A successful reap only means eips has
 * finished its panel request; pixels rendered since that request remain in the
 * dirty accumulator and are submitted separately by refresh_display(). */
static int reap_refresh_child(Runner *r, int block) {
#ifdef __linux__
    if (!r || r->refresh_pid <= 0) return 1;
    int status = 0;
    pid_t got;
    do {
        got = waitpid(r->refresh_pid, &status, block ? 0 : WNOHANG);
    } while (got < 0 && errno == EINTR);
    if (got == 0) return 0;
    if (got == r->refresh_pid || (got < 0 && errno == ECHILD)) {
        if (r->report_dirty) {
            int ok = got == r->refresh_pid && WIFEXITED(status) && WEXITSTATUS(status) == 0;
            printf("refresh_complete pid=%ld ok=%d elapsed_ms=%lld pending=%d\n",
                   (long)r->refresh_pid, ok ? 1 : 0,
                   monotonic_ms() - r->refresh_started_ms, r->dirty_any ? 1 : 0);
            fflush(stdout);
        }
        r->refresh_pid = -1;
        r->refresh_started_ms = 0;
        return 1;
    }
#else
    (void)r;
    (void)block;
#endif
    return 1;
}

/* eips, without a shell in the way. system() forks /bin/sh only to exec one
 * binary, and that doubles the per-frame process cost on a slow SoC. In live
 * mode the parent returns immediately and the scheduler reaps this child. */
static int eips_refresh(Runner *r, int full) {
#ifdef __linux__
    pid_t pid = fork();
    if (pid < 0) {
        return -1;
    }
    if (pid == 0) {
        child_reset_signals();
        int devnull = open("/dev/null", O_WRONLY);
        if (devnull >= 0) {
            dup2(devnull, STDOUT_FILENO);
            dup2(devnull, STDERR_FILENO);
            if (devnull > STDERR_FILENO) close(devnull);
        }
        if (full) {
            execl("/usr/sbin/eips", "eips", "-f", "", (char *)NULL);
            execlp("eips", "eips", "-f", "", (char *)NULL);
        } else {
            execl("/usr/sbin/eips", "eips", "", (char *)NULL);
            execlp("eips", "eips", "", (char *)NULL);
        }
        _exit(127);
    }
    if (r->refresh_async) {
        r->refresh_pid = pid;
        r->refresh_started_ms = monotonic_ms();
        return 0;
    }
    int status = 0;
    while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {
        /* retry */
    }
#else
    (void)r;
    (void)full;
#endif
    return 0;
}

static void refresh_display(Runner *r) {
    if (r->refresh_mode == REFRESH_NONE) {
        return;
    }

    if (r->refresh_async && r->refresh_pid > 0) {
        (void)reap_refresh_child(r, 0);
    }

    if (!r->drew_anything && !r->dirty_any) {
        return;
    }
    r->drew_anything = 0;
    long long t_diff0 = r->report_dirty ? monotonic_ms() : 0;
    diff_shadow(r);
    long long t_diff = r->report_dirty ? monotonic_ms() : 0;

    /* Nothing moved -- an e-ink update here would be a visible flash for no
     * reason, which is exactly what made idle repaints look expensive. */
    if (!r->dirty_any) {
        return;
    }

    /* Keep rendering into r->base while the panel worker owns the mapped
     * framebuffer. dirty_tiles is deliberately sticky here: every newer frame
     * merges into one pending update, and no historical pixel snapshot queues. */
    if (r->refresh_async && r->refresh_pid > 0) {
        if (r->report_dirty) {
            printf("refresh_pending in_flight=%ld\n", (long)r->refresh_pid);
            fflush(stdout);
        }
        return;
    }

    r->refresh_count++;
    int full = 0;
    if (r->refresh_mode == REFRESH_FULL) {
        full = 1;
    } else if (r->full_refresh_first && r->refresh_count == 1) {
        full = 1;
    } else if (r->full_refresh_every > 0 && r->refresh_count % r->full_refresh_every == 0) {
        full = 1;
    }

    DirtyRect regions[MAX_DIRTY_RECTS];
    int count = dirty_regions(r, regions, MAX_DIRTY_RECTS);
    if (count == 0) {
        clear_dirty(r);
        return;
    }
    if (full) {
        count = 1;
        regions[0].x0 = 0;
        regions[0].y0 = 0;
        regions[0].x1 = r->width;
        regions[0].y1 = r->height;
    }
    if (r->report_dirty) {
        long screen = (long)r->width * (long)r->height;
        long total = 0;
        for (int i = 0; i < count; i++) total += dirty_area(&regions[i]);
        printf("refresh_regions n=%d pct=%ld full=%d", count, screen ? (total * 100 / screen) : 0, full);
        for (int i = 0; i < count; i++) {
            printf(" [%d,%d %dx%d]", regions[i].x0, regions[i].y0,
                   regions[i].x1 - regions[i].x0, regions[i].y1 - regions[i].y0);
        }
        printf("\n");
        if (r->report_dirty > 1) {
            for (int ty = 0; ty < r->dirty_tiles_y; ty++) {
                int lo = -1, hi = -1;
                for (int tx = 0; tx < r->dirty_tiles_x; tx++) {
                    if (!r->dirty_tiles[ty][tx]) continue;
                    if (lo < 0) lo = tx;
                    hi = tx;
                }
                if (lo >= 0) printf("  dirty_row y=%d px=%d..%d\n", ty * DIRTY_TILE,
                                    lo * DIRTY_TILE, (hi + 1) * DIRTY_TILE);
            }
        }
        fflush(stdout);
    }
    clear_dirty(r);
    long long t_sync0 = r->report_dirty ? monotonic_ms() : 0;
    sync_shadow(r, regions, count);
    long long t_sync = r->report_dirty ? monotonic_ms() : 0;

    if (!r->has_fb) {
        return;   /* host build: measurement only, no panel to push to */
    }

    if (r->fb_map) msync(r->fb_map, r->map_len, MS_ASYNC);
    if (r->report_dirty) {
        printf("  refresh_phase diff_ms=%lld sync_ms=%lld msync_ms=%lld\n",
               t_diff - t_diff0, t_sync - t_sync0, monotonic_ms() - t_sync);
        fflush(stdout);
    }

    if (r->refresh_mode == REFRESH_IOCTL) {
        int pushed = 0;
        for (int i = 0; i < count; i++) {
            if (epdc_send_update(r, regions[i].x0, regions[i].y0,
                                 regions[i].x1, regions[i].y1, full) != 0) {
                pushed = 0;
                break;
            }
            pushed = 1;
        }
        if (pushed) {
            return;
        }
    }

    /* eips has no region argument, so this always costs a whole-panel pass. */
    if (eips_refresh(r, full || r->refresh_mode == REFRESH_FULL) != 0) {
        /* The framebuffer copy was made but no panel request was launched.
         * Keep a retry pending rather than silently treating it as displayed. */
        mark_dirty_all(r);
    }
}

/* Normal interactive shutdown should leave the latest RAM frame visible, not
 * abandon the one coalesced update that happened to arrive while eips was
 * busy. This wait is outside the input loop, so it cannot add typing latency. */
static void flush_refresh_display(Runner *r) {
    if (!r || !r->refresh_async) return;
    if (r->refresh_pid > 0) (void)reap_refresh_child(r, 1);
    refresh_display(r);
    if (r->refresh_pid > 0) (void)reap_refresh_child(r, 1);
}

/* Debounce so a multi-file deploy (scp/rsync) collapses into one reload. */
#define HOT_RELOAD_DEBOUNCE_MS 120
#define HOT_RELOAD_MAX_WATCHES 1024

static void hot_reload_watch_close(Runner *r) {
    if (!r) {
        return;
    }
    if (r->hot_reload_inotify_fd >= 0) {
        close(r->hot_reload_inotify_fd);
    }
    r->hot_reload_inotify_fd = -1;
    r->hot_reload_watch_count = 0;
    r->hot_reload_rearm = 0;
}

#ifdef __linux__
/* IN_ATTRIB is needed because a bare `touch` on an existing file emits nothing else. */
#define HOT_RELOAD_INOTIFY_MASK (IN_CLOSE_WRITE | IN_CREATE | IN_DELETE | IN_MOVED_TO | \
                                 IN_MOVED_FROM | IN_MOVE_SELF | IN_DELETE_SELF | IN_ATTRIB)

static void hot_reload_watch_dir_tree(Runner *r, const char *path, int depth, int *okp) {
    if (!r || r->hot_reload_inotify_fd < 0 || !path || !*path || depth > 48 || !okp || !*okp) {
        return;
    }
    struct stat st;
    if (stat(path, &st) != 0 || !S_ISDIR(st.st_mode)) {
        return;
    }
    if (r->hot_reload_watch_count >= HOT_RELOAD_MAX_WATCHES) {
        *okp = 0;
        return;
    }
    if (inotify_add_watch(r->hot_reload_inotify_fd, path, HOT_RELOAD_INOTIFY_MASK) < 0) {
        fprintf(stderr, "hot_reload inotify_add_watch %s failed: %s\n", path, strerror(errno));
        *okp = 0;
        return;
    }
    r->hot_reload_watch_count++;

    DIR *d = opendir(path);
    if (!d) {
        return;
    }
    struct dirent *ent;
    while ((ent = readdir(d)) != NULL && *okp) {
        if (ent->d_name[0] == '.') {
            continue;
        }
        char *child = join_path(path, ent->d_name);
        struct stat cst;
        if (stat(child, &cst) == 0 && S_ISDIR(cst.st_mode)) {
            hot_reload_watch_dir_tree(r, child, depth + 1, okp);
        }
        free(child);
    }
    closedir(d);
}
#endif

/* Returns 1 when inotify is armed, 0 when the caller should poll mtimes instead. */
static int hot_reload_watch_arm(Runner *r, const Options *opts) {
    hot_reload_watch_close(r);
    if (!r || !opts || opts->hot_reload_force_poll) {
        return 0;
    }
#ifdef __linux__
    r->hot_reload_inotify_fd = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
    if (r->hot_reload_inotify_fd < 0) {
        fprintf(stderr, "hot_reload inotify_init1 failed: %s\n", strerror(errno));
        return 0;
    }
    int ok = 1;
    const char *root = r->module_root;
    if (root && *root) {
        hot_reload_watch_dir_tree(r, root, 0, &ok);
    }
    if (ok && opts->stdlib_path && *opts->stdlib_path &&
        (!root || !*root || !path_is_inside_dir(opts->stdlib_path, root))) {
        char *stdlib_dir = dirname_dup(opts->stdlib_path);
        hot_reload_watch_dir_tree(r, stdlib_dir, 0, &ok);
        free(stdlib_dir);
    }
    if (!ok || r->hot_reload_watch_count == 0) {
        /* A partial watch set would silently miss edits; fall back to polling. */
        fprintf(stderr, "hot_reload inotify unavailable (watches=%d), falling back to mtime polling\n",
                r->hot_reload_watch_count);
        hot_reload_watch_close(r);
        return 0;
    }
    return 1;
#else
    return 0;
#endif
}

/* Returns 1 when at least one filesystem event was seen. */
static int hot_reload_drain_events(Runner *r) {
#ifdef __linux__
    if (!r || r->hot_reload_inotify_fd < 0) {
        return 0;
    }
    char buf[4096] __attribute__((aligned(8)));
    int saw = 0;
    for (;;) {
        ssize_t n = read(r->hot_reload_inotify_fd, buf, sizeof(buf));
        if (n <= 0) {
            if (n < 0 && errno == EINTR) {
                continue;
            }
            break;
        }
        for (char *p = buf; p + (ssize_t)sizeof(struct inotify_event) <= buf + n;) {
            struct inotify_event *ev = (struct inotify_event *)p;
            p += sizeof(struct inotify_event) + ev->len;
            /* New/renamed/removed directories change the watch set. */
            if (ev->mask & (IN_ISDIR | IN_MOVE_SELF | IN_DELETE_SELF | IN_IGNORED)) {
                r->hot_reload_rearm = 1;
                continue;
            }
            if (ev->mask & IN_Q_OVERFLOW) {
                r->hot_reload_rearm = 1;
                saw = 1;
                continue;
            }
            /* Ignore non-JS churn (state sidecars, reports, the live log). */
            if (ev->len == 0 || !is_js_path(ev->name)) {
                continue;
            }
            saw = 1;
        }
    }
    return saw;
#else
    (void)r;
    return 0;
#endif
}

static int hot_reload_uses_inotify(const Runner *r) {
    return r && r->hot_reload_inotify_fd >= 0;
}

static void init_hot_reload_watch(Runner *r, const Options *opts) {
    if (!r || !opts || !opts->hot_reload) {
        if (r) {
            r->hot_reload_inotify_fd = -1;
        }
        return;
    }
    r->hot_reload_enabled = 1;
    r->hot_reload_interval_ms = opts->hot_reload_interval_ms > 0 ? opts->hot_reload_interval_ms : 1000;
    r->hot_reload_stamp = js_tree_stamp_for(opts, r);
    r->hot_reload_stamp_ready = 1;
    r->hot_reload_dirty = 0;
    r->hot_reload_dirty_at_ms = 0;
    int armed = hot_reload_watch_arm(r, opts);
    r->hot_reload_next_check_ms = armed ? 0 : monotonic_ms() + r->hot_reload_interval_ms;
    printf("hot_reload_watch=1 mode=%s watches=%d interval_ms=%d files=%u newest_ns=%lld size_sum=%llu\n",
           armed ? "inotify" : "poll",
           r->hot_reload_watch_count,
           armed ? 0 : r->hot_reload_interval_ms,
           r->hot_reload_stamp.file_count,
           r->hot_reload_stamp.newest_mtime_ns,
           r->hot_reload_stamp.size_sum);
    fflush(stdout);
}

static int maybe_hot_reload_js(JSRuntime **rtp, JSContext **ctxp, Runner *r,
                               JSValue *modp, JSValue *ctx_objp, JSValue *env_objp,
                               const Options *opts, char **active_state_pathp,
                               char **active_specp, char **active_widget_pathp,
                               RouteStack *route_stack, int *reloadedp) {
    if (reloadedp) {
        *reloadedp = 0;
    }
    if (!r || !opts || !r->hot_reload_enabled) {
        return 0;
    }
    long long now = monotonic_ms();
    if (hot_reload_uses_inotify(r)) {
        if (hot_reload_drain_events(r)) {
            r->hot_reload_dirty = 1;
            r->hot_reload_dirty_at_ms = now;
        }
        if (!r->hot_reload_dirty) {
            if (r->hot_reload_rearm) {
                /* Directory layout changed without a JS edit: re-arm the watch set. */
                (void)hot_reload_watch_arm(r, opts);
            }
            return 0;
        }
        if (now - r->hot_reload_dirty_at_ms < HOT_RELOAD_DEBOUNCE_MS) {
            return 0;
        }
        r->hot_reload_dirty = 0;
    } else {
        if (r->hot_reload_next_check_ms > 0 && now < r->hot_reload_next_check_ms) {
            return 0;
        }
        r->hot_reload_next_check_ms = now + r->hot_reload_interval_ms;
    }

    JsTreeStamp stamp = js_tree_stamp_for(opts, r);
    if (!r->hot_reload_stamp_ready) {
        r->hot_reload_stamp = stamp;
        r->hot_reload_stamp_ready = 1;
        return 0;
    }
    if (js_tree_stamp_equal(stamp, r->hot_reload_stamp)) {
        if (r->hot_reload_rearm) {
            (void)hot_reload_watch_arm(r, opts);
        }
        return 0;
    }

    printf("hot_reload changed files=%u newest_ns=%lld size_sum=%llu prev_files=%u prev_newest_ns=%lld prev_size_sum=%llu\n",
           stamp.file_count, stamp.newest_mtime_ns, stamp.size_sum,
           r->hot_reload_stamp.file_count,
           r->hot_reload_stamp.newest_mtime_ns,
           r->hot_reload_stamp.size_sum);
    fflush(stdout);

    if (reload_js_app(rtp, ctxp, r, modp, ctx_objp, env_objp, opts,
                      active_state_pathp, active_specp, active_widget_pathp,
                      route_stack) != 0) {
        return -1;
    }
    /* The baseline is the tree this reload started from, not a fresh stamp: a
     * file that lands while the reload runs (the second file of an scp, after
     * load_js_app already built the widget path index) must still count as a
     * change, or it is absorbed here and never loaded (a new icon.js stayed a
     * placeholder until restart). */
    r->hot_reload_stamp = stamp;
    r->hot_reload_stamp_ready = 1;
    r->hot_reload_dirty = 0;
    r->hot_reload_dirty_at_ms = 0;
    if (hot_reload_uses_inotify(r)) {
        /* The edit may have added or moved directories; rebuild the watch set.
         * Re-arming drops events queued during the reload, so compare against
         * the baseline once more and go again after the debounce if it moved. */
        if (!hot_reload_watch_arm(r, opts)) {
            r->hot_reload_next_check_ms = monotonic_ms() + r->hot_reload_interval_ms;
        } else if (!js_tree_stamp_equal(js_tree_stamp_for(opts, r), stamp)) {
            r->hot_reload_dirty = 1;
            r->hot_reload_dirty_at_ms = monotonic_ms();
        }
    } else {
        r->hot_reload_next_check_ms = monotonic_ms() + r->hot_reload_interval_ms;
    }
    printf("hot_reload ok files=%u newest_ns=%lld size_sum=%llu\n",
           r->hot_reload_stamp.file_count,
           r->hot_reload_stamp.newest_mtime_ns,
           r->hot_reload_stamp.size_sum);
    fflush(stdout);
    if (render_persist_frame_to_state_report(*ctxp, r, *modp, *ctx_objp, *env_objp,
                                             opts, *active_state_pathp,
                                             opts->report_each_frame,
                                             active_specp ? *active_specp : NULL,
                                             route_stack) != 0) {
        return -1;
    }
    if (reloadedp) {
        *reloadedp = 1;
    }
    printf("hot_reload_frame=1\n");
    fflush(stdout);
    return 0;
}
/* --interactive without a touch device (macOS, or --input none): the live
 * loop minus evdev. Timers, http, layer frames, hot reload, state saves and
 * network vibe-data queries (engine/bridge_net.c) keep running until
 * --duration-ms or SIGINT/SIGTERM, so a Mac-side agent can drive a widget
 * (a wine program) over the bridge. --out-png is rewritten every frame. */
static int headless_loop(JSRuntime **rtp, JSContext **ctxp, Runner *r, JSValue *modp,
                         JSValue *ctx_objp, JSValue *env_objp,
                         const Options *opts, char **state_pathp,
                         char **active_specp, char **active_widget_pathp,
                         RouteStack *route_stack) {
    JSContext *ctx = *ctxp;
    JSValue ctx_obj = *ctx_objp;
    JSValue env_obj = *env_objp;
    long long start = monotonic_ms();
    long long deadline = opts->duration_ms > 0 ? start + opts->duration_ms : 0;
    long long next_timer = r->timer_ms > 0 ? start + r->timer_ms : 0;
    printf("interactive_input=none\n");
    fflush(stdout);
#define HEADLESS_FRAME() do { \
        set_env_input(ctx, env_obj, NULL, 0, 0, 0); \
        if (render_persist_frame_to_state_report(ctx, r, *modp, ctx_obj, env_obj, opts, \
                                                 *state_pathp, opts->report_each_frame, \
                                                 active_specp ? *active_specp : NULL, \
                                                 route_stack) != 0) \
            return -1; \
        next_timer = r->timer_ms > 0 ? monotonic_ms() + r->timer_ms : 0; \
    } while (0)
    while (!g_stop_requested) {
        /* Queries first: a long frame (a wine guest slice) should not make a
         * waiting connection sit through a second one. */
        if (berrry_bridge_net_drain(ctx, env_obj, r->module_root) > 0) r->pending_render = 1;
        int layer_wait = berrry_layers_wait_ms(r);
        if (layer_wait == 0) {
            berrry_layers_frame(r);
            layer_wait = berrry_layers_wait_ms(r);
        }
        if (r->pending_render) {
            r->pending_render = 0;
            HEADLESS_FRAME();
            layer_wait = berrry_layers_wait_ms(r);
        }
        refresh_display(r);
        int reloaded = 0;
        if (maybe_hot_reload_js(rtp, ctxp, r, modp, ctx_objp, env_objp, opts, state_pathp,
                                active_specp, active_widget_pathp, route_stack, &reloaded) != 0)
            return -1;
        if (reloaded) {
            ctx = *ctxp;
            ctx_obj = *ctx_objp;
            env_obj = *env_objp;
            next_timer = r->timer_ms > 0 ? monotonic_ms() + r->timer_ms : 0;
            continue;
        }
        if (persist_state_if_due(ctx, env_obj, opts, *state_pathp,
                                 active_specp ? *active_specp : NULL, route_stack) < 0)
            fprintf(stderr, "interactive: failed to save state to %s\n", *state_pathp);
        long long now = monotonic_ms();
        if (deadline > 0 && now >= deadline) break;
        int timeout = 250;
        if (deadline > 0 && deadline - now < timeout) timeout = (int)(deadline - now);
        if (next_timer > 0 && next_timer - now < timeout) timeout = next_timer > now ? (int)(next_timer - now) : 0;
        if (layer_wait >= 0 && layer_wait < timeout) timeout = layer_wait;
        struct pollfd pfds[1 + MAX_TERMINALS + MAX_HTTP_REQS];
        int n = 0;
        if (berrry_bridge_net_wake_fd() >= 0) {
            pfds[n].fd = berrry_bridge_net_wake_fd();
            pfds[n].events = POLLIN;
            pfds[n++].revents = 0;
        }
        int pty_first = n;
        for (int i = 0; i < MAX_TERMINALS; i++) {
            BerrryTerminal *term = r->terminals ? &r->terminals[i] : NULL;
            if (!term || !term->alive || term->master_fd < 0) continue;
            pfds[n].fd = term->master_fd;
            pfds[n].events = POLLIN | POLLHUP | POLLERR;
            pfds[n++].revents = 0;
        }
        int pty_end = n;
        for (int i = 0; i < MAX_HTTP_REQS; i++) {
            if (!r->http_reqs[i].active || r->http_reqs[i].fd < 0) continue;
            pfds[n].fd = r->http_reqs[i].fd;
            pfds[n].events = POLLIN | POLLHUP | POLLERR;
            pfds[n++].revents = 0;
        }
        int pr = poll(pfds, (nfds_t)n, timeout);
        if (pr < 0 && errno != EINTR) {
            fprintf(stderr, "poll failed: %s\n", strerror(errno));
            return -1;
        }
        int frame = 0;
        if (http_pump(ctx, r) > 0) frame = 1;
        if (berrry_bridge_net_drain(ctx, env_obj, r->module_root) > 0) frame = 1;
        for (int i = pty_first; i < pty_end && pr > 0; i++) {
            if (!(pfds[i].revents & (POLLIN | POLLHUP | POLLERR))) continue;
            for (int t = 0; t < MAX_TERMINALS; t++) {
                BerrryTerminal *term = r->terminals ? &r->terminals[t] : NULL;
                if (term && term->master_fd == pfds[i].fd) { (void)term_read_pending(term); frame = 1; }
            }
        }
        if (next_timer > 0 && monotonic_ms() >= next_timer) frame = 1;
        if (frame) HEADLESS_FRAME();
    }
#undef HEADLESS_FRAME
    if (state_pathp && *state_pathp && save_state(ctx, env_obj, *state_pathp) != 0)
        fprintf(stderr, "interactive: failed to save state to %s\n", *state_pathp);
    if (save_route_session(ctx, env_obj, opts, active_specp ? *active_specp : NULL, route_stack) != 0)
        fprintf(stderr, "interactive: failed to save route session\n");
    printf("interactive_done headless=1 duration_ms=%lld\n", monotonic_ms() - start);
    return 0;
}

#ifdef __linux__
static AbsRange query_abs_range(int fd, int code, const char *name) {
    struct input_absinfo info;
    memset(&info, 0, sizeof(info));
    AbsRange range = {0, 0, 0};
    if (ioctl(fd, EVIOCGABS(code), &info) == 0) {
        range.valid = 1;
        range.minimum = info.minimum;
        range.maximum = info.maximum;
        printf("abs %s min=%d max=%d\n", name, info.minimum, info.maximum);
    }
    return range;
}

static void close_input_fd(int fd, int grabbed) {
    if (grabbed) {
        (void)ioctl(fd, EVIOCGRAB, 0);
    }
    close(fd);
}

static int map_abs_value(int value, AbsRange range, int out_max) {
    if (out_max <= 1) {
        return 0;
    }
    if (!range.valid || range.maximum <= range.minimum) {
        if (value < 0) return 0;
        if (value >= out_max) return out_max - 1;
        return value;
    }
    if (value < range.minimum) value = range.minimum;
    if (value > range.maximum) value = range.maximum;

    long long numerator = (long long)(value - range.minimum) * (long long)(out_max - 1);
    long long denominator = range.maximum - range.minimum;
    return (int)(numerator / denominator);
}

static int dispatch_touch_tap(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                              JSValueConst env_obj, const Options *opts, char **state_pathp,
                              char **active_specp, char **active_widget_pathp,
                              RouteStack *route_stack, int x, int y, int *tap_count,
                              const char *touch_type, const GestureTarget *pressed_at_down) {
    GestureTarget now;
    gesture_target_at(r, x, y, &now);

    /* pressed_at_down is NULL on the paths that never observed a down (replay
     * injection, --tap): nothing repainted under the finger there, so there is
     * no target change to detect and the compare is skipped. */
    if (pressed_at_down && touch_target_changed(pressed_at_down, &now)) {
        printf("interactive_cancel=%d,%d was=%s now=%s\n", x, y,
               pressed_at_down->hit[0] ? pressed_at_down->hit : "(none)",
               now.hit[0] ? now.hit : "(none)");
        fflush(stdout);
        return dispatch_hit_input_kind(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                       active_specp, active_widget_pathp, route_stack,
                                       NULL, 0, x, y, pressed_at_down, "cancel", 0);
    }

    (*tap_count)++;
    printf("interactive_%s=%d,%d hit=%s\n",
           touch_type && strcmp(touch_type, "hold") == 0 ? "hold" : "tap",
           x, y, now.hit[0] ? now.hit : "(none)");
    fflush(stdout);

    return dispatch_hit_input_kind(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                   active_specp, active_widget_pathp, route_stack,
                                   now.hit[0] ? now.hit : NULL, 1, x, y,
                                   pressed_at_down ? pressed_at_down : &now,
                                   touch_type && *touch_type ? touch_type : "tap", 0);
}

static int dispatch_touch_hit(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                              JSValueConst env_obj, const Options *opts, char **state_pathp,
                              char **active_specp, char **active_widget_pathp,
                              RouteStack *route_stack, int x, int y, const char *hit,
                              int *tap_count, const char *touch_type,
                              const GestureTarget *target) {
    (*tap_count)++;
    printf("interactive_%s=%d,%d hit=%s source=press\n",
           touch_type && strcmp(touch_type, "hold") == 0 ? "hold" : "tap",
           x, y, hit && *hit ? hit : "(none)");
    fflush(stdout);

    return dispatch_hit_input_kind(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                   active_specp, active_widget_pathp, route_stack,
                                   hit && *hit ? hit : NULL, 1, x, y,
                                   target,
                                   touch_type && *touch_type ? touch_type : "tap", 0);
}

static int interactive_loop(JSRuntime **rtp, JSContext **ctxp, Runner *r, JSValue *modp,
                            JSValue *ctx_objp, JSValue *env_objp,
                            const Options *opts, char **state_pathp,
                            char **active_specp, char **active_widget_pathp,
                            RouteStack *route_stack) {
    JSContext *ctx = *ctxp;
    JSValue ctx_obj = *ctx_objp;
    JSValue env_obj = *env_objp;
    const char *path = opts->input_path ? opts->input_path : "/dev/input/event1";
    if (strcmp(path, "none") == 0)
        return headless_loop(rtp, ctxp, r, modp, ctx_objp, env_objp, opts, state_pathp,
                             active_specp, active_widget_pathp, route_stack);
    int fd = open(path, O_RDONLY | O_NONBLOCK);
    if (fd < 0) {
        fprintf(stderr, "input open failed: %s: %s\n", path, strerror(errno));
        return -1;
    }
    int grabbed = 0;
    if (ioctl(fd, EVIOCGRAB, 1) == 0) {
        grabbed = 1;
        printf("interactive_grab=1\n");
    } else {
        printf("interactive_grab=0 error=%s\n", strerror(errno));
    }

    printf("interactive_input=%s\n", path);
    printf("interactive_duration_ms=%d\n", opts->duration_ms);
    char name[256] = {0};
    if (ioctl(fd, EVIOCGNAME(sizeof(name)), name) == 0) {
        printf("input_name=%s\n", name);
    }

    AbsRange abs_x = query_abs_range(fd, ABS_X, "ABS_X");
    AbsRange abs_y = query_abs_range(fd, ABS_Y, "ABS_Y");
    AbsRange mt_x = query_abs_range(fd, ABS_MT_POSITION_X, "ABS_MT_POSITION_X");
    AbsRange mt_y = query_abs_range(fd, ABS_MT_POSITION_Y, "ABS_MT_POSITION_Y");
    fflush(stdout);

    int raw_x = 0;
    int raw_y = 0;
    int have_x = 0;
    int have_y = 0;
    int touching = 0;
    int touch_was_down = 0;
    int tracking = -1;
    int events = 0;
    int taps = 0;
    int holds = 0;
    int swipes = 0;
    int drags = 0;
    int touch_start_x = 0;
    int touch_start_y = 0;
    int touch_last_x = 0;
    int touch_last_y = 0;
    int touch_started = 0;
    char touch_pressed_hit[HIT_ID_LEN];
    touch_pressed_hit[0] = '\0';
    GestureTarget touch_target;
    memset(&touch_target, 0, sizeof(touch_target));
    long long touch_start_ms = 0;
    long long start = monotonic_ms();
    long long deadline = opts->duration_ms > 0 ? start + opts->duration_ms : 0;
    long long next_timer = r->timer_ms > 0 ? start + r->timer_ms : 0;
    InputEventBatch input_batch;
    input_batch_reset(&input_batch);
    /* services/* (service.jobs ...) on the device; reload_js_app restarts
     * them after a hot reload. Their state sits next to the widgets'. */
    if (opts->state_path && *opts->state_path) {
        char *state_dir = dirname_dup(opts->state_path);
        services_start(ctx, env_obj, r->module_root, state_dir);
        free(state_dir);
    }
    long long last_svc_save = start;

    for (;;) {
        if (g_stop_requested) {
            printf("interactive_stop_requested=1\n");
            fflush(stdout);
            break;
        }
        /* Retained layers: a frame C composes without JS (a settle, a
         * throttled INK step), before the display worker picks it up. */
        int layer_wait = berrry_layers_wait_ms(r);
        if (layer_wait == 0) {
            berrry_layers_frame(r);
            layer_wait = berrry_layers_wait_ms(r);
        }
        if (services_tick(ctx)) r->pending_render = 1;
        /* A navigate queued while a frame rendered (a child's layout acting
         * on a tap its parent forwarded: the home Agent panel) would wait for
         * the next input; Android drains this every loop tick too. */
        int nav_rc = handle_pending_navigation(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                               active_specp, active_widget_pathp, route_stack);
        if (nav_rc < 0) {
            close_input_fd(fd, grabbed);
            return -1;
        }
        if (nav_rc > 0) r->pending_render = 1;
        /* A layer settle asked for a JS repaint (whenIdle). */
        if (r->pending_render && !touch_started && input_batch.count == 0) {
            r->pending_render = 0;
            set_env_input(ctx, env_obj, NULL, 0, 0, 0);
            if (render_persist_frame_to_state_report(ctx, r, *modp, ctx_obj, env_obj,
                                                     opts, *state_pathp,
                                                     opts->report_each_frame,
                                                     active_specp ? *active_specp : NULL,
                                                     route_stack) != 0) {
                close_input_fd(fd, grabbed);
                return -1;
            }
            layer_wait = berrry_layers_wait_ms(r);
            /* The frame may have set a timer (a screen just navigated to). */
            next_timer = r->timer_ms > 0 ? monotonic_ms() + r->timer_ms : 0;
        }
        /* Reap/advance the display worker at an idle-loop boundary. This may
         * copy and submit the latest coalesced dirty regions, but never renders
         * JS and never waits for the child. */
        refresh_display(r);
        if (!touch_started && input_batch.count == 0) {
            int reloaded = 0;
            if (maybe_hot_reload_js(rtp, ctxp, r, modp, ctx_objp, env_objp, opts,
                                    state_pathp, active_specp, active_widget_pathp,
                                    route_stack, &reloaded) != 0) {
                close_input_fd(fd, grabbed);
                return -1;
            }
            if (reloaded) {
                ctx = *ctxp;
                ctx_obj = *ctx_objp;
                env_obj = *env_objp;
                touch_was_down = 0;
                touching = 0;
                tracking = -1;
                touch_pressed_hit[0] = '\0';
                memset(&touch_target, 0, sizeof(touch_target));
                next_timer = r->timer_ms > 0 ? monotonic_ms() + r->timer_ms : 0;
                continue;
            }
        }
        /* State saved after the kernel's debounce (lib/_runtime.js (f)), off
         * the input path: the loop wakes at least every 250ms. */
        if (!touch_started && input_batch.count == 0 &&
            persist_state_if_due(ctx, env_obj, opts, *state_pathp,
                                 active_specp ? *active_specp : NULL, route_stack) < 0) {
            fprintf(stderr, "interactive: failed to save state to %s\n", *state_pathp);
        }
        long long now = monotonic_ms();
        if (deadline > 0 && now >= deadline) {
            break;
        }
        if (now - last_svc_save > 1000) { last_svc_save = now; services_save_all(ctx); }
        int timeout = 250;
        long long svc_due = services_next_due_ms();
        if (svc_due > 0) {
            long long remain = svc_due - now;
            if (remain < timeout) timeout = remain > 0 ? (int)remain : 0;
        }
        if (deadline > 0) {
            long long remain = deadline - now;
            if (remain < timeout) {
                timeout = remain > 0 ? (int)remain : 0;
            }
        }
        if (next_timer > 0) {
            long long remain = next_timer - now;
            if (remain < timeout) {
                timeout = remain > 0 ? (int)remain : 0;
            }
        }
        if (hot_reload_uses_inotify(r) && r->hot_reload_dirty) {
            long long remain = r->hot_reload_dirty_at_ms + HOT_RELOAD_DEBOUNCE_MS - now;
            if (remain < timeout) {
                timeout = remain > 0 ? (int)remain : 0;
            }
        }
        if (r->refresh_async && r->refresh_pid > 0 && timeout > REFRESH_CHILD_POLL_MS) {
            timeout = REFRESH_CHILD_POLL_MS;
        }
        if (layer_wait >= 0 && layer_wait < timeout) timeout = layer_wait;

        struct pollfd pfds[3 + MAX_TERMINALS + MAX_HTTP_REQS];
        int pty_ids[MAX_TERMINALS];
        memset(pfds, 0, sizeof(pfds));
        pfds[0].fd = fd;
        pfds[0].events = POLLIN;
        int poll_count = 1;
        for (int i = 0; i < MAX_TERMINALS; i++) {
            BerrryTerminal *term = r->terminals ? &r->terminals[i] : NULL;
            if (!term || !term->alive || term->master_fd < 0) {
                continue;
            }
            pfds[poll_count].fd = term->master_fd;
            pfds[poll_count].events = POLLIN | POLLHUP | POLLERR;
            pty_ids[poll_count - 1] = i;
            poll_count++;
        }
        int pty_poll_count = poll_count;
        for (int i = 0; i < MAX_HTTP_REQS; i++) {
            HttpReq *req = &r->http_reqs[i];
            if (!req->active || req->fd < 0) continue;
            pfds[poll_count].fd = req->fd;
            pfds[poll_count].events = POLLIN | POLLHUP | POLLERR;
            poll_count++;
        }
        if (hot_reload_uses_inotify(r)) {
            pfds[poll_count].fd = r->hot_reload_inotify_fd;
            pfds[poll_count].events = POLLIN;
            poll_count++;
        }
        /* A vibe-data query arrived over the network (engine/bridge_net.c). */
        if (berrry_bridge_net_wake_fd() >= 0) {
            pfds[poll_count].fd = berrry_bridge_net_wake_fd();
            pfds[poll_count].events = POLLIN;
            poll_count++;
        }

        int pr = poll(pfds, (nfds_t)poll_count, timeout);
        if (pr < 0) {
            if (errno == EINTR) {
                continue;
            }
            fprintf(stderr, "poll failed: %s\n", strerror(errno));
            close_input_fd(fd, grabbed);
            return -1;
        }

        /* Finished HTTP requests run their widget callback, then repaint. */
        if (http_pump(ctx, r) > 0) {
            r->pending_render = 0;
            set_env_input(ctx, env_obj, NULL, 0, 0, 0);
            if (render_persist_frame_to_state_report(ctx, r, *modp, ctx_obj, env_obj,
                                                     opts, *state_pathp,
                                                     opts->report_each_frame,
                                                     active_specp ? *active_specp : NULL,
                                                     route_stack) != 0) {
                close_input_fd(fd, grabbed);
                return -1;
            }
            next_timer = r->timer_ms > 0 ? monotonic_ms() + r->timer_ms : 0;
        }
        /* Network vibe-data queries: the provider ran; show what it changed. */
        if (berrry_bridge_net_drain(ctx, env_obj, r->module_root) > 0) {
            set_env_input(ctx, env_obj, NULL, 0, 0, 0);
            if (render_persist_frame_to_state_report(ctx, r, *modp, ctx_obj, env_obj,
                                                     opts, *state_pathp,
                                                     opts->report_each_frame,
                                                     active_specp ? *active_specp : NULL,
                                                     route_stack) != 0) {
                close_input_fd(fd, grabbed);
                return -1;
            }
            next_timer = r->timer_ms > 0 ? monotonic_ms() + r->timer_ms : 0;
        }
        if (pr == 0) {
            now = monotonic_ms();
            if (next_timer > 0 && now >= next_timer) {
                set_env_input(ctx, env_obj, NULL, 0, 0, 0);
                if (render_persist_frame_to_state_report(ctx, r, *modp, ctx_obj, env_obj,
                                                         opts, *state_pathp,
                                                         opts->report_each_frame,
                                                         active_specp ? *active_specp : NULL,
                                                         route_stack) != 0) {
                    close_input_fd(fd, grabbed);
                    return -1;
                }
                printf("interactive_timer interval_ms=%d\n", r->timer_ms);
                fflush(stdout);
                next_timer = r->timer_ms > 0 ? monotonic_ms() + r->timer_ms : 0;
            }
            continue;
        }

        int pty_ready = 0;
        for (int i = 1; i < pty_poll_count; i++) {
            if (pfds[i].revents & (POLLIN | POLLHUP | POLLERR)) {
                BerrryTerminal *term = r->terminals ? &r->terminals[pty_ids[i - 1]] : NULL;
                int got = term_read_pending(term);
                if (got > 0) {
                    if (r->key_trace_write_id > 0) {
                        printf("key_trace id=%d phase=pty_read tab=%d bytes=%d hit=%s dt=%lld\n",
                               r->key_trace_write_id, pty_ids[i - 1], got,
                               r->key_trace_write_hit[0] ? r->key_trace_write_hit : "(none)",
                               monotonic_ms() - r->key_trace_write_start_ms);
                    } else {
                        printf("pty_read tab=%d bytes=%d\n", pty_ids[i - 1], got);
                    }
                    fflush(stdout);
                    pty_ready = 1;
                } else if (pfds[i].revents & (POLLHUP | POLLERR)) {
                    pty_ready = 1;
                }
            }
        }
        if (pty_ready) {
            set_env_input(ctx, env_obj, NULL, 0, 0, 0);
            long long pty_frame_start = monotonic_ms();
            if (render_persist_frame_to_state_report(ctx, r, *modp, ctx_obj, env_obj,
                                                     opts, *state_pathp,
                                                     opts->report_each_frame,
                                                     active_specp ? *active_specp : NULL,
                                                     route_stack) != 0) {
                close_input_fd(fd, grabbed);
                return -1;
            }
            if (r->key_trace_write_id > 0) {
                printf("key_trace id=%d phase=pty_frame frame_ms=%lld dt=%lld\n",
                       r->key_trace_write_id,
                       monotonic_ms() - pty_frame_start,
                       monotonic_ms() - r->key_trace_write_start_ms);
                fflush(stdout);
                r->key_trace_write_id = 0;
                r->key_trace_write_start_ms = 0;
                r->key_trace_write_hit[0] = '\0';
            }
            if (opts->report_each_frame) {
                printf("interactive_pty");
                for (int i = 1; i < pty_poll_count; i++) {
                    if (pfds[i].revents & (POLLIN | POLLHUP | POLLERR)) {
                        printf(" id=%d revents=0x%x", pty_ids[i - 1], pfds[i].revents);
                    }
                }
                printf("\n");
                fflush(stdout);
            }
            next_timer = r->timer_ms > 0 ? monotonic_ms() + r->timer_ms : 0;
        }

        if (!(pfds[0].revents & POLLIN)) {
            continue;
        }

        for (;;) {
            struct input_event ev;
            ssize_t n = read(fd, &ev, sizeof(ev));
            if (n < 0) {
                if (errno == EAGAIN || errno == EWOULDBLOCK) {
                    break;
                }
                fprintf(stderr, "input read failed: %s\n", strerror(errno));
                close_input_fd(fd, grabbed);
                return -1;
            }
            if (n == 0) {
                break;
            }
            if (n != (ssize_t)sizeof(ev)) {
                continue;
            }

            events++;
            if (ev.type == EV_KEY && ev.code == BTN_TOUCH) {
                touching = ev.value;
            } else if (ev.type == EV_ABS) {
                if (ev.code == ABS_X || ev.code == ABS_MT_POSITION_X) {
                    raw_x = ev.value;
                    have_x = 1;
                } else if (ev.code == ABS_Y || ev.code == ABS_MT_POSITION_Y) {
                    raw_y = ev.value;
                    have_y = 1;
                } else if (ev.code == ABS_MT_TRACKING_ID) {
                    tracking = ev.value;
                    touching = ev.value >= 0;
                }
            } else if (ev.type == EV_SYN && ev.code == SYN_REPORT && have_x && have_y) {
                AbsRange x_range = mt_x.valid ? mt_x : abs_x;
                AbsRange y_range = mt_y.valid ? mt_y : abs_y;
                int sx = map_abs_value(raw_x, x_range, r->width);
                int sy = map_abs_value(raw_y, y_range, r->height);
                if (touching && !touch_was_down) {
                    touch_start_x = sx;
                    touch_start_y = sy;
                    touch_last_x = sx;
                    touch_last_y = sy;
                    touch_started = 1;
                    touch_pressed_hit[0] = '\0';
                    /* A fast typist can release A and press B before the evdev
                     * drain reaches its boundary. Deliver A before rendering
                     * B's press feedback: keys are ordered/lossless, feedback
                     * frames are allowed to coalesce behind them. */
                    if (input_batch.count > 0 &&
                        dispatch_input_batch(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                             active_specp, active_widget_pathp, route_stack,
                                             &input_batch, 0) != 0) {
                        close_input_fd(fd, grabbed);
                        return -1;
                    }
                    touch_start_ms = monotonic_ms();
                    gesture_target_at(r, sx, sy, &touch_target);
                    snprintf(touch_pressed_hit, sizeof(touch_pressed_hit), "%s",
                             touch_target.hit);
                    /* lib/_runtime.js classifies the gesture; DOWN only
                     * records where and on what it started. */
                    (void)kernel_touch(ctx, 0, sx, sy, touch_start_ms, touch_pressed_hit);
                    if (str_starts_with(touch_pressed_hit, "kbd:")) {
                        r->key_trace_active_id = ++r->key_trace_next_id;
                        r->key_trace_active_start_ms = touch_start_ms;
                        snprintf(r->key_trace_active_hit, sizeof(r->key_trace_active_hit), "%s",
                                 touch_pressed_hit);
                        printf("key_trace id=%d phase=down t=%lld x=%d y=%d hit=%s\n",
                               r->key_trace_active_id, touch_start_ms, sx, sy,
                               touch_pressed_hit);
                        printf("key_trace id=%d phase=press hit=%s dt=%lld\n",
                               r->key_trace_active_id, touch_pressed_hit,
                               monotonic_ms() - r->key_trace_active_start_ms);
                        fflush(stdout);
                    } else {
                        r->key_trace_active_id = 0;
                        r->key_trace_active_start_ms = 0;
                        r->key_trace_active_hit[0] = '\0';
                    }
                    begin_input_dispatch(ctx, r,
                                         touch_pressed_hit[0] ? touch_pressed_hit : NULL,
                                         1, sx, sy, &touch_target, "press");
                    set_env_press_feedback_input(ctx, env_obj, sx, sy,
                                                 touch_pressed_hit[0] ? touch_pressed_hit : NULL);
                    long long feedback_render_ms = 0;
                    long long feedback_refresh_ms = 0;
                    if (render_feedback_frame(ctx, r, *modp, ctx_obj, env_obj,
                                              opts->report_each_frame,
                                              &feedback_render_ms, &feedback_refresh_ms) != 0) {
                        close_input_fd(fd, grabbed);
                        return -1;
                    }
                    if (r->key_trace_active_id > 0) {
                        printf("key_trace id=%d phase=feedback render_ms=%lld refresh_ms=%lld dt=%lld\n",
                               r->key_trace_active_id, feedback_render_ms, feedback_refresh_ms,
                               monotonic_ms() - r->key_trace_active_start_ms);
                        fflush(stdout);
                    }
                    if (opts->report_each_frame) {
                        printf("interactive_press=%d,%d pressed=%s\n",
                               sx, sy, touch_pressed_hit[0] ? touch_pressed_hit : "(none)");
                        fflush(stdout);
                    }
                } else if (touching && touch_was_down && touch_started) {
                    touch_last_x = sx;
                    touch_last_y = sy;
                    int move_bits = kernel_touch(ctx, 1, sx, sy, monotonic_ms(), NULL);
                    if (move_bits & KERNEL_MOVE_DRAG) {
                        if (module_has_on_input(ctx, *modp)) {
                            const char *pressed = touch_target.hit[0] ? touch_target.hit : NULL;
                            printf("interactive_drag_active start=%d,%d end=%d,%d dx=%d dy=%d pressed=%s\n",
                                   touch_start_x, touch_start_y, sx, sy,
                                   sx - touch_start_x, sy - touch_start_y,
                                   pressed ? pressed : "(none)");
                            fflush(stdout);
                            input_batch_push_drag(&input_batch, touch_start_x, touch_start_y, sx, sy,
                                                  1, 0, pressed, &touch_target);
                            if (input_batch.count >= INPUT_EVENT_BATCH_MAX &&
                                dispatch_input_batch(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                                     active_specp, active_widget_pathp, route_stack,
                                                     &input_batch, 0) != 0) {
                                close_input_fd(fd, grabbed);
                                return -1;
                            }
                        } else {
                            if (dispatch_touch_drag(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                                    active_specp, active_widget_pathp, route_stack,
                                                    touch_start_x, touch_start_y, sx, sy, 0, NULL,
                                                    &touch_target) != 0) {
                                close_input_fd(fd, grabbed);
                                return -1;
                            }
                        }
                    }
                } else if (!touching && touch_was_down && touch_started) {
                    touch_last_x = sx;
                    touch_last_y = sy;
                    int dx = touch_last_x - touch_start_x;
                    int dy = touch_last_y - touch_start_y;
                    long long touch_ms = touch_start_ms > 0 ? monotonic_ms() - touch_start_ms : 0;
                    int gesture = kernel_touch(ctx, 2, touch_last_x, touch_last_y, monotonic_ms(), NULL);
                    int gesture_code = gesture & 15;
                    const char *dir = kernel_swipe_dir(gesture);
                    /* HOLD vs TAP is the kernel's call (holdMs); RELEASE does
                     * not occur here (holds are decided at release). */
                    const char *gesture_kind = gesture_code == KERNEL_GESTURE_HOLD ? "hold" : "tap";
                    int keyboard_touch = str_starts_with(touch_pressed_hit, "kbd:");
                    if (r->key_trace_active_id > 0) {
                        printf("key_trace id=%d phase=up x=%d y=%d dx=%d dy=%d touch_ms=%lld keyboard=%d gesture=%d dt=%lld\n",
                               r->key_trace_active_id, touch_last_x, touch_last_y, dx, dy,
                               touch_ms, keyboard_touch ? 1 : 0, gesture,
                               monotonic_ms() - r->key_trace_active_start_ms);
                        fflush(stdout);
                    }
                    int batch_input = module_has_on_input(ctx, *modp);
                    if (gesture_code == KERNEL_GESTURE_SWIPE) {
                        if (batch_input) {
                            swipes++;
                            printf("interactive_swipe=%s start=%d,%d end=%d,%d dx=%d dy=%d\n",
                                   dir, touch_start_x, touch_start_y, touch_last_x, touch_last_y,
                                   touch_last_x - touch_start_x, touch_last_y - touch_start_y);
                            fflush(stdout);
                            input_batch_push_swipe(&input_batch, dir, touch_start_x, touch_start_y,
                                                   touch_last_x, touch_last_y, &touch_target);
                        } else if (dispatch_touch_swipe(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                                        active_specp, active_widget_pathp, route_stack, dir,
                                                        touch_start_x, touch_start_y, touch_last_x, touch_last_y,
                                                        &swipes, &touch_target) != 0) {
                            close_input_fd(fd, grabbed);
                            return -1;
                        }
                    } else if ((gesture_code == KERNEL_GESTURE_TAP ||
                                gesture_code == KERNEL_GESTURE_HOLD) &&
                               !(gesture & KERNEL_GESTURE_CHECK_TARGET)) {
                        /* A keyboard key: addressed by the key it went down
                         * on, no target re-check. */
                        const char *kind = gesture_kind;
                        int *countp = strcmp(kind, "hold") == 0 ? &holds : &taps;
                        if (batch_input) {
                            (*countp)++;
                            printf("interactive_%s=%d,%d hit=%s source=press\n",
                                   strcmp(kind, "hold") == 0 ? "hold" : "tap",
                                   touch_start_x, touch_start_y,
                                   touch_pressed_hit[0] ? touch_pressed_hit : "(none)");
                            fflush(stdout);
                            input_batch_push_hit(&input_batch, touch_pressed_hit, 1,
                                                 touch_start_x, touch_start_y, kind,
                                                 r->key_trace_active_id,
                                                 r->key_trace_active_start_ms,
                                                 r->key_trace_active_hit, &touch_target);
                        } else if (dispatch_touch_hit(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                                      active_specp, active_widget_pathp, route_stack,
                                                      touch_start_x, touch_start_y, touch_pressed_hit,
                                                      countp, kind, &touch_target) != 0) {
                            close_input_fd(fd, grabbed);
                            return -1;
                        }
                    } else if (gesture_code == KERNEL_GESTURE_DRAGEND) {
                        if (batch_input) {
                            drags++;
                            const char *pressed = touch_target.hit[0] ? touch_target.hit : NULL;
                            printf("interactive_drag_end start=%d,%d end=%d,%d dx=%d dy=%d pressed=%s\n",
                                   touch_start_x, touch_start_y, touch_last_x, touch_last_y,
                                   touch_last_x - touch_start_x, touch_last_y - touch_start_y,
                                   pressed ? pressed : "(none)");
                            fflush(stdout);
                            input_batch_push_drag(&input_batch, touch_start_x, touch_start_y,
                                                  touch_last_x, touch_last_y, 0, 1, pressed,
                                                  &touch_target);
                        } else {
                            if (dispatch_touch_drag(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                                    active_specp, active_widget_pathp, route_stack,
                                                    touch_start_x, touch_start_y, touch_last_x, touch_last_y,
                                                    1, &drags, &touch_target) != 0) {
                                close_input_fd(fd, grabbed);
                                return -1;
                            }
                            set_env_input(ctx, env_obj, NULL, 0, 0, 0);
                            if (render_persist_frame_to_state_report(ctx, r, *modp, ctx_obj, env_obj,
                                                                     opts, *state_pathp,
                                                                     opts->report_each_frame,
                                                                     active_specp ? *active_specp : NULL,
                                                                     route_stack) != 0) {
                                close_input_fd(fd, grabbed);
                                return -1;
                            }
                        }
                    } else if (gesture_code == KERNEL_GESTURE_TAP ||
                               gesture_code == KERNEL_GESTURE_HOLD) {
                        const char *kind = gesture_kind;
                        int *countp = strcmp(kind, "hold") == 0 ? &holds : &taps;
                        if (batch_input) {
                            GestureTarget now_target;
                            gesture_target_at(r, touch_start_x, touch_start_y, &now_target);
                            if (touch_target_changed(&touch_target, &now_target)) {
                                printf("interactive_cancel=%d,%d was=%s now=%s\n",
                                       touch_start_x, touch_start_y,
                                       touch_pressed_hit[0] ? touch_pressed_hit : "(none)",
                                       now_target.hit[0] ? now_target.hit : "(none)");
                                fflush(stdout);
                                input_batch_push_cancel(&input_batch, touch_start_x, touch_start_y,
                                                        &touch_target);
                            } else {
                                (*countp)++;
                                printf("interactive_%s=%d,%d hit=%s\n",
                                       strcmp(kind, "hold") == 0 ? "hold" : "tap",
                                       touch_start_x, touch_start_y,
                                       touch_target.hit[0] ? touch_target.hit : "(none)");
                                fflush(stdout);
                                input_batch_push_hit(&input_batch,
                                                     touch_target.hit[0] ? touch_target.hit : NULL, 1,
                                                     touch_start_x, touch_start_y, kind,
                                                     r->key_trace_active_id,
                                                     r->key_trace_active_start_ms,
                                                     r->key_trace_active_hit, &touch_target);
                            }
                        } else if (dispatch_touch_tap(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                                      active_specp, active_widget_pathp, route_stack,
                                                      touch_start_x, touch_start_y, countp, kind,
                                                      &touch_target) != 0) {
                            close_input_fd(fd, grabbed);
                            return -1;
                        }
                    }
                    if (input_batch.count >= INPUT_EVENT_BATCH_MAX &&
                        dispatch_input_batch(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                             active_specp, active_widget_pathp, route_stack,
                                             &input_batch, 0) != 0) {
                        close_input_fd(fd, grabbed);
                        return -1;
                    }
                    touch_started = 0;
                    touch_pressed_hit[0] = '\0';
                    memset(&touch_target, 0, sizeof(touch_target));
                    next_timer = r->timer_ms > 0 ? monotonic_ms() + r->timer_ms : 0;
                }
                touch_was_down = touching;
                if (!touching && tracking < 0) {
                    if (touch_started) {
                        (void)kernel_touch(ctx, 3, sx, sy, monotonic_ms(), NULL);
                    }
                    touch_was_down = 0;
                    touch_started = 0;
                    touch_pressed_hit[0] = '\0';
                    memset(&touch_target, 0, sizeof(touch_target));
                }
            }
        }
        if (input_batch.count > 0 &&
            dispatch_input_batch(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp,
                                 active_specp, active_widget_pathp, route_stack,
                                 &input_batch, 0) != 0) {
            close_input_fd(fd, grabbed);
            return -1;
        }
        if (r->pending_render) {
            r->pending_render = 0;
            int drained = drain_terminal_output(r);
            long long pending_frame_start = monotonic_ms();
            if (render_persist_frame_to_state_report(ctx, r, *modp, ctx_obj, env_obj,
                                                     opts, *state_pathp,
                                                     opts->report_each_frame,
                                                     active_specp ? *active_specp : NULL,
                                                     route_stack) != 0) {
                close_input_fd(fd, grabbed);
                return -1;
            }
            set_env_input(ctx, env_obj, NULL, 0, 0, 0);
            if (r->key_trace_write_id > 0) {
                printf("key_trace id=%d phase=pending_frame frame_ms=%lld dt=%lld\n",
                       r->key_trace_write_id,
                       monotonic_ms() - pending_frame_start,
                       monotonic_ms() - r->key_trace_write_start_ms);
                fflush(stdout);
                if (drained > 0) {
                    r->key_trace_write_id = 0;
                    r->key_trace_write_start_ms = 0;
                    r->key_trace_write_hit[0] = '\0';
                }
            } else {
                printf("pending_frame frame_ms=%lld\n", monotonic_ms() - pending_frame_start);
                fflush(stdout);
            }
            next_timer = r->timer_ms > 0 ? monotonic_ms() + r->timer_ms : 0;
        }
    }

    close_input_fd(fd, grabbed);
    services_save_all(ctx);
    /* Persist on the way out. Every other path writes state as part of its
     * render/dispatch cycle, but interactive mode just falls out of its loop --
     * so a device run reported its results only in the log, and any fixture
     * asserting on the state file read nothing. That made the whole probe suite
     * unusable on hardware, which is where it matters most. */
    if (state_pathp && *state_pathp) {
        if (save_state(ctx, env_obj, *state_pathp) != 0) {
            fprintf(stderr, "interactive: failed to save state to %s\n", *state_pathp);
        }
    }
    if (save_route_session(ctx, env_obj, opts,
                           active_specp ? *active_specp : NULL, route_stack) != 0) {
        fprintf(stderr, "interactive: failed to save route session\n");
    }
    printf("interactive_done events=%d taps=%d holds=%d swipes=%d drags=%d duration_ms=%lld\n",
           events, taps, holds, swipes, drags, monotonic_ms() - start);
    return 0;
}
#else

static int interactive_loop(JSRuntime **rtp, JSContext **ctxp, Runner *r, JSValue *modp,
                            JSValue *ctx_objp, JSValue *env_objp,
                            const Options *opts, char **state_pathp,
                            char **active_specp, char **active_widget_pathp,
                            RouteStack *route_stack) {
    /* No evdev here: the headless loop (no touch input). */
    return headless_loop(rtp, ctxp, r, modp, ctx_objp, env_objp, opts, state_pathp,
                         active_specp, active_widget_pathp, route_stack);
}
#endif /* __linux__ */

static void usage(const char *argv0) {
    fprintf(stderr,
            "Usage: %s [--stdlib path] [--module-root path] [--data-root path] [--params json] [--out-pgm path] [--out-ppm path] [--out-png path] [--color] [--font path] [--state path] [--scale n|--dpi n] [--hit id|--hit-seq id,id|--batch-hit id,id|--hit-seq 'x,y;id'|--press x,y|--tap x,y|--hold x,y|--swipe dir|--drag x1,y1:x2,y2 [--drag-steps n --step-ms n --after-ms n]|--interactive] [--hold-ms n] [--input /dev/input/eventN] [--trace-input] [--dump-zones] [--settle-ms n] [--cache-shared json|file.json] [--caps file.json] [--timeline file.json] [--duration-ms n] [--no-frame-report] [--hot-reload-ms n|--hot-reload-poll|--no-hot-reload] [--refresh bare|partial|full|none] [--full-refresh-first] [--full-refresh-every n] [--w px] [--h px] [--format 12h|24h|long|short] [--rescue rescue|choose [--rescue-info json]] widget.js\n",
            argv0);
}

/* Compose layer frames for `ms` the way the interactive loop does: frames C
 * makes on its own, plus the JS render a settle asks for. Every changed frame
 * goes through refresh_display, so BERRRY_KINDLE_REPORT_DIRTY counts them. */
static int pump_layer_frames(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                             JSValueConst env_obj, const Options *opts, char **state_pathp,
                             char **active_specp, RouteStack *route_stack, int ms) {
    long long deadline = monotonic_ms() + ms;
    do {
        int wait = berrry_layers_wait_ms(r);
        if (r->pending_render) {
            r->pending_render = 0;
            set_env_input(ctx, env_obj, NULL, 0, 0, 0);
            if (render_persist_frame_to_state_report(ctx, r, *modp, ctx_obj, env_obj, opts,
                                                     *state_pathp, opts->report_each_frame,
                                                     active_specp ? *active_specp : NULL,
                                                     route_stack) != 0)
                return -1;
            wait = berrry_layers_wait_ms(r);
        }
        if (wait == 0 && berrry_layers_frame(r)) refresh_display(r);
        usleep(4000);
    } while (monotonic_ms() < deadline);
    return 0;
}

/* --drag with --drag-steps: a finger that moves in N samples, then lifts. */
static int stepped_drag(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                        JSValueConst env_obj, const Options *opts, char **state_pathp,
                        char **active_specp, char **active_widget_pathp,
                        RouteStack *route_stack) {
    int sx = opts->drag_start_x, sy = opts->drag_start_y;
    int ex = opts->drag_end_x, ey = opts->drag_end_y;
    int n = opts->drag_steps;
    int step_ms = opts->drag_step_ms > 0 ? opts->drag_step_ms : 16;
    int count = 0;
    /* A finger lands on a screen that is already drawn. */
    set_env_input(ctx, env_obj, NULL, 0, 0, 0);
    if (render_persist_frame_to_state_report(ctx, r, *modp, ctx_obj, env_obj, opts, *state_pathp,
                                             0, active_specp ? *active_specp : NULL,
                                             route_stack) != 0)
        return -1;
    GestureTarget target;
    gesture_target_at(r, sx, sy, &target);
    for (int i = 1; i <= n; i++) {
        int x = sx + (ex - sx) * i / n, y = sy + (ey - sy) * i / n;
        printf("drag_step=%d x=%d y=%d\n", i, x, y);
        fflush(stdout);
        if (dispatch_touch_drag(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp, active_specp,
                                active_widget_pathp, route_stack, sx, sy, x, y, 0, NULL,
                                &target) != 0)
            return -1;
        if (pump_layer_frames(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp, active_specp,
                              route_stack, step_ms) != 0)
            return -1;
    }
    /* The frame with the finger still down: a page swipe's mid-drag look. */
    const char *held_png = getenv("BERRRY_DRAG_HELD_PNG");
    if (held_png && *held_png && write_png(r, held_png) == 0)
        printf("drag_held_png=%s\n", held_png);
    printf("drag_release\n");
    fflush(stdout);
    if (dispatch_touch_drag(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp, active_specp,
                            active_widget_pathp, route_stack, sx, sy, ex, ey, 1, &count,
                            &target) != 0)
        return -1;
    if (pump_layer_frames(ctx, r, modp, ctx_obj, env_obj, opts, state_pathp, active_specp,
                          route_stack, opts->after_ms > 0 ? opts->after_ms : 600) != 0)
        return -1;
    printf("drag_done\n");
    fflush(stdout);
    set_env_input(ctx, env_obj, NULL, 0, 0, 0);
    return render_persist_frame_to_state_report(ctx, r, *modp, ctx_obj, env_obj, opts,
                                                *state_pathp, opts->report_each_frame,
                                                active_specp ? *active_specp : NULL, route_stack);
}

/* ---- --timeline: a conformance timeline on the virtual clock -------------
 * hosts/web/conform/README.md pins the format; docs/web-conformance.md the why.
 * The runner plays `events` in order. Before each one the virtual clock
 * steps (clock.dt, default 16 ms) up to the event's `t`, and every step
 * runs what the interactive loop would: jobs, http, services, a due
 * env.timer/env.timeout, a pending render, a layer frame. Nothing here
 * waits on the wall clock, so a run is the same every time.
 *   {"t": ms}                          advance only
 *   {"t": ms, "tap": "zone_id"}        a tap on a hit zone id
 *   {"t": ms, "tapAt": [x, y]}         a tap at a point
 *   {"t": ms, "key": "Escape"}         a key (DOM key names, or one char)
 *   {"t": ms, "swipe": "left"}         a quarter-screen swipe
 *   {"t": ms, "drag": [x1,y1,x2,y2], "steps": 8, "dragEnd": true}
 *                                      a finger moving in `steps` samples,
 *                                      one clock step apart, then lifting
 *   {"t": ms, "settle": true}          step until nothing is pending
 *                                      (layers idle, no render queued), at
 *                                      most `settleMax` ms (default 5000)
 * Each event's records start with a {"mark":"e<i>"} line in every trace
 * stream ("open" before the first frame, "end" after the last event). */
typedef struct {
    JSContext *ctx;
    Runner *r;
    JSValue *modp;
    JSValueConst ctx_obj, env_obj;
    const Options *opts;
    char **state_pathp, **active_specp, **active_widget_pathp;
    RouteStack *route_stack;
    int dt;
    long long next_timer;
} Timeline;

static int tl_int(JSContext *ctx, JSValueConst obj, const char *name, int def) {
    JSValue v = JS_GetPropertyStr(ctx, obj, name);
    int out = def;
    if (JS_IsNumber(v)) JS_ToInt32(ctx, &out, v);
    JS_FreeValue(ctx, v);
    return out;
}

static void tl_arm_timer(Timeline *t) {
    t->next_timer = t->r->timer_ms > 0 ? monotonic_ms() + t->r->timer_ms : 0;
}

static int tl_render(Timeline *t) {
    set_env_input(t->ctx, t->env_obj, NULL, 0, 0, 0);
    int rc = render_persist_frame_to_state_report(t->ctx, t->r, *t->modp, t->ctx_obj, t->env_obj,
                                                  t->opts, *t->state_pathp, 0,
                                                  *t->active_specp, t->route_stack);
    tl_arm_timer(t);
    return rc;
}

/* One clock step's worth of host work. */
static int tl_tick(Timeline *t) {
    Runner *r = t->r;
    drain_jobs(t->ctx);
    http_pump(t->ctx, r);
    if (services_tick(t->ctx)) r->pending_render = 1;
    if (t->next_timer > 0 && monotonic_ms() >= t->next_timer) r->pending_render = 1;
    int wait = berrry_layers_wait_ms(r);
    if (r->pending_render) {
        r->pending_render = 0;
        if (tl_render(t) != 0) return -1;
        wait = berrry_layers_wait_ms(r);
    }
    if (wait == 0 && berrry_layers_frame(r)) refresh_display(r);
    return 0;
}

static int tl_advance_to(Timeline *t, long long target) {
    long long now = berrry_vclock_rel();
    while (now < target) {
        now = now + t->dt < target ? now + t->dt : target;
        berrry_vclock_set(now);
        if (tl_tick(t) != 0) return -1;
    }
    return 0;
}

static int tl_step(Timeline *t) {
    berrry_vclock_set(berrry_vclock_rel() + t->dt);
    return tl_tick(t);
}

static void tl_key_hit(const char *key, char *out, size_t n) {
    static const char *const map[][2] = {
        {"Escape", "escape"}, {"Enter", "enter"}, {"Backspace", "backspace"},
        {"ArrowLeft", "left"}, {"ArrowRight", "right"}, {"ArrowUp", "up"},
        {"ArrowDown", "down"}, {"Tab", "tab"}, {"BackTab", "backtab"},
        {"PageUp", "pageup"}, {"PageDown", "pagedown"}, {"Home", "home"},
        {"End", "end"}, {"Delete", "delete"}, {"Back", "back"}, {" ", "space"},
        {"Space", "space"}, {NULL, NULL}
    };
    for (int i = 0; map[i][0]; i++) {
        if (strcmp(key, map[i][0]) == 0) { snprintf(out, n, "kbd:%s", map[i][1]); return; }
    }
    snprintf(out, n, "kbd:%s", key);
}

static int tl_drag(Timeline *t, int sx, int sy, int ex, int ey, int n, int end) {
    GestureTarget target;
    gesture_target_at(t->r, sx, sy, &target);
    if (n < 1) n = 1;
    for (int i = 1; i <= n; i++) {
        int x = sx + (ex - sx) * i / n, y = sy + (ey - sy) * i / n;
        if (dispatch_touch_drag(t->ctx, t->r, t->modp, t->ctx_obj, t->env_obj, t->opts,
                                t->state_pathp, t->active_specp, t->active_widget_pathp,
                                t->route_stack, sx, sy, x, y, 0, NULL, &target) != 0)
            return -1;
        if (tl_step(t) != 0) return -1;
    }
    if (!end) return 0;
    int count = 0;
    return dispatch_touch_drag(t->ctx, t->r, t->modp, t->ctx_obj, t->env_obj, t->opts,
                               t->state_pathp, t->active_specp, t->active_widget_pathp,
                               t->route_stack, sx, sy, ex, ey, 1, &count, &target);
}

static int tl_event(Timeline *t, JSValueConst ev) {
    JSContext *ctx = t->ctx;
    int rc = 0;
    JSValue v;
    if (!JS_IsUndefined(v = JS_GetPropertyStr(ctx, ev, "tap"))) {
        const char *id = JS_ToCString(ctx, v);
        if (id) {
            rc = dispatch_hit_sequence(ctx, t->r, t->modp, t->ctx_obj, t->env_obj, t->opts,
                                       t->state_pathp, t->active_specp, t->active_widget_pathp,
                                       t->route_stack, id);
            JS_FreeCString(ctx, id);
        }
    } else if (JS_FreeValue(ctx, v), !JS_IsUndefined(v = JS_GetPropertyStr(ctx, ev, "tapAt"))) {
        char step[64];
        snprintf(step, sizeof(step), "%d,%d;", tl_int(ctx, v, "0", 0), tl_int(ctx, v, "1", 0));
        rc = dispatch_hit_sequence(ctx, t->r, t->modp, t->ctx_obj, t->env_obj, t->opts,
                                   t->state_pathp, t->active_specp, t->active_widget_pathp,
                                   t->route_stack, step);
    } else if (JS_FreeValue(ctx, v), !JS_IsUndefined(v = JS_GetPropertyStr(ctx, ev, "key"))) {
        const char *key = JS_ToCString(ctx, v);
        if (key) {
            char hit[96];
            tl_key_hit(key, hit, sizeof(hit));
            /* dispatch_hit_sequence splits on ',' or ';': a ';' terminator
             * keeps a ',' key whole. */
            char step[100];
            snprintf(step, sizeof(step), "%s;", hit);
            rc = dispatch_hit_sequence(ctx, t->r, t->modp, t->ctx_obj, t->env_obj, t->opts,
                                       t->state_pathp, t->active_specp, t->active_widget_pathp,
                                       t->route_stack, step);
            JS_FreeCString(ctx, key);
        }
    } else if (JS_FreeValue(ctx, v), !JS_IsUndefined(v = JS_GetPropertyStr(ctx, ev, "swipe"))) {
        const char *dir = JS_ToCString(ctx, v);
        if (dir) {
            rc = dispatch_synthetic_swipe(ctx, t->r, t->modp, t->ctx_obj, t->env_obj, t->opts,
                                          t->state_pathp, t->active_specp, t->active_widget_pathp,
                                          t->route_stack, dir);
            JS_FreeCString(ctx, dir);
        }
    } else if (JS_FreeValue(ctx, v), !JS_IsUndefined(v = JS_GetPropertyStr(ctx, ev, "drag"))) {
        JSValue end = JS_GetPropertyStr(ctx, ev, "dragEnd");
        int lift = JS_IsUndefined(end) ? 1 : JS_ToBool(ctx, end);
        JS_FreeValue(ctx, end);
        rc = tl_drag(t, tl_int(ctx, v, "0", 0), tl_int(ctx, v, "1", 0),
                     tl_int(ctx, v, "2", 0), tl_int(ctx, v, "3", 0),
                     tl_int(ctx, ev, "steps", 8), lift);
    } else if (JS_FreeValue(ctx, v), !JS_IsUndefined(v = JS_GetPropertyStr(ctx, ev, "settle"))) {
        long long until = berrry_vclock_rel() + tl_int(ctx, ev, "settleMax", 5000);
        while (berrry_vclock_rel() < until && rc == 0) {
            rc = tl_step(t);
            if (!t->r->pending_render && berrry_layers_wait_ms(t->r) < 0) break;
        }
    } else {
        JS_FreeValue(ctx, v);
        v = JS_UNDEFINED;
    }
    JS_FreeValue(ctx, v);
    tl_arm_timer(t);
    /* Whatever the event queued lands in this same step. */
    if (rc == 0) rc = tl_tick(t);
    return rc;
}

/* state.json's engine half: the route top's env.state, every embedded
 * child's state, cacheShared and the route stack (run-c.sh adds the files
 * written). */
static int tl_dump_state(Timeline *t, const char *path) {
    JSContext *ctx = t->ctx;
    if (save_route_session(ctx, t->env_obj, t->opts, *t->active_specp, t->route_stack) != 0)
        return -1;
    JSValue out = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, out, "state", JS_GetPropertyStr(ctx, t->env_obj, "state"));
    JSValue kids = JS_GetPropertyStr(ctx, t->env_obj, "_embeddedState");
    JSValue clean = JS_NewObject(ctx);
    JSPropertyEnum *props = NULL;
    uint32_t count = 0;
    if (JS_IsObject(kids) &&
        JS_GetOwnPropertyNames(ctx, &props, &count, kids, JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) == 0) {
        for (uint32_t i = 0; i < count; i++) {
            const char *key = JS_AtomToCString(ctx, props[i].atom);
            /* The overlay keyboard is the engine's, not the app's. */
            if (key && strncmp(key, "input.keyboard@", 15) != 0)
                JS_SetProperty(ctx, clean, JS_DupAtom(ctx, props[i].atom),
                               JS_GetProperty(ctx, kids, props[i].atom));
            if (key) JS_FreeCString(ctx, key);
            JS_FreeAtom(ctx, props[i].atom);
        }
        js_free(ctx, props);
    }
    JS_FreeValue(ctx, kids);
    JS_SetPropertyStr(ctx, out, "children", clean);
    JS_SetPropertyStr(ctx, out, "cacheShared", JS_GetPropertyStr(ctx, t->env_obj, "_cacheShared"));
    JSValue route = JS_NULL;
    if (t->opts->state_path) {
        char *rp = route_session_path_for_state(t->opts->state_path);
        size_t len = 0;
        char *json = rp ? read_file(rp, &len) : NULL;
        if (json) route = JS_ParseJSON(ctx, json, len, rp);
        if (JS_IsException(route)) { JSValue ex = JS_GetException(ctx); JS_FreeValue(ctx, ex); route = JS_NULL; }
        free(json);
        free(rp);
    }
    JS_SetPropertyStr(ctx, out, "route", route);
    int rc = save_json_value(ctx, out, path, "timeline state");
    JS_FreeValue(ctx, out);
    return rc;
}

static int run_timeline(JSContext *ctx, Runner *r, JSValue *modp, JSValueConst ctx_obj,
                        JSValueConst env_obj, const Options *opts, char **state_pathp,
                        char **active_specp, char **active_widget_pathp,
                        RouteStack *route_stack) {
    size_t len = 0;
    char *json = read_file(opts->timeline_path, &len);
    if (!json) { fprintf(stderr, "timeline: cannot read %s\n", opts->timeline_path); return -1; }
    JSValue tl = JS_ParseJSON(ctx, json, len, opts->timeline_path);
    free(json);
    if (!JS_IsObject(tl)) {
        dump_exception(ctx);
        fprintf(stderr, "timeline: %s is not a JSON object\n", opts->timeline_path);
        JS_FreeValue(ctx, tl);
        return -1;
    }
    Timeline t = { ctx, r, modp, ctx_obj, env_obj, opts, state_pathp, active_specp,
                   active_widget_pathp, route_stack, 16, 0 };
    JSValue clock = JS_GetPropertyStr(ctx, tl, "clock");
    if (JS_IsObject(clock)) t.dt = tl_int(ctx, clock, "dt", 16);
    JS_FreeValue(ctx, clock);
    if (t.dt < 1) t.dt = 1;
    JSValue fm = JS_GetPropertyStr(ctx, tl, "frames");
    const char *fms = JS_IsString(fm) ? JS_ToCString(ctx, fm) : NULL;
    int each = fms && strcmp(fms, "each") == 0;
    if (fms) JS_FreeCString(ctx, fms);
    JS_FreeValue(ctx, fm);
    const char *frames_dir = getenv("BERRRY_TIMELINE_FRAMES");

    int rc = 0;
    berrry_trace_mark("open");
    rc = tl_render(&t);
    if (rc == 0) rc = tl_tick(&t);
    JSValue events = JS_GetPropertyStr(ctx, tl, "events");
    int n = tl_int(ctx, events, "length", 0);
    for (int i = 0; i < n && rc == 0; i++) {
        JSValue ev = JS_GetPropertyUint32(ctx, events, (uint32_t)i);
        rc = tl_advance_to(&t, tl_int(ctx, ev, "t", (int)berrry_vclock_rel()));
        char label[32];
        snprintf(label, sizeof(label), "e%d", i);
        berrry_trace_mark(label);
        if (rc == 0) rc = tl_event(&t, ev);
        JS_FreeValue(ctx, ev);
        printf("timeline_event=%d t=%lld frame=%d hit_zones=%d\n", i, berrry_vclock_rel(),
               berrry_trace_frame(), r->hit_zone_count);
        if (rc == 0 && each && frames_dir && *frames_dir) {
            char path[1024];
            snprintf(path, sizeof(path), "%s/e%03d.png", frames_dir, i);
            write_png(r, path);
        }
    }
    JS_FreeValue(ctx, events);
    JS_FreeValue(ctx, tl);
    if (rc != 0) return rc;
    berrry_trace_mark("end");
    if (opts->out_png_path) write_png(r, opts->out_png_path);
    if (opts->out_pgm_path) write_pgm(r, opts->out_pgm_path);
    const char *state_out = getenv("BERRRY_TIMELINE_STATE");
    if (state_out && *state_out && tl_dump_state(&t, state_out) != 0) return -1;
    printf("timeline_done events=%d t=%lld frames=%d\n", n, berrry_vclock_rel(), berrry_trace_frame());
    return 0;
}

static int parse_drag_arg(const char *s, int *start_x, int *start_y, int *end_x, int *end_y) {
    if (!s || !*s) {
        return -1;
    }
    int sx = 0;
    int sy = 0;
    int ex = 0;
    int ey = 0;
    char tail = 0;
    if (sscanf(s, "%d,%d:%d,%d%c", &sx, &sy, &ex, &ey, &tail) != 4 &&
        sscanf(s, "%d,%d,%d,%d%c", &sx, &sy, &ex, &ey, &tail) != 4) {
        return -1;
    }
    if (sx < 0 || sy < 0 || ex < 0 || ey < 0) {
        return -1;
    }
    *start_x = sx;
    *start_y = sy;
    *end_x = ex;
    *end_y = ey;
    return 0;
}

static Options parse_options(int argc, char **argv) {
    Options opts;
    memset(&opts, 0, sizeof(opts));
    opts.fallback_w = 600;
    opts.fallback_h = 800;
    opts.param_format = NULL;
    opts.input_path = "/dev/input/event1";
    opts.report_each_frame = 1;
    opts.hold_ms = 500;
    opts.refresh_mode = parse_refresh_mode(getenv("BERRRY_KINDLE_REFRESH"), REFRESH_BARE);
    if (opts.refresh_mode < 0) {
        opts.refresh_mode = REFRESH_BARE;
    }
    opts.full_refresh_every = parse_positive_int(getenv("BERRRY_KINDLE_FULL_REFRESH_EVERY"));
    opts.full_refresh_first = parse_positive_int(getenv("BERRRY_KINDLE_FULL_REFRESH_FIRST")) > 0;
    opts.hot_reload = 1;
    const char *hot_reload_env = getenv("BERRRY_HOT_RELOAD");
    if (hot_reload_env && (strcmp(hot_reload_env, "0") == 0 ||
                           strcmp(hot_reload_env, "off") == 0 ||
                           strcmp(hot_reload_env, "false") == 0)) {
        opts.hot_reload = 0;
    }
    opts.hot_reload_force_poll = parse_positive_int(getenv("BERRRY_HOT_RELOAD_POLL")) > 0;
    opts.hot_reload_interval_ms = 1000;
    const char *hot_reload_ms_env = getenv("BERRRY_HOT_RELOAD_MS");
    if (hot_reload_ms_env && *hot_reload_ms_env) {
        int ms = atoi(hot_reload_ms_env);
        if (ms > 0) {
            opts.hot_reload_interval_ms = clamp_int(ms, 250, 5000);
        }
    }
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--stdlib") == 0 && i + 1 < argc) {
            opts.stdlib_path = argv[++i];
        } else if (strcmp(argv[i], "--module-root") == 0 && i + 1 < argc) {
            opts.module_root_path = argv[++i];
        } else if (strcmp(argv[i], "--data-root") == 0 && i + 1 < argc) {
            opts.data_root_path = argv[++i];
        } else if (strcmp(argv[i], "--params") == 0 && i + 1 < argc) {
            opts.params_json = argv[++i];
        } else if (strcmp(argv[i], "--out-pgm") == 0 && i + 1 < argc) {
            opts.out_pgm_path = argv[++i];
        } else if (strcmp(argv[i], "--out-ppm") == 0 && i + 1 < argc) {
            opts.out_ppm_path = argv[++i];
        } else if (strcmp(argv[i], "--out-png") == 0 && i + 1 < argc) {
            opts.out_png_path = argv[++i];
        } else if (strcmp(argv[i], "--color") == 0) {
            kindle_host.raster_color = 1;
        } else if (strcmp(argv[i], "--font") == 0 && i + 1 < argc) {
            opts.font_path = argv[++i];
        } else if (strcmp(argv[i], "--state") == 0 && i + 1 < argc) {
            opts.state_path = argv[++i];
        } else if (strcmp(argv[i], "--no-restore") == 0) {
            opts.no_restore = 1;
        } else if (strcmp(argv[i], "--hit") == 0 && i + 1 < argc) {
            opts.input_hit = argv[++i];
        } else if (strcmp(argv[i], "--batch-hit") == 0 && i + 1 < argc) {
            opts.input_batch_hit = argv[++i];
        } else if (strcmp(argv[i], "--hit-seq") == 0 && i + 1 < argc) {
            opts.input_hit_seq = argv[++i];
        } else if (strcmp(argv[i], "--swipe") == 0 && i + 1 < argc) {
            opts.input_swipe = argv[++i];
        } else if (strcmp(argv[i], "--drag") == 0 && i + 1 < argc) {
            opts.input_drag = argv[++i];
            if (parse_drag_arg(opts.input_drag, &opts.drag_start_x, &opts.drag_start_y,
                               &opts.drag_end_x, &opts.drag_end_y) != 0) {
                usage(argv[0]);
                exit(2);
            }
            opts.drag_enabled = 1;
        } else if (strcmp(argv[i], "--press") == 0 && i + 1 < argc) {
            opts.input_press = argv[++i];
            if (parse_tap_arg(opts.input_press, &opts.press_x, &opts.press_y) != 0) {
                usage(argv[0]);
                exit(2);
            }
            opts.press_enabled = 1;
        } else if (strcmp(argv[i], "--tap") == 0 && i + 1 < argc) {
            if (parse_tap_arg(argv[++i], &opts.tap_x, &opts.tap_y) != 0) {
                usage(argv[0]);
                exit(2);
            }
            opts.tap_enabled = 1;
        } else if (strcmp(argv[i], "--tap-repaint") == 0) {
            opts.tap_repaint = 1;
        } else if (strcmp(argv[i], "--trace-input") == 0) {
            opts.trace_input = 1;
        } else if (strcmp(argv[i], "--dump-zones") == 0) {
            opts.dump_zones = 1;
        } else if (strcmp(argv[i], "--broadcast-input") == 0) {
            opts.broadcast_input = 1;
        } else if (strcmp(argv[i], "--hold") == 0 && i + 1 < argc) {
            if (parse_tap_arg(argv[++i], &opts.hold_x, &opts.hold_y) != 0) {
                usage(argv[0]);
                exit(2);
            }
            opts.hold_enabled = 1;
        } else if (strcmp(argv[i], "--interactive") == 0) {
            opts.interactive = 1;
        } else if (strcmp(argv[i], "--hold-ms") == 0 && i + 1 < argc) {
            opts.hold_ms = atoi(argv[++i]);
            if (opts.hold_ms < 0) {
                opts.hold_ms = 0;
            }
        } else if (strcmp(argv[i], "--input") == 0 && i + 1 < argc) {
            opts.input_path = argv[++i];
        } else if (strcmp(argv[i], "--drag-steps") == 0 && i + 1 < argc) {
            opts.drag_steps = atoi(argv[++i]);
            if (opts.drag_steps < 0) opts.drag_steps = 0;
        } else if (strcmp(argv[i], "--step-ms") == 0 && i + 1 < argc) {
            opts.drag_step_ms = atoi(argv[++i]);
            if (opts.drag_step_ms < 0) opts.drag_step_ms = 0;
        } else if (strcmp(argv[i], "--after-ms") == 0 && i + 1 < argc) {
            opts.after_ms = atoi(argv[++i]);
            if (opts.after_ms < 0) opts.after_ms = 0;
        } else if (strcmp(argv[i], "--settle-ms") == 0 && i + 1 < argc) {
            opts.settle_ms = atoi(argv[++i]);
            if (opts.settle_ms < 0) {
                opts.settle_ms = 0;
            }
        } else if (strcmp(argv[i], "--cache-shared") == 0 && i + 1 < argc) {
            opts.cache_shared_json = argv[++i];
        } else if (strcmp(argv[i], "--fakes") == 0 && i + 1 < argc) {
            opts.fakes_path = argv[++i];
        } else if (strcmp(argv[i], "--caps") == 0 && i + 1 < argc) {
            opts.caps_path = argv[++i];
        } else if (strcmp(argv[i], "--timeline") == 0 && i + 1 < argc) {
            opts.timeline_path = argv[++i];
        } else if (strcmp(argv[i], "--duration-ms") == 0 && i + 1 < argc) {
            opts.duration_ms = atoi(argv[++i]);
            if (opts.duration_ms < 0) {
                opts.duration_ms = 0;
            }
        } else if (strcmp(argv[i], "--no-frame-report") == 0) {
            opts.report_each_frame = 0;
        } else if (strcmp(argv[i], "--no-hot-reload") == 0) {
            opts.hot_reload = 0;
        } else if (strcmp(argv[i], "--hot-reload-poll") == 0) {
            opts.hot_reload_force_poll = 1;
        } else if (strcmp(argv[i], "--hot-reload-ms") == 0 && i + 1 < argc) {
            int ms = atoi(argv[++i]);
            if (ms <= 0) {
                usage(argv[0]);
                exit(2);
            }
            opts.hot_reload_interval_ms = clamp_int(ms, 250, 5000);
        } else if (strcmp(argv[i], "--refresh") == 0 && i + 1 < argc) {
            opts.refresh_mode = parse_refresh_mode(argv[++i], -1);
            if (opts.refresh_mode < 0) {
                usage(argv[0]);
                exit(2);
            }
        } else if (strcmp(argv[i], "--no-refresh") == 0) {
            opts.refresh_mode = REFRESH_NONE;
        } else if (strcmp(argv[i], "--full-refresh-first") == 0) {
            opts.full_refresh_first = 1;
        } else if (strcmp(argv[i], "--full-refresh-every") == 0 && i + 1 < argc) {
            opts.full_refresh_every = atoi(argv[++i]);
            if (opts.full_refresh_every < 0) {
                opts.full_refresh_every = 0;
            }
        } else if (strcmp(argv[i], "--scale") == 0 && i + 1 < argc) {
            opts.scale_override = strtod(argv[++i], NULL);
        } else if (strcmp(argv[i], "--dpi") == 0 && i + 1 < argc) {
            opts.dpi_override = atoi(argv[++i]);
        } else if (strcmp(argv[i], "--w") == 0 && i + 1 < argc) {
            opts.fallback_w = atoi(argv[++i]);
        } else if (strcmp(argv[i], "--h") == 0 && i + 1 < argc) {
            opts.fallback_h = atoi(argv[++i]);
        } else if (strcmp(argv[i], "--format") == 0 && i + 1 < argc) {
            opts.param_format = argv[++i];
        } else if (strcmp(argv[i], "--rescue") == 0 && i + 1 < argc) {
            /* Render the built-in rescue screen (engine/boot.h): "rescue" or
             * "choose" (the first-launch chooser). No widget path needed. */
            static char info[512];
            const char *screen = argv[++i];
            opts.rescue = 1;
            snprintf(info, sizeof(info),
                     "{\"screen\":\"%s\",\"reason\":\"manual\",\"mode\":\"dev\"}", screen);
            if (!opts.rescue_info) opts.rescue_info = info;
            if (!opts.widget_path) opts.widget_path = "rescue";
        } else if (strcmp(argv[i], "--rescue-info") == 0 && i + 1 < argc) {
            /* Full env.rescue JSON (berrry_rescue_info_json's shape). */
            opts.rescue_info = argv[++i];
        } else if (argv[i][0] == '-') {
            usage(argv[0]);
            exit(2);
        } else {
            opts.widget_path = argv[i];
        }
    }
    if (!opts.widget_path) {
        usage(argv[0]);
        exit(2);
    }
    return opts;
}
/* ---- BerrryHost: display ---------------------------------------------- */

/* Map /dev/fb0 when there is one. 0 = no panel (host smoke build, or a Kindle
 * without fb0): the engine allocates the fallback RAM buffer instead. */
static int kindle_display_open(Runner *r, int fallback_w, int fallback_h) {
    (void)fallback_w;
    (void)fallback_h;
#ifdef __linux__
    /* Offscreen render (vibe-testbed): keep --w/--h and leave the panel alone. */
    const char *no_fb = getenv("BERRRY_NO_FB");
    if (no_fb && *no_fb && strcmp(no_fb, "0") != 0) return 0;
    int fd = open("/dev/fb0", O_RDWR);
    if (fd < 0) {
        return 0;
    }

    struct fb_fix_screeninfo fix;
    struct fb_var_screeninfo var;
    memset(&fix, 0, sizeof(fix));
    memset(&var, 0, sizeof(var));
    if (ioctl(fd, FBIOGET_FSCREENINFO, &fix) != 0 ||
        ioctl(fd, FBIOGET_VSCREENINFO, &var) != 0 ||
        var.bits_per_pixel != 8) {
        close(fd);
        return -1;
    }

    size_t map_len = fix.smem_len;
    if (map_len == 0) {
        map_len = (size_t)fix.line_length * (size_t)var.yres_virtual;
    }
    unsigned char *base = mmap(NULL, map_len, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (base == MAP_FAILED) {
        close(fd);
        return -1;
    }

    /* Draw into ordinary RAM, not straight into the mapped framebuffer. The
     * mapping is uncached device memory: reading it back for the dirty diff
     * measured ~8MB/s on device (519ms for one 2MB frame), and every pixel
     * write was paying the same penalty. The engine renders into its RGBA32
     * raster (r->base, allocated after we return) and sync_shadow converts
     * only the changed regions to gray into the mapping at refresh time. */
    r->fb_map = base;
    r->map_len = map_len;
    r->width = (int)var.xres;
    r->height = (int)var.yres;
    r->stride = (int)fix.line_length;
    r->bpp = (int)var.bits_per_pixel;
    r->xoffset = (int)var.xoffset;
    r->yoffset = (int)var.yoffset;
    r->fd = fd;
    r->has_fb = 1;
    return 1;
#else
    (void)r;
    return 0;
#endif
}

static void kindle_display_close(Runner *r) {
    if (r->has_fb && r->fb_map) {
        msync(r->fb_map, r->map_len, MS_ASYNC);
        fsync(r->fd);
        munmap(r->fb_map, r->map_len);
        close(r->fd);
        r->fb_map = NULL;
    }
}

/* ---- BerrryHost: identity + capabilities ------------------------------ */

#define KINDLE_LIPC_SET "/usr/bin/lipc-set-prop"
static void kindle_describe(JSContext *ctx, Runner *r, JSValue system, JSValue caps) {
#ifdef BERRRY_VERSION_NAME
    /* git describe + commit count, baked in by build-berrry-js-runner.sh. */
    berrry_set_version(ctx, system, BERRRY_VERSION_NAME, BERRRY_VERSION_CODE);
#else
    (void)system;
#endif
    JS_SetPropertyStr(ctx, caps, "kindle", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, caps, "framebuffer", JS_NewBool(ctx, r->has_fb ? 1 : 0));
    JS_SetPropertyStr(ctx, caps, "eink", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, caps, "network", JS_NewBool(ctx, access(resolve_curl(), X_OK) == 0));
    JS_SetPropertyStr(ctx, caps, "pty", JS_NewBool(ctx, BERRRY_HAVE_PTY ? 1 : 0));
    JS_SetPropertyStr(ctx, caps, "terminal", JS_NewBool(ctx, BERRRY_HAVE_PTY ? 1 : 0));
    /* Plain Linux: nothing suspends the runner while powerd keeps the
     * screensaver off, which berrry-os-kual.sh does for the whole run (and
     * restores after), so agents and timers keep going with the screen idle. */
    int lipc = access(KINDLE_LIPC_SET, X_OK) == 0;
    JS_SetPropertyStr(ctx, caps, "bgAgent", JS_NewBool(ctx, lipc));
    JS_SetPropertyStr(ctx, caps, "bgTimer", JS_NewBool(ctx, lipc));
}

/* ---- BerrryHost: terminals (forkpty, hosts/pty_posix.c) --------------- */

#if BERRRY_HAVE_PTY
static int kindle_term_alive(BerrryTerminal *t) { return berrry_pty_alive(t); }
/* SIGHUP the shell's process group, then SIGKILL if it lingers. */
static void kindle_term_stop(BerrryTerminal *t) { berrry_pty_stop(t); }
#else   /* the library build (iOS vibe-testbed) never starts a shell */
static int kindle_term_alive(BerrryTerminal *t) { (void)t; return 0; }
static void kindle_term_stop(BerrryTerminal *t) { (void)t; }
#endif

static int term_shell_needs_sh_handoff(const char *shell) {
    const char *prefix = "/mnt/us/extensions/berrry-os/bin/";
    return shell && strncmp(shell, prefix, strlen(prefix)) == 0;
}

static const char *term_select_shell(const char *requested) {
    static const char *fallbacks[] = {
        "/mnt/us/extensions/berrry-os/bin/berrry-alpine-shell",
        "/bin/sh",
        "/usr/bin/sh",
        "/usr/bin/env",
        NULL
    };
    if (requested && *requested) {
        if (access(requested, X_OK) == 0 ||
            (term_shell_needs_sh_handoff(requested) && access(requested, R_OK) == 0)) {
            return requested;
        }
    }
    for (int i = 0; fallbacks[i]; i++) {
        if (access(fallbacks[i], X_OK) == 0 ||
            (term_shell_needs_sh_handoff(fallbacks[i]) && access(fallbacks[i], R_OK) == 0)) {
            return fallbacks[i];
        }
    }
    return requested && *requested ? requested : "/bin/sh";
}

static int kindle_term_start(BerrryTerminal *t, const char *requested_shell) {
    const char *shell = term_select_shell(requested_shell);
    int shell_on_noexec_mntus = term_shell_needs_sh_handoff(shell);

#if BERRRY_HAVE_PTY
    pid_t pid = berrry_pty_fork(t);
    if (pid < 0) return -1;
    if (pid == 0) {
        setenv("TERM", "xterm-256color", 1);
        setenv("COLORTERM", "0", 1);
        setenv("HOME", "/mnt/us", 1);
        setenv("BERRRY_OS", "kindle", 1);
        setenv("PATH", "/mnt/us/extensions/berrry-os/bin:/bin:/usr/bin:/usr/sbin:/sbin", 1);
        if (shell_on_noexec_mntus) {
            execl("/bin/sh", "sh", shell, (char *)NULL);
        } else if (strcmp(shell, "/usr/bin/env") == 0) {
            execl(shell, "env", "sh", (char *)NULL);
        } else {
            execl(shell, shell, (char *)NULL);
        }
        _exit(127);
    }
    return 0;
#else
    errno = ENOSYS;
    (void)t;
    (void)shell;
    (void)shell_on_noexec_mntus;
    return -1;
#endif
}

#if BERRRY_HAVE_PTY
static int kindle_term_write(BerrryTerminal *t, const char *data, size_t len) {
    return berrry_pty_write(t, data, len);
}
static void kindle_term_reply(BerrryTerminal *t, const char *data, size_t len) {
    (void)write(t->master_fd, data, len);
}
static void kindle_term_resize(BerrryTerminal *t, int cols, int rows) {
    (void)cols;
    (void)rows;
    berrry_pty_resize(t);
}
#else
static int kindle_term_write(BerrryTerminal *t, const char *data, size_t len) {
    (void)t; (void)data; (void)len;
    return 0;
}
static void kindle_term_reply(BerrryTerminal *t, const char *data, size_t len) {
    (void)t; (void)data; (void)len;
}
static void kindle_term_resize(BerrryTerminal *t, int cols, int rows) {
    (void)t; (void)cols; (void)rows;
}
#endif

#if BERRRY_HAVE_PTY
/* The control protocol's terminal.run (engine/bcp.c; the Kindle is always
 * Dev): `/bin/sh -c command` with the terminal's HOME/PATH, on a worker
 * thread. The library build (iOS vibe-testbed) has no fork and no hook. */
static int kindle_run_command(const BerrryRunRequest *req, BerrryRunResult *res) {
    struct stat st;
    const char *home = "/mnt/us";
    if (stat(home, &st) != 0 || !S_ISDIR(st.st_mode)) home = getenv("HOME");   /* the Mac host runner */
    if (!home || !*home) home = "/";
    BerrryEnvp env;
    memset(&env, 0, sizeof(env));
    berrry_envp_inherit(&env);
    berrry_envp_set(&env, "HOME", home, 1);
    berrry_envp_set(&env, "BERRRY_OS", "kindle", 1);
    berrry_envp_set(&env, "PATH", "/mnt/us/extensions/berrry-os/bin:/bin:/usr/bin:/usr/sbin:/sbin", 1);
    berrry_envp_set(&env, "TERM", "dumb", 1);
    berrry_envp_set(&env, "PAGER", "cat", 1);
    int rc = berrry_posix_run(req, res, "/bin/sh", &env, home);
    berrry_envp_free(&env);
    return rc;
}
#endif

/* env.wine (engine/wine/wine_env.c, docs/berrry-wine.md): a build with the
 * wasm2c-compiled Windows guest links a strong berrry_wine_install; every
 * other build gets this no-op, so env.wine stays absent. */
__attribute__((weak)) void berrry_wine_install(JSContext *ctx, JSValue env) {
    (void)ctx; (void)env;
}

static void kindle_install_env(JSContext *ctx, JSValue env) {
    berrry_wine_install(ctx, env);
}

/* A GL thread for the wine guest's GPU stream executor: the Mac host build
 * links hosts/kindle/gl_worker_cgl.c (an offscreen GL 3.3 core context on
 * its own thread); the Kindle has no GL, so it gets NULL here and the guest
 * keeps its software paths. */
typedef void (*KindleGlPost)(void (*fn)(void *arg), void *arg);
__attribute__((weak)) KindleGlPost berrry_gl_worker_poster(void) { return NULL; }

/* No PCM output here (the wine mixer runs on the wall clock), but its thread
 * still has to keep time while the guest's threads and GL load every core:
 * on the Mac host runner it was descheduled for 70-110 ms at a time. */
#include <sys/resource.h>
#ifdef __linux__
#include <sys/syscall.h>
#include <unistd.h>
#endif
static void kindle_pcm_thread_begin(void) {
#ifdef __APPLE__
    pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0);
#elif defined(__linux__)
    setpriority(PRIO_PROCESS, (id_t)syscall(SYS_gettid), -10);
#endif
}

/* Not const: --color (a host-smoke switch) flips raster_color so a Mac run
 * can render the way an RGB host would. */
static BerrryHost kindle_host = {
    .name = "kindle",
    .display_open = kindle_display_open,
    .display_close = kindle_display_close,
    .present = refresh_display,
    .battery_percent = read_battery_percent,
    .describe = kindle_describe,
    .env_layers = 1,
    /* E-ink: to()/settles land in one frame, a drag leaves the page in place
     * until release, C frames are throttled (BERRRY_INK_FRAME_MS). The damage
     * rect of each C frame narrows the dirty diff, so the eips partial
     * refresh covers only what the layers changed. */
    .layer_cadence = LAYER_CADENCE_INK,
    .http = kindle_http,
    /* Android's /sdcard/berry-os/ is the Kindle's user storage; the
     * extension's data dir is also a valid absolute env.fs write path. */
    .fs_user_root = "/mnt/us",
    .fs_data_alias = "/mnt/us/extensions/berrry-os/data",
    .term_start = kindle_term_start,
    .term_alive = kindle_term_alive,
    .term_stop = kindle_term_stop,
    .term_write = kindle_term_write,
    .term_reply = kindle_term_reply,
    .term_resize = kindle_term_resize,
#if BERRRY_HAVE_PTY
    .run_command = kindle_run_command,
#endif
    .js_interrupt = kindle_js_interrupt,
    .on_main_thread = kindle_on_main_thread,
    .install_env = kindle_install_env,
    .pcm_thread_begin = kindle_pcm_thread_begin,
};

/* ---- the runner thread: no widget JS on main ---------------------------------
 * The rule on every host (docs/threading.md): interpreted code never runs on
 * the main thread. main() only starts runner_main() on an 8MB thread and
 * keeps the signals (sigwait). In interactive mode (the KUAL service) a
 * SIGTERM/SIGINT raises g_stop_requested, kicks the loop out of poll() with
 * SIGUSR2, and if JS has not come back within STOP_GRACE_MS (a widget
 * spinning in a loop, a terminal flood) the QuickJS interrupt aborts the
 * script, so a service stop always completes. In the scripted modes (--hit,
 * --hit-seq, --out-pgm, settle: deterministic, one thread as before) a stop
 * signal kills the process, as it always did. Everything else -- evdev,
 * PTYs, curl children, inotify and the panel refresh -- is the runner
 * thread's one poll() loop. */
#define STOP_GRACE_MS 3000
static volatile long long g_js_deadline;   /* 0: no deadline */
static volatile int g_interactive;          /* the runner is in the service loop */
static pthread_t g_main_thread;
static int g_runner_threaded;               /* runner_main is on its own thread */

typedef struct { int argc; char **argv; int status; } RunnerJob;
static int runner_main(int argc, char **argv);

static int kindle_js_interrupt(void) {
    long long deadline = g_js_deadline;
    return deadline && monotonic_ms() > deadline;
}

/* main() only waits for the runner thread; when that thread could not be
 * started, runner_main runs on main on purpose and there is nothing to check. */
static int kindle_on_main_thread(void) {
    return g_runner_threaded && pthread_equal(pthread_self(), g_main_thread);
}

static void wake_signal(int signo) { (void)signo; }  /* only to EINTR poll() */

static void *runner_thread(void *arg) {
    RunnerJob *job = arg;
    job->status = runner_main(job->argc, job->argv);
    fflush(stdout);
    pthread_kill(g_main_thread, SIGUSR1);   /* done: main stops waiting */
    return NULL;
}

#ifdef BERRRY_RUNNER_LIBRARY
static int lib_js_interrupt(void) { return g_lib_cancelled && g_lib_cancelled(); }
static void lib_report_error(const char *line) { fprintf(g_lib_err, "%s\n", line); fflush(g_lib_err); }

int berrry_runner_library_main(int argc, char **argv, FILE *out, FILE *err, int (*cancelled)(void));
int berrry_runner_library_main(int argc, char **argv, FILE *out, FILE *err, int (*cancelled)(void)) {
    g_lib_out = out; g_lib_err = err; g_lib_cancelled = cancelled;
    /* Process-wide engine state belongs to the live runner: no retained
     * layer engine (one per process), no wine guest, no services/bridge
     * (scripted mode starts neither). Gray raster like every scripted run. */
    kindle_host.env_layers = 0;
    kindle_host.install_env = NULL;
    kindle_host.raster_color = 0;
    kindle_host.js_interrupt = lib_js_interrupt;
    kindle_host.report_error = lib_report_error;
    g_runner_threaded = 0;
    g_interactive = 0;
    volatile int status;
    if (setjmp(g_lib_exit)) status = g_lib_exit_status;
    else status = runner_main(argc, argv);
    fflush(out);
    fflush(err);
    berrry_engine_set_thread_host(NULL);
    return status;
}
#else
int main(int argc, char **argv) {
    setvbuf(stdout, NULL, _IOLBF, 0);
    /* Blocked here, so blocked on the runner thread too: main takes them. */
    sigset_t waitset;
    sigemptyset(&waitset);
    sigaddset(&waitset, SIGTERM);
    sigaddset(&waitset, SIGINT);
    sigaddset(&waitset, SIGUSR1);
    pthread_sigmask(SIG_BLOCK, &waitset, NULL);
    struct sigaction wake;
    memset(&wake, 0, sizeof(wake));
    wake.sa_handler = wake_signal;     /* no SA_RESTART: poll() returns EINTR */
    sigemptyset(&wake.sa_mask);
    sigaction(SIGUSR2, &wake, NULL);

    g_main_thread = pthread_self();
    RunnerJob job = { argc, argv, 1 };
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setstacksize(&attr, 8 * 1024 * 1024);
    pthread_t runner;
    g_runner_threaded = 1;
    int rc = pthread_create(&runner, &attr, runner_thread, &job);
    pthread_attr_destroy(&attr);
    if (rc != 0) {
        /* No thread: the old single-threaded runner, signals by handler. */
        g_runner_threaded = 0;
        fprintf(stderr, "runner thread: %s; running on main\n", strerror(rc));
        pthread_sigmask(SIG_UNBLOCK, &waitset, NULL);
        return runner_main(argc, argv);
    }
    for (;;) {
        int signo = 0;
        if (sigwait(&waitset, &signo) != 0) continue;
        if (signo == SIGUSR1) break;
        if (!g_interactive) {
            /* Scripted run: die the way it always did. */
            signal(signo, SIG_DFL);
            pthread_sigmask(SIG_UNBLOCK, &waitset, NULL);
            raise(signo);
            continue;
        }
        if (!g_stop_requested) {
            g_stop_requested = 1;
            g_js_deadline = monotonic_ms() + STOP_GRACE_MS;
        }
        pthread_kill(runner, SIGUSR2);
    }
    pthread_join(runner, NULL);
    return job.status;
}
#endif /* BERRRY_RUNNER_LIBRARY */

static int runner_main(int argc, char **argv) {
#ifdef BERRRY_RUNNER_LIBRARY
    berrry_engine_set_thread_host(&kindle_host);
#else
    if (!kindle_host.gl_worker_post) kindle_host.gl_worker_post = berrry_gl_worker_poster();
    berrry_engine_set_host(&kindle_host);
#endif
    Options opts = parse_options(argc, argv);

    Runner r;
    if (initialize_runner(&r, &opts) != 0) return 1;

    printf("berrry-js-runner\n");
    printf("widget=%s\n", opts.widget_path);
    printf("stdlib=%s\n", opts.stdlib_path ? opts.stdlib_path : "(none)");
    printf("module_root=%s\n", r.module_root ? r.module_root : "(none)");
    printf("surface=%dx%d stride=%d bpp=%d fb=%s\n",
           r.width, r.height, r.stride, r.bpp, r.has_fb ? "yes" : "no");
    printf("screen_dpi=%d scale=%.3f source=%s physical=%dx%dmm\n",
           r.screen_dpi, r.ui_scale, r.dpi_source, r.screen_w_mm, r.screen_h_mm);
    printf("screen_geometry=corner:%d safe:%d,%d,%d,%d cutout:%d,%d,%d,%d\n",
           r.screen_corner_radius, r.screen_safe_left, r.screen_safe_top,
           r.screen_safe_right, r.screen_safe_bottom,
           r.screen_cutout_left, r.screen_cutout_top,
           r.screen_cutout_right, r.screen_cutout_bottom);
    printf("refresh=%s full_first=%d full_every=%d scheduler=%s\n",
           refresh_mode_name(r.refresh_mode), r.full_refresh_first, r.full_refresh_every,
           r.refresh_async ? "async-coalesced" : "synchronous");
    printf("hot_reload=%d interval_ms=%d force_poll=%d\n",
           r.hot_reload_enabled, r.hot_reload_interval_ms, opts.hot_reload_force_poll);
    printf("render_profile=%d\n", r.profile_render ? 1 : 0);
    printf("font=%s\n", r.font.loaded ? r.font.path : "bitmap fallback");
    printf("mono_font=%s\n", r.mono_font.loaded ? r.mono_font.path : "default fallback");
    printf("bold_font=%s\n", r.bold_font.loaded ? r.bold_font.path : "regular");
    printf("state=%s\n", opts.state_path ? opts.state_path : "(memory)");
    if (opts.fakes_path) printf("fakes=%s\n", opts.fakes_path);

    JSRuntime *rt = NULL;
    JSContext *ctx = NULL;
    int status = 1;
    JSValue ctx_obj = JS_UNDEFINED;
    JSValue env_obj = JS_UNDEFINED;
    JSValue mod = JS_UNDEFINED;
    GestureTarget tap_target;
    memset(&tap_target, 0, sizeof(tap_target));
    int tap_cancelled = 0;
    GestureTarget hold_target;
    memset(&hold_target, 0, sizeof(hold_target));
    char *active_state_path = NULL;
    char *active_spec = NULL;
    char *active_widget_path = NULL;
    RouteStack route_stack;
    memset(&route_stack, 0, sizeof(route_stack));

    /* A timeline runs on the virtual clock from before the first line of JS. */
    if (opts.timeline_path) berrry_vclock_start();
    if (create_js_context(&r, &rt, &ctx) != 0) {
        goto done;
    }
    if (load_js_app(ctx, &r, &opts, &mod, &ctx_obj, &env_obj,
                    &active_state_path, &active_spec, &active_widget_path,
                    &route_stack) != 0) {
        goto done;
    }

    if (opts.timeline_path) {
        if (run_timeline(ctx, &r, &mod, ctx_obj, env_obj, &opts, &active_state_path,
                         &active_spec, &active_widget_path, &route_stack) == 0)
            status = 0;
        goto done;
    }

    if (opts.interactive) {
        g_stop_requested = 0;
        init_hot_reload_watch(&r, &opts);
        if (!g_runner_threaded) {
            struct sigaction stop_action;
            memset(&stop_action, 0, sizeof(stop_action));
            stop_action.sa_handler = request_stop_signal;
            sigemptyset(&stop_action.sa_mask);
            sigaction(SIGTERM, &stop_action, NULL);
            sigaction(SIGINT, &stop_action, NULL);
        }
        g_interactive = 1;
        /* The vibe-data network bridge: off unless BERRRY_BRIDGE_PORT or
         * <data>/bridge.conf names a port (engine/bridge_net.c). */
        {
            char *data_dir = r.data_root ? xstrdup(r.data_root)
                           : r.module_root ? join_path(r.module_root, "data") : NULL;
            (void)berrry_bridge_net_start(data_dir, data_dir, 1);
            free(data_dir);
        }
        /* The control protocol's local socket (engine/bcp.c): root (the
         * KUAL/ssh shell) and this process's own uid. BERRRY_BCP_SOCKET
         * renames it ("@name" abstract, else a path; "off" disables). On the
         * Mac host runner there are no abstract sockets: off unless named. */
        {
            const char *name = getenv("BERRRY_BCP_SOCKET");
#ifdef __linux__
            if (!name || !*name) name = "@berrry.kindle";
#endif
            if (name && *name && strcmp(name, "off") != 0) {
                unsigned uids[2] = { 0, (unsigned)getuid() };
                (void)berrry_bcp_listen_unix(name, uids, 2);
            }
        }
        set_env_input(ctx, env_obj, NULL, 0, 0, 0);
        if (render_persist_frame_to_state_report(ctx, &r, mod, ctx_obj, env_obj, &opts,
                                                 active_state_path, opts.report_each_frame,
                                                 active_spec, &route_stack) != 0) {
            goto done;
        }
        printf("render ok\n");
        printf("interactive=1\n");
        printf("js_thread=%d\n", g_runner_threaded);
        printf("hit_zones=%d dropped=%d\n", r.hit_zone_count, r.hit_zone_dropped);
        if (interactive_loop(&rt, &ctx, &r, &mod, &ctx_obj, &env_obj, &opts, &active_state_path,
                             &active_spec, &active_widget_path, &route_stack) != 0) {
            goto done;
        }
        flush_refresh_display(&r);
        printf("timer_ms=%d\n", r.timer_ms);
        if (opts.out_pgm_path) {
            printf("pgm=%s\n", opts.out_pgm_path);
        }
        status = 0;
        goto done;
    }

    /* Settle before any input resolves. One render to get the widget's async
     * machinery started (termStart, first http), then wait, then a second so
     * whatever arrived is on screen and in the zone list. */
    if (opts.settle_ms > 0) {
        set_env_input(ctx, env_obj, NULL, 0, 0, 0);
        if (render_frame(ctx, &r, mod, ctx_obj, env_obj) != 0) {
            goto done;
        }
        long long settle_deadline = monotonic_ms() + opts.settle_ms;
        long long next_timer = r.timer_ms > 0 ? monotonic_ms() + r.timer_ms : 0;
        while (monotonic_ms() < settle_deadline) {
            usleep(20000);
            /* A reply or a due timer renders, as on a device: work a widget
             * spreads over frames (the map decodes ~8 ms per VSYNC frame and
             * continues from env.timeout) has to finish before the capture. */
            int frame = http_pump(ctx, &r) > 0;
            if (next_timer > 0 && monotonic_ms() >= next_timer) frame = 1;
            /* PTY output repaints too, as on a device: a terminal schedules
             * follow-up work (the sign-in link settle) from the frame that
             * shows the output, not from one at the end of the window. */
            if (drain_terminal_output(&r) > 0) frame = 1;
            if (frame) {
                set_env_input(ctx, env_obj, NULL, 0, 0, 0);
                if (render_frame(ctx, &r, mod, ctx_obj, env_obj) != 0) {
                    goto done;
                }
                next_timer = r.timer_ms > 0 ? monotonic_ms() + r.timer_ms : 0;
            }
            /* A fixture-backed provider (--fakes) answers with no I/O at all,
             * so its whole chain lives in the job queue and http_pump has
             * nothing to report. Drain here too or the settle window passes
             * with the data still one microtask hop away. */
            drain_jobs(ctx);
            /* Layer frames C composes alone reach the panel like any other. */
            if (berrry_layers_wait_ms(&r) == 0 && berrry_layers_frame(&r)) refresh_display(&r);
        }
        set_env_input(ctx, env_obj, NULL, 0, 0, 0);
        if (render_frame(ctx, &r, mod, ctx_obj, env_obj) != 0) {
            goto done;
        }
        printf("settled_ms=%d hit_zones=%d\n", opts.settle_ms, r.hit_zone_count);
        fflush(stdout);
    }

    if (opts.input_batch_hit) {
        /* Synthetic entry into the BATCH dispatch path, which is otherwise
         * reachable only from a real evdev stream. Every other injected input
         * (--hit, --tap, --hit-seq) goes through the single-event path, so
         * anything the batch path does differently -- as the missing
         * back-by-default rule did -- is invisible to a host gate without
         * this. Comma-separated ids, all delivered in ONE batch, the way a
         * burst of taps arrives from the panel. */
        set_env_input(ctx, env_obj, NULL, 0, 0, 0);
        if (render_frame(ctx, &r, mod, ctx_obj, env_obj) != 0) {
            goto done;
        }
        InputEventBatch synth;
        memset(&synth, 0, sizeof(synth));
        char *copy = xstrdup(opts.input_batch_hit);
        for (char *cur = copy; cur && *cur; ) {
            char *comma = strchr(cur, ',');
            if (comma) *comma = '\0';
            if (*cur) input_batch_push_hit(&synth, cur, 0, 0, 0, "tap", 0, 0, NULL, NULL);
            cur = comma ? comma + 1 : NULL;
        }
        free(copy);
        printf("input_batch_hit=%s count=%d\n", opts.input_batch_hit, synth.count);
        fflush(stdout);
        if (dispatch_input_batch(ctx, &r, &mod, ctx_obj, env_obj, &opts, &active_state_path,
                                 &active_spec, &active_widget_path, &route_stack, &synth, 1) != 0) {
            goto done;
        }
    } else if (opts.input_hit_seq) {
        /* Same reason --hit renders first: without a frame on screen the very
         * first id in the sequence resolves against empty caches, so a row tap
         * that depends on render-published targets silently does nothing
         * (files row:0 returned render=0 on device before this). */
        set_env_input(ctx, env_obj, NULL, 0, 0, 0);
        if (render_frame(ctx, &r, mod, ctx_obj, env_obj) != 0) {
            goto done;
        }
        if (dispatch_hit_sequence(ctx, &r, &mod, ctx_obj, env_obj, &opts, &active_state_path,
                                  &active_spec, &active_widget_path, &route_stack,
                                  opts.input_hit_seq) != 0) {
            goto done;
        }
    } else if (opts.input_swipe) {
        if (dispatch_synthetic_swipe(ctx, &r, &mod, ctx_obj, env_obj, &opts, &active_state_path,
                                     &active_spec, &active_widget_path, &route_stack,
                                     opts.input_swipe) != 0) {
            goto done;
        }
    } else if (opts.press_enabled) {
        if (dispatch_synthetic_press(ctx, &r, mod, ctx_obj, env_obj,
                                     opts.press_x, opts.press_y) != 0) {
            goto done;
        }
    } else if (opts.drag_enabled && opts.drag_steps > 0) {
        if (stepped_drag(ctx, &r, &mod, ctx_obj, env_obj, &opts, &active_state_path,
                         &active_spec, &active_widget_path, &route_stack) != 0) {
            goto done;
        }
    } else if (opts.drag_enabled) {
        if (dispatch_synthetic_drag(ctx, &r, &mod, ctx_obj, env_obj, &opts, &active_state_path,
                                    &active_spec, &active_widget_path, &route_stack,
                                    opts.drag_start_x, opts.drag_start_y,
                                    opts.drag_end_x, opts.drag_end_y) != 0) {
            goto done;
        }
    } else {
        /* On device a frame is always on screen before a tap can land, so a
         * widget may legitimately rely on state its render published (hit-zone
         * targets, page counts). --hit injects an id with no such frame, so
         * render one first to match; --tap/--hold already do. */
        if (opts.input_hit && !opts.tap_enabled && !opts.hold_enabled) {
            set_env_input(ctx, env_obj, NULL, 0, 0, 0);
            if (render_frame(ctx, &r, mod, ctx_obj, env_obj) != 0) {
                goto done;
            }
        }
        if (opts.tap_enabled && !opts.input_hit) {
            set_env_input(ctx, env_obj, NULL, 0, 0, 0);
            if (render_frame(ctx, &r, mod, ctx_obj, env_obj) != 0) {
                goto done;
            }
            gesture_target_at(&r, opts.tap_x, opts.tap_y, &tap_target);
            /* The finger is notionally still down here. Repaint, then re-resolve:
             * if the zone under the start point changed, the press no longer
             * refers to what the user aimed at and must cancel rather than
             * activate whatever slid underneath. */
            if (opts.tap_repaint) {
                set_env_input(ctx, env_obj, NULL, 0, 0, 0);
                if (render_frame(ctx, &r, mod, ctx_obj, env_obj) != 0) {
                    goto done;
                }
                GestureTarget now;
                gesture_target_at(&r, opts.tap_x, opts.tap_y, &now);
                if (touch_target_changed(&tap_target, &now)) {
                    printf("tap_cancel=%d,%d was=%s now=%s\n", opts.tap_x, opts.tap_y,
                           tap_target.hit[0] ? tap_target.hit : "(none)",
                           now.hit[0] ? now.hit : "(none)");
                    fflush(stdout);
                    tap_cancelled = 1;
                }
            }
        }
        if (opts.hold_enabled && !opts.input_hit) {
            set_env_input(ctx, env_obj, NULL, 0, 0, 0);
            if (render_frame(ctx, &r, mod, ctx_obj, env_obj) != 0) {
                goto done;
            }
            gesture_target_at(&r, opts.hold_x, opts.hold_y, &hold_target);
        }

        int has_input = opts.input_hit || opts.tap_enabled || opts.hold_enabled;
        if (has_input) {
            const char *hit = opts.input_hit ? opts.input_hit :
                              (tap_target.hit[0] ? tap_target.hit : NULL);
            const GestureTarget *target = opts.input_hit ? NULL : &tap_target;
            int touch_active = opts.tap_enabled || opts.hold_enabled;
            int tx = opts.tap_enabled ? opts.tap_x : opts.hold_x;
            int ty = opts.tap_enabled ? opts.tap_y : opts.hold_y;
            const char *touch_type = opts.hold_enabled && !opts.tap_enabled ? "hold" : "tap";
            if (opts.hold_enabled && !opts.tap_enabled && !opts.input_hit) {
                hit = hold_target.hit[0] ? hold_target.hit : NULL;
                target = &hold_target;
            }
            if (tap_cancelled) {
                hit = NULL;
                touch_active = 0;
                touch_type = "cancel";
            }
            if (dispatch_hit_input_kind(ctx, &r, &mod, ctx_obj, env_obj, &opts, &active_state_path,
                                        &active_spec, &active_widget_path, &route_stack,
                                        hit, touch_active, tx, ty, target, touch_type, 1) != 0) {
                goto done;
            }
        }
    }

    if (render_persist_frame_to_state(ctx, &r, mod, ctx_obj, env_obj, &opts, active_state_path,
                                      active_spec, &route_stack) != 0) {
        goto done;
    }

    /* --after-ms: keep composing for a while after the input, the way the
     * interactive loop would (a nav slide, a settle), then draw the result. */
    if (opts.after_ms > 0 && !(opts.drag_enabled && opts.drag_steps > 0)) {
        if (pump_layer_frames(ctx, &r, &mod, ctx_obj, env_obj, &opts, &active_state_path,
                              &active_spec, &route_stack, opts.after_ms) != 0)
            goto done;
        printf("after_ms=%d\n", opts.after_ms);
        set_env_input(ctx, env_obj, NULL, 0, 0, 0);
        if (render_persist_frame_to_state_report(ctx, &r, mod, ctx_obj, env_obj, &opts,
                                                 active_state_path, opts.report_each_frame,
                                                 active_spec, &route_stack) != 0)
            goto done;
    }

    /* One-shot mode: let in-flight env.http requests land, then repaint. A
     * repaint may start the next requests (a TileJSON reply, then its tiles),
     * so follow a few rounds within the same deadline. */
    long long http_deadline = monotonic_ms() + 15000;
    for (int round = 0; round < 4 && r.http_active > 0 && monotonic_ms() < http_deadline; round++) {
        int settled = 0;
        while (r.http_active > 0 && monotonic_ms() < http_deadline) {
            struct pollfd hfds[MAX_HTTP_REQS];
            int hn = 0;
            for (int i = 0; i < MAX_HTTP_REQS; i++) {
                if (!r.http_reqs[i].active || r.http_reqs[i].fd < 0) continue;
                hfds[hn].fd = r.http_reqs[i].fd;
                hfds[hn].events = POLLIN | POLLHUP | POLLERR;
                hfds[hn].revents = 0;
                hn++;
            }
            if (hn == 0) break;
            if (poll(hfds, (nfds_t)hn, 250) < 0 && errno != EINTR) break;
            settled += http_pump(ctx, &r);
        }
        if (settled > 0 &&
            render_persist_frame_to_state(ctx, &r, mod, ctx_obj, env_obj, &opts, active_state_path,
                                          active_spec, &route_stack) != 0) {
            goto done;
        }
        printf("http_settled=%d pending=%d\n", settled, r.http_active);
    }

    printf("render ok\n");
    if (opts.input_hit) {
        printf("input_hit=%s\n", opts.input_hit);
    }
    if (opts.input_hit_seq) {
        printf("input_hit_seq=%s\n", opts.input_hit_seq);
    }
    if (opts.input_swipe) {
        printf("input_swipe=%s\n", opts.input_swipe);
    }
    if (opts.press_enabled) {
        printf("press=%d,%d\n", opts.press_x, opts.press_y);
    }
    if (opts.drag_enabled) {
        printf("drag=%d,%d:%d,%d\n",
               opts.drag_start_x, opts.drag_start_y, opts.drag_end_x, opts.drag_end_y);
    }
    if (opts.tap_enabled) {
        printf("tap=%d,%d hit=%s\n", opts.tap_x, opts.tap_y,
               tap_target.hit[0] ? tap_target.hit : "(none)");
    }
    if (opts.hold_enabled) {
        printf("hold=%d,%d hit=%s\n", opts.hold_x, opts.hold_y,
               hold_target.hit[0] ? hold_target.hit : "(none)");
    }
    printf("hit_zones=%d dropped=%d\n", r.hit_zone_count, r.hit_zone_dropped);
#ifdef BERRRY_RUNNER_LIBRARY
    /* --dump-zones prints from engine/runtime.c, whose printf is the process's
     * stdout, not the stream this call was handed: repeat the last frame's
     * zones here so the caller sees them (iOS widget surfaces read them). */
    if (r.dump_zones) {
        printf("zones=%d dropped=%d\n", r.hit_zone_count, r.hit_zone_dropped);
        for (int i = 0; i < r.hit_zone_count; i++)
            printf("zone id=%s rect=%d,%d,%d,%d owner=%s\n", r.hit_zones[i].id, r.hit_zones[i].x,
                   r.hit_zones[i].y, r.hit_zones[i].w, r.hit_zones[i].h,
                   r.hit_zones[i].owner[0] ? r.hit_zones[i].owner : "(top)");
    }
#endif
    printf("timer_ms=%d\n", r.timer_ms);
    if (opts.out_pgm_path) {
        printf("pgm=%s\n", opts.out_pgm_path);
    }
    status = 0;

done:
    berrry_bridge_net_stop();
    berrry_bcp_stop();
    /* Error exits may still have one eips child using the mapped framebuffer.
     * Reap it before unmapping; unlike flush_refresh_display(), do not submit a
     * possibly half-rendered pending frame after an error. */
    if (r.refresh_pid > 0) {
        (void)reap_refresh_child(&r, 1);
    }
    if (ctx) {
        http_free_all(ctx, &r);
    }
    free(r.clipboard_path);
    r.clipboard_path = NULL;
    hot_reload_watch_close(&r);
    free_js_context(&r, &rt, &ctx, &mod, &ctx_obj, &env_obj);
    if (r.terminals) {
        for (int i = 0; i < MAX_TERMINALS; i++) {
            term_destroy(&r.terminals[i]);
        }
        free(r.terminals);
        r.terminals = NULL;
    }
    free(active_state_path);
    free(active_spec);
    free(active_widget_path);
    route_stack_free(&route_stack);
    free(r.module_root);
    close_framebuffer(&r);
    return status;
}
