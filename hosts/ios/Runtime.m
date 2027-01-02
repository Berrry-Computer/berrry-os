#import <Foundation/Foundation.h>
#include "../android/jni/deeplink.h"
#include "Runtime.h"
/* The iOS host of the shared widget engine (engine/, docs/architecture.md).
 * The engine sources are compiled separately; this file fills the engine's
 * BerrryHost table (ios_host() at the bottom) and drives it from UIKit.
 * It is Foundation-only, so the Mac host (hosts/mac/, docs/mac-berrry-os.md)
 * runs it too: the few places the two differ (identity, capabilities,
 * terminal, pointer thresholds) are #if BERRRY_MAC, which only the Mac app
 * build sets (scripts/build-mac.sh). Not TARGET_OS_OSX: tools/ios/app-sweep
 * and http-smoke compile this file for macOS to run the iOS flavor. */
#include "../../engine/engine.h"
#include "../../engine/http_check.h"
#include "../../engine/boot.h"
#include "RescueHost.h"
#import "LayerPresenter.h"
#import "LayerGL.h"
#import "PCMPlayer.h"
#import "VirtualPaths.h"   // BerrryUserHome
#import "ObjcBridge.h"     // env.objc (DIY builds: BERRRY_OBJC_BRIDGE)
#include <pthread.h>
#include <stdatomic.h>

static const BerrryHost *ios_host(void);
static void tick_watchdog_start(void);
static int engine_ready;

/* BERRRY_STALL_PROBE=<ms>: log every wait on the JS thread or main longer
 * than that to Documents/stall.log (pull it with afcclient). Off: one
 * branch per call site. */
static int stall_ms = -1;
static FILE *stall_file;
static pthread_mutex_t stall_lock = PTHREAD_MUTEX_INITIALIZER;
static double stall_now(void) {
    struct timespec ts; clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec * 1000.0 + ts.tv_nsec / 1e6;
}
int berrry_stall_ms(void) {
    if (stall_ms < 0) {
        const char *v = getenv("BERRRY_STALL_PROBE");
        stall_ms = v ? atoi(v) : 0;
        if (stall_ms > 0) {
            NSString *path = [NSHomeDirectory() stringByAppendingPathComponent:@"Documents/stall.log"];
            stall_file = fopen(path.fileSystemRepresentation, "w");
            if (stall_file) setvbuf(stall_file, NULL, _IOLBF, 0); else stall_ms = 0;
        }
    }
    return stall_ms;
}
void berrry_stall_log(const char *what, double ms, const char *detail) {
    pthread_mutex_lock(&stall_lock);
    fprintf(stall_file, "%.0f %s %.1fms%s%s\n", stall_now(), what, ms, detail ? " " : "", detail ? detail : "");
    pthread_mutex_unlock(&stall_lock);
}
/* BERRRY_SWIPE_TRACE=1: one line per touch, JS job, publish, presented
 * scene and drawRect to Documents/swipe-trace.log, on monotonic ms, to line
 * up a page drag frame by frame (what offset each vsync showed, which frame
 * the view drew under it). Off: one branch per call site. */
static int swipe_trace = -1;
static FILE *swipe_trace_file;
static int swipe_trace_on(void) {
    if (swipe_trace < 0) {
        const char *v = getenv("BERRRY_SWIPE_TRACE");
        swipe_trace = v && *v && strcmp(v, "0") ? 1 : 0;
        if (swipe_trace) {
            NSString *path = [NSHomeDirectory() stringByAppendingPathComponent:@"Documents/swipe-trace.log"];
            swipe_trace_file = fopen(path.fileSystemRepresentation, "w");
            if (swipe_trace_file) setvbuf(swipe_trace_file, NULL, _IOLBF, 0); else swipe_trace = 0;
        }
    }
    return swipe_trace;
}
#define SWIPE_TRACE(...) do { if (swipe_trace_on()) { pthread_mutex_lock(&stall_lock); \
    fprintf(swipe_trace_file, "%.1f ", stall_now()); fprintf(swipe_trace_file, __VA_ARGS__); \
    fputc('\n', swipe_trace_file); pthread_mutex_unlock(&stall_lock); } } while (0)
/* For Main.m: the same log, when on. */
void berrry_swipe_trace(const char *what, double ms) {
    if (swipe_trace_on()) SWIPE_TRACE("%s %.1fms", what, ms);
}
int berrry_swipe_trace_on(void) { return swipe_trace_on(); }
static void swipe_trace_engine(const char *msg) { SWIPE_TRACE("%s", msg); }
#define STALL_T0() double _st0 = berrry_stall_ms() ? stall_now() : 0
#define STALL_END(what, detail) do { if (_st0) { double _d = stall_now() - _st0; \
    if (_d >= stall_ms) berrry_stall_log(what, _d, detail); } } while (0)

/* Threads (docs/threading.md). QuickJS, the Runner and every engine call run
 * on one JS thread with its own run loop. Main captures touches and keys,
 * posts them there, and never waits for JS; the display link runs the layer
 * clock and Core Animation on main through berrry_layers_host_frame() while
 * JS is busy. The JS thread publishes what main reads (the committed frame,
 * zones, route, focus) and hops to main for UIKit (call_native).
 * BERRRY_JS_THREAD=0 keeps everything on main, as before, for A/B runs. */
static int js_threaded;
static CFRunLoopRef js_loop;

static void js_thread_start(void) {
    dispatch_semaphore_t up = dispatch_semaphore_create(0);
    NSThread *thread = [[NSThread alloc] initWithBlock:^{
        js_loop = (CFRunLoopRef)CFRetain(CFRunLoopGetCurrent());
        if (!getenv("BERRRY_TICK_WATCHDOG") || strcmp(getenv("BERRRY_TICK_WATCHDOG"), "0")) tick_watchdog_start();
        // A port keeps the loop alive while nothing else is scheduled on it.
        [NSRunLoop.currentRunLoop addPort:[NSMachPort port] forMode:NSDefaultRunLoopMode];
        dispatch_semaphore_signal(up);
        for (;;) @autoreleasepool {
            [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode beforeDate:NSDate.distantFuture];
        }
    }];
    thread.name = @"berrry.js";
    thread.stackSize = 16 << 20;   // QuickJS checks 1MB of it (runtime.c); widgets recurse
    thread.qualityOfService = NSQualityOfServiceUserInteractive;
    [thread start];
    dispatch_semaphore_wait(up, DISPATCH_TIME_FOREVER);
}

/* Runs block on the JS thread, in order. Unthreaded: now on main. */
static void js_post(dispatch_block_t block) {
    if (!js_loop) {
        if (NSThread.isMainThread) block();
        else dispatch_async(dispatch_get_main_queue(), block);
        return;
    }
    CFRunLoopPerformBlock(js_loop, kCFRunLoopDefaultMode, ^{ @autoreleasepool { block(); } });
    CFRunLoopWakeUp(js_loop);
}

static Runner engine;

static int native_keyboard_enabled, native_keyboard_visible, native_keyboard_inset;
static char native_keyboard_mode[32] = "text";
void berrry_enable_native_keyboard(void) { native_keyboard_enabled = 1; }
static int berrry_ios_keyboard_inset(void) { return native_keyboard_enabled ? native_keyboard_inset : -1; }
static void berrry_ios_keyboard_request(int visible, const char *mode) {
    native_keyboard_visible = visible;
    snprintf(native_keyboard_mode, sizeof(native_keyboard_mode), "%s", mode ? mode : "text");
}
void berrry_set_keyboard_inset(int pixels) {
    js_post(^{
        if (native_keyboard_inset == pixels) return;
        native_keyboard_inset = pixels;
        engine.pending_render = 1;
    });
}

static BerrryNativeHandler native_handler;
static BerrryNativeRequestHandler native_request_handler;
static NSString *terminal_directory;
void berrry_set_native_handler(BerrryNativeHandler handler) { native_handler = [handler copy]; }
void berrry_set_native_request_handler(BerrryNativeRequestHandler handler) { native_request_handler = [handler copy]; }
/* Native services touch UIKit: from the JS thread they run on main, and JS
 * waits for them. Main never waits for JS, so this cannot deadlock. */
/* Per-frame services (pcm, microphone, camera, light, web): one a widget
 * did not touch during a frame is stopped at its end, so leaving a screen
 * releases them. The bookkeeping lives here, on the JS thread, so a frame
 * costs main nothing: only a frame that has something to stop sends one
 * frame.stop (berrry_ios_frame_boundary). JS thread only; no lock. */
enum { SVC_PCM = 1, SVC_MIC = 2, SVC_CAMERA = 4, SVC_LIGHT = 8, SVC_WEB = 16 };
static int svc_requested, svc_active;
static void note_service(NSString *operation) {
    int bit = 0;
    if ([operation hasPrefix:@"pcm."]) bit = SVC_PCM;
    else if ([operation hasPrefix:@"microphone."]) bit = SVC_MIC;
    else if ([operation hasPrefix:@"camera."]) bit = [operation isEqualToString:@"camera.stop"] ? 0 : SVC_CAMERA;
    else if ([operation hasPrefix:@"light."]) bit = SVC_LIGHT;
    else if ([operation isEqualToString:@"web.show"]) bit = SVC_WEB;
    svc_requested |= bit; svc_active |= bit;
}

static id call_native(NSString *operation, NSArray *arguments) {
    BerrryNativeHandler handler = native_handler;
    if (!handler) return nil;
    note_service(operation);
    // PCM owns its own queue (PCMPlayer.h): starting the audio engine must not hold main.
    if (NSThread.isMainThread || [operation hasPrefix:@"pcm."]) return handler(operation, arguments);
    __block id result = nil;
    STALL_T0();
    dispatch_sync(dispatch_get_main_queue(), ^{ result = handler(operation, arguments); });
    STALL_END("js.native-sync", operation.UTF8String);
    return result;
}
#if !BERRRY_MAC && BERRRY_TERMINAL   // the Mac terminal is forkpty (ios_term_start below)
/* Terminal sessions (TerminalSession.m: line discipline, command-line
 * parsing, job start, output pumping) touch no UIKit, so they run on their
 * own serial queue, never on main: a flood of output or a long command line
 * costs that queue, not a frame. Only terminal.* operations go here, and
 * they are the only code that touches the sessions. */
static dispatch_queue_t terminal_queue(void) {
    static dispatch_queue_t queue;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        queue = dispatch_queue_create("berrry.terminal", dispatch_queue_attr_make_with_qos_class(
            DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INITIATED, 0));
    });
    return queue;
}
static id call_terminal(NSString *operation, NSArray *arguments) {
    BerrryNativeHandler handler = native_handler;
    if (!handler) return nil;
    __block id result = nil;
    // The caller (the JS thread) waits here, so main never may: the session
    // pump and line editor run on the terminal queue.
    berrry_check_terminal_off_main("terminal call");
    dispatch_sync(terminal_queue(), ^{ result = handler(operation, arguments); });
    return result;
}
static int berrry_ios_term_start(void) {
    return native_handler ? [call_terminal(@"terminal.start", @[terminal_directory]) intValue] : -1;
}
static int berrry_ios_term_alive(int fd) {
    return native_handler ? [call_terminal(@"terminal.alive", @[@(fd)]) boolValue] : 0;
}
static void berrry_ios_term_stop(int fd) {
    if (native_handler) call_terminal(@"terminal.stop", @[@(fd)]);
}
static int berrry_ios_term_write(int fd, const char *bytes, size_t length) {
    return native_handler ? [call_terminal(@"terminal.write", @[@(fd), [NSData dataWithBytes:bytes length:length]]) boolValue] : 0;
}
static int berrry_ios_term_execute(int fd, const char *json) {
    NSData *data = [[NSString stringWithUTF8String:json] dataUsingEncoding:NSUTF8StringEncoding];
    id arguments = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
    if (![arguments isKindOfClass:NSArray.class] || ![arguments count] || [arguments count] > 1024) return 0;
    for (id value in arguments) if (![value isKindOfClass:NSString.class]) return 0;
    return native_handler ? [call_terminal(@"terminal.execute", @[@(fd), arguments]) boolValue] : 0;
}
static int berrry_ios_term_reply(int fd, const char *bytes, size_t length) {
    return native_handler ? [call_terminal(@"terminal.reply", @[@(fd), [NSData dataWithBytes:bytes length:length]]) boolValue] : 0;
}
static int berrry_ios_term_paste(int fd, const char *bytes, size_t length) {
    return native_handler ? [call_terminal(@"terminal.paste", @[@(fd), [NSData dataWithBytes:bytes length:length]]) boolValue] : 0;
}
static void berrry_ios_term_control(int fd, unsigned char byte) {
    if (native_handler) call_terminal(@"terminal.control", @[@(fd), @(byte)]);
}
static void berrry_ios_term_resize(int fd, int columns, int rows) {
    if (native_handler) call_terminal(@"terminal.resize", @[@(fd), @(columns), @(rows)]);
}
#endif

static Runner engine;
static Options options;
static JSRuntime *runtime;
static JSContext *context;
static JSValue module, drawing, environment;
static char *state_path, *spec, *widget_path;
static RouteStack routes;
static long long next_tick;
static GestureTarget touch_target;

/* env.http callbacks outlive the call that made them: NSURLSession answers
 * later, and a hot reload frees the JSContext (and runtime) they belong to
 * in between. Each pending callback sits in a box tagged with the context
 * generation it was made in; reload frees every box's callback while its
 * context is still alive and bumps the generation, and a reply from an older
 * generation is dropped without touching JS. JS thread only (the request,
 * js_post and the reload all run there), so no lock. */
typedef struct IosHttpBox {
    JSContext *ctx;
    JSValue cb;
    unsigned gen;
    struct IosHttpBox *next;
} IosHttpBox;
static IosHttpBox *http_boxes;
static unsigned js_generation;

static void http_box_unlink(IosHttpBox *box) {
    for (IosHttpBox **p = &http_boxes; *p; p = &(*p)->next) {
        if (*p == box) { *p = box->next; return; }
    }
}
/* Before the context goes: free what it still owns; late replies see an old
 * generation and do nothing. */
static void http_forget_all(void) {
    for (IosHttpBox *b = http_boxes; b; b = b->next) {
        if (b->ctx && !JS_IsUndefined(b->cb)) JS_FreeValue(b->ctx, b->cb);
        b->cb = JS_UNDEFINED;
        b->ctx = NULL;
    }
    js_generation++;
#if BERRRY_OBJC_BRIDGE
    berrry_objc_forget_all();   // env.objc blocks and delegates hold JS functions too
#endif
}
static int down_x, down_y, dragging, touching;
static long long down_time;
static long long drag_repeat_at;
// Press feedback waits this long for the finger to hold still (UIKit's
// delaysContentTouches): a swipe never pays for the pressed-state renders.
#define PRESS_DELAY_MS 80
static long long press_at;
static int drag_x, drag_y;
static char pending_link[128];
static char pending_link_url[512];   // the whole link, for its ?query
/* Any thread (audio, camera, location callbacks): the JS thread folds it into
 * pending_render on its next tick. */
