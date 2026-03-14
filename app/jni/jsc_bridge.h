#ifndef JSC_BRIDGE_H
#define JSC_BRIDGE_H

#include "renderer.h"
#include "font.h"
#include "input.h"
#include "terminal.h"

typedef struct JSCBridge JSCBridge;

JSCBridge* jsc_init(FrameBuffer* fb, FontRenderer* font, InputState* input, InputManager* input_mgr);
int jsc_has_widget(JSCBridge* bridge, const char* spec);
int jsc_load_widget(JSCBridge* bridge, const char* spec, const char* js_source);
void jsc_call_init(JSCBridge* bridge, const char* widget_id);
void jsc_call_render(JSCBridge* bridge, const char* widget_id);
void jsc_call_destroy(JSCBridge* bridge, const char* widget_id);
void jsc_set_rect(JSCBridge* bridge, const char* widget_id, int x, int y, int w, int h);
void jsc_set_params(JSCBridge* bridge, const char* widget_id, const char* params_json);
void jsc_destroy(JSCBridge* bridge);
int jsc_check_timers(JSCBridge* bridge);  /* returns 1 if any timer fired */
int jsc_check_nav(JSCBridge* bridge);     /* returns 1 if navigation changed */
const char* jsc_nav_top(JSCBridge* bridge); /* current nav target or NULL */
void jsc_nav_clear(JSCBridge* bridge);    /* clear the nav dirty flag */
void jsc_nav_push(JSCBridge* bridge, const char* spec); /* push spec onto nav stack */
int jsc_flush_state(JSCBridge* bridge);   /* flush dirty state older than 2s, returns count */
Terminal* jsc_terminal_get(JSCBridge* bridge); /* returns terminal pointer or NULL */
int jsc_terminal_fd(JSCBridge* bridge);   /* returns PTY master fd or -1 */
int jsc_terminal_read(JSCBridge* bridge); /* read pending PTY data, returns bytes read */
int jsc_reload_widget(JSCBridge* bridge, const char* filename); /* surgical hot reload of one widget */
Terminal* jsc_terminal_detach(JSCBridge* bridge);  /* detach terminal (caller owns it) */
void jsc_terminal_attach(JSCBridge* bridge, Terminal* term); /* attach terminal */

#endif
