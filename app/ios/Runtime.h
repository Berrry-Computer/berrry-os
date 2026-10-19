#pragma once
/* Main-thread-only adapter. The engine lives for the application lifetime. */
int berrry_start(const char *resources, const char *documents, int width, int height, double scale);
int berrry_resize(int width, int height, double scale);
const unsigned char *berrry_pixels(void);
int berrry_tick(void);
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

void berrry_enable_native_keyboard(void);
int berrry_native_keyboard_visible(void);
const char *berrry_native_keyboard_mode(void);
void berrry_set_keyboard_inset(int pixels);