static atomic_int native_dirty;
void berrry_native_changed(void) { atomic_store(&native_dirty, 1); }
static void post_link(const char *target, const char *url) {
    NSString *copy = [NSString stringWithUTF8String:target];
    NSString *whole = url ? [NSString stringWithUTF8String:url] : nil;
    js_post(^{
        snprintf(pending_link, sizeof(pending_link), "%s", copy.UTF8String);
        snprintf(pending_link_url, sizeof(pending_link_url), "%s", whole ? whole.UTF8String : "");
        engine.pending_render = 1;
    });
}
void berrry_open_clock(void) { post_link("app.clock@full()", NULL); }
/* berrry://rescue (docs/security-modes.md): the built-in rescue screen, on
 * the next tick or at start_impl when the link beats the engine up. */
static atomic_int rescue_link;
int berrry_open_link(const char *url) {
    if (url && berrry_is_rescue_link(url)) {
        atomic_store(&rescue_link, 1);
        js_post(^{ engine.pending_render = 1; });
        return 1;
    }
    char link[sizeof(pending_link)];
    if (!berrry_deeplink_spec(url, link, sizeof(link))) return 0;
    post_link(link, url);
    return 1;
}
#if DEBUG
void berrry_open_spec_for_test(const char *spec) {
    if (!spec || !spec[0] || strlen(spec) >= sizeof(pending_link)) return;
    post_link(spec, NULL);
}
#endif
/* The params an arriving link may pass: those the app names in its
 * link-params file (deeplink.h). "{}" for every other app. */
static void link_params(const char *link, const char *url, char *out, size_t out_len) {
    snprintf(out, out_len, "{}");
    char *path = url && strchr(url, '?') ? find_widget_file_for_spec(&engine, link, "link-params") : NULL;
    if (!path) return;
    char allowed[256] = "";
    FILE *f = fopen(path, "r");
    if (f) { allowed[fread(allowed, 1, sizeof(allowed) - 1, f)] = 0; fclose(f); }
    free(path);
    berrry_deeplink_params(url, allowed, out, out_len);
}

static long long battery_checked_ms;
/* The runner's sysfs probe reports a constant 100 on iOS; ask UIKit instead.
 * Unknown (simulator, Foundation-only hosts) is null, never a guessed level. */
static void refresh_system_info(void) {
    // Cheap and user-visible: an iPad keyboard can be attached at any moment.
    int hardware = berrry_ios_hardware_keyboard();
    if (hardware >= 0) {
        JSValue keyboard = JS_NewBool(context, hardware);
        JSValue system = JS_GetPropertyStr(context, environment, "system");
        JSValue caps = JS_GetPropertyStr(context, environment, "capabilities");
        if (JS_IsObject(system)) JS_SetPropertyStr(context, system, "hardwareKeyboard", JS_DupValue(context, keyboard));
        if (JS_IsObject(caps)) JS_SetPropertyStr(context, caps, "hardwareKeyboard", JS_DupValue(context, keyboard));
        JS_FreeValue(context, system); JS_FreeValue(context, caps); JS_FreeValue(context, keyboard);
    }
    long long now = monotonic_ms();
    if (battery_checked_ms && now - battery_checked_ms < 30000) return;
    battery_checked_ms = now;
    id level = call_native(@"battery.level", @[]);
    id model = call_native(@"device.model", @[]);
    JSValue system = JS_GetPropertyStr(context, environment, "system");
    if (JS_IsObject(system)) {
        int percent = [level isKindOfClass:NSNumber.class] ? [level intValue] : -1;
        JS_SetPropertyStr(context, system, "battery",
            percent >= 0 && percent <= 100 ? JS_NewInt32(context, percent) : JS_NULL);
        if ([model isKindOfClass:NSString.class])
            JS_SetPropertyStr(context, system, "model", JS_NewString(context, [model UTF8String]));
    }
    JS_FreeValue(context, system);
}
static void berrry_ios_frame_boundary(int beginning) {
    if (beginning) engine.pending_render = 0;
    if (beginning && context) refresh_system_info();
    if (beginning) svc_requested = 0;
    else if (native_handler && (svc_active & ~svc_requested)) {
        // Not through call_native: PCM stops here on the JS thread (like
        // every pcm.* call), the UIKit services go to main without waiting.
        int stop = svc_active & ~svc_requested;
        svc_active &= ~stop;
        native_handler(@"frame.stop", @[@(stop)]);
    }
    if (!beginning) next_tick = engine.timer_ms > 0 ? monotonic_ms() + engine.timer_ms : 0;
}
static int repaint(void) {
    int result = render_persist_frame_to_state_report(context, &engine, module, drawing,
        environment, &options, state_path, 0, spec, &routes);
    return result;
}

static int touch_impl(int phase, int x, int y);
#define HOT_RELOAD_POLL_MS 1000
static char *bridge_query_path;   // Documents/data/claude-query.json (bridge_poll)
static JsTreeStamp hot_reload_stamp;
static long long hot_reload_at; // 0: widgets are the bundled copy, no hot reload
static char *widget_root_override;
void berrry_set_widget_root(const char *path) {
    free(widget_root_override);
    widget_root_override = path && *path ? strdup(path) : NULL;
}
static char *root_widget_override;
void berrry_set_root_widget(const char *relative_path) {
    free(root_widget_override);
    root_widget_override = relative_path && *relative_path ? strdup(relative_path) : NULL;
}
static void set_widget_root(char *root) {
    free((char *)options.module_root_path); free((char *)options.stdlib_path); free((char *)options.widget_path);
    options.module_root_path = root;
    options.stdlib_path = join_path(root, "lib/_stdlib.js");
    options.widget_path = join_path(root, root_widget_override ? root_widget_override
                                              : "apps/system/home_launcher@full+scroll__columns~int/index.js");
}
static char *resources_dir, *documents_dir;
static int from_checkout;
/* A single app (docs/standalone-apps.md): Resources/berrry-app.json, written
 * by scripts/build-app.sh (iOS, Mac) and scripts/export-mac-app.sh. Its
 * "entry" is the root screen instead of the launcher. "standalone": true
 * also runs only the bundled widgets (no Documents checkout, no hot reload),
 * skips the boot guard and the control protocol (unless "bridge": true),
 * sets env.system.standalone and applies "capabilities" ({key: bool}) last.
 * No file = the OS app, unchanged. */
static NSDictionary *bundled_app;
static void load_bundled_app(const char *resources) {
    NSString *path = [[NSString stringWithUTF8String:resources] stringByAppendingPathComponent:@"berrry-app.json"];
    NSData *data = [NSData dataWithContentsOfFile:path];
    id app = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
    bundled_app = [app isKindOfClass:NSDictionary.class] && [app[@"entry"] isKindOfClass:NSString.class] ? app : nil;
    if (bundled_app) berrry_set_root_widget([bundled_app[@"entry"] fileSystemRepresentation]);
}
static int app_standalone(void) { return bundled_app && [bundled_app[@"standalone"] boolValue]; }
// Widgets come from the workdir checkout when there is one (Android runs
// /sdcard/berry-os/vibe/... the same way), so edits there hot-reload; the
// bundled copy is the fallback. BERRRY_BUNDLED_WIDGETS=1 forces it.
// berrry_set_widget_root (the Mac host: the repo checkout) wins. Picked again
// on every boot, so a checkout cloned from the rescue terminal is used by
// "Start Berrry OS".
static void choose_widget_root(void) {
    char *checkout = widget_root_override ? strdup(widget_root_override)
                                          : join_path(documents_dir, "berry-os/os");
    char *checkout_stdlib = join_path(checkout, "lib/_stdlib.js");
    if (!widget_root_override && access(checkout_stdlib, R_OK) != 0) {
        /* a checkout from before the move to os/ */
        free(checkout); free(checkout_stdlib);
        checkout = join_path(documents_dir, "berry-os/vibe/android/eink/minimal_phone");
        checkout_stdlib = join_path(checkout, "lib/_stdlib.js");
    }
    from_checkout = !getenv("BERRRY_BUNDLED_WIDGETS") && !app_standalone() && access(checkout_stdlib, R_OK) == 0;
    free(checkout_stdlib);
    if (from_checkout) set_widget_root(checkout);
    else { free(checkout); set_widget_root(join_path(resources_dir, "widgets")); }
    // "Reset to shipped" only ever replaces the Documents checkout, never a
    // tree the Mac host was pointed at.
    irh_set_code_root(options.module_root_path, from_checkout, from_checkout && !widget_root_override);
}
// One context: the code tree, or the built-in rescue screen when the boot
// guard, berrry://rescue, Settings or a failed load asked for it
// (RescueHost.m). A code tree that throws at load hands over to rescue: -1
// with a restart pending (the caller boots again).
static int boot_context(void) {
    irh_apply_options(&options);
    free(engine.module_root);
    engine.module_root = infer_module_root(&options);
    if (create_js_context(&engine, &runtime, &context) != 0) return -1;
    int rc = load_js_app(context, &engine, &options, &module, &drawing, &environment,
                         &state_path, &spec, &widget_path, &routes);
    if (!options.rescue) irh_loaded(rc == 0, monotonic_ms());
    if (rc != 0) {
        NSLog(@"berrry: %s failed to load", options.rescue ? "the built-in rescue screen" : "the code tree");
        free_js_context(&engine, &runtime, &context, &module, &drawing, &environment);
        return -1;
    }
    // Hot reload polls the editable tree; in rescue an edit there retries
    // a failed load (maybe_hot_reload).
    hot_reload_at = 0;
    if (from_checkout) {
        hot_reload_stamp = js_tree_stamp_for(&options, &engine);
        hot_reload_at = monotonic_ms() + HOT_RELOAD_POLL_MS;
    }
    if (!options.rescue) {
        // services/* (service.jobs ...), state next to the widgets' state files;
        // reload_js_app restarts them in a new context. Rescue runs none.
        char *state_dir = dirname_dup(options.state_path);
        services_start(context, environment, engine.module_root, state_dir);
        free(state_dir);
    }
    return 0;
}
static int boot_context_or_rescue(void) {
    if (boot_context() == 0) return 0;
    // A failed code tree asked for rescue (irh_loaded); boot that instead.
    if (!irh_take_restart()) return -1;
    return boot_context();
}
static void stop_context(void) {
    if (!context) return;
    if (touching) touch_impl(3, down_x, down_y);
    set_env_input(context, environment, NULL, 0, 0, 0);
    if (!options.rescue) {
        save_state(context, environment, state_path);
        save_route_session(context, environment, &options, spec, &routes);
        if (!JS_IsUndefined(module)) (void)call_optional(context, module, "destroy", environment);
    }
    services_stop(context, !options.rescue);
    http_forget_all();
    free_js_context(&engine, &runtime, &context, &module, &drawing, &environment);
    layers_reset(&engine);
    engine.timer_ms = 0;
    runner_clear_pending_keyboard_input(&engine);
    next_tick = 0;
    touching = 0; dragging = 0;
    pending_link[0] = 0;
}
// Into or out of rescue: a new context on a freshly picked root. Terminals
// live in the Runner and survive, as on a hot reload.
static void restart_context(void) {
    NSLog(@"berrry: restart: %s", irh_screen() == IRH_CODE ? "code tree" : "built-in rescue");
    stop_context();
    choose_widget_root();
    if (boot_context_or_rescue() != 0) NSLog(@"berrry: restart failed");
    engine.pending_render = 1;
}
static int start_impl(const char *resources, const char *documents, int width, int height, double scale) {
    if (context) return -1;
    free(resources_dir); resources_dir = strdup(resources);
    free(documents_dir); documents_dir = strdup(documents);
    terminal_directory = [NSString stringWithUTF8String:documents];
    // Once the workdir checkout exists (Documents/berry-os, like Android's
    // /sdcard/berry-os), the terminal and the agents it runs start there.
    NSString *workdir = [terminal_directory stringByAppendingPathComponent:@"berry-os"];
    if ([NSFileManager.defaultManager fileExistsAtPath:[workdir stringByAppendingPathComponent:@".git"]])
        terminal_directory = workdir;
    memset(&options, 0, sizeof(options));
    options.fallback_w = width;
    options.fallback_h = height;
    // Match UIKit points to physical pixels; do not infer Kindle DPI.
    options.scale_override = scale;
    options.refresh_mode = REFRESH_NONE;
    // A live session: state saves are debounced like Android's
    // (lib/_runtime.js saveDebounceMs), not written after every frame.
    options.interactive = 1;
    // Library/Application Support/berrry: this app only, not the Files app.
    // The boot guard and the control protocol's token live there.
#if BERRRY_MAC
    // The Mac host is not sandboxed: Application Support would be the
    // person's own ~/Library. Its private files sit in the data root it was
    // given (hosts/mac/MacMain.m: build/mac/home for a dev build, the app's
    // own Application Support dir for an export).
    NSString *privateDir = [[NSString stringWithUTF8String:documents] stringByAppendingPathComponent:@"private"];
#else
    NSString *support = NSSearchPathForDirectoriesInDomains(NSApplicationSupportDirectory,
                                                            NSUserDomainMask, YES).firstObject;
    NSString *privateDir = [support stringByAppendingPathComponent:@"berrry"];
#endif
    [[NSFileManager defaultManager] createDirectoryAtPath:privateDir withIntermediateDirectories:YES
                                               attributes:nil error:nil];
    {
        char *shipped = join_path(resources, "widgets");
        irh_init(privateDir.fileSystemRepresentation, documents, shipped);
        free(shipped);
    }
    // A cold start (this is the only call per process) counts against the
    // boot guard; berrry://rescue may already be waiting.
    load_bundled_app(resources);
    if (!app_standalone()) irh_cold_start((long long)time(NULL));
    if (atomic_exchange(&rescue_link, 0)) {
        irh_request_rescue("manual");
        (void)irh_take_restart();   // nothing to restart yet
    }
    choose_widget_root();
    options.data_root_path = join_path(documents, "data");
    free(bridge_query_path);
    bridge_query_path = join_path(documents, "data/claude-query.json");
    options.state_path = join_path(documents, "state/home.json");
#if DEBUG
    // A UI test run named by a UUID keeps its own Documents (TestRuns/<id>);
    // a named one ("wine": the installed programs are too big to copy) runs
    // on the person's. It must not leave its last screen as theirs: the next
    // normal launch reopened Hexen II after the GPU test.
    const char *test_run = getenv("BERRRY_TEST_RUN");
    if (test_run && strstr(documents, "/TestRuns/") == NULL) options.no_route_save = 1;
#endif
    // Inter (UI face, + Inter-Bold.ttf for setFont(n, "bold")); the engine
    // falls back to fonts/default.ttf when it is missing.
    options.font_path = join_path(resources, "fonts/Inter-Regular.ttf");
    options.fonts_dir = join_path(resources, "fonts");
#ifdef DEBUG
    setenv("BERRRY_ASSERT_OFF_MAIN", "1", 0);   /* JS on main aborts a debug build */
#endif
    berrry_engine_set_host(ios_host());
    if (initialize_runner(&engine, &options) != 0) return -1;
    // The control protocol over TCP (engine/bridge_net.c + bcp.c,
    // docs/control-protocol.md). Documents/data/bridge.conf (afcclient) or
    // BERRRY_BRIDGE_PORT may name a port and bind=lan; otherwise it listens
    // on 127.0.0.1:8765, which the Mac reaches over USB with iproxy. The
    // token goes to Library/Application Support/berrry (no other app, and
    // not the Files app, can read it); a paired Mac fetches it with a
    // bridge.info query through Documents/data (vibe-data --ios does).
    if (!app_standalone() || [bundled_app[@"bridge"] boolValue]) {
        int started = berrry_bridge_net_start(options.data_root_path, privateDir.fileSystemRepresentation, 1);
        if (started == 0) {
            setenv("BERRRY_BRIDGE_PORT", "8765", 0);
            started = berrry_bridge_net_start(options.data_root_path, privateDir.fileSystemRepresentation, 1);
        }
        if (started > 0) NSLog(@"berrry: control protocol listening (token in %@)", privateDir);
    }
    if (boot_context_or_rescue() != 0) return -1;
    return repaint();
}

