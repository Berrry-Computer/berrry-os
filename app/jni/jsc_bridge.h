#ifndef JSC_BRIDGE_H
#define JSC_BRIDGE_H

#include "renderer.h"
#include "font.h"
#include "input.h"
#include "terminal.h"
#include "kvcache.h"

typedef struct JSCBridge JSCBridge;

typedef struct {
    char spec[256];
    char params_hash[12];
    char params_json[1024];
} NavEntry;

JSCBridge* jsc_init(FrameBuffer* fb, FontRenderer* font, InputState* input, InputManager* input_mgr, KVCache* kv);
void jsc_set_screen_dpi(JSCBridge* bridge, int dpi);  /* used to compute env.scale */
int jsc_has_widget(JSCBridge* bridge, const char* spec);
int jsc_load_widget(JSCBridge* bridge, const char* spec, const char* js_source);
void jsc_call_init(JSCBridge* bridge, const char* widget_id);
void jsc_call_render(JSCBridge* bridge, const char* widget_id);
void jsc_call_destroy(JSCBridge* bridge, const char* widget_id);
int jsc_widget_has_on_input(JSCBridge* bridge, const char* widget_id);
int jsc_call_on_input(JSCBridge* bridge, const char* widget_id);
/* Call once per user-visible event, before any onInput dispatch: starts a new
 * delivery sequence for the consume guard and clears the frame's claim flag. */
void jsc_begin_input_frame(JSCBridge* bridge);
/* Did any onInput this frame return handled? Accumulated across the nav-stack
 * widget and every child dispatched during its render. */
int jsc_frame_claimed(JSCBridge* bridge);
/* Retained layer frames advance entirely in C; JS is not called between the
 * render that declares a layer and its animation completion. */
int jsc_layers_needs_frame(JSCBridge* bridge);
int jsc_layers_take_repaint(JSCBridge* bridge);
void jsc_layers_restore_base(JSCBridge* bridge);
void jsc_layers_capture_and_composite(JSCBridge* bridge, int64_t timestamp_ms);
int jsc_layers_animate_and_composite(JSCBridge* bridge, int64_t timestamp_ms);
int jsc_layers_gpu_attach(JSCBridge* bridge, ANativeWindow* window);
void jsc_layers_gpu_detach(JSCBridge* bridge);
int jsc_layers_gpu_ready(JSCBridge* bridge);
int jsc_layers_gpu_capture_and_present(JSCBridge* bridge, int64_t timestamp_ms);
int jsc_layers_gpu_animate_and_present(JSCBridge* bridge, int64_t timestamp_ms);
int jsc_layers_gpu_present_base(JSCBridge* bridge);
/* Pop the nav stack, same as env.back(). Returns 1 if something was popped. */
int jsc_nav_back(JSCBridge* bridge);
/* Pop all the way to the home screen (used by external navigate intents). */
void jsc_nav_reset(JSCBridge* bridge);

/* KEYBOARD FOCUS (step 6). jsc_begin_input_frame decides, per event, whether it
 * is a key (routed to the focused widget) or a touch (which moves focus). */
/* Does a focused CHILD own this event? Then the nav-top widget must not be
 * offered it first -- it runs before the children it renders, so it would
 * swallow every character meant for them. It still gets the event by bubbling
 * if the child declines. */
int jsc_focus_suppresses_nav_top(void);
/* Escape leaves the field before it leaves the screen: with user-set focus (a
 * tap, not a host's {focus:true} seed) an unclaimed Back blurs and is consumed.
 * Returns 1 if focus absorbed it, and blurs as a side effect. */
int jsc_focus_absorbs_back(void);
/* Bracket the render pass so focus can expire with the widget that held it. */
void jsc_begin_render_pass(JSCBridge* bridge);
void jsc_end_render_pass(JSCBridge* bridge);

/* Evaluate a JS snippet in the bridge's global context. Returns 0 on success,
 * -1 on a JS exception (logged). Used by the offscreen testbed to install
 * fixtures / fakes before rendering. */
int jsc_eval(JSCBridge* bridge, const char* code);
void jsc_set_rect(JSCBridge* bridge, const char* widget_id, int x, int y, int w, int h);
void jsc_set_params(JSCBridge* bridge, const char* widget_id, const char* params_json);
void jsc_destroy(JSCBridge* bridge);
int jsc_check_timers(JSCBridge* bridge);  /* returns 1 if any timer fired */
int jsc_check_nav(JSCBridge* bridge);     /* returns 1 if navigation changed */
const char* jsc_nav_top(JSCBridge* bridge); /* current nav target or NULL */
void jsc_nav_clear(JSCBridge* bridge);    /* clear the nav dirty flag */
void jsc_nav_push(JSCBridge* bridge, const char* spec); /* push spec onto nav stack */
void jsc_set_pending_alarm(const char* hm); /* stash alarm "HH:MM" for env.consumeAlarmFire() */
int jsc_nav_top_entry(JSCBridge* bridge, NavEntry* out);
void jsc_nav_push_with_params(JSCBridge* bridge, const char* spec,
                               const char* params_hash, const char* params_json);
int jsc_nav_depth(JSCBridge* bridge);
int jsc_nav_get_entry(JSCBridge* bridge, int index, NavEntry* out);
int jsc_load_widget_with_params(JSCBridge* bridge, const char* spec,
                                 const char* js_source, const char* params_json);
int jsc_load_widget_with_params_id(JSCBridge* bridge, const char* spec,
                                   const char* js_source, const char* params_json,
                                   char* out_widget_id, int out_size);
int jsc_params_hash_json(JSCBridge* bridge, const char* params_json,
                         char out_hash[12]);
int jsc_seed_cache(JSCBridge* bridge, const char* ns, const char* json_obj);
int jsc_flush_state(JSCBridge* bridge);   /* flush dirty state older than 2s, returns count */
#define MAX_TERMINALS 16

Terminal* jsc_terminal_get(JSCBridge* bridge); /* returns first active terminal or NULL */
Terminal* jsc_terminal_get_id(JSCBridge* bridge, int id); /* returns terminal by id */
int jsc_terminal_fd(JSCBridge* bridge);   /* returns PTY master fd or -1 (first active) */
int jsc_terminal_read(JSCBridge* bridge); /* read ALL active terminals, returns total bytes */
int jsc_reload_widget(JSCBridge* bridge, const char* filename); /* surgical hot reload */

/* Hot reload: detach/attach all terminals */
void jsc_terminals_detach(JSCBridge* bridge, Terminal* out[MAX_TERMINALS]);
void jsc_terminals_attach(JSCBridge* bridge, Terminal* in[MAX_TERMINALS]);

/* Dispatch an event into the JS-side event bus (__bus.dispatch).
 * data_json should be valid JSON (or NULL for no payload). Subscribers
 * registered via __bus.on(event, fn) receive the parsed value. */
void jsc_emit(JSCBridge* bridge, const char* event, const char* data_json);

#endif
