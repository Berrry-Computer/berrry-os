#import <Foundation/Foundation.h>
#include "../jni/deeplink.h"
#include "Runtime.h"
/* The iOS host of the shared widget engine (engine/, docs/architecture.md).
 * The engine sources are compiled separately; this file fills the engine's
 * BerrryHost table (ios_host() at the bottom) and drives it from UIKit. */
#include "../../engine/engine.h"
#import "LayerPresenter.h"

static const BerrryHost *ios_host(void);

static int native_keyboard_enabled, native_keyboard_visible, native_keyboard_inset;
static char native_keyboard_mode[32] = "text";
void berrry_enable_native_keyboard(void) { native_keyboard_enabled = 1; }
static int berrry_ios_keyboard_inset(void) { return native_keyboard_enabled ? native_keyboard_inset : -1; }
static void berrry_ios_keyboard_request(int visible, const char *mode) {
    native_keyboard_visible = visible;
    snprintf(native_keyboard_mode, sizeof(native_keyboard_mode), "%s", mode ? mode : "text");
}
int berrry_native_keyboard_visible(void) { return native_keyboard_visible; }
const char *berrry_native_keyboard_mode(void) { return native_keyboard_mode; }
void berrry_set_keyboard_inset(int pixels) {
    if (native_keyboard_inset == pixels) return;
    native_keyboard_inset = pixels;
    berrry_native_changed();
}

static BerrryNativeHandler native_handler;
static BerrryNativeRequestHandler native_request_handler;
static NSString *terminal_directory;
void berrry_set_native_handler(BerrryNativeHandler handler) { native_handler = [handler copy]; }
void berrry_set_native_request_handler(BerrryNativeRequestHandler handler) { native_request_handler = [handler copy]; }
static int berrry_ios_term_start(void) {
    return native_handler ? [native_handler(@"terminal.start", @[terminal_directory]) intValue] : -1;
}
static int berrry_ios_term_alive(int fd) {
    return native_handler ? [native_handler(@"terminal.alive", @[@(fd)]) boolValue] : 0;
}
static void berrry_ios_term_stop(int fd) {
    if (native_handler) native_handler(@"terminal.stop", @[@(fd)]);
}
static int berrry_ios_term_write(int fd, const char *bytes, size_t length) {
    return native_handler ? [native_handler(@"terminal.write", @[@(fd), [NSData dataWithBytes:bytes length:length]]) boolValue] : 0;
}
static int berrry_ios_term_execute(int fd, const char *json) {
    NSData *data = [[NSString stringWithUTF8String:json] dataUsingEncoding:NSUTF8StringEncoding];
    id arguments = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
    if (![arguments isKindOfClass:NSArray.class] || ![arguments count] || [arguments count] > 1024) return 0;
    for (id value in arguments) if (![value isKindOfClass:NSString.class]) return 0;
    return native_handler ? [native_handler(@"terminal.execute", @[@(fd), arguments]) boolValue] : 0;
}
static int berrry_ios_term_reply(int fd, const char *bytes, size_t length) {
    return native_handler ? [native_handler(@"terminal.reply", @[@(fd), [NSData dataWithBytes:bytes length:length]]) boolValue] : 0;
}
static int berrry_ios_term_paste(int fd, const char *bytes, size_t length) {
    return native_handler ? [native_handler(@"terminal.paste", @[@(fd), [NSData dataWithBytes:bytes length:length]]) boolValue] : 0;
}
static void berrry_ios_term_control(int fd, unsigned char byte) {
    if (native_handler) native_handler(@"terminal.control", @[@(fd), @(byte)]);
}
static void berrry_ios_term_resize(int fd, int columns, int rows) {
    if (native_handler) native_handler(@"terminal.resize", @[@(fd), @(columns), @(rows)]);
}

static Runner engine;
static Options options;
static JSRuntime *runtime;
static JSContext *context;
static JSValue module, drawing, environment;
static char *state_path, *spec, *widget_path;
static RouteStack routes;
static long long next_tick;
static GestureTarget touch_target;
static int down_x, down_y, dragging, touching;
static long long down_time;
static long long drag_repeat_at;
static int drag_x, drag_y;
static char pending_link[128];
void berrry_open_clock(void) { snprintf(pending_link, sizeof(pending_link), "app.clock@full()"); berrry_native_changed(); }
int berrry_open_link(const char *url) {
    char link[sizeof(pending_link)];
    if (!berrry_deeplink_spec(url, link, sizeof(link))) return 0;
    memcpy(pending_link, link, sizeof(link)); berrry_native_changed();
    return 1;
}