// Hot reload for the checkout: poll the .js tree (iOS has no inotify) and
// reload the whole JS context on a change, as Android's reload_context does:
// env.state, the nav stack and terminals survive, env.scratch does not.
static atomic_int reload_requested;
void berrry_request_reload(void) { atomic_store(&reload_requested, 1); berrry_tick(); }
static void maybe_hot_reload(void) {
    int forced = atomic_exchange(&reload_requested, 0) && hot_reload_at;
    if (!forced && (!hot_reload_at || monotonic_ms() < hot_reload_at)) return;
    hot_reload_at = monotonic_ms() + HOT_RELOAD_POLL_MS;
    JsTreeStamp stamp = js_tree_stamp_for(&options, &engine);
    if (!forced && js_tree_stamp_equal(stamp, hot_reload_stamp)) return;
    hot_reload_stamp = stamp;
    if (options.rescue) {
        // The code tree is not running: only a rescue a failed load opened
        // retries it on an edit.
        if (irh_retry_on_edit()) restart_context();
        return;
    }
    if (touching) touch_impl(3, down_x, down_y);
    http_forget_all();
    if (reload_js_app(&runtime, &context, &engine, &module, &drawing, &environment, &options,
                      &state_path, &spec, &widget_path, &routes) != 0) {
        NSLog(@"berrry: hot reload failed");
        return;
    }
    NSLog(@"berrry: hot reload (%u js files)", stamp.file_count);
    engine.pending_render = 1;
}
static int resize_impl(int width, int height, double scale) {
    if (!context || width < 1 || height < 1 || width > 8192 || height > 8192 ||
        !isfinite(scale) || scale < 0.5 || scale > 4) return -1;
    if (width == engine.width && height == engine.height && scale == engine.ui_scale) return 0;
    // A gesture started in old coordinates must not activate a newly moved zone.
    if (touching) touch_impl(3, down_x, down_y);
    // The engine owns the RGBA32 raster (width x height x 4) and its shadow.
    if (raster_alloc(&engine, width, height) != 0) return -1;
    options.fallback_w = width; options.fallback_h = height; options.scale_override = scale;
    init_screen_metrics(&engine, &options);
    kernel_configure_gestures(context, &engine, &options); // thresholds scale with ui_scale
    engine.clip_enabled = 0; engine.draw_offset_x = engine.draw_offset_y = 0;
    dirty_init(&engine); mark_dirty_all(&engine);
    update_env_geometry(context, &engine, environment);
    set_env_input(context, environment, NULL, 0, 0, 0);
    repaint();
    return 0;
}
/* The vibe-data bridge (scripts/vibe-data --ios), as Android's
 * check_claude_query: Documents/data/claude-query.json -> __bus "claude_query"
 * -> services/claude_bridge -> Documents/data/claude-reply.json (env.fs
 * writes land under Documents/data; the Mac reaches both with afcclient).
 * iOS runs no other services, so the bridge's module is started here on the
 * first query, and again after a hot reload (a new context has no
 * subscriber). JS thread only, like every tick.
 * Unlike Android's /sdcard trigger files this stays on whatever
 * berrry_legacy_triggers() says: Documents is this app's own container, and
 * the only other writer is a Mac the device is paired with (afc), so it is
 * also how that Mac learns the control protocol's token (bridge.info). */
static long long bridge_checked_ms;
static void bridge_poll(void) {
    // The network transport (engine/bridge_net.c, vibe-data --host): queries
    // its connections queued since the last tick.
    if (berrry_bridge_net_drain(context, environment, options.module_root_path) > 0)
        engine.pending_render = 1;
    long long now = monotonic_ms();
    if (!bridge_query_path || now - bridge_checked_ms < 100) return;
    bridge_checked_ms = now;
    if (access(bridge_query_path, F_OK) != 0) return;
    size_t len = 0;
    char *q = read_file(bridge_query_path, &len);
    unlink(bridge_query_path);
    if (!q || !len) { free(q); return; }
    // The bridge's module (iOS runs no services), started on the first query.
    (void)berrry_bridge_service(context, environment, options.module_root_path);
    // Parsed as JSON, never evaluated: the file is data. The reply goes where
    // this host can write: env.fs's data dir.
    JSValue query = JS_ParseJSON(context, q, len, "<claude_query>");
    free(q);
    if (JS_IsException(query)) { dump_exception(context); return; }   // not JSON: the client times out
    if (JS_IsObject(query)) {
        JS_SetPropertyStr(context, query, "_reply", JS_NewString(context, "claude-reply.json"));
        // A file query is not a network one, whatever it claims.
        JSAtom net = JS_NewAtom(context, "_net");
        JS_DeleteProperty(context, query, net, 0);
        JS_FreeAtom(context, net);
        (void)berrry_bridge_dispatch(context, query);
    }
    JS_FreeValue(context, query);
    drain_jobs(context);
    engine.pending_render = 1;
}
static void save_impl(void) {
    if (!context) return;
    save_state(context, environment, state_path);
    save_route_session(context, environment, &options, spec, &routes);
    services_save_all(context);
}
static int tick_impl(void) {
    if (!context) return 0;
    if (atomic_exchange(&rescue_link, 0) && !options.rescue) irh_request_rescue("manual");
    if (irh_take_restart()) restart_context();
    if (!context) return 0;
    irh_tick(monotonic_ms());
    maybe_hot_reload();
    if (atomic_exchange(&native_dirty, 0)) engine.pending_render = 1;
#if !BERRRY_MAC && BERRRY_TERMINAL
    if (native_handler) call_terminal(@"terminal.poll", @[]);
#endif
    if (drain_terminal_output(&engine)) engine.pending_render = 1;
    drain_jobs(context);
    if (services_tick(context)) engine.pending_render = 1;
    {   // a service's env.state, at most once a second (Android does the same)
        static long long last_svc_save;
        long long now = monotonic_ms();
        if (now - last_svc_save > 1000) { last_svc_save = now; services_save_all(context); }
    }
    // Rescue answers neither the bridge (it would load the code tree's
    // claude_bridge) nor app links.
    if (!options.rescue) bridge_poll();
    else pending_link[0] = 0;
    // Links come from any app or page: an app this build lacks is ignored,
    // not routed to the unsupported screen. Checked here, once the engine
    // has its module root (a cold-launch link arrives before berrry_start).
    char *link_target = pending_link[0] ? find_widget_file_for_spec(&engine, pending_link, "index.js") : NULL;
    if (pending_link[0] && !link_target) pending_link[0] = 0;
    free(link_target);
    if (pending_link[0]) {
        // An arrival from outside starts from the root, as on Android
        // (apply_pending_link): repeated links would otherwise pile up until the
        // kernel's depth cap refuses them. Then it is one push request.
        // Params name another instance, so a link that carries them is pushed
        // even when that app is already on screen.
        char params[512];
        link_params(pending_link, pending_link_url, params, sizeof(params));
        int has_params = strcmp(params, "{}") != 0;
        if (has_params || !spec || strcmp(spec, pending_link) != 0) {
            if (unwind_route_to_root(context, &engine, &module, environment, &state_path,
                                     &spec, &widget_path, &routes) < 0) return 0;
            if (has_params || !spec || strcmp(spec, pending_link) != 0)
                kernel_nav_request(context, "push", pending_link, params);
        }
        pending_link[0] = 0;
        pending_link_url[0] = 0;
        touching = 0; dragging = 0; engine.pending_render = 1;
    }
    int navigated = handle_pending_navigation(context, &engine, &module, drawing,
        environment, &options, &state_path, &spec, &widget_path, &routes);
    if (navigated < 0) return 0;
    if (navigated > 0) {
        // Async callbacks can leave the route while a finger is still down.
        touching = 0; dragging = 0;
        engine.pending_render = 1;
    }
    if (touching && !dragging && press_at && monotonic_ms() >= press_at) {
        press_at = 0;
        dispatch_synthetic_press(context, &engine, module, drawing, environment,
            down_x, down_y);
        engine.pending_render = 1;
    }
    if (touching && dragging && drag_repeat_at && monotonic_ms() >= drag_repeat_at) {
        drag_repeat_at = 0; // The consumer must opt in again for another repeat.
        dispatch_touch_drag(context, &engine, &module, drawing, environment,
            &options, &state_path, &spec, &widget_path, &routes,
            down_x, down_y, drag_x, drag_y, 0, NULL, &touch_target);
        return 1;
    }
    // Retained layers: a frame the engine composes without JS (an animation
    // step). With the Core Animation presenter it only moves CALayers; the
    // raster changes (1) when it falls back to the software compositor.
    int layers_changed = 0;
    if (berrry_layers_wait_ms(&engine) == 0) layers_changed = berrry_layers_frame(&engine);
    if (engine.pending_render || (next_tick && monotonic_ms() >= next_tick)) {
        set_env_input(context, environment, NULL, 0, 0, 0);
        return repaint() == 0 || layers_changed;
    }
    // An idle tick writes state once the kernel's save debounce has run out
    // (lib/_runtime.js (f)); background/terminate still saves via berrry_save.
    (void)persist_state_if_due(context, environment, &options, state_path, spec, &routes);
    return layers_changed;
}
static int touch_impl(int phase, int x, int y) {
    if (!context) return 0;
    // UIKit reports the finger; lib/_runtime.js touch() says what it meant.
    if (phase == 0) {
        drag_repeat_at = 0;
        touching = 1; dragging = 0; down_x = x; down_y = y; down_time = monotonic_ms();
        gesture_target_at(&engine, x, y, &touch_target);
        (void)kernel_touch(context, 0, x, y, down_time, touch_target.hit);
        press_at = down_time + PRESS_DELAY_MS;
    } else if (touching) {
        engine.drew_anything = 0;   // phase 1 reports whether its dispatch drew
        if (phase == 3) {
            (void)kernel_touch(context, 3, x, y, monotonic_ms(), NULL);
            dispatch_hit_input_kind(context, &engine, &module, drawing, environment,
                &options, &state_path, &spec, &widget_path, &routes,
                touch_target.hit, 0, x, y, &touch_target, "cancel", 1);
            touching = 0; drag_repeat_at = 0; press_at = 0;
        } else if (phase == 1) {
            int bits = kernel_touch(context, 1, x, y, monotonic_ms(), NULL);
            if (bits & KERNEL_MOVE_DRAG) {
                press_at = 0;
                dragging = 1; drag_x = x; drag_y = y; drag_repeat_at = 0;
                dispatch_touch_drag(context, &engine, &module, drawing, environment,
                    &options, &state_path, &spec, &widget_path, &routes,
                    down_x, down_y, x, y, 0, NULL, &touch_target);
            }
        } else if (phase == 2) {
            touching = 0; drag_repeat_at = 0; press_at = 0;
            int gesture = kernel_touch(context, 2, x, y, monotonic_ms(), NULL);
            int code = gesture & 15;
            int count = 0;
            if (code == KERNEL_GESTURE_SWIPE) {
                dispatch_touch_swipe(context, &engine, &module, drawing, environment,
                    &options, &state_path, &spec, &widget_path, &routes, kernel_swipe_dir(gesture),
                    down_x, down_y, x, y, &count, &touch_target);
            } else if (code == KERNEL_GESTURE_DRAGEND) {
                dispatch_touch_drag(context, &engine, &module, drawing, environment,
                    &options, &state_path, &spec, &widget_path, &routes,
                    down_x, down_y, x, y, 1, &count, &touch_target);
            } else if (code == KERNEL_GESTURE_TAP || code == KERNEL_GESTURE_HOLD) {
                int cancelled = 0;
                if (gesture & KERNEL_GESTURE_CHECK_TARGET) {
                    GestureTarget current;
                    gesture_target_at(&engine, down_x, down_y, &current);
                    cancelled = touch_target_changed(&touch_target, &current);
                }
                dispatch_hit_input_kind(context, &engine, &module, drawing, environment,
                    &options, &state_path, &spec, &widget_path, &routes,
                    touch_target.hit, !cancelled, x, y, &touch_target,
                    cancelled ? "cancel" : code == KERNEL_GESTURE_HOLD ? "hold" : "tap", 1);
            }
        }
    }
    set_env_input(context, environment, NULL, 0, 0, 0);
    // A move renders only what its dispatch asked for: a render it deferred
    // (pending_render) lands on the next display-link tick, coalesced to the
    // display rate. Forcing a full render per touchesMoved re-ran the page
    // under a compositor page slide 60-120 times a second.
    if (phase == 1) return engine.drew_anything;
    if (phase == 0) return 0;   // press feedback comes from the tick (press_at)
    // A release under a layer animation (a page settling) does not render:
    // the frame would re-upload the page the slide is moving, and the engine
    // asks for one render when it lands.
    if (berrry_layers_wait_ms(&engine) >= 0) return engine.drew_anything;
    repaint();
    return 1;
}
static GestureTarget pinch_target;
static int pinch_impl(int phase, double scale, int x, int y) {
    if (!context) return 0;
    // The second finger ends the one-finger gesture (UIKit cancels it too).
    if (phase == 0) {
        if (touching) touch_impl(3, down_x, down_y);
        gesture_target_at(&engine, x, y, &pinch_target);
    }
    engine.drew_anything = 0;
    dispatch_pinch(context, &engine, &module, drawing, environment, &options,
        &state_path, &spec, &widget_path, &routes, phase, scale, x, y, &pinch_target);
    set_env_input(context, environment, NULL, 0, 0, 0);
    if (phase < 2 || berrry_layers_wait_ms(&engine) >= 0) return engine.drew_anything;
    repaint();
    return 1;
}
static int key_impl(const char *key, const char *text) {
    if (!context) return 0;
    // Use the engine's existing key delivery, including focus and default Back.
    const char *name = text && *text ? text : key;
    if (!strcmp(key, "Escape")) name = "escape";
    else if (!strcmp(key, "Backspace")) name = "backspace";
    else if (!strcmp(key, "Enter")) name = "enter";
    else if (!strcmp(key, "ArrowLeft")) name = "left";
    else if (!strcmp(key, "ArrowRight")) name = "right";
    else if (!strcmp(key, "ArrowUp")) name = "up";
    else if (!strcmp(key, "ArrowDown")) name = "down";
    else if (!strcmp(key, "Tab") || !strcmp(name, "\t")) name = "tab";
    else if (!strcmp(key, "BackTab")) name = "backtab";
    char hit[HIT_ID_LEN];
    snprintf(hit, sizeof(hit), "kbd:%s", name);
    int result = dispatch_hit_input(context, &engine, &module, drawing, environment, &options,
        &state_path, &spec, &widget_path, &routes, hit, 0, 0, 0);
    set_env_input(context, environment, NULL, 0, 0, 0);
    return result == 0;
}

