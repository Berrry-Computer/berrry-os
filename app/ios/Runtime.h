#pragma once
/* Main-thread-only adapter. The engine lives for the application lifetime. */
int berrry_start(const char *resources, const char *documents, int width, int height, double scale);
int berrry_resize(int width, int height, double scale);
#include <stdint.h>
/* The engine's RGBA32 raster, engine.width x engine.height, rows packed:
 * bytes R,G,B,A per pixel (alpha is always 0xff). */
const uint32_t *berrry_pixels(void);
/* One pixel as 8-bit gray (the weights the gray hosts use); -1 off-raster. */
int berrry_pixel_gray(int x, int y);
int berrry_tick(void);
/* Retained layers want frames (an animation or a settle is running). */
int berrry_layers_animating(void);
int berrry_touch(int phase, int x, int y); /* 0 down, 1 move, 2 up, 3 cancel */
int berrry_key(const char *key, const char *text);
void berrry_save(void);
const char *berrry_route(void);
const char *berrry_keyboard_owner(void);

int berrry_zone_count(void);
const char *berrry_zone(int index, int *x, int *y, int *w, int *h);
const char *berrry_zone_label(int index);

#ifdef __OBJC__
#import <Foundation/Foundation.h>
typedef id (^BerrryNativeHandler)(NSString *operation, NSArray *arguments);
void berrry_set_native_handler(BerrryNativeHandler handler);
typedef void (^BerrryNativeRequestHandler)(NSString *operation, NSArray *arguments, void (^completion)(NSDictionary *result));
void berrry_set_native_request_handler(BerrryNativeRequestHandler handler);
#endif
void berrry_native_changed(void);
void berrry_open_clock(void);
/* berrry://app.foo@full; 0 when the link is not an app link (app/jni/deeplink.h). */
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