void berrry_native_changed(void) { engine.pending_render = 1; }
#if DEBUG
void berrry_open_spec_for_test(const char *spec) {
    if (!spec || !spec[0] || strlen(spec) >= sizeof(pending_link)) return;
    snprintf(pending_link, sizeof(pending_link), "%s", spec); berrry_native_changed();
}
#endif

static long long battery_checked_ms;
/* The runner's sysfs probe reports a constant 100 on iOS; ask UIKit instead.
 * Unknown (simulator, Foundation-only hosts) is null, never a guessed level. */
static void refresh_system_info(void) {
    // Cheap and user-visible: an iPad keyboard can be attached at any moment.
    id hardware = native_handler ? native_handler(@"keyboard.hardware", @[]) : nil;
    if (hardware) {
        JSValue keyboard = JS_NewBool(context, [hardware boolValue]);
        JSValue system = JS_GetPropertyStr(context, environment, "system");
        JSValue caps = JS_GetPropertyStr(context, environment, "capabilities");
        if (JS_IsObject(system)) JS_SetPropertyStr(context, system, "hardwareKeyboard", JS_DupValue(context, keyboard));
        if (JS_IsObject(caps)) JS_SetPropertyStr(context, caps, "hardwareKeyboard", JS_DupValue(context, keyboard));
        JS_FreeValue(context, system); JS_FreeValue(context, caps); JS_FreeValue(context, keyboard);
    }
    long long now = monotonic_ms();
    if (battery_checked_ms && now - battery_checked_ms < 30000) return;
    battery_checked_ms = now;
    id level = native_handler ? native_handler(@"battery.level", @[]) : nil;
    id model = native_handler ? native_handler(@"device.model", @[]) : nil;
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
    if (native_handler) native_handler(beginning ? @"frame.begin" : @"frame.end", @[]);
    if (!beginning) next_tick = engine.timer_ms > 0 ? monotonic_ms() + engine.timer_ms : 0;
}
static int repaint(void) {
    int result = render_persist_frame_to_state_report(context, &engine, module, drawing,
        environment, &options, state_path, 0, spec, &routes);
    return result;
}