static NSString *js_string(JSContext *ctx, JSValue value) {
    if (JS_IsNull(value) || JS_IsUndefined(value)) return nil;
    const char *str = JS_ToCString(ctx, value);
    NSString *result = str ? [NSString stringWithUTF8String:str] : nil;
    if (str) JS_FreeCString(ctx, str);
    return result;
}
/* NSURLSession replaces the Kindle curl child process. Replies run on the JS thread.
 * The callback is optional: without one the request is still sent
 * (fire-and-forget), as on Kindle and Android. */
JSValue berrry_ios_http(JSContext *ctx, int argc, JSValueConst *argv) {
    if (!argc) return JS_UNDEFINED;
    NSString *url = js_string(ctx, argv[0]);
    NSURL *URL = url ? [NSURL URLWithString:url] : nil;
    JSValue callback = argc > 2 ? argv[2] : argc > 1 ? argv[1] : JS_UNDEFINED;
    IosHttpBox *box = NULL;
    if (JS_IsFunction(ctx, callback) && (box = calloc(1, sizeof(*box)))) {
        box->ctx = ctx;
        box->cb = JS_DupValue(ctx, callback);
        box->gen = js_generation;
        box->next = http_boxes;
        http_boxes = box;
    }
    int binary = js_http_opts_binary(ctx, argc, argv);
    NSMutableURLRequest *request = URL ? [NSMutableURLRequest requestWithURL:URL] : nil;
    request.timeoutInterval = 30;
    if (argc > 1 && JS_IsObject(argv[1]) && !JS_IsFunction(ctx, argv[1])) {
        for (NSString *name in @[@"method", @"body", @"headers"]) {
            JSValue value = JS_GetPropertyStr(ctx, argv[1], name.UTF8String);
            if ([name isEqualToString:@"method"]) request.HTTPMethod = js_string(ctx, value) ?: @"GET";
            if ([name isEqualToString:@"body"] && !JS_IsUndefined(value) && !JS_IsNull(value)) {
                /* A non-string body goes as JSON, as on Android; String()
                 * would send "[object Object]". */
                JSValue text = JS_IsString(value) ? JS_DupValue(ctx, value)
                                                  : JS_JSONStringify(ctx, value, JS_UNDEFINED, JS_UNDEFINED);
                if (JS_IsException(text)) JS_FreeValue(ctx, JS_GetException(ctx));
                else if (JS_IsString(text)) request.HTTPBody = [js_string(ctx, text) dataUsingEncoding:NSUTF8StringEncoding];
                JS_FreeValue(ctx, text);
            }
            if ([name isEqualToString:@"headers"] && JS_IsObject(value)) {
                JSPropertyEnum *keys; uint32_t count;
                if (JS_GetOwnPropertyNames(ctx, &keys, &count, value, JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) == 0) {
                    for (uint32_t i = 0; i < count; i++) {
                        const char *key = JS_AtomToCString(ctx, keys[i].atom);
                        JSValue v = JS_GetProperty(ctx, value, keys[i].atom);
                        [request setValue:js_string(ctx, v) forHTTPHeaderField:[NSString stringWithUTF8String:key]];
                        JS_FreeValue(ctx, v); JS_FreeCString(ctx, key); JS_FreeAtom(ctx, keys[i].atom);
                    }
                    js_free(ctx, keys);
                }
            }
            JS_FreeValue(ctx, value);
        }
    }
    void (^complete)(NSData *, NSURLResponse *, NSError *) = ^(NSData *data, NSURLResponse *response, NSError *error) {
        js_post(^{
            if (!box) return;
            http_box_unlink(box);
            /* Made in a context a hot reload has since freed: drop it. */
            if (box->gen != js_generation || !box->ctx || JS_IsUndefined(box->cb)) { free(box); return; }
            JSContext *ctx = box->ctx;
            JSValue callback = box->cb;
            free(box);
            JSValue result = JS_NewObject(ctx);
            NSInteger status = [response isKindOfClass:NSHTTPURLResponse.class] ? ((NSHTTPURLResponse *)response).statusCode : 0;
            JS_SetPropertyStr(ctx, result, "status", JS_NewInt32(ctx, (int)status));
            const char *bytes = data.length ? data.bytes : "";
            JS_SetPropertyStr(ctx, result, "body", binary ? JS_NewString(ctx, "") : JS_NewStringLen(ctx, bytes, data.length));
            if (binary) JS_SetPropertyStr(ctx, result, "bytes", js_new_uint8array(ctx, bytes, data.length));
            NSMutableData *terminated = [NSMutableData dataWithData:data ?: [NSData data]];
            [terminated appendBytes:"" length:1];
            JSValue json = binary ? JS_NULL : JS_ParseJSON(ctx, terminated.bytes, data.length, "<http>");
            if (JS_IsException(json)) { JS_FreeValue(ctx, JS_GetException(ctx)); json = JS_NULL; }
            JS_SetPropertyStr(ctx, result, "json", json);
            JS_SetPropertyStr(ctx, result, "error", error ? JS_NewString(ctx, error.localizedDescription.UTF8String) : JS_NULL);
            JSValue returned = JS_Call(ctx, callback, JS_UNDEFINED, 1, &result);
            if (JS_IsException(returned)) dump_exception(ctx);
            JS_FreeValue(ctx, returned); JS_FreeValue(ctx, result); JS_FreeValue(ctx, callback);
            engine.pending_render = 1;
        });
    };
    /* js_env_http (engine/env.c) already ran berrry_http_check_js on the
     * JS args; this is the same check again on what NSURLSession gets. */
    if (!request || ![@[@"https", @"http"] containsObject:URL.scheme.lowercaseString] ||
        berrry_http_check(url.UTF8String, request.HTTPMethod.UTF8String, NULL, NULL, 0)) {
        complete(nil, nil, [NSError errorWithDomain:@"Berrry" code:1 userInfo:@{NSLocalizedDescriptionKey:@"Invalid HTTP URL"}]);
    } else {
        [[[NSURLSession sharedSession] dataTaskWithRequest:request completionHandler:complete] resume];
    }
    return JS_UNDEFINED;
}

/* ---- what main reads: published by the JS thread after every job ----
 * The committed frame is a copy of engine.base: main draws it (drawRect) and
 * the presenter reads a swipe's base band from it, while JS draws the next
 * frame into engine.base. Lock order: the engine's layer lock, then this. */
typedef struct { HitZone zone; char label[128]; } ZoneSnapshot;
static pthread_mutex_t frame_lock = PTHREAD_MUTEX_INITIALIZER;
static uint32_t *frame_pixels;
static int frame_w, frame_h;
static unsigned frame_serial, frame_base_version;
static char snap_route[256], snap_owner[OWNER_ID_LEN], snap_keyboard_mode[32];
static int snap_keyboard_visible;
static ZoneSnapshot snap_zones[MAX_HIT_ZONES];
static int snap_zone_count;
static atomic_int js_wants_frames, notify_queued, tick_queued;
static void (^frame_handler)(void);
void berrry_set_frame_handler(void (^handler)(void)) { frame_handler = [handler copy]; }

static void notify_main(void) {
    if (!frame_handler) return;
    if (NSThread.isMainThread) { frame_handler(); return; }
    if (atomic_exchange(&notify_queued, 1)) return;
    dispatch_async(dispatch_get_main_queue(), ^{
        atomic_store(&notify_queued, 0);
        if (frame_handler) frame_handler();
    });
}

/* JS thread, after each job: copy out what changed. */
static void publish(int pixels_changed) {
    if (!engine.base || engine.width <= 0 || engine.height <= 0) return;
    unsigned base_version = berrry_layers_base_version(&engine);  /* before frame_lock */
    char owner[OWNER_ID_LEN] = "";
    if (context) kernel_str(context, "focusOwner", owner, sizeof(owner));
    /* Labels need JS: recompute them only when the zones changed. Only this
     * thread writes the snapshot, so it can read it without the lock. */
    /* The zone table, then the layer targets a retained tree taps through
     * (engine/input.c runner_tap_targets). Without the layers a retained
     * screen had no accessibility elements at all. */
    static HitZone zones[MAX_HIT_ZONES];
    int count = runner_tap_targets(&engine, zones, MAX_HIT_ZONES);
    int zones_changed = count != snap_zone_count;
    for (int i = 0; i < count && !zones_changed; i++)
        zones_changed = memcmp(&snap_zones[i].zone, &zones[i], sizeof(HitZone)) != 0;
    static char labels[MAX_HIT_ZONES][128];
    if (zones_changed)
        for (int i = 0; i < count; i++) tap_target_label(context, environment, zones[i].id, labels[i], sizeof(labels[i]));
    int resized = frame_w != engine.width || frame_h != engine.height || !frame_pixels;
    pixels_changed = pixels_changed || resized || base_version != frame_base_version;
    STALL_T0();
    berrry_host_lock(&frame_lock);
    STALL_END("js.frame-lock-wait", NULL);
    if (resized) {
        free(frame_pixels);
        frame_pixels = (uint32_t *)malloc((size_t)engine.width * engine.height * 4);
        frame_w = frame_pixels ? engine.width : 0;
        frame_h = frame_pixels ? engine.height : 0;
    }
    if (pixels_changed && frame_pixels) {
        memcpy(frame_pixels, engine.base, (size_t)frame_w * frame_h * 4);
        frame_serial++;
        frame_base_version = base_version;
    }
    if (pixels_changed) SWIPE_TRACE("publish serial=%u basev=%u", frame_serial, base_version);
    snprintf(snap_route, sizeof(snap_route), "%s", spec ? spec : "");
    snprintf(snap_owner, sizeof(snap_owner), "%s", owner);
    snprintf(snap_keyboard_mode, sizeof(snap_keyboard_mode), "%s", native_keyboard_mode);
    snap_keyboard_visible = native_keyboard_visible;
    if (zones_changed) {
        for (int i = 0; i < count; i++) {
            snap_zones[i].zone = zones[i];
            memcpy(snap_zones[i].label, labels[i], sizeof(labels[i]));
        }
        snap_zone_count = count;
    }
    berrry_host_unlock(&frame_lock);
    atomic_store(&js_wants_frames, berrry_layers_wait_ms(&engine) >= 0);
    if (pixels_changed) notify_main();
}

/* ---- the main-thread API (Runtime.h) ---- */

int berrry_start(const char *resources, const char *documents, int width, int height,
                 double scale, void (^done)(int ok)) {
    const char *flag = getenv("BERRRY_JS_THREAD");
    js_threaded = !(flag && !strcmp(flag, "0"));
    berrry_layers_set_threaded(js_threaded);
    if (js_threaded && !js_loop) js_thread_start();
    NSString *res = [NSString stringWithUTF8String:resources];
    NSString *docs = [NSString stringWithUTF8String:documents];
    void (^finish)(int) = [done copy];
    js_post(^{
        // App shader layers: up before the first env, so appGl is truthful.
        berrry_gl_start(&engine);
        int ok = start_impl(res.UTF8String, docs.UTF8String, width, height, scale) == 0;
        if (ok) publish(1);
        dispatch_block_t report = ^{ engine_ready = ok; if (finish) finish(ok); };
        if (NSThread.isMainThread) report();
        else dispatch_async(dispatch_get_main_queue(), report);
    });
    return 0;
}
void berrry_resize(int width, int height, double scale) {
    js_post(^{ if (resize_impl(width, height, scale) == 0) publish(1); });
}
/* Ticks come from main's display link (Main.m). A main stall (UIKit
 * layout, the keyboard, a UI test reading the screen) would stop them,
 * and with them timers, the guest and anything pumped from the tick. The
 * watchdog is a timer on the JS run loop pushed 40 ms past every tick's start:
 * while main keeps up it never fires; in a stall it ticks every 40 ms
 * until main is back. Off in the background (berrry_set_foreground). */
static CFRunLoopTimerRef tick_watchdog;
static atomic_int app_foreground = 1;
/* service.jobs has a job running (env.keepalive): keep ticking in the
 * background for as long as Main.m keeps the process awake. */
