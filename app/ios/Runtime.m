#import <Foundation/Foundation.h>
#include "Runtime.h"
#define BERRRY_EMBEDDED 1
#define BERRRY_IOS 1
/* Compile the existing engine, not a copied widget-contract implementation. */
#include "../../tools/kindle/berrry-js-runner.c"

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

static int repaint(void) {
    engine.pending_render = 0;
    int result = render_persist_frame_to_state_report(context, &engine, module, drawing,
        environment, &options, state_path, 0, spec, &routes);
    next_tick = engine.timer_ms > 0 ? monotonic_ms() + engine.timer_ms : 0;
    return result;
}

int berrry_start(const char *resources, const char *documents, int width, int height, double scale) {
    if (context) return -1;
    memset(&options, 0, sizeof(options));
    options.fallback_w = width;
    options.fallback_h = height;
    // Match UIKit points to physical pixels; do not infer Kindle DPI.
    options.scale_override = scale;
    options.refresh_mode = REFRESH_NONE;
    options.module_root_path = join_path(resources, "widgets");
    options.stdlib_path = join_path(options.module_root_path, "lib/_stdlib.js");
    options.widget_path = join_path(options.module_root_path,
        "apps/system/home_launcher@full+scroll__columns~int/index.js");
    options.data_root_path = join_path(documents, "data");
    options.state_path = join_path(documents, "state/home.json");
    options.font_path = join_path(resources, "fonts/default.ttf");
    if (initialize_runner(&engine, &options) != 0) return -1;
    if (create_js_context(&engine, &runtime, &context) != 0) return -1;
    if (load_js_app(context, &engine, &options, &module, &drawing, &environment,
        &state_path, &spec, &widget_path, &routes) != 0) return -1;
    return repaint();
}
const unsigned char *berrry_pixels(void) { return engine.base; }
const char *berrry_route(void) { return spec ? spec : ""; }
void berrry_save(void) {
    if (!context) return;
    save_state(context, environment, state_path);
    save_route_session(context, environment, &options, spec, &routes);
}
int berrry_tick(void) {
    if (!context) return 0;
    drain_jobs(context);
    if (engine.pending_render || (next_tick && monotonic_ms() >= next_tick)) {
        set_env_input(context, environment, NULL, 0, 0, 0);
        return repaint() == 0;
    }
    return 0;
}
int berrry_touch(int phase, int x, int y) {
    if (!context) return 0;
    if (phase == 0) {
        touching = 1; dragging = 0; down_x = x; down_y = y; down_time = monotonic_ms();
        gesture_target_at(&engine, x, y, &touch_target);
        dispatch_synthetic_press(context, &engine, module, drawing, environment,
            x, y);
    } else if (touching) {
        int dx = x - down_x, dy = y - down_y;
        if (phase == 3) {
            dispatch_hit_input_kind(context, &engine, &module, drawing, environment,
                &options, &state_path, &spec, &widget_path, &routes,
                touch_target.hit, 0, x, y, &touch_target, "cancel", 1);
            touching = 0;
        } else if (phase == 1 && (dragging || abs(dx) > 24 * engine.ui_scale || abs(dy) > 24 * engine.ui_scale)) {
            dragging = 1;
            dispatch_touch_drag(context, &engine, &module, drawing, environment,
                &options, &state_path, &spec, &widget_path, &routes,
                down_x, down_y, x, y, 0, NULL, &touch_target);
        } else if (phase == 2) {
            touching = 0;
            if (dragging || abs(dx) > 24 * engine.ui_scale || abs(dy) > 24 * engine.ui_scale) {
                int count = 0;
                if (monotonic_ms() - down_time < 500 && (abs(dx) > 60 * engine.ui_scale || abs(dy) > 60 * engine.ui_scale)) {
                    const char *dir = abs(dx) > abs(dy) ? (dx < 0 ? "left" : "right") : (dy < 0 ? "up" : "down");
                    dispatch_touch_swipe(context, &engine, &module, drawing, environment,
                        &options, &state_path, &spec, &widget_path, &routes, dir,
                        down_x, down_y, x, y, &count, &touch_target);
                }
                else {
                    dispatch_touch_drag(context, &engine, &module, drawing, environment,
                        &options, &state_path, &spec, &widget_path, &routes,
                        down_x, down_y, x, y, 1, &count, &touch_target);
                }
            } else {
                GestureTarget current;
                gesture_target_at(&engine, down_x, down_y, &current);
                int cancelled = touch_target_changed(&touch_target, &current);
                dispatch_hit_input_kind(context, &engine, &module, drawing, environment,
                    &options, &state_path, &spec, &widget_path, &routes,
                    touch_target.hit, !cancelled, x, y, &touch_target,
                    cancelled ? "cancel" : monotonic_ms() - down_time >= 650 ? "hold" : "tap", 1);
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
    char hit[HIT_ID_LEN];
    snprintf(hit, sizeof(hit), "kbd:%s", name);
    dispatch_hit_input(context, &engine, &module, drawing, environment, &options,
        &state_path, &spec, &widget_path, &routes, hit, 0, 0, 0);
    set_env_input(context, environment, NULL, 0, 0, 0);
    repaint();
    return 1;
}

static NSString *js_string(JSContext *ctx, JSValue value) {
    if (JS_IsNull(value) || JS_IsUndefined(value)) return nil;
    const char *str = JS_ToCString(ctx, value);
    NSString *result = str ? [NSString stringWithUTF8String:str] : nil;
    if (str) JS_FreeCString(ctx, str);
    return result;
}
/* NSURLSession replaces the Kindle curl child process. All JS stays on main. */
JSValue berrry_ios_http(JSContext *ctx, int argc, JSValueConst *argv) {
    if (!argc) return JS_UNDEFINED;
    NSString *url = js_string(ctx, argv[0]);
    NSURL *URL = url ? [NSURL URLWithString:url] : nil;
    JSValue callback = argc > 2 ? argv[2] : argc > 1 ? argv[1] : JS_UNDEFINED;
    if (!JS_IsFunction(ctx, callback)) return JS_UNDEFINED;
    callback = JS_DupValue(ctx, callback);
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
            JSValue result = JS_NewObject(ctx);
            NSInteger status = [response isKindOfClass:NSHTTPURLResponse.class] ? ((NSHTTPURLResponse *)response).statusCode : 0;
            JS_SetPropertyStr(ctx, result, "status", JS_NewInt32(ctx, (int)status));
            const char *bytes = data.length ? data.bytes : "";
            JS_SetPropertyStr(ctx, result, "body", JS_NewStringLen(ctx, bytes, data.length));
            NSMutableData *terminated = [NSMutableData dataWithData:data ?: [NSData data]];
            [terminated appendBytes:"" length:1];
            JSValue json = JS_ParseJSON(ctx, terminated.bytes, data.length, "<http>");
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