int berrry_start(const char *resources, const char *documents, int width, int height, double scale) {
    if (context) return -1;
    terminal_directory = [NSString stringWithUTF8String:documents];
    memset(&options, 0, sizeof(options));
    options.fallback_w = width;
    options.fallback_h = height;
    // Match UIKit points to physical pixels; do not infer Kindle DPI.
    options.scale_override = scale;
    options.refresh_mode = REFRESH_NONE;
    // A live session: state saves are debounced like Android's
    // (lib/_runtime.js saveDebounceMs), not written after every frame.
    options.interactive = 1;
    options.module_root_path = join_path(resources, "widgets");
    options.stdlib_path = join_path(options.module_root_path, "lib/_stdlib.js");
    options.widget_path = join_path(options.module_root_path,
        "apps/system/home_launcher@full+scroll__columns~int/index.js");
    options.data_root_path = join_path(documents, "data");
    options.state_path = join_path(documents, "state/home.json");
    // Inter (UI face, + Inter-Bold.ttf for setFont(n, "bold")); the engine
    // falls back to fonts/default.ttf when it is missing.
    options.font_path = join_path(resources, "fonts/Inter-Regular.ttf");
    options.fonts_dir = join_path(resources, "fonts");
    berrry_engine_set_host(ios_host());
    if (initialize_runner(&engine, &options) != 0) return -1;
    if (create_js_context(&engine, &runtime, &context) != 0) return -1;
    if (load_js_app(context, &engine, &options, &module, &drawing, &environment,
        &state_path, &spec, &widget_path, &routes) != 0) return -1;
    return repaint();
}
int berrry_resize(int width, int height, double scale) {
    if (!context || width < 1 || height < 1 || width > 8192 || height > 8192 ||
        !isfinite(scale) || scale < 0.5 || scale > 4) return -1;
    if (width == engine.width && height == engine.height && scale == engine.ui_scale) return 0;
    // A gesture started in old coordinates must not activate a newly moved zone.
    if (touching) berrry_touch(3, down_x, down_y);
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
const uint32_t *berrry_pixels(void) { return engine.base; }
int berrry_pixel_gray(int x, int y) {
    if (!engine.base || x < 0 || y < 0 || x >= engine.width || y >= engine.height) return -1;
    return raster_gray(engine.base[(size_t)y * engine.width + x]);
}
const char *berrry_route(void) { return spec ? spec : ""; }
const char *berrry_keyboard_owner(void) {
    /* Focus is the input kernel's (lib/_runtime.js); copy it out for UIKit. */
    static char owner[OWNER_ID_LEN];
    owner[0] = '\0';
    if (context) kernel_str(context, "focusOwner", owner, sizeof(owner));
    return owner;
}
void berrry_save(void) {
    if (!context) return;
    save_state(context, environment, state_path);
    save_route_session(context, environment, &options, spec, &routes);
}
int berrry_tick(void) {
    if (!context) return 0;
    if (native_handler) native_handler(@"terminal.poll", @[]);
    if (drain_terminal_output(&engine)) engine.pending_render = 1;
    drain_jobs(context);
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
        if (!spec || strcmp(spec, pending_link) != 0) {
            if (unwind_route_to_root(context, &engine, &module, environment, &state_path,
                                     &spec, &widget_path, &routes) < 0) return 0;
            if (!spec || strcmp(spec, pending_link) != 0)
                kernel_nav_request(context, "push", pending_link, "{}");
        }
        pending_link[0] = 0;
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
int berrry_layers_animating(void) {
    return context && berrry_layers_wait_ms(&engine) >= 0;
}
int berrry_touch(int phase, int x, int y) {
    if (!context) return 0;
    // UIKit reports the finger; lib/_runtime.js touch() says what it meant.
    if (phase == 0) {
        drag_repeat_at = 0;
        touching = 1; dragging = 0; down_x = x; down_y = y; down_time = monotonic_ms();
        gesture_target_at(&engine, x, y, &touch_target);
        (void)kernel_touch(context, 0, x, y, down_time, touch_target.hit);
        dispatch_synthetic_press(context, &engine, module, drawing, environment,
            x, y);
    } else if (touching) {
        if (phase == 3) {
            (void)kernel_touch(context, 3, x, y, monotonic_ms(), NULL);
            dispatch_hit_input_kind(context, &engine, &module, drawing, environment,
                &options, &state_path, &spec, &widget_path, &routes,
                touch_target.hit, 0, x, y, &touch_target, "cancel", 1);
            touching = 0; drag_repeat_at = 0;
        } else if (phase == 1) {
            int bits = kernel_touch(context, 1, x, y, monotonic_ms(), NULL);
            if (bits & KERNEL_MOVE_DRAG) {
                dragging = 1; drag_x = x; drag_y = y; drag_repeat_at = 0;
                dispatch_touch_drag(context, &engine, &module, drawing, environment,
                    &options, &state_path, &spec, &widget_path, &routes,
                    down_x, down_y, x, y, 0, NULL, &touch_target);
            }
        } else if (phase == 2) {
            touching = 0; drag_repeat_at = 0;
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
    repaint();
    return 1;
}
int berrry_key(const char *key, const char *text) {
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
/* NSURLSession replaces the Kindle curl child process. All JS stays on main.
 * The callback is optional: without one the request is still sent
 * (fire-and-forget), as on Kindle and Android. */
JSValue berrry_ios_http(JSContext *ctx, int argc, JSValueConst *argv) {
    if (!argc) return JS_UNDEFINED;
    NSString *url = js_string(ctx, argv[0]);
    NSURL *URL = url ? [NSURL URLWithString:url] : nil;
    JSValue callback = argc > 2 ? argv[2] : argc > 1 ? argv[1] : JS_UNDEFINED;
    callback = JS_IsFunction(ctx, callback) ? JS_DupValue(ctx, callback) : JS_UNDEFINED;
    int binary = js_http_opts_binary(ctx, argc, argv);
    NSMutableURLRequest *request = URL ? [NSMutableURLRequest requestWithURL:URL] : nil;
    request.timeoutInterval = 30;
    if (argc > 1 && JS_IsObject(argv[1]) && !JS_IsFunction(ctx, argv[1])) {
        for (NSString *name in @[@"method", @"body", @"headers"]) {
            JSValue value = JS_GetPropertyStr(ctx, argv[1], name.UTF8String);
            if ([name isEqualToString:@"method"]) request.HTTPMethod = js_string(ctx, value) ?: @"GET";
            if ([name isEqualToString:@"body"]) request.HTTPBody = [js_string(ctx, value) dataUsingEncoding:NSUTF8StringEncoding];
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
        dispatch_async(dispatch_get_main_queue(), ^{
            if (JS_IsUndefined(callback)) return;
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
    if (!request || ![@[@"https", @"http"] containsObject:URL.scheme.lowercaseString]) {
        complete(nil, nil, [NSError errorWithDomain:@"Berrry" code:1 userInfo:@{NSLocalizedDescriptionKey:@"Invalid HTTP URL"}]);
    } else {
        [[[NSURLSession sharedSession] dataTaskWithRequest:request completionHandler:complete] resume];
    }
    return JS_UNDEFINED;
}

int berrry_zone_count(void) { return engine.hit_zone_count; }
const char *berrry_zone(int index, int *x, int *y, int *w, int *h) {
    if (index < 0 || index >= engine.hit_zone_count) return "";
    HitZone *zone = &engine.hit_zones[index];
    *x = zone->x; *y = zone->y; *w = zone->w; *h = zone->h;
    return zone->id;
}
const char *berrry_zone_label(int index) {
    static char label[256];
    if (index < 0 || index >= engine.hit_zone_count) return "";
    const char *id = engine.hit_zones[index].id;
    if (strncmp(id, "app:", 4) == 0) {
        JSValue state = JS_GetPropertyStr(context, environment, "state");
        JSValue apps = JS_GetPropertyStr(context, state, "apps");
        JSValue app = JS_GetPropertyUint32(context, apps, (uint32_t)atoi(id + 4));
        JSValue value = JS_GetPropertyStr(context, app, "label");
        const char *text = JS_ToCString(context, value);
        snprintf(label, sizeof(label), "%s", text ? text : id);
        if (text) JS_FreeCString(context, text);
        JS_FreeValue(context, value); JS_FreeValue(context, app);
        JS_FreeValue(context, apps); JS_FreeValue(context, state);
        return label;
    }
    if (!strcmp(id, "back_btn")) return "Back";
    if (!strcmp(id, "_page_next")) return "Next page";
    if (!strcmp(id, "_page_prev")) return "Previous page";
    if (!strncmp(id, "kbd:", 4)) return id + 4;
    return id;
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
    id result = native_handler(operation, args ?: @[]);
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
    native_request_handler(operation, arguments ?: @[], ^(NSDictionary *result) {
        dispatch_async(dispatch_get_main_queue(), ^{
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
    });
    return promise;
}
static void native_async_method(JSContext *ctx, JSValue object, const char *name, NSString *operation) {
    JSValue data = JS_NewString(ctx, operation.UTF8String);
    JS_SetPropertyStr(ctx, object, name, JS_NewCFunctionData(ctx, native_request, 0, 0, 1, &data));
    JS_FreeValue(ctx, data);
}
void berrry_ios_install_services(JSContext *ctx, JSValue env) {
    if (!native_handler) return;
    JSValue system = JS_GetPropertyStr(ctx, env, "system");
    NSString *home = NSProcessInfo.processInfo.environment[@"HOME"] ?: NSHomeDirectory();
    JS_SetPropertyStr(ctx, system, "homeDirectory", JS_NewString(ctx, home.UTF8String));
    JS_FreeValue(ctx, system);
    JSValue text = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, text, "boundary", JS_NewCFunction(ctx, text_boundary, "boundary", 3));
    JS_SetPropertyStr(ctx, text, "repeatDrag", JS_NewCFunction(ctx, text_repeat_drag, "repeatDrag", 1));
    JS_SetPropertyStr(ctx, text, "wordRange", JS_NewCFunction(ctx, text_word_range, "wordRange", 2));
    JS_SetPropertyStr(ctx, env, "text", text);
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
        JS_SetPropertyStr(ctx, env, "contacts", contacts);
        JSValue calendar = JS_NewObject(ctx);
        for (NSString *name in @[@"listCalendars", @"listEvents", @"addEvent", @"updateEvent", @"removeEvent"])
            native_async_method(ctx, calendar, name.UTF8String, [@"calendar." stringByAppendingString:name]);
        native_method(ctx, calendar, "revision", @"calendar.revision");
        native_method(ctx, calendar, "timezone", @"calendar.timezone");
        JS_SetPropertyStr(ctx, env, "calendar", calendar);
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
    id canCall = native_handler ? native_handler(@"handoff.canCall", @[]) : nil;
    id canMessage = native_handler ? native_handler(@"messages.canCompose", @[]) : nil;
    JS_SetPropertyStr(ctx, caps, "callHandoff", JS_NewBool(ctx, [canCall boolValue]));
    JS_SetPropertyStr(ctx, caps, "messageHandoff", JS_NewBool(ctx, [canMessage boolValue]));
    JS_SetPropertyStr(ctx, caps, "networkStatus", JS_NewBool(ctx, native_handler != nil));
    JS_SetPropertyStr(ctx, caps, "volumeStatus", JS_NewBool(ctx, native_handler != nil));
    JS_SetPropertyStr(ctx, caps, "haptics", JS_NewBool(ctx, native_handler && [native_handler(@"haptics.supported", @[]) boolValue]));
    JS_SetPropertyStr(ctx, caps, "share", JS_TRUE);
    JS_SetPropertyStr(ctx, caps, "openUrl", JS_TRUE);
    JS_SetPropertyStr(ctx, caps, "appLaunch", JS_TRUE);
    JS_SetPropertyStr(ctx, caps, "appList", JS_FALSE); // catalog only: iOS cannot enumerate apps
    JS_SetPropertyStr(ctx, caps, "deepLink", JS_TRUE);
    JS_SetPropertyStr(ctx, caps, "webview", JS_TRUE);
    JS_SetPropertyStr(ctx, caps, "browser", JS_TRUE);
    JS_SetPropertyStr(ctx, caps, "terminal", JS_TRUE);
    JS_SetPropertyStr(ctx, caps, "localCommands", JS_TRUE);
    JS_SetPropertyStr(ctx, caps, "audio", JS_TRUE);
    JS_SetPropertyStr(ctx, caps, "audioCapture", JS_TRUE);
    JS_SetPropertyStr(ctx, caps, "gps", JS_NewBool(ctx, native_request_handler != nil));
    JS_SetPropertyStr(ctx, caps, "maps", JS_TRUE);
    JS_SetPropertyStr(ctx, caps, "flashlight", JS_TRUE);
    JS_SetPropertyStr(ctx, caps, "camera", JS_TRUE);
    JS_SetPropertyStr(ctx, caps, "contactsProvider", JS_NewBool(ctx, native_request_handler != nil));
    JS_SetPropertyStr(ctx, caps, "calendarProvider", JS_NewBool(ctx, native_request_handler != nil));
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
static void ios_describe(JSContext *ctx, Runner *r, JSValue system, JSValue caps) {
    (void)r;
    // CFBundleVersion is the commit count build-ios.sh passes in.
    NSDictionary *info = NSBundle.mainBundle.infoDictionary;
    NSString *name = info[@"CFBundleShortVersionString"];
    berrry_set_version(ctx, system, name.UTF8String, [info[@"CFBundleVersion"] longLongValue]);
    JS_SetPropertyStr(ctx, caps, "ios", JS_NewBool(ctx, 1));
    // UIKit shows the engine's buffer as an image; there is no e-ink panel.
    JS_SetPropertyStr(ctx, caps, "framebuffer", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, caps, "network", JS_NewBool(ctx, 1));
}
// UIKit points times ui_scale, and a finger on glass: a wider fling window
// than the e-ink hosts, every move reported while dragging. UIKit sends no
// moves for a still finger either, so holds are decided at release.
static void ios_gestures(Runner *r, JSContext *ctx, JSValue cfg) {
    double s = r->ui_scale > 0 ? r->ui_scale : 1;
    JS_SetPropertyStr(ctx, cfg, "dragStart", JS_NewInt32(ctx, (int)(24 * s)));
    JS_SetPropertyStr(ctx, cfg, "dragStep", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, cfg, "tapSlop", JS_NewInt32(ctx, (int)(24 * s) + 1));
    JS_SetPropertyStr(ctx, cfg, "keySlop", JS_NewInt32(ctx, (int)(KEYBOARD_TAP_DISPLACEMENT_PX * s)));
    JS_SetPropertyStr(ctx, cfg, "swipeMin", JS_NewInt32(ctx, (int)(60 * s) + 1));
    JS_SetPropertyStr(ctx, cfg, "flingMs", JS_NewInt32(ctx, 500));
    JS_SetPropertyStr(ctx, cfg, "holdMs", JS_NewInt32(ctx, 500));
}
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
static const BerrryHost *ios_host(void) {
    static const BerrryHost host = {
        .name = "ios",
        .frame_begin = ios_frame_begin,
        .frame_end = ios_frame_end,
        .describe = ios_describe,
        .install_env = berrry_ios_install_services,
        .env_layers = 1, // retained layers: Core Animation, software fallback
        .layer_cadence = LAYER_CADENCE_VSYNC, // an LCD: animate at the display link
        .layers_present = ios_layers_present,
        .raster_color = 1, // the screen shows color: keep setColor RGB, draw images in color
        .data_root_for_writes = 1, // the app bundle is read-only
        .js_memory_limit = (size_t)256 * 1024 * 1024, // Android's heap: map tiles outgrow 16MB
        .keyboard_inset = berrry_ios_keyboard_inset,
        .gestures = ios_gestures,
        .keyboard_request = berrry_ios_keyboard_request,
        .http = berrry_ios_http,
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
    };
    return &host;
}