static atomic_int keep_running;
static double stall_last_tick;
static void run_tick(int watchdog, double posted) {
    // Armed from the tick's start: a stall leaves at most ~40 ms between two.
    if (tick_watchdog) CFRunLoopTimerSetNextFireDate(tick_watchdog, CFAbsoluteTimeGetCurrent() + 0.040);
    double start = berrry_stall_ms() ? stall_now() : 0;
    if (start) {
        if (posted && start - posted >= stall_ms) berrry_stall_log("js.tick-queued", start - posted, "(JS thread busy with another job)");
        if (stall_last_tick && start - stall_last_tick >= stall_ms) berrry_stall_log("js.tick-gap", start - stall_last_tick, watchdog ? "(watchdog)" : NULL);
        if (watchdog) berrry_stall_log("js.watchdog-tick", 0, NULL);
        stall_last_tick = start;
    }
    double tt0 = swipe_trace_on() ? stall_now() : 0;
    int changed = tick_impl();
    if (tt0 && (changed || stall_now() - tt0 >= 4)) SWIPE_TRACE("js.tick run=%.1fms changed=%d", stall_now() - tt0, changed);
    if (start && stall_now() - start >= stall_ms) berrry_stall_log("js.tick-run", stall_now() - start, NULL);
    publish(changed);
}
static void tick_watchdog_start(void) {
    tick_watchdog = CFRunLoopTimerCreateWithHandler(NULL, CFAbsoluteTimeGetCurrent() + 0.040, 0.040, 0, 0,
        ^(CFRunLoopTimerRef timer) {
            (void)timer;
            int background = !atomic_load(&app_foreground);
            if (!engine_ready || (background && !atomic_load(&keep_running))) {
                CFRunLoopTimerSetNextFireDate(tick_watchdog, CFAbsoluteTimeGetCurrent() + 3600);
                return;
            }
            @autoreleasepool { run_tick(1, 0); }
            // A job keeps running with no display link: its beat is >= 1 s.
            if (background) CFRunLoopTimerSetNextFireDate(tick_watchdog, CFAbsoluteTimeGetCurrent() + 0.25);
        });
    CFRunLoopAddTimer(CFRunLoopGetCurrent(), tick_watchdog, kCFRunLoopCommonModes);
}
void berrry_set_foreground(int foreground) {
    atomic_store(&app_foreground, foreground != 0);
    // iOS may kill a backgrounded app without that being a crash: a run that
    // got here cleanly stops counting against the boot guard (RescueHost.h).
    if (!foreground) js_post(^{ irh_backgrounded(); });
}
int berrry_keepalive_wanted(void) { return atomic_load(&keep_running); }
/* BerrryHost.keepalive, on the JS thread (service.jobs tick). */
static void ios_keepalive(int foreground, int wake, const char *status) {
    (void)status;
    int keep = foreground || wake;
    if (atomic_exchange(&keep_running, keep) == keep) return;
    // Already in the background: wake the watchdog now, not in an hour.
    if (keep && tick_watchdog) CFRunLoopTimerSetNextFireDate(tick_watchdog, CFAbsoluteTimeGetCurrent());
    dispatch_async(dispatch_get_main_queue(), ^{ berrry_keepalive_changed(keep); });
}
#if BERRRY_MAC
/* BerrryHost.cpu_busy (the wine guest started or stopped), any thread:
 * MacServices.m holds an App Nap opt-out while it runs. iOS has no App Nap
 * (a background app is suspended instead), so the hook is Mac only. */
void berrry_cpu_busy_changed(int on);
static void mac_cpu_busy(int on) {
    dispatch_async(dispatch_get_main_queue(), ^{ berrry_cpu_busy_changed(on); });
}
#endif
void berrry_tick(void) {
    if (atomic_exchange(&tick_queued, 1)) return;   /* one queued tick is enough */
    double posted = berrry_stall_ms() ? stall_now() : 0;
    js_post(^{
        atomic_store(&tick_queued, 0);
        run_tick(0, posted);
    });
}
/* A move still waiting for the JS thread: newer moves update it instead of
 * queueing their own, so a JS thread busy for seconds gets one move, not a
 * replay of every sample (Android's q_touch_ex does the same). move_lock
 * guards it: main fills it, the JS thread takes it. */
typedef struct { int x, y; } MoveSample;
static pthread_mutex_t move_lock = PTHREAD_MUTEX_INITIALIZER;
static MoveSample *move_waiting;
void berrry_touch(int phase, int x, int y) {
    /* Main, before JS hears of it: an armed page swipe follows these samples
     * on the display link and settles on the UP without waiting for JS. */
    int gesture = berrry_layers_touch(phase, x, y);
    SWIPE_TRACE("touch phase=%d x=%d y=%d", phase, x, y);
    berrry_host_lock(&move_lock);
    if (phase == 1 && move_waiting) {
        move_waiting->x = x;
        move_waiting->y = y;
        berrry_host_unlock(&move_lock);
        return;
    }
    MoveSample *move = NULL;
    if (phase == 1) {
        move = malloc(sizeof(*move));
        if (move) { move->x = x; move->y = y; }
    }
    move_waiting = move;   /* any other phase ends the run of moves */
    berrry_host_unlock(&move_lock);
    js_post(^{
        int mx = x, my = y;
        if (move) {
            berrry_host_lock(&move_lock);
            mx = move->x; my = move->y;
            if (move_waiting == move) move_waiting = NULL;
            berrry_host_unlock(&move_lock);
            free(move);
        }
        double jt0 = swipe_trace_on() ? stall_now() : 0;
        int touched = touch_impl(phase, mx, my);
        if (jt0) SWIPE_TRACE("js.touch phase=%d x=%d run=%.1fms repaint=%d", phase, mx, stall_now() - jt0, touched);
        publish(touched);
        if (phase >= 2) berrry_layers_touch_handled(gesture);
    });
}
void berrry_pinch(int phase, double scale, int x, int y) {
    if (phase == 0) berrry_layers_touch(3, x, y);   /* a second finger ends a page drag */
    js_post(^{ publish(pinch_impl(phase, scale, x, y)); });
}
void berrry_key(const char *key, const char *text) {
    NSString *k = [NSString stringWithUTF8String:key ?: ""], *t = [NSString stringWithUTF8String:text ?: ""];
    js_post(^{ publish(key_impl(k.UTF8String, t.UTF8String) || 1); });
}

#if BERRRY_MAC
/* env.desktopInput() (capability desktopInput, the Mac only): what a mouse and
 * a keyboard say that the tap model cannot -- a key's release and auto-repeat,
 * the modifier keys, the pointer moving with no button down, the right and
 * middle buttons. BerrryMacView.m queues events from main; a widget that wants
 * them (wine@full: a game holds a key, aims with the mouse) drains the queue
 * from its render. Nothing is queued unless a widget polled within the last
 * second, so other widgets cost nothing; the taps (berrry_key, berrry_touch)
 * are sent as before. */
typedef struct {
    int type;            /* 0 key, 1 move, 2 button */
    int down, repeat, button, mods, x, y;
    char code[24], key[24], text[16];
} DeskEvent;
#define DESK_MAX 512
static DeskEvent desk_q[DESK_MAX];
static int desk_n;
static pthread_mutex_t desk_mu = PTHREAD_MUTEX_INITIALIZER;
static _Atomic double desk_polled;   /* desk_now() of the last drain */
static double desk_now(void) { return (double)clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1e9; }

static void desk_push(const DeskEvent *e) {
    if (desk_now() - atomic_load(&desk_polled) > 1.0) return;
    pthread_mutex_lock(&desk_mu);
    if (e->type == 1 && desk_n && desk_q[desk_n - 1].type == 1) desk_q[desk_n - 1] = *e;   /* moves coalesce */
    else if (desk_n < DESK_MAX) desk_q[desk_n++] = *e;
    pthread_mutex_unlock(&desk_mu);
    js_post(^{ publish(1); });
}
void berrry_mac_desk_key(int down, int repeat, int mods, const char *code, const char *key, const char *text) {
    DeskEvent e = {0};
    e.type = 0; e.down = down; e.repeat = repeat; e.mods = mods;
    snprintf(e.code, sizeof e.code, "%s", code ?: "");
    snprintf(e.key, sizeof e.key, "%s", key ?: "");
    snprintf(e.text, sizeof e.text, "%s", text ?: "");
    desk_push(&e);
}
void berrry_mac_desk_pointer(int type, int button, int down, int x, int y, int mods) {
    DeskEvent e = {0};
    e.type = type; e.button = button; e.down = down; e.x = x; e.y = y; e.mods = mods;
    desk_push(&e);
}
/* Seconds since a widget last drained the queue. */
double berrry_mac_desk_age(void) { return desk_now() - atomic_load(&desk_polled); }
/* env.hideCursorIn(x, y, w, h), in screen pixels: no Mac pointer over that
 * rectangle (a game there paints its own); no arguments shows it again. It
 * lasts while the widget keeps draining desktopInput() (BerrryMacView tick). */
void berrry_mac_hide_cursor(int x, int y, int w, int h);
static JSValue js_hide_cursor_in(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    int r[4] = {0};
    for (int i = 0; i < 4 && argc >= 4; i++) if (JS_ToInt32(ctx, &r[i], argv[i])) return JS_EXCEPTION;
    berrry_mac_hide_cursor(r[0], r[1], r[2], r[3]);
    return JS_UNDEFINED;
}
static JSValue js_desktop_input(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    atomic_store(&desk_polled, desk_now());
    DeskEvent q[DESK_MAX];
    pthread_mutex_lock(&desk_mu);
    int n = desk_n;
    memcpy(q, desk_q, (size_t)n * sizeof q[0]);
    desk_n = 0;
    pthread_mutex_unlock(&desk_mu);
    JSValue out = JS_NewArray(ctx);
    for (int i = 0; i < n; i++) {
        DeskEvent *e = &q[i];
        JSValue o = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, o, "type", JS_NewString(ctx, e->type == 0 ? "key" : e->type == 1 ? "move" : "button"));
        if (e->type == 0) {
            JS_SetPropertyStr(ctx, o, "code", JS_NewString(ctx, e->code));
            JS_SetPropertyStr(ctx, o, "key", JS_NewString(ctx, e->key));
            JS_SetPropertyStr(ctx, o, "text", JS_NewString(ctx, e->text));
            JS_SetPropertyStr(ctx, o, "repeat", JS_NewBool(ctx, e->repeat));
        } else {
            JS_SetPropertyStr(ctx, o, "x", JS_NewInt32(ctx, e->x));
            JS_SetPropertyStr(ctx, o, "y", JS_NewInt32(ctx, e->y));
            if (e->type == 2) JS_SetPropertyStr(ctx, o, "button", JS_NewInt32(ctx, e->button));
        }
        if (e->type != 1) JS_SetPropertyStr(ctx, o, "down", JS_NewBool(ctx, e->down));
        JS_SetPropertyStr(ctx, o, "shift", JS_NewBool(ctx, (e->mods & 1) != 0));
        JS_SetPropertyStr(ctx, o, "ctrl", JS_NewBool(ctx, (e->mods & 2) != 0));
        JS_SetPropertyStr(ctx, o, "alt", JS_NewBool(ctx, (e->mods & 4) != 0));
        JS_SetPropertyStr(ctx, o, "meta", JS_NewBool(ctx, (e->mods & 8) != 0));
        JS_SetPropertyUint32(ctx, out, (uint32_t)i, o);
    }
    return out;
}
#endif
void berrry_save(void (^done)(void)) {
    void (^finish)(void) = [done copy];
    js_post(^{
        save_impl();
        if (!finish) return;
        if (NSThread.isMainThread) finish();
        else dispatch_async(dispatch_get_main_queue(), finish);
    });
}
/* Presenter callback on main: a swipe's incoming page is the base's band,
 * which only the committed copy holds safely. Wait (0) until JS committed
 * the base this scene was built from. */
static int present_threaded(const LayerSceneItem *items, int count) {
    if (!items) return berrry_layer_presenter_present(NULL, 0);
    static LayerSceneItem *copy;
    static int cap;
    if (count > cap) {
        LayerSceneItem *grown = (LayerSceneItem *)realloc(copy, (size_t)count * sizeof(*copy));
        if (!grown) return 0;
        copy = grown; cap = count;
    }
    berrry_host_lock(&frame_lock);
    int ok = 1;
    for (int i = 0; i < count && ok; i++) {
        copy[i] = items[i];
        if (items[i].slot != LAYER_SCENE_SLOT_BASE) continue;
        int y = (int)items[i].ty;
        ok = frame_pixels && items[i].texture_version == frame_base_version &&
             items[i].tex_w == frame_w && y >= 0 && y + items[i].tex_h <= frame_h;
        copy[i].pixels = frame_pixels + (size_t)y * frame_w;
        copy[i].texture_version = frame_serial;
    }
    if (swipe_trace_on()) {
        char buf[512]; int n = 0;
        for (int i = 0; i < count && n < (int)sizeof(buf) - 64; i++)
            if (items[i].slot < 0)
                n += snprintf(buf + n, sizeof(buf) - n, " s%d:tx=%.0f,v=%u", items[i].slot, items[i].tx, items[i].texture_version);
        SWIPE_TRACE("present ok=%d n=%d framev=%u serial=%u%s", ok, count, frame_base_version, frame_serial, buf);
    }
    STALL_T0();
    double pt0 = swipe_trace_on() ? stall_now() : 0;
    if (ok) ok = berrry_layer_presenter_present(copy, count);
    if (pt0) SWIPE_TRACE("present.run %.1fms", stall_now() - pt0);
    STALL_END("main.present-holding-lock", NULL);
    berrry_host_unlock(&frame_lock);
    return ok;
}
int berrry_host_frame(int *wants_frames) {
    int animating = 0, shown = 0;
    static int trace_hooked;
    if (!trace_hooked && swipe_trace_on()) { trace_hooked = 1; berrry_layers_set_trace(swipe_trace_engine); }
    if (engine_ready && js_threaded)
        shown = berrry_layers_host_frame(&engine, present_threaded, &animating);
    if (shown < 0) berrry_tick();   /* the JS thread composites it in software */
    if (shown <= 0 && animating) SWIPE_TRACE("hostframe shown=%d (%s)", shown, shown < 0 ? "software" : "skipped");
    else if (!animating) SWIPE_TRACE("link idle");
    if (wants_frames) *wants_frames = animating || atomic_load(&js_wants_frames);
    return shown;
}

static double draw_t0;
int berrry_frame_lock(const uint32_t **pixels, int *width, int *height) {
    berrry_host_lock(&frame_lock);
    SWIPE_TRACE("draw serial=%u", frame_serial);
    draw_t0 = swipe_trace_on() ? stall_now() : 0;
    *pixels = frame_pixels; *width = frame_w; *height = frame_h;
    return frame_pixels != NULL;
}
void berrry_frame_unlock(void) {
    if (draw_t0) SWIPE_TRACE("draw.run %.1fms", stall_now() - draw_t0);
    draw_t0 = 0;
    berrry_host_unlock(&frame_lock);
}
int berrry_pixel_gray(int x, int y) {
    berrry_host_lock(&frame_lock);
    int gray = frame_pixels && x >= 0 && y >= 0 && x < frame_w && y < frame_h
             ? raster_gray(frame_pixels[(size_t)y * frame_w + x]) : -1;
    berrry_host_unlock(&frame_lock);
    return gray;
}
/* The strings below are main's copies, valid until its next call. */
const char *berrry_route(void) {
    static char route[256];
    berrry_host_lock(&frame_lock);
    memcpy(route, snap_route, sizeof(route));
    berrry_host_unlock(&frame_lock);
    return route;
}
const char *berrry_keyboard_owner(void) {
    /* Focus is the input kernel's (lib/_runtime.js), copied out per job. */
    static char owner[OWNER_ID_LEN];
    berrry_host_lock(&frame_lock);
    memcpy(owner, snap_owner, sizeof(owner));
    berrry_host_unlock(&frame_lock);
    return owner;
}
int berrry_native_keyboard_visible(void) {
    berrry_host_lock(&frame_lock);
    int visible = snap_keyboard_visible;
    berrry_host_unlock(&frame_lock);
    return visible;
}
const char *berrry_native_keyboard_mode(void) {
    static char mode[32];
    berrry_host_lock(&frame_lock);
    memcpy(mode, snap_keyboard_mode, sizeof(mode));
    berrry_host_unlock(&frame_lock);
    return mode[0] ? mode : "text";
}
int berrry_zone_count(void) {
    berrry_host_lock(&frame_lock);
    int count = snap_zone_count;
    berrry_host_unlock(&frame_lock);
    return count;
}
const char *berrry_zone(int index, int *x, int *y, int *w, int *h) {
    static char id[HIT_ID_LEN];
    berrry_host_lock(&frame_lock);
    id[0] = 0; *x = *y = *w = *h = 0;
    if (index >= 0 && index < snap_zone_count) {
        HitZone *zone = &snap_zones[index].zone;
        *x = zone->x; *y = zone->y; *w = zone->w; *h = zone->h;
        memcpy(id, zone->id, sizeof(id));
    }
    berrry_host_unlock(&frame_lock);
    return id;
}
const char *berrry_zone_label(int index) {
    static char label[128];
    berrry_host_lock(&frame_lock);
    label[0] = 0;
    if (index >= 0 && index < snap_zone_count) memcpy(label, snap_zones[index].label, sizeof(label));
    berrry_host_unlock(&frame_lock);
    return label;
}

