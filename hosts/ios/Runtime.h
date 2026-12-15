#pragma once
/* BERRRY_TERMINAL=0: a build without the terminal (docs/standalone-apps.md,
 * "Without a terminal"): no PTY or ios_system jobs, no command frameworks,
 * no Claude host. Standalone apps whose manifest leaves features.terminal
 * false set it (tools/ios/standalone-project.rb drops those sources, the Mac
 * build drops hosts/pty_posix.c); every other build has the terminal. */
#ifndef BERRRY_TERMINAL
#define BERRRY_TERMINAL 1
#endif
/* Main-thread adapter. The engine lives for the application lifetime on its
 * own JS thread (docs/threading.md): these calls post work there and return
 * without waiting for it, and main reads only what the JS thread published
 * (the committed frame, zones, route, focus). BERRRY_JS_THREAD=0 runs the
 * engine on main instead, as before. */
#include <stdint.h>
#ifdef __OBJC__
#import <Foundation/Foundation.h>
/* done(ok) runs on main once the engine started (or failed to). */
int berrry_start(const char *resources, const char *documents, int width, int height,
                 double scale, void (^done)(int ok));
/* On main after a job changed the committed frame (redraw it). */
void berrry_set_frame_handler(void (^handler)(void));
/* Background / terminate: queue a save, then done() on main. Never waits. */
void berrry_save(void (^done)(void));
#endif
void berrry_resize(int width, int height, double scale);
/* Before berrry_start: run the widgets from this tree (hot reload on) instead
 * of the Documents checkout or the bundled copy. The Mac host points it at
 * the repo's os. NULL = the default. */
void berrry_set_widget_root(const char *path);
/* Reload every widget from the widget root now, as an edit would (Mac
 * Develop > Reload JS). Any thread; a no-op without a widget root. */
void berrry_request_reload(void);
/* Before berrry_start: the root screen, as a path under the widget root
 * (an exported single app: "apps/time/orrery@full/index.js"). Default: the
 * launcher. */
void berrry_set_root_widget(const char *relative_path);
/* The committed frame, RGBA32 rows packed (bytes R,G,B,A, alpha 0xff). Hold
 * the lock only while drawing it; 0 = nothing committed yet. */
int berrry_frame_lock(const uint32_t **pixels, int *width, int *height);
void berrry_frame_unlock(void);
/* One committed pixel as 8-bit gray (the weights the gray hosts use); -1 off-raster. */
int berrry_pixel_gray(int x, int y);
/* Display link, main: queue one JS tick (timers, press delay, software layer
 * frames). Coalesced: at most one is queued. */
void berrry_tick(void);
/* Main's app state: the JS thread's tick watchdog idles in the background. */
void berrry_set_foreground(int foreground);
/* A job wants the app running in the background (service.jobs ->
 * env.keepalive). Any thread. Main.m implements berrry_keepalive_changed,
 * called on main whenever that flips, and keeps the process awake. */
int berrry_keepalive_wanted(void);
void berrry_keepalive_changed(int keep);
/* Native work that must outlive a trip to the background (a Linux guest run,
 * CommandLinux.m) holds the same keepalive: +1 while running, -1 after. Any
 * thread; Main.m applies it on main. */
void berrry_keepalive_native(int delta);
int berrry_stall_ms(void);
void berrry_stall_log(const char *what, double ms, const char *detail);
/* Display link, main: advance the layer clock and present through Core
 * Animation, with JS doing anything meanwhile. *wants_frames: the clock or
 * the JS thread wants the full display rate. */
int berrry_host_frame(int *wants_frames);
void berrry_touch(int phase, int x, int y); /* 0 down, 1 move, 2 up, 3 cancel */
/* Two fingers: phase 0 begin, 1 change, 2 end, 3 cancel; scale relative to
 * the begin, (x, y) the focal point in pixels. */
void berrry_pinch(int phase, double scale, int x, int y);
/* Main: every finger down now, for env.touches(): ids, pixels, down points.
 * x0/y0 are filled by the runtime from the finger's first report. */
void berrry_fingers(const int *ids, const int *xs, const int *ys, int n);
/* A widget read env.touches() in the last second: a second finger stays a
 * finger (the pinch recognizer does not begin). Any thread. */
int berrry_fingers_wanted(void);
void berrry_key(const char *key, const char *text);
const char *berrry_route(void);
const char *berrry_keyboard_owner(void);

int berrry_zone_count(void);
const char *berrry_zone(int index, int *x, int *y, int *w, int *h);
const char *berrry_zone_label(int index);

#ifdef __OBJC__
typedef id (^BerrryNativeHandler)(NSString *operation, NSArray *arguments);
void berrry_set_native_handler(BerrryNativeHandler handler);
typedef void (^BerrryNativeRequestHandler)(NSString *operation, NSArray *arguments, void (^completion)(NSDictionary *result));
void berrry_set_native_request_handler(BerrryNativeRequestHandler handler);
#endif
/* Any thread: a native service changed something JS shows (next tick renders). */
void berrry_native_changed(void);
int berrry_ios_hardware_keyboard(void);   // NativeServices.m: -1 unknown, else 0/1; any thread
void berrry_open_clock(void);
/* berrry://app.foo@full; 0 when the link is not an app link (hosts/android/jni/deeplink.h). */
int berrry_open_link(const char *url);
#if DEBUG
// UI tests and screenshot sweeps: push any widget spec (controls, dev tools,
// specs with params), which a berrry:// link deliberately cannot reach.
void berrry_open_spec_for_test(const char *spec);
#endif

void berrry_enable_native_keyboard(void);
int berrry_native_keyboard_visible(void);
const char *berrry_native_keyboard_mode(void);
void berrry_set_keyboard_inset(int pixels);
