#ifndef WEBVIEW_H_INCLUDED
#define WEBVIEW_H_INCLUDED

#include <android_native_app_glue.h>
#include <stdint.h>

/*
 * WebView — Android WebView overlay hosted above the native canvas.
 * Browser chrome is still rendered by JS; web content lives in a real WebView
 * whose rect is controlled from the browser widget.
 */

#define WEBVIEW_PX_W  600
#define WEBVIEW_PX_H  800

/* Lifecycle */
void webview_init(struct android_app* app);
void webview_destroy(void);
void webview_set_app(struct android_app* app);
void webview_ensure_started(void);

/* Operations */
void webview_set_view_height(int h);
void webview_set_rect(int x, int y, int w, int h);
void webview_show(void);
void webview_hide(void);
void webview_load(const char* url);
int  webview_is_ready(void);
int  webview_is_loading(void);
void webview_scroll_to_page(int page);
void webview_scroll_by(int dy);
int  webview_capture(void);
int  webview_get_page(void);
int  webview_get_total_pages(void);
int  webview_get_content_height(void);
const char* webview_get_title(void);
const char* webview_get_url(void);
void webview_go_back(void);
void webview_go_forward(void);
void webview_inject_js(const char* js);
void webview_tap(int x, int y);
void webview_send_key(uint32_t keysym, int pressed, uint32_t modifiers);
void webview_commit_text(const char* text);
void webview_delete_surrounding(int offset, uint32_t n_chars);

/* Tabs */
int  webview_tab_create(const char* url);
void webview_tab_switch(int id);
void webview_tab_close(int id);
int  webview_tab_active(void);
int  webview_tab_count(void);
int  webview_tab_id_at(int index);
const char* webview_tab_title_at(int index);
const char* webview_tab_url_at(int index);
int  webview_tab_loading_at(int index);
void webview_set_chrome_rects(int tab_x, int tab_y, int tab_w, int tab_h,
                              int back_x, int back_y, int back_w, int back_h,
                              int fwd_x, int fwd_y, int fwd_w, int fwd_h);
int  webview_consume_chrome_action(void);

/* Main loop pump — pull pixels from Java */
int  webview_pump(void);

/* Pixel buffer access */
const uint32_t* webview_get_pixels(void);
int  webview_pixels_dirty(void);
void webview_pixels_clear_dirty(void);

/* Legacy stubs for hot reload compat */
typedef struct { int dummy; } WebViewState;
WebViewState* webview_get_state(void);
void webview_set_state(WebViewState* state);

#endif