/* Foundation-only bridge keeps native UIKit services out of the shared engine.
 * Values are JSON data or copied PCM bytes, never retained JS pointers. */
static JSValue native_call(JSContext *ctx, JSValueConst this_val, int argc,
                           JSValueConst *argv, int magic, JSValue *data) {
    if (!native_handler) return JS_UNDEFINED;
    NSString *operation = js_string(ctx, data[0]);
    JSValue array = JS_NewArray(ctx);
    for (int i = 0; i < argc; i++) JS_SetPropertyUint32(ctx, array, i, JS_DupValue(ctx, argv[i]));
    JSValue json = JS_JSONStringify(ctx, array, JS_UNDEFINED, JS_UNDEFINED);
    JS_FreeValue(ctx, array);
    if (JS_IsException(json)) return json;
    NSString *serialized = js_string(ctx, json);
    JS_FreeValue(ctx, json);
    NSArray *args = [NSJSONSerialization JSONObjectWithData:[serialized dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
    id result = call_native(operation, args ?: @[]);
    if (!result) return JS_UNDEFINED;
    NSData *bytes = [NSJSONSerialization dataWithJSONObject:result options:NSJSONWritingFragmentsAllowed error:nil];
    if (!bytes) return JS_UNDEFINED;
    NSString *resultJSON = [[NSString alloc] initWithData:bytes encoding:NSUTF8StringEncoding];
    return JS_ParseJSON(ctx, resultJSON.UTF8String, bytes.length, "<native>");
}
static JSValue text_boundary(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    if (argc < 3 || !JS_IsString(argv[0])) return JS_UNDEFINED;
    NSString *text = js_string(ctx, argv[0]);
    double index = 0; int direction = 0;
    if (JS_ToFloat64(ctx, &index, argv[1]) || JS_ToInt32(ctx, &direction, argv[2])) return JS_EXCEPTION;
    if (!isfinite(index)) return JS_UNDEFINED;
    NSUInteger position = (NSUInteger)fmax(0, fmin(text.length, floor(index)));
    if (direction < 0 && position > 0) position = [text rangeOfComposedCharacterSequenceAtIndex:position-1].location;
    else if (position < text.length) {
        NSRange cluster = [text rangeOfComposedCharacterSequenceAtIndex:position];
        position = direction > 0 ? NSMaxRange(cluster) : cluster.location;
    }
    return JS_NewInt64(ctx, position);
}

static JSValue text_repeat_drag(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    int delay = 0;
    if (argc && JS_ToInt32(ctx, &delay, argv[0])) return JS_EXCEPTION;
    drag_repeat_at = touching && dragging && delay > 0 ? monotonic_ms() + MAX(50, MIN(1000, delay)) : 0;
    return JS_UNDEFINED;
}
static JSValue text_word_range(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 2 || !JS_IsString(argv[0])) return JS_UNDEFINED;
    NSString *text = js_string(ctx, argv[0]);
    double index;
    if (JS_ToFloat64(ctx, &index, argv[1])) return JS_EXCEPTION;
    if (!isfinite(index) || !text.length) return JS_UNDEFINED;
    NSUInteger position = (NSUInteger)fmax(0, fmin(text.length-1, floor(index)));
    __block NSRange found = [text rangeOfComposedCharacterSequenceAtIndex:position];
    [text enumerateSubstringsInRange:NSMakeRange(0,text.length)
        options:NSStringEnumerationByWords | NSStringEnumerationSubstringNotRequired
        usingBlock:^(NSString *part, NSRange range, NSRange enclosing, BOOL *stop) {
            if (NSLocationInRange(position,range)) { found = range; *stop = YES; }
            else if (range.location > position) *stop = YES;
        }];
    JSValue result = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx,result,"start",JS_NewInt64(ctx,found.location));
    JS_SetPropertyStr(ctx,result,"end",JS_NewInt64(ctx,NSMaxRange(found)));
    return result;
}

static void native_method(JSContext *ctx, JSValue object, const char *name, NSString *operation) {
    JSValue data = JS_NewString(ctx, operation.UTF8String);
    JS_SetPropertyStr(ctx, object, name, JS_NewCFunctionData(ctx, native_call, 0, 0, 1, &data));
    JS_FreeValue(ctx, data);
}
static JSValue native_request(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv, int magic, JSValue *operationData) {
    if (!native_request_handler) return JS_ThrowInternalError(ctx, "Native service unavailable");
    NSString *operation = js_string(ctx, operationData[0]);
    NSArray *arguments;
    if ([operation isEqual:@"pcm.write"]) {
        if (argc != 1) return JS_ThrowTypeError(ctx, "Expected PCM16 Uint8Array");
        size_t offset = 0, length = 0, elementSize = 0;
        JSValue buffer = JS_GetTypedArrayBuffer(ctx, argv[0], &offset, &length, &elementSize);
        if (JS_IsException(buffer)) return buffer;
        size_t size = 0;
        uint8_t *bytes = JS_GetArrayBuffer(ctx, &size, buffer);
        if (!bytes || elementSize != 1 || length == 0 || length > 4*1024*1024 || offset > size || length > size-offset) {
            JS_FreeValue(ctx, buffer);
            return JS_ThrowTypeError(ctx, "Expected bounded PCM16 Uint8Array");
        }
        arguments = @[[NSData dataWithBytes:bytes+offset length:length]];
        JS_FreeValue(ctx, buffer);
    } else {
    JSValue args = JS_NewArray(ctx);
    for (int i = 0; i < argc; i++) JS_SetPropertyUint32(ctx, args, i, JS_DupValue(ctx, argv[i]));
    JSValue jsonArgs = JS_JSONStringify(ctx, args, JS_UNDEFINED, JS_UNDEFINED);
    JS_FreeValue(ctx, args);
    if (JS_IsException(jsonArgs)) return jsonArgs;
    NSString *serialized = js_string(ctx, jsonArgs);
    JS_FreeValue(ctx, jsonArgs);
    arguments = [NSJSONSerialization JSONObjectWithData:[serialized dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
    }
    JSValue functions[2];
    JSValue promise = JS_NewPromiseCapability(ctx, functions);
    if (JS_IsException(promise)) return promise;
    JSValue resolve = functions[0], reject = functions[1];
    __block BOOL completed = NO;
    BerrryNativeRequestHandler request = native_request_handler;
    void (^completion)(NSDictionary *) = ^(NSDictionary *result) {
        js_post(^{
            if (completed) return;
            completed = YES;
            NSString *error = result[@"error"];
            NSData *data = error ? nil : [NSJSONSerialization dataWithJSONObject:result[@"data"] ?: NSNull.null options:NSJSONWritingFragmentsAllowed error:nil];
            JSValue value;
            if (error || !data) value = JS_NewString(ctx, (error ?: @"Invalid native response").UTF8String);
            else {
                NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
                value = JS_ParseJSON(ctx, json.UTF8String, data.length, "<location>");
            }
            BOOL failed = error || !data || JS_IsException(value);
            if (JS_IsException(value)) value = JS_GetException(ctx);
            JSValue returned = JS_Call(ctx, failed ? reject : resolve, JS_UNDEFINED, 1, &value);
            if (JS_IsException(returned)) dump_exception(ctx);
            JS_FreeValue(ctx, returned); JS_FreeValue(ctx, value);
            JS_FreeValue(ctx, resolve); JS_FreeValue(ctx, reject);
            engine.pending_render = 1;
        });
    };
    NSArray *args = arguments ?: @[];
    // Services start on main (UIKit, CoreLocation); the reply comes back here.
    if (NSThread.isMainThread || [operation isEqual:@"pcm.write"]) request(operation, args, completion);
    else dispatch_async(dispatch_get_main_queue(), ^{ request(operation, args, completion); });
    return promise;
}
static void native_async_method(JSContext *ctx, JSValue object, const char *name, NSString *operation) {
    JSValue data = JS_NewString(ctx, operation.UTF8String);
    JS_SetPropertyStr(ctx, object, name, JS_NewCFunctionData(ctx, native_request, 0, 0, 1, &data));
    JS_FreeValue(ctx, data);
}
/* env.wine (engine/wine/wine_env.c, docs/berrry-wine.md): BERRRY_WINE=1
 * builds force-load build/wine/ios-<sdk>/libberrry_wine.a, whose strong
 * definition replaces this no-op. */
__attribute__((weak)) void berrry_wine_install(JSContext *ctx, JSValue env) {
    (void)ctx; (void)env;
}

#if BERRRY_MAC && BERRRY_TERMINAL
#include "../pty_posix.h"
#include "../../engine/posix_run.h"
#include "../mac/MacAgents.h"
#include <pwd.h>
static char mac_shell[256] = "/bin/zsh";
static char mac_term_dir[1024];
static void mac_term_setup(void) {
    const char *sh = getenv("SHELL");
    struct passwd *pw = getpwuid(getuid());
    if ((!sh || !*sh) && pw && pw->pw_shell) sh = pw->pw_shell;
    if (sh && *sh && access(sh, X_OK) == 0) snprintf(mac_shell, sizeof(mac_shell), "%s", sh);
    id dir = call_native(@"terminal.directory", @[]);
    const char *d = [dir isKindOfClass:NSString.class] ? [dir UTF8String] : NULL;
    if (!d || !*d) d = pw && pw->pw_dir ? pw->pw_dir : "/";
    snprintf(mac_term_dir, sizeof(mac_term_dir), "%s", d);
    berrry_mac_probe_start(0);   // the login-shell environment (MacAgents.m)
}
#endif

void berrry_ios_install_services(JSContext *ctx, JSValue env) {
    berrry_wine_install(ctx, env);
#if BERRRY_OBJC_BRIDGE
    // env.objc (ObjcBridge.m): callbacks from blocks and delegates run on the
    // JS thread, then ask for a repaint, like an env.http reply.
    berrry_objc_install(ctx, env, ^(dispatch_block_t block) { js_post(block); },
                        ^{ engine.pending_render = 1; });
#endif
    if (!native_handler) return;
    JSValue system = JS_GetPropertyStr(ctx, env, "system");
    NSString *home = BerrryUserHome(); // what commands get as HOME
    JS_SetPropertyStr(ctx, system, "homeDirectory", JS_NewString(ctx, home.UTF8String));
    JS_FreeValue(ctx, system);
    JSValue text = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, text, "boundary", JS_NewCFunction(ctx, text_boundary, "boundary", 3));
    JS_SetPropertyStr(ctx, text, "repeatDrag", JS_NewCFunction(ctx, text_repeat_drag, "repeatDrag", 1));
    JS_SetPropertyStr(ctx, text, "wordRange", JS_NewCFunction(ctx, text_word_range, "wordRange", 2));
    JS_SetPropertyStr(ctx, env, "text", text);
#if BERRRY_MAC
    {   // The Mac host (hosts/mac/MacServices.m) backs only these so far. The
        // libs detect a service by its env object (lib/_camera.js ...), so
        // the rest are not installed at all; capabilities stay as describe
        // left them (docs/mac-berrry-os.md, "Capabilities on the Mac").
        JSValue clipboard = JS_NewObject(ctx);
        native_method(ctx, clipboard, "get", @"clipboard.get");
        native_method(ctx, clipboard, "set", @"clipboard.set");
        JS_SetPropertyStr(ctx, env, "clipboard", clipboard);
        native_method(ctx, env, "openUrl", @"openUrl");
        native_method(ctx, env, "share", @"share");
        JSValue apps = JS_NewObject(ctx);
        native_method(ctx, apps, "list", @"apps.list");
        native_method(ctx, apps, "open", @"apps.open");
        JS_SetPropertyStr(ctx, env, "apps", apps);
        JS_SetPropertyStr(ctx, env, "desktopInput", JS_NewCFunction(ctx, js_desktop_input, "desktopInput", 0));
        JS_SetPropertyStr(ctx, env, "hideCursorIn", JS_NewCFunction(ctx, js_hide_cursor_in, "hideCursorIn", 4));
        // Agent support (hosts/mac/MacAgents.m): the login-shell probe's
        // CLIs, Codex threads, this window's project. lib/_agents.js and
        // lib/_projects.js are the only callers.
        JSValue agentHost = JS_NewObject(ctx);
        native_method(ctx, agentHost, "info", @"agents.info");
        native_method(ctx, agentHost, "redetect", @"agents.redetect");
        native_method(ctx, agentHost, "codexThreads", @"agents.codexThreads");
        JS_SetPropertyStr(ctx, env, "agentHost", agentHost);
        JSValue projects = JS_NewObject(ctx);
        native_method(ctx, projects, "current", @"projects.current");
        native_method(ctx, projects, "recent", @"projects.recent");
        native_method(ctx, projects, "open", @"projects.open");
        native_method(ctx, projects, "pick", @"projects.pick");
        JS_SetPropertyStr(ctx, env, "projects", projects);
#if BERRRY_TERMINAL
        mac_term_setup();
        JSValue sys = JS_GetPropertyStr(ctx, env, "system");
        // terminal@full starts this instead of the Android bootstrap bash.
        JS_SetPropertyStr(ctx, sys, "shell", JS_NewString(ctx, mac_shell));
        JS_SetPropertyStr(ctx, sys, "terminalDirectory", JS_NewString(ctx, mac_term_dir));
        JS_FreeValue(ctx, sys);
#endif
        JSValue caps = JS_GetPropertyStr(ctx, env, "capabilities");
        JS_SetPropertyStr(ctx, caps, "openUrl", JS_TRUE);
        JS_SetPropertyStr(ctx, caps, "share", JS_TRUE);
        JS_SetPropertyStr(ctx, caps, "appList", JS_TRUE);    // /Applications (MacServices.m)
        JS_SetPropertyStr(ctx, caps, "appLaunch", JS_TRUE);
        JS_SetPropertyStr(ctx, caps, "pty", JS_NewBool(ctx, BERRRY_TERMINAL));
        JS_SetPropertyStr(ctx, caps, "terminal", JS_NewBool(ctx, BERRRY_TERMINAL));
        JS_SetPropertyStr(ctx, caps, "desktopInput", JS_TRUE);   // env.desktopInput (keys up, hover, buttons)
        JS_FreeValue(ctx, caps);
        return;
    }
#endif
    JSValue agents = JS_NewObject(ctx);
    native_method(ctx, agents, "configure", @"agents.configure");
    JS_SetPropertyStr(ctx, env, "agents", agents);
    JSValue clipboard = JS_NewObject(ctx);
    native_method(ctx, clipboard, "get", @"clipboard.get");
    native_method(ctx, clipboard, "set", @"clipboard.set");
    JS_SetPropertyStr(ctx, env, "clipboard", clipboard);
    native_method(ctx, env, "openUrl", @"openUrl");
    native_method(ctx, env, "share", @"share");
    JSValue apps = JS_NewObject(ctx);
    native_method(ctx, apps, "list", @"apps.list");
    native_method(ctx, apps, "open", @"apps.open");
    JS_SetPropertyStr(ctx, env, "apps", apps);
    JSValue documents = JS_NewObject(ctx);
    for (NSString *name in @[@"directory", @"status", @"import", @"export"])
        native_method(ctx, documents, name.UTF8String, [@"documents." stringByAppendingString:name]);
    JS_SetPropertyStr(ctx, env, "documents", documents);
    // Picked folders and the Open in Berrry inbox (OpenIn.h; lib/_folders.js,
    // app.openin@full).
    JSValue folders = JS_NewObject(ctx);
    for (NSString *name in @[@"list", @"pick", @"status", @"remove"])
        native_method(ctx, folders, name.UTF8String, [@"folders." stringByAppendingString:name]);
    JS_SetPropertyStr(ctx, env, "folders", folders);
    JSValue inbox = JS_NewObject(ctx);
    for (NSString *name in @[@"directory", @"collect"])
        native_method(ctx, inbox, name.UTF8String, [@"inbox." stringByAppendingString:name]);
    JS_SetPropertyStr(ctx, env, "inbox", inbox);
    JSValue audio = JS_NewObject(ctx);
    for (NSString *name in @[@"play", @"queue", @"pause", @"resume", @"stop", @"seek", @"volume", @"status", @"prewarm"])
        native_method(ctx, audio, name.UTF8String, [@"audio." stringByAppendingString:name]);
    JS_SetPropertyStr(ctx, env, "audio", audio);
    JSValue microphone = JS_NewObject(ctx);
    for (NSString *name in @[@"start", @"stop", @"status", @"samples", @"files"])
        native_method(ctx, microphone, name.UTF8String, [@"microphone." stringByAppendingString:name]);
    JS_SetPropertyStr(ctx, env, "microphone", microphone);
    JSValue haptics = JS_NewObject(ctx);
    for (NSString *name in @[@"supported", @"play", @"stop"])
        native_method(ctx, haptics, name.UTF8String, [@"haptics." stringByAppendingString:name]);
    JS_SetPropertyStr(ctx, env, "haptics", haptics);
    JSValue light = JS_NewObject(ctx);
    for (NSString *name in @[@"status", @"torch", @"brightness"])
        native_method(ctx, light, name.UTF8String, [@"light." stringByAppendingString:name]);
    JS_SetPropertyStr(ctx, env, "light", light);
    JSValue camera = JS_NewObject(ctx);
    for (NSString *name in @[@"start", @"stop", @"status", @"setRect", @"capture", @"flip", @"flash", @"exposure", @"focus", @"directory"])
        native_method(ctx, camera, name.UTF8String, [@"camera." stringByAppendingString:name]);
    JS_SetPropertyStr(ctx, env, "camera", camera);
    if (native_request_handler) {
        JSValue alarms = JS_NewObject(ctx);
        native_method(ctx, alarms, "consumeNotification", @"alarms.consumeNotification");
        for (NSString *name in @[@"list", @"add", @"toggle", @"remove", @"scheduleAt", @"cancelAt"])
            native_async_method(ctx, alarms, name.UTF8String, [@"alarms." stringByAppendingString:name]);
        JS_SetPropertyStr(ctx, env, "alarms", alarms);
        JSValue pcm = JS_NewObject(ctx);
        for (NSString *name in @[@"start", @"stop", @"status"])
            native_method(ctx, pcm, name.UTF8String, [@"pcm." stringByAppendingString:name]);
        native_async_method(ctx, pcm, "write", @"pcm.write");
        JS_SetPropertyStr(ctx, env, "pcm", pcm);
        JSValue location = JS_NewObject(ctx);
        native_method(ctx, location, "get", @"location.get");
        native_method(ctx, location, "providers", @"location.providers");
        native_async_method(ctx, location, "request", @"location.request");
        JS_SetPropertyStr(ctx, env, "location", location);
        JSValue contacts = JS_NewObject(ctx);
        for (NSString *name in @[@"list", @"getByPhone", @"add", @"remove"])
            native_async_method(ctx, contacts, name.UTF8String, [@"contacts." stringByAppendingString:name]);
        native_method(ctx, contacts, "status", @"contacts.status");
        JS_SetPropertyStr(ctx, env, "contacts", contacts);
        JSValue calendar = JS_NewObject(ctx);
        for (NSString *name in @[@"listCalendars", @"listEvents", @"addEvent", @"updateEvent", @"removeEvent"])
            native_async_method(ctx, calendar, name.UTF8String, [@"calendar." stringByAppendingString:name]);
        native_method(ctx, calendar, "revision", @"calendar.revision");
        native_method(ctx, calendar, "timezone", @"calendar.timezone");
        JS_SetPropertyStr(ctx, env, "calendar", calendar);
        // The Photos library (PhotosProvider.m; lib/_photos.js).
        JSValue photos = JS_NewObject(ctx);
        native_method(ctx, photos, "status", @"photos.status");
        for (NSString *name in @[@"request", @"albums", @"assets", @"thumbs", @"image", @"export", @"save"])
            native_async_method(ctx, photos, name.UTF8String, [@"photos." stringByAppendingString:name]);
        JS_SetPropertyStr(ctx, env, "photos", photos);
    }
    JSValue web = JS_NewObject(ctx);
    for (NSString *name in @[@"setRect", @"setViewHeight", @"show", @"hide", @"load", @"url", @"title", @"ready", @"loading", @"back", @"forward", @"scrollBy", @"commitText", @"deleteSurrounding", @"sendKey"])
        native_method(ctx, web, name.UTF8String, [@"web." stringByAppendingString:name]);
    JSValue tabs = JS_NewObject(ctx);
    for (NSString *name in @[@"create", @"active", @"list", @"switch", @"close"])
        native_method(ctx, tabs, name.UTF8String, [@"web.tabs." stringByAppendingString:name]);
    JS_SetPropertyStr(ctx, web, "tabs", tabs);
    JS_SetPropertyStr(ctx, env, "web", web);
    JSValue network = JS_NewObject(ctx);
    native_method(ctx, network, "status", @"network.status");
    JS_SetPropertyStr(ctx, env, "network", network);
    JSValue sound = JS_NewObject(ctx);
    native_method(ctx, sound, "status", @"sound.status");
    JS_SetPropertyStr(ctx, env, "sound", sound);
    JSValue messages = JS_NewObject(ctx);
    for (NSString *name in @[@"canCompose", @"compose", @"result"])
        native_method(ctx, messages, name.UTF8String, [@"messages." stringByAppendingString:name]);
    JS_SetPropertyStr(ctx, env, "messages", messages);
    JSValue caps = JS_GetPropertyStr(ctx, env, "capabilities");
    // Handoffs: the system places the call or sends the message the app
    // composed. Neither grants call-log or message-store access.
    id canCall = call_native(@"handoff.canCall", @[]);
    id canMessage = call_native(@"messages.canCompose", @[]);
    JS_SetPropertyStr(ctx, caps, "callHandoff", JS_NewBool(ctx, [canCall boolValue]));
    JS_SetPropertyStr(ctx, caps, "messageHandoff", JS_NewBool(ctx, [canMessage boolValue]));
    JS_SetPropertyStr(ctx, caps, "networkStatus", JS_NewBool(ctx, native_handler != nil));
    JS_SetPropertyStr(ctx, caps, "volumeStatus", JS_NewBool(ctx, native_handler != nil));
    JS_SetPropertyStr(ctx, caps, "haptics", JS_NewBool(ctx, native_handler && [call_native(@"haptics.supported", @[]) boolValue]));
    JS_SetPropertyStr(ctx, caps, "share", JS_TRUE);
    JS_SetPropertyStr(ctx, caps, "openUrl", JS_TRUE);
    JS_SetPropertyStr(ctx, caps, "appLaunch", JS_TRUE);
    JS_SetPropertyStr(ctx, caps, "appList", JS_FALSE); // catalog only: iOS cannot enumerate apps
    JS_SetPropertyStr(ctx, caps, "deepLink", JS_TRUE);
    JS_SetPropertyStr(ctx, caps, "webview", JS_TRUE);
    JS_SetPropertyStr(ctx, caps, "browser", JS_TRUE);
    JS_SetPropertyStr(ctx, caps, "terminal", JS_NewBool(ctx, BERRRY_TERMINAL));
    JS_SetPropertyStr(ctx, caps, "localCommands", JS_NewBool(ctx, BERRRY_TERMINAL));
    JS_SetPropertyStr(ctx, caps, "audio", JS_TRUE);
    JS_SetPropertyStr(ctx, caps, "audioCapture", JS_TRUE);
    JS_SetPropertyStr(ctx, caps, "gps", JS_NewBool(ctx, native_request_handler != nil));
    JS_SetPropertyStr(ctx, caps, "maps", JS_TRUE);
    JS_SetPropertyStr(ctx, caps, "flashlight", JS_TRUE);
    JS_SetPropertyStr(ctx, caps, "camera", JS_TRUE);
    JS_SetPropertyStr(ctx, caps, "contactsProvider", JS_NewBool(ctx, native_request_handler != nil));
    JS_SetPropertyStr(ctx, caps, "calendarProvider", JS_NewBool(ctx, native_request_handler != nil));
    JS_SetPropertyStr(ctx, caps, "photoLibrary", JS_NewBool(ctx, native_request_handler != nil));
    // Folders picked in Files, kept as bookmarks; Open in / Share to Berrry.
    JS_SetPropertyStr(ctx, caps, "folderAccess", JS_TRUE);
    JS_SetPropertyStr(ctx, caps, "openIn", JS_TRUE);
    JS_FreeValue(ctx, caps);
}

/* The services, then what a single app's berrry-app.json says about itself
 * (load_bundled_app): env.system.standalone/appName/appRoot and its capability
 * overrides, applied after every service has set its own. */
static void install_env(JSContext *ctx, JSValue env) {
    berrry_ios_install_services(ctx, env);
    // lib/_wine_apps.js: "store" lists only the programs a store build may
    // offer. The manifest's features.wineCatalog, or BERRRY_WINE_CATALOG
    // (dev: try either catalog in any build).
    const char *wine_catalog = getenv("BERRRY_WINE_CATALOG");
    if (!(wine_catalog && *wine_catalog) && [bundled_app[@"wineCatalog"] isKindOfClass:NSString.class])
        wine_catalog = [bundled_app[@"wineCatalog"] UTF8String];
    if (wine_catalog && *wine_catalog) {
        JSValue sys = JS_GetPropertyStr(ctx, env, "system");
        if (JS_IsObject(sys)) JS_SetPropertyStr(ctx, sys, "wineCatalog", JS_NewString(ctx, wine_catalog));
        JS_FreeValue(ctx, sys);
    }
    if (!bundled_app) return;
    JSValue system = JS_GetPropertyStr(ctx, env, "system");
    if (JS_IsObject(system)) {
        JS_SetPropertyStr(ctx, system, "standalone", JS_NewBool(ctx, app_standalone()));
        NSString *name = bundled_app[@"name"];
        if ([name isKindOfClass:NSString.class])
            JS_SetPropertyStr(ctx, system, "appName", JS_NewString(ctx, name.UTF8String));
        NSString *root = bundled_app[@"root"];   // lib/_stdlib.js: no floating Back on it
        if ([root isKindOfClass:NSString.class])
            JS_SetPropertyStr(ctx, system, "appRoot", JS_NewString(ctx, root.UTF8String));
    }
    JS_FreeValue(ctx, system);
    NSDictionary *overrides = bundled_app[@"capabilities"];
    JSValue caps = JS_GetPropertyStr(ctx, env, "capabilities");
    if (JS_IsObject(caps) && [overrides isKindOfClass:NSDictionary.class]) {
        for (NSString *key in overrides) {
            id value = overrides[key];
            if ([key isKindOfClass:NSString.class] && [value isKindOfClass:NSNumber.class])
                JS_SetPropertyStr(ctx, caps, key.UTF8String, JS_NewBool(ctx, [value boolValue]));
        }
    }
#if !BERRRY_TERMINAL
    // Not compiled in (Runtime.h): no override can turn these back on.
    if (JS_IsObject(caps)) {
        JS_SetPropertyStr(ctx, caps, "pty", JS_FALSE);
        JS_SetPropertyStr(ctx, caps, "terminal", JS_FALSE);
        JS_SetPropertyStr(ctx, caps, "localCommands", JS_FALSE);
    }
#endif
    JS_FreeValue(ctx, caps);
}

/* ---- BerrryHost (engine/berrry_host.h) ---- */

static void ios_frame_begin(Runner *r) { (void)r; berrry_ios_frame_boundary(1); }
// env.layers on Core Animation (LayerPresenter.m); 0 = composite in software.
static int ios_layers_present(Runner *r, const LayerSceneItem *items, int count) {
    (void)r;
    return berrry_layer_presenter_present(items, count);
}
static void ios_frame_end(Runner *r) { (void)r; berrry_ios_frame_boundary(0); }
// env.layers.gl on the GL thread (LayerGL.m).
static int ios_app_gl_ready(Runner *r) { (void)r; return berrry_gl_ready(); }
static void ios_app_gl_kick(Runner *r) { (void)r; berrry_gl_kick(); }
static void ios_describe(JSContext *ctx, Runner *r, JSValue system, JSValue caps) {
    (void)r;
    // CFBundleVersion is the commit count build-ios.sh passes in.
    NSDictionary *info = NSBundle.mainBundle.infoDictionary;
    NSString *name = info[@"CFBundleShortVersionString"];
    berrry_set_version(ctx, system, name.UTF8String, [info[@"CFBundleVersion"] longLongValue]);
    // The GPL flavor (BERRRY_LINUXKIT=1) embeds ios-linuxkit: say so, and
    // where the source is (Settings > About shows it).
    // (A file check, not CommandLinux.m: the Mac builds share this file.)
    if ([NSFileManager.defaultManager fileExistsAtPath:[NSBundle.mainBundle.privateFrameworksPath
            stringByAppendingPathComponent:@"LinuxkitEmbedded.framework/LinuxkitEmbedded"]]) {
        JS_SetPropertyStr(ctx, caps, "linuxGuest", JS_NewBool(ctx, 1));
        JS_SetPropertyStr(ctx, system, "license", JS_NewString(ctx,
            "GPL-3.0 build (Linux guest: ios-linuxkit). Source: Berrry at this build's"
            " commit + github.com/rcarmo/ios-linuxkit with tools/ios/patches/linuxkit;"
            " licenses in the app's legal/ folder."));
    }
#if BERRRY_MAC
    // docs/mac-berrry-os.md M2: a window, mouse/trackpad and keys, http, a
    // Core Animation presenter; pty/terminal/share/apps are set with their
    // services in berrry_ios_install_services. No app GL, no AV/location.
    JS_SetPropertyStr(ctx, caps, "mac", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, caps, "framebuffer", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, caps, "network", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, caps, "maps", JS_NewBool(ctx, 1));   // tiles over env.http
    JS_SetPropertyStr(ctx, caps, "hardwareKeyboard", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, caps, "overlayKeyboard", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, system, "hardwareKeyboard", JS_NewBool(ctx, 1));
    return;
#endif
    JS_SetPropertyStr(ctx, caps, "ios", JS_NewBool(ctx, 1));
    // UIKit shows the engine's buffer as an image; there is no e-ink panel.
    JS_SetPropertyStr(ctx, caps, "framebuffer", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, caps, "network", JS_NewBool(ctx, 1));
    // Background (docs/background-jobs.md): a timer is a local notification
    // (env.alarms); a running agent keeps the process up with silent audio,
    // which the App Store build (BERRRY_STORE) leaves out.
    JS_SetPropertyStr(ctx, caps, "bgTimer", JS_NewBool(ctx, 1));
#ifndef BERRRY_STORE
    JS_SetPropertyStr(ctx, caps, "bgAgent", JS_NewBool(ctx, 1));
#endif
    // env.objc: the DIY build's Objective-C bridge (ObjcBridge.h).
    JS_SetPropertyStr(ctx, caps, "objc", JS_NewBool(ctx, BERRRY_OBJC_BRIDGE));
}
// UIKit points times ui_scale, and a finger on glass: a wider fling window
// than the e-ink hosts, every move reported while dragging. UIKit sends no
// moves for a still finger either, so holds are decided at release.
static void ios_gestures(Runner *r, JSContext *ctx, JSValue cfg) {
    double s = r->ui_scale > 0 ? r->ui_scale : 1;
#if BERRRY_MAC
    // A mouse does not wobble: a drag starts after a few pixels, not 24.
    JS_SetPropertyStr(ctx, cfg, "dragStart", JS_NewInt32(ctx, (int)(4 * s)));
    JS_SetPropertyStr(ctx, cfg, "dragStep", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, cfg, "tapSlop", JS_NewInt32(ctx, (int)(4 * s) + 1));
    JS_SetPropertyStr(ctx, cfg, "keySlop", JS_NewInt32(ctx, (int)(KEYBOARD_TAP_DISPLACEMENT_PX * s)));
    JS_SetPropertyStr(ctx, cfg, "swipeMin", JS_NewInt32(ctx, (int)(60 * s) + 1));
    JS_SetPropertyStr(ctx, cfg, "flingMs", JS_NewInt32(ctx, 500));
    JS_SetPropertyStr(ctx, cfg, "holdMs", JS_NewInt32(ctx, 500));
    return;
#endif
    JS_SetPropertyStr(ctx, cfg, "dragStart", JS_NewInt32(ctx, (int)(24 * s)));
    JS_SetPropertyStr(ctx, cfg, "dragStep", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, cfg, "tapSlop", JS_NewInt32(ctx, (int)(24 * s) + 1));
    JS_SetPropertyStr(ctx, cfg, "keySlop", JS_NewInt32(ctx, (int)(KEYBOARD_TAP_DISPLACEMENT_PX * s)));
    JS_SetPropertyStr(ctx, cfg, "swipeMin", JS_NewInt32(ctx, (int)(60 * s) + 1));
    JS_SetPropertyStr(ctx, cfg, "flingMs", JS_NewInt32(ctx, 500));
    JS_SetPropertyStr(ctx, cfg, "holdMs", JS_NewInt32(ctx, 500));
}
#if !BERRRY_TERMINAL
// No terminal compiled in (Runtime.h): the term_* hooks stay NULL, so
// env.termStart answers false (ENOSYS) and no child process exists.
#elif !BERRRY_MAC
// Terminals are ios_system jobs behind a pipe fd; the engine reads master_fd.
static int ios_term_start(BerrryTerminal *t, const char *shell) {
    (void)shell;
    t->master_fd = berrry_ios_term_start();
    t->alive = t->master_fd >= 0;
    if (t->alive) berrry_ios_term_resize(t->master_fd, t->cols, t->rows);
    return t->alive ? 0 : -1;
}
static int ios_term_alive(BerrryTerminal *t) {
    return t->alive && t->master_fd >= 0 && berrry_ios_term_alive(t->master_fd);
}
static void ios_term_stop(BerrryTerminal *t) {
    if (t->master_fd >= 0) berrry_ios_term_stop(t->master_fd);
}
static int ios_term_write(BerrryTerminal *t, const char *data, size_t len) {
    return berrry_ios_term_write(t->master_fd, data, len);
}
static int ios_term_paste(BerrryTerminal *t, const char *data, size_t len) {
    return berrry_ios_term_paste(t->master_fd, data, len);
}
static void ios_term_control(BerrryTerminal *t, unsigned char byte) {
    berrry_ios_term_control(t->master_fd, byte);
}
static void ios_term_reply(BerrryTerminal *t, const char *data, size_t len) {
    (void)berrry_ios_term_reply(t->master_fd, data, len);
}
static void ios_term_resize(BerrryTerminal *t, int cols, int rows) {
    berrry_ios_term_resize(t->master_fd, cols, rows);
}
static int ios_term_execute(BerrryTerminal *t, const char *argv_json) {
    return berrry_ios_term_execute(t->master_fd, argv_json);
}
#else
/* The Mac terminal: a real forkpty and the person's login shell
 * (hosts/pty_posix.c, shared with the Kindle runner). The engine reads
 * master_fd and keeps the VT state; this owns the child. Started in the
 * directory MacServices names (the repo checkout for a dev build). */
static int ios_term_start(BerrryTerminal *t, const char *shell) {
    (void)shell;   // terminal@full asks for env.system.shell; always the login shell
    // The first tab waits (up to 5 s, once) for the login-shell environment:
    // launched from Finder, this process only has launchd's PATH.
    berrry_mac_probe_wait(5000);
    char *const *envp = berrry_mac_child_envp("xterm");
    const char *base = strrchr(mac_shell, '/');
    char argv0[128];
    snprintf(argv0, sizeof(argv0), "-%s", base ? base + 1 : mac_shell);   // a login shell
    char *const argv[] = { argv0, NULL };
    pid_t pid = berrry_pty_fork(t);
    if (pid < 0) return -1;
    if (pid == 0) {
        if (chdir(mac_term_dir) != 0) (void)chdir("/");
        execve(mac_shell, argv, envp);
        _exit(127);
    }
    return 0;
}
static int mac_term_paste(BerrryTerminal *t, const char *data, size_t len) { return berrry_mac_term_paste(t, data, len); }
static void mac_term_control(BerrryTerminal *t, unsigned char byte) { berrry_mac_term_control(t, byte); }
static int mac_term_execute(BerrryTerminal *t, const char *argv_json) {
    berrry_mac_probe_wait(5000);
    return berrry_mac_term_execute(t, argv_json, mac_shell, mac_term_dir);
}
static int ios_term_alive(BerrryTerminal *t) { return berrry_pty_alive(t); }
static void ios_term_stop(BerrryTerminal *t) { berrry_pty_stop(t); }
static int ios_term_write(BerrryTerminal *t, const char *data, size_t len) {
    return berrry_pty_write(t, data, len);
}
static void ios_term_reply(BerrryTerminal *t, const char *data, size_t len) {
    (void)berrry_pty_write(t, data, len);
}
static void ios_term_resize(BerrryTerminal *t, int cols, int rows) {
    (void)cols; (void)rows;
    berrry_pty_resize(t);
}
/* terminal.run (vibe-data run): one command as the app, no tab. */
static int mac_run_command(const BerrryRunRequest *req, BerrryRunResult *res) {
    BerrryEnvp env;
    memset(&env, 0, sizeof(env));
    berrry_mac_probe_wait(5000);   // the login-shell PATH, as a terminal tab has it
    for (char *const *e = berrry_mac_child_envp("dumb"); e && *e; e++) {
        const char *eq = strchr(*e, '=');
        if (!eq || eq == *e) continue;
        char key[256];
        snprintf(key, sizeof(key), "%.*s", (int)(eq - *e), *e);
        berrry_envp_set(&env, key, eq + 1, 1);
    }
    int rc = berrry_posix_run(req, res, "/bin/sh", &env, mac_term_dir[0] ? mac_term_dir : "/");
    berrry_envp_free(&env);
    return rc;
}
#endif
/* Threaded (the default), JS belongs on berrry.js; BERRRY_JS_THREAD=0 puts
 * it on main on purpose, so there is nothing to check. */
static int ios_on_main_thread(void) { return js_loop && pthread_main_np(); }

/* env.touches(): Main.m sets the fingers on main, JS reads them. */
static pthread_mutex_t fingers_mutex = PTHREAD_MUTEX_INITIALIZER;
static BerrryTouch fingers[10];
static int finger_count;
static _Atomic long long fingers_read = -100000;

void berrry_fingers(const int *ids, const int *xs, const int *ys, int n) {
    BerrryTouch next[10];
    if (n > 10) n = 10;
    pthread_mutex_lock(&fingers_mutex);
    for (int i = 0; i < n; i++) {
        next[i] = (BerrryTouch){ ids[i], xs[i], ys[i], xs[i], ys[i] };
        for (int j = 0; j < finger_count; j++)
            if (fingers[j].id == ids[i]) { next[i].x0 = fingers[j].x0; next[i].y0 = fingers[j].y0; break; }
    }
    memcpy(fingers, next, sizeof(BerrryTouch) * (size_t)n);
    finger_count = n;
    pthread_mutex_unlock(&fingers_mutex);
}

int berrry_fingers_wanted(void) { return monotonic_ms() - fingers_read < 1000; }

static int ios_touches(BerrryTouch *out, int max) {
    fingers_read = monotonic_ms();
    pthread_mutex_lock(&fingers_mutex);
    int n = finger_count < max ? finger_count : max;
    memcpy(out, fingers, sizeof(BerrryTouch) * (size_t)n);
    pthread_mutex_unlock(&fingers_mutex);
    return n;
}

#if BERRRY_MAC
void berrry_mac_background(uint32_t abgr);   // BerrryMacView.m, any thread
#endif
static const BerrryHost *ios_host(void) {
    static const BerrryHost host = {
#if BERRRY_MAC
        .name = "mac",
#else
        .name = "ios",
#endif
        .frame_begin = ios_frame_begin,
        .frame_end = ios_frame_end,
        .describe = ios_describe,
        .keepalive = ios_keepalive,
#if BERRRY_MAC
        .cpu_busy = mac_cpu_busy,
#endif
        .install_env = install_env,
        .env_layers = 1, // retained layers: Core Animation, software fallback
        .layer_cadence = LAYER_CADENCE_VSYNC, // an LCD: animate at the display link
        .layers_present = ios_layers_present, // Mac too: CALayers on the NSView (M2)
        .app_gl_ready = ios_app_gl_ready, // ES3 on its own thread, IOSurface contents
        .app_gl_kick = ios_app_gl_kick,
        .app_gl_read = berrry_gl_read, // a shader page's last frame, for a swipe snapshot
        .gl_worker_post = berrry_gl_worker_post, // the wine guest's GPU stream executor
        .pcm_open = berrry_pcm_native_open, // the wine guest's C mixer (PCMPlayer.m)
        .pcm_write = berrry_pcm_native_write,
        .pcm_status = berrry_pcm_native_status,
        .pcm_close = berrry_pcm_native_close,
        .pcm_thread_begin = berrry_pcm_native_thread_begin,
        .raster_color = 1, // the screen shows color: keep setColor RGB, draw images in color
        .data_root_for_writes = 1, // the app bundle is read-only
        .js_memory_limit = (size_t)256 * 1024 * 1024, // Android's heap: map tiles outgrow 16MB
        .keyboard_inset = berrry_ios_keyboard_inset,
        .gestures = ios_gestures,
        .touches = ios_touches,
        .keyboard_request = berrry_ios_keyboard_request,
        .http = berrry_ios_http,
#if BERRRY_MAC
        .background = berrry_mac_background,  // the window behind the canvas (BerrryMacView.m)
#endif
#if !BERRRY_TERMINAL
        // no term_* hooks, no run_command (Runtime.h)
#elif BERRRY_MAC   // forkpty + the login shell (hosts/pty_posix.c)
        .term_start = ios_term_start,
        .term_alive = ios_term_alive,
        .term_stop = ios_term_stop,
        .term_write = ios_term_write,
        .term_reply = ios_term_reply,
        .term_resize = ios_term_resize,
        .term_paste = mac_term_paste,              // hosts/mac/MacAgents.m
        .term_control = mac_term_control,
        .term_execute = mac_term_execute,
        .term_write_returns_status = 1,
        .run_command = mac_run_command,
#else
        .term_start = ios_term_start,
        .term_alive = ios_term_alive,
        .term_stop = ios_term_stop,
        .term_write = ios_term_write,
        .term_paste = ios_term_paste,
        .term_control = ios_term_control,
        .term_reply = ios_term_reply,
        .term_resize = ios_term_resize,
        .term_execute = ios_term_execute,
        .term_write_returns_status = 1,
#endif
        .on_main_thread = ios_on_main_thread,
        .bridge_wake = berrry_tick,
        .dev_mode = irh_dev_mode,             // one mode on iOS: Dev (RescueHost.m)
        .rescue_action = irh_rescue_action,   // env.rescue.act, env.system.rescue()
    };
    return &host;
}
